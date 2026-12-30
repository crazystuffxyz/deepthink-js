import Fastify from 'fastify';
import { randomUUID, createHash, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import { TraceStore } from '../dist/index.js';
import { getEngine, destroyEngines } from './mcp.js';

const PORT = Number(process.env.DEEPTHINK_PROXY_PORT || process.env.PORT || 11436);
const HOST = process.env.HOST || '127.0.0.1';
const API_KEY = process.env.DEEPTHINK_API_KEY || null;
const HP = Number(process.env.HTTP_TIMEOUT_MS || 600_000);
const OLLAMA_HOST = normalizeHost(process.env.OLLAMA_HOST || 'http://localhost:11434');
const MAX_INFLIGHT = Number(process.env.DEEPTHINK_MAX_INFLIGHT || 8);
const HEARTBEAT_MS = 15000;
const SSE = { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' };
const MARKER = /\n*=== \[FINAL SYNTHESIS\] ===\n*/g;
const NDJSON = (o) => JSON.stringify(o) + '\n';
const ndjsonChunk = (o) => ({ created_at: new Date().toISOString(), done: false, ...o });
const LOOPBACK_RE = /^(localhost|127\.0\.0\.1|\[::1\]|::1)$/i;
const LOOPBACK_HOST_HDR_RE = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;
const LOOPBACK_ORIGIN_RE = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;

function isLoopbackHost(h) {
  return LOOPBACK_RE.test(String(h || '').trim());
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

function normalizeHost(h) {
  const s = String(h || '').trim() || 'http://localhost:11434';
  return (/^https?:\/\//.test(s) ? s : 'http://' + s).replace(/\/+$/, '');
}

const timeoutFetch = (ms) => {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  return { signal: ctrl.signal, done: () => clearTimeout(t), abort: () => ctrl.abort() };
};

let capStream = null;
if (process.env.DEEPTHINK_CAPTURE) {
  const p = process.env.DEEPTHINK_CAPTURE === '1' ? '.proxy-capture.log' : process.env.DEEPTHINK_CAPTURE;
  capStream = fs.createWriteStream(p, { flags: 'a', mode: 0o600 });
}
const CAP_RING_MAX = 50;
const capRing = [];
const CAP_RAW = process.env.DEEPTHINK_CAPTURE_RAW === '1';
if (CAP_RAW) console.error('[effortProxy] warning: DEEPTHINK_CAPTURE_RAW=1 logs unredacted headers and bodies');
const CAP_RING_OFF = process.env.DEEPTHINK_CAPTURE_RING === '0';
const CAP_BODY_MAX = Number(process.env.DEEPTHINK_CAPTURE_MAX_BYTES || 16_384);
const CAP_STR_MAX = 2_048;
const SECRET_KEY_RE = /(secret|token|password|passwd|api[-_]?key|auth|cookie|private[-_]?key|bearer)/i;
const B64_RE = /^[A-Za-z0-9+/=\r\n]+$/;

function redactString(s) {
  const cleaned = s
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [redacted]')
    .replace(/\b(?:sk|ghp|gho|AKIA)[A-Za-z0-9_-]{12,}\b/g, '[redacted]');
  if (cleaned.length > 64 && (cleaned.startsWith('data:') || cleaned.includes(';base64,'))) return `[blob ${cleaned.length} chars]`;
  if (cleaned.length > 1024 && B64_RE.test(cleaned)) return `[blob ${cleaned.length} chars]`;
  return cleaned.length > CAP_STR_MAX ? `${cleaned.slice(0, CAP_STR_MAX)}...[truncated ${cleaned.length} chars]` : cleaned;
}

function scrubValue(v, depth = 0) {
  if (v === null || v === undefined) return v;
  if (Buffer.isBuffer(v)) return `[buffer ${v.length} bytes]`;
  if (typeof v === 'string') return redactString(v);
  if (typeof v !== 'object') return v;
  if (depth > 8) return '[deep]';
  if (Array.isArray(v)) return v.map((x) => scrubValue(x, depth + 1));
  const out = {};
  for (const [k, val] of Object.entries(v)) {
    out[k] = SECRET_KEY_RE.test(k) ? '[redacted]' : scrubValue(val, depth + 1);
  }
  return out;
}

function safeBody(body) {
  if (CAP_RAW) return body;
  let json;
  try { json = JSON.stringify(scrubValue(body)); } catch { return '[unserializable]'; }
  if (json === undefined) return '[unserializable]';
  return json.length > CAP_BODY_MAX ? { _truncated: true, bytes: json.length, preview: json.slice(0, CAP_STR_MAX) } : JSON.parse(json);
}

function safeHeaders(headers) {
  if (CAP_RAW) return headers;
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) out[k] = SECRET_KEY_RE.test(k) ? '[redacted]' : v;
  return out;
}

function capture(req, body) {
  const entry = { ts: new Date().toISOString(), method: req.method, url: req.url, body: safeBody(body) };
  const seen = [];
  if (typeof body?.deepthink?.effort === 'string') seen.push(['deepthink.effort', body.deepthink.effort]);
  if (typeof req.headers?.['x-deepthink-effort'] === 'string') seen.push(['x-deepthink-effort', req.headers['x-deepthink-effort']]);
  if (typeof body?.reasoning_effort === 'string') seen.push(['reasoning_effort', body.reasoning_effort]);
  if (typeof body?.reasoning?.effort === 'string') seen.push(['reasoning.effort', body.reasoning.effort]);
  if (typeof body?.think === 'string') seen.push(['think', body.think]);
  if (body?.thinking?.budget_tokens) seen.push(['thinking.budget_tokens', body.thinking.budget_tokens]);
  if (typeof body?.output_config?.effort === 'string') seen.push(['output_config.effort', body.output_config.effort]);
  if (typeof body?.effort === 'string') seen.push(['effort', body.effort]);
  const tb = (body?.generationConfig || body?.generation_config || {})?.thinkingConfig?.thinkingBudget;
  if (tb) seen.push(['thinkingConfig.thinkingBudget', tb]);
  entry.effortFields = seen;
  entry.effort = extractEffort(body, req.headers);
  if (!CAP_RING_OFF) {
    capRing.push(entry);
    if (capRing.length > CAP_RING_MAX) capRing.splice(0, capRing.length - CAP_RING_MAX);
  }
  if (capStream) capStream.write(JSON.stringify({ ...entry, headers: safeHeaders(req.headers) }) + '\n');
}

const app = Fastify({ logger: false });
let inflight = 0;

app.addHook('onRequest', (req, reply, done) => {
  reply.header('x-deepthink-decision-model', DECISION_NONE['x-deepthink-decision-model']);
  reply.header('x-deepthink-decision-backend', DECISION_NONE['x-deepthink-decision-backend']);
  if (API_KEY && req.url !== '/health') {
    if (!safeEqual(req.headers.authorization || '', `Bearer ${API_KEY}`)) {
      reply.code(401).send({ error: 'invalid api key' });
      return;
    }
  }
  if (isLoopbackHost(HOST)) {
    const hostHdr = req.headers.host;
    if (hostHdr && !LOOPBACK_HOST_HDR_RE.test(hostHdr)) {
      reply.code(403).send({ error: 'host not allowed' });
      return;
    }
  }
  const origin = req.headers.origin;
  if (origin && !LOOPBACK_ORIGIN_RE.test(origin)) {
    reply.code(403).send({ error: 'origin not allowed' });
    return;
  }
  done();
});

app.addContentTypeParser('*', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));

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
  return b < 49152 ? 'xhigh' : 'max';
}

const DISABLED_EFFORT = new Set(['none', 'off', 'false', 'disabled', 'no']);

function tierName(raw) {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!s || DISABLED_EFFORT.has(s)) return null;
  return Object.hasOwn(TIERS, s) ? s : null;
}

function extractEffort(body, headers) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  if (typeof body.deepthink?.effort === 'string') return tierName(body.deepthink.effort);
  if (typeof headers?.['x-deepthink-effort'] === 'string') return tierName(headers['x-deepthink-effort']);
  if (typeof body.reasoning_effort === 'string') return tierName(body.reasoning_effort);
  if (typeof body.reasoning?.effort === 'string') return tierName(body.reasoning.effort);
  if (typeof body.think === 'string') return tierName(body.think);
  if (body.thinking && typeof body.thinking === 'object') {
    const type = typeof body.thinking.type === 'string' ? body.thinking.type.toLowerCase() : '';
    if (DISABLED_EFFORT.has(type)) return null;
    if (body.thinking.budget_tokens !== undefined && body.thinking.budget_tokens !== null) {
      const b = Number(body.thinking.budget_tokens);
      return b > 0 ? tierName(budgetToTier(b)) : null;
    }
    if (type === 'enabled') return 'medium';
  }
  if (typeof body.output_config?.effort === 'string') return tierName(body.output_config.effort);
  if (typeof body.effort === 'string') return tierName(body.effort);
  const g = body.generationConfig || body.generation_config || {};
  const tb = g.thinkingConfig?.thinkingBudget ?? g.thinking_config?.thinking_budget ?? body.thinkingConfig?.thinkingBudget;
  return Number(tb) > 0 ? tierName(budgetToTier(Number(tb))) : null;
}

function hasEffortField(body, headers) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  if (body.deepthink?.effort != null || headers?.['x-deepthink-effort'] !== undefined) return true;
  if (body.reasoning_effort !== undefined || body.reasoning?.effort !== undefined || body.think !== undefined) return true;
  if (body.output_config?.effort !== undefined || body.effort !== undefined || body.thinking !== undefined || body.thinkingConfig !== undefined) return true;
  const g = body.generationConfig || body.generation_config || {};
  return g.thinkingConfig !== undefined || g.thinking_config !== undefined;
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
const DECISION_NONE = { 'x-deepthink-decision-model': 'none', 'x-deepthink-decision-backend': 'local' };

function decisionHeaders(decision) {
  return decision
    ? { 'x-deepthink-decision-model': String(decision.model || 'none'), 'x-deepthink-decision-backend': String(decision.backend || 'local') }
    : DECISION_NONE;
}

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
  const base = Math.max(diff, tierIndexFor('depth', plan?.recommendedDepth), tierIndexFor('checks', plan?.recommendedChecks));
  const tier = AUTO_LADDER[Math.min(AUTO_LADDER.length - 1, base + (plan?.isProof ? 1 : 0))];
  return Object.hasOwn(TIERS, tier) ? tier : null;
}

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
  const cutoff = new Promise((resolve) => { timer = setTimeout(() => { ac.abort(); resolve(null); }, AUTO_BUDGET_MS); });
  let plan = null;
  try { plan = await Promise.race([run, cutoff]); } catch { plan = null; } finally { clearTimeout(timer); }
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
    if (Date.now() - hit.ts <= AUTO_CACHE_TTL_MS) { autoCache.delete(key); autoCache.set(key, hit); return hit; }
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

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((c) => (c && c.text) || '').join('\n');
  return String(content ?? '');
}

function normalizeRequest(body, pathModel) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  if (Array.isArray(body.messages)) {
    const msgs = body.messages.filter((m) => m && typeof m === 'object');
    if (!msgs.length) return null;
    const system = typeof body.system === 'string' ? body.system : (Array.isArray(body.system) ? body.system.map((b) => b?.text || '').join('\n') : '');
    return {
      prompt: msgs.map((m) => `<${m.role}>\n${textOf(m.content)}\n</${m.role}>`).join('\n\n'),
      system,
      model: body.model,
      stream: body.stream === true,
    };
  }
  if (body.input !== undefined) {
    const toTxt = (c) => (typeof c === 'string' ? c : (Array.isArray(c) ? c.map((p) => p?.text ?? p?.content ?? '').join('\n') : String(c?.text ?? '')));
    const items = Array.isArray(body.input) ? body.input : [{ role: 'user', content: body.input }];
    return {
      prompt: items.map((m) => `<${m?.role || 'user'}>\n${toTxt(m?.content)}\n</${m?.role || 'user'}>`).join('\n\n'),
      system: body.instructions || '',
      model: body.model,
      stream: body.stream === true,
    };
  }
  if (Array.isArray(body.contents)) {
    const contents = body.contents.filter((c) => c && typeof c === 'object');
    if (!contents.length) return null;
    const sysOf = (si) => (Array.isArray(si?.parts) ? si.parts.map((p) => p?.text || '').join('\n') : '');
    return {
      prompt: contents.map((c) => {
        const role = c.role === 'model' ? 'assistant' : (c.role || 'user');
        return `<${role}>\n${(Array.isArray(c.parts) ? c.parts : []).map((p) => p?.text || '').join('')}\n</${role}>`;
      }).join('\n\n'),
      system: sysOf(body.systemInstruction) || sysOf(body.system_instruction),
      model: String(body.model || pathModel || '').replace(/^models\//, '').replace(/:.*$/, ''),
      stream: false,
    };
  }
  return typeof body.prompt === 'string' ? { prompt: body.prompt, system: body.system || '', model: body.model, stream: body.stream === true } : null;
}

function usageOf(trace) {
  let p = 0;
  let c = 0;
  const evs = trace.toJSON();
  for (let i = 0; i < evs.length; i++) {
    if (evs[i].promptTokens) p += evs[i].promptTokens;
    if (evs[i].responseTokens) c += evs[i].responseTokens;
  }
  return { prompt_tokens: p, completion_tokens: c, total_tokens: p + c };
}

function thinkingCollector(genOpts) {
  const box = { t: '' };
  return { box, opts: { ...genOpts, onChunk: (c, meta) => { if (meta?.kind === 'thinking') box.t += String(c || ''); } } };
}

function answerText(answer) {
  return typeof answer === 'object' && answer !== null ? JSON.stringify(answer) : String(answer);
}

// hold inflight until engine promise settles even if client disconnects early
function runTracked(promise, signal) {
  inflight++;
  promise.finally(() => { inflight = Math.max(0, inflight - 1); }).catch(() => {});
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(new Error('client disconnected'));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new Error('client disconnected'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (v) => { signal.removeEventListener('abort', onAbort); resolve(v); },
      (e) => { signal.removeEventListener('abort', onAbort); reject(e); }
    );
  });
}

async function passthrough(req, reply, dh = DECISION_NONE) {
  const method = String(req.method || 'GET').toUpperCase();
  const sendBody = method !== 'GET' && method !== 'HEAD';
  let body;
  if (sendBody) body = Buffer.isBuffer(req.body) ? req.body : (req.body != null ? JSON.stringify(req.body) : undefined);
  const headers = { ...req.headers };
  delete headers.host; delete headers.connection; delete headers['content-length']; delete headers['accept-encoding']; delete headers['transfer-encoding'];
  const t = timeoutFetch(HP);
  let started = false;
  let clientGone = false;
  const onClose = () => { if (!reply.raw.writableEnded) { clientGone = true; t.abort(); } };
  reply.raw.once('close', onClose);
  const init = { method, headers, signal: t.signal };
  if (sendBody && body !== undefined) { init.body = body; init.duplex = 'half'; }
  try {
    const upstream = await fetch(OLLAMA_HOST + req.url, init);
    const out = {};
    upstream.headers.forEach((v, k) => {
      if (!['content-encoding', 'transfer-encoding', 'connection', 'content-length'].includes(k)) out[k] = v;
    });
    Object.assign(out, dh);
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
      if (reply.raw.destroyed || clientGone) { try { reply.hijack(); } catch {} return reply; }
      start();
    }
    if (!reply.raw.writableEnded && !reply.raw.destroyed) reply.raw.end();
    return reply;
  } catch {
    if (!started) {
      if (clientGone || reply.raw.destroyed) { try { reply.hijack(); } catch {} return reply; }
      return reply.code(502).send({ error: 'upstream unavailable' });
    }
    if (!reply.raw.writableEnded) { try { reply.raw.destroy(); } catch {} }
    return reply;
  } finally {
    reply.raw.off('close', onClose);
    t.done();
  }
}

function startHeartbeat(raw) {
  const hb = setInterval(() => {
    if (raw.destroyed) { clearInterval(hb); return; }
    raw.write(': keep-alive\n\n');
  }, HEARTBEAT_MS);
  raw.on('close', () => clearInterval(hb));
}

const firstModel = { name: null };
if (process.env.DEEPTHINK_PROXY_NO_LISTEN !== '1') {
  (async () => {
    try {
      const r = await fetch(OLLAMA_HOST + '/api/tags', { signal: AbortSignal.timeout(3000) });
      const j = await r.json();
      const names = (j?.models || []).map((m) => m.name).filter(Boolean);
      firstModel.name = names.find((n) => /^gemma4:31b-cloud$/i.test(n)) || null;
    } catch {}
  })();
}

function defaultModel() {
  return process.env.DEEPTHINK_MODEL || process.env.OLLAMA_MODEL || firstModel.name || 'gemma4:31b-cloud';
}

async function engineReply(req, reply, framing, body, effort, pathModel, dh = DECISION_NONE) {
  const norm = normalizeRequest(body, pathModel);
  if (!norm) return passthrough(req, reply, dh);
  const tier = Object.hasOwn(TIERS, effort) ? TIERS[effort] : null;
  if (!tier) return passthrough(req, reply, dh);
  const engine = getEngine(norm.model || defaultModel());
  const model = engine.model;
  const trace = new TraceStore('flat', 500);
  const genOpts = {
    depth: tier.depth,
    checks: tier.checks,
    mcts: tier.mcts,
    systemPrompt: norm.system || undefined,
    autoSystemPrompt: true,
    _trace: trace,
    pipelineThinking: body.deepthink?.pipelineThinking !== false,
    ...(body.deepthink?.ollamaOutput === true ? { ollamaOutput: true } : {}),
  };
  const ndjsonFraming = framing === 'chat' || framing === 'generate';
  const wantStream = framing === 'gemini' ? String(req.url).includes('streamGenerateContent') : norm.stream;
  const t0 = Date.now();
  if (wantStream && framing !== 'gemini') {
    reply.hijack();
    reply.raw.writeHead(200, ndjsonFraming
      ? { 'Content-Type': 'application/x-ndjson', 'x-deepthink-effort': String(effort), ...dh }
      : { ...SSE, 'x-deepthink-effort': String(effort), ...dh });
    if (!ndjsonFraming) startHeartbeat(reply.raw);
  }
  const ac = new AbortController();
  const kill = () => { if (!ac.signal.aborted) ac.abort(); };
  reply.raw.once('close', () => { if (!reply.raw.writableEnded) kill(); });
  req.raw.once('aborted', kill);
  req.raw.once('error', kill);
  const generate = (prompt, o) => runTracked(engine.generate(prompt, { ...o, signal: ac.signal }), ac.signal);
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
        return reply.send({ id, type: 'message', role: 'assistant', model, content, stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: u.prompt_tokens, output_tokens: u.completion_tokens } });
      }
      emit({ type: 'message_start', message: { id, type: 'message', role: 'assistant', model, content: [], stop_reason: null, usage: { input_tokens: 0, output_tokens: 0 } } });
      let idx = -1;
      let opened = false;
      let inThinking = false;
      const openBlock = (type) => { idx++; opened = true; inThinking = type === 'thinking'; emit({ type: 'content_block_start', index: idx, content_block: type === 'thinking' ? { type: 'thinking', thinking: '' } : { type: 'text', text: '' } }); };
      const closeBlock = () => { if (opened) { opened = false; emit({ type: 'content_block_stop', index: idx }); } };
      let contentSeen = false;
      const answer = await generate(norm.prompt, {
        ...genOpts,
        onChunk: (chunk, meta) => {
          const text = String(chunk || '').replace(MARKER, '');
          if (!text) return;
          if (meta.kind === 'thinking') {
            if (!opened || !inThinking) { closeBlock(); openBlock('thinking'); }
            emit({ type: 'content_block_delta', index: idx, delta: { type: 'thinking_delta', thinking: text } });
          } else {
            contentSeen = true;
            if (!opened || inThinking) { closeBlock(); openBlock('text'); }
            emit({ type: 'content_block_delta', index: idx, delta: { type: 'text_delta', text } });
          }
        },
      });
      if (ac.signal.aborted) return reply;
      if (!contentSeen) {
        const text = answerText(answer).replace(MARKER, '');
        if (text) {
          if (!opened || inThinking) { closeBlock(); openBlock('text'); }
          emit({ type: 'content_block_delta', index: idx, delta: { type: 'text_delta', text } });
        }
      }
      closeBlock();
      const u = usageOf(trace);
      emit({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: u.completion_tokens } });
      emit({ type: 'message_stop' });
      if (!reply.raw.destroyed) reply.raw.end();
      return reply;
    }
    if (framing === 'openai') {
      const id = `chatcmpl-${randomUUID()}`;
      const created = Math.floor(Date.now() / 1000);
      if (wantStream) {
        const chunk = (delta, finish = null) => { if (!reply.raw.destroyed) reply.raw.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`); };
        chunk({ role: 'assistant', content: '' });
        let contentSeen = false;
        const answer = await generate(norm.prompt, {
          ...genOpts,
          onChunk: (c2, meta) => {
            const text = String(c2 || '').replace(MARKER, '');
            if (!text || reply.raw.destroyed) return;
            if (meta.kind === 'thinking') chunk({ content: '', reasoning: text, reasoning_content: text });
            else { contentSeen = true; chunk({ content: text }); }
          },
        });
        if (ac.signal.aborted) return reply;
        if (!contentSeen) {
          const text = answerText(answer).replace(MARKER, '');
          if (text) chunk({ content: text });
        }
        chunk({}, 'stop');
        const includeUsage = body.stream_options && body.stream_options.include_usage === true;
        const tail = (includeUsage ? `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [], usage: usageOf(trace) })}\n\n` : '') + 'data: [DONE]\n\n';
        if (!reply.raw.destroyed) reply.raw.end(tail);
        return reply;
      }
      const { box, opts } = thinkingCollector(genOpts);
      const r = await generate(norm.prompt, opts);
      const message = { role: 'assistant', content: String(r).replace(MARKER, '') };
      if (box.t) message.reasoning_content = box.t;
      return reply.send({ id, object: 'chat.completion', created, model, choices: [{ index: 0, message, finish_reason: 'stop' }], usage: usageOf(trace) });
    }
    if (framing === 'responses') {
      const rid = `resp_${randomUUID()}`;
      if (wantStream) {
        let seq = 0;
        const emit = (obj) => { if (!reply.raw.destroyed) reply.raw.write(`event: ${obj.type}\ndata: ${JSON.stringify(obj)}\n\n`); };
        const base = { id: rid, object: 'response', created_at: Math.floor(t0 / 1000), model, usage: null };
        emit({ type: 'response.created', sequence_number: seq++, response: { ...base, status: 'in_progress', output: [] } });
        emit({ type: 'response.in_progress', sequence_number: seq++, response: { ...base, status: 'in_progress', output: [] } });
        let reasoningAdded = false;
        let messageAdded = false;
        let reasoningTxt = '';
        let text = '';
        let nextIndex = 0;
        let reasoningIndex = -1;
        let messageIndex = -1;
        const addReasoning = () => { reasoningAdded = true; reasoningIndex = nextIndex++; emit({ type: 'response.output_item.added', sequence_number: seq++, output_index: reasoningIndex, item: { type: 'reasoning', id: `rs_${rid.slice(5)}`, summary: [] } }); };
        const addMessage = () => { messageAdded = true; messageIndex = nextIndex++; emit({ type: 'response.output_item.added', sequence_number: seq++, output_index: messageIndex, item: { type: 'message', id: `msg_${rid.slice(5)}`, status: 'in_progress', role: 'assistant', content: [] } }); };
        const answer = await generate(norm.prompt, {
          ...genOpts,
          onChunk: (c2, meta) => {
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
          },
        });
        if (ac.signal.aborted) return reply;
        if (!messageAdded) {
          const fallback = answerText(answer).replace(MARKER, '');
          if (fallback) { addMessage(); text = fallback; emit({ type: 'response.output_text.delta', sequence_number: seq++, item_id: `msg_${rid.slice(5)}`, output_index: messageIndex, content_index: 0, delta: fallback }); }
        }
        const u = usageOf(trace);
        const output = [];
        if (reasoningAdded) output[reasoningIndex] = { type: 'reasoning', id: `rs_${rid.slice(5)}`, summary: [{ type: 'summary_text', text: reasoningTxt }] };
        if (messageAdded) output[messageIndex] = { type: 'message', id: `msg_${rid.slice(5)}`, status: 'completed', role: 'assistant', content: [{ type: 'output_text', text, annotations: [] }] };
        emit({ type: 'response.completed', sequence_number: seq++, response: { id: rid, object: 'response', created_at: Math.floor(t0 / 1000), status: 'completed', model, output: output.filter(Boolean), usage: { input_tokens: u.prompt_tokens, output_tokens: u.completion_tokens, total_tokens: u.prompt_tokens + u.completion_tokens } } });
        if (!reply.raw.destroyed) reply.raw.end();
        return reply;
      }
      const { box, opts } = thinkingCollector(genOpts);
      const r = await generate(norm.prompt, opts);
      const u = usageOf(trace);
      const output = [];
      if (box.t) output.push({ type: 'reasoning', id: `rs_${rid.slice(5)}`, summary: [{ type: 'summary_text', text: box.t }] });
      output.push({ type: 'message', id: `msg_${rid.slice(5)}`, status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: String(r).replace(MARKER, ''), annotations: [] }] });
      return reply.send({ id: rid, object: 'response', created_at: Math.floor(t0 / 1000), status: 'completed', model, instructions: norm.system || null, output, usage: { input_tokens: u.prompt_tokens, output_tokens: u.completion_tokens, total_tokens: u.prompt_tokens + u.completion_tokens } });
    }
    if (framing === 'completions') {
      const r = await generate(norm.prompt, genOpts);
      return reply.send({ id: `cmpl-${randomUUID()}`, object: 'text_completion', created: Math.floor(t0 / 1000), model, choices: [{ text: String(r).replace(MARKER, ''), index: 0, finish_reason: 'stop' }], usage: usageOf(trace) });
    }
    if (framing === 'gemini') {
      const { box, opts } = thinkingCollector(genOpts);
      const r = await generate(norm.prompt, opts);
      if (ac.signal.aborted) { try { reply.hijack(); } catch {} return reply; }
      const parts = [];
      if (String(box.t || '').trim()) parts.push({ text: box.t, thought: true });
      parts.push({ text: String(r).replace(MARKER, '') });
      const candidate = { candidates: [{ content: { parts, role: 'model' }, finishReason: 'STOP' }] };
      if (String(req.url).includes('streamGenerateContent')) {
        reply.hijack();
        if (String(req.url).includes('alt=sse')) {
          reply.raw.writeHead(200, { ...SSE, ...dh });
          reply.raw.end(`data: ${JSON.stringify(candidate)}\n\n`);
        } else {
          reply.raw.writeHead(200, { 'Content-Type': 'application/json', ...dh });
          reply.raw.end(JSON.stringify([candidate]));
        }
        return reply;
      }
      return reply.send(candidate);
    }
    if (framing === 'generate') {
      if (wantStream) {
        const out = { response: '', thinking: '' };
        let contentSeen = false;
        const answer = await generate(norm.prompt, {
          ...genOpts,
          onChunk: (c2, meta) => {
            const text = String(c2 || '').replace(MARKER, '');
            if (!text || reply.raw.destroyed) return;
            if (meta.kind === 'thinking') { out.thinking += text; line(ndjsonChunk({ model, response: '', thinking: text })); }
            else { contentSeen = true; out.response += text; line(ndjsonChunk({ model, response: text })); }
          },
        });
        if (ac.signal.aborted) return reply;
        if (!contentSeen) {
          const text = answerText(answer).replace(MARKER, '');
          if (text) { out.response += text; line(ndjsonChunk({ model, response: text })); }
        }
        const u = usageOf(trace);
        if (!reply.raw.destroyed) reply.raw.end(NDJSON({ created_at: new Date().toISOString(), model, response: out.response, ...(out.thinking ? { thinking: out.thinking } : {}), done: true, done_reason: 'stop', total_duration: Date.now() - t0, prompt_eval_count: u.prompt_tokens, eval_count: u.completion_tokens }));
        return reply;
      }
      const { box, opts } = thinkingCollector(genOpts);
      const r = await generate(norm.prompt, opts);
      const u = usageOf(trace);
      return reply.send({ model, response: String(r).replace(MARKER, ''), ...(box.t ? { thinking: box.t } : {}), done: true, done_reason: 'stop', total_duration: Date.now() - t0, prompt_eval_count: u.prompt_tokens, eval_count: u.completion_tokens });
    }
    if (wantStream) {
      const content = { text: '', thinking: '' };
      let contentSeen = false;
      const answer = await generate(norm.prompt, {
        ...genOpts,
        onChunk: (c2, meta) => {
          const text = String(c2 || '').replace(MARKER, '');
          if (!text || reply.raw.destroyed) return;
          if (meta.kind === 'thinking') { content.thinking += text; line(ndjsonChunk({ model, message: { role: 'assistant', content: '', thinking: text } })); }
          else { contentSeen = true; content.text += text; line(ndjsonChunk({ model, message: { role: 'assistant', content: text } })); }
        },
      });
      if (ac.signal.aborted) return reply;
      if (!contentSeen) {
        const text = answerText(answer).replace(MARKER, '');
        if (text) { content.text += text; line(ndjsonChunk({ model, message: { role: 'assistant', content: text } })); }
      }
      const u = usageOf(trace);
      if (!reply.raw.destroyed) reply.raw.end(NDJSON({ created_at: new Date().toISOString(), model, message: { role: 'assistant', content: content.text, ...(content.thinking ? { thinking: content.thinking } : {}) }, done: true, done_reason: 'stop', total_duration: Date.now() - t0, prompt_eval_count: u.prompt_tokens, eval_count: u.completion_tokens }));
      return reply;
    }
    const { box, opts } = thinkingCollector(genOpts);
    const r = await generate(norm.prompt, opts);
    return reply.send({ model, message: { role: 'assistant', content: String(r).replace(MARKER, ''), ...(box.t ? { thinking: box.t } : {}) }, done: true, done_reason: 'stop' });
  } catch (e) {
    if (ac.signal.aborted) {
      if (reply.raw.headersSent) { if (!reply.raw.writableEnded && !reply.raw.destroyed) { try { reply.raw.end(); } catch {} } }
      else { try { reply.hijack(); } catch {} }
      return reply;
    }
    if (!reply.raw.headersSent) return reply.code(500).send({ error: { message: e.message } });
    if (!reply.raw.writableEnded) reply.raw.end();
    return reply;
  }
}

app.get('/health', async () => ({ ok: true, inflight, capture: !!capStream }));

async function gate(req, reply, framing, pathModel) {
  const body = req.body;
  if (req.method !== 'POST' || body === undefined || Buffer.isBuffer(body)) return passthrough(req, reply);
  capture(req, body);
  const deep = body && typeof body === 'object' && !Array.isArray(body) && body.deepthink && typeof body.deepthink === 'object' ? body.deepthink : null;
  let effort = extractEffort(body, req.headers);
  let decision = null;
  const wantsAuto = deep?.autoEffort === true || (deep?.autoEffort !== false && !hasEffortField(body, req.headers));
  if (wantsAuto) {
    if (inflight >= MAX_INFLIGHT) { reply.code(429).send({ error: 'too many concurrent deepthink calls' }); return reply; }
    const pick = await planAutoEffort(autoText(body, pathModel));
    if (pick) { effort = pick.tier; decision = { model: pick.model, backend: pick.backend }; }
  }
  const dh = decisionHeaders(decision);
  for (const [k, v] of Object.entries(dh)) reply.header(k, v);
  if (!effort) return passthrough(req, reply, dh);
  reply.header('x-deepthink-effort', String(effort));
  if (inflight >= MAX_INFLIGHT) { reply.code(429).send({ error: 'too many concurrent deepthink calls' }); return reply; }
  return engineReply(req, reply, framing, body, effort, pathModel, dh);
}

app.post('/api/chat', async (req, reply) => gate(req, reply, 'chat'));
app.post('/api/generate', async (req, reply) => gate(req, reply, 'generate'));
app.post('/v1/chat/completions', async (req, reply) => gate(req, reply, 'openai'));
app.post('/v1/messages', async (req, reply) => gate(req, reply, 'anthropic'));
app.post('/v1/responses', async (req, reply) => gate(req, reply, 'responses'));
app.post('/v1/completions', async (req, reply) => gate(req, reply, 'completions'));
app.post('/v1beta/models/:seg', async (req, reply) => {
  const seg = String(req.params.seg || '');
  const ci = seg.lastIndexOf(':');
  const action = ci >= 0 ? seg.slice(ci + 1) : '';
  if (!action.includes('generate')) return passthrough(req, reply);
  return gate(req, reply, 'gemini', (ci >= 0 ? seg.slice(0, ci) : seg).replace(/^models\//, ''));
});
app.get('/v1/models', async () => {
  const list = await fetch(OLLAMA_HOST + '/api/tags', { signal: AbortSignal.timeout(3000) }).catch(() => null);
  const tags = list ? await list.json().catch(() => ({ models: [] })) : { models: [] };
  return { object: 'list', data: (tags.models || []).map((m) => ({ id: m.name, object: 'model', created: 0, owned_by: 'ollama' })) };
});

for (const r of [
  '/api/version', '/api/tags', '/api/ps', '/api/show', '/api/pull', '/api/push',
  '/api/copy', '/api/delete', '/api/create', '/api/embed', '/api/embeddings',
  '/api/me', '/api/web_search', '/api/web_fetch', '/api/openai/*', '/api/openai',
  '/api/experimental/*', '/api/blobs/*',
]) {
  app.all(r, async (req, reply) => passthrough(req, reply));
}

app.get('/_capture', async (req, reply) => {
  const key = process.env.DEEPTHINK_CAPTURE_KEY;
  if (key && !safeEqual(req.headers['x-capture-key'] || '', key)) {
    return reply.code(401).send({ error: 'capture key required' });
  }
  return { count: capRing.length, entries: capRing };
});

app.all('/*', async (req, reply) => passthrough(req, reply));

export { app };
if (process.env.DEEPTHINK_PROXY_NO_LISTEN !== '1') {
  if (!isLoopbackHost(HOST) && !API_KEY) {
    console.error(`[effortProxy] refusing to bind non-loopback host "${HOST}" without DEEPTHINK_API_KEY`);
    process.exit(1);
  }
  app.listen({ port: PORT, host: HOST }, () => {
    console.error(`[effortProxy] http://${HOST}:${PORT} listening`);
  });
}

async function shutdown() {
  try { await app.close(); } catch {}
  destroyEngines();
  capStream?.end();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);