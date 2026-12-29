// scripts/benchmarks/grading.test.js
// regression tests for the shared grading / csv / parse / verify helpers,
// the USAMO schema, and the rlLoop promotion guard.
// run: node scripts/benchmarks/grading.test.js (needs dist/ built)

import { extractAnswerV2, eq, gradeResponse, regradeRow, numEval } from './grading.js';
import { CSV_MAX_ANSWER, csvEscape, parseCsv, parseCsvLine } from './csv.js';
import { answersMatch } from './parse.js';
import { signed } from './fmt.js';
import { gradeRows } from './gradeCheck.js';
import { verify, isUngradedRow } from './verify.js';
import { decidePromotion, hashBucket, splitHoldout } from '../rlLoop.js';
import { validateRows, usamoRows, USAMO_GOLD, parseUsamoPdfProblems } from '../../benchmarks/fetchAops.js';

let pass = 0, fail = 0;
const check = (name, cond) => {
  if (cond) pass++;
  else { fail++; console.log(`FAIL ${name}`); }
};

// ---- BENCH-DOCS-02: safe numEval (no Function/eval on model text) ----
check('numEval process.pid -> NaN', Number.isNaN(numEval('process.pid')));
check('numEval process.exit(0) -> NaN', Number.isNaN(numEval('process.exit(0)')));
check('numEval global.x -> NaN', Number.isNaN(numEval('global.x')));
check('numEval __import__ -> NaN', Number.isNaN(numEval("__import__('os').system('x')")));
check('eq never equates process.pid with its value', eq('process.pid', String(process.pid)) === false);
check('numEval 7*sqrt(11)', Math.abs(numEval('7*sqrt(11)') - 23.2163) < 0.01);
check('numEval sqrt(270)', Math.abs(numEval('sqrt(270)') - 16.4317) < 0.01);
check('numEval 1.5', numEval('1.5') === 1.5);

// ---- BENCH-DOCS-07: fractions compare by value, never parseFloat('a/b') ----
check("eq('1/2','1/3') false", eq('1/2', '1/3') === false);
check("eq('3/4','3/5') false", eq('3/4', '3/5') === false);
check("eq('12/5','12/7') false", eq('12/5', '12/7') === false);
check("eq('1/2','0.5') true", eq('1/2', '0.5') === true);
check("eq('6/8','3/4') true", eq('6/8', '3/4') === true);
check("eq('50c(10050)','50') false", eq('50c(10050)', '50') === false);
check("eq('3 and 4','3 and 4') true", eq('3 and 4', '3 and 4') === true);

// ---- BENCH-DOCS-08: runner and gradeCheck share one grading path ----
check('extract answer("\\frac{7}{2}")', extractAnswerV2('x answer("\\frac{7}{2}")') === '\\frac{7}{2}');
const fixtures = [
  ['x answer("51")', '51'],
  ['x answer("\\frac{7}{2}")', '\\frac{7}{2}'],
  ['answer("3 and 4")', '3 and 4'],
  ['**Verified Answer: 51**', '51'],
  ['[[42]]', '42'],
  ['final answer is m + n = 25 + 8 = 33', '33'],
  ['the answer is 51', '51'],
  ['the answer is 50c(10050)', '50'],
  ['ANSWER: 14311.08803394334', '14311.08803394334'],
  ['ANSWER: [1000]', '1000'],
  ['\\boxed{\\frac{1}{2}}', '1/2'],
  ['51', '51'],
  ['3 and 4', '3 and 4'],
  ['0.75', '3/4'],
  ['-1/2', '-0.5'],
  ['7\\sqrt{11}', '23.2163'],
  ['answer("n = 3 and n = 4")', 'n = 3 and n = 4'],
  ['some rambling proof with 7 in it', '7'],
  ['answer("no gold row")', ''],
  ['the answer is [42]', '42'],
];
for (const [raw, gold] of fixtures) {
  const g = gradeResponse(raw, gold);
  // simulate what run.js writes: plain_answer = extracted, dt_answer = raw
  const row = ['aime2024', 'P1', csvEscape(gold), csvEscape(g.answer), g.ok ? '1' : '0', csvEscape(raw), g.ok ? '1' : '0', '1.0'].join(',');
  const cells = parseCsvLine(row);
  const rr = regradeRow(cells);
  check(`gradeCheck parity: ${raw.slice(0, 30)}`, rr.plainOk === g.ok && rr.dtOk === g.ok);
}

// ---- BENCH-DOCS-09: shared cap, gradeCheck never shrinks the csv ----
check('CSV_MAX_ANSWER is 20000', CSV_MAX_ANSWER === 20000);
check('5000-char cell round-trips', csvEscape('a'.repeat(5000)).length === 5000);
const longWithAnswer = 'blah '.repeat(1000) + 'answer("42")';
const csvText = [
  'bench,id,gold,plain_answer,plain_correct,dt_answer,dt_correct,dt_seconds',
  ['aime2024', 'P1', '42', '42', '1', csvEscape(longWithAnswer), '1', '1.0'].join(','),
  ['aime2024', 'P2', '42', '42', '1', csvEscape('q'.repeat(CSV_MAX_ANSWER)), '1', '1.0'].join(','),
  ['aime2024', 'P3', '42', '42', '1', csvEscape('q'.repeat(CSV_MAX_ANSWER - 1)), '1', '1.0'].join(','),
].join('\n');
const graded = gradeRows(parseCsv(csvText), {});
const outRows = graded.out.map(parseCsvLine);
check('gradeCheck keeps 5000-char cell whole', outRows[1][5].length === longWithAnswer.length);
check('gradeCheck keeps cap-length OK (guard)', outRows[2][6] === '1');
check('gradeCheck flips below-cap OK', outRows[3][6] === '0');

// ---- BENCH-DOCS-13: no substring credit for letter/word golds ----
check("answersMatch(['the answer is b'],'E') false", answersMatch(['the answer is b'], 'E') === false);
check("answersMatch(['E'],'E') true", answersMatch(['E'], 'E') === true);
check("answersMatch(['the answer is b'],'B') true", answersMatch(['the answer is b'], 'B') === true);
check("answersMatch(['Because'],'B') false", answersMatch(['Because'], 'B') === false);
check("answersMatch(['correct'],'C') false", answersMatch(['correct'], 'C') === false);
check("answersMatch(['determined'],'D') false", answersMatch(['determined'], 'D') === false);
check("answersMatch(['catalog'],'cat') false", answersMatch(['catalog'], 'cat') === false);
check("answersMatch(['cat'],'cat') true", answersMatch(['cat'], 'cat') === true);
check("answersMatch(['the cat sat'],'cat') true", answersMatch(['the cat sat'], 'cat') === true);
check("answersMatch(['German'],'German') true", answersMatch(['German'], 'German') === true);

// ---- BENCH-DOCS-14: quote-aware csv parse keeps ok columns aligned ----
const quoted = 'aime2024,P1,51,"The answer is 51, obviously",1,"We compute 51, yes",1,2.5';
const qc = parseCsvLine(quoted);
check('quoted comma row has 8 cells', qc.length === 8);
check('quoted comma plain_correct=1', qc[4] === '1');
check('quoted comma dt_correct=1', qc[6] === '1');
check('quoted comma answer intact', qc[3] === 'The answer is 51, obviously');

// ---- BENCH-DOCS-24: signed deltas never print '+-' ----
check('signed(-9.5)', signed(-9.5) === '-9.5');
check('signed(9.5)', signed(9.5) === '+9.5');
check('signed(0)', signed(0) === '+0.0');
check('signed(-0.04) → +0.0', signed(-0.04) === '+0.0');

// ---- BENCH-DOCS-15/16 + CODEGEN-23/24: proof rows ungraded, sympy safe ----
const imoRow = { id: 'imo-2024-P4', kind: 'math-proof', answer: '', rubric: 'proof', graded: false };
check('imo proof row is ungraded', isUngradedRow(imoRow) === true);
const kw = verify({ row: imoRow, modelText: 'This is an angle problem, so the answer is 7.' });
check('keyword text never counts as solved', kw.ok === false && kw.ungraded === true);
const empty = verify({ row: imoRow, modelText: '' });
check('empty proof answer is not solved', empty.ok === false);
const usamoRow = usamoRows({
  1: 'Find all integers n >= 3 with the divisors of n! property stated here.',
  2: 'Let S1..S100 be finite sets of integers with the intersection property.',
  3: 'Let (m, n) be positive integers with n >= 3 and triangulate the n-gon.',
  4: 'Let m and n be positive integers and a circular necklace with mn beads.',
  5: 'Point D is selected inside acute triangle ABC and show the tangent property.',
  6: 'Let n > 2 and a collection of l-large subsets of {1..n}.',
})[0];
validateRows([usamoRow], 'usamo');
check('usamo row id scheme', usamoRow.id === 'usamo-2024-P1');
check('usamo row math-proof ungraded', usamoRow.kind === 'math-proof' && usamoRow.graded === false);
check('usamo row has answer + rubric', Boolean(usamoRow.answer) && Boolean(usamoRow.rubric));
check('usamo gold P1', USAMO_GOLD[1].answer === 'n = 3 and n = 4');
check('usamo gold P2', USAMO_GOLD[2].answer === '50 * C(100,50)');
let rejected = false;
try { validateRows([{ id: 'x' }], 'bad'); } catch { rejected = true; }
check('validateRows rejects incomplete row', rejected);
let dup = false;
try { validateRows([usamoRow, usamoRow], 'dup'); } catch { dup = true; }
check('validateRows rejects duplicate ids', dup);
const pdfSample = '§0 Problems\n' + [1, 2, 3, 4, 5, 6].map((n) => `${n}. Problem number ${n} statement that is long enough to pass.`).join('\n') + '\n§1 Solutions\nx';
const parsedPdf = parseUsamoPdfProblems(pdfSample);
check('parseUsamoPdfProblems reads all 6', parsedPdf && Object.keys(parsedPdf).length === 6 && parsedPdf[6].startsWith('Problem number 6'));

// model text is never executed by verify's python check
const inj = verify({ row: { kind: 'math-aime', answer: '42' }, modelText: '__import__("os").system("echo pwn")' });
check('verify rejects __import__ model text', inj.ok === false);
const good = verify({ row: { kind: 'math-aime', answer: '42' }, modelText: 'ANSWER: [42]' });
check('verify grades a correct AIME answer', good.ok === true);
const wrong = verify({ row: { kind: 'math-aime', answer: '42' }, modelText: 'ANSWER: [43]' });
check('verify rejects a wrong integer answer', wrong.ok === false);

// ---- BENCH-DOCS-21: champion never ratchets down ----
check('0.76 does not beat 0.80', decidePromotion(0.80, 0.76) === false);
check('0.81 beats 0.80', decidePromotion(0.80, 0.81) === true);
check('0.80 tie is not a promotion', decidePromotion(0.80, 0.80) === false);
check('no champion promotes first fit', decidePromotion(null, 0.5) === true);

// ---- unbiased holdout split: deterministic sha256 buckets, order-free ----
const bench = Array.from({ length: 10 }, (_, i) => ({ id: `id-${i}` }));
const s1 = splitHoldout(bench, 0.3);
const s2 = splitHoldout([...bench].reverse(), 0.3);
check('holdout split deterministic + order-free', s1.holdout.map((x) => x.id).sort().join() === s2.holdout.map((x) => x.id).sort().join());
check('holdout split non-empty and not all', s1.holdout.length >= 1 && s1.holdout.length < bench.length);
check('hashBucket in [0,1)', hashBucket('abc') >= 0 && hashBucket('abc') < 1);

console.log(`\ngrading.test: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
