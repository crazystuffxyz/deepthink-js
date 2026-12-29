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
  // one pass with a stack of open positions; the sort keeps the old
  // opener-order candidate sequence without rescanning from each open
  const MAX_SPANS = 500;
  const MAX_OUTER = 20;
  const spans: Array<{ start: number; end: number }> = [];
  const stack: number[] = [];
  const shadow: number[] = [];
  let extraOuter = 0;
  let prevSig = '';
  let inStr = false;
  let esc = false;
  const nextSig = (from: number): string => {
    for (let j = from; j < clean.length; j++) {
      const c = clean[j];
      if (c !== ' ' && c !== '\t' && c !== '\n' && c !== '\r') return c;
    }
    return '';
  };
  for (let i = 0; i < clean.length; i++) {
    const c = clean[i];
    if (inStr) {
      // raw newlines are illegal in JSON strings, so a quote never crosses a line
      if (c === '\n' || c === '\r') {
        inStr = false;
        esc = false;
        shadow.length = 0;
        prevSig = '';
      } else if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '{' || c === '[') shadow.push(i);
      else if (c === '}' || c === ']') shadow.pop();
      else if (c === '"') {
        inStr = false;
        const nxt = nextSig(i + 1);
        // a quote followed by junk is an unescaped inner quote, not a string end
        if (nxt !== '' && nxt !== ',' && nxt !== '}' && nxt !== ']' && nxt !== ':') {
          for (const pos of shadow) stack.push(pos);
        }
        shadow.length = 0;
        prevSig = c;
      }
      continue;
    }
    if (c === '{' || c === '[') {
      stack.push(i);
      prevSig = c;
      continue;
    }
    if (c === '}' || c === ']') {
      const start = stack.pop();
      // a stray closer still closes the newest opener, like the old depth scan
      if (start !== undefined) {
        if (spans.length < MAX_SPANS) {
          spans.push({ start, end: i + 1 });
        } else if (stack.length === 0) {
          // past the cap only an outer span can still be the payload
          spans.push({ start, end: i + 1 });
          if (++extraOuter >= MAX_OUTER) break;
        }
      }
      prevSig = c;
      continue;
    }
    if (c === '"') {
      // only JSON-shaped quotes open a string; stray prose quotes stay text
      if (stack.length && (prevSig === '{' || prevSig === '[' || prevSig === ',' || prevSig === ':')) inStr = true;
      prevSig = c;
      continue;
    }
    if (c !== ' ' && c !== '\t' && c !== '\n' && c !== '\r') prevSig = c;
  }
  spans.sort((a, b) => a.start - b.start);
  for (const span of spans) {
    if (out.length >= 500) break;
    add(clean.slice(span.start, span.end));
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
