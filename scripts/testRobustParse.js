// scripts/testRobustParse.js
// verify the SHIPPED orchestrator JSON parser (dist/parse/json.js) against
// the two model responses that broke it (a26ii-03, a26ii-13) + edge cases.
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { z } from 'zod';
import { parseJsonSafe, extractJsonCandidate } from '../dist/parse/json.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIR = path.join(__dirname, '..', 'benchmarks', 'results', 'traces');

const anySchema = z.any();
const parse = (txt) => {
  const r = parseJsonSafe(txt, anySchema);
  return r.ok ? r.data : null;
};

let pass = 0, fail = 0;
const check = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) pass++; else { fail++; console.log(`FAIL ${name}: got ${JSON.stringify(got).slice(0, 120)} want ${JSON.stringify(want).slice(0, 120)}`); }
};

// 1) the two real broken responses (only when the trace fixtures exist)
for (const f of ['aime-2026-II-a26ii-03.json', 'aime-2026-II-a26ii-13.json']) {
  const fp = path.join(DIR, f);
  if (!fs.existsSync(fp)) {
    console.log(`  (skip ${f}: no trace fixture at ${fp})`);
    continue;
  }
  const t = JSON.parse(fs.readFileSync(fp, 'utf-8'));
  const comp = t.events.find((e) => e.phase === 'compute');
  const p = parse(comp.response);
  check(`${f} mode`, p && p.mode, 'single');
  check(`${f} task non-empty`, typeof (p && p.task) === 'string' && p.task.length > 0, true);
  console.log(`  ${f}: mode=${p && p.mode} taskLen=${p && p.task ? p.task.length : 0}`);
}

// 2) clean JSON still parses
check('clean', parse('{"mode":"single","task":"compute 2^10"}'), { mode: 'single', task: 'compute 2^10' });

// 3) prose before JSON
check('prose prefix', parse('Here you go:\n{"mode":"parallel","tasks":["a","b","c"]}'), { mode: 'parallel', tasks: ['a', 'b', 'c'] });

// 4) bad escape inside task — the raw JSON text has \d (invalid escape)
const badEscapeRaw = '{"mode":"single","task":"re.split(\'\\d+\', s)"}';
check('bad escape', parse(badEscapeRaw), { mode: 'single', task: "re.split('\\d+', s)" });

// 5) \u with non-hex
check('bad unicode', parse('{"mode":"single","task":"\\\\uZZZ"}'), { mode: 'single', task: '\\uZZZ' });

// 6) valid \u escape untouched
check('good unicode', parse('{"mode":"single","task":"\\\\u0041"}'), { mode: 'single', task: '\\u0041' });

// 7) mode none
check('none', parse('{"mode":"none"}'), { mode: 'none' });

// 8) garbage
check('garbage', parse('not json at all'), null);

// 9) candidate extractor keeps the balanced object
check('candidate', extractJsonCandidate('prefix {"a":{"b":1}} tail'), '{"a":{"b":1}}');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
