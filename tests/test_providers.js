// tests/test_providers.js — provider adapters against local mock servers (pure, no network).
'use strict';

import assert from 'node:assert/strict';
import http from 'node:http';
import {
  makeTimeoutFetch,
  buildProviderClient,
  buildOllamaClient,
  buildOpenAICompatClient,
  buildClaudeClient,
  buildCustomClient
} from '../dist/providers/index.js';
import {
  queryWithCookies,
  resolveModel,
  DEFAULT_MODEL,
  MODELS,
  sanitizeMultipartFilename
} from '../dist/providers/gemini.js';

let pass = 0;
let fail = 0;
async function test(label, fn) {
  try {
    await fn();
    console.log(`  ok  ${label}`);
    pass++;
  } catch (e) {
    fail++;
    console.log(`  FAIL ${label}\n      ${String(e && e.message ? e.message : e).split('\n').join('\n      ')}`);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// handler(req, res, raw, parsedJson) — parsed is null for non-json bodies
async function mockServer(handler) {
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      let parsed = null;
      try { parsed = JSON.parse(raw); } catch { /* non-json body */ }
      Promise.resolve(handler(req, res, raw, parsed)).catch((err) => {
        try { res.statusCode = 500; res.end(String(err)); } catch { /* socket gone */ }
      });
    });
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${srv.address().port}`,
    close: () => new Promise((resolve) => { srv.closeAllConnections?.(); srv.close(resolve); })
  };
}
const sendJson = (res, obj, code = 200) => {
  res.writeHead(code, { 'content-type': 'application/json' });
  res.end(JSON.stringify(obj));
};
const sendSse = (res, payloads) => {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const p of payloads) res.write(typeof p === 'string' ? p : `data: ${JSON.stringify(p)}\n\n`);
  res.end();
};

console.log('test_providers');

// ---------- existing smoke checks ----------

await test('providers: ollama client exposes chat()', () => {
  const ollama = buildOllamaClient({ host: 'http://localhost:11434' }, null);
  assert.equal(typeof ollama.chat, 'function');
});

await test('providers: openai-compat client exposes chat()', () => {
  const oci = buildOpenAICompatClient({ baseUrl: 'https://example.com/v1' }, 'sk-test');
  assert.equal(typeof oci.chat, 'function');
});

await test('providers: buildProviderClient routes every provider name', () => {
  for (const provider of ['ollama', 'openai-compat', 'lmstudio', 'claude', 'gemini', 'perplexity', 'grok', 'custom']) {
    const c = buildProviderClient({ provider });
    assert.equal(typeof c.chat, 'function', provider);
  }
});

// ---------- PROV-07: timeout fetch keeps timer until body is consumed ----------

await test('PROV-07 makeTimeoutFetch keeps abort timer alive through the body read', async () => {
  const srv = await mockServer((req, res) => {
    if (req.url === '/ok') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('complete-body');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.write('partial');
  });
  try {
    const good = makeTimeoutFetch(100);
    assert.equal(await (await good(`${srv.url}/ok`)).text(), 'complete-body');
    await sleep(150);

    const slow = makeTimeoutFetch(150);
    const t0 = Date.now();
    const stalled = await slow(`${srv.url}/stall`);
    await assert.rejects(() => stalled.text(), (e) => e?.name === 'AbortError');
    const ms = Date.now() - t0;
    assert.ok(ms < 1500, `stalled body read took ${ms}ms`);
    assert.ok(ms >= 100, `timer fired too early (${ms}ms)`);
  } finally {
    await srv.close();
  }
});

await test('PROV-07 makeTimeoutFetch relays outer AbortSignal to stalled body read', async () => {
  const srv = await mockServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.write('partial');
  });
  try {
    const ac = new AbortController();
    const tf = makeTimeoutFetch(10_000, ac.signal);
    const res = await tf(`${srv.url}/stall`);
    setTimeout(() => ac.abort(), 60);
    const t0 = Date.now();
    await assert.rejects(() => res.text(), (e) => e?.name === 'AbortError');
    assert.ok(Date.now() - t0 < 2000, 'outer abort did not reach the body reader');

    const pre = makeTimeoutFetch(10_000, AbortSignal.abort());
    await assert.rejects(() => pre(`${srv.url}/stall`), (e) => e?.name === 'AbortError');
  } finally {
    await srv.close();
  }
});

await test('PROV-07 ollama stream against stalled upstream rejects within OLLAMA_TIMEOUT_MS', async () => {
  const srv = await mockServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/x-ndjson' });
    res.write(JSON.stringify({ model: 'm', message: { role: 'assistant', content: 'PARTIAL' }, done: false }) + '\n');
  });
  const prev = process.env.OLLAMA_TIMEOUT_MS;
  process.env.OLLAMA_TIMEOUT_MS = '250';
  try {
    const client = buildOllamaClient({ host: srv.url }, 'k-stall');
    const chunks = [];
    const t0 = Date.now();
    await assert.rejects(
      () => client.chat({ model: 'm', messages: [{ role: 'user', content: 'hi' }], stream: true, onChunk: (c) => chunks.push(c) }),
      (e) => e?.name === 'AbortError' || /abort/i.test(String(e?.message))
    );
    const ms = Date.now() - t0;
    assert.ok(ms < 2500, `stalled ollama stream took ${ms}ms`);
  } finally {
    if (prev === undefined) delete process.env.OLLAMA_TIMEOUT_MS;
    else process.env.OLLAMA_TIMEOUT_MS = prev;
    await srv.close();
  }
});

// ---------- PROV-08: openai-compat reasoning / usage / stream_options ----------

await test('PROV-08 openai-compat non-stream parses reasoning_content, usage and latency', async () => {
  let reqBody = null;
  const srv = await mockServer((req, res, raw, body) => {
    reqBody = body;
    sendJson(res, {
      choices: [{ message: { content: 'CT', reasoning_content: 'RT2' } }],
      usage: { prompt_tokens: 99, completion_tokens: 11 }
    });
  });
  try {
    const client = buildOpenAICompatClient({ baseUrl: srv.url }, 'sk-test');
    const r = await client.chat({ model: 'm', messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(r.content, 'CT');
    assert.equal(r.thinking, 'RT2');
    assert.equal(r.promptTokens, 99);
    assert.equal(r.responseTokens, 11);
    assert.equal(typeof r.latencyMs, 'number');
    assert.ok(r.latencyMs >= 0);
    assert.equal(reqBody.stream, false);
    assert.equal(reqBody.stream_options, undefined);
  } finally {
    await srv.close();
  }
});

await test('PROV-08 openai-compat falls back to message.reasoning and null usage', async () => {
  const srv = await mockServer((req, res) => {
    sendJson(res, { choices: [{ message: { content: 'C', reasoning: 'R-ALT' } }] });
  });
  try {
    const client = buildOpenAICompatClient({ baseUrl: srv.url }, 'sk-test');
    const r = await client.chat({ model: 'm', messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(r.content, 'C');
    assert.equal(r.thinking, 'R-ALT');
    assert.equal(r.promptTokens, null);
    assert.equal(r.responseTokens, null);
    assert.equal(typeof r.latencyMs, 'number');
  } finally {
    await srv.close();
  }
});

await test('PROV-08 openai-compat stream requests stream_options and parses reasoning + usage chunks', async () => {
  let reqBody = null;
  const srv = await mockServer((req, res, raw, body) => {
    reqBody = body;
    sendSse(res, [
      { choices: [{ delta: { reasoning_content: 'RT' } }] },
      { choices: [{ delta: { content: 'CT' } }] },
      { choices: [], usage: { prompt_tokens: 7, completion_tokens: 3 } },
      'data: [DONE]\n\n'
    ]);
  });
  try {
    const client = buildOpenAICompatClient({ baseUrl: srv.url }, 'sk-test');
    const seen = [];
    const r = await client.chat({
      model: 'm',
      messages: [{ role: 'user', content: 'hi' }],
      stream: true,
      onChunk: (c, meta) => seen.push(`${meta.kind}:${c}`)
    });
    assert.equal(reqBody.stream, true);
    assert.deepEqual(reqBody.stream_options, { include_usage: true });
    assert.equal(r.content, 'CT');
    assert.equal(r.thinking, 'RT');
    assert.equal(r.promptTokens, 7);
    assert.equal(r.responseTokens, 3);
    assert.equal(typeof r.latencyMs, 'number');
    assert.deepEqual(seen, ['thinking:RT', 'content:CT']);
  } finally {
    await srv.close();
  }
});

await test('PROV-08 streamUsage:false omits stream_options and leaves usage null', async () => {
  let reqBody = null;
  const srv = await mockServer((req, res, raw, body) => {
    reqBody = body;
    sendSse(res, [{ choices: [{ delta: { content: 'ONLY' } }] }, 'data: [DONE]\n\n']);
  });
  try {
    const client = buildOpenAICompatClient({ baseUrl: srv.url, streamUsage: false }, 'sk-test');
    const r = await client.chat({ model: 'm', messages: [{ role: 'user', content: 'hi' }], stream: true, onChunk: () => {} });
    assert.equal(reqBody.stream_options, undefined);
    assert.equal(r.content, 'ONLY');
    assert.equal(r.promptTokens, null);
    assert.equal(r.responseTokens, null);
  } finally {
    await srv.close();
  }
});

// ---------- PROV-09: claude + custom usage tokens, latency, stream usage events ----------

await test('PROV-09 claude non-stream maps usage tokens, latency and thinking blocks', async () => {
  let reqHeaders = null;
  let reqBody = null;
  const srv = await mockServer((req, res, raw, body) => {
    reqHeaders = req.headers;
    reqBody = body;
    sendJson(res, {
      content: [{ type: 'thinking', thinking: 'TH' }, { type: 'text', text: 'ANSWER' }],
      usage: { input_tokens: 111, output_tokens: 22 }
    });
  });
  try {
    const client = buildClaudeClient({ baseUrl: srv.url, apiKey: 'k-cl' }, 'k-cl');
    const r = await client.chat({
      model: 'claude-test',
      messages: [{ role: 'system', content: 'SYS' }, { role: 'user', content: 'hi' }]
    });
    assert.equal(r.content, 'ANSWER');
    assert.equal(r.thinking, 'TH');
    assert.equal(r.promptTokens, 111);
    assert.equal(r.responseTokens, 22);
    assert.equal(typeof r.latencyMs, 'number');
    assert.equal(reqHeaders['x-api-key'], 'k-cl');
    assert.equal(reqHeaders['anthropic-version'], '2023-06-01');
    assert.equal(reqBody.system, 'SYS');
    assert.equal(reqBody.messages.some((m) => m.role === 'system'), false);
    assert.equal(reqBody.stream, false);
  } finally {
    await srv.close();
  }
});

await test('PROV-09 claude stream parses message_start/message_delta usage events', async () => {
  const srv = await mockServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 111, output_tokens: 1 } } })}\n\n`);
    res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'TH' } })}\n\n`);
    res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'ANS' } })}\n\n`);
    res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', usage: { output_tokens: 22 } })}\n\n`);
    res.write(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
    res.end();
  });
  try {
    const client = buildClaudeClient({ baseUrl: srv.url }, 'k-cl');
    const seen = [];
    const r = await client.chat({
      model: 'm',
      messages: [{ role: 'user', content: 'hi' }],
      stream: true,
      onChunk: (c, meta) => seen.push(`${meta.kind}:${c}`)
    });
    assert.equal(r.content, 'ANS');
    assert.equal(r.thinking, 'TH');
    assert.equal(r.promptTokens, 111);
    assert.equal(r.responseTokens, 22);
    assert.equal(typeof r.latencyMs, 'number');
    assert.deepEqual(seen, ['thinking:TH', 'content:ANS']);
  } finally {
    await srv.close();
  }
});

await test('PROV-09 custom adapter maps usage tokens, latency and thinking', async () => {
  const srv = await mockServer((req, res) => {
    sendJson(res, {
      choices: [{ message: { content: 'CUST', thinking: 'CTH' } }],
      usage: { prompt_tokens: 12, completion_tokens: 34 }
    });
  });
  try {
    const client = buildCustomClient({ baseUrl: srv.url }, 'k-cu');
    const r = await client.chat({ model: 'm', messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(r.content, 'CUST');
    assert.equal(r.thinking, 'CTH');
    assert.equal(r.promptTokens, 12);
    assert.equal(r.responseTokens, 34);
    assert.equal(typeof r.latencyMs, 'number');
  } finally {
    await srv.close();
  }
});

await test('PROV-09 custom stream parses usage chunk and thinking deltas', async () => {
  const srv = await mockServer((req, res) => {
    sendSse(res, [
      { choices: [{ delta: { thinking: 'CTH' } }] },
      { choices: [{ delta: { content: 'CNT' } }] },
      { choices: [], usage: { prompt_tokens: 5, completion_tokens: 6 } },
      'data: [DONE]\n\n'
    ]);
  });
  try {
    const client = buildCustomClient({ baseUrl: srv.url }, 'k-cu');
    const r = await client.chat({ model: 'm', messages: [{ role: 'user', content: 'hi' }], stream: true, onChunk: () => {} });
    assert.equal(r.content, 'CNT');
    assert.equal(r.thinking, 'CTH');
    assert.equal(r.promptTokens, 5);
    assert.equal(r.responseTokens, 6);
    assert.equal(typeof r.latencyMs, 'number');
  } finally {
    await srv.close();
  }
});

// ---------- PROV-10 / PROV-11: claude thinking budget + sampling overrides ----------

await test('PROV-10 claude thinking budget clamps under max_tokens for boolean and string levels', async () => {
  const bodies = [];
  const srv = await mockServer((req, res, raw, body) => {
    bodies.push(body);
    sendJson(res, { content: [{ type: 'text', text: 'ok' }] });
  });
  try {
    const client = buildClaudeClient({ baseUrl: srv.url }, 'k-cl');
    const cases = [
      { think: true, max: 4096, expect: 4095 },
      { think: true, max: 8192, expect: 8000 },
      { think: 'low', max: 4096, expect: 1024 },
      { think: 'high', max: 8192, expect: 8191 },
      { think: 'medium', max: 2000, expect: 1999 },
      { think: 'max', max: 20000, expect: 16384 }
    ];
    for (const c of cases) {
      const r = await client.chat({ model: 'm', messages: [{ role: 'user', content: 'hi' }], think: c.think, max_tokens: c.max });
      assert.ok(r.content === 'ok');
      const b = bodies[bodies.length - 1];
      assert.ok(b.thinking, `thinking missing for ${JSON.stringify(c)}`);
      assert.equal(b.thinking.type, 'enabled');
      assert.equal(b.thinking.budget_tokens, c.expect, `budget for ${JSON.stringify(c)}`);
      assert.ok(b.thinking.budget_tokens >= 1024 && b.thinking.budget_tokens < b.max_tokens);
    }
  } finally {
    await srv.close();
  }
});

await test('PROV-10 claude string disable values and small max_tokens turn thinking off', async () => {
  const bodies = [];
  const srv = await mockServer((req, res, raw, body) => {
    bodies.push(body);
    sendJson(res, { content: [{ type: 'text', text: 'ok' }] });
  });
  try {
    const client = buildClaudeClient({ baseUrl: srv.url }, 'k-cl');
    for (const think of ['false', 'off', 'none', '0', 'disabled', 'no', '  OFF  ']) {
      await client.chat({ model: 'm', messages: [{ role: 'user', content: 'hi' }], think, max_tokens: 4096 });
      const b = bodies[bodies.length - 1];
      assert.equal(b.thinking, undefined, `think=${JSON.stringify(think)} must disable thinking`);
    }
    for (const max of [1024, 800]) {
      await client.chat({ model: 'm', messages: [{ role: 'user', content: 'hi' }], think: true, max_tokens: max });
      const b = bodies[bodies.length - 1];
      assert.equal(b.thinking, undefined, `max_tokens=${max} cannot carry a valid thinking budget`);
    }
  } finally {
    await srv.close();
  }
});

await test('PROV-11 claude omits temperature/top_p while extended thinking is enabled', async () => {
  const bodies = [];
  const srv = await mockServer((req, res, raw, body) => {
    bodies.push(body);
    sendJson(res, { content: [{ type: 'text', text: 'ok' }] });
  });
  try {
    const client = buildClaudeClient({ baseUrl: srv.url }, 'k-cl');
    await client.chat({
      model: 'm',
      messages: [{ role: 'user', content: 'hi' }],
      think: true,
      max_tokens: 4096,
      options: { temperature: 0.6, top_p: 0.95 }
    });
    const withThink = bodies[bodies.length - 1];
    assert.ok(withThink.thinking, 'thinking should be enabled');
    assert.ok(!('temperature' in withThink) || withThink.temperature === 1, `temperature leaked: ${withThink.temperature}`);
    assert.ok(!('top_p' in withThink) || withThink.top_p === 0.95, `top_p leaked: ${withThink.top_p}`);

    await client.chat({
      model: 'm',
      messages: [{ role: 'user', content: 'hi' }],
      think: false,
      max_tokens: 4096,
      options: { temperature: 0.6, top_p: 0.95 }
    });
    const noThink = bodies[bodies.length - 1];
    assert.equal(noThink.thinking, undefined);
    assert.equal(noThink.temperature, 0.6);
    assert.equal(noThink.top_p, 0.95);
  } finally {
    await srv.close();
  }
});

// ---------- PROV-12: gemini model headers ----------

await test('PROV-12 gemini model resolution only yields models with a real header', () => {
  assert.equal(resolveModel(), DEFAULT_MODEL);
  assert.equal(resolveModel(undefined), DEFAULT_MODEL);
  assert.notEqual(DEFAULT_MODEL, 'undefined');
  assert.ok(MODELS.includes(DEFAULT_MODEL), 'DEFAULT_MODEL must be in MODELS');
  for (const m of MODELS) assert.equal(resolveModel(m), m);
  assert.equal(resolveModel('gemini-3.0-flash'), '3.0 Flash');
  assert.equal(resolveModel('gemini-3.0-flash-thinking'), '3.0 Flash Thinking');
  assert.throws(() => resolveModel('gemini-3.1-flash-lite'), /Unknown Gemini Web model/);
  assert.throws(() => resolveModel('gemini-9-pro'), /Unknown Gemini Web model/);
});

await test('PROV-12 gemini queryWithCookies sends a defined jspb header (default + 1052 fallback)', async () => {
  const origFetch = globalThis.fetch;
  const calls = [];
  const textEnvelope = (text) => JSON.stringify([[null, null, JSON.stringify(['w', ['prompt'], null, null, [['rcid', [text]]]])]]);
  const errorEnvelope = (code) => JSON.stringify([[null, null, null, null, null, [null, null, [[0, [code]]]]]]);
  let firstStreamError = false;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const headers = init.headers || {};
    calls.push({ url: u, jspb: headers['x-goog-ext-525001261-jspb'] });
    if (u.includes('gemini.google.com/app')) {
      return new Response('<html>"SNlM0e":"AT_TOKEN_123"</html>', { status: 200 });
    }
    if (u.includes('StreamGenerate')) {
      const n = calls.filter((c) => c.url.includes('StreamGenerate')).length;
      return new Response(firstStreamError && n === 1 ? errorEnvelope(1052) : textEnvelope('HELLO_GEMINI'), { status: 200 });
    }
    return new Response('nope', { status: 404 });
  };
  const cookies = { '__Secure-1PSID': 'psid', '__Secure-1PSIDTS': 'psidts' };
  const valid = (h) => typeof h === 'string' && h !== 'undefined' && /^\[1,null,null,null,"[0-9a-f]{16}"/.test(h);
  try {
    const text = await queryWithCookies('hi', cookies);
    assert.equal(text, 'HELLO_GEMINI');
    const modelCall = calls.find((c) => c.url.includes('StreamGenerate'));
    assert.ok(modelCall, 'StreamGenerate not called');
    assert.ok(valid(modelCall.jspb), `default model header invalid: ${JSON.stringify(modelCall.jspb)}`);

    calls.length = 0;
    firstStreamError = true;
    const fallbackText = await queryWithCookies('hi', cookies, { model: '3.0 Pro' });
    assert.equal(fallbackText, 'HELLO_GEMINI');
    const streams = calls.filter((c) => c.url.includes('StreamGenerate'));
    assert.equal(streams.length, 2, '1052 must trigger one fallback call');
    assert.ok(valid(streams[0].jspb), `requested model header invalid: ${JSON.stringify(streams[0].jspb)}`);
    assert.ok(valid(streams[1].jspb), `fallback model header invalid: ${JSON.stringify(streams[1].jspb)}`);
    assert.notEqual(streams[0].jspb, streams[1].jspb);
  } finally {
    globalThis.fetch = origFetch;
  }
});

await test('PROV-27 gemini multipart filename strips CRLF, quotes and backslashes', () => {
  const clean = sanitizeMultipartFilename('evil"\r\nX-Injected: 1\\path.txt');
  assert.equal(clean, 'evil_ X-Injected: 1_path.txt');
  assert.ok(!/[\r\n"]/.test(clean));
  assert.equal(sanitizeMultipartFilename(''), 'upload.bin');
  assert.equal(sanitizeMultipartFilename('   '), 'upload.bin');
});

// ---------- PROV-24: keep_alive cloud detection ----------

await test('PROV-24 ollama keep_alive skips cloud models and defaults local ones to 30m', async () => {
  const bodies = [];
  const srv = await mockServer((req, res, raw, body) => {
    bodies.push(body);
    sendJson(res, { model: body?.model || 'm', message: { role: 'assistant', content: 'OK' }, done: true });
  });
  try {
    const client = buildOllamaClient({ host: srv.url }, 'k-keep');
    await client.chat({ model: 'gemma4:31b-cloud', messages: [{ role: 'user', content: 'hi' }] });
    assert.equal('keep_alive' in bodies[0], false, 'dash-cloud model must omit keep_alive');
    await client.chat({ model: 'qwen:cloud', messages: [{ role: 'user', content: 'hi' }] });
    assert.equal('keep_alive' in bodies[1], false, 'colon-cloud model must omit keep_alive');
    await client.chat({ model: 'llama3.1:8b', messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(bodies[2].keep_alive, '30m');
    await client.chat({ model: 'gemma4:31b-cloud', messages: [{ role: 'user', content: 'hi' }], keep_alive: '5m' });
    assert.equal(bodies[3].keep_alive, '5m');
  } finally {
    await srv.close();
  }
});

// ---------- PROV-25: LRU-bounded ollama client cache ----------

await test('PROV-25 ollama client cache is LRU-bounded at 32 entries', () => {
  const stamp = Date.now();
  const host = (name) => `http://lru-${stamp}-${name}.invalid`;
  const probeHost = host('probe');
  const first = buildOllamaClient({ host: probeHost }, 'k');
  assert.equal(buildOllamaClient({ host: probeHost }, 'k'), first, 'same key must hit cache');
  for (let i = 0; i < 40; i++) buildOllamaClient({ host: host(`flood-${i}`) }, 'k');
  assert.notEqual(buildOllamaClient({ host: probeHost }, 'k'), first, '40 inserts must evict the old entry');

  const hotHost = host('hot');
  const hot = buildOllamaClient({ host: hotHost }, 'k');
  const cold = [];
  for (let i = 0; i < 31; i++) cold.push(buildOllamaClient({ host: host(`cold-${i}`) }, 'k'));
  assert.equal(buildOllamaClient({ host: hotHost }, 'k'), hot, 'LRU hit refreshes recency');
  buildOllamaClient({ host: host('extra') }, 'k');
  assert.equal(buildOllamaClient({ host: hotHost }, 'k'), hot, 'refreshed entry must survive the next insert');
  assert.notEqual(buildOllamaClient({ host: host('cold-0') }, 'k'), cold[0], 'oldest untouched entry must be evicted');
});

// ---------- PROV-26: logprobs / top_logprobs forwarding + parsing ----------

await test('PROV-26 ollama forwards logprobs/top_logprobs at root and normalizes results', async () => {
  const bodies = [];
  const srv = await mockServer((req, res, raw, body) => {
    bodies.push(body);
    sendJson(res, {
      model: 'm',
      message: { role: 'assistant', content: 'A' },
      done: true,
      prompt_eval_count: 1,
      eval_count: 1,
      logprobs: [
        { token: 'A', logprob: -0.1, top_logprobs: [{ token: 'A', logprob: -0.1 }, { token: 'B', logprob: -2.5 }] },
        { token: '', logprob: 0 }
      ]
    });
  });
  try {
    const client = buildOllamaClient({ host: srv.url }, 'k-lp');
    const r = await client.chat({ model: 'm', messages: [{ role: 'user', content: 'hi' }], logprobs: true, top_logprobs: 2, options: { num_predict: 10 } });
    assert.equal(bodies[0].logprobs, true);
    assert.equal(bodies[0].top_logprobs, 2);
    assert.equal(bodies[0].options.logprobs, undefined);
    assert.equal(bodies[0].options.top_logprobs, undefined);
    assert.equal(bodies[0].options.num_predict, 10);
    assert.equal(r.logprobs.length, 1);
    assert.equal(r.logprobs[0].token, 'A');
    assert.equal(r.logprobs[0].logprob, -0.1);
    assert.equal(r.logprobs[0].top_logprobs.length, 2);

    await client.chat({ model: 'm', messages: [{ role: 'user', content: 'hi' }], options: { logprobs: true, top_logprobs: 3 } });
    assert.equal(bodies[1].logprobs, true);
    assert.equal(bodies[1].top_logprobs, 3);
    assert.equal(bodies[1].options.logprobs, undefined);
  } finally {
    await srv.close();
  }
});

await test('PROV-26 ollama stream collects logprobs chunks', async () => {
  const srv = await mockServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/x-ndjson' });
    res.write(JSON.stringify({ model: 'm', message: { role: 'assistant', content: 'A' }, done: false, logprobs: [{ token: 'A', logprob: -0.2, top_logprobs: [{ token: 'A', logprob: -0.2 }] }] }) + '\n');
    res.end(JSON.stringify({ model: 'm', message: { role: 'assistant', content: '' }, done: true, prompt_eval_count: 1, eval_count: 1 }) + '\n');
  });
  try {
    const client = buildOllamaClient({ host: srv.url }, 'k-lps');
    const r = await client.chat({ model: 'm', messages: [{ role: 'user', content: 'hi' }], stream: true, onChunk: () => {} });
    assert.equal(r.content, 'A');
    assert.ok(Array.isArray(r.logprobs));
    assert.equal(r.logprobs.length, 1);
    assert.equal(r.logprobs[0].token, 'A');
    assert.equal(r.logprobs[0].top_logprobs[0].token, 'A');
  } finally {
    await srv.close();
  }
});

await test('PROV-26 openai-compat forwards logprobs and returns choice logprobs', async () => {
  let reqBody = null;
  const srv = await mockServer((req, res, raw, body) => {
    reqBody = body;
    sendJson(res, {
      choices: [{
        message: { content: 'Hi' },
        logprobs: { content: [{ token: 'Hi', logprob: -0.2, top_logprobs: [{ token: 'Hi', logprob: -0.2 }, { token: 'Ho', logprob: -1 }] }] }
      }]
    });
  });
  try {
    const client = buildOpenAICompatClient({ baseUrl: srv.url }, 'sk-lp');
    const r = await client.chat({ model: 'm', messages: [{ role: 'user', content: 'hi' }], logprobs: true, top_logprobs: 2 });
    assert.equal(reqBody.logprobs, true);
    assert.equal(reqBody.top_logprobs, 2);
    assert.equal(r.logprobs.length, 1);
    assert.equal(r.logprobs[0].token, 'Hi');
    assert.equal(r.logprobs[0].top_logprobs.length, 2);
  } finally {
    await srv.close();
  }
});

// ---------- PROV-42: SSE trailing line + decoder flush ----------

await test('PROV-42 SSE reader keeps final unterminated line and flushes split UTF-8', async () => {
  const srv = await mockServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"choices":[{"delta":{"content":"A"}}]}\n\ndata: {"choices":[{"delta":{"content":"');
    const tail = Buffer.from('😀"}}]}', 'utf8');
    const cut = tail.indexOf(0xf0) + 2;
    res.write(tail.subarray(0, cut));
    res.end(tail.subarray(cut));
  });
  try {
    const client = buildOpenAICompatClient({ baseUrl: srv.url }, 'sk-test');
    const chunks = [];
    const r = await client.chat({ model: 'm', messages: [{ role: 'user', content: 'hi' }], stream: true, onChunk: (c) => chunks.push(c) });
    assert.equal(r.content, 'A😀');
    assert.deepEqual(chunks, ['A', '😀']);
  } finally {
    await srv.close();
  }
});

await test('PROV-42 claude SSE reader parses unterminated final message_delta usage', async () => {
  const srv = await mockServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"type":"message_start","message":{"usage":{"input_tokens":5,"output_tokens":2}}}\n\n');
    res.write('data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"CL"}}\n\n');
    res.end('data: {"type":"message_delta","usage":{"output_tokens":9}}');
  });
  try {
    const client = buildClaudeClient({ baseUrl: srv.url }, 'k-cl');
    const r = await client.chat({ model: 'm', messages: [{ role: 'user', content: 'hi' }], stream: true, onChunk: () => {} });
    assert.equal(r.content, 'CL');
    assert.equal(r.promptTokens, 5);
    assert.equal(r.responseTokens, 9);
  } finally {
    await srv.close();
  }
});

// ---------- repair round: AbortSignal threading ----------

await test('repair: openai-compat pre-aborted signal rejects before any upstream call', async () => {
  let hits = 0;
  const srv = await mockServer((req, res) => {
    hits++;
    sendJson(res, { choices: [{ message: { content: 'x' } }] });
  });
  try {
    const client = buildOpenAICompatClient({ baseUrl: srv.url }, 'sk');
    await assert.rejects(
      () => client.chat({ model: 'm', messages: [{ role: 'user', content: 'hi' }], signal: AbortSignal.abort() }),
      (e) => e?.name === 'AbortError'
    );
    assert.equal(hits, 0);
  } finally {
    await srv.close();
  }
});

await test('repair: openai-compat mid-flight abort cancels a stalled response', async () => {
  const srv = await mockServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"choices":[{"delta":{"content":"PARTIAL"}}]}\n\n');
  });
  try {
    const client = buildOpenAICompatClient({ baseUrl: srv.url }, 'sk');
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 60);
    const t0 = Date.now();
    await assert.rejects(
      () => client.chat({ model: 'm', messages: [{ role: 'user', content: 'hi' }], stream: true, onChunk: () => {}, signal: ac.signal }),
      (e) => e?.name === 'AbortError'
    );
    assert.ok(Date.now() - t0 < 2000);
  } finally {
    await srv.close();
  }
});

await test('repair: ollama mid-flight abort rejects and leaves the cached client usable', async () => {
  let mode = 'stall';
  const srv = await mockServer((req, res) => {
    if (mode === 'stall') {
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      res.write(JSON.stringify({ model: 'm', message: { role: 'assistant', content: 'PARTIAL' }, done: false }) + '\n');
      return;
    }
    sendJson(res, { model: 'm', message: { role: 'assistant', content: 'OK_AFTER' }, done: true });
  });
  try {
    const client = buildOllamaClient({ host: srv.url }, 'k-sig-oll');
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 60);
    const t0 = Date.now();
    await assert.rejects(
      () => client.chat({ model: 'm', messages: [{ role: 'user', content: 'hi' }], stream: true, onChunk: () => {}, signal: ac.signal }),
      (e) => e?.name === 'AbortError'
    );
    assert.ok(Date.now() - t0 < 2000);
    mode = 'ok';
    const r = await client.chat({ model: 'm', messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(r.content, 'OK_AFTER');
  } finally {
    await srv.close();
  }
});

// ---------- repair round: ollamaOutput literal think tags ----------

await test('repair: ollamaOutput stream emits literal think open/close tags', async () => {
  const srv = await mockServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/x-ndjson' });
    res.write(JSON.stringify({ model: 'm', message: { role: 'assistant', content: '', thinking: 'TH' }, done: false }) + '\n');
    res.write(JSON.stringify({ model: 'm', message: { role: 'assistant', content: 'CT', thinking: '' }, done: false }) + '\n');
    res.end(JSON.stringify({ model: 'm', message: { role: 'assistant', content: '', thinking: '' }, done: true, prompt_eval_count: 2, eval_count: 3 }) + '\n');
  });
  try {
    const client = buildOllamaClient({ host: srv.url }, 'k-tag');
    const chunks = [];
    const r = await client.chat({
      model: 'm',
      messages: [{ role: 'user', content: 'hi' }],
      stream: true,
      ollamaOutput: true,
      onChunk: (x, meta) => chunks.push([meta.kind, x])
    });
    assert.deepEqual(chunks, [
      ['content', '\u003cthink\u003e\n'],
      ['content', 'TH'],
      ['content', '\n\u003c/think\u003e\n\n'],
      ['content', 'CT']
    ]);
    assert.equal(chunks[0][1].charCodeAt(0), 60);
    assert.equal(chunks[0][1].charCodeAt(1), 116);
    assert.equal(chunks[2][1].charCodeAt(0), 10);
    assert.equal(chunks[2][1].charCodeAt(1), 60);
    assert.equal(chunks[2][1].charCodeAt(2), 47);
    assert.equal(r.content, 'CT');
    assert.equal(r.thinking, 'TH');
  } finally {
    await srv.close();
  }
});

console.log(`\nproviders: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
