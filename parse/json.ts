// parse/json.ts
// single entry point for parsing LLM JSON output. regex extraction stays
// confined to this file; every consumer uses parseJsonSafe + a Zod schema,
// no inline JSON.parse.
import type { ZodType, ZodError } from 'zod';
import { stripCodeFences, stripThinkBlocks } from '../thinking/dataTypes.js';

// every fenced block plus every balanced {...}/[...] span, in reading order
function jsonCandidates(text: string): string[] {
  const clean = stripThinkBlocks(text);
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (s: string): void => {
    const t = s.trim();
    if (!t || seen.has(t)) return;
    seen.add(t);
    out.push(t);
  };
  const fence = /```(?:json)?\s*([\s\S]*?)```/gi;
  let m: RegExpExecArray | null;
  while ((m = fence.exec(clean)) !== null) {
    if (m[1]) add(m[1]);
  }
  for (let i = 0; i < clean.length && out.length < 500; i++) {
    const c = clean[i];
    if (c !== '{' && c !== '[') continue;
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let j = i; j < clean.length; j++) {
      const ch = clean[j];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === '{' || ch === '[') depth++;
      else if (ch === '}' || ch === ']') {
        depth--;
        if (depth === 0) { add(clean.slice(i, j + 1)); break; }
      }
    }
  }
  return out;
}

export function extractJsonCandidate(text: string): string | null {
  if (!text) return null;
  const cands = jsonCandidates(text);
  if (!cands.length) return null;
  let firstAny: string | null = null;
  for (const c of cands) {
    const p = parseCandidate(c);
    if (!p.ok) continue;
    // prefer an object payload when one exists; an array stays the fallback
    if (p.raw !== null && typeof p.raw === 'object' && !Array.isArray(p.raw)) return c;
    if (firstAny === null) firstAny = c;
  }
  return firstAny ?? cands[0]!;
}

export type ParseResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: ZodError | Error; raw: string };

// LLM LaTeX leaks into JSON strings: \mu, \sigma, \sqrt are invalid JSON
// escapes and JSON.parse throws "Bad escaped character" (run 18: the math
// critic quoted the report's formulas). a run of backslashes before a
// non-escape char must be EVEN (each pair = one literal backslash); odd
// runs get one more backslash. already-escaped runs (\\sigma) stay put.
function repairBadEscapes(s: string): string {
  return s.replace(/(\\+)(?![\\"\/bfnrtu]|u[0-9a-fA-F]{4})/g, (m) => m + (m.length % 2 ? '\\' : ''));
}

// {"issues": [a], b, c] — the model closed the array early and appended the
// remaining items as sibling objects, then closed with the array's bracket.
// fold the trailing objects back into the array. only matches strings that
// END with ] (valid JSON ends with }), so it can't corrupt valid output.
function repairEscapedArrayObjects(s: string): string | null {
  const m = s.match(/^(\{[\s\S]*?"([^"]+)":\s*\[)([\s\S]*?)(\])((?:,\s*\{[\s\S]*?\})*)\]$/);
  if (!m) return null;
  const [, head, , inner, , tail] = m;
  const folded = tail.replace(/^,\s*/, '');
  return `${head}${inner}${folded ? ',' + folded : ''}]}`;
}

function parseCandidate(candidate: string): { ok: true; raw: unknown } | { ok: false; error: Error } {
  try {
    return { ok: true, raw: JSON.parse(candidate) };
  } catch { /* try the repair chain */ }
  const repaired = repairBadEscapes(candidate);
  try {
    return { ok: true, raw: JSON.parse(repaired) };
  } catch { /* try the array fold */ }
  const repaired2 = repairEscapedArrayObjects(repaired) ?? repaired;
  try {
    return { ok: true, raw: JSON.parse(repaired2) };
  } catch { /* legacy fence strip */ }
  try {
    return { ok: true, raw: JSON.parse(stripCodeFences(candidate)) };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e : new Error('JSON.parse failed') };
  }
}

export function parseJsonSafe<T>(text: string, schema: ZodType<T>): ParseResult<T> {
  const src = text ?? '';
  const cands = jsonCandidates(src);
  if (!cands.length) {
    return {
      ok: false,
      error: new Error('no JSON candidate found in input'),
      raw: String(src)
    };
  }
  let fallbackErr: Error | null = null;
  let fallbackRaw = src;
  for (const candidate of cands) {
    const parsed = parseCandidate(candidate);
    if (!parsed.ok) {
      if (fallbackErr === null) { fallbackErr = parsed.error; fallbackRaw = candidate; }
      continue;
    }
    const result = schema.safeParse(parsed.raw);
    if (result.success) return { ok: true, data: result.data };
    if (fallbackErr === null) { fallbackErr = result.error; fallbackRaw = candidate; }
  }
  return {
    ok: false,
    error: fallbackErr ?? new Error('JSON.parse failed'),
    raw: fallbackRaw
  };
}

export function tryParseJsonSafe<T>(text: string, schema: ZodType<T>): T | null {
  const r = parseJsonSafe(text, schema);
  return r.ok ? r.data : null;
}
