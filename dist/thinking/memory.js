// thinking/memory.ts
import fs from 'fs';
import path from 'path';
import os from 'os';
export const DEFAULT_PATH = path.join(os.homedir(), '.deepthink-js', 'memory.json');
// a missing file starts fresh; an unparseable one is quarantined and the
// store goes read-only so a later flush can never overwrite the old bytes
function loadStore(file) {
    let raw;
    try {
        raw = fs.readFileSync(file, 'utf-8');
    }
    catch (e) {
        if (e.code === 'ENOENT') {
            return { state: {}, readOnly: false, quarantined: null, error: null };
        }
        return { state: {}, readOnly: true, quarantined: null, error: e };
    }
    try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error('memory store root is not an object');
        }
        return { state: parsed, readOnly: false, quarantined: null, error: null };
    }
    catch (e) {
        const dest = `${file}.corrupt-${Date.now()}`;
        let quarantined = null;
        try {
            fs.renameSync(file, dest);
            quarantined = dest;
        }
        catch {
            try {
                fs.copyFileSync(file, dest);
                quarantined = dest;
            }
            catch {
                // still read-only: the unparsed file stays where it is
            }
        }
        return { state: {}, readOnly: true, quarantined, error: e };
    }
}
export function makeStore(file = DEFAULT_PATH, opts = {}) {
    const loaded = loadStore(file);
    const state = loaded.state;
    const readOnly = loaded.readOnly;
    const quarantined = loaded.quarantined;
    if (loaded.error)
        opts.onError?.(loaded.error);
    let dirty = false;
    let flushTimer = null;
    let retryDelay = 200;
    const MAX_RETRY_DELAY = 5000;
    const tmp = file + '.tmp';
    // true only when the rename landed; callers keep dirty set on false
    function attemptWrite() {
        try {
            fs.mkdirSync(path.dirname(file), { recursive: true });
            fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf-8');
            fs.renameSync(tmp, file);
            return true;
        }
        catch (e) {
            try {
                fs.unlinkSync(tmp);
            }
            catch { /* nothing to clean */ }
            opts.onError?.(e);
            return false;
        }
    }
    function scheduleFlush(delay = 200, isRetry = false) {
        if (readOnly)
            return;
        dirty = true;
        if (flushTimer)
            return;
        flushTimer = setTimeout(() => {
            flushTimer = null;
            if (!dirty)
                return;
            if (attemptWrite()) {
                dirty = false;
                retryDelay = 200;
                return;
            }
            retryDelay = Math.min(MAX_RETRY_DELAY, retryDelay * 2);
            scheduleFlush(retryDelay, true);
        }, delay);
        // retries must not pin the event loop when the target stays locked
        if (isRetry)
            flushTimer.unref?.();
    }
    return {
        path: file,
        get(key, fallback) {
            return state[key] ?? fallback;
        },
        set(key, val) {
            state[key] = val;
            scheduleFlush();
        },
        add(key, val) {
            const arr = Array.isArray(state[key]) ? state[key] : [];
            arr.push({ ...val, at: Date.now() });
            state[key] = arr.slice(-200);
            scheduleFlush();
        },
        push(key, val) {
            const arr = Array.isArray(state[key]) ? state[key] : [];
            arr.push(val);
            state[key] = arr.slice(-200);
            scheduleFlush();
        },
        list(key) {
            return Array.isArray(state[key]) ? [...state[key]] : [];
        },
        flush() {
            if (readOnly || !dirty)
                return;
            if (attemptWrite()) {
                dirty = false;
                retryDelay = 200;
                if (flushTimer) {
                    clearTimeout(flushTimer);
                    flushTimer = null;
                }
            }
            else {
                retryDelay = Math.min(MAX_RETRY_DELAY, retryDelay * 2);
                if (flushTimer) {
                    clearTimeout(flushTimer);
                    flushTimer = null;
                }
                scheduleFlush(retryDelay, true);
            }
        },
        stats() {
            return { keys: Object.keys(state).length, dirty, file, readOnly, quarantined };
        }
    };
}
export function makeEphemeralStore() {
    const state = {};
    return {
        path: '<ephemeral>',
        get: (k, d) => state[k] ?? d,
        set: (k, v) => {
            state[k] = v;
        },
        add: (k, v) => {
            const arr = Array.isArray(state[k]) ? state[k] : [];
            arr.push({ ...v, at: Date.now() });
            state[k] = arr.slice(-200);
        },
        push: (k, v) => {
            const arr = Array.isArray(state[k]) ? state[k] : [];
            arr.push(v);
            state[k] = arr.slice(-200);
        },
        list: (k) => (Array.isArray(state[k]) ? [...state[k]] : []),
        flush: () => { },
        stats: () => ({ keys: Object.keys(state).length, dirty: false, file: '<ephemeral>' })
    };
}
