// src/effortProxy.js — universal effort-aware proxy over ollama
//
// Listens on :11436 by default and speaks every major wire format:
//   - ollama native     POST /api/chat, /api/generate (+ every other route passthrough)
//   - OpenAI / xAI      POST /v1/chat/completions, GET /v1/models
//   - Anthropic/Claude  POST /v1/messages
//   - Gemini            POST /v1beta/models/{model}:generateContent[|streamGenerateContent]
//
// Behavior: every request proxies straight through to $OLLAMA_HOST (default
// http://localhost:11434) byte-for-byte. When the payload carries a thinking
// effort — body.reasoning_effort, body.reasoning.effort, body.think
// ("low"|"medium"|"high"), body.thinking.budget_tokens (Anthropic),
// generationConfig.thinkingConfig.thinkingBudget (Gemini), or an explicit
// body.deepthink.effort / x-deepthink-effort header — the request instead
// runs through the deepthink-js engine with depth/checks mapped from the
// effort tier, re-framed into whichever wire format the caller used.
// A payload with deepthink.autoEffort=true, or with no effort field at all,
// asks the decision model (when one is live) to pick the tier; if that call
// fails, times out or falls back to heuristic, the request rides the old path.
//
// Capture mode: set DEEPTHINK_CAPTURE=1 (or a file path) to append every
// inbound request body to a log — for discovering where a client parks its
// effort parameter.
import Fastify from 'fastify';
import { randomUUID, createHash } from 'node:crypto';
import fs from 'node:fs';
import { TraceStore } from '../dist/index.js';
import { getEngine, destroyEngines } from './mcp.js';

const PORT = Number(process.env.DEEPTHINK_PROXY_PORT || process.env.PORT || 11436);
const HOST = process.env.HOST || '127.0.0.1';
const HP = Number(process.env.HTTP_TIMEOUT_MS || 600_000);
const OLLAMA_HOST = normalizeHost(process.env.OLLAMA_HOST || 'http://localhost:11434');
const MAX_INFLIGHT = Number(process.env.DEEPTHINK_MAX_INFLIGHT || 8);
const HEARTBEAT_MS = 15000;
const SSE = { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' };
const MARKER = /\n*=== \[FINAL SYNTHESIS\] ===\n*/g;
const NDJSON = (o) => JSON.stringify(o) + '\n';
// ollama native streaming expects created_at + done on every chunk
const ndjsonChunk = (o) => ({ created_at: new Date().toISOString(), done: false, ...o });

function normalizeHost(h) {
  let s = String(h || '').trim() || 'http://localhost:11434';
  if (!/^https?:\/\//.test(s)) s = 'http://' + s;
  return s.replace(/\/+$/, '');
}

// hung upstream fetch must die, not hold a slot forever
const timeoutFetch = (ms) => {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  return { signal: ctrl.signal, done: () => clearTimeout(t), abort: () => ctrl.abort() };
};

let capStream = null;
if (process.env.DEEPTHINK_CAPTURE) {
  const p = process.env.DEEPTHINK_CAPTURE === '1' ? '.proxy-capture.log' : process.env.DEEPTHINK_CAPTURE;
  capStream = fs.createWriteStream(p, { flags: 'a' });
  console.error(`[effortProxy] capturing request bodies to ${p}`);
}
// ring (last 50) so GET /_capture can show where effort lives without
// DEEPTHINK_CAPTURE; DEEPTHINK_CAPTURE_RING=0 turns it off
const CAP_RING_MAX = 50;
const capRing = [];
const CAP_RAW = process.env.DEEPTHINK_CAPTURE_RAW === '1';
const CAP_RING_OFF = process.env.DEEPTHINK_CAPTURE_RING === '0';
const CAP_BODY_MAX = Number(process.env.DEEPTHINK_CAPTURE_MAX_BYTES || 16_384);
const CAP_STR_MAX = 2_048;
const SECRET_KEY_RE = /^(authorization|proxy-authorization|auth|api[-_]?key|x-api-key|x-goog-api-key|anthropic-api-key|cookie|set-cookie|password|passwd|secret|client_secret|access_token|refresh_token|id_token|session_token)$/i;
const SECRET_FIELD_RE = /(^|_)(password|passwd|secret|api_?key|access_token|refresh_token|id_token|private_key|authorization|cookie)($|_)/i;
const SECRET_HEADER_RE = /^(authorization|proxy-authorization|api-key|x-api-key|x-goog-api-key|anthropic-api-key|cookie|set-cookie)$/i;
const B64_RE = /^[A-Za-z0-9+/=\r\n]+$/;

// strip blobs, giant strings and secret fields before anything is stored
function scrubValue(v, depth = 0) {
  if (v === null || v === undefined) return v;
  if (Buffer.isBuffer(v)) return `[buffer ${v.length} bytes]`;
  if (typeof v === 'string') {
    if (v.length > 64 && (v.startsWith('data:') || v.includes(';base64,'))) return `[blob ${v.length} chars]`;
    if (v.length > 1024 && B64_RE.test(v)) return `[blob ${v.length} chars]`;
    return v.length > CAP_STR_MAX ? `${v.slice(0, CAP_STR_MAX)}...[truncated ${v.length} chars]` : v;
  }
  if (typeof v !== 'object') return v;
  if (depth > 8) return '[deep]';
  if (Array.isArray(v)) return v.map((x) => scrubValue(x, depth + 1));
  const out = {};
  for (const [k, val] of Object.entries(v)) {
    out[k] = SECRET_KEY_RE.test(k) || SECRET_FIELD_RE.test(k) ? '[redacted]' : scrubValue(val, depth + 1);
  }
  return out;
}

function safeBody(body) {
  if (CAP_RAW) return body;
  let json;
  try { json = JSON.stringify(scrubValue(body)); } catch { return '[unserializable]'; }
  if (json === undefined) return '[unserializable]';
  if (json.length > CAP_BODY_MAX) {
    return { _truncated: true, bytes: json.length, preview: json.slice(0, CAP_STR_MAX) };
  }
  return JSON.parse(json);
}

function safeHeaders(headers) {
  if (CAP_RAW) return headers;
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) out[k] = SECRET_HEADER_RE.test(k) ? '[redacted]' : v;
  return out;
}

function capture(req, body) {
  const entry = { ts: new Date().toISOString(), method: req.method, url: req.url, body: safeBody(body) };
  const seen = [];
  const deep = body?.deepthink?.effort; if (typeof deep === 'string') seen.push(['deepthink.effort', deep]);
  const hh = req.headers?.['x-deepthink-effort']; if (typeof hh === 'string') seen.push(['x-deepthink-effort', hh]);
  if (typeof body?.reasoning_effort === 'string') seen.push(['reasoning_effort', body.reasoning_effort]);
  if (typeof body?.reasoning?.effort === 'string') seen.push(['reasoning.effort', body.reasoning.effort]);
  if (typeof body?.think === 'string') seen.push(['think', body.think]);
  if (body?.thinking?.budget_tokens) seen.push(['thinking.budget_tokens', body.thinking.budget_tokens]);
  if (typeof body?.output_config?.effort === 'string') seen.push(['output_config.effort', body.output_config.effort]);
  if (typeof body?.effort === 'string') seen.push(['effort', body.effort]);
  const g = body?.generationConfig || body?.generation_config || {};
  const tb = g?.thinkingConfig?.thinkingBudget; if (tb) seen.push(['thinkingConfig.thinkingBudget', tb]);
  entry.effortFields = seen;
  entry.effort = extractEffort(body, req.headers);
  if (!CAP_RING_OFF) {
    capRing.push(entry);
    if (capRing.length > CAP_RING_MAX) capRing.shift();
  }
  if (capStream) capStream.write(JSON.stringify({ ...entry, headers: safeHeaders(req.headers) }) + '\n');
}

const app = Fastify({ logger: false });
let inflight = 0;

app.addHook('onRequest', (req, reply, done) => {
  reply.header('x-deepthink-decision-model', DECISION_NONE['x-deepthink-decision-model']);
  reply.header('x-deepthink-decision-backend', DECISION_NONE['x-deepthink-decision-backend']);
  const origin = req.headers.origin;
  if (origin && !/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) {
    reply.code(403).send({ error: 'origin not allowed' });
    return;
  }
  done();
});
// non-JSON bodies (pull/push, anything binary) arrive as raw buffers so the
// passthrough can forward them untouched
app.addContentTypeParser('*', { parseAs: 'buffer' }, (req, body, done) => done(null, body));

// ---------- effort parsing ----------

const TIERS = {
  off: { depth: 0, checks: 0, mcts: false },
  minimal: { depth: 0, checks: 0, mcts: false },
  low: { depth: 1, checks: 0, mcts: false },
  medium: { depth: 2, checks: 1, mcts: true },
  high: { depth: 2, checks: 2, mcts: true },
  xhigh: { depth: 3, checks: 2, mcts: true },
  ultracode: { depth: 3, checks: 2, mcts: true },
  max: { depth: 3, checks: 3, mcts: true },
};

function budgetToTier(b) {
  if (!(b > 0)) return null;
  if (b < 4096) return 'low';
  if (b < 12288) return 'medium';
  if (b < 24576) return 'high';
  if (b < 49152) return 'xhigh';
  return 'max';
}

const DISABLED_EFFORT = new Set(['none', 'off', 'false', 'disabled', 'no']);

// only a named tier runs the engine; disable/unknown words fall back to passthrough
function tierName(raw) {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!s || DISABLED_EFFORT.has(s)) return null;
  return Object.hasOwn(TIERS, s) ? s : null;
}

// scan every place a client might park an effort parameter
function extractEffort(body, headers) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const deep = body.deepthink?.effort;
  if (typeof deep === 'string') return tierName(deep);
  const h = headers?.['x-deepthink-effort'];
  if (typeof h === 'string') return tierName(h);
  if (typeof body.reasoning_effort === 'string') return tierName(body.reasoning_effort); // OpenAI / xAI
  const re = body.reasoning?.effort;
  if (typeof re === 'string') return tierName(re); // Responses API (codex)
  if (typeof body.think === 'string') return tierName(body.think); // ollama think levels
  if (body.thinking && typeof body.thinking === 'object') {
    const type = typeof body.thinking.type === 'string' ? body.thinking.type.toLowerCase() : '';
    if (DISABLED_EFFORT.has(type)) return null;
    const hasBudget = body.thinking.budget_tokens !== undefined && body.thinking.budget_tokens !== null;
    if (hasBudget) {
      const b = Number(body.thinking.budget_tokens);
      if (!(b > 0)) return null; // an explicit zero budget is thinking off
      return tierName(budgetToTier(b)); // Anthropic budget → deepthink tier; max (≥48k) is its own seat
    }
    if (type === 'enabled') return 'medium';
  }
  if (typeof body.output_config?.effort === 'string') return tierName(body.output_config.effort); // newer OpenAI-style
  if (typeof body.effort === 'string') return tierName(body.effort); // generic
  const g = body.generationConfig || body.generation_config || {};
  const tb = g.thinkingConfig?.thinkingBudget ?? g.thinking_config?.thinking_budget ?? body.thinkingConfig?.thinkingBudget;
  if (Number(tb) > 0) return tierName(budgetToTier(Number(tb))); // Gemini
  return null;
}

// any effort knob present, valid or not, means the caller chose explicitly
function hasEffortField(body, headers) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  if (body.deepthink?.effort !== undefined && body.deepthink?.effort !== null) return true;
  if (headers?.['x-deepthink-effort'] !== undefined) return true;
  if (body.reasoning_effort !== undefined) return true;
  if (body.reasoning?.effort !== undefined) return true;
  if (body.think !== undefined) return true;
  if (body.output_config?.effort !== undefined) return true;
  if (body.effort !== undefined) return true;
  if (body.thinking !== undefined) return true;
  if (body.thinkingConfig !== undefined) return true;
  const g = body.generationConfig || body.generation_config || {};
  if (g.thinkingConfig !== undefined || g.thinking_config !== undefined) return true;
  return false;
}

const AUTO_BUDGET_MS = Number(process.env.DEEPTHINK_AUTO_EFFORT_MS || 1500);
const AUTO_TEXT_MAX = 16000;
const AUTO_CACHE_MAX = 100;
const AUTO_CACHE_TTL_MS = Number(process.env.DEEPTHINK_AUTO_CACHE_TTL_MS || 10 * 60 * 1000);
const AUTO_NEG_TTL_MS = Number(process.env.DEEPTHINK_AUTO_NEG_TTL_MS || 60 * 1000);
const AUTO_LADDER = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const autoCache = new Map();
const autoNeg = new Map();
const autoFlight = new Map();
const DECISION_NONE = {
  'x-deepthink-decision-model': 'none',
  'x-deepthink-decision-backend': 'local',
};

function decisionHeaders(decision) {
  if (!decision) return DECISION_NONE;
  return {
    'x-deepthink-decision-model': String(decision.model || 'none'),
    'x-deepthink-decision-backend': String(decision.backend || 'local'),
  };
}

// prompt always survives the cap; system prompt takes whatever room is left
function autoText(body, pathModel) {
  try {
    const norm = normalizeRequest(body, pathModel);
    if (!norm) return '';
    const prompt = String(norm.prompt || '').trim();
    const sys = String(norm.system || '').trim();
    if (!sys) return prompt.slice(0, AUTO_TEXT_MAX);
    const room = Math.max(0, AUTO_TEXT_MAX - prompt.length - 2);
    return [sys.slice(0, room), prompt].filter(Boolean).join('\n\n').slice(0, AUTO_TEXT_MAX);
  } catch {
    return '';
  }
}

// smallest ladder tier whose own depth/checks cover the plan's recommendation
function tierIndexFor(field, value) {
  const need = Math.max(0, Math.round(Number(value) || 0));
  for (let i = 0; i < AUTO_LADDER.length; i++) {
    if (TIERS[AUTO_LADDER[i]][field] >= need) return i;
  }
  return AUTO_LADDER.length - 1;
}

function planTier(plan) {
  const d = Number(plan?.difficulty);
  const diff = Number.isFinite(d) ? Math.max(0, Math.min(4, Math.round(d))) : 0;
  const base = Math.max(
    diff,
    tierIndexFor('depth', plan?.recommendedDepth),
    tierIndexFor('checks', plan?.recommendedChecks)
  );
  const idx = Math.min(AUTO_LADDER.length - 1, base + (plan?.isProof ? 1 : 0));
  const tier = AUTO_LADDER[idx];
  return Object.hasOwn(TIERS, tier) ? tier : null;
}

// a heuristic plan is not a decision; the old path stays in charge
function isRealPlan(plan) {
  return !!plan && plan.ok === true && plan.backend !== 'heuristic' && plan.fallbackUsed === false;
}

function markAutoNeg(key) {
  autoNeg.set(key, Date.now());
  while (autoNeg.size > AUTO_CACHE_MAX) autoNeg.delete(autoNeg.keys().next().value);
}

async function resolveAutoPlan(key, text) {
  const ac = new AbortController();
  let timer;
  const run = (async () => {
    const mod = await import('../dist/decision/router.js');
    return mod.planEffortConfig(text, { signal: ac.signal, timeoutMs: AUTO_BUDGET_MS, maxRetries: 0 });
  })();
  const cutoff = new Promise((resolve) => {
    timer = setTimeout(() => { ac.abort(); resolve(null); }, AUTO_BUDGET_MS);
  });
  let plan = null;
  try {
    plan = await Promise.race([run, cutoff]);
  } catch {
    plan = null;
  } finally {
    clearTimeout(timer);
  }
  if (!isRealPlan(plan)) { markAutoNeg(key); return null; }
  const tier = planTier(plan);
  if (!tier) { markAutoNeg(key); return null; }
  const entry = { tier, model: plan.model, backend: plan.backend, ts: Date.now() };
  autoCache.set(key, entry);
  while (autoCache.size > AUTO_CACHE_MAX) autoCache.delete(autoCache.keys().next().value);
  autoNeg.delete(key);
  return entry;
}

async function planAutoEffort(text) {
  if (!text) return null;
  const key = createHash('sha1').update(text).digest('hex');
  const hit = autoCache.get(key);
  if (hit) {
    if (Date.now() - hit.ts <= AUTO_CACHE_TTL_MS) {
      autoCache.delete(key);
      autoCache.set(key, hit);
      return hit;
    }
    autoCache.delete(key);
  }
  const negAt = autoNeg.get(key);
  if (negAt !== undefined) {
    if (Date.now() - negAt <= AUTO_NEG_TTL_MS) return null;
    autoNeg.delete(key);
  }
  const pending = autoFlight.get(key);
  if (pending) return pending;
  const job = resolveAutoPlan(key, text).finally(() => autoFlight.delete(key));
  autoFlight.set(key, job);
  return job;
}

// ---------- request normalization ----------

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((c) => (c && c.text) || '').join('\n');
  return String(content ?? '');
}

function normalizeRequest(body, pathModel) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  if (Array.isArray(body.messages)) { // ollama chat, openai, anthropic
    const msgs = body.messages.filter((m) => m && typeof m === 'object');
    if (!msgs.length) return null;
    const system = typeof body.system === 'string'
      ? body.system
      : (Array.isArray(body.system) ? body.system.map((b) => b?.text || '').join('\n') : '');
    const parts = msgs.map((m) => {
      const role = m.role === 'tool' ? 'tool' : m.role;
      return `<${role === 'assistant' ? 'assistant' : role}>\n${textOf(m.content)}\n</${role === 'assistant' ? 'assistant' : role}>`;
    });
    return { prompt: parts.join('\n\n'), system, model: body.model, stream: body.stream === true };
  }
  if (body.input !== undefined) { // OpenAI Responses API (codex)
    const toTxt = (c) => typeof c === 'string' ? c
      : (Array.isArray(c) ? c.map((p) => p?.text ?? p?.content ?? '').join('\n') : String(c?.text ?? ''));
    const items = Array.isArray(body.input) ? body.input : [{ role: 'user', content: body.input }];
    const parts = items.map((m) => {
      const role = m?.role === 'assistant' ? 'assistant' : (m?.role || 'user');
      return `<${role}>\n${toTxt(m?.content)}\n</${role}>`;
    });
    return { prompt: parts.join('\n\n'), system: body.instructions || '', model: body.model, stream: body.stream === true };
  }
  if (Array.isArray(body.contents)) { // gemini
    const contents = body.contents.filter((c) => c && typeof c === 'object');
    if (!contents.length) return null;
    const sysOf = (si) => (Array.isArray(si?.parts) ? si.parts.map((p) => p?.text || '').join('\n') : '');
    const sys = sysOf(body.systemInstruction) || sysOf(body.system_instruction);
    const prompt = contents.map((c) => {
      const role = c.role === 'model' ? 'assistant' : (c.role || 'user');
      const parts = Array.isArray(c.parts) ? c.parts : [];
      return `<${role}>\n${parts.map((p) => p?.text || '').join('')}\n</${role}>`;
    }).join('\n\n');
    // gemini puts the model in the URL path, not the body
    return { prompt, system: sys, model: String(body.model || pathModel || '').replace(/^models\//, '').replace(/:.*$/, ''), stream: false };
  }
  if (typeof body.prompt === 'string') { // ollama generate
    return { prompt: body.prompt, system: body.system || '', model: body.model, stream: body.stream === true };
  }
  return null;
}

function usageOf(trace) {
  let p = 0, c = 0;
  for (const e of trace.toJSON()) { if (e.promptTokens) p += e.promptTokens; if (e.responseTokens) c += e.responseTokens; }
  return { prompt_tokens: p, completion_tokens: c, total_tokens: p + c };
}
// the engine streams internally even for non-stream replies, so non-stream
// frames can still harvest the full think-token stream instead of dropping it
function thinkingCollector(genOpts) {
  const box = { t: '' };
  const opts = { ...genOpts, onChunk: (c, meta) => { if (meta?.kind === 'thinking') box.t += String(c || ''); } };
  return { box, opts };
}
const usageOf2 = (u) => u;

function answerText(answer) {
  return typeof answer === 'object' && answer !== null ? JSON.stringify(answer) : String(answer);
}

// reject the await when the client disconnects instead of waiting out the engine
function raceAbort(p, signal) {
  if (!signal) return p;
  if (signal.aborted) return Promise.reject(new Error('client disconnected'));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new Error('client disconnected'));
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(
      (v) => { signal.removeEventListener('abort', onAbort); resolve(v); },
      (e) => { signal.removeEventListener('abort', onAbort); reject(e); },
    );
  });
}

// ---------- passthrough ----------

async function passthrough(req, reply, dh = DECISION_NONE) {
  const method = String(req.method || 'GET').toUpperCase();
  const sendBody = method !== 'GET' && method !== 'HEAD';
  let body;
  if (sendBody) {
    if (Buffer.isBuffer(req.body)) body = req.body;
    else if (req.body !== undefined && req.body !== null) body = JSON.stringify(req.body);
  }
  const headers = { ...req.headers };
  delete headers.host; delete headers.connection; delete headers['content-length']; delete headers['accept-encoding'];
  delete headers['transfer-encoding'];
  const t = timeoutFetch(HP);
  let upstream;
  let started = false;
  let clientGone = false;
  const onClose = () => { if (!reply.raw.writableEnded) { clientGone = true; t.abort(); } };
  reply.raw.once('close', onClose);
  const init = { method, headers, signal: t.signal };
  if (sendBody && body !== undefined) { init.body = body; init.duplex = 'half'; }
  try {
    upstream = await fetch(OLLAMA_HOST + req.url, init);
    const out = {};
    upstream.headers.forEach((v, k) => {
      if (!['content-encoding', 'transfer-encoding', 'connection', 'content-length'].includes(k)) out[k] = v;
    });
    Object.assign(out, dh);
    // headers ride on the first byte so a body that never starts can still 502
    const start = () => {
      if (started) return;
      started = true;
      reply.hijack();
      reply.raw.writeHead(upstream.status, out);
    };
    if (upstream.body) {
      for await (const chunk of upstream.body) {
        if (reply.raw.destroyed) break;
        start();
        reply.raw.write(chunk);
      }
    }
    if (!started) {
      if (reply.raw.destroyed || clientGone) {
        try { reply.hijack(); } catch {}
        return reply;
      }
      start();
    }
    if (!reply.raw.writableEnded && !reply.raw.destroyed) reply.raw.end();
    return reply;
  } catch (e) {
    if (!started) {
      if (clientGone || reply.raw.destroyed) {
        try { reply.hijack(); } catch {}
        return reply;
      }
      return reply.code(502).send({ error: `upstream ${OLLAMA_HOST} failed: ${e.message}` });
    }
    if (!reply.raw.writableEnded) { try { reply.raw.destroy(); } catch {} }
    return reply;
  } finally {
    reply.raw.off('close', onClose);
    t.done();
  }
}

// ---------- engine reply ----------

function startHeartbeat(raw) {
  const hb = setInterval(() => {
    if (raw.destroyed) { clearInterval(hb); return; }
    raw.write(': keep-alive\n\n');
  }, HEARTBEAT_MS);
  raw.on('close', () => clearInterval(hb));
}

// model-agnostic: every request names its model; when one doesn't, fall to
// DEEPTHINK_MODEL → OLLAMA_MODEL → the library's own proven default
// (gemma4:31b-cloud) when the daemon has it, else the daemon's first
// non-cloud model, else whatever it lists.
const firstModel = { name: null };
(async () => {
  try {
    const r = await fetch(OLLAMA_HOST + '/api/tags');
    const j = await r.json();
    const names = (j?.models || []).map((m) => m.name).filter(Boolean);
    firstModel.name = names.find((n) => /^gemma4:31b-cloud$/i.test(n)) || null;
  } catch { /* daemon may come up later; default stays missing */ }
})();

function defaultModel() {
  return process.env.DEEPTHINK_MODEL || process.env.OLLAMA_MODEL || firstModel.name
    || 'gemma4:31b-cloud';
}

async function engineReply(req, reply, framing, body, effort, pathModel, dh = DECISION_NONE) {
  const norm = normalizeRequest(body, pathModel);
  if (!norm) return passthrough(req, reply, dh);
  const tier = TIERS[effort];
  if (!tier) return passthrough(req, reply, dh);
  const chosen = norm.model || defaultModel();
  if (!chosen) {
    return reply.code(502).send({ error: { message: 'no model in payload and no default (set DEEPTHINK_MODEL/OLLAMA_MODEL or start the ollama daemon)' } });
  }
  const engine = getEngine(chosen);
  const model = engine.model;
  const trace = new TraceStore('flat', 500);
  const genOpts = {
    depth: tier.depth, checks: tier.checks, mcts: tier.mcts,
    systemPrompt: norm.system || undefined,
    // generate only injects systemPrompt when this is on
    autoSystemPrompt: true,
    _trace: trace,
    // default ON: the pipeline's own reasoning rides the thinking channel
    // (opt out with deepthink.pipelineThinking=false); ollamaOutput emits the
    // raw think blocks as content for clients that want the raw form
    pipelineThinking: body.deepthink?.pipelineThinking !== false,
    ...(body.deepthink?.ollamaOutput === true ? { ollamaOutput: true } : {}),
  };
  // ollama stream formats are NDJSON (bare JSON lines, no SSE comments);
  // /v1/messages and /v1/chat/completions stream SSE; gemini streams only
  // via ?alt=sse (the default streamGenerateContent returns a JSON array)
  const ndjsonFraming = framing === 'chat' || framing === 'generate';
  const wantStream = framing === 'gemini'
    ? String(req.url).includes('streamGenerateContent')
    : norm.stream;
  const t0 = Date.now();
  if (wantStream && framing !== 'gemini') {
    reply.hijack();
    reply.raw.writeHead(200, ndjsonFraming
      ? { 'Content-Type': 'application/x-ndjson', 'x-deepthink-effort': String(effort), ...dh }
      : { ...SSE, 'x-deepthink-effort': String(effort), ...dh });
    // SSE clients need keep-alives to survive long silent generation; NDJSON
    // lines ARE the heartbeat and a stray ": keep-alive" comment would be an
    // illegal JSON line for strict clients
    if (!ndjsonFraming) startHeartbeat(reply.raw);
  }
  // one signal per request, tripped when the socket dies before the reply ends
  const ac = new AbortController();
  const kill = () => { if (!ac.signal.aborted) ac.abort(); };
  reply.raw.once('close', () => { if (!reply.raw.writableEnded) kill(); });
  req.raw.once('aborted', kill);
  req.raw.once('error', kill);
  // raceAbort releases the inflight slot right away; engine gets the signal for when it honors one
  const generate = (prompt, o) => raceAbort(engine.generate(prompt, { ...o, signal: ac.signal }), ac.signal);
  const line = (o) => { if (!reply.raw.destroyed) reply.raw.write(NDJSON(o)); };
  try {
    if (framing === 'anthropic') {
      const id = `msg_${randomUUID()}`;
      const emit = (obj) => { if (!reply.raw.destroyed) reply.raw.write(`event: ${obj.type}\ndata: ${JSON.stringify(obj)}\n\n`); };
      if (!wantStream) {
        const { box, opts } = thinkingCollector(genOpts);
        const r = await generate(norm.prompt, opts);
        const u = usageOf(trace);
        const content = [{ type: 'text', text: String(r).replace(MARKER, '') }];
        if (box.t) content.unshift({ type: 'thinking', thinking: box.t });
        return reply.send({
          id, type: 'message', role: 'assistant', model,
          content,
          stop_reason: 'end_turn', stop_sequence: null,
          usage: { input_tokens: u.prompt_tokens, output_tokens: u.completion_tokens },
        });
      }
      const usage = { prompt_tokens: 0, completion_tokens: 0 };
      emit({ type: 'message_start', message: { id, type: 'message', role: 'assistant', model, content: [], stop_reason: null, usage: { input_tokens: 0, output_tokens: 0 } } });
      let idx = -1, opened = false, inThinking = false;
      const openBlock = (type) => { idx++; opened = true; inThinking = type === 'thinking'; emit({ type: 'content_block_start', index: idx, content_block: type === 'thinking' ? { type: 'thinking', thinking: '' } : { type: 'text', text: '' } }); };
      const closeBlock = () => { if (opened) { opened = false; emit({ type: 'content_block_stop', index: idx }); } };
      let contentSeen = false;
      const answer = await generate(norm.prompt, {
        ...genOpts,
        onChunk: (chunk, meta) => {
          const text = String(chunk || '').replace(MARKER, '');
          if (!text) return;
          usage.completion_tokens += 1;
          if (meta.kind === 'thinking') {
            if (!opened || !inThinking) { closeBlock(); openBlock('thinking'); }
            emit({ type: 'content_block_delta', index: idx, delta: { type: 'thinking_delta', thinking: text } });
          } else {
            contentSeen = true;
            if (opened && !inThinking) { /* same text block, keep streaming */ }
            else { closeBlock(); openBlock('text'); }
            emit({ type: 'content_block_delta', index: idx, delta: { type: 'text_delta', text } });
          }
        },
      });
      if (ac.signal.aborted) return reply;
      // non-stream fallback hands the answer back as a value, never as a chunk
      if (!contentSeen) {
        const text = answerText(answer).replace(MARKER, '');
        if (text) {
          if (!(opened && !inThinking)) { closeBlock(); openBlock('text'); }
          emit({ type: 'content_block_delta', index: idx, delta: { type: 'text_delta', text } });
        }
      }
      closeBlock();
      const u = usageOf(trace);
      emit({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: u.completion_tokens } });
      emit({ type: 'message_stop' });
      if (!reply.raw.destroyed) reply.raw.end(); // without this the client's body read never completes
      return reply;
    }
    if (framing === 'openai') {
      const id = `chatcmpl-${randomUUID()}`;
      const created = Math.floor(Date.now() / 1000);
      if (wantStream) {
        const chunk = (delta, finish = null) => { if (!reply.raw.destroyed) reply.raw.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`); };
        chunk({ role: 'assistant', content: '' });
        let contentSeen = false;
        const answer = await generate(norm.prompt, { ...genOpts, onChunk: (c2, meta) => {
          const text = String(c2 || '').replace(MARKER, '');
          if (!text || reply.raw.destroyed) return;
          // native ollama /v1/chat/completions parks thinking in delta.reasoning;
          // reasoning_content stays too — it's the deepseek-family convention
          if (meta.kind === 'thinking') chunk({ content: '', reasoning: text, reasoning_content: text });
          else { contentSeen = true; chunk({ content: text }); }
        } });
        if (ac.signal.aborted) return reply;
        // non-stream fallback hands the answer back as a value, never as a chunk
        if (!contentSeen) {
          const text = answerText(answer).replace(MARKER, '');
          if (text) chunk({ content: text });
        }
        chunk({}, 'stop');
        // empty-choices usage chunk only when the client asked for it
        const includeUsage = body.stream_options && body.stream_options.include_usage === true;
        const tail = (includeUsage
          ? `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [], usage: usageOf(trace) })}\n\n`
          : '') + 'data: [DONE]\n\n';
        if (!reply.raw.destroyed) reply.raw.end(tail);
        return reply;
      }
      const { box, opts } = thinkingCollector(genOpts);
      const r = await generate(norm.prompt, opts);
      const message = { role: 'assistant', content: String(r).replace(MARKER, '') };
      if (box.t) message.reasoning_content = box.t;
      return reply.send({
        id, object: 'chat.completion', created, model,
        choices: [{ index: 0, message, finish_reason: 'stop' }],
        usage: usageOf(trace),
      });
    }
    if (framing === 'responses') {
      const rid = `resp_${randomUUID()}`;
      if (wantStream) {
        let seq = 0;
        const emit = (obj) => { if (!reply.raw.destroyed) reply.raw.write(`event: ${obj.type}\ndata: ${JSON.stringify(obj)}\n\n`); };
        const base = { id: rid, object: 'response', created_at: Math.floor(t0 / 1000), model, usage: null };
        emit({ type: 'response.created', sequence_number: seq++, response: { ...base, status: 'in_progress', output: [] } });
        emit({ type: 'response.in_progress', sequence_number: seq++, response: { ...base, status: 'in_progress', output: [] } });
        let reasoningAdded = false, messageAdded = false, reasoningTxt = '', text = '';
        let nextIndex = 0; // item slot follows what actually got emitted, not a fixed 0/1
        let reasoningIndex = -1, messageIndex = -1;
        const rItem = () => ({ type: 'reasoning', id: `rs_${rid.slice(5)}`, summary: [] });
        const mItem = () => ({ type: 'message', id: `msg_${rid.slice(5)}`, status: 'in_progress', role: 'assistant', content: [] });
        const addReasoning = () => { reasoningAdded = true; reasoningIndex = nextIndex++; emit({ type: 'response.output_item.added', sequence_number: seq++, output_index: reasoningIndex, item: rItem() }); };
        const addMessage = () => { messageAdded = true; messageIndex = nextIndex++; emit({ type: 'response.output_item.added', sequence_number: seq++, output_index: messageIndex, item: mItem() }); };
        const answer = await generate(norm.prompt, { ...genOpts, onChunk: (c2, meta) => {
          const text2 = String(c2 || '').replace(MARKER, '');
          if (!text2 || reply.raw.destroyed) return;
          if (meta.kind === 'thinking') {
            if (!reasoningAdded) addReasoning();
            reasoningTxt += text2;
            emit({ type: 'response.reasoning_summary_text.delta', sequence_number: seq++, item_id: `rs_${rid.slice(5)}`, output_index: reasoningIndex, delta: text2 });
          } else {
            if (!messageAdded) addMessage();
            text += text2;
            emit({ type: 'response.output_text.delta', sequence_number: seq++, item_id: `msg_${rid.slice(5)}`, output_index: messageIndex, content_index: 0, delta: text2 });
          }
        } });
        if (ac.signal.aborted) return reply;
        // non-stream fallback hands the answer back as a value, never as a chunk
        if (!messageAdded) {
          const fallback = answerText(answer).replace(MARKER, '');
          if (fallback) {
            addMessage();
            text = fallback;
            emit({ type: 'response.output_text.delta', sequence_number: seq++, item_id: `msg_${rid.slice(5)}`, output_index: messageIndex, content_index: 0, delta: fallback });
          }
        }
        const u = usageOf(trace);
        const output = [];
        if (reasoningAdded) output[reasoningIndex] = { type: 'reasoning', id: `rs_${rid.slice(5)}`, summary: [{ type: 'summary_text', text: reasoningTxt }] };
        if (messageAdded) output[messageIndex] = { type: 'message', id: `msg_${rid.slice(5)}`, status: 'completed', role: 'assistant', content: [{ type: 'output_text', text, annotations: [] }] };
        emit({ type: 'response.completed', sequence_number: seq++,
          response: { id: rid, object: 'response', created_at: Math.floor(t0 / 1000), status: 'completed', model, output: output.filter(Boolean),
            usage: { input_tokens: u.prompt_tokens, output_tokens: u.completion_tokens, total_tokens: u.prompt_tokens + u.completion_tokens } } });
        if (!reply.raw.destroyed) reply.raw.end();
        return reply;
      }
      const { box, opts } = thinkingCollector(genOpts);
      const r = await generate(norm.prompt, opts);
      const u = usageOf(trace);
      const output = [];
      if (box.t) output.push({ type: 'reasoning', id: `rs_${rid.slice(5)}`, summary: [{ type: 'summary_text', text: box.t }] });
      output.push({ type: 'message', id: `msg_${rid.slice(5)}`, status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: String(r).replace(MARKER, ''), annotations: [] }] });
      return reply.send({
        id: rid, object: 'response', created_at: Math.floor(t0 / 1000), status: 'completed', model,
        instructions: norm.system || null,
        output,
        usage: { input_tokens: u.prompt_tokens, output_tokens: u.completion_tokens, total_tokens: u.prompt_tokens + u.completion_tokens },
      });
    }
    if (framing === 'completions') { // legacy OpenAI text completions
      const r = await generate(norm.prompt, genOpts);
      const u = usageOf(trace);
      return reply.send({
        id: `cmpl-${randomUUID()}`, object: 'text_completion', created: Math.floor(t0 / 1000), model,
        choices: [{ text: String(r).replace(MARKER, ''), index: 0, finish_reason: 'stop' }],
        usage: usageOf2(u),
      });
    }
    if (framing === 'gemini') {
      const { box, opts } = thinkingCollector(genOpts);
      const r = await generate(norm.prompt, opts);
      if (ac.signal.aborted) { try { reply.hijack(); } catch {} return reply; }
      // native gemini marks thought summaries with a `thought: true` part
      const parts = [];
      if (String(box.t || '').trim()) parts.push({ text: box.t, thought: true });
      parts.push({ text: String(r).replace(MARKER, '') });
      const candidate = { candidates: [{ content: { parts, role: 'model' }, finishReason: 'STOP' }] };
      if (String(req.url).includes('streamGenerateContent')) {
        if (String(req.url).includes('alt=sse')) {
          reply.hijack();
          reply.raw.writeHead(200, { ...SSE, ...dh });
          reply.raw.end(`data: ${JSON.stringify(candidate)}\n\n`);
        } else {
          // default streamGenerateContent is a JSON array — emit the whole
          // result as a one-element array (engine completes before flushing)
          reply.hijack();
          reply.raw.writeHead(200, { 'Content-Type': 'application/json', ...dh });
          reply.raw.end(JSON.stringify([candidate]));
        }
        return reply;
      }
      return reply.send(candidate);
    }
    // ollama native: chat NDJSON / generate JSON
    if (framing === 'generate') {
      if (wantStream) {
        const out = { response: '', thinking: '' };
        let contentSeen = false;
        const answer = await generate(norm.prompt, { ...genOpts, onChunk: (c2, meta) => {
          const text = String(c2 || '').replace(MARKER, '');
          if (!text || reply.raw.destroyed) return;
          if (meta.kind === 'thinking') { out.thinking += text; line(ndjsonChunk({ model, response: '', thinking: text })); }
          else { contentSeen = true; out.response += text; line(ndjsonChunk({ model, response: text })); }
        } });
        if (ac.signal.aborted) return reply;
        // non-stream fallback hands the answer back as a value, never as a chunk
        if (!contentSeen) {
          const text = answerText(answer).replace(MARKER, '');
          if (text) { out.response += text; line(ndjsonChunk({ model, response: text })); }
        }
        const u = usageOf(trace);
        if (!reply.raw.destroyed) reply.raw.end(NDJSON({
          created_at: new Date().toISOString(),
          model,
          response: out.response,
          ...(out.thinking ? { thinking: out.thinking } : {}),
          done: true, done_reason: 'stop',
          total_duration: Date.now() - t0,
          prompt_eval_count: u.prompt_tokens, eval_count: u.completion_tokens,
        }));
        return reply;
      }
      const { box, opts } = thinkingCollector(genOpts);
      const r = await generate(norm.prompt, opts);
      const u = usageOf(trace);
      return reply.send({
        model,
        response: String(r).replace(MARKER, ''),
        ...(box.t ? { thinking: box.t } : {}),
        done: true, done_reason: 'stop',
        total_duration: Date.now() - t0,
        prompt_eval_count: u.prompt_tokens, eval_count: u.completion_tokens,
      });
    }
    if (wantStream) {
      const content = { text: '', thinking: '' };
      let contentSeen = false;
      const answer = await generate(norm.prompt, { ...genOpts, onChunk: (c2, meta) => {
        const text = String(c2 || '').replace(MARKER, '');
        if (!text || reply.raw.destroyed) return;
        if (meta.kind === 'thinking') { content.thinking += text; line(ndjsonChunk({ model, message: { role: 'assistant', content: '', thinking: text } })); }
        else { contentSeen = true; content.text += text; line(ndjsonChunk({ model, message: { role: 'assistant', content: text } })); }
      } });
      if (ac.signal.aborted) return reply;
      // non-stream fallback hands the answer back as a value, never as a chunk
      if (!contentSeen) {
        const text = answerText(answer).replace(MARKER, '');
        if (text) { content.text += text; line(ndjsonChunk({ model, message: { role: 'assistant', content: text } })); }
      }
      const u = usageOf(trace);
      if (!reply.raw.destroyed) reply.raw.end(NDJSON({
        created_at: new Date().toISOString(),
        model,
        message: { role: 'assistant', content: content.text, ...(content.thinking ? { thinking: content.thinking } : {}) },
        done: true, done_reason: 'stop',
        total_duration: Date.now() - t0,
        prompt_eval_count: u.prompt_tokens, eval_count: u.completion_tokens,
      }));
      return reply;
    }
    const { box, opts } = thinkingCollector(genOpts);
    const r = await generate(norm.prompt, opts);
    const content = String(r).replace(MARKER, '');
    return reply.send({
      model,
      message: { role: 'assistant', content, ...(box.t ? { thinking: box.t } : {}) },
      done: true, done_reason: 'stop',
    });
  } catch (e) {
    if (ac.signal.aborted) {
      if (reply.raw.headersSent) {
        if (!reply.raw.writableEnded && !reply.raw.destroyed) { try { reply.raw.end(); } catch {} }
      } else {
        try { reply.hijack(); } catch {}
      }
      return reply;
    }
    if (!reply.raw.headersSent) return reply.code(500).send({ error: { message: e.message } });
    if (!reply.raw.writableEnded) reply.raw.end();
    return reply;
  } finally {
    // heartbeat self-cleans when the connection goes away
  }
}

// ---------- routes ----------

app.get('/health', async () => ({ ok: true, inflight, upstream: OLLAMA_HOST, capture: !!capStream }));

// the four effort-checking gates; body already parsed by fastify for JSON
async function gate(req, reply, framing, pathModel) {
  const body = req.body;
  if (req.method !== 'POST' || body === undefined || Buffer.isBuffer(body)) return passthrough(req, reply);
  capture(req, body); // ring + optional disk capture: see where effort hides
  const deep = body && typeof body === 'object' && !Array.isArray(body) && body.deepthink && typeof body.deepthink === 'object'
    ? body.deepthink
    : null;
  let effort = extractEffort(body, req.headers);
  let decision = null;
  const wantsAuto = deep?.autoEffort === true
    || (deep?.autoEffort !== false && !hasEffortField(body, req.headers));
  if (wantsAuto) {
    const pick = await planAutoEffort(autoText(body, pathModel));
    if (pick) {
      effort = pick.tier;
      decision = { model: pick.model, backend: pick.backend };
    }
  }
  const dh = decisionHeaders(decision);
  for (const [k, v] of Object.entries(dh)) reply.header(k, v);
  if (!effort) return passthrough(req, reply, dh);
  reply.header('x-deepthink-effort', String(effort));
  if (inflight >= MAX_INFLIGHT) { reply.code(429).send({ error: 'too many concurrent deepthink calls' }); return reply; }
  inflight++;
  try {
    return await engineReply(req, reply, framing, body, effort, pathModel, dh);
  } finally {
    inflight--;
  }
}

app.post('/api/chat', async (req, reply) => gate(req, reply, 'chat'));
app.post('/api/generate', async (req, reply) => gate(req, reply, 'generate'));
app.post('/v1/chat/completions', async (req, reply) => gate(req, reply, 'openai'));
app.post('/v1/messages', async (req, reply) => gate(req, reply, 'anthropic'));
app.post('/v1/responses', async (req, reply) => gate(req, reply, 'responses'));
app.post('/v1/completions', async (req, reply) => gate(req, reply, 'completions'));
// gemini's real URL is single-segment: /v1beta/models/{model}:generateContent
app.post('/v1beta/models/:seg', async (req, reply) => {
  const seg = String(req.params.seg || '');
  const ci = seg.lastIndexOf(':');
  const action = ci >= 0 ? seg.slice(ci + 1) : '';
  if (!action.includes('generate')) return passthrough(req, reply);
  // model lives in the URL path for gemini, never in the body
  const model = (ci >= 0 ? seg.slice(0, ci) : seg).replace(/^models\//, '');
  return gate(req, reply, 'gemini', model);
});
app.get('/v1/models', async () => {
  const list = await fetch(OLLAMA_HOST + '/api/tags').catch(() => null);
  const tags = list ? await list.json().catch(() => ({ models: [] })) : { models: [] };
  return { object: 'list', data: (tags.models || []).map((m) => ({ id: m.name, object: 'model', created: 0, owned_by: 'ollama' })) };
});

// full ollama path parity — every documented daemon route forwards verbatim
// (effort-gated methods are registered above; these are pure passthrough)
for (const r of [
  '/api/version', '/api/tags', '/api/ps', '/api/show', '/api/pull', '/api/push',
  '/api/copy', '/api/delete', '/api/create', '/api/embed', '/api/embeddings',
  '/api/me', '/api/web_search', '/api/web_fetch', '/api/openai/*', '/api/openai',
  '/api/experimental/*', '/api/blobs/*',
]) {
  app.all(r, async (req, reply) => passthrough(req, reply));
}

// capture inspector: shows exactly where each client parks its effort
app.get('/_capture', async (req, reply) => {
  const key = process.env.DEEPTHINK_CAPTURE_KEY;
  if (key && req.headers['x-capture-key'] !== key) {
    return reply.code(401).send({ error: 'capture key required' });
  }
  return {
    count: capRing.length,
    note: 'ring holds the last 50 request bodies (secrets redacted, blobs dropped, bodies capped); effortFields lists where the effort parameter was found and what it parsed to',
    entries: capRing,
  };
});

// everything else rides untouched to the daemon
app.all('/*', async (req, reply) => passthrough(req, reply));

// tests import { app } with DEEPTHINK_PROXY_NO_LISTEN=1
export { app };
if (process.env.DEEPTHINK_PROXY_NO_LISTEN !== '1') {
  app.listen({ port: PORT, host: HOST }, () => {
    console.error(`[effortProxy] http://${HOST}:${PORT} → ${OLLAMA_HOST} (deepthink engine when payload carries effort)`);
  });
}

async function shutdown() {
  try { await app.close(); } catch { /* already down */ }
  destroyEngines();
  capStream?.end();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);