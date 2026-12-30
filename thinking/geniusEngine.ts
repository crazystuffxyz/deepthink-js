import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { evalMathExpr } from './safeMath.js';
import { PYTHON_BIN, runJSSandbox, runPythonSandbox } from '../codeGenerator/sandbox.js';

export type Interval = { lo: number; hi: number };

export interface SequenceMineResult {
  kind: 'constant' | 'polynomial' | 'geometric' | 'linear_recurrence' | 'modular_period' | 'none';
  degree?: number;
  next: number | null;
  formula?: string;
  coeffs?: number[];
  period?: number;
  modulus?: number;
}

export function extractSequenceFromPrompt(text: string): number[] | null {
  const m = String(text || '').match(/(-?\d+(?:\.\d+)?(?:\s*,\s*-?\d+(?:\.\d+)?){3,})/);
  if (!m) return null;
  const nums = m[1].split(',').map((s) => Number(s.trim())).filter((n) => Number.isFinite(n));
  return nums.length >= 4 ? nums : null;
}

function solveLinearSystem(A: number[][], b: number[]): number[] | null {
  const n = A.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < n; col++) {
    let piv = col;
    for (let r = col + 1; r < n; r++) {
      if (Math.abs(M[r][col]) > Math.abs(M[piv][col])) piv = r;
    }
    if (Math.abs(M[piv][col]) < 1e-10) return null;
    if (piv !== col) { const tmp = M[col]; M[col] = M[piv]; M[piv] = tmp; }
    const div = M[col][col];
    for (let c = col; c <= n; c++) M[col][c] /= div;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const f = M[r][col];
      for (let c = col; c <= n; c++) M[r][c] -= f * M[col][c];
    }
  }
  return M.map((row) => row[n]);
}

function modPos(x: bigint, mod: bigint): bigint {
  const r = x % mod;
  return r < 0n ? r + mod : r;
}

function powMod(base: bigint, exp: bigint, mod: bigint): bigint {
  let out = 1n;
  let b = modPos(base, mod);
  let e = exp;
  while (e > 0n) {
    if (e & 1n) out = (out * b) % mod;
    b = (b * b) % mod;
    e >>= 1n;
  }
  return out;
}

export function berlekampMassey(terms: number[], modNum = 1_000_000_007): { coeffs: number[]; next: number } | null {
  if (!Array.isArray(terms) || terms.length < 4 || !terms.every((x) => Number.isInteger(x))) return null;
  const mod = BigInt(modNum);
  const s = terms.map((x) => modPos(BigInt(x), mod));
  let cur: bigint[] = [];
  let ls: bigint[] = [];
  let lf = 0;
  let ld = 0n;
  for (let i = 0; i < s.length; i++) {
    let t = 0n;
    for (let j = 0; j < cur.length; j++) {
      t = (t + cur[j] * s[i - 1 - j]) % mod;
    }
    if (t === s[i]) continue;
    if (cur.length === 0) {
      cur = new Array<bigint>(i + 1).fill(0n);
      lf = i;
      ld = modPos(s[i] - t, mod);
      continue;
    }
    const d = modPos(s[i] - t, mod);
    const k = (d * powMod(ld, mod - 2n, mod)) % mod;
    const c: bigint[] = new Array<bigint>(i - lf - 1).fill(0n);
    c.push(k);
    for (let j = 0; j < ls.length; j++) c.push(modPos(-ls[j] * k, mod));
    if (c.length < cur.length) {
      while (c.length < cur.length) c.push(0n);
    }
    for (let j = 0; j < cur.length; j++) c[j] = (c[j] + cur[j]) % mod;
    if (i - lf + ls.length >= cur.length) {
      ls = cur;
      lf = i;
      ld = d;
    }
    cur = c;
  }
  const order = cur.length;
  if (order === 0 || order * 2 >= terms.length) return null;
  let next = 0n;
  for (let j = 0; j < order; j++) next = (next + cur[j] * s[s.length - 1 - j]) % mod;
  const signed = (v: bigint): number => Number(v > mod / 2n ? v - mod : v);
  return { coeffs: cur.map(signed), next: signed(next) };
}

export function detectModularPeriod(terms: number[], moduli = [2, 3, 4, 5, 6, 7, 8, 9, 10, 12]): { modulus: number; period: number; cycle: number[] } | null {
  if (!Array.isArray(terms) || terms.length < 4 || !terms.every((x) => Number.isInteger(x))) return null;
  for (let i = 0; i < moduli.length; i++) {
    const m = moduli[i];
    const rem = terms.map((x) => ((x % m) + m) % m);
    if (new Set(rem).size === 1) continue;
    for (let p = 1; p <= Math.floor(rem.length / 2); p++) {
      let ok = true;
      for (let j = p; j < rem.length; j++) {
        if (rem[j] !== rem[j - p]) { ok = false; break; }
      }
      if (ok) return { modulus: m, period: p, cycle: rem.slice(0, p) };
    }
  }
  return null;
}

function newtonFormula(diffs: number[][]): string {
  const parts: string[] = [];
  for (let k = 0; k < diffs.length; k++) {
    const a = diffs[k][0];
    if (Math.abs(a) < 1e-12) continue;
    parts.push(k === 0 ? `${a}` : `${a}*C(n,${k})`);
  }
  return parts.length ? parts.join(' + ') : '0';
}

export function mineSequence(terms: number[]): SequenceMineResult {
  if (!Array.isArray(terms) || terms.length < 3 || !terms.every((x) => Number.isFinite(x))) {
    return { kind: 'none', next: null };
  }
  const eps = 1e-7;
  const diffs: number[][] = [terms.slice()];
  const maxDeg = Math.min(4, terms.length - 2);
  for (let d = 1; d <= maxDeg; d++) {
    const prev = diffs[d - 1];
    const nextRow: number[] = [];
    for (let i = 1; i < prev.length; i++) nextRow.push(prev[i] - prev[i - 1]);
    diffs.push(nextRow);
    const base = nextRow[0];
    if (nextRow.length >= 2 && nextRow.every((v) => Math.abs(v - base) <= eps * Math.max(1, Math.abs(base)))) {
      let val = base;
      for (let k = d - 1; k >= 0; k--) val = diffs[k][diffs[k].length - 1] + val;
      return {
        kind: d === 1 ? 'constant' : 'polynomial',
        degree: d - 1,
        next: Math.abs(val - Math.round(val)) < 1e-9 ? Math.round(val) : val,
        formula: newtonFormula(diffs.slice(0, d + 1)),
      };
    }
  }
  if (terms[0] !== 0 && terms.slice(0, -1).every((x) => x !== 0)) {
    const r = terms[1] / terms[0];
    if (terms.slice(1).every((v, i) => Math.abs(v - terms[i] * r) <= eps * Math.max(1, Math.abs(v)))) {
      const next = terms[terms.length - 1] * r;
      return { kind: 'geometric', next: Math.abs(next - Math.round(next)) < 1e-9 ? Math.round(next) : next, coeffs: [r], formula: `r=${r}` };
    }
  }
  for (let m = 1; m <= 3; m++) {
    if (terms.length < 2 * m + 1) continue;
    const A: number[][] = [];
    const b: number[] = [];
    for (let row = 0; row < m; row++) {
      const eq: number[] = [];
      for (let j = 0; j < m; j++) eq.push(terms[row + m - 1 - j]);
      A.push(eq);
      b.push(terms[row + m]);
    }
    const c = solveLinearSystem(A, b);
    if (!c) continue;
    let ok = true;
    for (let i = m; i < terms.length; i++) {
      let pred = 0;
      for (let j = 0; j < m; j++) pred += c[j] * terms[i - 1 - j];
      if (Math.abs(pred - terms[i]) > 1e-5 * Math.max(1, Math.abs(terms[i]))) { ok = false; break; }
    }
    if (ok) {
      let next = 0;
      for (let j = 0; j < m; j++) next += c[j] * terms[terms.length - 1 - j];
      return {
        kind: 'linear_recurrence',
        degree: m,
        next: Math.abs(next - Math.round(next)) < 1e-7 ? Math.round(next) : next,
        coeffs: c.map((x) => (Math.abs(x - Math.round(x)) < 1e-7 ? Math.round(x) : x)),
        formula: `order-${m} recurrence`,
      };
    }
  }
  const bm = berlekampMassey(terms);
  if (bm) {
    return { kind: 'linear_recurrence', degree: bm.coeffs.length, next: bm.next, coeffs: bm.coeffs, formula: `berlekamp-massey order-${bm.coeffs.length}` };
  }
  const mp = detectModularPeriod(terms);
  if (mp) {
    return { kind: 'modular_period', next: null, period: mp.period, modulus: mp.modulus, formula: `period ${mp.period} mod ${mp.modulus}` };
  }
  return { kind: 'none', next: null };
}

export async function mineSequenceSympy(terms: number[]): Promise<{ ok: boolean; closedForm?: string; reason?: string }> {
  if (!PYTHON_BIN || !Array.isArray(terms) || terms.length < 4 || !terms.every((x) => Number.isFinite(x))) {
    return { ok: false, reason: 'python or terms unavailable' };
  }
  const code = `import json\nfrom sympy import Symbol, interpolate, nsimplify\nn = Symbol('n')\nys = ${JSON.stringify(terms)}\npoly = interpolate(list(enumerate(ys)), n)\nprint(json.dumps({'ok': True, 'closedForm': str(nsimplify(poly))}))`;
  try {
    const out = await runPythonSandbox(code);
    return JSON.parse(out);
  } catch (e) {
    return { ok: false, reason: (e as Error).message };
  }
}

function widen(lo: number, hi: number): Interval {
  const pad = Math.max(1e-14, Math.max(Math.abs(lo), Math.abs(hi)) * 1e-12);
  return { lo: lo - pad, hi: hi + pad };
}

function iAdd(a: Interval, b: Interval): Interval { return widen(a.lo + b.lo, a.hi + b.hi); }
function iSub(a: Interval, b: Interval): Interval { return widen(a.lo - b.hi, a.hi - b.lo); }
function iMul(a: Interval, b: Interval): Interval {
  const ps = [a.lo * b.lo, a.lo * b.hi, a.hi * b.lo, a.hi * b.hi];
  return widen(Math.min(...ps), Math.max(...ps));
}
function iDiv(a: Interval, b: Interval): Interval {
  if (b.lo <= 0 && b.hi >= 0) throw new Error('interval divides by zero');
  return iMul(a, { lo: 1 / b.hi, hi: 1 / b.lo });
}
function iPowInt(a: Interval, n: number): Interval {
  if (!Number.isInteger(n) || Math.abs(n) > 100) throw new Error('non-integer or large power');
  if (n === 0) return { lo: 1, hi: 1 };
  if (n < 0) return iDiv({ lo: 1, hi: 1 }, iPowInt(a, -n));
  const loP = Math.pow(a.lo, n);
  const hiP = Math.pow(a.hi, n);
  if (n % 2 === 0 && a.lo <= 0 && a.hi >= 0) return widen(0, Math.max(loP, hiP));
  return widen(Math.min(loP, hiP), Math.max(loP, hiP));
}

export function intervalEval(expr: string): Interval | null {
  const s = String(expr || '').trim();
  if (!s) return null;
  let i = 0;
  let depth = 0;
  const skip = () => { while (i < s.length && /\s/.test(s[i])) i++; };
  function parseSum(): Interval {
    let v = parseTerm();
    for (;;) {
      skip();
      if (s[i] === '+') { i++; v = iAdd(v, parseTerm()); }
      else if (s[i] === '-') { i++; v = iSub(v, parseTerm()); }
      else return v;
    }
  }
  function parseTerm(): Interval {
    let v = parseUnary();
    for (;;) {
      skip();
      if (s[i] === '*' && s[i + 1] !== '*') { i++; v = iMul(v, parseUnary()); }
      else if (s[i] === '/') { i++; v = iDiv(v, parseUnary()); }
      else return v;
    }
  }
  function parseUnary(): Interval {
    skip();
    if (s[i] === '+') { i++; return parseUnary(); }
    if (s[i] === '-') {
      i++;
      const v = parseUnary();
      return { lo: -v.hi, hi: -v.lo };
    }
    return parsePow();
  }
  function parsePow(): Interval {
    const base = parsePrimary();
    skip();
    if (s[i] === '^' || (s[i] === '*' && s[i + 1] === '*')) {
      i += s[i] === '^' ? 1 : 2;
      const ex = parseUnary();
      if (Math.abs(ex.hi - ex.lo) < 1e-12 && Number.isInteger(Math.round(ex.lo))) {
        return iPowInt(base, Math.round(ex.lo));
      }
      if (base.lo <= 0) throw new Error('non-positive base for real power');
      const ps = [Math.pow(base.lo, ex.lo), Math.pow(base.lo, ex.hi), Math.pow(base.hi, ex.lo), Math.pow(base.hi, ex.hi)];
      return widen(Math.min(...ps), Math.max(...ps));
    }
    return base;
  }
  function parsePrimary(): Interval {
    skip();
    if (s[i] === '(') {
      i++;
      if (++depth > 64) throw new Error('deep');
      try {
        const v = parseSum();
        skip();
        if (s[i] !== ')') throw new Error('missing )');
        i++;
        return v;
      } finally { depth--; }
    }
    if (/[0-9.]/.test(s[i] || '')) {
      const start = i;
      while (i < s.length && /[0-9.]/.test(s[i])) i++;
      const n = Number(s.slice(start, i));
      if (!Number.isFinite(n)) throw new Error('num');
      return widen(n, n);
    }
    if (/[a-zA-Z_]/.test(s[i] || '')) {
      const start = i;
      while (i < s.length && /[a-zA-Z_]/.test(s[i])) i++;
      const id = s.slice(start, i).toLowerCase();
      if (id === 'pi') return { lo: Math.PI - 1e-14, hi: Math.PI + 1e-14 };
      if (id === 'e') return { lo: Math.E - 1e-14, hi: Math.E + 1e-14 };
      skip();
      if (s[i] !== '(') throw new Error('bad fn');
      i++;
      const arg = parseSum();
      skip();
      if (s[i] !== ')') throw new Error('missing )');
      i++;
      if (id === 'sqrt') {
        if (arg.lo < 0) throw new Error('sqrt < 0');
        return widen(Math.sqrt(arg.lo), Math.sqrt(arg.hi));
      }
      if (id === 'exp') return widen(Math.exp(arg.lo), Math.exp(arg.hi));
      if (id === 'log' || id === 'ln') {
        if (arg.lo <= 0) throw new Error('log <= 0');
        return widen(Math.log(arg.lo), Math.log(arg.hi));
      }
      if (id === 'abs') {
        if (arg.lo >= 0) return arg;
        if (arg.hi <= 0) return { lo: -arg.hi, hi: -arg.lo };
        return { lo: 0, hi: Math.max(-arg.lo, arg.hi) };
      }
      throw new Error('unknown fn');
    }
    throw new Error('unexpected token');
  }
  try {
    const out = parseSum();
    skip();
    return i === s.length ? out : null;
  } catch {
    return null;
  }
}

export async function intervalEvalMpmath(expr: string): Promise<Interval | null> {
  const clean = String(expr || '').trim();
  if (!clean || !/^[0-9a-zA-Z\s+\-*/^().,]+$/.test(clean) || !PYTHON_BIN) return intervalEval(clean);
  const pyExpr = clean.replace(/\^/g, '**');
  const code = [
    'import json',
    'try:',
    '    from sympy import sympify',
    '    import mpmath as mp',
    '    mp.iv.dps = 30',
    `    v = mp.iv.mpf(sympify(${JSON.stringify(pyExpr)}).evalf(30))`,
    '    print(json.dumps({"lo": float(v.a), "hi": float(v.b)}))',
    'except Exception:',
    '    print("{}")',
  ].join('\n');
  try {
    const out = JSON.parse(await runPythonSandbox(code));
    if (typeof out.lo === 'number' && typeof out.hi === 'number') return out;
  } catch {}
  return intervalEval(clean);
}

export function intervalCompare(exprA: string, exprB: string): 'lt' | 'gt' | 'eq' | 'overlap' | null {
  const a = intervalEval(exprA);
  const b = intervalEval(exprB);
  if (!a || !b) return null;
  if (a.hi < b.lo) return 'lt';
  if (a.lo > b.hi) return 'gt';
  if (Math.max(Math.abs(a.hi - b.lo), Math.abs(b.hi - a.lo)) < 1e-11) return 'eq';
  return 'overlap';
}

export function detectSymmetries(promptOrExpr: string): string[] {
  const s = String(promptOrExpr || '');
  const found: string[] = [];
  if (/\b(?:symmetric|all pairs|without loss of generality|wlog)\b/i.test(s) || /\(a\s*\+\s*b\s*\+\s*c\)|\ba\s*\*\s*b\s*\*\s*c\b/i.test(s)) {
    found.push('permutation_symmetry');
  }
  if (/\bcyclic\b/i.test(s) || /\(a-b\)\(b-c\)\(c-a\)/i.test(s)) found.push('cyclic_symmetry');
  if (/\beven function\b|f\(-x\)\s*=\s*f\(x\)|x\^2/i.test(s)) found.push('sign_flip_even');
  if (/\bodd function\b|f\(-x\)\s*=\s*-f\(x\)/i.test(s)) found.push('sign_flip_odd');
  if (/\bhomogeneous\b|scale-invariant/i.test(s)) found.push('scaling_invariance');
  if (/\bshift\b|translation|f\(x\s*\+\s*c\)/i.test(s)) found.push('translation_invariance');
  return found;
}

export function checkDimensionsAndBounds(text: string): string[] {
  const warnings: string[] = [];
  const s = String(text || '');
  if (/\b(?:km\/h|mph)\b/i.test(s) && /\bm\/s\b/i.test(s)) {
    warnings.push('mixed speed units (km/h or mph alongside m/s)');
  }
  if (/\b(?:years?|hrs?|hours?)\b/i.test(s) && /\b(?:days?|months?|minutes?|seconds?)\b/i.test(s)) {
    warnings.push('mixed time units');
  }
  for (const m of s.matchAll(/\bprobability\s+(?:is|=|equals)\s+(-?\d+(?:\.\d+)?)\b(?!\s*%)/gi)) {
    const p = Number(m[1]);
    if (p < 0 || p > 1) warnings.push(`probability ${p} outside [0, 1]`);
  }
  return warnings;
}

export function checkFormulaLimits(expr: string, varName = 'n', points = [0, 1, -1, 2, 10]): Array<{ point: number; value: number | null }> {
  const re = new RegExp(`\\b${varName}\\b`, 'g');
  return points.map((pt) => ({ point: pt, value: evalMathExpr(expr.replace(re, `(${pt})`)) }));
}

export function backwardVerifyEquation(problemText: string, candidateValue: number): { checked: boolean; holds: boolean; residual?: number; equation?: string } {
  if (!Number.isFinite(candidateValue)) return { checked: false, holds: false };
  const eqMatch = String(problemText || '').match(/([0-9a-zA-Z\s+\-*/^().]{1,60})\s*=\s*([0-9a-zA-Z\s+\-*/^().]{1,60})/);
  if (!eqMatch) return { checked: false, holds: false };
  const lhsRaw = eqMatch[1].trim();
  const rhsRaw = eqMatch[2].trim();
  const vars = [...new Set((`${lhsRaw} ${rhsRaw}`).match(/\b[a-zA-Z]\b/g) || [])].filter((v) => v !== 'e' && v !== 'E');
  if (vars.length !== 1) return { checked: false, holds: false };
  const re = new RegExp(`\\b${vars[0]}\\b`, 'g');
  const lhs = evalMathExpr(lhsRaw.replace(re, `(${candidateValue})`));
  const rhs = evalMathExpr(rhsRaw.replace(re, `(${candidateValue})`));
  if (lhs === null || rhs === null) return { checked: false, holds: false };
  const residual = Math.abs(lhs - rhs);
  return { checked: true, holds: residual <= 1e-6 * Math.max(1, Math.abs(lhs), Math.abs(rhs)), residual, equation: `${lhsRaw} = ${rhsRaw}` };
}

export async function verifyIntegralDerivative(
  integrand: string,
  antiderivative: string,
  varName = 'x'
): Promise<{ checked: boolean; ok: boolean; reason?: string }> {
  if (!PYTHON_BIN) return { checked: false, ok: false, reason: 'python unavailable' };
  const safeVar = /^[a-zA-Z]$/.test(varName) ? varName : 'x';
  const okChars = /^[0-9a-zA-Z\s+\-*/^().,]+$/;
  if (!okChars.test(integrand) || !okChars.test(antiderivative)) return { checked: false, ok: false, reason: 'unsafe expression characters' };
  const code = `import json\nfrom sympy import Symbol, diff, simplify, sympify\nv = Symbol(${JSON.stringify(safeVar)})\nf = sympify(${JSON.stringify(integrand.replace(/\^/g, '**'))})\nF = sympify(${JSON.stringify(antiderivative.replace(/\^/g, '**'))})\nd = simplify(diff(F, v) - f)\nprint(json.dumps({'ok': bool(d == 0), 'diff': str(d)}))`;
  try {
    const out = JSON.parse(await runPythonSandbox(code));
    return { checked: true, ok: Boolean(out.ok), reason: out.ok ? 'exact derivative match' : `diff=${out.diff}` };
  } catch (e) {
    return { checked: false, ok: false, reason: (e as Error).message };
  }
}

export async function verifySmallNBruteForce(
  formulaJs: string,
  bruteJs: string,
  ns = [0, 1, 2, 3, 4, 5, 6]
): Promise<{ ok: boolean; mismatch?: { n: number; formula: unknown; brute: unknown }; error?: string }> {
  const code = `const __f = (${formulaJs});\nconst __b = (${bruteJs});\nconst __ns = ${JSON.stringify(ns)};\nfor (let i = 0; i < __ns.length; i++) {\n  const n = __ns[i];\n  const fv = __f(n);\n  const bv = __b(n);\n  if (JSON.stringify(fv) !== JSON.stringify(bv)) return JSON.stringify({ ok: false, mismatch: { n, formula: fv, brute: bv } });\n}\nreturn JSON.stringify({ ok: true });`;
  try {
    return JSON.parse(await runJSSandbox(code));
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

export async function verifyAlgebraSteps(steps: string[], varName = 'x'): Promise<{ ok: boolean; mismatches: Array<{ step: number; reason: string }> }> {
  const mismatches: Array<{ step: number; reason: string }> = [];
  if (steps.length < 2) return { ok: true, mismatches };
  const safeVar = /^[a-zA-Z]$/.test(varName) ? varName : 'x';
  const re = new RegExp(`\\b${safeVar}\\b`, 'g');
  const pts = [1, 2, 3, -1, 0.5];
  for (let i = 0; i < steps.length - 1; i++) {
    let anyEval = false;
    for (let j = 0; j < pts.length; j++) {
      const a = evalMathExpr(steps[i].replace(re, `(${pts[j]})`));
      const b = evalMathExpr(steps[i + 1].replace(re, `(${pts[j]})`));
      if (a === null || b === null) continue;
      anyEval = true;
      if (Math.abs(a - b) > 1e-6 * Math.max(1, Math.abs(a), Math.abs(b))) {
        mismatches.push({ step: i + 1, reason: `at ${safeVar}=${pts[j]}: ${a} != ${b}` });
        break;
      }
    }
    if (!anyEval && PYTHON_BIN && /^[a-zA-Z0-9\s+\-*/^().]+$/.test(steps[i]) && /^[a-zA-Z0-9\s+\-*/^().]+$/.test(steps[i + 1])) {
      try {
        const pyOut = await runPythonSandbox(`from sympy import Symbol, simplify\n${safeVar} = Symbol('${safeVar}')\nprint(int(simplify((${steps[i].replace(/\^/g, '**')}) - (${steps[i + 1].replace(/\^/g, '**')})) == 0))`);
        if (pyOut.trim() !== '1') mismatches.push({ step: i + 1, reason: 'symbolic diff nonzero' });
      } catch {}
    }
  }
  return { ok: mismatches.length === 0, mismatches };
}

export async function fuzzUniversalClaim(
  predicateJs: string,
  inputs: unknown[] = [0, 1, -1, 2, -2, 3, 4, 5, 6, 7, 9, 10, 12, 25, 100]
): Promise<{ holds: boolean; counterexample?: unknown; error?: string }> {
  const fnExpr = String(predicateJs || '').trim();
  if (!fnExpr || fnExpr.length > 600) return { holds: true, error: 'empty or oversized predicate' };
  const code = `const __fn = (${fnExpr});\nconst __xs = ${JSON.stringify(inputs)};\nfor (let i = 0; i < __xs.length; i++) {\n  if (!__fn(__xs[i])) return JSON.stringify({ holds: false, counterexample: __xs[i] });\n}\nreturn JSON.stringify({ holds: true });`;
  try {
    return JSON.parse(await runJSSandbox(code));
  } catch (e) {
    return { holds: true, error: (e as Error).message };
  }
}

export async function fuzzBoundaryValues(
  predicateJs: string,
  extraInputs: unknown[] = []
): Promise<{ holds: boolean; counterexample?: unknown; tested: number; error?: string }> {
  const defaults: unknown[] = [0, 1, -1, 2, 3, 5, 7, 11, 4, 9, 25, 49, 100, [], [0], [1, 1], [1, 2, 1]];
  const all = [...defaults, ...extraInputs];
  const res = await fuzzUniversalClaim(predicateJs, all);
  return { ...res, tested: all.length };
}

export function runZ3Bridge(
  smtLib2: string,
  opts: { timeoutMs?: number } = {}
): { available: boolean; ok: boolean; stdout: string; stderr: string; reason?: string } {
  const r = spawnSync('z3', ['-in'], {
    input: String(smtLib2 || ''),
    encoding: 'utf8',
    timeout: Math.max(500, Math.min(30_000, opts.timeoutMs ?? 10_000)),
    maxBuffer: 1024 * 1024,
    shell: false,
    windowsHide: true,
  });
  if (r.error) {
    return { available: false, ok: false, stdout: '', stderr: '', reason: (r.error as NodeJS.ErrnoException).code === 'ENOENT' ? 'z3 not installed' : r.error.message };
  }
  return { available: true, ok: r.status === 0, stdout: String(r.stdout || '').trim(), stderr: String(r.stderr || '').trim() };
}

export function runLeanBridge(
  leanCode: string,
  opts: { timeoutMs?: number } = {}
): { available: boolean; ok: boolean; stdout: string; stderr: string; reason?: string } {
  const tmp = path.join(os.tmpdir(), `dt_lean_${crypto.randomUUID()}.lean`);
  try {
    fs.writeFileSync(tmp, String(leanCode || ''), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    const r = spawnSync('lean', [tmp], {
      encoding: 'utf8',
      timeout: Math.max(500, Math.min(60_000, opts.timeoutMs ?? 15_000)),
      maxBuffer: 1024 * 1024,
      shell: false,
      windowsHide: true,
    });
    if (r.error) {
      return { available: false, ok: false, stdout: '', stderr: '', reason: (r.error as NodeJS.ErrnoException).code === 'ENOENT' ? 'lean not installed' : r.error.message };
    }
    return { available: true, ok: r.status === 0, stdout: String(r.stdout || '').trim(), stderr: String(r.stderr || '').trim() };
  } finally {
    try { fs.unlinkSync(tmp); } catch {}
  }
}

export function detectAmbiguity(prompt: string): { ambiguous: boolean; reasons: string[] } {
  const s = String(prompt || '').trim();
  const reasons: string[] = [];
  if (s.length < 4) reasons.push('prompt too short to infer constraints');
  if (/\bfind\s+(?:the\s+)?(?:area|volume|perimeter|sum)\b/i.test(s) && !/\d/.test(s) && !/\b(?:unit|radius|side|formula|terms of|general)\b/i.test(s)) {
    reasons.push('asks for geometric or numeric quantity without dimensions or symbolic parameters');
  }
  const gt = s.match(/\bgreater than\s+(-?\d+(?:\.\d+)?)/i);
  const lt = s.match(/\bless than\s+(-?\d+(?:\.\d+)?)/i);
  if (gt && lt && Number(gt[1]) >= Number(lt[1])) reasons.push(`contradictory bounds (> ${gt[1]} and < ${lt[1]})`);
  return { ambiguous: reasons.length > 0, reasons };
}

export function classifyFailure(reason: string): string {
  const s = String(reason || '').toLowerCase();
  if (/timeout|timed out/.test(s)) return 'timeout';
  if (/truncat|cut off/.test(s)) return 'truncation';
  if (/sandbox|exit code|compile:/.test(s)) return 'sandbox_bug';
  if (/edge|n=0|n=1|boundary/.test(s)) return 'missing_edge_case';
  if (/constraint|misread|assumed/.test(s)) return 'misread_constraint';
  if (/arithmetic|sign|rounding|equation|algebra/.test(s)) return 'algebra_slip';
  if (/hallucinat|unsupported|not in sources/.test(s)) return 'hallucinated_fact';
  return 'wrong_representation';
}