// test_wiring.js: Phase 2b/3b wiring and review-repair behavior.
// Deterministic only: decision gates run against local mock http servers,
// the LLM pipeline runs on a fake callChat, and the commander runs on a fake
// engine. no network, no real model.
import assert from 'node:assert/strict';
import http from 'node:http';
import Deepthink, { EFFORT_PROFILES, modelSupportsThinking } from '../dist/thinking/deepthink.js';
import { runThink } from '../dist/thinking/think.js';
import { attachReflexion, makeReflexionStore } from '../dist/thinking/reflexion.js';
import { canonicalAnswer } from '../dist/thinking/sets.js';
import { resetDecisionCache, resetDecisionDiscoveryCache, selectProbeDomains } from '../dist/decision/index.js';
import { classifyTaskComplexity } from '../dist/codeGenerator/run.js';
import { runMCTSApproaches } from '../dist/codeGenerator/python.js';
import { factVerificationLoop } from '../dist/thinking/researchAgent.js';
import commander from '../src/mcp-server/commander.js';
import * as rl from '../scripts/rlLoop.js';

// keep ambient config out of the tests
for (const key of [
  'OLLAMA_HOST', 'DEEPTHINK_DECISION_MODEL', 'DEEPTHINK_DECISION_PROVIDER', 'DEEPTHINK_DECISION_TIMEOUT_MS',
  'DEEPTHINK_DECISION_MAX_BYTES', 'DEEPTHINK_DECISION_CACHE_TTL_MS', 'DEEPTHINK_DECISION_CALIBRATION',
  'DEEPTHINK_DECISION_BASE_URL', 'CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_API_TOKEN',
  'OPENROUTER_API_KEY', 'TYPESAFE_API_KEY', 'TYPESAFE_BASE_URL',
]) {
  delete process.env[key];
}

let passed = 0;
let failed = 0;

async function test(name, fn) {
  resetDecisionCache();
  resetDecisionDiscoveryCache();
  delete process.env.OLLAMA_HOST;
  try {
    await fn();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (err) {
    failed++;
    const msg = err && err.stack ? err.stack.split('\n').slice(0, 4).join('\n      ') : String(err);
    console.log(`  FAIL ${name}\n      ${msg}`);
  }
}

// ---------- mock decision server ----------

function startMock(handler) {
  const requests = [];
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    sockets.add(req.socket);
    req.socket.once('close', () => sockets.delete(req.socket));
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body = null;
      if (raw) {
        try { body = JSON.parse(raw); } catch { body = null; }
      }
      const rec = { method: req.method, url: req.url, body, raw };
      requests.push(rec);
      let out;
      try { out = await handler(rec, requests.length - 1); } catch (err) { out = { status: 500, body: { error: String(err && err.message ? err.message : err) } }; }
      if (!out || res.writableEnded || res.destroyed) return;
      const text = typeof out.body === 'string' ? out.body : JSON.stringify(out.body);
      try {
        res.writeHead(out.status || 200, { 'content-type': 'application/json', ...(out.headers || {}) });
        res.end(text);
      } catch { /* socket went away */ }
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve({
        server,
        requests,
        port: server.address().port,
        url: `http://127.0.0.1:${server.address().port}`,
        close: () => new Promise((done) => {
          server.close(() => done());
          for (const s of sockets) { try { s.destroy(); } catch { /* gone */ } }
          if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
        }),
      });
    });
  });
}

async function withMock(handler, fn) {
  const mock = await startMock(handler);
  const prev = process.env.OLLAMA_HOST;
  process.env.OLLAMA_HOST = mock.url;
  try {
    return await fn(mock);
  } finally {
    if (prev === undefined) delete process.env.OLLAMA_HOST;
    else process.env.OLLAMA_HOST = prev;
    await mock.close();
  }
}

async function deadUrl() {
  const mock = await startMock(() => ({ status: 200, body: {} }));
  const url = mock.url;
  await mock.close();
  return url;
}

// ---------- decision answer shapes ----------

const envelope = (answers) => ({
  status: 200,
  body: { model: 'clef-2', answers, usage: { input_tokens: 50, output_tokens: 0 } },
});

function defaultAnswer(q) {
  if (q.type === 'noul') return { type: 'noul', noul: 0.4 };
  if (q.type === 'choice') return { type: 'choice', choice: Object.keys(q.criteria || {})[0], confidence: 0.75 };
  return { type: 'score', score: 1, confidence: 0.75 };
}

function planAnswers(qs, difficulty, isProof = false) {
  const out = {};
  for (const [id, q] of Object.entries(qs || {})) {
    if (id === 'difficulty') out[id] = { type: 'score', score: difficulty, confidence: 0.9 };
    else if (id === 'task_kind') out[id] = { type: 'choice', choice: 'logic_puzzle', confidence: 0.9 };
    else if (id === 'is_proof') out[id] = { type: 'noul', noul: isProof ? 0.95 : 0.05 };
    else if (id === 'needs_code_sandbox' || id === 'needs_parallel_compute' || id === 'is_decomposable') out[id] = { type: 'noul', noul: 0.1 };
    else if (id === 'recommended_depth') out[id] = { type: 'choice', choice: `d${difficulty}`, confidence: 0.9 };
    else if (id === 'recommended_checks') out[id] = { type: 'choice', choice: `c${difficulty}`, confidence: 0.9 };
    else if (id === 'sampling_profile') out[id] = { type: 'choice', choice: 'reasoning', confidence: 0.9 };
    else if (id.startsWith('dom_')) out[id] = { type: 'noul', noul: id === 'dom_physics' ? 0.9 : 0.05 };
    else out[id] = defaultAnswer(q);
  }
  return out;
}

const TRIAGE = {
  accept: {
    soundness: { type: 'score', score: 3.6, confidence: 0.9 },
    verdict: { type: 'choice', choice: 'accept', confidence: 0.95 },
  },
  recheck: {
    soundness: { type: 'score', score: 2, confidence: 0.6 },
    verdict: { type: 'choice', choice: 'recheck', confidence: 0.6 },
  },
  rethink: {
    soundness: { type: 'score', score: 1.2, confidence: 0.7 },
    verdict: { type: 'choice', choice: 'rethink', confidence: 0.7 },
  },
  alternative: {
    soundness: { type: 'score', score: 1.2, confidence: 0.7 },
    verdict: { type: 'choice', choice: 'alternative', confidence: 0.7 },
  },
};

function domainAnswers(qs, top = ['number_theory', 'combinatorics']) {
  const out = {};
  for (const id of Object.keys(qs || {})) {
    const name = id.replace(/^dom_/, '');
    const idx = top.indexOf(name);
    out[id] = { type: 'noul', noul: idx >= 0 ? 0.92 - idx * 0.05 : 0.05 };
  }
  return out;
}

function complexityAnswers(level, backend, frontend) {
  return {
    level: { type: 'choice', choice: level, confidence: 0.9 },
    backend: { type: 'noul', noul: backend },
    frontend: { type: 'noul', noul: frontend },
  };
}

function toolRiskAnswers(safe, irreversible, verdict) {
  return {
    safe_to_run: { type: 'noul', noul: safe },
    irreversible: { type: 'noul', noul: irreversible },
    verdict: { type: 'choice', choice: verdict, confidence: 0.9 },
  };
}

function researchAnswers(qs, about, claim) {
  const out = {};
  for (const id of Object.keys(qs || {})) {
    if (id === 'is_about_target_company') out[id] = { type: 'noul', noul: about };
    else if (id === 'claim_supported') out[id] = { type: 'noul', noul: claim };
    else out[id] = defaultAnswer(qs[id]);
  }
  return out;
}

// questions shape tells every gate apart (ids are distinct per gate)
function decisionHandler(cfg = {}) {
  return (rec) => {
    if (rec.method === 'GET' && rec.url === '/api/tags') {
      return { status: 200, body: { models: [{ name: 'clef-2:cloud', capabilities: ['decision'] }] } };
    }
    const qs = (rec.body && rec.body.questions) || {};
    if (qs.difficulty) return envelope(planAnswers(qs, cfg.difficulty ?? 2, cfg.isProof === true));
    if (qs.soundness) return envelope(TRIAGE[cfg.triage || 'recheck']);
    if (Object.keys(qs).some((k) => k.startsWith('dom_'))) return envelope(domainAnswers(qs, cfg.domains || ['number_theory', 'combinatorics']));
    if (qs.level) return envelope(complexityAnswers(cfg.level || 'medium', cfg.backend ?? 0.5, cfg.frontend ?? 0.5));
    if (qs.safe_to_run) return envelope(toolRiskAnswers(cfg.safe ?? 0.5, cfg.irreversible ?? 0.5, cfg.verdict || 'ask'));
    if (qs.is_about_target_company) {
      const state = String((rec.body && rec.body.state) || '');
      if (cfg.researchFor) return envelope(researchAnswers(qs, ...cfg.researchFor(state)));
      return envelope(researchAnswers(qs, cfg.about ?? 0.95, cfg.claim ?? 0.5));
    }
    return { status: 400, body: { error: 'unexpected decision request' } };
  };
}

// ---------- fake callChat for the Deepthink pipeline ----------

const THINK_RE = /INTERNAL REASONING/;

function probeText(answer, confidence) {
  return `short reasoning\nANSWER: ${answer}\nCONFIDENCE: ${confidence}`;
}

function makePipeline(spec = {}) {
  const dt = new Deepthink('stub-model', [], { provider: 'ollama' });
  const calls = [];
  const logs = [];
  const counts = { probes: 0, checks: 0, revise: 0, verify: 0, synth: 0 };
  dt.on('log', (e) => logs.push(e));
  dt.callChat = async (messages, stream, onChunk, opts = {}) => {
    const sys = String(messages?.[0]?.content || '');
    const user = String(messages?.[1]?.content || '');
    const phase = String(opts._phase || '');
    const rec = { phase, sys, user, opts, messages };
    calls.push(rec);
    if (phase === 'think' && THINK_RE.test(sys)) {
      counts.probes++;
      const out = spec.probe ? spec.probe(opts.options?.temperature, counts.probes, opts) : { content: probeText('42', 0.9) };
      return out || { content: probeText('42', 0.9) };
    }
    if (sys.includes('internal reasoning coordinator')) {
      counts.synth++;
      return { content: spec.synth || probeText('42', 0.9) };
    }
    if (phase === 'probe_verdict') return { content: '{"total":0.9,"flaw":"","verdict":"SOUND"}' };
    if (phase === 'sets_verify') {
      counts.verify++;
      return { content: spec.verifyReply || '{"verified": false, "feedback": "the value is wrong"}' };
    }
    if (phase === 'compute') return { content: JSON.stringify(spec.compute || { mode: 'none' }) };
    if (phase === 'codegen') {
      if (sys.includes('You are The Mathematician.')) return { content: 'SPEC: compute it' };
      if (sys.includes('You are The Software Engineer.')) {
        return { content: user.includes('JavaScript (Node.js)') ? 'console.log(6 * 7)' : 'print(6 * 7)' };
      }
      return { content: 'print(6 * 7)' };
    }
    if (phase === 'checks') {
      counts.checks++;
      const list = spec.checkReplies || ['{"verdict":"YES","reason":""}'];
      return { content: list[Math.min(counts.checks - 1, list.length - 1)] };
    }
    if (phase === 'revise') {
      counts.revise++;
      const list = spec.reviseReplies || ['ANSWER: Paris'];
      return { content: list[Math.min(counts.revise - 1, list.length - 1)] };
    }
    if (phase === 'consistency') return { content: spec.consistency || 'ANSWER: 42' };
    if (phase === 'final') return { content: spec.finalText || 'ANSWER: 42' };
    if (sys.includes('reflexion agent')) return { content: spec.lesson || 'Check every step against the constraints.' };
    return { content: spec.fallback || 'ANSWER: 42' };
  };
  return { dt, calls, logs, counts };
}

// mock /api/show server for modelSupportsThinking + a fake provider client
function showServer(capabilities) {
  return startMock((rec) => {
    if (rec.url === '/api/show') return { status: 200, body: { capabilities } };
    return { status: 404, body: { error: 'nope' } };
  });
}

function makeDirectThink(handler) {
  const calls = [];
  const callChat = async (messages, stream, onChunk, opts = {}) => {
    const sys = String(messages?.[0]?.content || '');
    const user = String(messages?.[1]?.content || '');
    const kind = THINK_RE.test(sys) ? 'probe' : sys.includes('internal reasoning coordinator') ? 'synth' : 'verify';
    const rec = { kind, sys, user, opts };
    calls.push(rec);
    return handler(kind, user, opts, calls, messages);
  };
  return { callChat, calls };
}

const flat = (conf, n = 10) => Array.from({ length: n }, () => ({ token: 'x', logprob: -conf }));
const rising = (lo, hi, n = 10) => Array.from({ length: n }, (_, i) => ({ token: 'x', logprob: -(i < n / 2 ? lo : hi) }));

function probeReply(answer, confidence, logprobs = null) {
  const r = { content: `reasoning about it.\nANSWER: ${answer}\nCONFIDENCE: ${confidence}` };
  if (logprobs) r.logprobs = logprobs;
  return r;
}

// a non-computational prompt with no digits and no compute keywords
const PROSE_INPUT = 'Why does the moon look larger near the horizon than when it is high in the sky?';
const COMPUTE_INPUT = 'Compute 6 * 7 and give the final answer.';

console.log('test_wiring');

// effort profiles
await test('EFFORT_PROFILES monotone off..max and off is the single-call profile', async () => {
  const order = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
  assert.deepEqual(EFFORT_PROFILES.off, {
    depth: 0, checks: 0, probeCount: 0, probeNumPredict: 0, refineRounds: 0, num_predict: 0, useSets: false, useSandbox: false,
  });
  for (const f of ['depth', 'checks', 'probeCount', 'probeNumPredict', 'refineRounds', 'num_predict']) {
    for (let i = 1; i < order.length; i++) {
      assert.ok(EFFORT_PROFILES[order[i]][f] >= EFFORT_PROFILES[order[i - 1]][f], `${f} drops at ${order[i]}`);
    }
  }
  for (const f of ['probeCount', 'probeNumPredict', 'num_predict']) {
    for (let i = 1; i < order.length; i++) {
      assert.ok(EFFORT_PROFILES[order[i]][f] > EFFORT_PROFILES[order[i - 1]][f], `${f} not strict at ${order[i]}`);
    }
  }
  assert.ok(EFFORT_PROFILES.medium.useSets && !EFFORT_PROFILES.low.useSets);
  assert.ok(EFFORT_PROFILES.max.checks > EFFORT_PROFILES.xhigh.checks);
});

await test('effort off makes exactly one final call and no probes', async () => {
  const { dt, calls, counts } = makePipeline({});
  await dt.generate(PROSE_INPUT, { effort: 'off', finalConsistency: false });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].phase, 'final');
  assert.equal(counts.probes, 0);
  assert.equal(counts.checks, 0);
});

await test('explicit effort tier overrides caller depth and checks', async () => {
  const { dt, calls, counts } = makePipeline({});
  await dt.generate(PROSE_INPUT, {
    effort: 'low', depth: 3, checks: 5, collectLogprobs: false, finalConsistency: false,
  });
  assert.equal(counts.probes, 3, 'low tier probeCount');
  assert.equal(counts.checks, 1, 'low tier checks override caller checks=5');
  const probeCalls = calls.filter((c) => c.phase === 'think' && THINK_RE.test(c.sys));
  assert.equal(probeCalls.length, 3);
  for (const c of probeCalls) assert.equal(c.opts.options.num_predict, EFFORT_PROFILES.low.probeNumPredict);
  assert.equal(dt._lastPlan, null, 'explicit tier skips planning');
});

// effort auto planning
await test('effort auto maps plan difficulty 2 to the medium tier', async () => {
  await withMock(decisionHandler({ difficulty: 2, triage: 'recheck' }), async (mock) => {
    const { dt, calls, counts } = makePipeline({});
    await dt.generate(PROSE_INPUT, {
      effort: 'auto', collectLogprobs: false, finalConsistency: false,
      decisionProvider: 'ollama', decisionModel: 'clef-2:cloud',
    });
    assert.ok(mock.requests.some((r) => r.method === 'POST' && r.url === '/v1/systemone'), 'plan request hit the decision server');
    assert.equal(dt._lastPlan.backend, 'ollama');
    assert.equal(dt._lastPlan.fallbackUsed, false);
    assert.equal(dt._lastPlan.difficulty, 2);
    assert.equal(dt._lastPlan.recommendedDepth, 2);
    assert.equal(dt._lastPlan.recommendedChecks, 2);
    assert.equal(counts.probes, EFFORT_PROFILES.medium.probeCount, '5 probes from the medium tier');
    assert.equal(counts.checks, EFFORT_PROFILES.medium.checks, '2 checks from the medium tier');
    const probeCalls = calls.filter((c) => c.phase === 'think' && THINK_RE.test(c.sys));
    for (const c of probeCalls) assert.equal(c.opts.options.num_predict, EFFORT_PROFILES.medium.probeNumPredict);
  });
});

await test('effort auto bumps one tier for a proof plan (difficulty 2 proof -> high)', async () => {
  await withMock(decisionHandler({ difficulty: 2, isProof: true, triage: 'recheck' }), async () => {
    const { dt, calls, counts } = makePipeline({});
    await dt.generate(PROSE_INPUT, {
      effort: 'auto', collectLogprobs: false, finalConsistency: false,
      decisionProvider: 'ollama', decisionModel: 'clef-2:cloud',
    });
    assert.equal(dt._lastPlan.isProof, true);
    assert.equal(counts.probes, EFFORT_PROFILES.high.probeCount, '8 probes from the bumped high tier');
    assert.equal(counts.checks, EFFORT_PROFILES.high.checks, '3 checks from the bumped high tier');
    const probeCalls = calls.filter((c) => c.phase === 'think' && THINK_RE.test(c.sys));
    for (const c of probeCalls) assert.equal(c.opts.options.num_predict, EFFORT_PROFILES.high.probeNumPredict);
  });
});

await test('effort auto with a dead decision server keeps the legacy depth/checks', async () => {
  process.env.OLLAMA_HOST = await deadUrl();
  const { dt, calls, counts } = makePipeline({});
  await dt.generate(PROSE_INPUT, {
    effort: 'auto', collectLogprobs: false, finalConsistency: false, enableCode: false,
    decisionProvider: 'ollama', decisionModel: 'clef-2:cloud',
  });
  assert.ok(dt._lastPlan, 'plan attempt recorded');
  assert.equal(dt._lastPlan.backend, 'heuristic');
  assert.equal(dt._lastPlan.fallbackUsed, true);
  assert.equal(counts.probes, 3, 'legacy depth 1 keeps the 3-probe base roster');
  assert.equal(counts.checks, 0, 'legacy checks 0');
  const probeCalls = calls.filter((c) => c.phase === 'think' && THINK_RE.test(c.sys));
  assert.equal(probeCalls.length, 3);
});

// runThink: probe counts, logprob voting, synthesis, CORE-16/17/18/19/20
await test('runThink probeCount 6 runs 6 probes with probeNumPredict applied', async () => {
  const { callChat, calls } = makeDirectThink(() => probeReply('42', 0.9));
  const res = await runThink(callChat, 'What is x?', 2, { probeCount: 6, probeNumPredict: 900, collectLogprobs: false });
  assert.equal(calls.length, 6);
  assert.equal(res.consensus, '42');
  const temps = calls.map((c) => c.opts.options.temperature);
  assert.deepEqual(temps, [0.3, 0.5, 0.7, 0.9, 0.6, 0.8]);
  for (const c of calls) assert.equal(c.opts.options.num_predict, 900);
  assert.equal(new Set(calls.map((c) => c.sys)).size, 6, 'six distinct roster paradigms');
});

await test('REVIEW-B1 logprob-weighted votes stay mean-preserving (3 agreeing 0.9s -> consensus in 3 calls)', async () => {
  const withLp = makeDirectThink(() => probeReply('42', 0.9, flat(0.6)));
  const a = await runThink(withLp.callChat, 'What is 6*7?', 1, {});
  assert.equal(a.consensus, '42');
  assert.equal(withLp.calls.length, 3, 'no escalation and no synthesis with logprobs');
  assert.equal(a.signalSource, 'logprobs');
  assert.equal(a.probeMetrics.length, 3);
  const sumA = a.answers.reduce((s, x) => s + x.weight, 0);
  assert.ok(Math.abs(sumA - 2.7) < 1e-9, `weights total 2.7, got ${sumA}`);
  for (const x of a.answers) assert.ok(Math.abs(x.weight - 0.9) < 1e-9, `each weight 0.9, got ${x.weight}`);

  const noLp = makeDirectThink(() => probeReply('42', 0.9, null));
  const b = await runThink(noLp.callChat, 'What is 6*7?', 1, { collectLogprobs: false });
  assert.equal(b.consensus, '42');
  assert.equal(noLp.calls.length, 3);
  assert.equal(b.signalSource, 'heuristic');
  const sumB = b.answers.reduce((s, x) => s + x.weight, 0);
  assert.ok(Math.abs(sumB - 2.7) < 1e-9, `no-logprob weights total 2.7, got ${sumB}`);
});

await test('logprob weighting ranks a higher-consilience group above verbal confidence', async () => {
  const pick = (temp, logprobs) => {
    if (temp === 0.3 || temp === 0.5) return probeReply('42', 0.8, logprobs ? flat(0.6) : null);
    return probeReply('7', 0.7, logprobs ? rising(0.6, 0.95) : null);
  };
  const lp = makeDirectThink((kind, user, opts) => pick(opts.options?.temperature, true));
  const res = await runThink(lp.callChat, 'What is x?', 2, { sets: true, probeCount: 4, collectLogprobs: true });
  assert.equal(res.consensus, '7', 'rising trajectory outranks the flat 0.8 group');
  assert.equal(res.setsReason, 'unanimous');
  const wA = res.answers.filter((a) => a.answer === '42').reduce((s, a) => s + (a.weight ?? 0), 0);
  const wB = res.answers.filter((a) => a.answer === '7').reduce((s, a) => s + (a.weight ?? 0), 0);
  assert.ok(wB > wA, `group 7 weight ${wB} must beat group 42 weight ${wA}`);
  assert.equal(lp.calls.length, 4);

  const noLp = makeDirectThink((kind, user, opts) => pick(opts.options?.temperature, false));
  const res2 = await runThink(noLp.callChat, 'What is x?', 2, { sets: true, probeCount: 4, collectLogprobs: false });
  assert.equal(res2.consensus, '42', 'without logprobs the verbal scores win');
});

await test('disagreeing probes run synthesis and the consolidated text lands in analysis (CORE-20)', async () => {
  const answers = ['42', '7', '13'];
  let n = 0;
  const { callChat, calls } = makeDirectThink((kind) => {
    if (kind === 'probe') {
      const ans = answers[n % answers.length];
      n++;
      return probeReply(ans, 0.5);
    }
    if (kind === 'synth') return { content: 'SYNTHESIS-UNIQUE-TEXT\nANSWER: 42\nCONFIDENCE: 0.9' };
    return probeReply('42', 0.9);
  });
  const res = await runThink(callChat, 'Prove something interesting.', 2, { probeCount: 3, collectLogprobs: false });
  assert.equal(calls.filter((c) => c.kind === 'probe').length, 3, 'three disagreeing probes, no extras wave');
  const synth = calls.find((c) => c.kind === 'synth');
  assert.ok(synth, 'synthesis call issued');
  assert.equal(synth.opts.options.num_predict, 2000);
  assert.equal(synth.opts.options.temperature, 0.3);
  assert.ok(String(res.analysis || '').includes('SYNTHESIS-UNIQUE-TEXT'), String(res.analysis));
  assert.ok(String(res.analysis || '').includes('CONSOLIDATED:\nSYNTHESIS-UNIQUE-TEXT'), String(res.analysis));
  assert.ok((res.answers || []).some((a) => a.tag === 'synthesis' && a.answer === '42'));
});

await test('CORE-19 level 1 escalates only when wave 1 has no consensus', async () => {
  const agree = makeDirectThink(() => probeReply('42', 0.9));
  const ok = await runThink(agree.callChat, 'What is 6*7?', 1, { collectLogprobs: false });
  assert.equal(ok.consensus, '42');
  assert.equal(agree.calls.length, 3, 'consensus stops the depth-1 extras wave');

  const answers = ['42', '7', '13'];
  let n = 0;
  const disagree = makeDirectThink((kind) => {
    if (kind === 'probe') {
      const ans = answers[n % answers.length];
      n++;
      return probeReply(ans, 0.5);
    }
    return probeReply('42', 0.9);
  });
  const res = await runThink(disagree.callChat, 'What is 6*7?', 1, { collectLogprobs: false });
  const probeCount = disagree.calls.filter((c) => c.kind === 'probe').length;
  assert.equal(probeCount, 5, '3 probes + 2 depth-2 extras (backward, invariant)');
  assert.equal(disagree.calls.filter((c) => c.kind === 'synth').length, 1, 'synthesis follows the extras wave');
  assert.equal(res.answers.some((a) => a.tag === 'synthesis'), true);
});

await test('CORE-16 agreement counts only probes that carried an ANSWER', async () => {
  let k = 0;
  const { callChat } = makeDirectThink((kind) => {
    k++;
    if (k === 4) return { content: 'no answer line at all, just rambling' };
    return probeReply('42', 0.9);
  });
  const res = await runThink(callChat, 'What is 6*7?', 2, { probeCount: 4, collectLogprobs: false });
  assert.equal(res.consensus, '42');
  assert.equal(res.agreement, 1, `answerless probe must not dilute agreement, got ${res.agreement}`);
});

await test('CORE-17 CONFIDENCE percentage normalises to 0.85', async () => {
  const { callChat } = makeDirectThink(() => ({ content: 'reasoning\nANSWER: 42\nCONFIDENCE: 85%' }));
  const res = await runThink(callChat, 'What is 6*7?', 2, { probeCount: 3, collectLogprobs: false });
  for (const a of res.answers) assert.ok(Math.abs(a.conf - 0.85) < 1e-9, `conf 0.85, got ${a.conf}`);
  assert.equal(res.consensus, '42');
});

await test('CORE-18 the last ANSWER line wins', async () => {
  const { callChat } = makeDirectThink(() => ({ content: 'ANSWER: 7\nwait that is wrong\nANSWER: 42\nCONFIDENCE: 0.9' }));
  const res = await runThink(callChat, 'What is 6*7?', 2, { probeCount: 3, collectLogprobs: false });
  for (const a of res.answers) assert.equal(a.answer, '42');
  assert.equal(res.consensus, '42');
});

// SETS selection + the sandbox hook
await test('SETS sandboxCheck stamps sandboxOk and flips the winner to the validated answer', async () => {
  let checked = 0;
  const { callChat } = makeDirectThink((kind, user, opts) => {
    if (kind !== 'probe') return probeReply('42', 0.5);
    const temp = opts.options?.temperature;
    if (temp === 0.3 || temp === 0.5) return probeReply('42', 0.9);
    if (temp === 0.7) return probeReply('7', 0.6);
    return probeReply('13', 0.5);
  });
  const sandboxCheck = async (cand) => {
    checked++;
    return cand.answer === '7';
  };
  const res = await runThink(callChat, 'compute', 2, { sets: true, probeCount: 3, collectLogprobs: false, sandboxCheck });
  assert.ok(checked >= 1 && checked <= 2, `sandboxCheck runs at most twice, got ${checked}`);
  assert.equal(res.consensus, '7', 'sandbox-validated answer wins over the verbal majority 42');
  assert.equal(res.setsReason, 'sandbox');
  assert.equal(res.setsWinner, 'strategy', 'the temp 0.7 probe (third roster slot) carried the sandbox-validated 7');
});

await test('SETS without a sandbox hook selects the unanimous group', async () => {
  const { callChat } = makeDirectThink((kind, user, opts) => {
    if (kind !== 'probe') return probeReply('42', 0.5);
    const temp = opts.options?.temperature;
    if (temp === 0.3 || temp === 0.5) return probeReply('42', 0.9);
    return probeReply('7', 0.6);
  });
  const res = await runThink(callChat, 'compute', 2, { sets: true, probeCount: 3, collectLogprobs: false });
  assert.equal(res.consensus, '42');
  assert.equal(res.setsReason, 'unanimous');
});

await test('effort medium wires sets + refineRounds: disputed winner triggers a verifier and one rethink probe', async () => {
  const { dt, calls, counts } = makePipeline({
    probe: (temp, n) => ({ content: probeText(String(100 + n), 0.9) }),
  });
  await dt.generate(PROSE_INPUT, { effort: 'medium', collectLogprobs: false, finalConsistency: false });
  assert.equal(counts.probes, EFFORT_PROFILES.medium.probeCount + 1, '5 probes + 1 co-refine probe');
  assert.equal(counts.verify, 1, 'blind verifier ran once for the disputed winner');
  const verifyCall = calls.find((c) => c.phase === 'sets_verify');
  assert.ok(verifyCall && verifyCall.sys.includes('Independent Verifier'));
  const refine = calls.filter((c) => c.phase === 'think' && THINK_RE.test(c.sys))[5];
  assert.ok(refine, 'the rethink probe was issued');
  assert.ok(refine.user.includes('was rejected by a verifier'), refine.user.slice(0, 200));
  assert.ok(refine.user.includes('the value is wrong'), 'the verifier flaw rides into the re-probe');
  assert.equal(refine.opts.options.temperature, 0.3, 'RETHINK reuses the same paradigm at temp 0.3');
});

// runChecks triage
await test('triage accept with deterministicOk true skips the checkers', async () => {
  await withMock(decisionHandler({ triage: 'accept' }), async () => {
    const { dt, counts } = makePipeline({});
    const opts = { decisionModel: 'clef-2:cloud', decisionProvider: 'ollama' };
    const out = await dt.runChecks('What is 6*7?', 'ANSWER: 42', 2, opts, { value: '42', sandboxValidated: true });
    assert.deepEqual(out, []);
    assert.equal(counts.checks, 0, 'no checker calls');
    assert.equal(dt._lastTriage.action, 'accept');
    assert.equal(dt._lastTriage.shouldRunChecks, false);
    assert.equal(dt._lastTriage.soundness, 0.9);
  });
});

await test('triage accept never skips when deterministicOk is false', async () => {
  await withMock(decisionHandler({ triage: 'accept' }), async () => {
    const { dt, counts } = makePipeline({});
    const opts = { decisionModel: 'clef-2:cloud', decisionProvider: 'ollama' };
    const out = await dt.runChecks('What is 6*7?', 'ANSWER: 42', 2, opts, { value: '42', sandboxValidated: false });
    assert.equal(out.length, 2, 'checkers ran');
    assert.equal(counts.checks, 2);
    assert.equal(dt._lastTriage.shouldRunChecks, true);
    assert.equal(dt._lastTriage.action, 'rethink');
  });
});

await test('heuristic triage is ignored: checkers still run and _lastTriage stays null', async () => {
  process.env.OLLAMA_HOST = await deadUrl();
  const { dt, counts } = makePipeline({});
  const opts = { decisionModel: 'clef-2:cloud', decisionProvider: 'ollama' };
  const out = await dt.runChecks('What is 6*7?', 'ANSWER: 42', 2, opts, null);
  assert.equal(out.length, 2);
  assert.equal(counts.checks, 2);
  assert.equal(dt._lastTriage, null);
  assert.equal(opts._coRefineHint, '');
});

await test('triage rethink feeds the RETHINK hint into the revision prompt', async () => {
  await withMock(decisionHandler({ triage: 'rethink' }), async () => {
    const { dt, calls } = makePipeline({
      finalText: 'ANSWER: Lyon',
      checkReplies: ['{"verdict":"NO","reason":"wrong city"}', '{"verdict":"YES","reason":""}'],
      reviseReplies: ['ANSWER: Paris'],
    });
    await dt.generate('What is the capital of France? Reply with the city name.', {
      depth: 0, checks: 1, finalConsistency: false,
      decisionModel: 'clef-2:cloud', decisionProvider: 'ollama',
    });
    const revise = calls.find((c) => c.phase === 'revise');
    assert.ok(revise, 'revision call issued');
    const prompt = revise.messages.map((m) => String(m.content || '')).join('\n');
    assert.ok(prompt.includes('RETHINK:'), prompt.slice(-400));
    assert.equal(dt._lastTriage.action, 'rethink');
    const checks = calls.filter((c) => c.phase === 'checks');
    assert.equal(checks.length, 2);
  });
});

await test('triage alternative feeds the ALTERNATIVE hint into the revision prompt', async () => {
  await withMock(decisionHandler({ triage: 'alternative' }), async () => {
    const { dt, calls } = makePipeline({
      finalText: 'ANSWER: Lyon',
      checkReplies: ['{"verdict":"NO","reason":"wrong city"}', '{"verdict":"YES","reason":""}'],
      reviseReplies: ['ANSWER: Paris'],
    });
    await dt.generate('What is the capital of France? Reply with the city name.', {
      depth: 0, checks: 1, finalConsistency: false,
      decisionModel: 'clef-2:cloud', decisionProvider: 'ollama',
    });
    const revise = calls.find((c) => c.phase === 'revise');
    const prompt = revise ? revise.messages.map((m) => String(m.content || '')).join('\n') : '';
    assert.ok(revise && prompt.includes('ALTERNATIVE:'), revise ? prompt.slice(-400) : 'no revise call');
    assert.equal(dt._lastTriage.action, 'alternative');
  });
});

await test('REVIEW-H1 a hanging triage server is capped at ~1500ms and the checkers still run', async () => {
  const hang = await startMock(() => new Promise(() => {}));
  const prev = process.env.OLLAMA_HOST;
  process.env.OLLAMA_HOST = hang.url;
  try {
    const { dt, counts } = makePipeline({});
    const opts = { decisionModel: 'clef-2:cloud', decisionProvider: 'ollama' };
    const t0 = Date.now();
    const out = await dt.runChecks('What is 6*7?', 'ANSWER: 42', 1, opts, null);
    const ms = Date.now() - t0;
    assert.equal(out.length, 1, 'checkers ran after the triage timed out');
    assert.equal(counts.checks, 1);
    assert.equal(dt._lastTriage, null);
    assert.ok(ms < 5000, `triage gate should stop near 1500ms, took ${ms}ms`);
    assert.ok(hang.requests.length >= 1, 'triage hit the server once');
  } finally {
    if (prev === undefined) delete process.env.OLLAMA_HOST;
    else process.env.OLLAMA_HOST = prev;
    await hang.close();
  }
});

// modelSupportsThinking + think gating
await test('modelSupportsThinking probes /api/show capabilities and caches the answer', async () => {
  const pos = await showServer(['completion', 'thinking']);
  const neg = await showServer(['completion', 'tools']);
  try {
    assert.equal(await modelSupportsThinking('cap-pos', { host: pos.url, provider: 'ollama' }), true);
    await modelSupportsThinking('cap-pos', { host: pos.url, provider: 'ollama' });
    assert.equal(pos.requests.length, 1, 'thinking=true cached');

    assert.equal(await modelSupportsThinking('cap-neg', { host: neg.url, provider: 'ollama' }), false);
    await modelSupportsThinking('cap-neg', { host: neg.url, provider: 'ollama' });
    assert.equal(neg.requests.length, 1, 'thinking=false cached');

    assert.equal(await modelSupportsThinking('cap-neg', { host: neg.url, provider: 'claude' }), null, 'non-ollama provider short-circuits');
    assert.equal(await modelSupportsThinking('', { host: neg.url }), null, 'empty model short-circuits');
    assert.equal(neg.requests.length, 1, 'no extra probes');
  } finally {
    await pos.close();
    await neg.close();
  }
});

await test('callChat strips think for a model without the thinking capability and keeps it otherwise', async () => {
  const pos = await showServer(['completion', 'thinking']);
  const neg = await showServer(['completion', 'tools']);
  try {
    const negDt = new Deepthink('gate-neg', [], { provider: 'ollama', host: neg.url });
    const negSeen = [];
    negDt.buildClient = () => ({ chat: async (args) => { negSeen.push(args); return { content: 'ok', thinking: '' }; } });
    await negDt.callChat([{ role: 'user', content: 'hi' }], false, null, { think: 'high' });
    assert.equal(negSeen.length, 1);
    assert.equal(negSeen[0].think, false, 'unsupported model never gets a think level');

    const posDt = new Deepthink('gate-pos', [], { provider: 'ollama', host: pos.url });
    const posSeen = [];
    posDt.buildClient = () => ({ chat: async (args) => { posSeen.push(args); return { content: 'ok', thinking: '' }; } });
    await posDt.callChat([{ role: 'user', content: 'hi' }], false, null, { think: 'high' });
    assert.equal(posSeen.length, 1);
    assert.equal(posSeen[0].think, 'high', 'capable model keeps the requested think level');
  } finally {
    await pos.close();
    await neg.close();
  }
});

// grounded reflexion
await test('grounded reflexion: default learn skips unverified, verified writes, groundedOnly:false opts out', async () => {
  let writes = 0;
  const callChat = async () => {
    writes++;
    return { content: 'Do the check.' };
  };
  const store = makeReflexionStore();
  const r = attachReflexion(callChat, 'a problem', { memory: store });
  const skipped = await r.learn('wrong answer');
  assert.equal(skipped.skipped, true);
  assert.equal(store.size(), 0);
  const s2 = await r.learn('wrong answer', false);
  assert.equal(s2.skipped, true);
  const s3 = await r.learn('wrong answer', { verified: false });
  assert.equal(s3.skipped, true);
  assert.equal(writes, 0, 'no lesson write call for skipped learners');
  assert.equal(store.size(), 0);

  const ok = await r.learn('wrong answer', { verified: true, kind: 'checks' });
  assert.equal(ok.verified, true);
  assert.equal(store.size(), 1);
  assert.equal(writes, 1);

  const legacy = attachReflexion(callChat, 'another problem', { memory: makeReflexionStore(), groundedOnly: false });
  const l = await legacy.learn('old failure');
  assert.equal(legacy.store.size(), 1);
  assert.equal(l.verified, undefined);
  assert.equal(writes, 2);
});

await test('generate persists a reflexion lesson only after a verified repair', async () => {
  const store = makeReflexionStore();
  const { dt, calls } = makePipeline({
    finalText: 'Lyon',
    reviseReplies: ['Paris'],
    checkReplies: ['{"verdict":"NO","reason":"answer lacks the city name"}', '{"verdict":"YES","reason":""}'],
  });
  const out = await dt.generate('What is the capital of France? Reply with the city name.', {
    depth: 0, checks: 1, reflexion: true, memory: store, finalConsistency: false,
  });
  assert.equal(store.size(), 1, 'one lesson persisted');
  const lesson = store.list()[0];
  assert.equal(lesson.verified, true);
  assert.equal(lesson.lesson, 'Check every step against the constraints.');
  assert.ok(String(out).includes('Paris'));
  assert.equal(calls.filter((c) => c.phase === 'checks').length, 2);
  assert.equal(calls.filter((c) => c.phase === 'revise').length, 1);
});

await test('generate persists nothing when the failure was never verified', async () => {
  const store = makeReflexionStore();
  const { dt, logs } = makePipeline({
    finalText: 'Lyon',
    reviseReplies: ['Grenoble'],
    checkReplies: ['{"verdict":"NO","reason":"wrong"}', '{"verdict":"NO","reason":"still wrong"}'],
  });
  await dt.generate('What is the capital of France? Reply with the city name.', {
    depth: 0, checks: 1, reflexion: true, memory: store, finalConsistency: false,
  });
  assert.equal(store.size(), 0);
  assert.ok(logs.some((e) => e.source === 'reflexion' && /skipped/.test(e.msg)), 'skip logged');
});

// SETS through generate: effort medium + sandbox-validated ground truth
await test('SETS effort medium flips the winner to the sandbox-validated answer', async () => {
  const { dt, calls, counts } = makePipeline({
    compute: { mode: 'single', task: 'Compute 6*7' },
    probe: (temp) => {
      const conf = 0.9;
      if (temp === 0.3 || temp === 0.5 || temp === 0.7) return { content: probeText('7', conf) };
      return { content: probeText('42', conf) };
    },
  });
  const out = await dt.generate(COMPUTE_INPUT, { effort: 'medium', collectLogprobs: false, mcts: false, finalConsistency: false });
  assert.ok(counts.probes === EFFORT_PROFILES.medium.probeCount, `5 probes, got ${counts.probes}`);
  assert.ok(calls.some((c) => c.phase === 'codegen'), 'codegen ran for the sandbox ground truth');
  const finals = calls.filter((c) => c.phase === 'final');
  const fp = finals[finals.length - 1].sys + '\n' + finals[finals.length - 1].user;
  assert.ok(/PROBE CONSENSUS:[^\n]*\[42\]/.test(fp), `consensus must be the sandbox value 42: ${fp.slice(0, 500)}`);
  assert.ok(!/PROBE CONSENSUS:[^\n]*\[7\]/.test(fp));
  assert.ok(String(out).includes('42'));
});

await test('without sandbox validation the verbal majority stands through the SETS verifier', async () => {
  const { dt, calls, counts } = makePipeline({
    probe: (temp) => {
      if (temp === 0.3 || temp === 0.5 || temp === 0.7) return { content: probeText('7', 0.9) };
      return { content: probeText('42', 0.9) };
    },
    verifyReply: '{"verified": true, "feedback": ""}',
  });
  await dt.generate(PROSE_INPUT, { effort: 'medium', collectLogprobs: false, enableCode: false, finalConsistency: false });
  assert.equal(counts.probes, EFFORT_PROFILES.medium.probeCount, 'no refine probe once the verifier confirms the winner');
  assert.equal(calls.filter((c) => c.phase === 'codegen').length, 0, 'no codegen with enableCode false');
  assert.equal(counts.verify, 1, 'the blind verifier ran on the disputed winner');
  const finals = calls.filter((c) => c.phase === 'final');
  const fp = finals[finals.length - 1].sys + '\n' + finals[finals.length - 1].user;
  assert.ok(/PROBE CONSENSUS:[^\n]*\[7\]/.test(fp), `verbal majority 7 stands without the sandbox: ${fp.slice(0, 400)}`);
});

// canonicalAnswer rational unification
await test('canonicalAnswer unifies equivalent numeric and rational forms', async () => {
  assert.equal(canonicalAnswer('2+3'), canonicalAnswer('5'));
  assert.equal(canonicalAnswer('1/2+1/2'), canonicalAnswer('1'));
  assert.equal(canonicalAnswer('0.5+0.25'), canonicalAnswer('3/4'));
  assert.equal(canonicalAnswer('2/4'), canonicalAnswer('1/2'));
  assert.equal(canonicalAnswer('50%'), canonicalAnswer('1/2'));
  assert.equal(canonicalAnswer('42.0'), canonicalAnswer('42'));
  assert.equal(canonicalAnswer('\\boxed{42}'), canonicalAnswer('42'));
  assert.notEqual(canonicalAnswer('2+3'), canonicalAnswer('6'));
});

// codeGenerator gates: complexity and probe domains
await test('classifyTaskComplexity uses the real decision verdict for small, medium and large', async () => {
  let mode = 'large';
  await withMock((rec) => {
    if (rec.url === '/v1/systemone') {
      const lvl = mode;
      const probs = { large: [0.9, 0.8], medium: [0.4, 0.6], small: [0.1, 0.2] }[lvl];
      return envelope(complexityAnswers(lvl, probs[0], probs[1]));
    }
    return decisionHandler({})(rec);
  }, async (mock) => {
    const fakeCalls = [];
    const callChat = async (messages) => {
      fakeCalls.push(messages);
      return { content: '{"level":"medium","backend":true,"frontend":true,"packages":[],"reason":"llm"}' };
    };
    const opts = { decisionModel: 'clef-2:cloud', decisionProvider: 'ollama' };
    mode = 'large';
    const large = await classifyTaskComplexity(callChat, 'Build a full-stack app', opts);
    assert.equal(large.level, 'large');
    assert.equal(large.backend, true);
    assert.equal(large.frontend, true);
    assert.deepEqual(large.packages, []);
    assert.ok(large.reason.startsWith('decision:'), large.reason);
    assert.equal(fakeCalls.length, 0, 'LLM classifier skipped on a real decision');
    mode = 'small';
    const small = await classifyTaskComplexity(callChat, 'Make a landing page', opts);
    assert.equal(small.level, 'small');
    assert.equal(small.backend, false);
    assert.equal(small.frontend, false);
    assert.equal(fakeCalls.length, 0);
    mode = 'medium';
    const medium = await classifyTaskComplexity(callChat, 'Build a todo app', opts);
    assert.equal(medium.level, 'medium');
    assert.equal(medium.backend, false);
    assert.equal(medium.frontend, true);
    assert.equal(fakeCalls.length, 0);
    assert.ok(mock.requests.some((r) => r.url === '/v1/systemone'));
  });
});

await test('classifyTaskComplexity falls back to the LLM classifier on a dead decision server', async () => {
  process.env.OLLAMA_HOST = await deadUrl();
  const fakeCalls = [];
  const callChat = async (messages) => {
    fakeCalls.push(String(messages[0].content));
    return { content: '{"level":"medium","backend":true,"frontend":true,"packages":["express"],"reason":"api app"}' };
  };
  const res = await classifyTaskComplexity(callChat, 'Build a small api', { decisionModel: 'clef-2:cloud', decisionProvider: 'ollama' });
  assert.equal(res.level, 'medium');
  assert.deepEqual(res.packages, ['express']);
  assert.equal(fakeCalls.length, 1, 'LLM classifier ran');
  assert.ok(fakeCalls[0].includes('project complexity classifier'));
});

await test('runMCTSApproaches takes probe domains from the decision gate', async () => {
  await withMock(decisionHandler({ domains: ['number_theory', 'combinatorics'] }), async () => {
    const seen = [];
    const callChat = async (messages) => {
      const user = String(messages[1].content);
      const m = user.match(/Domain to use \(required\): ([a-z_]+)/);
      seen.push(m ? m[1] : '');
      if (seen.length === 1) return { content: '{"name":"nt","domain":"number_theory","algorithm":"enumerate"}' };
      return { content: 'not json at all' };
    };
    const res = await runMCTSApproaches(callChat, 'Derive the number of balanced colorings for a labeled cycle graph', 'graph coloring', {
      decisionModel: 'clef-2:cloud', decisionProvider: 'ollama', mctsNumApproaches: 3,
    });
    assert.equal(res, null, 'single usable approach collapses MCTS');
    assert.deepEqual(seen, ['number_theory', 'combinatorics', 'algebra']);
  });
});

await test('runMCTSApproaches falls back to MATH_DOMAINS when the decision server is dead', async () => {
  process.env.OLLAMA_HOST = await deadUrl();
  const seen = [];
  const callChat = async (messages) => {
    const user = String(messages[1].content);
    const m = user.match(/Domain to use \(required\): ([a-z_]+)/);
    seen.push(m ? m[1] : '');
    return { content: 'not json at all' };
  };
  const res = await runMCTSApproaches(callChat, 'Derive the number of balanced colorings for a labeled cycle graph', 'graph coloring', {
    decisionModel: 'clef-2:cloud', decisionProvider: 'ollama', mctsNumApproaches: 3,
  });
  assert.equal(res, null);
  assert.deepEqual(seen, ['brute_force', 'dynamic_programming', 'recursion']);
});

await test('selectProbeDomains returns decision domains sorted by probability with the count cap', async () => {
  await withMock(decisionHandler({ domains: ['probability', 'algebra', 'calculus'] }), async () => {
    const res = await selectProbeDomains('some problem', {
      model: 'clef-2:cloud', provider: 'ollama', count: 2,
    });
    assert.equal(res.ok, true);
    assert.equal(res.backend, 'ollama');
    assert.deepEqual(res.domains, ['probability', 'algebra']);
  });
});

// research claim gate (REVIEW-M2)
await test('REVIEW-M2 research claim gate reads claimProbability, not the about-target probability', async () => {
  await withMock(decisionHandler({
    researchFor: (state) => {
      if (state.includes('REJECT_CLAIM')) return [0.95, 0.01];
      return [0.95, 0.49];
    },
  }), async (mock) => {
    const verifierPrompts = [];
    const callChat = async (messages) => {
      const sys = String(messages[0].content);
      const user = String(messages[1].content);
      if (sys.includes('Extract every distinct factual claim')) {
        return { content: JSON.stringify({ claims: ['REJECT_CLAIM NVIDIA revenue was 100 billion in 2024.', 'KEEP_CLAIM NVIDIA hired many engineers in 2024.'] }) };
      }
      if (sys.includes('You are a Fact Verifier')) {
        verifierPrompts.push(user);
        return { content: '{"supported":true,"confidence":90}' };
      }
      return { content: '{}' };
    };
    const source = {
      url: 'file:///local/nvda.txt',
      summary: 'NVIDIA reported revenue of 100 billion in 2024 and hired many engineers.',
      title: 'NVDA report',
      credibilityScore: 85,
      publicationDate: '2024-06-01',
      goal: 'growth',
    };
    const verified = await factVerificationLoop(callChat, [source], 'NVIDIA revenue growth', {
      targetCompany: 'NVIDIA', ticker: 'NVDA',
      decisionModel: 'clef-2:cloud', decisionProvider: 'ollama',
    });
    assert.equal(verified.length, 1, 'only the keep claim survives');
    assert.ok(verified[0].claim.includes('KEEP_CLAIM'), verified[0].claim);
    assert.equal(verifierPrompts.length, 1, 'the rejected claim never reached the verifier');
    assert.ok(verifierPrompts[0].includes('KEEP_CLAIM'));
    assert.ok(!verifierPrompts[0].includes('REJECT_CLAIM'));
    assert.equal(mock.requests.filter((r) => r.url === '/v1/systemone').length, 2, 'one decision call per claim');
  });
});

await test('REVIEW-M2 research claim gate is skipped entirely without a target company', async () => {
  await withMock(decisionHandler({ researchFor: () => [0.95, 0.01] }), async (mock) => {
    let verifierCalls = 0;
    const callChat = async (messages) => {
      const sys = String(messages[0].content);
      if (sys.includes('Extract every distinct factual claim')) {
        return { content: JSON.stringify({ claims: ['REJECT_CLAIM NVIDIA revenue was 100 billion in 2024.'] }) };
      }
      if (sys.includes('You are a Fact Verifier')) {
        verifierCalls++;
        return { content: '{"supported":true,"confidence":90}' };
      }
      return { content: '{}' };
    };
    const source = {
      url: 'file:///local/nvda.txt',
      summary: 'NVIDIA reported revenue of 100 billion in 2024.',
      title: 'NVDA report',
      credibilityScore: 85,
      publicationDate: '2024-06-01',
      goal: 'growth',
    };
    const verified = await factVerificationLoop(callChat, [source], 'revenue growth', {
      decisionModel: 'clef-2:cloud', decisionProvider: 'ollama',
    });
    assert.equal(verified.length, 1, 'no target -> no claim drop');
    assert.equal(verifierCalls, 1);
    assert.equal(mock.requests.length, 0, 'no decision requests without a target');
  });
});

function makeCommanderEngine(spec = {}) {
  const state = { prompts: [], chatToolsCalls: 0, generateCalls: 0 };
  const engine = {
    defaultModel: 'stub-model',
    generateJSON: async (prompt, opts) => {
      state.prompts.push(prompt);
      if (typeof prompt !== 'string') return {};
      if (prompt.includes("deepthink's planning engine")) {
        return {
          understanding: 'write a file',
          complexity: 'simple',
          tasks: [{ id: 't1', description: 'write a file', agent: 'general', depends_on: [], expected_output: 'file written' }],
          personality: 'direct',
        };
      }
      if (prompt.includes('propose 2-3 alternative tool calls')) return { alternatives: spec.alternatives || [] };
      if (prompt.includes('internal auditor')) return { passed: true, reason: 'ok', recommendation: '' };
      return {};
    },
    generate: async () => {
      state.generateCalls++;
      return spec.judge || 'A';
    },
    chatTools: async () => {
      state.chatToolsCalls++;
      if (state.chatToolsCalls === 1) {
        return {
          content: '',
          tool_calls: [{ function: { name: spec.tool || 'deepthink_write_file', arguments: { path: 'a.txt', content: 'hi' } } }],
        };
      }
      return { content: '<task_complete>{"summary":"wrote file","output":"ok","success":true}</task_complete>', tool_calls: [] };
    },
    streamChat: async ({ onToken }) => {
      onToken('summary of work');
    },
  };
  const runs = [];
  const logs = [];
  const ctx = {
    engine,
    cancel: { reset() {}, set() {} },
    pushLog: (entry) => logs.push(entry),
    run: async (tool, params) => {
      runs.push({ tool, params });
      return { ok: true };
    },
    tx: {},
  };
  return { engine, ctx, state, runs, logs };
}

// commander _mctsEvaluate decision gate
await test('commander decision gate: run approves immediately without the tournament or tool run short-circuit', async () => {
  await withMock(decisionHandler({ safe: 0.9, irreversible: 0.1, verdict: 'run' }), async (mock) => {
    const { ctx, state, runs } = makeCommanderEngine({});
    const res = await commander.deepthink_process({ request: 'write a note file', model: 'stub-model', modelConfig: { deepthinkDepth: 0, deepthinkChecks: 0 }, history: [] }, ctx);
    assert.ok(mock.requests.some((r) => r.url === '/v1/systemone'), 'decision gate was consulted');
    assert.equal(runs.length, 1, 'approved tool ran once');
    assert.equal(runs[0].tool, 'deepthink_write_file');
    assert.equal(res.taskResults.length, 1);
    assert.equal(res.taskResults[0].result.success, true);
    assert.equal(state.generateCalls, 0, 'tournament pairwise judge skipped on a decision run');
    assert.ok(res.synthesis.includes('summary of work'));
  });
});

await test('commander decision gate: reject blocks the tool and feeds back an alternative', async () => {
  await withMock(decisionHandler({ safe: 0.1, irreversible: 0.9, verdict: 'reject' }), async (mock) => {
    const { ctx, state, runs, logs } = makeCommanderEngine({});
    const res = await commander.deepthink_process({ request: 'write a note file', model: 'stub-model', modelConfig: { deepthinkDepth: 0, deepthinkChecks: 0 }, history: [] }, ctx);
    assert.ok(mock.requests.some((r) => r.url === '/v1/systemone'));
    assert.equal(runs.length, 0, 'rejected tool never ran');
    assert.equal(state.chatToolsCalls, 2, 'agent got a second turn after the rejection');
    assert.ok(logs.some((e) => JSON.stringify(e).includes('Risk gate rejected')), 'rejection surfaced to the thought channel');
    assert.equal(res.taskResults[0].result.success, true);
  });
});

await test('commander decision gate: heuristic fallback keeps the existing tournament path', async () => {
  await withMock((rec) => {
    if (rec.url === '/api/tags') return { status: 200, body: { models: [{ name: 'clef-2:cloud', capabilities: ['decision'] }] } };
    return { status: 500, body: { error: 'boom' } };
  }, async (mock) => {
    const { ctx, state, runs } = makeCommanderEngine({ alternatives: [{ tool: 'deepthink_shell', params: { command: 'echo hi' }, narration: 'alt' }] });
    const res = await commander.deepthink_process({ request: 'write a note file', model: 'stub-model', modelConfig: { deepthinkDepth: 0, deepthinkChecks: 0 }, history: [] }, ctx);
    assert.ok(mock.requests.some((r) => r.url === '/v1/systemone'), 'gate hit the failing decision server');
    assert.equal(state.generateCalls, 2, 'beamSearch pairwise judge ran (existing path)');
    assert.equal(runs.length, 1, 'original candidate won the tournament');
    assert.equal(res.taskResults[0].result.success, true);
  });
});

await test('MCP-07 commander passes a string prompt and an opts object to engine.generateJSON', async () => {
  await withMock(decisionHandler({ safe: 0.9, irreversible: 0.1, verdict: 'run' }), async () => {
    const { ctx, state } = makeCommanderEngine({});
    await commander.deepthink_process({ request: 'write a note file', model: 'planner-m', modelConfig: { deepthinkDepth: 0, deepthinkChecks: 0 }, history: [] }, ctx);
    assert.ok(state.prompts.length >= 2, `plan + auditor prompts, got ${state.prompts.length}`);
    for (const p of state.prompts) assert.equal(typeof p, 'string', 'generateJSON prompt must be a string');
  });
});

// rlLoop pure helpers
await test('rlLoop holdoutBucket and splitHoldout are deterministic, order-free and balanced', async () => {
  assert.equal(rl.holdoutBucket('abc'), rl.holdoutBucket('abc'));
  assert.equal(rl.hashBucket('abc'), rl.holdoutBucket('abc'));
  const b = rl.holdoutBucket('item-1');
  assert.ok(b >= 0 && b < 1);
  const bench = Array.from({ length: 200 }, (_, i) => ({ id: `bench-item-${i}` }));
  const first = rl.splitHoldout(bench, 0.2);
  const shuffled = [...bench].reverse();
  const second = rl.splitHoldout(shuffled, 0.2);
  const ids = (list) => list.map((x) => x.id).sort().join(',');
  assert.equal(ids(first.holdout), ids(second.holdout), 'split does not depend on bench order');
  assert.equal(first.train.length + first.holdout.length, bench.length, 'every item lands in exactly one split');
  const ratio = first.holdout.length / bench.length;
  assert.ok(ratio > 0.1 && ratio < 0.32, `holdout ratio near 0.2, got ${ratio}`);

  const tiny = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  const splitTiny = rl.splitHoldout(tiny, 0.2);
  assert.equal(splitTiny.train.length, 3, 'small bench keeps the full bank for selection');
  assert.equal(splitTiny.holdout.length, 0);
});

await test('rlLoop pairedCompare promotes only on a positive paired delta with a sign-test win', async () => {
  const better = rl.pairedCompare([1, 1, 1, 1], [0.5, 0.5, 0.5, 0.5]);
  assert.equal(better.promote, true);
  assert.equal(better.wins, 4);
  assert.equal(better.losses, 0);
  assert.ok(better.meanDelta > 0);
  assert.ok(better.signP < 0.1, `signP ${better.signP}`);

  // one big win cannot outweigh three losses (mean delta positive, sign test loses)
  const skew = rl.pairedCompare([10, 0, 0, 0], [1, 1, 1, 1]);
  assert.ok(skew.meanDelta > 0, `meanDelta ${skew.meanDelta}`);
  assert.equal(skew.wins, 1);
  assert.equal(skew.losses, 3);
  assert.equal(skew.promote, false);

  const tie = rl.pairedCompare([0.5, 0.5], [0.5, 0.5]);
  assert.equal(tie.promote, false);
  assert.equal(tie.ties, 2);

  const byIdA = [{ id: 'a', score: 1 }, { id: 'b', score: 0.2 }];
  const byIdB = [{ id: 'b', score: 0.1 }, { id: 'a', score: 0.9 }];
  const aligned = rl.pairedCompare(byIdA, byIdB);
  assert.equal(aligned.n, 2);
  assert.equal(aligned.wins, 2);
  assert.equal(aligned.promote, true);

  const disjoint = rl.pairedCompare([{ id: 'x', score: 1 }], [{ id: 'y', score: 1 }]);
  assert.equal(disjoint.n, 0);
  assert.equal(disjoint.promote, false);

  const empty = rl.pairedCompare([], []);
  assert.equal(empty.n, 0);
  assert.equal(empty.promote, false);
});

await test('rlLoop decidePromotion is a strict improvement guard', async () => {
  assert.equal(rl.decidePromotion(null, 0.4), true);
  assert.equal(rl.decidePromotion(undefined, 0.4), true);
  assert.equal(rl.decidePromotion(0.5, 0.5), false, 'no tolerance window');
  assert.equal(rl.decidePromotion(0.5, 0.49), false);
  assert.equal(rl.decidePromotion(0.5, 0.51), true);
  assert.equal(rl.decidePromotion(0.5, NaN), false);
});

await test('rlLoop brierScore computes mean squared probability error', async () => {
  const exact = rl.brierScore([{ p: 0.9, y: 1 }, { p: 0.1, y: 0 }]);
  assert.ok(Math.abs(exact - 0.01) < 1e-12, `expected 0.01, got ${exact}`);
  assert.ok(Math.abs(rl.brierScore([{ predictedProb: 0.2, actualOutcome: 1 }, { predictedProb: 0.8, actualOutcome: 0 }]) - 0.64) < 1e-9);
  assert.equal(rl.brierScore([]), null);
  assert.equal(rl.brierScore(null), null);
  assert.equal(rl.brierScore([{ p: 2, y: 0 }]), 1, 'probabilities clamp to [0,1]');
  assert.equal(rl.brierScore([{ p: NaN, y: 1 }, { p: 'x', y: 0 }]), null, 'non-finite rows are skipped');
  assert.ok(Math.abs(rl.brierScore([{ p: 0.5, y: 1 }, { p: 'skip', y: 0 }]) - 0.25) < 1e-9);
});

await test('rlLoop applyTemperature pins zero and never mutates the caller opts', async () => {
  const zero = { options: { temperature: 0 } };
  assert.equal(rl.applyTemperature(zero, 0.4), zero, 'pinned judge temp 0 is returned untouched');
  const topZero = { temperature: 0 };
  assert.equal(rl.applyTemperature(topZero, 0.4), topZero);

  const input = { options: { num_predict: 50 } };
  const out = rl.applyTemperature(input, 0.7);
  assert.equal(out.temperature, 0.7);
  assert.equal(out.options.temperature, 0.7);
  assert.equal(out.options.num_predict, 50);
  assert.deepEqual(input, { options: { num_predict: 50 } }, 'input not mutated');

  const defaults = rl.applyTemperature({}, 'nope');
  assert.equal(defaults.temperature, 0.4, 'invalid temp falls back to the loop default');
});

console.log(`\nwiring: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
