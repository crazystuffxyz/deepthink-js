// test_decision.js: decision client, router gates, cache, calibration and model quirks.
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  decide,
  DecisionCache,
  decisionCache,
  resetDecisionCache,
  resetDecisionDiscoveryCache,
  setDecisionDiscoveryFailTtlMs,
  decisionCacheKey,
  brierScore,
  calibrationSummary,
  readCalibration,
  withOther,
  validateState,
  validateQuestion,
  normalizeQuestions,
  normalizeAnswers,
  estimateTokens,
  entropyOf,
  planEffortConfig,
  heuristicPlanConfig,
  PROBE_DOMAINS,
  assessToolRisk,
  triageCandidate,
  assessResearchInput,
  selectProbeDomains,
  classifyComplexityDecision,
} from '../dist/decision/index.js';
import { TraceStore } from '../dist/thinking/trace.js';

// keep ambient config out of the tests
for (const key of [
  'OLLAMA_HOST', 'DEEPTHINK_DECISION_MODEL', 'DEEPTHINK_DECISION_PROVIDER', 'DEEPTHINK_DECISION_TIMEOUT_MS',
  'DEEPTHINK_DECISION_MAX_BYTES', 'DEEPTHINK_DECISION_CACHE_TTL_MS', 'DEEPTHINK_DECISION_CALIBRATION',
  'DEEPTHINK_DECISION_BASE_URL', 'CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_API_TOKEN',
  'OPENROUTER_API_KEY', 'TYPESAFE_API_KEY', 'TYPESAFE_BASE_URL',
]) {
  delete process.env[key];
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function approx(actual, expected, eps = 1e-9, label = 'approx') {
  assert.ok(typeof actual === 'number' && Math.abs(actual - expected) <= eps, `${label}: expected ${expected}, got ${actual}`);
}

let passed = 0;
let failed = 0;

async function test(name, fn) {
  resetDecisionCache();
  resetDecisionDiscoveryCache();
  try {
    await fn();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (err) {
    failed++;
    const msg = err && err.stack ? err.stack.split('\n').slice(0, 4).join('\n      ') : String(err);
    console.log(`  FAIL ${name}\n      ${msg}`);
  }
}

function startMock(handler) {
  const requests = [];
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    sockets.add(req.socket);
    req.socket.once('close', () => sockets.delete(req.socket));
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', async () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body = null;
      if (raw) {
        try { body = JSON.parse(raw); } catch { body = null; }
      }
      const rec = { method: req.method, url: req.url, headers: req.headers, raw, body };
      requests.push(rec);
      let out;
      try {
        out = await handler(rec, requests.length - 1);
      } catch (err) {
        out = { status: 500, body: { error: `mock handler: ${err && err.message ? err.message : err}` } };
      }
      if (!out || res.writableEnded || res.destroyed) return;
      const text = typeof out.body === 'string' ? out.body : JSON.stringify(out.body);
      try {
        res.writeHead(out.status || 200, { 'content-type': out.contentType || 'application/json', ...(out.headers || {}) });
        res.end(text);
      } catch {
        // socket died while the handler was running
      }
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      resolve({
        server,
        requests,
        port,
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise((done) => {
          server.close(() => done());
          for (const sock of sockets) { try { sock.destroy(); } catch {} }
          if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
        }),
      });
    });
  });
}

async function withMock(handler, fn) {
  const mock = await startMock(handler);
  try {
    return await fn(mock);
  } finally {
    await mock.close();
  }
}

async function deadUrl() {
  const mock = await startMock(() => ({ status: 200, body: {} }));
  const url = mock.url;
  await mock.close();
  return url;
}

function nq(id, instructions = 'Is the system healthy?') {
  return { id, type: 'noul', instructions, criteria: { false: 'No', true: 'Yes' } };
}

function cq(id, criteria = { a: 'Alpha', b: 'Beta' }) {
  return { id, type: 'choice', instructions: 'Pick one', criteria };
}

function sq(id, criteria = ['low', 'mid', 'high']) {
  return { id, type: 'score', instructions: 'Rate it', criteria };
}

function answersFor(questions, overrides = {}) {
  const out = {};
  for (const [id, q] of Object.entries(questions || {})) {
    if (Object.prototype.hasOwnProperty.call(overrides, id)) {
      out[id] = overrides[id];
      continue;
    }
    if (q.type === 'noul') {
      out[id] = { type: 'noul', noul: 0.4 };
    } else if (q.type === 'choice') {
      const keys = Object.keys(q.criteria || {});
      const probabilities = {};
      keys.forEach((k, i) => { probabilities[k] = i === 0 ? 1 : 0; });
      out[id] = { type: 'choice', choice: keys[0], probabilities, confidence: keys.length > 1 ? 0.75 : 1 };
    } else {
      const criteria = Array.isArray(q.criteria) ? q.criteria : ['low', 'high'];
      const probabilities = {};
      const legend = {};
      criteria.forEach((c, i) => {
        probabilities[String(i)] = i === 1 ? 1 : 0;
        legend[String(i)] = c;
      });
      out[id] = { type: 'score', score: criteria.length > 1 ? 1 : 0, legend, probabilities, confidence: 0.75 };
    }
  }
  return out;
}

function domAnswers(spec = {}) {
  const out = {};
  for (const d of PROBE_DOMAINS) out[`dom_${d}`] = { type: 'noul', noul: Object.prototype.hasOwnProperty.call(spec, d) ? spec[d] : 0.1 };
  return out;
}

function planAnswers(over = {}) {
  return {
    difficulty: { type: 'score', score: 2, confidence: 0.9 },
    task_kind: { type: 'choice', choice: 'coding', probabilities: { coding: 1, other: 0 }, confidence: 0.9 },
    needs_code_sandbox: { type: 'noul', noul: 0.9 },
    needs_parallel_compute: { type: 'noul', noul: 0.2 },
    is_proof: { type: 'noul', noul: 0.05 },
    is_decomposable: { type: 'noul', noul: 0.1 },
    recommended_depth: { type: 'choice', choice: 'd1', probabilities: { d1: 1, other: 0 }, confidence: 0.9 },
    recommended_checks: { type: 'choice', choice: 'c1', probabilities: { c1: 1, other: 0 }, confidence: 0.9 },
    sampling_profile: { type: 'choice', choice: 'code', probabilities: { code: 1, other: 0 }, confidence: 0.9 },
    ...domAnswers({ probability: 0.95, combinatorics: 0.85, geometry: 0.75, number_theory: 0.65, algebra: 0.55 }),
    ...over,
  };
}

function craftedResult(answers) {
  return { ok: true, backend: 'ollama', model: 'clef-2', answers, latencyMs: 3, inputTokens: 55, fallbackUsed: false, cached: false };
}

console.log('test_decision');

await test('schemas: withOther, validation, normalization, tokens and entropy', () => {
  const base = { a: 'Alpha', b: null };
  const withO = withOther(base);
  assert.deepEqual(base, { a: 'Alpha', b: null });
  assert.deepEqual(withO, { a: 'Alpha', b: null, other: 'none of these / something else' });
  assert.deepEqual(withOther(withO, 'ignored'), withO);
  assert.deepEqual(withOther({}, 'custom option'), { other: 'custom option' });

  assert.ok(validateState('') !== null);
  assert.ok(validateState('   ') !== null);
  assert.ok(validateState({}) !== null);
  assert.ok(validateState([]) !== null);
  assert.equal(validateState('ok'), null);
  assert.equal(validateState({ a: 1 }), null);
  assert.equal(validateState([1]), null);

  assert.equal(validateQuestion(nq('q1')), null);
  assert.equal(validateQuestion(cq('q2')), null);
  assert.equal(validateQuestion(sq('q3')), null);
  assert.ok(/2-255/.test(validateQuestion(cq('q1', { only: 'one' }))));
  const many = {};
  for (let i = 0; i < 256; i++) many[`o${i}`] = `option ${i}`;
  assert.ok(/2-255/.test(validateQuestion(cq('q1', many))));
  assert.ok(/2-10/.test(validateQuestion(sq('q1', ['only']))));
  assert.ok(/2-10/.test(validateQuestion(sq('q1', ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k']))));
  assert.ok(/type must be/.test(validateQuestion({ id: 'q1', type: 'bogus', instructions: 'x' })));
  assert.ok(/id must be/.test(validateQuestion({ id: ' ', type: 'noul', instructions: 'x' })));
  assert.ok(/instructions/.test(validateQuestion({ id: 'q1', type: 'noul', instructions: '  ' })));
  assert.ok(/only accepts/.test(validateQuestion({ id: 'q1', type: 'noul', instructions: 'x', criteria: { maybe: 'M' } })));

  assert.throws(() => normalizeQuestions([nq('dup'), nq('dup')]), /duplicate/);
  const map = normalizeQuestions({ q1: { id: 'q1', type: 'noul', instructions: 'x' }, q2: { type: 'noul', instructions: 'y' } });
  assert.equal(map.q2.id, 'q2');

  const filled = normalizeAnswers(
    { q2: { type: 'choice', choice: 'a', probabilities: { a: 0.75, b: 0.25 } } },
    { q2: cq('q2') }
  );
  assert.equal(filled.q2.confidence, 0.25);
  assert.equal(normalizeAnswers({ q2: filled.q2 }, { q2: cq('q2'), q3: nq('q3') }), null);

  // supplied probabilities that hold no usable number are malformed, not a certain pick
  assert.equal(
    normalizeAnswers({ q2: { type: 'choice', choice: 'a', probabilities: { a: null, b: 'x' } } }, { q2: cq('q2') }),
    null
  );
  assert.equal(normalizeAnswers({ q2: { type: 'choice', choice: 'a', probabilities: {} } }, { q2: cq('q2') }), null);
  assert.equal(normalizeAnswers({ q2: { type: 'choice', choice: 'a', probabilities: 'nope' } }, { q2: cq('q2') }), null);
  const sparse = normalizeAnswers({ q2: { type: 'choice', choice: 'a' } }, { q2: cq('q2') });
  assert.deepEqual(sparse.q2.probabilities, { a: 1 });
  assert.equal(sparse.q2.confidence, 1);

  const payload = { state: 'abcd', questions: [] };
  assert.equal(estimateTokens('abcd', []), Math.ceil(JSON.stringify(payload).length / 4));
  assert.equal(entropyOf({ a: 1 }), 0);
  assert.equal(entropyOf({ a: 0.5, b: 0.5 }), 1);
  assert.equal(entropyOf({ a: 1, b: 0 }), 0);
  approx(entropyOf({ a: 0.9, b: 0.1 }), 0.4689955935892812, 1e-9, 'skewed entropy');
});

await test('ollama wire shape: POST /v1/systemone, object map questions, model echoed, answers normalized', async () => {
  const state = 'Our checkout has returned 500 errors since 9am.';
  const questions = [nq('q1'), cq('q2', { a: 'Alpha', b: 'Beta' }), sq('q3')];
  await withMock((rec) => ({
    status: 200,
    body: {
      model: 'clef-2',
      answers: {
        q1: { type: 'noul', noul: 0.42 },
        q2: { type: 'choice', choice: 'b', probabilities: { a: 0.25, b: 0.75 }, confidence: 0.55 },
        q3: { type: 'score', score: 1.3, legend: { 0: 'low', 1: 'mid', 2: 'high' }, probabilities: { 0: 0.05, 1: 0.6, 2: 0.35 }, confidence: 0.5 },
      },
      usage: { input_tokens: 158, output_tokens: 0 },
    },
  }), async (mock) => {
    const result = await decide({
      state,
      questions,
      provider: 'ollama',
      model: 'clef-2:cloud',
      baseUrl: mock.url,
      bypassCache: true,
    });
    assert.equal(mock.requests.length, 1);
    const req = mock.requests[0];
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/v1/systemone');
    assert.ok(String(req.headers['content-type']).includes('application/json'));
    assert.equal(req.headers.authorization, undefined);
    assert.equal(req.body.model, 'clef-2:cloud');
    assert.equal(req.body.state, state);
    assert.equal(req.body.keep_alive, '5m');
    assert.equal(Array.isArray(req.body.questions), false);
    assert.deepEqual(Object.keys(req.body.questions), ['q1', 'q2', 'q3']);
    assert.deepEqual(req.body.questions.q1, { type: 'noul', instructions: 'Is the system healthy?', criteria: { false: 'No', true: 'Yes' } });
    assert.deepEqual(req.body.questions.q2.criteria, { a: 'Alpha', b: 'Beta' });
    assert.deepEqual(req.body.questions.q3.criteria, ['low', 'mid', 'high']);
    assert.equal('id' in req.body.questions.q1, false);

    assert.equal(result.ok, true);
    assert.equal(result.backend, 'ollama');
    assert.equal(result.model, 'clef-2');
    assert.equal(result.fallbackUsed, false);
    assert.equal(result.cached, false);
    assert.equal(result.inputTokens, 158);
    assert.ok(result.latencyMs >= 0);
    assert.equal(result.answers.q1.noul, 0.42);
    assert.equal(result.answers.q2.choice, 'b');
    assert.equal(result.answers.q2.confidence, 0.55);
    assert.deepEqual(result.answers.q2.probabilities, { a: 0.25, b: 0.75 });
    assert.equal(result.answers.q3.score, 1.3);
    assert.deepEqual(result.answers.q3.legend, { 0: 'low', 1: 'mid', 2: 'high' });
  });
});

await test('ollama discovery picks clef-2:cloud from /api/tags when model and provider are omitted', async () => {
  await withMock((rec) => {
    if (rec.method === 'GET' && rec.url === '/api/tags') {
      return {
        status: 200,
        body: {
          models: [
            { name: 'clef:cloud', capabilities: ['decision', 'vision'] },
            { name: 'chat-only:cloud', capabilities: ['chat'] },
            { name: 'clef-2:cloud', capabilities: ['decision', 'vision'] },
          ],
        },
      };
    }
    return { status: 200, body: { model: 'clef-2', answers: answersFor(rec.body.questions) } };
  }, async (mock) => {
    const result = await decide({ state: 'discovery state', questions: [nq('q1')], baseUrl: mock.url, bypassCache: true });
    assert.equal(mock.requests.length, 2);
    assert.equal(mock.requests[0].method, 'GET');
    assert.equal(mock.requests[0].url, '/api/tags');
    assert.equal(mock.requests[1].url, '/v1/systemone');
    assert.equal(mock.requests[1].body.model, 'clef-2:cloud');
    assert.equal(result.ok, true);
    assert.equal(result.backend, 'ollama');
    assert.equal(result.model, 'clef-2');
  });
});

await test('ollama discovery: /api/tags failure is negative-cached within the TTL and retried after it', async () => {
  setDecisionDiscoveryFailTtlMs(100);
  let healthy = false;
  try {
    await withMock((rec) => {
      if (rec.method === 'GET' && rec.url === '/api/tags') {
        if (!healthy) return { status: 500, body: { error: 'daemon down' } };
        return { status: 200, body: { models: [{ name: 'clef-2:cloud', capabilities: ['decision'] }] } };
      }
      return { status: 200, body: { model: 'clef-2', answers: answersFor(rec.body.questions) } };
    }, async (mock) => {
      const tags = () => mock.requests.filter((r) => r.method === 'GET' && r.url === '/api/tags').length;
      const base = { state: 'auto discovery down one', questions: [nq('q1')], baseUrl: mock.url, bypassCache: true };

      const first = await decide(base);
      assert.equal(tags(), 1);
      assert.equal(mock.requests.length, 1);
      assert.equal(first.ok, true);
      assert.equal(first.backend, 'heuristic');
      assert.equal(first.fallbackUsed, true);
      assert.ok(first.error.includes('no decision provider available'));

      const second = await decide({ ...base, state: 'auto discovery down two' });
      assert.equal(tags(), 1, 'a second decide inside the fail TTL reuses the cached failure');
      assert.equal(mock.requests.length, 1);
      assert.equal(second.ok, true);
      assert.equal(second.backend, 'heuristic');
      assert.equal(second.fallbackUsed, true);
      assert.ok(second.error.includes('no decision provider available'));

      await sleep(150);
      healthy = true;
      const third = await decide({ ...base, state: 'auto discovery back up' });
      assert.equal(tags(), 2, 'the expired negative entry re-probes /api/tags');
      assert.equal(third.ok, true);
      assert.equal(third.backend, 'ollama');
      assert.equal(third.model, 'clef-2');
      assert.equal(third.fallbackUsed, false);

      const fourth = await decide({ ...base, state: 'auto discovery still up' });
      assert.equal(tags(), 2, 'a healthy discovery still rides the positive cache');
      assert.equal(fourth.backend, 'ollama');
      assert.equal(fourth.fallbackUsed, false);
    });
  } finally {
    setDecisionDiscoveryFailTtlMs(null);
  }
});

await test('ollama discovery: a caller-aborted probe is not cached as a daemon failure', async () => {
  let healthy = false;
  await withMock((rec) => {
    if (rec.method === 'GET' && rec.url === '/api/tags') {
      if (!healthy) return new Promise(() => {});
      return { status: 200, body: { models: [{ name: 'clef-2:cloud', capabilities: ['decision'] }] } };
    }
    return { status: 200, body: { model: 'clef-2', answers: answersFor(rec.body.questions) } };
  }, async (mock) => {
    const tags = () => mock.requests.filter((r) => r.method === 'GET' && r.url === '/api/tags').length;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 30);
    const aborted = await decide({
      state: 'auto abort state',
      questions: [nq('q1')],
      baseUrl: mock.url,
      bypassCache: true,
      signal: ac.signal,
    });
    clearTimeout(timer);
    assert.equal(aborted.backend, 'heuristic');
    assert.equal(tags(), 1);

    healthy = true;
    const next = await decide({ state: 'auto after abort', questions: [nq('q1')], baseUrl: mock.url, bypassCache: true });
    assert.equal(tags(), 2, 'the next call probes /api/tags again');
    assert.equal(next.ok, true);
    assert.equal(next.backend, 'ollama');
    assert.equal(next.fallbackUsed, false);
  });
});

await test('explicit model: shape picks the provider, no /api/tags discovery, no reroute on discovery failure', async () => {
  process.env.OPENROUTER_API_KEY = 'sk-or-env';
  try {
    await withMock((rec) => {
      if (rec.method === 'GET' && rec.url === '/api/tags') return { status: 404, body: { error: 'no tags here' } };
      if (rec.url === '/v1/decisions') {
        return { status: 200, body: { model: rec.body.model, answers: answersFor(rec.body.questions) } };
      }
      if (rec.url.startsWith('/accounts/')) {
        return { status: 200, body: { success: true, result: { model: 'clef-2', answers: answersFor(rec.body.questions) } } };
      }
      return { status: 200, body: { model: rec.body.model, answers: answersFor(rec.body.questions) } };
    }, async (mock) => {
      const ollama = await decide({
        state: 'explicit ollama state',
        questions: [nq('q1')],
        model: 'clef-2:cloud',
        baseUrl: mock.url,
        bypassCache: true,
      });
      assert.equal(mock.requests.length, 1);
      assert.equal(mock.requests[0].method, 'POST');
      assert.equal(mock.requests[0].url, '/v1/systemone');
      assert.equal(mock.requests[0].body.model, 'clef-2:cloud');
      assert.equal(ollama.ok, true);
      assert.equal(ollama.backend, 'ollama');
      assert.equal(ollama.fallbackUsed, false);

      const openrouter = await decide({
        state: 'explicit openrouter state',
        questions: [nq('q1')],
        model: 'cloudflare/clef-flash',
        apiKey: 'sk-or-opt',
        baseUrl: mock.url,
        bypassCache: true,
      });
      assert.equal(mock.requests.length, 2);
      assert.equal(mock.requests[1].url, '/v1/decisions');
      assert.equal(mock.requests[1].headers.authorization, 'Bearer sk-or-opt');
      assert.equal(mock.requests[1].body.model, 'cloudflare/clef-flash');
      assert.equal(openrouter.backend, 'openrouter');
      assert.equal(openrouter.fallbackUsed, false);

      const cloudflare = await decide({
        state: 'explicit cloudflare state',
        questions: [nq('q1')],
        model: '@cf/cloudflare/clef-2',
        accountId: 'acc',
        apiKey: 'cf-token',
        baseUrl: mock.url,
        bypassCache: true,
      });
      assert.equal(mock.requests.length, 3);
      assert.equal(mock.requests[2].url, '/accounts/acc/ai/run/@cf/cloudflare/clef-2');
      assert.equal(mock.requests[2].body.model, 'clef-2');
      assert.equal(cloudflare.backend, 'cloudflare');
      assert.equal(cloudflare.fallbackUsed, false);

      const bare = await decide({
        state: 'explicit bare state',
        questions: [nq('q1')],
        model: 'clef-2',
        baseUrl: mock.url,
        bypassCache: true,
      });
      assert.equal(mock.requests.length, 4);
      assert.equal(mock.requests[3].url, '/v1/systemone');
      assert.equal(mock.requests[3].body.model, 'clef-2');
      assert.equal(bare.backend, 'ollama');

      assert.equal(mock.requests.filter((r) => r.method === 'GET').length, 0);
    });
  } finally {
    delete process.env.OPENROUTER_API_KEY;
  }
});

await test('cloudflare: URL shape, model in body, bearer auth, result and response-string envelopes', async () => {
  await withMock((rec) => {
    if (rec.body.state === 'cf string state') {
      const answers = answersFor(rec.body.questions);
      return { status: 200, body: { success: true, result: { response: JSON.stringify({ model: 'clef-2', answers }) } } };
    }
    return {
      status: 200,
      body: {
        success: true,
        result: { model: 'clef-2', answers: answersFor(rec.body.questions), usage: { input_tokens: 77 } },
      },
    };
  }, async (mock) => {
    const questions = [nq('q1'), cq('q2')];
    const common = {
      questions,
      provider: 'cloudflare',
      model: 'clef-2:cloud',
      accountId: 'acc',
      apiKey: 'cf-token',
      baseUrl: mock.url,
      bypassCache: true,
    };
    const first = await decide({ ...common, state: 'cf state one' });
    assert.equal(mock.requests.length, 1);
    const req = mock.requests[0];
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/accounts/acc/ai/run/@cf/cloudflare/clef-2');
    assert.equal(req.headers.authorization, 'Bearer cf-token');
    assert.ok(req.raw.includes('"model":"clef-2"'));
    assert.equal(req.body.model, 'clef-2');
    assert.equal(req.body.state, 'cf state one');
    assert.equal(Array.isArray(req.body.questions), false);
    assert.equal('keep_alive' in req.body, false);
    assert.equal(first.ok, true);
    assert.equal(first.backend, 'cloudflare');
    assert.equal(first.model, 'clef-2');
    assert.equal(first.inputTokens, 77);
    assert.equal(first.answers.q1.type, 'noul');

    const second = await decide({ ...common, state: 'cf string state' });
    assert.equal(mock.requests.length, 2);
    assert.equal(second.ok, true);
    assert.equal(second.backend, 'cloudflare');
    assert.equal(second.model, 'clef-2');
    assert.equal(second.answers.q2.type, 'choice');
  });
});

await test('cloudflare: success false surfaces the provider error without retrying', async () => {
  await withMock(() => ({
    status: 200,
    body: { success: false, errors: [{ code: 5006, message: 'model is required' }] },
  }), async (mock) => {
    const result = await decide({
      state: 'cf error state',
      questions: [nq('q1')],
      provider: 'cloudflare',
      model: 'clef-2:cloud',
      accountId: 'acc',
      apiKey: 'cf-token',
      baseUrl: mock.url,
      maxRetries: 3,
      bypassCache: true,
    });
    assert.equal(mock.requests.length, 1);
    assert.equal(result.ok, true);
    assert.equal(result.backend, 'heuristic');
    assert.equal(result.fallbackUsed, true);
    assert.ok(result.error.includes('cloudflare'));
    assert.ok(result.error.includes('5006'));
    assert.ok(result.error.includes('model is required'));
  });
});

await test('typesafe and compat: wire shape, auth headers, provider error naming', async () => {
  await withMock((rec) => {
    if (rec.body.state === 'compat state') {
      return { status: 200, body: { answers: answersFor(rec.body.questions), usage: { input_tokens: 20 } } };
    }
    return { status: 200, body: { model: 'clef-2', answers: answersFor(rec.body.questions), usage: { input_tokens: 21 } } };
  }, async (mock) => {
    const ts = await decide({
      state: 'typesafe state',
      questions: [nq('q1'), cq('q2')],
      provider: 'typesafe',
      model: 'clef-2:cloud',
      baseUrl: `${mock.url}/`,
      apiKey: 'ts-key',
      bypassCache: true,
    });
    assert.equal(mock.requests.length, 1);
    const req = mock.requests[0];
    assert.equal(req.url, '/v1/systemone');
    assert.equal(req.headers.authorization, 'Bearer ts-key');
    assert.equal(req.body.model, 'clef-2:cloud');
    assert.equal(req.body.state, 'typesafe state');
    assert.equal(Array.isArray(req.body.questions), false);
    assert.equal('keep_alive' in req.body, false);
    assert.equal(ts.ok, true);
    assert.equal(ts.backend, 'typesafe');
    assert.equal(ts.model, 'clef-2');
    assert.equal(ts.inputTokens, 21);

    const compat = await decide({
      state: 'compat state',
      questions: [nq('q1')],
      provider: 'compat',
      model: 'compat-model',
      baseUrl: mock.url,
      bypassCache: true,
    });
    assert.equal(mock.requests.length, 2);
    const req2 = mock.requests[1];
    assert.equal(req2.url, '/v1/systemone');
    assert.equal(req2.headers.authorization, undefined);
    assert.equal(req2.body.model, 'compat-model');
    assert.equal('keep_alive' in req2.body, false);
    assert.equal(compat.ok, true);
    assert.equal(compat.backend, 'compat');
    assert.equal(compat.model, 'compat-model');
    assert.equal(compat.answers.q1.type, 'noul');
  });

  const noKey = await decide({
    state: 'typesafe no key state',
    questions: [nq('q1')],
    provider: 'typesafe',
    model: 'clef-2:cloud',
    baseUrl: 'http://example.invalid',
    bypassCache: true,
  });
  assert.equal(noKey.ok, true);
  assert.equal(noKey.backend, 'heuristic');
  assert.equal(noKey.fallbackUsed, true);
  assert.ok(noKey.error.includes('typesafe'));
  assert.ok(noKey.error.includes('api key'));
});

await test('openrouter: documented /api/v1/decisions, bearer auth, answers envelope, error shape, refusal', async () => {
  await withMock((rec) => {
    const state = rec.body && rec.body.state;
    if (state === 'openrouter credits') {
      return { status: 402, body: { error: { code: 402, message: 'Insufficient credits' } } };
    }
    if (state === 'openrouter missing model') {
      return { status: 404, body: { error: { code: 404, message: 'No endpoints found for cloudflare/clef-2' } } };
    }
    if (state === 'openrouter upstream down') {
      return { status: 502, body: { error: { code: 502, message: 'Provider returned error' } } };
    }
    if (state === 'openrouter sparse answers') {
      return {
        status: 200,
        body: {
          model: 'cloudflare/clef-2',
          answers: { q2: { type: 'choice', choice: 'a' }, q3: { type: 'score', score: 1 } },
          usage: { input_tokens: 10 },
        },
      };
    }
    if (state === 'openrouter refusal') {
      return {
        status: 200,
        body: { model: 'cloudflare/clef-2', answers: { q1: { type: 'refusal' } }, usage: { input_tokens: 9 } },
      };
    }
    return {
      status: 200,
      body: {
        id: 'gen-dec-1794949771-test',
        model: 'cloudflare/clef-2',
        provider: 'Cloudflare',
        answers: {
          q1: { type: 'noul', noul: 0.12, confidence: 0.88 },
          q2: { type: 'choice', choice: 'b', probabilities: { a: 0.2, b: 0.8 }, confidence: 0.6 },
          q3: { type: 'score', score: 1.7, probabilities: { 0: 0.05, 1: 0.2, 2: 0.75 }, confidence: 0.55 },
        },
        usage: { input_tokens: 132, output_tokens: 0, cost: 0.0000317 },
      },
    };
  }, async (mock) => {
    const state = 'Our checkout has returned 500 errors since 9am.';
    const common = {
      provider: 'openrouter',
      model: 'cloudflare/clef-2',
      apiKey: 'sk-or-test',
      baseUrl: `${mock.url}/api/`,
      bypassCache: true,
    };
    const count = (s) => mock.requests.filter((r) => r.body && r.body.state === s).length;

    const ok = await decide({ ...common, state, questions: [nq('q1'), cq('q2', { a: 'Alpha', b: 'Beta' }), sq('q3')] });
    assert.equal(mock.requests.length, 1);
    const req = mock.requests[0];
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/api/v1/decisions');
    assert.ok(String(req.headers['content-type']).includes('application/json'));
    assert.equal(req.headers.authorization, 'Bearer sk-or-test');
    assert.deepEqual(Object.keys(req.body).sort(), ['model', 'questions', 'state']);
    assert.equal(req.body.model, 'cloudflare/clef-2');
    assert.equal(req.body.state, state);
    assert.equal(Array.isArray(req.body.questions), false);
    assert.deepEqual(Object.keys(req.body.questions), ['q1', 'q2', 'q3']);
    assert.deepEqual(req.body.questions.q1, { type: 'noul', instructions: 'Is the system healthy?', criteria: { false: 'No', true: 'Yes' } });
    assert.deepEqual(req.body.questions.q2.criteria, { a: 'Alpha', b: 'Beta' });
    assert.deepEqual(req.body.questions.q3.criteria, ['low', 'mid', 'high']);
    assert.equal('id' in req.body.questions.q1, false);
    assert.equal(ok.ok, true);
    assert.equal(ok.backend, 'openrouter');
    assert.equal(ok.model, 'cloudflare/clef-2');
    assert.equal(ok.fallbackUsed, false);
    assert.equal(ok.cached, false);
    assert.equal(ok.inputTokens, 132);
    assert.equal(ok.answers.q1.type, 'noul');
    assert.equal(ok.answers.q1.noul, 0.12);
    assert.equal(ok.answers.q2.choice, 'b');
    assert.equal(ok.answers.q2.confidence, 0.6);
    assert.equal(ok.answers.q3.score, 1.7);
    assert.deepEqual(ok.answers.q3.legend, { 0: 'low', 1: 'mid', 2: 'high' });

    const sparse = await decide({ ...common, state: 'openrouter sparse answers', questions: [cq('q2'), sq('q3')] });
    assert.equal(sparse.ok, true);
    assert.equal(sparse.backend, 'openrouter');
    assert.equal(sparse.fallbackUsed, false);
    assert.equal(sparse.answers.q2.choice, 'a');
    assert.deepEqual(sparse.answers.q2.probabilities, { a: 1 });
    assert.equal(sparse.answers.q2.confidence, 1);
    assert.equal(sparse.answers.q3.score, 1);
    assert.equal('probabilities' in sparse.answers.q3, false);
    assert.equal(sparse.answers.q3.confidence, 0);

    const credits = await decide({ ...common, state: 'openrouter credits', questions: [nq('q1')], maxRetries: 3 });
    assert.equal(count('openrouter credits'), 1);
    assert.equal(credits.ok, true);
    assert.equal(credits.backend, 'heuristic');
    assert.equal(credits.fallbackUsed, true);
    assert.ok(credits.error.includes('openrouter HTTP 402'));
    assert.ok(credits.error.includes('402: Insufficient credits'));

    const missing = await decide({ ...common, state: 'openrouter missing model', questions: [nq('q1')], maxRetries: 3 });
    assert.equal(count('openrouter missing model'), 1);
    assert.equal(missing.backend, 'heuristic');
    assert.ok(missing.error.includes('openrouter HTTP 404'));
    assert.ok(missing.error.includes('404: No endpoints found for cloudflare/clef-2'));
    assert.equal(missing.error.includes('systemone'), false);

    const down = await decide({ ...common, state: 'openrouter upstream down', questions: [nq('q1')], maxRetries: 1 });
    assert.equal(count('openrouter upstream down'), 2);
    assert.equal(down.backend, 'heuristic');
    assert.equal(down.fallbackUsed, true);
    assert.ok(down.error.includes('openrouter HTTP 502'));
    assert.ok(down.error.includes('502: Provider returned error'));

    const refused = await decide({ ...common, state: 'openrouter refusal', questions: [nq('q1')] });
    assert.equal(count('openrouter refusal'), 1);
    assert.equal(refused.ok, true);
    assert.equal(refused.backend, 'heuristic');
    assert.equal(refused.fallbackUsed, true);
    assert.ok(refused.error.includes('incomplete or invalid answers'));
    assert.equal(refused.answers.q1.noul, 0.7);

    const before = mock.requests.length;
    const noKey = await decide({
      state: 'openrouter no key state',
      questions: [nq('q1')],
      provider: 'openrouter',
      model: 'cloudflare/clef-2',
      baseUrl: mock.url,
      bypassCache: true,
    });
    assert.equal(mock.requests.length, before);
    assert.equal(noKey.ok, true);
    assert.equal(noKey.backend, 'heuristic');
    assert.equal(noKey.fallbackUsed, true);
    assert.ok(noKey.error.includes('openrouter'));
    assert.ok(noKey.error.includes('OPENROUTER_API_KEY'));
  });
});

await test('openrouter: env key resolves provider with documented default cloudflare/clef-flash; images ride state parts', async () => {
  process.env.OPENROUTER_API_KEY = 'sk-or-env';
  try {
    await withMock((rec) => {
      if (rec.method === 'GET' && rec.url === '/api/tags') return { status: 200, body: { models: [] } };
      return {
        status: 200,
        body: { model: rec.body.model, answers: answersFor(rec.body.questions), usage: { input_tokens: 44, output_tokens: 0 } },
      };
    }, async (mock) => {
      const plain = await decide({ state: 'env key state', questions: [nq('q1')], baseUrl: mock.url, bypassCache: true });
      assert.equal(mock.requests.length, 2);
      assert.equal(mock.requests[0].method, 'GET');
      assert.equal(mock.requests[0].url, '/api/tags');
      const req = mock.requests[1];
      assert.equal(req.url, '/v1/decisions');
      assert.equal(req.headers.authorization, 'Bearer sk-or-env');
      assert.equal(req.body.model, 'cloudflare/clef-flash');
      assert.equal(req.body.state, 'env key state');
      assert.equal(plain.ok, true);
      assert.equal(plain.backend, 'openrouter');
      assert.equal(plain.model, 'cloudflare/clef-flash');
      assert.equal(plain.fallbackUsed, false);
      assert.equal(plain.inputTokens, 44);

      const withImages = await decide({
        state: 'Listing: vintage red bicycle',
        questions: [nq('matches_listing', 'Does the attached media show the listed item?')],
        provider: 'openrouter',
        model: 'cloudflare/clef-2',
        apiKey: 'sk-or-test',
        images: ['data:image/png;base64,AAAA', 'https://example.com/photo.jpg'],
        baseUrl: mock.url,
        bypassCache: true,
      });
      assert.equal(mock.requests.length, 3);
      const imgReq = mock.requests[2];
      assert.equal(imgReq.url, '/v1/decisions');
      assert.equal(imgReq.headers.authorization, 'Bearer sk-or-test');
      assert.equal('images' in imgReq.body, false);
      assert.equal('keep_alive' in imgReq.body, false);
      assert.deepEqual(imgReq.body.state, [
        'Listing: vintage red bicycle',
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
        { type: 'image_url', image_url: { url: 'https://example.com/photo.jpg' } },
      ]);
      assert.equal(imgReq.body.questions.matches_listing.type, 'noul');
      assert.equal(withImages.ok, true);
      assert.equal(withImages.backend, 'openrouter');
      assert.equal(withImages.fallbackUsed, false);
    });
  } finally {
    delete process.env.OPENROUTER_API_KEY;
  }
});

await test('nimble: three questions become three parallel single-question requests, answers merged', async () => {
  let active = 0;
  let maxActive = 0;
  await withMock(async (rec) => {
    active++;
    maxActive = Math.max(maxActive, active);
    await sleep(25);
    active--;
    return {
      status: 200,
      body: { model: rec.body.model, answers: answersFor(rec.body.questions), usage: { input_tokens: 10, output_tokens: 0 } },
    };
  }, async (mock) => {
    const result = await decide({
      state: 'nimble state',
      questions: [nq('q1'), nq('q2', 'Is the system broken?'), nq('q3')],
      provider: 'ollama',
      model: 'nimble',
      baseUrl: mock.url,
      timeoutMs: 2000,
      bypassCache: true,
    });
    assert.equal(mock.requests.length, 3);
    const seen = [];
    for (const req of mock.requests) {
      assert.equal(req.url, '/v1/systemone');
      assert.equal(req.body.model, 'nimble');
      assert.equal(req.body.state, 'nimble state');
      assert.equal(Array.isArray(req.body.questions), false);
      const keys = Object.keys(req.body.questions);
      assert.equal(keys.length, 1);
      seen.push(keys[0]);
    }
    assert.deepEqual(seen.sort(), ['q1', 'q2', 'q3']);
    assert.ok(maxActive >= 2, `requests overlapped (maxActive ${maxActive})`);
    assert.equal(result.ok, true);
    assert.equal(result.backend, 'ollama');
    assert.equal(result.model, 'nimble');
    assert.equal(result.fallbackUsed, false);
    assert.equal(result.inputTokens, 30);
    assert.deepEqual(Object.keys(result.answers).sort(), ['q1', 'q2', 'q3']);
    for (const id of ['q1', 'q2', 'q3']) assert.equal(result.answers[id].type, 'noul');
  });
});

await test('tev1: 28-option choice rejected before fetch and falls back; score maps through a choice', async () => {
  await withMock((rec) => ({
    status: 200,
    body: {
      model: 'tev1',
      answers: answersFor(rec.body.questions, {
        sev: { type: 'choice', choice: 'l2', probabilities: { l0: 0.1, l1: 0.2, l2: 0.7 }, confidence: 0.44 },
      }),
      usage: { input_tokens: 33, output_tokens: 0 },
    },
  }), async (mock) => {
    const many = {};
    for (let i = 0; i < 28; i++) many[`o${i}`] = `option ${i}`;
    const rejected = await decide({
      state: 'tev1 big choice state',
      questions: [cq('team', many)],
      provider: 'ollama',
      model: 'tev1:0.8b',
      baseUrl: mock.url,
      bypassCache: true,
    });
    assert.equal(mock.requests.length, 0);
    assert.equal(rejected.ok, true);
    assert.equal(rejected.backend, 'heuristic');
    assert.equal(rejected.fallbackUsed, true);
    assert.ok(rejected.error.includes('26'));
    assert.equal(rejected.answers.team.type, 'choice');
    assert.equal(rejected.answers.team.choice, 'o0');

    const converted = await decide({
      state: 'tev1 score state',
      questions: [sq('sev', ['low', 'mid', 'high']), nq('ok')],
      provider: 'ollama',
      model: 'tev1:0.8b',
      baseUrl: mock.url,
      bypassCache: true,
    });
    assert.equal(mock.requests.length, 1);
    const req = mock.requests[0];
    assert.equal(req.body.model, 'tev1:0.8b');
    assert.equal(req.body.questions.sev.type, 'choice');
    assert.deepEqual(req.body.questions.sev.criteria, { l0: 'low', l1: 'mid', l2: 'high' });
    assert.equal(req.body.questions.ok.type, 'noul');
    assert.equal(converted.ok, true);
    assert.equal(converted.backend, 'ollama');
    assert.equal(converted.model, 'tev1');
    assert.equal(converted.fallbackUsed, false);
    const sev = converted.answers.sev;
    assert.equal(sev.type, 'score');
    approx(sev.score, 1.6, 1e-9, 'tev1 score expectation');
    assert.deepEqual(sev.legend, { 0: 'low', 1: 'mid', 2: 'high' });
    assert.deepEqual(sev.probabilities, { 0: 0.1, 1: 0.2, 2: 0.7 });
    assert.equal(sev.confidence, 0.44);
    assert.equal(converted.answers.ok.type, 'noul');
  });
});

await test('tev1: state over 2050 estimated tokens returns tev1_input_limit without calling the server', async () => {
  await withMock((rec) => ({
    status: 200,
    body: { model: 'tev1', answers: answersFor(rec.body.questions) },
  }), async (mock) => {
    const huge = 'x'.repeat(9000);
    assert.ok(estimateTokens(huge, [nq('q1')]) > 2050, 'oracle state must exceed the tev1 limit');
    const result = await decide({
      state: huge,
      questions: [nq('q1')],
      provider: 'ollama',
      model: 'tev1:0.8b',
      baseUrl: mock.url,
      bypassCache: true,
    });
    assert.equal(mock.requests.length, 0);
    assert.equal(result.ok, false);
    assert.equal(result.backend, 'ollama');
    assert.equal(result.model, 'tev1:0.8b');
    assert.equal(result.fallbackUsed, true);
    assert.equal(result.error, 'tev1_input_limit');
    assert.deepEqual(result.answers, {});
    assert.equal(result.cached, false);
  });
});

await test('planEffortConfig: choice schemas carry other (via _decide capture) and map crafted answers', async () => {
  let captured = null;
  const plan = await planEffortConfig('capture this problem', {
    decisionModel: 'clef-2:cloud',
    decisionProvider: 'ollama',
    _decide: async (args) => {
      captured = args;
      return craftedResult(planAnswers());
    },
  });
  assert.ok(captured);
  assert.equal(captured.state, 'capture this problem');
  assert.equal(captured.model, 'clef-2:cloud');
  assert.equal(captured.provider, 'ollama');
  assert.equal(Array.isArray(captured.questions), true);
  assert.equal(captured.questions.length, 21);
  const byId = new Map(captured.questions.map((q) => [q.id, q]));
  for (const id of ['difficulty', 'task_kind', 'needs_code_sandbox', 'needs_parallel_compute', 'is_proof', 'is_decomposable', 'recommended_depth', 'recommended_checks', 'sampling_profile']) {
    assert.ok(byId.has(id), `missing question ${id}`);
  }
  for (const d of PROBE_DOMAINS) assert.ok(byId.has(`dom_${d}`), `missing dom question ${d}`);
  for (const q of captured.questions) assert.equal(validateQuestion(q), null, `invalid question ${q.id}`);
  assert.equal(byId.get('difficulty').type, 'score');
  assert.equal(byId.get('difficulty').criteria.length, 5);
  assert.ok(byId.get('dom_number_theory').instructions.includes('number theory'));

  const expectedOther = {
    task_kind: ['factual_qa', 'math_numeric', 'math_proof', 'coding', 'algorithmic', 'research_synthesis', 'logic_puzzle', 'creative', 'multimodal', 'other'],
    recommended_depth: ['d0', 'd1', 'd2', 'd3', 'other'],
    recommended_checks: ['c0', 'c1', 'c2', 'c3', 'c4', 'other'],
    sampling_profile: ['verify', 'code', 'json', 'reasoning', 'creative', 'other'],
  };
  for (const [id, keys] of Object.entries(expectedOther)) {
    const q = byId.get(id);
    assert.equal(q.type, 'choice');
    assert.ok(Object.prototype.hasOwnProperty.call(q.criteria, 'other'), `${id} includes other`);
    assert.equal(typeof q.criteria.other, 'string');
    assert.deepEqual(Object.keys(q.criteria).sort(), keys.slice().sort());
  }

  assert.equal(plan.ok, true);
  assert.equal(plan.backend, 'ollama');
  assert.equal(plan.model, 'clef-2');
  assert.equal(plan.fallbackUsed, false);
  assert.equal(plan.difficulty, 2);
  assert.equal(plan.taskKind, 'coding');
  assert.equal(plan.needsCodeSandbox, true);
  assert.equal(plan.needsParallelCompute, false);
  assert.equal(plan.isProof, false);
  assert.equal(plan.isDecomposable, false);
  assert.equal(plan.recommendedDepth, 2);
  assert.equal(plan.recommendedChecks, 2);
  assert.equal(plan.samplingProfile, 'code');
  assert.deepEqual(plan.probeDomains, ['probability', 'combinatorics', 'geometry', 'number_theory']);
  assert.equal(plan.confidence, 0.9);
  approx(plan.entropy, 0.02, 1e-12, 'plan entropy');
  assert.ok(plan.answers && plan.answers.difficulty);
});

await test('planEffortConfig: mock server body has object-map questions and other on all choice schemas', async () => {
  const overrides = {
    difficulty: { type: 'score', score: 2, confidence: 0.9 },
    task_kind: { type: 'choice', choice: 'coding', probabilities: { coding: 1, other: 0 }, confidence: 0.9 },
    recommended_depth: { type: 'choice', choice: 'd2', probabilities: { d2: 1, other: 0 }, confidence: 0.9 },
    recommended_checks: { type: 'choice', choice: 'c2', probabilities: { c2: 1, other: 0 }, confidence: 0.9 },
    sampling_profile: { type: 'choice', choice: 'code', probabilities: { code: 1, other: 0 }, confidence: 0.9 },
    needs_code_sandbox: { type: 'noul', noul: 0.9 },
    needs_parallel_compute: { type: 'noul', noul: 0.2 },
    is_proof: { type: 'noul', noul: 0.1 },
    is_decomposable: { type: 'noul', noul: 0.1 },
    dom_algorithms: { type: 'noul', noul: 0.9 },
    dom_probability: { type: 'noul', noul: 0.6 },
  };
  const input = 'write a sorting function in TypeScript';
  await withMock((rec) => ({
    status: 200,
    body: { model: 'clef-2', answers: answersFor(rec.body.questions, overrides), usage: { input_tokens: 210 } },
  }), async (mock) => {
    const plan = await planEffortConfig(input, {
      decisionModel: 'clef-2:cloud',
      decisionProvider: 'ollama',
      baseUrl: mock.url,
      bypassCache: true,
    });
    assert.equal(mock.requests.length, 1);
    const req = mock.requests[0];
    assert.equal(req.url, '/v1/systemone');
    assert.equal(req.method, 'POST');
    assert.equal(req.body.model, 'clef-2:cloud');
    assert.equal(req.body.state, input);
    assert.equal(req.body.keep_alive, '5m');
    assert.equal(Array.isArray(req.body.questions), false);
    assert.equal(Object.keys(req.body.questions).length, 21);
    for (const id of ['task_kind', 'recommended_depth', 'recommended_checks', 'sampling_profile']) {
      const q = req.body.questions[id];
      assert.equal(q.type, 'choice');
      assert.ok(Object.prototype.hasOwnProperty.call(q.criteria, 'other'), `${id} wire criteria include other`);
    }
    assert.ok(Object.prototype.hasOwnProperty.call(req.body.questions.task_kind.criteria, 'factual_qa'));
    assert.ok(Object.prototype.hasOwnProperty.call(req.body.questions.recommended_depth.criteria, 'd0'));
    assert.ok(Object.prototype.hasOwnProperty.call(req.body.questions.recommended_checks.criteria, 'c4'));
    assert.ok(Object.prototype.hasOwnProperty.call(req.body.questions.sampling_profile.criteria, 'verify'));
    assert.equal(plan.ok, true);
    assert.equal(plan.backend, 'ollama');
    assert.equal(plan.model, 'clef-2');
    assert.equal(plan.fallbackUsed, false);
    assert.equal(plan.difficulty, 2);
    assert.equal(plan.taskKind, 'coding');
    assert.equal(plan.recommendedDepth, 2);
    assert.equal(plan.recommendedChecks, 2);
    assert.equal(plan.samplingProfile, 'code');
    assert.equal(plan.needsCodeSandbox, true);
    assert.deepEqual(plan.probeDomains, ['algorithms', 'probability']);
    assert.equal(plan.isProof, false);
    assert.equal(plan.isDecomposable, false);
    assert.equal(plan.confidence, 0.9);
  });
});

await test('planEffortConfig: escalation on high entropy and low confidence, upward-only floor, proof and profile rules', async () => {
  const map = (input, answers) => planEffortConfig(input, { _decide: async () => craftedResult(answers) });

  const highEntropy = await map('something vague', planAnswers({
    difficulty: { type: 'score', score: 2, probabilities: { 0: 0.25, 1: 0.25, 2: 0.25, 3: 0.25 }, confidence: 0.8 },
    task_kind: { type: 'choice', choice: 'other', probabilities: { factual_qa: 0.2, math_numeric: 0.2, math_proof: 0.2, coding: 0.2, algorithmic: 0.2 }, confidence: 0.8 },
    recommended_depth: { type: 'choice', choice: 'd1', probabilities: { d0: 0.25, d1: 0.25, d2: 0.25, d3: 0.25 }, confidence: 0.8 },
    recommended_checks: { type: 'choice', choice: 'c1', probabilities: { c0: 0.2, c1: 0.2, c2: 0.2, c3: 0.2, c4: 0.2 }, confidence: 0.8 },
    sampling_profile: { type: 'choice', choice: 'other', probabilities: { verify: 0.25, code: 0.25, json: 0.25, other: 0.25 }, confidence: 0.8 },
    ...domAnswers({ logic: 0.9, combinatorics: 0.7 }),
  }));
  assert.ok(highEntropy.confidence >= 0.5, 'confidence stays high');
  assert.ok(highEntropy.entropy > 0.6, 'entropy triggers escalation');
  assert.equal(highEntropy.difficulty, 3);
  assert.equal(highEntropy.recommendedDepth, 3);
  assert.equal(highEntropy.recommendedChecks, 3);
  assert.equal(highEntropy.taskKind, 'other');
  assert.equal(highEntropy.samplingProfile, 'reasoning');
  assert.equal(highEntropy.isProof, false);
  assert.equal(highEntropy.needsCodeSandbox, true);
  assert.equal(highEntropy.needsParallelCompute, false);
  assert.deepEqual(highEntropy.probeDomains, ['logic', 'combinatorics']);
  assert.equal(highEntropy.confidence, 0.8);
  assert.equal(highEntropy.entropy, 1);

  const lowConf = await map('solve the geometry problem about triangles and circles step by step', planAnswers({
    difficulty: { type: 'score', score: 2, confidence: 0.3 },
    task_kind: { type: 'choice', choice: 'other', probabilities: { other: 0.5, coding: 0.3, creative: 0.2 }, confidence: 0.4 },
    recommended_depth: { type: 'choice', choice: 'd1', probabilities: { d0: 0.3, d1: 0.4, d2: 0.2, d3: 0.1 }, confidence: 0.4 },
    recommended_checks: { type: 'choice', choice: 'c1', probabilities: { c0: 0.3, c1: 0.4, c2: 0.2, c3: 0.1 }, confidence: 0.4 },
    sampling_profile: { type: 'choice', choice: 'other', probabilities: { other: 0.25, reasoning: 0.25, code: 0.25, verify: 0.25 }, confidence: 0.4 },
    needs_code_sandbox: { type: 'noul', noul: 0.5 },
    is_proof: { type: 'noul', noul: 0.5 },
    needs_parallel_compute: { type: 'noul', noul: 0.6 },
    is_decomposable: { type: 'noul', noul: 0.6 },
    ...domAnswers(),
  }));
  assert.ok(lowConf.confidence < 0.5, 'confidence triggers escalation');
  const expectedEntropy = (
    0.7
    + entropyOf({ other: 0.5, coding: 0.3, creative: 0.2 })
    + entropyOf({ d0: 0.3, d1: 0.4, d2: 0.2, d3: 0.1 })
    + entropyOf({ c0: 0.3, c1: 0.4, c2: 0.2, c3: 0.1 })
    + 1
  ) / 5;
  approx(lowConf.entropy, expectedEntropy, 1e-12, 'low-conf entropy');
  assert.equal(lowConf.difficulty, 3);
  assert.equal(lowConf.recommendedDepth, 3);
  assert.equal(lowConf.recommendedChecks, 3);
  assert.equal(lowConf.confidence, 0.3);
  assert.equal(lowConf.taskKind, 'other');
  assert.equal(lowConf.samplingProfile, 'reasoning');
  assert.equal(lowConf.isProof, true);
  assert.equal(lowConf.needsCodeSandbox, true);
  assert.equal(lowConf.needsParallelCompute, true);
  assert.equal(lowConf.isDecomposable, true);
  assert.deepEqual(lowConf.probeDomains, ['geometry']);

  const aboveFloor = await map('what is the capital of France', planAnswers({
    difficulty: { type: 'score', score: 0.4, confidence: 0.95 },
    task_kind: { type: 'choice', choice: 'factual_qa', probabilities: { factual_qa: 1, other: 0 }, confidence: 0.95 },
    needs_code_sandbox: { type: 'noul', noul: 0.1 },
    needs_parallel_compute: { type: 'noul', noul: 0.1 },
    is_proof: { type: 'noul', noul: 0.05 },
    is_decomposable: { type: 'noul', noul: 0.1 },
    recommended_depth: { type: 'choice', choice: 'd3', probabilities: { d3: 1, other: 0 }, confidence: 0.95 },
    recommended_checks: { type: 'choice', choice: 'c4', probabilities: { c4: 1, other: 0 }, confidence: 0.95 },
    sampling_profile: { type: 'choice', choice: 'planning', probabilities: { planning: 1, other: 0 }, confidence: 0.95 },
    ...domAnswers(),
  }));
  assert.equal(aboveFloor.difficulty, 0);
  assert.equal(aboveFloor.recommendedDepth, 3);
  assert.equal(aboveFloor.recommendedChecks, 4);
  assert.equal(aboveFloor.samplingProfile, 'planning');
  assert.deepEqual(aboveFloor.probeDomains, ['algebra', 'number_theory']);
  assert.equal(aboveFloor.needsCodeSandbox, false);
  assert.equal(aboveFloor.needsParallelCompute, false);
  assert.equal(aboveFloor.confidence, 0.9);

  const proofNoul = await map('consider a theorem about primes', planAnswers({
    difficulty: { type: 'score', score: 0, confidence: 0.95 },
    task_kind: { type: 'choice', choice: 'factual_qa', probabilities: { factual_qa: 1, other: 0 }, confidence: 0.95 },
    needs_code_sandbox: { type: 'noul', noul: 0.1 },
    is_proof: { type: 'noul', noul: 0.9 },
    is_decomposable: { type: 'noul', noul: 0.1 },
    recommended_depth: { type: 'choice', choice: 'd0', probabilities: { d0: 1, other: 0 }, confidence: 0.95 },
    recommended_checks: { type: 'choice', choice: 'c0', probabilities: { c0: 1, other: 0 }, confidence: 0.95 },
    sampling_profile: { type: 'choice', choice: 'reasoning', probabilities: { reasoning: 1, other: 0 }, confidence: 0.95 },
    ...domAnswers(),
  }));
  assert.equal(proofNoul.isProof, true);
  assert.equal(proofNoul.recommendedDepth, 2);
  assert.equal(proofNoul.recommendedChecks, 0);
  assert.equal(proofNoul.needsCodeSandbox, false);
  assert.deepEqual(proofNoul.probeDomains, ['number_theory']);

  const proofKind = await map('consider this question', planAnswers({
    difficulty: { type: 'score', score: 0, confidence: 0.95 },
    task_kind: { type: 'choice', choice: 'math_proof', probabilities: { math_proof: 1, other: 0 }, confidence: 0.95 },
    needs_code_sandbox: { type: 'noul', noul: 0.1 },
    is_proof: { type: 'noul', noul: 0.05 },
    recommended_depth: { type: 'choice', choice: 'd0', probabilities: { d0: 1, other: 0 }, confidence: 0.95 },
    recommended_checks: { type: 'choice', choice: 'c0', probabilities: { c0: 1, other: 0 }, confidence: 0.95 },
    sampling_profile: { type: 'choice', choice: 'reasoning', probabilities: { reasoning: 1, other: 0 }, confidence: 0.95 },
    ...domAnswers(),
  }));
  assert.equal(proofKind.taskKind, 'math_proof');
  assert.equal(proofKind.isProof, true);
  assert.equal(proofKind.recommendedDepth, 2);
  assert.equal(proofKind.recommendedChecks, 0);
});

await test('planEffortConfig: long input state trims the middle to 8000 chars', async () => {
  let captured = null;
  const input = 'A'.repeat(6000) + 'B'.repeat(6000);
  await planEffortConfig(input, {
    _decide: async (args) => {
      captured = args;
      return craftedResult(planAnswers());
    },
  });
  assert.ok(captured);
  assert.ok(captured.state.length <= 8000);
  assert.ok(captured.state.includes('(middle trimmed)'));
  assert.ok(captured.state.startsWith('A'));
  assert.ok(captured.state.endsWith('B'));
});

await test('heuristicPlanConfig: deterministic classification for proof, code and plain inputs', () => {
  const h1 = heuristicPlanConfig('Prove that for every prime p, p^2+1 is never divisible by 3.');
  const h2 = heuristicPlanConfig('Prove that for every prime p, p^2+1 is never divisible by 3.');
  assert.deepEqual(h1, h2);
  assert.notEqual(h1, h2);
  assert.deepEqual(h1, {
    ok: true,
    backend: 'heuristic',
    model: 'heuristic',
    fallbackUsed: true,
    cached: false,
    latencyMs: 0,
    difficulty: 3,
    taskKind: 'math_proof',
    needsCodeSandbox: true,
    needsParallelCompute: false,
    isProof: true,
    isDecomposable: false,
    recommendedDepth: 3,
    recommendedChecks: 3,
    samplingProfile: 'reasoning',
    probeDomains: ['number_theory'],
    confidence: 0.5,
    entropy: 0.5,
  });

  const code = heuristicPlanConfig('Write a function in JavaScript to reverse a linked list.');
  assert.deepEqual(code, {
    ok: true,
    backend: 'heuristic',
    model: 'heuristic',
    fallbackUsed: true,
    cached: false,
    latencyMs: 0,
    difficulty: 0,
    taskKind: 'coding',
    needsCodeSandbox: true,
    needsParallelCompute: false,
    isProof: false,
    isDecomposable: false,
    recommendedDepth: 0,
    recommendedChecks: 0,
    samplingProfile: 'code',
    probeDomains: ['data_structures'],
    confidence: 0.5,
    entropy: 0.5,
  });

  const plain = heuristicPlanConfig('What is the capital of France?');
  assert.deepEqual(plain, {
    ok: true,
    backend: 'heuristic',
    model: 'heuristic',
    fallbackUsed: true,
    cached: false,
    latencyMs: 0,
    difficulty: 0,
    taskKind: 'factual_qa',
    needsCodeSandbox: false,
    needsParallelCompute: false,
    isProof: false,
    isDecomposable: false,
    recommendedDepth: 0,
    recommendedChecks: 0,
    samplingProfile: 'reasoning',
    probeDomains: ['algebra', 'number_theory'],
    confidence: 0.5,
    entropy: 0.5,
  });
});

await test('assessToolRisk: mock answers map to run, reject, alternative and ask', async () => {
  const table = {
    read_file: { safe: 0.95, irr: 0.05, key: 'run', conf: 0.9 },
    delete_file: { safe: 0.1, irr: 0.9, key: 'reject', conf: 0.8 },
    alt_tool: { safe: 0.1, irr: 0.8, key: 'alternative', conf: 0.7 },
    weird_tool: { safe: 0.5, irr: 0.4, key: 'other', conf: 0.6 },
  };
  await withMock((rec) => {
    const state = rec.body && rec.body.state ? rec.body.state : '';
    const name = Object.keys(table).find((n) => state.includes(n)) || 'read_file';
    const t = table[name];
    return {
      status: 200,
      body: {
        model: 'clef-2',
        answers: {
          safe_to_run: { type: 'noul', noul: t.safe },
          irreversible: { type: 'noul', noul: t.irr },
          verdict: {
            type: 'choice',
            choice: t.key,
            probabilities: { run: 0.25, ask: 0.25, reject: 0.25, alternative: 0.25, other: 0 },
            confidence: t.conf,
          },
        },
      },
    };
  }, async (mock) => {
    const opts = (tool) => ({
      provider: 'ollama',
      model: 'clef-2:cloud',
      baseUrl: mock.url,
      bypassCache: true,
    });
    const safe = await assessToolRisk({ tool: 'read_file', params: { path: 'a.txt' } }, opts('read_file'));
    assert.equal(safe.ok, true);
    assert.equal(safe.backend, 'ollama');
    assert.equal(safe.model, 'clef-2');
    assert.equal(safe.fallbackUsed, false);
    assert.equal(safe.verdict, 'run');
    assert.equal(safe.safeToRun, true);
    assert.equal(safe.irreversible, false);
    assert.equal(safe.confidence, 0.9);
    assert.ok(safe.answers && safe.answers.verdict);
    const body = mock.requests[0].body;
    assert.equal(Array.isArray(body.questions), false);
    assert.deepEqual(Object.keys(body.questions).sort(), ['irreversible', 'safe_to_run', 'verdict']);
    assert.ok(body.questions.verdict.criteria.other);
    assert.ok(body.state.includes('Tool: read_file'));
    assert.ok(body.state.includes('Parameters:'));

    const danger = await assessToolRisk({ tool: 'delete_file', params: { path: 'a.txt' } }, opts('delete_file'));
    assert.equal(danger.verdict, 'reject');
    assert.equal(danger.safeToRun, false);
    assert.equal(danger.irreversible, true);
    assert.equal(danger.confidence, 0.8);

    const alt = await assessToolRisk({ tool: 'alt_tool', params: {} }, opts('alt_tool'));
    assert.equal(alt.verdict, 'alternative');
    assert.equal(alt.safeToRun, false);
    assert.equal(alt.irreversible, true);
    assert.equal(alt.confidence, 0.7);

    const ask = await assessToolRisk({ tool: 'weird_tool', params: {} }, opts('weird_tool'));
    assert.equal(ask.verdict, 'ask');
    assert.equal(ask.safeToRun, false);
    assert.equal(ask.irreversible, false);
    assert.equal(ask.confidence, 0.5);
  });
});

await test('assessToolRisk: dead baseUrl falls back to the heuristic tool table', async () => {
  const dead = await deadUrl();
  const opts = { provider: 'ollama', model: 'clef-2:cloud', baseUrl: dead, timeoutMs: 300, bypassCache: true };
  const del = await assessToolRisk({ tool: 'delete_file', params: { path: 'x' } }, opts);
  assert.equal(del.ok, true);
  assert.equal(del.backend, 'heuristic');
  assert.equal(del.model, 'heuristic');
  assert.equal(del.fallbackUsed, true);
  assert.equal(del.verdict, 'ask');
  assert.equal(del.safeToRun, false);
  assert.equal(del.irreversible, true);
  assert.equal(del.confidence, 0.7);

  const read = await assessToolRisk({ tool: 'read_file', params: { path: 'x' } }, opts);
  assert.equal(read.backend, 'heuristic');
  assert.equal(read.verdict, 'run');
  assert.equal(read.safeToRun, true);
  assert.equal(read.irreversible, false);
  assert.equal(read.confidence, 0.65);

  const other = await assessToolRisk({ tool: 'frobnicate', params: {} }, opts);
  assert.equal(other.verdict, 'ask');
  assert.equal(other.safeToRun, false);
  assert.equal(other.irreversible, false);
  assert.equal(other.confidence, 0.4);

  const param = await assessToolRisk({ tool: 'fetch_url', params: { cmd: 'rm -rf /' } }, opts);
  assert.equal(param.verdict, 'ask');
  assert.equal(param.irreversible, true);
  assert.equal(param.safeToRun, false);
});

await test('triageCandidate: mock answers drive accept, alternative, rethink and shouldRunChecks', async () => {
  await withMock((rec) => {
    const state = rec.body && rec.body.state ? rec.body.state : '';
    let answers;
    if (state.includes('Deterministic check: passed')) {
      answers = {
        soundness: { type: 'score', score: 3.6, confidence: 0.9 },
        verdict: { type: 'choice', choice: 'accept', probabilities: { accept: 0.95, recheck: 0.03, rethink: 0.01, alternative: 0.01, other: 0 }, confidence: 0.9 },
      };
    } else if (state.includes('Deterministic check: failed')) {
      answers = {
        soundness: { type: 'score', score: 3.6, confidence: 0.9 },
        verdict: { type: 'choice', choice: 'alternative', probabilities: { accept: 0.1, recheck: 0.1, rethink: 0.2, alternative: 0.6, other: 0 }, confidence: 0.6 },
      };
    } else {
      answers = {
        soundness: { type: 'score', score: 1.2, confidence: 0.9 },
        verdict: { type: 'choice', choice: 'recheck', probabilities: { accept: 0.1, recheck: 0.7, rethink: 0.1, alternative: 0.1, other: 0 }, confidence: 0.7 },
      };
    }
    return { status: 200, body: { model: 'clef-2', answers } };
  }, async (mock) => {
    const opts = { provider: 'ollama', model: 'clef-2:cloud', baseUrl: mock.url, bypassCache: true };
    const good = await triageCandidate({ problem: 'p1', candidate: 'c1', deterministicOk: true }, opts);
    assert.equal(good.ok, true);
    assert.equal(good.backend, 'ollama');
    assert.equal(good.fallbackUsed, false);
    approx(good.soundness, 0.9, 1e-12, 'soundness');
    assert.equal(good.confidence, 0.9);
    assert.equal(good.action, 'accept');
    assert.equal(good.shouldRunChecks, false);
    assert.equal(Array.isArray(mock.requests[0].body.questions), false);
    assert.deepEqual(Object.keys(mock.requests[0].body.questions).sort(), ['soundness', 'verdict']);
    assert.ok(mock.requests[0].body.questions.verdict.criteria.other);

    const failed = await triageCandidate({ problem: 'p2', candidate: 'c2', deterministicOk: false }, opts);
    assert.equal(failed.action, 'alternative');
    assert.equal(failed.confidence, 0.6);
    approx(failed.soundness, 0.9, 1e-12, 'soundness 2');
    assert.equal(failed.shouldRunChecks, true);

    const weak = await triageCandidate({ problem: 'p3', candidate: 'c3', deterministicOk: null }, opts);
    approx(weak.soundness, 0.3, 1e-12, 'weak soundness');
    assert.equal(weak.action, 'rethink');
    assert.equal(weak.confidence, 0.7);
    assert.equal(weak.shouldRunChecks, true);
  });
});

await test('triageCandidate: dead baseUrl heuristic follows deterministicOk', async () => {
  const dead = await deadUrl();
  const opts = { provider: 'ollama', model: 'clef-2:cloud', baseUrl: dead, timeoutMs: 300, bypassCache: true };
  const passed = await triageCandidate({ problem: 'p', candidate: 'c', deterministicOk: true }, opts);
  assert.equal(passed.ok, true);
  assert.equal(passed.backend, 'heuristic');
  assert.equal(passed.fallbackUsed, true);
  assert.equal(passed.soundness, 0.8);
  assert.equal(passed.confidence, 0.6);
  assert.equal(passed.action, 'accept');
  assert.equal(passed.shouldRunChecks, true);

  const failed = await triageCandidate({ problem: 'p', candidate: 'c', deterministicOk: false }, opts);
  assert.equal(failed.backend, 'heuristic');
  assert.equal(failed.soundness, 0.5);
  assert.equal(failed.confidence, 0.45);
  assert.equal(failed.action, 'recheck');
  assert.equal(failed.shouldRunChecks, true);
});

await test('assessResearchInput: mock answers, snippet gating and dead-baseUrl heuristic', async () => {
  await withMock((rec) => {
    const keys = Object.keys(rec.body.questions);
    const hasSnippetQ = keys.includes('claim_supported');
    return {
      status: 200,
      body: {
        model: 'clef-2',
        answers: {
          is_about_target_company: { type: 'noul', noul: hasSnippetQ ? 0.9 : 0.2 },
          ...(hasSnippetQ ? { claim_supported: { type: 'noul', noul: 0.2 } } : {}),
        },
      },
    };
  }, async (mock) => {
    const opts = { provider: 'ollama', model: 'clef-2:cloud', baseUrl: mock.url, bypassCache: true };
    const withSnippet = await assessResearchInput(
      { query: 'nvidia revenue', targetCompany: 'NVIDIA', ticker: 'NVDA', snippet: 'NVIDIA reported strong revenue' },
      opts
    );
    assert.equal(withSnippet.ok, true);
    assert.equal(withSnippet.backend, 'ollama');
    assert.equal(withSnippet.fallbackUsed, false);
    assert.equal(withSnippet.aboutTarget, true);
    assert.equal(withSnippet.claimSupported, false);
    assert.equal(withSnippet.probability, 0.9);
    assert.equal(withSnippet.claimProbability, 0.2);
    assert.deepEqual(Object.keys(mock.requests[0].body.questions).sort(), ['claim_supported', 'is_about_target_company']);
    assert.ok(mock.requests[0].body.state.includes('Snippet:'));

    const noSnippet = await assessResearchInput({ query: 'nvidia news', targetCompany: 'NVIDIA' }, opts);
    assert.deepEqual(Object.keys(mock.requests[1].body.questions), ['is_about_target_company']);
    assert.equal(noSnippet.ok, true);
    assert.equal(noSnippet.aboutTarget, false);
    assert.equal(noSnippet.claimSupported, true);
    assert.equal(noSnippet.probability, 0.2);
    assert.equal(noSnippet.claimProbability, 1);
  });

  const dead = await deadUrl();
  const opts = { provider: 'ollama', model: 'clef-2:cloud', baseUrl: dead, timeoutMs: 300, bypassCache: true };
  const hit = await assessResearchInput(
    { query: 'nvidia quarterly revenue', targetCompany: 'NVIDIA', snippet: 'NVIDIA reported record revenue' },
    opts
  );
  assert.equal(hit.ok, true);
  assert.equal(hit.backend, 'heuristic');
  assert.equal(hit.fallbackUsed, true);
  assert.equal(hit.aboutTarget, true);
  assert.equal(hit.claimSupported, true);
  assert.equal(hit.probability, 0.7);
  assert.equal(hit.claimProbability, 0.7);

  const off = await assessResearchInput(
    { query: 'apple iphone launch', targetCompany: 'NVIDIA', ticker: 'NVDA', snippet: 'Apple announced the new iPhone' },
    opts
  );
  assert.equal(off.aboutTarget, false);
  assert.equal(off.probability, 0.3);
  assert.equal(off.claimSupported, true);
  assert.equal(off.claimProbability, 0.7);

  const ticker = await assessResearchInput(
    { query: 'nvda earnings report', ticker: 'NVDA', snippet: 'NVDA beat earnings estimates' },
    opts
  );
  assert.equal(ticker.aboutTarget, true);
  assert.equal(ticker.probability, 0.7);

  const bounded = await assessResearchInput(
    { query: 'NVDA earnings', ticker: 'NV', snippet: 'NVDA beat earnings' },
    opts
  );
  assert.equal(bounded.aboutTarget, false);
  assert.equal(bounded.probability, 0.3);

  const untargeted = await assessResearchInput({ query: 'market outlook' }, opts);
  assert.equal(untargeted.aboutTarget, true);
  assert.equal(untargeted.claimSupported, true);
  assert.equal(untargeted.probability, 0.7);
  assert.equal(untargeted.claimProbability, 1);
});

await test('assessResearchInput: claimProbability tracks claim_supported separately from about-target probability', async () => {
  await withMock((rec) => {
    const state = rec.body.state;
    if (state.includes('off target confident')) {
      return {
        status: 200,
        body: {
          model: 'clef-2',
          answers: {
            is_about_target_company: { type: 'noul', noul: 0.2 },
            claim_supported: { type: 'noul', noul: 0.1 },
          },
        },
      };
    }
    if (state.includes('about target unsure')) {
      return {
        status: 200,
        body: {
          model: 'clef-2',
          answers: {
            is_about_target_company: { type: 'noul', noul: 0.95 },
            claim_supported: { type: 'noul', noul: 0.49 },
          },
        },
      };
    }
    return {
      status: 200,
      body: {
        model: 'clef-2',
        answers: {
          is_about_target_company: { type: 'noul', noul: 0.95 },
          claim_supported: { type: 'noul', noul: 0.91 },
        },
      },
    };
  }, async (mock) => {
    const opts = { provider: 'ollama', model: 'clef-2:cloud', baseUrl: mock.url, bypassCache: true };
    const off = await assessResearchInput(
      { query: 'off target confident', targetCompany: 'NVIDIA', ticker: 'NVDA', snippet: 'NVIDIA snippet' },
      opts
    );
    assert.equal(off.backend, 'ollama');
    assert.equal(off.fallbackUsed, false);
    assert.equal(off.aboutTarget, false);
    assert.equal(off.claimSupported, false);
    assert.equal(off.probability, 0.2);
    assert.equal(off.claimProbability, 0.1);

    const unsure = await assessResearchInput(
      { query: 'about target unsure', targetCompany: 'NVIDIA', snippet: 'NVIDIA snippet' },
      opts
    );
    assert.equal(unsure.aboutTarget, true);
    assert.equal(unsure.claimSupported, false);
    assert.equal(unsure.probability, 0.95);
    assert.equal(unsure.claimProbability, 0.49);

    const yes = await assessResearchInput(
      { query: 'about target supported', targetCompany: 'NVIDIA', snippet: 'NVIDIA snippet' },
      opts
    );
    assert.equal(yes.aboutTarget, true);
    assert.equal(yes.claimSupported, true);
    assert.equal(yes.probability, 0.95);
    assert.equal(yes.claimProbability, 0.91);
  });
});

await test('selectProbeDomains: mock threshold/sort/count and all 12 dom questions', async () => {
  const domOverride = {
    dom_algebra: { type: 'noul', noul: 0.9 },
    dom_geometry: { type: 'noul', noul: 0.7 },
    dom_probability: { type: 'noul', noul: 0.6 },
    dom_number_theory: { type: 'noul', noul: 0.4 },
  };
  await withMock((rec) => ({
    status: 200,
    body: { model: 'clef-2', answers: answersFor(rec.body.questions, domOverride) },
  }), async (mock) => {
    const opts = { provider: 'ollama', model: 'clef-2:cloud', baseUrl: mock.url, bypassCache: true };
    const all = await selectProbeDomains('geometry problem', opts);
    assert.equal(all.ok, true);
    assert.equal(all.backend, 'ollama');
    assert.equal(all.model, 'clef-2');
    assert.equal(all.fallbackUsed, false);
    assert.deepEqual(all.domains, ['algebra', 'geometry', 'probability']);
    assert.deepEqual(Object.keys(mock.requests[0].body.questions), PROBE_DOMAINS.map((d) => `dom_${d}`));
    assert.equal(mock.requests[0].body.state, 'geometry problem');

    const two = await selectProbeDomains('geometry problem two', { ...opts, count: 2 });
    assert.deepEqual(two.domains, ['algebra', 'geometry']);
    assert.equal(mock.requests.length, 2);
  });

  const dead = await deadUrl();
  const opts = { provider: 'ollama', model: 'clef-2:cloud', baseUrl: dead, timeoutMs: 300, bypassCache: true };
  const kw = await selectProbeDomains('Find the probability of rolling two dice using combinatorics', opts);
  assert.equal(kw.backend, 'heuristic');
  assert.equal(kw.fallbackUsed, true);
  assert.deepEqual(kw.domains, ['probability', 'combinatorics']);

  const none = await selectProbeDomains('zzzz qqqq', opts);
  assert.deepEqual(none.domains, ['algebra', 'number_theory']);
});

await test('classifyComplexityDecision: mock mapping plus dead-baseUrl heuristic levels', async () => {
  await withMock((rec) => {
    const state = rec.body && rec.body.state ? rec.body.state : '';
    if (state.includes('other level')) {
      return {
        status: 200,
        body: {
          model: 'clef-2',
          answers: {
            level: { type: 'choice', choice: 'other', probabilities: { small: 0, medium: 0, large: 0, other: 1 }, confidence: 1 },
            backend: { type: 'noul', noul: 0.4 },
            frontend: { type: 'noul', noul: 0.5 },
          },
        },
      };
    }
    return {
      status: 200,
      body: {
        model: 'clef-2',
        answers: {
          level: { type: 'choice', choice: 'large', probabilities: { large: 0.95, medium: 0.04, small: 0.01, other: 0 }, confidence: 0.9 },
          backend: { type: 'noul', noul: 0.9 },
          frontend: { type: 'noul', noul: 0.8 },
        },
      },
    };
  }, async (mock) => {
    const opts = { provider: 'ollama', model: 'clef-2:cloud', baseUrl: mock.url, bypassCache: true };
    const large = await classifyComplexityDecision('build an app', opts);
    assert.equal(large.ok, true);
    assert.equal(large.backend, 'ollama');
    assert.equal(large.model, 'clef-2');
    assert.equal(large.fallbackUsed, false);
    assert.equal(large.level, 'large');
    assert.equal(large.backendNeeded, true);
    assert.equal(large.frontend, true);
    assert.equal(large.reason, 'decision: level=large (confidence 0.90), backend p=0.90, frontend p=0.80');
    assert.deepEqual(Object.keys(mock.requests[0].body.questions).sort(), ['backend', 'frontend', 'level']);
    assert.ok(mock.requests[0].body.questions.level.criteria.other);
    assert.deepEqual(Object.keys(mock.requests[0].body.questions.level.criteria).sort(), ['large', 'medium', 'other', 'small']);

    const other = await classifyComplexityDecision('other level task', opts);
    assert.equal(other.level, 'medium');
    assert.equal(other.backendNeeded, false);
    assert.equal(other.frontend, true);
    assert.equal(other.reason, 'decision: level=medium (confidence 1.00), backend p=0.40, frontend p=0.50');
  });

  const dead = await deadUrl();
  const opts = { provider: 'ollama', model: 'clef-2:cloud', baseUrl: dead, timeoutMs: 300, bypassCache: true };
  const full = await classifyComplexityDecision('Build a full-stack web app with authentication, database, and React frontend', opts);
  assert.equal(full.backend, 'heuristic');
  assert.equal(full.fallbackUsed, true);
  assert.equal(full.level, 'large');
  assert.equal(full.backendNeeded, true);
  assert.equal(full.frontend, true);
  assert.ok(full.reason.includes('full-stack'));

  const tiny = await classifyComplexityDecision('Write a simple single-file script to reverse a string', opts);
  assert.equal(tiny.level, 'small');
  assert.equal(tiny.backendNeeded, false);
  assert.equal(tiny.frontend, false);
  assert.ok(tiny.reason.startsWith('heuristic:'));

  const server = await classifyComplexityDecision('Build a backend API server with Express and a PostgreSQL database', opts);
  assert.equal(server.level, 'medium');
  assert.equal(server.backendNeeded, true);
  assert.equal(server.frontend, false);
});

await test('cache: second decide hits with zero extra requests, bypassCache forces a miss', async () => {
  const qs = [nq('q1'), cq('q2')];
  await withMock((rec) => ({
    status: 200,
    body: { model: 'clef-2', answers: answersFor(rec.body.questions), usage: { input_tokens: 12, output_tokens: 0 } },
  }), async (mock) => {
    const opts = {
      state: 'cache state one',
      questions: qs,
      provider: 'ollama',
      model: 'clef-2:cloud',
      baseUrl: mock.url,
    };
    const first = await decide(opts);
    assert.equal(mock.requests.length, 1);
    assert.equal(first.cached, false);
    assert.equal(first.ok, true);
    assert.ok(decisionCache.size >= 1);

    const second = await decide(opts);
    assert.equal(mock.requests.length, 1);
    assert.equal(second.cached, true);
    assert.equal(second.ok, true);
    assert.equal(second.backend, 'ollama');
    assert.equal(second.model, 'clef-2');
    assert.deepEqual(second.answers, first.answers);

    const bypass = await decide({ ...opts, bypassCache: true });
    assert.equal(mock.requests.length, 2);
    assert.equal(bypass.cached, false);
    assert.equal(bypass.ok, true);

    assert.equal(
      decisionCacheKey({ state: 's', questions: [qs[0], qs[1]], model: 'm', provider: 'ollama' }),
      decisionCacheKey({ state: 's', questions: [qs[1], qs[0]], model: 'm', provider: 'ollama' })
    );
    resetDecisionCache();
    assert.equal(decisionCache.size, 0);
  });
});

await test('cache: answers are deep-cloned on set and get so caller mutations never poison later hits', async () => {
  await withMock((rec) => ({
    status: 200,
    body: { model: 'clef-2', answers: answersFor(rec.body.questions) },
  }), async (mock) => {
    const opts = {
      state: 'clone isolation state',
      questions: [nq('q1'), cq('q2', { a: 'Alpha', b: 'Beta' })],
      provider: 'ollama',
      model: 'clef-2:cloud',
      baseUrl: mock.url,
    };
    const first = await decide(opts);
    assert.equal(mock.requests.length, 1);
    assert.equal(first.answers.q2.probabilities.a, 1);
    first.answers.q2.probabilities.a = 0.42;
    first.answers.q1.noul = 0.99;

    const second = await decide(opts);
    assert.equal(mock.requests.length, 1);
    assert.equal(second.cached, true);
    assert.equal(second.answers.q2.probabilities.a, 1);
    assert.equal(second.answers.q1.noul, 0.4);

    second.answers.q2.probabilities.a = 0.13;
    second.answers.q2.extra = 7;
    const third = await decide(opts);
    assert.equal(mock.requests.length, 1);
    assert.equal(third.answers.q2.probabilities.a, 1);
    assert.equal('extra' in third.answers.q2, false);
    assert.equal(third.answers.q1.noul, 0.4);
  });

  const nested = {
    ok: true,
    backend: 'ollama',
    model: 'clef-2',
    answers: { q2: { type: 'choice', choice: 'a', probabilities: { a: 0.8, b: 0.2 }, confidence: 0.8 } },
    latencyMs: 1,
    inputTokens: 1,
    fallbackUsed: false,
    cached: false,
  };
  const cache = new DecisionCache({ ttlMs: 1000 });
  cache.set('nested', nested);
  nested.answers.q2.probabilities.a = 0.01;
  const got = cache.get('nested');
  assert.equal(got.answers.q2.probabilities.a, 0.8);
  got.answers.q2.probabilities.a = 0.33;
  const again = cache.get('nested');
  assert.equal(again.answers.q2.probabilities.a, 0.8);
  assert.notEqual(again, got);
  assert.notEqual(again.answers.q2, got.answers.q2);

  await withMock((rec) => ({
    status: 200,
    body: { model: 'clef-2', answers: answersFor(rec.body.questions) },
  }), async (mock) => {
    const opts = { provider: 'ollama', model: 'clef-2:cloud', baseUrl: mock.url };
    const p1 = await planEffortConfig('plan clone isolation input', opts);
    assert.equal(mock.requests.length, 1);
    assert.equal(p1.answers.task_kind.probabilities.factual_qa, 1);
    assert.equal(p1.answers.difficulty.score, 1);
    p1.answers.task_kind.probabilities.factual_qa = 0;
    p1.answers.difficulty.score = 4;
    const p2 = await planEffortConfig('plan clone isolation input', opts);
    assert.equal(mock.requests.length, 1);
    assert.equal(p2.cached, true);
    assert.equal(p2.answers.task_kind.probabilities.factual_qa, 1);
    assert.equal(p2.answers.difficulty.score, 1);
  });
});

await test('DecisionCache: TTL expiry via constructor and env, LRU cap and clear', async () => {
  const sample = {
    ok: true,
    backend: 'ollama',
    model: 'clef-2',
    answers: { q1: { type: 'noul', noul: 0.5 } },
    latencyMs: 1,
    inputTokens: 1,
    fallbackUsed: false,
    cached: false,
  };
  assert.equal(new DecisionCache().ttlMs, 300000);

  const byCtor = new DecisionCache({ ttlMs: 40 });
  assert.equal(byCtor.ttlMs, 40);
  byCtor.set('k', sample);
  assert.equal(byCtor.size, 1);
  const got = byCtor.get('k');
  assert.ok(got);
  assert.deepEqual(got.answers, sample.answers);
  assert.notEqual(got, sample);
  await sleep(70);
  assert.equal(byCtor.get('k'), null);
  assert.equal(byCtor.size, 0);

  process.env.DEEPTHINK_DECISION_CACHE_TTL_MS = '30';
  try {
    const byEnv = new DecisionCache();
    assert.equal(byEnv.ttlMs, 30);
    byEnv.set('e', sample);
    assert.ok(byEnv.get('e'));
    await sleep(60);
    assert.equal(byEnv.get('e'), null);
  } finally {
    delete process.env.DEEPTHINK_DECISION_CACHE_TTL_MS;
  }

  const zero = new DecisionCache({ ttlMs: 0 });
  zero.set('z', sample);
  assert.equal(zero.size, 0);

  const capped = new DecisionCache({ ttlMs: 1000, maxEntries: 2 });
  capped.set('a', sample);
  capped.set('b', sample);
  assert.equal(capped.size, 2);
  capped.set('c', sample);
  assert.equal(capped.size, 2);
  assert.equal(capped.get('a'), null);
  assert.ok(capped.get('b'));
  assert.ok(capped.get('c'));
  capped.clear();
  assert.equal(capped.size, 0);
  assert.equal(capped.get('b'), null);
});

await test('invalid choice probabilities fall back to heuristic instead of claiming success', async () => {
  await withMock((rec) => {
    if (rec.body.state === 'invalid prob state') {
      return {
        status: 200,
        body: {
          model: 'clef-2',
          answers: {
            q1: { type: 'noul', noul: 0.4 },
            q2: { type: 'choice', choice: 'a', probabilities: { a: null, b: 'x' } },
          },
        },
      };
    }
    return { status: 200, body: { model: 'clef-2', answers: answersFor(rec.body.questions) } };
  }, async (mock) => {
    const base = {
      questions: [nq('q1'), cq('q2', { a: 'Alpha', b: 'Beta' })],
      provider: 'ollama',
      model: 'clef-2:cloud',
      baseUrl: mock.url,
      bypassCache: true,
      maxRetries: 3,
    };
    const bad = await decide({ ...base, state: 'invalid prob state' });
    assert.equal(mock.requests.length, 1);
    assert.equal(bad.ok, true);
    assert.equal(bad.backend, 'heuristic');
    assert.equal(bad.fallbackUsed, true);
    assert.ok(bad.error.includes('incomplete or invalid answers'));
    assert.equal(bad.answers.q2.type, 'choice');
    assert.equal(bad.answers.q2.choice, 'a');
    assert.equal(bad.answers.q2.probabilities.a, 0.5);
    assert.equal(bad.answers.q2.probabilities.b, 0.5);
    assert.equal(bad.answers.q2.confidence, 0);
  });
});

await test('timeout falls back to heuristic with complete answers', async () => {
  await withMock(() => new Promise((resolve) => {
    const t = setTimeout(() => resolve({ status: 200, body: { model: 'clef-2', answers: {} } }), 300);
    t.unref?.();
  }), async (mock) => {
    const questions = [nq('q1', 'Is the system healthy?'), cq('q2', { a: 'Alpha', b: 'Beta', c: 'Gamma' }), sq('q3', ['low', 'mid', 'high'])];
    const result = await decide({
      state: 'timeout state',
      questions,
      provider: 'ollama',
      model: 'clef-2:cloud',
      baseUrl: mock.url,
      timeoutMs: 50,
      maxRetries: 0,
      bypassCache: true,
    });
    assert.equal(mock.requests.length, 1);
    assert.equal(result.ok, true);
    assert.equal(result.backend, 'heuristic');
    assert.equal(result.model, 'heuristic');
    assert.equal(result.fallbackUsed, true);
    assert.equal(result.cached, false);
    assert.equal(result.inputTokens, null);
    assert.ok(result.error.includes('timeout'));
    assert.deepEqual(Object.keys(result.answers).sort(), ['q1', 'q2', 'q3']);
    assert.deepEqual(result.answers.q1, { type: 'noul', noul: 0.7 });
    assert.equal(result.answers.q2.type, 'choice');
    assert.equal(result.answers.q2.choice, 'a');
    assert.equal(result.answers.q2.confidence, 0);
    approx(result.answers.q2.probabilities.a, 1 / 3, 1e-12, 'choice uniform');
    assert.equal(result.answers.q3.type, 'score');
    assert.equal(result.answers.q3.score, 1);
    assert.deepEqual(result.answers.q3.legend, { 0: 'low', 1: 'mid', 2: 'high' });
    assert.equal(result.answers.q3.confidence, 0);
  });
});

await test('retries: 400, 404 and invalid JSON are never retried', async () => {
  await withMock((rec) => {
    const state = rec.body && rec.body.state;
    if (state === 'retry-400') return { status: 400, body: { error: 'bad request: question "q1" invalid' } };
    if (state === 'retry-404') return { status: 404, body: { error: "model 'clef-2' not found" } };
    if (state === 'retry-badjson') return { status: 200, body: '{not valid json', contentType: 'text/plain' };
    return { status: 200, body: { model: 'clef-2', answers: answersFor(rec.body.questions) } };
  }, async (mock) => {
    const base = {
      questions: [nq('q1')],
      provider: 'ollama',
      model: 'clef-2:cloud',
      maxRetries: 3,
      bypassCache: true,
    };
    const r400 = await decide({ ...base, state: 'retry-400', baseUrl: mock.url });
    const r404 = await decide({ ...base, state: 'retry-404', baseUrl: mock.url });
    const rBad = await decide({ ...base, state: 'retry-badjson', baseUrl: mock.url });
    const count = (state) => mock.requests.filter((r) => r.body && r.body.state === state).length;
    assert.equal(count('retry-400'), 1);
    assert.equal(count('retry-404'), 1);
    assert.equal(count('retry-badjson'), 1);
    assert.equal(mock.requests.length, 3);
    assert.equal(r400.ok, true);
    assert.equal(r400.backend, 'heuristic');
    assert.equal(r400.fallbackUsed, true);
    assert.ok(r400.error.includes('HTTP 400'));
    assert.ok(r400.error.includes('bad request'));
    assert.equal(r404.ok, true);
    assert.equal(r404.backend, 'heuristic');
    assert.ok(r404.error.includes('HTTP 404'));
    assert.ok(r404.error.includes('not found'));
    assert.equal(rBad.ok, true);
    assert.equal(rBad.backend, 'heuristic');
    assert.ok(rBad.error.includes('malformed response'));
  });
});

await test('retries: 5xx retried up to maxRetries and a recovered attempt succeeds', async () => {
  let flakyHits = 0;
  await withMock((rec) => {
    const state = rec.body && rec.body.state;
    if (state === 'always-500' || state === 'always-500-default' || state === 'always-500-zero') {
      return { status: 500, body: { error: 'boom' } };
    }
    if (state === 'flaky-500') {
      flakyHits++;
      if (flakyHits === 1) return { status: 503, body: { error: 'try later' } };
      return { status: 200, body: { model: 'clef-2', answers: answersFor(rec.body.questions) } };
    }
    return { status: 200, body: { model: 'clef-2', answers: answersFor(rec.body.questions) } };
  }, async (mock) => {
    const base = { questions: [nq('q1')], provider: 'ollama', model: 'clef-2:cloud', baseUrl: mock.url, bypassCache: true };
    const count = (state) => mock.requests.filter((r) => r.body && r.body.state === state).length;

    const always = await decide({ ...base, state: 'always-500', maxRetries: 2 });
    assert.equal(count('always-500'), 3);
    assert.equal(always.ok, true);
    assert.equal(always.backend, 'heuristic');
    assert.equal(always.fallbackUsed, true);
    assert.ok(always.error.includes('HTTP 500'));
    assert.ok(always.error.includes('boom'));

    const dflt = await decide({ ...base, state: 'always-500-default' });
    assert.equal(count('always-500-default'), 2);
    assert.equal(dflt.backend, 'heuristic');

    const zero = await decide({ ...base, state: 'always-500-zero', maxRetries: 0 });
    assert.equal(count('always-500-zero'), 1);
    assert.equal(zero.backend, 'heuristic');

    const flaky = await decide({ ...base, state: 'flaky-500', maxRetries: 1 });
    assert.equal(count('flaky-500'), 2);
    assert.equal(flaky.ok, true);
    assert.equal(flaky.backend, 'ollama');
    assert.equal(flaky.fallbackUsed, false);
    assert.equal(flaky.answers.q1.type, 'noul');
  });
});

await test('maxRetries forwards from gate options to decide for every gate call', async () => {
  const captured = [];
  const spy = async (args) => {
    captured.push(args);
    return craftedResult({});
  };
  await planEffortConfig('retry forward plan', { maxRetries: 0, _decide: spy });
  await planEffortConfig('retry forward plan two', { maxRetries: 2, _decide: spy });
  await assessToolRisk({ tool: 'read_file', params: { path: 'a' } }, { maxRetries: 0, _decide: spy });
  await triageCandidate({ problem: 'p', candidate: 'c' }, { maxRetries: 0, _decide: spy });
  await assessResearchInput({ query: 'q', snippet: 's' }, { maxRetries: 0, _decide: spy });
  await selectProbeDomains('probe problem', { maxRetries: 0, _decide: spy });
  await classifyComplexityDecision('build something', { maxRetries: 0, _decide: spy });
  assert.equal(captured.length, 7);
  assert.equal(captured[0].maxRetries, 0);
  assert.equal(captured[1].maxRetries, 2);
  for (const args of captured.slice(2)) assert.equal(args.maxRetries, 0);

  await withMock(() => new Promise((resolve) => {
    const t = setTimeout(() => resolve({ status: 200, body: { model: 'clef-2', answers: {} } }), 300);
    t.unref?.();
  }), async (mock) => {
    const base = { provider: 'ollama', model: 'clef-2:cloud', baseUrl: mock.url, timeoutMs: 40, bypassCache: true };
    const zero = await assessToolRisk({ tool: 'read_file', params: { path: 'x' } }, { ...base, maxRetries: 0 });
    assert.equal(mock.requests.length, 1);
    assert.equal(zero.fallbackUsed, true);

    const one = await triageCandidate({ problem: 'p', candidate: 'c' }, { ...base, maxRetries: 1 });
    assert.equal(mock.requests.length, 3);
    assert.equal(one.fallbackUsed, true);
  });
});

await test('payload over max bytes is rejected before any fetch', async () => {
  await withMock((rec) => ({
    status: 200,
    body: { model: 'clef-2', answers: answersFor(rec.body.questions) },
  }), async (mock) => {
    const huge = 'x'.repeat(70000);
    const big = await decide({
      state: huge,
      questions: [nq('q1')],
      provider: 'ollama',
      model: 'clef-2:cloud',
      baseUrl: mock.url,
      bypassCache: true,
    });
    assert.equal(mock.requests.length, 0);
    assert.equal(big.ok, true);
    assert.equal(big.backend, 'heuristic');
    assert.equal(big.fallbackUsed, true);
    assert.ok(big.error.includes('payload_too_large'));
    assert.ok(big.error.includes('65536'));
    assert.equal(big.answers.q1.type, 'noul');

    const smallCap = await decide({
      state: 'small state',
      questions: [nq('q1')],
      provider: 'ollama',
      model: 'clef-2:cloud',
      baseUrl: mock.url,
      maxPayloadBytes: 100,
      bypassCache: true,
    });
    assert.equal(mock.requests.length, 0);
    assert.equal(smallCap.backend, 'heuristic');
    assert.ok(smallCap.error.includes('payload_too_large'));
    assert.ok(smallCap.error.includes('100'));
  });
});

await test('calibration: brierScore exact values, calibrationSummary and decide record append', async () => {
  assert.equal(brierScore([{ p: 1, y: 1 }, { p: 0.5, y: 1 }, { p: 0.75, y: 0 }, { p: 0.25, y: 1 }]), 0.34375);
  assert.equal(brierScore([]), 0);
  assert.equal(brierScore(null), 0);
  assert.equal(brierScore([{ p: NaN, y: 1 }, { p: 0.5, y: 1 }]), 0.25);

  const summary = calibrationSummary([
    { confidence: 0.25, predictedProb: 0.75, actualOutcome: 1 },
    { confidence: 0.5, predictedProb: 0.25, actualOutcome: 0 },
    { confidence: 0.75, predictedProb: 0.5, actualOutcome: null },
  ]);
  assert.deepEqual(summary, { n: 3, meanBrier: 0.0625, meanConfidence: 0.5, outcomesFilled: 2 });
  assert.deepEqual(calibrationSummary([]), { n: 0, meanBrier: null, meanConfidence: null, outcomesFilled: 0 });

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deepthink-decision-'));
  const calPath = path.join(dir, 'calibration.jsonl');
  try {
    const seen = [];
    await withMock((rec) => ({
      status: 200,
      body: {
        model: 'clef-2',
        answers: {
          q1: { type: 'noul', noul: 0.9 },
          q2: { type: 'choice', choice: 'b', probabilities: { a: 0.25, b: 0.75 }, confidence: 0.55 },
          q3: { type: 'score', score: 1, confidence: 0.5 },
        },
        usage: { input_tokens: 15, output_tokens: 0 },
      },
    }), async (mock) => {
      const result = await decide({
        state: 'calibration state',
        questions: [nq('q1'), cq('q2', { a: 'Alpha', b: 'Beta' }), sq('q3')],
        provider: 'ollama',
        model: 'clef-2:cloud',
        baseUrl: mock.url,
        bypassCache: true,
        calibrationPath: calPath,
        onCalibration: (rec) => seen.push(rec),
      });
      assert.equal(result.ok, true);
    });
    assert.equal(seen.length, 1);
    const rec = seen[0];
    assert.equal(typeof rec.ts, 'number');
    assert.equal(rec.backend, 'ollama');
    assert.equal(rec.model, 'clef-2');
    assert.equal(typeof rec.latencyMs, 'number');
    assert.equal(rec.predictedProb, 0.75);
    approx(rec.confidence, 0.65, 1e-12, 'calibration confidence');
    assert.equal(typeof rec.chosenConfig, 'string');
    assert.equal(rec.actualOutcome, null);
    const lines = readCalibration(calPath);
    assert.equal(lines.length, 1);
    assert.deepEqual(lines[0], rec);
    assert.deepEqual(readCalibration(path.join(dir, 'missing.jsonl')), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

await test('trace: TraceStore receives a decision phase event on success and error', async () => {
  await withMock((rec) => {
    if (rec.body && rec.body.state === 'trace error state') {
      return { status: 500, body: { error: 'trace boom' } };
    }
    return {
      status: 200,
      body: { model: 'clef-2', answers: answersFor(rec.body.questions), usage: { input_tokens: 123, output_tokens: 0 } },
    };
  }, async (mock) => {
    const trace = new TraceStore('flat');
    const result = await decide({
      state: 'trace state',
      questions: [nq('q1'), cq('q2')],
      provider: 'ollama',
      model: 'clef-2:cloud',
      baseUrl: mock.url,
      bypassCache: true,
      trace,
    });
    assert.equal(result.ok, true);
    assert.equal(trace.events.length, 1);
    const ev = trace.events[0];
    assert.equal(ev.phase, 'decision');
    assert.equal(ev.model, 'clef-2:cloud');
    assert.equal(ev.status, 'ok');
    assert.equal(ev.error, null);
    assert.equal(ev.promptTokens, 123);
    assert.equal(ev.responseTokens, 0);
    assert.equal(ev.concurrency, 1);
    assert.ok(ev.prompt.length <= 2000);
    assert.ok(ev.prompt.includes('"provider":"ollama"'));
    assert.ok(ev.prompt.includes('clef-2:cloud'));
    assert.ok(ev.prompt.includes('trace state'));
    assert.ok(ev.response.includes('q1'));
    assert.ok(ev.latencyMs >= 0);

    const errTrace = new TraceStore('flat');
    const failed = await decide({
      state: 'trace error state',
      questions: [nq('q1')],
      provider: 'ollama',
      model: 'clef-2:cloud',
      baseUrl: mock.url,
      maxRetries: 0,
      bypassCache: true,
      trace: errTrace,
    });
    assert.equal(failed.backend, 'heuristic');
    assert.equal(errTrace.events.length, 1);
    const errEv = errTrace.events[0];
    assert.equal(errEv.phase, 'decision');
    assert.equal(errEv.status, 'error');
    assert.ok(errEv.error.includes('HTTP 500'));
    assert.equal(errEv.response, '');
    assert.equal(errEv.responseTokens, 0);
  });
});

await test('decide never rejects on garbage inputs, bad responses or aborted signals', async () => {
  const emptyState = await decide({ state: '', questions: [nq('q1')] });
  assert.equal(emptyState.ok, true);
  assert.equal(emptyState.backend, 'heuristic');
  assert.equal(emptyState.fallbackUsed, true);
  assert.ok(emptyState.error.includes('state must be'));
  assert.equal(emptyState.answers.q1.type, 'noul');

  const noQuestions = await decide({ state: 'garbage state one', questions: [] });
  assert.equal(noQuestions.ok, false);
  assert.equal(noQuestions.backend, 'heuristic');
  assert.ok(noQuestions.error.includes('no questions'));

  const badShape = await decide({ state: 'garbage state two', questions: 'nope' });
  assert.equal(badShape.ok, false);
  assert.ok(badShape.error.includes('invalid questions'));

  const badChoice = await decide({ state: 'garbage state three', questions: [{ id: 'q1', type: 'choice', instructions: 'pick', criteria: { only: 'one' } }] });
  assert.equal(badChoice.ok, true);
  assert.equal(badChoice.backend, 'heuristic');
  assert.equal(badChoice.fallbackUsed, true);
  assert.ok(badChoice.error.includes('2-255'));
  assert.equal(badChoice.answers.q1.type, 'choice');

  const badType = await decide({ state: 'garbage state four', questions: [{ id: 'q1', type: 'bogus', instructions: 'x' }] });
  assert.equal(badType.ok, false);
  assert.ok(badType.error.includes('type must be'));

  const nullOpts = await decide(null);
  assert.equal(nullOpts.ok, false);
  assert.equal(nullOpts.backend, 'heuristic');
  assert.ok(nullOpts.error.includes('options object required'));

  const undefOpts = await decide(undefined);
  assert.equal(undefOpts.ok, false);
  assert.ok(undefOpts.error.includes('options object required'));

  const unknownProvider = await decide({ state: 'garbage state five', questions: [nq('q1')], provider: 'nope' });
  assert.equal(unknownProvider.ok, true);
  assert.equal(unknownProvider.backend, 'heuristic');
  assert.ok(unknownProvider.error.includes('unknown decision provider'));

  await withMock((rec) => {
    const state = rec.body && rec.body.state;
    if (state === 'garbage bad json') return { status: 200, body: '{nope', contentType: 'text/plain' };
    if (state === 'garbage plain body') return { status: 200, body: 'just some plain text', contentType: 'text/plain' };
    if (state === 'garbage 400 text') return { status: 400, body: 'plain bad request body', contentType: 'text/plain' };
    if (state === 'garbage no answers') return { status: 200, body: { model: 'clef-2' } };
    if (state === 'garbage incomplete') {
      return { status: 200, body: { model: 'clef-2', answers: { q1: { type: 'noul', noul: 0.5 } } } };
    }
    return { status: 200, body: { model: 'clef-2', answers: answersFor(rec.body.questions) } };
  }, async (mock) => {
    const base = { state: 'x', provider: 'ollama', model: 'clef-2:cloud', baseUrl: mock.url, bypassCache: true };
    const badJson = await decide({ ...base, state: 'garbage bad json', questions: [nq('q1')] });
    assert.equal(badJson.ok, true);
    assert.equal(badJson.backend, 'heuristic');
    assert.equal(badJson.fallbackUsed, true);
    assert.ok(badJson.error.includes('malformed response'));

    const plainBody = await decide({ ...base, state: 'garbage plain body', questions: [nq('q1')] });
    assert.equal(plainBody.ok, true);
    assert.equal(plainBody.backend, 'heuristic');
    assert.ok(plainBody.error.includes('malformed response'));

    const text400 = await decide({ ...base, state: 'garbage 400 text', questions: [nq('q1')] });
    assert.equal(text400.ok, true);
    assert.equal(text400.backend, 'heuristic');
    assert.ok(text400.error.includes('HTTP 400'));
    assert.ok(text400.error.includes('plain bad request body'));

    const noAnswers = await decide({ ...base, state: 'garbage no answers', questions: [nq('q1')] });
    assert.equal(noAnswers.ok, true);
    assert.equal(noAnswers.backend, 'heuristic');
    assert.ok(noAnswers.error.includes('missing answers'));

    const incomplete = await decide({ ...base, state: 'garbage incomplete', questions: [nq('q1'), nq('q2')] });
    assert.equal(incomplete.ok, true);
    assert.equal(incomplete.backend, 'heuristic');
    assert.equal(incomplete.fallbackUsed, true);
    assert.ok(incomplete.error.includes('incomplete or invalid answers'));

    const ac = new AbortController();
    ac.abort();
    const before = mock.requests.length;
    const aborted = await decide({ ...base, state: 'garbage aborted', questions: [nq('q1')], signal: ac.signal });
    assert.equal(mock.requests.length, before);
    assert.equal(aborted.ok, true);
    assert.equal(aborted.backend, 'heuristic');
    assert.equal(aborted.fallbackUsed, true);
    assert.ok(aborted.error.includes('aborted'));
  });
});

await test('decide writes nothing to stdout or stderr', async () => {
  await withMock((rec) => ({
    status: 200,
    body: { model: 'clef-2', answers: answersFor(rec.body.questions) },
  }), async (mock) => {
    let captured = '';
    const origOut = process.stdout.write;
    const origErr = process.stderr.write;
    process.stdout.write = (chunk) => { captured += String(chunk); return true; };
    process.stderr.write = (chunk) => { captured += String(chunk); return true; };
    let result;
    try {
      result = await decide({
        state: 'silence state',
        questions: [nq('q1')],
        provider: 'ollama',
        model: 'clef-2:cloud',
        baseUrl: mock.url,
        bypassCache: true,
      });
    } finally {
      process.stdout.write = origOut;
      process.stderr.write = origErr;
    }
    assert.equal(result.ok, true);
    assert.equal(captured, '');
  });
});

if (process.env.DEEPTHINK_LIVE_DECISION === '1') {
  await test('live smoke: clef-2:cloud answers against 127.0.0.1:11434', async () => {
    const result = await decide({
      state: 'Is 2+2=4?',
      questions: [
        nq('q_noul', 'Is 2+2=4?'),
        cq('q_choice', { yes: 'Yes', no: 'No' }),
        sq('q_score', ['wrong', 'unsure', 'correct']),
      ],
      provider: 'ollama',
      model: 'clef-2:cloud',
      baseUrl: 'http://127.0.0.1:11434',
      timeoutMs: 15000,
      bypassCache: true,
    });
    assert.equal(result.ok, true, `live ok failed: ${result.error}`);
    assert.equal(result.backend, 'ollama');
    assert.equal(result.model, 'clef-2');
    assert.equal(result.fallbackUsed, false, `live fell back: ${result.error}`);
    for (const id of ['q_noul', 'q_choice', 'q_score']) {
      assert.ok(result.answers[id], `missing live answer ${id}`);
    }
    assert.equal(result.answers.q_noul.type, 'noul');
    assert.equal(result.answers.q_choice.type, 'choice');
    assert.equal(result.answers.q_score.type, 'score');
  });
} else {
  console.log('  SKIP live smoke (set DEEPTHINK_LIVE_DECISION=1 to run against 127.0.0.1:11434)');
}

console.log(`\ndecision: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
