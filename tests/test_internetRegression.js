// tests/test_internetRegression.js — internet search/cache and proxy fixes for the PROV audit findings.
'use strict';

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'dist');
const distUrl = (rel) => pathToFileURL(path.join(DIST, rel)).href;
const srcUrl = (rel) => pathToFileURL(path.join(ROOT, rel)).href;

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

// self-signed localhost cert (SAN DNS:localhost, IP:127.0.0.1) for the TLS check
const TLS_KEY = `-----BEGIN PRIVATE KEY-----
MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQDSv4Fa1/ZmP7rB
JNTvd8wcdgZMieqZoyIugAeMs/ejiwfUbiq/Xrxj2yNDP5n2TJuPKs5ujTHm9RO4
Wubibyym3OYONx0BH0RafJx59Z+9iDx+lb+qs5eiscnt5oLurF6KB9yyQ3g32DJo
akFo9eOIgicky+edfsTazDuDmGeJxCdUvw4UDge2xoI4BlDj1KEiaGizvnBi6IC1
94ENWhEeEvvrvp0CvFdmnY/Tf6hMZAY4W+aVSN1Fb0yx2ZjlnnnWDFKNjRHGjj59
c1dll/Iv6MLE4eU4HT6HhojwYW4RfTRCFUMOFWiYBEi3l1QM5+vihZsu1CsYVpG6
JI7r4yrpAgMBAAECggEAAKZ/JXLfq4qcTq7IqnGF83uIwvE1BGLcvuR9wXkntT0/
WbA6WQtXjP5W4kT+umQboco5x10Pr50HgczkBARgUKaDXj1czU1VpmrWh8jShKD4
QNLA++ugduvSCfYpZseo5gemrnUnWJLF+w0C5SpHGLuAF+y6KwICZQN21o3gmev7
25Z1MbeYV0GKitUKMZzgQ/6Mtg0n8I+le7dF/BtLgtXhaTOZPjv9LSMc46Dxn80d
Br+eNkhGf4Oe4y98tgkm7iyJVwVLuWgwdjPkMfCL7WJaYGZFF1/rv65co8LFnnq7
huhrCKBCH8qLdBJnCocYIF5XCcaNDCxG7mDXnPLUwQKBgQD+KiUC4b3oeF3dD8WY
vGwFSCfPoAoB02z2/JD29e5PisfeZbAeJ15DDUnabgyu1E96vITKUjfyApBkiPz8
aWJPvvVCErfiQH+wG/g/5wuM+OwTjLMcJk0vmOlK/Qc/ZHBm5TyLrh7sdtmq0cT2
zA9b+ZJktQi581jr6abNcFp1YQKBgQDURRmHVgVeZ2D9SbEFzhWJ+sNYFDB814Wb
nn6muRWJFXzNC0QLQFWmEXINsZson/emjlPWdHJYEQoROcq0gXiluNU6LXMYe7lI
lZAbMGX1SFpWS+7gTZq9elc4GW/aL0ty/+H3jm0mT8ko+9amwXc4TZ7XZb8CG2c0
9xE6T56aiQKBgQCexts6MqW9jTwt9kVdhhABOLNOHE9EFr1SijNRZA9M94imoWXl
YHidcLa7UtZvfUhth0l5TuWONRXZCE7qrDbzVHrInQLsv5hE/yQVX5OyrGpmSBY4
NqEvY9oRs4IMkwU48mnhZJQC6rhN4x+lgZLyxTUz3ngmGiRptBw06MRJ4QKBgCSJ
1HAgVYI/h0lyMt+N7tU2bgOuTf5fVudHrANk3pkfMsFUzBynsVaJsDk9NjkS+B0a
aMIEf147aKE4cnUJyEu2ejWudx5ixa0B2bFkblh/YNVz8qV3lkhBU9wbPM6wz2r3
Mt1bDdzHZRgB6ZwAt1XgvpPTNsLVFrneQX/pDqMJAoGBAIFYMZikS7O18ocI1nv+
OjibT8v4qI6XcA72ntWILgn62NW5j77S4vll7oOrId/4tjq+JLNnfTdLG+o4yI3k
VZlUBGsVHF2NDxWYrm+r77NSxlb9/RjMSpeRZk43dZwJycLHPOJtLFs13R2z3NFU
nFObIkAC8GgXmC72r4PggQ+t
-----END PRIVATE KEY-----`;
const TLS_CERT = `-----BEGIN CERTIFICATE-----
MIIDAzCCAeugAwIBAgIUVjTixhQlFEjdj8MNpyyFWdMJ9V8wDQYJKoZIhvcNAQEL
BQAwFDESMBAGA1UEAwwJbG9jYWxob3N0MCAXDTI2MTIyOTEwNTcwN1oYDzIxMjYx
MjA1MTA1NzA3WjAUMRIwEAYDVQQDDAlsb2NhbGhvc3QwggEiMA0GCSqGSIb3DQEB
AQUAA4IBDwAwggEKAoIBAQDSv4Fa1/ZmP7rBJNTvd8wcdgZMieqZoyIugAeMs/ej
iwfUbiq/Xrxj2yNDP5n2TJuPKs5ujTHm9RO4Wubibyym3OYONx0BH0RafJx59Z+9
iDx+lb+qs5eiscnt5oLurF6KB9yyQ3g32DJoakFo9eOIgicky+edfsTazDuDmGeJ
xCdUvw4UDge2xoI4BlDj1KEiaGizvnBi6IC194ENWhEeEvvrvp0CvFdmnY/Tf6hM
ZAY4W+aVSN1Fb0yx2ZjlnnnWDFKNjRHGjj59c1dll/Iv6MLE4eU4HT6HhojwYW4R
fTRCFUMOFWiYBEi3l1QM5+vihZsu1CsYVpG6JI7r4yrpAgMBAAGjSzBJMBoGA1Ud
EQQTMBGCCWxvY2FsaG9zdIcEfwAAATAMBgNVHRMEBTADAQH/MB0GA1UdDgQWBBQU
HiiKzcN/YuPeyLXo/I/PNyaZyjANBgkqhkiG9w0BAQsFAAOCAQEAB6/HTuhQeYEV
/0sSR6NNsLoZ0DweSRMcU5zcGFDvyZK9qAc7G8K5/z+iNFPFaPOL33ErXvznWsH7
8gLO65Hyh+YoLuxLz+h1YxfovPxgO786U+i0aA7XhhX7xyQSvmlzNR81WZIqz87d
KtmIHpJhq6KLrg/+CJQj7MGPRdFvx7IKKJV+CRtz8REUxTj14Z7ntCZQKOa4cN+3
kEK/N19sAmuOGrox9kyuMMhictb4Liop6cUxbg+TrshYWM+gw0tT9Pt1bowwq3r+
s2Ragas/o8MwWwdV14pKsIRcRjwzvbMl1QBWnfk11VZU5sd48fFlF7Wvz0sVexH6
23yjrjw1vw==
-----END CERTIFICATE-----`;

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-prov-reg-'));
let childSeq = 0;
function runChild(script, extraEnv = {}, opts = {}) {
  const file = path.join(TMP, `child-${++childSeq}.mjs`);
  fs.writeFileSync(file, script);
  const timeoutMs = opts.timeoutMs || 20_000;
  return new Promise((resolve) => {
    const proc = spawn(process.execPath, [file], {
      env: { ...process.env, DT_DIST: pathToFileURL(DIST).href, ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; try { proc.kill(); } catch { /* already gone */ } }, timeoutMs);
    proc.stdout.on('data', (d) => { stdout += d; });
    proc.stderr.on('data', (d) => { stderr += d; });
    proc.on('close', (code, signal) => { clearTimeout(timer); resolve({ code, signal, stdout, stderr, timedOut }); });
    proc.on('error', (err) => { clearTimeout(timer); resolve({ code: -1, stdout, stderr: stderr + String(err), timedOut }); });
  });
}
function assertChild(label, r) {
  assert.equal(r.timedOut, false, `${label} timed out\n${r.stderr.slice(-800)}`);
  assert.equal(r.code, 0, `${label} child exit ${r.code}\nstdout: ${r.stdout.slice(-800)}\nstderr: ${r.stderr.slice(-1200)}`);
}

const listen = (srv) => new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve(srv.address().port)));
const closeServer = (srv) => new Promise((resolve) => { try { srv.closeAllConnections?.(); } catch { /* none */ } srv.close(() => resolve()); });

const cleanups = [];
async function runCleanups() {
  for (const fn of cleanups.reverse()) {
    try { await fn(); } catch { /* best effort */ }
  }
}

let proxyMod = null;
let proxyApp = null;
let effortMod = null;
let effortApp = null;
let upServer = null;
let captureDir = null;

try {
  console.log('test_internetRegression');

  const axiosMod = (await import('axios')).default;
  const ORIGINAL_GLOBAL_ADAPTER = axiosMod.defaults.adapter;
  const { default: axiosClient } = await import(distUrl('internet/axios.js'));

  // heavy module imports overlap the child-process runs below
  const iwiPromise = import(distUrl('internet/interactWithInternet.js'));
  const citationPromise = import(distUrl('internet/extractCitation.js'));

  captureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-prov-capture-'));
  const captureFile = path.join(captureDir, 'capture.log');
  const upstream = { calls: [], mode: 'normal', stalls: new Set(), aborted: 0 };
  upServer = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      let body = {};
      try { body = JSON.parse(raw); } catch { /* non-json */ }
      upstream.calls.push({ url: req.url, method: req.method, body, raw });
      const sendJson = (obj, code = 200) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
      if (req.url === '/api/show') return sendJson({ capabilities: ['thinking', 'completion'] });
      if (req.url === '/api/tags') return sendJson({ models: [{ name: 'mock-model' }] });
      if (req.url === '/api/chat') {
        if (upstream.mode === 'stall') {
          upstream.stalls.add(res);
          const gone = () => { if (!res.writableEnded) upstream.aborted++; upstream.stalls.delete(res); };
          req.on('aborted', gone);
          res.on('close', gone);
          return;
        }
        if (upstream.mode === 'streamFail' && body.stream) return sendJson({ error: 'stream broke upstream' }, 500);
        if (body.stream) {
          res.writeHead(200, { 'content-type': 'application/x-ndjson' });
          if (upstream.mode === 'think') res.write(JSON.stringify({ model: body.model, message: { role: 'assistant', content: '', thinking: 'THINK_PART' }, done: false }) + '\n');
          res.write(JSON.stringify({ model: body.model, message: { role: 'assistant', content: 'FINAL_OK' }, done: false }) + '\n');
          res.end(JSON.stringify({ model: body.model, message: { role: 'assistant', content: '' }, done: true, prompt_eval_count: 3, eval_count: 2, total_duration: 1000000 }) + '\n');
          return;
        }
        return sendJson({ model: body.model || 'mock-model', message: { role: 'assistant', content: 'FINAL_OK', thinking: upstream.mode === 'think' ? 'THINK_PART' : '' }, done: true, prompt_eval_count: 3, eval_count: 2, total_duration: 1000000 });
      }
      if (req.url === '/slow-passthrough') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.write('start');
        const t = setTimeout(() => { try { res.end('late-end'); } catch { /* closed */ } }, 900);
        res.on('close', () => clearTimeout(t));
        return;
      }
      sendJson({ passthrough: true, url: req.url, method: req.method });
    });
  });
  const upPort = await listen(upServer);
  const upBase = `http://127.0.0.1:${upPort}`;
  cleanups.push(async () => {
    for (const res of upstream.stalls) { try { res.destroy(); } catch { /* gone */ } }
    upstream.stalls.clear();
    await closeServer(upServer);
  });

  process.env.OLLAMA_HOST = upBase;
  process.env.DEEPTHINK_PROXY_NO_LISTEN = '1';
  process.env.HTTP_TIMEOUT_MS = '250';
  process.env.DEEPTHINK_MODEL = 'mock-model';
  process.env.DEEPTHINK_CAPTURE = captureFile;
  delete process.env.DEEPTHINK_CAPTURE_RING;
  delete process.env.DEEPTHINK_CAPTURE_KEY;

  const effortPromise = import(srcUrl('src/effortProxy.js'));
  const proxyPromise = import(srcUrl('src/proxy.js'));

  // child-process tests spawn side by side — each child pays its own module import
  const pendingChildren = [];
  const defer = (label, fn) => { pendingChildren.push(test(label, fn)); };

  // ---------- PROV-03: impit native missing must not crash import ----------

  defer('PROV-03 missing impit binary never crashes import and request falls back cleanly', async () => {
    const script = `
import http from 'node:http';
import { registerHooks } from 'node:module';
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'impit') {
      return { url: 'data:text/javascript,' + encodeURIComponent('throw new Error("impit unavailable for test")'), shortCircuit: true };
    }
    return nextResolve(specifier, context);
  }
});
const server = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}'); });
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const mod = await import(process.env.DT_DIST + '/internet/axios.js');
const r = await mod.default.get('http://127.0.0.1:' + server.address().port + '/x', { timeout: 3000 });
console.log('STATUS', r.status, r.data.ok);
await new Promise((r) => setTimeout(r, 150));
server.close();
process.exit(0);
`;
    const r = await runChild(script);
    assertChild('PROV-03', r);
    assert.match(r.stdout, /STATUS 200 true/);
  });

  // ---------- PROV-04: search modules must not write to stdout ----------

  defer('PROV-04 internet search modules write diagnostics to stderr, never stdout', async () => {
    const script = `
process.env.OLLAMA_HOST = 'http://127.0.0.1:9';
delete process.env.OLLAMA_API_KEY;
delete process.env.DEEPTHINK_IGNORE_TLS_ERRORS;
const client = (await import(process.env.DT_DIST + '/internet/axios.js')).default;
let calls = 0;
client.defaults.adapter = async (config) => {
  calls++;
  const url = String(config.url || '');
  if (url.endsWith('/api/me')) { const e = new Error('Request failed with status code 503'); e.isAxiosError = true; e.response = { status: 503 }; throw e; }
  if (url.includes('searx.space')) return { data: { instances: {} }, status: 200, statusText: 'OK', headers: {}, config };
  if (url.includes('example.test')) { const e = new Error('Request failed with status code 500'); e.isAxiosError = true; e.response = { status: 500 }; throw e; }
  throw new Error('unexpected ' + url);
};
const oll = await import(process.env.DT_DIST + '/internet/ollamaSearch.js');
const mull = await import(process.env.DT_DIST + '/internet/mullvadLetaClient.js');
const iwi = await import(process.env.DT_DIST + '/internet/interactWithInternet.js');
const ef = await import(process.env.DT_DIST + '/internet/extractFromUrl.js');
const ec = await import(process.env.DT_DIST + '/internet/extractCitation.js');
const r1 = await oll.getOllamaSearchResults('probe', 3);
const r2 = await mull.getMullvadLetaResults('probe', 3, 1, 1, 'google');
const r3 = await iwi.getFetchResults('http://example.test/page');
const r4 = await iwi.getSearchResults('probe', { maxResults: 3, reformulate: false });
const r5 = await ef.extractArticleText('http://example.test/doc');
const r6 = await ec.generateCitation('http://example.test/cite');
process.stderr.write('DONE ' + JSON.stringify({ a: r1.length, b: r2.length, c: String(r3).length, d: r4.length, e: String(r5).length, f: r6.error ? 'err' : 'ok', calls }) + '\\n');
process.exit(0);
`;
    const r = await runChild(script);
    assertChild('PROV-04', r);
    assert.equal(r.stdout, '', `search modules wrote to stdout: ${JSON.stringify(r.stdout.slice(0, 400))}`);
    assert.match(r.stderr, /DONE \{/);
    assert.match(r.stderr, /"f":"err"|"f":"ok"/);
  });

  // ---------- PROV-19 / PROV-20 / PROV-21: search tier state ----------

  defer('PROV-19 search cache key includes useOllamaSearch and reformulate flags', async () => {
    const script = `
import assert from 'node:assert/strict';
process.env.OLLAMA_HOST = 'http://127.0.0.1:9';
delete process.env.OLLAMA_API_KEY;
const client = (await import(process.env.DT_DIST + '/internet/axios.js')).default;
const state = { marker: 'RUN1', meCalls: 0, instancesCalls: 0, searchCalls: 0, forms: [] };
const article = (href, title) => '<article class="result"><h3><a href="' + href + '">' + title + '</a></h3><p class="content">snip</p></article>';
client.defaults.adapter = async (config) => {
  const url = String(config.url || '');
  if (url.endsWith('/api/me')) { state.meCalls++; return { data: {}, status: 200, statusText: 'OK', headers: {}, config }; }
  if (url.endsWith('/api/experimental/web_search')) {
    return { data: { results: [{ title: 'OLL', url: 'https://ollama.example/' + state.marker, content: 'snip' }] }, status: 200, statusText: 'OK', headers: {}, config };
  }
  if (url.includes('searx.space')) {
    state.instancesCalls++;
    return { data: { instances: { 'https://sx.example': { generator: 'searxng', http: { status_code: 200, error: null }, timing: { search: { success_percentage: 100 } } } } }, status: 200, statusText: 'OK', headers: {}, config };
  }
  if (url.startsWith('https://sx.example/search')) {
    state.searchCalls++;
    state.forms.push(String(config.data));
    return { data: article('https://searx.example/r', 'SX'), status: 200, statusText: 'OK', headers: {}, config };
  }
  throw new Error('unexpected ' + url);
};
const iwi = await import(process.env.DT_DIST + '/internet/interactWithInternet.js');
const rSearx = await iwi.getSearchResults('cache key test q', { maxResults: 5, useOllamaSearch: false, reformulate: false });
assert.equal(rSearx[0].link, 'https://searx.example/r');
assert.equal(state.meCalls, 0);
const rOll = await iwi.getSearchResults('cache key test q', { maxResults: 5, useOllamaSearch: true, reformulate: false });
assert.equal(rOll[0].link, 'https://ollama.example/RUN1');
assert.equal(state.meCalls, 1);
await iwi.getSearchResults('cache key test q', { maxResults: 5, useOllamaSearch: true, reformulate: false });
assert.equal(state.meCalls, 1, 'same flags must reuse the cache');
state.marker = 'RUN2';
const r1 = await iwi.getSearchResults('reformulate flag q', { maxResults: 5, useOllamaSearch: true, reformulate: true });
assert.equal(r1[0].link, 'https://ollama.example/RUN2');
state.marker = 'RUN3';
const r2 = await iwi.getSearchResults('reformulate flag q', { maxResults: 5, useOllamaSearch: true, reformulate: false });
assert.equal(r2[0].link, 'https://ollama.example/RUN3', 'reformulate flag must key its own cache entry');
const r3 = await iwi.getSearchResults('reformulate flag q', { maxResults: 5, useOllamaSearch: true, reformulate: true });
assert.equal(r3[0].link, 'https://ollama.example/RUN2');
assert.ok(state.forms.some((f) => f.includes('engines=google')), 'engine param must reach the SearXNG form');
process.stdout.write('OK\\n');
process.exit(0);
`;
    const r = await runChild(script);
    assertChild('PROV-19', r);
    assert.match(r.stdout, /OK/);
  });

  defer('PROV-20 empty SearXNG instance list is not latched forever', async () => {
    const script = `
import assert from 'node:assert/strict';
const client = (await import(process.env.DT_DIST + '/internet/axios.js')).default;
const state = { instancesCalls: 0, searchCalls: 0, mode: 'empty' };
client.defaults.adapter = async (config) => {
  const url = String(config.url || '');
  if (url.includes('searx.space')) {
    state.instancesCalls++;
    if (state.mode === 'empty') return { data: { instances: {} }, status: 200, statusText: 'OK', headers: {}, config };
    return { data: { instances: { 'https://sx2.example': { generator: 'searxng', http: { status_code: 200, error: null }, timing: { search: { success_percentage: 100 } } } } }, status: 200, statusText: 'OK', headers: {}, config };
  }
  if (url.startsWith('https://sx2.example/search')) {
    state.searchCalls++;
    return { data: '<article class="result"><h3><a href="https://r2.example/x">T2</a></h3><p class="content">S2</p></article>', status: 200, statusText: 'OK', headers: {}, config };
  }
  throw new Error('unexpected ' + url);
};
const mull = await import(process.env.DT_DIST + '/internet/mullvadLetaClient.js');
const first = await mull.getMullvadLetaResults('q20', 5, 1, 1, 'google');
assert.equal(first.length, 0);
assert.equal(state.instancesCalls, 1);
state.mode = 'valid';
const second = await mull.getMullvadLetaResults('q20', 5, 1, 1, 'google');
assert.equal(second.length, 1);
assert.equal(second[0].link, 'https://r2.example/x');
assert.equal(state.instancesCalls, 2, 'empty instance list must be refetched');
const third = await mull.getMullvadLetaResults('q20', 5, 1, 1, 'google');
assert.equal(third.length, 1);
assert.equal(state.instancesCalls, 2, 'non-empty list stays cached');
assert.equal(state.searchCalls, 2);
process.stdout.write('OK\\n');
process.exit(0);
`;
    const r = await runChild(script);
    assertChild('PROV-20', r);
    assert.match(r.stdout, /OK/);
  });

  await test('PROV-20 sanitizeResultLink strips trailing encoded whitespace', async () => {
    const { sanitizeResultLink } = await import(distUrl('internet/mullvadLetaClient.js'));
    assert.equal(sanitizeResultLink('https://example.com/a%20'), 'https://example.com/a');
    assert.equal(sanitizeResultLink('https://example.com/b+'), 'https://example.com/b');
    assert.equal(sanitizeResultLink('https://example.com/c'), 'https://example.com/c');
  });

  defer('PROV-21 daemon failure state re-probes after the retry TTL', async () => {
    const script = `
import assert from 'node:assert/strict';
process.env.OLLAMA_HOST = 'http://127.0.0.1:9';
delete process.env.OLLAMA_API_KEY;
const client = (await import(process.env.DT_DIST + '/internet/axios.js')).default;
const state = { meCalls: 0, meFails: 1, webFail: false };
client.defaults.adapter = async (config) => {
  const url = String(config.url || '');
  if (url.endsWith('/api/me')) {
    state.meCalls++;
    if (state.meCalls <= state.meFails) { const e = new Error('Request failed with status code 503'); e.isAxiosError = true; e.response = { status: 503 }; throw e; }
    return { data: {}, status: 200, statusText: 'OK', headers: {}, config };
  }
  if (url.endsWith('/api/experimental/web_search')) {
    if (state.webFail) { state.webFail = false; const e = new Error('Request failed with status code 503'); e.isAxiosError = true; e.response = { status: 503 }; throw e; }
    return { data: { results: [{ title: 'DAEMON', url: 'https://d.example/1', content: 'snip' }] }, status: 200, statusText: 'OK', headers: {}, config };
  }
  throw new Error('unexpected ' + url);
};
const oll = await import(process.env.DT_DIST + '/internet/ollamaSearch.js');
process.env.OLLAMA_DAEMON_RETRY_MS = '60000';
const a = await oll.getOllamaSearchResults('q21', 5);
assert.equal(a.length, 0);
assert.equal(state.meCalls, 1);
const b = await oll.getOllamaSearchResults('q21', 5);
assert.equal(b.length, 0);
assert.equal(state.meCalls, 1, 'must not re-probe inside the retry TTL');
process.env.OLLAMA_DAEMON_RETRY_MS = '5';
await new Promise((r) => setTimeout(r, 30));
const c = await oll.getOllamaSearchResults('q21', 5);
assert.equal(c.length, 1);
assert.equal(c[0].link, 'https://d.example/1');
assert.equal(state.meCalls, 2, 'daemon must be re-probed after the TTL');
const d = await oll.getOllamaSearchResults('q21', 5);
assert.equal(d.length, 1);
assert.equal(state.meCalls, 2, 'healthy daemon stays cached');
state.webFail = true;
const e = await oll.getOllamaSearchResults('q21', 5);
assert.equal(e.length, 0);
await new Promise((r) => setTimeout(r, 30));
const f = await oll.getOllamaSearchResults('q21', 5);
assert.equal(f.length, 1);
assert.equal(state.meCalls, 3, 'a failed search must also re-probe after the TTL');
process.stdout.write('OK\\n');
process.exit(0);
`;
    const r = await runChild(script);
    assertChild('PROV-21', r);
    assert.match(r.stdout, /OK/);
  });

  defer('P4FIX-PROXY-01 deepthink depth/checks knobs and headers clamp into range and reach the engine', async () => {
    const knob = { chat: 0 };
    const knobUp = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        let body = {};
        try { body = JSON.parse(raw); } catch { /* non-json */ }
        const sendJson = (obj) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
        if (req.url === '/api/show') return sendJson({ capabilities: ['thinking', 'completion'] });
        if (req.url === '/api/tags') return sendJson({ models: [{ name: 'mock-model' }] });
        if (req.url !== '/api/chat') return sendJson({ passthrough: true });
        knob.chat++;
        if (body.stream) {
          res.writeHead(200, { 'content-type': 'application/x-ndjson' });
          res.write(JSON.stringify({ model: body.model, message: { role: 'assistant', content: 'FINAL_OK' }, done: false }) + '\n');
          res.end(JSON.stringify({ model: body.model, message: { role: 'assistant', content: '' }, done: true, prompt_eval_count: 3, eval_count: 2, total_duration: 1000000 }) + '\n');
          return;
        }
        sendJson({ model: body.model || 'mock-model', message: { role: 'assistant', content: 'FINAL_OK', thinking: '' }, done: true, prompt_eval_count: 3, eval_count: 2, total_duration: 1000000 });
      });
    });
    const knobPort = await listen(knobUp);
    const wrapper = path.join(TMP, 'proxy-knob-child.mjs');
    fs.writeFileSync(wrapper, `import { startProxy } from ${JSON.stringify(srcUrl('src/proxy.js'))};\nconst app = await startProxy(0, '127.0.0.1');\nprocess.stdout.write('PORT ' + app.server.address().port + '\\n');\n`);
    const proc = spawn(process.execPath, [wrapper], {
      env: { ...process.env, OLLAMA_HOST: `http://127.0.0.1:${knobPort}`, DEEPTHINK_MODEL: 'mock-model', DEEPTHINK_CAPTURE: '' },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let out = '';
    let errOut = '';
    let exited = false;
    proc.stdout.on('data', (d) => { out += d; });
    proc.stderr.on('data', (d) => { errOut += d; });
    const exitP = new Promise((resolve) => proc.on('exit', () => { exited = true; resolve(); }));
    try {
      let port = 0;
      const t0 = Date.now();
      while (!port && !exited && Date.now() - t0 < 15_000) {
        const m = out.match(/PORT (\d+)/);
        if (m) port = Number(m[1]);
        else await sleep(20);
      }
      assert.ok(port, `proxy child never reported a port\nstdout: ${out.slice(-400)}\nstderr: ${errOut.slice(-800)}`);
      const base = `http://127.0.0.1:${port}`;
      let modelSeq = 0;
      const postAndCount = async (route, payload, headers = {}) => {
        knob.chat = 0;
        const r = await fetch(base + route, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-deepthink-model': 'knob-m' + (++modelSeq), ...headers },
          body: JSON.stringify(payload)
        });
        const text = await r.text();
        assert.equal(r.status, 200, `${route} -> ${r.status}: ${text.slice(0, 200)}`);
        return knob.chat;
      };
      const msgs = [{ role: 'user', content: 'hi' }];
      const full = await postAndCount('/v1/chat/completions', { messages: msgs });
      const d1c1 = await postAndCount('/v1/chat/completions', { messages: msgs, deepthink: { depth: 1, checks: 1 } });
      assert.equal(full, d1c1, 'default knobs must stay depth 1 / checks 1');
      const off = await postAndCount('/v1/chat/completions', { messages: msgs, deepthink: { depth: 0, checks: 0 } });
      assert.ok(off < full, `depth 0 / checks 0 ran the full pipeline (${off} vs ${full} upstream calls)`);
      assert.equal(off, 1, `depth 0 / checks 0 must be a single direct call, got ${off}`);

      const hdrOff = await postAndCount('/v1/chat/completions', { messages: msgs }, { 'x-deepthink-depth': '0', 'x-deepthink-checks': '0' });
      assert.equal(hdrOff, off, 'x-deepthink-depth/checks headers must reach the engine');
      const hdrDepthOnly = await postAndCount('/v1/chat/completions', { messages: msgs }, { 'x-deepthink-depth': '0' });
      assert.equal(hdrDepthOnly, off, 'checks default to 0 once depth resolves to 0');

      const d1c0 = await postAndCount('/v1/chat/completions', { messages: msgs, deepthink: { depth: 1, checks: 0 } });
      assert.ok(d1c0 > off, `depth 1 must add probe calls over depth 0 (${d1c0} vs ${off})`);
      assert.ok(d1c0 < full, `explicit checks 0 must skip the check loop (${d1c0} vs ${full})`);
      const d0c2 = await postAndCount('/v1/chat/completions', { messages: msgs, deepthink: { depth: 0, checks: 2 } });
      assert.ok(d0c2 > off, `explicit checks 2 must run checkers at depth 0 (${d0c2} vs ${off})`);
      const hdrChecks = await postAndCount('/v1/chat/completions', { messages: msgs, deepthink: { depth: 0 } }, { 'x-deepthink-checks': '2' });
      assert.equal(hdrChecks, d0c2, 'x-deepthink-checks must fill in when the body omits checks');
      const bodyWins = await postAndCount('/v1/chat/completions', { messages: msgs, deepthink: { depth: 0, checks: 0 } }, { 'x-deepthink-depth': '3', 'x-deepthink-checks': '5' });
      assert.equal(bodyWins, off, 'body deepthink knobs must win over headers');

      const d3c0 = await postAndCount('/v1/chat/completions', { messages: msgs, deepthink: { depth: 3, checks: 0 } });
      const d99c0 = await postAndCount('/v1/chat/completions', { messages: msgs, deepthink: { depth: 99, checks: 0 } });
      assert.ok(d3c0 > d1c0, `depth 3 must run more probes than depth 1 (${d3c0} vs ${d1c0})`);
      assert.equal(d99c0, d3c0, 'depth must clamp at 3');
      const d0c5 = await postAndCount('/v1/chat/completions', { messages: msgs, deepthink: { depth: 0, checks: 5 } });
      const d0c99 = await postAndCount('/v1/chat/completions', { messages: msgs, deepthink: { depth: 0, checks: 99 } });
      assert.equal(d0c99, d0c5, 'checks must clamp at 5');
      const neg = await postAndCount('/v1/chat/completions', { messages: msgs, deepthink: { depth: -3, checks: -2 } });
      assert.equal(neg, off, 'negative knobs must clamp to 0');
      const garbage = await postAndCount('/v1/chat/completions', { messages: msgs, deepthink: { depth: 'abc', checks: 'xyz' } });
      assert.equal(garbage, full, 'non-numeric knobs must fall back to the defaults');
      const hdrFallback = await postAndCount('/v1/chat/completions', { messages: msgs, deepthink: { depth: 'abc', checks: null } }, { 'x-deepthink-depth': '0', 'x-deepthink-checks': '0' });
      assert.equal(hdrFallback, off, 'headers must be the fallback when body values are unusable');

      const msgDefault = await postAndCount('/v1/messages', { model: 'claude-x', max_tokens: 16, messages: msgs });
      const msgOff = await postAndCount('/v1/messages', { model: 'claude-x', max_tokens: 16, messages: msgs, deepthink: { depth: 0, checks: 0 } });
      const msgHdrOff = await postAndCount('/v1/messages', { model: 'claude-x', max_tokens: 16, messages: msgs }, { 'x-deepthink-depth': '0', 'x-deepthink-checks': '0' });
      assert.ok(msgDefault > msgOff, `Anthropic route must honor depth 0 (${msgDefault} vs ${msgOff})`);
      assert.equal(msgOff, off, 'Anthropic route depth 0 / checks 0 must match the OpenAI single call');
      assert.equal(msgHdrOff, off, 'Anthropic route headers must honor depth 0 / checks 0');
    } finally {
      if (!exited) { try { process.kill(proc.pid); } catch { /* already gone */ } }
      await Promise.race([exitP, sleep(1500)]);
      if (!exited) { try { process.kill(proc.pid, 'SIGKILL'); } catch { /* already gone */ } await Promise.race([exitP, sleep(500)]); }
      await closeServer(knobUp);
    }
  });
  await Promise.all(pendingChildren);

  // ---------- axios client config (PROV-02, PROV-22, PROV-30, PROV-31) ----------

  await test('PROV-31 axios import leaves the global axios.defaults.adapter untouched', () => {
    assert.equal(axiosMod.defaults.adapter, ORIGINAL_GLOBAL_ADAPTER, 'global axios.defaults.adapter was mutated');
    assert.notEqual(axiosClient.defaults.adapter, axiosMod.defaults.adapter);
    assert.equal(typeof axiosClient.defaults.adapter, 'function');
  });

  await test('PROV-02 axios client verifies TLS by default; env/option opt-in allows self-signed', async () => {
    const srv = https.createServer({ key: TLS_KEY, cert: TLS_CERT }, (req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('SECURE_OK');
    });
    const port = await listen(srv);
    const url = `https://127.0.0.1:${port}/`;
    const prev = process.env.DEEPTHINK_IGNORE_TLS_ERRORS;
    delete process.env.DEEPTHINK_IGNORE_TLS_ERRORS;
    try {
      await assert.rejects(() => axiosClient.get(url, { timeout: 8000, responseType: 'text' }), 'self-signed cert must be rejected by default');
      process.env.DEEPTHINK_IGNORE_TLS_ERRORS = '1';
      const viaEnv = await axiosClient.get(url, { timeout: 8000, responseType: 'text' });
      assert.equal(viaEnv.status, 200);
      assert.equal(viaEnv.data, 'SECURE_OK');
      delete process.env.DEEPTHINK_IGNORE_TLS_ERRORS;
      const viaOpt = await axiosClient.get(url, { timeout: 8000, responseType: 'text', ignoreTlsErrors: true });
      assert.equal(viaOpt.status, 200);
      assert.equal(viaOpt.data, 'SECURE_OK');
    } finally {
      if (prev === undefined) delete process.env.DEEPTHINK_IGNORE_TLS_ERRORS;
      else process.env.DEEPTHINK_IGNORE_TLS_ERRORS = prev;
      await closeServer(srv);
    }
  });

  await test('PROV-22 axios timeout bounds body reads for text/json/arraybuffer/stream', async () => {
    const srv = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.write('partial');
      const t = setTimeout(() => { try { res.end('late-end'); } catch { /* closed */ } }, 1200);
      res.on('close', () => clearTimeout(t));
    });
    const port = await listen(srv);
    const url = `http://127.0.0.1:${port}/stall`;
    try {
      for (const responseType of ['text', 'json', 'arraybuffer']) {
        const t0 = Date.now();
        await assert.rejects(
          () => axiosClient.get(url, { timeout: 150, responseType }),
          (e) => e?.code === 'ECONNABORTED',
          `${responseType} must reject with ECONNABORTED`
        );
        const ms = Date.now() - t0;
        assert.ok(ms < 1000, `${responseType} timed out after ${ms}ms`);
      }
      const t0 = Date.now();
      const res = await axiosClient.get(url, { timeout: 150, responseType: 'stream' });
      const events = await new Promise((resolve) => {
        const ev = [];
        const stream = res.data;
        stream.on('data', () => {});
        stream.on('error', (e) => ev.push(['error', e]));
        stream.on('end', () => ev.push(['end']));
        stream.on('close', () => resolve(ev));
      });
      const err = events.find(([k]) => k === 'error');
      assert.ok(err, 'stream must error past the timeout');
      assert.equal(err[1].code, 'ECONNABORTED');
      assert.equal(events.some(([k]) => k === 'end'), false, 'stream must not complete past the timeout');
      assert.ok(Date.now() - t0 < 1000, 'stream abort took too long');
    } finally {
      await closeServer(srv);
    }
  });

  await test('PROV-30 axios instance resolves baseURL and params for GET and POST', async () => {
    const seen = [];
    const srv = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        seen.push({ method: req.method, url: req.url, headers: req.headers, raw });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"seen":true}');
      });
    });
    const port = await listen(srv);
    const base = `http://127.0.0.1:${port}`;
    try {
      const r1 = await axiosClient.get('/echo', { baseURL: base, params: { a: 1, b: 'x y', arr: [1, 2] }, timeout: 4000 });
      assert.equal(r1.status, 200);
      assert.equal(seen[0].url, '/echo?a=1&b=x+y&arr%5B%5D=1&arr%5B%5D=2');
      const r2 = await axiosClient.post('/echo', { hello: 'world' }, { baseURL: base + '/', params: { q: 2 }, timeout: 4000 });
      assert.equal(r2.status, 200);
      assert.equal(seen[1].method, 'POST');
      assert.equal(seen[1].url, '/echo?q=2');
      assert.equal(JSON.parse(seen[1].raw).hello, 'world');
      assert.match(String(seen[1].headers['content-type']), /application\/json/);
      const r3 = await axiosClient.get('echo', { baseURL: base + '/', timeout: 4000 });
      assert.equal(r3.status, 200);
      assert.equal(seen[2].url, '/echo');
    } finally {
      await closeServer(srv);
    }
  });

  // ---------- internet extraction (PROV-18, PROV-40, PROV-41) ----------

  const { getFetchResults } = await iwiPromise;
  const { generateCitation } = await citationPromise;

  async function withAdapter(fake, fn) {
    const prev = axiosClient.defaults.adapter;
    axiosClient.defaults.adapter = fake;
    try {
      return await fn();
    } finally {
      axiosClient.defaults.adapter = prev;
    }
  }

  await test('PROV-18 getFetchResults never caches error pages (404/403 then 200)', async () => {
    let hits = 0;
    let mode = '404';
    const fake = async (config) => {
      hits++;
      if (mode === '404' || mode === '403') {
        const e = new Error(`Request failed with status code ${mode}`);
        e.isAxiosError = true;
        e.response = { status: Number(mode) };
        throw e;
      }
      return { data: 'REAL-CONTENT-AFTER-404', status: 200, statusText: 'OK', headers: { 'content-type': 'text/plain' }, config };
    };
    await withAdapter(fake, async () => {
      const first = await getFetchResults('http://prov18.test/page');
      assert.match(first, /^Error: Content not found \(404\)/);
      assert.equal(hits, 1);
      mode = 'ok';
      const second = await getFetchResults('http://prov18.test/page');
      assert.equal(second, 'REAL-CONTENT-AFTER-404');
      assert.equal(hits, 2, '200 response after a 404 must refetch');
      const third = await getFetchResults('http://prov18.test/page');
      assert.equal(third, 'REAL-CONTENT-AFTER-404');
      assert.equal(hits, 2, 'real content stays cached');

      hits = 0;
      mode = '403';
      const forbidden = await getFetchResults('http://prov18.test/forbidden');
      assert.match(forbidden, /^Error: Access forbidden \(403\)/);
      mode = 'ok';
      const after = await getFetchResults('http://prov18.test/forbidden');
      assert.equal(after, 'REAL-CONTENT-AFTER-404');
      assert.equal(hits, 2, '403 error page must not be cached');
    });
  });

  await test('PROV-40 citations with unknown author never start with stray punctuation', async () => {
    const html = '<html><head><title>Real Article Title</title></head><body><article><h1>Real Article Title</h1><p>' + 'The quick brown fox jumps over the lazy dog. '.repeat(25) + '</p></article></body></html>';
    const fake = async (config) => ({ data: html, status: 200, statusText: 'OK', headers: { 'content-type': 'text/html' }, config });
    await withAdapter(fake, async () => {
      const out = await generateCitation('http://cite.test/article');
      assert.ok(out.citations, out.error || 'no citations returned');
      assert.equal(out.data.author, 'Unknown Author');
      assert.equal(out.data.title, 'Real Article Title');
      assert.equal(Object.keys(out.citations).length, 10);
      for (const [style, text] of Object.entries(out.citations)) {
        assert.match(text, /^Real Article Title/, `${style}: stray leading punctuation in ${JSON.stringify(text.slice(0, 30))}`);
      }
    });
  });

  await test('PROV-41 search cache source carries no raw NUL byte', () => {
    for (const rel of ['internet/interactWithInternet.ts', 'dist/internet/interactWithInternet.js']) {
      const buf = fs.readFileSync(path.join(ROOT, rel));
      assert.equal(buf.includes(0), false, `${rel} contains a raw NUL byte`);
    }
  });

  // ---------- local mock upstream for src/proxy.js + src/effortProxy.js ----------

  effortMod = await effortPromise;
  effortApp = effortMod.app;
  await effortApp.ready();
  await effortApp.listen({ port: 0, host: '127.0.0.1' });
  const effortBase = `http://127.0.0.1:${effortApp.server.address().port}`;
  cleanups.push(async () => { if (effortApp) await effortApp.close(); });

  proxyMod = await proxyPromise;
  proxyApp = await proxyMod.startProxy(0, '127.0.0.1');
  const proxyBase = `http://127.0.0.1:${proxyApp.server.address().port}`;
  cleanups.push(async () => { if (proxyMod) await proxyMod.stopProxy(); });

  const chatCalls = () => upstream.calls.filter((c) => c.url === '/api/chat');
  const resetCalls = () => { upstream.calls.length = 0; };
  const postJson = (base, p, payload, headers = {}) => fetch(base + p, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(payload)
  });
  const ePost = (p, payload, headers = {}) => postJson(effortBase, p, payload, headers);

  // let effortProxy's startup /api/tags probe land before counting calls
  const startupT0 = Date.now();
  while (!upstream.calls.some((c) => c.url === '/api/tags') && Date.now() - startupT0 < 2000) await sleep(20);
  resetCalls();

  await test('PROV-01 proxy returns 200 for default and partial deepthink knobs', async () => {
    resetCalls();
    const r1 = await postJson(proxyBase, '/v1/chat/completions', { messages: [{ role: 'user', content: 'hi' }] }, { 'x-deepthink-model': 'm-p01' });
    assert.equal(r1.status, 200);
    const b1 = await r1.json();
    assert.equal(b1.object, 'chat.completion');
    assert.ok(b1.choices?.[0]?.message?.content?.length > 0);
    const r2 = await postJson(proxyBase, '/v1/chat/completions', { messages: [{ role: 'user', content: 'hi' }], deepthink: { depth: 1 } }, { 'x-deepthink-model': 'm-p01' });
    assert.equal(r2.status, 200);
    await r2.text();
    const r3 = await postJson(proxyBase, '/v1/messages', { model: 'claude-x', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }, { 'x-deepthink-model': 'm-p01' });
    assert.equal(r3.status, 200);
    const b3 = await r3.json();
    assert.equal(b3.type, 'message');
  });

  await test('PROV-05 proxy injects the client system prompt (OpenAI + Anthropic)', async () => {
    resetCalls();
    const r1 = await postJson(proxyBase, '/v1/chat/completions', { messages: [{ role: 'system', content: 'SYS_MARKER_PROXY' }, { role: 'user', content: 'hi' }] }, { 'x-deepthink-model': 'm-p05' });
    assert.equal(r1.status, 200);
    await r1.text();
    assert.ok(chatCalls().some((c) => c.raw.includes('SYS_MARKER_PROXY')), 'openai system prompt never reached upstream');
    resetCalls();
    const r2 = await postJson(proxyBase, '/v1/messages', { model: 'claude-x', max_tokens: 16, system: [{ type: 'text', text: 'SYS_ANTHROPIC_MARKER' }], messages: [{ role: 'user', content: 'hi' }] }, { 'x-deepthink-model': 'm-p05' });
    assert.equal(r2.status, 200);
    await r2.text();
    assert.ok(chatCalls().some((c) => c.raw.includes('SYS_ANTHROPIC_MARKER')), 'anthropic system prompt never reached upstream');
  });

  await test('PROV-16 proxy streaming emits the fallback answer after a non-stream retry', async () => {
    upstream.mode = 'streamFail';
    try {
      resetCalls();
      const r1 = await postJson(proxyBase, '/v1/chat/completions', { messages: [{ role: 'user', content: 'hi' }], stream: true, stream_options: { include_usage: true } }, { 'x-deepthink-model': 'm-p16' });
      assert.equal(r1.status, 200);
      const sse1 = await r1.text();
      assert.ok(sse1.includes('data: [DONE]'));
      const chunks = sse1.split('\n').filter((l) => l.startsWith('data: ') && l !== 'data: [DONE]').map((l) => JSON.parse(l.slice(6)));
      const deltas = chunks.flatMap((c) => (c.choices || []).map((ch) => ch.delta?.content).filter((x) => typeof x === 'string' && x.length > 0));
      assert.ok(deltas.some((d) => d.includes('FINAL_OK')), 'openai fallback content delta missing: ' + JSON.stringify(deltas));

      resetCalls();
      const r2 = await postJson(proxyBase, '/v1/messages', { model: 'claude-x', max_tokens: 16, stream: true, messages: [{ role: 'user', content: 'hi' }] }, { 'x-deepthink-model': 'm-p16' });
      assert.equal(r2.status, 200);
      const sse2 = await r2.text();
      const evs = sse2.split('\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6)));
      const texts = evs.filter((e) => e.type === 'content_block_delta' && e.delta?.type === 'text_delta').map((e) => e.delta.text);
      assert.ok(texts.some((t) => t.includes('FINAL_OK')), 'anthropic fallback text delta missing: ' + JSON.stringify(texts));
      assert.ok(sse2.includes('"type":"message_stop"'));
    } finally {
      upstream.mode = 'normal';
    }
  });

  await test('PROV-35 proxy streaming trace summary is emitted after generation with real calls', async () => {
    resetCalls();
    const r = await postJson(proxyBase, '/v1/chat/completions', { messages: [{ role: 'user', content: 'hi' }], stream: true }, { 'x-deepthink-trace': 'true', 'x-deepthink-model': 'm-p35' });
    const sse = await r.text();
    const chunks = sse.split('\n').filter((l) => l.startsWith('data: ') && l !== 'data: [DONE]').map((l) => JSON.parse(l.slice(6)));
    const rc = chunks.flatMap((c) => (c.choices || []).map((ch) => ch.delta?.reasoning_content)).filter(Boolean).join('\n');
    const m = rc.match(/deepthink: (\d+) calls/);
    assert.ok(m, 'trace summary missing: ' + rc.slice(0, 120));
    assert.ok(Number(m[1]) > 0, 'trace summary emitted before generation: ' + rc);
  });

  // ---------- effortProxy fixes ----------

  await test('PROV-13 effortProxy disable values and unknown tiers ride passthrough', async () => {
    const cases = [
      ['reasoning_effort none', { model: 'm-p13', reasoning_effort: 'none', messages: [{ role: 'user', content: 'hi' }] }],
      ['reasoning_effort false', { model: 'm-p13', reasoning_effort: 'false', messages: [{ role: 'user', content: 'hi' }] }],
      ['reasoning_effort off', { model: 'm-p13', reasoning_effort: 'off', messages: [{ role: 'user', content: 'hi' }] }],
      ['reasoning_effort disabled', { model: 'm-p13', reasoning_effort: 'disabled', messages: [{ role: 'user', content: 'hi' }] }],
      ['reasoning_effort unknown word', { model: 'm-p13', reasoning_effort: 'banana', messages: [{ role: 'user', content: 'hi' }] }],
      ['think off', { model: 'mock-model', think: 'off', messages: [{ role: 'user', content: 'hi' }] }],
      ['budget zero', { model: 'mock-model', thinking: { type: 'enabled', budget_tokens: 0 }, messages: [{ role: 'user', content: 'hi' }] }],
      ['thinking disabled type', { model: 'mock-model', thinking: { type: 'disabled' }, messages: [{ role: 'user', content: 'hi' }] }]
    ];
    for (const [label, payload] of cases) {
      resetCalls();
      const r = await ePost('/v1/chat/completions', payload);
      const body = await r.json();
      assert.equal(r.status, 200, label);
      assert.equal(r.headers.get('x-deepthink-effort'), null, `${label}: effort header must be absent`);
      assert.equal(body.passthrough, true, `${label}: expected passthrough body, got ${JSON.stringify(body).slice(0, 90)}`);
      assert.equal(chatCalls().length, 0, `${label}: engine must not run`);
    }
    resetCalls();
    const r = await ePost('/v1/chat/completions', { model: 'm-p13-low', reasoning_effort: 'low', messages: [{ role: 'user', content: 'hi' }] });
    const body = await r.json();
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('x-deepthink-effort'), 'low');
    assert.ok(chatCalls().length > 0, 'explicit tier must run the engine');
    assert.equal(body.object, 'chat.completion');
  });

  await test('PROV-06 effortProxy forwards Anthropic, Responses and Gemini system prompts', async () => {
    resetCalls();
    const r1 = await ePost('/v1/messages', { model: 'm-p06a', max_tokens: 100, system: 'SYSTEM_MARKER_ABC', thinking: { type: 'enabled', budget_tokens: 2000 }, messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(r1.status, 200);
    const b1 = await r1.json();
    assert.equal(b1.type, 'message');
    assert.ok(chatCalls().some((c) => c.raw.includes('SYSTEM_MARKER_ABC')), 'anthropic system prompt lost');

    resetCalls();
    const r2 = await ePost('/v1/responses', { model: 'm-p06b', instructions: 'INSTR_MARKER_RESP', reasoning: { effort: 'low' }, input: [{ role: 'user', content: 'hi' }] });
    assert.equal(r2.status, 200);
    await r2.text();
    assert.ok(chatCalls().some((c) => c.raw.includes('INSTR_MARKER_RESP')), 'responses instructions lost');

    resetCalls();
    const r3 = await ePost('/v1beta/models/gemini-2.5-pro:generateContent', { generationConfig: { thinkingConfig: { thinkingBudget: 2000 } }, systemInstruction: { parts: [{ text: 'SYS_GEMINI_MARKER' }] }, contents: [{ role: 'user', parts: [{ text: 'hi' }] }] });
    assert.equal(r3.status, 200);
    const b3 = await r3.json();
    assert.ok(JSON.stringify(b3).includes('FINAL_OK'), 'gemini response missing answer: ' + JSON.stringify(b3).slice(0, 120));
    assert.ok(chatCalls().some((c) => c.raw.includes('SYS_GEMINI_MARKER')), 'gemini systemInstruction lost');
    assert.ok(chatCalls().every((c) => c.body.model === 'gemini-2.5-pro'), 'PROV-34 model must come from URL path: ' + chatCalls().map((c) => c.body.model).join(','));
  });

  await test('PROV-14 responses stream output_index matches completed output without reasoning', async () => {
    resetCalls();
    const r = await ePost('/v1/responses', { model: 'm-p14-min', reasoning: { effort: 'minimal' }, stream: true, input: [{ role: 'user', content: 'hi' }] });
    assert.equal(r.status, 200);
    const sse = await r.text();
    const evs = sse.split('\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6)));
    const added = evs.filter((e) => e.type === 'response.output_item.added');
    const deltas = evs.filter((e) => e.type === 'response.output_text.delta');
    const done = evs.find((e) => e.type === 'response.completed');
    assert.equal(added.length, 1);
    assert.equal(added[0].output_index, 0);
    assert.equal(added[0].item.type, 'message');
    assert.ok(deltas.length >= 1);
    assert.ok(deltas.every((d) => d.output_index === 0));
    assert.equal(done.response.output.length, 1);
    assert.equal(done.response.output[0].type, 'message');
    assert.equal(done.response.output[0].content[0].text, 'FINAL_OK');
  });

  await test('PROV-14 responses stream output_index stays consistent when reasoning precedes the message', async () => {
    upstream.mode = 'think';
    try {
      resetCalls();
      const r = await ePost('/v1/responses', { model: 'm-p14-think', reasoning: { effort: 'low' }, stream: true, input: [{ role: 'user', content: 'hi' }] });
      assert.equal(r.status, 200);
      const sse = await r.text();
      const evs = sse.split('\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6)));
      const done = evs.find((e) => e.type === 'response.completed');
      const added = evs.filter((e) => e.type === 'response.output_item.added');
      const textDeltas = evs.filter((e) => e.type === 'response.output_text.delta');
      const reasoningDeltas = evs.filter((e) => e.type === 'response.reasoning_summary_text.delta');
      assert.ok(done.response.output.length >= 1);
      for (let i = 0; i < added.length; i++) {
        assert.equal(added[i].output_index, i);
        assert.equal(added[i].item.type, done.response.output[i].type);
      }
      for (const d of textDeltas) assert.equal(done.response.output[d.output_index].type, 'message');
      for (const d of reasoningDeltas) assert.equal(done.response.output[d.output_index].type, 'reasoning');
      assert.ok(textDeltas.length >= 1);
      assert.ok(reasoningDeltas.length >= 1);
    } finally {
      upstream.mode = 'normal';
    }
  });

  await test('PROV-15 effortProxy streaming fallback emits final content for each wire format', async () => {
    upstream.mode = 'streamFail';
    try {
      resetCalls();
      const r1 = await ePost('/v1/chat/completions', { model: 'm-p15-chat', reasoning_effort: 'minimal', stream: true, messages: [{ role: 'user', content: 'hi' }] });
      const sse1 = await r1.text();
      const chunks1 = sse1.split('\n').filter((l) => l.startsWith('data: ') && l !== 'data: [DONE]').map((l) => JSON.parse(l.slice(6)));
      const content1 = chunks1.flatMap((c) => (c.choices || []).map((ch) => ch.delta?.content).filter((x) => typeof x === 'string')).join('');
      assert.ok(content1.includes('FINAL_OK'), 'openai fallback missing: ' + JSON.stringify(content1));
      assert.ok(sse1.includes('data: [DONE]'));

      resetCalls();
      const r2 = await ePost('/v1/messages', { model: 'm-p15-msg', max_tokens: 100, deepthink: { effort: 'minimal' }, stream: true, messages: [{ role: 'user', content: 'hi' }] });
      const sse2 = await r2.text();
      const evs2 = sse2.split('\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6)));
      const txt2 = evs2.filter((e) => e.type === 'content_block_delta' && e.delta?.type === 'text_delta').map((e) => e.delta.text).join('');
      assert.ok(txt2.includes('FINAL_OK'), 'anthropic fallback missing: ' + JSON.stringify(txt2));
      assert.ok(sse2.includes('"type":"message_stop"'));

      resetCalls();
      const r3 = await ePost('/v1/responses', { model: 'm-p15-resp', reasoning: { effort: 'minimal' }, stream: true, input: [{ role: 'user', content: 'hi' }] });
      const sse3 = await r3.text();
      const evs3 = sse3.split('\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6)));
      const done3 = evs3.find((e) => e.type === 'response.completed');
      const txt3 = JSON.stringify(done3.response.output);
      assert.ok(txt3.includes('FINAL_OK'), 'responses fallback missing: ' + txt3.slice(0, 200));
    } finally {
      upstream.mode = 'normal';
    }
  });

  await test('PROV-17 client disconnect aborts effortProxy generation and releases inflight', async () => {
    upstream.mode = 'stall';
    try {
      resetCalls();
      upstream.aborted = 0;
      const ctrl = new AbortController();
      const reqP = fetch(effortBase + '/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'm-p17e', reasoning_effort: 'low', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
        signal: ctrl.signal
      }).then((r) => r.text()).catch(() => {});
      const t0 = Date.now();
      while (chatCalls().length === 0 && Date.now() - t0 < 4000) await sleep(20);
      assert.ok(chatCalls().length >= 1, 'engine never reached the upstream');
      ctrl.abort();
      let inflight = -1;
      const t1 = Date.now();
      while (Date.now() - t1 < 3000) {
        const h = await fetch(effortBase + '/health').then((r) => r.json());
        inflight = h.inflight;
        if (inflight === 0) break;
        await sleep(30);
      }
      assert.equal(inflight, 0, 'inflight slot was not released after client abort');
      const afterAbort = chatCalls().length;
      await sleep(350);
      assert.equal(chatCalls().length, afterAbort, 'engine kept issuing upstream calls after client abort');
      assert.ok(upstream.aborted >= 1, 'no upstream request was aborted on disconnect');
      await reqP;
    } finally {
      for (const res of upstream.stalls) { try { res.destroy(); } catch { /* gone */ } }
      upstream.stalls.clear();
      upstream.mode = 'normal';
    }
  });

  await test('PROV-17 client disconnect releases proxy.js inflight and stops upstream calls', async () => {
    upstream.mode = 'stall';
    try {
      resetCalls();
      upstream.aborted = 0;
      const ctrl = new AbortController();
      const reqP = fetch(proxyBase + '/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-deepthink-model': 'm-p17p' },
        body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }], stream: true }),
        signal: ctrl.signal
      }).then((r) => r.text()).catch(() => {});
      const t0 = Date.now();
      while (chatCalls().length === 0 && Date.now() - t0 < 4000) await sleep(20);
      assert.ok(chatCalls().length >= 1, 'proxy engine never reached the upstream');
      ctrl.abort();
      let inflight = -1;
      const t1 = Date.now();
      while (Date.now() - t1 < 3000) {
        const h = await fetch(proxyBase + '/health').then((r) => r.json());
        inflight = h.inflight;
        if (inflight === 0) break;
        await sleep(30);
      }
      assert.equal(inflight, 0, 'proxy inflight not released after abort');
      const afterAbort = chatCalls().length;
      await sleep(350);
      assert.equal(chatCalls().length, afterAbort, 'proxy kept issuing upstream calls after abort');
      assert.ok(upstream.aborted >= 1, 'upstream request was not aborted');
      await reqP;
    } finally {
      for (const res of upstream.stalls) { try { res.destroy(); } catch { /* gone */ } }
      upstream.stalls.clear();
      upstream.mode = 'normal';
    }
  });

  await test('PROV-23 /_capture redacts secrets, drops blobs and caps oversized bodies', async () => {
    resetCalls();
    const r = await ePost('/v1/chat/completions', {
      model: 'mock-model',
      deepthink: { autoEffort: false },
      messages: [{ role: 'user', content: 'CAPTURE_PROBE_1' }],
      api_key: 'SECRET_BODY_KEY',
      nested: { password: 'pw-secret', authorization: 'auth-secret', safe: 'keep-me' },
      image: 'data:image/png;base64,' + 'A'.repeat(3000),
      stream: false
    }, { Authorization: 'Bearer TOP_SECRET_TOKEN_123', 'x-api-key': 'SECRET_HEADER_KEY_ABC' });
    assert.equal(r.status, 200);
    await r.text();
    const cap = await fetch(effortBase + '/_capture').then((res) => res.json());
    const entry = cap.entries.find((e) => e.body && Array.isArray(e.body.messages) && e.body.messages[0]?.content === 'CAPTURE_PROBE_1');
    assert.ok(entry, 'capture ring entry missing');
    const blob = JSON.stringify(entry);
    for (const secret of ['TOP_SECRET_TOKEN_123', 'SECRET_HEADER_KEY_ABC', 'SECRET_BODY_KEY', 'pw-secret', 'auth-secret']) {
      assert.equal(blob.includes(secret), false, `capture leaked ${secret}`);
    }
    assert.equal(entry.body.api_key, '[redacted]');
    assert.equal(entry.body.nested.password, '[redacted]');
    assert.equal(entry.body.nested.authorization, '[redacted]');
    assert.equal(entry.body.nested.safe, 'keep-me');
    assert.match(entry.body.image, /^\[blob \d+ chars\]$/);
    assert.equal('headers' in entry, false);

    resetCalls();
    const messages = Array.from({ length: 24 }, (_, i) => ({ role: 'user', content: 'SEG' + i + ':' + 'x'.repeat(900) }));
    const r2 = await ePost('/v1/chat/completions', { model: 'mock-model', deepthink: { autoEffort: false }, messages, stream: false });
    assert.equal(r2.status, 200);
    await r2.text();
    const cap2 = await fetch(effortBase + '/_capture').then((res) => res.json());
    const big = cap2.entries.find((e) => e.body && e.body._truncated === true);
    assert.ok(big, 'oversized body was not truncated');
    assert.equal(typeof big.body.preview, 'string');
    assert.ok(big.body.preview.length <= 2048, 'preview not capped: ' + big.body.preview.length);
    assert.ok(big.body.bytes > 16384);
    assert.ok(JSON.stringify(big).length < 8000);
  });

  await test('PROV-23 disk capture redacts auth headers and /_capture key-gates when set', async () => {
    resetCalls();
    const r = await ePost('/v1/chat/completions', {
      model: 'mock-model',
      deepthink: { autoEffort: false },
      messages: [{ role: 'user', content: 'CAPTURE_DISK_1' }],
      stream: false
    }, { Authorization: 'Bearer DISK_SECRET_TOKEN_9', Cookie: 'sid=COOKIE_SECRET_9' });
    assert.equal(r.status, 200);
    await r.text();
    let line = null;
    const t0 = Date.now();
    while (Date.now() - t0 < 2000) {
      const txt = fs.existsSync(captureFile) ? fs.readFileSync(captureFile, 'utf8') : '';
      const found = txt.split('\n').find((l) => l.includes('CAPTURE_DISK_1'));
      if (found) { line = JSON.parse(found); break; }
      await sleep(30);
    }
    assert.ok(line, 'disk capture line missing');
    assert.equal(JSON.stringify(line).includes('DISK_SECRET_TOKEN_9'), false);
    assert.equal(JSON.stringify(line).includes('COOKIE_SECRET_9'), false);
    assert.equal(line.headers.authorization, '[redacted]');
    assert.equal(line.headers.cookie, '[redacted]');
    assert.equal(line.body.messages[0].content, 'CAPTURE_DISK_1');

    process.env.DEEPTHINK_CAPTURE_KEY = 'capkey-123';
    try {
      const denied = await fetch(effortBase + '/_capture');
      assert.equal(denied.status, 401);
      const allowed = await fetch(effortBase + '/_capture', { headers: { 'x-capture-key': 'capkey-123' } });
      assert.equal(allowed.status, 200);
      const okBody = await allowed.json();
      assert.ok(Array.isArray(okBody.entries));
    } finally {
      delete process.env.DEEPTHINK_CAPTURE_KEY;
    }
  });

  await test('PROV-33 passthrough timeout stays armed until the upstream body completes', async () => {
    const t0 = Date.now();
    let text = '';
    let failed = false;
    try {
      const r = await fetch(effortBase + '/slow-passthrough');
      assert.equal(r.status, 200);
      try { text = await r.text(); } catch { failed = true; }
    } catch {
      failed = true;
    }
    const ms = Date.now() - t0;
    assert.ok(ms < 750, `passthrough outlived the timeout (${ms}ms)`);
    assert.equal(text.includes('late-end'), false, 'stalled passthrough body was delivered past the timeout');
    assert.ok(failed || !text.includes('late-end'));
  });

  await test('PROV-28 / PROV-32 NDJSON chunks carry created_at/done:false and usage chunk is opt-in', async () => {
    resetCalls();
    const r = await ePost('/api/chat', { model: 'm-p28', reasoning_effort: 'minimal', stream: true, messages: [{ role: 'user', content: 'hi' }] });
    const raw = await r.text();
    const lines = raw.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    assert.ok(lines.length >= 2);
    for (const l of lines.slice(0, -1)) {
      assert.equal(l.done, false);
      assert.equal(typeof l.created_at, 'string');
    }
    assert.equal(lines[lines.length - 1].done, true);

    const r2 = await ePost('/v1/chat/completions', { model: 'm-p32a', reasoning_effort: 'minimal', stream: true, messages: [{ role: 'user', content: 'hi' }] });
    const sseNo = await r2.text();
    assert.equal(sseNo.includes('"usage"'), false, 'usage chunk emitted without stream_options.include_usage');
    const r3 = await ePost('/v1/chat/completions', { model: 'm-p32b', reasoning_effort: 'minimal', stream: true, stream_options: { include_usage: true }, messages: [{ role: 'user', content: 'hi' }] });
    const sseYes = await r3.text();
    assert.ok(sseYes.includes('"usage"'), 'usage chunk missing when include_usage requested');
  });
} finally {
  await runCleanups();
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* windows lock */ }
  if (captureDir) { try { fs.rmSync(captureDir, { recursive: true, force: true }); } catch { /* open capture handle */ } }
}

console.log(`\ninternet regression: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
