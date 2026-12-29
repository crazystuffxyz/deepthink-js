// scripts/benchmarks/verify.js
// sympy-backed math equivalence check. exposed as a function so the
// benchmark runner can call it per row.
//
//   verify({ row, modelText }) -> { ok, reason, ungraded? }
//
//   row.kind   'math-aime' | 'math-proof' | 'int-definite' | 'int-indefinite'
//   row.answer  the gold answer (sympy-parseable string)
//   row.integrand + row.lo + row.hi (int-definite) or row.integrand (int-indefinite)
//
// model answers are UNTRUSTED: they are parsed by a Python AST whitelist that
// builds sympy objects directly (no sympify/eval on model text). proof rows
// without a numeric key are ungraded — keyword hits must never count as solved.
// when python/sympy is missing, simple numeric answers fall back to the shared
// JS evaluator and everything else returns ok=false with an explicit reason.

import { spawnSync } from 'child_process';
import fs from 'node:fs';
import { numEval } from '../../dist/thinking/safeMath.js';

const PY = process.env.PYTHON || 'python';

function runPython(script, args = []) {
  const r = spawnSync(PY, ['-c', script, ...args], {
    encoding: 'utf-8',
    timeout: 30_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  if (r.error) {
    return { ok: false, reason: `python (${PY}) not runnable: ${r.error.code || r.error.message}`, backendDown: true };
  }
  if (r.status !== 0) {
    const err = String(r.stderr || '').slice(0, 400);
    const down = /No module named ['"]?sympy|ModuleNotFoundError/.test(err);
    return { ok: false, reason: `python exit ${r.status}: ${err}`, backendDown: down };
  }
  const out = (r.stdout || '').trim();
  try {
    return JSON.parse(out);
  } catch (e) {
    return { ok: false, reason: `python returned non-json: ${out.slice(0, 200)}` };
  }
}

let backend = null;
export function pythonBackend() {
  if (backend) return backend;
  const r = spawnSync(PY, ['-c', 'import sympy'], { encoding: 'utf-8', timeout: 20_000 });
  if (r.error) {
    backend = { ok: false, reason: `python interpreter "${PY}" not runnable (${r.error.code || r.error.message})` };
  } else if (r.status !== 0) {
    const tail = String(r.stderr || '').trim().split('\n').pop().slice(0, 120);
    backend = { ok: false, reason: `sympy not installed for "${PY}" (${tail})` };
  } else {
    backend = { ok: true };
  }
  return backend;
}

export function resetBackendProbe() {
  backend = null;
}

function b64(s) {
  return Buffer.from(String(s), 'utf-8').toString('base64');
}

// shared python prelude: AST whitelist -> sympy (never sympify on model text)
const PY_PRELUDE = `
import sys, json, base64, ast
from sympy import Integer, Float, Rational, pi, E, I, sqrt, sin, cos, tan, asin, acos, atan, log, exp, Abs, factorial, simplify, nsimplify, sympify, integrate, diff, Symbol

def b64(s):
    return base64.b64decode(s).decode('utf-8')

ALLOWED_FUNCS = {'sqrt': sqrt, 'sin': sin, 'cos': cos, 'tan': tan, 'asin': asin, 'acos': acos, 'atan': atan, 'log': log, 'ln': log, 'exp': exp, 'abs': Abs, 'Abs': Abs, 'factorial': factorial}
ALLOWED_CONSTS = {'pi': pi, 'E': E, 'e': E, 'I': I}

class NodeBudget(object):
    def __init__(self):
        self.n = 0
    def tick(self):
        self.n += 1
        if self.n > 200:
            raise ValueError('expression too large')

def to_sympy(node, b):
    b.tick()
    if isinstance(node, ast.Expression):
        return to_sympy(node.body, b)
    if isinstance(node, ast.Constant):
        v = node.value
        if isinstance(v, bool) or not isinstance(v, (int, float)):
            raise ValueError('unsupported literal')
        if isinstance(v, int) and len(str(abs(v))) > 30:
            raise ValueError('integer literal too large')
        return Integer(v) if isinstance(v, int) else Float(v)
    if isinstance(node, ast.Name):
        if node.id in ALLOWED_CONSTS:
            return ALLOWED_CONSTS[node.id]
        raise ValueError('unknown name: ' + node.id)
    if isinstance(node, ast.UnaryOp):
        v = to_sympy(node.operand, b)
        if isinstance(node.op, ast.USub):
            return -v
        if isinstance(node.op, ast.UAdd):
            return v
        raise ValueError('unsupported unary op')
    if isinstance(node, ast.BinOp):
        a = to_sympy(node.left, b)
        c = to_sympy(node.right, b)
        if isinstance(node.op, ast.Add):
            return a + c
        if isinstance(node.op, ast.Sub):
            return a - c
        if isinstance(node.op, ast.Mult):
            return a * c
        if isinstance(node.op, ast.Div):
            return a / c
        if isinstance(node.op, ast.Pow):
            try:
                bf = float(c)
            except Exception:
                raise ValueError('exponent not numeric')
            if bf != bf or abs(bf) > 1000:
                raise ValueError('exponent out of range')
            try:
                af = abs(complex(a))
                if af > 1e6 and abs(bf) > 100:
                    raise ValueError('power too large')
            except ValueError:
                raise
            except Exception:
                pass
            return a ** c
        raise ValueError('unsupported binary op')
    if isinstance(node, ast.Call):
        if not isinstance(node.func, ast.Name) or node.func.id not in ALLOWED_FUNCS:
            raise ValueError('unsupported call')
        if node.keywords:
            raise ValueError('keyword args not allowed')
        args = [to_sympy(x, b) for x in node.args]
        if len(args) > 2:
            raise ValueError('too many args')
        return ALLOWED_FUNCS[node.func.id](*args)
    raise ValueError('unsupported syntax: ' + type(node).__name__)

def safe_parse(text):
    t = (text or '').strip()
    if not t or len(t) > 400:
        raise ValueError('empty or too long')
    tree = ast.parse(t, mode='eval')
    return to_sympy(tree, NodeBudget())

def parse_gold(text):
    try:
        return safe_parse(text)
    except Exception:
        return sympify(text, evaluate=True)
`;

const SCRIPT_AIME = PY_PRELUDE + `
try:
    gold = parse_gold(b64(sys.argv[1]))
    pred = safe_parse(b64(sys.argv[2]))
    diff = simplify(pred - gold)
    ok = diff == 0
    if not ok:
        try:
            ok = abs(float(nsimplify(diff))) < 1e-9
        except Exception:
            pass
    print(json.dumps({'ok': bool(ok), 'reason': str(diff) if not ok else 'exact'}))
except Exception as e:
    print(json.dumps({'ok': False, 'reason': 'parse: ' + str(e)}))
`;

const SCRIPT_INT_DEFINITE = PY_PRELUDE + `
pred_expr = None
try:
    pred_expr = safe_parse(b64(sys.argv[4]))
except Exception as e:
    print(json.dumps({'ok': False, 'reason': 'parse: ' + str(e)}))
if pred_expr is not None:
    try:
        integrand = b64(sys.argv[1])
        lo = b64(sys.argv[2])
        hi = b64(sys.argv[3])
        gold = b64(sys.argv[5])
        x = Symbol('x')
        actual = integrate(sympify(integrand), (x, sympify(lo), sympify(hi)))
        diff = simplify(actual - pred_expr)
        ok = diff == 0
        if not ok:
            try:
                ok = abs(float(nsimplify(diff))) < 1e-9
            except Exception:
                pass
        print(json.dumps({'ok': bool(ok), 'reason': 'integrate(' + integrand + ') = ' + str(actual) + ' (gold ' + gold + ')'}))
    except Exception as e:
        print(json.dumps({'ok': False, 'reason': 'int-def: ' + str(e)}))
`;

const SCRIPT_INT_INDEFINITE = PY_PRELUDE + `
pred_expr = None
try:
    pred_expr = safe_parse(b64(sys.argv[2]))
except Exception as e:
    print(json.dumps({'ok': False, 'reason': 'parse: ' + str(e)}))
if pred_expr is not None:
    try:
        integrand = b64(sys.argv[1])
        x = Symbol('x')
        dFdx = simplify(diff(pred_expr, x))
        expected = sympify(integrand)
        diff_expr = simplify(dFdx - expected)
        ok = diff_expr == 0
        if not ok:
            try:
                ok = abs(float(nsimplify(diff_expr))) < 1e-9
            except Exception:
                pass
        print(json.dumps({'ok': bool(ok), 'reason': 'd/dx[' + b64(sys.argv[2]) + '] = ' + str(dFdx) + ' (gold ' + integrand + ')'}))
    except Exception as e:
        print(json.dumps({'ok': False, 'reason': 'int-indef: ' + str(e)}))
`;

// strip a model's answer to the bit we care about.
// order: \boxed{...} > \[...\] > [N] > "Final answer:" > last line.
function stripBrackets(s) {
  if (!s) return s;
  let t = String(s).trim();
  t = t.replace(/^\\\[\s*/, '').replace(/\s*\\\]$/, '');
  t = t.replace(/^\[\s*/, '').replace(/\s*\]\.?$/, '');
  return t.trim();
}

function extractCandidate(modelText) {
  if (!modelText) return '';
  let t = String(modelText);
  const box = t.match(/\\boxed\{([^{}]*(?:\{[^{}]*\}[^{}]*)*)\}/);
  if (box) return stripBrackets(box[1]);
  const disp = t.match(/\\\[\s*([^\[\]]+?)\s*\\\]/g);
  if (disp) {
    const last = disp[disp.length - 1];
    return stripBrackets(last);
  }
  const allBrackets = [...t.matchAll(/\[\s*([^\[\]]+?)\s*\]/g)].map((m) => m[1].trim());
  if (allBrackets.length) return stripBrackets(allBrackets[allBrackets.length - 1]);
  const fa = t.match(/(?:^|\n)\s*(?:final\s*answer|answer\s*(?:is|:))\s*[:=]?\s*([^\n]+)/i);
  if (fa) return stripBrackets(fa[1]);
  const lines = t.split(/\n/).map((l) => l.trim()).filter(Boolean);
  return lines.length ? stripBrackets(lines[lines.length - 1]) : '';
}

// model tokens -> python/sympy tokens (sugar only; the AST whitelist is the gate)
function normalizeForSympy(s) {
  return String(s)
    .replace(/−/g, '-')
    .replace(/√/g, 'sqrt')
    .replace(/π/g, 'pi')
    .replace(/\\pi/g, 'pi')
    .replace(/\\sqrt\{([^{}]*)\}/g, 'sqrt($1)')
    .replace(/\\frac\{([^{}]*)\}\{([^{}]*)\}/g, '($1)/($2)')
    .replace(/\^/g, '**')
    .replace(/\\cdot/g, '*')
    .replace(/\\times/g, '*')
    .replace(/\\ln/g, 'log')
    .replace(/\s+/g, ' ');
}

export function extractLastNumber(text) {
  if (!text) return '';
  const m = String(text).match(/-?\d+(?:\.\d+)?(?:\s*\/\s*\d+)?/g);
  return m ? m[m.length - 1].trim() : '';
}

// ---- JS numeric fallback (no sympy) ------------------------------------

function tryNumEval(text) {
  try {
    const v = numEval(String(text || ''));
    return typeof v === 'number' && Number.isFinite(v) ? v : null;
  } catch {
    return null;
  }
}

function numericCompare(goldText, predText) {
  const g = tryNumEval(normalizeForSympy(goldText));
  if (g === null) return null;
  const p = tryNumEval(normalizeForSympy(predText));
  if (p === null) return null;
  const exactInts = Number.isInteger(g) && Number.isInteger(p);
  const diff = Math.abs(g - p);
  const ok = exactInts ? g === p : diff < 1e-6 || diff / Math.max(Math.abs(g), Math.abs(p), 1) < 1e-6;
  return { ok, reason: ok ? 'numeric match (no sympy)' : `numeric mismatch: got ${p}, expected ${g} (no sympy)`, fallback: true };
}

function jsAimeFallback(gold, norm, modelText, why) {
  const direct = numericCompare(gold, norm);
  if (direct) return direct;
  const num = normalizeForSympy(extractLastNumber(modelText));
  if (num && num !== norm) {
    const r2 = numericCompare(gold, num);
    if (r2 && r2.ok) return r2;
  }
  return { ok: false, reason: `sympy unavailable (${why}); numeric fallback could not compare "${norm.slice(0, 60)}"`, fallback: true };
}

function runAime(gold, norm, modelText) {
  const be = pythonBackend();
  if (!be.ok) return jsAimeFallback(gold, norm, modelText, be.reason);
  const attempt = (n) => {
    const r = runPython(SCRIPT_AIME, [b64(gold), b64(n)]);
    if (r.backendDown) {
      backend = { ok: false, reason: r.reason };
    }
    return r;
  };
  let r = attempt(norm);
  if ((r.reason || '').startsWith('parse:')) {
    const num = normalizeForSympy(extractLastNumber(modelText));
    if (num && num !== norm) r = attempt(num);
  }
  if (!backend.ok) return jsAimeFallback(gold, norm, modelText, backend.reason);
  return r;
}

// proof rows without an objective numeric key are never auto-graded
export function isUngradedRow(row) {
  if (!row) return false;
  if (row.graded === false) return true;
  if (row.kind !== 'math-proof') return false;
  return !/^[+-]?\d+$/.test(String(row.answer ?? '').trim());
}

function verify({ row, modelText }) {
  const cand = extractCandidate(modelText);
  const norm = normalizeForSympy(cand);

  if (row.kind === 'math-aime' || row.kind === 'math-aime-short') {
    if (!norm) return { ok: false, reason: 'no model answer' };
    return runAime(row.answer, norm, modelText);
  }

  if (row.kind === 'int-definite') {
    if (!norm) return { ok: false, reason: 'no model answer' };
    const be = pythonBackend();
    if (!be.ok) {
      const g = numericCompare(row.gold || row.answer, norm);
      return g || { ok: false, reason: `sympy unavailable (${be.reason}); integral fallback could not evaluate "${norm.slice(0, 60)}"`, fallback: true };
    }
    const attempt = (n) => {
      const r = runPython(SCRIPT_INT_DEFINITE, [
        b64(row.integrand),
        b64(String(row.lo ?? 0)),
        b64(String(row.hi ?? 0)),
        b64(n),
        b64(row.gold || row.answer),
      ]);
      if (r.backendDown) backend = { ok: false, reason: r.reason };
      return r;
    };
    let r = attempt(norm);
    if ((r.reason || '').startsWith('parse:')) {
      const num = normalizeForSympy(extractLastNumber(modelText));
      if (num && num !== norm) r = attempt(num);
    }
    if (!backend.ok) {
      const g = numericCompare(row.gold || row.answer, norm);
      return g || { ok: false, reason: `sympy unavailable (${backend.reason}); integral fallback could not evaluate "${norm.slice(0, 60)}"`, fallback: true };
    }
    return r;
  }

  if (row.kind === 'int-indefinite') {
    if (!norm) return { ok: false, reason: 'no model answer' };
    const be = pythonBackend();
    if (!be.ok) {
      return { ok: false, reason: `sympy unavailable (${be.reason}); indefinite-integral check needs sympy`, fallback: true };
    }
    const r = runPython(SCRIPT_INT_INDEFINITE, [b64(row.integrand), b64(norm)]);
    if (r.backendDown) backend = { ok: false, reason: r.reason };
    return r;
  }

  if (row.kind === 'math-proof') {
    if (isUngradedRow(row)) {
      return { ok: false, ungraded: true, reason: 'ungraded proof row: no objective answer key' };
    }
    if (!norm) return { ok: false, reason: 'no model answer' };
    return runAime(row.answer, norm, modelText);
  }

  return { ok: false, reason: `unknown kind: ${row.kind}` };
}

// CLI: `node verify.js <row.json> <modelAnswer.txt>` for debugging
if (process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('verify.js')) {
  const [, , rowPath, txtPath] = process.argv;
  if (!rowPath) {
    console.error('usage: node verify.js <row.json> <modelAnswer.txt>');
    process.exit(2);
  }
  const row = JSON.parse(fs.readFileSync(rowPath, 'utf-8'));
  const text = txtPath ? fs.readFileSync(txtPath, 'utf-8') : fs.readFileSync(0, 'utf-8');
  const r = verify({ row, modelText: text });
  console.log(JSON.stringify(r, null, 2));
}

export { verify, extractCandidate, normalizeForSympy };
