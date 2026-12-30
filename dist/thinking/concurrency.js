import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const RESERVED = new Set(['__proto__', 'constructor', 'prototype']);
function resolveCachePath() {
    try {
        return path.join(os.homedir(), '.deepthink-js', 'concurrency.json');
    }
    catch {
        return path.join(os.tmpdir(), `deepthink-concurrency-${process.getuid?.() ?? 'user'}.json`);
    }
}
const CACHE_PATH = resolveCachePath();
export function isRateLimitError(err) {
    const m = String(err?.message || err || '');
    return /429|503|too many requests|rate.?limit|quota|overloaded|capacity/i.test(m);
}
export function isTimeoutError(err) {
    const m = String(err?.message || err || '');
    return /timeout|timed out|ECONNRESET|fetch failed|socket hang up|aborted/i.test(m);
}
export function loadConcurrencyCache() {
    let raw;
    try {
        raw = JSON.parse(fs.readFileSync(CACHE_PATH, 'utf-8'));
    }
    catch {
        return Object.create(null);
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
        return Object.create(null);
    const out = Object.create(null);
    for (const [model, entry] of Object.entries(raw)) {
        if (RESERVED.has(model) || !entry || typeof entry !== 'object' || Array.isArray(entry))
            continue;
        const e = entry;
        const level = Number(e.level);
        if (!Number.isFinite(level) || level < 1)
            continue;
        const when = Number(e.when);
        out[model] = { level: Math.floor(level), when: Number.isFinite(when) ? when : 0 };
    }
    return out;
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
export function saveConcurrencyCache(cache) {
    const clean = Object.create(null);
    for (const [k, v] of Object.entries(cache)) {
        if (!RESERVED.has(k) && v && Number.isFinite(v.level))
            clean[k] = v;
    }
    const data = JSON.stringify(clean, null, 2);
    const tmp = `${CACHE_PATH}.${crypto.randomUUID()}.tmp`;
    try {
        fs.mkdirSync(path.dirname(CACHE_PATH), { recursive: true, mode: 0o700 });
        fs.writeFileSync(tmp, data, { encoding: 'utf-8', flag: 'wx', mode: 0o600 });
        if (renameOver(tmp, CACHE_PATH))
            return;
    }
    catch { }
    try {
        fs.unlinkSync(tmp);
    }
    catch { }
}
function withCacheLock(fn) {
    const lockPath = `${CACHE_PATH}.lock`;
    let fd = null;
    try {
        fs.mkdirSync(path.dirname(CACHE_PATH), { recursive: true, mode: 0o700 });
    }
    catch { }
    for (let i = 0; i < 8 && fd === null; i++) {
        try {
            fd = fs.openSync(lockPath, 'wx', 0o600);
        }
        catch (e) {
            const code = e.code;
            if (code !== 'EEXIST')
                break;
            let stale = false;
            try {
                stale = Date.now() - fs.statSync(lockPath).mtimeMs > 5000;
            }
            catch { }
            if (stale) {
                try {
                    fs.unlinkSync(lockPath);
                }
                catch { }
                continue;
            }
            sleepSync(5 + i * 3);
        }
    }
    try {
        return fn();
    }
    finally {
        if (fd !== null) {
            try {
                fs.closeSync(fd);
            }
            catch { }
            try {
                fs.unlinkSync(lockPath);
            }
            catch { }
        }
    }
}
export class AdaptiveConcurrency {
    model;
    current;
    min;
    max;
    probeCalls;
    state;
    lastGood = 0;
    firstBad = Infinity;
    stateBeforeBackoff = 'discovering';
    cleanCount = 0;
    backoffUntil = 0;
    backoffBaseMs;
    consecutivePressure = 0;
    lastLatencyAvg = 0;
    latencies = [];
    loggedFirst429 = false;
    onEvent;
    constructor(opts) {
        this.model = opts.model;
        const start = opts.start ?? 2;
        this.min = opts.min ?? 1;
        this.max = opts.max ?? 32;
        let cachedLevel = 0;
        try {
            const cache = loadConcurrencyCache();
            const cached = RESERVED.has(opts.model) ? undefined : cache[opts.model];
            if (cached && typeof cached.level === 'number' && Number.isFinite(cached.level))
                cachedLevel = Math.floor(cached.level);
        }
        catch { }
        const seeded = Math.max(start, cachedLevel) || start;
        this.current = Math.min(Math.max(seeded, this.min), this.max);
        this.probeCalls = opts.probeCalls ?? 12;
        this.state = 'discovering';
        this.backoffBaseMs = opts.backoffBaseMs ?? 800;
        this.onEvent = opts.onEvent ?? (() => { });
    }
    get level() {
        return this.current;
    }
    canDispatch() {
        if (this.state !== 'backoff')
            return true;
        if (Date.now() >= this.backoffUntil) {
            this.state = this.stateBeforeBackoff === 'backoff' ? 'discovering' : this.stateBeforeBackoff;
            this.cleanCount = 0;
            this.consecutivePressure = 0;
            this.onEvent(`[CONC] backoff over — resuming ${this.state} at ${this.current}`);
            return true;
        }
        return false;
    }
    waitForDispatch() {
        if (this.canDispatch())
            return Promise.resolve();
        const wait = this.backoffUntil - Date.now();
        return new Promise((r) => setTimeout(r, Math.max(0, wait)));
    }
    double() {
        if (this.current >= this.max) {
            this.lastGood = this.max;
            this.settle(this.max);
            return;
        }
        this.current = Math.min(this.current * 2, this.max);
        this.cleanCount = 0;
        this.onEvent(`[CONC] clean round — doubled to ${this.current}`);
    }
    hitRateLimit(stats) {
        this.firstBad = Math.min(this.firstBad, this.current);
        this.lastGood = Math.max(0, Math.min(this.lastGood, this.current - 1));
        if (!this.loggedFirst429) {
            this.loggedFirst429 = true;
            const detail = stats ? ` (${stats.rateLimited}/${stats.calls} calls)` : '';
            this.onEvent(`[CONC] rate limit at ${this.current}${detail} — binary searching from ${this.lastGood}`);
        }
        this.enterSettling();
        this.backoffBriefly();
    }
    enterSettling() {
        this.state = 'settling';
        this.cleanCount = 0;
        this.reprobeMidpoint();
    }
    reprobeMidpoint() {
        if (this.firstBad - this.lastGood <= 1) {
            this.settle(this.lastGood);
            return;
        }
        const mid = Math.ceil((this.lastGood + this.firstBad) / 2);
        this.cleanCount = 0;
        if (mid === this.current)
            return;
        this.current = mid;
        this.onEvent(`[CONC] settling: testing ${this.current} (good ${this.lastGood} .. bad ${this.firstBad})`);
    }
    roundCalls() {
        return Math.max(3, Math.min(this.probeCalls, this.current));
    }
    settle(level) {
        this.current = Math.max(level, this.min);
        this.state = 'stable';
        this.cleanCount = 0;
        this.onEvent(`[CONC] settled at ${this.current}`);
        this.save();
    }
    halve(reason) {
        this.current = Math.max(Math.floor(this.current / 2), this.min);
        this.consecutivePressure++;
        const backoffMs = Math.min(this.backoffBaseMs * Math.pow(2, this.consecutivePressure) + Math.floor(Math.random() * 200), 60_000);
        if (this.state !== 'backoff')
            this.stateBeforeBackoff = this.state;
        this.backoffUntil = Date.now() + backoffMs;
        this.state = 'backoff';
        this.cleanCount = 0;
        this.onEvent(`[CONC] ${reason} — halved to ${this.current}, backing off ${backoffMs}ms`);
    }
    backoffBriefly() {
        const ms = Math.min(400 + Math.floor(Math.random() * 400), 2000);
        if (this.state !== 'backoff')
            this.stateBeforeBackoff = this.state;
        this.backoffUntil = Date.now() + ms;
        this.state = 'backoff';
        this.cleanCount = 0;
    }
    onBatch(stats) {
        if (stats.rateLimited > 0) {
            this.hitRateLimit(stats);
            return;
        }
        if (stats.timeouts > 0 || stats.errors > 0) {
            const pct = (stats.errors + stats.timeouts) / Math.max(1, stats.calls);
            if (pct >= 0.25) {
                this.halve(`${stats.errors + stats.timeouts}/${stats.calls} errors`);
                return;
            }
        }
        if (stats.errors === 0 && stats.timeouts === 0)
            this.consecutivePressure = 0;
        this.latencies.push(stats.avgLatencyMs);
        if (this.latencies.length > 5)
            this.latencies.shift();
        if (this.state === 'discovering') {
            this.cleanCount += stats.calls;
            this.lastGood = Math.max(this.lastGood, this.current);
            if (this.cleanCount >= this.probeCalls)
                this.double();
        }
        else if (this.state === 'settling') {
            this.cleanCount += stats.calls;
            this.lastGood = Math.max(this.lastGood, this.current);
            if (this.cleanCount >= this.roundCalls())
                this.reprobeMidpoint();
        }
        else if (this.state === 'stable') {
            if (this.lastLatencyAvg > 0 && stats.avgLatencyMs > this.lastLatencyAvg * 1.5) {
                this.current = Math.max(Math.floor(this.current * 0.75), this.min);
                this.lastGood = Math.min(this.lastGood, this.current);
                this.onEvent(`[CONC] latency ${stats.avgLatencyMs.toFixed(0)}ms vs ${this.lastLatencyAvg.toFixed(0)}ms — stepped down to ${this.current}`);
            }
        }
        if (stats.avgLatencyMs > 0)
            this.lastLatencyAvg = stats.avgLatencyMs;
    }
    onError(err) {
        if (isRateLimitError(err)) {
            if (this.state === 'backoff')
                return;
            this.hitRateLimit();
            return;
        }
        if (isTimeoutError(err))
            this.halve('timeout hit');
    }
    save() {
        if (this.current <= 1 || RESERVED.has(this.model))
            return;
        withCacheLock(() => {
            const cache = loadConcurrencyCache();
            cache[this.model] = { level: this.current, when: Date.now() };
            saveConcurrencyCache(cache);
        });
    }
}
