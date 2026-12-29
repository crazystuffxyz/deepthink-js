// tests/test_mcpStdio.js: stdout-purity checks for the MCP stack.
// Spawns the real stdio server and the worker child, verifies every stdout
// line is protocol JSON, and checks library imports stay silent.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dt_mcp_stdio_'));
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

function killChild(child) {
  try {
    if (child && child.exitCode === null && !child.killed) child.kill();
  } catch {}
}

function waitClose(child, ms = 2000) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null) return resolve();
    const t = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {}
      resolve();
    }, ms);
    child.once('close', () => {
      clearTimeout(t);
      resolve();
    });
  });
}

function mcpSession(requests, expectIds, { timeoutMs = 15000 } = {}) {
  const child = spawn(process.execPath, ['src/mcp.js'], {
    cwd: ROOT,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: process.env,
  });
  const lines = [];
  const seen = new Set();
  const want = new Set(expectIds);
  let buf = '';
  let stderr = '';
  let finished = false;
  const result = new Promise((resolve) => {
    const timer = setTimeout(() => finish('timeout'), timeoutMs);
    function finish(why) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      const rest = buf.trim();
      if (rest) lines.push(rest);
      resolve({ why, lines, stderr });
    }
    child.stdout.on('data', (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        if (line.trim() === '') continue;
        lines.push(line);
        try {
          const msg = JSON.parse(line);
          if (msg && msg.id !== undefined && msg.id !== null) seen.add(msg.id);
        } catch {
          // leave malformed line in the list; the test asserts on it
        }
        if ([...want].every((id) => seen.has(id))) return finish('done');
      }
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('close', () => finish('closed'));
  });
  try {
    child.stdin.write(requests.map((r) => JSON.stringify(r) + '\n').join(''));
  } catch {}
  return { child, result };
}

function parseLines(lines) {
  assert.equal(lines.length > 0, true, 'server wrote nothing to stdout');
  const out = [];
  for (const line of lines) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      assert.fail(`stdout line is not JSON: ${JSON.stringify(line.slice(0, 120))}`);
    }
    assert.equal(typeof msg, 'object');
    assert.notEqual(msg, null);
    assert.equal(msg.jsonrpc, '2.0', `not a JSON-RPC message: ${line.slice(0, 120)}`);
    out.push(msg);
  }
  return out;
}

let passed = 0;
let failed = 0;
const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test('MCP-02/PROV-04 stdio server stdout is pure JSON-RPC across init, tools/list and tool calls', async () => {
  const outDir = path.join(TMP, 'stdio_out');
  fs.mkdirSync(outDir, { recursive: true });
  const requests = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'stdio-test', version: '0.0.1' } } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'echo_message', arguments: { message: 'hi there' } } },
    {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'deepthink_run_skill', arguments: { name: 'csv', rows: [{ a: 1, b: 2 }], outDir } },
    },
  ];
  const { child, result } = mcpSession(requests, [1, 2, 3, 4]);
  let res;
  try {
    res = await result;
  } finally {
    killChild(child);
    await waitClose(child);
  }
  assert.equal(res.why, 'done', `session ended early: ${res.why} stderr=${res.stderr.slice(0, 400)}`);
  const msgs = parseLines(res.lines);
  const byId = new Map(msgs.filter((m) => m.id !== undefined && m.id !== null).map((m) => [m.id, m]));
  for (const id of [1, 2, 3, 4]) {
    assert.ok(byId.has(id), `missing response for id ${id}`);
    assert.equal(byId.get(id).error, undefined, `unexpected error for id ${id}: ${JSON.stringify(byId.get(id).error)}`);
  }
  const init = byId.get(1).result;
  assert.equal(init.serverInfo.name, 'deepthink');
  assert.equal(init.serverInfo.version, PKG.version, 'handshake version must match package.json');
  assert.equal(init.protocolVersion, '2024-11-05');

  const list = byId.get(2).result.tools;
  assert.equal(Array.isArray(list), true);
  assert.equal(list.length >= 60, true, `expected 60+ tools, got ${list.length}`);
  const names = new Set(list.map((t) => t.name));
  for (const n of ['deepthink_reason', 'deepthink_run_skill', 'deepthink_memory_set', 'deepthink_process', 'deepthink_design_svg', 'deepthink_web_search']) {
    assert.equal(names.has(n), true, `tools/list missing ${n}`);
  }
  assert.equal(list.every((t) => t.name && t.inputSchema), true);

  const echo = JSON.parse(byId.get(3).result.content[0].text);
  assert.equal(echo.echo, 'hi there');
  const skill = byId.get(4).result;
  assert.equal(skill.isError, undefined, `run_skill errored: ${JSON.stringify(skill)}`);
  const skillBody = JSON.parse(skill.content[0].text);
  assert.equal(skillBody.ok, true, JSON.stringify(skillBody));
  assert.equal(path.resolve(skillBody.path).startsWith(path.resolve(outDir) + path.sep), true);
  assert.equal(fs.existsSync(skillBody.path), true);
  assert.match(fs.readFileSync(skillBody.path, 'utf8'), /"a","b"[\s\S]*"1","2"/);
});

test('PROV-04 importing every src/mcp-server library module writes nothing to stdout', async () => {
  const mods = fs
    .readdirSync(path.join(ROOT, 'src', 'mcp-server'))
    .filter((f) => f.endsWith('.js') && f !== 'worker-child.js')
    .sort()
    .map((f) => `./src/mcp-server/${f}`);
  assert.equal(mods.length >= 15, true);
  const script = `const mods = ${JSON.stringify(mods)};\nfor (const m of mods) await import(m);\nprocess.stderr.write('IMPORT_OK ' + mods.length + '\\n');\n`;
  let stdout = '';
  let stderr = '';
  let code = null;
  let timedOut = false;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: process.env,
  });
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      timedOut = true;
      killChild(child);
      resolve();
    }, 15000);
    child.stdout.on('data', (c) => {
      stdout += c;
    });
    child.stderr.on('data', (c) => {
      stderr += c;
    });
    child.on('close', (c) => {
      code = c;
      clearTimeout(timer);
      resolve();
    });
  });
  await waitClose(child);
  assert.equal(timedOut, false, 'module import probe timed out');
  assert.equal(code, 0, `import probe exited ${code}: ${stderr.slice(0, 400)}`);
  assert.equal(stdout, '', `library imports wrote to stdout: ${JSON.stringify(stdout.slice(0, 200))}`);
  assert.match(stderr, new RegExp(`IMPORT_OK ${mods.length}`));
});

test('MCP-06 worker-child stdout is pure JSON lines and captures user console output', async () => {
  const child = spawn(process.execPath, ['src/mcp-server/worker-child.js'], {
    cwd: ROOT,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: process.env,
  });
  let out = '';
  let err = '';
  child.stdout.on('data', (c) => {
    out += c;
  });
  child.stderr.on('data', (c) => {
    err += c;
  });
  const payload =
    [
      JSON.stringify({ id: 1, code: 'console.log("x"); state.n = (state.n || 0) + 1; return 5;', state: { a: 1 } }),
      'this is not json',
      JSON.stringify({ id: 3, code: 42 }),
      JSON.stringify({ id: 4, code: 'process.stdout.write("LEAK-" + state.a); return { b: state.a + 1 };', state: { a: 9 } }),
    ].join('\n') + '\n';
  try {
    child.stdin.write(payload);
    const enough = await new Promise((resolve) => {
      const iv = setInterval(() => {
        if (out.split('\n').filter((l) => l.trim()).length >= 4) {
          clearInterval(iv);
          resolve(true);
        }
      }, 20);
      setTimeout(() => {
        clearInterval(iv);
        resolve(false);
      }, 8000);
    });
    assert.equal(enough, true, `worker-child sent too few lines: ${JSON.stringify(out.slice(0, 300))}`);
  } finally {
    killChild(child);
    await waitClose(child);
  }
  const lines = out.split('\n').filter((l) => l.trim());
  assert.equal(err, '', `worker-child wrote stderr: ${err.slice(0, 200)}`);
  const msgs = lines.map((l) => {
    let m;
    try {
      m = JSON.parse(l);
    } catch {
      assert.fail(`worker stdout line is not JSON: ${JSON.stringify(l.slice(0, 120))}`);
    }
    assert.equal(typeof m, 'object');
    return m;
  });
  const byId = new Map(msgs.map((m) => [m.id, m]));
  const one = byId.get(1);
  assert.equal(one.ok, true);
  assert.equal(one.result, 5);
  assert.equal(one.output, 'x\n');
  assert.deepEqual(one.state, { a: 1, n: 1 });
  const bad = byId.get(null);
  assert.equal(bad.ok, false);
  assert.match(bad.error, /invalid json line/);
  const nonString = byId.get(3);
  assert.equal(nonString.ok, false);
  assert.match(nonString.error, /must be a string/);
  const four = byId.get(4);
  assert.equal(four.ok, true);
  assert.equal(four.output, 'LEAK-9');
  assert.deepEqual(four.result, { b: 10 });
});

test('MCP-02/PROV-04 static guard: no console.log/debug or stdout writes in server library code', () => {
  const serverFiles = fs
    .readdirSync(path.join(ROOT, 'src', 'mcp-server'))
    .filter((f) => f.endsWith('.js') && f !== 'worker-child.js')
    .map((f) => path.join(ROOT, 'src', 'mcp-server', f));
  const netFiles = fs
    .readdirSync(path.join(ROOT, 'dist', 'internet'))
    .filter((f) => f.endsWith('.js'))
    .map((f) => path.join(ROOT, 'dist', 'internet', f));
  const all = [...serverFiles, ...netFiles];
  assert.equal(all.length >= 20, true);
  for (const file of all) {
    const text = fs.readFileSync(file, 'utf8');
    const rel = path.relative(ROOT, file).replace(/\\/g, '/');
    assert.equal(/\bconsole\.(log|debug)\s*\(/.test(text), false, `${rel} calls console.log/debug`);
    assert.equal(/process\.stdout\.write\b/.test(text), false, `${rel} writes to process.stdout`);
  }
});


for (const t of tests) {
  try {
    await t.fn();
    passed++;
    console.log(`  ok  ${t.name}`);
  } catch (e) {
    failed++;
    console.log(`  FAIL ${t.name}\n      ${String((e && e.stack) || e).split('\n').join('\n      ')}`);
  }
}

try {
  fs.rmSync(TMP, { recursive: true, force: true });
} catch {}

console.log(`\nmcp stdio: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
