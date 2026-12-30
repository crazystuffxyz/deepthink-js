import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createContext } from './ctx.js';
import { installDispatch, tools } from './tools.js';
import { getInputSchema, normalizeToolArgs } from './schemas.js';

const NAME = 'deepthink';
const FALLBACK_VERSION = '2.2.0';
const MAX_SESSIONS = 32;
const SESSION_TTL_MS = 30 * 60 * 1000;

function packageVersion() {
  try {
    const pkgPath = fileURLToPath(new URL('../../package.json', import.meta.url));
    const v = JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version;
    return typeof v === 'string' && v ? v : FALLBACK_VERSION;
  } catch {
    return FALLBACK_VERSION;
  }
}

const VERSION = packageVersion();

function titleCase(name) {
  return name.replace(/^deepthink_/, '').replace(/^deep_/, 'deep ').split('_').map((w) => (w ? w[0].toUpperCase() + w.slice(1) : w)).join(' ');
}

function truncateStrings(value, budget) {
  let left = budget;
  let cut = false;
  const walk = (v, depth) => {
    if (typeof v === 'string') {
      if (v.length <= left) { left -= v.length; return v; }
      cut = true;
      const keep = Math.max(0, left);
      left = 0;
      return keep > 0 ? v.slice(0, keep) + '...[truncated]' : '[truncated]';
    }
    if (v === null || typeof v !== 'object') return v;
    if (depth > 8) { cut = true; return '[truncated]'; }
    if (v instanceof Date) return v.toISOString();
    if (Array.isArray(v)) return v.map((x) => walk(x, depth + 1));
    const out = {};
    for (const k of Object.keys(v)) out[k] = walk(v[k], depth + 1);
    return out;
  };
  return { value: walk(value, 0), cut };
}

function jsonWithin(value, limit) {
  let full;
  try { full = JSON.stringify(value); }
  catch { return JSON.stringify({ truncated: true, error: 'result is not JSON-serializable' }); }
  if (full === undefined) return 'null';
  if (full.length <= limit) return full;
  const { value: shrunk } = truncateStrings(value, Math.max(128, Math.floor(limit * 0.5)));
  let text = null;
  try {
    text = JSON.stringify(shrunk && typeof shrunk === 'object' && !Array.isArray(shrunk) ? { ...shrunk, truncated: true } : { truncated: true, value: shrunk });
  } catch {}
  if (text && text.length <= limit) return text;
  let keep = Math.max(0, limit - 100);
  let fallback = '';
  for (let i = 0; i < 24; i++) {
    fallback = JSON.stringify({ truncated: true, partial: full.slice(0, keep) });
    if (fallback.length <= limit || keep === 0) return fallback;
    keep = Math.floor(keep * 0.8);
  }
  return fallback;
}

function shape(value) {
  const isErr = !!value && typeof value === 'object' && value.ok === false;
  const limit = isErr ? 4000 : 20000;
  const text = typeof value === 'string'
    ? (value.length > limit ? value.slice(0, limit) + '...[truncated]' : value)
    : jsonWithin(value, limit);
  const content = [{ type: 'text', text }];
  return isErr ? { isError: true, content } : { content };
}

function run(name, fn, args, ctx) {
  return Promise.resolve(fn(normalizeToolArgs(name, args), ctx))
    .then(shape)
    .catch((err) => ({ isError: true, content: [{ type: 'text', text: `error: ${err.message}` }] }));
}

export function createMcpServer(opts = {}) {
  const ctx = createContext(opts);
  installDispatch(ctx);
  const server = new McpServer({ name: NAME, version: VERSION }, { capabilities: { tools: {} } });
  for (const [name, fn] of Object.entries(tools)) {
    server.registerTool(name, { title: titleCase(name), description: `deepthink tool: ${name}`, inputSchema: getInputSchema(name) ?? {} }, (args) => run(name, fn, args, ctx));
  }
  server._dtCtx = ctx;
  return server;
}

export async function runStdio() {
  const server = createMcpServer();
  await server.connect(new StdioServerTransport());
}

export function attachMcpRoutes(app) {
  const sessions = new Map();
  const dropSession = (sid) => {
    const s = sessions.get(sid);
    if (!s) return;
    sessions.delete(sid);
    try { s.server?._dtCtx?.destroy(); } catch {}
    try { s.transport?.close?.(); } catch {}
  };
  const sweepSessions = () => {
    const now = Date.now();
    for (const [sid, s] of sessions) {
      if (now - s.lastSeen > SESSION_TTL_MS) dropSession(sid);
    }
    while (sessions.size >= MAX_SESSIONS) {
      const oldest = sessions.keys().next();
      if (oldest.done) break;
      dropSession(oldest.value);
    }
  };
  const makeSession = async () => {
    sweepSessions();
    const server = createMcpServer();
    const session = { server, transport: null, lastSeen: Date.now() };
    const t = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (sid) => { sessions.set(sid, session); },
    });
    session.transport = t;
    t.onclose = () => { if (t.sessionId) dropSession(t.sessionId); };
    try {
      await server.connect(t);
    } catch (e) {
      try { server._dtCtx?.destroy(); } catch {}
      throw e;
    }
    return session;
  };
  const touch = (sid) => {
    const s = sid ? sessions.get(sid) : null;
    if (!s) return null;
    s.lastSeen = Date.now();
    sessions.delete(sid);
    sessions.set(sid, s);
    return s;
  };
  app.get('/mcp', async (req, reply) => {
    const sid = req.headers['mcp-session-id'];
    const s = touch(sid);
    if (sid && !s) return reply.code(404).send({ error: 'unknown session' });
    if (!s) return reply.code(400).send({ error: 'missing mcp-session-id' });
    reply.hijack();
    await s.transport.handleRequest(req.raw, reply.raw);
  });
  app.post('/mcp', async (req, reply) => {
    const sid = req.headers['mcp-session-id'];
    let s = touch(sid);
    if (sid && !s) return reply.code(404).send({ error: 'unknown session' });
    if (!s) {
      try { s = await makeSession(); }
      catch (e) { return reply.code(500).send({ error: e.message }); }
    }
    reply.hijack();
    await s.transport.handleRequest(req.raw, reply.raw, req.body);
  });
  app.delete('/mcp', async (req, reply) => {
    const sid = req.headers['mcp-session-id'];
    const s = touch(sid);
    if (sid && !s) return reply.code(404).send({ error: 'unknown session' });
    if (!s) return reply.code(400).send({ error: 'missing mcp-session-id' });
    reply.hijack();
    await s.transport.handleRequest(req.raw, reply.raw);
  });
  return sessions;
}

export { VERSION, shape };