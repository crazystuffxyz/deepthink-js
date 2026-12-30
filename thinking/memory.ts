import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_PATH = path.join(os.homedir(), '.deepthink-js', 'memory.json');

const RESERVED = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_KEYS = 500;
const MAX_LIST_ITEMS = 200;
const MAX_VALUE_BYTES = 512 * 1024;

function hasOwn(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function renameOver(from: string, to: string): boolean {
  for (let i = 0; i < 4; i++) {
    try {
      fs.renameSync(from, to);
      return true;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') return false;
      sleepSync(5 * (i + 1));
    }
  }
  return false;
}

interface LoadResult {
  state: Record<string, unknown>;
  readOnly: boolean;
  quarantined: string | null;
  error: Error | null;
}

function loadStore(file: string): LoadResult {
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf-8');
  } catch (e) {
    return {
      state: Object.create(null),
      readOnly: (e as NodeJS.ErrnoException).code !== 'ENOENT',
      quarantined: null,
      error: (e as NodeJS.ErrnoException).code === 'ENOENT' ? null : (e as Error),
    };
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('memory store root is not an object');
    }
    const clean: Record<string, unknown> = Object.create(null);
    const entries = Object.entries(parsed as Record<string, unknown>);
    for (let i = 0; i < entries.length && Object.keys(clean).length < MAX_KEYS; i++) {
      const [k, v] = entries[i];
      if (!RESERVED.has(k)) clean[k] = v;
    }
    return { state: clean, readOnly: false, quarantined: null, error: null };
  } catch (e) {
    const dest = `${file}.corrupt-${Date.now()}`;
    let quarantined: string | null = null;
    try { fs.renameSync(file, dest); quarantined = dest; }
    catch {
      try { fs.copyFileSync(file, dest); quarantined = dest; } catch {}
    }
    return { state: Object.create(null), readOnly: true, quarantined, error: e as Error };
  }
}

function tokenize(text: string): string[] {
  return String(text || '').toLowerCase().match(/[a-z0-9]{2,}/g) || [];
}

function bm25Hits(items: unknown[], query: string, limit: number): Array<{ value: unknown; score: number }> {
  const qToks = tokenize(query);
  if (!qToks.length || !items.length) return [];
  const docs = items.map((v) => {
    const toks = tokenize(typeof v === 'string' ? v : JSON.stringify(v));
    const tf = new Map<string, number>();
    for (let i = 0; i < toks.length; i++) tf.set(toks[i], (tf.get(toks[i]) || 0) + 1);
    return { v, len: toks.length || 1, tf };
  });
  const avgLen = docs.reduce((s, d) => s + d.len, 0) / docs.length;
  const df = new Map<string, number>();
  for (let i = 0; i < docs.length; i++) {
    for (const q of qToks) {
      if (docs[i].tf.has(q)) df.set(q, (df.get(q) || 0) + 1);
    }
  }
  const scored: Array<{ value: unknown; score: number }> = [];
  const k1 = 1.2;
  const b = 0.75;
  for (let i = 0; i < docs.length; i++) {
    const d = docs[i];
    let score = 0;
    for (let j = 0; j < qToks.length; j++) {
      const q = qToks[j];
      const f = d.tf.get(q) || 0;
      if (!f) continue;
      const n = df.get(q) || 1;
      const idf = Math.log(1 + (docs.length - n + 0.5) / (n + 0.5));
      score += idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + (b * d.len) / avgLen)));
    }
    if (score > 0) scored.push({ value: d.v, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit);
}

function withinValueCap(val: unknown): boolean {
  try {
    const raw = JSON.stringify(val);
    return raw === undefined || Buffer.byteLength(raw, 'utf8') <= MAX_VALUE_BYTES;
  } catch {
    return false;
  }
}

export interface Store {
  path: string;
  get<T = unknown>(key: string, fallback?: T): T | undefined;
  set(key: string, val: unknown): void;
  add(key: string, val: Record<string, unknown>): void;
  push(key: string, val: unknown): void;
  list<T = unknown>(key: string): T[];
  search<T = unknown>(key: string, query: string, limit?: number): T[];
  flush(): void;
  stats(): { keys: number; dirty: boolean; file: string; readOnly?: boolean; quarantined?: string | null };
}

export function makeStore(file: string = DEFAULT_PATH, opts: { onError?: (err: Error) => void } = {}): Store {
  const loaded = loadStore(file);
  const state = loaded.state;
  const readOnly = loaded.readOnly;
  const quarantined = loaded.quarantined;
  if (loaded.error) opts.onError?.(loaded.error);
  let dirty = false;
  let flushTimer: NodeJS.Timeout | null = null;
  let retryDelay = 200;
  const MAX_RETRY_DELAY = 5000;

  function enforceKeyCap(key: string): boolean {
    if (hasOwn(state, key)) return true;
    return Object.keys(state).length < MAX_KEYS;
  }

  function attemptWrite(): boolean {
    const tmp = `${file}.${crypto.randomUUID()}.tmp`;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { encoding: 'utf-8', flag: 'wx', mode: 0o600 });
      if (renameOver(tmp, file)) return true;
      try { fs.unlinkSync(tmp); } catch {}
      return false;
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch {}
      opts.onError?.(e as Error);
      return false;
    }
  }

  function scheduleFlush(delay = 200, isRetry = false): void {
    if (readOnly) return;
    dirty = true;
    if (flushTimer) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      if (!dirty) return;
      if (attemptWrite()) { dirty = false; retryDelay = 200; return; }
      retryDelay = Math.min(MAX_RETRY_DELAY, retryDelay * 2);
      scheduleFlush(retryDelay, true);
    }, delay);
    if (isRetry) flushTimer.unref?.();
  }

  return {
    path: file,
    get<T = unknown>(key: string, fallback?: T): T | undefined {
      if (RESERVED.has(key) || !hasOwn(state, key)) return fallback;
      return (state[key] as T | undefined) ?? fallback;
    },
    set(key: string, val: unknown): void {
      if (RESERVED.has(key) || !enforceKeyCap(key) || !withinValueCap(val)) return;
      state[key] = val;
      scheduleFlush();
    },
    add(key: string, val: Record<string, unknown>): void {
      if (RESERVED.has(key) || !enforceKeyCap(key) || !withinValueCap(val)) return;
      const arr = hasOwn(state, key) && Array.isArray(state[key]) ? (state[key] as unknown[]) : [];
      arr.push({ ...val, at: Date.now() });
      state[key] = arr.slice(-MAX_LIST_ITEMS);
      scheduleFlush();
    },
    push(key: string, val: unknown): void {
      if (RESERVED.has(key) || !enforceKeyCap(key) || !withinValueCap(val)) return;
      const arr = hasOwn(state, key) && Array.isArray(state[key]) ? (state[key] as unknown[]) : [];
      arr.push(val);
      state[key] = arr.slice(-MAX_LIST_ITEMS);
      scheduleFlush();
    },
    list<T = unknown>(key: string): T[] {
      if (RESERVED.has(key) || !hasOwn(state, key)) return [];
      return Array.isArray(state[key]) ? [...(state[key] as T[])] : [];
    },
    search<T = unknown>(key: string, query: string, limit = 10): T[] {
      if (RESERVED.has(key) || !hasOwn(state, key) || !Array.isArray(state[key])) return [];
      return bm25Hits(state[key] as unknown[], query, limit).map((h) => h.value as T);
    },
    flush(): void {
      if (readOnly || !dirty) return;
      if (attemptWrite()) {
        dirty = false;
        retryDelay = 200;
        if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
      } else {
        retryDelay = Math.min(MAX_RETRY_DELAY, retryDelay * 2);
        if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
        scheduleFlush(retryDelay, true);
      }
    },
    stats() {
      return { keys: Object.keys(state).length, dirty, file, readOnly, quarantined };
    },
  };
}

export function makeEphemeralStore(): Store {
  const state: Record<string, unknown> = Object.create(null);
  return {
    path: '<ephemeral>',
    get: <T = unknown>(k: string, d?: T) => (RESERVED.has(k) || !hasOwn(state, k) ? d : ((state[k] as T | undefined) ?? d)),
    set: (k: string, v: unknown) => {
      if (RESERVED.has(k) || (!hasOwn(state, k) && Object.keys(state).length >= MAX_KEYS) || !withinValueCap(v)) return;
      state[k] = v;
    },
    add: (k: string, v: Record<string, unknown>) => {
      if (RESERVED.has(k) || (!hasOwn(state, k) && Object.keys(state).length >= MAX_KEYS) || !withinValueCap(v)) return;
      const arr = hasOwn(state, k) && Array.isArray(state[k]) ? (state[k] as unknown[]) : [];
      arr.push({ ...v, at: Date.now() });
      state[k] = arr.slice(-MAX_LIST_ITEMS);
    },
    push: (k: string, v: unknown) => {
      if (RESERVED.has(k) || (!hasOwn(state, k) && Object.keys(state).length >= MAX_KEYS) || !withinValueCap(v)) return;
      const arr = hasOwn(state, k) && Array.isArray(state[k]) ? (state[k] as unknown[]) : [];
      arr.push(v);
      state[k] = arr.slice(-MAX_LIST_ITEMS);
    },
    list: <T = unknown>(k: string) => (!RESERVED.has(k) && hasOwn(state, k) && Array.isArray(state[k]) ? [...(state[k] as T[])] : []),
    search: <T = unknown>(k: string, query: string, limit = 10) => {
      if (RESERVED.has(k) || !hasOwn(state, k) || !Array.isArray(state[k])) return [];
      return bm25Hits(state[k] as unknown[], query, limit).map((h) => h.value as T);
    },
    flush: () => {},
    stats: () => ({ keys: Object.keys(state).length, dirty: false, file: '<ephemeral>' }),
  };
}