// codeGenerator/python.ts
// MCTS-of-approaches + JS+Python double-checked computation.
import { stripCodeFences } from '../thinking/dataTypes.js';
import { log } from '../thinking/events.js';
import { runPythonSandbox, runJSSandbox, PYTHON_BIN } from './sandbox.js';
import { parseModelJSON } from './fileBlocks.js';
import { evalMathExpr } from '../thinking/safeMath.js';
import { selectProbeDomains, PROBE_DOMAINS } from '../decision/router.js';
export { PYTHON_BIN };
const MATH_DOMAINS = [
    'brute_force', 'dynamic_programming', 'recursion', 'divide_and_conquer',
    'greedy_algorithms', 'numerical_methods', 'monte_carlo_simulation', 'simulated_annealing',
    'group_theory', 'ring_theory', 'field_theory', 'galois_theory',
    'linear_algebra', 'multilinear_algebra', 'homological_algebra', 'commutative_algebra',
    'noncommutative_algebra', 'representation_theory', 'lie_algebras', 'boolean_algebra',
    'universal_algebra', 'module_theory', 'lattice_theory', 'tensor_algebra',
    'real_analysis', 'complex_analysis', 'functional_analysis', 'harmonic_analysis',
    'measure_theory', 'integration_theory', 'differentiation', 'limits_and_asymptotics',
    'ordinary_differential_equations', 'partial_differential_equations', 'calculus_of_variations',
    'stochastic_calculus', 'non_standard_analysis', 'convex_analysis', 'p_adic_analysis',
    'fourier_analysis', 'operator_theory', 'spectral_theory', 'fundamental_inequalities_of_real_analysis',
    'ergodic_theory', 'fractal_analysis', 'euclidean_geometry', 'non_euclidean_geometry',
    'projective_geometry', 'algebraic_geometry', 'differential_geometry', 'discrete_geometry',
    'computational_geometry', 'arithmetic_geometry', 'symplectic_geometry', 'riemannian_geometry',
    'fano_planes', 'finite_geometry', 'information_geometry', 'conformal_geometry', 'tropical_geometry',
    'point_set_topology', 'algebraic_topology', 'differential_topology', 'geometric_topology',
    'knot_theory', 'homotopy_theory', 'homology_theory', 'low_dimensional_topology', 'network_topology',
    'number_theory', 'analytic_number_theory', 'algebraic_number_theory', 'diophantine_analysis',
    'prime_number_theory', 'modular_arithmetic', 'elliptic_curves', 'class_field_theory',
    'probabilistic_number_theory', 'computational_number_theory', 'transcendental_number_theory',
    'combinatorics', 'graph_theory', 'generating_functions', 'inclusion_exclusion',
    'ramsey_theory', 'enumerative_combinatorics', 'extremal_combinatorics', 'algebraic_combinatorics',
    'matroid_theory', 'design_theory', 'coding_theory', 'hypergraph_theory', 'poset_theory',
    'set_theory', 'model_theory', 'proof_theory', 'recursion_theory',
    'computability_theory', 'type_theory', 'automata_theory', 'category_theory',
    'topos_theory', 'higher_category_theory', 'descriptive_set_theory',
    'probability_theory', 'statistics', 'game_theory', 'optimization',
    'linear_programming', 'nonlinear_programming', 'control_theory', 'information_theory',
    'cryptography', 'dynamical_systems', 'chaos_theory', 'queueing_theory',
    'operations_research', 'mathematical_physics', 'quantum_computing', 'tensor_networks',
    'markov_chains', 'stochastic_processes', 'combinatorial_game_theory', 'fluid_dynamics',
    'string_topology', 'quantum_field_theory_formulations',
];
function normMathText(s) {
    return String(s ?? '')
        .replace(/\\left|\\right|\\[,;! ]/g, '')
        .replace(/\\boxed\s*\{([^{}]*)\}/g, '$1')
        .replace(/\\sqrt\s*\[([^\]]+)\]\s*\{([^{}]+)\}/g, '(($2)^(1/($1)))')
        .replace(/\\sqrt\s*\{([^{}]+)\}/g, 'sqrt($1)')
        .replace(/\\[dt]?frac\s*\{([^{}]+)\}\s*\{([^{}]+)\}/g, '(($1)/($2))')
        .replace(/\\pi\b/g, 'pi')
        .replace(/\\cdot|\\times/g, '*')
        .replace(/\\div/g, '/')
        .replace(/\\(?:text|mathrm|operatorname)\s*\{([^{}]*)\}/g, '$1')
        .replace(/\{/g, '(').replace(/\}/g, ')')
        .replace(/[\u2212\u2013\u2014]/g, '-')
        .replace(/[\u00d7\u22c5]/g, '*')
        .replace(/\u00f7/g, '/')
        .replace(/\u03c0/g, 'pi')
        .replace(/\u221a/g, 'sqrt')
        .replace(/\u00b2/g, '^2')
        .replace(/\u00b3/g, '^3')
        .trim();
}
function normResultText(s) {
    let t = String(s ?? '').trim();
    t = t.replace(/^(?:Integer|Float|Rational|Real|Number)\(([\s\S]+)\)$/i, '$1').trim();
    t = t.replace(/^\\boxed\s*\{([\s\S]*)\}$/, '$1').trim();
    t = t.replace(/^\\\(([\s\S]*)\\\)$/, '$1').trim();
    t = t.replace(/^\$+|\$+$/g, '').trim();
    return t;
}
// numeric value of a result string via safeMath (never eval)
function resultNumber(s) {
    let t = normMathText(s).replace(/(\d),(?=\d)/g, '$1').replace(/^\$\s*/, '');
    if (!t)
        return null;
    let percent = false;
    if (t.endsWith('%')) {
        percent = true;
        t = t.slice(0, -1).trim();
    }
    const v = evalMathExpr(t);
    if (v === null)
        return null;
    return percent ? v / 100 : v;
}
export function compareResults(a, b) {
    const sa = normResultText(a), sb = normResultText(b);
    if (sa === sb)
        return true;
    const na = resultNumber(sa), nb = resultNumber(sb);
    if (na !== null && nb !== null) {
        return Math.abs(na - nb) / Math.max(Math.abs(na), Math.abs(nb), 1) < 1e-9;
    }
    return sa.toLowerCase() === sb.toLowerCase();
}
export async function mathematicianAgent(callChat, task, inputText, opts) {
    const r = await callChat([{
            role: 'system',
            content: 'You are The Mathematician. Write a precise mathematical specification.\n' +
                'RULES:\n  - NO code, NO prose explanations.\n  - Use exact notation: formulas, iteration bounds, edge cases.\n' +
                'Format:\n' +
                'Step 1: [Formula/object with full definition]\n' +
                'Step 2: [Algorithm with exact iteration bounds]\n' +
                'Step 3: [Edge cases and constraints]\n' +
                'Step 4: [Expected output format]\n' +
                'Step 5: [Verification method]',
        }, { role: 'user', content: `Task: ${task}\n\nProblem:\n${inputText}\n\nSpec:` }], false, null, { ...opts, think: false, samplingProfile: 'reasoning' });
    return (r.content || '').trim();
}
export async function engineerAgent(callChat, mathSpec, task, inputText, language, opts) {
    const isJS = language === 'javascript';
    const label = isJS ? 'JavaScript (Node.js)' : 'Python 3';
    const outFn = isJS ? 'console.log()' : 'print()';
    const libs = isJS
        ? 'Use BigInt for large integers. Implement combinatorics with BigInt.'
        : 'Prefer sympy/fractions for exact arithmetic. Use itertools for enumeration.';
    const r = await callChat([{
            role: 'system',
            content: `You are The Software Engineer. Implement the mathematical spec EXACTLY — do NO math yourself.\n` +
                `RULES:\n  - NEVER hardcode computed values — always compute them.\n  - ${outFn} must be the LAST statement in the script.\n  - Output ONLY the complete runnable script — no explanation, no markdown fences.\n  - ${libs}`,
        }, { role: 'user', content: `Spec:\n${mathSpec}\n\nTask: ${task}\n\nProblem:\n${inputText}\n\nWrite the complete ${label} script:` }], false, null, { ...opts, think: false, samplingProfile: 'code' });
    return stripCodeFences(r.content || '');
}
export async function fixCodeRuntime(callChat, task, code, language, error, opts = {}) {
    const r = await callChat([{
            role: 'system',
            content: `Fix the ${language} runtime error below.\nOutput ONLY the complete corrected script — no explanation, no markdown fences.`,
        }, { role: 'user', content: `Task: ${task}\n\nCode:\n${code}\n\nError:\n${error}\n\nFixed script:` }], false, null, { ...opts, think: false, samplingProfile: 'code' });
    return stripCodeFences(r.content || '');
}
function suppliedDomains(opts) {
    for (const key of ['mctsDomains', 'probeDomains', 'domains']) {
        const raw = opts?.[key];
        if (!Array.isArray(raw))
            continue;
        const list = raw.filter((d) => typeof d === 'string' && d.trim().length > 0);
        if (list.length)
            return list;
    }
    return null;
}
function fillDomains(list, count) {
    const out = [];
    for (const d of list)
        if (!out.includes(d))
            out.push(d);
    for (const source of [PROBE_DOMAINS, MATH_DOMAINS]) {
        for (const d of source) {
            if (out.length >= count)
                break;
            if (!out.includes(d))
                out.push(d);
        }
    }
    return out.slice(0, count);
}
async function decisionDomains(task, inputText, count, opts) {
    try {
        const res = await selectProbeDomains(`${task}\n${inputText}`, {
            count,
            model: opts.decisionModel,
            provider: opts.decisionProvider,
            signal: opts.signal,
            timeoutMs: 1500,
            maxRetries: 0,
        });
        if (!res || res.ok !== true || res.backend === 'heuristic' || res.fallbackUsed)
            return null;
        const picked = Array.isArray(res.domains)
            ? res.domains.filter((d) => typeof d === 'string' && d.trim().length > 0)
            : [];
        return picked.length ? picked : null;
    }
    catch {
        return null;
    }
}
export async function runMCTSApproaches(callChat, task, inputText, opts = {}) {
    // use the PATH-detected constant, not the raw env var — the env var was
    // never set, so MCTS + python cross-validation silently never ran.
    if (!PYTHON_BIN)
        return null;
    const isSimpleMath = /calculate|multiply|add|subtract|sum/i.test(task) && task.length < 50;
    if (isSimpleMath)
        return null;
    const NUM = Math.min(opts.mctsNumApproaches ?? 4, MATH_DOMAINS.length);
    const THRESHOLD = opts.mctsConsensusThreshold ?? 3;
    // domains are pre-assigned so all approach generations run in parallel —
    // uniqueness is guaranteed by construction, not by serial "already used"
    const picked = suppliedDomains(opts) ?? await decisionDomains(task, inputText, NUM, opts);
    const domains = picked ? fillDomains(picked, NUM) : MATH_DOMAINS.slice(0, NUM);
    const plans = await Promise.allSettled(domains.map(async (domain, i) => {
        const r = await callChat([{
                role: 'system',
                content: 'Generate ONE unique algorithmic approach using the GIVEN mathematical domain.\nOutput ONLY valid JSON: {"name":"...","domain":"...","algorithm":"..."}\nNo prose, no markdown fences.',
            }, { role: 'user', content: `Task: ${task}\nProblem: ${inputText}\nDomain to use (required): ${domain}\nApproach ${i + 1}:` }], false, null, { ...opts, think: false, samplingProfile: 'json' });
        const p = parseModelJSON(r.content);
        if (!p || !p.algorithm) {
            log({ level: 'warn', source: 'codeGenerator', msg: `[MCTS] approach "${domain}" dropped: unparseable JSON (${String(r.content || '').replace(/\s+/g, ' ').slice(0, 120)})` });
            throw new Error(`approach ${domain} unparseable`);
        }
        return { name: p.name || domain, domain: p.domain || domain, algorithm: p.algorithm || '' };
    }));
    const approaches = [];
    for (const s of plans) {
        if (s.status === 'fulfilled' && s.value.algorithm)
            approaches.push(s.value);
    }
    if (new Set(approaches.map(a => a.domain)).size < 2) {
        log({ level: 'warn', source: 'codeGenerator', msg: `[MCTS] only ${approaches.length}/${domains.length} usable approaches — returning null` });
        return null;
    }
    const settled = await Promise.allSettled(approaches.map(async (ap) => {
        const aTask = `${task}\nAlgorithm to use: ${ap.algorithm}`;
        const spec = await mathematicianAgent(callChat, aTask, inputText, opts);
        let code = await engineerAgent(callChat, spec, aTask, inputText, 'python', opts);
        let output = null;
        for (let a = 0; a < 2; a++) {
            try {
                output = await runPythonSandbox(code);
                break;
            }
            catch (e) {
                if (a < 1)
                    code = await fixCodeRuntime(callChat, aTask, code, 'python', e.message, opts);
                else
                    throw e;
            }
        }
        if (!output)
            throw new Error(`No output from "${ap.name}"`);
        log({ level: 'info', source: 'codeGenerator', msg: `[MCTS] "${ap.name}" [${ap.domain}] → ${output.slice(0, 60)}` });
        return { domain: ap.domain, result: output };
    }));
    const ok = settled.filter(r => r.status === 'fulfilled').map(r => r.value);
    if (!ok.length)
        return null;
    const freq = new Map();
    for (const s of ok) {
        let found = false;
        for (const [k, e] of freq) {
            if (compareResults(k, s.result)) {
                e.count++;
                e.domains.push(s.domain);
                found = true;
                break;
            }
        }
        if (!found)
            freq.set(s.result, { count: 1, result: s.result, domains: [s.domain] });
    }
    let best = null;
    for (const e of freq.values())
        if (!best || e.count > best.count)
            best = e;
    if (!best)
        return null;
    const distinctDomains = new Set(best.domains);
    const confidence = best.count >= THRESHOLD && distinctDomains.size >= 2 ? 'HIGH'
        : best.count >= 2 ? 'MEDIUM' : 'LOW';
    // validated = independent approaches from >=2 domains agree at HIGH
    // (>=3 votes). MEDIUM (2 votes) is a candidate, not ground truth.
    log({ level: 'info', source: 'codeGenerator', msg: `[MCTS] Consensus: ${best.result} — ${best.count}/${ok.length} agree — confidence=${confidence}` });
    return { result: best.result, count: best.count, total: ok.length, confidence, sandboxValidated: confidence === 'HIGH' };
}
export async function reconcileResults(jsResult, pyResult) {
    if (jsResult === pyResult)
        return jsResult;
    if (compareResults(jsResult, pyResult))
        return jsResult;
    return pyResult !== null ? pyResult : jsResult;
}
export async function generateAndRunCode(callChat, task, inputText, opts = {}) {
    const max = 2;
    if (opts.mcts !== false) {
        try {
            const m = await runMCTSApproaches(callChat, task, inputText, opts);
            if (m && m.confidence !== 'LOW') {
                // MEDIUM consensus (2 votes) still beats the single-path fallback,
                // but only HIGH is stamped validated.
                return { result: m.result, jsResult: null, pyResult: m.result, sandboxValidated: m.confidence === 'HIGH', mctsConsensus: m };
            }
        }
        catch (e) {
            log({ level: 'warn', source: 'codeGenerator', msg: `[MCTS] ${e.message} — falling back` });
        }
    }
    const spec = await mathematicianAgent(callChat, task, inputText, opts);
    let jsCode = await engineerAgent(callChat, spec, task, inputText, 'javascript', opts);
    let jsResult = null;
    let jsError = '';
    for (let a = 0; a < max; a++) {
        try {
            jsResult = await runJSSandbox(jsCode);
            jsError = '';
            break;
        }
        catch (e) {
            jsError = e.message;
            const isOOM = /killed|oom|timeout/i.test(jsError);
            if (isOOM && a === 0) {
                const constrained = task + '\nPREVIOUS FAILED: OOM/TIMEOUT. Derive O(N²) or better algorithm.';
                jsCode = await engineerAgent(callChat, await mathematicianAgent(callChat, constrained, inputText, opts), constrained, inputText, 'javascript', opts);
            }
            else if (a < max - 1) {
                jsCode = await fixCodeRuntime(callChat, task, jsCode, 'javascript', jsError, opts);
            }
        }
    }
    let pyResult = null;
    let pyError = '';
    if (PYTHON_BIN) {
        let pyCode = await engineerAgent(callChat, spec, task, inputText, 'python', opts);
        for (let a = 0; a < max; a++) {
            try {
                pyResult = await runPythonSandbox(pyCode);
                pyError = '';
                break;
            }
            catch (e) {
                pyError = e.message;
                if (a < max - 1)
                    pyCode = await fixCodeRuntime(callChat, task, pyCode, 'python', pyError, opts);
                else
                    break;
            }
        }
    }
    if (jsResult === null) {
        // a failed JS implementation still gets the python cross-check before giving up
        if (pyResult !== null) {
            log({ level: 'warn', source: 'codeGenerator', msg: `[SANDBOX] JS failed (${jsError.slice(0, 160)}) — falling back to Python result` });
            return { result: pyResult, jsResult: null, pyResult, sandboxValidated: false, disagreement: null };
        }
        throw new Error(`Both implementations failed — JS: ${jsError || 'no result'}; Python: ${pyError || 'unavailable'}`);
    }
    const disagree = pyResult !== null && !compareResults(jsResult, pyResult);
    // when they disagree, keep the JS value as the headline (it's the primary
    // implementation) but surface BOTH — the final call must know there's a
    // conflict, not be handed one side arbitrarily (g03: JS 4 correct, PY 20
    // wrong — the old code presented PY's 20 and the hand-derivation failed).
    const result = disagree ? jsResult : (pyResult !== null ? await reconcileResults(jsResult, pyResult) : jsResult);
    // only cross-validated results are ground truth: JS and Python must agree.
    // a single implementation that merely ran without crashing is a candidate —
    // stamping it "validated" forced wrong answers down the whole pipeline.
    const validated = pyResult !== null && compareResults(jsResult, pyResult);
    if (disagree) {
        log({ level: 'warn', source: 'codeGenerator', msg: `[SANDBOX] JS "${jsResult}" vs PY "${pyResult}" disagree — treating as candidate, not ground truth` });
    }
    return { result, jsResult, pyResult, sandboxValidated: validated, disagreement: disagree ? { js: jsResult, py: pyResult } : null };
}
