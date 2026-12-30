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
function unwrapBoxed(s) {
    const re = /\\boxed\s*\{/g;
    let out = '';
    let last = 0;
    let m;
    while ((m = re.exec(s)) !== null) {
        const open = m.index + m[0].length - 1;
        let depth = 0;
        let end = -1;
        for (let i = open; i < s.length; i++) {
            if (s[i] === '{')
                depth++;
            else if (s[i] === '}') {
                depth--;
                if (depth === 0) {
                    end = i;
                    break;
                }
            }
        }
        if (end === -1)
            break;
        out += s.slice(last, m.index) + s.slice(open + 1, end);
        last = end + 1;
        if (last <= re.lastIndex)
            break;
        re.lastIndex = last;
    }
    return out + s.slice(last);
}
function normMathText(s) {
    return unwrapBoxed(String(s ?? ''))
        .replace(/\\left|\\right|\\[,;! ]/g, '')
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
    t = unwrapBoxed(t).trim();
    t = t.replace(/^\\\(([\s\S]*)\\\)$/, '$1').trim();
    return t.replace(/^\$+|\$+$/g, '').trim();
}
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
    if (v === null || !Number.isFinite(v))
        return null;
    return percent ? v / 100 : v;
}
export function compareResults(a, b) {
    const sa = normResultText(a);
    const sb = normResultText(b);
    if (sa === sb)
        return true;
    const na = resultNumber(sa);
    const nb = resultNumber(sb);
    if (na !== null && nb !== null && Number.isFinite(na) && Number.isFinite(nb)) {
        return Math.abs(na - nb) / Math.max(Math.abs(na), Math.abs(nb), 1) < 1e-9;
    }
    return sa.toLowerCase() === sb.toLowerCase();
}
export async function deltaDebugInput(input, fails, maxSteps = 20) {
    let steps = 0;
    if (Array.isArray(input)) {
        let arr = input;
        while (arr.length > 1 && steps < maxSteps) {
            const mid = Math.floor(arr.length / 2);
            const left = arr.slice(0, mid);
            const right = arr.slice(mid);
            steps++;
            if (left.length && await fails(left)) {
                arr = left;
                continue;
            }
            steps++;
            if (right.length && await fails(right)) {
                arr = right;
                continue;
            }
            let shrunk = false;
            for (let i = 0; i < arr.length && steps < maxSteps; i++) {
                const drop = [...arr.slice(0, i), ...arr.slice(i + 1)];
                steps++;
                if (await fails(drop)) {
                    arr = drop;
                    shrunk = true;
                    break;
                }
            }
            if (!shrunk)
                break;
        }
        return arr;
    }
    if (typeof input === 'string') {
        let str = input;
        while (str.length > 1 && steps < maxSteps) {
            const mid = Math.floor(str.length / 2);
            const left = str.slice(0, mid);
            const right = str.slice(mid);
            steps++;
            if (left.length && await fails(left)) {
                str = left;
                continue;
            }
            steps++;
            if (right.length && await fails(right)) {
                str = right;
                continue;
            }
            break;
        }
        return str;
    }
    if (typeof input === 'number' && Number.isInteger(input)) {
        const sign = input < 0 ? -1 : 1;
        let lo = 0;
        let hi = Math.abs(input);
        while (lo < hi && steps < maxSteps) {
            const mid = Math.floor((lo + hi) / 2);
            steps++;
            if (await fails(sign * mid))
                hi = mid;
            else
                lo = mid + 1;
        }
        return sign * hi;
    }
    return input;
}
export async function differentialFuzz(jsCode, pyCode, testInputs, opts = {}) {
    if (!PYTHON_BIN || !Array.isArray(testInputs) || !testInputs.length)
        return { ok: true, tested: 0 };
    const runPair = async (inp) => {
        const lit = JSON.stringify(inp);
        const jsWrapped = `const INPUT = ${lit};\n${jsCode}`;
        const pyWrapped = `import json\nINPUT = json.loads(${JSON.stringify(lit)})\n${pyCode}`;
        try {
            const [jsOut, pyOut] = await Promise.all([runJSSandbox(jsWrapped), runPythonSandbox(pyWrapped)]);
            return { same: compareResults(jsOut, pyOut), js: jsOut, py: pyOut };
        }
        catch {
            return { same: false, js: 'error', py: 'error' };
        }
    };
    let tested = 0;
    for (let i = 0; i < testInputs.length; i++) {
        const inp = testInputs[i];
        const r = await runPair(inp);
        tested++;
        if (!r.same) {
            const shrunkInput = opts.deltaDebug === false
                ? inp
                : await deltaDebugInput(inp, async (cand) => !(await runPair(cand)).same, opts.maxShrinkSteps ?? 12);
            return { ok: false, tested, mismatch: { input: inp, shrunkInput, js: r.js, py: r.py } };
        }
    }
    return { ok: true, tested };
}
export async function mathematicianAgent(callChat, task, inputText, opts) {
    const r = await callChat([{
            role: 'system',
            content: 'Write a short, exact math spec for the problem below.\n' +
                'No code and no long prose. Include formulas, bounds, edge cases, output format, and a check.\n' +
                'Step 1: [Formula or object]\n' +
                'Step 2: [Algorithm and loop bounds]\n' +
                'Step 3: [Edge cases]\n' +
                'Step 4: [Expected output]\n' +
                'Step 5: [Sanity check]',
        }, { role: 'user', content: `Task: ${task}\n\nProblem:\n${inputText}\n\nSpec:` }], false, null, { ...opts, think: false, samplingProfile: 'reasoning' });
    return (r.content || '').trim();
}
export async function engineerAgent(callChat, mathSpec, task, inputText, language, opts) {
    const isJS = language === 'javascript';
    const label = isJS ? 'JavaScript (Node.js)' : 'Python 3';
    const outFn = isJS ? 'console.log()' : 'print()';
    const libs = isJS
        ? 'Use BigInt for large integers and combinatorics.'
        : 'Prefer sympy or fractions for exact math and itertools for enumeration.';
    const r = await callChat([{
            role: 'system',
            content: `Implement the math spec directly without doing mental shortcuts.\n` +
                `- Compute every value; never hardcode answers.\n` +
                `- End with ${outFn}.\n` +
                `- Return only the runnable script with no fences or prose.\n` +
                `- ${libs}`,
        }, { role: 'user', content: `Spec:\n${mathSpec}\n\nTask: ${task}\n\nProblem:\n${inputText}\n\nWrite the ${label} script:` }], false, null, { ...opts, think: false, samplingProfile: 'code' });
    return stripCodeFences(r.content || '');
}
export async function fixCodeRuntime(callChat, task, code, language, error, opts = {}) {
    const r = await callChat([{
            role: 'system',
            content: `Fix the ${language} runtime error. Return only the full corrected script with no fences or commentary.`,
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
    const seen = new Set();
    const out = [];
    for (let i = 0; i < list.length; i++) {
        if (seen.has(list[i]))
            continue;
        seen.add(list[i]);
        out.push(list[i]);
    }
    for (const src of [PROBE_DOMAINS, MATH_DOMAINS]) {
        for (let i = 0; i < src.length && out.length < count; i++) {
            const d = src[i];
            if (seen.has(d))
                continue;
            seen.add(d);
            out.push(d);
        }
    }
    return out.slice(0, count);
}
async function decisionDomains(task, inputText, count, opts) {
    try {
        const res = await selectProbeDomains(`${task}\n${inputText}`, { count, model: opts.decisionModel, provider: opts.decisionProvider, signal: opts.signal, timeoutMs: 1500, maxRetries: 0 });
        if (!res || res.ok !== true || res.backend === 'heuristic' || res.fallbackUsed)
            return null;
        const picked = Array.isArray(res.domains) ? res.domains.filter((d) => typeof d === 'string' && d.trim().length > 0) : [];
        return picked.length ? picked : null;
    }
    catch {
        return null;
    }
}
export async function runMCTSApproaches(callChat, task, inputText, opts = {}) {
    if (!PYTHON_BIN)
        return null;
    if (/calculate|multiply|add|subtract|sum/i.test(task) && task.length < 50)
        return null;
    const n = Math.min(opts.mctsNumApproaches ?? 4, MATH_DOMAINS.length);
    const threshold = opts.mctsConsensusThreshold ?? 3;
    const picked = suppliedDomains(opts) ?? await decisionDomains(task, inputText, n, opts);
    const domains = picked ? fillDomains(picked, n) : MATH_DOMAINS.slice(0, n);
    const plans = await Promise.allSettled(domains.map(async (domain, i) => {
        const r = await callChat([{ role: 'system', content: 'Propose one distinct algorithm using the required math domain. Return JSON only: {"name":"...","domain":"...","algorithm":"..."}.' },
            { role: 'user', content: `Task: ${task}\nProblem: ${inputText}\nRequired domain: ${domain}\nApproach ${i + 1}:` }], false, null, { ...opts, think: false, samplingProfile: 'json' });
        const p = parseModelJSON(r.content);
        if (!p || !p.algorithm)
            throw new Error(`approach ${domain} unparseable`);
        const assigned = domain.toLowerCase();
        return { name: p.name || domain, domain: String(p.domain || domain).trim().toLowerCase() || assigned, assignedDomain: assigned, algorithm: p.algorithm };
    }));
    const approaches = [];
    for (let i = 0; i < plans.length; i++) {
        const s = plans[i];
        if (s.status === 'fulfilled' && s.value.algorithm)
            approaches.push(s.value);
    }
    if (new Set(approaches.map((a) => a.assignedDomain)).size < 2)
        return null;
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
        log({ level: 'info', source: 'codeGenerator', msg: `[MCTS] "${ap.name}" [${ap.assignedDomain}] -> ${output.slice(0, 60)}` });
        return { domain: ap.domain, assignedDomain: ap.assignedDomain, result: output };
    }));
    const ok = settled.filter((r) => r.status === 'fulfilled').map((r) => r.value);
    if (!ok.length)
        return null;
    const freq = new Map();
    for (let i = 0; i < ok.length; i++) {
        const s = ok[i];
        let found = false;
        for (const [k, entry] of freq) {
            if (compareResults(k, s.result)) {
                entry.count++;
                entry.assignedDomains.push(s.assignedDomain);
                found = true;
                break;
            }
        }
        if (!found)
            freq.set(s.result, { count: 1, result: s.result, assignedDomains: [s.assignedDomain] });
    }
    let best = null;
    for (const entry of freq.values()) {
        if (!best || entry.count > best.count)
            best = entry;
    }
    if (!best)
        return null;
    const distinctAssigned = new Set(best.assignedDomains);
    const confidence = best.count >= threshold && distinctAssigned.size >= 2 ? 'HIGH' : (best.count >= 2 && distinctAssigned.size >= 2 ? 'MEDIUM' : 'LOW');
    return { result: best.result, count: best.count, total: ok.length, confidence, sandboxValidated: confidence === 'HIGH' };
}
export async function reconcileResults(jsResult, pyResult) {
    if (jsResult === pyResult)
        return jsResult;
    if (compareResults(jsResult, pyResult)) {
        return pyResult !== null && pyResult.trim().length < jsResult.trim().length ? pyResult : jsResult;
    }
    return pyResult !== null ? pyResult : jsResult;
}
export async function generateAndRunCode(callChat, task, inputText, opts = {}) {
    const max = 2;
    if (opts.mcts !== false) {
        try {
            const m = await runMCTSApproaches(callChat, task, inputText, opts);
            if (m && m.confidence !== 'LOW') {
                return { result: m.result, jsResult: null, pyResult: m.result, sandboxValidated: m.confidence === 'HIGH', mctsConsensus: m };
            }
        }
        catch (e) {
            log({ level: 'warn', source: 'codeGenerator', msg: `[MCTS] ${e.message}: falling back` });
        }
    }
    const spec = await mathematicianAgent(callChat, task, inputText, opts);
    const jsTask = (async () => {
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
                if (/killed|oom|timeout/i.test(jsError) && a === 0) {
                    const constrained = task + '\nPrevious run hit OOM/timeout. Use O(N^2) or better.';
                    jsCode = await engineerAgent(callChat, await mathematicianAgent(callChat, constrained, inputText, opts), constrained, inputText, 'javascript', opts);
                }
                else if (a < max - 1) {
                    jsCode = await fixCodeRuntime(callChat, task, jsCode, 'javascript', jsError, opts);
                }
            }
        }
        return { jsResult, jsError, jsCode };
    })();
    const pyTask = (async () => {
        if (!PYTHON_BIN)
            return { pyResult: null, pyError: '', pyCode: '' };
        let pyCode = await engineerAgent(callChat, spec, task, inputText, 'python', opts);
        let pyResult = null;
        let pyError = '';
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
        return { pyResult, pyError, pyCode };
    })();
    const [{ jsResult, jsError, jsCode }, { pyResult, pyError, pyCode }] = await Promise.all([jsTask, pyTask]);
    if (jsResult === null) {
        if (pyResult !== null)
            return { result: pyResult, jsResult: null, pyResult, sandboxValidated: false, disagreement: null };
        throw new Error(`Both implementations failed. JS: ${jsError || 'no result'}; Python: ${pyError || 'unavailable'}`);
    }
    const disagree = pyResult !== null && !compareResults(jsResult, pyResult);
    let validated = pyResult !== null && !disagree;
    if (validated && Array.isArray(opts.differentialFuzz) && opts.differentialFuzz.length) {
        const fuzz = await differentialFuzz(jsCode, pyCode, opts.differentialFuzz);
        if (!fuzz.ok && fuzz.mismatch) {
            validated = false;
            log({ level: 'warn', source: 'codeGenerator', msg: `[FUZZ] mismatch on ${JSON.stringify(fuzz.mismatch.shrunkInput ?? fuzz.mismatch.input)}: JS=${fuzz.mismatch.js} PY=${fuzz.mismatch.py}` });
        }
    }
    const result = disagree ? jsResult : (pyResult !== null ? await reconcileResults(jsResult, pyResult) : jsResult);
    return { result, jsResult, pyResult, sandboxValidated: validated, disagreement: disagree ? { js: jsResult, py: pyResult } : null };
}
