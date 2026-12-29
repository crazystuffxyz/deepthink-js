// test_sets.js: SETS budget, answer canonicalization, extraction, grouping,
// pruning, co-refine control and winner selection.
import assert from 'node:assert/strict';
import {
  setsBudgetForEffort,
  canonicalAnswer,
  extractFinalAnswer,
  groupByAnswer,
  vgSearchSelect,
  coRefineAction,
  selectWinner,
} from '../dist/thinking/sets.js';

const approx = (a, b, eps = 1e-9, label = 'approx') => {
  assert.ok(typeof a === 'number' && Math.abs(a - b) <= eps, `${label}: expected ${b}, got ${a}`);
};

function cand(over = {}) {
  return {
    index: 0,
    paradigm: 'scratchpad',
    temperature: 0.3,
    text: 'reasoning...',
    answer: null,
    confidence: 0.5,
    ...over,
  };
}

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (e) {
    failed++;
    console.log(`  FAIL ${name}\n      ${e.message}`);
  }
}

console.log('test_sets');

// ---- setsBudgetForEffort ----

const EFFORTS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const EXPECT = {
  off: { candidates: 0, refineRounds: 0 },
  minimal: { candidates: 1, refineRounds: 0 },
  low: { candidates: 2, refineRounds: 0 },
  medium: { candidates: 3, refineRounds: 1 },
  high: { candidates: 4, refineRounds: 1 },
  xhigh: { candidates: 6, refineRounds: 2 },
  max: { candidates: 8, refineRounds: 3 },
};

const ROSTER = ['scratchpad', 'compute', 'strategy', 'backward', 'invariant', 'instantiate', 'system2', 'code', 'constraint', 'analogy'];

test('budget: exact candidates and refine rounds per effort', () => {
  for (const e of EFFORTS) {
    const b = setsBudgetForEffort(e);
    assert.equal(b.candidates, EXPECT[e].candidates, `${e} candidates`);
    assert.equal(b.refineRounds, EXPECT[e].refineRounds, `${e} refineRounds`);
  }
});

test('budget: monotone across all 7 efforts', () => {
  let prev = null;
  for (const e of EFFORTS) {
    const b = setsBudgetForEffort(e);
    if (prev) {
      assert.ok(b.candidates >= prev.candidates, `${e}: candidates not monotone`);
      assert.ok(b.refineRounds >= prev.refineRounds, `${e}: refineRounds not monotone`);
      if (prev.useSandbox) assert.equal(b.useSandbox, true, `${e}: sandbox regressed`);
      if (prev.useBlindVerify) assert.equal(b.useBlindVerify, true, `${e}: blind verify regressed`);
      for (let i = 0; i < prev.temperatureSchedule.length; i++) {
        assert.equal(b.temperatureSchedule[i], prev.temperatureSchedule[i], `${e}: temp schedule prefix`);
      }
      for (let i = 0; i < prev.paradigms.length; i++) {
        assert.equal(b.paradigms[i], prev.paradigms[i], `${e}: paradigm prefix`);
      }
    }
    prev = b;
  }
});

test('budget: sandbox on medium+, blind verify on high+', () => {
  for (const e of ['off', 'minimal', 'low']) assert.equal(setsBudgetForEffort(e).useSandbox, false);
  for (const e of ['medium', 'high', 'xhigh', 'max']) assert.equal(setsBudgetForEffort(e).useSandbox, true);
  for (const e of ['off', 'minimal', 'low', 'medium']) assert.equal(setsBudgetForEffort(e).useBlindVerify, false);
  for (const e of ['high', 'xhigh', 'max']) assert.equal(setsBudgetForEffort(e).useBlindVerify, true);
});

test('budget: temperature schedule and paradigms are diverse and sized', () => {
  for (const e of EFFORTS) {
    const b = setsBudgetForEffort(e);
    assert.equal(b.temperatureSchedule.length, b.candidates, `${e} temp len`);
    assert.equal(b.paradigms.length, b.candidates, `${e} paradigm len`);
    assert.equal(new Set(b.temperatureSchedule).size, b.candidates, `${e} temps must be distinct`);
    for (const t of b.temperatureSchedule) assert.ok(t > 0 && t < 1, `${e} temp ${t} out of range`);
    assert.equal(new Set(b.paradigms).size, b.candidates, `${e} paradigms must be distinct`);
    for (const p of b.paradigms) assert.ok(ROSTER.includes(p), `${e} unknown paradigm ${p}`);
  }
  const max = setsBudgetForEffort('max');
  assert.equal(new Set(max.temperatureSchedule).size, 8);
  assert.ok(max.paradigms.includes('code'));
  assert.ok(max.paradigms.includes('system2'));
});

test('budget: off is empty, arrays are fresh per call', () => {
  const off = setsBudgetForEffort('off');
  assert.deepEqual(off.temperatureSchedule, []);
  assert.deepEqual(off.paradigms, []);
  assert.equal(off.discardBottomFraction, 0.25);
  const a = setsBudgetForEffort('high');
  a.temperatureSchedule.push(0.99);
  a.paradigms.push('bogus');
  const b = setsBudgetForEffort('high');
  assert.equal(b.temperatureSchedule.length, 4);
  assert.equal(b.paradigms.length, 4);
  assert.ok(!b.paradigms.includes('bogus'));
});

// ---- canonicalAnswer ----

test('canonicalAnswer: decimal, fraction, percent unify to reduced rationals', () => {
  assert.equal(canonicalAnswer('0.75'), '3/4');
  assert.equal(canonicalAnswer('3/4'), '3/4');
  assert.equal(canonicalAnswer('6/8'), '3/4');
  assert.equal(canonicalAnswer('2/4'), canonicalAnswer('1/2'));
  assert.equal(canonicalAnswer('1/2'), '1/2');
  assert.equal(canonicalAnswer('0.30'), canonicalAnswer('3/10'));
  assert.equal(canonicalAnswer('0.30'), '3/10');
  assert.equal(canonicalAnswer('-.5'), '-1/2');
  assert.equal(canonicalAnswer('50%'), '1/2');
  assert.equal(canonicalAnswer('50%'), canonicalAnswer('0.5'));
  assert.equal(canonicalAnswer('12.5%'), '1/8');
  assert.equal(canonicalAnswer('0.5%'), '1/200');
  assert.equal(canonicalAnswer('-50%'), '-1/2');
  assert.equal(canonicalAnswer('100%'), '1');
});

test('canonicalAnswer: integers, boxed, signs, separators', () => {
  assert.equal(canonicalAnswer('42'), '42');
  assert.equal(canonicalAnswer('42.0'), '42');
  assert.equal(canonicalAnswer('\\boxed{42}'), '42');
  assert.equal(canonicalAnswer('ANSWER: 42'), '42');
  assert.equal(canonicalAnswer('**Verified Answer: 42**'), '42');
  assert.equal(canonicalAnswer('+42'), '42');
  assert.equal(canonicalAnswer('042'), '42');
  assert.equal(canonicalAnswer(' 42 '), '42');
  assert.equal(canonicalAnswer('$42$'), '42');
  assert.equal(canonicalAnswer('42.'), '42');
  assert.equal(canonicalAnswer('1,000'), '1000');
  assert.equal(canonicalAnswer('-0'), '0');
  assert.equal(canonicalAnswer('0'), '0');
});

test('canonicalAnswer: unicode minus normalized', () => {
  assert.equal(canonicalAnswer('\u22123/4'), '-3/4');
  assert.equal(canonicalAnswer('\u22120.75'), canonicalAnswer('-0.75'));
  assert.equal(canonicalAnswer('-3/4'), '-3/4');
});

test('canonicalAnswer: latex fractions', () => {
  assert.equal(canonicalAnswer('\\frac{3}{4}'), '3/4');
  assert.equal(canonicalAnswer('\\boxed{\\frac{1}{2}}'), '1/2');
  assert.equal(canonicalAnswer('\\dfrac{2}{4}'), '1/2');
  assert.equal(canonicalAnswer('(3)/(4)'), '3/4');
  assert.equal(canonicalAnswer('\\frac{\\frac{1}{2}}{3}'), '1/6');
});

test('canonicalAnswer: symbolic expressions map to num:<6 sig figs>', () => {
  assert.equal(canonicalAnswer('\\sqrt{2}'), 'num:1.41421');
  assert.equal(canonicalAnswer('sqrt(2)'), 'num:1.41421');
  assert.equal(canonicalAnswer('\u221a2'), 'num:1.41421');
  assert.equal(canonicalAnswer('sqrt(8)/2'), 'num:1.41421');
  assert.equal(canonicalAnswer('pi'), 'num:3.14159');
  assert.equal(canonicalAnswer('\u03c0'), 'num:3.14159');
  assert.equal(canonicalAnswer('\\pi'), 'num:3.14159');
  assert.equal(canonicalAnswer('2^0.5'), 'num:1.41421');
  assert.equal(canonicalAnswer('3^(1/2)'), 'num:1.73205');
});

test('canonicalAnswer: integer arithmetic unifies with plain integers', () => {
  assert.equal(canonicalAnswer('2+3'), '5');
  assert.equal(canonicalAnswer('2+3'), canonicalAnswer('5'));
  assert.equal(canonicalAnswer('2+2'), '4');
  assert.equal(canonicalAnswer('2*3'), '6');
  assert.equal(canonicalAnswer('10-4'), '6');
  assert.equal(canonicalAnswer('7^2'), '49');
  assert.equal(canonicalAnswer('2**3'), '8');
  assert.equal(canonicalAnswer('3/2 + 1/2'), '2');
  assert.equal(canonicalAnswer('(1+2)*(3+4)'), '21');
  assert.equal(canonicalAnswer('2(3+4)'), '14');
  assert.equal(canonicalAnswer('-2+5'), '3');
  assert.equal(canonicalAnswer('\\boxed{2+3}'), '5');
});

test('canonicalAnswer: rational arithmetic lands on the reduced p/q form', () => {
  assert.equal(canonicalAnswer('1/2+1/2'), '1');
  assert.equal(canonicalAnswer('1/2+1/2'), canonicalAnswer('1'));
  assert.equal(canonicalAnswer('\\frac{1}{2}+\\frac{1}{2}'), '1');
  assert.equal(canonicalAnswer('\\frac{1}{3}+\\frac{2}{3}'), '1');
  assert.equal(canonicalAnswer('0.5+0.25'), '3/4');
  assert.equal(canonicalAnswer('0.5+0.25'), canonicalAnswer('3/4'));
  assert.equal(canonicalAnswer('0.5+0.25'), canonicalAnswer('0.75'));
  assert.equal(canonicalAnswer('1/3+1/6'), '1/2');
  assert.equal(canonicalAnswer('2/3 - 1/6'), '1/2');
  assert.equal(canonicalAnswer('1/2 * 2/3'), '1/3');
  assert.equal(canonicalAnswer('(1/2)/(3/4)'), '2/3');
  assert.equal(canonicalAnswer('1/3 + 1/7'), '10/21');
  assert.equal(canonicalAnswer('2^-1'), '1/2');
});

test('canonicalAnswer: decimal arithmetic absorbs float noise', () => {
  assert.equal(canonicalAnswer('0.1+0.2'), '3/10');
  assert.equal(canonicalAnswer('0.1+0.2'), canonicalAnswer('0.3'));
  assert.equal(canonicalAnswer('1.5*2'), '3');
  assert.equal(canonicalAnswer('0.25+0.5'), '3/4');
  assert.equal(canonicalAnswer('0.75+0.25'), '1');
  assert.equal(canonicalAnswer('1.05-0.05'), '1');
});

test('canonicalAnswer: percent arithmetic unifies with rationals', () => {
  assert.equal(canonicalAnswer('50%+25%'), '3/4');
  assert.equal(canonicalAnswer('50%+25%'), canonicalAnswer('0.75'));
  assert.equal(canonicalAnswer('25%*2'), '1/2');
  assert.equal(canonicalAnswer('50%+50%'), '1');
  assert.equal(canonicalAnswer('100%-25%'), '3/4');
  assert.equal(canonicalAnswer('10%+10%+10%'), '3/10');
  assert.equal(canonicalAnswer('1/2+50%'), '1');
  assert.equal(canonicalAnswer('0.5+25%'), '3/4');
});

test('canonicalAnswer: irrational values stay non-colliding with rationals', () => {
  assert.ok(canonicalAnswer('sqrt(2)').startsWith('num:'));
  assert.notEqual(canonicalAnswer('sqrt(2)'), canonicalAnswer('1.41421'));
  assert.notEqual(canonicalAnswer('sqrt(2)'), canonicalAnswer('1.41421356'));
  assert.notEqual(canonicalAnswer('pi'), canonicalAnswer('3.14159'));
  assert.notEqual(canonicalAnswer('pi'), canonicalAnswer('22/7'));
  assert.equal(canonicalAnswer('2^0.5'), canonicalAnswer('sqrt(2)'));
  assert.equal(canonicalAnswer('sqrt(8)/2'), canonicalAnswer('sqrt(2)'));
  assert.notEqual(canonicalAnswer('sqrt(3)'), canonicalAnswer('sqrt(2)'));
});

test('canonicalAnswer: non-equivalences stay distinct', () => {
  assert.notEqual(canonicalAnswer('2/3'), canonicalAnswer('0.67'));
  assert.notEqual(canonicalAnswer('1/3'), canonicalAnswer('0.333333'));
  assert.notEqual(canonicalAnswer('5'), canonicalAnswer('6'));
  assert.notEqual(canonicalAnswer('sqrt(2)'), canonicalAnswer('1.41421'));
  assert.equal(canonicalAnswer('1.41421'), '141421/100000');
  assert.notEqual(canonicalAnswer('yes'), canonicalAnswer('no'));
});

test('canonicalAnswer: text fallback strips whitespace and punctuation', () => {
  assert.equal(canonicalAnswer('The Great Gatsby'), 'thegreatgatsby');
  assert.equal(canonicalAnswer('Yes!'), 'yes');
  assert.equal(canonicalAnswer('x = 5'), 'x5');
  assert.equal(canonicalAnswer('multi word answer.'), 'multiwordanswer');
});

test('canonicalAnswer: nullish and blank inputs', () => {
  assert.equal(canonicalAnswer(null), '');
  assert.equal(canonicalAnswer(undefined), '');
  assert.equal(canonicalAnswer(''), '');
  assert.equal(canonicalAnswer('   '), '');
});

// ---- extractFinalAnswer ----

test('extractFinalAnswer: ANSWER marker, last wins', () => {
  assert.equal(extractFinalAnswer('reasoning...\nANSWER: 42'), '42');
  assert.equal(extractFinalAnswer('ANSWER: 1\nmore text\nANSWER: 2'), '2');
  assert.equal(extractFinalAnswer('ANSWER: 1 then ANSWER: 2'), '2');
  assert.equal(extractFinalAnswer('ANSWER: 14311.08803394334'), '14311.08803394334');
  assert.equal(extractFinalAnswer('ANSWER:   42   '), '42');
  assert.equal(extractFinalAnswer('ANSWER: **42**'), '42');
  assert.equal(extractFinalAnswer('ANSWER: 42\nCONFIDENCE: 0.9'), '42');
});

test('extractFinalAnswer: bracket marker forms', () => {
  assert.equal(extractFinalAnswer('reasoning\n[42]'), '42');
  assert.equal(extractFinalAnswer('value is [42]'), '42');
  assert.equal(extractFinalAnswer('[[7]]'), '7');
  assert.equal(extractFinalAnswer('ANSWER: [42]'), '42');
  assert.equal(extractFinalAnswer('\\[ 42 \\]'), '42');
  assert.equal(extractFinalAnswer('see [docs](https://example.com)'), null);
});

test('extractFinalAnswer: boxed marker incl nested braces', () => {
  assert.equal(extractFinalAnswer('so \\boxed{42} done'), '42');
  assert.equal(extractFinalAnswer('\\boxed{\\frac{1}{2}}'), '\\frac{1}{2}');
  assert.equal(extractFinalAnswer('first \\boxed{1} then \\boxed{2}'), '2');
});

test('extractFinalAnswer: **Verified Answer: X** marker', () => {
  assert.equal(extractFinalAnswer('**Verified Answer: 51**'), '51');
  assert.equal(extractFinalAnswer('blah **Verified Answer: 51** end'), '51');
  assert.equal(extractFinalAnswer('Verified Answer: 51'), '51');
});

test('extractFinalAnswer: last marker wins across marker types', () => {
  assert.equal(extractFinalAnswer('ANSWER: 1\nlater:\n\\boxed{2}'), '2');
  assert.equal(extractFinalAnswer('\\boxed{1} then ANSWER: 2'), '2');
  assert.equal(extractFinalAnswer('**Verified Answer: 7** and later ANSWER: 8'), '8');
  assert.equal(extractFinalAnswer('ANSWER: 3 then [4]'), '4');
  assert.equal(extractFinalAnswer('[1] step one, [42] final'), '42');
});

test('extractFinalAnswer: no marker returns null', () => {
  assert.equal(extractFinalAnswer('just some prose with no answer'), null);
  assert.equal(extractFinalAnswer(''), null);
  assert.equal(extractFinalAnswer('   '), null);
  assert.equal(extractFinalAnswer(null), null);
  assert.equal(extractFinalAnswer(undefined), null);
});

// ---- groupByAnswer ----

test('groupByAnswer: canonical grouping, weight sum, count', () => {
  const c1 = cand({ index: 0, answer: '3/4', confidence: 0.5 });
  const c2 = cand({ index: 1, answer: '0.75', confidence: 0.3 });
  const c3 = cand({ index: 2, answer: null, text: 'reasoning\nANSWER: 6/8', confidence: 0.4 });
  const c4 = cand({ index: 3, answer: '1/3', confidence: 0.9 });
  const groups = groupByAnswer([c1, c2, c3, c4]);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].answer, '3/4');
  assert.equal(groups[0].count, 3);
  assert.deepEqual(groups[0].members, [c1, c2, c3]);
  approx(groups[0].weight, 1.2, 1e-9, 'group 3/4 weight');
  assert.equal(groups[1].answer, '1/3');
  assert.equal(groups[1].count, 1);
  approx(groups[1].weight, 0.9, 1e-9, 'group 1/3 weight');
});

test('groupByAnswer: answer ?? text fallback and percent canonicalization', () => {
  const c1 = cand({ index: 0, answer: '1/2', confidence: 0.6 });
  const c2 = cand({ index: 1, answer: null, text: 'reasoning\nANSWER: 50%', confidence: 0.4 });
  const c3 = cand({ index: 2, answer: '', text: 'ANSWER: 0.5', confidence: 0.2 });
  const groups = groupByAnswer([c1, c2, c3]);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].answer, '1/2');
  assert.equal(groups[0].count, 3);
  approx(groups[0].weight, 1.2, 1e-9, 'weight');
});

test('groupByAnswer: empty input and missing confidence', () => {
  assert.deepEqual(groupByAnswer([]), []);
  const bad = cand({ index: 0, answer: '7', confidence: NaN });
  const groups = groupByAnswer([bad]);
  assert.equal(groups[0].count, 1);
  assert.equal(groups[0].weight, 0);
});

// ---- vgSearchSelect ----

test('vgSearchSelect: N=3 untouched (membership), sorted desc, input not mutated', () => {
  const a = cand({ index: 0, confidence: 0.2 });
  const b = cand({ index: 1, confidence: 0.9 });
  const c = cand({ index: 2, confidence: 0.5 });
  const input = [a, b, c];
  const out = vgSearchSelect(input);
  assert.equal(out.length, 3);
  assert.deepEqual(out.map((x) => x.index), [1, 2, 0]);
  assert.deepEqual(input.map((x) => x.index), [0, 1, 2]);
});

test('vgSearchSelect: N=4 default drops bottom 1', () => {
  const cands = [0.2, 0.8, 0.4, 0.6].map((conf, i) => cand({ index: i, confidence: conf }));
  const out = vgSearchSelect(cands);
  assert.equal(out.length, 3);
  assert.deepEqual(out.map((x) => x.index), [1, 3, 2]);
});

test('vgSearchSelect: N=8 default drops bottom 2, N=5/N=6 floor rules', () => {
  const eight = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8].map((conf, i) => cand({ index: i, confidence: conf }));
  const out8 = vgSearchSelect(eight);
  assert.equal(out8.length, 6);
  assert.deepEqual(out8.map((x) => x.index), [7, 6, 5, 4, 3, 2]);

  const five = [0.1, 0.2, 0.3, 0.4, 0.5].map((conf, i) => cand({ index: i, confidence: conf }));
  const out5 = vgSearchSelect(five);
  assert.equal(out5.length, 4);
  assert.deepEqual(out5.map((x) => x.index), [4, 3, 2, 1]);

  const six = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6].map((conf, i) => cand({ index: i, confidence: conf }));
  assert.equal(vgSearchSelect(six).length, 5);
});

test('vgSearchSelect: never drops below 2 but stops dropping at 2', () => {
  const four = [0.1, 0.2, 0.3, 0.4].map((conf, i) => cand({ index: i, confidence: conf }));
  const out = vgSearchSelect(four, { discardBottomFraction: 0.9 });
  assert.equal(out.length, 2);
  assert.deepEqual(out.map((x) => x.index), [3, 2]);
});

test('vgSearchSelect: zero fraction, N<4 large fraction, empty input', () => {
  const four = [0.4, 0.1, 0.3, 0.2].map((conf, i) => cand({ index: i, confidence: conf }));
  const out = vgSearchSelect(four, { discardBottomFraction: 0 });
  assert.equal(out.length, 4);
  assert.deepEqual(out.map((x) => x.index), [0, 2, 3, 1]);

  const two = [cand({ index: 0, confidence: 0.1 }), cand({ index: 1, confidence: 0.9 })];
  const kept = vgSearchSelect(two, { discardBottomFraction: 0.9 });
  assert.equal(kept.length, 2);
  assert.deepEqual(kept.map((x) => x.index), [1, 0]);

  assert.deepEqual(vgSearchSelect([]), []);
});

test('vgSearchSelect: ties keep original order', () => {
  const cands = [0.5, 0.5, 0.5, 0.5, 0.5].map((conf, i) => cand({ index: i, confidence: conf }));
  const out = vgSearchSelect(cands);
  assert.equal(out.length, 4);
  assert.deepEqual(out.map((x) => x.index), [0, 1, 2, 3]);
});

// ---- coRefineAction ----

test('coRefineAction: truth table', () => {
  assert.equal(coRefineAction({ verified: true, confidence: 0.1, round: 0, maxRounds: 3 }), 'HALT');
  assert.equal(coRefineAction({ verified: true, confidence: 0.9, round: 0, maxRounds: 3 }), 'HALT');
  assert.equal(coRefineAction({ verified: false, confidence: 0.9, round: 3, maxRounds: 3 }), 'HALT');
  assert.equal(coRefineAction({ verified: false, confidence: 0.9, round: 4, maxRounds: 3 }), 'HALT');
  assert.equal(coRefineAction({ verified: false, confidence: 0.9, round: 0, maxRounds: 0 }), 'HALT');
  assert.equal(coRefineAction({ verified: false, confidence: 0.55, round: 0, maxRounds: 3 }), 'RETHINK');
  assert.equal(coRefineAction({ verified: false, confidence: 0.8, round: 1, maxRounds: 2 }), 'RETHINK');
  assert.equal(coRefineAction({ verified: false, confidence: 0.54, round: 0, maxRounds: 3 }), 'ALTERNATIVE');
  assert.equal(coRefineAction({ verified: false, confidence: 0, round: 0, maxRounds: 3 }), 'ALTERNATIVE');
  assert.equal(coRefineAction({ verified: false, confidence: 0.2, round: 1, maxRounds: 3 }), 'ALTERNATIVE');
});

test('coRefineAction: flawedFeedback never upgrades HALT or swaps the threshold', () => {
  assert.equal(coRefineAction({ verified: true, confidence: 0.1, round: 0, maxRounds: 3, flawedFeedback: 'sign error' }), 'HALT');
  assert.equal(coRefineAction({ verified: false, confidence: 0.9, round: 2, maxRounds: 2, flawedFeedback: 'bad step' }), 'HALT');
  assert.equal(coRefineAction({ verified: false, confidence: 0.7, round: 0, maxRounds: 3, flawedFeedback: 'bad step' }), 'RETHINK');
  assert.equal(coRefineAction({ verified: false, confidence: 0.2, round: 0, maxRounds: 3, flawedFeedback: 'bad step' }), 'ALTERNATIVE');
});

// ---- selectWinner ----

test('selectWinner: empty input throws a clear Error', () => {
  assert.throws(() => selectWinner([]), /non-empty|candidate/i);
});

test('selectWinner: sandbox wins over a higher-confidence wrong group', () => {
  const low = cand({ index: 0, answer: '1', confidence: 0.3, sandboxOk: true });
  const high = cand({ index: 1, answer: '2', confidence: 0.9, sandboxOk: false });
  const mid = cand({ index: 2, answer: '3', confidence: 0.6, sandboxOk: null });
  const r = selectWinner([low, high, mid]);
  assert.equal(r.winner, low);
  assert.equal(r.reason, 'sandbox');
});

test('selectWinner: sandbox picks the highest-weight sandboxOk group', () => {
  const s1 = cand({ index: 0, answer: '1', confidence: 0.4, sandboxOk: true });
  const s2 = cand({ index: 1, answer: '2', confidence: 0.6, sandboxOk: true });
  const s3 = cand({ index: 2, answer: '3', confidence: 0.99, sandboxOk: false });
  const r = selectWinner([s1, s2, s3]);
  assert.equal(r.winner, s2);
  assert.equal(r.reason, 'sandbox');
});

test('selectWinner: sandbox outranks an unanimous group', () => {
  const sb = cand({ index: 0, answer: '1', confidence: 0.35, sandboxOk: true });
  const u1 = cand({ index: 1, answer: '2', confidence: 0.8, verified: true });
  const u2 = cand({ index: 2, answer: '2', confidence: 0.8, verified: true });
  const r = selectWinner([sb, u1, u2]);
  assert.equal(r.winner, sb);
  assert.equal(r.reason, 'sandbox');
});

test('selectWinner: sandboxCrossValidated treats untagged candidates as sandbox-verified', () => {
  const a = cand({ index: 0, answer: '1', confidence: 0.4 });
  const b = cand({ index: 1, answer: '2', confidence: 0.9 });
  const r = selectWinner([a, b], { sandboxCrossValidated: true });
  assert.equal(r.reason, 'sandbox');
  assert.equal(r.winner, b);
});

test('selectWinner: sandboxCrossValidated still excludes sandboxOk:false', () => {
  const bad = cand({ index: 0, answer: '1', confidence: 0.9, sandboxOk: false });
  const ok = cand({ index: 1, answer: '2', confidence: 0.3 });
  const r = selectWinner([bad, ok], { sandboxCrossValidated: true });
  assert.equal(r.reason, 'sandbox');
  assert.equal(r.winner, ok);
});

test('selectWinner: sandboxCrossValidated false or absent ignores untagged candidates', () => {
  const a = cand({ index: 0, answer: '1', confidence: 0.4 });
  const b = cand({ index: 1, answer: '2', confidence: 0.9 });
  for (const opts of [undefined, {}, { sandboxCrossValidated: false }]) {
    const r = selectWinner([a, b], opts);
    assert.equal(r.reason, 'weighted');
    assert.equal(r.winner, b);
  }
});

test('selectWinner: sandboxCrossValidated falls through when every candidate is sandboxOk:false', () => {
  const a = cand({ index: 0, answer: '1', confidence: 0.4, sandboxOk: false });
  const b = cand({ index: 1, answer: '2', confidence: 0.9, sandboxOk: false });
  const r = selectWinner([a, b], { sandboxCrossValidated: true });
  assert.equal(r.reason, 'weighted');
  assert.equal(r.winner, b);
});

test('selectWinner: sandboxCrossValidated groups equivalent answers and picks the heaviest', () => {
  const a1 = cand({ index: 0, answer: '3/4', confidence: 0.4 });
  const a2 = cand({ index: 1, answer: '0.75', confidence: 0.35 });
  const b = cand({ index: 2, answer: '1/2', confidence: 0.6 });
  const r = selectWinner([a1, a2, b], { sandboxCrossValidated: true });
  assert.equal(r.reason, 'sandbox');
  assert.equal(r.winner, a1);
});

test('selectWinner: sandboxCrossValidated pools explicit sandboxOk:true with untagged', () => {
  const tagged = cand({ index: 0, answer: '9', confidence: 0.2, sandboxOk: true });
  const loose = cand({ index: 1, answer: '8', confidence: 0.8 });
  const rejected = cand({ index: 2, answer: '7', confidence: 0.95, sandboxOk: false });
  const r = selectWinner([tagged, loose, rejected], { sandboxCrossValidated: true });
  assert.equal(r.reason, 'sandbox');
  assert.equal(r.winner, loose);
});

test('selectWinner: unanimous verified group beats a higher-confidence outlier', () => {
  const u1 = cand({ index: 0, answer: '42', confidence: 0.6, verified: true });
  const u2 = cand({ index: 1, answer: '42', confidence: 0.7, verified: true });
  const out = cand({ index: 2, answer: '9', confidence: 0.95, verified: false });
  const r = selectWinner([u1, u2, out]);
  assert.equal(r.reason, 'unanimous');
  assert.equal(r.winner, u2);
});

test('selectWinner: unanimous also holds when verified is undefined (not false)', () => {
  const u1 = cand({ index: 0, answer: '42', confidence: 0.6 });
  const u2 = cand({ index: 1, answer: '42', confidence: 0.6 });
  const out = cand({ index: 2, answer: '9', confidence: 0.9, verified: false });
  const r = selectWinner([u1, u2, out]);
  assert.equal(r.reason, 'unanimous');
  assert.equal(r.winner, u1);
});

test('selectWinner: a verified:false member breaks unanimity, falls to weighted', () => {
  const m1 = cand({ index: 0, answer: '5', confidence: 0.6, verified: true });
  const m2 = cand({ index: 1, answer: '5', confidence: 0.5, verified: false });
  const other = cand({ index: 2, answer: '6', confidence: 0.55, verified: true });
  const r = selectWinner([m1, m2, other]);
  assert.equal(r.reason, 'weighted');
  assert.equal(r.winner, m1);
});

test('selectWinner: weighted picks the heaviest group and reports sorted groups', () => {
  const a = cand({ index: 0, answer: '7', confidence: 0.9 });
  const b = cand({ index: 1, answer: '8', confidence: 0.2 });
  const r = selectWinner([a, b]);
  assert.equal(r.reason, 'weighted');
  assert.equal(r.winner, a);
  assert.deepEqual(r.groups, [
    { answer: '7', weight: 0.9, count: 1 },
    { answer: '8', weight: 0.2, count: 1 },
  ]);
});

test('selectWinner: single candidate is weighted, not unanimous', () => {
  const solo = cand({ index: 0, answer: '5', confidence: 0.8, verified: true });
  const r = selectWinner([solo]);
  assert.equal(r.winner, solo);
  assert.equal(r.reason, 'weighted');
});

test('selectWinner: 10% near-tie prefers the group with a verified:true member', () => {
  const a1 = cand({ index: 0, answer: '10', confidence: 0.5, verified: false });
  const a2 = cand({ index: 1, answer: '10', confidence: 0.5 });
  const b1 = cand({ index: 2, answer: '11', confidence: 0.95, verified: true });
  const r = selectWinner([a1, a2, b1]);
  assert.equal(r.reason, 'tiebreak');
  assert.equal(r.winner, b1);
  assert.equal(r.groups[0].answer, '10');
  approx(r.groups[0].weight, 1.0);
  approx(r.groups[1].weight, 0.95);
});

test('selectWinner: 10% near-tie falls back to highest single confidence', () => {
  const a1 = cand({ index: 0, answer: '20', confidence: 0.5, verified: false });
  const a2 = cand({ index: 1, answer: '20', confidence: 0.5 });
  const b1 = cand({ index: 2, answer: '21', confidence: 0.95 });
  const r = selectWinner([a1, a2, b1]);
  assert.equal(r.reason, 'tiebreak');
  assert.equal(r.winner, b1);
});

test('selectWinner: fully tied weight resolves to the lowest index', () => {
  const bIdx1 = cand({ index: 1, answer: 'b', confidence: 0.8 });
  const aIdx0 = cand({ index: 0, answer: 'a', confidence: 0.8 });
  const r = selectWinner([bIdx1, aIdx0]);
  assert.equal(r.winner, aIdx0);
  assert.equal(r.reason, 'tiebreak');
});

test('selectWinner: tied weight prefers a verified member before the index rule', () => {
  const a = cand({ index: 0, answer: 'a', confidence: 0.8 });
  const b = cand({ index: 1, answer: 'b', confidence: 0.8, verified: true });
  const r = selectWinner([a, b]);
  assert.equal(r.winner, b);
  assert.equal(r.reason, 'tiebreak');
});

test('selectWinner: all-zero weights tie-break to the lowest index', () => {
  const z3 = cand({ index: 3, answer: 'x', confidence: 0 });
  const z1 = cand({ index: 1, answer: 'y', confidence: 0 });
  const r = selectWinner([z3, z1]);
  assert.equal(r.winner, z1);
  assert.equal(r.reason, 'tiebreak');
});

test('selectWinner: never throws on varied non-empty input', () => {
  const variants = [
    [cand({ index: 0, answer: 'x', confidence: NaN })],
    [cand({ index: 0, answer: null, text: '', confidence: 0.5 })],
    [
      cand({ index: 0, answer: '1', confidence: 0.4 }),
      cand({ index: 1, answer: '2', confidence: 0.4 }),
      cand({ index: 2, answer: '3', confidence: 0.4 }),
    ],
  ];
  for (const cs of variants) {
    const r = selectWinner(cs);
    assert.ok(r.winner && typeof r.winner.index === 'number');
    assert.ok(['sandbox', 'unanimous', 'weighted', 'tiebreak'].includes(r.reason));
  }
});

console.log(`\nsets: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
