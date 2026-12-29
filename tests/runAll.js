// test runner — runs every pure test_*.js file in this folder.
// live tests (real LLM / proxy daemon) are skipped unless DEEPTHINK_LIVE=1
// or --live is passed, so `npm test` passes on a machine with no ollama.
'use strict';

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { spawn } from 'child_process';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

// these talk to a live model or the proxy daemon
const LIVE_TESTS = new Set(['test_effortProxy.js', 'test_integration.js', 'test_proxy.js']);
// pure tests that are not named test_*.js (scripts assertions + the proof
// workflow suite, which is a .ts file run via node's type stripping)
const EXTRA_PURE = [
  path.join(ROOT, 'scripts', 'evalSymbolic.test.js'),
  path.join(ROOT, 'scripts', 'benchmarks', 'grading.test.js'),
  path.join(__dirname, 'proofWorkflow.test.ts'),
];
const LIVE = process.env.DEEPTHINK_LIVE === '1' || process.argv.includes('--live');

const discovered = fs.readdirSync(__dirname)
  .filter((f) => f.startsWith('test_') && f.endsWith('.js'))
  .sort();
const pure = discovered.filter((f) => !LIVE_TESTS.has(f));
const live = discovered.filter((f) => LIVE_TESTS.has(f));

const files = [
  ...pure.map((f) => ({ name: f, file: path.join(__dirname, f) })),
  ...EXTRA_PURE.filter((p) => fs.existsSync(p)).map((p) => ({ name: path.relative(ROOT, p).replace(/\\/g, '/'), file: p })),
];
const skipped = LIVE ? [] : live;
if (LIVE) files.push(...live.map((f) => ({ name: f, file: path.join(__dirname, f) })));

if (!files.length) {
  console.error('No test files found in', __dirname);
  process.exit(1);
}

const env = { ...process.env, DEEPTHINK_TEST_MODEL: process.env.DEEPTHINK_TEST_MODEL || 'gemma4:31b-cloud' };

async function runOne(file) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const proc = spawn(process.execPath, [file], { env, stdio: 'inherit' });
    proc.on('close', (code) => {
      const ms = Date.now() - t0;
      resolve({ file, code, ms });
    });
    proc.on('error', (e) => resolve({ file, code: 1, ms: Date.now() - t0, error: e.message }));
  });
}

const results = [];
for (const f of files) {
  console.log(`\n========== ${f.name} ==========`);
  const r = await runOne(f.file);
  results.push({ name: f.name, ...r });
}

console.log('\n========== TEST SUMMARY ==========');
let pass = 0, fail = 0;
for (const r of results) {
  const status = r.code === 0 ? 'PASS' : 'FAIL';
  if (r.code === 0) pass++; else fail++;
  console.log(`  [${status}] ${r.name} (${r.ms}ms)`);
}
for (const f of skipped) {
  console.log(`  [SKIP] ${f} (live LLM/proxy test — set DEEPTHINK_LIVE=1 or pass --live to run)`);
}
console.log(`\nTotal: ${pass} pass, ${fail} fail, ${skipped.length} skipped`);
process.exit(fail === 0 ? 0 : 1);
