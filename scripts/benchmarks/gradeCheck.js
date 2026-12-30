import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { CSV_MAX_ANSWER, csvEscape, parseCsv } from './csv.js';
import { regradeRow } from './grading.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function safeSlug(s) {
  return String(s || '').replace(/[^a-zA-Z0-9._-]/g, '_').replace(/\.{2,}/g, '_').slice(0, 100);
}

export function gradeRows(rows, { strict = false } = {}) {
  const out = [rows[0].join(',')];
  let changed = 0;
  let pOk = 0;
  let dOk = 0;
  let n = 0;
  let total = 0;
  let ungraded = 0;
  const flips = [];
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i];
    if (!r.length || (r.length === 1 && !r[0].trim())) continue;
    const [bench, id, gold, plainA, , dtA, , dtSec] = r;
    total++;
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
  const rawSet = process.argv[2];
  const DRY = process.argv.includes('--dry');
  const STRICT = process.argv.includes('--strict');
  if (!rawSet) { console.error('usage: node scripts/benchmarks/gradeCheck.js <set> [--dry] [--strict]'); process.exit(1); }
  const SET = safeSlug(rawSet);
  const CSV = path.resolve(RES, SET + '.csv');
  if (!CSV.startsWith(RES + path.sep) || !fs.existsSync(CSV)) { console.error('no such csv:', CSV); process.exit(1); }
  const { out, changed, pOk, dOk, n, total, ungraded, flips } = gradeRows(parseCsv(fs.readFileSync(CSV, 'utf-8')), { strict: STRICT });
  if (DRY) for (let i = 0; i < flips.length; i++) console.log(`[${SET}] ${flips[i].id}: ${flips[i].col} ${flips[i].from === '1' ? 'OK -> X' : 'X -> OK'}`);
  else {
    fs.writeFileSync(CSV, out.join('\n') + '\n', 'utf-8');
    const sumPath = CSV.replace(/\.csv$/, '.summary.json');
    if (fs.existsSync(sumPath)) {
      let sum = {};
      try { sum = JSON.parse(fs.readFileSync(sumPath, 'utf-8')); } catch {}
      const denom = n || 1;
      sum.rows = [{ bench: SET, total, plain: pOk / denom, dt: dOk / denom, delta: (dOk - pOk) / denom, ungraded }];
      fs.writeFileSync(sumPath, JSON.stringify(sum, null, 2), 'utf-8');
    }
  }
  console.log(`[${SET}] ${total} rows — plain ${pOk}/${n} dt ${dOk}/${n} changed=${changed}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();