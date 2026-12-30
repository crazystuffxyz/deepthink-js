import Deepthink, {
  generateAndRunCode,
  selfConsistency,
  runDebate,
  runPlanAndExecute,
  runMoA,
  DEFAULT_TOOLS,
  compress,
  truncateMiddle,
  attachReflexion,
  makeCalibrator,
  makeEphemeralStore,
  PATTERNS,
  composePrompt,
  fingerprint,
  BENCH,
  OOD_BENCH,
  mutate,
  OPERATORS,
  runJSSandbox,
  runPythonSandbox,
  PYTHON_BIN,
  staticAnalysisAgent,
  FILE_BLOCK_PROMPT,
  parseFilesFromResponse,
  applyPatchBlocks,
  checkSyntaxAST,
  applyEvolvedPrompt,
} from '../dist/index.js';

const MODEL = process.env.DEEPTHINK_MODEL || 'deepseek-v4.1-flash:1214-cloud';
const dt = new Deepthink(MODEL, [], { provider: 'ollama' });
const callChat = dt.callChat.bind(dt);

let pass = 0;
let fail = 0;
async function t(label, fn) {
  process.stdout.write(`  ${label} ... `);
  const t0 = Date.now();
  try {
    const r = await fn();
    const ms = Date.now() - t0;
    const preview = typeof r === 'string' ? r.slice(0, 60).replace(/\n/g, ' ') : JSON.stringify(r).slice(0, 60);
    console.log(`OK [${ms}ms] ${preview}`);
    pass++;
  } catch (e) {
    console.log(`FAIL: ${e.message}`);
    fail++;
  }
}

async function main() {
  console.log(`== smoke_v140 = ${MODEL} ==`);

  await t('generate plain', () => dt.generate('What is 2+2?'));
  await t('generate integer type', () => dt.generate('How many sides does a hexagon have?', { type: 'integer' }));
  await t('selfConsistency', async () => {
    const r = await selfConsistency(callChat, 'Pick a number 1-5', { samples: 3, samplingProfile: 'json' });
    return { answer: r.answer, count: r.count };
  });
  await t('debate', async () => {
    const r = await runDebate(callChat, 'Is the sky blue?', { debateRounds: 1 });
    return r.answer;
  });
  await t('planExecute', async () => {
    const r = await runPlanAndExecute(callChat, 'Compute 3+4', { type: 'string' });
    return r.answer;
  });
  await t('MoA', async () => {
    const callers = [
      { name: 'a', callChat: (m, s, oc, o) => callChat(m, s, oc, { ...o, samplingProfile: 'creative' }) },
      { name: 'b', callChat: (m, s, oc, o) => callChat(m, s, oc, { ...o, samplingProfile: 'reasoning' }) },
    ];
    return runMoA(callers, callChat, 'Name a prime number');
  });
  await t('reflexion', async () => {
    const rx = attachReflexion(callChat, 'test problem');
    return { hintLen: (await rx.getHint()).length, size: rx.store.size() };
  });
  await t('calibrator', () => makeCalibrator().summary());
  await t('memory store/recall', () => {
    const s = makeEphemeralStore();
    s.set('a', 1);
    s.set('b', 2);
    return { a: s.get('a'), b: s.get('b'), stats: s.stats() };
  });
  await t('compress + truncateMiddle', async () => {
    const msgs = Array.from({ length: 12 }, (_, i) => ({ role: 'user', content: `sentence ${i} `.repeat(40) }));
    const tm = truncateMiddle(msgs, 2, 2);
    const c = await compress(callChat, msgs, { maxTokens: 60, samplingProfile: 'json' });
    return { compressed: c.length, truncated: tm.length };
  });
  await t('toolLoop default tools', () => ({ tools: DEFAULT_TOOLS.map((x) => x.name) }));
  await t('runJSSandbox', () => runJSSandbox('console.log("hi from sandbox"); return 6 * 7;'));
  if (PYTHON_BIN) {
    await t('runPythonSandbox', () => runPythonSandbox('print(2 + 2)'));
  } else {
    console.log('  runPythonSandbox ... SKIP (no python)');
  }
  await t('PATTERNS available', () => ({ count: PATTERNS.length, first: PATTERNS[0].name }));
  await t('composePrompt + fingerprint', () => {
    const p = composePrompt(PATTERNS.slice(0, 2), { tone: 'neutral' });
    return { promptLen: p.length, fp: fingerprint(p) };
  });
  await t('BENCH load', () => ({ count: BENCH.length, oodCount: OOD_BENCH.length }));
  await t('mutate operators', async () => {
    const cand = { id: 'test', parent: null, operator: 'seed', systemPrompt: PATTERNS[0].template, n: 1, names: [], thinkers: [], tone: 'neutral' };
    const m = await mutate(cand, { callChat, opts: {} }, () => 0.5);
    return { ops: OPERATORS.length, mutated: m.length, sample: m[0]?.operator };
  });
  await t('applyEvolvedPrompt', () => applyEvolvedPrompt(callChat, 'Reply briefly.', 'What is 6*7?', {}));
  await t('generateAndRunCode', async () => {
    const r = await generateAndRunCode(callChat, 'Compute 5 factorial', 'Compute 5!', { mcts: false });
    return { result: String(r.result).slice(0, 60), validated: r.sandboxValidated };
  });
  await t('staticAnalysisAgent', async () => ({ issues: (await staticAnalysisAgent(null, { 'ok.js': 'console.log("hi")' }, 'noop', {})).length }));
  await t('parseFilesFromResponse (empty)', () => parseFilesFromResponse('no file blocks here'));
  await t('applyPatchBlocks (empty)', () => applyPatchBlocks('', { 'a.js': 'old' }));
  await t('checkSyntaxAST on dist/index.js', () => checkSyntaxAST('dist/index.js'));
  await t('FILE_BLOCK_PROMPT exists', () => FILE_BLOCK_PROMPT.slice(0, 30));

  console.log(`\n== ${pass} pass, ${fail} fail ==`);
  dt.destroy();
  process.exit(fail > 0 ? 1 : 0);
}

main().catch((e) => {
  console.error('FATAL:', e);
  dt.destroy();
  process.exit(2);
});