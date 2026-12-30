import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import PQueue from 'p-queue';
import Deepthink, { TraceStore, runPythonSandbox } from '../../dist/index.js';
import { verify, isUngradedRow } from './verify.js';
import { csvEscape, parseCsvLine } from './csv.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..', 'benchmarks');
const DATA = path.join(ROOT, 'data');
const RES = path.join(ROOT, 'results');

function safeSlug(s) {
  return String(s || 'item').replace(/[^a-zA-Z0-9._-]/g, '_').replace(/\.{2,}/g, '_').slice(0, 100) || 'item';
}

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : def;
}

const MODEL = arg('model', process.env.BENCH_MODEL || 'gemma4:31b-cloud');
const CRITIQUE_MODEL = arg('verifier', process.env.BENCH_VERIFIER || 'deepseek-v4-flash:0731-cloud');
const DEPTH = Number(arg('depth', process.env.BENCH_DEPTH || '2'));
const CHECKS = Number(arg('checks', process.env.BENCH_CHECKS || '2'));
const CHECK_STYLE = arg('checkStyle', 'full');
const CONCURRENCY = Number(arg('concurrency', process.env.BENCH_CONCURRENCY || '2'));
const LIMIT = Number(arg('limit', '0'));
const PLAN_FILTER = arg('plan', '').split(',').map((s) => s.trim()).filter(Boolean);
const FRESH = process.argv.includes('--fresh');

const EXACT_SUFFIX = '\n\nExpress the final answer in exact form (integers, fractions, radicals, pi, e, powers; no decimal approximations) on the last line in brackets, e.g. [42] or [sqrt(2)/2].';

const BENCH_PLAN = [
  { bench: 'aime-2024-I', file: 'aime-2024-I.jsonl', label: 'AIME 2024 I', limit: 5, exact: true },
  { bench: 'aime-2024-II', file: 'aime-2024-II.jsonl', label: 'AIME 2024 II', limit: 5, exact: true },
  { bench: 'aime-2023-I', file: 'aime-2023-I.jsonl', label: 'AIME 2023 I', limit: 5, exact: true },
  { bench: 'usamo-2024', file: 'usamo-2024.jsonl', label: 'USAMO 2024', limit: 6, exact: true },
  { bench: 'imo-2024', file: 'imo-2024.jsonl', label: 'IMO 2024', limit: 6, exact: true },
  { bench: 'integration-bee', file: 'integrationBee.jsonl', label: 'Integration Bee', limit: 2, exact: true },
  { bench: 'mbpp', file: 'mbpp.jsonl', label: 'MBPP', limit: 5, exact: false },
];

function loadBench(name) {
  const fn = name.endsWith('.jsonl') ? name : name + '.jsonl';
  const fp = path.resolve(DATA, path.basename(fn));
  if (!fp.startsWith(DATA + path.sep) || !fs.existsSync(fp)) throw new Error(`missing ${fp}`);
  return fs.readFileSync(fp, 'utf-8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

function buildPrompt(row, exact) {
  return row.kind === 'int-definite' || row.kind === 'int-indefinite' || exact ? row.problem + EXACT_SUFFIX : row.problem;
}

function mbppName(row) {
  return (row.tests || [])[0]?.match(/assert\s+(\w+)\s*\(/)?.[1] || '';
}

function codeFromText(text) {
  if (!text) return '';
  const s = String(text);
  const fence = s.match(/```(?:python)?\s*\n([\s\S]*?)```/);
  return fence ? fence[1] : s.replace(/\[\s*[^\]]*\s*\]\s*$/m, '').trim();
}

async function verifyCode(row, modelText) {
  const code = codeFromText(modelText);
  if (!code) return { ok: false, reason: 'no code found' };
  const tests = row.tests || [];
  const runs = [[row.test_setup || '', code, ...tests].join('\n')];
  const defName = code.match(/def\s+(\w+)/)?.[1];
  const wantName = mbppName(row);
  if (defName && wantName && defName !== wantName) {
    runs.push([row.test_setup || '', code, ...tests.map((t) => t.split(wantName).join(defName))].join('\n'));
  }
  let lastErr = 'tests failed';
  for (let i = 0; i < runs.length; i++) {
    try { await runPythonSandbox(runs[i]); return { ok: true, reason: 'tests pass' }; }
    catch (e) { lastErr = String(e.message || e).slice(0, 80); }
  }
  return { ok: false, reason: lastErr };
}

async function withTimeout(fn, ms) {
  let timer;
  try {
    return await Promise.race([fn(), new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`timeout after ${ms}ms`)), ms); })]);
  } finally {
    clearTimeout(timer);
  }
}

async function withRetry(fn, label = 'call', attempts = 5, timeoutMs = 15 * 60_000) {
  let lastErr = null;
  for (let i = 0; i < attempts; i++) {
    try { return await withTimeout(fn, timeoutMs); }
    catch (e) {
      lastErr = e;
      const wait = 1000 * Math.pow(2, i);
      console.log(`    [retry ${i + 1}/${attempts}] ${label}: ${e.message?.slice(0, 80) || e}. wait ${wait}ms`);
      await new Promise((r) => setTimeout(r, wait));
    }
  }
  throw lastErr;
}

async function chatPlain(client, prompt) {
  const r = await withRetry(() => client.chat({ model: MODEL, messages: [{ role: 'user', content: prompt + '\n\nGive only the final answer.' }], stream: false }), 'chatPlain');
  return r?.content || '';
}

async function runOnce(dt, prompt, opts = {}) {
  const myTrace = new TraceStore('flat', 500);
  const r = await withRetry(() => dt.generate(prompt, { depth: DEPTH, checks: CHECKS, checkStyle: CHECK_STYLE, answerFormat: 'bracket', _trace: myTrace, ...opts }), 'dt.generate');
  const answer = typeof r === 'string' ? r : (r && typeof r === 'object' ? (r.answer || r.output || r.content || r.text || r.result || JSON.stringify(r)) : String(r));
  return { answer, trace: myTrace };
}

function verifyAnswer(plan, row, modelText) {
  return plan.bench === 'mbpp' ? verifyCode(row, modelText) : verify({ row, modelText });
}

function traceStats(store) {
  if (!store || !store.size) return { calls: 0, tokIn: 0, tokOut: 0, llmMs: 0, errors: 0, checks: 0, revisions: 0, phases: {} };
  let tokIn = 0;
  let tokOut = 0;
  let llmMs = 0;
  let errors = 0;
  let checks = 0;
  let revisions = 0;
  const phases = {};
  for (let i = 0; i < store.events.length; i++) {
    const e = store.events[i];
    tokIn += e.promptTokens || 0;
    tokOut += e.responseTokens || 0;
    llmMs += e.latencyMs || 0;
    if (e.status !== 'ok') errors++;
    if (e.phase === 'checks') checks++;
    if (e.phase === 'revise') revisions++;
    phases[e.phase] = (phases[e.phase] || 0) + 1;
  }
  return { calls: store.events.length, tokIn, tokOut, llmMs, errors, checks, revisions, phases };
}

async function processOne(plain, dt, plan, row) {
  const isCode = plan.bench === 'mbpp';
  const name = mbppName(row);
  let prompt = buildPrompt(row, plan.exact);
  if (isCode && name) prompt += `\n\nDefine a function named \`${name}\` and nothing else.`;
  const traceDir = path.join(RES, 'traces');

  let plainA = '';
  let pSec = 0;
  let pOk = 0;
  let pVerify = { ok: false, reason: 'no run' };
  try {
    const t0 = Date.now();
    plainA = await chatPlain(plain, prompt);
    pSec = (Date.now() - t0) / 1000;
    pVerify = await verifyAnswer(plan, row, plainA);
    pOk = pVerify.ok ? 1 : 0;
  } catch (e) {
    plainA = `ERR: ${e.message}`;
    pVerify = { ok: false, reason: e.message };
  }

  let dtA = '';
  let dSec = 0;
  let dOk = 0;
  let dVerify = { ok: false, reason: 'no run' };
  let tr = traceStats(null);
  try {
    const t0 = Date.now();
    const once = await runOnce(dt, prompt, isCode ? { answerFormat: undefined } : {});
    dtA = once.answer;
    dSec = (Date.now() - t0) / 1000;
    dVerify = await verifyAnswer(plan, row, dtA);
    dOk = dVerify.ok ? 1 : 0;
    tr = traceStats(once.trace);
    if (once.trace?.size) {
      fs.mkdirSync(traceDir, { recursive: true });
      const traceFile = path.resolve(traceDir, `${safeSlug(plan.bench)}_${safeSlug(row.id)}.json`);
      if (traceFile.startsWith(traceDir + path.sep)) {
        fs.writeFileSync(traceFile, JSON.stringify({ row: { id: row.id, problem: row.problem }, answer: dtA, trace: once.trace.toJSON() }, null, 2), 'utf-8');
      }
    }
  } catch (e) {
    dtA = `ERR: ${e.message}`;
    dVerify = { ok: false, reason: e.message };
  }
  const revised = tr.revisions > 0;
  return { plainA, pSec, pOk, pVerify, dtA, dSec, dOk, dVerify, tr, revised, corrected: revised && dOk === 1 };
}

const pct = (n, d) => (d ? ((100 * n) / d).toFixed(1) + '%' : '0.0%');
const fmtK = (n) => (n >= 1000 ? (n / 1000).toFixed(1) + 'k' : String(n));

function renderTable(perBench, coding, critique) {
  const lines = [
    `# Deepthink vs Plain Ollama — ${MODEL} (d=${DEPTH}, c=${CHECKS}, checks=${CHECK_STYLE}, verifier=${CRITIQUE_MODEL})`,
    '',
    '| Benchmark | n | Plain | Deepthink | Delta | dt calls (tok) | dt errors | self-corrected |',
    '|---|---:|---:|---:|---:|---:|---:|---:|',
  ];
  for (let i = 0; i < perBench.length; i++) {
    const b = perBench[i];
    const graded = Math.max(0, b.total - (b.ungraded || 0));
    const delta = graded ? b.dOk - b.pOk : 0;
    lines.push(`| ${b.label}${b.ungraded ? ` (${b.ungraded} ungraded proof)` : ''} | ${b.total} | ${graded ? pct(b.pOk, graded) : 'n/a'} | ${graded ? pct(b.dOk, graded) : 'n/a'} | ${delta > 0 ? '+' : ''}${delta} | ${b.dtCalls} (${fmtK(b.dtTok)}) | ${b.dtErrors} | ${b.corrected}/${graded || 1} |`);
  }
  if (coding) {
    const pt = critique?.scores?.plain?.parsed?.total ?? '?';
    const dtTot = critique?.scores?.dt?.parsed?.total ?? '?';
    lines.push(`| Coding (critique) | 1 | total=${pt}/50 | total=${dtTot}/50 | ${typeof pt === 'number' && typeof dtTot === 'number' ? dtTot - pt : 'n/a'} | n/a | n/a | n/a |`);
  }
  lines.push('');
  return lines.join('\n');
}

async function runCoding(dt, plain, opts = {}) {
  const specRow = JSON.parse(fs.readFileSync(path.join(DATA, 'coding.jsonl'), 'utf-8').split('\n').filter(Boolean)[0]);
  const plainPath = path.join(RES, 'coding', 'plain.html');
  const dtPath = path.join(RES, 'coding', 'dt.html');
  const HTML_SYS = 'Write one self-contained HTML file inside a single code block. No commentary.';
  let plainHtml = '';
  let pSec = 0;
  if (fs.existsSync(plainPath) && opts.htmlOnly) plainHtml = fs.readFileSync(plainPath, 'utf-8');
  else {
    const t0 = Date.now();
    try { plainHtml = (await withRetry(() => plain.chat({ model: MODEL, messages: [{ role: 'system', content: HTML_SYS }, { role: 'user', content: specRow.spec }], stream: false }), 'coding.plain'))?.content || ''; }
    catch (e) { plainHtml = `ERR: ${e.message}`; }
    pSec = (Date.now() - t0) / 1000;
    fs.writeFileSync(plainPath, plainHtml, 'utf-8');
  }
  let dtHtml = '';
  let dSec = 0;
  let tr = traceStats(null);
  if (fs.existsSync(dtPath) && opts.htmlOnly) dtHtml = fs.readFileSync(dtPath, 'utf-8');
  else {
    const t1 = Date.now();
    const myTrace = new TraceStore('flat', 500);
    try {
      const out = await withRetry(() => dt.generate(specRow.spec, { depth: DEPTH, checks: CHECKS, checkStyle: CHECK_STYLE, systemPrompt: HTML_SYS, autoSystemPrompt: true, _trace: myTrace }), 'coding.dt');
      dtHtml = typeof out === 'string' ? out : (out && (out.answer || out.output || out.content || out.text || out.result)) || '';
    } catch (e) { dtHtml = `ERR: ${e.message}`; }
    dSec = (Date.now() - t1) / 1000;
    tr = traceStats(myTrace);
    if (myTrace.size) {
      fs.mkdirSync(path.join(RES, 'traces'), { recursive: true });
      fs.writeFileSync(path.join(RES, 'traces', 'coding.json'), JSON.stringify({ answer: dtHtml, trace: myTrace.toJSON() }, null, 2), 'utf-8');
    }
    fs.writeFileSync(dtPath, dtHtml, 'utf-8');
  }
  const cPath = path.join(RES, 'coding', 'critique.json');
  let critiqueData = null;
  if (opts.htmlOnly && fs.existsSync(cPath)) critiqueData = JSON.parse(fs.readFileSync(cPath, 'utf-8'));
  else {
    const { spawnSync } = await import('node:child_process');
    const c = spawnSync(process.execPath, ['scripts/benchmarks/critique.js'], { encoding: 'utf-8', cwd: path.resolve(__dirname, '..', '..'), env: { ...process.env, BENCH_VERIFIER: CRITIQUE_MODEL } });
    if (c.status === 0) process.stdout.write(c.stdout);
    critiqueData = fs.existsSync(cPath) ? JSON.parse(fs.readFileSync(cPath, 'utf-8')) : null;
  }
  return { plain_bytes: plainHtml.length, dt_bytes: dtHtml.length, plain_seconds: pSec, dt_seconds: dSec, tr, critique: critiqueData };
}

async function main() {
  fs.mkdirSync(RES, { recursive: true });
  fs.mkdirSync(path.join(RES, 'coding'), { recursive: true });
  const csvPath = path.join(RES, 'all.csv');
  const done = new Set();
  const prevRows = new Map();
  let csvNeedsHeader = true;
  if (fs.existsSync(csvPath)) {
    const lines = fs.readFileSync(csvPath, 'utf-8').split('\n').filter(Boolean);
    if (lines[0]?.startsWith('bench,id,')) {
      csvNeedsHeader = false;
      for (let i = 1; i < lines.length; i++) {
        const cols = parseCsvLine(lines[i]);
        if (cols.length >= 2) { const key = `${cols[0]}|${cols[1]}`; done.add(key); prevRows.set(key, cols); }
      }
    }
  }
  if (FRESH) done.clear();
  const codingDone = [...done].some((k) => k.startsWith('coding|'));
  const codingHtmlDone = fs.existsSync(path.join(RES, 'coding', 'plain.html')) && fs.existsSync(path.join(RES, 'coding', 'dt.html'));
  const csvFp = fs.openSync(csvPath, 'a');
  if (csvNeedsHeader) fs.writeSync(csvFp, 'bench,id,gold,plain_answer,plain_correct,dt_answer,dt_correct,plain_codeexec_ok,dt_codeexec_ok,plain_s,dt_s,dt_calls,dt_tok_in,dt_tok_out,dt_llm_s,dt_errors,dt_checks,dt_revisions,dt_revised,dt_corrected\n');

  const dt = new Deepthink(MODEL, [], { provider: 'ollama' }, Infinity, CRITIQUE_MODEL, { adaptiveConcurrency: true, traceMode: 'flat' });
  const plain = dt.buildClient(null);
  const perBench = [];
  const queue = new PQueue({ concurrency: CONCURRENCY });

  for (let i = 0; i < BENCH_PLAN.length; i++) {
    const plan = BENCH_PLAN[i];
    if (PLAN_FILTER.length && !PLAN_FILTER.includes(plan.bench)) continue;
    const items = loadBench(plan.file);
    const slice = plan.limit > 0 ? items.slice(0, plan.limit) : items;
    if (LIMIT > 0) slice.length = Math.min(slice.length, LIMIT);
    let pOk = 0;
    let dOk = 0;
    let pExec = 0;
    let dExec = 0;
    let dtCalls = 0;
    let dtTok = 0;
    let dtErrors = 0;
    let corrected = 0;
    const todo = slice.filter((row) => !done.has(`${plan.bench}|${row.id}`));
    for (let j = 0; j < slice.length; j++) {
      const c = prevRows.get(`${plan.bench}|${slice[j].id}`);
      if (!c || FRESH) continue;
      if (c[4] === '1') pOk++;
      if (c[6] === '1') dOk++;
      if (c[7] === '1') pExec++;
      if (c[8] === '1') dExec++;
      dtCalls += Number(c[11]) || 0;
      dtTok += (Number(c[12]) || 0) + (Number(c[13]) || 0);
      if (c[19] === '1') corrected++;
    }
    await queue.addAll(todo.map((row) => async () => {
      const r = await processOne(plain, dt, plan, row);
      pOk += r.pOk; dOk += r.dOk;
      if (r.pVerify.ok) pExec++;
      if (r.dVerify.ok) dExec++;
      dtCalls += r.tr.calls; dtTok += r.tr.tokIn + r.tr.tokOut; dtErrors += r.tr.errors;
      if (r.corrected) corrected++;
      fs.writeSync(csvFp, [plan.bench, row.id, csvEscape(row.answer || ''), csvEscape(r.plainA), r.pOk, csvEscape(r.dtA), r.dOk, r.pVerify.ok ? 1 : 0, r.dVerify.ok ? 1 : 0, r.pSec.toFixed(1), r.dSec.toFixed(1), r.tr.calls, r.tr.tokIn, r.tr.tokOut, (r.tr.llmMs / 1000).toFixed(1), r.tr.errors, r.tr.checks, r.tr.revisions, r.revised ? 1 : 0, r.corrected ? 1 : 0].join(',') + '\n');
      done.add(`${plan.bench}|${row.id}`);
    }));
    perBench.push({ bench: plan.bench, label: plan.label, total: slice.length, ungraded: slice.filter(isUngradedRow).length, pOk, dOk, pExecOk: pExec, dExecOk: dExec, dtCalls: Math.round(dtCalls / Math.max(1, slice.length)), dtTok: Math.round(dtTok / Math.max(1, slice.length)), dtErrors, corrected });
  }
  fs.closeSync(csvFp);

  let coding;
  if (codingDone && !FRESH) {
    const cPath = path.join(RES, 'coding', 'critique.json');
    let cached = null;
    try { if (fs.existsSync(cPath)) cached = JSON.parse(fs.readFileSync(cPath, 'utf-8')); } catch {}
    coding = { plain_bytes: 0, dt_bytes: 0, plain_seconds: 0, dt_seconds: 0, tr: traceStats(null), critique: cached };
  } else {
    coding = await runCoding(dt, plain, { htmlOnly: codingHtmlDone && !FRESH });
  }
  if (!codingDone || FRESH) {
    fs.appendFileSync(csvPath, ['coding', 'gravity-sandbox', 'N/A', csvEscape(`bytes=${coding.plain_bytes}`), 'N/A', csvEscape(`bytes=${coding.dt_bytes}`), 'N/A', 'N/A', 'N/A', coding.plain_seconds.toFixed(1), coding.dt_seconds.toFixed(1), coding.tr.calls, coding.tr.tokIn, coding.tr.tokOut, (coding.tr.llmMs / 1000).toFixed(1), coding.tr.errors, coding.tr.checks, coding.tr.revisions, 'N/A', 'N/A'].join(',') + '\n');
  }
  fs.writeFileSync(path.join(RES, 'all.summary.json'), JSON.stringify({ model: MODEL, verifier_model: CRITIQUE_MODEL, depth: DEPTH, checks: CHECKS, rows: perBench, coding }, null, 2));
  const table = renderTable(perBench, coding, coding.critique);
  fs.writeFileSync(path.join(RES, 'all.table.md'), table + '\n');
  console.log('\n' + table);
  dt.destroy();
}

main().catch((e) => { console.error('FATAL:', e); process.exit(1); });