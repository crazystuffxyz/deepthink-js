// test_humanize.js — unit tests for the humanize loop + claim preservation
'use strict';

import { humanizeText, AI_TELL_WORDS, extractClaims, claimsSurvived } from '../dist/thinking/humanize.js';

let pass = 0, fail = 0;
async function test(label, fn) {
  try { await fn(); console.log(`  ok  ${label}`); pass++; }
  catch (e) { console.log(`  FAIL ${label}\n      ${e.message}`); fail++; }
}

console.log('test_humanize');

// fake LLM: routes on the system prompt to simulate each stage
function makeFake({ humanize, integrity, fix, detect }) {
  return async (msgs, stream, cb, opts) => {
    const sys = String(msgs[0]?.content || '');
    if (sys.includes('AI-text detector')) return { content: detect };
    if (sys.includes('meticulous copy editor')) return { content: integrity };
    if (sys.includes('careful editor')) return { content: fix };
    if (sys.includes('human writer')) return { content: humanize };
    return { content: '' };
  };
}

await test('AI_TELL_WORDS has the classic tells', () => {
  for (const w of ['delve', 'furthermore', 'moreover', 'comprehensive', 'robust', 'seamless']) {
    if (!AI_TELL_WORDS.includes(w)) throw new Error(`missing ${w}`);
  }
});

await test('extractClaims finds numbers, percents, dollars, source tags', () => {
  const claims = extractClaims('Revenue grew 12.5% to $4.2b in 2024 [Source 3]. 1,000,000 users.');
  for (const c of ['12.5%', '$4.2b', '2024', '[Source 3]', '1,000,000']) {
    if (!claims.includes(c)) throw new Error(`missing claim ${c}: ${claims.join(',')}`);
  }
});

await test('claimsSurvived: all present → empty', () => {
  const missing = claimsSurvived('12.5% growth in 2024 [Source 3]', 'growth hit 12.5% back in 2024 [Source 3]');
  if (missing.length) throw new Error(`unexpected missing: ${missing.join(',')}`);
});

await test('claimsSurvived: dropped number is caught', () => {
  const missing = claimsSurvived('Revenue grew 12.5% in 2024', 'Revenue grew a lot last year');
  if (!missing.includes('12.5%')) throw new Error(`12.5% not flagged: ${missing.join(',')}`);
});

await test('humanizeText: clean loop terminates at score 0', async () => {
  const callChat = makeFake({
    humanize: 'Revenue grew 12.5% in 2024. That is a lot. [Source 3]',
    integrity: '{"issues": [], "ok": true}',
    fix: 'Revenue grew 12.5% in 2024. That is a lot. [Source 3]',
    detect: '{"aiScore": 0, "tells": [], "verdict": "human"}'
  });
  const r = await humanizeText(callChat, 'Furthermore, revenue grew 12.5% in 2024 [Source 3].', { maxIterations: 3 });
  if (!r.ok) throw new Error(`expected ok, got ${JSON.stringify(r)}`);
  if (r.iterations !== 1) throw new Error(`expected 1 iteration, got ${r.iterations}`);
  if (r.finalScore !== 0) throw new Error(`expected score 0, got ${r.finalScore}`);
  if (!r.text.includes('12.5%')) throw new Error('number lost');
  if (!r.text.includes('[Source 3]')) throw new Error('citation lost');
});

await test('humanizeText: dropped claim triggers fix pass and is restored', async () => {
  let fixCalled = false;
  const callChat = makeFake({
    // humanizer drops the number — integrity says ok (bad judge), local backstop must catch it
    humanize: 'Revenue grew a lot last year. [Source 3]',
    integrity: '{"issues": [], "ok": true}',
    fix: (() => { fixCalled = true; return 'Revenue grew 12.5% in 2024. [Source 3]'; })(),
    detect: '{"aiScore": 0, "tells": [], "verdict": "human"}'
  });
  const r = await humanizeText(callChat, 'Revenue grew 12.5% in 2024 [Source 3].', { maxIterations: 3 });
  if (!fixCalled) throw new Error('fix pass never ran — backstop failed');
  if (!r.text.includes('12.5%')) throw new Error(`number not restored: ${r.text}`);
});

await test('humanizeText: detector keeps flagging → max iterations, ok=false', async () => {
  const callChat = makeFake({
    humanize: 'Revenue grew 12.5% in 2024. [Source 3]',
    integrity: '{"issues": [], "ok": true}',
    fix: 'Revenue grew 12.5% in 2024. [Source 3]',
    detect: '{"aiScore": 85, "tells": ["uniform rhythm"], "verdict": "ai"}'
  });
  const r = await humanizeText(callChat, 'Revenue grew 12.5% in 2024 [Source 3].', { maxIterations: 2 });
  if (r.ok) throw new Error('expected ok=false');
  if (r.iterations !== 2) throw new Error(`expected 2 iterations, got ${r.iterations}`);
  if (r.history.length !== 2) throw new Error('history should have 2 entries');
});

await test('humanizeText: References section is never touched (run 10)', async () => {
  // the humanizer would drop the whole References section; the split must
  // keep it out of the loop entirely and re-attach it verbatim
  const refs = '\n---\n## References\n\n[1] (2026). *NVDA Stock Price Today*. Tickzen. https://tickzen.app/stocks/nvda/overview\n[2] (2026). *NVIDIA Corporation (NVDA) Stock Price, News, Quote & History - Yahoo Finance*. Yahoo Finance. https://finance.yahoo.com/quote/NVDA/';
  const body = 'Furthermore, revenue grew 12.5% in 2024 [Source 3].';
  const callChat = makeFake({
    humanize: 'Revenue grew 12.5% in 2024. That is a lot. [Source 3]',
    integrity: '{"issues": [], "ok": true}',
    fix: 'Revenue grew 12.5% in 2024. That is a lot. [Source 3]',
    detect: '{"aiScore": 0, "tells": [], "verdict": "human"}'
  });
  const r = await humanizeText(callChat, body + refs, { maxIterations: 3 });
  if (!r.text.includes('## References')) throw new Error('References section dropped');
  if (!r.text.includes('https://tickzen.app/stocks/nvda/overview')) throw new Error('reference URL lost');
  if (!r.text.includes('https://finance.yahoo.com/quote/NVDA/')) throw new Error('reference URL lost');
  if (!r.text.includes('12.5%')) throw new Error('body number lost');
});

// ---- AUX-11: multi-source / date-qualified [Source ...] tags are claims ----
await test('AUX-11 extractClaims keeps the full multi-source and dated tags', () => {
  const claims = extractClaims('Growth hit 12.5% [Source 1, Source 2].');
  if (!claims.includes('[Source 1, Source 2]')) throw new Error(`full tag missing: ${claims.join(',')}`);
  const dated = extractClaims('Fact [Source 3 [published 2026-08-10]].');
  if (!dated.includes('[Source 3 [published 2026-08-10]]')) throw new Error(`dated tag missing: ${dated.join(',')}`);
});

await test('AUX-11 claimsSurvived flags a dropped multi-source tag', () => {
  const missing = claimsSurvived('Growth hit 12.5% [Source 1, Source 2].', 'Growth hit 12.5% [Source 1].');
  if (!missing.includes('[Source 1, Source 2]')) throw new Error(`multi-source tag not flagged: ${missing.join(',')}`);
});

// scripted fake for the loop-behavior regressions: each stage can return a
// different response per call and every call is logged with its user message
function makeSeqFake({ humanizeSeq, integrity = '{"issues": [], "ok": true}', fixSeq = [], detectSeq = [], radical = '' }) {
  const log = [];
  let h = 0, d = 0, f = 0;
  const fn = async (msgs) => {
    const sys = String(msgs[0]?.content || '');
    const user = String(msgs[1]?.content || '');
    if (sys.includes('AI-text detector')) {
      const val = detectSeq[Math.min(d, detectSeq.length - 1)] ?? { aiScore: 100, tells: [], verdict: 'ai' };
      d++;
      log.push({ kind: 'detect', user });
      return { content: typeof val === 'string' ? val : JSON.stringify({ verdict: 'ai', ...val }) };
    }
    if (sys.includes('meticulous copy editor')) { log.push({ kind: 'integrity', user }); return { content: integrity }; }
    if (sys.includes('careful editor')) { const v = fixSeq[Math.min(f, fixSeq.length - 1)] ?? ''; f++; log.push({ kind: 'fix', user }); return { content: v }; }
    if (sys.includes('human writer')) { const v = humanizeSeq[Math.min(h, humanizeSeq.length - 1)]; h++; log.push({ kind: 'humanize', user }); return { content: v }; }
    if (sys.includes('human professional')) { log.push({ kind: 'radical', user }); return { content: typeof radical === 'function' ? radical() : radical }; }
    return { content: '' };
  };
  fn.log = log;
  return fn;
}

await test('AUX-13 integrity prompt always compares the rewrite against the ORIGINAL', async () => {
  const original = 'Original report names Jensen Huang and 12.5% growth in 2024 [Source 3].';
  const callChat = makeSeqFake({
    humanizeSeq: ['First rewrite keeps 12.5% growth in 2024 [Source 3].', 'Second rewrite keeps 12.5% growth in 2024 [Source 3].'],
    detectSeq: [{ aiScore: 40, tells: [], verdict: 'ai' }, { aiScore: 20, tells: [], verdict: 'ai' }],
  });
  await humanizeText(callChat, original, { maxIterations: 3 });
  const integ = callChat.log.filter((x) => x.kind === 'integrity');
  if (integ.length < 2) throw new Error(`expected at least 2 integrity calls, got ${integ.length}`);
  for (let i = 0; i < integ.length; i++) {
    if (!integ[i].user.startsWith('ORIGINAL:\n' + original + '\n\n---')) {
      throw new Error(`integrity #${i + 1} ORIGINAL drifted: ${integ[i].user.slice(0, 130)}`);
    }
  }
});

await test('AUX-14 claims-losing radical rewrite is rejected even when it scores 0', async () => {
  const original = 'Revenue grew 12.5% in 2024. [Source 3]';
  const losing = 'Revenue grew a lot last year. [Source 3]';
  let radicalCalls = 0;
  const callChat = makeSeqFake({
    humanizeSeq: [original, original, original, original, original],
    integrity: '{"issues": [], "ok": true}',
    fixSeq: [losing, losing, losing],
    detectSeq: [{ aiScore: 50 }, { aiScore: 50 }, { aiScore: 50 }, { aiScore: 0 }, { aiScore: 0 }],
    radical: () => { radicalCalls++; return losing + ' Some more words in a different voice.'; },
  });
  const r = await humanizeText(callChat, original, { maxIterations: 5, detectorThreshold: 0 });
  if (radicalCalls < 1) throw new Error('radical branch never ran');
  if (!r.text.includes('12.5%')) throw new Error(`claims lost in returned text: ${r.text}`);
  if (r.ok !== false) throw new Error(`ok should be false, got ${JSON.stringify({ ok: r.ok, fs: r.finalScore, it: r.iterations })}`);
  if (r.iterations !== 3) throw new Error(`expected stop at plateau iteration 3, got ${r.iterations}`);
  if (r.finalScore !== 50) throw new Error(`finalScore should stay at best 50, got ${r.finalScore}`);
});

await test('AUX-19 tells come from the pass that produced best.text, not a tied earlier pass', async () => {
  const original = 'Revenue grew 12.5% in 2024. [Source 3]';
  const partial = 'Revenue grew a lot in 2024. [Source 3]';
  const full = 'Revenue grew 12.5% in 2024. [Source 3].';
  const callChat = makeSeqFake({
    humanizeSeq: [partial, full, full],
    integrity: '{"issues": [], "ok": true}',
    fixSeq: [partial],
    detectSeq: [
      { aiScore: 20, tells: ['first-tie tell'], verdict: 'ai' },
      { aiScore: 20, tells: ['best-pass tell'], verdict: 'ai' },
      { aiScore: 0, tells: [], verdict: 'human' },
    ],
  });
  const r = await humanizeText(callChat, original, { maxIterations: 4 });
  const hCalls = callChat.log.filter((x) => x.kind === 'humanize');
  if (hCalls.length < 3) throw new Error(`expected 3 humanize calls, got ${hCalls.length}`);
  if (!hCalls[2].user.includes('best-pass tell')) throw new Error(`3rd humanize missing best-pass tells: ${hCalls[2].user.slice(-140)}`);
  if (hCalls[2].user.includes('first-tie tell')) throw new Error(`3rd humanize used tied earlier tells: ${hCalls[2].user.slice(-140)}`);
  if (!r.text.includes('12.5%')) throw new Error('claim lost');
  if (r.ok !== true) throw new Error(`expected ok true, got ${JSON.stringify({ ok: r.ok, fs: r.finalScore })}`);
});

await test('AUX-29 fallback to best text reports the best score and ok=false', async () => {
  const original = 'Revenue grew 12.5% in 2024. [Source 3]';
  const losing = 'Revenue grew a lot last year. [Source 3]';
  const callChat = makeSeqFake({
    humanizeSeq: [original, losing],
    integrity: '{"issues": [], "ok": true}',
    fixSeq: [losing],
    detectSeq: [{ aiScore: 20, tells: [] }, { aiScore: 0, tells: [] }],
  });
  const r = await humanizeText(callChat, original, { maxIterations: 2, detectorThreshold: 0 });
  if (!r.text.includes('12.5%')) throw new Error(`number lost: ${r.text}`);
  if (r.finalScore !== 20) throw new Error(`finalScore should be best text score 20, got ${r.finalScore}`);
  if (r.ok !== false) throw new Error(`ok should be false when returning the score-20 text, got ${JSON.stringify({ ok: r.ok, fs: r.finalScore })}`);
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
