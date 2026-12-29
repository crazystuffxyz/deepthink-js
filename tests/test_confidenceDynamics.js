// test_confidenceDynamics.js - pure unit tests, no LLM needed
'use strict';

import assert from 'node:assert/strict';
import {
  perTokenConfidence,
  analyzeTrajectory,
  consilienceScore,
  shouldAbortEarly,
  makeEarlyAbort,
  combineFallbackSignals
} from '../dist/thinking/confidenceDynamics.js';

let pass = 0, fail = 0;
function test(label, fn) {
  try { fn(); console.log(`  ok  ${label}`); pass++; }
  catch (e) { console.log(`  FAIL ${label}\n      ${e.message}`); fail++; }
}

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const tok = (c) => ({ token: 'x', logprob: -c });
const traj = (confs) => confs.map(tok);
const near = (a, b, label, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps, `${label}: ${a} vs ${b}`);
const finite01 = (x, label) => {
  assert.ok(Number.isFinite(x), `${label}: not finite (${x})`);
  assert.ok(x >= 0 && x <= 1, `${label}: out of range (${x})`);
};

function naiveWindowMin(confs, w) {
  const n = confs.length;
  if (n <= w) return confs.reduce((a, b) => a + b, 0) / n;
  let lo = Infinity;
  for (let i = 0; i + w <= n; i++) {
    let s = 0;
    for (let j = 0; j < w; j++) s += confs[i + j];
    if (s / w < lo) lo = s / w;
  }
  return lo;
}

console.log('test_confidenceDynamics');

// perTokenConfidence
test('perTokenConfidence: lone logprob', () => {
  assert.equal(perTokenConfidence({ token: 'a', logprob: -0.7 }), 0.7);
  assert.equal(perTokenConfidence({ token: 'a', logprob: -3.5 }), 3.5);
});

test('perTokenConfidence: top_logprobs mean overrides scalar', () => {
  const t = { token: 'a', logprob: -9, top_logprobs: [{ token: 'a', logprob: -0.1 }, { token: 'b', logprob: -0.5 }, { token: 'c', logprob: -0.9 }] };
  near(perTokenConfidence(t), 0.5, 'top mean');
});

test('perTokenConfidence: empty top_logprobs falls back to scalar', () => {
  near(perTokenConfidence({ token: 'a', logprob: -0.4, top_logprobs: [] }), 0.4, 'empty top fallback');
});

test('perTokenConfidence: NaN and invalid inputs clamp to 0', () => {
  assert.equal(perTokenConfidence({ token: 'a', logprob: NaN }), 0);
  assert.equal(perTokenConfidence({ token: 'a', logprob: -0.5, top_logprobs: [{ token: 'a', logprob: -0.2 }, { token: 'b', logprob: NaN }] }), 0);
  assert.equal(perTokenConfidence({ token: 'a', logprob: 3 }), 0);
  assert.equal(perTokenConfidence({ token: 'a', logprob: 0 }), 0);
});

// analyzeTrajectory core metrics
test('analyzeTrajectory: empty input gives safe zero metrics', () => {
  const m = analyzeTrajectory([]);
  assert.equal(m.signalSource, 'logprobs');
  assert.equal(m.tokenCount, 0);
  assert.equal(m.meanConf, 0);
  assert.equal(m.lowestGroupConf, 0);
  assert.equal(m.tailConf, 0);
  assert.equal(m.consilience, 0);
  assert.equal(m.groupSize, 1);
  assert.equal(m.earlyAbort, false);
  assert.equal(m.abortAt, null);
});

test('analyzeTrajectory: single token is safe', () => {
  const m = analyzeTrajectory([tok(0.6)]);
  assert.equal(m.tokenCount, 1);
  near(m.meanConf, 0.6, 'mean');
  near(m.lowestGroupConf, 0.6, 'lowest');
  near(m.tailConf, 0.6, 'tail');
  finite01(m.consilience, 'consilience');
  assert.equal(m.earlyAbort, false);
  assert.equal(m.abortAt, null);
});

test('analyzeTrajectory: mean, group size default and tail on a known list', () => {
  const confs = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1.0];
  const m = analyzeTrajectory(traj(confs));
  assert.equal(m.tokenCount, 10);
  near(m.meanConf, 0.55, 'mean');
  assert.equal(m.groupSize, 1);
  near(m.lowestGroupConf, 0.1, 'lowest');
  near(m.tailConf, 0.95, 'tail');
  assert.equal(m.signalSource, 'logprobs');
});

test('analyzeTrajectory: custom groupSize and tailFraction', () => {
  const confs = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1.0];
  const m = analyzeTrajectory(traj(confs), { groupSize: 3, tailFraction: 0.5 });
  assert.equal(m.groupSize, 3);
  near(m.lowestGroupConf, naiveWindowMin(confs, 3), 'lowest group 3');
  near(m.tailConf, 0.8, 'tail half');
  near(analyzeTrajectory(traj(confs), { tailFraction: 0.01 }).tailConf, 1.0, 'tail at least 1 token');
  near(analyzeTrajectory(traj(confs), { tailFraction: 2 }).tailConf, 0.55, 'tail clamped to n');
});

test('analyzeTrajectory: n <= groupSize collapses to single window mean', () => {
  const m = analyzeTrajectory(traj([0.2, 0.9, 0.4]), { groupSize: 5 });
  assert.equal(m.groupSize, 5);
  near(m.lowestGroupConf, m.meanConf, 'single window');
  near(m.meanConf, 0.5, 'mean');
});

test('groupSize default formula across n', () => {
  for (const n of [1, 2, 7, 8, 15, 16, 63, 64, 80, 1024, 8192, 9000]) {
    const m = analyzeTrajectory(traj(Array(n).fill(0.5)));
    const expected = Math.max(1, Math.min(1024, Math.floor(n / 8) || 1));
    assert.equal(m.groupSize, expected, `n=${n}`);
  }
});

test('lowestGroupConf brute-force cross-check on random arrays', () => {
  const r = rng(12345);
  for (let trial = 0; trial < 50; trial++) {
    const n = 1 + Math.floor(r() * 150);
    const confs = Array.from({ length: n }, () => Math.round((0.01 + r() * 1.5) * 1e6) / 1e6);
    const optSets = [undefined, { groupSize: 1 + Math.floor(r() * n) }, { groupSize: 1 + Math.floor(r() * 40) }];
    for (const o of optSets) {
      const m = analyzeTrajectory(traj(confs), o);
      const w = o ? o.groupSize : Math.max(1, Math.min(1024, Math.floor(n / 8) || 1));
      assert.equal(m.groupSize, w, `n=${n} w=${w}`);
      near(m.lowestGroupConf, naiveWindowMin(confs, w), `lowest n=${n} w=${w}`);
      near(m.meanConf, confs.reduce((a, b) => a + b, 0) / n, `mean n=${n}`);
      const tn = Math.max(1, Math.ceil(n * 0.2));
      near(m.tailConf, confs.slice(-tn).reduce((a, b) => a + b, 0) / tn, `tail n=${n}`);
    }
  }
});

// consilience
test('consilience: rising beats flat-high with the same tail', () => {
  const flatConfs = Array(20).fill(0.8);
  const risingConfs = [...Array(16).fill(0.2), ...Array(4).fill(0.8)];
  const flat = consilienceScore(flatConfs);
  const rising = consilienceScore(risingConfs);
  assert.ok(rising > 0.5, `rising should be > 0.5, got ${rising}`);
  assert.ok(flat < rising, `flat ${flat} must be < rising ${rising}`);
  const fm = analyzeTrajectory(traj(flatConfs));
  const rm = analyzeTrajectory(traj(risingConfs));
  near(fm.tailConf, rm.tailConf, 'same tail');
  assert.ok(fm.consilience < rm.consilience, `metrics flat ${fm.consilience} vs rising ${rm.consilience}`);
});

test('consilience: falling < 0.5 and always within [0,1]', () => {
  const falling = [...Array(16).fill(0.9), ...Array(4).fill(0.1)];
  assert.ok(consilienceScore(falling) < 0.5, 'falling below 0.5');
  const r = rng(777);
  for (let i = 0; i < 100; i++) {
    const n = 1 + Math.floor(r() * 60);
    const confs = Array.from({ length: n }, () => r() * 2);
    finite01(consilienceScore(confs), `rand ${i}`);
  }
});

test('consilience: difficulty >= 2 penalizes flat-high only', () => {
  const flatConfs = Array(20).fill(0.85);
  const flat0 = consilienceScore(flatConfs, { difficulty: 0 });
  const flat2 = consilienceScore(flatConfs, { difficulty: 2 });
  const flat4 = consilienceScore(flatConfs, { difficulty: 4 });
  assert.ok(flat2 < flat0, `flat2 ${flat2} < flat0 ${flat0}`);
  assert.equal(flat4, flat2);
  const risingConfs = [...Array(16).fill(0.15), ...Array(4).fill(0.85)];
  assert.equal(consilienceScore(risingConfs, { difficulty: 2 }), consilienceScore(risingConfs, { difficulty: 0 }));
  const m0 = analyzeTrajectory(traj(flatConfs), { difficulty: 0 });
  const m2 = analyzeTrajectory(traj(flatConfs), { difficulty: 2 });
  assert.ok(m2.consilience < m0.consilience, 'analyzeTrajectory forwards difficulty');
});

test('consilience: empty and junk inputs stay finite', () => {
  assert.equal(consilienceScore([]), 0);
  finite01(consilienceScore([0.42]), 'single');
  finite01(consilienceScore([NaN, -5, 0.5]), 'junk');
  finite01(consilienceScore([0, 0, 0, 0]), 'zeros');
});

// shouldAbortEarly
test('shouldAbortEarly: short arrays are safe', () => {
  assert.deepEqual(shouldAbortEarly([]), { abort: false, at: null });
  assert.deepEqual(shouldAbortEarly([0, 0, 0]), { abort: false, at: null });
  assert.deepEqual(shouldAbortEarly([0, 0, 0, 0], { warmup: 4, window: 2 }), { abort: false, at: null });
});

test('shouldAbortEarly: abort boundary at warmup', () => {
  assert.deepEqual(shouldAbortEarly([0, 0, 0, 0, 0], { warmup: 4, window: 2 }), { abort: true, at: 4 });
  assert.deepEqual(shouldAbortEarly([0, 0, 0, 0], { warmup: 4, window: 2 }), { abort: false, at: null });
});

test('shouldAbortEarly: only the trailing window counts', () => {
  assert.deepEqual(shouldAbortEarly([1, 1, 1, 0, 0], { warmup: 4, window: 2 }), { abort: true, at: 4 });
  assert.deepEqual(shouldAbortEarly([1, 1, 1, 1, 0], { warmup: 4, window: 2 }), { abort: false, at: null });
  assert.deepEqual(shouldAbortEarly([0, 0, 0, 0, 1], { warmup: 4, window: 2 }), { abort: false, at: null });
});

test('shouldAbortEarly: strict less-than at threshold', () => {
  assert.deepEqual(shouldAbortEarly([0.5, 0.5, 0.5], { warmup: 1, window: 2, threshold: 0.5 }), { abort: false, at: null });
  assert.deepEqual(shouldAbortEarly([0.25, 0.25, 0.25], { warmup: 1, window: 2, threshold: 0.5 }), { abort: true, at: 1 });
});

test('shouldAbortEarly: defaults are warmup 64, window 32, threshold 0.05', () => {
  assert.deepEqual(shouldAbortEarly(Array(64).fill(0)), { abort: false, at: null });
  assert.deepEqual(shouldAbortEarly(Array(65).fill(0)), { abort: true, at: 64 });
  const healthy = [...Array(64).fill(0.9), ...Array(40).fill(0.9)];
  assert.deepEqual(shouldAbortEarly(healthy), { abort: false, at: null });
  // 31 low tokens in the window first dip the mean under 0.05 at index 70
  const dips = Array(100).fill(0.9);
  for (let i = 40; i <= 70; i++) dips[i] = 0.01;
  assert.deepEqual(shouldAbortEarly(dips), { abort: true, at: 70 });
});

test('shouldAbortEarly: returns the first abort index and survives NaN', () => {
  const c = Array(30).fill(1);
  c[6] = 0; c[7] = 0; c[20] = 0; c[21] = 0;
  assert.deepEqual(shouldAbortEarly(c, { warmup: 4, window: 2 }), { abort: true, at: 7 });
  assert.deepEqual(shouldAbortEarly(Array(65).fill(NaN), { warmup: 4, window: 2 }), { abort: true, at: 4 });
});

test('analyzeTrajectory: earlyAbort fields wired through', () => {
  const bad = analyzeTrajectory(traj(Array(80).fill(0)), { warmup: 8, window: 4, abortThreshold: 0.05 });
  assert.equal(bad.earlyAbort, true);
  assert.equal(bad.abortAt, 8);
  const good = analyzeTrajectory(traj(Array(80).fill(0.5)), { warmup: 8, window: 4, abortThreshold: 0.05 });
  assert.equal(good.earlyAbort, false);
  assert.equal(good.abortAt, null);
});

// makeEarlyAbort
test('makeEarlyAbort: matches shouldAbortEarly over random trajectories', () => {
  const r = rng(987654);
  const optSets = [
    { warmup: 0, window: 1, threshold: 0.05 },
    { warmup: 4, window: 2, threshold: 0.05 },
    { warmup: 16, window: 8, threshold: 0.2 },
    { warmup: 64, window: 32, threshold: 0.05 },
    { warmup: 1, window: 4, threshold: 0.5 }
  ];
  let aborts = 0;
  for (let trial = 0; trial < 40; trial++) {
    const n = 1 + Math.floor(r() * 260);
    const lowBias = r() < 0.6;
    const confs = Array.from({ length: n }, () => {
      const x = r();
      return lowBias && r() < 0.6 ? x * 0.08 : x;
    });
    const o = optSets[trial % optSets.length];
    const expected = shouldAbortEarly(confs, o);
    const ea = makeEarlyAbort({ warmup: o.warmup, window: o.window, abortThreshold: o.threshold });
    let at = null;
    for (let i = 0; i < n; i++) {
      const res = ea.push(tok(confs[i]));
      if (res.abort) { at = res.at; break; }
    }
    assert.equal(at, expected.at, `trial ${trial} n=${n}`);
    assert.equal(ea.abortedAt(), expected.at, `abortedAt trial ${trial}`);
    if (expected.abort) aborts++;
  }
  assert.ok(aborts > 0, 'random suite should hit abort cases');
});

test('makeEarlyAbort: default window boundary and long ring wrap', () => {
  const confs = [...Array(150).fill(0.9), ...Array(50).fill(0)];
  const expected = shouldAbortEarly(confs);
  assert.deepEqual(expected, { abort: true, at: 180 });
  const ea = makeEarlyAbort();
  let at = null;
  for (const c of confs) {
    const res = ea.push(tok(c));
    if (res.abort) { at = res.at; break; }
  }
  assert.equal(at, 180);
  assert.equal(ea.abortedAt(), 180);
});

test('makeEarlyAbort: latching and reset', () => {
  const ea = makeEarlyAbort({ warmup: 2, window: 2, abortThreshold: 0.5 });
  assert.equal(ea.abortedAt(), null);
  assert.deepEqual(ea.push(tok(0.9)), { abort: false, at: null });
  assert.deepEqual(ea.push(tok(0.9)), { abort: false, at: null });
  assert.deepEqual(ea.push(tok(0.0)), { abort: true, at: 2 });
  assert.equal(ea.abortedAt(), 2);
  assert.deepEqual(ea.push(tok(0.9)), { abort: true, at: 2 });
  assert.deepEqual(ea.push(tok(0.9)), { abort: true, at: 2 });
  assert.equal(ea.abortedAt(), 2);
  ea.reset();
  assert.equal(ea.abortedAt(), null);
  assert.deepEqual(ea.push(tok(0.9)), { abort: false, at: null });
  assert.deepEqual(ea.push(tok(0.9)), { abort: false, at: null });
  assert.deepEqual(ea.push(tok(0.9)), { abort: false, at: null });
  assert.equal(ea.abortedAt(), null);
});

test('makeEarlyAbort: top_logprobs tokens match scalar confidences', () => {
  const confs = [0.9, 0.9, 0.02, 0.02, 0.9, 0.9, 0.9];
  const tops = confs.map((c) => ({
    token: 't',
    logprob: -99,
    top_logprobs: [0, 1, 2, 3].map((k) => ({ token: `v${k}`, logprob: -c }))
  }));
  const expected = shouldAbortEarly(confs, { warmup: 2, window: 2, threshold: 0.2 });
  assert.deepEqual(expected, { abort: true, at: 3 });
  const ea = makeEarlyAbort({ warmup: 2, window: 2, abortThreshold: 0.2 });
  let at = null;
  for (const t of tops) {
    const res = ea.push(t);
    if (res.abort) { at = res.at; break; }
  }
  assert.equal(at, expected.at);
});

test('makeEarlyAbort: long trajectory matches shouldAbortEarly', () => {
  const r = rng(31337);
  const confs = Array.from({ length: 20000 }, () => (r() < 0.05 ? 0.5 : 0.9));
  const expected = shouldAbortEarly(confs);
  const ea = makeEarlyAbort();
  let at = null;
  for (const c of confs) {
    const res = ea.push(tok(c));
    if (res.abort) { at = res.at; break; }
  }
  assert.equal(at, expected.at);
  assert.equal(ea.abortedAt(), expected.at);
});

// combineFallbackSignals
test('combineFallbackSignals: decision_model branch with soundness', () => {
  const a = combineFallbackSignals({ soundness: 0.8, verbalConfidence: 0.6 });
  assert.equal(a.signalSource, 'decision_model');
  near(a.score, 0.75, '0.75*0.8 + 0.25*0.6');
  const b = combineFallbackSignals({ soundness: 0.8 });
  assert.equal(b.signalSource, 'decision_model');
  near(b.score, 0.725, 'verbal default 0.5');
  const z = combineFallbackSignals({ soundness: 0 });
  assert.equal(z.signalSource, 'decision_model');
  near(z.score, 0.125, 'zero soundness is still a signal');
  const clamped = combineFallbackSignals({ soundness: 2, verbalConfidence: 1 });
  assert.equal(clamped.signalSource, 'decision_model');
  assert.equal(clamped.score, 1);
  const ignoreBonus = combineFallbackSignals({ soundness: 0.4, verbalConfidence: 0.4, structural: { hasExploration: true } });
  assert.equal(ignoreBonus.signalSource, 'decision_model');
  near(ignoreBonus.score, 0.4, 'exploration bonus not applied to decision_model');
});

test('combineFallbackSignals: heuristic branch', () => {
  const a = combineFallbackSignals({ soundness: null, verbalConfidence: 0.9 });
  assert.equal(a.signalSource, 'heuristic');
  near(a.score, 0.9, 'verbal only');
  const b = combineFallbackSignals({ soundness: null, verbalConfidence: 0.6, structural: { hasExploration: true } });
  assert.equal(b.signalSource, 'heuristic');
  near(b.score, 0.65, 'exploration bonus');
  const c = combineFallbackSignals({ soundness: null, verbalConfidence: 0.97, structural: { hasExploration: true } });
  assert.equal(c.signalSource, 'heuristic');
  assert.equal(c.score, 1);
  const d = combineFallbackSignals({ soundness: null, verbalConfidence: 0.6, structural: { hasExploration: false } });
  near(d.score, 0.6, 'no bonus when not explored');
  const e = combineFallbackSignals({ soundness: undefined, verbalConfidence: undefined, structural: null });
  assert.equal(e.signalSource, 'heuristic');
  near(e.score, 0.5, 'defaults to 0.5');
  const f = combineFallbackSignals({ structural: { hasExploration: true } });
  near(f.score, 0.55, 'exploration on default verbal');
});

test('combineFallbackSignals: NaN and missing inputs stay finite', () => {
  for (const s of [{ soundness: NaN, verbalConfidence: NaN }, {}, undefined, { soundness: null, verbalConfidence: null, structural: {} }]) {
    const r = combineFallbackSignals(s);
    finite01(r.score, 'score');
    assert.ok(r.signalSource === 'decision_model' || r.signalSource === 'heuristic');
  }
  const neg = combineFallbackSignals({ soundness: -1, verbalConfidence: -2 });
  finite01(neg.score, 'negative clamp');
  assert.equal(neg.score, 0);
});

// never NaN on short / empty inputs
test('all metrics stay finite and in range on short or dirty inputs', () => {
  const cases = [
    [],
    [{ token: 'x', logprob: NaN }],
    [{ token: 'x', logprob: 0 }],
    [tok(0.5), tok(NaN)],
    [tok(0.01)],
    [{ token: 'x', logprob: -1, top_logprobs: [{ token: 'a', logprob: NaN }] }]
  ];
  for (const logprobs of cases) {
    const m = analyzeTrajectory(logprobs);
    assert.equal(m.signalSource, 'logprobs');
    for (const k of ['tokenCount', 'meanConf', 'lowestGroupConf', 'tailConf', 'consilience', 'groupSize']) {
      assert.ok(Number.isFinite(m[k]), `${k} not finite for n=${logprobs.length}`);
    }
    finite01(m.consilience, 'consilience range');
    assert.ok(m.meanConf >= 0 && m.lowestGroupConf >= 0 && m.tailConf >= 0);
    assert.equal(m.earlyAbort, m.abortAt !== null);
  }
  assert.deepEqual(shouldAbortEarly([]), { abort: false, at: null });
  const ea = makeEarlyAbort();
  assert.deepEqual(ea.push({ token: 'x', logprob: NaN }), { abort: false, at: null });
  assert.equal(ea.abortedAt(), null);
});

console.log(`\n  ${pass} pass, ${fail} fail`);
process.exit(fail === 0 ? 0 : 1);
