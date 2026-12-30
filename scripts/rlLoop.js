import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'url';
import Deepthink, { evolvePrompts, BENCH, OOD_BENCH, decide } from '../dist/index.js';
import { evalCandidate } from '../dist/thinking/evolvedThinking.js';

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const CYCLES = parseInt(arg('loop', '1'), 10);
const POP = parseInt(arg('pop', '4'), 10);
const GENS = parseInt(arg('gens', '2'), 10);
const EVAL_SAMPLE = parseInt(arg('eval-sample', '5'), 10);
const DEFAULT_TEMP = 0.4;
const HOLDOUT = Number.isFinite(Number(arg('holdout', '0.2'))) ? Math.min(0.5, Math.max(0, Number(arg('holdout', '0.2')))) : 0.2;
const TEMP = Number.isFinite(Number(arg('temp', process.env.DEEPTHINK_RL_TEMP || String(DEFAULT_TEMP)))) ? Math.max(0, Number(arg('temp', process.env.DEEPTHINK_RL_TEMP || String(DEFAULT_TEMP)))) : DEFAULT_TEMP;
const PROMOTE = !process.argv.includes('--no-promote');
const BRIER_ON = !process.argv.includes('--no-brier');
const SOLVED_AT = 0.5;
const model = process.env.DEEPTHINK_TEST_MODEL || 'gemma4:31b-cloud';
const baseStateDir = process.env.DEEPTHINK_RL_DIR || path.resolve('data/evolved');

function pathsFor(dir) {
  return {
    stateDir: dir,
    stateFile: path.join(dir, 'rl-state.json'),
    bestDir: path.join(dir, 'rl-best'),
    bestFile: path.join(dir, 'rl-best', 'summary.json'),
    brierFile: path.join(dir, 'rl-brier.jsonl'),
  };
}

export function decidePromotion(prevBest, fit) {
  if (prevBest === null || prevBest === undefined || !Number.isFinite(Number(prevBest))) return true;
  return Number.isFinite(Number(fit)) && Number(fit) > Number(prevBest);
}

export function holdoutBucket(id) {
  return parseInt(crypto.createHash('sha256').update(String(id)).digest('hex').slice(0, 8), 16) / 0x100000000;
}
export const hashBucket = holdoutBucket;

export function splitHoldout(bench, holdout = HOLDOUT) {
  const ratio = Number.isFinite(Number(holdout)) ? Math.min(0.5, Math.max(0, Number(holdout))) : HOLDOUT;
  const holdoutItems = bench.filter((it) => holdoutBucket(it.id) < ratio);
  const trainAll = bench.filter((it) => holdoutBucket(it.id) >= ratio);
  const train = trainAll.length >= 4 ? trainAll : bench;
  return { train, holdout: train.length === bench.length ? [] : holdoutItems };
}

export function generateCurriculum(history, bench, size = 0) {
  const list = Array.isArray(bench) ? bench : [];
  if (!list.length) return [];
  const fails = new Map();
  const seen = new Map();
  const hist = Array.isArray(history) ? history : [];
  for (let i = 0; i < hist.length; i++) {
    const items = Array.isArray(hist[i]?.items) ? hist[i].items : [];
    for (let j = 0; j < items.length; j++) {
      const it = items[j];
      if (!it || it.id == null) continue;
      const k = String(it.id);
      seen.set(k, (seen.get(k) || 0) + 1);
      if (Number(it.score) < SOLVED_AT) fails.set(k, (fails.get(k) || 0) + 1);
    }
  }
  const weighted = list.map((it) => {
    const k = String(it.id);
    const n = seen.get(k) || 0;
    const f = fails.get(k) || 0;
    return { item: it, weight: n ? (f + 1) / (n + 2) : 0.5 };
  });
  weighted.sort((a, b) => b.weight - a.weight);
  const cap = size > 0 && size < weighted.length ? size : weighted.length;
  return weighted.slice(0, cap).map((w) => w.item);
}

export function paretoFront(entries) {
  const valid = (Array.isArray(entries) ? entries : []).filter((e) => e && typeof e.fitness === 'number' && Number.isFinite(e.fitness));
  const out = [];
  for (let i = 0; i < valid.length; i++) {
    const a = valid[i];
    const aMs = Number.isFinite(Number(a.ms)) ? Number(a.ms) : Infinity;
    let dominated = false;
    for (let j = 0; j < valid.length; j++) {
      if (i === j) continue;
      const b = valid[j];
      const bMs = Number.isFinite(Number(b.ms)) ? Number(b.ms) : Infinity;
      if (b.fitness >= a.fitness && bMs <= aMs && (b.fitness > a.fitness || bMs < aMs)) {
        dominated = true;
        break;
      }
    }
    if (!dominated) out.push(a);
  }
  return out.sort((a, b) => b.fitness - a.fitness || (Number(a.ms) || 0) - (Number(b.ms) || 0));
}

export function brierScore(preds) {
  if (!Array.isArray(preds) || !preds.length) return null;
  let sum = 0;
  let n = 0;
  for (let i = 0; i < preds.length; i++) {
    const it = preds[i];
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

export function applyTemperature(opts, temp) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const optT = o.options?.temperature !== undefined ? Number(o.options.temperature) : NaN;
  const topT = o.temperature !== undefined ? Number(o.temperature) : NaN;
  if ((Number.isFinite(optT) ? optT : topT) === 0) return o;
  const t = Number.isFinite(Number(temp)) && Number(temp) >= 0 ? Number(temp) : DEFAULT_TEMP;
  return { ...o, temperature: t, options: { ...(o.options || {}), temperature: t } };
}

export function withTemperature(callChat, temp) {
  return (msgs, stream, onChunk, opts) => callChat(msgs, stream, onChunk, applyTemperature(opts, temp));
}

function pickScore(x) {
  if (typeof x === 'number') return { id: null, score: x };
  if (x && typeof x === 'object') return { id: x.id ?? x.itemId ?? null, score: Number(x.weighted ?? x.score) };
  return { id: null, score: NaN };
}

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

export function pairedCompare(scoresA, scoresB) {
  const A = Array.isArray(scoresA) ? scoresA.map(pickScore) : [];
  const B = Array.isArray(scoresB) ? scoresB.map(pickScore) : [];
  const byId = A.length > 0 && B.length > 0 && A.every((p) => p.id !== null) && B.every((p) => p.id !== null);
  const pairs = [];
  if (byId) {
    const bMap = new Map(B.map((p) => [String(p.id), p.score]));
    for (let i = 0; i < A.length; i++) {
      const b = bMap.get(String(A[i].id));
      if (b !== undefined) pairs.push([A[i].score, b]);
    }
  } else {
    const n = Math.min(A.length, B.length);
    for (let i = 0; i < n; i++) pairs.push([A[i].score, B[i].score]);
  }
  let wins = 0;
  let losses = 0;
  let ties = 0;
  let sumA = 0;
  let sumB = 0;
  let n = 0;
  for (let i = 0; i < pairs.length; i++) {
    const [a, b] = pairs[i];
    if (!Number.isFinite(a) || !Number.isFinite(b)) continue;
    n++; sumA += a; sumB += b;
    const d = a - b;
    if (d > 1e-12) wins++;
    else if (d < -1e-12) losses++;
    else ties++;
  }
  const decisive = wins + losses;
  return {
    n, wins, losses, ties,
    meanChallenger: n ? sumA / n : 0,
    meanChampion: n ? sumB / n : 0,
    meanDelta: n ? (sumA - sumB) / n : 0,
    signP: decisive ? binomialTail(wins, decisive) : 1,
    promote: n > 0 && sumA > sumB && wins > losses,
  };
}

function failureHistogram(detail) {
  const tags = {};
  if (!Array.isArray(detail)) return tags;
  for (let i = 0; i < detail.length; i++) {
    const t = detail[i]?.failureTag;
    if (t) tags[t] = (tags[t] || 0) + 1;
  }
  return tags;
}

function detailScores(detail) {
  return Array.isArray(detail) && detail.length ? detail.map((d) => ({ id: d.itemId ?? d.id ?? null, score: Number(d.score ?? 0), failureTag: d.failureTag ?? null })) : null;
}

function loadState(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return { history: [], best: null }; }
}

function saveState(file, s) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(s, null, 2), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  fs.renameSync(tmp, file);
}

function readJsonl(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return []; }
  const out = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (!t) continue;
    try { const rec = JSON.parse(t); if (rec && typeof rec === 'object') out.push(rec); } catch {}
  }
  return out;
}

function appendJsonl(file, recs) {
  if (!recs.length) return;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.appendFileSync(file, recs.map((r) => JSON.stringify(r)).join('\n') + '\n', { encoding: 'utf8', mode: 0o600 });
}

function brierSummary(file) {
  const preds = readJsonl(file)
    .filter((r) => Number.isFinite(Number(r.predictedProb)) && Number.isFinite(Number(r.actualOutcome)))
    .map((r) => ({ p: Number(r.predictedProb), y: Number(r.actualOutcome) }));
  return { meanBrier: brierScore(preds), brierN: preds.length, updatedAt: new Date().toISOString() };
}

async function recordBrierPredictions({ file, decideFn, items, detail, prompt, cycle, runId }) {
  const byId = new Map((Array.isArray(detail) ? detail : []).map((d) => [String(d.itemId ?? d.id ?? ''), d]));
  const present = (Array.isArray(items) ? items : []).filter((it) => byId.has(String(it.id)));
  if (!present.length || !prompt?.systemPrompt?.trim()) return { n: 0, meanBrier: null, backend: 'no-items' };
  const questions = {};
  for (let i = 0; i < present.length; i++) {
    const it = present[i];
    questions[`solve_${it.id}`] = { id: `solve_${it.id}`, type: 'noul', instructions: `Will the prompt solve benchmark item ${it.id}?`, criteria: { false: 'wrong or partial', true: 'correct' } };
  }
  let res;
  try {
    res = await decideFn({
      state: { systemPrompt: prompt.systemPrompt.slice(0, 4000), items: present.map((it) => ({ id: it.id, kind: it.kind || null, prompt: String(it.prompt || '').slice(0, 600) })) },
      questions,
      model: process.env.DEEPTHINK_DECISION_MODEL || undefined,
      provider: process.env.DEEPTHINK_DECISION_PROVIDER || undefined,
    });
  } catch (e) {
    return { n: 0, meanBrier: null, backend: 'error', error: String(e?.message || e) };
  }
  if (!res?.ok || res.backend === 'heuristic') return { n: 0, meanBrier: null, backend: res?.backend || 'none' };
  const recs = [];
  for (let i = 0; i < present.length; i++) {
    const it = present[i];
    const ans = res.answers?.[`solve_${it.id}`];
    if (!ans || ans.type !== 'noul' || !Number.isFinite(Number(ans.noul))) continue;
    const actual = Number(byId.get(String(it.id))?.score ?? 0);
    recs.push({ ts: new Date().toISOString(), cycle, runId: runId ?? null, itemId: it.id, itemKind: it.kind || null, route: 'solve', predictedProb: Math.min(1, Math.max(0, Number(ans.noul))), actualOutcome: actual >= SOLVED_AT ? 1 : 0, score: actual, decisionBackend: res.backend, decisionModel: res.model, cached: Boolean(res.cached) });
  }
  if (!recs.length) return { n: 0, meanBrier: null, backend: res.backend };
  appendJsonl(file, recs);
  return { n: recs.length, meanBrier: brierScore(recs.map((r) => ({ p: r.predictedProb, y: r.actualOutcome }))), backend: res.backend, decisionModel: res.model };
}

function readSummaryBest(file) {
  try {
    const s = JSON.parse(fs.readFileSync(file, 'utf8'));
    return s?.best && typeof s.best.systemPrompt === 'string' && s.best.systemPrompt.trim() ? s.best : null;
  } catch {
    return null;
  }
}

export async function runLoop(deps = {}) {
  const paths = pathsFor(deps.stateDir || baseStateDir);
  const temp = Number.isFinite(Number(deps.temp)) && Number(deps.temp) >= 0 ? Number(deps.temp) : TEMP;
  const evolve = deps.evolvePrompts || evolvePrompts;
  const evalCand = deps.evalCandidate || evalCandidate;
  const decideFn = deps.decide || decide;
  const log = deps.log || ((...a) => console.log(...a));
  const errLog = deps.error || ((...a) => console.error(...a));
  let ownedDt = null;
  let rawCall = deps.callChat;
  if (!rawCall) {
    const opts = { provider: process.env.DEEPTHINK_TEST_PROVIDER || 'ollama' };
    if (process.env.OLLAMA_HOST) opts.host = process.env.OLLAMA_HOST;
    if (process.env.OPENAI_API_KEY) opts.apiKey = process.env.OPENAI_API_KEY;
    ownedDt = new Deepthink(model, [], opts);
    rawCall = ownedDt.callChat.bind(ownedDt);
  }
  try {
    const callChat = withTemperature(rawCall, temp);
    const { train: SELECT_BENCH, holdout: holdoutItems } = splitHoldout(BENCH, HOLDOUT);
    const OOD_EVAL = [...holdoutItems, ...(OOD_BENCH || [])];
    const state = loadState(paths.stateFile);
    if (!state.summary) state.summary = brierSummary(paths.brierFile);

    for (let n = 1; n <= CYCLES; n++) {
      const t0 = Date.now();
      const curriculum = generateCurriculum(state.history, SELECT_BENCH);
      let r;
      try { r = await evolve(callChat, { popSize: POP, generations: GENS, evalSample: EVAL_SAMPLE, bench: curriculum, oodBench: OOD_EVAL, options: { temperature: temp } }); }
      catch (e) {
        errLog(`[rl] cycle ${n} failed: ${e.message}`);
        state.history.push({ ts: new Date().toISOString(), cycle: n, error: String(e.message).slice(0, 200) });
        saveState(paths.stateFile, state);
        continue;
      }
      const challenger = r.best || {};
      const rawFit = Number(challenger.fitness ?? 0);
      const prevBest = state.best && Number.isFinite(Number(state.best.fitness)) ? Number(state.best.fitness) : null;
      const champion = readSummaryBest(paths.bestFile) || (state.best?.runDir ? readSummaryBest(path.join(state.best.runDir, 'summary.json')) : null);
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
            paired = { ...pairedCompare(cA.score.detail, cB.score.detail), challengerFitness: cA.score.aggregate, championFitness: cB.score.aggregate };
          } catch (e) {
            errLog(`[rl] paired eval failed: ${e.message}`);
          }
        }
      }
      const fit = paired ? paired.challengerFitness : rawFit;
      const ood = r.oodScore != null ? Number(r.oodScore) : null;
      const beats = paired ? paired.promote : decidePromotion(prevBest, rawFit);
      const brier = BRIER_ON ? await recordBrierPredictions({ file: paths.brierFile, decideFn, items: SELECT_BENCH, detail: challengerDetail, prompt: challenger, cycle: n, runId: challenger.id }) : null;
      const entry = {
        ts: new Date().toISOString(),
        cycle: n,
        runId: challenger.id,
        runDir: r.runDir,
        fitness: fit,
        rawFitness: rawFit,
        oodScore: ood,
        gap: ood != null ? fit - ood : null,
        operator: challenger.operator,
        ms: Date.now() - t0,
        items: detailScores(challengerDetail),
        failureTags: failureHistogram(challengerDetail),
        brier: brier?.n ? brier.meanBrier : null,
        brierN: brier?.n || 0,
        paired,
        trainIds: curriculum.map((it) => it.id),
        holdoutIds: holdoutItems.map((it) => it.id),
        championFitness: prevBest,
        beatsChampion: beats,
        promoted: Boolean(beats && PROMOTE),
      };
      if (entry.promoted) {
        const nextFitness = prevBest === null ? fit : Math.max(prevBest, fit);
        state.best = { runId: entry.runId, runDir: path.resolve(String(r.runDir)), fitness: nextFitness, pairedFitness: paired ? paired.challengerFitness : null, oodScore: ood, gap: entry.gap, ts: entry.ts };
        try {
          fs.mkdirSync(paths.bestDir, { recursive: true, mode: 0o700 });
          fs.copyFileSync(path.join(r.runDir, 'summary.json'), paths.bestFile);
          log(`[rl] champion updated -> ${nextFitness.toFixed(3)}`);
        } catch (e) {
          errLog(`[rl] champion copy failed: ${e.message}`);
        }
      }
      state.history.push(entry);
      if (state.history.length > 200) state.history = state.history.slice(-200);
      state.pareto = paretoFront(state.history).map((e) => ({ cycle: e.cycle, runId: e.runId, fitness: e.fitness, ms: e.ms }));
      state.summary = brierSummary(paths.brierFile);
      saveState(paths.stateFile, state);
    }
    return state;
  } finally {
    ownedDt?.destroy();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runLoop().catch((e) => { console.error('[rl] fatal:', e); process.exit(1); });
}