// thinking/memory.ts
import fs from 'fs';
import path from 'path';
import os from 'os';

export const DEFAULT_PATH = path.join(os.homedir(), '.deepthink-js', 'memory.json');

interface LoadResult {
  state: Record<string, unknown>;
  readOnly: boolean;
  quarantined: string | null;
  error: Error | null;
}

// a missing file starts fresh; an unparseable one is quarantined and the
// store goes read-only so a later flush can never overwrite the old bytes
function loadStore(file: string): LoadResult {
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf-8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
      return { state: {}, readOnly: false, quarantined: null, error: null };
    }
    return { state: {}, readOnly: true, quarantined: null, error: e as Error };
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('memory store root is not an object');
    }
    return { state: parsed as Record<string, unknown>, readOnly: false, quarantined: null, error: null };
  } catch (e) {
    const dest = `${file}.corrupt-${Date.now()}`;
    let quarantined: string | null = null;
    try {
      fs.renameSync(file, dest);
      quarantined = dest;
    } catch {
      try {
        fs.copyFileSync(file, dest);
        quarantined = dest;
      } catch {
        // still read-only: the unparsed file stays where it is
      }
    }
    return { state: {}, readOnly: true, quarantined, error: e as Error };
  }
}

export interface Store {
  path: string;
  get<T = unknown>(key: string, fallback?: T): T | undefined;
  set(key: string, val: unknown): void;
  add(key: string, val: Record<string, unknown>): void;
  push(key: string, val: unknown): void;
  list<T = unknown>(key: string): T[];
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
  const tmp = file + '.tmp';

  // true only when the rename landed; callers keep dirty set on false
  function attemptWrite(): boolean {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf-8');
      fs.renameSync(tmp, file);
      return true;
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch { /* nothing to clean */ }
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
      if (attemptWrite()) {
        dirty = false;
        retryDelay = 200;
        return;
      }
      retryDelay = Math.min(MAX_RETRY_DELAY, retryDelay * 2);
      scheduleFlush(retryDelay, true);
    }, delay);
    // retries must not pin the event loop when the target stays locked
    if (isRetry) flushTimer.unref?.();
  }

  return {
    path: file,
    get<T = unknown>(key: string, fallback?: T): T | undefined {
      return (state[key] as T | undefined) ?? fallback;
    },
    set(key: string, val: unknown): void {
      state[key] = val;
      scheduleFlush();
    },
    add(key: string, val: Record<string, unknown>): void {
      const arr = Array.isArray(state[key]) ? (state[key] as unknown[]) : [];
      arr.push({ ...val, at: Date.now() });
      state[key] = arr.slice(-200);
      scheduleFlush();
    },
    push(key: string, val: unknown): void {
      const arr = Array.isArray(state[key]) ? (state[key] as unknown[]) : [];
      arr.push(val);
      state[key] = arr.slice(-200);
      scheduleFlush();
    },
    list<T = unknown>(key: string): T[] {
      return Array.isArray(state[key]) ? [...(state[key] as T[])] : [];
    },
    flush(): void {
      if (readOnly || !dirty) return;
      if (attemptWrite()) {
        dirty = false;
        retryDelay = 200;
        if (flushTimer) {
          clearTimeout(flushTimer);
          flushTimer = null;
        }
      } else {
        retryDelay = Math.min(MAX_RETRY_DELAY, retryDelay * 2);
        if (flushTimer) {
          clearTimeout(flushTimer);
          flushTimer = null;
        }
        scheduleFlush(retryDelay, true);
      }
    },
    stats(): { keys: number; dirty: boolean; file: string; readOnly?: boolean; quarantined?: string | null } {
      return { keys: Object.keys(state).length, dirty, file, readOnly, quarantined };
    }
  };
}

export function makeEphemeralStore(): Store {
  const state: Record<string, unknown> = {};
  return {
    path: '<ephemeral>',
    get: <T = unknown>(k: string, d?: T) => (state[k] as T | undefined) ?? d,
    set: (k: string, v: unknown) => {
      state[k] = v;
    },
    add: (k: string, v: Record<string, unknown>) => {
      const arr = Array.isArray(state[k]) ? (state[k] as unknown[]) : [];
      arr.push({ ...v, at: Date.now() });
      state[k] = arr.slice(-200);
    },
    push: (k: string, v: unknown) => {
      const arr = Array.isArray(state[k]) ? (state[k] as unknown[]) : [];
      arr.push(v);
      state[k] = arr.slice(-200);
    },
    list: <T = unknown>(k: string) => (Array.isArray(state[k]) ? [...(state[k] as T[])] : []),
    flush: () => {},
    stats: () => ({ keys: Object.keys(state).length, dirty: false, file: '<ephemeral>' })
  };
}
