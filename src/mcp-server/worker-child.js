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

function reply(obj) {
  realStdout(JSON.stringify(obj) + '\n');
}

// the snippet body runs inside its own async fn; console + a minimal
// process.stdout shim feed captured output back through the host callback.
function buildWrapper(code) {
  return `(async () => {
  const __emit = __log;
  const __input = __stateJson;
  const __write = (s) => { try { __emit(String(s)); } catch {} };
  function __str(x) { try { return typeof x === 'object' && x !== null ? JSON.stringify(x) : String(x); } catch { return String(x); } }
  const __line = (...a) => __write(a.map((x) => (typeof x === 'string' ? x : __str(x))).join(' ') + '\\n');
  const console = { log: __line, error: __line, warn: __line, info: __line, debug: __line };
  const process = { stdout: { write: (s) => { __write(String(s)); return true; } }, env: {} };
  let state;
  try { state = JSON.parse(__input || '{}'); } catch { state = {}; }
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
  try { __stateJsonOut = JSON.stringify(state); } catch (e) {
    __stateError = 'state is not JSON-serializable: ' + (e && e.message ? e.message : String(e));
  }
  let __resultJsonOut = null, __resultError = null;
  try {
    __resultJsonOut = JSON.stringify(__result === undefined ? null : __result);
    if (__resultJsonOut === undefined) __resultJsonOut = 'null';
  } catch (e) {
    __resultError = 'result is not JSON-serializable: ' + (e && e.message ? e.message : String(e));
  }
  return JSON.stringify({ error: __error, stack: __stack, resultJson: __resultJsonOut, resultError: __resultError, stateJson: __stateJsonOut, stateError: __stateError });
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
  const isolate = new ivm.Isolate({ memoryLimit: MEMORY_MB });
  let timer;
  let settled = false;
  const done = (payload) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    reply(payload);
  };
  try {
    const jail = isolate.createContextSync();
    await jail.global.set('__log', new ivm.Callback((s) => { output.push(String(s)); return true; }), { copy: true });
    const stateJson = JSON.stringify(msg.state && typeof msg.state === 'object' ? msg.state : {});
    await jail.global.set('__stateJson', stateJson, { copy: true });
    const script = isolate.compileScriptSync(buildWrapper(code), { filename: 'user.js' });
    const running = script.run(jail, { promise: true, timeout: timeoutMs });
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
    done({ id, ok: false, error: e.message, stack: e.stack || '', state: {}, output: output.join('') });
  } finally {
    clearTimeout(timer);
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
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let idx;
  while ((idx = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (line) enqueue(line);
  }
});
// stdin closed: let queued replies finish and stdout drain before exiting
process.stdin.on('end', () => {
  const tail = buf.trim();
  buf = '';
  if (tail) enqueue(tail);
  queue.then(
    () => realStdout('', () => process.exit(0)),
    () => process.exit(0),
  );
});
