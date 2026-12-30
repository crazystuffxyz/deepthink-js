import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
export const DEFAULT_PATH = path.join(os.homedir(), '.deepthink-js', 'memory.json');
const RESERVED = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_KEYS = 500;
const MAX_LIST_ITEMS = 200;
const MAX_VALUE_BYTES = 512 * 1024;
function hasOwn(obj, key) {
    return Object.prototype.hasOwnProperty.call(obj, key);
}
function sleepSync(ms) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
function renameOver(from, to) {
    for (let i = 0; i < 4; i++) {
        try {
            fs.renameSync(from, to);
            return true;
        }
        catch (e) {
            const code = e.code;
            if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')
                return false;
            sleepSync(5 * (i + 1));
        }
    }
    return false;
}
function loadStore(file) {
    let raw;
    try {
        raw = fs.readFileSync(file, 'utf-8');
    }
    catch (e) {
        return {
            state: Object.create(null),
            readOnly: e.code !== 'ENOENT',
            quarantined: null,
            error: e.code === 'ENOENT' ? null : e,
        };
    }
    try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error('memory store root is not an object');
        }
        const clean = Object.create(null);
        const entries = Object.entries(parsed);
        for (let i = 0; i < entries.length && Object.keys(clean).length < MAX_KEYS; i++) {
            const [k, v] = entries[i];
            if (!RESERVED.has(k))
                clean[k] = v;
        }
        return { state: clean, readOnly: false, quarantined: null, error: null };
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
            catch { }
        }
        return { state: Object.create(null), readOnly: true, quarantined, error: e };
    }
}
function tokenize(text) {
    return String(text || '').toLowerCase().match(/[a-z0-9]{2,}/g) || [];
}
function bm25Hits(items, query, limit) {
    const qToks = tokenize(query);
    if (!qToks.length || !items.length)
        return [];
    const docs = items.map((v) => {
        const toks = tokenize(typeof v === 'string' ? v : JSON.stringify(v));
        const tf = new Map();
        for (let i = 0; i < toks.length; i++)
            tf.set(toks[i], (tf.get(toks[i]) || 0) + 1);
        return { v, len: toks.length || 1, tf };
    });
    const avgLen = docs.reduce((s, d) => s + d.len, 0) / docs.length;
    const df = new Map();
    for (let i = 0; i < docs.length; i++) {
        for (const q of qToks) {
            if (docs[i].tf.has(q))
                df.set(q, (df.get(q) || 0) + 1);
        }
    }
    const scored = [];
    const k1 = 1.2;
    const b = 0.75;
    for (let i = 0; i < docs.length; i++) {
        const d = docs[i];
        let score = 0;
        for (let j = 0; j < qToks.length; j++) {
            const q = qToks[j];
            const f = d.tf.get(q) || 0;
            if (!f)
                continue;
            const n = df.get(q) || 1;
            const idf = Math.log(1 + (docs.length - n + 0.5) / (n + 0.5));
            score += idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + (b * d.len) / avgLen)));
        }
        if (score > 0)
            scored.push({ value: d.v, score });
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, limit);
}
function withinValueCap(val) {
    try {
        const raw = JSON.stringify(val);
        return raw === undefined || Buffer.byteLength(raw, 'utf8') <= MAX_VALUE_BYTES;
    }
    catch {
        return false;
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
    function enforceKeyCap(key) {
        if (hasOwn(state, key))
            return true;
        return Object.keys(state).length < MAX_KEYS;
    }
    function attemptWrite() {
        const tmp = `${file}.${crypto.randomUUID()}.tmp`;
        try {
            fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
            fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { encoding: 'utf-8', flag: 'wx', mode: 0o600 });
            if (renameOver(tmp, file))
                return true;
            try {
                fs.unlinkSync(tmp);
            }
            catch { }
            return false;
        }
        catch (e) {
            try {
                fs.unlinkSync(tmp);
            }
            catch { }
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
        if (isRetry)
            flushTimer.unref?.();
    }
    return {
        path: file,
        get(key, fallback) {
            if (RESERVED.has(key) || !hasOwn(state, key))
                return fallback;
            return state[key] ?? fallback;
        },
        set(key, val) {
            if (RESERVED.has(key) || !enforceKeyCap(key) || !withinValueCap(val))
                return;
            state[key] = val;
            scheduleFlush();
        },
        add(key, val) {
            if (RESERVED.has(key) || !enforceKeyCap(key) || !withinValueCap(val))
                return;
            const arr = hasOwn(state, key) && Array.isArray(state[key]) ? state[key] : [];
            arr.push({ ...val, at: Date.now() });
            state[key] = arr.slice(-MAX_LIST_ITEMS);
            scheduleFlush();
        },
        push(key, val) {
            if (RESERVED.has(key) || !enforceKeyCap(key) || !withinValueCap(val))
                return;
            const arr = hasOwn(state, key) && Array.isArray(state[key]) ? state[key] : [];
            arr.push(val);
            state[key] = arr.slice(-MAX_LIST_ITEMS);
            scheduleFlush();
        },
        list(key) {
            if (RESERVED.has(key) || !hasOwn(state, key))
                return [];
            return Array.isArray(state[key]) ? [...state[key]] : [];
        },
        search(key, query, limit = 10) {
            if (RESERVED.has(key) || !hasOwn(state, key) || !Array.isArray(state[key]))
                return [];
            return bm25Hits(state[key], query, limit).map((h) => h.value);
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
        },
    };
}
export function makeEphemeralStore() {
    const state = Object.create(null);
    return {
        path: '<ephemeral>',
        get: (k, d) => (RESERVED.has(k) || !hasOwn(state, k) ? d : (state[k] ?? d)),
        set: (k, v) => {
            if (RESERVED.has(k) || (!hasOwn(state, k) && Object.keys(state).length >= MAX_KEYS) || !withinValueCap(v))
                return;
            state[k] = v;
        },
        add: (k, v) => {
            if (RESERVED.has(k) || (!hasOwn(state, k) && Object.keys(state).length >= MAX_KEYS) || !withinValueCap(v))
                return;
            const arr = hasOwn(state, k) && Array.isArray(state[k]) ? state[k] : [];
            arr.push({ ...v, at: Date.now() });
            state[k] = arr.slice(-MAX_LIST_ITEMS);
        },
        push: (k, v) => {
            if (RESERVED.has(k) || (!hasOwn(state, k) && Object.keys(state).length >= MAX_KEYS) || !withinValueCap(v))
                return;
            const arr = hasOwn(state, k) && Array.isArray(state[k]) ? state[k] : [];
            arr.push(v);
            state[k] = arr.slice(-MAX_LIST_ITEMS);
        },
        list: (k) => (!RESERVED.has(k) && hasOwn(state, k) && Array.isArray(state[k]) ? [...state[k]] : []),
        search: (k, query, limit = 10) => {
            if (RESERVED.has(k) || !hasOwn(state, k) || !Array.isArray(state[k]))
                return [];
            return bm25Hits(state[k], query, limit).map((h) => h.value);
        },
        flush: () => { },
        stats: () => ({ keys: Object.keys(state).length, dirty: false, file: '<ephemeral>' }),
    };
}
