const RESERVED = new Set(['__proto__', 'constructor', 'prototype']);

export function bucket(type: string | undefined): string {
  const k = String(type || 'string').toLowerCase();
  return RESERVED.has(k) ? 'string' : k;
}

interface Stats {
  attempts: number;
  wins: number;
  history: number[];
  brierSum?: number;
  brierCount?: number;
}

export interface Calibrator {
  record(type: string, passed: boolean, predictedProb?: number): Stats;
  rate(type: string): number;
  confidenceFor(type: string): number;
  calibratedProb(type: string, rawProb: number): number;
  brier(type?: string): number | null;
  summary(): Record<string, { attempts: number; wins: number; rate: number; confidence: number; brier: number | null }>;
  snapshot(): Record<string, Stats>;
}

function clamp01(n: number): number {
  if (!Number.isFinite(n)) return 0.5;
  return n < 0 ? 0 : (n > 1 ? 1 : n);
}

export function makeCalibrator(initial: Record<string, Partial<Stats>> = {}): Calibrator {
  const stats: Record<string, Stats> = Object.create(null);
  for (const [rawKey, v] of Object.entries(initial)) {
    const k = bucket(rawKey);
    stats[k] = {
      attempts: v?.attempts || 0,
      wins: v?.wins || 0,
      history: Array.isArray(v?.history) ? v.history.slice(-200) : [],
      brierSum: typeof v?.brierSum === 'number' && Number.isFinite(v.brierSum) ? v.brierSum : 0,
      brierCount: typeof v?.brierCount === 'number' && Number.isFinite(v.brierCount) ? v.brierCount : 0,
    };
  }
  return {
    record(type, passed, predictedProb) {
      const k = bucket(type);
      const s = stats[k] || (stats[k] = { attempts: 0, wins: 0, history: [], brierSum: 0, brierCount: 0 });
      s.attempts++;
      if (passed) s.wins++;
      s.history.push(passed ? 1 : 0);
      if (s.history.length > 200) s.history.shift();
      if (typeof predictedProb === 'number' && Number.isFinite(predictedProb)) {
        const d = clamp01(predictedProb) - (passed ? 1 : 0);
        s.brierSum = (s.brierSum || 0) + d * d;
        s.brierCount = (s.brierCount || 0) + 1;
      }
      return s;
    },
    rate(type) {
      const s = stats[bucket(type)];
      return !s || !s.attempts ? 0.5 : s.wins / s.attempts;
    },
    confidenceFor(type) {
      const r = this.rate(type);
      const n = stats[bucket(type)]?.attempts || 0;
      const weight = Math.min(1, n / 10);
      return weight * r + (1 - weight) * 0.5;
    },
    calibratedProb(type, rawProb) {
      const p = clamp01(rawProb);
      const s = stats[bucket(type)];
      if (!s || s.attempts < 5) return p;
      const reliability = this.confidenceFor(type);
      const weight = Math.min(0.6, s.attempts / 30);
      return clamp01((1 - weight) * p + weight * reliability);
    },
    brier(type) {
      if (type !== undefined) {
        const s = stats[bucket(type)];
        return s && (s.brierCount || 0) > 0 ? (s.brierSum || 0) / (s.brierCount || 1) : null;
      }
      let sum = 0;
      let n = 0;
      for (const s of Object.values(stats)) {
        sum += s.brierSum || 0;
        n += s.brierCount || 0;
      }
      return n > 0 ? sum / n : null;
    },
    summary() {
      const out: Record<string, { attempts: number; wins: number; rate: number; confidence: number; brier: number | null }> = {};
      for (const [k, v] of Object.entries(stats)) {
        out[k] = {
          attempts: v.attempts,
          wins: v.wins,
          rate: v.attempts ? v.wins / v.attempts : 0,
          confidence: this.confidenceFor(k),
          brier: (v.brierCount || 0) > 0 ? (v.brierSum || 0) / (v.brierCount || 1) : null,
        };
      }
      return out;
    },
    snapshot() {
      const out: Record<string, Stats> = {};
      for (const [k, v] of Object.entries(stats)) {
        out[k] = {
          attempts: v.attempts,
          wins: v.wins,
          history: v.history.slice(),
          brierSum: v.brierSum || 0,
          brierCount: v.brierCount || 0,
        };
      }
      return out;
    },
  };
}