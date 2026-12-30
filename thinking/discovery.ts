import { tryParseJsonSafe } from '../parse/json.js';
import { z } from 'zod';

type CallChat = (msgs: Array<{ role: string; content: string }>, stream: boolean, onChunk: null, opts: Record<string, unknown>) => Promise<{ content: string }>;

const REDUCTION_RULES: Array<{ pattern: string; re: RegExp; reduction: string; complexityHint: string }> = [
  { pattern: '2-SAT / boolean pair implications', re: /\b(?:2-?sat|clause of size 2|either .* or .* pairs)\b/i, reduction: 'implication graph + Kosaraju/Tarjan SCC', complexityHint: 'O(V + E)' },
  { pattern: 'max-flow / min-cut', re: /\b(?:max[- ]flow|min[- ]cut|edge capacity|bottleneck|network flow)\b/i, reduction: 'Dinic or Edmonds-Karp max-flow', complexityHint: 'O(E V^2)' },
  { pattern: 'bipartite matching / assignment', re: /\b(?:bipartite|matching|assign .* to|pair up|hall)\b/i, reduction: 'Hopcroft-Karp / min-cost max-flow', complexityHint: 'O(E sqrt(V))' },
  { pattern: 'tree dynamic programming', re: /\b(?:rooted tree|subtree|independent set on a tree|tree dp|centroid)\b/i, reduction: 'post-order tree DP or rerooting', complexityHint: 'O(V)' },
  { pattern: 'Chinese Remainder Theorem', re: /\b(?:remainder|congruent|modulo|mod)\b[\s\S]{0,120}\b(?:and|system|simultaneous)\b/i, reduction: 'CRT decomposition into prime-power moduli', complexityHint: 'O(k log M)' },
  { pattern: 'Pell equation', re: /\b[a-z]\s*\^\s*2\s*-\s*\d+\s*[a-z]\s*\^\s*2\s*=\s*1\b/i, reduction: 'continued fraction fundamental solution + recurrence', complexityHint: 'O(period)' },
  { pattern: 'Mobius inversion / multiplicative sum', re: /\b(?:mobius|möbius|mu\(n\)|gcd\s*=\s*1|coprime pairs|totient)\b/i, reduction: 'Mobius inversion + divisor grouping', complexityHint: 'O(n log n)' },
  { pattern: 'linear recurrence / Fibonacci-like', re: /\b(?:recurrence|a_\{?n\+1\}?|f\(n\+1\)|tiling)\b/i, reduction: 'matrix exponentiation or characteristic polynomial', complexityHint: 'O(m^3 log n)' },
  { pattern: 'shortest path / graph distance', re: /\b(?:shortest path|minimum distance|fewest steps|minimum moves)\b/i, reduction: 'BFS (unweighted) or Dijkstra (non-negative weights)', complexityHint: 'O(E log V)' },
];

export function detectReduction(prompt: string): Array<{ pattern: string; reduction: string; complexityHint: string }> {
  const s = String(prompt || '');
  const hits: Array<{ pattern: string; reduction: string; complexityHint: string }> = [];
  for (let i = 0; i < REDUCTION_RULES.length; i++) {
    const r = REDUCTION_RULES[i];
    if (r.re.test(s)) hits.push({ pattern: r.pattern, reduction: r.reduction, complexityHint: r.complexityHint });
  }
  return hits;
}

export function buildRelaxationLadder(prompt: string): string {
  const hasConst = /\b(202\d|1000|100)\b/.exec(prompt);
  const param = hasConst ? `replace ${hasConst[1]} with general n` : 'parameterize the fixed size as n';
  return [
    'GROTHENDIECK LADDER:',
    '1. Smallest case: solve for n=1 and n=2 by hand.',
    '2. Relaxed problem: drop one secondary constraint and check what simplifies.',
    `3. Generalize: ${param} to expose the invariant behind the constant.`,
  ].join('\n');
}

export function selectRepresentations(prompt: string): string[] {
  const s = String(prompt || '');
  if (/\b(?:triangle|circle|angle|tangent|polygon|geometry)\b/i.test(s)) {
    return ['synthetic angle chasing', 'coordinate or vector geometry', 'complex or trigonometric form'];
  }
  if (/\b(?:count|ways|permutation|combination|subset|binomial|arrange)\b/i.test(s)) {
    return ['direct recurrence or DP', 'bijection to simpler objects', 'generating functions or inclusion-exclusion'];
  }
  if (/\b(?:graph|tree|vertices|edges|paths|network)\b/i.test(s)) {
    return ['structural induction or extremal vertex', 'matrix or eigenvalue view', 'cut-set or flow duality'];
  }
  return ['direct algebraic manipulation', 'invariant or extremal framing', 'small-case empirical pattern mining'];
}

export class SchoenfeldMonitor {
  private lastUnknowns = Infinity;
  private lastLen = 0;
  private stalledSteps = 0;

  record(draftText: string, explicitUnknowns?: number): boolean {
    const s = String(draftText || '');
    const unknowns = explicitUnknowns ?? (s.match(/\b(?:unknown|assume|todo|unclear|might be|if we knew)\b/gi) || []).length;
    const ballooned = this.lastLen > 200 && s.length > this.lastLen * 1.6 && unknowns >= this.lastUnknowns;
    const stalled = unknowns > 0 && unknowns >= this.lastUnknowns;
    this.stalledSteps = stalled || ballooned ? this.stalledSteps + 1 : 0;
    this.lastUnknowns = unknowns;
    this.lastLen = s.length;
    return this.stalledSteps >= 2;
  }

  shouldSwitch(): boolean {
    return this.stalledSteps >= 2;
  }

  reset(): void {
    this.lastUnknowns = Infinity;
    this.lastLen = 0;
    this.stalledSteps = 0;
  }
}

export function allocateComputeVoI(params: {
  entropy: number;
  consilience: number;
  trapRisk: number;
  disagreement: number;
  remainingBudget: number;
}): { fireAnotherProbe: boolean; runSandbox: boolean; runChecker: boolean; expectedGain: number } {
  const { entropy, consilience, trapRisk, disagreement, remainingBudget } = params;
  const uncertainty = Math.max(0, Math.min(1, 0.5 * entropy + 0.3 * disagreement + 0.2 * trapRisk + 0.2 * (1 - consilience)));
  const costPenalty = remainingBudget <= 1 ? 0.55 : (remainingBudget <= 3 ? 0.25 : 0.1);
  const expectedGain = Math.max(0, uncertainty - costPenalty);
  return {
    fireAnotherProbe: remainingBudget >= 2 && expectedGain > 0.25,
    runSandbox: remainingBudget >= 1 && (disagreement > 0.2 || trapRisk >= 0.5),
    runChecker: remainingBudget >= 1 && expectedGain > 0.15,
    expectedGain,
  };
}

export function buildDiscriminatingPrompt(problem: string, passA: string, passB: string): string {
  return `Two solutions disagree or rely on different formulas for:\n${problem}\n\nPass A:\n${passA.slice(0, 1200)}\n\nPass B:\n${passB.slice(0, 1200)}\n\nConstruct one small concrete test case (such as n=2 or simple numbers) where Pass A and Pass B differ, then compute the true value for that test case.`;
}

export function mutateConstraintPrompt(problem: string, answer: string): string {
  return `Original problem:\n${problem}\n\nProposed answer: ${answer}\n\nPerturb one small constraint (shift n by 1 or flip an inequality) and check whether the derivation adapts consistently. Fix the derivation if a basic sanity check fails.`;
}

export function witnessImpossibilityPair(problem: string): { witnessPrompt: string; impossibilityPrompt: string } {
  return {
    witnessPrompt: `${problem}\n\nRole: Witness builder. Construct an explicit example achieving the claimed optimum k and verify every constraint holds.`,
    impossibilityPrompt: `${problem}\n\nRole: Bound prover. Prove why k-1 (or k+1) is impossible using contradiction or an invariant.`,
  };
}

export function bidirectionalBridgePrompt(givens: string[], goal: string): string {
  return `FORWARD FROM GIVENS:\n${givens.map((g, i) => `${i + 1}. ${g}`).join('\n')}\n\nBACKWARD FROM GOAL:\n${goal}\n\nFind the intermediate lemma where the forward facts meet the backward subgoal.`;
}

function quickAnswer(text: string): string {
  const m = /ANSWER\s*:\s*([^\r\n]+)/i.exec(text);
  return m ? m[1].trim().toLowerCase().replace(/\s+/g, ' ') : '';
}

export async function isomorphicDualize(
  callChat: CallChat,
  problem: string,
  opts: Record<string, unknown> = {}
): Promise<{ agreed: boolean; passes: Array<{ representation: string; text: string; answer: string }> }> {
  const reps = selectRepresentations(problem).slice(0, 3);
  const settled = await Promise.allSettled(reps.map(async (rep) => {
    const r = await callChat(
      [
        { role: 'system', content: `Solve the problem using strictly this representation: ${rep}. End with ANSWER: <value>.` },
        { role: 'user', content: problem },
      ],
      false, null, { ...opts, think: false, autoSystemPrompt: false, samplingProfile: 'reasoning' }
    );
    const text = (r.content || '').trim();
    return { representation: rep, text, answer: quickAnswer(text) };
  }));
  const passes = settled
    .filter((s): s is PromiseFulfilledResult<{ representation: string; text: string; answer: string }> => s.status === 'fulfilled' && Boolean(s.value.text))
    .map((s) => s.value);
  const nonEmpty = passes.map((p) => p.answer).filter(Boolean);
  const agreed = nonEmpty.length >= 2 && new Set(nonEmpty).size === 1;
  return { agreed, passes };
}

export async function checkWitnessAndImpossibility(
  callChat: CallChat,
  problem: string,
  opts: Record<string, unknown> = {}
): Promise<{ witness: string; impossibility: string }> {
  const pair = witnessImpossibilityPair(problem);
  const [w, im] = await Promise.allSettled([
    callChat([{ role: 'user', content: pair.witnessPrompt }], false, null, { ...opts, think: false, autoSystemPrompt: false, samplingProfile: 'reasoning' }),
    callChat([{ role: 'user', content: pair.impossibilityPrompt }], false, null, { ...opts, think: false, autoSystemPrompt: false, samplingProfile: 'reasoning' }),
  ]);
  return {
    witness: w.status === 'fulfilled' ? (w.value.content || '').trim() : '',
    impossibility: im.status === 'fulfilled' ? (im.value.content || '').trim() : '',
  };
}

export async function checkConstraintPerturbation(
  callChat: CallChat,
  problem: string,
  answer: string,
  opts: Record<string, unknown> = {}
): Promise<string> {
  const r = await callChat(
    [{ role: 'user', content: mutateConstraintPrompt(problem, answer) }],
    false, null, { ...opts, think: false, autoSystemPrompt: false, samplingProfile: 'verify' }
  );
  return (r.content || '').trim();
}

const STEP_LIST_SCHEMA = z.object({ steps: z.array(z.string()).min(1) });
const STEP_SCORE_SCHEMA = z.object({ score: z.coerce.number().min(0).max(1), deadEnd: z.boolean().optional(), answer: z.string().optional() });

export async function stepBeamSearch(
  callChat: CallChat,
  problem: string,
  opts: { beamWidth?: number; depth?: number; [k: string]: unknown } = {}
): Promise<{ bestPath: string[]; bestScore: number; answer: string }> {
  const beamWidth = Math.max(1, Math.min(opts.beamWidth ?? 2, 3));
  const maxDepth = Math.max(1, Math.min(opts.depth ?? 2, 3));
  let beam: Array<{ steps: string[]; score: number }> = [{ steps: [], score: 0.5 }];

  for (let d = 0; d < maxDepth; d++) {
    const nextBeam: Array<{ steps: string[]; score: number }> = [];
    for (let b = 0; b < beam.length; b++) {
      const state = beam[b];
      const trace = state.steps.length ? `\nProgress so far:\n${state.steps.map((s, i) => `${i + 1}. ${s}`).join('\n')}` : '';
      let proposals: string[] = [];
      try {
        const r = await callChat(
          [{ role: 'system', content: 'Propose 2-3 distinct next reasoning steps or lemmas. JSON only: {"steps":["...","..."]}' },
           { role: 'user', content: `Problem:\n${problem}${trace}` }],
          false, null, { ...opts, think: false, autoSystemPrompt: false, samplingProfile: 'reasoning' }
        );
        proposals = tryParseJsonSafe(r.content || '', STEP_LIST_SCHEMA)?.steps?.slice(0, 3) || [];
      } catch {}
      for (let p = 0; p < proposals.length; p++) {
        const candSteps = [...state.steps, proposals[p]];
        let score = 0.5;
        let dead = false;
        try {
          const sr = await callChat(
            [{ role: 'system', content: 'Score how sound and productive these steps are (0.0-1.0) and whether they hit a dead end. JSON only: {"score":0.8,"deadEnd":false}' },
             { role: 'user', content: `Problem:\n${problem}\n\nSteps:\n${candSteps.map((s, i) => `${i + 1}. ${s}`).join('\n')}` }],
            false, null, { ...opts, think: false, autoSystemPrompt: false, samplingProfile: 'verify' }
          );
          const parsed = tryParseJsonSafe(sr.content || '', STEP_SCORE_SCHEMA);
          if (parsed) { score = parsed.score; dead = !!parsed.deadEnd; }
        } catch {}
        if (!dead) nextBeam.push({ steps: candSteps, score });
      }
    }
    if (!nextBeam.length) break;
    nextBeam.sort((a, b) => b.score - a.score);
    beam = nextBeam.slice(0, beamWidth);
  }
  const top = beam[0];
  let answer = '';
  try {
    const fin = await callChat(
      [{ role: 'system', content: 'Finish the solution from these steps. End with ANSWER: <value> and CONFIDENCE: <0-1>.' },
       { role: 'user', content: `Problem:\n${problem}\n\nSteps:\n${top.steps.map((s, i) => `${i + 1}. ${s}`).join('\n')}` }],
      false, null, { ...opts, think: false, autoSystemPrompt: false, samplingProfile: 'reasoning' }
    );
    answer = (fin.content || '').trim();
  } catch {}
  return { bestPath: top.steps, bestScore: top.score, answer };
}