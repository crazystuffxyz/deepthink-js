// scripts/benchmarks/gradeCheck.js
// re-score a run.js results csv with the CURRENT extractor — parser fixes
// shouldn't invalidate old runs, so this rewrites the ok columns in place.
// (run.js csv format: bench,id,gold,plain_answer,plain_correct,dt_answer,dt_correct,dt_seconds)
//
// conservative by default: only X→OK flips are applied. a cell sitting at the
// csv cap may hide the real answer tail — flipping an OK to X on truncated
// text is a false negative. --strict applies both directions.
//
// usage: node scripts/benchmarks/gradeCheck.js <set> [--dry] [--strict]
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { CSV_MAX_ANSWER, csvEscape, parseCsv } from './csv.js';
import { regradeRow } from './grading.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export function gradeRows(rows, { strict = false } = {}) {
  const out = [rows[0].join(',')];
  let changed = 0, pOk = 0, dOk = 0, n = 0, total = 0, ungraded = 0;
  const flips = [];
  for (const r of rows.slice(1)) {
    if (!r.length || (r.length === 1 && !r[0].trim())) continue;
    const [bench, id, gold, plainA, , dtA, , dtSec] = r;
    total++;
    // empty gold = ungraded (run.js summarizeBench rule): keep stored ok columns
    if (!String(gold || '').trim()) {
      ungraded++;
      out.push([bench, id, csvEscape(gold), csvEscape(plainA), r[4] ?? '', csvEscape(dtA), r[6] ?? '', dtSec].join(','));
      continue;
    }
    const g = regradeRow(r);
    let pNew = g.plainOk ? '1' : '0';
    let dNew = g.dtOk ? '1' : '0';
    if (!strict && pNew === '0' && r[4] === '1' && String(plainA || '').length >= CSV_MAX_ANSWER) pNew = '1';
    if (!strict && dNew === '0' && r[6] === '1' && String(dtA || '').length >= CSV_MAX_ANSWER) dNew = '1';
    if (pNew !== r[4]) { changed++; flips.push({ id, col: 'plain', from: r[4], to: pNew }); }
    if (dNew !== r[6]) { changed++; flips.push({ id, col: 'dt', from: r[6], to: dNew }); }
    if (pNew === '1') pOk++;
    if (dNew === '1') dOk++;
    n++;
    out.push([bench, id, csvEscape(gold), csvEscape(plainA), pNew, csvEscape(dtA), dNew, dtSec].join(','));
  }
  return { out, changed, pOk, dOk, n, total, ungraded, flips };
}

function main() {
  const RES = path.resolve(__dirname, '..', '..', 'benchmarks', 'results');
  const SET = process.argv[2];
  const DRY = process.argv.includes('--dry');
  const STRICT = process.argv.includes('--strict');
  if (!SET) { console.error('usage: node scripts/benchmarks/gradeCheck.js <set> [--dry] [--strict]'); process.exit(1); }

  const CSV = path.join(RES, SET + '.csv');
  if (!fs.existsSync(CSV)) { console.error('no such csv:', CSV); process.exit(1); }

  const rows = parseCsv(fs.readFileSync(CSV, 'utf-8'));
  const { out, changed, pOk, dOk, n, total, ungraded, flips } = gradeRows(rows, { strict: STRICT });
  if (DRY) {
    for (const f of flips) console.log(`[${SET}] ${f.id}: ${f.col} ${f.from === '1' ? 'OK → X' : 'X → OK'}`);
  }
  if (!DRY) {
    fs.writeFileSync(CSV, out.join('\n') + '\n', 'utf-8');
    // regenerate the runner's summary json with the corrected grades
    const sumPath = CSV.replace(/\.csv$/, '.summary.json');
    if (fs.existsSync(sumPath)) {
      let sum = {};
      try { sum = JSON.parse(fs.readFileSync(sumPath, 'utf-8')); } catch { /* keep empty */ }
      const denom = n || 1;
      sum.rows = [{ bench: SET, total, plain: pOk / denom, dt: dOk / denom, delta: (dOk - pOk) / denom, ungraded }];
      fs.writeFileSync(sumPath, JSON.stringify(sum, null, 2), 'utf-8');
    }
  }
  console.log(`[${SET}] ${total} rows — plain ${pOk}/${n} (${(n ? pOk / n * 100 : 0).toFixed(1)}%)  dt ${dOk}/${n} (${(n ? dOk / n * 100 : 0).toFixed(1)}%)  delta ${(dOk - pOk) >= 0 ? '+' : ''}${(dOk - pOk)}  ${changed} cells changed${ungraded ? `  ${ungraded} ungraded` : ''}${DRY ? ' (dry)' : ''}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
