// scripts/benchmarks/csv.js
// one quote-aware CSV parser + one escaper for every benchmark script. the
// cap lives here so re-grading never re-writes a row shorter than the runner
// wrote it (a 2000-char copy once truncated 18k chars off stored answers).
import fs from 'fs';

export const CSV_MAX_ANSWER = 20000;

export function csvEscape(s, cap = CSV_MAX_ANSWER) {
  if (s === null || s === undefined) return '';
  const t = String(s).replace(/\r?\n/g, ' ').slice(0, cap);
  if (t.includes(',') || t.includes('"')) return '"' + t.replace(/"/g, '""') + '"';
  return t;
}

export function parseCsvLine(line) {
  const l = line.endsWith('\r') ? line.slice(0, -1) : line;
  const out = [];
  let cur = '';
  let inQ = false;
  let atStart = true;
  for (let i = 0; i < l.length; i++) {
    const ch = l[i];
    if (inQ) {
      if (ch === '"') {
        if (l[i + 1] === '"') { cur += '"'; i++; }
        else inQ = false;
      } else cur += ch;
    } else if (ch === '"' && atStart) {
      inQ = true;
      atStart = false;
    } else if (ch === ',') {
      out.push(cur);
      cur = '';
      atStart = true;
    } else {
      cur += ch;
      atStart = false;
    }
  }
  out.push(cur);
  return out;
}

export function parseCsv(text) {
  return String(text || '')
    .split('\n')
    .filter((l) => l.trim().length > 0)
    .map(parseCsvLine);
}

export function readCsv(file) {
  if (!fs.existsSync(file)) return [];
  return parseCsv(fs.readFileSync(file, 'utf-8'));
}
