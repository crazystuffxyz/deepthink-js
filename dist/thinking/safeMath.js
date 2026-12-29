// thinking/safeMath.ts
// arithmetic over model-written answers without eval/Function. anything outside
// the whitelisted grammar returns null instead of reaching the JS engine.
const PI = Math.PI;
const E = Math.E;
const OPS = new Set(['+', '-', '*', '/', '^', '(', ')', '{', '}', '.']);
function tokenize(src) {
    const out = [];
    const n = src.length;
    let i = 0;
    while (i < n) {
        const c = src[i];
        if (c === ' ' || c === '\t' || c === '\n' || c === '\r') {
            i++;
            continue;
        }
        if (c === '\u2212' || c === '\u2013') {
            out.push({ t: 'op', v: '-' });
            i++;
            continue;
        }
        if (c === '\u00b7' || c === '\u00d7') {
            out.push({ t: 'op', v: '*' });
            i++;
            continue;
        }
        if (c === '\u00f7') {
            out.push({ t: 'op', v: '/' });
            i++;
            continue;
        }
        if (c === '\u03c0') {
            out.push({ t: 'id', v: 'pi' });
            i++;
            continue;
        }
        if ((c >= '0' && c <= '9') || (c === '.' && i + 1 < n && src[i + 1] >= '0' && src[i + 1] <= '9')) {
            let j = i;
            while (j < n && src[j] >= '0' && src[j] <= '9')
                j++;
            if (j < n && src[j] === '.') {
                j++;
                while (j < n && src[j] >= '0' && src[j] <= '9')
                    j++;
            }
            // only consume an exponent when digits actually follow
            if (j < n && (src[j] === 'e' || src[j] === 'E')) {
                let k = j + 1;
                if (k < n && (src[k] === '+' || src[k] === '-'))
                    k++;
                if (k < n && src[k] >= '0' && src[k] <= '9') {
                    while (k < n && src[k] >= '0' && src[k] <= '9')
                        k++;
                    j = k;
                }
            }
            const v = Number(src.slice(i, j));
            if (!Number.isFinite(v))
                return null;
            out.push({ t: 'num', v });
            i = j;
            continue;
        }
        if ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c === '_') {
            let j = i + 1;
            while (j < n) {
                const d = src[j];
                if ((d >= 'a' && d <= 'z') || (d >= 'A' && d <= 'Z') || d === '_')
                    j++;
                else
                    break;
            }
            out.push({ t: 'id', v: src.slice(i, j) });
            i = j;
            continue;
        }
        if (c === '*' && src[i + 1] === '*') {
            out.push({ t: 'op', v: '^' });
            i += 2;
            continue;
        }
        if (OPS.has(c)) {
            out.push({ t: 'op', v: c });
            i++;
            continue;
        }
        return null;
    }
    return out;
}
class ExprParser {
    toks;
    pos = 0;
    depth = 0;
    // tracks whether the primary just parsed was the constant e, so e^x can
    // take the exp() path instead of a plain power
    eConst = false;
    constructor(toks) {
        this.toks = toks;
    }
    peek() { return this.toks[this.pos]; }
    next() { return this.toks[this.pos++]; }
    isOp(tok, v) {
        return !!tok && tok.t === 'op' && tok.v === v;
    }
    parse() {
        const v = this.parseSum();
        if (this.pos !== this.toks.length)
            throw new Error('trailing input');
        return v;
    }
    enter() {
        if (++this.depth > 128)
            throw new Error('too deep');
    }
    parseSum() {
        let v = this.parseTerm();
        for (;;) {
            const tk = this.peek();
            if (this.isOp(tk, '+')) {
                this.pos++;
                v += this.parseTerm();
                continue;
            }
            if (this.isOp(tk, '-')) {
                this.pos++;
                v -= this.parseTerm();
                continue;
            }
            return v;
        }
    }
    canImplicitMul() {
        const prev = this.toks[this.pos - 1];
        const nxt = this.peek();
        if (!prev || !nxt)
            return false;
        const startsValue = nxt.t === 'num' || nxt.t === 'id' || (nxt.t === 'op' && (nxt.v === '(' || nxt.v === '{'));
        if (!startsValue)
            return false;
        // "2 3" is two numbers, not 2*3; everything else adjacent is implicit product
        if (prev.t === 'num')
            return nxt.t !== 'num';
        return true;
    }
    parseTerm() {
        let v = this.parseUnary();
        for (;;) {
            const tk = this.peek();
            if (this.isOp(tk, '*')) {
                this.pos++;
                v *= this.parseUnary();
                continue;
            }
            if (this.isOp(tk, '/')) {
                this.pos++;
                v /= this.parseUnary();
                continue;
            }
            if (this.canImplicitMul()) {
                v *= this.parseUnary();
                continue;
            }
            return v;
        }
    }
    parseUnary() {
        const tk = this.peek();
        if (this.isOp(tk, '+')) {
            this.pos++;
            return this.parseUnary();
        }
        if (this.isOp(tk, '-')) {
            this.pos++;
            return -this.parseUnary();
        }
        return this.parsePower();
    }
    parsePower() {
        const base = this.parsePrimary();
        const wasE = this.eConst;
        const tk = this.peek();
        if (this.isOp(tk, '^')) {
            this.pos++;
            const ex = this.parseUnary();
            return wasE ? Math.exp(ex) : Math.pow(base, ex);
        }
        return base;
    }
    parsePrimary() {
        const tk = this.next();
        if (!tk)
            throw new Error('unexpected end');
        if (tk.t === 'num') {
            this.eConst = false;
            return tk.v;
        }
        if (tk.t === 'op' && (tk.v === '(' || tk.v === '{')) {
            const close = tk.v === '(' ? ')' : '}';
            this.enter();
            const v = this.parseSum();
            this.depth--;
            if (!this.isOp(this.next(), close))
                throw new Error('missing ' + close);
            this.eConst = false;
            return v;
        }
        if (tk.t === 'id') {
            const name = tk.v.toLowerCase();
            if (name === 'math') {
                if (!this.isOp(this.next(), '.'))
                    throw new Error('bad Math access');
                const member = this.next();
                if (!member || member.t !== 'id')
                    throw new Error('bad Math member');
                return this.member(member.v.toLowerCase());
            }
            if (name === 'pi') {
                this.eConst = false;
                return PI;
            }
            if (name === 'e') {
                this.eConst = true;
                return E;
            }
            return this.applyFn(name);
        }
        throw new Error('unexpected token');
    }
    member(name) {
        if (name === 'pi') {
            this.eConst = false;
            return PI;
        }
        if (name === 'e') {
            this.eConst = true;
            return E;
        }
        return this.applyFn(name);
    }
    applyFn(name) {
        const fns = {
            sqrt: Math.sqrt,
            exp: Math.exp,
            log: Math.log,
            ln: Math.log,
            abs: Math.abs
        };
        const fn = fns[name];
        if (!fn)
            throw new Error('unknown identifier ' + name);
        if (!this.isOp(this.next(), '('))
            throw new Error('expected (');
        this.enter();
        const v = this.parseSum();
        this.depth--;
        if (!this.isOp(this.next(), ')'))
            throw new Error('missing )');
        this.eConst = false;
        return fn(v);
    }
}
export function evalMathExpr(expr) {
    if (typeof expr !== 'string' || !expr.trim())
        return null;
    const toks = tokenize(expr);
    if (!toks || !toks.length)
        return null;
    try {
        const v = new ExprParser(toks).parse();
        return typeof v === 'number' && Number.isFinite(v) ? v : null;
    }
    catch {
        return null;
    }
}
// same notation cleanup as the scorers: \frac{a}{b} → (a)/(b), \pi → π, ...
function normalizeMath(s) {
    let t = String(s || '');
    for (let i = 0; i < 3; i++) {
        const n = t.replace(/\\frac\{([^{}]*)\}\{([^{}]*)\}/g, (m, a, b) => `${a}/${b}`);
        if (n === t)
            break;
        t = n;
    }
    return t
        .replace(/\\pi\b/g, 'π')
        .replace(/\\cdot\b/g, '·')
        .replace(/\\times\b/g, '×')
        .replace(/\\pm\b/g, '±')
        .replace(/\\le\b|\\leq\b|\\leqslant\b/g, '≤')
        .replace(/\\ge\b|\\geq\b|\\geqslant\b/g, '≥')
        .replace(/\\ne\b|\\neq\b/g, '≠')
        .replace(/\\infty\b/g, '∞')
        .replace(/\\sqrt\{([^{}]*)\}/g, 'sqrt($1)')
        .replace(/\\ldots\b|\\dots\b|\\cdots\b/g, '...')
        .replace(/\\text\{([^{}]*)\}/g, '$1')
        .replace(/\\left\b|\\right\b/g, '')
        .replace(/\\quad\b|\\qquad\b/g, ' ')
        .replace(/\\,/g, ' ')
        .replace(/\\;/g, ' ')
        .replace(/\\!/g, '')
        .replace(/\\[a-zA-Z]+\b/g, '')
        .replace(/[{}$]/g, '')
        .replace(/_/g, '')
        .replace(/\s+/g, ' ');
}
// balanced-brace \frac scan: the regex form dies on nested braces
function fracToParens(s) {
    function readBalanced(start) {
        let d = 0;
        for (let i = start; i < s.length; i++) {
            if (s[i] === '{')
                d++;
            else if (s[i] === '}') {
                d--;
                if (d === 0)
                    return { body: s.slice(start + 1, i), end: i };
            }
        }
        return null;
    }
    let out = '';
    for (let i = 0; i < s.length; i++) {
        if (s.startsWith('\\frac{', i)) {
            const a = readBalanced(i + 5); // the { of \frac{ sits at i+5
            if (a && s[a.end + 1] === '{') {
                const b = readBalanced(a.end + 1);
                if (b) {
                    out += `(${a.body})/(${b.body})`;
                    i = b.end;
                    continue;
                }
            }
        }
        out += s[i];
    }
    return out;
}
export function evalSymbolicMatch(text, ref, tol = 0.01) {
    let s = fracToParens(String(text || ''));
    s = normalizeMath(s);
    const groups = [];
    for (let i = 0; i < s.length; i++) {
        if (s[i] !== '(')
            continue;
        let d = 0;
        for (let j = i; j < s.length; j++) {
            if (s[j] === '(')
                d++;
            else if (s[j] === ')') {
                d--;
                if (d === 0) {
                    groups.push({ start: i, end: j });
                    break;
                }
            }
        }
    }
    const cands = [];
    for (const g of groups) {
        // maximal span: extend through math tokens so implicit products and
        // trailing chains evaluate as one expression
        let a = g.start, b = g.end;
        while (a > 0 && /[0-9πe.\-*/^()]/.test(s[a - 1]))
            a--;
        while (b < s.length - 1 && /[0-9πe.\-*/^()]/.test(s[b + 1]))
            b++;
        cands.push(s.slice(a, b + 1));
    }
    // bare answers with no parens (-1/2, 1/π): try the short whole text
    if (s.length <= 80 && /\d/.test(s))
        cands.push(s);
    for (const span of cands) {
        if (!/\d/.test(span))
            continue;
        const v = evalMathExpr(span);
        if (v !== null && Number.isFinite(v)) {
            if (ref === 0 ? Math.abs(v) <= tol : Math.abs(v - ref) / Math.abs(ref) <= tol)
                return true;
        }
    }
    return false;
}
export function numEval(s) {
    let t = String(s).toLowerCase().replace(/√/g, 'sqrt');
    t = t.replace(/−/g, '-').replace(/·/g, '*');
    t = t.replace(/(\d)sqrt/g, '$1*sqrt');
    t = t.replace(/sqrt(\d+)/g, 'sqrt($1)');
    t = t.replace(/π/g, 'pi');
    const v = evalMathExpr(t);
    return v === null ? NaN : v;
}
