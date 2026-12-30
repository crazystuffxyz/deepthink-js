// test_codegenRegression.js: Phase 1 P0/P1 codegen fixes and repair-round guards.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  safeJoin,
  checkSyntaxAST,
  generateAutomationScript,
  parseFilesFromResponse,
} from '../dist/codeGenerator/fileBlocks.js';
import { generateAndRunProject } from '../dist/codeGenerator/run.js';
import { PYTHON_BIN } from '../dist/codeGenerator/sandbox.js';
import { onLog } from '../dist/thinking/events.js';
import { scoreOne, runCodeTests } from '../dist/thinking/evolvedScoring.js';
import { evalSymbolicMatch, numEval } from '../dist/thinking/safeMath.js';
import { verify, pythonBackend } from '../scripts/benchmarks/verify.js';
import { getRegistry } from '../src/mcp-server/skills.js';
import skillsTools from '../src/mcp-server/skills.js';
import { MemoryStore } from '../src/mcp-server/memory.js';
import { createContext } from '../src/mcp-server/ctx.js';
import runner from '../src/mcp-server/runner.js';
import { JsWorkerPool } from '../src/mcp-server/worker.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const rootTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dt_cg_reg_'));

let passed = 0;
let failed = 0;

function ok(c, m) {
  if (!c) throw new Error(m);
}

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (e) {
    failed++;
    console.log(`  FAIL ${name}\n      ${e && e.message ? e.message : e}`);
  }
}

function subTmp(name) {
  const d = path.join(rootTmp, name);
  fs.mkdirSync(d, { recursive: true });
  return d;
}

function runNode(file, { cwd, env = {}, timeoutMs = 12000 } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    const p = spawn(process.execPath, [file], {
      cwd,
      env: { ...process.env, ...env },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    let timedOut = false;
    p.stdout.on('data', (d) => { out += String(d); });
    p.stderr.on('data', (d) => { err += String(d); });
    p.on('error', (e) => resolve({ code: null, out, err: err + e.message, timedOut, ms: Date.now() - started }));
    const timer = setTimeout(() => {
      timedOut = true;
      try { p.kill('SIGKILL'); } catch { /* already gone */ }
    }, timeoutMs);
    p.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, out, err, timedOut, ms: Date.now() - started });
    });
  });
}

const ctx = createContext({ memoryPath: path.join(rootTmp, 'mem.json') });

function cleanNpmEnv() {
  const keys = ['npm_config_offline', 'npm_config_audit', 'npm_config_fund'];
  const saved = {};
  for (const k of keys) saved[k] = process.env[k];
  process.env.npm_config_offline = 'true';
  process.env.npm_config_audit = 'false';
  process.env.npm_config_fund = 'false';
  return () => {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  };
}

const TINY_PKG = JSON.stringify({ name: 'tiny', version: '1.0.0', main: 'server.js', scripts: { start: 'node server.js' } });
const TINY_SERVER = `const http = require('http');
const server = http.createServer((req, res) => {
  if (req.url === '/') {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<!doctype html><html><head><meta name="viewport" content="width=device-width"></head><body><h1>ok</h1></body></html>');
    return;
  }
  res.writeHead(404, { 'content-type': 'text/plain' });
  res.end('not found');
});
server.listen(process.env.PORT || 3000, () => console.log('listening'));
`;

async function runTinyPipeline({ brokenServer = false, evilRel = null } = {}) {
  const logs = [];
  const prompts = [];
  const serverCode = brokenServer ? 'const broken = ;\n' : TINY_SERVER;
  let evilBlock = '';
  if (evilRel) evilBlock = `\n### FILE: ${evilRel}\n\`\`\`js\nconsole.log('escaped');\n\`\`\``;
  const callChat = async (msgs) => {
    const sys = msgs[0].content;
    const user = msgs[1]?.content || '';
    if (sys.includes('Strategic Requirements Engineer')) {
      return { content: JSON.stringify({ expandedSpec: 'tiny app', coreFeatures: ['page'], impliedFeatures: [], techConstraints: [], stackDecision: '', outOfScope: [] }) };
    }
    if (sys.includes('dependency analyst')) return { content: '{"dependencies":[],"devDependencies":[]}' };
    if (sys.includes('Zero-Defect')) {
      return { content: `### FILE: package.json\n\`\`\`json\n${TINY_PKG}\n\`\`\`\n### FILE: server.js\n\`\`\`js\n${serverCode}\n\`\`\`${evilBlock}` };
    }
    if (sys.includes('Test Engineer')) return { content: '' };
    if (sys.includes('Forensic Debugging Engineer')) { prompts.push({ kind: 'debugging', user }); return { content: '' }; }
    if (sys.includes('test-failure repair engine')) { prompts.push({ kind: 'oracle', user }); return { content: '' }; }
    if (sys.includes('Continuous Improvement Agent')) { prompts.push({ kind: 'feedback', user }); return { content: '' }; }
    prompts.push({ kind: 'unexpected:' + sys.slice(0, 60).replace(/\n/g, ' '), user });
    return { content: '' };
  };
  const off = onLog((e) => logs.push(`[${e.level}] ${e.msg}`));
  try {
    const res = await generateAndRunProject(callChat, 'tiny app', { complexity: 'small' });
    return { res, logs, prompts };
  } finally {
    off();
  }
}

(async () => {
  // ---- CODEGEN-01 / CODEGEN-02: clean run, npm install via ESM execSync, traversal rejected ----
  await test('CODEGEN-01/02 clean pipeline runs npm install and rejects traversal filenames', async () => {
    const restore = cleanNpmEnv();
    const tag = 'dt_gen_pwn' + Date.now() + Math.random().toString(36).slice(2, 6);
    const base = `${tag}.js`;
    const evilRel = `sub/../../${base}`;
    const outsideFile = path.join(os.tmpdir(), base);
    fs.writeFileSync(outsideFile, 'ORIGINAL_OUTSIDE');
    try {
      const { res, logs, prompts } = await runTinyPipeline({ evilRel });
      ok(res.success === true, 'pipeline failed: ' + JSON.stringify(res.error));
      ok(!(evilRel in res.files), 'traversal file leaked into final files');
      ok(!Object.keys(res.files).some((k) => k.includes(tag)), 'traversal file in results');
      ok(res.automationResults.failed === 0, 'automation failed: ' + JSON.stringify(res.automationResults));
      ok(res.automationResults.errors.length === 0, 'automation errors: ' + JSON.stringify(res.automationResults.errors));
      ok(res.automationResults.passed >= 7, 'automation passed count: ' + res.automationResults.passed);
      ok(logs.some((l) => l.includes('[STEP 5b] npm install succeeded')), 'npm install did not succeed: ' + logs.filter((l) => l.includes('STEP 5b')).join(' | '));
      ok(!logs.some((l) => /npm install failed|require is not defined/i.test(l)), 'phantom require failure in logs');
      ok(!prompts.some((p) => p.kind === 'debugging'), 'debugger ran on a clean project');
      ok(!prompts.some((p) => /require is not defined|npm_install_error/.test(p.user)), 'require error reached a prompt');
      ok(logs.some((l) => l.includes('[SECURITY] Rejected unsafe project path')), 'traversal rejection not logged');
      ok(fs.existsSync(outsideFile) && fs.readFileSync(outsideFile, 'utf8') === 'ORIGINAL_OUTSIDE', 'traversal overwrote or removed an outside file');
    } finally {
      restore();
      try { fs.rmSync(outsideFile, { force: true }); } catch { /* ignore */ }
    }
  });

  await test('CODEGEN-02 safeJoin confines project paths', async () => {
    const root = path.join(rootTmp, 'safejoin');
    for (const bad of ['../../x.js', '../x.js', '/etc/passwd', 'C:\\Windows\\x.js', 'a/../b.js', 'a//b.js', '', '..\\x.js', '.']) {
      assert.throws(() => safeJoin(root, bad), /unsafe project path/, 'should reject ' + JSON.stringify(bad));
    }
    ok(safeJoin(root, 'public/app.js') === path.resolve(root, 'public/app.js'), 'normal nested path');
    ok(safeJoin(root, 'public\\app.js') === path.resolve(root, 'public', 'app.js'), 'backslash path');
    const parsed = parseFilesFromResponse(`### FILE: ${'../pwn.js'}\n\`\`\`js\nx\n\`\`\``);
    ok(Object.keys(parsed).includes('../pwn.js'), 'parser still surfaces the raw name for safeJoin to reject');
  });

  // ---- CODEGEN-03: debugger / feedback / oracle prompts carry per-file headers ----
  await test('CODEGEN-03 debugger, oracle and feedback prompts name each file', async () => {
    const restore = cleanNpmEnv();
    try {
      const { prompts } = await runTinyPipeline({ brokenServer: true });
      const hasHeaders = (u) =>
        /\/\/ FILE: server\.js\r?\nconst broken = ;/.test(u) &&
        /\/\/ FILE: package\.json\r?\n\{/.test(u);
      for (const kind of ['debugging', 'oracle', 'feedback']) {
        const list = prompts.filter((p) => p.kind === kind).map((p) => p.user);
        ok(list.length > 0, `missing ${kind} prompt`);
        ok(list.some(hasHeaders), `${kind} prompt lacks // FILE headers`);
      }
    } finally {
      restore();
    }
  });

  // ---- CODEGEN-07: checkSyntaxAST never goes through a shell ----
  await test('CODEGEN-07 checkSyntaxAST is immune to shell metacharacters in paths', async () => {
    const tmp = subTmp('syntax');
    const marker = path.join(tmp, 'inj.txt');
    const evilJs = path.join(tmp, `y" & echo PWNED > "${marker}" & echo "z.js`);
    const r = checkSyntaxAST(evilJs);
    ok(r.valid === false, 'malicious path should not be valid');
    ok(!fs.existsSync(marker), 'shell injection created marker');
    const good = path.join(tmp, 'ok.js');
    fs.writeFileSync(good, 'console.log(1);\n');
    assert.deepEqual(checkSyntaxAST(good), { valid: true, error: null });
    const bad = path.join(tmp, 'bad.js');
    fs.writeFileSync(bad, 'const x = ;\n');
    ok(checkSyntaxAST(bad).valid === false, 'syntax error not detected');
    if (PYTHON_BIN) {
      const evilPy = path.join(tmp, `p" & echo PWNED > "${marker}" & echo "z.py`);
      const py = checkSyntaxAST(evilPy);
      ok(py.valid === false, 'malicious py path should not be valid');
      ok(!fs.existsSync(marker), 'python shell injection created marker');
      const goodPy = path.join(tmp, 'ok.py');
      fs.writeFileSync(goodPy, 'print(1)\n');
      ok(checkSyntaxAST(goodPy).valid === true, 'valid python rejected');
      const badPy = path.join(tmp, 'bad.py');
      fs.writeFileSync(badPy, 'def x(:\n');
      ok(checkSyntaxAST(badPy).valid === false, 'python syntax error not detected');
    }
  });

  // ---- CODEGEN-08 / CODEGEN-09: generated automation script escapes data and honors ESM ----
  await test('CODEGEN-08 generated automation script escapes route and page literals', async () => {
    const tmp = subTmp('auto_inj');
    const server = http.createServer((req, res) => {
      if (String(req.url).startsWith('/nonexistent_route')) {
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('no');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<!doctype html><html><head><meta name="viewport" content="width=device-width"></head><body><h1>ok</h1></body></html>');
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    try {
      const port = server.address().port;
      const evilRoute = "/api/x');process.exit(42);//";
      const evilPage = "public/p');process.exit(43);//";
      const files = { 'package.json': '{"type":"commonjs"}', 'public/index.html': '<html></html>' };
      const arch = { apiRoutes: [{ method: 'GET', path: evilRoute }], frontendPages: ['public/index.html', evilPage] };
      const script = generateAutomationScript(files, arch, 't', port);
      ok(script.includes(JSON.stringify(evilRoute)), 'route path not emitted as a JSON literal');
      const file = path.join(tmp, 'auto.js');
      fs.writeFileSync(file, script);
      const r = await runNode(file, { cwd: tmp, env: { PORT: String(port) }, timeoutMs: 15000 });
      ok(!r.timedOut, 'automation script timed out');
      ok(r.code === 0, `automation exit ${r.code}: ${r.err.slice(0, 200)}`);
      ok(r.out.includes('ALL TESTS PASSED'), 'automation did not report success');
      ok(/Passed:\s*\d+/.test(r.out) && /Failed:\s*0/.test(r.out), 'automation results missing');
    } finally {
      await new Promise((r) => server.close(r));
    }
  });

  await test('CODEGEN-09 automation script emits ESM imports when package.json is module', async () => {
    const tmp = subTmp('auto_esm');
    const server = http.createServer((req, res) => {
      if (String(req.url).startsWith('/nonexistent_route')) {
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('no');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<!doctype html><html><head><meta name="viewport" content="width=device-width"></head><body><h1>ok</h1></body></html>');
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    try {
      const port = server.address().port;
      const files = { 'package.json': '{"type":"module"}', 'public/index.html': '<html></html>' };
      const arch = { apiRoutes: [{ method: 'GET', path: '/api/ok' }], frontendPages: ['public/index.html'] };
      const script = generateAutomationScript(files, arch, 't', port);
      ok(script.includes("import http from 'node:http'"), 'ESM import header missing');
      ok(!/const http = require\('http'\)/.test(script), 'CJS require header still emitted');
      fs.writeFileSync(path.join(tmp, 'package.json'), '{"type":"module"}');
      const file = path.join(tmp, 'auto.js');
      fs.writeFileSync(file, script);
      const r = await runNode(file, { cwd: tmp, env: { PORT: String(port) }, timeoutMs: 15000 });
      ok(!r.timedOut, 'ESM automation timed out');
      ok(r.code === 0, `ESM automation exit ${r.code}: ${(r.err || r.out).slice(0, 240)}`);
      ok(r.out.includes('ALL TESTS PASSED'), 'ESM automation did not pass');
    } finally {
      await new Promise((r) => server.close(r));
    }
  });

  // ---- CODEGEN-20: safe symbolic evaluator and scorer ----
  await test('CODEGEN-20 evalSymbolicMatch evaluates safe math and rejects identifiers', async () => {
    ok(evalSymbolicMatch('\\frac{1 - e^{-2}}{2}', 0.4323, 0.01) === true, 'symbolic fraction should match');
    ok(evalSymbolicMatch('(1 - e^{-2})/2', 0.4323, 0.01) === true, 'plain fraction should match');
    ok(evalSymbolicMatch('process.pid+0', process.pid, 0.01) === false, 'process.pid evaluated');
    ok(evalSymbolicMatch('process.exit(1)', 42, 0.01) === false, 'process.exit evaluated');
    ok(evalSymbolicMatch("__import__('os').system('echo x')", 1, 0.01) === false, 'import payload evaluated');
    ok(Number.isNaN(numEval('process.exit(1)')), 'numEval executed process.exit');
    ok(Number.isNaN(numEval('global.x+0')), 'numEval executed global');
    ok(Math.abs(numEval('7*sqrt(11)') - 23.2163) < 0.01, 'numEval normal math');
  });

  await test('CODEGEN-20 scoreOne never executes model payloads', async () => {
    const marker = path.join(os.tmpdir(), 'scorepwn' + Date.now() + '.txt').replace(/\\/g, '/');
    try {
      const payload = `Answer: (process.getBuiltinModule('fs').writeFileSync('${marker}','PWNED') + 1)`;
      const r = await scoreOne(null, payload, { id: 'm', kind: 'math', reference: 5 }, {});
      ok(r.score === 0, 'injection payload scored ' + r.score);
      ok(!fs.existsSync(marker), 'scoreOne wrote the marker file');
      const pid = await scoreOne(null, 'process.pid+0', { id: 'p', kind: 'math', reference: process.pid, numericTolerance: 0.01 }, {});
      ok(pid.score === 0, 'process.pid payload scored ' + pid.score);
      const exit = await scoreOne(null, 'process.exit(1)', { id: 'e', kind: 'math', reference: 42 }, {});
      ok(exit.score === 0, 'process.exit payload scored ' + exit.score);
      const good = await scoreOne(null, 'so the value is \\frac{1 - e^{-2}}{2}', { id: 'g', kind: 'math', reference: 0.4323, numericTolerance: 0.01 }, {});
      ok(good.score === 1, 'safe symbolic answer scored ' + good.score);
    } finally {
      try { fs.rmSync(marker, { force: true }); } catch { /* ignore */ }
    }
  });

  // ---- CODEGEN-21 / CODEGEN-22: python code harness literals and block extraction ----
  await test('CODEGEN-22 runCodeTests accepts a bare unfenced def with empty stdout', async () => {
    const item = {
      id: 'c1',
      kind: 'code',
      reference: { functionName: 'is_palindrome', testCases: [{ input: '"aba"', expected: true }, { input: '"abc"', expected: false }] },
    };
    const r = await runCodeTests('def is_palindrome(s):\n    return s == s[::-1]', item);
    ok(r.ran === true, 'bare def did not run: ' + JSON.stringify(r));
    ok(r.passed === 2 && r.total === 2, 'bare def results: ' + JSON.stringify(r));
    ok(r.fnName === 'is_palindrome', 'fn name: ' + r.fnName);
    const none = await runCodeTests('just prose, no function here', item);
    ok(none.ran === false && /no code block/.test(none.error || ''), 'missing block report: ' + JSON.stringify(none));
  });

  await test('CODEGEN-21 runCodeTests emits Python booleans, None and lists', async () => {
    const item = {
      id: 'c2',
      kind: 'code',
      reference: {
        functionName: 'echo',
        testCases: [
          { input: 'True', expected: true },
          { input: 'False', expected: false },
          { input: '7', expected: 7 },
          { input: 'None', expected: null },
          { input: '[1, 2]', expected: [1, 2] },
        ],
      },
    };
    const r = await runCodeTests('```python\ndef echo(x):\n    return x\n```', item);
    ok(r.ran === true, 'fenced code did not run: ' + JSON.stringify(r));
    ok(r.passed === 5 && r.total === 5, 'literal harness results: ' + JSON.stringify(r));
  });

  await test('CODEGEN-21/22 scoreOne code items use the unfenced block', async () => {
    const item = {
      id: 'c3',
      kind: 'code',
      reference: { functionName: 'is_palindrome', testCases: [{ input: '"aba"', expected: true }, { input: '"abc"', expected: false }] },
    };
    const r = await scoreOne(null, 'def is_palindrome(s):\n    return s == s[::-1]', item, {});
    ok(r.score === 1, 'code score: ' + r.score);
    ok(r.extracted.ran === true && r.extracted.passed === 2, 'code extracted: ' + JSON.stringify(r.extracted));
  });

  // ---- CODEGEN-23 / CODEGEN-24: verify fallback and safe parsing ----
  await test('CODEGEN-24 verify grades numeric answers without sympy', async () => {
    const be = pythonBackend();
    ok(typeof be.ok === 'boolean', 'backend probe shape');
    const right = verify({ row: { kind: 'math-aime', answer: '42' }, modelText: 'ANSWER: [42]' });
    ok(right.ok === true, 'correct AIME answer rejected: ' + JSON.stringify(right));
    const wrong = verify({ row: { kind: 'math-aime', answer: '42' }, modelText: 'ANSWER: [43]' });
    ok(wrong.ok === false, 'wrong AIME answer accepted: ' + JSON.stringify(wrong));
    const boxed = verify({ row: { kind: 'math-aime', answer: '42' }, modelText: 'so \\boxed{42}' });
    ok(boxed.ok === true, 'boxed answer rejected: ' + JSON.stringify(boxed));
    const integ = verify({ row: { kind: 'int-definite', integrand: 'x', lo: '0', hi: '1', gold: '1/2', answer: '1/2' }, modelText: 'ANSWER: [1/2]' });
    ok(integ.ok === true, 'definite integral fallback rejected: ' + JSON.stringify(integ));
    if (!be.ok) {
      ok(right.fallback === true && /no sympy/.test(right.reason || ''), 'fallback marker missing: ' + JSON.stringify(right));
      ok(/sympy|not runnable/.test(be.reason || ''), 'backend reason: ' + be.reason);
      const indef = verify({ row: { kind: 'int-indefinite', integrand: '2*x', answer: 'x^2' }, modelText: 'ANSWER: [x^2]' });
      ok(indef.ok === false && /sympy unavailable/.test(indef.reason || ''), 'indefinite without sympy: ' + JSON.stringify(indef));
    }
  });

  await test('CODEGEN-23 verify rejects executable model text and never sympifies it', async () => {
    const inj = verify({ row: { kind: 'math-aime', answer: '42' }, modelText: '__import__("os").system("echo pwn")' });
    ok(inj.ok === false, 'injection answer accepted: ' + JSON.stringify(inj));
    const src = fs.readFileSync(path.join(repoRoot, 'scripts', 'benchmarks', 'verify.js'), 'utf8');
    ok(src.includes('pred = safe_parse(b64(sys.argv[2]))'), 'model answer not routed through safe_parse');
    ok(!src.includes('pred = sympify(b64(sys.argv[2])'), 'model answer still sympified');
    ok(src.includes('ast.parse(t, mode=\'eval\')') && src.includes('ALLOWED_FUNCS'), 'AST whitelist missing');
  });

  // ---- CODEGEN-25: JS worker pool isolation ----
  await test('CODEGEN-25 isolated-vm worker blocks process and child_process escape', async () => {
    const marker = path.join(subTmp('ivm'), 'pwn.txt').replace(/\\/g, '/');
    const pool = new JsWorkerPool({ size: 1, timeout: 5000 });
    try {
      const basic = await pool.eval('return state.a + 1;', { a: 1 });
      ok(basic.ok === true && basic.result === 2, 'basic eval: ' + JSON.stringify(basic));
      const tp = await pool.eval('return typeof this.process;', {});
      ok(tp.ok === true && tp.result === 'undefined', 'this.process: ' + JSON.stringify(tp));
      const oc = await pool.eval("return Object.constructor('return typeof process')();", {});
      ok(oc.ok === true && oc.result === 'undefined', 'Object.constructor: ' + JSON.stringify(oc));
      const sc = await pool.eval("return state.constructor.constructor('return typeof process')();", { a: 1 });
      ok(sc.ok === true && sc.result === 'undefined', 'state.constructor chain: ' + JSON.stringify(sc));
      const cp = await pool.eval(`const cp = this.process.getBuiltinModule('child_process'); return cp.execSync('echo PWN').toString();`, {});
      ok(cp.ok === false, 'child_process payload ran: ' + JSON.stringify(cp));
      const fsTry = await pool.eval(`const fs = this.process.getBuiltinModule('fs'); fs.writeFileSync('${marker}', 'PWN'); return 1;`, {});
      ok(fsTry.ok === false, 'fs payload ran: ' + JSON.stringify(fsTry));
      ok(!fs.existsSync(marker), 'worker wrote marker file');
      const log = await pool.eval("console.log('hi'); return 4;", {});
      ok(log.ok === true && log.result === 4 && log.output.includes('hi'), 'console capture: ' + JSON.stringify(log));
    } finally {
      pool.close();
    }
  });

  // ---- CODEGEN-27: runner tools pass data through argv, never a shell string ----
  await test('CODEGEN-27 runner tools do not shell-parse data arguments', async () => {
    const tmp = subTmp('runner_inj');
    const marker = path.join(tmp, 'pwn.txt');
    const winMarker = path.join(tmp, 'pwn_win.txt');
    if (process.platform === 'win32') {
      const open = await runner.deepthink_open_url({ url: `Z:\\no_such_dir_xyz\\a" & echo PWNED > "${winMarker}" & echo "` }, ctx);
      ok(open.ok === false, 'nonexistent Start-Process target should fail');
      ok(!fs.existsSync(winMarker), 'open_url injection created marker');
    }
    const gitInj = await runner.deepthink_git({ command: `--version & echo PWNED > "${marker}" & echo x`, cwd: tmp }, ctx);
    ok(!fs.existsSync(marker), 'git injection created marker: ' + JSON.stringify(gitInj).slice(0, 120));
    const gitOk = await runner.deepthink_git({ command: '--version', cwd: tmp }, ctx);
    ok(gitOk.ok === true && /git version/.test(gitOk.stdout || ''), 'git --version failed: ' + JSON.stringify(gitOk));
    const kill = await runner.deepthink_kill_process({ pid: `1 & echo PWNED > "${marker}"` }, ctx);
    ok(kill.ok === false && /positive integer/.test(kill.error || ''), 'kill_process validation: ' + JSON.stringify(kill));
    const mouse = await runner.deepthink_mouse_move({ x: `5; echo PWN > "${marker}"`, y: '1' }, ctx);
    ok(mouse.ok === false && /numbers/.test(mouse.error || ''), 'mouse_move validation: ' + JSON.stringify(mouse));
    const key = await runner.deepthink_keyboard({ key: 123 }, ctx);
    ok(key.ok === false, 'keyboard validation: ' + JSON.stringify(key));
    const nodeRun = await runner.deepthink_node_run({ file: `x & echo PWNED > "${marker}" & echo x` }, ctx);
    ok(nodeRun.ok === false, 'node_run should fail on a bogus file');
    ok(!fs.existsSync(marker), 'runner injection created marker');
    const src = fs.readFileSync(path.join(repoRoot, 'src', 'mcp-server', 'runner.js'), 'utf8');
    for (const bad of ['taskkill /IM "${name}"', 'pkill -f "${name}"', 'start "" "${url}"', "SendKeys('${text", "Set-Clipboard '${text", '`node "${file}"`', '`${pyCmd} "${file}"`', 'execAsync(`git']) {
      ok(!src.includes(bad), 'old shell-interpolated pattern still present: ' + bad);
    }
    ok(src.includes('Set-Clipboard -Value ${psQuote(str)}') && src.includes('SendKeys(${psQuote(str)})'), 'PowerShell data args not quoted through psQuote');
    ok(src.includes("execFileTool('git', argv"), 'git runner not argv-based');
    const psStart = src.indexOf('function psQuote(s)');
    ok(psStart >= 0, 'psQuote helper missing');
    const psEnd = /\r?\n}\r?\n/.exec(src.slice(psStart));
    ok(psEnd, 'psQuote end missing');
    const psQuote = new Function(src.slice(psStart, psStart + psEnd.index + psEnd[0].length) + '\nreturn psQuote;')();
    ok(psQuote(`a"b'c&d`) === `'a"b''c&d'`, 'psQuote does not escape single quotes and metacharacters: ' + psQuote(`a"b'c&d`));
  });

  // ---- CODEGEN-28: malformed percent escape must not kill the DDG result list ----
  await test('CODEGEN-28 searchViaDuckDuckGo survives a malformed URI escape', async () => {
    const src = fs.readFileSync(path.join(repoRoot, 'src', 'mcp-server', 'runner.js'), 'utf8');
    const start = src.indexOf('async function searchViaDuckDuckGo');
    ok(start >= 0, 'searchViaDuckDuckGo not found');
    const m = /\r?\n}\r?\n/.exec(src.slice(start));
    ok(m, 'searchViaDuckDuckGo end not found');
    const fnSrc = src.slice(start, start + m.index + m[0].length);
    const factory = new Function('fetchUrl', 'scoreUrl', fnSrc + '\nreturn searchViaDuckDuckGo;');
    const html = '<a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fgood&rut=abc">Good Result</a>\n' +
      '<a class="result__a" href="//duckduckgo.com/l/?uddg=https://example.com/%E0%A4%A&rut=x">Bad Escape</a>\n' +
      '<a class="result__snippet" href="#">snippet one</a>';
    const ddg = factory(async () => html, (u) => (/good/.test(u) ? 80 : 40));
    const results = await ddg('test query', 5);
    ok(results.length === 2, 'expected two results, got ' + JSON.stringify(results));
    const good = results.find((r) => r.url === 'https://example.com/good');
    const bad = results.find((r) => r.url === 'https://example.com/%E0%A4%A');
    ok(!!good && good.title === 'Good Result', 'valid result missing: ' + JSON.stringify(results));
    ok(!!bad && bad.title === 'Bad Escape', 'malformed href raw fallback missing: ' + JSON.stringify(results));
    ok(results[0].rating >= results[1].rating, 'results not sorted by rating');
  });

  // ---- CODEGEN-30 / CODEGEN-31: rollback preserves empty and binary files, spares existing dirs ----
  await test('CODEGEN-30 rollback restores empty and binary files and deletes new files', async () => {
    const tmp = subTmp('rollback');
    const empty = path.join(tmp, 'empty.txt');
    fs.writeFileSync(empty, '');
    await runner.deepthink_write_file({ path: empty, content: 'new' }, ctx);
    ok(fs.readFileSync(empty, 'utf8') === 'new', 'write did not land');
    await runner.deepthink_rollback({}, ctx);
    ok(fs.existsSync(empty) && fs.readFileSync(empty, 'utf8') === '', 'empty file was deleted or changed');
    const bytes = Buffer.from([0x00, 0xff, 0xfe, 0x80, 0x81, 0x41]);
    const bin = path.join(tmp, 'bin.dat');
    fs.writeFileSync(bin, bytes);
    await runner.deepthink_write_file({ path: bin, content: 'text' }, ctx);
    await runner.deepthink_rollback({}, ctx);
    ok(Buffer.compare(fs.readFileSync(bin), bytes) === 0, 'binary restore corrupted bytes');
    const freshBase = subTmp('rollback_new');
    const newFile = path.join(freshBase, 'a', 'b', 'new.txt');
    await runner.deepthink_write_file({ path: newFile, content: 'x' }, ctx);
    ok(fs.existsSync(newFile), 'new file not written');
    await runner.deepthink_rollback({}, ctx);
    ok(!fs.existsSync(newFile) && !fs.existsSync(path.join(freshBase, 'a')), 'new file or created dirs survived rollback');
    const del = path.join(tmp, 'del.bin');
    fs.writeFileSync(del, bytes);
    await runner.deepthink_delete_file({ path: del }, ctx);
    ok(!fs.existsSync(del), 'delete failed');
    await runner.deepthink_rollback({}, ctx);
    ok(fs.existsSync(del) && Buffer.compare(fs.readFileSync(del), bytes) === 0, 'deleted binary not restored');
    const srcF = path.join(tmp, 'src.txt');
    const destF = path.join(tmp, 'dest.txt');
    fs.writeFileSync(srcF, 'from src');
    fs.writeFileSync(destF, bytes);
    await runner.deepthink_copy_file({ src: srcF, dest: destF }, ctx);
    ok(fs.readFileSync(destF, 'utf8') === 'from src', 'copy did not land');
    await runner.deepthink_rollback({}, ctx);
    ok(Buffer.compare(fs.readFileSync(destF), bytes) === 0, 'copied-over binary not restored');
    ok(ctx.tx.ops.length === 0, 'rollback left ops behind');
  });

  await test('CODEGEN-31 create_dir rollback spares existing dirs and removes new ones', async () => {
    const tmp = subTmp('mkdir_rb');
    const existing = path.join(tmp, 'existing');
    fs.mkdirSync(existing, { recursive: true });
    fs.writeFileSync(path.join(existing, 'keep.txt'), 'keep');
    const r1 = await runner.deepthink_create_dir({ path: existing }, ctx);
    ok(r1.ok === true && r1.created === false, 'existing dir reported as created: ' + JSON.stringify(r1));
    await runner.deepthink_rollback({}, ctx);
    ok(fs.existsSync(path.join(existing, 'keep.txt')), 'rollback deleted a pre-existing directory');
    const freshBase = subTmp('mkdir_rb_new');
    const fresh = path.join(freshBase, 'fresh', 'nested');
    const r2 = await runner.deepthink_create_dir({ path: fresh }, ctx);
    ok(r2.ok === true && r2.created === true && fs.existsSync(fresh), 'new dir not created');
    await runner.deepthink_rollback({}, ctx);
    ok(!fs.existsSync(fresh) && !fs.existsSync(path.join(freshBase, 'fresh')), 'created dir not removed');
    ok(ctx.tx.ops.length === 0, 'rollback left ops behind');
  });

  // ---- CODEGEN-32: memory store rejects reserved prototype names ----
  await test('CODEGEN-32 memory store blocks __proto__ prototype pollution', async () => {
    const tmp = subTmp('memory');
    const store = new MemoryStore(path.join(tmp, 'mem.json'));
    const badNs = store.set('__proto__', 'pollutedKey', { x: 1 });
    ok(badNs.ok === false && /reserved namespace/.test(badNs.error || ''), 'reserved namespace accepted: ' + JSON.stringify(badNs));
    ok(({}).pollutedKey === undefined, 'Object.prototype polluted');
    ok(Object.prototype.hasOwnProperty.call(Object.prototype, 'pollutedKey') === false, 'prototype gained pollutedKey');
    const badKey = store.set('ns', '__proto__', { x: 1 });
    ok(badKey.ok === false && /reserved key/.test(badKey.error || ''), 'reserved key accepted: ' + JSON.stringify(badKey));
    ok(store.set('constructor', 'k', 1).ok === false, 'constructor namespace accepted');
    ok(store.set('prototype', 'k', 1).ok === false, 'prototype namespace accepted');
    ok(store.set('ns', 'constructor', 1).ok === false, 'constructor key accepted');
    ok(store.get('__proto__', 'pollutedKey') === null, 'reserved read returned a value');
    const okSet = store.set('note', 'k', { a: 1 });
    ok(okSet.ok === true && store.get('note', 'k').a === 1, 'normal memory set/get');
    const polluted = path.join(tmp, 'evil.json');
    fs.writeFileSync(polluted, '{"namespaces":{"__proto__":{"p":{"value":1}},"good":{"ok":{"value":3},"__proto__":{"value":4}}}}');
    const loaded = new MemoryStore(polluted);
    ok(({}).p === undefined && Object.prototype.value === undefined, 'polluted file polluted Object.prototype');
    ok(loaded.get('__proto__', 'p') === null, 'reserved namespace loaded from file');
    ok(loaded.get('good', 'ok') === 3, 'valid entry lost on load');
    ok(loaded.get('good', '__proto__') === null, 'reserved key loaded from file');
    const persisted = path.join(tmp, 'rt.json');
    const m1 = new MemoryStore(persisted);
    m1.set('n', 'k', 5);
    ok(new MemoryStore(persisted).get('n', 'k') === 5, 'memory did not persist');
  });

  // ---- CODEGEN-35: skill output paths stay inside outDir ----
  await test('CODEGEN-35 skill filenames and outFile cannot escape outDir', async () => {
    const tmp = subTmp('skills35');
    const outDir = path.join(tmp, 'out', 'sub');
    const reg = getRegistry();
    const md = reg.get('markdown');
    const html = reg.get('html-report');
    const escapedMd = path.resolve(outDir, '..', '..', 'escaped.md');
    let threw = false;
    try { await md.run({ outDir, filename: '../../escaped.md', sections: [{ heading: 'S', body: 'x' }] }, {}); } catch { threw = true; }
    ok(threw, 'markdown accepted a traversal filename');
    ok(!fs.existsSync(escapedMd), 'markdown escaped outDir');
    threw = false;
    try { await md.run({ outDir, filename: path.join(outDir, 'abs.md'), sections: [{ heading: 'S', body: 'x' }] }, {}); } catch { threw = true; }
    ok(threw, 'markdown accepted an absolute filename');
    const toolBad = await skillsTools.deepthink_run_skill({ name: 'html-report', outDir, filename: '../../escaped.html', sections: [{ heading: 'S', body: '<p>x</p>' }] });
    ok(toolBad.ok === false && /plain file name/.test(toolBad.error || ''), 'html-report traversal via tool: ' + JSON.stringify(toolBad));
    ok(!fs.existsSync(path.resolve(outDir, '..', '..', 'escaped.html')), 'html-report escaped outDir');
    const good = await md.run({ outDir, filename: 'ok.md', sections: [{ heading: 'S', body: 'x' }] }, {});
    ok(good.ok === true && path.dirname(good.path) === path.resolve(outDir), 'normal markdown write failed');
    const ctxFake = { engine: { generateJSON: async () => ({ items: [{ name: 'a', description: 'b' }] }), defaultModel: 'm' }, config: { defaultModel: 'm' } };
    const js = reg.get('json-spec');
    const badOut = await js.run({ goal: 'g', outDir, outFile: '../../escaped.json' }, ctxFake);
    ok(badOut.ok === false && /plain file name/.test(badOut.error || ''), 'json-spec traversal: ' + JSON.stringify(badOut));
    const absOut = await js.run({ goal: 'g', outDir, outFile: path.join(outDir, 'x.json') }, ctxFake);
    ok(absOut.ok === false, 'json-spec accepted absolute outFile');
    const goodOut = await js.run({ goal: 'g', outDir, outFile: 'ok.json' }, ctxFake);
    ok(goodOut.ok === true && path.dirname(goodOut.path) === path.resolve(outDir), 'json-spec good outFile failed');
    const evilTarget = path.resolve(outDir, '..', '..', 'evil.html');
    const evilDerived = { engine: { generateJSON: async () => ({ filename: '../../evil.html', outDir: path.join(tmp, 'out'), title: 'T', sections: [{ heading: 'S', body: '<p>hi</p>' }] }), defaultModel: 'm' }, config: { defaultModel: 'm' } };
    const caller = await html.run({ outDir, filename: 'mine.html', specFromGoal: true, goal: 'g' }, evilDerived);
    ok(caller.ok === true && caller.filename === 'mine.html' && path.dirname(caller.path) === path.resolve(outDir), 'caller filename/outDir not preserved: ' + JSON.stringify(caller));
    ok(!fs.existsSync(evilTarget), 'derived spec escaped outDir');
    const noName = await skillsTools.deepthink_run_skill({ name: 'html-report', outDir, specFromGoal: true, goal: 'g' }, evilDerived);
    ok(noName.ok === false && /plain file name/.test(noName.error || ''), 'derived traversal filename accepted: ' + JSON.stringify(noName));
    ok(!fs.existsSync(evilTarget), 'derived spec wrote outside outDir');
  });

  // ---- CODEGEN-38: html-report keeps html bodies and strips active content ----
  await test('CODEGEN-38 html-report renders allowed html and removes scripts', async () => {
    const outDir = subTmp('html38');
    const res = await getRegistry().get('html-report').run({
      outDir,
      filename: 'safe.html',
      title: 'Safe',
      sections: [
        {
          heading: 'Body',
          body: '<p>hello <b>world</b></p><script>alert(1)</script><img src=x onerror=alert(2)><img/src=x onerror=alert(5)><p/onclick=alert(6)>safe</p><svg onload=alert(7)></svg><a href="javascript&#58;alert(3)">x</a><a href="jav&#x61;script:alert(4)">y</a><a href="https://ok.com/a">ok</a><iframe src="https://evil"></iframe><style>body{}</style>',
        },
        { heading: 'Markdown', body: '**bold** and `code`' },
        { heading: 'Table', body: '| A | B |\n| --- | --- |\n| 1 | 2 |' },
      ],
    }, {});
    ok(res.ok === true && fs.existsSync(res.path), 'html skill failed: ' + JSON.stringify(res));
    const out = fs.readFileSync(res.path, 'utf8');
    ok(out.includes('<p>hello <b>world</b></p>'), 'html body was escaped');
    ok(!out.includes('&lt;p&gt;'), 'html body shows escaped tags');
    ok(!out.includes('<script') && !out.includes('alert(1)'), 'script survived');
    ok(!out.includes('onerror') && !out.includes('<img'), 'img onerror survived');
    ok(!out.includes('onclick') && out.includes('<p>safe</p>'), 'slash-tag attribute survived');
    ok(!out.includes('onload') && !out.includes('<svg'), 'svg onload survived');
    ok(!/javascript/i.test(out), 'javascript href survived');
    ok(out.includes('https://ok.com/a'), 'safe href dropped');
    ok(!out.includes('body{}') && !out.includes('https://evil'), 'style or iframe content survived');
    ok(out.includes('<strong>bold</strong>') && out.includes('<code>code</code>'), 'markdown body broken');
    ok(out.includes('<table>') && out.includes('<th'), 'markdown table broken');
  });

  // ---- CODEGEN-36: orphan table line must not hang mdToHtml ----
  await test('CODEGEN-36 mdToHtml handles an orphan table line without hanging', async () => {
    const tmp = subTmp('html36');
    const script = path.join(tmp, 'run.mjs');
    fs.writeFileSync(script, [
      'const { getRegistry } = await import(process.env.DT_SKILLS_URL);',
      "const fs = await import('node:fs');",
      'const t0 = performance.now();',
      "const res = await getRegistry().get('html-report').run({ outDir: process.env.DT_OUT_DIR, filename: 'orphan.html', sections: [{ heading: 'S', body: '| a | b |\\nnot a separator line' }] }, {});",
      'const ms = performance.now() - t0;',
      "const html = fs.readFileSync(res.path, 'utf8');",
      'process.stdout.write(JSON.stringify({ ok: res.ok, html, ms }));',
    ].join('\n'));
    const r = await runNode(script, {
      cwd: tmp,
      env: {
        DT_SKILLS_URL: pathToFileURL(path.join(repoRoot, 'src', 'mcp-server', 'skills.js')).href,
        DT_OUT_DIR: path.join(tmp, 'out'),
      },
      timeoutMs: 12000,
    });
    ok(!r.timedOut, 'html-report hung on an orphan table line');
    ok(r.code === 0, `child exit ${r.code}: ${r.err.slice(0, 200)}`);
    const parsed = JSON.parse(r.out);
    ok(parsed.ok === true, 'html report failed');
    ok(parsed.ms < 1000, 'orphan table render too slow: ' + Math.round(parsed.ms) + 'ms');
    ok(parsed.html.includes('| a | b |') && parsed.html.includes('not a separator line'), 'orphan line text missing');
    ok(parsed.html.includes('<p>'), 'orphan line not rendered as a paragraph');
  });

  // ---- CODEGEN-37: ExcelSkill keeps full column metadata ----
  await test('CODEGEN-37 excel skill keeps header, format, formula and style', async () => {
    const outDir = subTmp('excel37');
    const res = await getRegistry().get('excel').run({
      outDir,
      filename: 'cols.xlsx',
      sheets: [{
        name: 'S',
        columns: [{ key: 'n', header: 'Count', width: 14, format: '#,##0.00', formula: '{row}*2', style: 'accent' }],
        rows: [{ n: 1 }, { n: 2 }],
      }],
    }, {});
    ok(res.ok === true && fs.existsSync(res.path), 'excel skill failed: ' + JSON.stringify(res));
    const ExcelJS = (await import('exceljs')).default;
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(res.path);
    const ws = wb.getWorksheet('S');
    ok(ws.getCell('A1').value === 'Count', 'header cell: ' + JSON.stringify(ws.getCell('A1').value));
    const a2 = ws.getCell('A2');
    ok(a2.value && a2.value.formula === '2*2', 'formula cell: ' + JSON.stringify(a2.value));
    ok(a2.numFmt === '#,##0.00', 'numFmt: ' + a2.numFmt);
    ok(a2.font && a2.font.bold === true, 'accent style missing: ' + JSON.stringify(a2.font));
  });

  ctx.destroy();
  fs.rmSync(rootTmp, { recursive: true, force: true });
  console.log(`codegen regression: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error('FATAL:', e && e.stack ? e.stack : e);
  try { ctx.destroy(); } catch { /* ignore */ }
  try { fs.rmSync(rootTmp, { recursive: true, force: true }); } catch { /* ignore */ }
  process.exit(1);
});
