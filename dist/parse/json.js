import { stripCodeFences, stripThinkBlocks } from '../thinking/dataTypes.js';
function extractFencedBlocks(clean) {
    const blocks = [];
    let pos = 0;
    while (pos < clean.length) {
        const open = clean.indexOf('```', pos);
        if (open === -1)
            break;
        const afterOpen = open + 3;
        const close = clean.indexOf('```', afterOpen);
        if (close === -1)
            break;
        const bodyRaw = clean.slice(afterOpen, close);
        const nl = bodyRaw.indexOf('\n');
        let body;
        if (nl !== -1) {
            const firstLine = bodyRaw.slice(0, nl).trim();
            body = /^[a-zA-Z0-9_+#.-]*$/.test(firstLine) ? bodyRaw.slice(nl + 1) : bodyRaw;
        }
        else {
            body = bodyRaw.replace(/^json\b\s*/i, '');
        }
        if (body)
            blocks.push(body);
        pos = close + 3;
    }
    return blocks;
}
// every fenced block plus every balanced {...}/[...] span, in reading order
function jsonCandidates(text) {
    const clean = stripThinkBlocks(text);
    const out = [];
    const seen = new Set();
    const add = (s) => {
        const t = s.trim();
        if (!t || seen.has(t))
            return;
        seen.add(t);
        out.push(t);
    };
    for (const block of extractFencedBlocks(clean))
        add(block);
    // one pass with a stack of open positions; the sort keeps the old
    // opener-order candidate sequence without rescanning from each open
    const MAX_SPANS = 500;
    const MAX_OUTER = 20;
    const spans = [];
    const stack = [];
    const shadow = [];
    let extraOuter = 0;
    let prevSig = '';
    let inStr = false;
    let esc = false;
    const nextSig = (from) => {
        for (let j = from; j < clean.length; j++) {
            const c = clean[j];
            if (c !== ' ' && c !== '\t' && c !== '\n' && c !== '\r')
                return c;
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
            }
            else if (esc)
                esc = false;
            else if (c === '\\')
                esc = true;
            else if (c === '{' || c === '[')
                shadow.push(i);
            else if (c === '}' || c === ']')
                shadow.pop();
            else if (c === '"') {
                inStr = false;
                const nxt = nextSig(i + 1);
                // a quote followed by junk is an unescaped inner quote, not a string end
                if (nxt !== '' && nxt !== ',' && nxt !== '}' && nxt !== ']' && nxt !== ':') {
                    for (const pos of shadow)
                        stack.push(pos);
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
                }
                else if (stack.length === 0) {
                    // past the cap only an outer span can still be the payload
                    spans.push({ start, end: i + 1 });
                    if (++extraOuter >= MAX_OUTER)
                        break;
                }
            }
            prevSig = c;
            continue;
        }
        if (c === '"') {
            // only JSON-shaped quotes open a string; stray prose quotes stay text
            if (stack.length && (prevSig === '{' || prevSig === '[' || prevSig === ',' || prevSig === ':'))
                inStr = true;
            prevSig = c;
            continue;
        }
        if (c !== ' ' && c !== '\t' && c !== '\n' && c !== '\r')
            prevSig = c;
    }
    spans.sort((a, b) => a.start - b.start);
    for (const span of spans) {
        if (out.length >= 500)
            break;
        add(clean.slice(span.start, span.end));
    }
    return out;
}
export function extractJsonCandidate(text) {
    if (!text)
        return null;
    const cands = jsonCandidates(text);
    if (!cands.length)
        return null;
    let firstAny = null;
    for (const c of cands) {
        const p = parseCandidate(c);
        if (!p.ok)
            continue;
        // prefer an object payload when one exists; an array stays the fallback
        if (p.raw !== null && typeof p.raw === 'object' && !Array.isArray(p.raw))
            return c;
        if (firstAny === null)
            firstAny = c;
    }
    return firstAny ?? cands[0];
}
// LLM LaTeX leaks into JSON strings: \mu, \sigma, \sqrt, \uZZZ are invalid
// JSON escapes. linear scan avoids regex backtracking and actually repairs \uZZZ.
function repairBadEscapes(s) {
    let out = '';
    for (let i = 0; i < s.length; i++) {
        if (s[i] !== '\\') {
            out += s[i];
            continue;
        }
        let j = i;
        while (j < s.length && s[j] === '\\')
            j++;
        const run = j - i;
        const next = s[j] || '';
        const validEscape = next === '"' || next === '\\' || next === '/' ||
            next === 'b' || next === 'f' || next === 'n' ||
            next === 'r' || next === 't' ||
            (next === 'u' && /^[0-9a-fA-F]{4}$/.test(s.slice(j + 1, j + 5)));
        out += s.slice(i, j);
        if (run % 2 === 1 && !validEscape)
            out += '\\';
        i = j - 1;
    }
    return out;
}
function stripTrailingCommas(s) {
    let out = '';
    let inStr = false;
    let esc = false;
    for (let i = 0; i < s.length; i++) {
        const c = s[i];
        if (inStr) {
            out += c;
            if (esc)
                esc = false;
            else if (c === '\\')
                esc = true;
            else if (c === '"')
                inStr = false;
            continue;
        }
        if (c === '"') {
            inStr = true;
            out += c;
            continue;
        }
        if (c === ',') {
            let j = i + 1;
            while (j < s.length && (s[j] === ' ' || s[j] === '\t' || s[j] === '\n' || s[j] === '\r'))
                j++;
            if (s[j] === '}' || s[j] === ']')
                continue;
        }
        out += c;
    }
    return out;
}
function skipWs(s, pos) {
    let i = pos;
    while (i < s.length && (s[i] === ' ' || s[i] === '\t' || s[i] === '\n' || s[i] === '\r'))
        i++;
    return i;
}
function scanBalanced(s, start, openCh, closeCh) {
    if (s[start] !== openCh)
        return -1;
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let i = start; i < s.length; i++) {
        const c = s[i];
        if (inStr) {
            if (esc)
                esc = false;
            else if (c === '\\')
                esc = true;
            else if (c === '"')
                inStr = false;
            continue;
        }
        if (c === '"') {
            inStr = true;
            continue;
        }
        if (c === openCh)
            depth++;
        else if (c === closeCh) {
            depth--;
            if (depth === 0)
                return i;
        }
    }
    return -1;
}
// {"issues": [a], b, c] — the model closed the array early and appended the
// remaining items as sibling objects, then closed with the array's bracket.
// fold the trailing objects back into the array in O(n) with no backtracking.
function repairEscapedArrayObjects(s) {
    if (!s.startsWith('{') || !s.endsWith(']'))
        return null;
    let braceDepth = 0;
    let bracketDepth = 0;
    let inStr = false;
    let esc = false;
    for (let i = 0; i < s.length; i++) {
        const c = s[i];
        if (inStr) {
            if (esc)
                esc = false;
            else if (c === '\\')
                esc = true;
            else if (c === '"')
                inStr = false;
            continue;
        }
        if (c === '"') {
            inStr = true;
            continue;
        }
        if (c === '{') {
            braceDepth++;
            continue;
        }
        if (c === '}') {
            braceDepth--;
            continue;
        }
        if (c === '[') {
            bracketDepth++;
            continue;
        }
        if (c === ']') {
            bracketDepth--;
            continue;
        }
        if (c === ':' && braceDepth === 1 && bracketDepth === 0) {
            const arrOpen = skipWs(s, i + 1);
            if (s[arrOpen] !== '[')
                continue;
            const arrClose = scanBalanced(s, arrOpen, '[', ']');
            if (arrClose === -1 || arrClose >= s.length - 1)
                return null;
            let pos = skipWs(s, arrClose + 1);
            const end = s.length - 1;
            const extraStart = pos;
            let objCount = 0;
            let ok = true;
            while (pos < end) {
                if (s[pos] !== ',') {
                    ok = false;
                    break;
                }
                pos = skipWs(s, pos + 1);
                const objEnd = scanBalanced(s, pos, '{', '}');
                if (objEnd === -1 || objEnd >= end) {
                    ok = false;
                    break;
                }
                objCount++;
                pos = skipWs(s, objEnd + 1);
            }
            if (ok && objCount >= 1) {
                const tail = s.slice(extraStart, end).replace(/^,\s*/, '');
                return `${s.slice(0, arrClose)},${tail}]}`;
            }
            i = arrClose;
        }
    }
    return null;
}
function parseCandidate(candidate) {
    try {
        return { ok: true, raw: JSON.parse(candidate) };
    }
    catch { /* try the repair chain */ }
    const repaired = repairBadEscapes(candidate);
    try {
        return { ok: true, raw: JSON.parse(repaired) };
    }
    catch { /* try the array fold */ }
    const repaired2 = repairEscapedArrayObjects(repaired) ?? repaired;
    try {
        return { ok: true, raw: JSON.parse(repaired2) };
    }
    catch { /* try trailing comma strip */ }
    const noTrailing = stripTrailingCommas(repaired2);
    try {
        return { ok: true, raw: JSON.parse(noTrailing) };
    }
    catch { /* legacy fence strip */ }
    try {
        return { ok: true, raw: JSON.parse(stripCodeFences(candidate)) };
    }
    catch (e) {
        return { ok: false, error: e instanceof Error ? e : new Error('JSON.parse failed') };
    }
}
export function parseJsonSafe(text, schema) {
    const src = text ?? '';
    const cands = jsonCandidates(src);
    if (!cands.length) {
        return {
            ok: false,
            error: new Error('no JSON candidate found in input'),
            raw: String(src)
        };
    }
    let fallbackErr = null;
    let fallbackRaw = src;
    for (const candidate of cands) {
        const parsed = parseCandidate(candidate);
        if (!parsed.ok) {
            if (fallbackErr === null) {
                fallbackErr = parsed.error;
                fallbackRaw = candidate;
            }
            continue;
        }
        const result = schema.safeParse(parsed.raw);
        if (result.success)
            return { ok: true, data: result.data };
        if (fallbackErr === null) {
            fallbackErr = result.error;
            fallbackRaw = candidate;
        }
    }
    return {
        ok: false,
        error: fallbackErr ?? new Error('JSON.parse failed'),
        raw: fallbackRaw
    };
}
export function tryParseJsonSafe(text, schema) {
    const r = parseJsonSafe(text, schema);
    return r.ok ? r.data : null;
}
