// scripts/rlLoop.js — the always-on improvement loop.
//
// one cycle, small budget:
//   evolve (light pop/gens + mini-batched scoring) -> winner re-scored on the
//   full bank + OOD probe inside evolvePrompts -> regression guard vs the
//   state file -> record cycle -> optionally promote the prompt.
// state lives in data/evolved/rl-state.json (history + all-time best), and
// the champion prompt lands in data/evolved/rl-best/summary.json in the shape
// loadBest()/evolvedApply expect — so any generate({ evolvedApply:
// 'data/evolved/rl-best' }) picks it up automatically.
//
// usage:
//   node scripts/rlLoop.js                # one light cycle (pop 4, gens 2)
//   node scripts/rlLoop.js --loop 5       # 5 cycles back-to-back
//   node scripts/rlLoop.js --pop 8 --gens 3 --eval-sample 10
//   node scripts/rlLoop.js --no-promote   # measure only, never touch rl-best
//   node scripts/rlLoop.js --holdout 0.2  # deterministic hash holdout fraction
//   node scripts/rlLoop.js --temp 0.4     # sampling temperature passed via options
'use strict';

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'url';
import Deepthink, { evolvePrompts, BENCH, OOD_BENCH } from '../dist/index.js';

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
const hasFlag = (name) => process.argv.includes(`--${name}`);

const CYCLES = parseInt(arg('loop', '1'), 10);
const POP = parseInt(arg('pop', '4'), 10);
const GENS = parseInt(arg('gens', '2'), 10);
const EVAL_SAMPLE = parseInt(arg('eval-sample', '5'), 10);
const HOLDOUT = Math.min(0.5, Math.max(0, Number(arg('holdout', '0.2'))));
const TEMP = Number(arg('temp', process.env.DEEPTHINK_RL_TEMP || '0.4'));
const PROMOTE = !hasFlag('no-promote');
const model = process.env.DEEPTHINK_TEST_MODEL || 'gemma4:31b-cloud';

const stateDir = process.env.DEEPTHINK_RL_DIR || path.resolve('data/evolved');
const stateFile = path.join(stateDir, 'rl-state.json');
// loadBest() wants a DIRECTORY with summary.json inside — so the champion
// rides at data/evolved/rl-best/summary.json and evolvedApply points at rl-best
const bestDir = path.join(stateDir, 'rl-best');
const bestFile = path.join(bestDir, 'summary.json');

// regression guard: a challenger replaces the champion only when it is
// strictly better. any tolerance window lets worse challengers ratchet the
// champion down cycle after cycle.
export function decidePromotion(prevBest, fit) {
  const hasPrev = prevBest !== null && prevBest !== undefined && Number.isFinite(Number(prevBest));
  if (!hasPrev) return true;
  return Number.isFinite(Number(fit)) && Number(fit) > Number(prevBest);
}

// deterministic holdout: sha256(id) -> [0,1), items below HOLDOUT never enter
// the selection bank (an order-dependent first-N split would bias the holdout)
export function hashBucket(id) {
  return parseInt(createHash('sha256').update(String(id)).digest('hex').slice(0, 8), 16) / 0x100000000;
}

export function splitHoldout(bench, holdout = HOLDOUT) {
  const holdoutItems = bench.filter((it) => hashBucket(it.id) < holdout);
  const trainAll = bench.filter((it) => hashBucket(it.id) >= holdout);
  // never shrink the selection bank below a usable size on small sets
  const train = trainAll.length >= 4 ? trainAll : bench;
  return { train, holdout: train.length === bench.length ? [] : holdoutItems };
}

// Phase 3 hook: keep the per-item score vector so a paired comparison
// (McNemar / bootstrap) can be added without re-running the cycle. Brier
// stays null until probes carry calibration confidences.
function perItemScores(r) {
  const detail = r?.best?.score?.detail;
  if (!Array.isArray(detail) || !detail.length) return null;
  return detail.map((d) => ({ id: d.itemId ?? d.id ?? null, score: Number(d.score ?? 0) }));
}

function loadState() {
  try { return JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { return { history: [], best: null }; }
}
function saveState(s) {
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(stateFile, JSON.stringify(s, null, 2));
}

function runDirAbs(d) { return path.resolve(String(d)); }

async function main() {
  const opts = { provider: process.env.DEEPTHINK_TEST_PROVIDER || 'ollama' };
  if (process.env.OLLAMA_HOST) opts.host = process.env.OLLAMA_HOST;
  if (process.env.OPENAI_API_KEY) opts.apiKey = process.env.OPENAI_API_KEY;
  const dt = new Deepthink(model, [], opts);

  const { train: SELECT_BENCH, holdout: holdoutItems } = splitHoldout(BENCH, HOLDOUT);
  const OOD_EVAL = [...holdoutItems, ...(OOD_BENCH || [])];

  console.log(`[rl] model=${model} cycles=${CYCLES} pop=${POP} gens=${GENS} evalSample=${EVAL_SAMPLE} temp=${TEMP} promote=${PROMOTE}`);
  console.log(`[rl] holdout=${HOLDOUT} → ${SELECT_BENCH.length} train / ${holdoutItems.length} holdout (sha256 buckets) + ${OOD_BENCH.length} ood`);

  const state = loadState();
  for (let n = 1; n <= CYCLES; n++) {
    const t0 = Date.now();
    console.log(`\n===== [rl] cycle ${n}/${CYCLES} =====`);
    let r;
    try {
      r = await evolvePrompts(dt.callChat.bind(dt), {
        popSize: POP,
        generations: GENS,
        evalSample: EVAL_SAMPLE,
        bench: SELECT_BENCH,
        oodBench: OOD_EVAL,
        // callChat reads sampling from opts.options; per-item math/code pins
        // live in evolvedThinking.evalCandidate
        options: { temperature: TEMP },
      });
    } catch (e) {
      console.error(`[rl] cycle ${n} failed: ${e.message} — continuing with existing champion`);
      state.history.push({ ts: new Date().toISOString(), cycle: n, error: String(e.message).slice(0, 200) });
      saveState(state);
      continue;
    }
    const fit = Number(r.best?.fitness ?? 0);
    const ood = r.oodScore != null ? Number(r.oodScore) : null;
    const gap = ood != null ? fit - ood : null;
    const entry = {
      ts: new Date().toISOString(),
      cycle: n,
      runId: r.best?.id,
      runDir: r.runDir,
      fitness: fit,
      oodScore: ood,
      gap,
      operator: r.best?.operator,
      ms: Date.now() - t0,
      items: perItemScores(r),
      brier: typeof r.brier === 'number' ? r.brier : null,
      trainIds: SELECT_BENCH.map((it) => it.id),
      holdoutIds: holdoutItems.map((it) => it.id),
    };
    const prevBest = state.best && Number.isFinite(Number(state.best.fitness)) ? Number(state.best.fitness) : null;
    const beats = decidePromotion(prevBest, fit);
    entry.championFitness = prevBest;
    entry.beatsChampion = beats;
    entry.promoted = beats && PROMOTE;
    if (entry.promoted) {
      state.best = { runId: entry.runId, runDir: runDirAbs(r.runDir), fitness: fit, oodScore: ood, gap, ts: entry.ts };
      try {
        fs.mkdirSync(bestDir, { recursive: true });
        fs.copyFileSync(path.join(r.runDir, 'summary.json'), bestFile);
        console.log(`[rl] champion updated → ${fit.toFixed(3)} (prev ${prevBest === null ? 'none' : prevBest.toFixed(3)})`);
      } catch (e) {
        console.error(`[rl] champion copy failed: ${e.message}`);
      }
    } else if (beats && !PROMOTE) {
      console.log(`[rl] challenger ${fit.toFixed(3)} beats champion ${prevBest === null ? '(none)' : prevBest.toFixed(3)} — measure-only (--no-promote), champion untouched`);
    } else {
      console.log(`[rl] challenger ${fit.toFixed(3)} did not beat champion ${prevBest.toFixed(3)} — kept`);
    }
    state.history.push(entry);
    if (state.history.length > 200) state.history = state.history.slice(-200);
    saveState(state);
    console.log(`[rl] state: ${stateFile}  log: ${entry.runDir}`);
  }

  console.log(`\n[rl] done. all-time best fitness: ${state.best ? state.best.fitness.toFixed(3) : '(none)'} — best file: ${bestFile}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error('[rl] fatal:', e); process.exit(1); });
}
