// scripts/benchmarks/regrade.js
// re-grade the latest run.js results.csv against the CURRENT usamo-2024.jsonl
// golds (real answers, incl. the newly-found P6 value) using the shared eq()
// and an llmJudge that runs on the verifier model, never the tested model.
// only grades the usamo bench. prints the corrected per-row + summary and
// does not rewrite the csv (keeps raw answers intact).
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import Deepthink from '../../dist/index.js';
import { parseCsv } from './csv.js';
import { regradeRow } from './grading.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MODEL = process.env.BENCH_MODEL || 'gemma4:31b-cloud';
const CRITIQUE_MODEL = process.env.BENCH_VERIFIER || 'deepseek-v4-flash:0731-cloud';
const CSV = path.resolve(__dirname, '..', '..', 'benchmarks', 'results.csv');
const JSONL = path.resolve(__dirname, '..', '..', 'benchmarks', 'data', 'usamo-2024.jsonl');

async function llmJudge(client, gold, predicted) {
  if (!predicted) return 0;
  if (!gold || !String(gold).trim()) return 0; // no key, no credit
  const judgePrompt = `You are comparing a student's answer to an official answer key for a math competition problem. You are NOT solving the problem — only judging whether the two statements express the same mathematical answer.

OFFICIAL ANSWER KEY: ${gold}
STUDENT ANSWER: ${predicted}

Judge whether the student's answer is mathematically equivalent to the official answer. They may use different words or notation (e.g. "3 and 4" vs "3,4", or "\\sqrt{270}" vs "3\\sqrt{30}") but must express the same truth. A subset of the answer (e.g. only one value when the key lists several) is NOT equivalent.

Output ONLY "YES" if equivalent or "NO" if different.`;
  try {
    const r = await client.chat({ model: CRITIQUE_MODEL, messages: [{ role: 'user', content: judgePrompt }], stream: false });
    return String(r.content || '').trim().toUpperCase().includes('YES') ? 1 : 0;
  } catch { return 0; }
}

async function run() {
  const lines = fs.readFileSync(JSONL, 'utf-8').split('\n').filter(Boolean);
  const golds = Object.fromEntries(lines.map((l) => { const d = JSON.parse(l); return [d.id, d.answer]; }));

  const dt = new Deepthink(MODEL, [], { provider: 'ollama' }, Infinity, CRITIQUE_MODEL, { maxConcurrency: 6 });
  const judge = dt.buildClient(null);

  const rows = parseCsv(fs.readFileSync(CSV, 'utf-8'));
  let pOk = 0, dOk = 0, n = 0;
  console.log(`judge: ${CRITIQUE_MODEL}`);
  console.log('per-problem regrade:');
  for (const r of rows.slice(1)) {
    if (r[0] !== 'usamo-2024') continue;
    const gold = golds[r[1]] || '';
    const g = regradeRow([r[0], r[1], gold, r[3], r[4], r[5], r[6], r[7]]);
    const pNew = g.plainOk ? 1 : await llmJudge(judge, gold, r[3]);
    const dNew = g.dtOk ? 1 : await llmJudge(judge, gold, g.dtExtracted);
    pOk += pNew; dOk += dNew; n++;
    console.log(`  ${r[1]}: gold="${gold.slice(0, 30)}"  plain=${pNew ? 'OK' : 'X'} (${String(r[3]).slice(0, 28)})  dt=${dNew ? 'OK' : 'X'} (${String(g.dtExtracted).slice(0, 28)})`);
  }
  console.log(`\n=== regraded: plain ${pOk}/${n} (${(n ? pOk / n * 100 : 0).toFixed(1)}%)  dt ${dOk}/${n} (${(n ? dOk / n * 100 : 0).toFixed(1)}%)  delta ${(n ? (dOk - pOk) / n * 100 : 0).toFixed(1)}pp`);
  dt.destroy();
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  run().catch((e) => { console.error(e); process.exit(1); });
}
