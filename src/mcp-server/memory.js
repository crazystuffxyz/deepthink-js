// src/mcp-server/memory.js
// persistent namespaced key-value store with ttl + content-hash dedup.
// drives cross-session state, "remember this", and caches expensive llm results.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

// these names sit on Object.prototype, never let a namespace or key use them
const RESERVED = new Set(['__proto__', 'prototype', 'constructor']);

function isReserved(name) {
  return RESERVED.has(String(name));
}

function reservedError(namespace, key) {
  if (isReserved(namespace)) return `reserved namespace name: ${String(namespace)}`;
  if (isReserved(key)) return `reserved key name: ${String(key)}`;
  return null;
}

function nsMap() {
  return Object.create(null);
}

function isExpired(entry, now = Date.now()) {
  return !!(entry && entry.ttlMs && now - entry.ts > entry.ttlMs);
}

// one freshness check so get/list/search/gc all agree
function _alive(entry, now = Date.now()) {
  return !!entry && typeof entry === 'object' && !isExpired(entry, now);
}

export class MemoryStore {
  // ~256kb of json per value — enough for agent notes, not whole files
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
      const raw = JSON.parse(fs.readFileSync(this.path, 'utf8'));
      const namespaces = nsMap();
      for (const [ns, entries] of Object.entries((raw && raw.namespaces) || {})) {
        if (isReserved(ns) || !entries || typeof entries !== 'object') continue;
        const map = nsMap();
        for (const [k, entry] of Object.entries(entries)) {
          if (isReserved(k)) continue;
          map[k] = entry;
        }
        namespaces[ns] = map;
      }
      this.data = { namespaces };
    } catch {
      this.data = { namespaces: nsMap() };
    }
  }

  _save() {
    try {
      fs.mkdirSync(path.dirname(this.path), { recursive: true });
      fs.writeFileSync(this.path, JSON.stringify(this.data, null, 2));
    } catch (err) {
      console.warn('[MemoryStore] save failed:', err.message);
    }
  }

  _ns(ns, create = true) {
    if (isReserved(ns)) return null;
    const all = this.data.namespaces;
    if (!Object.prototype.hasOwnProperty.call(all, ns)) {
      if (!create) return null;
      all[ns] = nsMap();
    }
    return all[ns];
  }

  set(namespace, key, value, { ttlMs } = {}) {
    const bad = reservedError(namespace, key);
    if (bad) return { ok: false, error: bad };
    // hard cap so a 50mb dump can't freeze the event loop on every save
    let raw;
    try {
      raw = JSON.stringify(value);
    } catch (e) {
      return { ok: false, error: 'value not serializable: ' + e.message };
    }
    if (raw && raw.length > MemoryStore.MAX_VALUE_BYTES) {
      return {
        ok: false,
        error: `value too large (${raw.length} bytes, max ${MemoryStore.MAX_VALUE_BYTES})`,
      };
    }
    const n = this._ns(namespace);
    n[key] = { value, ts: Date.now(), ttlMs: ttlMs || null, hash: _hash(value) };
    this._save();
    return { ok: true, key, namespace };
  }

  get(namespace, key) {
    if (isReserved(namespace) || isReserved(key)) return null;
    const n = this._ns(namespace, false);
    if (!n) return null;
    const entry = n[key];
    if (!entry) return null;
    if (!_alive(entry)) {
      delete n[key];
      this._save();
      return null;
    }
    return entry.value;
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
    if (had) {
      delete n[key];
      this._save();
    }
    return { ok: had, key, namespace };
  }

  list(namespace) {
    if (isReserved(namespace)) return [];
    const n = this._ns(namespace, false);
    if (!n) return [];
    const now = Date.now();
    return Object.keys(n)
      .filter((k) => _alive(n[k], now))
      .map((k) => ({
        key: k,
        ts: n[k].ts,
        ttlMs: n[k].ttlMs,
        hash: n[k].hash,
      }));
  }

  // substring "search" — real vector search would plug an embedding here.
  // good enough for short agent memory.
  search(namespace, query, limit = 10) {
    if (isReserved(namespace)) return [];
    const n = this._ns(namespace, false);
    if (!n) return [];
    const q = String(query || '').toLowerCase();
    const now = Date.now();
    const out = [];
    for (const [k, entry] of Object.entries(n)) {
      if (!_alive(entry, now)) continue;
      const hay = (k + ' ' + JSON.stringify(entry.value)).toLowerCase();
      if (!q || hay.includes(q)) {
        out.push({ key: k, value: entry.value, ts: entry.ts, score: q ? _score(hay, q) : 1 });
      }
    }
    out.sort((a, b) => b.score - a.score);
    return out.slice(0, limit);
  }

  // dedupe by content hash before storing
  setDedup(namespace, key, value, opts) {
    const bad = reservedError(namespace, key);
    if (bad) return { ok: false, error: bad };
    let h;
    try {
      h = _hash(value);
    } catch (e) {
      return { ok: false, error: 'value not serializable: ' + e.message };
    }
    const n = this._ns(namespace);
    const now = Date.now();
    for (const [k, entry] of Object.entries(n)) {
      if (!_alive(entry, now)) continue;
      if (entry.hash === h && k !== key) {
        return { ok: true, deduped: true, existingKey: k };
      }
    }
    return this.set(namespace, key, value, opts);
  }

  // sweep all expired entries
  gc() {
    let removed = 0;
    const now = Date.now();
    for (const ns of Object.keys(this.data.namespaces)) {
      const n = this.data.namespaces[ns];
      if (!n || typeof n !== 'object') continue;
      for (const k of Object.keys(n)) {
        if (!_alive(n[k], now)) {
          delete n[k];
          removed++;
        }
      }
    }
    if (removed) this._save();
    return { ok: true, removed };
  }
}

function _hash(v) {
  // sha256 fingerprint — not security-critical, avoids future deprecation noise
  return crypto.createHash('sha256').update(JSON.stringify(v)).digest('hex').slice(0, 12);
}

function _score(hay, q) {
  if (!q) return 1;
  let s = 0;
  let i = 0;
  while ((i = hay.indexOf(q, i)) !== -1) {
    s++;
    i += q.length;
  }
  return s;
}

// thin tool wrappers. each validates required args, then delegates to ctx.memory.
function missing(args, ...keys) {
  const absent = keys.filter((k) => args[k] === undefined);
  if (absent.length) return `missing required arg(s): ${absent.join(', ')}`;
  return null;
}

async function deepthink_memory_set(args, ctx) {
  const err = missing(args, 'key', 'value');
  if (err) return { ok: false, error: err };
  const namespace = args.namespace || 'default';
  if (args.dedup) return ctx.memory.setDedup(namespace, args.key, args.value, { ttlMs: args.ttlMs });
  return ctx.memory.set(namespace, args.key, args.value, { ttlMs: args.ttlMs });
}

async function deepthink_memory_get(args, ctx) {
  const err = missing(args, 'key');
  if (err) return { ok: false, error: err };
  return { ok: true, value: ctx.memory.get(args.namespace || 'default', args.key) };
}

async function deepthink_memory_search(args, ctx) {
  const namespace = args.namespace || 'default';
  return { ok: true, results: ctx.memory.search(namespace, args.query, args.limit || 10) };
}

async function deepthink_memory_list(args, ctx) {
  const namespace = args.namespace || 'default';
  return { ok: true, keys: ctx.memory.list(namespace) };
}

async function deepthink_memory_delete(args, ctx) {
  const err = missing(args, 'key');
  if (err) return { ok: false, error: err };
  return ctx.memory.delete(args.namespace || 'default', args.key);
}

async function deepthink_memory_gc(args, ctx) {
  return ctx.memory.gc();
}

export default {
  deepthink_memory_set,
  deepthink_memory_get,
  deepthink_memory_search,
  deepthink_memory_list,
  deepthink_memory_delete,
  deepthink_memory_gc,
};
