// thinking/confidenceDynamics.ts
export interface TokenLogprob {
  token: string;
  logprob: number;
  top_logprobs?: Array<{ token: string; logprob: number }>;
}

export interface ConfidenceMetrics {
  signalSource: 'logprobs' | 'decision_model' | 'heuristic';
  tokenCount: number;
  meanConf: number;
  lowestGroupConf: number;
  tailConf: number;
  consilience: number;
  groupSize: number;
  earlyAbort: boolean;
  abortAt: number | null;
}

export interface TrajectoryOptions {
  groupSize?: number;
  tailFraction?: number;
  warmup?: number;
  window?: number;
  abortThreshold?: number;
  difficulty?: number;
}

function clamp01(x: number): number {
  if (Number.isNaN(x)) return 0;
  return Math.min(1, Math.max(0, x));
}

function intOpt(v: number | undefined, fallback: number, min: number): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return fallback;
  return Math.max(min, Math.floor(v));
}

function finiteOrNull(v: number | null | undefined): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

export function perTokenConfidence(t: TokenLogprob): number {
  const top = t?.top_logprobs;
  const k = top && top.length ? top.length : 1;
  let sum = 0;
  if (top && top.length) {
    for (const entry of top) {
      const lp = entry?.logprob;
      if (!Number.isFinite(lp)) return 0;
      sum += lp;
    }
  } else {
    const lp = t?.logprob;
    if (!Number.isFinite(lp)) return 0;
    sum = lp;
  }
  const conf = -sum / k;
  return conf > 0 ? conf : 0;
}

// 0.5 + 0.5 * sign(rise) * |rise| / (|rise| + 0.25), so rising lands above 0.5
const RISE_SCALE = 0.25;
const FLAT_RISE = 0.02;

export function consilienceScore(confs: number[], opts: { difficulty?: number } = {}): number {
  const list = Array.isArray(confs) ? confs : [];
  const n = list.length;
  if (n === 0) return 0;
  const c = list.map((x) => (Number.isFinite(x) && x > 0 ? x : 0));
  const earlyN = Math.max(1, Math.floor(n / 2));
  const tailN = Math.min(n, Math.max(1, Math.ceil(n * 0.2)));
  let earlySum = 0;
  for (let i = 0; i < earlyN; i++) earlySum += c[i];
  let tailSum = 0;
  for (let i = n - tailN; i < n; i++) tailSum += c[i];
  const early = earlySum / earlyN;
  const tail = tailSum / tailN;
  const rise = tail - early;
  const mag = Math.abs(rise);
  let score = 0.5 + Math.sign(rise) * 0.5 * (mag / (mag + RISE_SCALE));
  const difficulty = typeof opts.difficulty === 'number' && Number.isFinite(opts.difficulty) ? opts.difficulty : 0;
  // flat-high means no exploration: -0.1, plus -0.15 when difficulty >= 2
  if (mag < FLAT_RISE && early >= 0.9 * tail) {
    score -= 0.1;
    if (difficulty >= 2) score -= 0.15;
  }
  return clamp01(score);
}

export function shouldAbortEarly(
  confs: number[],
  opts: { warmup?: number; window?: number; threshold?: number } = {}
): { abort: boolean; at: number | null } {
  const list = Array.isArray(confs) ? confs : [];
  const warmup = intOpt(opts.warmup, 64, 0);
  const window = intOpt(opts.window, 32, 1);
  const threshold = typeof opts.threshold === 'number' && Number.isFinite(opts.threshold) ? opts.threshold : 0.05;
  const n = list.length;
  if (n <= warmup) return { abort: false, at: null };
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const cur = Number.isFinite(list[i]) ? list[i] : 0;
    sum += cur;
    if (i >= window) {
      const old = Number.isFinite(list[i - window]) ? list[i - window] : 0;
      sum -= old;
    }
    if (i >= warmup) {
      const w = Math.min(window, i + 1);
      if (sum / w < threshold) return { abort: true, at: i };
    }
  }
  return { abort: false, at: null };
}

export function analyzeTrajectory(logprobs: TokenLogprob[], opts: TrajectoryOptions = {}): ConfidenceMetrics {
  const list = Array.isArray(logprobs) ? logprobs : [];
  const n = list.length;
  const defaultGroup = Math.max(1, Math.min(1024, Math.floor(n / 8) || 1));
  const gOpt = opts.groupSize;
  const groupSize = typeof gOpt === 'number' && Number.isFinite(gOpt) && gOpt >= 1 ? Math.floor(gOpt) : defaultGroup;
  if (n === 0) {
    return {
      signalSource: 'logprobs',
      tokenCount: 0,
      meanConf: 0,
      lowestGroupConf: 0,
      tailConf: 0,
      consilience: 0,
      groupSize,
      earlyAbort: false,
      abortAt: null
    };
  }
  const confs = new Array<number>(n);
  for (let i = 0; i < n; i++) confs[i] = perTokenConfidence(list[i]);
  // prefix sums keep the sliding-window minimum linear
  const prefix = new Array<number>(n + 1);
  prefix[0] = 0;
  for (let i = 0; i < n; i++) prefix[i + 1] = prefix[i] + confs[i];
  const meanConf = prefix[n] / n;
  let lowestGroupConf: number;
  if (n <= groupSize) {
    lowestGroupConf = meanConf;
  } else {
    lowestGroupConf = Infinity;
    for (let i = 0; i + groupSize <= n; i++) {
      const m = (prefix[i + groupSize] - prefix[i]) / groupSize;
      if (m < lowestGroupConf) lowestGroupConf = m;
    }
  }
  const tf = typeof opts.tailFraction === 'number' && Number.isFinite(opts.tailFraction) ? opts.tailFraction : 0.2;
  const tailN = Math.min(n, Math.max(1, Math.ceil(n * tf)));
  const tailConf = (prefix[n] - prefix[n - tailN]) / tailN;
  const consilience = consilienceScore(confs, { difficulty: opts.difficulty });
  const abort = shouldAbortEarly(confs, { warmup: opts.warmup, window: opts.window, threshold: opts.abortThreshold });
  return {
    signalSource: 'logprobs',
    tokenCount: n,
    meanConf,
    lowestGroupConf,
    tailConf,
    consilience,
    groupSize,
    earlyAbort: abort.abort,
    abortAt: abort.at
  };
}

export function makeEarlyAbort(opts: TrajectoryOptions = {}): {
  push(t: TokenLogprob): { abort: boolean; at: number | null };
  abortedAt(): number | null;
  reset(): void;
} {
  const warmup = intOpt(opts.warmup, 64, 0);
  const window = intOpt(opts.window, 32, 1);
  const threshold = typeof opts.abortThreshold === 'number' && Number.isFinite(opts.abortThreshold) ? opts.abortThreshold : 0.05;
  const ring = new Array<number>(window).fill(0);
  let count = 0;
  let sum = 0;
  let abortAt: number | null = null;
  return {
    push(t) {
      if (abortAt !== null) return { abort: true, at: abortAt };
      const cur = perTokenConfidence(t);
      const i = count;
      const slot = i % window;
      const old = i >= window ? ring[slot] : 0;
      // same add-then-subtract order as shouldAbortEarly so rounding matches
      sum += cur;
      if (i >= window) sum -= old;
      ring[slot] = cur;
      count++;
      if (i >= warmup) {
        const w = Math.min(window, count);
        if (sum / w < threshold) {
          abortAt = i;
          return { abort: true, at: i };
        }
      }
      return { abort: false, at: null };
    },
    abortedAt() {
      return abortAt;
    },
    reset() {
      ring.fill(0);
      count = 0;
      sum = 0;
      abortAt = null;
    }
  };
}

export function combineFallbackSignals(signals: {
  soundness?: number | null;
  verbalConfidence?: number | null;
  structural?: { hasExploration?: boolean; tokenCount?: number } | null;
}): { score: number; signalSource: 'decision_model' | 'heuristic' } {
  const sig = signals || {};
  const sound = finiteOrNull(sig.soundness);
  const verbal = finiteOrNull(sig.verbalConfidence);
  if (sound !== null) {
    return { score: clamp01(0.75 * sound + 0.25 * (verbal ?? 0.5)), signalSource: 'decision_model' };
  }
  const bonus = sig.structural?.hasExploration ? 0.05 : 0;
  return { score: clamp01((verbal ?? 0.5) + bonus), signalSource: 'heuristic' };
}
