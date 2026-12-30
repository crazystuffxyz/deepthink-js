// test_coreRegression.js: phase 1 core regressions (CORE-01..CORE-15) plus
// the repair-round core fixes (think tags, abort classification, parseDataType
// overloads, linear JSON scan, loadImages confinement).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

import { Deepthink } from '../dist/thinking/deepthink.js';
import { parseDataType } from '../dist/thinking/dataTypes.js';
import { extractJsonCandidate, parseJsonSafe } from '../dist/parse/json.js';
import { makePlan } from '../dist/thinking/planAndExecute.js';
import { loadImages } from '../dist/thinking/images.js';
import { buildOllamaClient } from '../dist/providers/index.js';
import { TraceStore } from '../dist/thinking/trace.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const LT = String.fromCharCode(60);
const GT = String.fromCharCode(62);
const OPEN_THINK = LT + 'think' + GT;
const CLOSE_THINK = LT + '/think' + GT;

let passed = 0;
let failed = 0;

async function test(label, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ok  ${label}`);
  } catch (e) {
    failed++;
    console.log(`  FAIL ${label}\n      ${e.message}`);
  }
}

function makeDt(fake) {
  const dt = new Deepthink('fake-model', [], { provider: 'ollama' }, 2, null, { adaptiveConcurrency: false, traceMode: 'off' });
  if (fake) dt.callChat = fake;
  return dt;
}

console.log('test_coreRegression');

// ---- CORE-01 ----

const CORE01_CHILD = `
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
const root = process.argv[2];
const mod = (p) => import(pathToFileURL(path.join(root, 'dist', p)).href);
const { loadConcurrencyCache, AdaptiveConcurrency } = await mod('thinking/concurrency.js');
const { Deepthink } = await mod('thinking/deepthink.js');
const cachePath = path.join(os.tmpdir(), 'deepthink-concurrency.json');
for (const raw of ['null', '[]', '0', '"x"', '{']) {
  fs.writeFileSync(cachePath, raw, 'utf-8');
  const c = loadConcurrencyCache();
  assert.ok(c && typeof c === 'object' && !Array.isArray(c), 'cache not an object for ' + raw);
  assert.equal(Object.keys(c).length, 0, 'unexpected entries for ' + raw);
  const ac = new AdaptiveConcurrency({ model: 'some-model' });
  assert.equal(ac.level, 2, 'start level for ' + raw);
  const dt = new Deepthink('some-model', [], { provider: 'ollama' }, Infinity, null, { adaptiveConcurrency: true, traceMode: 'off' });
  assert.equal(dt.concurrencyScaler.current, 2, 'dt scaler level for ' + raw);
  dt.destroy();
}
fs.writeFileSync(cachePath, JSON.stringify({ m1: { level: 5, when: 1 }, bad: { level: 'abc' }, arr: [1], huge: { level: 99, when: 2 } }), 'utf-8');
assert.deepEqual(loadConcurrencyCache(), { m1: { level: 5, when: 1 }, huge: { level: 99, when: 2 } });
assert.equal(new AdaptiveConcurrency({ model: 'm1' }).level, 5);
assert.equal(new AdaptiveConcurrency({ model: 'bad' }).level, 2);
assert.equal(new AdaptiveConcurrency({ model: 'huge', max: 32 }).level, 32);
console.log('CORE01_OK');
`;

await test('CORE-01 AdaptiveConcurrency constructs when temp cache holds JSON null or scalars', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-core01-'));
  try {
    const script = path.join(dir, 'child.mjs');
    fs.writeFileSync(script, CORE01_CHILD, 'utf-8');
    const r = spawnSync(process.execPath, [script, ROOT], {
      env: { ...process.env, TEMP: dir, TMP: dir, TMPDIR: dir },
      encoding: 'utf-8',
      timeout: 20000
    });
    assert.equal(r.status, 0, `child failed: ${r.stderr || r.stdout}`);
    assert.ok(r.stdout.includes('CORE01_OK'), `child stdout: ${r.stdout}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---- CORE-02 ----

await test('CORE-02 commitment-boundary exit keeps the revision, not an older draft', async () => {
  const phases = [];
  const fake = async (messages, stream, onChunk, opts) => {
    phases.push(opts?._phase);
    if (opts?._phase === 'checks') return { content: '{"verdict":"NO","reason":"the explanation omits the key step"}' };
    if (opts?._phase === 'revise') return { content: 'REVISED explanation with the key step included and fully justified.\nANSWER: 42' };
    return { content: 'initial draft reasoning, somewhat incomplete.\nANSWER: 42' };
  };
  const dt = makeDt(fake);
  try {
    const out = await dt.generate('What is 6*7?', {
      depth: 0,
      checks: 1,
      systemPrompt: 'Respond with ANSWER: X.',
      maxCheckIterations: 3,
      finalConsistency: false,
      decisionProvider: 'heuristic'
    });
    assert.ok(String(out).includes('REVISED'), 'returned: ' + String(out).slice(0, 120));
    assert.deepEqual(phases, ['final', 'checks', 'revise']);
  } finally {
    dt.destroy();
  }
});

// ---- CORE-03 / CORE-04 / CORE-12 ----

await test('CORE-03 depth 0, checks 1 still runs the final consistency sample', async () => {
  const phases = [];
  const fake = async (messages, stream, onChunk, opts) => {
    phases.push(opts?._phase);
    if (opts?._phase === 'checks') return { content: '{"verdict":"YES","reason":"looks right"}' };
    if (opts?._phase === 'consistency') return { content: 'ANSWER: 42' };
    return { content: 'Reasoning here.\nANSWER: 42' };
  };
  const dt = makeDt(fake);
  try {
    await dt.generate('What is 6*7?', {
      depth: 0,
      checks: 1,
      systemPrompt: 'Respond with ANSWER: X.',
      finalConsistency: true,
      decisionProvider: 'heuristic'
    });
    assert.ok(phases.includes('consistency'), 'phases=' + phases.join(','));
    assert.deepEqual(phases, ['final', 'checks', 'consistency']);
  } finally {
    dt.destroy();
  }
});

function verdictFake(mode) {
  const phases = [];
  const fake = async (messages, stream, onChunk, opts) => {
    phases.push(opts?._phase);
    if (opts?._phase === 'think') return { content: 'reasoning\nANSWER: 42\nCONFIDENCE: 1' };
    if (opts?._phase === 'compute') return { content: '{"mode":"none"}' };
    if (opts?._phase === 'probe_verdict') {
      if (mode === 'throw') throw new Error('grader boom');
      return { content: 'Reasoning here.\nANSWER: 42' };
    }
    if (opts?._phase === 'checks') return { content: '{"verdict":"YES","reason":"ok"}' };
    if (opts?._phase === 'consistency') return { content: 'ANSWER: 42' };
    return { content: 'draft\nANSWER: 42' };
  };
  return { fake, phases };
}

await test('CORE-04 probe grader throw leaves consensus untrusted and consistency runs', async () => {
  const { fake, phases } = verdictFake('throw');
  const dt = makeDt(fake);
  try {
    await dt.generate('What is 6*7?', { depth: 1, checks: 1, decisionProvider: 'heuristic' });
    assert.ok(phases.includes('probe_verdict'), 'no grader call: ' + phases.join(','));
    assert.ok(phases.includes('consistency'), 'no consistency: ' + phases.join(','));
  } finally {
    dt.destroy();
  }
});

await test('CORE-04 unparseable probe grader reply leaves consensus untrusted', async () => {
  const { fake, phases } = verdictFake('nonjson');
  const dt = makeDt(fake);
  try {
    await dt.generate('What is 6*7?', { depth: 1, checks: 1, decisionProvider: 'heuristic' });
    assert.ok(phases.includes('probe_verdict'), 'no grader call: ' + phases.join(','));
    assert.ok(phases.includes('consistency'), 'no consistency: ' + phases.join(','));
  } finally {
    dt.destroy();
  }
});

await test('CORE-12 finalConsistency runs with no format directive present', async () => {
  const phases = [];
  let n = 0;
  let consistencyMsgs = null;
  const fake = async (messages, stream, onChunk, opts) => {
    phases.push(opts?._phase);
    if (opts?._phase === 'think') return { content: `reasoning\nANSWER: ${++n}\nCONFIDENCE: 0.2` };
    if (opts?._phase === 'compute') return { content: '{"mode":"none"}' };
    if (opts?._phase === 'checks') return { content: '{"verdict":"YES","reason":"ok"}' };
    if (opts?._phase === 'consistency') {
      consistencyMsgs = messages;
      return { content: 'ANSWER: 42' };
    }
    return { content: 'draft reasoning\nANSWER: 42' };
  };
  const dt = makeDt(fake);
  try {
    await dt.generate('What is 6*7?', { depth: 1, checks: 1, decisionProvider: 'heuristic' });
    assert.ok(phases.includes('consistency'), 'phases=' + phases.join(','));
    assert.ok(consistencyMsgs, 'consistency call captured');
    const sys = consistencyMsgs.map((m) => m.content).join('\n');
    assert.ok(sys.includes('Solve the problem independently from scratch'), 'consistency prompt missing');
  } finally {
    dt.destroy();
  }
});

// ---- CORE-05 ----

await test('CORE-05 runChecks parses fenced and prose-wrapped JSON verdicts', async () => {
  let reply = '';
  const dt = makeDt(async () => ({ content: reply }));
  try {
    const cases = [
      ['```json\n{"verdict":"YES","reason":"correct"}\n```', true],
      ['Reasoning about it...\n{"verdict":"YES","reason":"ok"}', true],
      ['YES', true],
      ['NO: missing step', false],
      ['```json\n{"verdict":"NO","reason":"wrong value"}\n```', false]
    ];
    for (const [text, want] of cases) {
      reply = text;
      const res = await dt.runChecks('What is 6*7?', 'draft ANSWER: 42', 1, { decisionProvider: 'heuristic' });
      assert.equal(res.length, 1);
      assert.equal(res[0].correct, want, `${JSON.stringify(text)} -> ${JSON.stringify(res[0])}`);
    }
  } finally {
    dt.destroy();
  }
});

await test('CORE-05 fenced YES checker reply produces no revision round', async () => {
  const phases = [];
  const fake = async (messages, stream, onChunk, opts) => {
    phases.push(opts?._phase);
    if (opts?._phase === 'checks') return { content: '```json\n{"verdict":"YES","reason":"correct"}\n```' };
    return { content: 'Some reasoning.\nANSWER: 42' };
  };
  const dt = makeDt(fake);
  try {
    await dt.generate('What is 6*7?', {
      depth: 0,
      checks: 1,
      systemPrompt: 'Respond with ANSWER: X.',
      maxCheckIterations: 3,
      finalConsistency: false,
      decisionProvider: 'heuristic'
    });
    assert.deepEqual(phases, ['final', 'checks']);
  } finally {
    dt.destroy();
  }
});

// ---- CORE-06 ----

const PROOF_INPUT = 'Prove that for every integer n, the expression has the stated property.';

function rosterProbe() {
  const checkers = [];
  const fake = async (messages, stream, onChunk, opts) => {
    if (opts?._phase === 'checks') {
      const sys = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n');
      const user = messages.filter((m) => m.role === 'user').map((m) => m.content).join('\n');
      checkers.push({ sys, user });
      return { content: '{"verdict":"YES","reason":"ok"}' };
    }
    if (opts?._phase === 'compute') return { content: '{"mode":"none"}' };
    if (opts?._phase === 'probe_verdict') return { content: '{"total":0.9,"flaw":"","verdict":"SOUND"}' };
    if (opts?._phase === 'think') return { content: 'reasoning\nANSWER: 42\nCONFIDENCE: 0.8' };
    if (opts?._phase === 'consistency') return { content: 'ANSWER: 42' };
    return { content: 'proof draft\nANSWER: 42' };
  };
  return { fake, checkers };
}

await test('CORE-06 proof and step-level personas all run at depth 3, checks 2', async () => {
  const { fake, checkers } = rosterProbe();
  const dt = makeDt(fake);
  try {
    await dt.generate(PROOF_INPUT, { depth: 3, checks: 2, decisionProvider: 'heuristic' });
  } finally {
    dt.destroy();
  }
  const all = checkers.map((c) => c.sys).join('\n');
  for (const marker of ['Step-Level Verifier', 'Case Exhaustion Checker', 'Lemma Validator', 'Counterexample Hunter']) {
    assert.ok(all.includes(marker), 'missing ' + marker);
  }
  assert.equal(checkers.length, 6, 'checkers: ' + checkers.length);
  const step = checkers.find((c) => c.sys.includes('Step-Level Verifier'));
  const standard = checkers.find((c) => c.sys.includes('Independent Verifier'));
  assert.ok(step && standard, 'missing step-level or standard persona');
  assert.ok(step.user.includes('proof draft'), 'StepLevel should see the full draft');
  assert.ok(!step.user.includes('<claimed answer>'), 'StepLevel should not get the blind claimed answer');
  assert.ok(standard.user.includes('<claimed answer>'), 'blind Standard checker should get the claimed answer');
});

await test('CORE-06 checks budget caps base personas while CounterexampleSearch still runs', async () => {
  const { fake, checkers } = rosterProbe();
  const dt = makeDt(fake);
  try {
    await dt.generate(PROOF_INPUT, { depth: 1, checks: 20, decisionProvider: 'heuristic' });
  } finally {
    dt.destroy();
  }
  const all = checkers.map((c) => c.sys).join('\n');
  for (const marker of ['Case Exhaustion Checker', 'Lemma Validator', 'Counterexample Hunter']) {
    assert.ok(all.includes(marker), 'missing ' + marker);
  }
  assert.equal(checkers.length, 8, 'checkers: ' + checkers.length);
});

await test('CORE-06 StepLevel persona still runs at checks 1, depth 3', async () => {
  const { fake, checkers } = rosterProbe();
  const dt = makeDt(fake);
  try {
    await dt.generate(PROOF_INPUT, { depth: 3, checks: 1, decisionProvider: 'heuristic' });
  } finally {
    dt.destroy();
  }
  const all = checkers.map((c) => c.sys).join('\n');
  assert.ok(all.includes('Step-Level Verifier'), 'missing StepLevel');
  assert.ok(all.includes('Counterexample Hunter'), 'missing CounterexampleSearch');
  assert.equal(checkers.length, 5, 'checkers: ' + checkers.length);
});

// ---- CORE-07 ----

await test('CORE-07 blind checkers never see sandboxPrefix; full mode keeps it', async () => {
  const prompts = [];
  const dt = makeDt(async (messages, stream, onChunk, opts) => {
    if (opts?._phase === 'checks') {
      prompts.push(messages.map((m) => m.content).join('\n'));
      return { content: '{"verdict":"YES","reason":"ok"}' };
    }
    return { content: 'ANSWER: 42' };
  });
  try {
    const sandboxPrefix = [{ role: 'system', content: '<<<SANDBOX_CANDIDATE>>>\nSANDBOX RESULT\nTask: compute 6*7\nResult: 42' }];
    await dt.runChecks('What is 6*7?', 'draft ANSWER: 42', 1, { decisionProvider: 'heuristic' }, null, sandboxPrefix);
    assert.equal(prompts.length, 1);
    assert.ok(!prompts[0].includes('SANDBOX_CANDIDATE'), 'candidate leaked to blind checker');
    assert.ok(!prompts[0].includes('SANDBOX RESULT'), 'sandbox result leaked to blind checker');
    prompts.length = 0;
    await dt.runChecks('What is 6*7?', 'draft ANSWER: 42', 1, { decisionProvider: 'heuristic', checkStyle: 'full' }, null, sandboxPrefix);
    assert.equal(prompts.length, 1);
    assert.ok(prompts[0].includes('SANDBOX_CANDIDATE'), 'full mode should keep the sandbox prefix');
    assert.ok(prompts[0].includes('SANDBOX RESULT'), 'full mode should keep the sandbox result');
  } finally {
    dt.destroy();
  }
});

// ---- CORE-08 ----

await test('CORE-08 reflexion hint reaches the final prompt and caller opts stay untouched', async () => {
  const finalMsgs = [];
  const fake = async (messages, stream, onChunk, opts) => {
    if (opts?._phase === 'compute') return { content: '{"mode":"none"}' };
    if (opts?._phase === 'think') return { content: 'reasoning\nANSWER: 42\nCONFIDENCE: 1' };
    if (opts?._phase === 'probe_verdict') return { content: '{"total":0.9,"flaw":"","verdict":"SOUND"}' };
    if (opts?._phase === 'final') {
      finalMsgs.push(messages);
      return { content: 'Reasoning.\nANSWER: 42' };
    }
    return { content: 'ok' };
  };
  const opts = {
    depth: 1,
    reflexion: true,
    decisionProvider: 'heuristic',
    lessons: [{ input: 'What is 6*7?', lesson: 'ALWAYS CHECK THE EDGE CASES FIRST', key: 'what show steps' }]
  };
  const before = JSON.stringify(opts);
  const dt = makeDt(fake);
  try {
    await dt.generate('What is 6*7? Show the steps.', opts);
  } finally {
    dt.destroy();
  }
  const flat = finalMsgs.flat().map((m) => m.content).join('\n---\n');
  assert.ok(flat.includes('ALWAYS CHECK THE EDGE CASES FIRST'), 'hint missing from final prompt');
  assert.equal(JSON.stringify(opts), before, 'caller opts mutated');
  assert.equal(Object.prototype.hasOwnProperty.call(opts, 'systemPrompt'), false, 'caller opts gained systemPrompt');
});

// ---- CORE-09 ----

await test('CORE-09 makePlan aligns prompt and schema with {steps:[{step,action}]}', async () => {
  let reply = '';
  const systems = [];
  const fake = async (messages) => {
    systems.push(messages[0].content);
    return { content: reply };
  };
  const input = 'do the thing';

  reply = '{"plan":["step one","step two"],"reasoning":"two parts"}';
  assert.deepEqual(await makePlan(fake, input), ['step one', 'step two']);

  reply = '{"steps":[{"step":1,"action":"a"},{"step":2,"action":"b"}]}';
  assert.deepEqual(await makePlan(fake, input), ['a', 'b']);

  reply = '```json\n{"steps":[{"step":1,"action":"fenced action"}]}\n```';
  assert.deepEqual(await makePlan(fake, input), ['fenced action']);

  reply = '{"plan":["step one","step two"],"reasoning":"cap"}';
  assert.deepEqual(await makePlan(fake, input, { maxSteps: 1 }), ['step one']);

  reply = 'no json at all';
  assert.deepEqual(await makePlan(fake, input), ['Address: do the thing']);

  for (const sys of systems) {
    assert.ok(sys.includes('"steps"'), 'prompt should request the steps shape');
    assert.ok(sys.includes('"action"'), 'prompt should name the action field');
    assert.ok(!sys.includes('"plan":'), 'prompt should not request the legacy plan shape');
  }
});

// ---- CORE-10 ----

async function generateWithFirst(first, second = 'The final answer is 42.') {
  const calls = [];
  const dt = new Deepthink('fake-model', [], { provider: 'ollama' }, 2, null, { adaptiveConcurrency: false, traceMode: 'off' });
  dt.buildClient = () => ({
    chat: async (params) => {
      calls.push(params);
      return { content: calls.length === 1 ? first : second, thinking: '' };
    }
  });
  try {
    const out = await dt.generate('What is the total?', { depth: 0, checks: 0, decisionProvider: 'heuristic' });
    return { out, calls };
  } finally {
    dt.destroy();
  }
}

await test('CORE-10 currency answer is not treated as truncation (single provider call)', async () => {
  const currency = 'The invoice total is $217.55 for the first month and the remaining balance is covered by the annual plan, so the final amount is 217.\nANSWER: 217';
  const { out, calls } = await generateWithFirst(currency);
  assert.equal(calls.length, 1, 'provider calls=' + calls.length);
  assert.ok(String(out).includes('$217.55'), 'returned text: ' + String(out).slice(0, 80));
});

await test('CORE-10 genuine cutoff still retries with a finish directive', async () => {
  const cutoff = 'We expand the series carefully step by step and obtain the closed form ' + '\\frac{1';
  const { out, calls } = await generateWithFirst(cutoff);
  assert.equal(calls.length, 2, 'provider calls=' + calls.length);
  const secondPrompt = calls[1].messages.map((m) => m.content).join('\n');
  assert.ok(secondPrompt.includes('cut off mid-sentence'), 'finish directive missing');
  assert.ok(String(out).includes('42'), 'returned: ' + String(out).slice(0, 80));
});

await test('CORE-10 truncation boundary cases through generate', async () => {
  const longLower = 'We examine every boundary case carefully. '.repeat(10) + 'so the result holds throughout the domain';
  const longEq = 'We analyze the sequence and find the closed form by induction on n. '.repeat(8) + 'so the final value is 42';
  const openDollar = 'After substituting the boundary conditions we are left with $x + y';
  const twoCurrency = 'It costs $10 and $20 total, which is the answer to the problem stated above here.';
  const cases = [
    [longEq, 1],
    [longLower, 2],
    [openDollar, 2],
    [twoCurrency, 1]
  ];
  for (const [text, want] of cases) {
    const { calls } = await generateWithFirst(text);
    assert.equal(calls.length, want, `${text.slice(-40)} -> calls ${calls.length}`);
  }
});

// ---- CORE-11 ----

await test('CORE-11 ollamaOutput uses real think tags and keeps the typed parse result', async () => {
  const run = async (type, content, thinking) => {
    const dt = new Deepthink('fake-model', [], { provider: 'ollama' }, 2, null, { adaptiveConcurrency: false, traceMode: 'off' });
    dt.buildClient = () => ({ chat: async () => ({ content, thinking }) });
    try {
      return await dt.generate('What is 6*7?', { type, depth: 0, checks: 0, ollamaOutput: true, decisionProvider: 'heuristic' });
    } finally {
      dt.destroy();
    }
  };
  const outStr = await run('string', 'Reasoning\nANSWER: 42', 'let me think');
  assert.equal(typeof outStr, 'string');
  assert.ok(outStr.startsWith(OPEN_THINK + '\n'), 'missing open think tag: ' + JSON.stringify(outStr.slice(0, 20)));
  assert.ok(outStr.includes('\n' + CLOSE_THINK + '\n\n'), 'missing close think tag');
  assert.ok(outStr.includes('let me think'));
  assert.ok(outStr.includes('Reasoning'));
  assert.equal(await run('integer', 'Reasoning\nANSWER: 42', ''), 42);
  assert.equal(await run('integer', 'Reasoning\nANSWER: 42', 'let me think'), 42);
  assert.equal(await run('boolean', 'Reasoning\nThe answer is true', 'hmm'), true);
});

// ---- repair: provider stream think tags ----

await test('repair providers stream emits real think tags for ollamaOutput (fake ollama stream)', async () => {
  const parts = [
    { model: 'm', message: { role: 'assistant', content: '', thinking: 'step one ' }, done: false },
    { model: 'm', message: { role: 'assistant', content: '', thinking: 'step two' }, done: false },
    { model: 'm', message: { role: 'assistant', content: 'ANSWER: 42', thinking: '' }, done: false },
    { model: 'm', message: { role: 'assistant', content: '', thinking: '' }, done: true, prompt_eval_count: 10, eval_count: 5 }
  ];
  const srv = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      for (const p of parts) res.write(JSON.stringify(p) + '\n');
      res.end();
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const host = `http://127.0.0.1:${srv.address().port}`;
  try {
    const client = buildOllamaClient({ host }, null);
    const chunks = [];
    const r = await client.chat({
      model: 'm',
      messages: [{ role: 'user', content: 'hi' }],
      stream: true,
      onChunk: (chunk, meta) => chunks.push([chunk, meta.kind]),
      ollamaOutput: true,
      options: {}
    });
    assert.equal(r.content, 'ANSWER: 42');
    assert.equal(r.thinking, 'step one step two');
    assert.deepEqual(chunks, [
      [OPEN_THINK + '\n', 'content'],
      ['step one ', 'content'],
      ['step two', 'content'],
      ['\n' + CLOSE_THINK + '\n\n', 'content'],
      ['ANSWER: 42', 'content']
    ]);
    const chunksPlain = [];
    const r2 = await client.chat({
      model: 'm',
      messages: [{ role: 'user', content: 'hi' }],
      stream: true,
      onChunk: (chunk, meta) => chunksPlain.push([chunk, meta.kind]),
      options: {}
    });
    assert.equal(r2.content, 'ANSWER: 42');
    assert.equal(r2.thinking, 'step one step two');
    assert.deepEqual(chunksPlain, [
      ['step one ', 'thinking'],
      ['step two', 'thinking'],
      ['ANSWER: 42', 'content']
    ]);
    assert.ok(!chunksPlain.some(([c]) => c.includes(OPEN_THINK)), 'plain stream should not wrap tags');
  } finally {
    try { srv.closeAllConnections?.(); } catch { /* ignore */ }
    await new Promise((r) => srv.close(r));
  }
});

// ---- CORE-13 / repair parseDataType ----

await test('CORE-13 boolean parsing handles negations, invalid, incorrect and trailing digits', async () => {
  const table = [
    ['true', true],
    ['YES', true],
    ['correct', true],
    ['valid', true],
    ['the answer is true', true],
    ['1', true],
    ['false', false],
    ['invalid', false],
    ['incorrect', false],
    ['this is not true', false],
    ['not valid', false],
    ['no', false],
    ['untrue', false],
    ['the answer is 10', false],
    ['0', false]
  ];
  for (const [text, want] of table) {
    assert.equal(parseDataType(text, 'boolean'), want, `${JSON.stringify(text)} -> boolean`);
  }
});

await test('repair parseDataType overloads at runtime (json object/array, numbers, think stripping)', async () => {
  assert.deepEqual(parseDataType('{"a":1}', 'json'), { a: 1 });
  assert.deepEqual(parseDataType('[1,2,3]', 'json'), [1, 2, 3]);
  assert.deepEqual(parseDataType('```json\n{"ok":true}\n```', 'json'), { ok: true });
  assert.deepEqual(parseDataType(OPEN_THINK + 'maybe 9' + CLOSE_THINK + ' {"a":1}', 'json'), { a: 1 });
  assert.equal(parseDataType('The answer is 42.', 'integer'), 42);
  assert.equal(parseDataType('x = -7', 'integer'), -7);
  assert.equal(parseDataType('Reasoning\nANSWER: 42', 'integer'), 42);
  assert.equal(parseDataType(OPEN_THINK + '99' + CLOSE_THINK + ' ANSWER: 7', 'integer'), 7);
  assert.equal(parseDataType('approximately 3.14', 'double'), 3.14);
  assert.equal(parseDataType('no digits here', 'integer'), 0);
  assert.equal(parseDataType('no digits here', 'double'), 0);
  assert.equal(parseDataType('  padded text  ', 'string'), 'padded text');
});

// ---- CORE-14 / repair linear scan ----

await test('CORE-14 extractJsonCandidate validates candidates and finds the real JSON', async () => {
  const cases = [
    ['Draft:\n```json\n{not valid json}\n```\nFinal: {"ok":true}', { ok: true }],
    ['Answer: [1] see also {"ok":true}', { ok: true }],
    ['The fraction \\frac{1}{2} then {"ok":true}', { ok: true }]
  ];
  for (const [text, want] of cases) {
    const cand = extractJsonCandidate(text);
    assert.ok(cand, 'no candidate for ' + JSON.stringify(text));
    assert.deepEqual(JSON.parse(cand), want, 'candidate: ' + cand);
  }
  assert.equal(extractJsonCandidate('```json\n{"a":1}\n```'), '{"a":1}');
  assert.deepEqual(JSON.parse(extractJsonCandidate('Answer: [1,2,3]')), [1, 2, 3]);
  assert.equal(extractJsonCandidate('no json anywhere'), null);
  const res = parseJsonSafe('Draft:\n```json\n{not valid json}\n```\nFinal: {"ok":true}', z.object({ ok: z.boolean() }));
  assert.equal(res.ok, true);
  assert.deepEqual(res.data, { ok: true });
});

await test('repair parse/json candidate scan stays linear on 120KB with 3000 unclosed braces', async () => {
  const big = '{'.repeat(3000) + 'x'.repeat(120_000 - 3000);
  let t0 = performance.now();
  const a = extractJsonCandidate(big);
  const msA = performance.now() - t0;
  assert.equal(a, null);
  assert.ok(msA < 100, `unclosed scan took ${msA.toFixed(1)}ms`);

  const trailing = 'x'.repeat(117_000) + '{'.repeat(3000) + '{"ok":true}';
  t0 = performance.now();
  const b = extractJsonCandidate(trailing);
  const msB = performance.now() - t0;
  assert.equal(b, '{"ok":true}');
  assert.ok(msB < 100, `trailing scan took ${msB.toFixed(1)}ms`);
});

// ---- CORE-15 ----

await test('CORE-15 blind checker gets the last ANSWER and a cleaned Verified Answer stamp', async () => {
  const prompts = [];
  let response = '';
  const dt = makeDt(async (messages, stream, onChunk, opts) => {
    if (opts?._phase === 'checks') {
      prompts.push(messages.map((m) => m.content).join('\n'));
      return { content: '{"verdict":"YES","reason":"ok"}' };
    }
    return { content: 'ANSWER: 42' };
  });
  try {
    const cases = [
      ['draft ANSWER: 3\nmore\nANSWER: 7', '7'],
      ['proof ...\n\n**Verified Answer: 42**', '42'],
      ['proof ...\n\n[42]', '42']
    ];
    for (const [text, want] of cases) {
      prompts.length = 0;
      response = text;
      await dt.runChecks('What is 6*7?', response, 1, { decisionProvider: 'heuristic' });
      assert.equal(prompts.length, 1);
      const wantBlock = `<claimed answer>\n${want}\n</claimed answer>`;
      assert.ok(prompts[0].includes(wantBlock), `claimed block missing for ${JSON.stringify(text)}: ${prompts[0].slice(-160)}`);
    }
  } finally {
    dt.destroy();
  }
});

// ---- repair: signal abort vs internal timeout classification ----

async function hangingServer() {
  let reqs = 0;
  let notify = null;
  const firstRequest = new Promise((resolve) => { notify = resolve; });
  const srv = http.createServer((req, res) => {
    reqs++;
    if (reqs === 1 && notify) notify();
    req.resume();
    req.on('error', () => {});
    res.on('error', () => {});
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return {
    host: `http://127.0.0.1:${srv.address().port}`,
    count: () => reqs,
    firstRequest,
    close: async () => {
      try { srv.closeAllConnections?.(); } catch { /* ignore */ }
      await new Promise((r) => srv.close(r));
    }
  };
}

await test('repair signal: internal timeout retries and classifies as timeout', async () => {
  const srv = await hangingServer();
  const saved = process.env.OLLAMA_TIMEOUT_MS;
  process.env.OLLAMA_TIMEOUT_MS = '60';
  const dt = new Deepthink('m', ['k-timeout'], { provider: 'ollama', host: srv.host }, Infinity, null, { adaptiveConcurrency: false, traceMode: 'off' });
  try {
    const trace = new TraceStore('flat', 50);
    const batch = { calls: 0, errors: 0, rateLimited: 0, timeouts: 0, latencies: [] };
    let err = null;
    try {
      await dt.callChat([{ role: 'user', content: 'hi' }], false, null, { _trace: trace, _batchStats: batch });
    } catch (e) {
      err = e;
    }
    assert.ok(err, 'expected callChat to reject on timeout');
    assert.equal(srv.count(), 3, 'server requests=' + srv.count());
    assert.equal(batch.calls, 3, 'batch calls=' + batch.calls);
    assert.equal(batch.timeouts, 3, 'batch timeouts=' + batch.timeouts);
    assert.equal(trace.events.length, 1);
    assert.equal(trace.events[0].status, 'timeout', 'trace status=' + trace.events[0].status);
  } finally {
    dt.destroy();
    if (saved === undefined) delete process.env.OLLAMA_TIMEOUT_MS;
    else process.env.OLLAMA_TIMEOUT_MS = saved;
    await srv.close();
  }
});

await test('repair signal: pre-aborted signal issues zero requests and never builds a client', async () => {
  const srv = await hangingServer();
  const saved = process.env.OLLAMA_TIMEOUT_MS;
  process.env.OLLAMA_TIMEOUT_MS = '5000';
  const dt = new Deepthink('m', ['k-pre'], { provider: 'ollama', host: srv.host }, Infinity, null, { adaptiveConcurrency: false, traceMode: 'off' });
  try {
    const ac = new AbortController();
    ac.abort();
    const batch = { calls: 0, errors: 0, rateLimited: 0, timeouts: 0, latencies: [] };
    let err = null;
    try {
      await dt.callChat([{ role: 'user', content: 'hi' }], false, null, { signal: ac.signal, _batchStats: batch });
    } catch (e) {
      err = e;
    }
    assert.ok(err, 'expected AbortError');
    assert.equal(err.name, 'AbortError');
    assert.equal(err.message, 'aborted');
    assert.equal(srv.count(), 0, 'server requests=' + srv.count());
    assert.equal(batch.calls, 0, 'batch calls=' + batch.calls);

    let built = 0;
    dt.buildClient = () => {
      built++;
      return { chat: async () => ({ content: 'late' }) };
    };
    let genErr = null;
    try {
      await dt.generate('What is 2+2?', { depth: 0, checks: 0, signal: ac.signal });
    } catch (e) {
      genErr = e;
    }
    assert.ok(genErr, 'expected generate to reject');
    assert.equal(genErr.name, 'AbortError');
    assert.equal(genErr.message, 'aborted');
    assert.equal(built, 0, 'generate built a client: ' + built);
    assert.equal(srv.count(), 0, 'server requests after generate=' + srv.count());
  } finally {
    dt.destroy();
    if (saved === undefined) delete process.env.OLLAMA_TIMEOUT_MS;
    else process.env.OLLAMA_TIMEOUT_MS = saved;
    await srv.close();
  }
});

await test('repair signal: abort mid-flight rejects AbortError after a single request', async () => {
  const srv = await hangingServer();
  const saved = process.env.OLLAMA_TIMEOUT_MS;
  process.env.OLLAMA_TIMEOUT_MS = '5000';
  const dt = new Deepthink('m', ['k-mid'], { provider: 'ollama', host: srv.host }, Infinity, null, { adaptiveConcurrency: false, traceMode: 'off' });
  try {
    const trace = new TraceStore('flat', 50);
    const batch = { calls: 0, errors: 0, rateLimited: 0, timeouts: 0, latencies: [] };
    const ac = new AbortController();
    const pending = dt.callChat([{ role: 'user', content: 'hi' }], false, null, { signal: ac.signal, _trace: trace, _batchStats: batch })
      .then(() => ({ result: true, err: null }), (e) => ({ result: false, err: e }));
    await srv.firstRequest;
    const t0 = Date.now();
    ac.abort();
    const outcome = await pending;
    const ms = Date.now() - t0;
    const err = outcome.err;
    assert.ok(err, 'expected AbortError');
    assert.equal(err.name, 'AbortError');
    assert.ok(ms < 2000, 'abort took ' + ms + 'ms');
    assert.equal(srv.count(), 1, 'server requests=' + srv.count());
    assert.equal(batch.calls, 0, 'caller abort should not count as a provider error');
    assert.equal(trace.events.length, 1);
    assert.equal(trace.events[0].status, 'aborted', 'trace status=' + trace.events[0].status);
  } finally {
    dt.destroy();
    if (saved === undefined) delete process.env.OLLAMA_TIMEOUT_MS;
    else process.env.OLLAMA_TIMEOUT_MS = saved;
    await srv.close();
  }
});

// ---- repair: loadImages confinement ----

await test('repair loadImages: {path} is trusted, string path outside cwd/tmp rejected unless allowed', async () => {
  const scratch = path.join(ROOT, '.audit', 'tmp-p4-core', `imgs-${process.pid}-${Date.now()}`);
  fs.mkdirSync(scratch, { recursive: true });
  const img = path.join(scratch, 'tiny.png');
  const txt = path.join(scratch, 'note.txt');
  fs.writeFileSync(img, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  fs.writeFileSync(txt, 'not an image');
  const origCwd = process.cwd();
  const relToTmp = path.relative(os.tmpdir(), img);
  const outsideTmp = path.isAbsolute(relToTmp) || relToTmp.startsWith('..');
  try {
    process.chdir(os.tmpdir());
    const rejects = [];
    const onReject = (reason, source) => rejects.push({ reason, source });
    const blocked = await loadImages([img], { onReject });
    if (outsideTmp) {
      assert.equal(blocked.length, 0);
      assert.equal(rejects.length, 1);
      assert.equal(rejects[0].reason, 'local path outside cwd/tmp');
      assert.equal(rejects[0].source, img);
    } else {
      // repo itself lives under tmpdir, so string paths are already inside the allowed root
      assert.equal(blocked.length, 1);
    }

    rejects.length = 0;
    const viaObject = await loadImages([{ path: img }], { onReject });
    assert.equal(viaObject.length, 1);
    assert.ok(viaObject[0].startsWith('data:image/png;base64,'));
    assert.equal(rejects.length, 0);

    rejects.length = 0;
    const allowed = await loadImages([img], { allowLocalFiles: true, onReject });
    assert.equal(allowed.length, 1);
    assert.ok(allowed[0].startsWith('data:image/png;base64,'));
    assert.equal(rejects.length, 0);

    rejects.length = 0;
    const missing = await loadImages([{ path: path.join(scratch, 'missing.png') }], { onReject });
    assert.equal(missing.length, 0);
    assert.equal(rejects[0].reason, 'not found');
    assert.equal(typeof rejects[0].source, 'object');

    rejects.length = 0;
    const badExt = await loadImages([{ path: txt }], { onReject });
    assert.equal(badExt.length, 0);
    assert.equal(rejects[0].reason, 'not an image extension');
  } finally {
    process.chdir(origCwd);
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

console.log(`\ncore regression: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
