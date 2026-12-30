import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.DEEPTHINK_PROXY_NO_LISTEN = '1';

import Deepthink, {
  TraceStore,
  replayTrace,
  AdaptiveConcurrency,
  isRateLimitError,
  isTimeoutError,
  humanizeText,
  extractClaims,
  claimsSurvived,
  loadImages,
  looksVisionCapable,
  checkCitationIntegrity,
  checkReferencesSection,
  extractSourceTags,
  generateAndRunCode,
  staticAnalysisAgent,
  pipelinePlan,
  compareResults,
  deltaDebugInput,
  runJSSandbox,
  runPythonSandbox,
  PYTHON_BIN,
  parseFilesFromResponse,
  applyPatchBlocks,
  checkSyntaxAST,
  detectExternalImages,
  detectBrokenLinks,
  generateAutomationScript,
  vote,
  selfConsistency,
  runDebate,
  runPlanAndExecute,
  runMoA,
  toolLoop,
  parseToolCall,
  describeTools,
  DEFAULT_TOOLS,
  FORMAL_TOOLS,
  compress,
  truncateMiddle,
  totalTokens,
  approxTokens,
  attachReflexion,
  makeReflexionStore,
  makeCalibrator,
  makeStore,
  makeEphemeralStore,
  PATTERNS,
  composePrompt,
  fingerprint,
  fableMetaPrompt,
  fableFingerprint,
  BENCH,
  OOD_BENCH,
  mutate,
  evolvePrompts,
  exportParetoFront,
  buildProviderClient,
  evalMathExpr,
  evalSymbolicMatch,
  numEval,
  EFFORT_PROFILES,
  analyzeTrajectory,
  consilienceScore,
  shouldAbortEarly,
  makeEarlyAbort,
  combineFallbackSignals,
  setsBudgetForEffort,
  canonicalAnswer,
  extractFinalAnswer,
  groupByAnswer,
  vgSearchSelect,
  coRefineAction,
  selectWinner,
  decide,
  heuristicAnswers,
  heuristicPlanConfig,
  brierScore,
  resetDecisionCache,
  runCognitiveFlow,
  CognitiveMemory,
  BeliefGraph,
  executeStateTrace,
  buildCoordinateSvgSketch,
  checkFermiDimensions,
  loadCalibrationWeights,
  calibrationWeightFor,
  checkAmbiguityAndAbstain,
  formatAssumptionLedger,
  berlekampMassey,
  detectModularPeriod,
  detectSymmetries,
  fuzzBoundaryValues,
  verifySmallNBruteForce,
  runZ3Bridge,
  runLeanBridge,
  detectReduction,
  isomorphicDualize,
  checkWitnessAndImpossibility,
  checkConstraintPerturbation,
  buildEvidenceGraph,
  primarySourceWeight,
} from '../dist/index.js';
import { isPrivateIp, safeHttpUrl } from '../dist/internet/netGuard.js';
import { sanitizeHtml, extractLocalFile } from '../dist/internet/extractFromUrl.js';
import { sanitizeResultLink } from '../dist/internet/mullvadLetaClient.js';
import { parseJsonSafe, extractJsonCandidate } from '../dist/parse/json.js';
import { ExpertCritiqueSchema, PlanSchema } from '../dist/parse/llmSchemas.js';
import { runQuantModel } from '../dist/thinking/quantEngine.js';
import { extractStructuredChunk } from '../dist/thinking/smartCompression.js';
import { stripThinkBlocks, stripCodeFences, parseDataType, extractJSON, normalizeInputToMessages } from '../dist/thinking/dataTypes.js';
import { crossover } from '../dist/thinking/evolvedMutate.js';
import { seedPopulation, splitTrace } from '../dist/thinking/evolvedThinking.js';
import { stylometricScore } from '../dist/thinking/humanize.js';
import { safeJoin, parseModelJSON } from '../dist/codeGenerator/fileBlocks.js';
import { scoreOne } from '../dist/thinking/evolvedScoring.js';
import { createMcpServer, shape } from '../src/mcp-server/index.js';
import { installDispatch, TOOL_NAMES } from '../src/mcp-server/tools.js';
import { getInputSchema } from '../src/mcp-server/schemas.js';
import { createContext, shutdownSharedPool } from '../src/mcp-server/ctx.js';
import { stripUnsafeSvg } from '../src/mcp-server/images.js';
import { decidePromotion, splitHoldout, pairedCompare, generateCurriculum, paretoFront, runLoop } from './rlLoop.js';
import { consolidateTraces } from './consolidateMemory.js';

let passed = 0;
const failures = [];
let effortApp = null;

async function check(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ok   ${name}`);
  } catch (e) {
    failures.push({ name, error: e?.stack || String(e) });
    console.error(`  FAIL ${name}: ${e?.message || e}`);
  }
}

function makeStubClient() {
  return {
    async chat({ messages, stream, onChunk }) {
      const sys = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n');
      const usr = messages.filter((m) => m.role === 'user').map((m) => m.content).join('\n');
      let content = '42\n\nANSWER: 42\nCONFIDENCE: 0.9';
      if (/sandboxed code execution/i.test(sys)) content = '{"mode":"none"}';
      else if (/score each step/i.test(sys)) content = '{"total":0.9,"flaw":"","verdict":"SOUND"}';
      else if (/you only see the claimed answer|check correctness|subtle flaw|audit every number|reconstruct the problem|test zero/i.test(sys)) content = '{"verdict":"YES","reason":"ok"}';
      else if (/compare the two answers/i.test(sys)) content = '{"winner":"A","synthesis":"42","reason":"exact"}';
      else if (/decompose the user request/i.test(sys)) content = '{"steps":[{"step":1,"action":"compute 6*7"}]}';
      else if (/tools available/i.test(sys)) {
        content = usr.includes('Tool js_eval returned') ? '{"tool":"finish","params":{"answer":"42"}}' : '{"tool":"js_eval","params":{"code":"return 6*7;"}}';
      } else if (/aiScore/i.test(sys)) content = '{"aiScore":0,"tells":[],"verdict":"human"}';
      else if (/Compare ORIGINAL and REWRITE/i.test(sys)) content = '{"issues":[],"ok":true}';
      else if (/Rewrite the text/i.test(sys)) content = usr.replace(/\n\nRemove these[\s\S]*$/, '').trim();
      else if (/grade strictly/i.test(sys)) content = '{"commitsToPosition":1,"acknowledgesDifficulty":1,"nonTrivialArgument":1,"reason":"ok"}';
      if (stream && typeof onChunk === 'function') onChunk(content, { kind: 'content' });
      return { content, thinking: '', promptTokens: 10, responseTokens: 8, latencyMs: 1 };
    },
  };
}

function makeStubCall() {
  const stub = makeStubClient();
  return (msgs, stream, onChunk, opts) => stub.chat({ messages: msgs, stream, onChunk, ...(opts || {}) });
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-smoke-'));

try {
  // dynamic import runs after DEEPTHINK_PROXY_NO_LISTEN is set (static imports hoist)
  ({ app: effortApp } = await import('../src/effortProxy.js'));
  console.log('[smokeOffline] starting...');

  await check('dataTypes & safeMath', async () => {
    assert.equal(stripThinkBlocks('<think>abc</think> 42'), '42');
    assert.equal(stripCodeFences('```js\n1+1\n```'), '1+1');
    assert.equal(parseDataType('result: 1,234', 'integer'), 1234);
    assert.equal(parseDataType('42\n\nANSWER: 42\nCONFIDENCE: 0.9', 'integer'), 42);
    assert.equal(parseDataType('approx 3.14', 'double'), 3.14);
    assert.equal(parseDataType('42\n\nANSWER: 3.5\nCONFIDENCE: 0.9', 'double'), 3.5);
    assert.equal(parseDataType('not false', 'boolean'), true);
    assert.deepEqual(extractJSON('text {"a":1} end'), { a: 1 });
    assert.equal(normalizeInputToMessages('hi')[0].content, 'hi');
    assert.equal(evalMathExpr('2 + 3 * 4'), 14);
    assert.equal(evalSymbolicMatch('\\frac{1}{2}', 0.5, 0.01), true);
    assert.ok(Math.abs(numEval('sqrt(9) + 1') - 4) < 1e-9);
  });

  await check('sets & confidenceDynamics', async () => {
    assert.equal(canonicalAnswer('\\frac{1}{2}'), '1/2');
    assert.equal(canonicalAnswer('50%'), '1/2');
    assert.equal(canonicalAnswer('2+3'), '5');
    assert.equal(extractFinalAnswer('work\nANSWER: [42]'), '42');
    assert.equal(setsBudgetForEffort('medium').candidates, 3);
    assert.equal(coRefineAction({ verified: false, confidence: 0.7, round: 0, maxRounds: 2 }), 'RETHINK');
    const cands = [
      { index: 0, paradigm: 'a', temperature: 0.3, text: 'ANSWER: 10', answer: '10', confidence: 0.8 },
      { index: 1, paradigm: 'b', temperature: 0.5, text: 'ANSWER: 10.0', answer: '10.0', confidence: 0.7 },
      { index: 2, paradigm: 'c', temperature: 0.7, text: 'ANSWER: 9', answer: '9', confidence: 0.4 },
    ];
    assert.equal(groupByAnswer(cands).length, 2);
    assert.equal(vgSearchSelect(cands).length, 3);
    assert.equal(selectWinner(cands).winner.answer, '10');
    const metrics = analyzeTrajectory([{ token: 'a', logprob: -0.1 }, { token: 'b', logprob: -0.05 }]);
    assert.equal(metrics.tokenCount, 2);
    assert.ok(consilienceScore([0.2, 0.3, 0.8, 0.9]) > 0.5);
    assert.equal(shouldAbortEarly(new Array(70).fill(0.01), { warmup: 64, window: 32, threshold: 0.05 }).abort, true);
    const ea = makeEarlyAbort({ warmup: 2, window: 2, threshold: 0.5 });
    ea.push({ token: 'x', logprob: -5 });
    ea.push({ token: 'y', logprob: -5 });
    assert.equal(ea.push({ token: 'z', logprob: -5 }).abort, true);
    assert.equal(combineFallbackSignals({ soundness: 0.8, verbalConfidence: 0.4 }).signalSource, 'decision_model');
  });

  await check('parse/json & schemas', async () => {
    const r = parseJsonSafe('```json\n{"overallAssessment":"Minor Revision","issues":[{"location":"x","severity":"Critical","type":"other","description":"\\mu","recommendation":"fix"}],{"location":"y","severity":"minor","type":"other","description":"b","recommendation":"c"}]\n```', ExpertCritiqueSchema);
    assert.equal(r.ok, true);
    assert.equal(r.data.issues.length, 2);
    assert.equal(extractJsonCandidate('lead {"a":1} trail'), '{"a":1}');
    assert.equal(parseJsonSafe('{"plan":["step 1"]}', PlanSchema).ok, true);
  });

  await check('SSRF netGuard, HTML/SVG/link sanitizers', async () => {
    assert.equal(isPrivateIp('127.0.0.1'), true);
    assert.equal(isPrivateIp('::ffff:127.0.0.1'), true);
    assert.equal(isPrivateIp('::ffff:169.254.169.254'), true);
    assert.equal(isPrivateIp('64:ff9b::10.0.0.1'), true);
    assert.equal(isPrivateIp('8.8.8.8'), false);
    assert.equal(safeHttpUrl('javascript:alert(1)'), null);
    assert.ok(safeHttpUrl('https://example.com/test'));
    assert.equal(sanitizeResultLink('https://example.com/x%20'), 'https://example.com/x');
    assert.equal(sanitizeResultLink('javascript:alert(1)'), '');
    const clean = sanitizeHtml('<a title="a>b" onclick="alert(1)" href="//evil.com">bad</a><a href="https://example.com">ok</a><script>evil()</script>');
    assert.equal(clean.includes('onclick'), false);
    assert.equal(clean.includes('<script'), false);
    assert.equal(clean.includes('evil.com'), false);
    assert.equal(clean.includes('href="https://example.com"'), true);
    const svg = stripUnsafeSvg('<svg><script>alert(1)</script><rect width="10" height="10" onclick="bad()" /></svg>');
    assert.equal(svg.includes('<script'), false);
    assert.equal(svg.includes('onclick'), false);
  });

  await check('cognitive flow, multi-type memory, consolidation & worldModel', async () => {
    const stubCall = makeStubCall();
    const out = await runCognitiveFlow(stubCall, 'Solve x = 2 + 2 for integer x', { resetContext: true });
    assert.ok(out.includes('42'));

    const memFile = path.join(tmpDir, 'cog-mem.json');
    const mem = new CognitiveMemory(memFile);
    mem.addFact('rule-a', 'always check parity invariant first', 0.9);
    mem.addFact('rule-b', 'never check parity invariant first', 0.3);
    assert.ok(mem.contradictions().length >= 1);
    assert.ok(mem.pruneContradictoryFacts() >= 1);
    assert.equal(await mem.verifyAndRegisterSkill({ name: 'sq', description: 'square', code: 'return 4;', language: 'js' }, async () => true), true);
    mem.addReminder('(a+)+$', 'bad regex guard', false);
    assert.equal(mem.checkReminders('aaaaaa').length, 0);
    mem.flush();

    const traceDir = path.join(tmpDir, 'traces');
    fs.mkdirSync(traceDir, { recursive: true });
    fs.writeFileSync(path.join(traceDir, 't1.json'), JSON.stringify({ row: { problem: 'Find parity invariant for n=4' }, answer: '2', ok: 1 }));
    fs.writeFileSync(path.join(traceDir, 't2.json'), JSON.stringify({ row: { problem: 'Check parity invariant for n=6' }, answer: '3', ok: 1 }));
    const cons = consolidateTraces({ traceDir, memoryPath: memFile });
    assert.equal(cons.filesRead, 2);
    assert.ok(cons.promoted >= 1);

    const st = await executeStateTrace('let s = 0; for (let i = 1; i <= 3; i++) { s += i; trace("step", { i, s }); } return s;', 'js');
    assert.equal(st.ok, true);
    assert.equal(st.output, 6);
    assert.equal(st.trace.length, 3);

    const svg = buildCoordinateSvgSketch({ points: [{ x: 0, y: 0, label: 'O' }, { x: 3, y: 4, label: 'A' }], segments: [{ x1: 0, y1: 0, x2: 3, y2: 4 }], circles: [{ cx: 0, cy: 0, r: 2 }] });
    assert.ok(svg.startsWith('<svg') && svg.includes('<circle'));
    assert.equal(checkFermiDimensions('10 km plus 50 m').ok, false);
    assert.equal(checkAmbiguityAndAbstain('Find the area').abstain, true);
    const g = new BeliefGraph();
    g.add({ id: 'a', text: 'n > 0', status: 'GIVEN', confidence: 1 });
    g.add({ id: 'b', text: 'derived', status: 'DERIVED', dependsOn: ['a'], confidence: 0.7 });
    g.refute('a', 'test');
    assert.ok(formatAssumptionLedger(g).includes('REFUTED'));

    const brierFile = path.join(tmpDir, 'brier.jsonl');
    fs.writeFileSync(brierFile, JSON.stringify({ model: 'm1', itemKind: 'math', predictedProb: 0.9, actualOutcome: 1 }) + '\n');
    const cal = loadCalibrationWeights(brierFile);
    assert.ok(calibrationWeightFor(cal, { domain: 'math', model: 'm1' }) > 1);
  });

  await check('geniusEngine, discovery, trace replay, evidenceGraph & deltaDebug', async () => {
    const bm = berlekampMassey([1, 1, 2, 3, 5, 8, 13, 21]);
    assert.equal(bm?.next, 34);
    assert.equal(detectModularPeriod([0, 1, 2, 0, 1, 2, 0, 1])?.period, 3);
    assert.ok(detectSymmetries('symmetric cyclic f(-x) = f(x)').length >= 2);
    assert.equal((await fuzzBoundaryValues('x => x >= 0')).holds, false);
    assert.equal((await verifySmallNBruteForce('n => n * (n + 1) / 2', 'n => { let s = 0; for (let i = 1; i <= n; i++) s += i; return s; }')).ok, true);
    assert.equal(typeof runZ3Bridge('(check-sat)').available, 'boolean');
    assert.equal(typeof runLeanBridge('theorem t : True := trivial').available, 'boolean');
    assert.ok(detectReduction('max-flow capacity on rooted tree dp with mobius inversion').length >= 3);

    const stubCall = makeStubCall();
    const dual = await isomorphicDualize(stubCall, 'Compute 6*7');
    assert.equal(dual.agreed, true);
    const wi = await checkWitnessAndImpossibility(stubCall, 'Minimum steps');
    assert.ok(wi.witness.length > 0 && wi.impossibility.length > 0);
    assert.ok((await checkConstraintPerturbation(stubCall, 'x=42', '42')).length > 0);

    const shrunk = await deltaDebugInput([1, 2, 3, 4, 5, 9, 6], (arr) => arr.includes(9));
    assert.deepEqual(shrunk, [9]);

    const tr = new TraceStore('flat', 10);
    const cid = tr.begin({ phase: 'think', model: 'stub', prompt: 'hi', concurrency: 1 });
    tr.end(cid, { latencyMs: 1, status: 'ok', response: 'old' });
    const rp = await replayTrace(stubCall, tr, cid, { prompt: 'retry' });
    assert.equal(rp.ok, true);
    assert.ok(rp.response.includes('42'));

    const eg = buildEvidenceGraph([
      { claim: 'Revenue reached $100b in 2026', url: 'https://sec.gov/10k', publicationDate: '2026-08-01' },
      { claim: 'Revenue reached $105b in 2026', url: 'https://reddit.com/r/stocks', publicationDate: '2026-06-01' },
    ]);
    assert.ok(primarySourceWeight('https://sec.gov/10k') > primarySourceWeight('https://reddit.com/r/stocks'));
    assert.ok(eg.edges.some((e) => e.type === 'CONTRADICTS' || e.type === 'SUPERSEDES'));
  });

  await check('codeGenerator sandboxes, fileBlocks & paths', async () => {
    const jsOut = await runJSSandbox('console.log("hi"); return 6 * 7;');
    assert.ok(jsOut.includes('hi') && jsOut.includes('42'));
    await assert.rejects(() => runJSSandbox('require("node:fs")'));
    if (PYTHON_BIN) {
      assert.equal(await runPythonSandbox('print(2 + 3)'), '5');
    }
    const parsed = parseFilesFromResponse('### FILE: app.js\n```js\nconsole.log(1);\n```\n');
    assert.equal(parsed['app.js'], 'console.log(1);\n');
    const patched = applyPatchBlocks('### PATCH: app.js\n---FIND---\nconsole.log(1);\n---REPLACE---\nconsole.log(2);\n---END---\n', parsed);
    assert.equal(patched['app.js'], 'console.log(2);\n');
    assert.throws(() => safeJoin(tmpDir, '../escape.js'));
    assert.throws(() => safeJoin(tmpDir, '__proto__/evil.js'));
    const goodJs = path.join(tmpDir, 'ok.js');
    fs.writeFileSync(goodJs, 'const x = 1 + 2;\n');
    assert.equal(checkSyntaxAST(goodJs).valid, true);
    assert.equal(detectExternalImages({ 'a.html': '<img src="https://x.com/a.png">' }).length, 1);
    assert.equal(detectBrokenLinks({ 'a.html': '<a href="missing.html">x</a>' }).length, 1);
    assert.ok(generateAutomationScript({ 'package.json': '{}' }, { apiRoutes: [], frontendPages: ['public/index.html'] }, 'task', 3000).includes('httpRequest'));
    assert.equal(compareResults('0.5', '\\frac{1}{2}'), true);
    assert.equal(pipelinePlan('small').deployment, false);
    assert.equal(parseModelJSON('{"a":1}').a, 1);
    assert.equal((await staticAnalysisAgent(null, { 'ok.js': 'const x = 1;' }, 'noop', {})).length, 0);
  });

  await check('extractLocalFile & loadImages containment', async () => {
    const mdPath = path.join(tmpDir, 'note.md');
    fs.writeFileSync(mdPath, '# Title\n\n<script>alert(1)</script>Hello\n');
    const html = await extractLocalFile(mdPath, { allowedRoots: [tmpDir] });
    assert.equal(html.includes('<script'), false);
    assert.equal(html.includes('Hello'), true);
    const rejected = [];
    const loaded = await loadImages([{ path: '/etc/passwd' }, 'data:image/png;base64,iVBORw0KGgo='], { onReject: (r) => rejected.push(r) });
    assert.equal(loaded.length, 1);
    assert.ok(rejected.length >= 1);
    assert.equal(looksVisionCapable('qwen3.8:27b'), false);
    assert.equal(looksVisionCapable('qwen3-vl:235b'), true);
  });

  await check('memory, calibrator, reflexion, compression, citations, humanize, quant, patterns', async () => {
    const es = makeEphemeralStore();
    es.set('k', 'v');
    es.add('notes', { text: 'alpha beta gamma' });
    assert.equal(es.get('k'), 'v');
    assert.equal(es.search('notes', 'beta').length, 1);
    const ps = makeStore(path.join(tmpDir, 'mem.json'));
    ps.set('x', 99);
    ps.flush();
    assert.equal(makeStore(path.join(tmpDir, 'mem.json')).get('x'), 99);

    const cal = makeCalibrator();
    cal.record('math', true, 0.9);
    assert.ok(cal.brier('math') < 0.05);
    assert.ok(cal.calibratedProb('math', 0.8) >= 0.7);

    const rx = makeReflexionStore();
    rx.add({ input: 'modular arithmetic remainder', lesson: 'check mod symmetry', key: 'modular arithmetic remainder' });
    assert.equal(rx.recall('modular arithmetic').length, 1);
    rx.recordOutcome('modular arithmetic remainder', true);
    assert.equal(rx.list()[0].wins, 1);

    assert.equal(approxTokens('12345678'), 2);
    assert.equal(totalTokens([{ content: '1234' }]), 1);
    assert.equal(truncateMiddle(Array.from({ length: 15 }, (_, i) => ({ role: 'user', content: String(i) })), 2, 2).length, 5);
    assert.ok(extractStructuredChunk('GIVEN: n>0\nsteps...\nANSWER: 7\nCONFIDENCE: 0.9', 100).includes('ANSWER: 7'));

    assert.equal(extractSourceTags('Claim [Source 1, Source 2].').length, 2);
    assert.equal(checkCitationIntegrity('Text [Source 1] and [Source 9].', 2).missing[0], 2);
    assert.equal(checkReferencesSection('Body\n## References\n[1] Ref\n[2] Ref', 2).ok, true);

    assert.ok(extractClaims('Revenue $12.5b grew 20% [Source 1].').length >= 3);
    assert.equal(claimsSurvived('Count is 1 item.', 'Count is 10 items.').includes('1'), true);
    assert.ok(stylometricScore('Furthermore, this robust paradigm serves as a testament.').score > 20);

    const qm = runQuantModel(['NVDA closed at $120.00. Diluted EPS is $4.00. Revenue grew 25%. Beta is 1.2. Volatility is 35%.']);
    assert.equal(qm.ok, true);
    assert.ok(qm.intrinsicValue > 0 && qm.scenarios && qm.sensitivity.length > 0 && qm.mc.paths === 1000);
    assert.equal(runQuantModel(['Current price is $50% off; real price is $120.00']).price, 120);

    const p1 = composePrompt(PATTERNS.slice(0, 2));
    assert.equal(fingerprint(p1).n, 2);
    const fb = fableMetaPrompt({ profile: 'math', intensity: 'medium' });
    assert.equal(fableFingerprint(fb).hasFable, true);
    assert.equal(seedPopulation(4).length, 4);
    assert.equal(crossover(seedPopulation(2)[0], seedPopulation(2)[1]).operator, 'crossover');
    assert.equal((await mutate(seedPopulation(1)[0], { callChat: async () => ({ content: '' }), opts: {} }, () => 0.5)).length, 1);
    assert.equal((await scoreOne(async () => ({ content: '{}' }), 'ANSWER: 2', BENCH[4])).score, 1);
    assert.equal(OOD_BENCH.length, 5);
    assert.equal(FORMAL_TOOLS.length, 2);
    assert.equal(exportParetoFront([{ id: 'a', fitness: 0.9, systemPrompt: 'short', operator: 'op' }, { id: 'b', fitness: 0.8, systemPrompt: 'much longer prompt', operator: 'op' }]).length, 1);
  });

  await check('Deepthink full pipeline & providers', async () => {
    const dt = new Deepthink('mock-model', [], { provider: 'custom' }, 4, null, { adaptiveConcurrency: false });
    dt.buildClient = () => makeStubClient();
    const callChat = dt.callChat.bind(dt);

    assert.equal(await dt.generate('21*2', { depth: 0, type: 'integer', enableCode: false }), 42);
    assert.equal(await dt.generate('21*2', { depth: 2, checks: 1, checkStyle: 'blind', type: 'integer', enableCode: false, effort: 'low' }), 42);
    assert.equal(await dt.generate('21*2', { selfConsistency: true, selfConsistencySamples: 3, type: 'integer' }), 42);
    assert.equal(await dt.generate('21*2', { debate: true, type: 'integer' }), 42);
    assert.equal(await dt.generate('21*2', { planExecute: true, type: 'integer' }), 42);
    assert.equal(await dt.generate('21*2', { tools: true, type: 'integer' }), 42);
    assert.equal(await dt.generate('21*2', { mixtureModels: ['a', 'b'], type: 'integer' }), 42);
    assert.equal(await dt.generate('21*2', { depth: 0, reflexion: true, calibrate: true, _groundTruth: 42, type: 'integer' }), 42);
    assert.equal((await humanizeText(callChat, 'Revenue grew 20% [Source 1].', { maxIterations: 2 })).ok, true);
    assert.equal((await compress(callChat, Array.from({ length: 10 }, () => ({ role: 'user', content: 'x'.repeat(2000) })), { maxTokens: 100 })).length < 10, true);
    assert.equal((await evolvePrompts(callChat, { popSize: 2, generations: 1, bench: [BENCH[4]], dataDir: path.join(tmpDir, 'evo') })).population.length, 2);
    assert.equal(typeof EFFORT_PROFILES.high.depth, 'number');
    assert.equal(typeof (await generateAndRunCode(callChat, 'compute 6*7', 'compute 6*7', { mcts: false })).result, 'string');
    assert.equal(typeof buildProviderClient({ provider: 'openai' }, 'dummy').chat, 'function');
    assert.equal(typeof buildProviderClient({ provider: 'perplexity', useAgentApi: true }, 'dummy').chat, 'function');
    assert.equal(isRateLimitError(new Error('429')), true);
    assert.equal(isTimeoutError(new Error('timeout')), true);
    const ac = new AdaptiveConcurrency({ model: 'mock', start: 2 });
    ac.onBatch({ calls: 2, errors: 0, rateLimited: 0, timeouts: 0, avgLatencyMs: 10, p95LatencyMs: 15 });
    assert.equal(splitTrace('<thinking>a</thinking>b').hadThinkBlock, true);
    dt.destroy();
  });

  await check('decision client & rlLoop offline', async () => {
    resetDecisionCache();
    assert.ok(heuristicAnswers('good', [{ id: 'q1', type: 'noul', instructions: 'Is it good?' }]).q1.noul > 0.5);
    assert.equal(heuristicPlanConfig('prove that for all integers n').isProof, true);
    const d = await decide({ state: 'ok', questions: [{ id: 'q1', type: 'noul', instructions: 'good?' }], provider: 'heuristic' });
    assert.equal(d.ok, true);
    assert.equal(brierScore([{ p: 0.9, y: 1 }]).toFixed(2), '0.01');
    assert.equal(decidePromotion(0.5, 0.6), true);
    assert.equal(splitHoldout(BENCH, 0.2).train.length >= 4, true);
    assert.equal(pairedCompare([{ id: 'a', score: 1 }, { id: 'b', score: 1 }], [{ id: 'a', score: 0 }, { id: 'b', score: 0 }]).promote, true);
    assert.equal(generateCurriculum([{ items: [{ id: BENCH[0].id, score: 0 }] }], BENCH)[0].id, BENCH[0].id);
    assert.equal(paretoFront([{ cycle: 1, fitness: 0.9, ms: 100 }, { cycle: 2, fitness: 0.8, ms: 200 }]).length, 1);
    const rlState = await runLoop({
      stateDir: path.join(tmpDir, 'rl'),
      evolvePrompts: async () => ({
        best: { id: 'c1', systemPrompt: 'p1', fitness: 0.9, operator: 'op', score: { detail: [{ itemId: BENCH[0].id, score: 1 }] } },
        runDir: path.join(tmpDir, 'rl-run'),
        oodScore: 0.8,
      }),
      evalCandidate: async () => ({ score: { aggregate: 0.9, detail: [{ itemId: BENCH[0].id, score: 1 }] } }),
      decide: async () => ({ ok: false, backend: 'heuristic' }),
      callChat: async () => ({ content: 'ok' }),
      log: () => {},
      error: () => {},
    });
    assert.equal(rlState.history.length, 1);
    assert.ok(Array.isArray(rlState.pareto));
  });

  await check('MCP tools, skills, worker & effortProxy guards', async () => {
    assert.ok(TOOL_NAMES.length > 50);
    assert.ok(getInputSchema('deepthink_reason'));
    assert.equal(shape({ ok: false, error: 'bad' }).isError, true);
    const srv = createMcpServer({ memoryPath: path.join(tmpDir, 'srv-mem.json') });
    srv._dtCtx.destroy();

    const ctx = createContext({ memoryPath: path.join(tmpDir, 'ctx-mem.json') });
    installDispatch(ctx);
    assert.equal((await ctx.run('roll_dice', { sides: 6 })).ok, true);
    assert.equal((await ctx.run('deepthink_memory_set', { key: 'a', value: 1 })).ok, true);
    assert.equal((await ctx.run('deepthink_memory_get', { key: 'a' })).value, 1);
    const f = path.join(tmpDir, 'hello.txt');
    assert.equal((await ctx.run('deepthink_write_file', { path: f, content: 'abc' })).ok, true);
    assert.equal((await ctx.run('deepthink_read_file', { path: f })).content, 'abc');
    assert.equal((await ctx.run('deepthink_rollback', {})).undone >= 1, true);
    const jsRes = await ctx.run('deepthink_js_execute', { code: 'state.x = (state.x || 0) + 1; return state.x * 2;', state: { x: 5 } });
    assert.deepEqual({ ok: jsRes.ok, result: jsRes.result, x: jsRes.state.x }, { ok: true, result: 12, x: 6 });
    const csvRes = await ctx.run('deepthink_run_skill', { name: 'csv', outDir: tmpDir, filename: 't', rows: [{ col: '=CMD()' }] });
    assert.equal(csvRes.ok, true);
    assert.ok(fs.readFileSync(csvRes.path, 'utf8').includes("'=CMD()"));
    const htmlRes = await ctx.run('deepthink_run_skill', { name: 'html-report', outDir: tmpDir, filename: 'h', title: 'T', sections: [{ heading: 'S', body: '<p onclick="bad()">ok</p>', chart: { type: 'bar', labels: ['A'], series: [{ name: 'N', values: [1], color: '" onload="bad()' }] } }] });
    assert.equal(htmlRes.ok, true);
    const htmlOut = fs.readFileSync(htmlRes.path, 'utf8');
    assert.equal(htmlOut.includes('onclick'), false);
    assert.equal(htmlOut.includes('onload'), false);
    assert.equal((await ctx.run('deepthink_env_var', { name: 'OPENAI_API_KEY' })).ok, false);
    assert.equal((await ctx.run('deepthink_git', { command: '-c core.sshCommand=echo status' })).ok, false);
    assert.equal((await ctx.run('deepthink_git', { command: '-ccore.sshCommand=echo status' })).ok, false);
    assert.equal((await ctx.run('deepthink_git', { command: 'diff --ext-diff' })).ok, false);
    ctx.destroy();

    const health = await effortApp.inject({ method: 'GET', url: '/health' });
    assert.equal(health.statusCode, 200);
    assert.equal('upstream' in health.json(), false);
    const badHost = await effortApp.inject({ method: 'GET', url: '/health', headers: { host: 'evil.com' } });
    assert.equal(badHost.statusCode, 403);
    const badOrigin = await effortApp.inject({ method: 'GET', url: '/health', headers: { origin: 'https://evil.com' } });
    assert.equal(badOrigin.statusCode, 403);
  });

  console.log(`\n[smokeOffline] ${passed} passed, ${failures.length} failed`);
  if (failures.length) {
    for (let i = 0; i < failures.length; i++) console.error(`\n--- ${failures[i].name} ---\n${failures[i].error}`);
    process.exitCode = 1;
  }
} finally {
  try { await effortApp?.close(); } catch {}
  try { shutdownSharedPool(); } catch {}
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
}