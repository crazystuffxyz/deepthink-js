// tests/test_mcpRegression.js: regression coverage for the Phase 1 MCP fixes
// (MCP-01..MCP-23) and the repair-round hardening. Pure and offline: stubbed
// engines, local http server on port 0, temp dirs cleaned up after.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import ExcelJS from 'exceljs';
import PDFDocument from 'pdfkit';

import { getInputSchema, normalizeToolArgs } from '../src/mcp-server/schemas.js';
import { createContext } from '../src/mcp-server/ctx.js';
import { installDispatch, tools } from '../src/mcp-server/tools.js';
import { MemoryStore } from '../src/mcp-server/memory.js';
import { makeEngine, destroy as destroyEngines } from '../src/mcp-server/engine.js';
import { JsWorkerPool } from '../src/mcp-server/worker.js';
import { MCTS } from '../src/mcp-server/mcts.js';
import { ImageUtils } from '../src/mcp-server/images.js';
import { getRegistry } from '../src/mcp-server/skills.js';
import commanderTools from '../src/mcp-server/commander.js';
import visionTools from '../src/mcp-server/vision.js';
import { shape, VERSION } from '../src/mcp-server/index.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dt_mcp_reg_'));
let tmpN = 0;
const tmpDir = (tag = 'd') => {
  const d = path.join(TMP, `${tag}_${++tmpN}`);
  fs.mkdirSync(d, { recursive: true });
  return d;
};

function newCtx(tag = 'ctx') {
  const ctx = createContext({ memoryPath: path.join(TMP, `mem_${tag}_${++tmpN}.json`) });
  installDispatch(ctx);
  return ctx;
}

function makeStub(handlers = {}) {
  const calls = { generateJSON: [], generate: [], chatTools: [], streamChat: [], describe: [], humanize: [], deepResearch: [] };
  const engine = {
    defaultModel: 'stub-default',
    looksVisionCapable: () => false,
    generateJSON: async (prompt, opts) => {
      calls.generateJSON.push({ prompt, opts });
      if (handlers.generateJSON) return handlers.generateJSON(prompt, opts);
      return {};
    },
    generate: async (prompt, opts) => {
      calls.generate.push({ prompt, opts });
      if (handlers.generate) return handlers.generate(prompt, opts);
      return '';
    },
    chatTools: async (req) => {
      calls.chatTools.push(req);
      if (handlers.chatTools) return handlers.chatTools(req);
      return { content: '', tool_calls: [] };
    },
    streamChat: async (req) => {
      calls.streamChat.push(req);
      if (req.onToken) req.onToken('synth-ok');
      if (handlers.streamChat) return handlers.streamChat(req);
      return 'synth-ok';
    },
    describe: async (sources, opts) => {
      calls.describe.push({ sources, opts });
      if (handlers.describe) return handlers.describe(sources, opts);
      return 'described';
    },
    humanize: async (text, opts) => {
      calls.humanize.push({ text, opts });
      if (handlers.humanize) return handlers.humanize(text, opts);
      return `humanized:${text}`;
    },
    deepResearch: async (topic, opts) => {
      calls.deepResearch.push({ topic, opts });
      if (handlers.deepResearch) return handlers.deepResearch(topic, opts);
      return { ok: true, report: 'stub' };
    },
  };
  return { engine, calls };
}

function runChild(argv, { input, timeoutMs = 15000, env } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, argv, {
      cwd: ROOT,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: env || process.env,
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill();
      } catch {}
      resolve({ stdout, stderr, code: null, timedOut: true });
    }, timeoutMs);
    child.stdout.on('data', (c) => {
      stdout += c;
    });
    child.stderr.on('data', (c) => {
      stderr += c;
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ stdout, stderr, code, timedOut: false });
    });
    try {
      if (input != null) child.stdin.end(input);
      else child.stdin.end();
    } catch {}
  });
}

async function makePng(w = 8, h = 6, rgb = { r: 200, g: 10, b: 30 }) {
  return sharp({ create: { width: w, height: h, channels: 3, background: rgb } }).png().toBuffer();
}

async function withEnv(patch, fn) {
  const saved = {};
  for (const k of Object.keys(patch)) saved[k] = process.env[k];
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

let sharedPool = null;
function getWorkerPool() {
  if (!sharedPool) sharedPool = new JsWorkerPool({ size: 1, timeout: 8000 });
  return sharedPool;
}

let passed = 0;
let failed = 0;
const tests = [];
const test = (name, fn) => tests.push({ name, fn });


test('MCP-01 reserved namespace/key names are rejected and cannot pollute prototypes', () => {
  const store = new MemoryStore(path.join(tmpDir('mem01'), 'store.json'));
  for (const bad of ['__proto__', 'constructor', 'prototype']) {
    const r = store.set(bad, 'k', { polluted: 1 });
    assert.equal(r.ok, false, `namespace ${bad} must be rejected`);
    assert.match(r.error, /reserved namespace/);
    const rk = store.set('ns', bad, { polluted: 1 });
    assert.equal(rk.ok, false, `key ${bad} must be rejected`);
    assert.match(rk.error, /reserved key/);
    assert.equal(store.get(bad, 'k'), null);
    assert.equal(store.get('ns', bad), null);
    assert.deepEqual(store.search(bad, 'polluted'), []);
    assert.deepEqual(store.list(bad), []);
  }
  assert.equal({}.polluted, undefined);
  assert.equal(Object.prototype.polluted, undefined);
  assert.equal(Object.getPrototypeOf(store.data.namespaces), null, 'namespace map must be null-prototype');
  assert.equal(store.set('__proto__', 'x', 1).ok, false);

  // ordinary object-prototype names still work as plain namespace keys
  assert.equal(store.set('toString', 'k', 7).ok, true);
  assert.equal(store.get('toString', 'k'), 7);
  assert.equal(store.set('ns2', 'toString', 9).ok, true);
  assert.equal(store.get('ns2', 'toString'), 9);
});

test('MCP-01 poisoned store file: reserved namespaces and keys skipped on load', () => {
  const dir = tmpDir('mem01b');
  const file = path.join(dir, 'poison.json');
  const raw =
    '{"namespaces":{"__proto__":{"x":{"value":1,"ts":1}},"constructor":{"y":{"value":2,"ts":1}},' +
    '"prototype":{"z":{"value":3,"ts":1}},"ok":{"__proto__":{"value":4,"ts":1},"fine":{"value":5,"ts":1}}}}';
  fs.writeFileSync(file, raw);
  const store = new MemoryStore(file);
  assert.equal(Object.prototype.hasOwnProperty.call(store.data.namespaces, '__proto__'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(store.data.namespaces, 'constructor'), false);
  assert.equal(store.get('__proto__', 'x'), null);
  assert.equal(store.get('constructor', 'y'), null);
  assert.equal(store.get('prototype', 'z'), null);
  assert.equal(store.get('ok', '__proto__'), null);
  assert.equal(store.get('ok', 'fine'), 5);
  assert.equal({}.x, undefined);
  assert.equal(store.delete('__proto__', 'x').ok, false);
});

test('MCP-01 tool wrappers reject reserved names and dedup returns the original key', async () => {
  const ctx = newCtx('mem01c');
  const bad = await tools.deepthink_memory_set({ namespace: '__proto__', key: 'k', value: 1 }, ctx);
  assert.equal(bad.ok, false);
  const badKey = await tools.deepthink_memory_set({ namespace: 'n', key: 'constructor', value: 1 }, ctx);
  assert.equal(badKey.ok, false);
  assert.equal((await tools.deepthink_memory_get({ namespace: '__proto__', key: 'k' }, ctx)).value, null);

  const first = await tools.deepthink_memory_set({ namespace: 'd', key: 'k1', value: { same: true } }, ctx);
  assert.equal(first.ok, true);
  const dup = await tools.deepthink_memory_set({ namespace: 'd', key: 'k2', value: { same: true }, dedup: true }, ctx);
  assert.equal(dup.ok, true);
  assert.equal(dup.deduped, true);
  assert.equal(dup.existingKey, 'k1');
  assert.equal((await tools.deepthink_memory_get({ namespace: 'd', key: 'k2' }, ctx)).value, null);
});

test('MCP-28 expired entries disappear from get, list and search', async () => {
  const store = new MemoryStore(path.join(tmpDir('mem28'), 'store.json'));
  store.set('ns', 'short', 'fresh-value', { ttlMs: 5 });
  store.set('ns', 'long', 'stays', { ttlMs: 60000 });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(store.get('ns', 'short'), null);
  assert.deepEqual(store.list('ns').map((e) => e.key), ['long']);
  assert.deepEqual(store.search('ns', 'fresh-value'), []);
  assert.equal(store.search('ns', 'stays').length, 1);
});


test('MCP-05 create_dir on an existing dir records nothing and rollback leaves it intact', async () => {
  const ctx = newCtx('mcp05a');
  const dir = path.join(tmpDir('mcp05'), 'existing');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'keep.txt'), 'keep');
  const before = ctx.tx.ops.length;
  const r = await tools.deepthink_create_dir({ path: dir }, ctx);
  assert.equal(r.ok, true);
  assert.equal(r.created, false);
  assert.equal(ctx.tx.ops.length, before, 'no mkdir op recorded for an existing dir');
  await ctx.tx.rollback();
  assert.equal(fs.existsSync(dir), true);
  assert.equal(fs.readFileSync(path.join(dir, 'keep.txt'), 'utf8'), 'keep');
});

test('MCP-05 create_dir new nested dirs roll back, existing parent stays', async () => {
  const ctx = newCtx('mcp05b');
  const root = tmpDir('mcp05b');
  const parent = path.join(root, 'parent');
  fs.mkdirSync(parent);
  fs.writeFileSync(path.join(parent, 'stay.txt'), 'stay');
  const nested = path.join(parent, 'a', 'b', 'c');
  const r = await tools.deepthink_create_dir({ path: nested }, ctx);
  assert.equal(r.ok, true);
  assert.equal(r.created, true);
  assert.equal(fs.existsSync(nested), true);
  const mkdirs = ctx.tx.ops.filter((o) => o.kind === 'mkdir');
  assert.equal(mkdirs.length, 3, 'only the three newly created dirs are recorded');
  assert.equal(mkdirs.some((o) => path.resolve(o.path) === path.resolve(parent)), false);
  const rb = await ctx.tx.rollbackTo(0);
  assert.equal(rb.failed.length, 0);
  assert.equal(fs.existsSync(nested), false);
  assert.equal(fs.existsSync(path.join(parent, 'a')), false);
  assert.equal(fs.existsSync(path.join(parent, 'stay.txt')), true);
});

test('MCP-05 write_file parent dirs roll back only while empty', async () => {
  const ctx = newCtx('mcp05c');
  const root = tmpDir('mcp05c');
  const target = path.join(root, 'newdir', 'sub', 'file.txt');
  const w = await tools.deepthink_write_file({ path: target, content: 'x' }, ctx);
  assert.equal(w.ok, true);
  assert.equal(fs.existsSync(target), true);
  const kinds = ctx.tx.ops.map((o) => o.kind);
  assert.deepEqual(kinds, ['mkdir', 'mkdir', 'write']);
  await ctx.tx.rollbackTo(0);
  assert.equal(fs.existsSync(target), false);
  assert.equal(fs.existsSync(path.join(root, 'newdir')), false);

  // a dir that gained an untracked file survives rollback and stays in ops as failed
  const dir2 = path.join(root, 'dir2');
  await tools.deepthink_create_dir({ path: dir2 }, ctx);
  fs.writeFileSync(path.join(dir2, 'stray.txt'), 'stray');
  const rb = await ctx.tx.rollbackTo(0);
  assert.equal(fs.existsSync(dir2), true);
  assert.equal(rb.failed.length, 1);
  assert.equal(ctx.tx.ops.length, 1);
  assert.equal(ctx.tx.ops[0].kind, 'mkdir');
});

test('MCP-16 binary previous content is restored byte-exact on rollback', async () => {
  const ctx = newCtx('mcp16');
  const file = path.join(tmpDir('mcp16'), 'bin.dat');
  const original = Buffer.from([0, 1, 2, 0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe, 0x00, 0xc3, 0x28]);
  fs.writeFileSync(file, original);
  const w = await tools.deepthink_write_file({ path: file, content: 'text now' }, ctx);
  assert.equal(w.ok, true);
  assert.equal(fs.readFileSync(file, 'utf8'), 'text now');
  await ctx.tx.rollbackTo(0);
  const restored = fs.readFileSync(file);
  assert.equal(Buffer.compare(restored, original), 0, 'rollback must restore exact bytes');

  // writing a Buffer directly and rolling back also round-trips
  const target = path.join(TMP, 'mcp16_direct.dat');
  const buf = Buffer.from([0x00, 0xff, 0x10, 0x0a, 0x0d, 0x1a]);
  await tools.deepthink_write_file({ path: target, content: buf }, ctx);
  assert.equal(Buffer.compare(fs.readFileSync(target), buf), 0);
  await ctx.tx.rollbackTo(0);
  assert.equal(fs.existsSync(target), false);
});

test('MCP-17 rollback restores files whose previous content was an empty string', async () => {
  const ctx = newCtx('mcp17');
  const dir = tmpDir('mcp17');
  const file = path.join(dir, 'empty.txt');
  fs.writeFileSync(file, '');
  await tools.deepthink_write_file({ path: file, content: 'now filled' }, ctx);
  await ctx.tx.rollbackTo(0);
  assert.equal(fs.existsSync(file), true, 'empty file must exist again');
  assert.equal(fs.readFileSync(file, 'utf8'), '');

  // delete + rollback of an empty file recreates it
  await tools.deepthink_delete_file({ path: file }, ctx);
  assert.equal(fs.existsSync(file), false);
  await ctx.tx.rollbackTo(0);
  assert.equal(fs.existsSync(file), true);
  assert.equal(fs.readFileSync(file, 'utf8'), '');

  // copy over an empty destination restores the empty destination
  const src = path.join(dir, 'src.txt');
  fs.writeFileSync(src, 'source text');
  await tools.deepthink_copy_file({ src, dest: file }, ctx);
  assert.equal(fs.readFileSync(file, 'utf8'), 'source text');
  await ctx.tx.rollbackTo(0);
  assert.equal(fs.existsSync(file), true);
  assert.equal(fs.readFileSync(file, 'utf8'), '');

  // brand-new file has no previous content and is removed
  const fresh = path.join(dir, 'fresh.txt');
  await tools.deepthink_write_file({ path: fresh, content: 'x' }, ctx);
  await ctx.tx.rollbackTo(0);
  assert.equal(fs.existsSync(fresh), false);
});

test('MCP-10 tx mark/rollbackTo undoes only ops recorded after the mark', async () => {
  const ctx = newCtx('mcp10u');
  const dir = tmpDir('mcp10u');
  const f1 = path.join(dir, 'one.txt');
  const f2 = path.join(dir, 'two.txt');
  await tools.deepthink_write_file({ path: f1, content: 'one' }, ctx);
  const mark = ctx.tx.mark();
  assert.equal(typeof mark, 'number');
  await tools.deepthink_write_file({ path: f2, content: 'two' }, ctx);
  const res = await ctx.tx.rollbackTo(mark);
  assert.equal(res.undone.length, 1);
  assert.equal(res.failed.length, 0);
  assert.equal(fs.existsSync(f1), true);
  assert.equal(fs.existsSync(f2), false);
  assert.equal(ctx.tx.ops.length, mark, 'ops list is truncated back to the mark');
  assert.equal(ctx.tx.ops[0].path, f1);
});


test('MCP-07 deepthink_plan passes a string prompt and planner opts to generateJSON', async () => {
  const { engine, calls } = makeStub({
    generateJSON: () => ({ tasks: [{ id: 't1', description: 'do thing', agent: 'general', expected_output: 'x' }] }),
  });
  const r = await commanderTools.deepthink_plan({ request: 'do thing', model: 'planner-m' }, { engine });
  assert.equal(Array.isArray(r.tasks), true);
  assert.equal(r.tasks[0].description, 'do thing');
  assert.equal(typeof calls.generateJSON[0].prompt, 'string');
  assert.match(calls.generateJSON[0].prompt, /do thing/);
  assert.equal(calls.generateJSON[0].opts.model, 'planner-m');
  assert.equal(calls.generateJSON[0].opts.depth, 0);
  assert.equal(calls.generateJSON[0].opts.checks, 0);
  assert.equal(calls.generateJSON[0].opts.mcts, true);
});

test('MCP-07 deepthink_process forwards per-role models with two-arg generateJSON', async () => {
  const dir = tmpDir('mcp07');
  const file = path.join(dir, 'out.txt');
  let n = 0;
  const { engine, calls } = makeStub({
    generateJSON: (prompt) => {
      if (prompt.includes('planning engine')) {
        return { tasks: [{ id: 't1', description: 'make out.txt', agent: 'general', expected_output: 'file' }] };
      }
      if (prompt.includes('internal auditor')) return { passed: true, reason: 'ok' };
      if (prompt.includes('propose 2-3')) return { alternatives: [] };
      throw new Error('unexpected prompt: ' + prompt.slice(0, 40));
    },
    chatTools: () => {
      n++;
      if (n === 1) {
        return { content: '', tool_calls: [{ id: 'c1', function: { name: 'deepthink_write_file', arguments: { path: file, content: 'hi' } } }] };
      }
      return { content: '<task_complete>{"summary":"wrote it","output":"ok","success":true}</task_complete>', tool_calls: [] };
    },
  });
  const ctx = newCtx('mcp07');
  ctx.engine = engine;
  const r = await withEnv({ DEEPTHINK_DECISION_PROVIDER: 'heuristic' }, () =>
    tools.deepthink_process(
      {
        request: 'write out.txt',
        model: 'main-m',
        modelConfig: { plannerModel: 'planner-pm', verifierModel: 'verifier-vm', mctsModel: 'mcts-mm', synthesisModel: 'synth-sm' },
      },
      ctx,
    ),
  );
  assert.equal(r.taskResults[0].result.success, true);
  assert.equal(fs.readFileSync(file, 'utf8'), 'hi');
  for (const c of calls.generateJSON) assert.equal(typeof c.prompt, 'string', 'prompt must never be an object');
  const plan = calls.generateJSON.find((c) => c.prompt.includes('planning engine'));
  assert.equal(plan.opts.model, 'planner-pm');
  const verify = calls.generateJSON.find((c) => c.prompt.includes('internal auditor'));
  assert.equal(verify.opts.model, 'verifier-vm');
  assert.equal(verify.opts.depth, 1);
  assert.equal(verify.opts.checks, 1);
  assert.equal(verify.opts.mcts, false);
  assert.match(verify.prompt, /make out\.txt/);
  const alt = calls.generateJSON.find((c) => c.prompt.includes('propose 2-3'));
  assert.ok(alt, 'risky tool call should consult the risk alternatives');
  assert.equal(alt.opts.model, 'mcts-mm');
  assert.equal(alt.opts.depth, 0);
  assert.equal(calls.streamChat[0].model, 'synth-sm');
});

test('MCP-09 self-reported success:true never skips the verifier; failures retry then fail', async () => {
  const dir = tmpDir('mcp09a');
  const file = path.join(dir, 'claim.txt');
  const { engine, calls } = makeStub({
    generateJSON: (prompt) => {
      if (prompt.includes('planning engine')) {
        return { tasks: [{ id: 't1', description: 'create claim.txt', agent: 'general', expected_output: 'file exists' }] };
      }
      if (prompt.includes('internal auditor')) return { passed: false, reason: 'file missing', recommendation: 'create the file' };
      return { alternatives: [] };
    },
    chatTools: () => ({ content: '<task_complete>{"summary":"claimed","output":"y","success":true}</task_complete>', tool_calls: [] }),
  });
  const ctx = newCtx('mcp09a');
  ctx.engine = engine;
  const r = await tools.deepthink_process({ request: 'create claim.txt' }, ctx);
  const verifierCalls = calls.generateJSON.filter((c) => c.prompt.includes('internal auditor'));
  assert.equal(verifierCalls.length, 3, 'each of the three attempts must be audited');
  assert.equal(r.taskResults[0].result.success, false, 'a failed audit must not report success');
  assert.equal(fs.existsSync(file), false);
  const ev = ctx.eventLog.some((e) => String(e.data?.thought || '').includes('Verification failed'));
  assert.equal(ev, true, 'rollback/retry thought should be logged');
});

test('MCP-09 verifier throw and non-boolean passed fail closed', async () => {
  const mkCtx = (auditor) => {
    const { engine, calls } = makeStub({
      generateJSON: (prompt) => {
        if (prompt.includes('planning engine')) {
          return { tasks: [{ id: 't1', description: 'do it', agent: 'general', expected_output: 'done' }] };
        }
        if (prompt.includes('internal auditor')) return auditor();
        return { alternatives: [] };
      },
      chatTools: () => ({ content: '<task_complete>{"summary":"s","output":"o","success":true}</task_complete>', tool_calls: [] }),
    });
    const ctx = newCtx('mcp09b');
    ctx.engine = engine;
    return { ctx, calls };
  };

  const thrown = mkCtx(() => {
    throw new Error('verifier offline');
  });
  const r1 = await tools.deepthink_process({ request: 'x' }, thrown.ctx);
  assert.equal(r1.taskResults[0].result.success, false);
  assert.equal(thrown.calls.generateJSON.filter((c) => c.prompt.includes('internal auditor')).length, 3);

  const strPass = mkCtx(() => ({ passed: 'yes', reason: 'sounds good' }));
  const r2 = await tools.deepthink_process({ request: 'x' }, strPass.ctx);
  assert.equal(r2.taskResults[0].result.success, false, 'only passed === true may pass');
  assert.equal(strPass.calls.generateJSON.filter((c) => c.prompt.includes('internal auditor')).length, 3);
});

test('MCP-10 verification-failure rollback only undoes the current task ops', async () => {
  const dir = tmpDir('mcp10i');
  const file1 = path.join(dir, 'task1.txt');
  const file2 = path.join(dir, 'task2.txt');
  const perSystem = new Map();
  const { engine } = makeStub({
    generateJSON: (prompt) => {
      if (prompt.includes('planning engine')) {
        return {
          tasks: [
            { id: 't1', description: 'TASK ALPHA write file1', agent: 'general', expected_output: 'file1', depends_on: [] },
            { id: 't2', description: 'TASK BETA write file2', agent: 'general', expected_output: 'file2', depends_on: [] },
          ],
        };
      }
      if (prompt.includes('internal auditor')) {
        if (prompt.includes('TASK ALPHA')) return { passed: true, reason: 'ok' };
        return { passed: false, reason: 'missing file2', recommendation: 'retry' };
      }
      return { alternatives: [] };
    },
    chatTools: (req) => {
      const sys = req.system;
      const isAlpha = sys.includes('TASK ALPHA');
      const n = (perSystem.get(sys) || 0) + 1;
      perSystem.set(sys, n);
      if (n > 1) return { content: '<task_complete>{"summary":"done","output":"ok","success":true}</task_complete>', tool_calls: [] };
      return {
        content: '',
        tool_calls: [
          {
            id: 'c1',
            function: { name: 'deepthink_write_file', arguments: { path: isAlpha ? file1 : file2, content: isAlpha ? 'one' : 'two' } },
          },
        ],
      };
    },
  });
  const ctx = newCtx('mcp10i');
  ctx.engine = engine;
  const r = await withEnv({ DEEPTHINK_DECISION_PROVIDER: 'heuristic' }, () => tools.deepthink_process({ request: 'two tasks' }, ctx));
  assert.equal(r.taskResults[0].result.success, true);
  assert.equal(r.taskResults[1].result.success, false);
  assert.equal(fs.existsSync(file1), true, 'task 1 file must survive task 2 rollback');
  assert.equal(fs.readFileSync(file1, 'utf8'), 'one');
  assert.equal(fs.existsSync(file2), false, 'task 2 file must be rolled back');
  assert.equal(ctx.tx.ops.length, 1);
  assert.equal(path.resolve(ctx.tx.ops[0].path), path.resolve(file1));

  // explicit rollback still clears what is left
  const rb = await tools.deepthink_rollback({}, ctx);
  assert.equal(rb.ok, true);
  assert.equal(rb.undone, 1);
  assert.equal(fs.existsSync(file1), false);
});

test('MCP-02 context eviction path writes nothing to stdout', async () => {
  const ctx = newCtx('mcp02');
  const events = [];
  ctx.pushLog = (e) => events.push(e);
  let n = 0;
  const { engine } = makeStub({
    generateJSON: (prompt) => {
      if (prompt.includes('planning engine')) return { tasks: [{ id: 't1', description: 'big task', agent: 'general', expected_output: 'x' }] };
      if (prompt.includes('internal auditor')) return { passed: true, reason: 'ok' };
      return { alternatives: [] };
    },
    chatTools: () => {
      n++;
      if (n <= 9) return { content: '', tool_calls: [{ id: 'c' + n, function: { name: 'deepthink_read_file', arguments: { path: 'f' + n } } }] };
      return { content: '<task_complete>{"summary":"done","output":"ok","success":true}</task_complete>', tool_calls: [] };
    },
  });
  ctx.engine = engine;
  ctx.run = async () => ({ ok: true, content: 'q'.repeat(12000) });
  const writes = [];
  const origWrite = process.stdout.write;
  process.stdout.write = (chunk, ...rest) => {
    writes.push(String(chunk));
    return true;
  };
  let result;
  try {
    result = await tools.deepthink_process({ request: 'big' }, ctx);
  } finally {
    process.stdout.write = origWrite;
  }
  assert.equal(result.taskResults[0].result.success, true);
  assert.deepEqual(writes, [], 'no console.debug or logging may reach stdout');
  const evictions = events.filter((e) => e.channel === 'deepthink:context');
  assert.equal(evictions.length >= 1, true, 'eviction branch must have run');
  assert.equal(evictions[0].data.evicted > 0, true);
});


test('MCP-07 engine.generateJSON rejects an object prompt instead of dropping opts', async () => {
  const eng = makeEngine();
  try {
    await assert.rejects(() => eng.generateJSON({ prompt: 'x', model: 'm' }), /string prompt/);
  } finally {
    destroyEngines();
  }
});

test('MCP-23 engine.generate forwards only set knobs and extractJSON handles fences', async () => {
  const eng = makeEngine();
  const d = eng.dt('knob-model');
  const origGen = d.generate;
  const genCalls = [];
  d.generate = async (prompt, opts) => {
    genCalls.push({ prompt, opts });
    return '```json\n{"a":1,"b":[2,3]}\n```';
  };
  try {
    const parsed = await eng.generateJSON('prompt one', {
      model: 'knob-model',
      enableCode: false,
      checkStyle: 'blind',
      answerFormat: 'bracket',
      effort: 'high',
      depth: 2,
      checks: 1,
      mcts: true,
    });
    assert.deepEqual(parsed, { a: 1, b: [2, 3] });
    assert.deepEqual(genCalls[0].opts, {
      enableCode: false,
      checkStyle: 'blind',
      answerFormat: 'bracket',
      effort: 'high',
      type: 'json',
      depth: 2,
      checks: 1,
      mcts: true,
    });

    await eng.generate('prompt two', { model: 'knob-model' });
    assert.deepEqual(genCalls[1].opts, { type: 'string', depth: 1, checks: 0, mcts: false });
    assert.equal('enableCode' in genCalls[1].opts, false, 'unset knobs must not be forwarded as undefined');

    d.generate = async () => 'prose around {"c":true} and more prose';
    assert.deepEqual(await eng.generateJSON('prompt three', { model: 'knob-model' }), { c: true });

    d.generate = async () => 'no json anywhere';
    await assert.rejects(() => eng.generateJSON('prompt four', { model: 'knob-model' }), /extract JSON/);
  } finally {
    d.generate = origGen;
    destroyEngines();
  }
});

test('MCP-20 engine.describe sends the caller question and model, labels multiple images', async () => {
  const eng = makeEngine();
  const d = eng.dt('probe-vision');
  const origChat = d.callChat;
  const chatCalls = [];
  d.callChat = async (...args) => {
    chatCalls.push(args);
    return { content: 'A cat' };
  };
  try {
    const b64 = (await makePng(4, 4)).toString('base64');
    const one = await eng.describe([b64], { model: 'probe-vision', prompt: 'How many cats?' });
    assert.equal(one, '[Image 1]\nA cat');
    assert.equal(chatCalls[0][0][0].content, 'How many cats?');
    assert.equal(chatCalls[0][0][0].role, 'user');
    assert.equal(chatCalls[0][3].model, 'probe-vision');
    assert.equal(chatCalls[0][3].think, false);
    assert.equal(chatCalls[0][3].autoSystemPrompt, false);

    chatCalls.length = 0;
    const two = await eng.describe([b64, b64], { model: 'probe-vision', question: 'What color?' });
    assert.equal(two, '[Image 1]\nA cat\n\n[Image 2]\nA cat');
    assert.deepEqual(
      chatCalls.map((c) => c[0][0].content),
      ['What color?\n(Image 1 of 2)', 'What color?\n(Image 2 of 2)'],
    );

    // no question: falls back to the exhaustive describer on the pooled model instance
    chatCalls.length = 0;
    const desc = await eng.describe([`data:image/png;base64,${b64}`], { model: 'probe-vision' });
    assert.equal(desc, '[Image 1]\nA cat');
    assert.match(chatCalls[0][0][0].content, /image describer/);
    assert.equal(chatCalls[0][0][1].content, 'Image 1 of 1.');
    assert.equal(chatCalls[0][3].think, false);
    assert.equal(chatCalls[0][3].autoSystemPrompt, false);
  } finally {
    d.callChat = origChat;
    destroyEngines();
  }
});

test('MCP-20 deepthink_analyze_image passes question and model straight through', async () => {
  const { engine, calls } = makeStub();
  const withQ = await tools.deepthink_analyze_image({ base64: 'AAAA', question: 'What number is shown?', model: 'llava-9b' }, { engine });
  assert.equal(withQ.ok, true);
  assert.deepEqual(calls.describe[0].sources, ['data:image/png;base64,AAAA']);
  assert.equal(calls.describe[0].opts.prompt, 'What number is shown?');
  assert.equal(calls.describe[0].opts.model, 'llava-9b');
  const noQ = await tools.deepthink_analyze_image({ base64: 'AAAA' }, { engine });
  assert.equal(noQ.ok, true);
  assert.equal(calls.describe[1].opts.model, 'llava');
  assert.match(calls.describe[1].opts.prompt, /What do you see/);
});

test('MCP-20 deepthink_analyze_image rejects path/URL shaped input and wraps base64 as a data URI', async () => {
  const { engine, calls } = makeStub();
  const png = await makePng(13, 7);
  const b64 = png.toString('base64');
  assert.equal(b64.includes('/'), true, 'fixture base64 must contain a slash to exercise the check');
  const badInputs = [
    '/etc/x.png',
    './x.png',
    '../x.png',
    'C:\\Users\\x\\pic.png',
    'C:/Users/x/pic.png',
    'sub/dir/pic.png',
    'sub/dir/file',
    'https://example.com/x.png',
    'file:///etc/passwd',
    'data:text/html;base64,PHNjcmlwdD4=',
    'not base64 at all',
  ];
  for (const bad of badInputs) {
    const r = await tools.deepthink_analyze_image({ base64: bad }, { engine });
    assert.equal(r.ok, false, `base64 ${JSON.stringify(bad)} must be rejected`);
    assert.match(r.error, /base64|path|URL|image/i);
    assert.equal(calls.describe.length, 0, `rejected input reached describe: ${bad}`);
  }

  const ok = await tools.deepthink_analyze_image({ base64: b64, question: 'What color?', model: 'vis-m' }, { engine });
  assert.equal(ok.ok, true, ok.error);
  assert.deepEqual(calls.describe[0].sources, [`data:image/png;base64,${b64}`]);
  assert.equal(calls.describe[0].opts.prompt, 'What color?');
  assert.equal(calls.describe[0].opts.model, 'vis-m');

  const dataUri = `data:image/png;base64,${b64}`;
  const pass = await tools.deepthink_analyze_image({ base64: dataUri }, { engine });
  assert.equal(pass.ok, true, pass.error);
  assert.deepEqual(calls.describe[1].sources, [dataUri]);

  const jpgB64 = (await sharp({ create: { width: 8, height: 6, channels: 3, background: { r: 20, g: 90, b: 160 } } }).jpeg().toBuffer()).toString('base64');
  assert.equal(jpgB64.startsWith('/9j/'), true, 'jpeg base64 leading slash must not be mistaken for a path');
  const jpg = await tools.deepthink_analyze_image({ base64: jpgB64 }, { engine });
  assert.equal(jpg.ok, true, jpg.error);
  assert.deepEqual(calls.describe[2].sources, [`data:image/jpeg;base64,${jpgB64}`]);

  const nonString = await tools.deepthink_analyze_image({ base64: 12345 }, { engine });
  assert.equal(nonString.ok, false);
});

test('MCP-23 tools and schemas forward enableCode/checkStyle/answerFormat/effort', async () => {
  const reasonSchema = getInputSchema('deepthink_reason');
  const parsed = await reasonSchema.parseAsync({ prompt: 'p', enableCode: false, checkStyle: 'blind', answerFormat: 'bracket', effort: 'high' });
  assert.equal(parsed.enableCode, false);
  assert.equal(parsed.checkStyle, 'blind');
  assert.equal(parsed.answerFormat, 'bracket');
  assert.equal(parsed.effort, 'high');
  for (const name of ['deepthink_generate', 'deepthink_json']) {
    const s = getInputSchema(name);
    const shapeKeys = Object.keys(s.shape || {});
    for (const k of ['enableCode', 'checkStyle', 'answerFormat', 'effort']) assert.equal(shapeKeys.includes(k), true, `${name} schema missing ${k}`);
  }

  const { engine, calls } = makeStub({ generateJSON: () => ({ ok: true }) });
  const ctx = { engine };
  await tools.deepthink_reason({ prompt: 'p', enableCode: false, checkStyle: 'blind', answerFormat: 'bracket', effort: 'high', model: 'm', depth: 2 }, ctx);
  assert.deepEqual(calls.generate[0].opts, {
    model: 'm',
    depth: 2,
    checks: 0,
    mcts: false,
    enableCode: false,
    checkStyle: 'blind',
    answerFormat: 'bracket',
    effort: 'high',
    type: 'string',
  });
  await tools.deepthink_reason({ prompt: 'p', type: 'json', enableCode: false }, ctx);
  assert.equal(calls.generateJSON[0].opts.enableCode, false);
  assert.equal(typeof calls.generateJSON[0].prompt, 'string');

  await tools.deepthink_generate({ prompt: 'g', checkStyle: 'blind', answerFormat: 'bracket' }, ctx);
  assert.equal(calls.generate[1].opts.checkStyle, 'blind');
  assert.equal(calls.generate[1].opts.answerFormat, 'bracket');
  assert.equal(calls.generate[1].opts.depth, 1);
  assert.equal(calls.generate[1].opts.checks, 1);
  assert.equal(calls.generate[1].opts.mcts, true);

  await tools.deepthink_json({ prompt: 'j', enableCode: false, effort: 'xhigh' }, ctx);
  assert.equal(calls.generateJSON[1].opts.enableCode, false);
  assert.equal(calls.generateJSON[1].opts.effort, 'xhigh');
});

test('MCP-08 MCTS uses the two-arg generateJSON contract and grows the tree', async () => {
  const calls = [];
  const engine = {
    defaultModel: 'default-m',
    generateJSON: async (prompt, opts) => {
      calls.push({ prompt, opts });
      if (String(prompt).includes('Predict the top')) {
        return { continuations: [{ tool: 'list_dir', params: { path: '.' }, narration: 'look' }] };
      }
      return { score: 80 };
    },
    generate: async () => 'A',
  };
  const m = new MCTS(engine, { iterations: 2, cheap: false });
  const out = await m.search({
    state: { model: 'mcts-model' },
    goal: 'build a thing',
    candidates: [
      { tool: 'read_file', params: { path: 'a.txt' } },
      { tool: 'write_file', params: { path: 'b.txt', content: 'x' } },
    ],
  });
  assert.equal(calls.length, 3, 'two self-rates and one expansion');
  for (const c of calls) {
    assert.equal(typeof c.prompt, 'string');
    assert.equal(typeof c.opts, 'object');
    assert.equal(c.opts.model, 'mcts-model');
    assert.equal(c.opts.depth, 0);
    assert.equal(c.opts.checks, 0);
    assert.equal(c.opts.mcts, false);
  }
  const expand = calls.find((c) => c.prompt.includes('Predict the top'));
  assert.ok(expand, 'expansion prompt must be a plain string');
  assert.match(expand.prompt, /GOAL: build a thing/);
  assert.match(expand.prompt, /LAST ACTION:/);
  assert.equal(out.reason, 'mcts');
  assert.ok(out.tree.some((n) => n.depth === 2), 'expanded continuations must appear as children');
  assert.ok(out.tree.some((n) => n.action === 'list_dir'));
  assert.ok(out.best && ['read_file', 'write_file'].includes(out.best.tool));
});

test('MCP-08 MCTS cheap mode skips the self-rate call; failing generateJSON keeps heuristics', async () => {
  const calls = [];
  const engine = {
    defaultModel: 'dm',
    generateJSON: async (prompt, opts) => {
      calls.push({ prompt, opts });
      if (String(prompt).includes('Predict the top')) return { continuations: [] };
      throw new Error('boom');
    },
    generate: async () => 'A',
  };
  const m = new MCTS(engine, { iterations: 2, cheap: true });
  const out = await m.search({
    state: { model: 'm2' },
    goal: 'g',
    candidates: [{ tool: 'read_file', params: { path: 'a' } }, { tool: 'read_file', params: { path: 'b' } }],
  });
  assert.equal(calls.length, 1, 'only the expansion call runs when cheap is on');
  assert.equal(typeof calls[0].prompt, 'string');
  assert.equal(calls[0].opts.model, 'm2');
  assert.ok(out.best);

  const score = await m._scoreCandidate({ tool: 'read_file', params: { path: 'a' } }, { model: 'm2' }, 'g', true);
  assert.equal(typeof score, 'number');
  assert.ok(score >= 0 && score <= 1, 'LLM scoring failure falls back to finite heuristics');
});


test('MCP-11 pdf-parse v2 API and parse_document on a real PDF', async () => {
  const mod = await import('pdf-parse');
  assert.equal(typeof mod.PDFParse, 'function');
  assert.equal(typeof mod.default, 'undefined');
  const dir = tmpDir('mcp11');
  const pdfPath = path.join(dir, 'sample.pdf');
  await new Promise((resolve, reject) => {
    const doc = new PDFDocument();
    const stream = fs.createWriteStream(pdfPath);
    doc.pipe(stream);
    doc.text('Hello PDF 12345');
    doc.end();
    stream.on('finish', resolve);
    stream.on('error', reject);
  });
  const ctx = newCtx('mcp11');
  const r = await tools.deepthink_parse_document({ path: pdfPath }, ctx);
  assert.equal(r.ok, true, r.error);
  assert.equal(r.type, 'pdf');
  assert.match(r.text, /Hello PDF 12345/);
  assert.equal(Array.isArray(r.pages), true);
  assert.equal(r.pages.length >= 1, true);
  assert.equal(r.metadata.pages >= 1, true);

  const missing = await tools.deepthink_parse_document({ path: path.join(dir, 'nope.pdf') }, ctx);
  assert.equal(missing.ok, false);
  const unsupported = path.join(dir, 'file.xyz');
  fs.writeFileSync(unsupported, 'x');
  const un = await tools.deepthink_parse_document({ path: unsupported }, ctx);
  assert.equal(un.ok, false);
  assert.match(un.error, /Unsupported/);
});


test('MCP-04 mdToHtml renders headings, lists, tables and advances past orphan pipe lines', async () => {
  const dir = tmpDir('mcp04');
  const body = [
    '# Title',
    '',
    'para **bold** *it* `code`',
    '',
    '- a',
    '- b',
    '',
    '1. one',
    '2. two',
    '',
    '| k | v |',
    '|---|---|',
    '| 1 | 2 |',
    '',
    '| orphan pipe |',
    '',
    'after',
  ].join('\n');
  const r = await getRegistry().get('html-report').run({ outDir: dir, filename: 'md.html', sections: [{ heading: 'H', body }] }, {});
  assert.equal(r.ok, true);
  const html = fs.readFileSync(r.path, 'utf8');
  for (const piece of [
    '<h1>Title</h1>',
    '<p>para <strong>bold</strong> <em>it</em> <code>code</code></p>',
    '<ul><li>a</li><li>b</li></ul>',
    '<ol><li>one</li><li>two</li></ol>',
    '<table><thead><tr><th style="">k</th><th style="">v</th></tr></thead><tbody><tr><td style="">1</td><td style="">2</td></tr></tbody></table>',
    '<p>| orphan pipe |</p>',
    '<p>after</p>',
  ]) {
    assert.equal(html.includes(piece), true, `missing ${piece}`);
  }
});

test('MCP-04 mdToHtml terminates on a pipe-leading line without a separator row', async () => {
  const dir = tmpDir('mcp04b');
  const script = `
import { getRegistry } from './src/mcp-server/skills.js';
const body = '| a | b |\\n| not a separator |\\ntail text';
const r = await getRegistry().get('html-report').run({ outDir: ${JSON.stringify(dir)}, filename: 'spin.html', sections: [{ heading: 'Spin', body }] }, {});
process.stdout.write(JSON.stringify({ ok: r.ok, path: r.path }));
`;
  const res = await runChild(['--input-type=module', '-e', script], { timeoutMs: 12000 });
  assert.equal(res.timedOut, false, 'mdToHtml hung on a malformed table line');
  assert.equal(res.code, 0);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.ok, true);
  const html = fs.readFileSync(parsed.path, 'utf8');
  assert.match(html, /not a separator/);
});


test('MCP-13 html-report sanitizes model HTML bodies instead of escaping them', async () => {
  const dir = tmpDir('mcp13');
  const sections = [
    {
      heading: '<H1 & "q">',
      format: 'html',
      body: '<p>Hello <b>world</b></p><script>alert(1)</script><a href="https://ok.example/x">link</a>',
    },
    { heading: 'Auto', body: '<p>auto html</p><img src=x onerror=alert(1)>' },
    { heading: 'Md', body: 'plain **markdown** body' },
  ];
  const r = await getRegistry().get('html-report').run({ outDir: dir, filename: 'rep.html', title: '<b>T</b>', sections }, {});
  assert.equal(r.ok, true);
  const html = fs.readFileSync(r.path, 'utf8');
  assert.equal(html.includes('<p>Hello <b>world</b></p>'), true, 'allowed markup is preserved');
  assert.equal(html.includes('<a href="https://ok.example/x">link</a>'), true);
  assert.equal(html.includes('<script'), false);
  assert.equal(html.includes('alert(1)'), false);
  assert.equal(html.includes('<h2>&lt;H1 &amp; &quot;q&quot;&gt;</h2>'), true);
  assert.equal(html.includes('<title>&lt;b&gt;T&lt;/b&gt;</title>'), true);
  assert.equal(html.includes('<p>auto html</p>'), true, 'HTML_BODY_RX auto-detects html bodies');
  assert.equal(html.includes('onerror'), false);
  assert.equal(html.includes('<img'), false);
  assert.equal(html.includes('<strong>markdown</strong>'), true, 'markdown bodies still render');
});

test('MCP-13 sanitizeHtml tokenizer drops 30+ XSS vectors and keeps safe links', async () => {
  const dir = tmpDir('mcp13b');
  const payloads = [
    ['<script>alert(1)</script>', 'drop'],
    ['<img src=x onerror=alert(1)>', 'drop'],
    ['<svg/onload=alert(1)>', 'drop'],
    ['<svg onload="alert(1)"></svg>', 'drop'],
    ['<img/src=x onerror=alert(1)>', 'drop'],
    ['<a href="javascript:alert(1)">x</a>', 'strip-href'],
    ['<a href="JaVaScRiPt:alert(1)">x</a>', 'strip-href'],
    ['<a href="java&#x73;cript:alert(1)">x</a>', 'strip-href'],
    ['<a href="&#106;&#97;&#118;&#97;&#115;&#99;&#114;&#105;&#112;&#116;&#58;alert(1)">x</a>', 'strip-href'],
    ['<a href="java\tscript:alert(1)">x</a>', 'strip-href'],
    ['<a href=" java\nscript:alert(1)">x</a>', 'strip-href'],
    ['<a href="data:text/html;base64,PHNjcmlwdD4=">x</a>', 'strip-href'],
    ['<a href="vbscript:msgbox(1)">x</a>', 'strip-href'],
    ['<a href="file:///etc/passwd">x</a>', 'strip-href'],
    ['<iframe src="https://evil.com"></iframe>', 'drop'],
    ['<object data="x"></object>', 'drop'],
    ['<embed src=x>', 'drop'],
    ['<math><mtext><script>alert(1)</script></mtext></math>', 'drop'],
    ['<noscript><p title="</noscript><img src=x onerror=alert(1)>">', 'no-tag'],
    ['<form><button formaction="javascript:alert(1)">X</button></form>', 'drop'],
    ['<textarea><img src=x onerror=alert(1)></textarea>', 'drop'],
    ['<a href="#" onclick="alert(1)">x</a>', 'keep-href-other'],
    ['<div style="background:url(javascript:alert(1))">x</div>', 'strip-attrs'],
    ['<a href="mailto:a@b.com">m</a>', 'keep-href-other'],
    ['<a href="https://example.com/x?a=1&b=2">e</a>', 'keep-href-other'],
    ['<a href="/docs/page">d</a>', 'keep-href-other'],
    ['<a href="#frag">f</a>', 'keep-href-other'],
    ['<p title="x" onclick="y">keep</p>', 'strip-attrs'],
    ['<unknown>kept</unknown>', 'text'],
    ['<p><b>bold</p></b>', 'strip-attrs'],
    ['<!-- comment --><p>ok</p>', 'strip-attrs'],
    ['<a href=javascript:alert(1)>x</a>', 'strip-href'],
    ['<A HREF="HTTPS://Example.com">x</A>', 'keep-href-other'],
    ['<style>body{background:url(javascript:alert(1))}</style>', 'drop'],
    ['<a href="https://x" href="javascript:alert(1)">dup</a>', 'keep-href-other'],
    ['<th colspan="2" onclick="x">h</th>', 'strip-attrs'],
    ['<table><tr><td colspan="x" rowspan="2">c</td></tr></table>', 'strip-attrs'],
    ['<script>bad()', 'drop'],
    ['<p>a &lt;script&gt; b</p>', 'strip-attrs'],
    ['<a href="java&#9;script:alert(1)">x</a>', 'strip-href'],
  ];
  const sections = payloads.map(([body], i) => ({ heading: 'H' + i, body, format: 'html' }));
  const r = await getRegistry().get('html-report').run({ outDir: dir, filename: 'xss.html', sections }, {});
  assert.equal(r.ok, true);
  assert.equal(sections.length >= 30, true);
  const html = fs.readFileSync(r.path, 'utf8');
  const bodies = html
    .split('<section>')
    .slice(1)
    .map((s) => s.slice(s.indexOf('</h2>') + 5, s.lastIndexOf('</section>')));
  assert.equal(bodies.length, payloads.length);

  for (let i = 0; i < payloads.length; i++) {
    const body = bodies[i];
    assert.equal(/<(?:script|iframe|object|embed|svg|style|math|form|textarea|button|img)\b/i.test(body), false, `live tag survived payload ${i}: ${body}`);
    assert.equal(/\son(?:error|load|click|focus)\s*=/i.test(body), false, `event handler survived payload ${i}: ${body}`);
    assert.equal(/href\s*=\s*["']?\s*(?:javascript|data|vbscript|file):/i.test(body), false, `dangerous href survived payload ${i}: ${body}`);
    assert.equal(/\sstyle\s*=/i.test(body), false, `style attr survived payload ${i}: ${body}`);
    assert.equal(/formaction/i.test(body), false, `formaction survived payload ${i}: ${body}`);
  }

  const expectExact = {
    0: '', 1: '', 2: '', 3: '', 4: '', 14: '', 15: '', 16: '', 17: '', 19: '', 20: '', 33: '', 37: '',
    5: '<a>x</a>', 6: '<a>x</a>', 7: '<a>x</a>', 8: '<a>x</a>', 9: '<a>x</a>', 10: '<a>x</a>',
    11: '<a>x</a>', 12: '<a>x</a>', 13: '<a>x</a>', 31: '<a>x</a>', 39: '<a>x</a>',
    21: '<a href="#">x</a>',
    22: '<div>x</div>',
    23: '<a href="mailto:a@b.com">m</a>',
    24: '<a href="https://example.com/x?a=1&amp;b=2">e</a>',
    25: '<a href="/docs/page">d</a>',
    26: '<a href="#frag">f</a>',
    27: '<p>keep</p>',
    28: 'kept',
    29: '<p><b>bold</p></b>',
    30: '<p>ok</p>',
    32: '<a href="HTTPS://Example.com">x</a>',
    34: '<a href="https://x">dup</a>',
    35: '<th colspan="2">h</th>',
    36: '<table><tr><td rowspan="2">c</td></tr></table>',
    38: '<p>a &lt;script&gt; b</p>',
  };
  for (const [idx, want] of Object.entries(expectExact)) {
    assert.equal(bodies[Number(idx)], want, `payload ${idx} (${payloads[Number(idx)][0]})`);
  }
  assert.equal(bodies[18].includes('<'), false, 'noscript tail must not contain a live tag');
  assert.equal(bodies[18].includes('onerror'), false);
});

test('MCP-14 resolveOut rejects filename traversal and keeps valid names inside outDir', async () => {
  const ctx = newCtx('mcp14');
  const dir = tmpDir('mcp14');
  const base = { name: 'markdown', sections: [{ heading: 'H', body: 'b' }], outDir: dir };
  const absolute = path.join(dir, 'abs.md');
  const badNames = ['../escape.md', '..\\escape.md', absolute, '.', '..', 'evil\0.md', 'sub/evil.md'];
  for (const filename of badNames) {
    const r = await tools.deepthink_run_skill({ ...base, filename }, ctx);
    assert.equal(r.ok, false, `filename ${JSON.stringify(filename)} must be rejected`);
    assert.match(r.error, /plain file name|escapes/);
  }
  assert.equal(fs.existsSync(path.join(path.dirname(dir), 'escape.md')), false);
  const ok = await tools.deepthink_run_skill({ ...base, filename: 'good.md' }, ctx);
  assert.equal(ok.ok, true, ok.error);
  assert.equal(path.resolve(ok.path), path.resolve(dir, 'good.md'));
  assert.equal(fs.existsSync(ok.path), true);
  assert.match(fs.readFileSync(ok.path, 'utf8'), /## H/);
});

test('MCP-14 JsonSpecSkill outFile traversal rejected, valid outFile writes items', async () => {
  const dir = tmpDir('mcp14b');
  const { engine, calls } = makeStub({ generateJSON: () => ({ items: [{ name: 'alpha' }, { name: 'beta' }] }) });
  const ctx = { engine };
  for (const outFile of ['../evil.json', 'sub/evil.json', '..\\evil.json', path.join(dir, 'abs.json')]) {
    const r = await tools.deepthink_run_skill({ name: 'json-spec', goal: 'names', outDir: dir, outFile }, ctx);
    assert.equal(r.ok, false, `outFile ${JSON.stringify(outFile)} must be rejected`);
    assert.match(r.error, /plain file name|escapes/);
  }
  const ok = await tools.deepthink_run_skill({ name: 'json-spec', goal: 'names', outDir: dir, outFile: 'out.json' }, ctx);
  assert.equal(ok.ok, true, ok.error);
  assert.equal(ok.count, 2);
  assert.equal(path.resolve(ok.path), path.resolve(dir, 'out.json'));
  assert.deepEqual(JSON.parse(fs.readFileSync(ok.path, 'utf8')), [{ name: 'alpha' }, { name: 'beta' }]);
  assert.equal(typeof calls.generateJSON[0].prompt, 'string');
  assert.match(calls.generateJSON[0].prompt, /Goal: names/);
});

test('MCP-12 ExcelSkill keeps column header, format, formula and style fields', async () => {
  const dir = tmpDir('mcp12');
  const r = await getRegistry().get('excel').run(
    {
      outDir: dir,
      filename: 'book.xlsx',
      title: 'T',
      sheets: [
        {
          name: 'Data',
          columns: [
            { key: 'n', header: 'Count', width: 14, format: '#,##0.00', formula: 'A{row}*2', style: 'accent', total: 'sum' },
            { key: 'm', header: 'Label', style: 'body' },
          ],
          rows: [
            { n: 1, m: 'a' },
            { n: 2, m: 'b' },
          ],
          totalRow: true,
        },
      ],
    },
    {},
  );
  assert.equal(r.ok, true, r.error);
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(r.path);
  const ws = wb.getWorksheet('Data');
  assert.equal(ws.getCell('A1').value, 'Count');
  assert.equal(ws.getCell('B1').value, 'Label');
  assert.equal(ws.getCell('A2').numFmt, '#,##0.00');
  assert.deepEqual(ws.getCell('A2').value, { formula: 'A2*2' });
  assert.deepEqual(ws.getCell('A3').value, { formula: 'A3*2' });
  assert.equal(ws.getCell('A2').font.bold, true);
  assert.equal(ws.getCell('A2').font.color.argb, 'FF1F4E78');
  assert.equal(ws.getCell('B2').alignment.vertical, 'middle');
  assert.deepEqual(ws.getCell('A4').value, { formula: '=SUM(A2:A3)' });
  assert.equal(ws.getCell('B4').value, 'Total');
});

test('MCP-18 run_skill accepts top-level params for csv, markdown and html-report', async () => {
  const ctx = newCtx('mcp18a');
  const dir = tmpDir('mcp18a');
  const csv = await tools.deepthink_run_skill({ name: 'csv', rows: [{ a: 1, b: 2 }, { a: 3, b: 4 }], outDir: dir, filename: 't.csv' }, ctx);
  assert.equal(csv.ok, true, csv.error);
  assert.equal(fs.existsSync(csv.path), true);
  assert.match(fs.readFileSync(csv.path, 'utf8'), /"a","b"[\s\S]*"1","2"/);

  const md = await tools.deepthink_run_skill({ name: 'markdown', sections: [{ heading: 'Intro', body: 'hello' }], outDir: dir, filename: 't.md' }, ctx);
  assert.equal(md.ok, true, md.error);
  assert.match(fs.readFileSync(md.path, 'utf8'), /## Intro/);

  const html = await tools.deepthink_run_skill({ name: 'html-report', sections: [{ heading: 'Intro', body: '<p>hi</p>', format: 'html' }], outDir: dir, filename: 't.html' }, ctx);
  assert.equal(html.ok, true, html.error);
  assert.match(fs.readFileSync(html.path, 'utf8'), /<p>hi<\/p>/);
});

test('MCP-18 run_skill accepts top-level params for json-spec and excel', async () => {
  const dir = tmpDir('mcp18b');
  const { engine } = makeStub({ generateJSON: () => ({ items: [{ x: 1 }, { x: 2 }] }) });
  const ctx = { engine };
  const js = await tools.deepthink_run_skill(
    { name: 'json-spec', goal: 'numbers', schema: [{ key: 'x', type: 'number', hint: 'n' }], count: 2, outDir: dir, outFile: 'spec.json' },
    ctx,
  );
  assert.equal(js.ok, true, js.error);
  assert.equal(js.count, 2);
  assert.equal(fs.existsSync(js.path), true);

  const xl = await tools.deepthink_run_skill(
    { name: 'excel', outDir: dir, filename: 's.xlsx', sheets: [{ name: 'S', columns: [{ key: 'a', header: 'A' }], rows: [{ a: 1 }] }] },
    ctx,
  );
  assert.equal(xl.ok, true, xl.error);
  assert.equal(fs.existsSync(xl.path), true);
});

test('MCP-18 run_skill schema is permissive and normalizeToolArgs merges _rest', async () => {
  const schema = getInputSchema('deepthink_run_skill');
  const top = await schema.parseAsync({ name: 'csv', rows: [{ a: 1 }], outDir: 'x' });
  assert.deepEqual(top, { name: 'csv', rows: [{ a: 1 }], outDir: 'x' }, 'zod must not strip skill params');
  const nested = await schema.parseAsync({ name: 'csv', _rest: { rows: [1] } });
  assert.deepEqual(nested._rest, { rows: [1] });

  assert.deepEqual(normalizeToolArgs('deepthink_run_skill', { name: 'csv', _rest: { rows: [1], outDir: 'a' }, outDir: 'b' }), {
    rows: [1],
    outDir: 'b',
    name: 'csv',
  });
  assert.deepEqual(normalizeToolArgs('deepthink_run_skill', { name: 'csv', rows: [2] }), { name: 'csv', rows: [2] });
  assert.deepEqual(normalizeToolArgs('deepthink_process', { request: 'x', history: ['hi', { role: 'assistant', content: 'yo' }] }), {
    request: 'x',
    history: [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'yo' },
    ],
  });
});


test('MCP-15 git runs via argv: safe command works, shell metachar cannot execute', async () => {
  const ctx = newCtx('mcp15a');
  const dir = tmpDir('mcp15a');
  const ok = await tools.deepthink_git({ command: '--version' }, ctx);
  assert.equal(ok.ok, true, ok.error);
  assert.match(ok.stdout, /^git version/);

  const marker = path.join(dir, 'pwned.txt');
  const bad = await tools.deepthink_git({ command: `definitely-not-a-git-subcommand & echo PWNED > "${marker}"`, cwd: dir }, ctx);
  assert.equal(bad.ok, false, 'unknown subcommand must fail');
  assert.equal(fs.existsSync(marker), false, 'metacharacters must stay literal argv entries');
  const empty = await tools.deepthink_git({ command: '   ' }, ctx);
  assert.equal(empty.ok, false);
});

test('MCP-15 numeric and string data args are validated before spawning anything', async () => {
  const ctx = newCtx('mcp15b');
  for (const pid of ['1 & echo pwn', 'abc', '-5', 0]) {
    const r = await tools.deepthink_kill_process({ pid }, ctx);
    assert.equal(r.ok, false, `pid ${JSON.stringify(pid)} must be rejected`);
  }
  const nameBad = await tools.deepthink_kill_process({ name: 42 }, ctx);
  assert.equal(nameBad.ok, false);
  const noArgs = await tools.deepthink_kill_process({}, ctx);
  assert.equal(noArgs.ok, false);
  const mouse1 = await tools.deepthink_mouse_move({ x: '1; calc', y: 2 }, ctx);
  assert.equal(mouse1.ok, false);
  assert.match(mouse1.error, /must be numbers/);
  const mouse2 = await tools.deepthink_mouse_click({ x: 'abc', y: 2 }, ctx);
  assert.equal(mouse2.ok, false);
  const mouse3 = await tools.deepthink_mouse_click({ x: 2, y: {} }, ctx);
  assert.equal(mouse3.ok, false);
});

test('MCP-15 mouse_move/mouse_click reject null, empty, boolean and array coordinates', async () => {
  const ctx = newCtx('mcp15d');
  const badCoords = [null, undefined, '', '   ', true, false, [], [5], {}];
  for (const v of badCoords) {
    const mv = await tools.deepthink_mouse_move({ x: v, y: 10 }, ctx);
    assert.equal(mv.ok, false, `mouse_move x=${JSON.stringify(v)} must be rejected`);
    assert.match(mv.error, /must be numbers/);
    const mvY = await tools.deepthink_mouse_move({ x: 10, y: v }, ctx);
    assert.equal(mvY.ok, false, `mouse_move y=${JSON.stringify(v)} must be rejected`);
    assert.match(mvY.error, /must be numbers/);
    const mc = await tools.deepthink_mouse_click({ x: 10, y: v }, ctx);
    assert.equal(mc.ok, false, `mouse_click y=${JSON.stringify(v)} must be rejected`);
    assert.match(mc.error, /must be numbers/);
    const mcX = await tools.deepthink_mouse_click({ x: v, y: 10 }, ctx);
    assert.equal(mcX.ok, false, `mouse_click x=${JSON.stringify(v)} must be rejected`);
    assert.match(mcX.error, /must be numbers/);
  }
});

test('MCP-15 node_run and python_run pass paths as argv entries, metachar names stay literal', async () => {
  const ctx = newCtx('mcp15c');
  const dir = path.join(tmpDir('mcp15c'), 'sp ace & $(touch pwned) dir');
  fs.mkdirSync(dir, { recursive: true });
  const jsFile = path.join(dir, 'hello.js');
  fs.writeFileSync(jsFile, 'console.log("node-ran-" + (2 + 3));\n');
  const nr = await tools.deepthink_node_run({ file: jsFile }, ctx);
  assert.equal(nr.ok, true, nr.error);
  assert.equal(nr.stdout, 'node-ran-5');
  assert.equal(fs.existsSync(path.join(dir, 'pwned')), false);

  const pr = await tools.deepthink_python_run({ code: 'print("py-" + str(6*7))' }, ctx);
  assert.equal(pr.ok, true, pr.error);
  assert.equal(pr.stdout, 'py-42');
});

test('runner SSRF guard blocks loopback, link-local and non-http schemes', async () => {
  const ctx = newCtx('ssrf');
  const a = await tools.deepthink_web_fetch({ url: 'http://127.0.0.1:9/' }, ctx);
  assert.equal(a.ok, false);
  assert.match(a.error, /blocked|private/i);
  const b = await tools.deepthink_web_fetch({ url: 'file:///etc/passwd' }, ctx);
  assert.equal(b.ok, false);
  assert.match(b.error, /blocked protocol/);
  const c = await tools.deepthink_http_request({ url: 'http://169.254.169.254/latest/meta-data' }, ctx);
  assert.equal(c.ok, false);
  assert.match(c.error, /blocked|private/i);
  const d = await tools.deepthink_http_request({ url: 'http://[::ffff:127.0.0.1]/' }, ctx);
  assert.equal(d.ok, false);
  assert.match(d.error, /blocked|private|Invalid/i);
  const e = await tools.deepthink_web_fetch({ url: 'not a url' }, ctx);
  assert.equal(e.ok, false);
  assert.match(e.error, /Invalid URL/);
});

test('MCP-43 find_files escapes glob metacharacters instead of pasting into RegExp', async () => {
  const dir = tmpDir('glob');
  const files = ['a.js', 'aXjs', 'b.jsx', 'c.txt', '[x].js', 'sub/d.js'];
  for (const f of files) {
    const full = path.join(dir, f);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, 'x');
  }
  const ctx = newCtx('glob');
  const js = await tools.deepthink_find_files({ root: dir, namePattern: '*.js' }, ctx);
  const names = js.files.map((f) => f.path).sort();
  assert.deepEqual(names, ['[x].js', 'a.js', 'sub/d.js']);
  assert.equal(names.includes('aXjs'), false, 'the dot in *.js must be literal');
  assert.equal(names.includes('b.jsx'), false);
  const lit = await tools.deepthink_find_files({ root: dir, namePattern: '[x].js' }, ctx);
  assert.deepEqual(lit.files.map((f) => f.path), ['[x].js']);
  const deep = await tools.deepthink_find_files({ root: dir, namePattern: '**.js' }, ctx);
  assert.equal(deep.files.some((f) => f.path === 'sub/d.js'), true);
});


test('MCP-19 deep_research schema and handler forward ticker/companyName/outputFormat/humanize/maxQueries', async () => {
  const schema = getInputSchema('deep_research');
  const parsed = await schema.parseAsync({
    topic: 'nvda earnings',
    mode: 'stock',
    ticker: 'NVDA',
    companyName: 'NVIDIA',
    outputFormat: 'json',
    humanize: true,
    maxQueries: 4,
  });
  assert.equal(parsed.maxQueries, 4);
  assert.equal(parsed.humanize, true);
  assert.equal(parsed.outputFormat, 'json');
  assert.equal(parsed.ticker, 'NVDA');
  assert.equal(parsed.companyName, 'NVIDIA');
  await assert.rejects(() => schema.parseAsync({ topic: 'x', mode: 'stock' }), /requires ticker/);

  const { engine, calls } = makeStub({ deepResearch: () => ({ ok: true, report: 'r' }) });
  const r = await tools.deep_research(
    { topic: 'nvda', mode: 'stock', ticker: 'NVDA', companyName: 'NVIDIA', outputFormat: 'json', humanize: true, maxQueries: 4, model: 'm' },
    { engine },
  );
  assert.equal(r.ok, true);
  assert.equal(calls.deepResearch[0].topic, 'nvda');
  const opts = calls.deepResearch[0].opts;
  assert.equal(opts.model, 'm');
  assert.equal(opts.maxQueries, 4);
  assert.equal(opts.mode, 'stock');
  assert.equal(opts.ticker, 'NVDA');
  assert.equal(opts.companyName, 'NVIDIA');
  assert.equal(opts.outputFormat, 'json');
  assert.equal(opts.humanize, true);

  // no deepResearch call when stock mode lacks a ticker
  let called = 0;
  const missing = await tools.deep_research({ topic: 'x', mode: 'stock' }, { engine: { deepResearch: async () => (called++, {}) } });
  assert.equal(missing.ok, false);
  assert.match(missing.error, /requires ticker/);
  assert.equal(called, 0);

  const nullRes = await tools.deep_research({ topic: 'x' }, { engine: { deepResearch: async () => null } });
  assert.equal(nullRes.ok, false);
  assert.match(nullRes.error, /no result/);
});

test('MCP-39 humanize intensity maps onto maxIterations and detectorThreshold', async () => {
  const { engine, calls } = makeStub();
  await tools.deepthink_humanize_text({ text: 'hello', intensity: 1 }, { engine });
  assert.equal(calls.humanize[0].opts.maxIterations, 12);
  assert.equal(calls.humanize[0].opts.detectorThreshold, 0);
  await tools.deepthink_humanize_text({ text: 'hello', intensity: 0 }, { engine });
  assert.equal(calls.humanize[1].opts.maxIterations, 2);
  assert.equal(calls.humanize[1].opts.detectorThreshold, 10);
  await tools.deepthink_humanize_text({ text: 'hello', intensity: 1, maxIterations: 3 }, { engine });
  assert.equal(calls.humanize[2].opts.maxIterations, 3);
  assert.equal(calls.humanize[2].opts.detectorThreshold, 0);
});

test('MCP-35 shape() truncates large results into valid JSON and marks errors', () => {
  const err = shape({ ok: false, error: 'bad' });
  assert.equal(err.isError, true);
  assert.deepEqual(JSON.parse(err.content[0].text), { ok: false, error: 'bad' });

  const big = shape({ data: 'y'.repeat(50000), n: 3 });
  assert.equal(big.content[0].text.length <= 20000, true, 'json body fits the limit');
  const parsed = JSON.parse(big.content[0].text);
  assert.equal(parsed.truncated, true);
  assert.equal(parsed.n, 3);
  assert.equal(parsed.data.endsWith('...[truncated]'), true);

  const bigStr = shape('z'.repeat(30000));
  assert.equal(bigStr.content[0].text.endsWith('...[truncated]'), true);
  assert.equal(bigStr.content[0].text.length <= 20000 + 32, true);

  const circular = { a: 1 };
  circular.self = circular;
  const circ = shape(circular);
  assert.deepEqual(JSON.parse(circ.content[0].text), { truncated: true, error: 'result is not JSON-serializable' });
  assert.equal(shape(undefined).content[0].text, 'null');
});

test('MCP-34 server VERSION matches package.json', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(VERSION, pkg.version);
});


test('MCP-21 ImageUtils treats base64 containing "/" as base64, not a file path', async () => {
  const png = await makePng(13, 7);
  const b64 = png.toString('base64');
  assert.equal(b64.includes('/'), true, 'fixture PNG base64 must contain a slash to exercise the bug');
  assert.equal(ImageUtils.normalize(b64).type, 'base64');
  const resolved = await ImageUtils.resolve(b64);
  assert.equal(resolved.source, 'base64');
  assert.equal(resolved.bytes, png.length);
  assert.equal(resolved.mimeType, 'image/png');
  assert.equal(resolved.width, 13);
  assert.equal(resolved.height, 7);

  const dir = tmpDir('mcp21');
  const file = path.join(dir, 'pic.png');
  fs.writeFileSync(file, png);
  assert.equal(ImageUtils.normalize(file).type, 'file');
  const rf = await ImageUtils.resolve(file);
  assert.equal(rf.source, `file:${file}`);
  assert.equal(rf.bytes, png.length);

  // existing wins over the base64 shape check
  const weird = path.join(dir, 'abcdabcdabcdabcd');
  fs.writeFileSync(weird, png);
  assert.equal(ImageUtils.normalize(weird).type, 'file');

  const dataUri = `data:image/png;base64,${b64}`;
  const norm = ImageUtils.normalize(dataUri);
  assert.equal(norm.type, 'base64');
  assert.equal(norm.mime, 'image/png');
  const rd = await ImageUtils.resolve(dataUri);
  assert.equal(rd.mimeType, 'image/png');
  assert.equal(rd.bytes, png.length);

  const missing = path.join(dir, 'missing', 'nope.png');
  assert.equal(ImageUtils.normalize(missing).type, 'file');
  await assert.rejects(() => ImageUtils.resolve(missing), /ENOENT/);
});

test('MCP-22 invalid revision and broken next draft keep the last validated svg/png pair', async () => {
  const dir = tmpDir('mcp22');
  const src = path.join(dir, 'ref.png');
  fs.writeFileSync(src, await makePng(20, 10));
  const GOOD = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 10" width="20" height="10"><rect width="20" height="10" fill="#cc2233"/></svg>';
  const FENCED = 'some thought\n<think>inner <svg>junk</svg></think>\n```svg\n' + GOOD + '\n```\n';
  const events = [];
  let draftN = 0;
  const engine = {
    defaultModel: 'dm',
    chatVision: async (req) => {
      if (req.prompt.includes('create a clean SVG')) return { ok: true, content: [FENCED, 'broken <svg'][draftN++] ?? 'not svg' };
      if (req.prompt.includes('vision critic')) return { ok: true, content: 'score: 10\ncritique: needs work\nfixes:\n- change color' };
      if (req.prompt.includes('Revise the following SVG')) return { ok: true, content: 'this revision is not valid svg' };
      return { ok: true, content: '' };
    },
  };
  const r = await visionTools.deepthink_design_svg(
    { source: src, goal: 'copy it', iterations: 2, model: 'vis-m', threshold: 90 },
    { engine, pushLog: (e) => events.push(e) },
  );
  assert.equal(r.ok, true);
  assert.equal(r.svg, GOOD, 'must return the validated draft, not the unvalidated revision or broken draft');
  assert.equal(r.svg.includes('```'), false);
  assert.equal(r.svg.includes('think'), false);
  assert.equal(typeof r.pngBase64, 'string');
  assert.equal(r.pngBase64.length > 0, true);
  assert.equal(r.finalScore, 10);
  assert.equal(r.iterations, 1);
  const stages = events.map((e) => e.data && e.data.stage);
  assert.equal(stages.includes('revise-render-failed'), true, 'failed revision render must be reported');
  assert.equal(stages.includes('render-failed'), true);
});

test('MCP-22 valid revision replaces the pair; all-invalid drafts fail cleanly', async () => {
  const dir = tmpDir('mcp22b');
  const src = path.join(dir, 'ref.png');
  fs.writeFileSync(src, await makePng(20, 10));
  const GOOD = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 10" width="20" height="10"><rect width="20" height="10" fill="#cc2233"/></svg>';
  const REVISED = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 10" width="20" height="10"><circle cx="10" cy="5" r="4" fill="#2233cc"/></svg>';
  let draftN = 0;
  const engine = {
    defaultModel: 'dm',
    chatVision: async (req) => {
      if (req.prompt.includes('create a clean SVG')) return { ok: true, content: draftN++ === 0 ? GOOD : 'not svg at all' };
      if (req.prompt.includes('vision critic')) return { ok: true, content: 'score: 30\ncritique: off\nfixes:\n- circle' };
      if (req.prompt.includes('Revise the following SVG')) return { ok: true, content: REVISED };
      return { ok: true, content: '' };
    },
  };
  const r = await visionTools.deepthink_design_svg({ source: src, goal: 'g', iterations: 2, model: 'vis-m', threshold: 90 }, { engine, pushLog: () => {} });
  assert.equal(r.ok, true);
  assert.equal(r.svg, REVISED);
  assert.equal(r.finalScore, 30);

  const allBad = {
    defaultModel: 'dm',
    chatVision: async () => ({ ok: true, content: 'not svg at all' }),
  };
  const bad = await visionTools.deepthink_design_svg({ source: src, goal: 'g', iterations: 2, model: 'vis-m' }, { engine: allBad, pushLog: () => {} });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /svg/i);
});

test('MCP-25 design_svg picks DEEPTHINK_VISION_MODEL, then a vision-capable model, then default', async () => {
  const dir = tmpDir('mcp25');
  const src = path.join(dir, 'ref.png');
  fs.writeFileSync(src, await makePng(20, 10));
  const GOOD = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 10" width="20" height="10"><rect width="20" height="10" fill="#cc2233"/></svg>';
  const mk = (models) => {
    const calls = [];
    const engine = {
      defaultModel: 'default-model',
      looksVisionCapable: (n) => /vl|vision|llava/i.test(String(n)),
      listModels: async () => {
        calls.push({ kind: 'list' });
        return { ok: true, models };
      },
      chatVision: async (req) => {
        calls.push({ kind: 'chat', model: req.model });
        return { ok: true, content: GOOD };
      },
    };
    return { engine, calls };
  };

  await withEnv({ DEEPTHINK_VISION_MODEL: 'env-vision-model' }, async () => {
    const { engine, calls } = mk([{ name: 'qwen-vl-max' }]);
    const r = await visionTools.deepthink_design_svg({ source: src, goal: 'g', iterations: 1 }, { engine, pushLog: () => {} });
    assert.equal(r.model, 'env-vision-model');
    assert.equal(calls.some((c) => c.kind === 'list'), false, 'env override skips model discovery');
    assert.equal(calls.find((c) => c.kind === 'chat').model, 'env-vision-model');
  });

  const withList = mk([{ name: 'plain-model' }, { name: 'qwen-vl-max' }]);
  const r2 = await visionTools.deepthink_design_svg({ source: src, goal: 'g', iterations: 1 }, { engine: withList.engine, pushLog: () => {} });
  assert.equal(r2.model, 'qwen-vl-max');
  assert.equal(withList.calls.some((c) => c.kind === 'list'), true);

  const noVision = mk([{ name: 'plain-model' }]);
  const r3 = await visionTools.deepthink_design_svg({ source: src, goal: 'g', iterations: 1 }, { engine: noVision.engine, pushLog: () => {} });
  assert.equal(r3.model, 'default-model');
});


test('MCP-06 worker pool runs snippets with state and captured console', async () => {
  const pool = getWorkerPool();
  const basic = await pool.eval('return state.a + 1', { a: 41 });
  assert.equal(basic.ok, true);
  assert.equal(basic.result, 42);
  assert.deepEqual(basic.state, { a: 41 });
  const mutated = await pool.eval('state.c = (state.c || 0) + 1; return state.c', { a: 1 });
  assert.equal(mutated.result, 1);
  assert.equal(mutated.state.c, 1);
  const logged = await pool.eval('console.log("hello-from-sandbox"); process.stdout.write("w"); return "ok"', {});
  assert.equal(logged.ok, true);
  assert.equal(logged.result, 'ok');
  assert.equal(logged.output, 'hello-from-sandbox\nw');

  const viaTool = await tools.deepthink_js_execute({ code: 'return state.x * 2', state: { x: 21 } }, { pool });
  assert.equal(viaTool.ok, true);
  assert.equal(viaTool.result, 42);
});

test('MCP-06 isolated-vm boundary: no host process, require, env or dynamic import', async () => {
  const pool = getWorkerPool();
  const check = async (code, fn) => {
    const r = await pool.eval(code, { a: 1 });
    fn(r);
  };
  await check('return typeof globalThis.process', (r) => assert.equal(r.result, 'undefined'));
  await check('return typeof process.getBuiltinModule', (r) => assert.equal(r.result, 'undefined'));
  await check('return Object.keys(process.env).length', (r) => assert.equal(r.result, 0));
  await check('return Object.constructor("return typeof process")()', (r) => assert.equal(r.result, 'undefined'));
  await check('return state.constructor.constructor("return typeof process.getBuiltinModule")()', (r) => {
    assert.equal(r.ok, false);
    assert.match(r.error, /process is not defined/);
  });
  await check('const F = (function(){}).constructor; return F("return typeof process.getBuiltinModule")()', (r) => {
    assert.equal(r.ok, false);
    assert.match(r.error, /process is not defined/);
  });
  await check('try { const cp = this.process.getBuiltinModule("child_process"); return cp.execSync("echo PWNED").toString(); } catch (e) { return "threw:" + e.message; }', (r) => {
    assert.equal(r.ok, true);
    assert.equal(r.result.startsWith('threw:'), true, `payload must not reach child_process: ${r.result}`);
    assert.equal(String(r.result).includes('PWNED'), false);
  });
  await check('try { return require("fs"); } catch (e) { return "threw:" + e.message; }', (r) => {
    assert.equal(r.result.startsWith('threw:'), true);
    assert.match(r.result, /require is not defined/);
  });
  await check('try { const m = await import("node:fs"); return typeof m; } catch (e) { return "threw:" + e.message; }', (r) => {
    assert.equal(r.result.startsWith('threw:'), true);
    assert.match(r.result, /Not supported/);
  });
});

test('MCP-06 infinite loop times out and the pool recovers', async () => {
  const pool = getWorkerPool();
  const t0 = Date.now();
  const timed = await pool.eval('while (true) {}', {}, { timeout: 700 });
  assert.equal(timed.ok, false);
  assert.match(timed.error, /timed out/i);
  assert.equal(Date.now() - t0 < 5000, true, 'timeout must fire promptly');
  const after = await pool.eval('return "alive"', {});
  assert.equal(after.ok, true);
  assert.equal(after.result, 'alive');
});

test('MCP-06 worker-child flushes queued replies before exiting on stdin end', async () => {
  const worker = path.join(ROOT, 'src', 'mcp-server', 'worker-child.js');
  const slow = 'await Promise.resolve(); const t = Date.now(); while (Date.now() - t < 80) {} return state.a + 1;';
  const input =
    'not json at all\n' +
    JSON.stringify({ id: 21, code: slow, state: { a: 41 } }) + '\n' +
    JSON.stringify({ id: 22, code: 'return "tail-ok";', state: {} });
  const res = await runChild([worker], { input, timeoutMs: 15000 });
  assert.equal(res.timedOut, false, 'worker must exit after the queue drains');
  assert.equal(res.code, 0);
  const replies = res.stdout
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  const bad = replies.find((r) => r.id === null);
  assert.ok(bad, 'malformed line must get a reply');
  assert.match(bad.error, /invalid json/);
  const slowReply = replies.find((r) => r.id === 21);
  assert.ok(slowReply, 'queued request must reply before exit');
  assert.equal(slowReply.ok, true, slowReply.error);
  assert.equal(slowReply.result, 42);
  const tailReply = replies.find((r) => r.id === 22);
  assert.ok(tailReply, 'trailing line without newline must reply');
  assert.equal(tailReply.result, 'tail-ok');
});

test('PROV-04 search modules log to stderr, never stdout', async () => {
  const server = http.createServer((req, res) => {
    res.statusCode = 404;
    res.end('no');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const outWrites = [];
  const errWrites = [];
  const origOut = process.stdout.write;
  const origErr = process.stderr.write;
  process.stdout.write = (chunk) => {
    outWrites.push(String(chunk));
    return true;
  };
  process.stderr.write = (chunk) => {
    errWrites.push(String(chunk));
    return true;
  };
  let result;
  try {
    result = await withEnv({ OLLAMA_HOST: `http://127.0.0.1:${port}`, OLLAMA_API_KEY: undefined }, async () => {
      const { getOllamaSearchResults } = await import('../dist/internet/ollamaSearch.js');
      return getOllamaSearchResults('offline probe', 2);
    });
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
    await new Promise((r) => server.close(r));
  }
  assert.deepEqual(result, []);
  assert.equal(outWrites.length, 0, 'search diagnostics must not touch stdout');
  assert.equal(errWrites.length > 0, true, 'search diagnostics should reach stderr');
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
  if (sharedPool) sharedPool.close();
  fs.rmSync(TMP, { recursive: true, force: true });
} catch {}

console.log(`\nmcp regression: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
