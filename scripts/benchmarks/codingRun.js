import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import Deepthink from '../../dist/index.js';
import { csvEscape, parseCsvLine } from './csv.js';
import { extractJson } from './json.js';
import { signed } from './fmt.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..', 'benchmarks');
const RES = path.join(ROOT, 'results');
const FILES = path.join(RES, 'codinggen');
fs.mkdirSync(FILES, { recursive: true });

function safeSlug(s) {
  return String(s || '').replace(/[^a-zA-Z0-9._-]/g, '_').replace(/\.{2,}/g, '_').slice(0, 100) || 'set';
}

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : def;
}

const SET = safeSlug(arg('set', 'coding2'));
const DATA = path.resolve(ROOT, 'data', SET + '.jsonl');
if (!DATA.startsWith(path.join(ROOT, 'data') + path.sep)) throw new Error('invalid set name');
const MODEL = arg('model', process.env.BENCH_MODEL || 'gemma4:31b-cloud');
const CRITIQUE_MODEL = arg('verifier', process.env.BENCH_VERIFIER || 'deepseek-v4-flash:0731-cloud');
const DEPTH = Number(arg('depth', '3'));
const CHECKS = Number(arg('checks', '2'));
const LIMIT = Number(arg('limit', '0'));
const PLAIN_ONLY = process.argv.includes('--plain-only');
const DT_ONLY = process.argv.includes('--dt-only');

const specs = fs.readFileSync(DATA, 'utf-8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const selected = LIMIT > 0 ? specs.slice(0, LIMIT) : specs;
const SYS = 'Write one self-contained HTML file inside === FILE: index.html === ... === END ===. No external network calls, no placeholders, no prose.';
const userPrompt = (specText) => `Implement this spec as one self-contained HTML file:\n\n${specText}`;

function extractHtml(text) {
  if (!text) return '';
  const m = String(text).match(/===\s*FILE:\s*index\.html\s*===\s*([\s\S]*?)\s*===\s*END\s*===/i);
  if (m) return m[1].trim();
  const fb = String(text).match(/```(?:html)?\s*([\s\S]*?)```/i);
  if (fb) return fb[1].trim();
  const dt = String(text).match(/<!doctype[\s\S]*?<\/html>/i);
  return dt ? dt[0] : String(text).trim();
}

async function runPlain(dt, spec) {
  const t0 = Date.now();
  const r = await dt.callChat([{ role: 'system', content: SYS }, { role: 'user', content: userPrompt(spec.spec) }], false, null, { think: false, autoSystemPrompt: false, options: { temperature: 0.2 } });
  return { html: extractHtml(r.content), ms: Date.now() - t0, tokens: (r.promptTokens || 0) + (r.responseTokens || 0) };
}

async function runDeepThink(dt, spec) {
  const t0 = Date.now();
  const out = await dt.generate(userPrompt(spec.spec), { depth: DEPTH, checks: CHECKS, systemPrompt: SYS });
  const text = typeof out === 'string' ? out : (out && (out.answer || out.output || out.content || out.text || out.result)) || '';
  return { html: extractHtml(text), ms: Date.now() - t0, tokens: 0 };
}

const JUDGE_SYS = 'Score this HTML file 1-10 integers on correctness, completeness, code_quality, ux, and perf. JSON only: {"correctness":N,"completeness":N,"code_quality":N,"ux":N,"perf":N,"total":N,"notes":"..."}';

async function critique(dt, spec, html, mode) {
  const t0 = Date.now();
  const r = await dt.callChat(
    [{ role: 'system', content: JUDGE_SYS }, { role: 'user', content: `Spec id: ${spec.id}\n\n\`\`\`html\n${html.slice(0, 60_000)}\n\`\`\`` }],
    false, null, { model: CRITIQUE_MODEL, think: false, autoSystemPrompt: false, options: { temperature: 0.1, num_predict: 400 } }
  );
  const j = extractJson(r.content);
  if (!j) return { mode, error: 'unparseable critique', ms: Date.now() - t0 };
  const vals = ['correctness', 'completeness', 'code_quality', 'ux', 'perf'].map((a) => Math.round(Number(j[a]) || 0));
  const total = Math.round(Number(j.total) || vals.reduce((x, y) => x + y, 0));
  const minAxis = Math.min(...vals);
  return { mode, total, axes: vals, minAxis, pass: total >= 42 && minAxis >= 6, notes: String(j.notes || ''), ms: Date.now() - t0 };
}

const CSV = path.join(RES, SET + '.csv');
const csvHeader = 'id,mode,pass,total,min_axis,correctness,completeness,code_quality,ux,perf,html_chars,ms,notes';
function loadDone() {
  if (!fs.existsSync(CSV)) return new Set();
  return new Set(fs.readFileSync(CSV, 'utf-8').split('\n').slice(1).filter(Boolean).map((l) => { const c = parseCsvLine(l); return c[0] + '|' + c[1]; }));
}

function writeOut(id, mode, html) {
  const target = path.resolve(FILES, `${SET}-${safeSlug(id)}-${mode}.html`);
  if (target.startsWith(FILES + path.sep)) fs.writeFileSync(target, html, 'utf-8');
}

(async () => {
  const done = loadDone();
  const dt = new Deepthink(MODEL, [], { provider: 'ollama' });
  const rows = [];
  for (let i = 0; i < selected.length; i++) {
    const spec = selected[i];
    const out = { id: spec.id };
    if (!DT_ONLY && !done.has(spec.id + '|plain')) {
      try { const p = await runPlain(dt, spec); writeOut(spec.id, 'plain', p.html); out.plain = { ...p, ...(await critique(dt, spec, p.html, 'plain')) }; }
      catch (e) { out.plain = { error: e.message }; }
    }
    if (!PLAIN_ONLY && !done.has(spec.id + '|dt')) {
      try { const d = await runDeepThink(dt, spec); writeOut(spec.id, 'dt', d.html); out.dt = { ...d, ...(await critique(dt, spec, d.html, 'dt')) }; }
      catch (e) { out.dt = { error: e.message }; }
    }
    rows.push(out);
  }
  const lines = fs.existsSync(CSV) && fs.readFileSync(CSV, 'utf-8').trim() ? [] : [csvHeader];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    for (const mode of ['plain', 'dt']) {
      const m = r[mode];
      if (!m || m.error || done.has(r.id + '|' + mode)) continue;
      lines.push([r.id, mode, m.pass ? 1 : 0, m.total, m.minAxis, ...(m.axes || [0, 0, 0, 0, 0]), m.html.length, m.ms, csvEscape(m.notes)].join(','));
    }
  }
  if (lines.length) fs.appendFileSync(CSV, lines.join('\n') + '\n', 'utf-8');
  const stored = fs.existsSync(CSV) ? fs.readFileSync(CSV, 'utf-8').split('\n').slice(1).filter(Boolean).map(parseCsvLine) : [];
  const count = (mode) => {
    const rs = stored.filter((c) => c[1] === mode);
    const ok = rs.filter((c) => c[2] === '1').length;
    return { n: rs.length, correct: ok, pct: rs.length ? +((ok / rs.length) * 100).toFixed(1) : 0 };
  };
  const plainS = count('plain');
  const dtS = count('dt');
  const delta = dtS.n && plainS.n ? +(((dtS.correct / dtS.n) - (plainS.correct / plainS.n)) * 100).toFixed(1) : 0;
  fs.writeFileSync(path.join(RES, SET + '.summary.json'), JSON.stringify({ model: MODEL, verifier: CRITIQUE_MODEL, depth: DEPTH, checks: CHECKS, date: new Date().toISOString(), plain: plainS, dt: dtS, delta }, null, 2), 'utf-8');
  console.log(`[${SET}] plain ${plainS.correct}/${plainS.n} (${plainS.pct}%) | dt ${dtS.correct}/${dtS.n} (${dtS.pct}%) | delta ${signed(delta, 1)} pts`);
  dt.destroy();
  process.exit(0);
})().catch((e) => { console.error(`[${SET}] fatal:`, e); process.exit(1); });