// decision/schemas.ts
// decision wire types, local validation and schema builders for System One requests.

export type DecisionProviderName = 'ollama' | 'cloudflare' | 'openrouter' | 'typesafe' | 'compat' | 'heuristic';

export interface NoulQuestion {
  id: string;
  type: 'noul';
  instructions: string;
  criteria?: { false?: string; true?: string };
}

export interface ChoiceQuestion {
  id: string;
  type: 'choice';
  instructions: string;
  criteria: Record<string, string | null>;
}

export interface ScoreQuestion {
  id: string;
  type: 'score';
  instructions: string;
  criteria: string[];
}

export type DecisionQuestion = NoulQuestion | ChoiceQuestion | ScoreQuestion;

export interface NoulAnswer {
  type: 'noul';
  noul: number;
}

export interface ChoiceAnswer {
  type: 'choice';
  choice: string;
  probabilities: Record<string, number>;
  confidence: number;
}

export interface ScoreAnswer {
  type: 'score';
  score: number;
  legend?: Record<string, string>;
  probabilities?: Record<string, number>;
  confidence?: number;
}

export type DecisionAnswer = NoulAnswer | ChoiceAnswer | ScoreAnswer;

export interface DecisionResult {
  ok: boolean;
  backend: DecisionProviderName;
  model: string;
  answers: Record<string, DecisionAnswer>;
  latencyMs: number;
  inputTokens: number | null;
  fallbackUsed: boolean;
  cached: boolean;
  error?: string;
}

const STATE_ERROR = 'state must be a nonempty string, object, or array';

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

// defineProperty keeps hostile ids like __proto__ as plain own keys
function putKey<T>(obj: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
}

function clamp01(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return n < 0 ? 0 : n > 1 ? 1 : n;
}

function nonemptyText(v: unknown): boolean {
  if (typeof v === 'string') return v.trim().length > 0;
  if (Array.isArray(v)) return v.length > 0;
  if (isPlainObject(v)) return Object.keys(v).length > 0;
  return false;
}

export function withOther(
  criteria: Record<string, string | null>,
  otherLabel = 'none of these / something else'
): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  if (isPlainObject(criteria)) {
    for (const [k, v] of Object.entries(criteria)) {
      putKey(out, k, v === null || typeof v === 'string' ? v : String(v));
    }
  }
  if (!hasOwn(out, 'other')) putKey(out, 'other', otherLabel);
  return out;
}

export function validateState(state: unknown): string | null {
  if (typeof state === 'string') return state.trim().length > 0 ? null : STATE_ERROR;
  if (Array.isArray(state)) return state.length > 0 ? null : STATE_ERROR;
  if (isPlainObject(state)) return Object.keys(state).length > 0 ? null : STATE_ERROR;
  return STATE_ERROR;
}

export function validateQuestion(q: DecisionQuestion): string | null {
  if (!isPlainObject(q)) return 'question must be an object';
  const rec = q as unknown as Record<string, unknown>;
  const id = typeof rec.id === 'string' ? rec.id : '';
  if (!id.trim()) return 'question id must be a nonempty string';
  const label = `question "${id}"`;
  if (!nonemptyText(rec.instructions)) return `${label}: instructions must be nonempty`;
  const type = rec.type;
  if (type === 'noul') {
    const criteria = rec.criteria;
    if (criteria !== undefined && criteria !== null) {
      if (!isPlainObject(criteria)) return `${label}: noul criteria must be an object`;
      for (const k of Object.keys(criteria)) {
        if (k !== 'false' && k !== 'true') return `${label}: noul criteria only accepts "false" and "true"`;
        if (criteria[k] !== undefined && typeof criteria[k] !== 'string') return `${label}: noul criteria.${k} must be a string`;
      }
    }
    return null;
  }
  if (type === 'choice') {
    const criteria = rec.criteria;
    if (!isPlainObject(criteria)) return `${label}: choice criteria must be an object of options`;
    const keys = Object.keys(criteria);
    if (keys.length < 2 || keys.length > 255) return `${label}: choice criteria must contain 2-255 options`;
    for (const k of keys) {
      if (!k.trim()) return `${label}: choice criteria keys must be nonempty`;
      const v = criteria[k];
      if (v !== null && typeof v !== 'string') return `${label}: choice criteria["${k}"] must be a string or null`;
    }
    return null;
  }
  if (type === 'score') {
    const criteria = rec.criteria;
    if (!Array.isArray(criteria)) return `${label}: score criteria must be an array of levels`;
    if (criteria.length < 2 || criteria.length > 10) return `${label}: score criteria must contain 2-10 levels`;
    for (let i = 0; i < criteria.length; i++) {
      const c = criteria[i];
      if (typeof c !== 'string' || !c.trim()) return `${label}: score criteria[${i}] must be a nonempty string`;
    }
    return null;
  }
  return `${label}: type must be choice, noul, or score`;
}

export function normalizeQuestions(
  questions: DecisionQuestion[] | Record<string, DecisionQuestion>
): Record<string, DecisionQuestion> {
  const out: Record<string, DecisionQuestion> = {};
  if (Array.isArray(questions)) {
    for (const q of questions) {
      const id = q && typeof q.id === 'string' ? q.id : '';
      if (!id.trim()) throw new Error('question id must be a nonempty string');
      if (hasOwn(out, id)) throw new Error(`duplicate question id: ${id}`);
      putKey(out, id, q);
    }
    return out;
  }
  if (!isPlainObject(questions)) throw new Error('questions must be an array or an object map of id -> question');
  for (const [id, q] of Object.entries(questions)) {
    if (!id.trim()) throw new Error('question id must be a nonempty string');
    if (!isPlainObject(q)) {
      putKey(out, id, q);
      continue;
    }
    if (q.id === id) putKey(out, id, q as unknown as DecisionQuestion);
    else putKey(out, id, { ...q, id } as unknown as DecisionQuestion);
  }
  return out;
}

export function estimateTokens(
  state: unknown,
  questions: DecisionQuestion[] | Record<string, DecisionQuestion>
): number {
  let text = '';
  try {
    text = JSON.stringify({ state, questions }) ?? '';
  } catch {
    text = '';
  }
  return Math.ceil(text.length / 4);
}

function clampProbMap(raw: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (!isPlainObject(raw)) return out;
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === 'number' && Number.isFinite(v)) putKey(out, k, clamp01(v));
  }
  return out;
}

function argmaxKey(probs: Record<string, number>): string {
  let best = '';
  let bestVal = -Infinity;
  for (const [k, v] of Object.entries(probs)) {
    if (v > bestVal) {
      best = k;
      bestVal = v;
    }
  }
  return best;
}

function simpsonConfidence(probs: Record<string, number>): number {
  const vals = Object.values(probs);
  const n = vals.length;
  if (n <= 1) return n === 1 ? 1 : 0;
  const sumSq = vals.reduce((a, v) => a + v * v, 0);
  return clamp01((sumSq - 1 / n) / (1 - 1 / n));
}

function normalizeOneAnswer(raw: unknown, q: DecisionQuestion | undefined): DecisionAnswer | null {
  if (!isPlainObject(raw)) return null;
  const rawType = typeof raw.type === 'string' ? raw.type : '';
  let type: string = q ? q.type : rawType;
  if (!type) {
    if (typeof raw.noul === 'number') type = 'noul';
    else if (typeof raw.choice === 'string') type = 'choice';
    else if (typeof raw.score === 'number') type = 'score';
  }
  if (!type) return null;
  if (rawType && rawType !== type) return null;

  if (type === 'noul') {
    const p = typeof raw.noul === 'number' ? raw.noul : typeof raw.probability === 'number' ? raw.probability : NaN;
    if (!Number.isFinite(p)) return null;
    return { type: 'noul', noul: clamp01(p) };
  }

  if (type === 'choice') {
    const hasProbField = raw.probabilities !== undefined && raw.probabilities !== null;
    let probs = clampProbMap(raw.probabilities);
    let choice = typeof raw.choice === 'string' && raw.choice ? raw.choice : '';
    if (Object.keys(probs).length === 0) {
      // unusable probability map is malformed, not a certain pick
      if (hasProbField) return null;
      if (!choice) return null;
      probs = {};
      putKey(probs, choice, 1);
    } else if (!choice || !hasOwn(probs, choice)) {
      choice = argmaxKey(probs);
    }
    const confidence = typeof raw.confidence === 'number' && Number.isFinite(raw.confidence)
      ? clamp01(raw.confidence)
      : simpsonConfidence(probs);
    return { type: 'choice', choice, probabilities: probs, confidence };
  }

  if (type === 'score') {
    const probs = clampProbMap(raw.probabilities);
    const nProbs = Object.keys(probs).length;
    const critLen = q && q.type === 'score' ? q.criteria.length : 0;
    const legendSrc = isPlainObject(raw.legend) ? raw.legend : null;
    const nLegend = legendSrc ? Object.keys(legendSrc).length : 0;
    const levels = critLen || nLegend || nProbs;
    let score = typeof raw.score === 'number' && Number.isFinite(raw.score) ? raw.score : NaN;
    if (!Number.isFinite(score)) {
      if (nProbs === 0) return null;
      score = 0;
      for (const [k, p] of Object.entries(probs)) {
        const idx = Number(k);
        if (Number.isFinite(idx)) score += idx * p;
      }
    }
    if (levels > 1) score = Math.min(levels - 1, Math.max(0, score));
    const out: ScoreAnswer = { type: 'score', score };
    if (legendSrc) {
      const legend: Record<string, string> = {};
      for (const [k, v] of Object.entries(legendSrc)) {
        if (typeof v === 'string') putKey(legend, k, v);
      }
      if (Object.keys(legend).length) out.legend = legend;
    } else if (q && q.type === 'score' && q.criteria.length) {
      const legend: Record<string, string> = {};
      q.criteria.forEach((c, i) => putKey(legend, String(i), c));
      out.legend = legend;
    }
    if (nProbs > 0) out.probabilities = probs;
    if (typeof raw.confidence === 'number' && Number.isFinite(raw.confidence)) out.confidence = clamp01(raw.confidence);
    else if (nProbs > 0) out.confidence = simpsonConfidence(probs);
    else out.confidence = 0;
    return out;
  }

  return null;
}

export function normalizeAnswers(
  raw: unknown,
  requested: Record<string, DecisionQuestion> | DecisionQuestion[]
): Record<string, DecisionAnswer> | null {
  if (!isPlainObject(raw)) return null;
  const map: Record<string, DecisionQuestion | undefined> = {};
  if (Array.isArray(requested)) {
    for (const q of requested) {
      if (q && typeof q.id === 'string' && q.id) putKey(map, q.id, q);
    }
  } else if (isPlainObject(requested)) {
    for (const [id, q] of Object.entries(requested)) putKey(map, id, q as unknown as DecisionQuestion);
  } else {
    return null;
  }
  const ids = Object.keys(map);
  let src: Record<string, unknown> = raw;
  if (isPlainObject(raw.answers) && !ids.some((id) => hasOwn(raw, id))) src = raw.answers;
  const out: Record<string, DecisionAnswer> = {};
  for (const [id, q] of Object.entries(map)) {
    const ans = normalizeOneAnswer(src[id], q);
    if (!ans) return null;
    putKey(out, id, ans);
  }
  return out;
}

export function entropyOf(probs: Record<string, number>): number {
  if (!probs || typeof probs !== 'object') return 0;
  const vals: number[] = [];
  for (const v of Object.values(probs)) {
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) vals.push(v);
  }
  const n = vals.length;
  if (n <= 1) return 0;
  const total = vals.reduce((a, b) => a + b, 0);
  if (total <= 0) return 0;
  let h = 0;
  for (const v of vals) {
    if (v <= 0) continue;
    const p = v / total;
    h -= p * Math.log(p);
  }
  const norm = h / Math.log(n);
  if (!Number.isFinite(norm)) return 0;
  return norm < 0 ? 0 : norm > 1 ? 1 : norm;
}
