// scripts/benchmarks/grading.js
// one extract/norm/eq implementation for run.js, gradeCheck.js and regrade.js —
// the copies these scripts used to carry drifted apart and flipped grades.
// arithmetic goes through the shared safe evaluator (no Function/eval).
import { numEval } from '../../dist/thinking/safeMath.js';

export { numEval };

// looks for: answer("..."), **Verified Answer: ...**, [[...]], or falls back to v1.
export function extractAnswerV2(text) {
  if (!text) return '';
  const t = String(text);

  const m = t.match(/answer\("([^"]*(?:\\"[^"]*)*)"\)/i);
  if (m) return m[1].trim();
  const m2 = t.match(/answer\('([^']*(?:\\'[^']*)*)'\)/i);
  if (m2) return m2[1].trim();

  const verified = t.match(/\*\*Verified Answer:\s*([^\n*]+)\*\*/i);
  if (verified) return verified[1].trim();

  const bracket = t.match(/\[\[([^\]]+)\]\]/);
  if (bracket) return bracket[1].trim();

  return extractAnswerV1(t);
}

export function extractAnswerV1(text) {
  if (!text) return '';
  const t = String(text);
  const box = t.match(/\\boxed\{([^{}]*(?:\{[^{}]*\}[^{}]*)*)\}/);
  if (box) return box[1].trim();
  // capture to end of line, not first period — "ANSWER: 14311.08803394334"
  // must keep its decimals
  const tail = t.match(/(?:final\s*answer|answer\s*(?:is|:))\s*[:=]?\s*([^\n]+)/i);
  if (tail) {
    const cap = tail[1].trim();
    const unwrap = cap.match(/^\[([^\]]+)\]$/);
    if (unwrap) return unwrap[1].trim();
    // "final answer is m + n = 25 + 8 = 33" — the value is the LAST number
    const chain = cap.match(/(?:=|\b)\s*(-?\d+(?:\.\d+)?(?:\/\d+)?)\s*$/);
    if (chain) return chain[1];
    return cap;
  }
  const nums = t.match(/-?\d+(?:\.\d+)?(?:\/\d+)?/g);
  if (nums && nums.length) return nums[nums.length - 1];
  return t.trim();
}

export function extractAnswer(text) {
  return extractAnswerV2(text);
}

export function norm(s) {
  if (s === null || s === undefined) return '';
  let t = String(s).trim();
  // strip "and" as a list separator FIRST ("3 and 4" -> "3 4")
  t = t.replace(/\band\b/gi, '');
  t = t.replace(/[$,\s\\[\]{}]/g, '').replace(/^0+(?=\d)/, '');
  return t.toLowerCase();
}

export function isPlainNum(s) {
  return /^-?\d+(?:\.\d+)?(?:\/\d+)?$/.test(s);
}

function fracParts(s) {
  const m = /^(-?\d+(?:\.\d+)?)\/(\d+(?:\.\d+)?)$/.exec(s);
  if (!m) return null;
  const num = Number(m[1]);
  const den = Number(m[2]);
  if (!Number.isFinite(num) || !Number.isFinite(den) || den === 0) return null;
  return { num, den };
}

function safeNumEval(s) {
  try {
    const v = numEval(s);
    return typeof v === 'number' && Number.isFinite(v) ? v : NaN;
  } catch {
    return NaN;
  }
}

export function eq(a, b) {
  const na = norm(a);
  const nb = norm(b);
  if (!na || !nb) return false;
  if (na === nb) return true;

  // fractions compare by value — parseFloat('1/2') === 1 made '1/2' equal '1/3'
  const fa = fracParts(na);
  const fb = fracParts(nb);
  if (fa && fb) return Math.abs(fa.num / fa.den - fb.num / fb.den) < 1e-6;
  if (fa && isPlainNum(nb) && !nb.includes('/')) return Math.abs(fa.num / fa.den - parseFloat(nb)) < 1e-6;
  if (fb && isPlainNum(na) && !na.includes('/')) return Math.abs(fb.num / fb.den - parseFloat(na)) < 1e-6;

  if (isPlainNum(na) && isPlainNum(nb) && !na.includes('/') && !nb.includes('/')) {
    const x = parseFloat(na);
    const y = parseFloat(nb);
    // absolute 1e-6 for exact decimals; relative 1e-4 credits rounded proxies
    if (Math.abs(x - y) < 1e-6 || Math.abs(x - y) / Math.max(Math.abs(x), Math.abs(y), 1) < 1e-4) return true;
  }

  const va = safeNumEval(na);
  const vb = safeNumEval(nb);
  if (!isNaN(va) && !isNaN(vb) && Math.abs(va - vb) < 1e-6) return true;
  return false;
}

// grade one raw model response against a gold key
export function gradeResponse(rawText, gold) {
  const answer = extractAnswerV2(rawText);
  return { answer, ok: Boolean(gold) && eq(answer, gold) };
}

// re-grade one run.js csv row. plain_answer was stored already-extracted by the
// runner; dt_answer is the raw dt output (re-extract with the current parser).
export function regradeRow(cells) {
  const gold = cells[2];
  const plainAnswer = cells[3];
  const dtAnswer = cells[5];
  const dtExtracted = extractAnswerV2(dtAnswer);
  return {
    gold,
    plainOk: Boolean(gold) && eq(plainAnswer, gold),
    dtOk: Boolean(gold) && eq(dtExtracted, gold),
    dtExtracted,
  };
}
