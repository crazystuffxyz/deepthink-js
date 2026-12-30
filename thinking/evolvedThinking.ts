import fs from 'node:fs';
import path from 'node:path';
import { BENCH } from './benchmarkSet.js';
import { PATTERNS, samplePatterns, composePrompt, fingerprint, fableMetaPrompt, fableFingerprint } from './thinkingPatterns.js';
import { mutate, crossover } from './evolvedMutate.js';
import { scoreAgainstBench } from './evolvedScoring.js';
import { messagesToText } from './dataTypes.js';

type Candidate = { id: string; parent: string | null; operator: string; systemPrompt: string; n: number; names: string[]; thinkers: string[]; tone: string; outputs?: Record<string, string>; score?: { aggregate: number; detail: unknown[]; totalWeight: number; totalWeighted: number }; fitness?: number | null; [k: string]: unknown };
type CallChat = (msgs: ChatMessage[], stream: boolean, onChunk: null, opts: Record<string, unknown>) => Promise<{ content: string }>;
type ChatMessage = { role: string; content: string };
type EvolveOpts = { popSize?: number; generations?: number; bench?: typeof BENCH; oodBench?: typeof BENCH | null; dataDir?: string; runId?: string; tournamentK?: number; seedPrompt?: string; verbose?: boolean; log?: boolean; [k: string]: unknown };

const SAFE_RUN_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,120}$/;

let _idSeq = 0;
function nextId(prefix: string): string {
  _idSeq++;
  return `${prefix}-${String(_idSeq).padStart(4, '0')}`;
}

function wantsLog(opts: Record<string, unknown>): boolean {
  return opts.verbose === true || Boolean(opts.log);
}

function safeRunId(raw?: string): string {
  const id = raw || new Date().toISOString().replace(/[:.]/g, '-');
  if (!SAFE_RUN_ID_RE.test(id) || id.includes('..')) {
    throw new Error(`Invalid runId: ${raw}`);
  }
  return id;
}

function shuffle<T>(arr: T[]): T[] {
  const out = arr.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const tmp = out[i];
    out[i] = out[j];
    out[j] = tmp;
  }
  return out;
}

function inferDomain(text: string): string {
  const s = String(text || '').toLowerCase();
  if (/code|python|algorithm|dijkstra|knuth|program/.test(s)) return 'code';
  if (/prove|lemma|counter-example|invariant|tao|erdős|erdos/.test(s)) return 'math';
  if (/hypothesis|falsifi|anomaly|science|curie|sagan/.test(s)) return 'science';
  return 'general';
}

function inferBudgetTier(prompt: string): 'short' | 'medium' | 'long' {
  const n = prompt.length;
  if (n <= 400) return 'short';
  return n <= 1000 ? 'medium' : 'long';
}

function seedPopulation(n: number, rand: () => number = Math.random): Candidate[] {
  const pop: Candidate[] = [];
  for (let i = 0; i < PATTERNS.length && pop.length < n; i++) {
    const p = PATTERNS[i];
    const sys = composePrompt([p], { tone: 'neutral' });
    pop.push({ id: nextId('c'), parent: null, operator: `seed:${p.name}`, systemPrompt: sys, ...fingerprint(sys) });
  }
  const fableVariants = [
    { profile: 'default', intensity: 'medium' },
    { profile: 'default', intensity: 'high' },
    { profile: 'math', intensity: 'medium' },
    { profile: 'code', intensity: 'medium' },
    { profile: 'logic', intensity: 'high' },
  ];
  for (let i = 0; i < fableVariants.length && pop.length < n; i++) {
    const v = fableVariants[i];
    const sys = fableMetaPrompt(v as any);
    pop.push({ id: nextId('c'), parent: null, operator: `seed:fable[${v.profile}/${v.intensity}]`, systemPrompt: sys, ...fableFingerprint(sys) });
  }
  const handpicked = [
    ['feynman-decompose', 'feynman-elaborate', 'kahneman-wysiati'],
    ['erdos-counterexample', 'knuth-worst-case', 'sagan-baloney-detect'],
    ['ramanujan-intuition', 'ttao-lemma-decompose', 'poincare-incubate'],
    ['curie-isolate-variables', 'mcclintock-anomaly', 'skeptic-stance'],
    ['lamarr-frequency-hop', 'archimedes-analogy', 'lovelace-poetical-science'],
    ['neumann-parallel-drafts', 'kahneman-system2', 'dijkstra-structured-program'],
    ['hard-sf-check', 'knuth-literate', 'dijkstra-proof-by-construction'],
    ['fable-think-format', 'classify-then-route', 'explicit-uncertainty'],
    ['neumann-internal-critic', 'explicit-uncertainty', 'fable-think-format'],
  ];
  for (let i = 0; i < handpicked.length && pop.length < n; i++) {
    const combo = handpicked[i];
    const ps = combo.map((name) => PATTERNS.find((p) => p.name === name)).filter(Boolean) as typeof PATTERNS;
    if (ps.length < 2) continue;
    const sys = composePrompt(ps, { tone: 'didactic' });
    pop.push({ id: nextId('c'), parent: null, operator: `seed:curated[${combo.join('+')}]`, systemPrompt: sys, ...fingerprint(sys) });
  }
  while (pop.length < n) {
    const ps = samplePatterns(2 + Math.floor(rand() * 3), rand);
    const sys = composePrompt(ps, { tone: rand() < 0.5 ? 'neutral' : 'didactic' });
    pop.push({ id: nextId('c'), parent: null, operator: 'seed:random', systemPrompt: sys, ...fingerprint(sys) });
  }
  return pop.slice(0, n);
}

async function evalCandidate(callChat: CallChat, candidate: Candidate, bench: typeof BENCH, opts: Record<string, unknown>): Promise<{ outputs: Record<string, string>; score: { aggregate: number; detail: unknown[]; totalWeight: number; totalWeighted: number } }> {
  const sampleSize = Number(opts.evalSample || 0);
  const items = sampleSize > 0 && sampleSize < bench.length ? shuffle(bench).slice(0, sampleSize) : bench;
  const outputs: Record<string, string> = {};
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const msgs = [{ role: 'system', content: candidate.systemPrompt }, { role: 'user', content: item.prompt }];
    try {
      const t0 = Date.now();
      const temp = item.kind === 'code' ? 0.1 : 0.4;
      const r = await callChat(msgs, false, null, {
        ...opts,
        think: false,
        autoSystemPrompt: false,
        samplingProfile: item.kind === 'code' ? 'code' : 'reasoning',
        temperature: temp,
        options: { ...((opts.options as Record<string, unknown>) || {}), temperature: temp },
      });
      outputs[item.id] = r.content || '';
      if (wantsLog(opts) && process.stdout?.write) process.stdout.write(`  [eval] ${candidate.id} ${item.id} (${item.kind}) ${Date.now() - t0}ms len=${outputs[item.id].length}\n`);
    } catch (e) {
      outputs[item.id] = `__ERROR__: ${(e as Error).message}`;
      if (wantsLog(opts) && process.stdout?.write) process.stdout.write(`  [eval] ${candidate.id} ${item.id} ERR: ${(e as Error).message}\n`);
    }
  }
  const score = await scoreAgainstBench(callChat, outputs, items, opts);
  return { outputs, score };
}

function updateNicheArchive(archive: Map<string, Candidate>, candidates: Candidate[]): void {
  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i];
    if (c.fitness == null) continue;
    const niche = c.tone || 'neutral';
    const cur = archive.get(niche);
    if (!cur || (c.fitness as number) > (cur.fitness as number)) archive.set(niche, c);
  }
}

function updateMapElites(grid: Map<string, Candidate>, candidates: Candidate[]): void {
  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i];
    if (c.fitness == null) continue;
    const domain = inferDomain(c.systemPrompt);
    const style = c.tone || 'neutral';
    const budget = inferBudgetTier(c.systemPrompt);
    const cell = `${domain}|${style}|${budget}`;
    const cur = grid.get(cell);
    if (!cur || (c.fitness as number) > (cur.fitness as number)) grid.set(cell, c);
  }
}

export function exportParetoFront(candidates: Candidate[]): Array<{ id: string; fitness: number; promptLen: number; operator: string }> {
  const scored = candidates
    .filter((c) => typeof c.fitness === 'number' && Number.isFinite(c.fitness))
    .map((c) => ({ id: c.id, fitness: c.fitness as number, promptLen: (c.systemPrompt || '').length, operator: c.operator }));
  const front: typeof scored = [];
  for (let i = 0; i < scored.length; i++) {
    const a = scored[i];
    let dominated = false;
    for (let j = 0; j < scored.length; j++) {
      if (i === j) continue;
      const b = scored[j];
      if (b.fitness >= a.fitness && b.promptLen <= a.promptLen && (b.fitness > a.fitness || b.promptLen < a.promptLen)) {
        dominated = true;
        break;
      }
    }
    if (!dominated) front.push(a);
  }
  return front.sort((a, b) => b.fitness - a.fitness || a.promptLen - b.promptLen);
}

async function oneGeneration(
  callChat: CallChat,
  population: Candidate[],
  bench: typeof BENCH,
  opts: EvolveOpts,
  log: { gen: number; history: Array<Record<string, unknown>> },
  archive: Map<string, Candidate>,
  grid: Map<string, Candidate>
): Promise<Candidate[]> {
  const evaluated: Candidate[] = [];
  for (let i = 0; i < population.length; i++) {
    const c = population[i];
    if (c.fitness == null) {
      const r = await evalCandidate(callChat, c, bench, opts);
      c.outputs = r.outputs;
      c.score = r.score;
      c.fitness = r.score.aggregate;
    }
    evaluated.push(c);
  }
  evaluated.sort((a, b) => (b.fitness as number) - (a.fitness as number));
  updateNicheArchive(archive, evaluated);
  updateMapElites(grid, evaluated);

  const leaderboard = evaluated.slice(0, 5).map((c) => ({ id: c.id, score: c.fitness as number, systemPrompt: c.systemPrompt }));
  const children: Candidate[] = [];
  const popSize = population.length;
  for (let i = 0; i < popSize; i++) {
    const parentA = tournamentSelect(evaluated, opts.tournamentK || 3);
    if (evaluated.length >= 2 && Math.random() < 0.15) {
      const parentB = tournamentSelect(evaluated, opts.tournamentK || 3);
      if (parentB.id !== parentA.id) {
        const kid = crossover(parentA, parentB);
        kid.id = nextId('c');
        kid.fitness = null;
        children.push(kid);
        continue;
      }
    }
    const kids = await mutate(parentA, { callChat, opts, leaderboard });
    for (let j = 0; j < kids.length; j++) {
      const k = kids[j] as Candidate;
      k.id = nextId('c');
      k.fitness = null;
      children.push(k);
    }
  }
  for (let i = 0; i < children.length; i++) {
    const c = children[i];
    const r = await evalCandidate(callChat, c, bench, opts);
    c.outputs = r.outputs;
    c.score = r.score;
    c.fitness = r.score.aggregate;
  }
  updateNicheArchive(archive, children);
  updateMapElites(grid, children);

  const all = [...evaluated, ...children].sort((a, b) => (b.fitness as number) - (a.fitness as number));
  const next = all.slice(0, popSize);
  const best = next[0];
  const median = next[Math.floor(next.length / 2)].fitness as number;
  log.gen = (log.gen || 0) + 1;
  log.history.push({
    gen: log.gen,
    bestId: best.id,
    bestFitness: best.fitness,
    median,
    population: next.map((c) => ({ id: c.id, fitness: c.fitness, parent: c.parent, operator: c.operator })),
    leaderboard: leaderboard.map((l) => ({ id: l.id, score: l.score })),
  });
  return next;
}

function tournamentSelect(population: Candidate[], k = 3): Candidate {
  let best = population[Math.floor(Math.random() * population.length)];
  for (let i = 1; i < k; i++) {
    const c = population[Math.floor(Math.random() * population.length)];
    if ((c.fitness as number) > (best.fitness as number)) best = c;
  }
  return best;
}

async function evolvePrompts(callChat: CallChat, opts: EvolveOpts = {}): Promise<{ best: Candidate; population: Candidate[]; runDir: string; summary: Record<string, unknown>; oodScore: number | null }> {
  const popSize = opts.popSize || 10;
  const generations = opts.generations || 8;
  const bench = opts.bench || BENCH;
  const oodBench = opts.oodBench || null;
  const dataDir = path.resolve(opts.dataDir || path.join(process.cwd(), 'data', 'evolved'));
  fs.mkdirSync(dataDir, { recursive: true });
  const runId = safeRunId(opts.runId);
  const runDir = path.resolve(dataDir, runId);
  if (!runDir.startsWith(dataDir + path.sep)) throw new Error(`runDir escapes dataDir: ${runId}`);
  fs.mkdirSync(runDir, { recursive: true });

  const log: { gen: number; history: Array<Record<string, unknown>> } = { gen: 0, history: [] };
  const archive = new Map<string, Candidate>();
  const grid = new Map<string, Candidate>();
  let population = seedPopulation(popSize);
  if (opts.seedPrompt) {
    population[0] = { id: nextId('c'), parent: null, operator: 'seed:external', systemPrompt: opts.seedPrompt, ...fingerprint(opts.seedPrompt) };
  }
  fs.writeFileSync(path.join(runDir, 'population-gen-000.json'), JSON.stringify(population, null, 2), 'utf-8');

  for (let g = 0; g < generations; g++) {
    population = await oneGeneration(callChat, population, bench, opts, log, archive, grid);
    fs.writeFileSync(
      path.join(runDir, `population-gen-${String(log.gen).padStart(3, '0')}.json`),
      JSON.stringify(population.map((c) => ({
        id: c.id, parent: c.parent, operator: c.operator,
        systemPrompt: c.systemPrompt, fitness: c.fitness, score: c.score,
        fingerprint: { n: c.n, names: c.names, thinkers: c.thinkers, tone: c.tone },
      })), null, 2),
      'utf-8'
    );
    const best = population[0];
    const median = population[Math.floor(population.length / 2)].fitness as number;
    if (wantsLog(opts) && process.stdout?.write) {
      process.stdout.write(`[evolve] gen ${log.gen} best=${(best.fitness as number).toFixed(3)} (${best.id}) median=${median.toFixed(3)} op=${best.operator || 'seed'}\n`);
    }
  }

  const best = population[0];
  if (Number(opts.evalSample || 0) > 0) {
    try {
      const r = await evalCandidate(callChat, best, bench, opts);
      best.fitness = r.score.aggregate;
      best.score = r.score;
    } catch (e) {
      if (wantsLog(opts) && process.stdout?.write) process.stdout.write(`[evolve] full-bank re-eval failed: ${(e as Error).message}\n`);
    }
  }
  let oodScore: number | null = null;
  if (oodBench && oodBench.length) {
    try {
      const r = await evalCandidate(callChat, best, oodBench, opts);
      oodScore = r.score.aggregate;
      const gap = (best.fitness as number) - oodScore;
      fs.writeFileSync(path.join(runDir, 'ood-score.json'), JSON.stringify({ idFitness: best.fitness, oodFitness: oodScore, gap, detail: r.score.detail }, null, 2), 'utf-8');
    } catch (e) {
      if (wantsLog(opts) && process.stdout?.write) process.stdout.write(`[evolve] OOD probe failed: ${(e as Error).message}\n`);
    }
  }
  const nicheBest: Record<string, { id: string; fitness: number | null; operator: string }> = {};
  for (const [k, v] of archive) nicheBest[k] = { id: v.id, fitness: v.fitness ?? null, operator: v.operator };
  const mapElites: Record<string, { id: string; fitness: number | null; operator: string; promptLen: number }> = {};
  for (const [k, v] of grid) mapElites[k] = { id: v.id, fitness: v.fitness ?? null, operator: v.operator, promptLen: v.systemPrompt.length };
  const paretoFront = exportParetoFront([...grid.values()]);
  const finalSummary = {
    runId,
    popSize,
    generations,
    bench: bench.map((b) => b.id),
    oodBench: oodBench ? oodBench.map((b) => b.id) : null,
    best,
    nicheBest,
    mapElites,
    paretoFront,
    bestPerGen: log.history.map((h) => ({ gen: h.gen, bestId: h.bestId, bestFitness: h.bestFitness, median: h.median })),
    operatorUsage: countOps(log.history.flatMap((h) => h.population as Array<Record<string, unknown>>)),
    oodScore,
  };
  fs.writeFileSync(path.join(runDir, 'summary.json'), JSON.stringify(finalSummary, null, 2), 'utf-8');
  return { best, population, runDir, summary: finalSummary, oodScore };
}

function countOps(pop: Array<Record<string, unknown>>): Record<string, number> {
  const c: Record<string, number> = {};
  for (let i = 0; i < pop.length; i++) {
    const op = String(pop[i].operator || 'unknown');
    c[op] = (c[op] || 0) + 1;
  }
  return c;
}

async function applyEvolvedPrompt(callChat: CallChat, systemPrompt: string, input: unknown, opts: Record<string, unknown> = {}): Promise<string> {
  const r = await callChat(
    [{ role: 'system', content: systemPrompt }, { role: 'user', content: messagesToText(input) }],
    false, null,
    { ...opts, think: false, autoSystemPrompt: false, samplingProfile: opts.samplingProfile || 'reasoning' }
  );
  return r.content || '';
}

async function applyEvolvedPromptWithTrace(callChat: CallChat, systemPrompt: string, input: unknown, opts: Record<string, unknown> = {}): Promise<{ think: string; answer: string; hadThinkBlock: boolean }> {
  return splitTrace(await applyEvolvedPrompt(callChat, systemPrompt, input, opts));
}

function splitTrace(content: string): { think: string; answer: string; hadThinkBlock: boolean } {
  const text = String(content || '');
  const m = text.match(/<thinking>([\s\S]*?)<\/thinking>/i);
  if (!m) return { think: '', answer: text.trim(), hadThinkBlock: false };
  return { think: m[1].trim(), answer: text.replace(m[0], '').trim(), hadThinkBlock: true };
}

function loadBest(runDir: string, opts: { allowedRoot?: string } = {}): Candidate {
  const raw = String(runDir || '');
  if (!raw || raw.includes('\0')) throw new Error('Invalid runDir');
  const realDir = fs.realpathSync(path.resolve(raw));
  if (opts.allowedRoot) {
    const realRoot = fs.realpathSync(path.resolve(opts.allowedRoot));
    const norm = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
    if (norm(realDir) !== norm(realRoot) && !norm(realDir).startsWith(norm(realRoot) + path.sep)) {
      throw new Error(`runDir escapes allowedRoot: ${runDir}`);
    }
  }
  const summaryPath = path.join(realDir, 'summary.json');
  const summary = JSON.parse(fs.readFileSync(summaryPath, 'utf-8'));
  return summary.best;
}

async function scoreOOD(callChat: CallChat, candidate: Candidate, oodBench: typeof BENCH, opts: Record<string, unknown> = {}): Promise<Record<string, string>> {
  return (await evalCandidate(callChat, candidate, oodBench, opts)).outputs;
}

export { evolvePrompts, applyEvolvedPrompt, applyEvolvedPromptWithTrace, splitTrace, loadBest, scoreOOD, seedPopulation, evalCandidate };
export type { Candidate };