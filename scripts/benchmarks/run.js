// scripts/benchmarks/run.js
// compare gemma4:31b-cloud plain vs deepthink (depth=3, checks=2) on
// math benchmarks. pulls questions from local jsonl files in
// benchmarks/data/ and writes a per-row csv + a summary table.
//
// each row: bench,id,gold,plain_answer,plain_correct,dt_answer,dt_correct,dt_seconds
// summary: bench,total,plain_acc,dt_acc,delta
//
// usage:  node scripts/benchmarks/run.js [--bench aime2024|gsm8k|math500|all] [--limit N] [--depth N] [--checks N] [--out path]

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import PQueue from 'p-queue';
import Deepthink from '../../dist/index.js';
import { csvEscape, parseCsvLine, readCsv } from './csv.js';
import { extractAnswerV2, eq, gradeResponse } from './grading.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA = path.resolve(__dirname, '..', '..', 'benchmarks', 'data');
const MODEL = process.env.BENCH_MODEL || 'gemma4:31b-cloud';

const want = (k, isBool = false) => {
  for (let i = 0; i < process.argv.length; i++) {
    const a = process.argv[i];
    if (a === `--${k}`) {
      if (isBool) return true;
      // value may be next arg (space-separated form)
      return process.argv[i + 1] || '';
    }
    if (a.startsWith(`--${k}=`)) return a.split('=').slice(1).join('=');
  }
  return undefined;
};
const benchArg = want('bench') || 'all';
const limitArg = parseInt(want('limit') || '0', 10);
const depth = parseInt(want('depth') || '3', 10);
const checks = parseInt(want('checks') || '2', 10);
const concurrency = parseInt(want('concurrency') || '10', 10);
const outArg = want('out');
const outPath = outArg ? path.resolve(outArg) : path.resolve(__dirname, '..', '..', 'benchmarks', 'results.csv');
// the judge is never the model being benchmarked — same default as all.js
const CRITIQUE_MODEL = want('verifier') || process.env.BENCH_VERIFIER || 'deepseek-v4-flash:0731-cloud';

function loadBench(name) {
  const file = path.join(DATA, name + '.jsonl');
  if (!fs.existsSync(file)) throw new Error(`missing ${file}`);
  return fs
    .readFileSync(file, 'utf-8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

async function chatPlain(client, prompt) {
  const r = await client.chat({
    model: MODEL,
    messages: [{ role: 'user', content: prompt + '\n\nGive only the final answer, no explanation.' }],
    stream: false,
  });
  return r.content || '';
}

// llmJudge compares a predicted answer against a gold answer key.
// returns 1 if they match semantically, 0 otherwise. the judge model checks
// the extracted answer against the OFFICIAL key — it does NOT solve the
// problem itself, only compares the two statements. an empty gold means the
// row has no key: never free credit for just writing something long.
async function llmJudge(client, gold, predicted) {
  if (!predicted) return 0;
  if (!gold || !String(gold).trim()) return 0;

  // exact match first (handles numeric / already-normalized)
  if (eq(predicted, gold)) return 1;

  const judgePrompt = `You are comparing a student's answer to an official answer key for a math competition problem. You are NOT solving the problem — only judging whether the two statements express the same mathematical answer.

OFFICIAL ANSWER KEY: ${gold}
STUDENT ANSWER: ${predicted}

Judge whether the student's answer is mathematically equivalent to the official answer. They may use different words or notation (e.g. "3 and 4" vs "3,4", or "\\sqrt{270}" vs "3\\sqrt{30}") but must express the same truth. A subset of the answer (e.g. only one value when the key lists several) is NOT equivalent.

Output ONLY "YES" if equivalent or "NO" if different.`;

  try {
    const r = await client.chat({
      model: CRITIQUE_MODEL,
      messages: [{ role: 'user', content: judgePrompt }],
      stream: false,
    });
    const verdict = String(r.content || '').trim().toUpperCase();
    return verdict.includes('YES') ? 1 : 0;
  } catch (e) {
    // on error, fall back to exact match
    console.error(`[llmJudge] error: ${e.message}`);
    return eq(predicted, gold) ? 1 : 0;
  }
}

// the ANSWER: system prompt is what triggers the pipeline's OUTPUT FORMAT
// directive — without it dt answers in prose ("final answer is m+n=25+8=33")
// and the extractor can't parse the chain. same contract as freshRun.js.
const DT_SYS = 'You are a precise problem solver. After your reasoning, output ONLY the final answer on a single line in this exact format: answer("your answer here"). Write all math in clean LaTeX inside the quotes. For numeric problems just the number or expression (e.g. answer("51"), answer("3 and 4"), answer("\\frac{7\\sqrt{11}}{11}")). For proof problems give the complete proven statement in LaTeX (e.g. answer("n = 3 \\text{ and } n = 4"), answer("\\text{The circle is tangent to the incircle}")). Do not include any other text after the answer line.';

async function runOnce(dt, prompt) {
  // depth drives the MCTS probe fan-out (depth 3 = 4 independent probes)
  const r = await dt.generate(prompt, { depth, checks, systemPrompt: DT_SYS, enableCode: true });
  if (typeof r === 'string') return r;
  if (r && typeof r === 'object') {
    return r.answer || r.output || r.content || r.text || r.result || JSON.stringify(r);
  }
  return String(r);
}

async function processOne(plain, judge, dt, it) {
  const gold = it.answer || '';
  const prompt = it.problem;

  let plainA = '', dtA = '';
  let plainOk = 0, dtOk = 0, dtSec = 0, pSec = 0;

  try {
    const t0 = Date.now();
    const r = await chatPlain(plain, prompt);
    const g = gradeResponse(r, gold);
    plainA = g.answer;
    plainOk = g.ok ? 1 : await llmJudge(judge, gold, plainA);
    pSec = (Date.now() - t0) / 1000;
  } catch (e) {
    plainA = `ERR:${e.message}`;
  }

  try {
    const t0 = Date.now();
    dtA = await runOnce(dt, prompt);
    dtSec = (Date.now() - t0) / 1000;
    const dtExtracted = extractAnswerV2(dtA);
    dtOk = (gold && eq(dtExtracted, gold)) ? 1 : await llmJudge(judge, gold, dtExtracted);
  } catch (e) {
    dtA = `ERR:${e.message}`;
  }

  return { it, gold, plainA, plainOk, dtA, dtOk, dtSec, pSec };
}

// fold every stored csv row for one bench into accuracy totals (so a resumed
// run reports the whole bench, not just the rows it happened to generate).
// rows with no gold key stay out of the accuracy denominator.
function summarizeBench(rows, bench) {
  let total = 0, graded = 0, pOk = 0, dOk = 0;
  for (const c of rows) {
    if (c[0] !== bench) continue;
    total++;
    if (!String(c[2] || '').trim()) continue;
    graded++;
    if (c[4] === '1') pOk++;
    if (c[6] === '1') dOk++;
  }
  const denom = graded || 1;
  return {
    bench,
    total,
    plain: pOk / denom,
    dt: dOk / denom,
    delta: dOk / denom - pOk / denom,
    ungraded: total - graded,
  };
}

async function main() {
  console.log(`model:   ${MODEL}`);
  console.log(`judge:   ${CRITIQUE_MODEL}`);
  console.log(`depth:   ${depth}`);
  console.log(`checks:  ${checks}`);
  console.log(`data:    ${DATA}`);
  console.log(`out:     ${outPath}`);

  const all = ['usamo-2024', 'aime2024', 'gsm8k', 'math500'];
  const benches = benchArg === 'all' ? all : [benchArg];

  // maxConcurrency pins the adaptive limiter's ceiling — the user runs 10
  // ollama threads at a time, so cap request concurrency there
  const dt = new Deepthink(MODEL, [], { provider: 'ollama' }, Infinity, null, { maxConcurrency: Math.max(concurrency, 2) });
  const plain = dt.buildClient(null);
  const judge = dt.buildClient(null);

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  // resume-safe: rows already in the csv are skipped, and the file is
  // appended to instead of truncated (a killed run keeps its rows)
  const done = new Set();
  if (fs.existsSync(outPath)) {
    for (const l of fs.readFileSync(outPath, 'utf-8').split('\n').slice(1)) {
      if (!l.trim()) continue;
      const c = parseCsvLine(l);
      if (c.length >= 2 && c[0]) done.add(`${c[0]}|${c[1]}`);
    }
  }
  const out = fs.openSync(outPath, done.size ? 'a' : 'w');
  if (!done.size) fs.writeSync(out, 'bench,id,gold,plain_answer,plain_correct,dt_answer,dt_correct,dt_seconds\n');

  const summary = [];

  for (const b of benches) {
    const items = loadBench(b);
    const slice = (limitArg > 0 ? items.slice(0, limitArg) : items).filter((it) => !done.has(`${b}|${it.id}`));
    console.log(`\n== ${b} (${slice.length}/${items.length}, ${done.size} already done) ==`);

    let done2 = 0;
    const queue = new PQueue({ concurrency });
    await queue.addAll(slice.map((it) => async () => {
      const r = await processOne(plain, judge, dt, it);
      done2++;
      console.log(
        `  [${b} ${done2}/${slice.length}] plain ${r.pSec.toFixed(1)}s -> ${r.plainOk ? 'OK' : 'X'} (${r.plainA.slice(0, 20)})  dt ${r.dtSec.toFixed(1)}s -> ${r.dtOk ? 'OK' : 'X'} (${String(r.dtA).slice(0, 20)})`
      );

      fs.writeSync(
        out,
        [b, r.it.id, csvEscape(r.gold), csvEscape(r.plainA), r.plainOk, csvEscape(r.dtA), r.dtOk, r.dtSec.toFixed(1)].join(',') + '\n'
      );
    }));

    summary.push(summarizeBench(readCsv(outPath), b));
    const s = summary[summary.length - 1];
    console.log(`  ${b}: plain=${(s.plain * 100).toFixed(1)}%  dt=${(s.dt * 100).toFixed(1)}%  delta=${((s.dt - s.plain) * 100).toFixed(1)}pp (${s.total} rows${s.ungraded ? `, ${s.ungraded} ungraded` : ''})`);
  }

  fs.closeSync(out);

  const sumPath = outPath.replace(/\.csv$/, '.summary.json');
  fs.writeFileSync(sumPath, JSON.stringify({ model: MODEL, verifier: CRITIQUE_MODEL, depth, checks, rows: summary }, null, 2));

  console.log('\n=== summary ===');
  for (const s of summary) {
    console.log(
      `${s.bench.padEnd(10)}  plain=${(s.plain * 100).toFixed(1).padStart(5)}%   dt=${(s.dt * 100).toFixed(1).padStart(5)}%   delta=${s.delta >= 0 ? '+' : ''}${(s.delta * 100).toFixed(1)}pp`
    );
  }
  console.log(`\nwrote ${outPath}`);
  console.log(`wrote ${sumPath}`);

  dt.destroy();
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
