import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import PQueue from 'p-queue';
import Deepthink, { TraceStore } from '../../dist/index.js';
import { parseAnswer, answersMatch } from './parse.js';
import { csvEscape, parseCsvLine } from './csv.js';
import { signed } from './fmt.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..', 'benchmarks');
const RES = path.join(ROOT, 'results');
const TRACES = path.join(RES, 'traces');
fs.mkdirSync(RES, { recursive: true });
fs.mkdirSync(TRACES, { recursive: true });

function safeSlug(s) {
  return String(s || '').replace(/[^a-zA-Z0-9._-]/g, '_').replace(/\.{2,}/g, '_').slice(0, 100) || 'set';
}

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : def;
}

const SET = safeSlug(arg('set', 'freshSet'));
const DATA = path.resolve(ROOT, 'data', SET + '.jsonl');
if (!DATA.startsWith(path.join(ROOT, 'data') + path.sep)) throw new Error('invalid set name');
const MODEL = arg('model', process.env.BENCH_MODEL || 'gemma4:31b-cloud');
const CRITIQUE_MODEL = arg('verifier', process.env.BENCH_VERIFIER || 'deepseek-v4-flash:0731-cloud');
const DEPTH = Number(arg('depth', process.env.BENCH_DEPTH || '2'));
const CHECKS = Number(arg('checks', process.env.BENCH_CHECKS || '1'));
const LIMIT = Number(arg('limit', '0'));
const CONCURRENCY = Number(arg('concurrency', process.env.BENCH_CONCURRENCY || '2'));
const EVOLVED = arg('evolved', '');
const PLAIN_ONLY = process.argv.includes('--plain-only');
const DT_ONLY = process.argv.includes('--dt-only');

const problems = fs.readFileSync(DATA, 'utf-8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
for (let i = 0; i < problems.length; i++) if (!problems[i].prompt && problems[i].problem) problems[i].prompt = problems[i].problem;
const selected = LIMIT > 0 ? problems.slice(0, LIMIT) : problems;
const PLAIN_SYS = 'Solve the problem and put the final answer on a line starting with "ANSWER: ". For numbered choices, output the choice number only.';

async function runPlain(dt, item) {
  const t0 = Date.now();
  const r = await dt.callChat([{ role: 'system', content: PLAIN_SYS }, { role: 'user', content: item.prompt }], false, null, { think: false, autoSystemPrompt: false, options: { temperature: 0.2 } });
  const parsed = parseAnswer(r.content);
  return { answer: parsed[0] ?? null, candidates: parsed, raw: r.content, ms: Date.now() - t0, tokens: (r.promptTokens || 0) + (r.responseTokens || 0) };
}

async function runDeepThink(dt, item) {
  const trace = new TraceStore('flat', 500);
  const t0 = Date.now();
  const r = await dt.generate(item.prompt, { depth: DEPTH, checks: CHECKS, enableCode: true, _trace: trace, systemPrompt: PLAIN_SYS, ...(EVOLVED ? { evolvedApply: EVOLVED } : {}) });
  const text = typeof r === 'object' && r !== null ? JSON.stringify(r) : String(r);
  const evs = trace.toJSON();
  const tokens = evs.reduce((a, e) => a + (e.promptTokens || 0) + (e.responseTokens || 0), 0);
  const phases = {};
  for (let i = 0; i < evs.length; i++) phases[evs[i].phase] = (phases[evs[i].phase] || 0) + 1;
  const tracePath = path.resolve(TRACES, `${SET}-${safeSlug(item.id)}.json`);
  if (tracePath.startsWith(TRACES + path.sep)) {
    fs.writeFileSync(tracePath, JSON.stringify({ id: item.id, calls: evs.length, tokens, ms: Date.now() - t0, phases, events: evs }, null, 2), 'utf-8');
  }
  const parsed = parseAnswer(text);
  return { answer: parsed[0] ?? null, candidates: parsed, raw: text, ms: Date.now() - t0, tokens, calls: evs.length, phases };
}

const CSV = path.join(RES, SET + '.csv');
const csvHeader = 'id,kind,mode,answer,gold,ok,ms,tokens,calls,raw';
function loadDone() {
  if (!fs.existsSync(CSV)) return new Set();
  return new Set(fs.readFileSync(CSV, 'utf-8').split('\n').slice(1).filter(Boolean).map((l) => { const c = parseCsvLine(l); return c[0] + '|' + c[2]; }));
}

(async () => {
  const done = loadDone();
  const dt = new Deepthink(MODEL, [], { provider: 'ollama' });
  const queue = new PQueue({ concurrency: CONCURRENCY });
  const rows = [];
  selected.map((item) => queue.add(async () => {
    const out = { id: item.id, kind: item.kind, gold: item.reference ?? item.answer };
    if (!DT_ONLY && !done.has(item.id + '|plain')) {
      try { const p = await runPlain(dt, item); out.plain = p; out.plainOk = answersMatch(p.candidates ?? p.answer, out.gold); }
      catch (e) { out.plain = { error: e.message }; }
    }
    if (!PLAIN_ONLY && !done.has(item.id + '|dt')) {
      try { const d = await runDeepThink(dt, item); out.dt = d; out.dtOk = answersMatch(d.candidates ?? d.answer, out.gold); }
      catch (e) { out.dt = { error: e.message }; }
    }
    rows.push(out);
  }));
  await queue.onIdle();

  const lines = fs.existsSync(CSV) && fs.readFileSync(CSV, 'utf-8').trim() ? [] : [csvHeader];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (r.plain && !r.plain.error && !done.has(r.id + '|plain')) lines.push([r.id, r.kind, 'plain', csvEscape(r.plain.answer), csvEscape(r.gold), r.plainOk ? 1 : 0, r.plain.ms, r.plain.tokens, 1, csvEscape(r.plain.raw)].join(','));
    if (r.dt && !r.dt.error && !done.has(r.id + '|dt')) lines.push([r.id, r.kind, 'dt', csvEscape(r.dt.answer), csvEscape(r.gold), r.dtOk ? 1 : 0, r.dt.ms, r.dt.tokens, r.dt.calls ?? 1, csvEscape(r.dt.raw)].join(','));
  }
  if (lines.length) fs.appendFileSync(CSV, lines.join('\n') + '\n', 'utf-8');

  const allRows = fs.existsSync(CSV) ? fs.readFileSync(CSV, 'utf-8').split('\n').slice(1).filter(Boolean).map((l) => { const c = parseCsvLine(l); return { id: c[0], kind: c[1], mode: c[2], ok: c[5] === '1' }; }) : [];
  const pRows = allRows.filter((r) => r.mode === 'plain');
  const dRows = allRows.filter((r) => r.mode === 'dt');
  const pOk = pRows.filter((r) => r.ok).length;
  const dOk = dRows.filter((r) => r.ok).length;
  const summary = {
    model: MODEL, verifier: CRITIQUE_MODEL, depth: DEPTH, checks: CHECKS, date: new Date().toISOString(),
    plain: { n: pRows.length, correct: pOk, pct: pRows.length ? +((pOk / pRows.length) * 100).toFixed(1) : 0 },
    dt: { n: dRows.length, correct: dOk, pct: dRows.length ? +((dOk / dRows.length) * 100).toFixed(1) : 0 },
    delta: dRows.length && pRows.length ? +(((dOk / dRows.length) - (pOk / pRows.length)) * 100).toFixed(1) : 0,
  };
  fs.writeFileSync(path.join(RES, SET + '.summary.json'), JSON.stringify(summary, null, 2), 'utf-8');
  console.log(`[${SET}] plain ${pOk}/${pRows.length} (${summary.plain.pct}%) | dt ${dOk}/${dRows.length} (${summary.dt.pct}%) | delta ${signed(summary.delta, 1)} pts`);
  dt.destroy();
  process.exit(0);
})().catch((e) => { console.error(`[${SET}] fatal:`, e); process.exit(1); });