import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { makeEngine, destroy as destroyEngines } from './engine.js';
import { MemoryStore } from './memory.js';
import { getPool } from './worker.js';

const RING_MAX = 2000;
const MAX_TX_OPS = 1000;
const MAX_TX_BYTES = 32 * 1024 * 1024;

function hadPrevOf(op) {
  return op.hadPrev !== undefined ? !!op.hadPrev : op.prev != null;
}

function opSize(op) {
  return Buffer.isBuffer(op.prev) ? op.prev.length : (typeof op.prev === 'string' ? Buffer.byteLength(op.prev) : 0);
}

function writeNoFollow(filePath, data) {
  try {
    if (fs.lstatSync(filePath).isSymbolicLink()) throw new Error(`refusing to restore symlink: ${filePath}`);
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | (fs.constants.O_NOFOLLOW ?? 0);
  const fd = fs.openSync(filePath, flags, 0o600);
  try { fs.writeFileSync(fd, data); } finally { fs.closeSync(fd); }
}

function undoOp(op) {
  if (op.kind === 'write') {
    if (hadPrevOf(op)) writeNoFollow(op.path, op.prev);
    else fs.rmSync(op.path, { force: true });
  } else if (op.kind === 'mkdir') {
    try { fs.rmdirSync(op.path); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  } else if (op.kind === 'delete' && hadPrevOf(op)) {
    writeNoFollow(op.path, op.prev);
  }
}

function makeTx() {
  let bytes = 0;
  return {
    ops: [],
    record(op) {
      const sz = opSize(op);
      const entry = sz > MAX_TX_BYTES ? { ts: Date.now(), ...op, prev: null, tooLarge: true } : { ts: Date.now(), ...op };
      if (!entry.tooLarge) bytes += sz;
      this.ops.push(entry);
      while (this.ops.length > MAX_TX_OPS || bytes > MAX_TX_BYTES) {
        const drop = this.ops.shift();
        if (!drop) break;
        bytes = Math.max(0, bytes - opSize(drop));
      }
    },
    list() {
      return this.ops.map((o) => ({ ...o }));
    },
    mark() {
      return this.ops.length;
    },
    async rollbackTo(mark = 0) {
      const n = Number(mark);
      const cut = Number.isFinite(n) ? Math.max(0, Math.min(n, this.ops.length)) : 0;
      const tail = this.ops.slice(cut);
      const undone = [];
      const failed = [];
      for (let i = tail.length - 1; i >= 0; i--) {
        const op = tail[i];
        if (op.tooLarge) { failed.push(op); continue; }
        try { undoOp(op); undone.push(op); bytes = Math.max(0, bytes - opSize(op)); }
        catch { failed.push(op); }
      }
      this.ops = [...this.ops.slice(0, cut), ...failed.reverse()];
      return { undone, failed };
    },
    async rollback() {
      return (await this.rollbackTo(0)).undone;
    },
  };
}

function makeCancel() {
  return {
    flag: false,
    reset() { this.flag = false; },
    set() { this.flag = true; },
  };
}

export function createContext(opts = {}) {
  const memPath = opts.memoryPath || path.join(process.env.APPDATA || os.homedir(), 'deepthink', 'memory', 'mcp-memory.json');
  const eventLog = [];
  const pushLog = (entry) => {
    eventLog.push(entry);
    if (eventLog.length > RING_MAX) eventLog.splice(0, eventLog.length - RING_MAX);
  };
  return {
    engine: makeEngine(),
    memory: new MemoryStore(memPath),
    pool: getPool(),
    eventLog,
    pushLog,
    tx: makeTx(),
    cancel: makeCancel(),
    config: {
      defaultModel: opts.defaultModel || process.env.DEEPTHINK_MODEL || process.env.OLLAMA_MODEL || 'gemma4:31b-cloud',
      ollamaHost: opts.ollamaHost || process.env.OLLAMA_HOST || 'http://localhost:11434',
    },
    run: async (name) => { throw new Error(`tool dispatch not wired yet: ${name}`); },
    // do not close ctx.pool here since all sessions share the singleton worker pool
    destroy() {
      eventLog.length = 0;
    },
  };
}

export function shutdownSharedPool() {
  getPool().close();
}

export function destroyContext() {
  destroyEngines();
}