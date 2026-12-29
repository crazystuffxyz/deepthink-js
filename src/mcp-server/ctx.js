// src/mcp-server/ctx.js
// one runtime context per MCP server/session. tools get `ctx` and
// read/write the bits they need instead of each building their own services.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { makeEngine, destroy as destroyEngines } from './engine.js';
import { MemoryStore } from './memory.js';
import { getPool } from './worker.js';

// bounded ring both the logger and get_event_log read from
const RING_MAX = 2000;

function hadPrevOf(op) {
  return op.hadPrev !== undefined ? !!op.hadPrev : op.prev != null;
}

function undoOp(op) {
  if (op.kind === 'write') {
    if (hadPrevOf(op)) fs.writeFileSync(op.path, op.prev);
    else fs.rmSync(op.path, { force: true });
  } else if (op.kind === 'mkdir') {
    // non-recursive: only drop the dir this op created, and only while empty
    try {
      fs.rmdirSync(op.path);
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
  } else if (op.kind === 'delete') {
    if (hadPrevOf(op)) fs.writeFileSync(op.path, op.prev);
  }
}

// rollback log: every mutating file op records enough to undo it
function makeTx() {
  return {
    ops: [],
    record(op) {
      this.ops.push({ ts: Date.now(), ...op });
      if (this.ops.length > 1000) this.ops.splice(0, this.ops.length - 1000);
    },
    list() {
      return this.ops.map((o) => ({ ...o }));
    },
    // array-length snapshot so a caller can undo only its own slice of ops
    mark() {
      return this.ops.length;
    },
    async rollbackTo(mark = 0) {
      const n = Number(mark);
      const cut = Number.isFinite(n) ? Math.max(0, Math.min(n, this.ops.length)) : 0;
      const tail = this.ops.slice(cut);
      const undone = [];
      const failed = [];
      for (const op of [...tail].reverse()) {
        try {
          undoOp(op);
          undone.push(op);
        } catch {
          // keep the op so the caller can retry it manually
          failed.push(op);
        }
      }
      this.ops = [...this.ops.slice(0, cut), ...failed.reverse()];
      return { undone, failed };
    },
    async rollback() {
      const { undone } = await this.rollbackTo(0);
      return undone;
    },
  };
}

function makeCancel() {
  return {
    flag: false,
    reset() {
      this.flag = false;
    },
    set() {
      this.flag = true;
    },
  };
}

let lastCtx = null;

export function createContext(opts = {}) {
  // persistent memory lives in the user data dir unless told otherwise
  const memPath =
    opts.memoryPath ||
    path.join(process.env.APPDATA || os.homedir(), 'deepthink', 'memory', 'mcp-memory.json');

  // session-local state: rollback log, event ring and cancel never leak across sessions
  const eventLog = [];
  const pushLog = (entry) => {
    eventLog.push(entry);
    if (eventLog.length > RING_MAX) eventLog.splice(0, eventLog.length - RING_MAX);
  };

  const ctx = {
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
    // set once the registry is assembled (index.js)
    run: async (name, args) => {
      throw new Error(`tool dispatch not wired yet: ${name}`);
    },
    destroy() {
      ctx.pool.close();
      destroyEngines();
    },
  };
  lastCtx = ctx;
  return ctx;
}

export function destroyContext() {
  lastCtx = null;
  destroyEngines();
}
