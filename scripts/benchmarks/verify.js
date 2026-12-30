import { spawnSync } from 'child_process';
import fs from 'node:fs';
import { numEval } from '../../dist/thinking/safeMath.js';

const PY = process.env.PYTHON || 'python';

function runPython(script, args = []) {
  const r = spawnSync(PY, ['-I', '-c', script, ...args], {
    encoding: 'utf-8',
    timeout: 30_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  if (r.error) return { ok: false, reason: `python (${PY}) not runnable: ${r.error.code || r.error.message}`, backendDown: true };
  if (r.status !== 0) {
    const err = String(r.stderr || '').slice(0, 400);
    return { ok: false, reason: `python exit ${r.status}: ${err}`, backendDown: /No module named ['"]?sympy|ModuleNotFoundError/.test(err) };
  }
  const out = (r.stdout || '').trim();
  try { return JSON.parse(out); }
  catch { return { ok: false, reason: `python returned non-json: ${out.slice(0, 200)}` }; }
}

let backend = null;
export function pythonBackend() {
  if (backend) return backend;
  const r = spawnSync(PY, ['-I', '-c', 'import sympy'], { encoding: 'utf-8', timeout: 20_000 });
  if (r.error) backend = { ok: false, reason: `python interpreter "${PY}" not runnable (${r.error.code || r.error.message})` };
  else if (r.status !== 0) backend = { ok: false, reason: `sympy not installed for "${PY}"` };
  else backend = { ok: true };
  return backend;
}

export function resetBackendProbe() { backend = null; }

function b64(s) {
  return Buffer.from(String(s), 'utf-8').toString('base64');
}

// all inputs (gold, pred, integrand, bounds) go strictly through the AST whitelist — never sympify()
const PY_PRELUDE = `
import sys, json, base64, ast
from sympy import Integer, Float, Rational, pi, E, I, oo, sqrt, sin, cos, tan, asin, acos, atan, log, exp, Abs, factorial, simplify, nsimplify, integrate, diff, Symbol

def b64(s):
    return base64.b64decode(s).decode('utf-8')

def _safe_factorial(n):
    try:
        iv = int(n)
    except Exception:
        raise ValueError('factorial arg not integer')
    if n != iv or iv < 0 or iv > 500:
        raise ValueError('factorial arg out of range')
    return factorial(iv)

ALLOWED_FUNCS = {'sqrt': sqrt, 'sin': sin, 'cos': cos, 'tan': tan, 'asin': asin, 'acos': acos, 'atan': atan, 'log': log, 'ln': log, 'exp': exp, 'abs': Abs, 'Abs': Abs, 'factorial': _safe_factorial}
ALLOWED_CONSTS = {'pi': pi, 'E': E, 'e': E, 'I': I, 'oo': oo, 'inf': oo}
VAR_X = Symbol('x')

class NodeBudget(object):
    def __init__(self):
        self.n = 0
    def tick(self):
        self.n += 1
        if self.n > 200:
            raise ValueError('expression too large')

def to_sympy(node, b, allow_x=False):
    b.tick()
    if isinstance(node, ast.Expression):
        return to_sympy(node.body, b, allow_x)
    if isinstance(node, ast.Constant):
        v = node.value
        if isinstance(v, bool) or not isinstance(v, (int, float)):
            raise ValueError('unsupported literal')
        if isinstance(v, int) and len(str(abs(v))) > 30:
            raise ValueError('integer literal too large')
        return Integer(v) if isinstance(v, int) else Float(v)
    if isinstance(node, ast.Name):
        if allow_x and node.id == 'x':
            return VAR_X
        if node.id in ALLOWED_CONSTS:
            return ALLOWED_CONSTS[node.id]
        raise ValueError('unknown name: ' + node.id)
    if isinstance(node, ast.UnaryOp):
        v = to_sympy(node.operand, b, allow_x)
        if isinstance(node.op, ast.USub):
            return -v
        if isinstance(node.op, ast.UAdd):
            return v
        raise ValueError('unsupported unary op')
    if isinstance(node, ast.BinOp):
        a = to_sympy(node.left, b, allow_x)
        c = to_sympy(node.right, b, allow_x)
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
            if bf != bf or abs(bf) > 200:
                raise ValueError('exponent out of range')
            try:
                af = abs(complex(a))
                if af > 1e6 and abs(bf) >= 100:
                    raise ValueError('power too large')
                if af > 1e9 and abs(bf) > 20:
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
        args = [to_sympy(arg, b, allow_x) for arg in node.args]
        if len(args) > 2:
            raise ValueError('too many args')
        return ALLOWED_FUNCS[node.func.id](*args)
    raise ValueError('unsupported syntax: ' + type(node).__name__)

def safe_parse(text, allow_x=False):
    t = (text or '').strip()
    if not t or len(t) > 400:
        raise ValueError('empty or too long')
    return to_sympy(ast.parse(t, mode='eval'), NodeBudget(), allow_x)
`;

const SCRIPT_AIME = PY_PRELUDE + `
try:
    gold = safe_parse(b64(sys.argv[1]))
    pred = safe_parse(b64(sys.argv[2]))
    diff_expr = simplify(pred - gold)
    ok = diff_expr == 0
    if not ok:
        try:
            ok = abs(float(nsimplify(diff_expr))) < 1e-9
        except Exception:
            pass
    print(json.dumps({'ok': bool(ok), 'reason': str(diff_expr) if not ok else 'exact'}))
except Exception as e:
    print(json.dumps({'ok': False, 'reason': 'parse: ' + str(e)}))
`;

const SCRIPT_INT_DEFINITE = PY_PRELUDE + `
try:
    integrand = safe_parse(b64(sys.argv[1]), allow_x=True)
    lo = safe_parse(b64(sys.argv[2]))
    hi = safe_parse(b64(sys.argv[3]))
    pred_expr = safe_parse(b64(sys.argv[4]))
    gold = b64(sys.argv[5])
    actual = integrate(integrand, (VAR_X, lo, hi))
    diff_expr = simplify(actual - pred_expr)
    ok = diff_expr == 0
    if not ok:
        try:
            ok = abs(float(nsimplify(diff_expr))) < 1e-9
        except Exception:
            pass
    print(json.dumps({'ok': bool(ok), 'reason': 'integrate = ' + str(actual) + ' (gold ' + gold + ')'}))
except Exception as e:
    print(json.dumps({'ok': False, 'reason': 'int-def: ' + str(e)}))
`;

const SCRIPT_INT_INDEFINITE = PY_PRELUDE + `
try:
    integrand = safe_parse(b64(sys.argv[1]), allow_x=True)
    pred_expr = safe_parse(b64(sys.argv[2]), allow_x=True)
    dFdx = simplify(diff(pred_expr, VAR_X))
    diff_expr = simplify(dFdx - integrand)
    ok = diff_expr == 0
    if not ok:
        try:
            ok = abs(float(nsimplify(diff_expr))) < 1e-9
        except Exception:
            pass
    print(json.dumps({'ok': bool(ok), 'reason': 'd/dx = ' + str(dFdx)}))
except Exception as e:
    print(json.dumps({'ok': False, 'reason': 'int-indef: ' + str(e)}))
`;

function stripBrackets(s) {
  return s ? String(s).trim().replace(/^\\\[\s*/, '').replace(/\s*\\\]$/, '').replace(/^\[\s*/, '').replace(/\s*\]\.?$/, '').trim() : s;
}

function extractCandidate(modelText) {
  if (!modelText) return '';
  const t = String(modelText);
  const box = t.match(/\\boxed\{([^{}]*(?:\{[^{}]*\}[^{}]*)*)\}/);
  if (box) return stripBrackets(box[1]);
  const disp = t.match(/\\\[\s*([^\[\]]+?)\s*\\\]/g);
  if (disp) return stripBrackets(disp[disp.length - 1]);
  const brackets = [...t.matchAll(/\[\s*([^\[\]]+?)\s*\]/g)].map((m) => m[1].trim());
  if (brackets.length) return stripBrackets(brackets[brackets.length - 1]);
  const fa = t.match(/(?:^|\n)\s*(?:final\s*answer|answer\s*(?:is|:))\s*[:=]?\s*([^\n]+)/i);
  if (fa) return stripBrackets(fa[1]);
  const lines = t.split(/\n/).map((l) => l.trim()).filter(Boolean);
  return lines.length ? stripBrackets(lines[lines.length - 1]) : '';
}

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

function tryNumEval(text) {
  try { const v = numEval(String(text || '')); return typeof v === 'number' && Number.isFinite(v) ? v : null; }
  catch { return null; }
}

function numericCompare(goldText, predText) {
  const g = tryNumEval(normalizeForSympy(goldText));
  if (g === null) return null;
  const p = tryNumEval(normalizeForSympy(predText));
  if (p === null) return null;
  const diff = Math.abs(g - p);
  const ok = Number.isInteger(g) && Number.isInteger(p) ? g === p : (diff < 1e-6 || diff / Math.max(Math.abs(g), Math.abs(p), 1) < 1e-6);
  return { ok, reason: ok ? 'numeric match (no sympy)' : `numeric mismatch: got ${p}, expected ${g} (no sympy)`, fallback: true };
}

function jsAimeFallback(gold, norm, modelText, why) {
  const direct = numericCompare(gold, norm);
  if (direct) return direct;
  const num = normalizeForSympy(extractLastNumber(modelText));
  if (num && num !== norm) {
    const r2 = numericCompare(gold, num);
    if (r2?.ok) return r2;
  }
  return { ok: false, reason: `sympy unavailable (${why}); could not compare "${norm.slice(0, 60)}"`, fallback: true };
}

function runAime(gold, norm, modelText) {
  const be = pythonBackend();
  if (!be.ok) return jsAimeFallback(gold, norm, modelText, be.reason);
  const attempt = (n) => {
    const r = runPython(SCRIPT_AIME, [b64(normalizeForSympy(gold)), b64(n)]);
    if (r.backendDown) backend = { ok: false, reason: r.reason };
    return r;
  };
  let r = attempt(norm);
  if ((r.reason || '').startsWith('parse:')) {
    const num = normalizeForSympy(extractLastNumber(modelText));
    if (num && num !== norm) r = attempt(num);
  }
  return backend.ok ? r : jsAimeFallback(gold, norm, modelText, backend.reason);
}

export function isUngradedRow(row) {
  if (!row) return false;
  if (row.graded === false) return true;
  return row.kind === 'math-proof' && !/^[+-]?\d+$/.test(String(row.answer ?? '').trim());
}

function verify({ row, modelText }) {
  const norm = normalizeForSympy(extractCandidate(modelText));
  if (row.kind === 'math-aime' || row.kind === 'math-aime-short') {
    return norm ? runAime(row.answer, norm, modelText) : { ok: false, reason: 'no model answer' };
  }
  if (row.kind === 'int-definite') {
    if (!norm) return { ok: false, reason: 'no model answer' };
    const be = pythonBackend();
    if (!be.ok) return numericCompare(row.gold || row.answer, norm) || { ok: false, reason: `sympy unavailable (${be.reason})`, fallback: true };
    const attempt = (n) => {
      const r = runPython(SCRIPT_INT_DEFINITE, [b64(normalizeForSympy(row.integrand)), b64(normalizeForSympy(row.lo ?? 0)), b64(normalizeForSympy(row.hi ?? 0)), b64(n), b64(row.gold || row.answer)]);
      if (r.backendDown) backend = { ok: false, reason: r.reason };
      return r;
    };
    let r = attempt(norm);
    if ((r.reason || '').startsWith('parse:')) {
      const num = normalizeForSympy(extractLastNumber(modelText));
      if (num && num !== norm) r = attempt(num);
    }
    return backend.ok ? r : (numericCompare(row.gold || row.answer, norm) || { ok: false, reason: `sympy unavailable (${backend.reason})`, fallback: true });
  }
  if (row.kind === 'int-indefinite') {
    if (!norm) return { ok: false, reason: 'no model answer' };
    const be = pythonBackend();
    if (!be.ok) return { ok: false, reason: `sympy unavailable (${be.reason})`, fallback: true };
    const r = runPython(SCRIPT_INT_INDEFINITE, [b64(normalizeForSympy(row.integrand)), b64(norm)]);
    if (r.backendDown) backend = { ok: false, reason: r.reason };
    return r;
  }
  if (row.kind === 'math-proof') {
    if (isUngradedRow(row)) return { ok: false, ungraded: true, reason: 'ungraded proof row' };
    return norm ? runAime(row.answer, norm, modelText) : { ok: false, reason: 'no model answer' };
  }
  return { ok: false, reason: `unknown kind: ${row.kind}` };
}

if (process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('verify.js')) {
  const [, , rowPath, txtPath] = process.argv;
  if (!rowPath) { console.error('usage: node verify.js <row.json> <modelAnswer.txt>'); process.exit(2); }
  const row = JSON.parse(fs.readFileSync(rowPath, 'utf-8'));
  const text = txtPath ? fs.readFileSync(txtPath, 'utf-8') : fs.readFileSync(0, 'utf-8');
  console.log(JSON.stringify(verify({ row, modelText: text }), null, 2));
}

export { verify, extractCandidate, normalizeForSympy };