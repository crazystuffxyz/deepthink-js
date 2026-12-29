// src/mcp-server/index.js
// assembles the full deepthink MCP server: one shared context, a registry of
// every tool, and the SDK wiring (stdio + streamable HTTP on the proxy).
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

// read the nearest package.json so the handshake version can't drift from it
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
  return name
    .replace(/^deepthink_/, '')
    .replace(/^deep_/, 'deep ')
    .split('_')
    .map((w) => (w ? w[0].toUpperCase() + w.slice(1) : w))
    .join(' ');
}

// cut long string leaves so the json body fits a budget; returns the copy + flag
function truncateStrings(value, budget) {
  let left = budget;
  let cut = false;
  const walk = (v, depth) => {
    if (typeof v === 'string') {
      if (v.length <= left) {
        left -= v.length;
        return v;
      }
      cut = true;
      const keep = Math.max(0, left);
      left = 0;
      return keep > 0 ? v.slice(0, keep) + '...[truncated]' : '[truncated]';
    }
    if (v === null || typeof v !== 'object') return v;
    if (depth > 8) {
      cut = true;
      return '[truncated]';
    }
    if (v instanceof Date) return v.toISOString();
    if (Array.isArray(v)) return v.map((x) => walk(x, depth + 1));
    const out = {};
    for (const k of Object.keys(v)) out[k] = walk(v[k], depth + 1);
    return out;
  };
  return { value: walk(value, 0), cut };
}

// a sliced json string is invalid json; trim leaves or wrap a partial prefix
function jsonWithin(value, limit) {
  let full;
  try {
    full = JSON.stringify(value);
  } catch {
    return JSON.stringify({ truncated: true, error: 'result is not JSON-serializable' });
  }
  if (full === undefined) return 'null';
  if (full.length <= limit) return full;
  const { value: shrunk } = truncateStrings(value, Math.max(128, Math.floor(limit * 0.5)));
  let text = null;
  try {
    const body =
      shrunk && typeof shrunk === 'object' && !Array.isArray(shrunk)
        ? { ...shrunk, truncated: true }
        : { truncated: true, value: shrunk };
    text = JSON.stringify(body);
  } catch {
    text = null;
  }
  if (text && text.length <= limit) return text;
  let keep = Math.max(0, limit - 100);
  let fallback = '';
  for (let tries = 0; tries < 24; tries++) {
    fallback = JSON.stringify({ truncated: true, partial: full.slice(0, keep) });
    if (fallback.length <= limit) return fallback;
    if (keep === 0) break;
    keep = Math.floor(keep * 0.8);
  }
  return fallback;
}

// tools return plain values; shape them into an MCP tool result. an explicit
// ok:false becomes an error result so clients surface it as a failure.
function shape(value) {
  const isErr = !!value && typeof value === 'object' && value.ok === false;
  const limit = isErr ? 4000 : 20000;
  let text;
  if (typeof value === 'string') {
    text = value.length > limit ? value.slice(0, limit) + '...[truncated]' : value;
  } else {
    text = jsonWithin(value, limit);
  }
  const content = [{ type: 'text', text }];
  return isErr ? { isError: true, content } : { content };
}

function run(name, fn, args, ctx) {
  return Promise.resolve(fn(normalizeToolArgs(name, args), ctx))
    .then(shape)
    .catch((err) => ({
      isError: true,
      content: [{ type: 'text', text: `error: ${err.message}` }],
    }));
}

export function createMcpServer(opts = {}) {
  const ctx = createContext(opts);
  installDispatch(ctx);

  const server = new McpServer({ name: NAME, version: VERSION }, { capabilities: { tools: {} } });

  for (const [name, fn] of Object.entries(tools)) {
    const inputSchema = getInputSchema(name) ?? {};
    server.registerTool(
      name,
      {
        title: titleCase(name),
        description: `deepthink tool: ${name}`,
        inputSchema,
      },
      (args) => run(name, fn, args, ctx)
    );
  }

  return server;
}

// stdio entry — Claude Desktop / Cursor CLI: node src/mcp.js
export async function runStdio() {
  const server = createMcpServer();
  await server.connect(new StdioServerTransport());
}

// streamable HTTP — mount at /mcp on a Fastify app
export function attachMcpRoutes(app) {
  const sessions = new Map();
  const makeSession = () => {
    const server = createMcpServer();
    const t = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (sid) => sessions.set(sid, session),
    });
    const session = { server, transport: t };
    t.onclose = () => sessions.delete(t.sessionId);
    server.connect(t);
    return session;
  };
  app.get('/mcp', async (req, reply) => {
    const sid = req.headers['mcp-session-id'];
    const s = sid ? sessions.get(sid) : null;
    if (sid && !s) return reply.code(404).send({ error: 'unknown session' });
    if (!s) return reply.code(400).send({ error: 'missing mcp-session-id' });
    reply.hijack();
    await s.transport.handleRequest(req.raw, reply.raw);
  });
  app.post('/mcp', async (req, reply) => {
    const sid = req.headers['mcp-session-id'];
    let s = sid ? sessions.get(sid) : null;
    if (sid && !s) return reply.code(404).send({ error: 'unknown session' });
    if (!s) s = makeSession();
    reply.hijack();
    await s.transport.handleRequest(req.raw, reply.raw, req.body);
  });
  app.delete('/mcp', async (req, reply) => {
    const sid = req.headers['mcp-session-id'];
    const s = sid ? sessions.get(sid) : null;
    if (sid && !s) return reply.code(404).send({ error: 'unknown session' });
    if (!s) return reply.code(400).send({ error: 'missing mcp-session-id' });
    reply.hijack();
    await s.transport.handleRequest(req.raw, reply.raw);
  });
  return sessions;
}

export { VERSION, shape };
