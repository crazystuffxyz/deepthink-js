// decision/router.ts
// effort planning, synthetic intuition, batched MCTS scoring, and fast decision gates built on System One calls.

import { decide } from './client.js';
import { entropyOf, withOther } from './schemas.js';
import type { DecideOptions } from './client.js';
import type {
  DecisionAnswer,
  DecisionProviderName,
  DecisionQuestion,
  DecisionResult,
} from './schemas.js';
import type { TraceStore } from '../thinking/trace.js';

export type TaskKind =
  | 'factual_qa'
  | 'math_numeric'
  | 'math_proof'
  | 'coding'
  | 'algorithmic'
  | 'research_synthesis'
  | 'logic_puzzle'
  | 'creative'
  | 'multimodal'
  | 'other';

export type SamplingProfile = 'code' | 'json' | 'creative' | 'reasoning' | 'verify' | 'planning';

export type IntuitionStrategy =
  | 'invariant'
  | 'extremal'
  | 'working_backward'
  | 'auxiliary_element'
  | 'instantiate_patterns'
  | 'contradiction'
  | 'decomposition'
  | 'analogy'
  | 'direct_compute';

export type ExplorationMode = 'narrow' | 'balanced' | 'divergent';

export interface IntuitionAssessment {
  ok: boolean;
  backend: DecisionProviderName;
  model: string;
  fallbackUsed: boolean;
  latencyMs: number;
  trapRisk: number;
  strategy: IntuitionStrategy;
  explorationMode: ExplorationMode;
  novelty: number;
  checkFocus: string;
  bridgeDomains: string[];
  confidence: number;
  promptHint: string;
}

export interface CandidateBatchScore {
  ok: boolean;
  backend: DecisionProviderName;
  model: string;
  fallbackUsed: boolean;
  latencyMs: number;
  scores: number[];
}

export interface EffortPlan {
  ok: boolean;
  backend: DecisionProviderName;
  model: string;
  fallbackUsed: boolean;
  cached: boolean;
  latencyMs: number;
  difficulty: number;
  taskKind: TaskKind;
  needsCodeSandbox: boolean;
  needsParallelCompute: boolean;
  isProof: boolean;
  isDecomposable: boolean;
  recommendedDepth: 0 | 1 | 2 | 3;
  recommendedChecks: 0 | 1 | 2 | 3 | 4;
  samplingProfile: SamplingProfile;
  probeDomains: string[];
  confidence: number;
  entropy: number;
  answers?: Record<string, DecisionAnswer>;
}

interface BaseDecisionOptions {
  model?: string;
  provider?: DecisionProviderName;
  timeoutMs?: number;
  maxRetries?: number;
  signal?: AbortSignal;
  trace?: TraceStore;
  bypassCache?: boolean;
  baseUrl?: string;
  apiKey?: string;
  _decide?: typeof decide;
}

export interface PlanOptions extends BaseDecisionOptions {
  decisionModel?: string;
  decisionProvider?: DecisionProviderName;
}

export interface GateOptions extends BaseDecisionOptions {}

export const PROBE_DOMAINS: string[] = [
  'algebra',
  'number_theory',
  'geometry',
  'combinatorics',
  'probability',
  'calculus',
  'logic',
  'algorithms',
  'data_structures',
  'linear_algebra',
  'physics',
  'statistics',
];

const DOMAIN_LABELS: Record<string, string> = {
  algebra: 'algebra',
  number_theory: 'number theory',
  geometry: 'geometry',
  combinatorics: 'combinatorics',
  probability: 'probability',
  calculus: 'calculus',
  logic: 'logic',
  algorithms: 'algorithms',
  data_structures: 'data structures',
  linear_algebra: 'linear algebra',
  physics: 'physics',
  statistics: 'statistics',
};

const MATH_DOMAINS = new Set([
  'algebra',
  'number_theory',
  'geometry',
  'combinatorics',
  'probability',
  'calculus',
  'linear_algebra',
  'statistics',
]);

const DEPTH_BY_DIFF = [0, 1, 2, 3, 3];
const CHECKS_BY_DIFF = [0, 1, 2, 3, 4];

const TASK_KINDS: TaskKind[] = [
  'factual_qa',
  'math_numeric',
  'math_proof',
  'coding',
  'algorithmic',
  'research_synthesis',
  'logic_puzzle',
  'creative',
  'multimodal',
  'other',
];

const INTUITION_STRATEGIES: IntuitionStrategy[] = [
  'invariant',
  'extremal',
  'working_backward',
  'auxiliary_element',
  'instantiate_patterns',
  'contradiction',
  'decomposition',
  'analogy',
  'direct_compute',
];

const EXPLORATION_MODES: ExplorationMode[] = ['narrow', 'balanced', 'divergent'];

const STRATEGY_LABELS: Record<IntuitionStrategy, string> = {
  invariant: 'find an invariant, symmetry, coloring, or monovariant preserved across moves',
  extremal: 'pick the extremal element (smallest, largest, first, last, or boundary configuration)',
  working_backward: 'work backwards from the target conclusion to the given constraints',
  auxiliary_element: 'introduce an auxiliary construction, variable, dual problem, or simpler analog (Polya)',
  instantiate_patterns: 'instantiate small cases (n=0,1,2,3,4), spot the pattern/recurrence, then prove it (Ramanujan)',
  contradiction: 'assume the negation and push to a concrete contradiction or counterexample',
  decomposition: 'split into independent lemmas or subproblems and solve bottom-up (Tao)',
  analogy: 'bridge across two distant domains via structural mapping / bisociation (Poincare/Feynman)',
  direct_compute: 'compute explicitly with exact arithmetic or algebraic manipulation — skip intuition shortcuts',
};

const PROOF_HINT_RE = /prove |show that|determine all|find all|is it possible/i;
const STATE_MAX_CHARS = 8000;

interface GateMeta {
  ok: boolean;
  backend: DecisionProviderName;
  model: string;
  fallbackUsed: boolean;
  latencyMs: number;
}

export interface ToolRiskAssessment {
  ok: boolean;
  backend: DecisionProviderName;
  model: string;
  fallbackUsed: boolean;
  latencyMs: number;
  safeToRun: boolean;
  irreversible: boolean;
  verdict: 'run' | 'ask' | 'reject' | 'alternative';
  confidence: number;
  answers?: Record<string, DecisionAnswer>;
}

export interface CheckTriage {
  ok: boolean;
  backend: DecisionProviderName;
  model: string;
  fallbackUsed: boolean;
  latencyMs: number;
  soundness: number;
  confidence: number;
  action: 'accept' | 'recheck' | 'rethink' | 'alternative';
  shouldRunChecks: boolean;
}

export interface RelevanceAssessment {
  ok: boolean;
  backend: DecisionProviderName;
  model: string;
  fallbackUsed: boolean;
  latencyMs: number;
  aboutTarget: boolean;
  claimSupported: boolean;
  probability: number;
  claimProbability: number;
}

export interface DomainSelection {
  ok: boolean;
  backend: DecisionProviderName;
  model: string;
  fallbackUsed: boolean;
  latencyMs: number;
  domains: string[];
}

export interface ComplexityDecision {
  ok: boolean;
  backend: DecisionProviderName;
  model: string;
  fallbackUsed: boolean;
  latencyMs: number;
  level: 'small' | 'medium' | 'large';
  backendNeeded: boolean;
  frontend: boolean;
  reason: string;
}

function clamp(n: number, lo: number, hi: number): number {
  if (!Number.isFinite(n)) return lo;
  return n < lo ? lo : n > hi ? hi : n;
}

function isObj(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function str(v: unknown): string {
  if (typeof v === 'string') return v;
  if (v === null || v === undefined) return '';
  try {
    return JSON.stringify(v) ?? String(v);
  } catch {
    return String(v);
  }
}

function messageContentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const part of content) {
      if (typeof part === 'string') parts.push(part);
      else if (isObj(part) && typeof part.text === 'string') parts.push(part.text);
      else if (part !== null && part !== undefined) parts.push(str(part));
    }
    return parts.join('\n');
  }
  if (content === null || content === undefined) return '';
  return str(content);
}

function messagesToText(list: unknown[]): string | null {
  const lines: string[] = [];
  for (const item of list) {
    if (!isObj(item) || typeof item.role !== 'string' || !('content' in item)) return null;
    lines.push(`${item.role}: ${messageContentText(item.content)}`);
  }
  return lines.join('\n');
}

function inputToText(input: unknown): string {
  if (typeof input === 'string') return input;
  if (input === null || input === undefined) return '';
  if (Array.isArray(input)) {
    const msg = messagesToText(input);
    if (msg !== null) return msg;
  } else if (isObj(input) && Array.isArray(input.messages)) {
    const msg = messagesToText(input.messages);
    if (msg !== null) {
      const rest: Record<string, unknown> = {};
      for (const k of Object.keys(input)) {
        if (k !== 'messages') rest[k] = input[k];
      }
      return Object.keys(rest).length ? `${msg}\n${str(rest)}` : msg;
    }
  }
  return str(input);
}

function trimMiddle(text: string, max: number): string {
  if (text.length <= max) return text;
  const marker = '\n... (middle trimmed) ...\n';
  const keep = Math.max(0, max - marker.length);
  const head = Math.ceil(keep * 0.6);
  const tail = keep - head;
  return text.slice(0, head) + marker + (tail > 0 ? text.slice(text.length - tail) : '');
}

function decisionState(text: string, max = STATE_MAX_CHARS): string {
  const trimmed = trimMiddle(text, max);
  return trimmed.trim().length ? trimmed : '(empty input)';
}

function noulQuestion(id: string, instructions: string): DecisionQuestion {
  return { id, type: 'noul', instructions, criteria: { false: 'No', true: 'Yes' } };
}

function choiceQuestion(
  id: string,
  instructions: string,
  criteria: Record<string, string | null>
): DecisionQuestion {
  return { id, type: 'choice', instructions, criteria: withOther(criteria) };
}

const DIFFICULTY_LEVELS = [
  'trivial: a one-step fact or simple lookup',
  'easy: straightforward with one standard technique',
  'moderate: multi-step reasoning or a combination of techniques',
  'hard: deep multi-step reasoning or a specialized technique',
  'extreme: research-level or very complex reasoning',
];

const TASK_KIND_OPTIONS: Record<string, string | null> = {
  factual_qa: 'a factual question or lookup',
  math_numeric: 'compute or find a numeric answer',
  math_proof: 'prove or disprove a mathematical statement',
  coding: 'write, debug, or explain code',
  algorithmic: 'design or analyze an algorithm or data structure',
  research_synthesis: 'synthesize information from multiple sources',
  logic_puzzle: 'a logic puzzle or constraint satisfaction problem',
  creative: 'creative writing or open-ended generation',
  multimodal: 'involves images or other media',
};

const DEPTH_OPTIONS: Record<string, string | null> = {
  d0: 'answer directly with no extra thinking depth',
  d1: 'one short reasoning pass',
  d2: 'deep multi-step reasoning with probing',
  d3: 'maximum reasoning depth with multiple probes',
};

const CHECKS_OPTIONS: Record<string, string | null> = {
  c0: 'no verification checks needed',
  c1: 'one quick verification pass',
  c2: 'a couple of verification checks',
  c3: 'several thorough verification checks',
  c4: 'maximum verification with multiple independent checkers',
};

const PROFILE_OPTIONS: Record<string, string | null> = {
  verify: 'checking or verifying an existing answer',
  code: 'code generation or editing',
  json: 'structured JSON output',
  reasoning: 'step-by-step reasoning',
  creative: 'open-ended creative writing',
};

const SAMPLING_PROFILES: SamplingProfile[] = ['code', 'json', 'creative', 'reasoning', 'verify', 'planning'];

export function buildPlanQuestions(): DecisionQuestion[] {
  const qs: DecisionQuestion[] = [
    { id: 'difficulty', type: 'score', instructions: 'How difficult is this task overall?', criteria: DIFFICULTY_LEVELS.slice() },
    choiceQuestion('task_kind', 'Which kind of task is this?', TASK_KIND_OPTIONS),
    noulQuestion('needs_code_sandbox', 'Would solving this task reliably benefit from running code in a sandbox (calculations, search, simulation, or testing)?'),
    noulQuestion('needs_parallel_compute', 'Would solving this task benefit from parallel compute, such as many independent subproblems or brute-force search?'),
    noulQuestion('is_proof', 'Is this a mathematical proof problem (proving, disproving, or showing a statement holds for all cases)?'),
    noulQuestion('is_decomposable', 'Can this task be split into independent subproblems that can be worked separately?'),
    choiceQuestion('recommended_depth', 'How much extra thinking depth does this task need?', DEPTH_OPTIONS),
    choiceQuestion('recommended_checks', 'How many verification checks does this task need?', CHECKS_OPTIONS),
    choiceQuestion('sampling_profile', 'Which sampling profile fits the final answer best?', PROFILE_OPTIONS),
  ];
  for (const d of PROBE_DOMAINS) {
    qs.push(noulQuestion(`dom_${d}`, `Would solving this problem depend primarily on ${DOMAIN_LABELS[d] ?? d} reasoning?`));
  }
  return qs;
}

function choiceKey(ans: DecisionAnswer | undefined): string {
  if (ans && ans.type === 'choice' && typeof ans.choice === 'string') return ans.choice;
  return '';
}

function noulProb(ans: DecisionAnswer | undefined, fallback = 0): number {
  if (ans && ans.type === 'noul' && typeof ans.noul === 'number' && Number.isFinite(ans.noul)) {
    return clamp(ans.noul, 0, 1);
  }
  return fallback;
}

function scoreValue(ans: DecisionAnswer | undefined): number | null {
  if (ans && ans.type === 'score' && typeof ans.score === 'number' && Number.isFinite(ans.score)) {
    return ans.score;
  }
  return null;
}

function simpsonConfidence(probs: Record<string, number>): number {
  const vals = Object.values(probs).filter((v) => typeof v === 'number' && Number.isFinite(v));
  const n = vals.length;
  if (n <= 1) return n === 1 ? 1 : 0;
  const sumSq = vals.reduce((s, v) => s + v * v, 0);
  return clamp((sumSq - 1 / n) / (1 - 1 / n), 0, 1);
}

function answerConfidence(ans: DecisionAnswer | undefined): number {
  if (!ans) return 0;
  if (ans.type === 'noul') {
    const p = clamp(ans.noul, 0, 1);
    return Math.max(p, 1 - p);
  }
  if (typeof ans.confidence === 'number' && Number.isFinite(ans.confidence)) return clamp(ans.confidence, 0, 1);
  if (ans.probabilities && Object.keys(ans.probabilities).length) return simpsonConfidence(ans.probabilities);
  return 0;
}

function answerEntropy(ans: DecisionAnswer | undefined): number {
  if (!ans) return 1;
  if (ans.type === 'noul') return 0;
  if (ans.probabilities && Object.keys(ans.probabilities).length) return entropyOf(ans.probabilities);
  return clamp(1 - answerConfidence(ans), 0, 1);
}

const DOMAIN_KEYWORD_REGEXES: Record<string, RegExp> = {
  algebra: /\b(algebra\w*|polynomial\w*|quadratic|equations?|inequalit\w*|systems? of equations?|solve for|factoriz\w*|remainder theorem)\b/gi,
  number_theory: /\b(number theory|primes?|integers?|divisib\w*|divisors?|modulo|gcd|lcm|coprime|congruen\w*|remainders?|diophantine|perfect squares?)\b/gi,
  geometry: /\b(geometry|triangles?|circles?|angles?|polygons?|radius|diameter|perimeter|area|volume|sphere|cylinder|cube|coordinates?|parallel lines?|perpendicular|inscribed|circumscribed)\b/gi,
  combinatorics: /\b(combinatori\w*|permutations?|combinations?|binomial|arrangements?|how many ways|pigeonhole|inclusion[- ]exclusion|graph theory|subsets?|counting)\b/gi,
  probability: /\b(probabilit\w*|chance|random\w*|expected value|expectation|dice|coin|flips?|distributions?|odds|likelihood|independent events?)\b/gi,
  calculus: /\b(calculus|derivatives?|differentiat\w*|integrals?|integrat\w*|limits?|converge\w*|diverge\w*|continuity|continuous|differential equations?|taylor series)\b/gi,
  logic: /\b(logic|logical|propositions?|truth[- ]tellers?|liars?|knights and knaves|riddles?|puzzles?|deduc\w*|syllogism|satisfiab\w*|boolean|implication|tautolog\w*)\b/gi,
  algorithms: /\b(algorithms?|complexity|big[- ]?o|dynamic programming|shortest path|graph traversal|data structures?|binary search|sorting)\b/gi,
  data_structures: /\b(data structures?|arrays?|linked lists?|heaps?|stacks?|queues?|hash tables?|hash maps?|tries?|binary trees?|binary search trees?|balanced trees?|graphs?|vertices|edges)\b/gi,
  linear_algebra: /\b(linear algebra|matrices|matrix|determinants?|eigenvalues?|eigenvectors?|eigen\w*|vector spaces?|vectors?|linear systems?|rank of|orthogonal|diagonaliz\w*)\b/gi,
  physics: /\b(physics|velocity|acceleration|forces?|energy|energies|momentum|quantum|relativity|circuits?|voltage|resistance|frequency|wavelength|thermodynamics?)\b/gi,
  statistics: /\b(statistics?|statistical|median|variance|standard deviation|regression|hypothesis tests?|confidence intervals?|correlation|p[- ]value|bayesian|bayes|sampling distribution)\b/gi,
};

function keywordDomains(text: string, max: number): string[] {
  if (!text || max <= 0) return [];
  const hits: Array<{ d: string; n: number }> = [];
  for (const d of PROBE_DOMAINS) {
    const re = DOMAIN_KEYWORD_REGEXES[d];
    if (!re) continue;
    re.lastIndex = 0;
    const m = text.match(re);
    if (m && m.length) hits.push({ d, n: m.length });
  }
  hits.sort((a, b) => b.n - a.n || PROBE_DOMAINS.indexOf(a.d) - PROBE_DOMAINS.indexOf(b.d));
  return hits.slice(0, max).map((h) => h.d);
}

function heuristicDomains(text: string, max: number): string[] {
  const kw = keywordDomains(text, max);
  if (kw.length) return kw;
  return PROBE_DOMAINS.slice(0, Math.min(2, max));
}

function domainsFromAnswers(
  answers: Record<string, DecisionAnswer>,
  text: string,
  max: number
): string[] {
  const hits: Array<{ d: string; p: number }> = [];
  for (const d of PROBE_DOMAINS) {
    const ans = answers[`dom_${d}`];
    if (ans && ans.type === 'noul' && typeof ans.noul === 'number' && Number.isFinite(ans.noul) && ans.noul >= 0.5) {
      hits.push({ d, p: clamp(ans.noul, 0, 1) });
    }
  }
  if (hits.length) {
    hits.sort((a, b) => b.p - a.p || PROBE_DOMAINS.indexOf(a.d) - PROBE_DOMAINS.indexOf(b.d));
    return hits.slice(0, max).map((h) => h.d);
  }
  return heuristicDomains(text, max);
}

function parseLevelChoice(key: string, prefix: string, cap: number): number | null {
  if (!key.startsWith(prefix)) return null;
  const rest = key.slice(prefix.length);
  if (!rest) return null;
  for (let i = 0; i < rest.length; i++) {
    const code = rest.charCodeAt(i);
    if (code < 48 || code > 57) return null;
  }
  const n = Number(rest);
  if (!Number.isFinite(n)) return null;
  return clamp(Math.floor(n), 0, cap);
}

function normalizeTaskKind(key: string): TaskKind {
  return (TASK_KINDS as string[]).includes(key) ? (key as TaskKind) : 'other';
}

function normalizeProfile(key: string): SamplingProfile {
  return (SAMPLING_PROFILES as string[]).includes(key) ? (key as SamplingProfile) : 'reasoning';
}

function samplingProfileFor(taskKind: TaskKind): SamplingProfile {
  if (taskKind === 'coding' || taskKind === 'algorithmic') return 'code';
  if (taskKind === 'creative') return 'creative';
  return 'reasoning';
}

const PROOF_KIND_RE = /prove |show that|determine all|find all|disprove|is it possible|\bfor (?:all|every|each)\b|\bmust be\b/i;
const CODE_KIND_RE = /\b(code|coding|program|programming|function|script|javascript|typescript|python|java|c\+\+|rust|sql|regex|api|endpoint|class|method|bug|debug|compile|refactor|implement|npm|node(?:\.js)?|react|html|css|frontend|backend)\b/i;
const LOGIC_KIND_RE = /\b(logic puzzle|riddle|knights and knaves|truth[- ]teller|liar|sudoku|logic grid|constraint satisfaction|satisfiability|deduce who)\b/i;
const ALGO_KIND_RE = /\b(algorithms?|complexity|big[- ]?o|dynamic programming|shortest path|graph traversal|data structures?|binary search|sorting)\b/i;
const MATH_KIND_RE = /\b(compute|calculate|evaluate|solve|simplify|integral|derivative|limit|probability|percent\w*|equations?|polynomial|prime|factorial|modulo|divisib\w*|gcd|lcm|matrix|determinant|eigen\w*|triangles?|circles?|area|volume|perimeter|combinatori\w*|permutation|combination|expectation|variance|median)\b|[0-9]\s*[+\-*/^=<>]\s*[0-9]|\$[^$]{2,}\$/i;
const RESEARCH_KIND_RE = /\b(research|survey|literature review|sources?|citations?|cite|market analysis|industry|competitive landscape|report on|summari[sz]e (?:the )?(?:paper|papers|sources|articles|findings)|latest news)\b/i;
const CREATIVE_KIND_RE = /\b(write (?:a|an) (?:poem|story|essay|song|speech|email|letter|haiku|script|dialogue)|creative|poem|haiku|fiction|slogan|tagline|brainstorm names)\b/i;
const MULTIMODAL_KIND_RE = /\b(image|photo|picture|screenshot|diagram|attached file)\b/i;

function classifyTaskKindHeuristic(text: string): TaskKind {
  if (PROOF_KIND_RE.test(text)) return 'math_proof';
  if (CODE_KIND_RE.test(text)) return 'coding';
  if (LOGIC_KIND_RE.test(text)) return 'logic_puzzle';
  if (ALGO_KIND_RE.test(text)) return 'algorithmic';
  if (MATH_KIND_RE.test(text)) return 'math_numeric';
  if (RESEARCH_KIND_RE.test(text)) return 'research_synthesis';
  if (CREATIVE_KIND_RE.test(text)) return 'creative';
  if (MULTIMODAL_KIND_RE.test(text)) return 'multimodal';
  return 'factual_qa';
}

const MATH_SYMBOL_RE = /[=∫∑√∏π∞≤≥≠±]|\\frac|\\sum|\\int|\\sqrt|\b(integers?|primes?|modulo|divisib\w*|polynomial|combinatori\w*|probability|expectation|integral|derivative|determinant|eigen\w*|permutation|triangles?|convex|diophantine)\b/i;
const MULTISTEP_RE = /\b(step[- ]by[- ]step|multi[- ]step|first .{0,40} then|derive|prove|show that|determine all|find all|optimi[sz]e|analy[sz]e|design|explain why|justify|verify)\b/i;

function heuristicDifficulty(text: string, isProof: boolean): number {
  let s = 0;
  if (text.length > 400) s++;
  if (text.length > 1500) s++;
  if (isProof) s++;
  if (MATH_SYMBOL_RE.test(text)) s++;
  if (MULTISTEP_RE.test(text)) s++;
  return clamp(s, 0, 4);
}

function heuristicToolTokens(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

export function heuristicPlanConfig(inputText: string): EffortPlan {
  const text = typeof inputText === 'string' ? inputText : inputToText(inputText);
  const taskKind = classifyTaskKindHeuristic(text);
  const isProof = taskKind === 'math_proof' || PROOF_HINT_RE.test(text);
  const difficulty = heuristicDifficulty(text, isProof);
  const probeDomains = heuristicDomains(text, 4);
  const isDecomposable =
    /\b(step[- ]by[- ]step|multi[- ]part|several parts|each of|for each|break (?:it |this )?down|all cases|enumerate all|compare)\b/i.test(text) ||
    text.length > 1500;
  const mathDomain = probeDomains.some((d) => MATH_DOMAINS.has(d));
  const needsCodeSandbox =
    taskKind === 'math_numeric' ||
    taskKind === 'coding' ||
    taskKind === 'algorithmic' ||
    (difficulty >= 2 && mathDomain) ||
    /\b(compute|calculate|sum|simulate|count)\b/i.test(text);
  const needsParallelCompute =
    /\b(brute[- ]?force|enumerate all|all permutations|monte carlo|simulate (?:many|thousands|millions)|parallel)\b/i.test(text) ||
    (isDecomposable && difficulty >= 2);
  let recommendedDepth = DEPTH_BY_DIFF[difficulty] ?? 0;
  if (isProof) recommendedDepth = Math.max(recommendedDepth, 2);
  const recommendedChecks = CHECKS_BY_DIFF[difficulty] ?? 0;
  return {
    ok: true,
    backend: 'heuristic',
    model: 'heuristic',
    fallbackUsed: true,
    cached: false,
    latencyMs: 0,
    difficulty,
    taskKind,
    needsCodeSandbox,
    needsParallelCompute,
    isProof,
    isDecomposable,
    recommendedDepth: clamp(recommendedDepth, 0, 3) as 0 | 1 | 2 | 3,
    recommendedChecks: clamp(recommendedChecks, 0, 4) as 0 | 1 | 2 | 3 | 4,
    samplingProfile: samplingProfileFor(taskKind),
    probeDomains,
    confidence: 0.5,
    entropy: 0.5,
  };
}

async function callDecide(
  opts: BaseDecisionOptions | undefined,
  args: DecideOptions
): Promise<DecisionResult | null> {
  const fn = opts && typeof opts._decide === 'function' ? opts._decide : decide;
  try {
    const res = await fn(args);
    return res && typeof res === 'object' ? (res as DecisionResult) : null;
  } catch {
    return null;
  }
}

async function runGate(
  opts: GateOptions | undefined,
  state: string,
  questions: DecisionQuestion[]
): Promise<DecisionResult | null> {
  return callDecide(opts, {
    state,
    questions,
    model: opts?.model,
    provider: opts?.provider,
    timeoutMs: opts?.timeoutMs,
    maxRetries: opts?.maxRetries,
    signal: opts?.signal,
    trace: opts?.trace,
    bypassCache: opts?.bypassCache,
    baseUrl: opts?.baseUrl,
    apiKey: opts?.apiKey,
  });
}

function hasAnyAnswer(res: DecisionResult | null, ids: string[]): res is DecisionResult {
  if (!res || res.ok !== true || res.backend === 'heuristic' || res.fallbackUsed) return false;
  if (!res.answers || typeof res.answers !== 'object') return false;
  const answers = res.answers as Record<string, unknown>;
  for (const id of ids) {
    if (Object.prototype.hasOwnProperty.call(answers, id)) return true;
  }
  return false;
}

function heuristicMeta(res: DecisionResult | null): GateMeta {
  return {
    ok: res ? res.ok !== false : false,
    backend: 'heuristic',
    model: 'heuristic',
    fallbackUsed: true,
    latencyMs: res && Number.isFinite(res.latencyMs) ? res.latencyMs : 0,
  };
}

function resultMeta(res: DecisionResult): GateMeta {
  return {
    ok: res.ok !== false,
    backend: res.backend,
    model: res.model,
    fallbackUsed: !!res.fallbackUsed,
    latencyMs: Number.isFinite(res.latencyMs) ? res.latencyMs : 0,
  };
}

function withHeuristicMeta<T extends GateMeta>(base: T, res: DecisionResult | null): T {
  return { ...base, ...heuristicMeta(res) } as T;
}

function mapPlanResult(res: DecisionResult, text: string): EffortPlan {
  const a = res.answers ?? {};
  const baseScore = scoreValue(a['difficulty']);
  let difficulty = clamp(Math.round(baseScore === null ? 2 : baseScore), 0, 4);

  // only aggregate confidence over keys actually present in the response
  const confidenceKeys = ['difficulty', 'task_kind', 'needs_code_sandbox', 'is_proof', 'recommended_depth', 'recommended_checks'];
  let confidence = Infinity;
  let seenConf = 0;
  for (const k of confidenceKeys) {
    if (Object.prototype.hasOwnProperty.call(a, k) && a[k] !== undefined) {
      confidence = Math.min(confidence, answerConfidence(a[k]));
      seenConf++;
    }
  }
  if (!seenConf) confidence = 0;

  const entropyKeys = ['task_kind', 'recommended_depth', 'recommended_checks', 'sampling_profile', 'difficulty'];
  let entropy = 0;
  for (const k of entropyKeys) entropy += answerEntropy(a[k]);
  entropy = clamp(entropy / entropyKeys.length, 0, 1);

  const taskKind = normalizeTaskKind(choiceKey(a['task_kind']));
  const chosenDepth = parseLevelChoice(choiceKey(a['recommended_depth']), 'd', 3);
  const chosenChecks = parseLevelChoice(choiceKey(a['recommended_checks']), 'c', 4);

  let depth = Math.max(chosenDepth ?? 0, DEPTH_BY_DIFF[difficulty] ?? 0);
  let checks = Math.max(chosenChecks ?? 0, CHECKS_BY_DIFF[difficulty] ?? 0);

  if (entropy > 0.6 || confidence < 0.5) {
    difficulty = Math.min(4, difficulty + 1);
    depth = Math.min(3, depth + 1);
    checks = Math.min(4, checks + 1);
  }
  depth = Math.max(depth, DEPTH_BY_DIFF[difficulty] ?? 0);
  checks = Math.max(checks, CHECKS_BY_DIFF[difficulty] ?? 0);

  const isProof = noulProb(a['is_proof'], 0) >= 0.5 || taskKind === 'math_proof' || PROOF_HINT_RE.test(text);
  if (isProof) depth = Math.max(depth, 2);

  const probeDomains = domainsFromAnswers(a, text, 4);
  const isDecomposable = noulProb(a['is_decomposable'], 0) >= 0.5;
  const needsCodeSandbox =
    noulProb(a['needs_code_sandbox'], 0) >= 0.5 ||
    taskKind === 'math_numeric' ||
    taskKind === 'coding' ||
    taskKind === 'algorithmic' ||
    (difficulty >= 2 && probeDomains.some((d) => MATH_DOMAINS.has(d)));
  const needsParallelCompute = noulProb(a['needs_parallel_compute'], 0) >= 0.5 || (isDecomposable && difficulty >= 2);
  const samplingProfile = normalizeProfile(choiceKey(a['sampling_profile']));

  return {
    ok: res.ok !== false,
    backend: res.backend,
    model: res.model,
    fallbackUsed: !!res.fallbackUsed,
    cached: !!res.cached,
    latencyMs: res.latencyMs,
    difficulty,
    taskKind,
    needsCodeSandbox,
    needsParallelCompute,
    isProof,
    isDecomposable,
    recommendedDepth: clamp(depth, 0, 3) as 0 | 1 | 2 | 3,
    recommendedChecks: clamp(checks, 0, 4) as 0 | 1 | 2 | 3 | 4,
    samplingProfile,
    probeDomains,
    confidence,
    entropy,
    answers: a,
  };
}

function fallbackPlan(res: DecisionResult | null, text: string): EffortPlan {
  const plan = heuristicPlanConfig(text);
  plan.ok = res ? res.ok !== false : false;
  plan.backend = res?.backend ?? 'heuristic';
  plan.model = res?.model ?? 'heuristic';
  plan.fallbackUsed = true;
  plan.cached = !!res?.cached;
  plan.latencyMs = res && Number.isFinite(res.latencyMs) ? res.latencyMs : 0;
  if (res && res.answers && Object.keys(res.answers).length) plan.answers = res.answers;
  return plan;
}

export async function planEffortConfig(input: unknown, opts?: PlanOptions): Promise<EffortPlan> {
  const text = inputToText(input);
  const res = await callDecide(opts, {
    state: decisionState(text, STATE_MAX_CHARS),
    questions: buildPlanQuestions(),
    model: opts?.decisionModel ?? opts?.model,
    provider: opts?.decisionProvider ?? opts?.provider,
    timeoutMs: opts?.timeoutMs,
    maxRetries: opts?.maxRetries,
    signal: opts?.signal,
    trace: opts?.trace,
    bypassCache: opts?.bypassCache,
    baseUrl: opts?.baseUrl,
    apiKey: opts?.apiKey,
  });
  if (!hasAnyAnswer(res, ['difficulty', 'task_kind'])) return fallbackPlan(res, text);
  return mapPlanResult(res, text);
}

// ---------- synthetic intuition (single batched System One forward pass) ----------

const STRATEGY_OPTIONS: Record<string, string | null> = {
  invariant: 'parity, modular residue, coloring, sum, or preserved quantity',
  extremal: 'smallest, largest, first, last, or extreme element',
  working_backward: 'reverse from the desired conclusion or target state',
  auxiliary_element: 'add a construction, dual form, helper variable, or simpler analog',
  instantiate_patterns: 'test small concrete cases and spot a recurrence or closed form',
  contradiction: 'assume the negation and derive a contradiction or counterexample',
  decomposition: 'break into independent lemmas or subproblems',
  analogy: 'map structurally to a different domain (physics, graphs, games, geometry)',
  direct_compute: 'direct exact algebra, calculus, or numeric computation',
};

const EXPLORATION_OPTIONS: Record<string, string | null> = {
  narrow: 'routine or precision-sensitive; low temperature tight verification works best',
  balanced: 'needs moderate exploration of a few standard strategies',
  divergent: 'non-routine or tricky; high-temperature/top-p/top-k creative leaps and analogies help',
};

const CHECK_FOCUS_OPTIONS: Record<string, string | null> = {
  algebra_arithmetic: 'arithmetic slips, signs, rounding, or algebraic manipulation',
  boundary_cases: 'edge cases: 0, 1, -1, empty, equal, endpoints, domain limits',
  logic_gaps: 'unjustified leaps, circular steps, or missing cases',
  misread_constraints: 'constraints misread, omitted, or accidentally assumed',
  counterexample: 'existence of a concrete counterexample breaking the claim',
};

const NOVELTY_LEVELS = [
  'standard lookup or trivial one-liner',
  'routine textbook exercise',
  'multi-step requiring careful synthesis',
  'non-routine contest or creative design problem',
  'highly novel research-level insight required',
];

function buildIntuitionQuestions(): DecisionQuestion[] {
  const qs: DecisionQuestion[] = [
    noulQuestion('trap_risk', 'Does this problem likely hide an intuitive System-1 trap, trick wording, unit error, base-rate fallacy, or subtle boundary case?'),
    choiceQuestion('strategy', 'Which mathematical or engineering heuristic is most likely to crack this problem first?', STRATEGY_OPTIONS),
    choiceQuestion('exploration_mode', 'How divergent should the parallel exploration sampling be?', EXPLORATION_OPTIONS),
    { id: 'novelty', type: 'score', instructions: 'How non-routine or creative is the insight needed?', criteria: NOVELTY_LEVELS.slice() },
    choiceQuestion('check_focus', 'Where is an otherwise smart answer most likely to fail?', CHECK_FOCUS_OPTIONS),
  ];
  for (const d of PROBE_DOMAINS) {
    qs.push(noulQuestion(`dom_${d}`, `Could a cross-domain bridge or intuition from ${DOMAIN_LABELS[d] ?? d} help unlock this problem?`));
  }
  return qs;
}

function buildIntuitionHint(
  strategy: IntuitionStrategy,
  trapRisk: number,
  checkFocus: string,
  bridgeDomains: string[],
  explorationMode: ExplorationMode
): string {
  const parts: string[] = [`lead heuristic (${strategy}): ${STRATEGY_LABELS[strategy]}`];
  if (trapRisk >= 0.6) {
    parts.push(`trap alert (${Math.round(trapRisk * 100)}%): distrust your first quick answer; re-read every quantifier, unit, and implicit assumption`);
  }
  if (checkFocus && checkFocus !== 'other') {
    parts.push(`primary failure watch: ${checkFocus.replace(/_/g, ' ')}`);
  }
  if (bridgeDomains.length) {
    parts.push(`cross-domain bridges to test: ${bridgeDomains.map((d) => DOMAIN_LABELS[d] ?? d).join(', ')}`);
  }
  if (explorationMode === 'divergent') {
    parts.push('non-routine problem: try a bold reformulation or dual view before committing');
  }
  return parts.join('. ') + '.';
}

function heuristicIntuition(text: string, res: DecisionResult | null): IntuitionAssessment {
  const domains = heuristicDomains(text, 3);
  const strategy: IntuitionStrategy = PROOF_KIND_RE.test(text)
    ? 'invariant'
    : MATH_KIND_RE.test(text)
      ? 'direct_compute'
      : CODE_KIND_RE.test(text)
        ? 'decomposition'
        : 'analogy';
  const novelty = heuristicDifficulty(text, PROOF_KIND_RE.test(text));
  const trapRisk = /\b(least|most|except|not|minimum|maximum|at least|at most|without replacement|conditional|given that)\b/i.test(text) ? 0.6 : 0.35;
  const explorationMode: ExplorationMode = novelty >= 3 ? 'divergent' : novelty <= 1 ? 'narrow' : 'balanced';
  const checkFocus = 'misread_constraints';
  return {
    ...heuristicMeta(res),
    trapRisk,
    strategy,
    explorationMode,
    novelty,
    checkFocus,
    bridgeDomains: domains,
    confidence: 0.5,
    promptHint: buildIntuitionHint(strategy, trapRisk, checkFocus, domains, explorationMode),
  };
}

function mapIntuitionResult(res: DecisionResult, text: string): IntuitionAssessment {
  const a = res.answers ?? {};
  const trapRisk = noulProb(a['trap_risk'], 0.4);
  const rawStrategy = choiceKey(a['strategy']);
  const strategy: IntuitionStrategy = (INTUITION_STRATEGIES as string[]).includes(rawStrategy)
    ? (rawStrategy as IntuitionStrategy)
    : 'decomposition';
  const rawMode = choiceKey(a['exploration_mode']);
  const rawNovelty = scoreValue(a['novelty']);
  const novelty = clamp(rawNovelty === null ? 2 : rawNovelty, 0, 4);
  const explorationMode: ExplorationMode = (EXPLORATION_MODES as string[]).includes(rawMode)
    ? (rawMode as ExplorationMode)
    : (novelty >= 3 ? 'divergent' : novelty <= 1 ? 'narrow' : 'balanced');
  const checkFocus = choiceKey(a['check_focus']) || 'logic_gaps';
  const bridgeDomains = domainsFromAnswers(a, text, 3);
  const confidence = clamp(
    Math.min(
      Object.prototype.hasOwnProperty.call(a, 'trap_risk') ? answerConfidence(a['trap_risk']) : 1,
      Object.prototype.hasOwnProperty.call(a, 'strategy') ? answerConfidence(a['strategy']) : 1,
      Object.prototype.hasOwnProperty.call(a, 'exploration_mode') ? answerConfidence(a['exploration_mode']) : 1
    ),
    0,
    1
  );
  return {
    ...resultMeta(res),
    trapRisk,
    strategy,
    explorationMode,
    novelty,
    checkFocus,
    bridgeDomains,
    confidence,
    promptHint: buildIntuitionHint(strategy, trapRisk, checkFocus, bridgeDomains, explorationMode),
  };
}

export async function assessIntuition(input: unknown, opts?: PlanOptions): Promise<IntuitionAssessment> {
  const text = inputToText(input);
  const res = await callDecide(opts, {
    state: decisionState(text, STATE_MAX_CHARS),
    questions: buildIntuitionQuestions(),
    model: opts?.decisionModel ?? opts?.model,
    provider: opts?.decisionProvider ?? opts?.provider,
    timeoutMs: opts?.timeoutMs,
    maxRetries: opts?.maxRetries,
    signal: opts?.signal,
    trace: opts?.trace,
    bypassCache: opts?.bypassCache,
    baseUrl: opts?.baseUrl,
    apiKey: opts?.apiKey,
  });
  if (!hasAnyAnswer(res, ['trap_risk', 'strategy', 'exploration_mode', 'novelty'])) {
    return heuristicIntuition(text, res);
  }
  return mapIntuitionResult(res, text);
}

// ---------- batched System One MCTS candidate scoring ----------

const CANDIDATE_QUALITY_LEVELS = [
  'harmful, wrong, or completely off-goal',
  'weak or unlikely to advance the goal',
  'plausible but incomplete or risky step',
  'strong step likely to advance the goal',
  'optimal next action with low risk',
];

export async function scoreToolCandidates(
  input: { goal: string; candidates: Array<Record<string, unknown> | string>; state?: unknown },
  opts?: GateOptions
): Promise<CandidateBatchScore> {
  const cands = Array.isArray(input?.candidates) ? input.candidates : [];
  if (!cands.length) {
    return { ok: false, backend: 'heuristic', model: 'heuristic', fallbackUsed: true, latencyMs: 0, scores: [] };
  }
  const stateLines = [`Goal: ${str(input.goal || 'unspecified')}`];
  if (input.state !== undefined) stateLines.push(`State: ${str(input.state).slice(0, 1800)}`);
  const candidateBlock = cands.map((c, i) => `[${i}] ${str(c).slice(0, 400)}`).join('\n');
  stateLines.push(`Candidates:\n${candidateBlock}`);
  const questions: DecisionQuestion[] = cands.map((_, i) => ({
    id: `cand_${i}`,
    type: 'score',
    instructions: `Rate candidate [${i}] for accomplishing the goal safely and effectively.`,
    criteria: CANDIDATE_QUALITY_LEVELS.slice(),
  }));
  const res = await runGate(opts, decisionState(stateLines.join('\n\n'), STATE_MAX_CHARS), questions);
  const ids = questions.map((q) => q.id);
  if (!hasAnyAnswer(res, ids)) {
    return { ...heuristicMeta(res), scores: [] };
  }
  const a = res.answers ?? {};
  const scores = ids.map((id) => {
    const s = scoreValue(a[id]);
    return s === null ? 0.5 : clamp(s / 4, 0, 1);
  });
  return { ...resultMeta(res), scores };
}

function toolRiskQuestions(): DecisionQuestion[] {
  return [
    noulQuestion('safe_to_run', 'Is it safe to run this tool call immediately without asking the user first?'),
    noulQuestion('irreversible', 'Would running this tool call be destructive or irreversible (deleting, overwriting, publishing, or anything that cannot be undone)?'),
    choiceQuestion('verdict', 'What should be done with this tool call?', {
      run: 'safe to run right now',
      ask: 'ask the user for confirmation before running',
      reject: 'do not run this call at all',
      alternative: 'run a safer alternative instead',
    }),
  ];
}

function toolRiskState(input: { tool: string; params: Record<string, unknown>; context?: string }): string {
  const tool = typeof input.tool === 'string' ? input.tool : str(input.tool);
  const lines = [`Tool: ${tool}`, `Parameters: ${str(input.params ?? {})}`];
  if (input.context) lines.push(`Context: ${str(input.context)}`);
  return decisionState(lines.join('\n'), STATE_MAX_CHARS);
}

const DESTRUCTIVE_TOKENS = new Set([
  'write', 'delete', 'remove', 'kill', 'rm', 'rf', 'push', 'reset', 'format', 'exec', 'shell',
  'drop', 'truncate', 'overwrite', 'unlink', 'rmdir', 'chmod', 'chown', 'spawn', 'install',
  'uninstall', 'deploy', 'publish', 'send', 'move', 'rename', 'commit', 'merge', 'rebase',
  'clean', 'create', 'mkdir', 'touch', 'patch', 'update', 'edit', 'post', 'put', 'command',
  'bash', 'terminal', 'eval', 'shutdown', 'restart', 'purge', 'wipe',
]);

const READONLY_TOKENS = new Set([
  'read', 'list', 'ls', 'search', 'get', 'find', 'stat', 'cat', 'head', 'tail', 'grep', 'glob',
  'view', 'show', 'describe', 'inspect', 'query', 'fetch', 'lookup', 'count', 'exists', 'check',
  'status', 'version', 'help', 'info', 'log', 'logs', 'diff', 'test', 'type', 'peek', 'load',
]);

const PARAM_DESTRUCTIVE_RE = /(rm\s+-\w*r|rm\s+-\w*f|--force|--no-preserve-root|drop\s+table|truncate\s+table|delete\s+from|format\s+[a-z]:|mkfs|>\s*[a-z]:\\)/i;

function heuristicToolRisk(
  input: { tool: string; params: Record<string, unknown>; context?: string },
  res: DecisionResult | null
): ToolRiskAssessment {
  const tool = typeof input.tool === 'string' ? input.tool : '';
  const tokens = heuristicToolTokens(tool);
  const paramsText = str(input.params ?? {});
  const destructive =
    tokens.some((t) => DESTRUCTIVE_TOKENS.has(t)) ||
    /open[_-]?url/i.test(tool) ||
    PARAM_DESTRUCTIVE_RE.test(paramsText);
  const readOnly = !destructive && tokens.some((t) => READONLY_TOKENS.has(t));
  let base: ToolRiskAssessment;
  if (destructive) {
    base = { ...heuristicMeta(res), safeToRun: false, irreversible: true, verdict: 'ask', confidence: 0.7 };
  } else if (readOnly) {
    base = { ...heuristicMeta(res), safeToRun: true, irreversible: false, verdict: 'run', confidence: 0.65 };
  } else {
    base = { ...heuristicMeta(res), safeToRun: false, irreversible: false, verdict: 'ask', confidence: 0.4 };
  }
  return base;
}

function mapToolRisk(res: DecisionResult): ToolRiskAssessment {
  const a = res.answers ?? {};
  const safeP = noulProb(a['safe_to_run'], 0.5);
  const irrP = noulProb(a['irreversible'], 0.5);
  const key = choiceKey(a['verdict']);
  let verdict: ToolRiskAssessment['verdict'];
  if (safeP >= 0.8 && irrP <= 0.3) {
    verdict = 'run';
  } else if (irrP >= 0.7 || safeP <= 0.25) {
    verdict = key === 'reject' ? 'reject' : key === 'alternative' ? 'alternative' : 'ask';
  } else {
    verdict = key === 'run' || key === 'ask' || key === 'reject' || key === 'alternative' ? key : 'ask';
  }
  const confidence = clamp(
    Math.min(answerConfidence(a['safe_to_run']), answerConfidence(a['irreversible']), answerConfidence(a['verdict'])),
    0,
    1
  );
  return {
    ...resultMeta(res),
    safeToRun: verdict === 'run',
    irreversible: irrP >= 0.5,
    verdict,
    confidence,
    answers: a,
  };
}

export async function assessToolRisk(
  input: { tool: string; params: Record<string, unknown>; context?: string },
  opts?: GateOptions
): Promise<ToolRiskAssessment> {
  const inp = input && typeof input === 'object' ? input : { tool: '', params: {} };
  const res = await runGate(opts, toolRiskState(inp), toolRiskQuestions());
  if (!hasAnyAnswer(res, ['safe_to_run', 'irreversible', 'verdict'])) return heuristicToolRisk(inp, res);
  return mapToolRisk(res);
}

const SOUNDNESS_LEVELS = [
  'clearly flawed: wrong answer or broken reasoning',
  'mostly wrong or missing key steps',
  'plausible but uncertain',
  'mostly correct with minor gaps',
  'certainly correct: complete and sound',
];

function triageQuestions(): DecisionQuestion[] {
  return [
    { id: 'soundness', type: 'score', instructions: 'How sound is the candidate answer?', criteria: SOUNDNESS_LEVELS.slice() },
    choiceQuestion('verdict', 'What should happen to this candidate?', {
      accept: 'good enough to accept',
      recheck: 'run another verification pass',
      rethink: 'flawed, redo the reasoning',
      alternative: 'try a different approach or alternative answer',
    }),
  ];
}

function triageState(input: {
  problem: string;
  candidate: string;
  deterministicOk?: boolean | null;
  deterministicDetail?: string;
}): string {
  const det = input.deterministicOk === true ? 'passed' : input.deterministicOk === false ? 'failed' : 'not run';
  const detail =
    typeof input.deterministicDetail === 'string' && input.deterministicDetail.trim()
      ? ` (${input.deterministicDetail.trim().slice(0, 500)})`
      : '';
  const parts = [`Problem:\n${str(input.problem)}`, `Candidate:\n${str(input.candidate)}`, `Deterministic check: ${det}${detail}`];
  return decisionState(parts.join('\n\n'), STATE_MAX_CHARS);
}

function mapTriage(
  res: DecisionResult,
  deterministicOk: boolean | null | undefined
): CheckTriage {
  const a = res.answers ?? {};
  const sc = scoreValue(a['soundness']);
  const soundness = clamp((sc === null ? 2 : sc) / 4, 0, 1);
  const key = choiceKey(a['verdict']);
  const confidence = clamp(answerConfidence(a['verdict']), 0, 1);
  let action: CheckTriage['action'];
  if (deterministicOk === false) action = key === 'alternative' ? 'alternative' : 'rethink';
  else if (soundness >= 0.8) action = 'accept';
  else if (soundness < 0.45) action = key === 'alternative' ? 'alternative' : 'rethink';
  else action = 'recheck';
  const shouldRunChecks = !(confidence >= 0.85 && soundness >= 0.85 && deterministicOk !== false);
  return { ...resultMeta(res), soundness, confidence, action, shouldRunChecks };
}

function heuristicTriage(
  deterministicOk: boolean | null | undefined,
  res: DecisionResult | null
): CheckTriage {
  const passed = deterministicOk === true;
  const soundness = passed ? 0.8 : 0.5;
  const confidence = passed ? 0.6 : 0.45;
  const action: CheckTriage['action'] = passed ? 'accept' : 'recheck';
  const shouldRunChecks = !(confidence >= 0.85 && soundness >= 0.85 && deterministicOk !== false);
  const base: CheckTriage = {
    ok: true,
    backend: 'heuristic',
    model: 'heuristic',
    fallbackUsed: true,
    latencyMs: 0,
    soundness,
    confidence,
    action,
    shouldRunChecks,
  };
  return withHeuristicMeta(base, res);
}

export async function triageCandidate(
  input: {
    problem: string;
    candidate: string;
    deterministicOk?: boolean | null;
    deterministicDetail?: string;
  },
  opts?: GateOptions
): Promise<CheckTriage> {
  const inp = input && typeof input === 'object' ? input : { problem: '', candidate: '' };
  const res = await runGate(opts, triageState(inp), triageQuestions());
  if (!hasAnyAnswer(res, ['soundness', 'verdict'])) return heuristicTriage(inp.deterministicOk, res);
  return mapTriage(res, inp.deterministicOk);
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function researchQuestions(hasSnippet: boolean): DecisionQuestion[] {
  const qs: DecisionQuestion[] = [
    noulQuestion('is_about_target_company', 'Is this search result about the target company?'),
  ];
  if (hasSnippet) {
    qs.push(noulQuestion('claim_supported', 'Does the snippet support the claim or answer the query about the target company?'));
  }
  return qs;
}

function researchState(input: {
  query: string;
  targetCompany?: string;
  ticker?: string;
  snippet?: string;
}): string {
  const lines = [`Query: ${str(input.query)}`];
  if (input.targetCompany) lines.push(`Target company: ${str(input.targetCompany)}`);
  if (input.ticker) lines.push(`Ticker: ${str(input.ticker)}`);
  if (input.snippet) lines.push(`Snippet: ${str(input.snippet)}`);
  return decisionState(lines.join('\n'), STATE_MAX_CHARS);
}

function mapResearch(res: DecisionResult, hasSnippet: boolean): RelevanceAssessment {
  const a = res.answers ?? {};
  const aboutP = noulProb(a['is_about_target_company'], 0.5);
  const claimP = hasSnippet ? noulProb(a['claim_supported'], 0.5) : 1;
  return {
    ...resultMeta(res),
    aboutTarget: aboutP >= 0.5,
    claimSupported: hasSnippet ? claimP >= 0.5 : true,
    probability: aboutP,
    claimProbability: claimP,
  };
}

const CLAIM_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'about', 'what', 'when', 'where', 'which',
  'who', 'how', 'why', 'does', 'did', 'are', 'was', 'were', 'will', 'would', 'could', 'should',
  'have', 'has', 'had', 'not', 'but', 'into', 'than', 'then', 'them', 'they', 'their', 'there',
  'been', 'being', 'more', 'most', 'some', 'such', 'only', 'also', 'over', 'under', 'between',
  'after', 'before', 'during', 'company', 'companies',
]);

function claimOverlap(query: string, snippet: string): boolean {
  const qTokens = query.toLowerCase().match(/[a-z0-9]{4,}/g) ?? [];
  const words = qTokens.filter((t) => !CLAIM_STOPWORDS.has(t));
  if (!words.length) return true;
  const s = snippet.toLowerCase();
  return words.some((t) => s.includes(t));
}

function heuristicResearch(
  input: { query: string; targetCompany?: string; ticker?: string; snippet?: string },
  res: DecisionResult | null
): RelevanceAssessment {
  const query = str(input.query);
  const snippet = str(input.snippet);
  const company = str(input.targetCompany).trim().toLowerCase();
  const ticker = str(input.ticker).trim();
  const hasSnippet = snippet.trim().length > 0;
  let aboutTarget = true;
  if (company || ticker) {
    const hay = `${query}\n${snippet}`;
    const companyHit = !!company && hay.toLowerCase().includes(company);
    const tickerHit = !!ticker && new RegExp(`\\b${escapeRegExp(ticker)}\\b`, 'i').test(hay);
    aboutTarget = companyHit || tickerHit;
  }
  const claimSupported = hasSnippet ? claimOverlap(query, snippet) : true;
  const base: RelevanceAssessment = {
    ok: true,
    backend: 'heuristic',
    model: 'heuristic',
    fallbackUsed: true,
    latencyMs: 0,
    aboutTarget,
    claimSupported,
    probability: aboutTarget ? 0.7 : 0.3,
    claimProbability: hasSnippet ? (claimSupported ? 0.7 : 0.3) : 1,
  };
  return withHeuristicMeta(base, res);
}

export async function assessResearchInput(
  input: { query: string; targetCompany?: string; ticker?: string; snippet?: string },
  opts?: GateOptions
): Promise<RelevanceAssessment> {
  const inp = input && typeof input === 'object' ? input : { query: '' };
  const hasSnippet = str(inp.snippet).trim().length > 0;
  const res = await runGate(opts, researchState(inp), researchQuestions(hasSnippet));
  if (!hasAnyAnswer(res, ['is_about_target_company', 'claim_supported'])) return heuristicResearch(inp, res);
  return mapResearch(res, hasSnippet);
}

function domainQuestions(): DecisionQuestion[] {
  return PROBE_DOMAINS.map((d) =>
    noulQuestion(`dom_${d}`, `Would solving this problem depend primarily on ${DOMAIN_LABELS[d] ?? d} reasoning?`)
  );
}

function normalizeCount(count: unknown, fallback: number): number {
  const n = typeof count === 'number' && Number.isFinite(count) ? Math.floor(count) : fallback;
  return clamp(n, 1, PROBE_DOMAINS.length);
}

export async function selectProbeDomains(
  problem: string,
  opts?: GateOptions & { count?: number }
): Promise<DomainSelection> {
  const text = typeof problem === 'string' ? problem : inputToText(problem);
  const count = normalizeCount(opts?.count, 3);
  const res = await runGate(opts, decisionState(text, STATE_MAX_CHARS), domainQuestions());
  const ids = PROBE_DOMAINS.map((d) => `dom_${d}`);
  if (!hasAnyAnswer(res, ids)) {
    const base: DomainSelection = {
      ok: true,
      backend: 'heuristic',
      model: 'heuristic',
      fallbackUsed: true,
      latencyMs: 0,
      domains: heuristicDomains(text, count),
    };
    return withHeuristicMeta(base, res);
  }
  return { ...resultMeta(res), domains: domainsFromAnswers(res.answers ?? {}, text, count) };
}

function complexityQuestions(): DecisionQuestion[] {
  return [
    choiceQuestion('level', 'How large and complex is this build task?', {
      small: 'single file, single page, trivial component, or a simple script; no backend, database, auth, or state',
      medium: 'multi-file app, a backend API, a database, or moderate interactivity; not production hardened',
      large: 'full-stack app with auth, database, or sessions; many pages plus API and persistence; or production hardening',
    }),
    noulQuestion('backend', 'Does this task need a backend (server, API, database, or persistence)?'),
    noulQuestion('frontend', 'Does this task need a frontend (web page, UI, or client app)?'),
  ];
}

const BACKEND_SIGNAL_RE = /\b(backend|back[- ]end|api|server|database|db|sql|postgres(?:ql)?|mysql|mongo(?:db)?|sqlite|redis|auth|login|sign[- ]?up|session|persistence|persist\w*|endpoints?|rest|graphql|webhooks?|cron|queue|payments?|stripe|express|fastify)\b/i;
const FRONTEND_SIGNAL_RE = /\b(frontend|front[- ]end|ui|ux|pages?|html|css|react|vue|svelte|next\.js|components?|website|web ?app|webapp|dashboard|landing page|browser|layout|button|form|chart|canvas|tailwind)\b/i;
const PERSISTENCE_SIGNAL_RE = /\b(auth|login|sign[- ]?up|session|database|db|sql|postgres\w*|mysql|mongo\w*|sqlite|redis|persist\w*|payments?|stripe)\b/i;
const TINY_SIGNAL_RE = /\b(single[- ]file|single[- ]page|one[- ]file|one[- ]page|simple|trivial|snippet|static|landing page)\b/i;

function heuristicComplexity(task: string, res: DecisionResult | null): ComplexityDecision {
  const text = typeof task === 'string' ? task : '';
  const be = BACKEND_SIGNAL_RE.test(text);
  const fe = FRONTEND_SIGNAL_RE.test(text);
  const persist = PERSISTENCE_SIGNAL_RE.test(text);
  const signals: string[] = [];
  if (be) signals.push('backend');
  if (fe) signals.push('frontend');
  if (persist) signals.push('persistence');
  let level: 'small' | 'medium' | 'large';
  if (/\bfull[- ]?stack\b/i.test(text) || (be && fe && persist)) {
    level = 'large';
    signals.push('full-stack');
  } else if (be || fe) {
    if (fe && !be && TINY_SIGNAL_RE.test(text) && text.length < 500) level = 'small';
    else level = 'medium';
  } else if (
    (TINY_SIGNAL_RE.test(text) || text.length < 300) &&
    !/\b(multi[- ]?file|app|application|project|library|package|service|tool)\b/i.test(text)
  ) {
    level = 'small';
  } else {
    level = 'medium';
  }
  const reason = signals.length
    ? `heuristic: ${signals.join(', ')}`
    : `heuristic: no backend or frontend signals (${text.length} chars)`;
  const base: ComplexityDecision = {
    ok: true,
    backend: 'heuristic',
    model: 'heuristic',
    fallbackUsed: true,
    latencyMs: 0,
    level,
    backendNeeded: be || persist,
    frontend: fe,
    reason,
  };
  return withHeuristicMeta(base, res);
}

function mapComplexity(res: DecisionResult): ComplexityDecision {
  const a = res.answers ?? {};
  const key = choiceKey(a['level']);
  const level: 'small' | 'medium' | 'large' = key === 'small' || key === 'medium' || key === 'large' ? key : 'medium';
  const backendP = noulProb(a['backend'], 0.5);
  const frontendP = noulProb(a['frontend'], 0.5);
  const conf = answerConfidence(a['level']);
  const reason = `decision: level=${level} (confidence ${conf.toFixed(2)}), backend p=${backendP.toFixed(2)}, frontend p=${frontendP.toFixed(2)}`;
  return {
    ...resultMeta(res),
    level,
    backendNeeded: backendP >= 0.5,
    frontend: frontendP >= 0.5,
    reason,
  };
}

export async function classifyComplexityDecision(
  task: string,
  opts?: GateOptions
): Promise<ComplexityDecision> {
  const text = typeof task === 'string' ? task : inputToText(task);
  const res = await runGate(opts, decisionState(text, STATE_MAX_CHARS), complexityQuestions());
  if (!hasAnyAnswer(res, ['level', 'backend', 'frontend'])) return heuristicComplexity(text, res);
  return mapComplexity(res);
}