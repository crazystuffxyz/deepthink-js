import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { assertPublicUrl, safeHttpUrl } from '../internet/netGuard.js';
import type { TraceStore } from '../thinking/trace.js';
import { estimateTokens, normalizeAnswers, normalizeQuestions, validateQuestion, validateState } from './schemas.js';
import type { ChoiceAnswer, DecisionAnswer, DecisionProviderName, DecisionQuestion, DecisionResult, NoulAnswer, ScoreAnswer, ScoreQuestion } from './schemas.js';

export interface DecideOptions {
  state: any;
  questions: DecisionQuestion[] | Record<string, DecisionQuestion>;
  images?: string[];
  model?: string;
  provider?: DecisionProviderName;
  timeoutMs?: number;
  signal?: AbortSignal;
  baseUrl?: string;
  apiKey?: string;
  accountId?: string;
  maxRetries?: number;
  bypassCache?: boolean;
  maxPayloadBytes?: number;
  blockPrivateIps?: boolean;
  trace?: TraceStore;
  heuristic?: (state: any, questions: Record<string, DecisionQuestion>) => Record<string, DecisionAnswer> | null;
  calibrationPath?: string;
  onCalibration?: (rec: CalibrationRecord) => void;
}

export interface CalibrationRecord {
  ts: number;
  backend: string;
  model: string;
  latencyMs: number;
  predictedProb?: number;
  confidence: number;
  chosenConfig: string;
  actualOutcome: number | null;
  [k: string]: unknown;
}

export interface CalibrationSummary {
  n: number;
  meanBrier: number | null;
  meanConfidence: number | null;
  outcomesFilled: number;
}

const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const RESERVED = new Set(['__proto__', 'constructor', 'prototype']);

function isObj(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function putKey<T>(obj: Record<string, T>, key: string, value: T): void {
  if (RESERVED.has(key)) return;
  Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
}

function cloneDeep<T>(v: T, seen = new WeakSet<object>()): T {
  if (v === null || typeof v !== 'object') return v;
  if (seen.has(v as object)) return null as unknown as T;
  seen.add(v as object);
  if (Array.isArray(v)) {
    const arr = v.map((x) => cloneDeep(x, seen)) as unknown as T;
    seen.delete(v as object);
    return arr;
  }
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) putKey(out, k, cloneDeep(x, seen));
  seen.delete(v as object);
  return out as T;
}

function clamp01(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return n < 0 ? 0 : (n > 1 ? 1 : n);
}

function errMsg(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  if (typeof err === 'string') return err;
  try { return JSON.stringify(err); } catch { return String(err); }
}

function safeJson(v: unknown): string {
  try { return JSON.stringify(v) ?? ''; } catch { return String(v); }
}

function envStr(key: string): string {
  const v = process.env[key];
  return typeof v === 'string' ? v.trim() : '';
}

function envNum(key: string): number | null {
  const v = envStr(key);
  if (!v) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function pickPositive(supplied: unknown, fromEnv: number | null, fallback: number): number {
  if (typeof supplied === 'number' && Number.isFinite(supplied) && supplied > 0) return supplied;
  return fromEnv !== null && fromEnv > 0 ? fromEnv : fallback;
}

function checkCalPath(filePath: string): string {
  const s = String(filePath || '').trim();
  if (!s || s.includes('\0')) throw new Error('invalid calibration path');
  return resolve(s);
}

export function appendCalibration(filePath: string, rec: CalibrationRecord): void {
  const full = checkCalPath(filePath);
  const dir = dirname(full);
  if (dir && dir !== '.') mkdirSync(dir, { recursive: true, mode: 0o700 });
  appendFileSync(full, JSON.stringify(rec) + '\n', { encoding: 'utf8', mode: 0o600 });
}

export function readCalibration(filePath: string): CalibrationRecord[] {
  let text: string;
  try { text = readFileSync(checkCalPath(filePath), 'utf8'); } catch { return []; }
  const out: CalibrationRecord[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (!t) continue;
    try {
      const rec = JSON.parse(t);
      if (isObj(rec)) out.push(rec as CalibrationRecord);
    } catch {}
  }
  return out;
}

export function brierScore(preds: Array<{ p: number; y: number }>): number {
  if (!Array.isArray(preds)) return 0;
  let n = 0;
  let sum = 0;
  for (let i = 0; i < preds.length; i++) {
    const it = preds[i];
    if (!it || typeof it !== 'object') continue;
    const p = Number(it.p);
    const y = Number(it.y);
    if (!Number.isFinite(p) || !Number.isFinite(y)) continue;
    const d = p - y;
    sum += d * d;
    n++;
  }
  return n ? sum / n : 0;
}

export function calibrationSummary(records: CalibrationRecord[] | unknown): CalibrationSummary {
  const list = Array.isArray(records) ? (records as CalibrationRecord[]) : [];
  const preds: Array<{ p: number; y: number }> = [];
  let confSum = 0;
  let confN = 0;
  let outcomesFilled = 0;
  for (let i = 0; i < list.length; i++) {
    const r = list[i];
    if (!isObj(r)) continue;
    if (typeof r.confidence === 'number' && Number.isFinite(r.confidence)) { confSum += r.confidence; confN++; }
    const y = typeof r.actualOutcome === 'number' && Number.isFinite(r.actualOutcome) ? r.actualOutcome : null;
    if (y !== null) outcomesFilled++;
    const p = typeof r.predictedProb === 'number' && Number.isFinite(r.predictedProb) ? r.predictedProb : null;
    if (p !== null && y !== null) preds.push({ p, y });
  }
  return {
    n: list.length,
    meanBrier: preds.length ? brierScore(preds) : null,
    meanConfidence: confN ? confSum / confN : null,
    outcomesFilled,
  };
}

function buildCalibrationRecord(result: DecisionResult): CalibrationRecord {
  const entries = Object.values(result.answers || {});
  let confSum = 0;
  let confN = 0;
  let choiceProb: number | undefined;
  let noulProb: number | undefined;
  for (let i = 0; i < entries.length; i++) {
    const a = entries[i];
    if (!a) continue;
    if (a.type === 'noul') {
      const p = clamp01(a.noul);
      confSum += Math.max(p, 1 - p);
      confN++;
      if (noulProb === undefined) noulProb = p;
    } else if (a.type === 'choice') {
      confSum += clamp01(typeof a.confidence === 'number' ? a.confidence : 0);
      confN++;
      if (choiceProb === undefined && a.probabilities && typeof a.probabilities[a.choice] === 'number') {
        choiceProb = clamp01(a.probabilities[a.choice]);
      }
    } else if (a.type === 'score') {
      confSum += clamp01(typeof a.confidence === 'number' ? a.confidence : 0);
      confN++;
    }
  }
  const predicted = choiceProb !== undefined ? choiceProb : noulProb;
  const rec: CalibrationRecord = {
    ts: Date.now(),
    backend: result.backend,
    model: result.model,
    latencyMs: result.latencyMs,
    confidence: confN ? confSum / confN : 0,
    chosenConfig: safeJson(result.answers || {}),
    actualOutcome: null,
  };
  if (predicted !== undefined && Number.isFinite(predicted)) rec.predictedProb = predicted;
  return rec;
}

function recordCalibration(opts: DecideOptions, result: DecisionResult): void {
  try {
    const rec = buildCalibrationRecord(result);
    if (typeof opts?.onCalibration === 'function') {
      try { opts.onCalibration(rec); } catch {}
    }
    const calPath = (typeof opts?.calibrationPath === 'string' && opts.calibrationPath.trim()) || envStr('DEEPTHINK_DECISION_CALIBRATION');
    if (calPath) {
      try { appendCalibration(calPath, rec); } catch {}
    }
  } catch {}
}

const DEFAULT_CACHE_TTL_MS = 300_000;
const DEFAULT_CACHE_MAX = 256;

function canonicalJson(v: unknown): string {
  if (v === null) return 'null';
  const t = typeof v;
  if (t === 'number') return Number.isFinite(v as number) ? String(v) : 'null';
  if (t === 'boolean') return v ? 'true' : 'false';
  if (t === 'string') return JSON.stringify(v);
  if (t === 'bigint') return JSON.stringify(String(v));
  if (t !== 'object') return 'null';
  if (Array.isArray(v)) return '[' + v.map((x) => (x === undefined ? 'null' : canonicalJson(x))).join(',') + ']';
  const obj = v as Record<string, unknown>;
  const keys = Object.keys(obj).filter((k) => obj[k] !== undefined && typeof obj[k] !== 'function' && typeof obj[k] !== 'symbol').sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(obj[k])).join(',') + '}';
}

export function decisionCacheKey(input: { state: unknown; questions: DecisionQuestion[] | Record<string, DecisionQuestion>; model?: string; provider?: string; images?: string[] }): string {
  let qMap: Record<string, DecisionQuestion> = {};
  try { qMap = normalizeQuestions(input.questions); }
  catch {
    if (isObj(input.questions) && !Array.isArray(input.questions)) qMap = input.questions as Record<string, DecisionQuestion>;
  }
  const ids = Object.keys(qMap).sort();
  const payload: Record<string, unknown> = {
    state: input.state,
    questions: ids.map((id) => [id, qMap[id]]),
    model: input.model ?? '',
    provider: input.provider ?? '',
  };
  if (Array.isArray(input.images) && input.images.length) payload.images = input.images;
  let text: string;
  try { text = canonicalJson(payload); } catch { text = String(payload.state) + ids.join(','); }
  return createHash('sha256').update(text).digest('hex');
}

export class DecisionCache {
  private store = new Map<string, { value: DecisionResult; expiresAt: number }>();
  private ttlOverride: number | null;
  readonly maxEntries: number;

  constructor(opts: { ttlMs?: number; maxEntries?: number } = {}) {
    this.ttlOverride = typeof opts.ttlMs === 'number' && Number.isFinite(opts.ttlMs) && opts.ttlMs >= 0 ? opts.ttlMs : null;
    this.maxEntries = typeof opts.maxEntries === 'number' && Number.isFinite(opts.maxEntries) && opts.maxEntries > 0 ? Math.floor(opts.maxEntries) : DEFAULT_CACHE_MAX;
  }

  get ttlMs(): number {
    if (this.ttlOverride !== null) return this.ttlOverride;
    const raw = process.env.DEEPTHINK_DECISION_CACHE_TTL_MS;
    if (raw != null && raw.trim() !== '') {
      const n = Number(raw);
      if (Number.isFinite(n) && n >= 0) return n;
    }
    return DEFAULT_CACHE_TTL_MS;
  }

  get size(): number { return this.store.size; }

  get(key: string): DecisionResult | null {
    const hit = this.store.get(key);
    if (!hit) return null;
    if (Date.now() >= hit.expiresAt) { this.store.delete(key); return null; }
    this.store.delete(key);
    this.store.set(key, hit);
    return cloneDeep(hit.value);
  }

  set(key: string, value: DecisionResult): void {
    if (this.ttlMs <= 0) return;
    this.store.delete(key);
    this.store.set(key, { value: cloneDeep(value), expiresAt: Date.now() + this.ttlMs });
    while (this.store.size > this.maxEntries) {
      const oldest = this.store.keys().next();
      if (oldest.done) break;
      this.store.delete(oldest.value);
    }
  }

  delete(key: string): boolean { return this.store.delete(key); }
  clear(): void { this.store.clear(); }
}

export const decisionCache = new DecisionCache();
export function resetDecisionCache(): void { decisionCache.clear(); }

class DecisionError extends Error {
  status: number | null;
  retryable: boolean;
  timeout: boolean;
  aborted: boolean;
  constructor(message: string, opts: { status?: number | null; retryable?: boolean; timeout?: boolean; aborted?: boolean } = {}) {
    super(message);
    this.name = 'DecisionError';
    this.status = opts.status ?? null;
    this.retryable = opts.retryable ?? false;
    this.timeout = opts.timeout ?? false;
    this.aborted = opts.aborted ?? false;
  }
}

function extractErrorMessage(text: string): string {
  const t = (text || '').trim();
  if (!t) return 'empty response';
  try {
    const j = JSON.parse(t);
    if (isObj(j)) {
      if (typeof j.error === 'string' && j.error) return j.error;
      if (isObj(j.error) && typeof j.error.message === 'string' && j.error.message) {
        return j.error.code != null ? `${j.error.code}: ${j.error.message}` : j.error.message;
      }
      if (typeof j.message === 'string' && j.message) return j.message;
      if (Array.isArray(j.errors) && j.errors.length) {
        return j.errors.map((e: unknown) => {
          if (typeof e === 'string') return e;
          if (isObj(e) && typeof e.message === 'string') return e.code != null ? `${e.code}: ${e.message}` : e.message;
          return safeJson(e);
        }).join('; ');
      }
    }
  } catch {}
  return t.slice(0, 300);
}

async function readTextCapped(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) return await res.text();
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new DecisionError(`response too large (> ${maxBytes} bytes)`, { retryable: false });
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks).toString('utf8');
  } catch (err) {
    await reader.cancel().catch(() => {});
    throw err;
  }
}

async function postOnce(url: string, bodyText: string, headers: Record<string, string>, timeoutMs: number, outer?: AbortSignal, blockPrivate?: boolean): Promise<{ status: number; text: string }> {
  if (!safeHttpUrl(url)) throw new DecisionError(`blocked or invalid url: ${url}`, { retryable: false });
  if (blockPrivate) await assertPublicUrl(url);
  if (outer?.aborted) throw new DecisionError('aborted by caller', { aborted: true });
  const ctrl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; ctrl.abort(); }, Math.max(1, timeoutMs));
  const onAbort = () => ctrl.abort();
  if (outer) outer.addEventListener('abort', onAbort, { once: true });
  try {
    const res = await fetch(url, { method: 'POST', headers, body: bodyText, signal: ctrl.signal });
    return { status: res.status, text: await readTextCapped(res, MAX_RESPONSE_BYTES) };
  } catch (err) {
    if (err instanceof DecisionError) throw err;
    if (outer?.aborted) throw new DecisionError('aborted by caller', { aborted: true });
    if (timedOut) throw new DecisionError(`timeout after ${timeoutMs}ms`, { timeout: true, retryable: true });
    throw new DecisionError(`network error: ${errMsg(err)}`, { retryable: true });
  } finally {
    clearTimeout(timer);
    if (outer) outer.removeEventListener('abort', onAbort);
  }
}

async function postJson(url: string, bodyText: string, headers: Record<string, string>, timeoutMs: number, maxRetries: number, outer: AbortSignal | undefined, label: string, blockPrivate?: boolean): Promise<unknown> {
  const attempts = 1 + Math.max(0, Math.floor(maxRetries));
  let last: DecisionError | null = null;
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await postOnce(url, bodyText, headers, timeoutMs, outer, blockPrivate);
      if (res.status >= 200 && res.status < 300) {
        try { return JSON.parse(res.text); }
        catch { throw new DecisionError(`${label}: invalid JSON response`, { status: res.status, retryable: false }); }
      }
      throw new DecisionError(`${label} HTTP ${res.status}: ${extractErrorMessage(res.text)}`, { status: res.status, retryable: res.status >= 500 });
    } catch (err) {
      const de = err instanceof DecisionError ? err : new DecisionError(errMsg(err), { retryable: true });
      last = de;
      if (!de.retryable || de.aborted || outer?.aborted || i === attempts - 1) throw de;
    }
  }
  throw last ?? new DecisionError(`${label}: request failed`, { retryable: false });
}

interface DiscoveryHit { ok: boolean; models: string[]; model: string | null }
const discoveryCache = new Map<string, { at: number; models: string[]; model: string | null }>();
const discoveryFailures = new Map<string, number>();
const DISCOVERY_TTL_MS = 60_000;
const DISCOVERY_FAIL_TTL_MS = 30_000;
const DISCOVERY_PREFERRED = ['clef-2:cloud', 'clef:cloud', 'clef-2', 'clef-flash', 'clef'];
let discoveryFailTtlOverride: number | null = null;

export function setDecisionDiscoveryFailTtlMs(ms: number | null): void {
  discoveryFailTtlOverride = typeof ms === 'number' && Number.isFinite(ms) && ms >= 0 ? ms : null;
}

function discoveryFailTtlMs(): number {
  return discoveryFailTtlOverride ?? DISCOVERY_FAIL_TTL_MS;
}

function markDiscoveryFailure(host: string): void {
  discoveryCache.delete(host);
  discoveryFailures.set(host, Date.now());
  while (discoveryFailures.size > 8) {
    const oldest = discoveryFailures.keys().next();
    if (oldest.done) break;
    discoveryFailures.delete(oldest.value);
  }
}

async function discoverOllama(host: string, timeoutMs: number, outer?: AbortSignal, blockPrivate?: boolean): Promise<DiscoveryHit> {
  const hit = discoveryCache.get(host);
  if (hit && Date.now() - hit.at < DISCOVERY_TTL_MS) {
    discoveryCache.delete(host);
    discoveryCache.set(host, hit);
    return { ok: true, models: hit.models, model: hit.model };
  }
  const failedAt = discoveryFailures.get(host);
  if (failedAt !== undefined) {
    const failTtl = discoveryFailTtlMs();
    if (failTtl > 0 && Date.now() - failedAt < failTtl) return { ok: false, models: [], model: null };
    discoveryFailures.delete(host);
  }
  if (outer?.aborted || !safeHttpUrl(host)) return { ok: false, models: [], model: null };
  if (blockPrivate) {
    try { await assertPublicUrl(host); } catch { return { ok: false, models: [], model: null }; }
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), Math.max(1, timeoutMs));
  const onAbort = () => ctrl.abort();
  outer?.addEventListener('abort', onAbort, { once: true });
  try {
    const res = await fetch(`${host}/api/tags`, { method: 'GET', signal: ctrl.signal });
    const text = await readTextCapped(res, MAX_RESPONSE_BYTES);
    if (res.status < 200 || res.status >= 300) { markDiscoveryFailure(host); return { ok: false, models: [], model: null }; }
    const json = JSON.parse(text) as unknown;
    const list = isObj(json) && Array.isArray(json.models) ? json.models : [];
    const names: string[] = [];
    for (let i = 0; i < list.length; i++) {
      const m = list[i];
      if (!isObj(m)) continue;
      const name = typeof m.name === 'string' && m.name ? m.name : (typeof m.model === 'string' && m.model ? m.model : '');
      const caps = Array.isArray(m.capabilities) ? m.capabilities : [];
      if (name && caps.includes('decision')) names.push(name);
    }
    const model = DISCOVERY_PREFERRED.find((p) => names.includes(p)) ?? names[0] ?? null;
    discoveryCache.delete(host);
    discoveryCache.set(host, { at: Date.now(), models: names, model });
    discoveryFailures.delete(host);
    while (discoveryCache.size > 8) {
      const oldest = discoveryCache.keys().next();
      if (oldest.done) break;
      discoveryCache.delete(oldest.value);
    }
    return { ok: true, models: names, model };
  } catch {
    if (!outer?.aborted) markDiscoveryFailure(host);
    return { ok: false, models: [], model: null };
  } finally {
    clearTimeout(timer);
    outer?.removeEventListener('abort', onAbort);
  }
}

export function resetDecisionDiscoveryCache(): void {
  discoveryCache.clear();
  discoveryFailures.clear();
}

const PROVIDER_NAMES: DecisionProviderName[] = ['ollama', 'cloudflare', 'openrouter', 'typesafe', 'compat', 'heuristic'];

function ollamaHost(baseUrl?: string): string {
  const raw = (typeof baseUrl === 'string' && baseUrl.trim()) || envStr('OLLAMA_HOST') || 'http://localhost:11434';
  const h = /^https?:\/\//i.test(raw) ? raw : `http://${raw}`;
  return h.replace(/\/api\/?$/i, '').replace(/\/+$/, '');
}

function stripBase(raw: string): string {
  return String(raw || '').trim().replace(/\/+$/, '');
}

function isLocalBase(base: string): boolean {
  const raw = String(base || '').trim();
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`;
  try {
    const h = new URL(candidate).hostname.toLowerCase();
    return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]' || h === '0.0.0.0';
  } catch {
    return false;
  }
}

const CLOUDFLARE_DEFAULT_MODEL = 'clef-2';
const OPENROUTER_DEFAULT_MODEL = 'cloudflare/clef-flash';

function shortCloudflareModel(model: string): string {
  return String(model || '').trim().replace(/^@cf\/cloudflare\//i, '').replace(/:cloud$/i, '').replace(/-cloud$/i, '') || CLOUDFLARE_DEFAULT_MODEL;
}

function inferProvider(model: string): DecisionProviderName | null {
  const m = model.trim();
  if (/^@cf\//i.test(m)) return 'cloudflare';
  if (m.includes('/')) return 'openrouter';
  return m.includes(':') ? 'ollama' : null;
}

function hasCloudflareCreds(opts: DecideOptions): boolean {
  const optKey = typeof opts.apiKey === 'string' ? opts.apiKey.trim() : '';
  const optAccount = typeof opts.accountId === 'string' ? opts.accountId.trim() : '';
  return !!(optAccount || envStr('CLOUDFLARE_ACCOUNT_ID')) && !!(optKey || envStr('CLOUDFLARE_API_TOKEN'));
}

async function resolveTarget(opts: DecideOptions, timeoutMs: number, signal?: AbortSignal): Promise<{ provider: DecisionProviderName; model: string } | { error: string }> {
  const explicitModel = (typeof opts.model === 'string' && opts.model.trim()) || envStr('DEEPTHINK_DECISION_MODEL');
  const rawProvider = (typeof opts.provider === 'string' && opts.provider.trim()) || envStr('DEEPTHINK_DECISION_PROVIDER');
  if (rawProvider) {
    const p = rawProvider.trim().toLowerCase();
    if (!(PROVIDER_NAMES as string[]).includes(p)) return { error: `unknown decision provider: ${rawProvider}` };
    const provider = p as DecisionProviderName;
    if (provider === 'heuristic') return { provider, model: 'heuristic' };
    if (provider === 'ollama') {
      if (explicitModel) return { provider, model: explicitModel };
      const host = ollamaHost(opts.baseUrl);
      const disc = await discoverOllama(host, Math.min(timeoutMs, 2000), signal, opts.blockPrivateIps);
      if (disc.model) return { provider, model: disc.model };
      return { error: disc.ok ? `ollama: no decision-capable model on daemon at ${host}` : `ollama: daemon unreachable at ${host}` };
    }
    if (provider === 'cloudflare') return { provider, model: explicitModel || CLOUDFLARE_DEFAULT_MODEL };
    if (provider === 'openrouter') return { provider, model: explicitModel || OPENROUTER_DEFAULT_MODEL };
    return { provider, model: explicitModel || 'clef-2:cloud' };
  }
  if (explicitModel) {
    const inferred = inferProvider(explicitModel);
    if (inferred) return { provider: inferred, model: explicitModel };
    return { provider: hasCloudflareCreds(opts) ? 'cloudflare' : 'ollama', model: explicitModel };
  }
  const host = ollamaHost(opts.baseUrl);
  const disc = await discoverOllama(host, Math.min(timeoutMs, 2000), signal, opts.blockPrivateIps);
  if (disc.ok && disc.model) return { provider: 'ollama', model: disc.model };
  if (hasCloudflareCreds(opts)) return { provider: 'cloudflare', model: CLOUDFLARE_DEFAULT_MODEL };
  if ((typeof opts.apiKey === 'string' && opts.apiKey.trim()) || envStr('OPENROUTER_API_KEY')) {
    return { provider: 'openrouter', model: OPENROUTER_DEFAULT_MODEL };
  }
  return { error: 'no decision provider available' };
}

const POSITIVE_RE = /\b(yes|true|correct|valid|safe|healthy|good|works|working|success|successful|pass|passed|ok|clean|present|supports?|contains?)\b/gi;
const NEGATIVE_RE = /\b(no|not|false|incorrect|invalid|unsafe|unhealthy|bad|broken|wrong|fail|fails|failed|failure|error|errors|crash|crashes|crashed|missing|absent)\b/gi;

function heuristicNoul(instructions: string): number {
  const pos = (instructions.match(POSITIVE_RE) || []).length;
  const neg = (instructions.match(NEGATIVE_RE) || []).length;
  return pos > neg ? 0.7 : (neg > pos ? 0.3 : 0.5);
}

export function heuristicAnswers(_state: any, questions: DecisionQuestion[] | Record<string, DecisionQuestion>): Record<string, DecisionAnswer> | null {
  let map: Record<string, DecisionQuestion>;
  try { map = normalizeQuestions(questions); } catch { return null; }
  const out: Record<string, DecisionAnswer> = {};
  for (const [id, q] of Object.entries(map)) {
    if (!isObj(q)) return null;
    const text = typeof q.instructions === 'string' ? q.instructions : '';
    if (q.type === 'noul') {
      putKey(out, id, { type: 'noul', noul: heuristicNoul(text) } as NoulAnswer);
    } else if (q.type === 'choice') {
      const keys = isObj(q.criteria) ? Object.keys(q.criteria) : [];
      if (!keys.length) return null;
      const p = 1 / keys.length;
      const probs: Record<string, number> = {};
      for (let i = 0; i < keys.length; i++) putKey(probs, keys[i], p);
      putKey(out, id, { type: 'choice', choice: keys[0]!, probabilities: probs, confidence: keys.length > 1 ? 0 : 1 } as ChoiceAnswer);
    } else if (q.type === 'score') {
      const crit = Array.isArray(q.criteria) ? q.criteria : [];
      if (!crit.length) return null;
      const p = 1 / crit.length;
      const legend: Record<string, string> = {};
      const probs: Record<string, number> = {};
      for (let i = 0; i < crit.length; i++) {
        putKey(legend, String(i), String(crit[i]));
        putKey(probs, String(i), p);
      }
      putKey(out, id, { type: 'score', score: (crit.length - 1) / 2, legend, probabilities: probs, confidence: crit.length > 1 ? 0 : 1 } as ScoreAnswer);
    } else {
      return null;
    }
  }
  return out;
}

function computeHeuristicAnswers(opts: DecideOptions, state: unknown, questionsMap: Record<string, DecisionQuestion>): Record<string, DecisionAnswer> | null {
  if (typeof opts?.heuristic === 'function') {
    try {
      const raw = opts.heuristic(state, questionsMap);
      if (raw && typeof raw === 'object') {
        const norm = normalizeAnswers(raw, questionsMap);
        if (norm) return norm;
      }
    } catch {}
  }
  try { return heuristicAnswers(state, questionsMap); } catch { return null; }
}

interface WireQuestion { type: 'noul' | 'choice' | 'score'; instructions: unknown; criteria?: unknown }
interface PreparedQuestions { mode: 'default' | 'nimble' | 'tev1'; wireQuestions: Record<string, WireQuestion>; scoreSources: Map<string, ScoreQuestion> }

function toWireQuestion(q: DecisionQuestion): WireQuestion {
  const w: WireQuestion = { type: q.type, instructions: q.instructions };
  if (q.type === 'noul') { if (q.criteria && typeof q.criteria === 'object') w.criteria = q.criteria; }
  else w.criteria = q.criteria;
  return w;
}

function prepareForModel(model: string, questions: Record<string, DecisionQuestion>, quirks: boolean): PreparedQuestions {
  const isNimble = quirks && /nimble/i.test(model);
  const isTev = quirks && !isNimble && /tev1/i.test(model);
  const out: PreparedQuestions = { mode: isNimble ? 'nimble' : (isTev ? 'tev1' : 'default'), wireQuestions: {}, scoreSources: new Map() };
  for (const [id, q] of Object.entries(questions)) {
    if ((isNimble || isTev) && q.type === 'choice' && isObj(q.criteria) && Object.keys(q.criteria).length > 26) {
      throw new DecisionError(`question "${id}": choice criteria exceeds 26 options for ${isNimble ? 'nimble' : 'tev1'}`, { retryable: false });
    }
    if (isTev && q.type === 'score') {
      const crit: Record<string, string> = {};
      q.criteria.forEach((c, i) => putKey(crit, `l${i}`, c));
      putKey(out.wireQuestions, id, { type: 'choice', instructions: q.instructions, criteria: crit });
      out.scoreSources.set(id, q);
    } else {
      putKey(out.wireQuestions, id, toWireQuestion(q));
    }
  }
  return out;
}

function choiceToScore(raw: unknown, q: ScoreQuestion): unknown {
  if (!isObj(raw) || raw.type === 'score') return raw;
  const n = q.criteria.length;
  const src = isObj(raw.probabilities) ? raw.probabilities : {};
  const probs: Record<string, number> = {};
  let score = 0;
  for (let i = 0; i < n; i++) {
    const v = src[`l${i}`];
    const p = typeof v === 'number' && Number.isFinite(v) ? clamp01(v) : 0;
    putKey(probs, String(i), p);
    score += i * p;
  }
  if (Object.values(probs).every((p) => p === 0)) {
    const m = typeof raw.choice === 'string' ? /^l(\d+)$/.exec(raw.choice) : null;
    const idx = m ? Math.max(0, Math.min(n - 1, Number(m[1]))) : 0;
    putKey(probs, String(idx), 1);
    score = idx;
  }
  const legend: Record<string, string> = {};
  q.criteria.forEach((c, i) => putKey(legend, String(i), c));
  const out: Record<string, unknown> = { type: 'score', score, legend, probabilities: probs };
  if (typeof raw.confidence === 'number' && Number.isFinite(raw.confidence)) out.confidence = clamp01(raw.confidence);
  return out;
}

function chunkQuestionMaps(entries: Array<[string, WireQuestion]>, makeBody: (subset: Record<string, WireQuestion>) => Record<string, unknown>, maxPayloadBytes: number, maxPerChunk: number): Array<{ ids: string[]; text: string }> {
  const chunks: Array<{ ids: string[]; text: string }> = [];
  const baseBytes = Buffer.byteLength(JSON.stringify(makeBody({})), 'utf8');
  let ids: string[] = [];
  let subset: Record<string, WireQuestion> = {};
  let curBytes = baseBytes;
  const flush = () => {
    if (!ids.length) return;
    chunks.push({ ids, text: JSON.stringify(makeBody(subset)) });
    ids = [];
    subset = {};
    curBytes = baseBytes;
  };
  for (let i = 0; i < entries.length; i++) {
    const [id, q] = entries[i];
    const entryBytes = Buffer.byteLength(JSON.stringify(id) + ':' + JSON.stringify(q), 'utf8');
    const sep = ids.length > 0 ? 1 : 0;
    if (curBytes + sep + entryBytes > maxPayloadBytes) {
      if (!ids.length) throw new DecisionError(`payload_too_large: ${baseBytes + entryBytes} > ${maxPayloadBytes}`, { retryable: false });
      flush();
      if (baseBytes + entryBytes > maxPayloadBytes) throw new DecisionError(`payload_too_large: ${baseBytes + entryBytes} > ${maxPayloadBytes}`, { retryable: false });
      ids = [id];
      putKey(subset, id, q);
      curBytes = baseBytes + entryBytes;
      if (ids.length >= maxPerChunk) flush();
      continue;
    }
    ids.push(id);
    putKey(subset, id, q);
    curBytes += sep + entryBytes;
    if (ids.length >= maxPerChunk) flush();
  }
  flush();
  return chunks;
}

interface CallContext {
  provider: DecisionProviderName;
  model: string;
  state: unknown;
  questionsMap: Record<string, DecisionQuestion>;
  prepared: PreparedQuestions;
  images?: string[];
  timeoutMs: number;
  maxRetries: number;
  maxPayloadBytes: number;
  blockPrivateIps?: boolean;
  signal?: AbortSignal;
  baseUrl?: string;
  apiKey?: string;
  accountId?: string;
}

interface BackendOutcome { model: string; answers: Record<string, unknown>; inputTokens: number | null }
interface ParsedEnvelope { answers: Record<string, unknown>; model: string | null; inputTokens: number | null }

function numOrNull(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function parseSystemOneEnvelope(json: unknown, label: string): ParsedEnvelope {
  if (!isObj(json)) throw new DecisionError(`${label}: response is not an object`, { retryable: false });
  let answers: unknown = json.answers;
  let inner: Record<string, unknown> | null = null;
  if (!isObj(answers) && isObj(json.response)) {
    inner = json.response;
    if (isObj(inner.answers)) answers = inner.answers;
  }
  if (!isObj(answers)) throw new DecisionError(`${label}: missing answers`, { retryable: false });
  const model = typeof json.model === 'string' && json.model
    ? json.model
    : (inner && typeof inner.model === 'string' && inner.model ? inner.model : null);
  const usage = isObj(json.usage) ? json.usage : (inner && isObj(inner.usage) ? inner.usage : null);
  return { answers, model, inputTokens: usage ? (numOrNull(usage.input_tokens) ?? numOrNull(usage.prompt_tokens)) : null };
}

function parseCloudflareEnvelope(json: unknown): ParsedEnvelope {
  if (!isObj(json)) throw new DecisionError('cloudflare: response is not an object', { retryable: false });
  if (json.success === false) throw new DecisionError(`cloudflare: ${extractErrorMessage(JSON.stringify(json))}`, { retryable: false });
  const result: Record<string, unknown> = isObj(json.result) ? json.result : json;
  let answers: unknown = result.answers;
  let inner: Record<string, unknown> | null = null;
  let model = typeof result.model === 'string' && result.model ? result.model : (typeof json.model === 'string' && json.model ? json.model : null);
  if (!isObj(answers) && result.response !== undefined) {
    let resp: unknown = result.response;
    if (typeof resp === 'string') {
      try { resp = JSON.parse(resp); } catch { throw new DecisionError('cloudflare: unparseable response string', { retryable: false }); }
    }
    if (isObj(resp)) {
      inner = resp;
      answers = isObj(resp.answers) ? resp.answers : resp;
      if (!model && typeof resp.model === 'string' && resp.model) model = resp.model;
    }
  }
  if (!isObj(answers)) throw new DecisionError('cloudflare: missing answers', { retryable: false });
  const usage = isObj(result.usage) ? result.usage : (isObj(json.usage) ? json.usage : (inner && isObj(inner.usage) ? inner.usage : null));
  return { answers, model, inputTokens: usage ? (numOrNull(usage.input_tokens) ?? numOrNull(usage.prompt_tokens)) : null };
}

async function sendQuestions(
  ctx: CallContext,
  cfg: { label: string; url: string; headers: Record<string, string>; maxPerChunk: number; defaultModel: string; makeBody: (subset: Record<string, WireQuestion>) => Record<string, unknown>; parse: (json: unknown) => ParsedEnvelope }
): Promise<BackendOutcome> {
  const chunks = chunkQuestionMaps(Object.entries(ctx.prepared.wireQuestions), cfg.makeBody, ctx.maxPayloadBytes, cfg.maxPerChunk);
  const results = await Promise.allSettled(
    chunks.map((c) => postJson(cfg.url, c.text, cfg.headers, ctx.timeoutMs, ctx.maxRetries, ctx.signal, cfg.label, ctx.blockPrivateIps))
  );
  let firstErr: unknown = null;
  const parsed: Array<{ chunk: { ids: string[]; text: string }; env: ParsedEnvelope }> = [];
  for (let i = 0; i < results.length; i++) {
    const r = results[i]!;
    if (r.status === 'rejected') { if (firstErr === null) firstErr = r.reason; continue; }
    try { parsed.push({ chunk: chunks[i]!, env: cfg.parse(r.value) }); }
    catch (er) { if (firstErr === null) firstErr = er; }
  }
  if (firstErr !== null) throw firstErr;
  const merged: Record<string, unknown> = {};
  let model = cfg.defaultModel;
  let tokens: number | null = null;
  for (let i = 0; i < parsed.length; i++) {
    const { chunk, env } = parsed[i];
    if (env.model) model = env.model;
    if (typeof env.inputTokens === 'number') tokens = (tokens ?? 0) + env.inputTokens;
    for (let j = 0; j < chunk.ids.length; j++) {
      const id = chunk.ids[j];
      if (env.answers && hasOwn(env.answers, id)) putKey(merged, id, env.answers[id]);
    }
  }
  return { model, answers: merged, inputTokens: tokens };
}

function makeWireBody(ctx: CallContext, subset: Record<string, WireQuestion>, opts: { keepAlive: boolean; state: unknown }): Record<string, unknown> {
  const body: Record<string, unknown> = { model: ctx.model, state: opts.state, questions: subset };
  if (opts.keepAlive) body.keep_alive = '5m';
  return body;
}

function openrouterState(state: unknown, images?: string[]): unknown {
  if (!Array.isArray(images)) return state;
  const urls = images.filter((u): u is string => typeof u === 'string' && u.length > 0);
  if (!urls.length) return state;
  const parts: unknown[] = Array.isArray(state) ? state.slice() : [state];
  for (let i = 0; i < urls.length; i++) parts.push({ type: 'image_url', image_url: { url: urls[i] } });
  return parts;
}

async function callBackend(ctx: CallContext): Promise<BackendOutcome> {
  const p = ctx.provider;
  if (p === 'cloudflare') {
    const accountId = (typeof ctx.accountId === 'string' && ctx.accountId.trim()) || envStr('CLOUDFLARE_ACCOUNT_ID');
    const token = (typeof ctx.apiKey === 'string' && ctx.apiKey.trim()) || envStr('CLOUDFLARE_API_TOKEN');
    if (!accountId || !token) throw new DecisionError('cloudflare: missing account id or api token', { retryable: false });
    const base = stripBase(ctx.baseUrl || 'https://api.cloudflare.com/client/v4');
    const short = shortCloudflareModel(ctx.model);
    const url = `${base}/accounts/${encodeURIComponent(accountId)}/ai/run/@cf/cloudflare/${encodeURIComponent(short)}`;
    return sendQuestions(ctx, {
      label: 'cloudflare',
      url,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      maxPerChunk: 64,
      defaultModel: short,
      makeBody: (subset) => {
        const body: Record<string, unknown> = { model: short, state: ctx.state, questions: subset };
        if (Array.isArray(ctx.images) && ctx.images.length) body.images = ctx.images;
        return body;
      },
      parse: parseCloudflareEnvelope,
    });
  }
  if (p === 'ollama' || p === 'openrouter' || p === 'typesafe' || p === 'compat') {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    let url: string;
    let keepAlive = false;
    let state: unknown = ctx.state;
    if (p === 'ollama') {
      url = `${ollamaHost(ctx.baseUrl)}/v1/systemone`;
      keepAlive = true;
    } else if (p === 'openrouter') {
      const key = (typeof ctx.apiKey === 'string' && ctx.apiKey.trim()) || envStr('OPENROUTER_API_KEY');
      if (!key) throw new DecisionError('openrouter: missing OPENROUTER_API_KEY', { retryable: false });
      url = `${stripBase(ctx.baseUrl || 'https://openrouter.ai/api')}/v1/decisions`;
      headers.authorization = `Bearer ${key}`;
      state = openrouterState(ctx.state, ctx.images);
    } else {
      const base = stripBase((typeof ctx.baseUrl === 'string' && ctx.baseUrl.trim()) || envStr('DEEPTHINK_DECISION_BASE_URL') || envStr('TYPESAFE_BASE_URL'));
      if (!base) throw new DecisionError(`${p}: missing baseUrl`, { retryable: false });
      const key = (typeof ctx.apiKey === 'string' && ctx.apiKey.trim()) || (p === 'typesafe' ? envStr('TYPESAFE_API_KEY') : '');
      if (p === 'typesafe' && !key && !isLocalBase(base)) throw new DecisionError('typesafe: missing api key', { retryable: false });
      if (key) headers.authorization = `Bearer ${key}`;
      url = `${base}/v1/systemone`;
    }
    const outcome = await sendQuestions(ctx, {
      label: p,
      url,
      headers,
      maxPerChunk: ctx.prepared.mode === 'nimble' ? 1 : 64,
      defaultModel: ctx.model,
      makeBody: (subset) => makeWireBody(ctx, subset, { keepAlive, state }),
      parse: (json) => parseSystemOneEnvelope(json, p),
    });
    if (ctx.prepared.mode === 'tev1' && ctx.prepared.scoreSources.size) {
      for (const [id, orig] of ctx.prepared.scoreSources) {
        if (hasOwn(outcome.answers, id)) putKey(outcome.answers, id, choiceToScore(outcome.answers[id], orig));
      }
    }
    return outcome;
  }
  throw new DecisionError(`${p}: unsupported provider`, { retryable: false });
}

interface TraceLike { begin: (opts: Record<string, unknown>) => unknown; end: (id: unknown, patch: Record<string, unknown>) => void }

function traceOf(trace: unknown): TraceLike | null {
  return isObj(trace) && typeof trace.begin === 'function' && typeof trace.end === 'function' ? (trace as unknown as TraceLike) : null;
}

function traceBegin(trace: unknown, model: string, prompt: string): unknown {
  const t = traceOf(trace);
  if (!t) return undefined;
  try { return t.begin({ phase: 'decision', model, prompt: prompt.slice(0, 2000), concurrency: 1 }); } catch { return undefined; }
}

function traceEnd(trace: unknown, id: unknown, patch: { latencyMs: number; status: string; error: string | null; response: string; promptTokens: number | null; responseTokens: number }): void {
  if (id === undefined) return;
  const t = traceOf(trace);
  if (!t) return;
  try { t.end(id, patch); } catch {}
}

function buildPromptSummary(provider: string, model: string, state: unknown, questions: Record<string, DecisionQuestion>): string {
  const stateText = typeof state === 'string' ? state.slice(0, 1000) : safeJson(state).slice(0, 1000);
  const preview: Record<string, unknown> = {};
  for (const [id, q] of Object.entries(questions)) {
    putKey(preview, id, { type: q.type, instructions: typeof q.instructions === 'string' ? q.instructions.slice(0, 200) : q.instructions });
  }
  return safeJson({ provider, model, state: stateText, questions: preview }).slice(0, 2000);
}

function failedResult(backend: DecisionProviderName, model: string, latencyMs: number, error: string): DecisionResult {
  return { ok: false, backend, model, answers: {}, latencyMs, inputTokens: null, fallbackUsed: true, cached: false, error };
}

function fallbackResult(opts: DecideOptions, t0: number, reason: string, questionsMap?: Record<string, DecisionQuestion> | null): DecisionResult {
  let map = questionsMap ?? null;
  if (!map) {
    try { map = normalizeQuestions(opts.questions); } catch { map = null; }
  }
  const answers = map && opts && typeof opts === 'object' ? computeHeuristicAnswers(opts, opts.state, map) : null;
  const latencyMs = Date.now() - t0;
  if (answers) {
    const res: DecisionResult = { ok: true, backend: 'heuristic', model: 'heuristic', answers, latencyMs, inputTokens: null, fallbackUsed: true, cached: false, error: reason };
    recordCalibration(opts, res);
    return res;
  }
  return failedResult('heuristic', 'heuristic', latencyMs, reason);
}

async function decideInner(opts: DecideOptions, t0: number): Promise<DecisionResult> {
  if (!opts || typeof opts !== 'object') return failedResult('heuristic', 'heuristic', Date.now() - t0, 'decide: options object required');
  let questionsMap: Record<string, DecisionQuestion>;
  try { questionsMap = normalizeQuestions(opts.questions); } catch (err) { return fallbackResult(opts, t0, `invalid questions: ${errMsg(err)}`); }
  const ids = Object.keys(questionsMap);
  if (!ids.length) return failedResult('heuristic', 'heuristic', Date.now() - t0, 'no questions provided');
  const stateErr = validateState(opts.state);
  if (stateErr) return fallbackResult(opts, t0, stateErr, questionsMap);
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    const qErr = validateQuestion({ ...(questionsMap[id] as DecisionQuestion), id } as DecisionQuestion);
    if (qErr) return fallbackResult(opts, t0, qErr, questionsMap);
  }

  const timeoutMs = pickPositive(opts.timeoutMs, envNum('DEEPTHINK_DECISION_TIMEOUT_MS'), 8000);
  const maxPayloadBytes = pickPositive(opts.maxPayloadBytes, envNum('DEEPTHINK_DECISION_MAX_BYTES'), 65536);
  const maxRetries = typeof opts.maxRetries === 'number' && Number.isFinite(opts.maxRetries) && opts.maxRetries >= 0 ? Math.floor(opts.maxRetries) : 1;

  if (opts.signal?.aborted) return fallbackResult(opts, t0, 'aborted by caller', questionsMap);
  const target = await resolveTarget(opts, timeoutMs, opts.signal);
  if ('error' in target) return fallbackResult(opts, t0, target.error, questionsMap);
  const { provider, model } = target;

  if (provider === 'heuristic') {
    const answers = computeHeuristicAnswers(opts, opts.state, questionsMap);
    if (!answers) return failedResult('heuristic', 'heuristic', Date.now() - t0, 'heuristic could not answer all questions');
    const res: DecisionResult = { ok: true, backend: 'heuristic', model: 'heuristic', answers, latencyMs: Date.now() - t0, inputTokens: null, fallbackUsed: false, cached: false };
    recordCalibration(opts, res);
    return res;
  }

  const cacheKey = decisionCacheKey({ state: opts.state, questions: questionsMap, model, provider, images: opts.images });
  if (!opts.bypassCache) {
    const hit = decisionCache.get(cacheKey);
    if (hit) return { ...hit, cached: true, latencyMs: Date.now() - t0 };
  }
  if (opts.signal?.aborted) return fallbackResult(opts, t0, 'aborted by caller', questionsMap);

  const quirks = provider === 'ollama' || provider === 'typesafe' || provider === 'compat';
  let prepared: PreparedQuestions;
  try { prepared = prepareForModel(model, questionsMap, quirks); } catch (err) { return fallbackResult(opts, t0, errMsg(err), questionsMap); }
  if (prepared.mode === 'tev1' && estimateTokens(opts.state, prepared.wireQuestions as unknown as Record<string, DecisionQuestion>) > 2050) {
    return { ok: false, backend: provider, model, answers: {}, latencyMs: Date.now() - t0, inputTokens: null, fallbackUsed: true, cached: false, error: 'tev1_input_limit' };
  }

  const ctx: CallContext = {
    provider, model, state: opts.state, questionsMap, prepared, images: opts.images,
    timeoutMs, maxRetries, maxPayloadBytes, blockPrivateIps: opts.blockPrivateIps,
    signal: opts.signal, baseUrl: opts.baseUrl, apiKey: opts.apiKey, accountId: opts.accountId,
  };
  const traceId = traceBegin(opts.trace, model, buildPromptSummary(provider, model, opts.state, questionsMap));
  let outcome: BackendOutcome;
  try {
    outcome = await callBackend(ctx);
  } catch (err) {
    const de = err instanceof DecisionError ? err : new DecisionError(errMsg(err), { retryable: false });
    traceEnd(opts.trace, traceId, { latencyMs: Date.now() - t0, status: de.aborted ? 'aborted' : (de.timeout ? 'timeout' : 'error'), error: de.message, response: '', promptTokens: null, responseTokens: 0 });
    return fallbackResult(opts, t0, de.message, questionsMap);
  }

  const answers = normalizeAnswers(outcome.answers, questionsMap);
  if (!answers) {
    const msg = `${provider}: incomplete or invalid answers`;
    traceEnd(opts.trace, traceId, { latencyMs: Date.now() - t0, status: 'error', error: msg, response: '', promptTokens: outcome.inputTokens ?? null, responseTokens: 0 });
    return fallbackResult(opts, t0, msg, questionsMap);
  }

  const result: DecisionResult = { ok: true, backend: provider, model: outcome.model || model, answers, latencyMs: Date.now() - t0, inputTokens: outcome.inputTokens ?? null, fallbackUsed: false, cached: false };
  traceEnd(opts.trace, traceId, { latencyMs: result.latencyMs, status: 'ok', error: null, response: safeJson(answers).slice(0, 2000), promptTokens: result.inputTokens, responseTokens: 0 });
  if (!opts.bypassCache) decisionCache.set(cacheKey, result);
  recordCalibration(opts, result);
  return result;
}

export async function decide(opts: DecideOptions): Promise<DecisionResult> {
  const t0 = Date.now();
  try { return await decideInner(opts, t0); }
  catch (err) {
    try { return fallbackResult(opts, t0, `decision error: ${errMsg(err)}`); }
    catch { return failedResult('heuristic', 'heuristic', Date.now() - t0, `decision error: ${errMsg(err)}`); }
  }
}