import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { parseAnswer, answersMatch } from './parse.js';
import { csvEscape, parseCsvLine } from './csv.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RES = path.resolve(__dirname, '..', '..', 'benchmarks', 'results');
const rawSet = process.argv[2];
const DRY = process.argv.includes('--dry');
if (!rawSet) { console.error('usage: node scripts/benchmarks/rescore.js <set> [--dry]'); process.exit(1); }

const SET = String(rawSet).replace(/[^a-zA-Z0-9._-]/g, '_').replace(/\.{2,}/g, '_').slice(0, 100);
const CSV = path.resolve(RES, SET + '.csv');
if (!CSV.startsWith(RES + path.sep) || !fs.existsSync(CSV)) { console.error('no such csv:', CSV); process.exit(1); }

const lines = fs.readFileSync(CSV, 'utf-8').split('\n');
const out = [lines[0]];
let changed = 0;
let ok = 0;
let n = 0;
for (let i = 1; i < lines.length; i++) {
  if (!lines[i].trim()) continue;
  const c = parseCsvLine(lines[i]);
  const [id, , mode, , gold, , , , , raw] = c;
  const cands = parseAnswer(raw);
  const newOk = answersMatch(cands, gold) ? '1' : '0';
  if (newOk !== c[5]) changed++;
  if (newOk === '1') ok++;
  n++;
  if (DRY && newOk !== c[5]) console.log(`[${SET}] ${id} ${mode}: ${c[5] === '1' ? 'OK -> X' : 'X -> OK'} got=${cands[0] ?? ''} gold=${gold}`);
  c[3] = cands[0] ?? '';
  c[5] = newOk;
  out.push(c.map((v) => csvEscape(v)).join(','));
}
if (!DRY) fs.writeFileSync(CSV, out.join('\n') + '\n', 'utf-8');
console.log(`[${SET}] ${n} rows, ${ok} ok (${n ? ((ok / n) * 100).toFixed(1) : '0.0'}%), ${changed} changed${DRY ? ' (dry)' : ''}`);