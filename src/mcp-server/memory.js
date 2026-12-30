import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const RESERVED = new Set(['__proto__', 'prototype', 'constructor']);
const MAX_NAMESPACES = 64;
const MAX_KEYS_PER_NS = 1000;
const MAX_STORE_BYTES = 16 * 1024 * 1024;

function isReserved(name) {
  return RESERVED.has(String(name));
}

function reservedError(namespace, key) {
  if (isReserved(namespace)) return `reserved namespace name: ${String(namespace)}`;
  return isReserved(key) ? `reserved key name: ${String(key)}` : null;
}

function nsMap() {
  return Object.create(null);
}

function isExpired(entry, now = Date.now()) {
  return !!(entry && entry.ttlMs && now - entry.ts > entry.ttlMs);
}

function _alive(entry, now = Date.now()) {
  return !!entry && typeof entry === 'object' && !isExpired(entry, now);
}

function tokenize(text) {
  return String(text || '').toLowerCase().match(/[a-z0-9]{2,}/g) || [];
}

export class MemoryStore {
  static MAX_VALUE_BYTES = 256 * 1024;

  constructor(storePath) {
    this.path = storePath;
    this.data = { namespaces: nsMap() };
    this._load();
  }

  _load() {
    this.data = { namespaces: nsMap() };
    try {
      if (!fs.existsSync(this.path)) return;
      if (fs.statSync(this.path).size > MAX_STORE_BYTES) return;
      const raw = JSON.parse(fs.readFileSync(this.path, 'utf8'));
      const namespaces = nsMap();
      for (const [ns, entries] of Object.entries((raw && raw.namespaces) || {})) {
        if (Object.keys(namespaces).length >= MAX_NAMESPACES) break;
        if (isReserved(ns) || !entries || typeof entries !== 'object') continue;
        const map = nsMap();
        for (const [k, entry] of Object.entries(entries)) {
          if (Object.keys(map).length >= MAX_KEYS_PER_NS) break;
          if (!isReserved(k)) map[k] = entry;
        }
        namespaces[ns] = map;
      }
      this.data = { namespaces };
    } catch {
      this.data = { namespaces: nsMap() };
    }
  }

  _save() {
    const tmp = `${this.path}.${crypto.randomUUID()}.tmp`;
    try {
      const json = JSON.stringify(this.data, null, 2);
      if (Buffer.byteLength(json, 'utf8') > MAX_STORE_BYTES) return;
      fs.mkdirSync(path.dirname(this.path), { recursive: true, mode: 0o700 });
      fs.writeFileSync(tmp, json, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      fs.renameSync(tmp, this.path);
    } catch (err) {
      try { fs.unlinkSync(tmp); } catch {}
      console.warn('[MemoryStore] save failed:', err.message);
    }
  }

  _ns(ns, create = true) {
    if (isReserved(ns)) return null;
    const all = this.data.namespaces;
    if (!Object.prototype.hasOwnProperty.call(all, ns)) {
      if (!create || Object.keys(all).length >= MAX_NAMESPACES) return null;
      all[ns] = nsMap();
    }
    return all[ns];
  }

  set(namespace, key, value, { ttlMs } = {}) {
    const bad = reservedError(namespace, key);
    if (bad) return { ok: false, error: bad };
    let raw;
    try { raw = JSON.stringify(value); }
    catch (e) { return { ok: false, error: 'value not serializable: ' + e.message }; }
    if (raw && raw.length > MemoryStore.MAX_VALUE_BYTES) {
      return { ok: false, error: `value too large (${raw.length} bytes, max ${MemoryStore.MAX_VALUE_BYTES})` };
    }
    const n = this._ns(namespace);
    if (!n) return { ok: false, error: `namespace cap reached (${MAX_NAMESPACES})` };
    if (!Object.prototype.hasOwnProperty.call(n, key) && Object.keys(n).length >= MAX_KEYS_PER_NS) {
      return { ok: false, error: `namespace key cap reached (${MAX_KEYS_PER_NS})` };
    }
    n[key] = { value, ts: Date.now(), ttlMs: ttlMs || null, hash: _hash(value) };
    this._save();
    return { ok: true, key, namespace };
  }

  get(namespace, key) {
    if (isReserved(namespace) || isReserved(key)) return null;
    const n = this._ns(namespace, false);
    if (!n || !n[key]) return null;
    if (!_alive(n[key])) { delete n[key]; this._save(); return null; }
    return n[key].value;
  }

  has(namespace, key) {
    return this.get(namespace, key) !== null;
  }

  delete(namespace, key) {
    const bad = reservedError(namespace, key);
    if (bad) return { ok: false, error: bad, key, namespace };
    const n = this._ns(namespace, false);
    if (!n) return { ok: false, key, namespace };
    const had = Object.prototype.hasOwnProperty.call(n, key);
    if (had) { delete n[key]; this._save(); }
    return { ok: had, key, namespace };
  }

  list(namespace) {
    if (isReserved(namespace)) return [];
    const n = this._ns(namespace, false);
    if (!n) return [];
    const now = Date.now();
    return Object.keys(n).filter((k) => _alive(n[k], now)).map((k) => ({ key: k, ts: n[k].ts, ttlMs: n[k].ttlMs, hash: n[k].hash }));
  }

  search(namespace, query, limit = 10) {
    if (isReserved(namespace)) return [];
    const n = this._ns(namespace, false);
    if (!n) return [];
    const qToks = tokenize(query);
    const now = Date.now();
    const alive = [];
    for (const [k, entry] of Object.entries(n)) {
      if (_alive(entry, now)) alive.push({ key: k, entry });
    }
    if (!qToks.length) return alive.slice(0, limit).map(({ key, entry }) => ({ key, value: entry.value, ts: entry.ts, score: 1 }));
    const docs = alive.map(({ key, entry }) => {
      const toks = tokenize(key + ' ' + JSON.stringify(entry.value));
      const tf = new Map();
      for (let i = 0; i < toks.length; i++) tf.set(toks[i], (tf.get(toks[i]) || 0) + 1);
      return { key, entry, len: toks.length || 1, tf };
    });
    const avgLen = docs.length ? docs.reduce((s, d) => s + d.len, 0) / docs.length : 1;
    const df = new Map();
    for (let i = 0; i < docs.length; i++) {
      for (let j = 0; j < qToks.length; j++) {
        if (docs[i].tf.has(qToks[j])) df.set(qToks[j], (df.get(qToks[j]) || 0) + 1);
      }
    }
    const out = [];
    for (let i = 0; i < docs.length; i++) {
      const d = docs[i];
      let score = 0;
      for (let j = 0; j < qToks.length; j++) {
        const f = d.tf.get(qToks[j]) || 0;
        if (!f) continue;
        const hits = df.get(qToks[j]) || 1;
        const idf = Math.log(1 + (docs.length - hits + 0.5) / (hits + 0.5));
        score += idf * ((f * 2.2) / (f + 1.2 * (0.25 + (0.75 * d.len) / avgLen)));
      }
      if (score > 0) out.push({ key: d.key, value: d.entry.value, ts: d.entry.ts, score });
    }
    out.sort((a, b) => b.score - a.score);
    return out.slice(0, limit);
  }

  setDedup(namespace, key, value, opts) {
    const bad = reservedError(namespace, key);
    if (bad) return { ok: false, error: bad };
    let h;
    try { h = _hash(value); } catch (e) { return { ok: false, error: 'value not serializable: ' + e.message }; }
    const n = this._ns(namespace);
    if (!n) return { ok: false, error: `namespace cap reached (${MAX_NAMESPACES})` };
    const now = Date.now();
    for (const [k, entry] of Object.entries(n)) {
      if (_alive(entry, now) && entry.hash === h && k !== key) return { ok: true, deduped: true, existingKey: k };
    }
    return this.set(namespace, key, value, opts);
  }

  gc() {
    let removed = 0;
    const now = Date.now();
    for (const ns of Object.keys(this.data.namespaces)) {
      const n = this.data.namespaces[ns];
      if (!n || typeof n !== 'object') continue;
      for (const k of Object.keys(n)) {
        if (!_alive(n[k], now)) { delete n[k]; removed++; }
      }
    }
    if (removed) this._save();
    return { ok: true, removed };
  }
}

function _hash(v) {
  return crypto.createHash('sha256').update(JSON.stringify(v)).digest('hex');
}

function missing(args, ...keys) {
  const absent = keys.filter((k) => args[k] === undefined);
  return absent.length ? `missing required arg(s): ${absent.join(', ')}` : null;
}

export default {
  async deepthink_memory_set(args, ctx) {
    const err = missing(args, 'key', 'value');
    if (err) return { ok: false, error: err };
    const ns = args.namespace || 'default';
    return args.dedup ? ctx.memory.setDedup(ns, args.key, args.value, { ttlMs: args.ttlMs }) : ctx.memory.set(ns, args.key, args.value, { ttlMs: args.ttlMs });
  },
  async deepthink_memory_get(args, ctx) {
    const err = missing(args, 'key');
    if (err) return { ok: false, error: err };
    return { ok: true, value: ctx.memory.get(args.namespace || 'default', args.key) };
  },
  async deepthink_memory_search(args, ctx) {
    return { ok: true, results: ctx.memory.search(args.namespace || 'default', args.query, args.limit || 10) };
  },
  async deepthink_memory_list(args, ctx) {
    return { ok: true, keys: ctx.memory.list(args.namespace || 'default') };
  },
  async deepthink_memory_delete(args, ctx) {
    const err = missing(args, 'key');
    if (err) return { ok: false, error: err };
    return ctx.memory.delete(args.namespace || 'default', args.key);
  },
  async deepthink_memory_gc(_args, ctx) {
    return ctx.memory.gc();
  },
};