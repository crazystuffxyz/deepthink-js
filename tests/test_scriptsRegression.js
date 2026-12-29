// tests/test_scriptsRegression.js
// BENCH-DOCS regression coverage: packaging, shared helpers, the benchmark
// scripts run end to end against a fake model in a scratch mirror, and static
// guards on scripts/examples.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { CSV_MAX_ANSWER, csvEscape, parseCsv, parseCsvLine } from '../scripts/benchmarks/csv.js';
import { signed } from '../scripts/benchmarks/fmt.js';
import { extractJson } from '../scripts/benchmarks/json.js';
import { eq, extractAnswerV2, gradeResponse, numEval } from '../scripts/benchmarks/grading.js';
import { answersMatch, parseAnswer } from '../scripts/benchmarks/parse.js';
import { verify, isUngradedRow } from '../scripts/benchmarks/verify.js';
import { gradeRows } from '../scripts/benchmarks/gradeCheck.js';
import { RESEARCH_PROMPT } from '../examples/research.js';
import { verifyBenchKeys } from '../dist/thinking/benchmarkSet.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRATCH = path.join(ROOT, '.audit', 'tmp-p4fix-scripts');
fs.mkdirSync(SCRATCH, { recursive: true });
const readRepo = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const exists = (rel) => fs.existsSync(path.join(ROOT, rel));

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (e) {
    failed++;
    console.log(`  FAIL ${name}\n      ${(e && e.message) || e}`);
  }
}

// offline stand-in for dist/index.js. mirrors what the benchmark scripts call
// on Deepthink and answers from markers embedded in the fixture prompts.
const FAKE_DEEPTHINK = String.raw`import fs from 'fs';
function log(rec) {
  if (process.env.FAKE_LOG) fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(rec) + '\n');
}
function textOf(msgs) {
  return (msgs || []).map(function (m) { return String((m && m.content) || ''); }).join('\n');
}
function html(tag) {
  return '=== FILE: index.html ===\n<!doctype html><html><body>' + tag + '</body></html>\n=== END ===';
}
export default class FakeDeepthink {
  constructor(model) { this.model = model; }
  buildClient() {
    const self = this;
    return { chat: async function (req) {
      return { content: self.reply(req.messages, req.model, { kind: 'chat', model: req.model }) };
    } };
  }
  async callChat(msgs, stream, onChunk, opts) {
    const o = opts || {};
    const model = o.model || this.model;
    return { content: this.reply(msgs, model, { kind: 'callChat', model: model, ctorModel: this.model, opts: o }) };
  }
  async generate(prompt, opts) {
    const o = opts || {};
    const p = String(prompt);
    log({ kind: 'generate', prompt: p, opts: { depth: o.depth, checks: o.checks, systemPrompt: o.systemPrompt, temperature: o.temperature, options: o.options } });
    if (p.indexOf('Implement this specification') >= 0) return html('DTGEN');
    const m = p.match(/\[\[dt=([^\]]*)\]\]/);
    const v = m ? m[1] : '42';
    if (String(o.systemPrompt || '').indexOf('Solve the problem and give ONLY the answer') >= 0) return 'ANSWER: ' + v;
    return 'answer("' + v + '")';
  }
  destroy() {}
  reply(msgs, model, meta) {
    const text = textOf(msgs);
    log({ kind: meta.kind, model: model, ctorModel: meta.ctorModel, opts: meta.opts, text: text.slice(0, 400) });
    if (text.indexOf('strict senior frontend reviewer') >= 0) {
      if (text.indexOf('DTGEN') >= 0) return JSON.stringify({ correctness: 3, completeness: 3, code_quality: 3, ux: 3, perf: 3, total: 15, notes: 'weak' });
      return JSON.stringify({ correctness: 9, completeness: 9, code_quality: 9, ux: 9, perf: 9, total: 45, notes: 'solid' });
    }
    if (text.indexOf('You are comparing a student') >= 0) return text.indexOf('JUDGEME') >= 0 ? 'YES' : 'NO';
    if (text.indexOf('Implement this specification') >= 0) return html('PLAINGEN');
    const m = text.match(/\[\[plain=([^\]]*)\]\]/);
    return 'ANSWER: ' + (m ? m[1] : '42');
  }
}
export class TraceStore {
  constructor() {}
  toJSON() { return [{ phase: 'final', promptTokens: 10, responseTokens: 5 }]; }
}
`;

function cleanDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
  return dir;
}

function makeMirror(name) {
  const dir = cleanDir(path.join(SCRATCH, name));
  fs.mkdirSync(path.join(dir, 'scripts', 'benchmarks'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'dist', 'thinking'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'benchmarks', 'data'), { recursive: true });
  const copy = (rel) => fs.copyFileSync(path.join(ROOT, rel), path.join(dir, rel));
  for (const rel of [
    'scripts/benchmarks/csv.js',
    'scripts/benchmarks/fmt.js',
    'scripts/benchmarks/json.js',
    'scripts/benchmarks/grading.js',
    'scripts/benchmarks/parse.js',
    'dist/thinking/safeMath.js',
  ]) copy(rel);
  fs.writeFileSync(path.join(dir, 'dist', 'index.js'), FAKE_DEEPTHINK, 'utf8');
  return dir;
}

function withMirror(name, fn) {
  const dir = makeMirror(name);
  try {
    fn(dir);
  } finally {
    cleanDir(dir);
  }
}

function runEnv(extra) {
  const env = { ...process.env };
  for (const k of Object.keys(extra || {})) {
    if (extra[k] === undefined) delete env[k];
    else env[k] = extra[k];
  }
  return env;
}

function runNode(args, env, cwd) {
  return spawnSync(process.execPath, args, {
    encoding: 'utf8',
    timeout: 20000,
    env: runEnv(env),
    cwd: cwd || ROOT,
  });
}

function runOk(args, env, label) {
  const r = runNode(args, env);
  assert.ok(!r.error, `${label}: spawn failed: ${r.error && r.error.message}`);
  assert.equal(r.status, 0, `${label}: exit ${r.status}\n--- stdout ---\n${r.stdout}\n--- stderr ---\n${r.stderr}`);
  return r;
}

function readLog(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

function csvDataRows(file) {
  return parseCsv(fs.readFileSync(file, 'utf8')).slice(1);
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function approx(a, b, msg) {
  assert.ok(Math.abs(a - b) < 1e-6, `${msg || 'approx'}: expected ${b}, got ${a}`);
}

// ---------- package.json / packaging (BENCH-DOCS-01/20/30/31) ----------
const pkg = readJson(path.join(ROOT, 'package.json'));

test('BENCH-DOCS-01 p-queue is a runtime dependency, not dev-only', () => {
  assert.ok(pkg.dependencies && pkg.dependencies['p-queue'], 'p-queue missing from dependencies');
  assert.ok(!(pkg.devDependencies && pkg.devDependencies['p-queue']), 'p-queue still in devDependencies');
  assert.ok(pkg.devDependencies && pkg.devDependencies['@types/p-queue'], '@types/p-queue missing from devDependencies');
  const distSource = readRepo('dist/thinking/deepthink.js');
  assert.ok(distSource.includes("'p-queue'") && distSource.includes('p-queue'), 'dist no longer imports p-queue');
});

test('BENCH-DOCS-30 package version is 2.2.0', () => {
  assert.equal(pkg.version, '2.2.0');
});

test('BENCH-DOCS-31 electron is optional only', () => {
  assert.ok(pkg.optionalDependencies && pkg.optionalDependencies.electron, 'electron missing from optionalDependencies');
  assert.ok(!(pkg.dependencies && pkg.dependencies.electron), 'electron in dependencies');
  assert.ok(!(pkg.devDependencies && pkg.devDependencies.electron), 'electron in devDependencies');
});

test('BENCH-DOCS-20 exports map subpaths resolve to built files', () => {
  const exp = pkg.exports || {};
  for (const key of ['.', './thinking/*', './internet/*', './codeGenerator', './parse/*']) {
    assert.ok(key in exp, `missing export ${key}`);
  }
  for (const [key, val] of Object.entries(exp)) {
    const target = typeof val === 'string' ? val : val.import;
    if (!target) continue;
    if (target.includes('*')) {
      const dir = target.slice(0, target.indexOf('*'));
      assert.ok(fs.existsSync(path.join(ROOT, dir)), `export ${key} -> missing dir ${dir}`);
    } else {
      assert.ok(fs.existsSync(path.join(ROOT, target)), `export ${key} -> missing file ${target}`);
    }
  }
  for (const sub of ['thinking/deepthink.js', 'internet/extractFromUrl.js', 'internet/axios.js', 'internet/ollamaSearch.js', 'internet/interactWithInternet.js', 'parse/json.js', 'codeGenerator/fileBlocks.js']) {
    assert.ok(fs.existsSync(path.join(ROOT, 'dist', sub)), `dist/${sub} missing for wildcard export`);
  }
});

test('package files/main/types/scripts targets exist', () => {
  assert.ok(fs.existsSync(path.join(ROOT, pkg.main)), `main ${pkg.main} missing`);
  assert.ok(fs.existsSync(path.join(ROOT, pkg.types)), `types ${pkg.types} missing`);
  for (const f of pkg.files || []) assert.ok(fs.existsSync(path.join(ROOT, f)), `files entry ${f} missing`);
  if (pkg.bin) {
    for (const [k, v] of Object.entries(typeof pkg.bin === 'string' ? { bin: pkg.bin } : pkg.bin)) {
      assert.ok(fs.existsSync(path.join(ROOT, v)), `bin ${k} -> ${v} missing`);
    }
  }
  assert.equal(pkg.scripts.test, 'node tests/runAll.js');
  assert.equal(pkg.scripts.build, 'tsc');
  for (const [name, cmd] of Object.entries(pkg.scripts || {})) {
    for (const m of String(cmd).matchAll(/node\s+([^\s&]+\.(?:js|mjs|cjs))/g)) {
      assert.ok(fs.existsSync(path.join(ROOT, m[1])), `script ${name} -> missing ${m[1]}`);
    }
  }
});

test('gitignore and npmignore are byte-identical', () => {
  const g = path.join(ROOT, '.gitignore');
  const n = path.join(ROOT, '.npmignore');
  assert.ok(fs.existsSync(g) && fs.existsSync(n), 'ignore file missing');
  assert.ok(Buffer.compare(fs.readFileSync(g), fs.readFileSync(n)) === 0, '.gitignore != .npmignore');
});

test('CLAUDE.md stays under 150 lines when present', () => {
  const p = path.join(ROOT, 'CLAUDE.md');
  if (fs.existsSync(p)) {
    const lines = fs.readFileSync(p, 'utf8').split(/\r?\n/).length;
    assert.ok(lines < 150, `CLAUDE.md has ${lines} lines`);
  }
});

// ---------- direct helper sanity (grading.test.js carries the deep matrix) ----------
test('BENCH-DOCS-02/07/08 shared grading core', () => {
  assert.ok(Number.isNaN(numEval('process.pid')));
  assert.ok(Number.isNaN(numEval('process.exit(0)')));
  approx(numEval('7*sqrt(11)'), 23.2163735324878);
  approx(numEval('sqrt(270)'), 16.431676725154983);
  assert.equal(eq('1/2', '1/3'), false);
  assert.equal(eq('3/4', '3/5'), false);
  assert.equal(eq('1/2', '0.5'), true);
  assert.equal(eq('6/8', '3/4'), true);
  assert.equal(eq('50c(10050)', '50'), false);
  assert.equal(extractAnswerV2('x answer("\\frac{7}{2}")'), '\\frac{7}{2}');
  assert.equal(extractAnswerV2('**Verified Answer: 42**'), '42');
  assert.equal(gradeResponse('answer("42")', '').ok, false);
});

test('BENCH-DOCS-09/14 csv helper cap and quoting', () => {
  assert.equal(CSV_MAX_ANSWER, 20000);
  assert.equal(csvEscape('a'.repeat(5000)).length, 5000);
  const cells = parseCsvLine('aime2024,P1,51,"The answer is 51, obviously",1,"We compute 51, yes",1,2.5');
  assert.equal(cells.length, 8);
  assert.equal(cells[3], 'The answer is 51, obviously');
  assert.equal(cells[4], '1');
  assert.equal(cells[6], '1');
});

test('P4 CSV RFC 4180 quoting keeps mid-field quotes literal and round-trips', () => {
  assert.deepEqual(parseCsvLine('a,b"c,d,e'), ['a', 'b"c', 'd', 'e']);
  assert.deepEqual(parseCsvLine('ab"cd,ef'), ['ab"cd', 'ef']);
  assert.deepEqual(parseCsvLine('"a,b",c'), ['a,b', 'c']);
  assert.deepEqual(parseCsvLine('"a""b",c'), ['a"b', 'c']);
  assert.deepEqual(parseCsvLine('"a""b,c",d"e'), ['a"b,c', 'd"e']);
  assert.deepEqual(parseCsvLine('a,"",b'), ['a', '', 'b']);
  assert.deepEqual(parseCsvLine('"",x'), ['', 'x']);
  const fields = ['plain', 'a,b', 'a"b', 'a,"b"', '"lead', 'trail"', 'a""b', 'x, y "z"', ''];
  for (const f of fields) assert.equal(parseCsvLine(csvEscape(f))[0], f, `round-trip failed for ${JSON.stringify(f)}`);
  const row = ['a,b', 'q"uote', 'plain', '"lead', 'mid"quote'];
  assert.deepEqual(parseCsvLine(row.map((s) => csvEscape(s)).join(',')), row);
});

test('BENCH-DOCS-13/24 parse match and signed format', () => {
  assert.equal(answersMatch(['the answer is b'], 'E'), false);
  assert.equal(answersMatch(['E'], 'E'), true);
  assert.equal(answersMatch(['Because'], 'B'), false);
  assert.equal(answersMatch(['catalog'], 'cat'), false);
  assert.equal(answersMatch(['cat'], 'cat'), true);
  assert.equal(answersMatch(['the cat sat'], 'cat'), true);
  assert.equal(parseAnswer('ANSWER: 1) 63')[0], '1');
  assert.equal(signed(-9.5), '-9.5');
  assert.equal(signed(9.5), '+9.5');
  assert.ok(!signed(-9.5).includes('+-'));
  assert.equal(extractJson('Draft:\n```json\n{"ok":true}\n```').ok, true);
});

test('BENCH-DOCS-16 + Phase 1 verifyBenchKeys wired', () => {
  const proof = { id: 'imo-2024-P4', kind: 'math-proof', answer: '', rubric: 'proof', graded: false };
  assert.equal(isUngradedRow(proof), true);
  const kw = verify({ row: proof, modelText: 'This is an angle problem, so the answer is 7.' });
  assert.equal(kw.ok, false);
  assert.equal(kw.ungraded, true);
  assert.equal(verify({ row: { kind: 'math-aime', answer: '42' }, modelText: 'ANSWER: [42]' }).ok, true);
  assert.equal(verify({ row: { kind: 'math-aime', answer: '42' }, modelText: 'ANSWER: [43]' }).ok, false);
  const fails = verifyBenchKeys();
  assert.ok(Array.isArray(fails));
  assert.deepEqual(fails, []);
});

// ---------- gradeCheck.js mirror run (BENCH-DOCS-08/09) ----------
test('BENCH-DOCS-08/09 gradeCheck keeps long cells and uses shared grading', () => {
  withMirror('gradecheck', (dir) => {
    fs.copyFileSync(path.join(ROOT, 'scripts/benchmarks/gradeCheck.js'), path.join(dir, 'scripts/benchmarks/gradeCheck.js'));
    const resDir = path.join(dir, 'benchmarks', 'results');
    fs.mkdirSync(resDir, { recursive: true });
    const csvPath = path.join(resDir, 'aime2024.csv');
    const sumPath = path.join(resDir, 'aime2024.summary.json');
    const longDt = 'blah '.repeat(1000) + 'answer("42")';
    const capDt = 'q'.repeat(CSV_MAX_ANSWER);
    const header = 'bench,id,gold,plain_answer,plain_correct,dt_answer,dt_correct,dt_seconds';
    const orig = [
      header,
      ['aime2024', 'R1', '42', '42', '1', csvEscape(longDt), '0', '1.0'].join(','),
      ['aime2024', 'R2', '42', '42', '0', csvEscape(capDt), '1', '1.1'].join(','),
      ['aime2024', 'R3', '42', '42.0', '0', csvEscape('answer("43")'), '0', '1.2'].join(','),
      ['aime2024', 'R4', '50', '50c(10050)', '1', csvEscape('answer("50")'), '0', '1.3'].join(','),
    ].join('\n') + '\n';
    fs.writeFileSync(csvPath, orig, 'utf8');
    fs.writeFileSync(sumPath, JSON.stringify({ model: 'x', rows: [] }), 'utf8');
    const script = path.join(dir, 'scripts/benchmarks/gradeCheck.js');

    runOk([script, 'aime2024'], {}, 'gradeCheck normal');
    let rows = parseCsv(fs.readFileSync(csvPath, 'utf8'));
    assert.equal(rows.length, 5);
    assert.equal(rows[1][5], longDt, '5000-char dt_answer was truncated');
    assert.equal(rows[1][6], '1');
    assert.equal(rows[2][6], '1', 'cap-length guard should keep prior OK');
    assert.equal(rows[3][4], '1');
    assert.equal(rows[4][4], '0');
    assert.equal(rows[4][6], '1');
    let sum = readJson(sumPath);
    assert.equal(sum.rows[0].bench, 'aime2024');
    assert.equal(sum.rows[0].total, 4);
    approx(sum.rows[0].plain, 0.75);
    approx(sum.rows[0].dt, 0.75);
    approx(sum.rows[0].delta, 0);

    fs.writeFileSync(csvPath, orig, 'utf8');
    const dry = runOk([script, 'aime2024', '--dry'], {}, 'gradeCheck dry');
    assert.equal(fs.readFileSync(csvPath, 'utf8'), orig, 'dry run modified the csv');
    assert.ok(dry.stdout.includes('R4') && dry.stdout.includes('(dry)'));

    fs.writeFileSync(csvPath, orig, 'utf8');
    fs.writeFileSync(sumPath, JSON.stringify({ model: 'x', rows: [] }), 'utf8');
    runOk([script, 'aime2024', '--strict'], {}, 'gradeCheck strict');
    rows = parseCsv(fs.readFileSync(csvPath, 'utf8'));
    assert.equal(rows[2][6], '0', 'strict mode should flip the truncated OK');
    sum = readJson(sumPath);
    approx(sum.rows[0].plain, 0.75);
    approx(sum.rows[0].dt, 0.5);
  });
});

test('P4 gradeCheck skips empty-gold rows and keeps their stored ok columns', () => {
  const header = 'bench,id,gold,plain_answer,plain_correct,dt_answer,dt_correct,dt_seconds';
  const rows = parseCsv([
    header,
    ['aime2024', 'P1', '42', '42', '1', 'answer("42")', '1', '1.0'].join(','),
    ['aime2024', 'P2', '42', '43', '0', 'answer("43")', '0', '1.0'].join(','),
    ['aime2024', 'P3', '', 'a long proof answer', '1', csvEscape('answer("a long proof answer")'), '1', '2.0'].join(','),
    ['aime2024', 'P4', ' ', 'x', '1', 'x', '1', '1.0'].join(','),
  ].join('\n'));
  const res = gradeRows(rows, {});
  assert.equal(res.n, 2, 'ungraded rows leaked into the denominator');
  assert.equal(res.total, 4);
  assert.equal(res.ungraded, 2);
  assert.equal(res.pOk, 1);
  assert.equal(res.dOk, 1);
  assert.equal(res.changed, 0, 'empty-gold rows flipped');
  assert.deepEqual(res.flips, []);
  const out = res.out.map(parseCsvLine);
  assert.equal(out.length, 5);
  assert.equal(out[1][4], '1');
  assert.equal(out[2][4], '0');
  assert.equal(out[3][4], '1', 'stored plain_correct on empty-gold row changed');
  assert.equal(out[3][6], '1', 'stored dt_correct on empty-gold row changed');
  assert.equal(out[4][4], '1', 'stored plain_correct on whitespace-gold row changed');
  assert.equal(out[4][6], '1', 'stored dt_correct on whitespace-gold row changed');
  const strictRes = gradeRows(rows, { strict: true });
  assert.equal(strictRes.changed, 0, 'strict mode flipped an empty-gold row');
  assert.equal(strictRes.ungraded, 2);
  assert.equal(strictRes.out.map(parseCsvLine)[3][4], '1', 'strict mode touched empty-gold columns');
});

test('P4 gradeCheck mirror reports ungraded rows like run.js summarizeBench', () => {
  withMirror('gradecheck-ungraded', (dir) => {
    fs.copyFileSync(path.join(ROOT, 'scripts/benchmarks/gradeCheck.js'), path.join(dir, 'scripts/benchmarks/gradeCheck.js'));
    const resDir = path.join(dir, 'benchmarks', 'results');
    fs.mkdirSync(resDir, { recursive: true });
    const csvPath = path.join(resDir, 'aime2024.csv');
    const sumPath = path.join(resDir, 'aime2024.summary.json');
    const header = 'bench,id,gold,plain_answer,plain_correct,dt_answer,dt_correct,dt_seconds';
    const proof = 'a substantive proof answer';
    fs.writeFileSync(csvPath, [
      header,
      ['aime2024', 'P1', '42', '42', '1', 'answer("42")', '1', '1.0'].join(','),
      ['aime2024', 'P2', '42', '43', '0', 'answer("43")', '0', '1.0'].join(','),
      ['aime2024', 'P3', '', proof, '1', csvEscape('answer("' + proof + '")'), '1', '2.0'].join(','),
    ].join('\n') + '\n', 'utf8');
    fs.writeFileSync(sumPath, JSON.stringify({ model: 'x', rows: [] }), 'utf8');
    const script = path.join(dir, 'scripts/benchmarks/gradeCheck.js');

    const r = runOk([script, 'aime2024'], {}, 'gradeCheck ungraded');
    const rows = parseCsv(fs.readFileSync(csvPath, 'utf8'));
    assert.equal(rows[3][4], '1', 'empty-gold plain_correct flipped');
    assert.equal(rows[3][6], '1', 'empty-gold dt_correct flipped');
    const sum = readJson(sumPath);
    assert.equal(sum.rows[0].bench, 'aime2024');
    assert.equal(sum.rows[0].total, 3);
    assert.equal(sum.rows[0].ungraded, 1);
    approx(sum.rows[0].plain, 0.5);
    approx(sum.rows[0].dt, 0.5);
    approx(sum.rows[0].delta, 0);
    assert.ok(r.stdout.includes('ungraded'), `console summary missing ungraded count: ${r.stdout}`);
  });
});

// ---------- join.js mirror run (BENCH-DOCS-14/38) ----------
test('BENCH-DOCS-14/38 join.js parses quoted rows and sums correct columns', () => {
  withMirror('join', (dir) => {
    fs.copyFileSync(path.join(ROOT, 'scripts/benchmarks/join.js'), path.join(dir, 'scripts/benchmarks/join.js'));
    fs.copyFileSync(path.join(ROOT, 'scripts/benchmarks/gen_readme_table.js'), path.join(dir, 'scripts/benchmarks/gen_readme_table.js'));
    const bm = path.join(dir, 'benchmarks');
    const header = 'bench,id,gold,plain_answer,plain_correct,dt_answer,dt_correct,dt_seconds';
    const row1 = 'aime2024,P1,51,"The answer is 51, obviously",1,"We compute 51, yes",1,2.5';
    const row2 = 'aime2024,P2,7,7,0,7,1,3.0';
    fs.writeFileSync(path.join(bm, 'results_aime2024.csv'), [header, row1, row2].join('\n') + '\n');
    fs.writeFileSync(path.join(bm, 'results_aime.csv'), [header, 'aime2024,P9,1,1,1,1,1,1.0'].join('\n') + '\n');
    fs.writeFileSync(path.join(bm, 'results_gsm8k.csv'), [header, 'gsm8k,G1,42,42,1,41,0,1.1'].join('\n') + '\n');

    const r = runOk([path.join(dir, 'scripts/benchmarks/join.js')], {}, 'join');
    assert.ok(r.stdout.includes('joined:'));
    const outCsv = fs.readFileSync(path.join(bm, 'results.csv'), 'utf8').split('\n').filter(Boolean);
    assert.equal(outCsv.length, 4, 'header + 3 rows expected');
    assert.equal(outCsv[1], row1, 'quoted row should round-trip unchanged');
    assert.ok(!outCsv.join('\n').includes('P9'), 'duplicate bench rows should be skipped');
    const summary = readJson(path.join(bm, 'results.summary.json'));
    const aime = summary.rows.find((x) => x.bench === 'aime2024');
    const gsm = summary.rows.find((x) => x.bench === 'gsm8k');
    assert.ok(aime && gsm, 'missing bench summary rows');
    assert.equal(aime.total, 2);
    approx(aime.plain, 0.5);
    approx(aime.dt, 1);
    approx(aime.delta, 0.5);
    assert.equal(gsm.total, 1);
    approx(gsm.plain, 1);
    approx(gsm.dt, 0);
    const table = fs.readFileSync(path.join(bm, 'results.table.md'), 'utf8');
    assert.ok(table.includes('AIME 2024') && table.includes('+50.0pp'));
    assert.ok(table.includes('GSM8K') && table.includes('-100.0pp'));
    assert.ok(!table.includes('+-'), 'table printed a double sign');
  });
});

// ---------- run.js mirror run (BENCH-DOCS-04/05/06/39) ----------
test('BENCH-DOCS-04/05/06/39 run.js resume, judge model, empty gold, bench key', () => {
  withMirror('run', (dir) => {
    fs.copyFileSync(path.join(ROOT, 'scripts/benchmarks/run.js'), path.join(dir, 'scripts/benchmarks/run.js'));
    const data = [
      { id: 'P1', problem: 'Q1 [[plain=42]] [[dt=42]]', answer: '42' },
      { id: 'P2', problem: 'Q2 [[plain=99]] [[dt=99]]', answer: '42' },
      { id: 'P3', problem: 'Q3 [[plain=a long substantive proof text over ten chars]] [[dt=another long substantive proof text over ten]]', answer: '' },
      { id: 'P4', problem: 'Q4 [[plain=JUDGEME]] [[dt=JUDGEME]]', answer: 'n = 3 and n = 4' },
    ];
    fs.writeFileSync(path.join(dir, 'benchmarks', 'data', 'aime2024.jsonl'), data.map((d) => JSON.stringify(d)).join('\n') + '\n');
    const script = path.join(dir, 'scripts/benchmarks/run.js');
    const outA = path.join(dir, 'outA.csv');
    const logA1 = path.join(dir, 'logA1.jsonl');
    const logA2 = path.join(dir, 'logA2.jsonl');

    const r1 = runOk([script, '--bench', 'aime2024', '--limit', '1', '--out', outA, '--verifier', 'cli-verifier-y'],
      { BENCH_MODEL: 'fake-plain-model', BENCH_VERIFIER: 'env-verifier-x', FAKE_LOG: logA1 }, 'run.js first');
    assert.ok(r1.stdout.includes('judge:   cli-verifier-y'), 'CLI --verifier did not win');
    let sum = readJson(outA.replace(/\.csv$/, '.summary.json'));
    assert.equal(sum.verifier, 'cli-verifier-y');
    assert.equal(sum.rows[0].total, 1);
    assert.equal(sum.rows[0].plain, 1);
    assert.equal(sum.rows[0].dt, 1);
    assert.equal(csvDataRows(outA).length, 1);
    const log1 = readLog(logA1);
    assert.equal(log1.filter((x) => x.kind === 'chat').length, 1);
    assert.equal(log1.find((x) => x.kind === 'chat').model, 'fake-plain-model');

    const r2 = runOk([script, '--bench', 'aime2024', '--limit', '4', '--out', outA],
      { BENCH_MODEL: 'fake-plain-model', BENCH_VERIFIER: 'env-verifier-x', FAKE_LOG: logA2 }, 'run.js resume');
    assert.ok(r2.stdout.includes('judge:   env-verifier-x'), 'BENCH_VERIFIER was not used');
    const rowsA = csvDataRows(outA);
    assert.equal(rowsA.length, 4, 'resumed run should append exactly the 3 missing rows');
    assert.equal(rowsA.filter((c) => c[1] === 'P1').length, 1, 'P1 duplicated on resume');
    sum = readJson(outA.replace(/\.csv$/, '.summary.json'));
    assert.equal(sum.rows[0].total, 4, 'summary counted only the new slice');
    approx(sum.rows[0].plain, 2 / 3);
    approx(sum.rows[0].dt, 2 / 3);
    assert.equal(sum.rows[0].ungraded, 1);
    const byId = Object.fromEntries(rowsA.map((c) => [c[1], c]));
    assert.equal(byId.P3[4], '0', 'empty gold must not give plain credit');
    assert.equal(byId.P3[6], '0', 'empty gold must not give dt credit');
    assert.equal(byId.P2[4], '0');
    assert.equal(byId.P4[4], '1');
    const log2 = readLog(logA2);
    const judgeCalls = log2.filter((x) => x.kind === 'chat' && /OFFICIAL ANSWER KEY/.test(x.text || ''));
    assert.equal(judgeCalls.length, 4, 'expected 2 judge calls for P2 and 2 for P4');
    assert.ok(judgeCalls.every((x) => x.model === 'env-verifier-x'), 'judge did not use the verifier model');
    assert.ok(judgeCalls.every((x) => !/long substantive proof/.test(x.text || '')), 'empty-gold row reached the judge');
    const plainCalls = log2.filter((x) => x.kind === 'chat' && !/OFFICIAL ANSWER KEY/.test(x.text || ''));
    assert.equal(plainCalls.length, 3);
    assert.ok(plainCalls.every((x) => x.model === 'fake-plain-model'));

    const outB = path.join(dir, 'outB.csv');
    fs.writeFileSync(outB, 'bench,id,gold,plain_answer,plain_correct,dt_answer,dt_correct,dt_seconds\ngsm8k,P2,42,42,1,42,1,1.0\n');
    const logB = path.join(dir, 'logB.jsonl');
    const r3 = runOk([script, '--bench', 'aime2024', '--limit', '2', '--out', outB],
      { BENCH_MODEL: 'fake-plain-model', BENCH_VERIFIER: undefined, FAKE_LOG: logB }, 'run.js bench key');
    assert.ok(r3.stdout.includes('judge:   deepseek-v4-flash:0731-cloud'), 'default verifier drifted');
    const rowsB = csvDataRows(outB);
    assert.ok(rowsB.some((c) => c[0] === 'aime2024' && c[1] === 'P2'), 'aime P2 was skipped because gsm8k P2 was in the csv');
    assert.equal(rowsB.filter((c) => c[0] === 'aime2024').length, 2);
    const sumB = readJson(outB.replace(/\.csv$/, '.summary.json'));
    assert.equal(sumB.rows[0].bench, 'aime2024');
    assert.equal(sumB.rows[0].total, 2);
    approx(sumB.rows[0].plain, 0.5);
    approx(sumB.rows[0].dt, 0.5);
    assert.equal(sumB.verifier, 'deepseek-v4-flash:0731-cloud');
    const log3 = readLog(logB);
    const judgeB = log3.filter((x) => x.kind === 'chat' && /OFFICIAL ANSWER KEY/.test(x.text || ''));
    assert.equal(judgeB.length, 2);
    assert.ok(judgeB.every((x) => x.model === 'deepseek-v4-flash:0731-cloud'));
  });
});

// ---------- codingRun.js mirror run (BENCH-DOCS-10/11/12/24) ----------
test('BENCH-DOCS-10/11/12/24 codingRun critique model, resume summary, signed delta', () => {
  withMirror('coding', (dir) => {
    fs.copyFileSync(path.join(ROOT, 'scripts/benchmarks/codingRun.js'), path.join(dir, 'scripts/benchmarks/codingRun.js'));
    const data = [
      { id: 'c1', spec: 'Make a counter app' },
      { id: 'c2', spec: 'Make a timer app' },
    ];
    fs.writeFileSync(path.join(dir, 'benchmarks', 'data', 'testset.jsonl'), data.map((d) => JSON.stringify(d)).join('\n') + '\n');
    const script = path.join(dir, 'scripts/benchmarks/codingRun.js');
    const log1 = path.join(dir, 'log1.jsonl');
    const log2 = path.join(dir, 'log2.jsonl');

    runOk([script, '--set', 'testset', '--model', 'fake-coding-model', '--verifier', 'cli-judge', '--limit', '1'],
      { FAKE_LOG: log1 }, 'codingRun first');
    const summaryPath = path.join(dir, 'benchmarks', 'results', 'testset.summary.json');
    let sum = readJson(summaryPath);
    assert.equal(sum.model, 'fake-coding-model');
    assert.equal(sum.verifier, 'cli-judge');
    assert.deepEqual(sum.plain, { n: 1, correct: 1, pct: 100 });
    assert.deepEqual(sum.dt, { n: 1, correct: 0, pct: 0 });
    assert.equal(sum.delta, -100);
    let table = fs.readFileSync(path.join(dir, 'benchmarks', 'results', 'testset.table.md'), 'utf8');
    assert.ok(table.includes('-100.0 pts'), `missing negative delta: ${table}`);
    assert.ok(!table.includes('+-'), 'table printed +-');

    const calls1 = readLog(log1);
    const critiques = calls1.filter((x) => x.kind === 'callChat' && x.opts && x.opts.model);
    assert.equal(critiques.length, 2, 'expected plain + dt critique calls');
    assert.ok(critiques.every((x) => x.opts.model === 'cli-judge'), 'critique did not use CRITIQUE_MODEL');
    assert.ok(critiques.every((x) => x.model === 'cli-judge' && x.model !== 'fake-coding-model'));
    assert.ok(critiques.every((x) => x.opts.options && x.opts.options.temperature === 0.1));
    const plainCalls = calls1.filter((x) => x.kind === 'callChat' && x.opts && !x.opts.model);
    assert.equal(plainCalls.length, 1);
    assert.equal(plainCalls[0].model, 'fake-coding-model');
    assert.equal(plainCalls[0].opts.options.temperature, 0.2);
    assert.equal(plainCalls[0].opts.temperature, undefined);
    const gens = calls1.filter((x) => x.kind === 'generate');
    assert.equal(gens.length, 1);
    assert.equal(gens[0].opts.depth, 3);
    assert.equal(gens[0].opts.checks, 2);
    assert.ok(String(gens[0].opts.systemPrompt).includes('=== FILE: index.html ==='));

    runOk([script, '--set', 'testset', '--model', 'fake-coding-model', '--verifier', 'cli-judge', '--limit', '2'],
      { FAKE_LOG: log2 }, 'codingRun resume');
    sum = readJson(summaryPath);
    assert.equal(sum.plain.n, 2, 'resume summary counted only new rows');
    assert.equal(sum.plain.correct, 2);
    assert.equal(sum.dt.n, 2);
    assert.equal(sum.dt.correct, 0);
    assert.equal(sum.delta, -100);
    const calls2 = readLog(log2);
    assert.equal(calls2.filter((x) => x.kind === 'generate').length, 1, 'c1 should not regenerate on resume');
    assert.equal(calls2.filter((x) => x.kind === 'callChat' && x.opts && !x.opts.model).length, 1);
    assert.equal(calls2.filter((x) => x.kind === 'callChat' && x.opts && x.opts.model === 'cli-judge').length, 2);
    const rowsCsv = path.join(dir, 'benchmarks', 'results', 'testset.csv');
    const rows = csvDataRows(rowsCsv);
    assert.equal(rows.length, 4);

    const beforeZero = fs.readFileSync(rowsCsv);
    const log3 = path.join(dir, 'log3.jsonl');
    runOk([script, '--set', 'testset', '--model', 'fake-coding-model', '--verifier', 'cli-judge', '--limit', '2'],
      { FAKE_LOG: log3 }, 'codingRun zero-row resume');
    assert.ok(fs.readFileSync(rowsCsv).equals(beforeZero), 'codingRun zero-row resume appended to the csv');
    assert.equal(readLog(log3).length, 0, 'zero-row resume should make zero model calls');
  });
});

// ---------- freshRun.js mirror run (BENCH-DOCS-12/13/24) ----------
test('BENCH-DOCS-12/13/24 freshRun no-substring grading, signed delta, temperature option', () => {
  withMirror('fresh', (dir) => {
    fs.copyFileSync(path.join(ROOT, 'scripts/benchmarks/freshRun.js'), path.join(dir, 'scripts/benchmarks/freshRun.js'));
    const data = [
      { id: 'f1', kind: 'letter', prompt: 'Pick one [[plain=Because]] [[dt=E]]', answer: 'E' },
      { id: 'f2', kind: 'num', prompt: 'Sum [[plain=42]] [[dt=41]]', answer: '42' },
      { id: 'f3', kind: 'word', prompt: 'Animal [[plain=cat]] [[dt=catalog]]', answer: 'cat' },
    ];
    fs.writeFileSync(path.join(dir, 'benchmarks', 'data', 'freshtest.jsonl'), data.map((d) => JSON.stringify(d)).join('\n') + '\n');
    const script = path.join(dir, 'scripts/benchmarks/freshRun.js');
    const log1 = path.join(dir, 'log1.jsonl');
    const log2 = path.join(dir, 'log2.jsonl');

    runOk([script, '--set', 'freshtest', '--model', 'fresh-model', '--verifier', 'fresh-judge'], { FAKE_LOG: log1 }, 'freshRun first');
    const summaryPath = path.join(dir, 'benchmarks', 'results', 'freshtest.summary.json');
    let sum = readJson(summaryPath);
    assert.deepEqual(sum.plain, { n: 3, correct: 2, pct: 66.7 });
    assert.deepEqual(sum.dt, { n: 3, correct: 1, pct: 33.3 });
    assert.equal(sum.delta, -33.3);
    const table = fs.readFileSync(path.join(dir, 'benchmarks', 'results', 'freshtest.table.md'), 'utf8');
    assert.ok(table.includes('| letter | 0/1 | 1/1 | +100 |'), `letter row wrong:\n${table}`);
    assert.ok(table.includes('| num | 1/1 | 0/1 | -100 |'), `num row wrong:\n${table}`);
    assert.ok(table.includes('| word | 1/1 | 0/1 | -100 |'), `word row wrong:\n${table}`);
    assert.ok(table.includes('**-33.3**'), `total delta wrong:\n${table}`);
    assert.ok(!table.includes('+-'), 'table printed +-');

    const calls1 = readLog(log1);
    const chats = calls1.filter((x) => x.kind === 'callChat');
    assert.equal(chats.length, 3);
    assert.ok(chats.every((x) => x.opts.options && x.opts.options.temperature === 0.2));
    assert.ok(chats.every((x) => x.opts.temperature === undefined), 'top-level temperature passed');
    assert.ok(chats.every((x) => x.model === 'fresh-model'));
    const gens = calls1.filter((x) => x.kind === 'generate');
    assert.equal(gens.length, 3);
    assert.equal(gens[0].opts.depth, 2);
    assert.equal(gens[0].opts.checks, 1);
    assert.ok(String(gens[0].opts.systemPrompt).includes('give ONLY the answer'));
    assert.ok(fs.existsSync(path.join(dir, 'benchmarks', 'results', 'traces', 'freshtest-f1.json')));
    assert.equal(csvDataRows(path.join(dir, 'benchmarks', 'results', 'freshtest.csv')).length, 6);

    const freshCsv = path.join(dir, 'benchmarks', 'results', 'freshtest.csv');
    const beforeFresh = fs.readFileSync(freshCsv);
    runOk([script, '--set', 'freshtest', '--model', 'fresh-model', '--verifier', 'fresh-judge'], { FAKE_LOG: log2 }, 'freshRun resume');
    assert.equal(readLog(log2).length, 0, 'resume should make zero model calls');
    assert.ok(fs.readFileSync(freshCsv).equals(beforeFresh), 'freshRun zero-row resume appended to the csv');
    sum = readJson(summaryPath);
    assert.deepEqual(sum.plain, { n: 3, correct: 2, pct: 66.7 });
    assert.deepEqual(sum.dt, { n: 3, correct: 1, pct: 33.3 });
    assert.equal(csvDataRows(freshCsv).length, 6);
  });
});

// ---------- verify.js numeric fallback when python is missing (CODEGEN-23/24) ----------
test('CODEGEN-23/24 verify.js fails safe and falls back without python', () => {
  const verifyUrl = pathToFileURL(path.join(ROOT, 'scripts/benchmarks/verify.js')).href;
  const marker = path.join(SCRATCH, 'pwn_marker.txt');
  fs.rmSync(marker, { force: true });
  const child = [
    `import { verify } from ${JSON.stringify(verifyUrl)};`,
    'const out = {',
    "  aimeOk: verify({ row: { kind: 'math-aime', answer: '42' }, modelText: 'ANSWER: [42]' }),",
    "  aimeWrong: verify({ row: { kind: 'math-aime', answer: '42' }, modelText: 'ANSWER: [43]' }),",
    "  indef: verify({ row: { kind: 'int-indefinite', integrand: '2*x' }, modelText: 'x^2' }),",
    "  defOk: verify({ row: { kind: 'int-definite', integrand: '2*x', lo: '0', hi: '1', gold: '1' }, modelText: '1' }),",
    `  inj: verify({ row: { kind: 'math-aime', answer: '42' }, modelText: "__import__('os').system('echo pwn > ${marker.replace(/\\/g, '/')}')" }),`,
    '};',
    'console.log(JSON.stringify(out));',
  ].join('\n');
  const r = runNode(['--input-type=module', '-e', child], { PYTHON: '__no_such_python_p4b__' }, ROOT);
  assert.ok(!r.error, `spawn failed: ${r.error && r.error.message}`);
  assert.equal(r.status, 0, `exit ${r.status}\n${r.stdout}\n${r.stderr}`);
  const out = JSON.parse(r.stdout.trim().split('\n').pop());
  assert.equal(out.aimeOk.ok, true);
  assert.equal(out.aimeOk.fallback, true);
  assert.equal(out.aimeWrong.ok, false);
  assert.equal(out.defOk.ok, true);
  assert.equal(out.indef.ok, false);
  assert.ok(/sympy unavailable/.test(out.indef.reason), `unexpected reason: ${out.indef.reason}`);
  assert.equal(out.inj.ok, false);
  assert.equal(fs.existsSync(marker), false, 'model text was executed');
  fs.rmSync(marker, { force: true });
});

// ---------- static guards: imports, syntax, duplication, script fixes ----------
const SYNTAX_TARGETS = [
  ...fs.readdirSync(path.join(ROOT, 'scripts', 'benchmarks')).filter((f) => f.endsWith('.js')).map((f) => `scripts/benchmarks/${f}`),
  ...fs.readdirSync(path.join(ROOT, 'examples')).filter((f) => f.endsWith('.js')).map((f) => `examples/${f}`),
  'benchmarks/fetchAops.js',
  'scripts/evolve.js',
  'scripts/applyBest.js',
  'scripts/iqTest.js',
  'scripts/iqTestCustom.js',
  'scripts/iqTestSC.js',
  'scripts/probeGeneralize.js',
  'scripts/probeOOD.js',
  'scripts/putnamDiag.js',
  'scripts/rescorePutnam.js',
  'scripts/evalSymbolic.test.js',
  'scripts/rlLoop.js',
];

test('BENCH-DOCS-18/34 relative imports all resolve and files parse', () => {
  let checked = 0;
  for (const rel of SYNTAX_TARGETS) {
    const src = readRepo(rel);
    assert.ok(!/from\s+['"]\.\.\/\.\.\/thinking\/|from\s+['"]\.\.\/thinking\//.test(src), `${rel} imports the non-existent thinking/*.js`);
    const re = /(?:from\s+|import\s*\(\s*)['"](\.[^'"]+)['"]/g;
    let m;
    while ((m = re.exec(src)) !== null) {
      checked++;
      const target = path.resolve(path.dirname(path.join(ROOT, rel)), m[1]);
      assert.ok(fs.existsSync(target), `${rel}: unresolved import ${m[1]}`);
    }
  }
  assert.ok(checked > 50, `only ${checked} relative imports scanned`);
  for (const rel of SYNTAX_TARGETS) {
    const r = runNode(['--check', path.join(ROOT, rel)], {}, ROOT);
    assert.ok(!r.error, `${rel}: node --check spawn failed`);
    assert.equal(r.status, 0, `${rel}: node --check failed\n${r.stderr}`);
  }
});

test('BENCH-DOCS-34 single shared helper definitions, no eval copies', () => {
  const files = [
    ...fs.readdirSync(path.join(ROOT, 'scripts', 'benchmarks')).filter((f) => f.endsWith('.js')).map((f) => `scripts/benchmarks/${f}`),
    ...fs.readdirSync(path.join(ROOT, 'scripts')).filter((f) => f.endsWith('.js')).map((f) => `scripts/${f}`),
    ...fs.readdirSync(path.join(ROOT, 'examples')).filter((f) => f.endsWith('.js')).map((f) => `examples/${f}`),
    'benchmarks/fetchAops.js',
  ];
  const sources = Object.fromEntries(files.map((f) => [f, readRepo(f)]));
  const defs = (re, srcMap) => Object.entries(srcMap).filter(([, s]) => re.test(s)).map(([f]) => f);
  assert.deepEqual(defs(/function\s+parseCsvLine\s*\(/, sources), ['scripts/benchmarks/csv.js']);
  assert.deepEqual(defs(/function\s+csvEscape\s*\(/, sources), ['scripts/benchmarks/csv.js']);
  assert.deepEqual(defs(/function\s+extractJson\s*\(/, sources), ['scripts/benchmarks/json.js']);
  assert.deepEqual(defs(/function\s+eq\s*\(/, sources), ['scripts/benchmarks/grading.js']);
  assert.deepEqual(defs(/function\s+numEval\s*\(/, sources), []);
  assert.deepEqual(defs(/function\s+evalSymbolic\s*\(/, sources), []);
  assert.deepEqual(defs(/new\s+Function\s*\(|[^\w.]Function\s*\(|[^\w.]eval\s*\(/, sources), []);
  const safeMath = readRepo('thinking/safeMath.ts');
  assert.ok(/function\s+numEval\s*\(/.test(safeMath));
  for (const rel of ['scripts/putnamDiag.js', 'scripts/rescorePutnam.js', 'scripts/evalSymbolic.test.js']) {
    assert.ok(/import\s*\{[^}]*evalSymbolicMatch[^}]*\}\s*from\s*['"]\.\.\/dist\/thinking\/safeMath\.js['"]/.test(readRepo(rel)), `${rel} does not import evalSymbolicMatch from safeMath`);
  }
});

test('CODEGEN-23 verify.js never sympifies model text', () => {
  const src = readRepo('scripts/benchmarks/verify.js');
  assert.ok(src.includes('pred = safe_parse(b64(sys.argv[2]))'));
  assert.ok(src.includes('pred_expr = safe_parse(b64(sys.argv[4]))'));
  assert.ok(src.includes('pred_expr = safe_parse(b64(sys.argv[2]))'));
  assert.ok(!/sympify\s*\(\s*b64\(\s*sys\.argv\[2\]/.test(src));
  assert.ok(src.includes('def to_sympy'));
  assert.ok(src.includes("raise ValueError('unsupported call')"));
  assert.ok(src.includes('def parse_gold'));
});

test('BENCH-DOCS-05/06/39 run.js wiring present', () => {
  const src = readRepo('scripts/benchmarks/run.js');
  assert.ok(src.includes("want('verifier')"));
  assert.ok(src.includes('BENCH_VERIFIER'));
  assert.ok(src.includes('deepseek-v4-flash:0731-cloud'));
  assert.ok(/done\.add\(`\$\{c\[0\]\}\|\$\{c\[1\]\}`\)/.test(src), 'resume key is not bench|id');
  assert.ok(/if \(!gold \|\| !String\(gold\)\.trim\(\)\) return 0;/.test(src), 'empty gold guard missing');
  const judgeFn = src.slice(src.indexOf('async function llmJudge'), src.indexOf('const DT_SYS'));
  assert.ok(judgeFn.includes('model: CRITIQUE_MODEL'));
  assert.ok(!judgeFn.includes('model: MODEL'));
  assert.ok(src.includes('function summarizeBench'));
  assert.ok(src.includes('readCsv(outPath)'));
});

test('BENCH-DOCS-10/11/12/24 codingRun/freshRun/join/all wiring', () => {
  const coding = readRepo('scripts/benchmarks/codingRun.js');
  assert.ok(coding.includes("arg('verifier', process.env.BENCH_VERIFIER || 'deepseek-v4-flash:0731-cloud')"));
  const critiqueFn = coding.slice(coding.indexOf('async function critique'), coding.indexOf('// ---- csv ----'));
  assert.ok(critiqueFn.includes('model: CRITIQUE_MODEL'));
  assert.ok(critiqueFn.includes('options: { temperature: 0.1'));
  assert.ok(coding.includes("from './csv.js'") && coding.includes("from './json.js'") && coding.includes("from './fmt.js'"));
  assert.ok(!coding.includes('+${summary.delta}'));

  const fresh = readRepo('scripts/benchmarks/freshRun.js');
  assert.ok(fresh.includes("from './parse.js'") && fresh.includes("from './csv.js'") && fresh.includes("from './fmt.js'"));
  assert.ok(/options: \{ temperature: 0\.2 \}/.test(fresh));

  const join = readRepo('scripts/benchmarks/join.js');
  assert.ok(join.includes("from './csv.js'"));
  assert.ok(join.includes('parseCsvLine') && join.includes('cells[4]') && join.includes('cells[6]'));
  assert.ok(!/\.split\(','\)/.test(join), 'join still splits csv lines on commas');

  const all = readRepo('scripts/benchmarks/all.js');
  assert.ok(all.includes('isUngradedRow') && all.includes("from './csv.js'"));
  assert.ok(/b\.total\s*-\s*\(b\.ungraded \|\| 0\)/.test(all), 'ungraded rows still in the denominator');
  assert.ok(all.includes('ungraded'));
});

test('BENCH-DOCS-25/26/17/19 examples fixes', () => {
  assert.equal(typeof RESEARCH_PROMPT, 'string');
  for (const tok of ['\\frac', '\\infty', '\\sum', '\\to', '\\le', '\\text', '\\left', '\\right']) {
    assert.ok(RESEARCH_PROMPT.includes(tok), `research prompt missing ${tok}`);
  }
  const fracCount = (RESEARCH_PROMPT.match(/rac\{/g) || []).length;
  const goodFrac = (RESEARCH_PROMPT.match(/\\frac\{/g) || []).length;
  assert.ok(goodFrac >= 4 && fracCount === goodFrac, 'bare rac{ found');
  const infCount = (RESEARCH_PROMPT.match(/infty/g) || []).length;
  const goodInf = (RESEARCH_PROMPT.match(/\\infty/g) || []).length;
  assert.ok(goodInf >= 1 && infCount === goodInf, 'bare infty found');

  const exp = readRepo('examples/electron_explorer.js');
  assert.ok(!exp.includes('r.top0') && !exp.includes('r.left0'), 'vis typo still present');
  const visMatch = exp.match(/const vis=(el=>\{[^}]+\})/);
  assert.ok(visMatch, 'vis predicate not found');
  const vis = (el, vw, vh) => vm.runInNewContext(`(${visMatch[1]})(el)`, { el, vw, vh });
  const rect = (o) => ({ getBoundingClientRect: () => ({ width: 10, height: 10, top: 5, left: 5, bottom: 15, right: 15, ...o }) });
  assert.equal(vis(rect({}), 1000, 800), true, 'visible button filtered out');
  assert.equal(vis(rect({ width: 0 }), 1000, 800), false);
  assert.equal(vis(rect({ top: 900, bottom: 910 }), 1000, 800), false);
  assert.equal(vis(rect({ top: -50, bottom: -5 }), 1000, 800), false);
  assert.equal(vis(rect({ left: -50, right: -5 }), 1000, 800), false);

  assert.ok(!exp.includes('`[33m') && !exp.includes('`[32m'), 'a log line is missing its ESC byte');
  assert.ok(exp.includes('\\x1b[33m${d.action}') && exp.includes('\\x1b[32m${d.note}'));
  assert.ok(exp.includes("({ PDFParse } = await import('pdf-parse'))"), 'pdf-parse named import missing');
  assert.ok(exp.includes('new PDFParse({ data: buf })') && exp.includes('parser.getText()') && exp.includes('parser.destroy()'));
  assert.ok(!exp.includes("import('pdf-parse')).default"), 'pdf-parse default export still used');
  const probe = runNode(['-e', "import('pdf-parse').then(m=>console.log(typeof m.default, typeof m.PDFParse))"], {}, ROOT);
  assert.equal(probe.status, 0, `pdf-parse probe failed: ${probe.stderr}`);
  assert.equal(probe.stdout.trim(), 'undefined function', 'pdf-parse export shape changed');
});

test('BENCH-DOCS-32/33/35/36/37/38 script and runner fixes', () => {
  const runAll = readRepo('tests/runAll.js');
  assert.ok(runAll.includes("['test_effortProxy.js', 'test_integration.js', 'test_proxy.js']"));
  assert.ok(runAll.includes('grading.test.js') && runAll.includes('proofWorkflow.test.ts'));
  assert.ok(runAll.includes('DEEPTHINK_LIVE'));
  const proof = readRepo('tests/proofWorkflow.test.ts');
  assert.ok(proof.includes("import Deepthink from '../dist/index.js'"));
  assert.ok(!proof.includes('vitest'), 'proofWorkflow still imports vitest');

  const codeAgent = readRepo('scripts/benchmarks/codeAgent.js');
  assert.ok(codeAgent.includes('systemPrompt: systemPrompt'));
  assert.ok(codeAgent.includes('dt(d=${DEPTH} c=${CHECKS})'));
  assert.ok(!/\bsystem:\s*systemPrompt/.test(codeAgent));

  const mm = readRepo('scripts/testMultimodal.js');
  assert.ok(mm.includes("'examples', 'test-image.svg'"));
  assert.ok(mm.includes('options: { temperature: 0.1 }'));
  const svg = readRepo('examples/test-image.svg');
  assert.ok(svg.includes('<svg') && svg.includes('6') && svg.includes('7'), 'test image fixture does not ask 6 x 7');

  const rl = readRepo('scripts/rlLoop.js');
  assert.ok(rl.includes('pairedCompare') && rl.includes('brierScore') && rl.includes('holdoutBucket'));
  assert.ok(rl.includes('function decidePromotion') && rl.includes('--no-promote'));

  const readme = readRepo('benchmarks/README.md');
  assert.ok(/Python \+ sympy/.test(readme), 'README does not mention the python+sympy dependency');
  assert.ok(!/no Python dependency/i.test(readme));
  assert.ok(readme.includes('results_<bench>.csv') || readme.includes('results_aime2024.csv'));
  assert.ok(/ungraded/i.test(readme) && /graded:\s*false/.test(readme));

  const aops = readRepo('benchmarks/fetchAops.js');
  assert.ok(aops.includes('export function validateRows') && aops.includes('USAMO_GOLD'));
  assert.ok(!exists('scripts/benchmarks/extractUsamo.py'), 'second USAMO generator still present');
});

console.log(`\nscripts regression: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
