// scripts/benchmarks/grading.test.js
// regression tests for the shared grading / csv / parse / verify helpers,
// the USAMO schema, and the rlLoop promotion guard.
// run: node scripts/benchmarks/grading.test.js (needs dist/ built)

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractAnswerV2, eq, gradeResponse, regradeRow, numEval, norm, isPlainNum } from './grading.js';
import { CSV_MAX_ANSWER, csvEscape, parseCsv, parseCsvLine } from './csv.js';
import { extractJson } from './json.js';
import { answersMatch, parseAnswer, toNum, isNumeric } from './parse.js';
import { signed } from './fmt.js';
import { gradeRows } from './gradeCheck.js';
import { verify, isUngradedRow, extractCandidate, normalizeForSympy, extractLastNumber } from './verify.js';
import { decidePromotion, hashBucket, splitHoldout, brierScore, pairedCompare, applyTemperature, withTemperature } from '../rlLoop.js';
import { validateRows, usamoRows, USAMO_GOLD, parseUsamoPdfProblems, parseUsamoAopsHtml } from '../../benchmarks/fetchAops.js';
import { verifyBenchKeys, numericScore } from '../../dist/thinking/benchmarkSet.js';
import { evalSymbolicMatch } from '../../dist/thinking/safeMath.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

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

// ---- BENCH-DOCS-02 extra: safe evaluator grammar and injection rejection ----
check('numEval 2^10', numEval('2^10') === 1024);
check('numEval pi', Math.abs(numEval('pi') - Math.PI) < 1e-12);
check('numEval 2pi', Math.abs(numEval('2pi') - 2 * Math.PI) < 1e-12);
check('numEval -3/4', numEval('-3/4') === -0.75);
check('numEval (1+2)*3', numEval('(1+2)*3') === 9);
check('numEval 2(3)', numEval('2(3)') === 6);
check('numEval 1e3', numEval('1e3') === 1000);
check('numEval Math.PI', Math.abs(numEval('Math.PI') - Math.PI) < 1e-12);
for (const bad of ['process.pid', 'process.exit(0)', 'global.x', 'require("fs")', '3+4i', '5%', 'sqrt(-1)', '1/0', '0/0']) {
  check(`numEval rejects ${bad}`, Number.isNaN(numEval(bad)));
}
check('evalSymbolicMatch process.pid+0', evalSymbolicMatch('process.pid+0', process.pid) === false);
check('evalSymbolicMatch process.exit(1)', evalSymbolicMatch('process.exit(1)', 0) === false);
check('evalSymbolicMatch 2^10', evalSymbolicMatch('2^10', 1024) === true);
check('evalSymbolicMatch 7*sqrt(11)', evalSymbolicMatch('7*sqrt(11)', 23.2163) === true);
check('evalSymbolicMatch sqrt(270)', evalSymbolicMatch('sqrt(270)', 16.4317) === true);
check('evalSymbolicMatch 42', evalSymbolicMatch('42', 42) === true);

// ---- BENCH-DOCS-07 extra: eq numeric / symbolic / fraction edge cases ----
check("eq('sqrt(2)','1.4142135') true", eq('sqrt(2)', '1.4142135') === true);
check("eq('2*sqrt(3)','sqrt(12)') true", eq('2*sqrt(3)', 'sqrt(12)') === true);
check("eq('sqrt(270)','3*sqrt(30)') true", eq('sqrt(270)', '3*sqrt(30)') === true);
check("eq('-0.5','-1/2') true", eq('-0.5', '-1/2') === true);
check("eq('2.5','5/2') true", eq('2.5', '5/2') === true);
check("eq('0.3333','1/3') false", eq('0.3333', '1/3') === false);
check("eq('0.3333333','1/3') true", eq('0.3333333', '1/3') === true);
check("eq('4','4.0') true", eq('4', '4.0') === true);
check("eq('.5','0.5') true", eq('.5', '0.5') === true);
check("eq('1e3','1000') true", eq('1e3', '1000') === true);
check("eq('1_000','1000') false", eq('1_000', '1000') === false);
check("eq('', '0') false", eq('', '0') === false);
check("eq(null, '0') false", eq(null, '0') === false);
check("eq('1000','1001') false", eq('1000', '1001') === false);
check('isPlainNum 1/2', isPlainNum('1/2') === true);
check('isPlainNum .5 false', isPlainNum('.5') === false);
check('isPlainNum 1e3 false', isPlainNum('1e3') === false);
check('isPlainNum 50c(10050) false', isPlainNum('50c(10050)') === false);
check('isPlainNum -3', isPlainNum('-3') === true);

// ---- norm / extractor extras ----
check("norm('3 and 4') strips and", norm('3 and 4') === '34');
check("norm('$1,000')", norm('$1,000') === '1000');
check("norm('007')", norm('007') === '7');
check('norm(null)', norm(null) === '');
check("extractAnswerV2 single quotes", extractAnswerV2("x answer('7')") === '7');
check('extractAnswerV2 Verified Answer stamp', extractAnswerV2('**Verified Answer: 42**') === '42');
check('extractAnswerV2 Verified Answer text', extractAnswerV2('**Verified Answer: 3 and 4**') === '3 and 4');
check('extractAnswerV2 null', extractAnswerV2(null) === '');
check('extractAnswerV2 prose fallback', extractAnswerV2('the answer is 50c(10050)') === '50c(10050)');
check('extractAnswerV2 no numbers', extractAnswerV2('no numbers here') === 'no numbers here');
check('gradeResponse Verified Answer ok', gradeResponse('**Verified Answer: 42**', '42').ok === true);
check('gradeResponse empty gold no credit', gradeResponse('answer("42")', '').ok === false);
{
  const rr = regradeRow(['aime2024', 'P1', '', '42', '1', 'answer("42")', '1', '1.0']);
  check('regradeRow empty gold both false', rr.plainOk === false && rr.dtOk === false && rr.dtExtracted === '42');
}

// ---- BENCH-DOCS-34: shared json extractor ----
{
  const fenced = extractJson('Draft:\n```json\n{"a":1}\n```');
  check('extractJson fenced', fenced && fenced.a === 1);
  const bare = extractJson('Answer: {"ok":true} trailing');
  check('extractJson bare with prose', bare && bare.ok === true);
  check('extractJson no json', extractJson('no json') === null);
  check('extractJson empty', extractJson('') === null && extractJson(null) === null);
  check('extractJson malformed', extractJson('{"a":') === null);
}

// ---- csv extras ----
check('csvEscape null/undefined', csvEscape(null) === '' && csvEscape(undefined) === '');
check('csvEscape quotes', csvEscape('a"b') === '"a""b"');
check('csvEscape comma', csvEscape('a,b') === '"a,b"');
check('csvEscape newline', csvEscape('a\nb\r\nc') === 'a b c');
check('csvEscape custom cap', csvEscape('abcdef', 3) === 'abc');
check('csvEscape roundtrip comma', parseCsvLine(csvEscape('x, y "z"'))[0] === 'x, y "z"');
check('parseCsvLine doubled quote', parseCsvLine('"a""b",c').join('|') === 'a"b|c');
check('parseCsvLine CRLF', parseCsvLine('a,b\r')[1] === 'b');
check('parseCsvLine trailing comma', parseCsvLine('a,b,').length === 3);
check('parseCsv skips blank lines', parseCsv('a,b\n\nc,d\n').length === 2);

// ---- signed fmt extras ----
check('signed NaN empty', signed(NaN) === '' && signed(Infinity) === '');
check('signed -0.05', signed(-0.05) === '-0.1');
check('signed 2 digits', signed(12.345, 2) === '+12.35' && signed(-12.345, 2) === '-12.35');
check('signed string number', signed('9.5') === '+9.5');

// ---- parse.js extras (BENCH-DOCS-13 numeric/fraction/zero paths) ----
check('parseAnswer choice prefix first', parseAnswer('ANSWER: 1) 63')[0] === '1');
check('parseAnswer choice prefix keeps value', parseAnswer('ANSWER: 1) 63').includes('63'));
check('parseAnswer bold answer', parseAnswer('answer is **Eating**')[0] === 'Eating');
check('parseAnswer last number bold', parseAnswer('The next number is **Nine**').includes('Nine'));
check('parseAnswer bold label value', parseAnswer('**The missing word:** Key.').includes('Key'));
check('parseAnswer bracket', parseAnswer('blah [42]').includes('42'));
check('parseAnswer empty', parseAnswer('').length === 0);
check("answersMatch numeric comma", answersMatch(['20,000'], '20000') === true);
check("answersMatch numeric tolerance", answersMatch(['51.4'], '51') === false);
check("answersMatch decimal tolerance", answersMatch(['3.14159'], '3.14') === true);
check("answersMatch fraction vs decimal", answersMatch(['0.5'], '1/2') === true);
check("answersMatch frac latex", answersMatch(['\\frac{1}{2}'], '1/2') === true);
check("answersMatch fraction mismatch", answersMatch(['1/3'], '1/2') === false);
check("answersMatch percent of fraction", answersMatch(['7%'], '7/100') === true);
check("answersMatch zero none", answersMatch(['None.'], '0') === true);
check("answersMatch zero no change", answersMatch(['no change'], '0') === true);
check("answersMatch empty candidate never matches", answersMatch([''], '0') === false);
check("answersMatch answer prefix letter", answersMatch(['answer: E'], 'E') === true);
check("answersMatch Choice prefix", answersMatch(['Choice B'], 'B') === true);
check("answersMatch null gold", answersMatch(['E'], null) === false && answersMatch(null, 'E') === false);
check('toNum $20,000', toNum('$20,000') === 20000 && toNum('20 000') === 20000);
check('toNum invalid', Number.isNaN(toNum('x')));
check('isNumeric', isNumeric('12') === true && isNumeric('-1.5') === true && isNumeric('1/2') === false && isNumeric('1e3') === false);

// ---- verify.js helpers (CODEGEN-23/24) ----
check('extractCandidate boxed', extractCandidate('\\boxed{42}') === '42');
check('extractCandidate display', extractCandidate('\\[ 5 \\]') === '5');
check('extractCandidate bracket', extractCandidate('[42]') === '42');
check('extractCandidate final answer line', extractCandidate('Final answer: 42') === '42');
check('extractCandidate last line', extractCandidate('x\ny\n42') === '42');
check('extractCandidate empty', extractCandidate('') === '');
check('normalizeForSympy frac', normalizeForSympy('\\frac{1}{2}') === '(1)/(2)');
check('normalizeForSympy sqrt', normalizeForSympy('\\sqrt{2}') === 'sqrt(2)');
check('normalizeForSympy cdot', normalizeForSympy('2\\cdot 3') === '2* 3');
check('normalizeForSympy pow', normalizeForSympy('2^3') === '2**3');
check('normalizeForSympy pi', normalizeForSympy('\\pi/2') === 'pi/2');
check('normalizeForSympy minus', normalizeForSympy('−1') === '-1');
check('extractLastNumber', extractLastNumber('ANSWER: 42') === '42' && extractLastNumber('1/2 and 3/4') === '3/4');
check('extractLastNumber none', extractLastNumber('no numbers') === '');
check('isUngradedRow numeric proof is graded', isUngradedRow({ kind: 'math-proof', answer: '7' }) === false);
check('isUngradedRow symbolic proof is ungraded', isUngradedRow({ kind: 'math-proof', answer: '3 and 4' }) === true);
check('isUngradedRow math-aime graded', isUngradedRow({ kind: 'math-aime', answer: '42' }) === false);
check('isUngradedRow null', isUngradedRow(null) === false);
check('verify unknown kind', verify({ row: { kind: 'zzz' }, modelText: 'x' }).reason === 'unknown kind: zzz');
check('verify no model answer', verify({ row: { kind: 'math-aime', answer: '42' }, modelText: '' }).ok === false);
check('verify proof keyword text ungraded', (() => {
  const r = verify({ row: { kind: 'math-proof', answer: '', graded: false }, modelText: 'angle tangent 180 integer' });
  return r.ok === false && r.ungraded === true;
})());
check('verify proof numeric gold grades', verify({ row: { kind: 'math-proof', answer: '7' }, modelText: 'ANSWER: 7' }).ok === true);

// ---- wiring: benchmarkSet.verifyBenchKeys (previously dead validator) ----
const keyFails = verifyBenchKeys();
check('verifyBenchKeys is an array', Array.isArray(keyFails));
check('verifyBenchKeys returns []', keyFails.length === 0);
check('numericScore exact', numericScore(1, 1, 0.05) === 1);
check('numericScore zero ref', numericScore(0.01, 0, 0.05) === 1 && numericScore(1, 0, 0.05) === 0);
check('numericScore NaN', numericScore(NaN, 1, 0.05) === 0 && numericScore('x', 1, 0.05) === 0);

// ---- USAMO schema extras ----
check('USAMO_GOLD has 6 keys', Object.keys(USAMO_GOLD).length === 6);
check('USAMO_GOLD answers non-empty', Object.values(USAMO_GOLD).every((g) => g.answer && g.answer.trim().length > 0 && g.rubric));
const allUsamo = usamoRows(Object.fromEntries([1, 2, 3, 4, 5, 6].map((n) => [n, `Problem statement number ${n} is long enough.`])));
check('usamoRows ids unique + scheme', allUsamo.length === 6 && new Set(allUsamo.map((r) => r.id)).size === 6 && allUsamo.every((r, i) => r.id === `usamo-2024-P${i + 1}`));
check('usamoRows all ungraded math-proof', allUsamo.every((r) => r.kind === 'math-proof' && r.graded === false));
validateRows(allUsamo, 'usamo');
let noAnswerRejected = false;
try { validateRows([{ id: 'x', problem: 'p', kind: 'math-proof' }], 'bad'); } catch { noAnswerRejected = true; }
check('validateRows rejects row without answer/rubric', noAnswerRejected);
check('extractUsamo.py is gone', fs.existsSync(path.join(__dirname, 'extractUsamo.py')) === false);
check('usamo proof rows stay ungraded in verify', allUsamo.every((r) => {
  const v = verify({ row: r, modelText: 'The answer is angle tangent integer.' });
  return v.ok === false && v.ungraded === true;
}));
const aopsHtml = '<div>' + [1, 2, 3, 4, 5, 6].map((n) => `<h2 id="Problem_${n}">Problem ${n}</h2><p>Statement number ${n} with enough words to pass the length gate.</p>`).join('') + '</div>';
const parsedAops = parseUsamoAopsHtml(aopsHtml);
check('parseUsamoAopsHtml reads all 6', parsedAops && Object.keys(parsedAops).length === 6 && parsedAops[5].includes('Statement number 5'));
check('parseUsamoAopsHtml null on missing anchors', parseUsamoAopsHtml('<div>nope</div>') === null);

// ---- rlLoop Phase 1 helpers ----
check('decidePromotion NaN fit false', decidePromotion(0.8, NaN) === false);
check('decidePromotion numeric string', decidePromotion(0.8, '0.9') === true);
check('decidePromotion undefined prev', decidePromotion(undefined, 0.5) === true);
check('decidePromotion zero gain not promoted', decidePromotion(0, 0) === false && decidePromotion(0, 0.001) === true);
check('hashBucket deterministic', hashBucket('abc') === hashBucket('abc'));
check('splitHoldout zero ratio', splitHoldout([{ id: 'a' }, { id: 'b' }], 0).holdout.length === 0);
check('splitHoldout tiny bench keeps full train', (() => {
  const s = splitHoldout([{ id: 'a' }, { id: 'b' }, { id: 'c' }], 0.5);
  return s.train.length === 3 && s.holdout.length === 0;
})());
check('brierScore empty null', brierScore([]) === null && brierScore(null) === null);
check('brierScore basic', Math.abs(brierScore([{ p: 1, y: 1 }, { p: 0.5, y: 0 }, { p: 0.2, y: 0 }]) - 0.0966666666) < 1e-6);
check('brierScore calibration shape', Math.abs(brierScore([{ predictedProb: 0.8, actualOutcome: 1 }]) - 0.04) < 1e-9);
check('brierScore skips invalid rows', brierScore([{ p: 'x', y: 1 }, { p: 0.5, y: 0 }]) === 0.25);
{
  const win = pairedCompare([1, 1, 0, 1], [0, 0, 0, 1]);
  check('pairedCompare wins', win.promote === true && win.wins === 2 && win.losses === 0 && win.ties === 2);
  const lose = pairedCompare([0, 0, 0], [1, 1, 1]);
  check('pairedCompare loses', lose.promote === false && lose.wins === 0 && lose.losses === 3);
  const even = pairedCompare([1, 0], [0, 1]);
  check('pairedCompare even not promoted', even.promote === false && even.wins === 1 && even.losses === 1);
  const byId = pairedCompare([{ id: 'a', score: 1 }, { id: 'b', score: 1 }], [{ id: 'b', score: 0 }, { id: 'a', score: 0 }]);
  check('pairedCompare by id', byId.promote === true && byId.n === 2);
}
{
  const t = applyTemperature({ think: false }, 0.4);
  check('applyTemperature sets both', t.temperature === 0.4 && t.options.temperature === 0.4);
  const zero = applyTemperature({ options: { temperature: 0 } }, 0.4);
  check('applyTemperature keeps pinned 0', zero.options.temperature === 0 && zero.temperature === undefined);
  const prev = applyTemperature({ options: { temperature: 0.2, top_p: 0.9 }, model: 'x' }, 0.4);
  check('applyTemperature overrides + keeps keys', prev.options.temperature === 0.4 && prev.options.top_p === 0.9 && prev.model === 'x');
  let seen = null;
  const wrapped = withTemperature(async (m, s, c, o) => { seen = o; return 'ok'; }, 0.3);
  wrapped([], false, null, { options: { temperature: 0.2 } });
  check('withTemperature rewrites opts', seen && seen.options.temperature === 0.3 && seen.temperature === 0.3);
}

console.log(`\ngrading.test: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
