// src/mcp-server/worker-child.js
// subprocess half of JsWorkerPool. reads {id, code, state} lines on stdin,
// runs each snippet in a fresh isolated-vm isolate with a copied-in JSON
// state, writes {id, ok, result, state, error} back on stdout.
//
// the isolate is the security boundary: no host object crosses it, so
// this.process / Object.constructor / dynamic import only ever reach the
// isolate's own bare realm. the process itself is disposable too.
import ivm from 'isolated-vm';

// user code must not touch real stdout — corrupts the line protocol.
const realStdout = process.stdout.write.bind(process.stdout);
const MEMORY_MB = 64;
const MAX_SCRIPT_MS = 15_000;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const MAX_LINE_BYTES = 16 * 1024 * 1024;

function reply(obj) {
  realStdout(JSON.stringify(obj) + '\n');
}

// the snippet body runs inside its own async fn; console + a minimal
// process.stdout shim feed captured output back through the host callback.
function buildWrapper(code) {
  return `(async () => {
  const __emit = __log;
  const __input = __stateJson;
  // snapshot JSON methods so guest code cannot break the envelope by overriding JSON
  const __stringify = JSON.stringify;
  const __parse = JSON.parse;
  const __write = (s) => { try { __emit(String(s)); } catch {} };
  function __str(x) { try { return typeof x === 'object' && x !== null ? __stringify(x) : String(x); } catch { return String(x); } }
  const __line = (...a) => __write(a.map((x) => (typeof x === 'string' ? x : __str(x))).join(' ') + '\\n');
  const console = { log: __line, error: __line, warn: __line, info: __line, debug: __line };
  const process = { stdout: { write: (s) => { __write(String(s)); return true; } }, env: {} };
  let state;
  try { state = __parse(__input || '{}'); } catch { state = {}; }
  let __result, __error = null, __stack = '';
  try {
    __result = await (async () => {
${code}
    })();
  } catch (e) {
    __error = e && e.message !== undefined ? String(e.message) : String(e);
    __stack = e && e.stack ? String(e.stack) : '';
  }
  let __stateJsonOut = null, __stateError = null;
  try { __stateJsonOut = __stringify(state); } catch (e) {
    __stateError = 'state is not JSON-serializable: ' + (e && e.message ? e.message : String(e));
  }
  let __resultJsonOut = null, __resultError = null;
  try {
    __resultJsonOut = __stringify(__result === undefined ? null : __result);
    if (__resultJsonOut === undefined) __resultJsonOut = 'null';
  } catch (e) {
    __resultError = 'result is not JSON-serializable: ' + (e && e.message ? e.message : String(e));
  }
  return __stringify({ error: __error, stack: __stack, resultJson: __resultJsonOut, resultError: __resultError, stateJson: __stateJsonOut, stateError: __stateError });
})()`;
}

async function handle(msg) {
  const id = msg && msg.id;
  const code = msg && msg.code;
  if (typeof code !== 'string') {
    reply({ id, ok: false, error: 'worker-child: "code" must be a string', state: {} });
    return;
  }
  const asked = Number(msg.timeout);
  const timeoutMs = Math.min(asked > 0 ? Math.max(50, asked - 100) : MAX_SCRIPT_MS, MAX_SCRIPT_MS);
  const output = [];
  let outputBytes = 0;
  let outputOverflow = false;
  const isolate = new ivm.Isolate({ memoryLimit: MEMORY_MB });
  let timer;
  let heapWatch;
  let settled = false;
  const done = (payload) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    clearInterval(heapWatch);
    reply(payload);
  };
  try {
    const jail = isolate.createContextSync();
    await jail.global.set('__log', new ivm.Callback((s) => {
      if (outputOverflow) return false;
      const str = String(s);
      outputBytes += Buffer.byteLength(str, 'utf8');
      if (outputBytes > MAX_OUTPUT_BYTES) {
        outputOverflow = true;
        try { isolate.dispose(); } catch {}
        throw new Error(`js eval output limit exceeded (${MAX_OUTPUT_BYTES} bytes)`);
      }
      output.push(str);
      return true;
    }), { copy: true });
    const stateJson = JSON.stringify(msg.state && typeof msg.state === 'object' ? msg.state : {});
    await jail.global.set('__stateJson', stateJson, { copy: true });
    const script = isolate.compileScriptSync(buildWrapper(code), { filename: 'user.js' });
    const running = script.run(jail, { promise: true, timeout: timeoutMs });
    heapWatch = setInterval(() => {
      try {
        const stats = isolate.getHeapStatisticsSync();
        if (stats.used_heap_size + (stats.externally_allocated_size || 0) > (MEMORY_MB - 4) * 1024 * 1024) {
          try { isolate.dispose(); } catch {}
        }
      } catch { /* isolate already disposed */ }
    }, 500);
    // a promise that never settles would never hit the vm timeout, so race a host timer
    const timedOut = new Promise((_, reject) => {
      timer = setTimeout(() => {
        try { isolate.dispose(); } catch {}
        reject(new Error(`js eval timed out after ${timeoutMs}ms`));
      }, timeoutMs + 50);
    });
    const raw = await Promise.race([running, timedOut]);
    const parsed = JSON.parse(raw);
    const base = { id, output: output.join('') };
    if (parsed.stateError) {
      done({ ...base, ok: false, error: parsed.stateError, stack: parsed.stack || '', state: {} });
      return;
    }
    const outState = parsed.stateJson ? JSON.parse(parsed.stateJson) : {};
    if (parsed.error) {
      done({ ...base, ok: false, error: parsed.error, stack: parsed.stack || '', state: outState });
      return;
    }
    if (parsed.resultError) {
      done({ ...base, ok: false, error: parsed.resultError, stack: '', state: outState });
      return;
    }
    done({ ...base, ok: true, result: parsed.resultJson ? JSON.parse(parsed.resultJson) : null, state: outState });
  } catch (e) {
    const errMsg = outputOverflow ? `js eval output limit exceeded (${MAX_OUTPUT_BYTES} bytes)` : e.message;
    done({ id, ok: false, error: errMsg, stack: e.stack || '', state: {}, output: output.join('') });
  } finally {
    clearTimeout(timer);
    clearInterval(heapWatch);
    try { isolate.dispose(); } catch {}
  }
}

let queue = Promise.resolve();
function enqueue(line) {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    reply({ id: null, ok: false, error: 'invalid json line' });
    return;
  }
  queue = queue.then(() => handle(msg)).catch((e) => reply({ id: msg && msg.id, ok: false, error: e.message }));
}
process.stdin.setEncoding('utf8');
let buf = '';
let droppingOversized = false;
process.stdin.on('data', (chunk) => {
  if (droppingOversized) {
    const nl = chunk.indexOf('\n');
    if (nl === -1) return;
    droppingOversized = false;
    chunk = chunk.slice(nl + 1);
  }
  buf += chunk;
  let idx;
  while ((idx = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (line) enqueue(line);
  }
  if (Buffer.byteLength(buf, 'utf8') > MAX_LINE_BYTES) {
    buf = '';
    droppingOversized = true;
    reply({ id: null, ok: false, error: `input line exceeded ${MAX_LINE_BYTES} bytes` });
  }
});
// stdin closed: let queued replies finish and stdout drain before exiting
process.stdin.on('end', () => {
  const tail = buf.trim();
  buf = '';
  if (tail && !droppingOversized) enqueue(tail);
  queue.then(
    () => realStdout('', () => process.exit(0)),
    () => process.exit(0),
  );
});