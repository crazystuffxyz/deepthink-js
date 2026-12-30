import { spawn } from 'node:child_process';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const WORKER = fileURLToPath(new URL('./worker-child.js', import.meta.url));
const DEFAULT_SIZE = Math.max(1, Math.min(4, os.cpus().length - 1 || 2));
const DEFAULT_TIMEOUT = 15000;
const MAX_LINE_BYTES = 16 * 1024 * 1024;

export class JsWorkerPool {
  constructor({ size = DEFAULT_SIZE, timeout = DEFAULT_TIMEOUT } = {}) {
    this.size = size;
    this.timeout = timeout;
    this.workers = [];
    this._waiters = [];
    this._waitHead = 0;
    this._nextId = 1;
    this._closed = false;
  }

  _failWorker(w, reason) {
    for (const p of w.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error(reason));
    }
    w.pending.clear();
    w.busy = false;
    w.dead = true;
    this._drainWaiters();
  }

  _spawn() {
    const proc = spawn(process.execPath, [WORKER], {
      stdio: ['pipe', 'pipe', 'inherit'],
      env: { NODE_OPTIONS: '' },
    });
    const w = { proc, busy: false, dead: false, pending: new Map() };
    let buf = '';
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) this._onLine(w, line);
      }
      if (Buffer.byteLength(buf, 'utf8') > MAX_LINE_BYTES) {
        buf = '';
        try { proc.kill('SIGKILL'); } catch {}
        this._failWorker(w, 'js worker output line exceeded limit');
      }
    });
    proc.on('exit', () => this._failWorker(w, 'js worker exited unexpectedly'));
    proc.on('error', (err) => this._failWorker(w, `js worker error: ${err.message}`));
    return w;
  }

  _onLine(w, line) {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    const p = w.pending.get(msg.id);
    if (!p) return;
    w.pending.delete(msg.id);
    clearTimeout(p.timer);
    w.busy = false;
    p.resolve(msg.ok
      ? { ok: true, result: msg.result, state: msg.state, output: msg.output }
      : { ok: false, error: msg.error, stack: msg.stack, state: msg.state, output: msg.output });
    this._drainWaiters();
  }

  _takeWorker() {
    for (let i = 0; i < this.workers.length; i++) {
      if (!this.workers[i].dead && !this.workers[i].busy) {
        this.workers[i].busy = true;
        return this.workers[i];
      }
    }
    for (let i = 0; i < this.workers.length; i++) {
      if (this.workers[i].dead) {
        const w = this._spawn();
        this.workers[i] = w;
        w.busy = true;
        return w;
      }
    }
    if (this.workers.length < this.size) {
      const w = this._spawn();
      this.workers.push(w);
      w.busy = true;
      return w;
    }
    return null;
  }

  _shiftWaiter() {
    if (this._waitHead >= this._waiters.length) return null;
    const item = this._waiters[this._waitHead++];
    if (this._waitHead > 64 && this._waitHead * 2 >= this._waiters.length) {
      this._waiters = this._waiters.slice(this._waitHead);
      this._waitHead = 0;
    }
    return item;
  }

  _drainWaiters() {
    if (this._closed) {
      let waiter;
      while ((waiter = this._shiftWaiter())) waiter.reject(new Error('worker pool closed'));
      return;
    }
    while (this._waitHead < this._waiters.length) {
      const w = this._takeWorker();
      if (!w) break;
      this._shiftWaiter().resolve(w);
    }
  }

  async eval(code, state = {}, { timeout = this.timeout } = {}) {
    if (this._closed) throw new Error('worker pool closed');
    const id = this._nextId++;
    let payload;
    try { payload = JSON.stringify({ id, code, state, timeout }) + '\n'; }
    catch (e) { throw new Error(`js worker payload not serializable: ${e.message}`); }
    const w = await this._acquire();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        w.pending.delete(id);
        w.busy = false;
        w.dead = true;
        try { w.proc.kill('SIGKILL'); } catch {}
        this._drainWaiters();
        reject(new Error(`js eval timed out after ${timeout}ms`));
      }, timeout);
      w.pending.set(id, { resolve, reject, timer });
      w.proc.stdin.write(payload, (err) => {
        if (!err) return;
        clearTimeout(timer);
        w.pending.delete(id);
        w.busy = false;
        w.dead = true;
        try { w.proc.kill('SIGKILL'); } catch {}
        this._drainWaiters();
        reject(new Error(`js worker write failed: ${err.message}`));
      });
    });
  }

  _acquire() {
    const w = this._takeWorker();
    if (w) return Promise.resolve(w);
    return new Promise((resolve, reject) => {
      if (this._closed) { reject(new Error('worker pool closed')); return; }
      this._waiters.push({ resolve, reject });
    });
  }

  close() {
    this._closed = true;
    this._drainWaiters();
    for (let i = 0; i < this.workers.length; i++) {
      const w = this.workers[i];
      for (const p of w.pending.values()) { clearTimeout(p.timer); p.reject(new Error('worker pool closed')); }
      w.pending.clear();
      try { w.proc.kill('SIGTERM'); } catch {}
    }
    this.workers = [];
  }
}

let shared = null;
export function getPool(opts) {
  if (!shared) shared = new JsWorkerPool(opts);
  return shared;
}

export default {
  deepthink_js_execute: async (args, ctx) => {
    const out = await ctx.pool.eval(args.code, args.state || {}, { timeout: args.timeout });
    return { ok: out.ok, result: out.result, state: out.state, error: out.error, output: out.output };
  },
};