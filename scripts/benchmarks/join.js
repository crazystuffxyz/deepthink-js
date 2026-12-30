// scripts/benchmarks/join.js
// merge per-bench csv files (results_aime2024.csv, results_gsm8k.csv,
// results_math500.csv) into a single results.csv + summary.json.
// also regenerates the README table from gen_readme_table.js
//
// usage:  node scripts/benchmarks/join.js

import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';
import { parseCsvLine } from './csv.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..', '..', 'benchmarks');

const outCsv = path.join(root, 'results.csv');
const header = 'bench,id,gold,plain_answer,plain_correct,dt_answer,dt_correct,dt_seconds\n';

const summary = { model: 'gemma4:31b-cloud', depth: 3, checks: 2, rows: [] };
const benchCounts = {};
const seen = new Set();
const out = fs.openSync(outCsv, 'w');
try {
  fs.writeSync(out, header);

  for (const name of ['results_aime2024.csv', 'results_aime.csv', 'results_gsm8k.csv', 'results_math500.csv']) {
    const p = path.join(root, name);
    if (!fs.existsSync(p)) continue;
    const lines = fs.readFileSync(p, 'utf-8').split('\n').filter(Boolean);
    // bench comes from the row's first column when present — the filename is
    // only a fallback ('results_aime.csv' -> 'aime2024')
    const fileBench = path.basename(p, '.csv').replace(/^results_/, '').replace(/^aime$/, 'aime2024');
    let bench = fileBench;
    const parsed = lines.slice(1).map(parseCsvLine);
    if (parsed.length && parsed[0][0] && parsed[0][0] !== 'bench') bench = parsed[0][0];
    if (seen.has(bench)) continue;
    seen.add(bench);

    let pN = 0, dN = 0, n = 0;
    for (let i = 1; i < lines.length; i++) {
      const cells = parsed[i - 1];
      if (cells.length < 2 || !cells[0] || cells[0] === 'bench') continue;
      fs.writeSync(out, lines[i] + '\n');
      const plainOk = parseInt(cells[4], 10) || 0;
      const dtOk = parseInt(cells[6], 10) || 0;
      pN += plainOk;
      dN += dtOk;
      n++;
    }
    if (!n) continue;
    summary.rows.push({
      bench,
      total: n,
      plain: pN / n,
      dt: dN / n,
      delta: dN / n - pN / n,
    });
    benchCounts[bench] = n;
  }
} finally {
  fs.closeSync(out);
}

if (!summary.rows.length) {
  console.error('no per-bench csv files found');
  process.exit(1);
}

fs.writeFileSync(path.join(root, 'results.summary.json'), JSON.stringify(summary, null, 2));

console.log('joined:', benchCounts);
console.log('wrote', outCsv);
console.log('wrote', path.join(root, 'results.summary.json'));

// regenerate the README table
try {
  execFileSync(process.execPath, [path.join(__dirname, 'gen_readme_table.js'), outCsv], { stdio: 'inherit' });
} catch (e) {
  console.error('table gen failed:', e.message);
}