import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import PQueue from 'p-queue';
import Deepthink, { TraceStore } from '../../dist/index.js';
import { evalSymbolicMatch } from '../../dist/thinking/safeMath.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..', 'benchmarks');
const DATA = path.join(ROOT, 'data');
const OUT = path.join(ROOT, 'results', 'putnam-diag');
fs.mkdirSync(OUT, { recursive: true });

function safeSlug(s) {
  return String(s || '').replace(/[^a-zA-Z0-9._-]/g, '_').replace(/\.{2,}/g, '_').slice(0, 100) || 'item';
}

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : def;
}

const MODEL = arg('model', process.env.BENCH_MODEL || 'gemma4:31b-cloud');
const SET = safeSlug(arg('set', 'putnam-2025.jsonl'));
const dataFile = path.resolve(DATA, SET);
if (!dataFile.startsWith(DATA + path.sep)) throw new Error('invalid set path');
const DEPTH = Number(arg('depth', process.env.BENCH_DEPTH || '2'));
const CHECKS = Number(arg('checks', process.env.BENCH_CHECKS || '2'));
const CONCURRENCY = Number(arg('concurrency', process.env.BENCH_CONCURRENCY || '2'));
const items = fs.readFileSync(dataFile, 'utf-8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

function normalizeMath(s) {
  let t = String(s || '');
  for (let i = 0; i < 3; i++) {
    const n = t.replace(/\\frac\{([^{}]*)\}\{([^{}]*)\}/g, (_m, a, b) => `${a}/${b}`);
    if (n === t) break;
    t = n;
  }
  return t.replace(/\\pi\b/g, 'π').replace(/\\cdot\b/g, '·').replace(/\\times\b/g, '×').replace(/\\pm\b/g, '±').replace(/\\le\b|\\leq\b|\\leqslant\b/g, '≤').replace(/\\ge\b|\\geq\b|\\geqslant\b/g, '≥').replace(/\\ne\b|\\neq\b/g, '≠').replace(/\\infty\b/g, '∞').replace(/\\sqrt\{([^{}]*)\}/g, 'sqrt($1)').replace(/\\ldots\b|\\dots\b|\\cdots\b/g, '...').replace(/\\text\{([^{}]*)\}/g, '$1').replace(/\\left\b|\\right\b/g, '').replace(/\\quad\b|\\qquad\b/g, ' ').replace(/\\[,;!]/g, ' ').replace(/\\[a-zA-Z]+\b/g, '').replace(/[{}$_]/g, '').replace(/\s+/g, ' ');
}

function scoreOne(item, text) {
  const t = normalizeMath(String(text || '').trim()).toLowerCase().replace(/\s+/g, '');
  if (item.kind === 'deduction') {
    const refs = Array.isArray(item.answer) ? item.answer : [item.answer];
    return { ok: refs.some((r) => t.includes(String(r).toLowerCase().replace(/\s+/g, ''))) ? 1 : 0, ref: refs.join(' | ') };
  }
  const ref = typeof item.answer === 'object' ? item.answer.a0 : Number(item.answer);
  const nums = (t.match(/-?\d+(?:\.\d+)?/g) || []).map(Number);
  const tol = 0.01;
  let ok = nums.some((v) => (ref === 0 ? Math.abs(v) <= tol : Math.abs(v - ref) / Math.abs(ref) <= tol)) ? 1 : 0;
  if (!ok && evalSymbolicMatch(text, ref, tol)) ok = 1;
  return { ok, ref, nums };
}

async function withRetry(fn, _label, attempts = 5, timeoutMs = 15 * 60_000) {
  let lastErr = null;
  for (let i = 0; i < attempts; i++) {
    let timer;
    try {
      return await Promise.race([fn(), new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`timeout ${timeoutMs}ms`)), timeoutMs); })]);
    } catch (e) {
      lastErr = e;
      await new Promise((r) => setTimeout(r, 1000 * Math.pow(2, i)));
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr;
}

const queue = new PQueue({ concurrency: CONCURRENCY });
const dt = new Deepthink(MODEL, [], { provider: 'ollama' }, Infinity, 'deepseek-v4-flash:0731-cloud', { adaptiveConcurrency: true, traceMode: 'flat' });
const plain = dt.buildClient(null);

(async () => {
  const rows = [];
  let pOk = 0;
  let dOk = 0;
  await queue.addAll(items.map((item) => async () => {
    const myTrace = new TraceStore('flat', 500);
    let plainA = '';
    let dtA = '';
    let pSec = 0;
    let dSec = 0;
    let pErr = '';
    let dErr = '';
    try { const t1 = Date.now(); plainA = (await withRetry(() => plain.chat({ model: MODEL, messages: [{ role: 'user', content: item.problem }], stream: false }), 'plain'))?.content || ''; pSec = (Date.now() - t1) / 1000; } catch (e) { pErr = String(e.message || e); }
    try { const t2 = Date.now(); const r = await withRetry(() => dt.generate(item.problem, { depth: DEPTH, checks: CHECKS, checkStyle: 'full', _trace: myTrace }), 'dt'); dtA = typeof r === 'string' ? r : (r && (r.answer || r.output || r.content || r.text || r.result)) || ''; dSec = (Date.now() - t2) / 1000; } catch (e) { dErr = String(e.message || e); }
    const ps = scoreOne(item, plainA);
    const ds = scoreOne(item, dtA);
    pOk += ps.ok;
    dOk += ds.ok;
    const row = { id: item.id, kind: item.kind, ref: ps.ref, plain: { ok: ps.ok, sec: pSec, err: pErr, output: plainA }, dt: { ok: ds.ok, sec: dSec, err: dErr, output: dtA, trace: myTrace.toJSON() } };
    rows.push(row);
    const outFile = path.resolve(OUT, `${safeSlug(item.id)}.json`);
    if (outFile.startsWith(OUT + path.sep)) fs.writeFileSync(outFile, JSON.stringify(row, null, 2), 'utf-8');
  }));
  fs.writeFileSync(path.join(OUT, 'summary.json'), JSON.stringify({ set: SET, model: MODEL, depth: DEPTH, checks: CHECKS, plain: { ok: pOk, total: items.length }, dt: { ok: dOk, total: items.length }, rows: rows.map((r) => ({ id: r.id, kind: r.kind, ref: r.ref, plainOk: r.plain.ok, dtOk: r.dt.ok, plainSec: r.plain.sec, dtSec: r.dt.sec })) }, null, 2), 'utf-8');
  console.log(`[putnamDiag] plain ${pOk}/${items.length} | dt ${dOk}/${items.length}`);
  dt.destroy();
  process.exit(0);
})().catch((e) => { console.error('[putnamDiag] fatal:', e); process.exit(1); });