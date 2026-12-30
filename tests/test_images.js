// test_images.js — unit tests for multimodal plumbing
'use strict';

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'url';
import { loadImages, describeImages, looksVisionCapable } from '../dist/thinking/images.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

let pass = 0, fail = 0;
async function test(label, fn) {
  try { await fn(); console.log(`  ok  ${label}`); pass++; }
  catch (e) { console.log(`  FAIL ${label}\n      ${e.message}`); fail++; }
}

console.log('test_images');

await test('looksVisionCapable: vision models detected', () => {
  for (const m of ['llava:7b', 'gemma3:12b', 'qwen2-vl:7b', 'gpt-4o', 'claude-sonnet-5', 'gemini-2.0-flash', 'pixtral-12b']) {
    if (!looksVisionCapable(m)) throw new Error(`${m} should be vision-capable`);
  }
});

await test('looksVisionCapable: text-only models rejected', () => {
  for (const m of ['gemma4:31b-cloud', 'deepseek-v4-flash:0731-cloud', 'llama3.1:8b', 'mistral:7b']) {
    if (looksVisionCapable(m)) throw new Error(`${m} should NOT be vision-capable`);
  }
});

await test('loadImages: data URI passes through untouched', async () => {
  const uri = 'data:image/png;base64,AAAA';
  const out = await loadImages([uri]);
  if (out[0] !== uri) throw new Error('data URI should pass through');
});

await test('loadImages: bare base64 becomes jpeg data URI', async () => {
  const out = await loadImages(['aGVsbG8=']);
  if (out[0] !== 'data:image/jpeg;base64,aGVsbG8=') throw new Error(`got ${out[0]}`);
});

await test('loadImages: file path becomes data URI with right mime', async () => {
  const png = path.join(__dirname, 'fixtures', 'tiny.png');
  fs.mkdirSync(path.dirname(png), { recursive: true });
  fs.writeFileSync(png, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const out = await loadImages([png]);
  if (!out[0].startsWith('data:image/png;base64,')) throw new Error(`got ${out[0].slice(0, 30)}`);
  fs.rmSync(path.dirname(png), { recursive: true, force: true });
});

await test('loadImages: object form with base64 field', async () => {
  const out = await loadImages([{ base64: 'eA==' }]);
  if (out[0] !== 'data:image/jpeg;base64,eA==') throw new Error(`got ${out[0]}`);
});

await test('loadImages: missing file skipped silently', async () => {
  const out = await loadImages(['C:/definitely/not/here.png']);
  if (out.length !== 0) throw new Error('should skip missing file');
});

await test('describeImages: vision model transcribes, one block per image', async () => {
  const callChat = async (msgs, stream, cb, opts) => {
    const user = msgs[1];
    if (!user.images || !user.images.length) throw new Error('image not attached');
    if (!user.images[0].startsWith('data:image/')) throw new Error('not a data URI');
    return { content: 'A chart showing revenue rising from 10 to 20.' };
  };
  const out = await describeImages(callChat, ['data:image/png;base64,AAAA', 'data:image/png;base64,BBBB'], {});
  if (!out.includes('[Image 1]') || !out.includes('[Image 2]')) throw new Error('missing image blocks');
  if (!out.includes('revenue')) throw new Error('description missing');
});

// ---- AUX-17: loadImages source policy (SSRF, scheme, path, size) ----

await test('AUX-17 loopback/private/link-local URLs are rejected before any fetch', async () => {
  const reasons = [];
  const onReject = (reason) => reasons.push(reason);
  const urls = [
    'http://127.0.0.1:11434/api/tags',
    'http://localhost/x.png',
    'http://169.254.169.254/latest/meta-data',
    'http://10.0.0.5/x.png',
    'http://192.168.1.10/x.png',
    'http://172.16.0.1/x.png',
    'http://100.64.0.1/x.png',
    'http://[::1]:8080/x.png',
    'http://[::ffff:127.0.0.1]/x.png',
  ];
  for (const u of urls) {
    const out = await loadImages([u], { onReject });
    if (out.length) throw new Error(`accepted ${u}`);
  }
  if (reasons.length !== urls.length) throw new Error(`expected ${urls.length} rejects, got ${reasons.length}: ${reasons.join(' | ')}`);
});

await test('AUX-17 non-image schemes and bare words are rejected', async () => {
  const reasons = [];
  const onReject = (reason) => reasons.push(reason);
  const bad = ['file:///C:/Windows/win.ini', 'ftp://example.com/x.png', 'data:text/html;base64,AAAA', 'hello', 'README.md'];
  for (const s of bad) {
    const out = await loadImages([s], { onReject });
    if (out.length) throw new Error(`accepted ${s}`);
  }
  if (reasons.length !== bad.length) throw new Error(`expected ${bad.length} rejects, got ${reasons.length}: ${reasons.join(' | ')}`);
});

await test('AUX-17 local file outside cwd/tmp rejected; allowLocalFiles and {path} opt in', async () => {
  const outsidePng = path.join(__dirname, 'fixtures', 'outside.png');
  fs.mkdirSync(path.dirname(outsidePng), { recursive: true });
  fs.writeFileSync(outsidePng, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const prevCwd = process.cwd();
  try {
    process.chdir(os.tmpdir());
    const reasons = [];
    const none = await loadImages([outsidePng], { onReject: (r) => reasons.push(r) });
    if (none.length) throw new Error('file outside cwd/tmp was read');
    if (!reasons.some((r) => r.includes('outside cwd/tmp'))) throw new Error(`reason wrong: ${reasons.join(' | ')}`);
    const allowed = await loadImages([outsidePng], { allowLocalFiles: true });
    if (!(allowed[0] || '').startsWith('data:image/png;base64,')) throw new Error('allowLocalFiles did not load');
    const explicit = await loadImages([{ path: outsidePng }]);
    if (!(explicit[0] || '').startsWith('data:image/png;base64,')) throw new Error('explicit { path } did not load');
  } finally {
    process.chdir(prevCwd);
    fs.rmSync(path.dirname(outsidePng), { recursive: true, force: true });
  }
});

await test('AUX-17 tmp image loads; extension, size caps and data URIs are enforced', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-aux-img-'));
  try {
    const png = path.join(dir, 'pic.png');
    fs.writeFileSync(png, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    const okOut = await loadImages([png]);
    if (!(okOut[0] || '').startsWith('data:image/png;base64,')) throw new Error('tmp png not loaded');
    const txt = path.join(dir, 'notes.txt');
    fs.writeFileSync(txt, 'secret');
    const rejected = [];
    const noImg = await loadImages([txt], { onReject: (r) => rejected.push(r) });
    if (noImg.length) throw new Error('non-image extension read');
    if (!rejected.some((r) => r.includes('not an image extension'))) throw new Error(`reason wrong: ${rejected.join('|')}`);
    const capped = await loadImages([png], { maxBytes: 4, onReject: (r) => rejected.push(r) });
    if (capped.length) throw new Error('local size cap not enforced');
    const bigUri = await loadImages(['data:image/png;base64,' + 'A'.repeat(40)], { maxBytes: 4 });
    if (bigUri.length) throw new Error('data URI size cap not enforced');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

await test('AUX-17 object data/base64/url fields are validated', async () => {
  const reasons = [];
  const onReject = (r) => reasons.push(r);
  const r1 = await loadImages([{ data: 'data:text/html;base64,AAAA' }], { onReject });
  if (r1.length) throw new Error('non-image data URI accepted');
  const r2 = await loadImages([{ base64: 'not base64 !!' }], { onReject });
  if (r2.length) throw new Error('invalid base64 accepted');
  const r3 = await loadImages([{ url: 'http://127.0.0.1/x.png' }], { onReject });
  if (r3.length) throw new Error('loopback object url accepted');
  if (reasons.length !== 3) throw new Error(`expected 3 rejects, got ${reasons.join(' | ')}`);
  const okB64 = await loadImages([{ base64: 'eA==' }]);
  if (okB64[0] !== 'data:image/jpeg;base64,eA==') throw new Error('valid object base64 broken');
  const okData = await loadImages([{ data: 'data:image/png;base64,AAAA' }]);
  if (okData[0] !== 'data:image/png;base64,AAAA') throw new Error('valid object data broken');
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
