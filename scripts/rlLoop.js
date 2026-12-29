// scripts/rlLoop.js: the always-on improvement loop.
//
// one cycle: evolve (light pop/gens + mini-batched scoring) -> challenger vs
// the standing champion on the same items (paired sign test) -> record ->
// optionally promote the prompt.
// state lives in data/evolved/rl-state.json (history + all-time best) and the
// champion prompt lands in data/evolved/rl-best/summary.json in the shape
// loadBest()/evolvedApply expect, so generate({ evolvedApply:
// 'data/evolved/rl-best' }) picks it up automatically.
// decision-model routing predictions for each evaluated item land in
// data/evolved/rl-brier.jsonl (jsonl, one line per item).
//
// usage:
//   node scripts/rlLoop.js                # one light cycle (pop 4, gens 2)
//   node scripts/rlLoop.js --loop 5       # 5 cycles back-to-back
//   node scripts/rlLoop.js --pop 8 --gens 3 --eval-sample 10
//   node scripts/rlLoop.js --no-promote   # measure only, never touch rl-best
//   node scripts/rlLoop.js --holdout 0.2  # sha256 holdout ratio (0..0.5, 0 disables)
//   node scripts/rlLoop.js --temp 0.4     # sampling temperature for every eval
//   node scripts/rlLoop.js --no-brier     # skip decision-model Brier predictions
'use strict';

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'url';
import Deepthink, { evolvePrompts, BENCH, OOD_BENCH, decide } from '../dist/index.js';
import { evalCandidate } from '../dist/thinking/evolvedThinking.js';

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
const hasFlag = (name) => process.argv.includes(`--${name}`);

const CYCLES = parseInt(arg('loop', '1'), 10);
const POP = parseInt(arg('pop', '4'), 10);
const GENS = parseInt(arg('gens', '2'), 10);
const EVAL_SAMPLE = parseInt(arg('eval-sample', '5'), 10);
const DEFAULT_TEMP = 0.4;
// --holdout is the expected fraction of items held out; 0 disables the split
const HOLDOUT = Number.isFinite(Number(arg('holdout', '0.2')))
  ? Math.min(0.5, Math.max(0, Number(arg('holdout', '0.2'))))
  : 0.2;
const TEMP = Number.isFinite(Number(arg('temp', process.env.DEEPTHINK_RL_TEMP || String(DEFAULT_TEMP))))
  ? Math.max(0, Number(arg('temp', process.env.DEEPTHINK_RL_TEMP || String(DEFAULT_TEMP))))
  : DEFAULT_TEMP;
const PROMOTE = !hasFlag('no-promote');
const BRIER_ON = !hasFlag('no-brier');
// item outcome for Brier scoring: 1 when the item scored at least half credit
const SOLVED_AT = 0.5;
const model = process.env.DEEPTHINK_TEST_MODEL || 'gemma4:31b-cloud';
const baseStateDir = process.env.DEEPTHINK_RL_DIR || path.resolve('data/evolved');

function pathsFor(dir) {
  return {
    stateDir: dir,
    stateFile: path.join(dir, 'rl-state.json'),
    // loadBest() wants a DIRECTORY with summary.json inside, so the champion
    // rides at data/evolved/rl-best/summary.json and evolvedApply points at rl-best
    bestDir: path.join(dir, 'rl-best'),
    bestFile: path.join(dir, 'rl-best', 'summary.json'),
    brierFile: path.join(dir, 'rl-brier.jsonl'),
  };
}

// regression guard for the no-champion path: strict improvement only. any
// tolerance window lets worse challengers ratchet the champion down.
export function decidePromotion(prevBest, fit) {
  const hasPrev = prevBest !== null && prevBest !== undefined && Number.isFinite(Number(prevBest));
  if (!hasPrev) return true;
  return Number.isFinite(Number(fit)) && Number(fit) > Number(prevBest);
}

// deterministic holdout: sha256(id) -> [0,1), items with bucket < ratio sit out
// of the selection bank. order-free, so re-sorting the bench never moves an
// item across the split.
export function holdoutBucket(id) {
  return parseInt(createHash('sha256').update(String(id)).digest('hex').slice(0, 8), 16) / 0x100000000;
}
export const hashBucket = holdoutBucket;

// ratio = expected held-out fraction (default 0.2, so ~20% of the bench).
// small benches keep the full bank for selection rather than starving train.
export function splitHoldout(bench, holdout = HOLDOUT) {
  const ratio = Number.isFinite(Number(holdout)) ? Math.min(0.5, Math.max(0, Number(holdout))) : HOLDOUT;
  const holdoutItems = bench.filter((it) => holdoutBucket(it.id) < ratio);
  const trainAll = bench.filter((it) => holdoutBucket(it.id) >= ratio);
  const train = trainAll.length >= 4 ? trainAll : bench;
  return { train, holdout: train.length === bench.length ? [] : holdoutItems };
}

// mean Brier over [{ p, y }] or calibration records ({ predictedProb, actualOutcome }).
// null when there is nothing usable to score.
export function brierScore(preds) {
  if (!Array.isArray(preds) || !preds.length) return null;
  let sum = 0;
  let n = 0;
  for (const it of preds) {
    if (!it || typeof it !== 'object') continue;
    const p = Number(it.p !== undefined ? it.p : it.predictedProb);
    const y = Number(it.y !== undefined ? it.y : it.actualOutcome);
    if (!Number.isFinite(p) || !Number.isFinite(y)) continue;
    const d = Math.min(1, Math.max(0, p)) - y;
    sum += d * d;
    n++;
  }
  return n ? sum / n : null;
}

// evalCandidate and llmRewrite pin their own temperature and drop
// opts.options.temperature, so the loop rewrites the call opts at the
// callChat seam. judge/scoring calls pinned at 0 stay deterministic.
export function applyTemperature(opts, temp) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const optT = o.options && o.options.temperature !== undefined ? Number(o.options.temperature) : NaN;
  const topT = o.temperature !== undefined ? Number(o.temperature) : NaN;
  const pinned = Number.isFinite(optT) ? optT : topT;
  if (pinned === 0) return o;
  const t = Number.isFinite(Number(temp)) && Number(temp) >= 0 ? Number(temp) : DEFAULT_TEMP;
  return { ...o, temperature: t, options: { ...(o.options || {}), temperature: t } };
}

export function withTemperature(callChat, temp) {
  return (msgs, stream, onChunk, opts) => callChat(msgs, stream, onChunk, applyTemperature(opts, temp));
}

function pickScore(x) {
  if (typeof x === 'number') return { id: null, score: x };
  if (x && typeof x === 'object') {
    const v = x.weighted !== undefined ? x.weighted : x.score;
    return { id: x.id !== undefined ? x.id : x.itemId !== undefined ? x.itemId : null, score: Number(v) };
  }
  return { id: null, score: NaN };
}

// P(X >= k) for X ~ Bin(m, 0.5), one-sided
function binomialTail(k, m) {
  if (m <= 0) return 1;
  let term = Math.pow(0.5, m);
  let sum = 0;
  for (let i = 0; i <= m; i++) {
    if (i >= k) sum += term;
    term = (term * (m - i)) / (i + 1);
  }
  return Math.min(1, sum);
}

// paired comparison: A = challenger scores, B = champion scores, scored on the
// same items. numbers or {id|itemId, score|weighted} objects; ids align the
// pair, otherwise index order. promotes only when the mean delta is positive
// AND the sign test favors the challenger (wins > losses, ties drop out).
export function pairedCompare(scoresA, scoresB) {
  const A = Array.isArray(scoresA) ? scoresA.map(pickScore) : [];
  const B = Array.isArray(scoresB) ? scoresB.map(pickScore) : [];
  const byId = A.length > 0 && B.length > 0 && A.every((p) => p.id !== null) && B.every((p) => p.id !== null);
  const pairs = [];
  if (byId) {
    const bMap = new Map(B.map((p) => [String(p.id), p.score]));
    for (const a of A) {
      const b = bMap.get(String(a.id));
      if (b === undefined) continue;
      pairs.push([a.score, b]);
    }
  } else {
    const n = Math.min(A.length, B.length);
    for (let i = 0; i < n; i++) pairs.push([A[i].score, B[i].score]);
  }
  const eps = 1e-12;
  let wins = 0;
  let losses = 0;
  let ties = 0;
  let sumA = 0;
  let sumB = 0;
  let n = 0;
  for (const [a, b] of pairs) {
    if (!Number.isFinite(a) || !Number.isFinite(b)) continue;
    n++;
    sumA += a;
    sumB += b;
    const d = a - b;
    if (d > eps) wins++;
    else if (d < -eps) losses++;
    else ties++;
  }
  const meanChallenger = n ? sumA / n : 0;
  const meanChampion = n ? sumB / n : 0;
  const meanDelta = n ? (sumA - sumB) / n : 0;
  const decisive = wins + losses;
  const signP = decisive ? binomialTail(wins, decisive) : 1;
  const promote = n > 0 && meanDelta > 0 && wins > losses;
  return { n, wins, losses, ties, meanChallenger, meanChampion, meanDelta, signP, promote };
}

// per-item score vector for the history entry (kept for paired re-checks)
function detailScores(detail) {
  if (!Array.isArray(detail) || !detail.length) return null;
  return detail.map((d) => ({ id: d.itemId ?? d.id ?? null, score: Number(d.score ?? 0) }));
}

function perItemScores(r) {
  const detail = r?.best?.score?.detail;
  if (!Array.isArray(detail) || !detail.length) return null;
  return detail.map((d) => ({ id: d.itemId ?? d.id ?? null, score: Number(d.score ?? 0) }));
}

function loadState(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return { history: [], best: null }; }
}
function saveState(file, s) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(s, null, 2));
}

function readJsonl(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return []; }
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    try {
      const rec = JSON.parse(t);
      if (rec && typeof rec === 'object') out.push(rec);
    } catch {
      // one corrupt line never hides the rest
    }
  }
  return out;
}

function appendJsonl(file, recs) {
  if (!recs.length) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, recs.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
}

function brierSummary(file) {
  const recs = readJsonl(file);
  const preds = recs
    .filter((r) => Number.isFinite(Number(r.predictedProb)) && Number.isFinite(Number(r.actualOutcome)))
    .map((r) => ({ p: Number(r.predictedProb), y: Number(r.actualOutcome) }));
  return { meanBrier: brierScore(preds), brierN: preds.length, updatedAt: new Date().toISOString() };
}

// decision model predicts per item whether the challenger prompt solves it;
// the scored output supplies the binary outcome. heuristic fallback is not a
// decision-model prediction, so it is not recorded.
async function recordBrierPredictions({ file, decideFn, items, detail, prompt, cycle, runId }) {
  const byId = new Map((Array.isArray(detail) ? detail : []).map((d) => [String(d.itemId ?? d.id ?? ''), d]));
  const present = (Array.isArray(items) ? items : []).filter((it) => byId.has(String(it.id)));
  if (!present.length || !prompt || typeof prompt.systemPrompt !== 'string' || !prompt.systemPrompt.trim()) {
    return { n: 0, meanBrier: null, backend: 'no-items' };
  }
  const state = {
    systemPrompt: prompt.systemPrompt.slice(0, 4000),
    items: present.map((it) => ({ id: it.id, kind: it.kind || null, prompt: String(it.prompt || '').slice(0, 600) })),
  };
  const questions = {};
  for (const it of present) {
    questions[`solve_${it.id}`] = {
      id: `solve_${it.id}`,
      type: 'noul',
      instructions: `Routing prediction: will the system prompt above produce a fully correct final answer for benchmark item ${it.id}?`,
      criteria: { false: 'wrong, partial or off-answer', true: 'correct final answer' },
    };
  }
  const timeoutEnv = Number(process.env.DEEPTHINK_RL_DECISION_TIMEOUT_MS);
  let res;
  try {
    res = await decideFn({
      state,
      questions,
      model: process.env.DEEPTHINK_DECISION_MODEL || undefined,
      provider: process.env.DEEPTHINK_DECISION_PROVIDER || undefined,
      timeoutMs: Number.isFinite(timeoutEnv) && timeoutEnv > 0 ? timeoutEnv : undefined,
    });
  } catch (e) {
    return { n: 0, meanBrier: null, backend: 'error', error: String(e && e.message ? e.message : e) };
  }
  if (!res || !res.ok || res.backend === 'heuristic') {
    return { n: 0, meanBrier: null, backend: (res && res.backend) || 'none' };
  }
  const recs = [];
  for (const it of present) {
    const ans = res.answers && res.answers[`solve_${it.id}`];
    if (!ans || ans.type !== 'noul' || !Number.isFinite(Number(ans.noul))) continue;
    const d = byId.get(String(it.id));
    const actual = Number(d && d.score !== undefined ? d.score : 0);
    recs.push({
      ts: new Date().toISOString(),
      cycle,
      runId: runId ?? null,
      itemId: it.id,
      itemKind: it.kind || null,
      route: 'solve',
      predictedProb: Math.min(1, Math.max(0, Number(ans.noul))),
      actualOutcome: actual >= SOLVED_AT ? 1 : 0,
      score: actual,
      decisionBackend: res.backend,
      decisionModel: res.model,
      cached: Boolean(res.cached),
    });
  }
  if (!recs.length) return { n: 0, meanBrier: null, backend: res.backend };
  appendJsonl(file, recs);
  return {
    n: recs.length,
    meanBrier: brierScore(recs.map((r) => ({ p: r.predictedProb, y: r.actualOutcome }))),
    backend: res.backend,
    decisionModel: res.model,
  };
}

function readSummaryBest(file) {
  try {
    const s = JSON.parse(fs.readFileSync(file, 'utf8'));
    return s && s.best && typeof s.best.systemPrompt === 'string' && s.best.systemPrompt.trim() ? s.best : null;
  } catch {
    return null;
  }
}

function loadChampion(state, bestFile) {
  const deployed = readSummaryBest(bestFile);
  if (deployed) return deployed;
  if (state.best && state.best.runDir) return readSummaryBest(path.join(state.best.runDir, 'summary.json'));
  return null;
}

function runDirAbs(d) { return path.resolve(String(d)); }

// deps lets a scratch probe run a whole cycle with stub evolve/eval/decide
// and a temp state dir; the CLI path passes nothing.
export async function runLoop(deps = {}) {
  const paths = pathsFor(deps.stateDir || baseStateDir);
  const temp = Number.isFinite(Number(deps.temp)) && Number(deps.temp) >= 0 ? Number(deps.temp) : TEMP;
  const evolve = deps.evolvePrompts || evolvePrompts;
  const evalCand = deps.evalCandidate || evalCandidate;
  const decideFn = deps.decide || decide;
  const log = deps.log || ((...a) => console.log(...a));
  const errLog = deps.error || ((...a) => console.error(...a));
  let rawCall = deps.callChat;
  if (!rawCall) {
    const opts = { provider: process.env.DEEPTHINK_TEST_PROVIDER || 'ollama' };
    if (process.env.OLLAMA_HOST) opts.host = process.env.OLLAMA_HOST;
    if (process.env.OPENAI_API_KEY) opts.apiKey = process.env.OPENAI_API_KEY;
    const dt = new Deepthink(model, [], opts);
    rawCall = dt.callChat.bind(dt);
  }
  // every eval call (candidates, champion, holdout probe) rides this seam
  const callChat = withTemperature(rawCall, temp);

  const { train: SELECT_BENCH, holdout: holdoutItems } = splitHoldout(BENCH, HOLDOUT);
  const OOD_EVAL = [...holdoutItems, ...(OOD_BENCH || [])];

  log(`[rl] model=${model} cycles=${CYCLES} pop=${POP} gens=${GENS} evalSample=${EVAL_SAMPLE} temp=${temp} promote=${PROMOTE}`);
  log(`[rl] holdout ratio=${HOLDOUT} -> ${SELECT_BENCH.length} train / ${holdoutItems.length} holdout (sha256 buckets) + ${(OOD_BENCH || []).length} ood`);

  const state = loadState(paths.stateFile);
  if (!state.summary) state.summary = brierSummary(paths.brierFile);
  for (let n = 1; n <= CYCLES; n++) {
    const t0 = Date.now();
    log(`\n===== [rl] cycle ${n}/${CYCLES} =====`);
    let r;
    try {
      r = await evolve(callChat, {
        popSize: POP,
        generations: GENS,
        evalSample: EVAL_SAMPLE,
        bench: SELECT_BENCH,
        oodBench: OOD_EVAL,
        options: { temperature: temp },
      });
    } catch (e) {
      errLog(`[rl] cycle ${n} failed: ${e.message}, continuing with existing champion`);
      state.history.push({ ts: new Date().toISOString(), cycle: n, error: String(e.message).slice(0, 200) });
      saveState(paths.stateFile, state);
      continue;
    }
    const challenger = r.best || {};
    const rawFit = Number(challenger.fitness ?? 0);
    const prevBest = state.best && Number.isFinite(Number(state.best.fitness)) ? Number(state.best.fitness) : null;
    const champion = loadChampion(state, paths.bestFile);

    // paired challenge: champion and challenger answer the exact same items
    // with the same sampling options before any promotion verdict
    let paired = null;
    let challengerDetail = challenger?.score?.detail || null;
    if (champion && typeof challenger.systemPrompt === 'string' && challenger.systemPrompt.trim()) {
      if (champion.systemPrompt === challenger.systemPrompt) {
        paired = { n: 0, wins: 0, losses: 0, ties: 0, meanChallenger: rawFit, meanChampion: prevBest ?? rawFit, meanDelta: 0, signP: 1, promote: false, identical: true, challengerFitness: rawFit, championFitness: prevBest ?? rawFit };
      } else {
        try {
          const evalOpts = { evalSample: 0, bench: SELECT_BENCH, oodBench: OOD_EVAL, options: { temperature: temp } };
          const cA = await evalCand(callChat, { id: 'challenger', systemPrompt: challenger.systemPrompt }, SELECT_BENCH, evalOpts);
          const cB = await evalCand(callChat, { id: 'champion', systemPrompt: champion.systemPrompt }, SELECT_BENCH, evalOpts);
          challengerDetail = cA.score.detail;
          paired = {
            ...pairedCompare(cA.score.detail, cB.score.detail),
            challengerFitness: cA.score.aggregate,
            championFitness: cB.score.aggregate,
          };
        } catch (e) {
          errLog(`[rl] paired eval failed: ${e.message}, falling back to fitness guard`);
        }
      }
    }

    const fit = paired ? paired.challengerFitness : rawFit;
    const ood = r.oodScore != null ? Number(r.oodScore) : null;
    const gap = ood != null ? fit - ood : null;
    const beats = paired ? paired.promote : decidePromotion(prevBest, rawFit);
    if (paired) {
      log(`[rl] paired: challenger ${paired.challengerFitness.toFixed(3)} vs champion ${paired.championFitness.toFixed(3)} (${paired.wins}W/${paired.losses}L/${paired.ties}T, meanDelta ${paired.meanDelta.toFixed(3)}, signP ${paired.signP.toFixed(3)}) -> ${beats ? 'promote' : 'keep'}`);
    }

    let brier = null;
    if (BRIER_ON) {
      const b = await recordBrierPredictions({ file: paths.brierFile, decideFn, items: SELECT_BENCH, detail: challengerDetail, prompt: challenger, cycle: n, runId: challenger.id });
      if (b.n) {
        brier = { n: b.n, meanBrier: b.meanBrier, backend: b.backend, model: b.decisionModel };
        log(`[rl] brier: ${b.meanBrier.toFixed(4)} over ${b.n} predictions (${b.backend}${b.decisionModel ? '/' + b.decisionModel : ''})`);
      } else {
        log(`[rl] brier skipped (decision backend: ${b.backend})`);
      }
    }

    const entry = {
      ts: new Date().toISOString(),
      cycle: n,
      runId: challenger.id,
      runDir: r.runDir,
      fitness: fit,
      rawFitness: rawFit,
      oodScore: ood,
      gap,
      operator: challenger.operator,
      ms: Date.now() - t0,
      items: paired ? detailScores(challengerDetail) : perItemScores(r),
      brier: brier ? brier.meanBrier : null,
      brierN: brier ? brier.n : 0,
      paired,
      trainIds: SELECT_BENCH.map((it) => it.id),
      holdoutIds: holdoutItems.map((it) => it.id),
    };
    entry.championFitness = prevBest;
    entry.beatsChampion = beats;
    entry.promoted = Boolean(beats && PROMOTE);
    if (entry.promoted) {
      // all-time best must never drop, even if the old high came from a lucky mini-batch
      const nextFitness = prevBest === null ? fit : Math.max(prevBest, fit);
      state.best = { runId: entry.runId, runDir: runDirAbs(r.runDir), fitness: nextFitness, pairedFitness: paired ? paired.challengerFitness : null, oodScore: ood, gap, ts: entry.ts };
      try {
        fs.mkdirSync(paths.bestDir, { recursive: true });
        fs.copyFileSync(path.join(r.runDir, 'summary.json'), paths.bestFile);
        log(`[rl] champion updated -> ${nextFitness.toFixed(3)} (prev ${prevBest === null ? 'none' : prevBest.toFixed(3)})`);
      } catch (e) {
        errLog(`[rl] champion copy failed: ${e.message}`);
      }
    } else if (beats && !PROMOTE) {
      log(`[rl] challenger ${fit.toFixed(3)} beats champion ${prevBest === null ? '(none)' : prevBest.toFixed(3)}, measure-only (--no-promote), champion untouched`);
    } else {
      log(`[rl] challenger ${fit.toFixed(3)} did not beat champion ${prevBest === null ? '(none)' : prevBest.toFixed(3)}, kept`);
    }
    state.history.push(entry);
    if (state.history.length > 200) state.history = state.history.slice(-200);
    state.summary = brierSummary(paths.brierFile);
    saveState(paths.stateFile, state);
    log(`[rl] state: ${paths.stateFile}  log: ${entry.runDir}`);
  }

  const sm = state.summary || brierSummary(paths.brierFile);
  log(`\n[rl] done. all-time best fitness: ${state.best ? Number(state.best.fitness).toFixed(3) : '(none)'}, mean Brier: ${sm.meanBrier == null ? '(none)' : sm.meanBrier.toFixed(4)} (n=${sm.brierN}) - best file: ${paths.bestFile}`);
  return state;
}

async function main() {
  await runLoop();
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error('[rl] fatal:', e); process.exit(1); });
}
