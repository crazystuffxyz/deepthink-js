// tests/test_auxRegression.js — regression coverage for the Phase 1 aux/research fixes
'use strict';

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import runDeepResearch, {
  sanitizeHtml, mdToHtml, mdToJson, formatReport, verificationAgent, scoreCredibility,
  buildRefMap, mergeDuplicateClaims, critiqueAndRepairLoop, sourceFidelityVerifier, resolveLocalFile,
} from '../dist/thinking/researchAgent.js';
import { TraceStore } from '../dist/thinking/trace.js';
import { Deepthink } from '../dist/thinking/deepthink.js';
import { SourceFidelityIssueSchema, SourceFidelitySchema } from '../dist/parse/llmSchemas.js';
import { parseJsonSafe } from '../dist/parse/json.js';
import { makeStore } from '../dist/thinking/memory.js';
import { verifyBenchKeys, BENCH, OOD_BENCH, numericScore } from '../dist/thinking/benchmarkSet.js';
import { scoreOne } from '../dist/thinking/evolvedScoring.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

let pass = 0, fail = 0;
async function test(label, fn) {
  try { await fn(); console.log(`  ok  ${label}`); pass++; }
  catch (e) { console.log(`  FAIL ${label}\n      ${e.message}`); fail++; }
}

console.log('test_auxRegression');

// ---- AUX-01: mdToHtml / sanitizeHtml allowlist ----

await test('AUX-01 sanitizeHtml strips script/style/iframe subtrees and slash-tag payloads', () => {
  const out = sanitizeHtml('<p>before</p><script>alert(1)</script><iframe src="https://evil.example">frame</iframe><style>body{color:red}</style><p>after</p>');
  assert.ok(!/<script/i.test(out), out);
  assert.ok(!/<iframe/i.test(out), out);
  assert.ok(!/<style/i.test(out), out);
  assert.ok(!out.includes('alert(1)'), out);
  assert.ok(!out.includes('frame'), out);
  assert.ok(!out.includes('color:red'), out);
  assert.ok(out.includes('<p>before</p>'), out);
  assert.ok(out.includes('<p>after</p>'), out);
  const slash = sanitizeHtml('<p>ok</p><img/src=x onerror=alert(1)><iframe/src=javascript:alert(2)>');
  assert.equal(slash, '<p>ok</p>');
});

await test('AUX-01 mdToHtml drops script, img onerror, svg onload and slash-tag payloads', () => {
  const out = mdToHtml('Hello <script>alert(1)</script> and <img src=x onerror=alert(2)> and <svg onload=alert(3)> and <img/src=y onerror=alert(4)>');
  assert.ok(!/<script/i.test(out), out);
  assert.ok(!/<img/i.test(out), out);
  assert.ok(!/<svg/i.test(out), out);
  assert.ok(!/<[^>]*\son\w+\s*=/i.test(out), out);
  assert.ok(out.includes('Hello'), out);
});

await test('AUX-01 mdToHtml drops javascript: hrefs (plain and entity-obfuscated), keeps safe hrefs', () => {
  const mdJs = mdToHtml('[x](javascript:alert(1))');
  assert.ok(!/href\s*=\s*"javascript/i.test(mdJs), mdJs);
  const obf = mdToHtml('<a href="java&#x09;script:alert(1)">y</a>');
  assert.ok(!/href\s*=/i.test(obf), obf);
  assert.ok(obf.includes('>y</a>'), obf);
  const good = mdToHtml('[ok](https://example.com/a?x=1&y=2)');
  assert.ok(good.includes('href="https://example.com/a?x=1&amp;y=2"'), good);
  const hash = mdToHtml('<a href="#sec">jump</a>');
  assert.ok(hash.includes('href="#sec"'), hash);
});

await test('AUX-01 event attributes are stripped while allowed tags survive', () => {
  const out = mdToHtml('<p onclick="alert(1)">hi</p><a href="https://ok.example" onmouseover="x()">link</a>');
  assert.ok(out.includes('<p>hi</p>'), out);
  assert.ok(!/onclick|onmouseover/i.test(out), out);
  assert.ok(out.includes('<a href="https://ok.example">link</a>'), out);
});

await test('AUX-01 unclosed script swallows the rest of the document', () => {
  const out = sanitizeHtml('<p>safe</p><script>alert(1)');
  assert.ok(out.includes('<p>safe</p>'), out);
  assert.ok(!out.includes('alert'), out);
});

await test('AUX-01 normal markdown still renders through mdToHtml and formatReport', () => {
  const md = '## Head\n\n**Bold** and [Source 1, Source 2].\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n- one\n- two\n\n`code`';
  const html = mdToHtml(md);
  assert.ok(html.includes('<h2>Head</h2>'), html);
  assert.ok(html.includes('<strong>Bold</strong>'), html);
  assert.ok(html.includes('[Source 1, Source 2]'), html);
  assert.ok(html.includes('<table>') && html.includes('<td>1</td>'), html);
  assert.ok(html.includes('<li>one</li>'), html);
  assert.ok(html.includes('<code>code</code>'), html);
  const viaFormat = formatReport('Body <img src=x onerror=alert(1)> [Source 1]', { outputFormat: 'html' }, 'topic', { answerType: 'analysis' }, []);
  assert.ok(!/<img/i.test(viaFormat), viaFormat);
  assert.ok(!/onerror/i.test(viaFormat), viaFormat);
  assert.ok(viaFormat.includes('[Source 1]'), viaFormat);
});

await test('AUX-01 mdToJson keeps "## " inside a fence as code and drops the References section', () => {
  const md = '# Title\n\nIntro summary.\n\n## First\n\nBody A.\n\n```\n## not a heading\n```\n\n## References\n\n[1] source one';
  const json = JSON.parse(mdToJson(md, 'topic', { answerType: 'analysis' }, [{ title: 'T1', url: 'https://a.example', site: 'a.example', year: 2026 }]));
  assert.equal(json.topic, 'topic');
  assert.equal(json.sections.length, 1);
  assert.equal(json.sections[0].title, 'First');
  assert.ok(json.sections[0].content.includes('## not a heading'), json.sections[0].content);
  assert.ok(json.summary.includes('Intro summary.'), json.summary);
  assert.equal(json.references.length, 1);
  assert.deepEqual(json.references[0], { id: 1, title: 'T1', url: 'https://a.example', source: 'a.example', date: 2026 });
  assert.ok(!JSON.stringify(json.sections).includes('source one'), JSON.stringify(json.sections));
});

await test('AUX-01 formatReport json/html/plain/markdown round trip', () => {
  const report = 'Intro line.\n\n## Section A\n\nRevenue grew 12.5% [Source 1]. <script>alert(1)</script>\n\n## References\n\n[1] (2026). *A*. a.example. https://a.example';
  const json = JSON.parse(formatReport(report, { outputFormat: 'json' }, 'topic', { answerType: 'analysis' }, [{ title: 'A', url: 'https://a.example', site: 'a.example', year: 2026 }]));
  assert.equal(json.sections[0].title, 'Section A');
  assert.ok(json.sections[0].content.includes('[Source 1]'), json.sections[0].content);
  const html = formatReport(report, { outputFormat: 'html' }, 'topic', {}, []);
  assert.ok(!/<script/i.test(html), html);
  assert.ok(!html.includes('alert(1)'), html);
  assert.ok(html.includes('[Source 1]'), html);
  assert.ok(!html.includes('## Section A'), html);
  assert.equal(formatReport(report, {}, 'topic', {}, []), report);
  const plain = formatReport('## Head\n\n**Bold** [Source 1]', { outputFormat: 'plain' }, 'topic', {}, []);
  assert.equal(plain, 'Head\n\nBold [Source 1]');
});

// ---- AUX-02: benchmark gold keys ----

await test('AUX-02 benchmark gold keys re-derive from first principles and score correct answers 1', async () => {
  assert.deepEqual(verifyBenchKeys(), []);
  const b01 = BENCH.find((b) => b.id === 'b01-train-meet');
  const b02 = BENCH.find((b) => b.id === 'b02-cards-21');
  const ood01 = OOD_BENCH.find((b) => b.id === 'ood-01-fair-share');
  const ood02 = OOD_BENCH.find((b) => b.id === 'ood-02-subset-sum');
  assert.equal(b01.reference.time, '16:43');
  assert.ok(Math.abs(b01.reference.distanceFromX - 60 * (1 + 240 / 140)) < 0.01, String(b01.reference.distanceFromX));
  assert.ok(Math.abs(b02.reference - 7800 / 132600) < 1e-9, String(b02.reference));
  assert.deepEqual(ood01.reference, { A: 15, B: 15, C: 15 });
  assert.ok(Math.abs(ood02.reference - 120 / 216) < 1e-9, String(ood02.reference));
  assert.equal(numericScore(b01.reference.distanceFromX, b01.reference.distanceFromX, b01.numericTolerance), 1);
  assert.equal(numericScore(b02.reference, b02.reference, b02.numericTolerance), 1);
  assert.equal(numericScore(ood02.reference, ood02.reference, ood02.numericTolerance), 1);
  const s1 = await scoreOne(null, 'The trains meet at 16:43, 162.86 km from X.', b01);
  assert.ok(s1.score >= 0.99, `b01 correct answer scored ${s1.score}`);
  const s2 = await scoreOne(null, 'The probability is 0.0588.', b02);
  assert.ok(s2.score >= 0.99, `b02 correct answer scored ${s2.score}`);
  const s3 = await scoreOne(null, 'Each friend owes $15, so A: 15, B: 15, C: 15.', ood01);
  assert.ok(s3.score >= 0.99, `ood-01 correct answer scored ${s3.score}`);
  const s4 = await scoreOne(null, 'The probability is 0.5556.', ood02);
  assert.ok(s4.score >= 0.99, `ood-02 correct answer scored ${s4.score}`);
});

// ---- AUX-03: stock spec date is computed at run time ----

async function capturePlannerPrompt(nowOpt) {
  const seen = [];
  const callChat = async (msgs) => {
    const sys = String(msgs[0]?.content || '');
    seen.push(sys);
    if (sys.includes('Strategic Answer-Format Analyst')) {
      return { content: JSON.stringify({ answerType: 'analysis', requiredFields: ['price'], timeConstraints: [], entityTypes: [], queryHints: ['nvidia price'], directAnswerTemplate: 'x' }) };
    }
    if (sys.includes('Research Strategy Architect')) throw new Error('stop-after-planner');
    return { content: '{}' };
  };
  const res = await runDeepResearch(callChat, 'Nvidia stock outlook', { mode: 'stock', ticker: 'NVDA', companyName: 'Nvidia', now: nowOpt });
  assert.equal(res.success, false, 'run should stop at the stubbed planner call');
  assert.ok(seen.length >= 2, `expected detect+planner prompts, got ${seen.length}`);
  return seen.join('\n');
}

await test('AUX-03 stock spec date comes from opts.now, never a frozen literal', async () => {
  const prompt = await capturePlannerPrompt(new Date('2030-01-15T12:00:00Z'));
  assert.ok(prompt.includes('current date: 2030-01-15'), 'injected Date not used');
  assert.ok(!prompt.includes('2026-08-10'), 'stale 2026-08-10 literal present');
  const asString = await capturePlannerPrompt('2031-07-04');
  assert.ok(asString.includes('current date: 2031-07-04'), 'ISO string not used');
  const asFn = await capturePlannerPrompt(() => new Date('2032-03-09T00:00:00Z'));
  assert.ok(asFn.includes('current date: 2032-03-09'), 'clock function not used');
});

await test('AUX-03 stock spec defaults to today and falls back on an invalid date', async () => {
  const today = new Date().toISOString().slice(0, 10);
  const prompt = await capturePlannerPrompt(undefined);
  assert.ok(prompt.includes(`current date: ${today}`), 'today missing from planner prompt');
  if (today !== '2026-08-10') assert.ok(!prompt.includes('2026-08-10'), 'stale literal present');
  const bad = await capturePlannerPrompt('not-a-date');
  assert.ok(bad.includes(`current date: ${today}`), 'invalid now should fall back to today');
});

// ---- AUX-04: hostname suffix matching for allowlists, blacklists and spam ----

await test('AUX-04 academic filter keeps www. whitelist outlets and drops subdomains of the blacklist', () => {
  const kept = verificationAgent([
    { url: 'https://www.reuters.com/markets/nvidia', title: 'Reuters', snippet: 'x'.repeat(50) },
    { url: 'https://en.wikipedia.org/wiki/Nvidia', title: 'Wiki', snippet: 'x'.repeat(50) },
    { url: 'https://arxiv.org/abs/1234', title: 'arXiv', snippet: 'x'.repeat(50) },
    { url: 'https://notreuters.com/x', title: 'fake', snippet: 'x'.repeat(50) },
  ], 0, { academicFilter: true, topic: 'nvidia' });
  const urls = kept.map((r) => r.url).sort();
  assert.deepEqual(urls, ['https://arxiv.org/abs/1234', 'https://www.reuters.com/markets/nvidia']);
});

await test('AUX-04 subdomain hosts get the QNA spam penalty like their parent domain', () => {
  const opts = { topic: 'nvidia stock outlook' };
  const snippet = 'x'.repeat(50);
  const sub = scoreCredibility({ url: 'https://zhuanlan.zhihu.com/p/123', snippet, title: 't' }, opts);
  const root = scoreCredibility({ url: 'https://zhihu.com/question/1', snippet, title: 't' }, opts);
  assert.equal(sub, root, `sub=${sub} root=${root}`);
  assert.ok(sub <= 10, `expected spam penalty, got ${sub}`);
  const cjk = scoreCredibility({ url: 'https://zhuanlan.zhihu.com/p/123', snippet, title: 't' }, { topic: '英伟达股票分析报告' });
  assert.ok(cjk > sub, `CJK topic should skip the spam penalty: cjk=${cjk} sub=${sub}`);
});

// ---- AUX-05 / AUX-23 / AUX-24: shared ref map, fidelity labels, title fallback ----

function mergedNodes() {
  return [
    { claim: 'Diluted EPS came in at 6.53 for the year', url: 'https://a.example/eps', title: 'EPS report', citation: { data: { title: 'EPS report' } }, publicationDate: '2026-01-01' },
    { claim: 'Revenue reached 46 billion dollars', url: 'https://b.example/rev', title: 'Revenue report', citation: { data: { title: 'Revenue report' } }, publicationDate: '2026-02-01' },
    { claim: 'Diluted EPS 6.53 reported again', url: 'https://c.example/eps', title: 'EPS second', citation: { data: { title: 'EPS second' } }, publicationDate: '2026-03-01' },
  ];
}

await test('AUX-05 buildRefMap assigns ids in merged-node order', () => {
  const deduped = mergeDuplicateClaims(mergedNodes());
  assert.equal(deduped.length, 2);
  const refMap = buildRefMap(deduped);
  assert.equal(refMap.get('https://a.example/eps').id, 1);
  assert.equal(refMap.get('https://c.example/eps').id, 2);
  assert.equal(refMap.get('https://b.example/rev').id, 3);
});

await test('AUX-05 critiqueAndRepairLoop restores citations using the writer ref ids', async () => {
  const nodes = mergedNodes();
  const refMap = buildRefMap(mergeDuplicateClaims(nodes));
  const report = 'EPS discussion [Source 1]. Missing tag sentence here.';
  let restoreUser = '';
  let repairUser = '';
  const callChat = async (msgs) => {
    const sys = String(msgs[0]?.content || '');
    const user = String(msgs[1]?.content || '');
    if (sys.includes('Domain Classification')) return { content: JSON.stringify({ domain: 'Finance', subdomain: 'Equities', expertPersona: 'expert', keyRigorStandards: [], commonErrors: [] }) };
    if (sys.includes('Forensic Source Fidelity Auditor')) return { content: JSON.stringify({ issues: [], totalChecked: 3, fidelityScore: 100 }) };
    if (sys.includes('Formal Mathematical and Logical Consistency Auditor')) {
      return { content: JSON.stringify({ issues: [{ location: 'x', severity: 'minor', type: 'other', description: 'a', correction: 'b' }, { location: 'y', severity: 'minor', type: 'other', description: 'c', correction: 'd' }], hasMathContent: true, mathRigorScore: 80 }) };
    }
    if (sys.includes('formal peer review')) return { content: JSON.stringify({ overallAssessment: 'accept', issues: [], strengths: [], missingTopics: [] }) };
    if (sys.includes("Devil's Advocate")) return { content: JSON.stringify({ vulnerabilities: [], weakestArgument: '', alternativeConclusion: '', overallVulnerabilityScore: 0 }) };
    if (sys.includes('Constrained Research Report Editor')) { repairUser = user; return { content: report }; }
    if (sys.includes('citation restorer')) { restoreUser = user; return { content: report + ' Restored [Source 2] and [Source 3].' }; }
    return { content: '' };
  };
  const res = await critiqueAndRepairLoop(callChat, report, nodes, 'Nvidia', { maxCritiqueLoops: 1, critiqueThreshold: 2 }, null, refMap);
  assert.ok(repairUser.includes('ISSUE 1'), 'repair agent should have run');
  const idx2 = restoreUser.indexOf('[Source 2] backs these claims:');
  const idx3 = restoreUser.indexOf('[Source 3] backs these claims:');
  assert.ok(idx2 >= 0 && idx3 >= 0, `restore prompt missing evidence blocks: ${restoreUser.slice(0, 240)}`);
  const seg2 = restoreUser.slice(idx2, idx3 > idx2 ? idx3 : idx2 + 200);
  const seg3 = restoreUser.slice(idx3, idx3 + 200);
  assert.ok(seg2.includes('Diluted EPS came in at 6.53'), `source 2 should carry the merged EPS claim, got: ${seg2}`);
  assert.ok(!seg2.includes('Revenue reached'), `source 2 must not map to B's claim: ${seg2}`);
  assert.ok(seg3.includes('Revenue reached 46 billion'), `source 3 should map to B's claim, got: ${seg3}`);
  assert.ok(res.report.includes('[Source 2]') && res.report.includes('[Source 3]'), res.report);
  assert.ok(res.critiqueHistory.length >= 1);
});

await test('AUX-23 sourceFidelityVerifier labels claims with real ref ids and adds locators', async () => {
  const nodes = mergedNodes();
  const refMap = buildRefMap(mergeDuplicateClaims(nodes));
  let promptUser = '';
  const callChat = async (msgs) => {
    promptUser = String(msgs[1]?.content || '');
    return { content: JSON.stringify({ issues: [{ claimIndex: 2, severity: 'major', type: 'overreach', description: 'too far', suggestion: 'soften' }], totalChecked: 3, fidelityScore: 70 }) };
  };
  const res = await sourceFidelityVerifier(callChat, 'REPORT BODY', nodes, {}, refMap);
  assert.ok(promptUser.includes('CLAIM[1]: Diluted EPS came in at 6.53 for the year (citing [Source 1])'), promptUser.slice(0, 500));
  assert.ok(promptUser.includes('CLAIM[2]: Revenue reached 46 billion dollars (citing [Source 3])'), promptUser.slice(0, 500));
  assert.ok(promptUser.includes('CLAIM[3]: Diluted EPS 6.53 reported again (citing [Source 2])'), promptUser.slice(0, 500));
  assert.ok(!/citing source \d/.test(promptUser), 'old index-based label still present');
  assert.equal(res.issues.length, 1);
  assert.equal(res.issues[0].location, 'Revenue reached 46 billion dollars');
});

await test('AUX-24 buildRefMap never uses the whole citedSummary as a title', () => {
  const summary = 'This is a very long source summary paragraph. '.repeat(20);
  const refMap = buildRefMap([{ url: 'https://example.com/', claim: 'x', citedSummary: summary, title: '', publicationDate: '2026-01-01' }]);
  const ref = refMap.get('https://example.com/');
  assert.ok(ref.title.length > 0 && ref.title.length <= 120, `title length ${ref.title.length}`);
  assert.ok(!ref.title.includes('very long source summary'), `title leaked summary: ${ref.title}`);
  const longTitle = 'Line one title\nline two title extra '.repeat(10);
  const refMap2 = buildRefMap([{ url: 'https://two.example/path', claim: 'x', title: longTitle, citation: { data: {} }, publicationDate: '2026-01-01' }]);
  const ref2 = refMap2.get('https://two.example/path');
  assert.ok(ref2.title.length <= 120, `title too long: ${ref2.title.length}`);
  assert.ok(!ref2.title.includes('\n'), `title kept a newline: ${JSON.stringify(ref2.title)}`);
});

// ---- AUX-30: local file confinement for research sources ----

await test('AUX-30 resolveLocalFile confines reads to allowed roots and document extensions', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-aux-local-'));
  try {
    const txt = path.join(dir, 'notes.txt');
    fs.writeFileSync(txt, 'hello');
    const exe = path.join(dir, 'tool.exe');
    fs.writeFileSync(exe, 'MZ');
    const big = path.join(dir, 'big.txt');
    fs.writeFileSync(big, 'x'.repeat(64));
    const sub = path.join(dir, 'folder.txt');
    fs.mkdirSync(sub);
    const opts = { allowedFileRoots: [dir], maxLocalFileBytes: 16 };

    const ok = resolveLocalFile(txt, opts);
    assert.equal(ok.error, undefined, ok.error);
    assert.equal(path.resolve(ok.path), path.resolve(fs.realpathSync(txt)));
    assert.match(resolveLocalFile(exe, opts).error || '', /extension \.exe not allowed/);
    assert.match(resolveLocalFile(big, opts).error || '', /file too large/);
    assert.match(resolveLocalFile(sub, opts).error || '', /not a regular file/);
    assert.match(resolveLocalFile('', opts).error || '', /empty path/);
    assert.match(resolveLocalFile(path.join(dir, '..', 'outside-of-root.txt'), opts).error || '', /outside allowed roots/);
    assert.match(resolveLocalFile(txt, {}).error || '', /outside allowed roots/);
    const repoDoc = resolveLocalFile(path.join(ROOT, 'package.json'), { allowedFileRoots: [ROOT] });
    assert.equal(repoDoc.error, undefined, repoDoc.error);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---- AUX-15: hierarchical trace formatting ----

await test('AUX-15 formatHierarchical renders calls inside a pipeline scope', () => {
  const t = new TraceStore('hierarchical', 50);
  const scope = t.pushScope('generate');
  assert.ok(scope < 0, `scope id should be negative, got ${scope}`);
  const c1 = t.begin({ phase: 'think', model: 'm1', prompt: 'PROMPT-ONE', concurrency: 1 });
  t.end(c1, { response: 'RESP-ONE', latencyMs: 12 });
  const c2 = t.begin({ phase: 'final', model: 'm2', prompt: 'PROMPT-TWO', concurrency: 1 });
  t.end(c2, { response: 'RESP-TWO', latencyMs: 34 });
  t.popScope();
  assert.ok(t.formatFlat().length > 0);
  const h = t.formatHierarchical();
  assert.ok(h.length > 0, 'hierarchical trace rendered empty');
  assert.ok(h.includes('PROMPT-ONE') && h.includes('RESP-ONE'), h);
  assert.ok(h.includes('PROMPT-TWO') && h.includes('RESP-TWO'), h);
  assert.ok(h.includes('depth="1"'), h);
  assert.equal((h.match(/<thinking /g) || []).length, 2, h);
  assert.equal((h.match(/<\/thinking>/g) || []).length, 2, h);
});

await test('AUX-15 nested call children render inside their parent and cycles terminate', () => {
  const t = new TraceStore('hierarchical', 50);
  const c1 = t.begin({ phase: 'generate', model: 'm', prompt: 'PARENT', concurrency: 1, parentCallId: -1 });
  const c2 = t.begin({ phase: 'think', model: 'm', prompt: 'CHILD', concurrency: 1, parentCallId: c1 });
  t.end(c1, { response: 'PR' });
  t.end(c2, { response: 'CR' });
  const h = t.formatHierarchical();
  const pIdx = h.indexOf('PARENT');
  const cIdx = h.indexOf('CHILD');
  assert.ok(pIdx >= 0 && cIdx > pIdx, 'child must render after parent');
  assert.ok(h.includes('depth="2"'), h);

  const cyc = new TraceStore('hierarchical', 50);
  const a = cyc.begin({ phase: 'a', model: 'm', prompt: 'CYC-A', concurrency: 1 });
  const b = cyc.begin({ phase: 'b', model: 'm', prompt: 'CYC-B', concurrency: 1 });
  cyc.events[0].parentCallId = b;
  cyc.events[1].parentCallId = a;
  const out = cyc.formatHierarchical();
  assert.ok(out.includes('CYC-A') && out.includes('CYC-B'), out);
  assert.equal((out.match(/<thinking /g) || []).length, 2, out);
});

await test('AUX-15 formatCalls hides negative scope parents', () => {
  const t = new TraceStore('calls', 50);
  t.pushScope('generate');
  const c1 = t.begin({ phase: 'think', model: 'm', prompt: 'P', concurrency: 1 });
  t.popScope();
  const out = t.formatCalls();
  assert.ok(!out.includes('parent="#'), `scope parent leaked into calls format: ${out}`);
  assert.ok(out.includes(`callId="${c1}"`), out);
});

// ---- AUX-16: corrupt memory store quarantine ----

await test('AUX-16 corrupt memory.json is quarantined and never overwritten', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-aux-mem-'));
  try {
    const file = path.join(dir, 'memory.json');
    fs.writeFileSync(file, '{bad json');
    const errs = [];
    const s = makeStore(file, { onError: (e) => errs.push(e) });
    const stats = s.stats();
    assert.equal(stats.readOnly, true);
    assert.ok(stats.quarantined && fs.existsSync(stats.quarantined), 'quarantine file missing');
    assert.equal(fs.readFileSync(stats.quarantined, 'utf-8'), '{bad json');
    assert.equal(fs.existsSync(file), false);
    assert.ok(errs.length >= 1, 'onError not called');
    s.set('k', 1);
    s.flush();
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(s.get('k'), 1);
    assert.equal(fs.existsSync(file), false, 'read-only store wrote to disk');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

await test('AUX-16 non-object memory.json root is quarantined too', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-aux-mem2-'));
  try {
    const file = path.join(dir, 'memory.json');
    fs.writeFileSync(file, '[1,2,3]');
    const s = makeStore(file);
    assert.equal(s.stats().readOnly, true);
    assert.ok(s.stats().quarantined && fs.existsSync(s.stats().quarantined));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

await test('AUX-16 missing memory.json starts clean and writes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-aux-mem3-'));
  try {
    const file = path.join(dir, 'memory.json');
    const s = makeStore(file);
    assert.equal(s.stats().readOnly, false);
    s.set('k', 7);
    s.flush();
    assert.equal(s.stats().dirty, false);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf-8')).k, 7);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

await test('AUX-28 failed flush keeps dirty and cleans the tmp file, next flush succeeds', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-aux-mem4-'));
  const origRename = fs.renameSync;
  try {
    const file = path.join(dir, 'memory.json');
    let failOnce = true;
    fs.renameSync = (...args) => {
      if (failOnce) { failOnce = false; throw Object.assign(new Error('EPERM: resource busy'), { code: 'EPERM' }); }
      return origRename.apply(fs, args);
    };
    const errs = [];
    const s = makeStore(file, { onError: (e) => errs.push(e) });
    s.set('k', 1);
    s.flush();
    assert.equal(s.stats().dirty, true, 'dirty cleared despite failed write');
    assert.ok(errs.length >= 1, 'onError not called on failed write');
    assert.equal(fs.existsSync(file + '.tmp'), false, 'tmp file left behind after failed write');
    assert.equal(fs.existsSync(file), false, 'file should not exist after failed write');
    s.flush();
    assert.equal(s.stats().dirty, false, 'dirty not cleared after successful retry');
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf-8')).k, 1);
  } finally {
    fs.renameSync = origRename;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// P4FIX-CORE: traceMode plumbing and source-fidelity locator

await test('P4FIX-CORE-01 traceMode hierarchical/calls reaches the TraceStore and format() picks that formatter', async () => {
  const cases = [
    ['hierarchical', 'formatHierarchical', /^<thinking depth="/],
    ['calls', 'formatCalls', /^<thinking callId="/]
  ];
  for (const [mode, formatter, head] of cases) {
    const dt = new Deepthink('fake-model', [], { provider: 'ollama' }, 2, null, { adaptiveConcurrency: false, traceMode: mode });
    dt.buildClient = () => ({ chat: async () => ({ content: 'The answer is 42.', thinking: '' }) });
    try {
      const out = await dt.generate('What is 6*7?', { depth: 0, checks: 0, decisionProvider: 'heuristic' });
      assert.ok(String(out).includes('42'), `generate returned ${JSON.stringify(out).slice(0, 60)}`);
      assert.equal(dt.traceMode, mode);
      const trace = dt._lastTrace;
      assert.ok(trace, 'missing _lastTrace');
      assert.equal(trace.mode, mode);
      assert.ok(trace.events.length >= 1, 'trace recorded no calls');
      const fmt = trace.format();
      assert.equal(fmt, trace[formatter]());
      assert.ok(head.test(fmt), `format() head: ${fmt.slice(0, 48)}`);
      if (mode === 'hierarchical') assert.notEqual(fmt, trace.formatFlat(), 'hierarchical collapsed to flat');
      if (mode === 'calls') assert.notEqual(fmt, trace.formatFlat(), 'calls collapsed to flat');
    } finally {
      dt.destroy();
    }
  }
});

await test('P4FIX-CORE-01 traceMode defaults to flat on unset/unknown and off stays silent but keeps _lastTrace', async () => {
  const run = async (extra) => {
    const dt = new Deepthink('fake-model', [], { provider: 'ollama' }, 2, null, { adaptiveConcurrency: false, ...extra });
    dt.buildClient = () => ({ chat: async () => ({ content: 'The answer is 42.', thinking: '' }) });
    try {
      await dt.generate('What is 6*7?', { depth: 0, checks: 0, decisionProvider: 'heuristic' });
      return { traceMode: dt.traceMode, trace: dt._lastTrace };
    } finally {
      dt.destroy();
    }
  };
  const dflt = await run({});
  assert.equal(dflt.traceMode, 'flat');
  assert.equal(dflt.trace.mode, 'flat');
  assert.ok(dflt.trace.events.length >= 1, 'trace recorded no calls');
  assert.equal(dflt.trace.format(), dflt.trace.formatFlat());
  assert.ok(dflt.trace.format().startsWith('<thinking>\n[call #'), dflt.trace.format().slice(0, 40));

  const bogus = await run({ traceMode: 'bogus-mode' });
  assert.equal(bogus.traceMode, 'flat');
  assert.equal(bogus.trace.mode, 'flat');

  const off = await run({ traceMode: 'off' });
  assert.equal(off.traceMode, 'off');
  assert.ok(off.trace, 'missing _lastTrace in off mode');
  assert.equal(off.trace.mode, 'off');
  assert.equal(off.trace.format(), '');
  assert.ok(off.trace.events.length >= 1, 'off mode should still record calls on _lastTrace');
});

await test('P4FIX-CORE-02 SourceFidelityIssueSchema keeps an explicit location from model JSON', async () => {
  const issue = SourceFidelityIssueSchema.parse({ location: 'CLAIM[1]: Diluted EPS', severity: 'major', type: 'overreach', description: 'd', suggestion: 's', claimIndex: '2' });
  assert.equal(issue.location, 'CLAIM[1]: Diluted EPS');
  assert.equal(issue.claimIndex, 2);
  assert.equal(SourceFidelityIssueSchema.parse({ description: 'no locator' }).location, undefined);

  const doc = parseJsonSafe(JSON.stringify({
    issues: [{ location: 'verbatim quote from report', severity: 'major', type: 'overreach', description: 'd', suggestion: 's' }],
    totalChecked: 1,
    fidelityScore: 60
  }), SourceFidelitySchema);
  assert.equal(doc.ok, true, doc.ok ? '' : String(doc.error));
  assert.equal(doc.data.issues[0].location, 'verbatim quote from report');

  const nodes = mergedNodes();
  const refMap = buildRefMap(mergeDuplicateClaims(nodes));
  const callChat = async () => ({
    content: JSON.stringify({
      issues: [
        { claimIndex: 2, severity: 'major', type: 'overreach', description: 'no explicit locator', suggestion: 'soften' },
        { location: 'explicit quote from report', severity: 'minor', type: 'precision_loss', description: 'has locator', suggestion: 'quote exactly' }
      ],
      totalChecked: 3,
      fidelityScore: 70
    })
  });
  const res = await sourceFidelityVerifier(callChat, 'REPORT BODY', nodes, {}, refMap);
  assert.equal(res.issues.length, 2);
  assert.equal(res.issues[0].location, 'Revenue reached 46 billion dollars', 'claimIndex fallback locator broke');
  assert.equal(res.issues[1].location, 'explicit quote from report', 'model location was stripped');
});

console.log(`\ncore regression: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
