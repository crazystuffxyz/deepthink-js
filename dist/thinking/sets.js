import { evalMathExpr, numEval } from './safeMath.js';
const TEMPS = [0.3, 0.5, 0.7, 0.9, 0.6, 0.8, 0.4, 0.2];
const PARADIGMS = [
    'scratchpad', 'compute', 'strategy', 'backward', 'invariant',
    'instantiate', 'system2', 'code', 'constraint', 'analogy',
];
const EFFORT_TABLE = {
    off: { candidates: 0, refineRounds: 0, useSandbox: false, useBlindVerify: false },
    minimal: { candidates: 1, refineRounds: 0, useSandbox: false, useBlindVerify: false },
    low: { candidates: 2, refineRounds: 0, useSandbox: false, useBlindVerify: false },
    medium: { candidates: 3, refineRounds: 1, useSandbox: true, useBlindVerify: false },
    high: { candidates: 4, refineRounds: 1, useSandbox: true, useBlindVerify: true },
    xhigh: { candidates: 6, refineRounds: 2, useSandbox: true, useBlindVerify: true },
    max: { candidates: 8, refineRounds: 3, useSandbox: true, useBlindVerify: true },
};
export function setsBudgetForEffort(effort) {
    const row = Object.hasOwn(EFFORT_TABLE, effort) ? EFFORT_TABLE[effort] : EFFORT_TABLE.off;
    const n = row.candidates;
    return {
        candidates: n,
        refineRounds: row.refineRounds,
        discardBottomFraction: 0.25,
        useSandbox: row.useSandbox,
        useBlindVerify: row.useBlindVerify,
        temperatureSchedule: TEMPS.slice(0, n),
        paradigms: PARADIGMS.slice(0, n),
    };
}
function unifyMinus(s) {
    return s.replace(/[\u2212\u2013\u2014\uFE63\uFF0D]/g, '-');
}
function stripBold(s) {
    let v = s.trim();
    if (v.startsWith('**') && v.endsWith('**') && v.length > 4)
        v = v.slice(2, -2).trim();
    if (v.endsWith('**'))
        v = v.slice(0, -2).trim();
    if (v.startsWith('**'))
        v = v.slice(2).trim();
    return v;
}
function stripWrapping(s) {
    let t = s.trim();
    for (let i = 0; i < 4; i++) {
        const before = t;
        if (t.length >= 2 && t.startsWith('$') && t.endsWith('$'))
            t = t.slice(1, -1).trim();
        if (t.length >= 2 && t.startsWith('`') && t.endsWith('`'))
            t = t.slice(1, -1).trim();
        if (t.startsWith('**') && t.endsWith('**') && t.length > 4)
            t = t.slice(2, -2).trim();
        if (t.length >= 2 && t.startsWith('"') && t.endsWith('"'))
            t = t.slice(1, -1).trim();
        if (t === before)
            break;
    }
    return t;
}
export function extractFinalAnswer(text) {
    if (text == null)
        return null;
    const t = String(text);
    if (!t.trim())
        return null;
    const pick = { at: -1, value: '' };
    const offer = (at, raw, dropTrailBackslash = false) => {
        let v = dropTrailBackslash ? raw.replace(/\\\s*$/, '') : raw;
        v = stripBold(stripWrapping(v));
        if (v && at >= pick.at) {
            pick.at = at;
            pick.value = v;
        }
    };
    const boxRe = /\\boxed\s*\{/g;
    for (let m = boxRe.exec(t); m; m = boxRe.exec(t)) {
        const open = m.index + m[0].length - 1;
        let depth = 0;
        let end = -1;
        for (let i = open; i < t.length; i++) {
            if (t[i] === '{')
                depth++;
            else if (t[i] === '}') {
                depth--;
                if (depth === 0) {
                    end = i;
                    break;
                }
            }
        }
        if (end === -1)
            break;
        offer(m.index, t.slice(open + 1, end));
        boxRe.lastIndex = end + 1;
    }
    const verRe = /\*\*\s*Verified\s+Answer\s*:\s*([^\n*]+)/gi;
    for (let m = verRe.exec(t); m; m = verRe.exec(t))
        offer(m.index, m[1] || '');
    const ansRe = /\bANSWER\s*:/gi;
    for (let m = ansRe.exec(t); m; m = ansRe.exec(t)) {
        const rest = t.slice(m.index + m[0].length);
        const end = rest.search(/\bANSWER\s*:|[\r\n]/i);
        let raw = end === -1 ? rest : rest.slice(0, end);
        if (/Verified\s+$/i.test(t.slice(Math.max(0, m.index - 12), m.index))) {
            const star = raw.indexOf('*');
            if (star !== -1)
                raw = raw.slice(0, star);
        }
        offer(m.index, raw);
    }
    const bracketRe = /\[([^\[\]\n]+)\](?!\()/g;
    for (let m = bracketRe.exec(t); m; m = bracketRe.exec(t))
        offer(m.index, m[1] || '', true);
    return pick.value ? pick.value : null;
}
function readBrace(s, open) {
    if (s[open] !== '{')
        return null;
    let d = 0;
    for (let i = open; i < s.length; i++) {
        if (s[i] === '{')
            d++;
        else if (s[i] === '}') {
            d--;
            if (d === 0)
                return { body: s.slice(open + 1, i), end: i };
        }
    }
    return null;
}
function fracCmdLen(s, i) {
    for (const cmd of ['\\dfrac', '\\tfrac', '\\frac']) {
        if (!s.startsWith(cmd, i))
            continue;
        let j = i + cmd.length;
        while (j < s.length && /\s/.test(s[j] || ''))
            j++;
        return j - i;
    }
    return 0;
}
function fracToParens(src) {
    let s = src;
    for (let pass = 0; pass < 3; pass++) {
        let out = '';
        let i = 0;
        let changed = false;
        while (i < s.length) {
            const len = fracCmdLen(s, i);
            if (len > 0) {
                const a = readBrace(s, i + len);
                if (!a) {
                    out += s.slice(i);
                    break;
                }
                let k = a.end + 1;
                while (k < s.length && s[k] === ' ')
                    k++;
                const b = readBrace(s, k);
                if (!b) {
                    out += s.slice(i);
                    break;
                }
                out += `(${a.body})/(${b.body})`;
                i = b.end + 1;
                changed = true;
                continue;
            }
            out += s[i++];
        }
        if (!changed)
            break;
        s = out;
    }
    return s;
}
function normalizeLatex(input) {
    return fracToParens(input)
        .replace(/\\sqrt\s*\{([^{}]*)\}/g, 'sqrt($1)')
        .replace(/\\pi\b/g, 'π')
        .replace(/\\cdot\b/g, '*')
        .replace(/\\times\b/g, '*')
        .replace(/\\div\b/g, '/')
        .replace(/\\left\b|\\right\b/g, '')
        .replace(/\\[,;:! ]/g, ' ')
        .replace(/\\q?quad\b/g, ' ')
        .replace(/\\(?:text|mathrm|mathbf|mathit|textbf|operatorname)\s*\{([^{}]*)\}/g, '$1')
        .replace(/\\%/g, '%')
        .replace(/\\[a-zA-Z]+\b/g, ' ')
        .replace(/[${}]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}
function gcd(a, b) {
    let x = a < 0n ? -a : a;
    let y = b < 0n ? -b : b;
    while (y) {
        const t = x % y;
        x = y;
        y = t;
    }
    return x || 1n;
}
function normRat(n, d) {
    if (d === 0n)
        return null;
    if (d < 0n) {
        n = -n;
        d = -d;
    }
    if (n === 0n)
        return { n: 0n, d: 1n };
    const g = gcd(n, d);
    return { n: n / g, d: d / g };
}
function matchingParen(s, start) {
    let d = 0;
    for (let i = start; i < s.length; i++) {
        if (s[i] === '(')
            d++;
        else if (s[i] === ')') {
            d--;
            if (d === 0)
                return i;
        }
    }
    return -1;
}
function lastTopLevelSlash(s) {
    let d = 0;
    let found = -1;
    for (let i = 0; i < s.length; i++) {
        const c = s[i];
        if (c === '(')
            d++;
        else if (c === ')')
            d = Math.max(0, d - 1);
        else if (c === '/' && d === 0)
            found = i;
    }
    return found;
}
function parseRat(input, depth = 0) {
    if (depth > 64)
        return null;
    let t = input.replace(/\s+/g, '');
    if (!t)
        return null;
    while (t.length >= 2 && t[0] === '(' && matchingParen(t, 0) === t.length - 1)
        t = t.slice(1, -1);
    if (!t)
        return null;
    const slash = lastTopLevelSlash(t);
    if (slash !== -1) {
        const a = parseRat(t.slice(0, slash), depth + 1);
        const b = parseRat(t.slice(slash + 1), depth + 1);
        return a && b ? normRat(a.n * b.d, a.d * b.n) : null;
    }
    const m = /^([+-]?)(\d+)(?:\.(\d*))?$/.exec(t) || /^([+-]?)(\d*)\.(\d+)$/.exec(t);
    if (!m)
        return null;
    const sign = m[1] === '-' ? -1n : 1n;
    const intPart = m[2] || '0';
    const fracPart = m[3] || '';
    if (intPart.length + fracPart.length > 400)
        return null;
    const digits = (intPart + fracPart).replace(/^0+(?=\d)/, '');
    return normRat(BigInt(digits || '0') * sign, 10n ** BigInt(fracPart.length));
}
function formatRat(r) {
    return r.d === 1n ? r.n.toString() : `${r.n.toString()}/${r.d.toString()}`;
}
function numKey(v) {
    const rounded = Number(v.toPrecision(6));
    return `num:${Object.is(rounded, -0) ? 0 : rounded}`;
}
const RAT_LIMIT = 10n ** 300n;
const RAT_EXPR = /^[\d\s+\-*/^().%]+$/;
const MAX_RAT_DEPTH = 64;
function ratBounded(r) {
    if (!r)
        return null;
    const a = r.n < 0n ? -r.n : r.n;
    return a < RAT_LIMIT && r.d < RAT_LIMIT ? r : null;
}
function ratPow(a, e) {
    if (e < 0n) {
        if (a.n === 0n)
            return null;
        const p = ratPow(a, -e);
        return p ? ratBounded(normRat(p.d, p.n)) : null;
    }
    if (e > 4000n)
        return null;
    let out = { n: 1n, d: 1n };
    let b = a;
    let k = e;
    while (k > 0n) {
        if (k & 1n) {
            const next = ratBounded(normRat(out.n * b.n, out.d * b.d));
            if (!next)
                return null;
            out = next;
        }
        k >>= 1n;
        if (k > 0n) {
            const sq = ratBounded(normRat(b.n * b.n, b.d * b.d));
            if (!sq)
                return null;
            b = sq;
        }
    }
    return out;
}
function evalRatExpr(src) {
    let i = 0;
    let depth = 0;
    function fail(msg = 'rat') { throw new Error(msg); }
    function enter() { if (++depth > MAX_RAT_DEPTH)
        fail(); }
    function within(r) {
        const v = ratBounded(r);
        if (!v)
            fail();
        return v;
    }
    function skip() {
        while (i < src.length && (src[i] === ' ' || src[i] === '\t' || src[i] === '\n' || src[i] === '\r'))
            i++;
    }
    function primary() {
        skip();
        const c = src[i];
        let v = { n: 0n, d: 1n };
        if (c === '(') {
            i++;
            enter();
            try {
                v = sum();
            }
            finally {
                depth--;
            }
            skip();
            if (src[i] !== ')')
                fail();
            i++;
        }
        else if (c !== undefined && ((c >= '0' && c <= '9') || c === '.')) {
            const start = i;
            while (i < src.length && (src[i] === '.' || (src[i] >= '0' && src[i] <= '9')))
                i++;
            const m = /^(\d+)(?:\.(\d*))?$/.exec(src.slice(start, i)) || /^(\d*)\.(\d+)$/.exec(src.slice(start, i));
            if (!m)
                fail();
            const intPart = m[1] || '0';
            const fracPart = m[2] || '';
            if (intPart.length + fracPart.length > 300)
                fail();
            const digits = (intPart + fracPart).replace(/^0+(?=\d)/, '');
            const r = normRat(BigInt(digits || '0'), 10n ** BigInt(fracPart.length));
            if (!r)
                fail();
            v = r;
        }
        else {
            fail();
        }
        skip();
        if (src[i] === '%') {
            i++;
            v = within(normRat(v.n, v.d * 100n));
        }
        return v;
    }
    function power() {
        const base = primary();
        skip();
        if (src[i] === '^' || (src[i] === '*' && src[i + 1] === '*')) {
            i += src[i] === '^' ? 1 : 2;
            enter();
            let ex;
            try {
                ex = unary();
            }
            finally {
                depth--;
            }
            if (ex.d !== 1n)
                fail();
            return within(ratPow(base, ex.n));
        }
        return base;
    }
    function unary() {
        skip();
        const c = src[i];
        if (c === '+' || c === '-') {
            i++;
            enter();
            try {
                const v = unary();
                return c === '-' ? { n: -v.n, d: v.d } : v;
            }
            finally {
                depth--;
            }
        }
        return power();
    }
    function term() {
        let v = unary();
        for (;;) {
            skip();
            const c = src[i];
            if (c === '*' && src[i + 1] !== '*') {
                i++;
                const b = unary();
                v = within(normRat(v.n * b.n, v.d * b.d));
                continue;
            }
            if (c === '/') {
                i++;
                const b = unary();
                if (b.n === 0n)
                    fail();
                v = within(normRat(v.n * b.d, v.d * b.n));
                continue;
            }
            if (c === '(') {
                const b = unary();
                v = within(normRat(v.n * b.n, v.d * b.d));
                continue;
            }
            return v;
        }
    }
    function sum() {
        let v = term();
        for (;;) {
            skip();
            const c = src[i];
            if (c === '+') {
                i++;
                const b = term();
                v = within(normRat(v.n * b.d + b.n * v.d, v.d * b.d));
                continue;
            }
            if (c === '-') {
                i++;
                const b = term();
                v = within(normRat(v.n * b.d - b.n * v.d, v.d * b.d));
                continue;
            }
            return v;
        }
    }
    try {
        const v = sum();
        skip();
        return i === src.length ? within(v) : null;
    }
    catch {
        return null;
    }
}
function evalNumeric(latex, plain) {
    for (const cand of [latex, plain]) {
        const v = evalMathExpr(cand);
        if (v !== null && Number.isFinite(v))
            return v;
    }
    const nv = numEval(latex);
    return Number.isFinite(nv) ? nv : null;
}
export function canonicalAnswer(text) {
    if (text == null)
        return '';
    const source = String(text);
    if (!source.trim())
        return '';
    const extracted = extractFinalAnswer(source);
    let raw = unifyMinus(extracted != null ? extracted : source).trim();
    raw = stripWrapping(raw).replace(/(\d),(?=\d{3}(?!\d))/g, '$1').replace(/[.,;]+$/, '').trim();
    if (!raw)
        return '';
    const latex = normalizeLatex(raw);
    if (latex) {
        const pct = /^(.+)%$/.exec(latex.replace(/\s+/g, ''));
        if (pct) {
            const r = parseRat(pct[1]);
            if (r) {
                const scaled = normRat(r.n, r.d * 100n);
                if (scaled)
                    return formatRat(scaled);
            }
        }
        const r = parseRat(latex);
        if (r)
            return formatRat(r);
        if (RAT_EXPR.test(latex)) {
            const exact = evalRatExpr(latex);
            if (exact)
                return formatRat(exact);
        }
        const v = evalNumeric(latex, raw);
        if (v !== null)
            return numKey(v);
    }
    return (latex || raw).toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}
function confOf(c) {
    const v = Number(c.confidence);
    return Number.isFinite(v) ? v : 0;
}
function indexOf(c, pos) {
    return typeof c.index === 'number' && Number.isFinite(c.index) ? c.index : pos;
}
export function groupByAnswer(cands) {
    const out = [];
    const at = new Map();
    const list = cands || [];
    for (let i = 0; i < list.length; i++) {
        const c = list[i];
        const raw = c.answer != null && String(c.answer).trim() !== '' ? c.answer : c.text;
        const key = canonicalAnswer(raw);
        let g = at.get(key);
        if (!g) {
            g = { answer: key, members: [], weight: 0, count: 0 };
            at.set(key, g);
            out.push(g);
        }
        g.members.push(c);
        g.count += 1;
        g.weight += confOf(c);
    }
    return out;
}
export function vgSearchSelect(cands, opts) {
    const arr = Array.isArray(cands) ? cands.slice() : [];
    const n = arr.length;
    if (n === 0)
        return [];
    let f = opts && typeof opts.discardBottomFraction === 'number' ? opts.discardBottomFraction : 0.25;
    f = Number.isFinite(f) ? Math.min(Math.max(f, 0), 1) : 0.25;
    const drop = n >= 4 ? Math.min(Math.floor(n * f), n - 2) : 0;
    const entries = arr.map((c, i) => ({ c, i, conf: confOf(c) }));
    entries.sort((a, b) => (b.conf - a.conf) || (a.i - b.i));
    return entries.slice(0, n - drop).map((e) => e.c);
}
export function coRefineAction(state) {
    if (state.verified || state.round >= state.maxRounds)
        return 'HALT';
    return state.confidence >= 0.55 ? 'RETHINK' : 'ALTERNATIVE';
}
function betterMember(a, b, posOf) {
    const ca = confOf(a);
    const cb = confOf(b);
    if (ca !== cb)
        return ca > cb;
    const va = a.verified === true ? 1 : 0;
    const vb = b.verified === true ? 1 : 0;
    if (va !== vb)
        return va > vb;
    const ia = indexOf(a, posOf.get(a) ?? 0);
    const ib = indexOf(b, posOf.get(b) ?? 0);
    if (ia !== ib)
        return ia < ib;
    return (posOf.get(a) ?? 0) < (posOf.get(b) ?? 0);
}
function pickMember(members, posOf) {
    let best = members[0];
    for (let i = 1; i < members.length; i++) {
        if (betterMember(members[i], best, posOf))
            best = members[i];
    }
    return best;
}
function statsOf(groups, posOf) {
    return groups.map((g) => {
        let minIndex = Infinity;
        let maxConf = -Infinity;
        let verifiedTrue = false;
        let allNotFalse = true;
        for (let i = 0; i < g.members.length; i++) {
            const m = g.members[i];
            minIndex = Math.min(minIndex, indexOf(m, posOf.get(m) ?? 0));
            maxConf = Math.max(maxConf, confOf(m));
            if (m.verified === true)
                verifiedTrue = true;
            if (m.verified === false)
                allNotFalse = false;
        }
        return { ...g, minIndex, maxConf, verifiedTrue, allNotFalse };
    });
}
export function selectWinner(cands, opts) {
    if (!Array.isArray(cands) || cands.length === 0)
        throw new Error('selectWinner: candidates must be a non-empty array');
    const posOf = new Map();
    for (let i = 0; i < cands.length; i++)
        posOf.set(cands[i], i);
    const allStats = statsOf(groupByAnswer(cands), posOf);
    allStats.sort((a, b) => (b.weight - a.weight) || (a.minIndex - b.minIndex));
    const summary = allStats.map((g) => ({ answer: g.answer, weight: g.weight, count: g.count }));
    const cross = opts?.sandboxCrossValidated === true;
    const sandboxPool = cands.filter((c) => (cross ? c.sandboxOk !== false : c.sandboxOk === true));
    if (sandboxPool.length) {
        const sg = statsOf(groupByAnswer(sandboxPool), posOf);
        sg.sort((a, b) => (b.weight - a.weight) || (b.maxConf - a.maxConf) || (a.minIndex - b.minIndex));
        return { winner: pickMember(sg[0].members, posOf), reason: 'sandbox', groups: summary };
    }
    const uni = allStats.filter((g) => g.count >= 2 && g.allNotFalse);
    if (uni.length) {
        uni.sort((a, b) => (b.weight - a.weight) || (b.maxConf - a.maxConf) || (a.minIndex - b.minIndex));
        return { winner: pickMember(uni[0].members, posOf), reason: 'unanimous', groups: summary };
    }
    const top = allStats[0];
    if (allStats.length === 1)
        return { winner: pickMember(top.members, posOf), reason: 'weighted', groups: summary };
    const w1 = top.weight;
    const w2 = allStats[1].weight;
    const eps = 1e-9;
    const nearTie = w1 === 0 ? Math.abs(w2) <= eps : (w1 - w2) <= 0.1 * w1 + eps;
    if (!nearTie)
        return { winner: pickMember(top.members, posOf), reason: 'weighted', groups: summary };
    let pool = allStats.filter((g) => g === top || (w1 === 0 ? Math.abs(g.weight) <= eps : (w1 - g.weight) <= 0.1 * w1 + eps));
    const verifiedPool = pool.filter((g) => g.verifiedTrue);
    if (verifiedPool.length)
        pool = verifiedPool;
    if (pool.length > 1) {
        let bestConf = -Infinity;
        for (let i = 0; i < pool.length; i++)
            bestConf = Math.max(bestConf, pool[i].maxConf);
        pool = pool.filter((g) => g.maxConf === bestConf);
    }
    let chosen = pool[0];
    for (let i = 1; i < pool.length; i++) {
        if (pool[i].minIndex < chosen.minIndex)
            chosen = pool[i];
    }
    return { winner: pickMember(chosen.members, posOf), reason: 'tiebreak', groups: summary };
}
