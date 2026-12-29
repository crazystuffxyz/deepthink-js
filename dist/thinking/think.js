// thinking/think.ts
// parallel-probe internal reasoning. N independent ANSWER-PRODUCING probes
// on an identical prefix (KV cache shared — one prompt-eval), then selection:
// majority vote when ≥2 probes agree (skip synthesis), synthesis fallback
// when they disagree. every probe ends with "ANSWER: " so the wave yields
// N candidate answers — the self-consistency signal (Wang et al. 2022).
//
// research basis: on equal token budgets, independent sampling scales better
// than dependent sampling; verifier-guided search + self-consistency decoding
// is the frontier recipe (o1/o3, GPT-5.6 Sol consensus ladder); the probe
// techniques are the high-IQ moves that measurably move hard reasoning —
// chunking/working-memory offloading (Miller/Cowan), invariants (Engel),
// instantiation/pattern-mining (Ramanujan), System-2 disconfirmation
// (Kahneman & Klein), backward verification (RCoT), constraint relaxation
// (Duncker), analogical transfer (Gick & Holyoak).
//
// bodies are deliberately COMPACT: gemma writes verbose LaTeX and burns the
// whole output budget on long instructions — a 1-2 line nudge per technique
// is what actually lets it finish with the ANSWER line (tested).
import { analyzeTrajectory, combineFallbackSignals } from './confidenceDynamics.js';
import { canonicalAnswer, coRefineAction, extractFinalAnswer, groupByAnswer, selectWinner, vgSearchSelect } from './sets.js';
// probes are fire-and-forget internal reasoning: hard output cap keeps
// gemma from writing an essay per probe (it ignores "be concise").
// num_predict (ollama-native) — max_tokens is ignored by the ollama client.
// 1000: gemma's reasoning length is stochastic (300-700 tokens on AIME) —
// a 500 cap truncated the verbose samples before the ANSWER line, killing
// the consensus vote. the wave is parallel, so the cap only bounds the
// slowest probe, not the sum.
const PROBE_OPTS = { think: true, autoSystemPrompt: false, options: { num_predict: 1000 } };
// the coordinator reads every probe document, so its cap sits above one probe's
const SYNTH_NUM_PREDICT = 2000;
const THINK_SYS = 'You are performing INTERNAL REASONING ONLY. Be short and concise.';
// the answer contract: "at most 10 lines" + "mandatory" is the phrasing
// that actually makes gemma finish with the ANSWER line (tested). the
// CONFIDENCE line feeds the weighted vote — a confident probe outweighs
// a hand-wavy one, so a 2/3 vote of unsure probes can't beat 1 sure probe.
const ANSWER_LINE = 'Keep the reasoning tight (at most 10 lines). Then end with "ANSWER: <value>" and "CONFIDENCE: <0 to 1>" — both lines are mandatory and must be the last two lines.';
const CONF_RE = /CONFIDENCE\s*:\s*(\d+(?:\.\d+)?|\.\d+)\s*(%)?/i;
const SCRATCHPAD_BODY = 'Use a structured scratchpad: KNOWN FACTS, GOAL, CONSTRAINTS, STEPS. Keep at most 5 live quantities; ' +
    'compress fully-verified sub-results into named chunks and refer to them by name. Verify the result against every constraint.';
const COMPUTE_BODY = 'If computational (probability, counting, arithmetic, any numeric quantity): COMPUTE explicitly — ' +
    'enumerate the sample space, set up equations, evaluate with real numbers. No symmetry/intuition ' +
    'shortcuts. If not computational, state the exact formula/procedure and apply it.';
const STRATEGY_BODY = 'Name 3 candidate strategies (invariants, extremal principle, working backwards, special cases, symmetry, ' +
    'pigeonhole, parity, reformulation, induction, contradiction, case analysis, generating functions, ' +
    'inclusion-exclusion). Pick the best for THIS problem and EXECUTE it fully. If computational, name the ' +
    'algorithm class (DP, greedy, search, number theory) and apply it.';
const BACKWARD_BODY = 'Solve, then BACKWARD-VERIFY: reconstruct the problem from your solution and diff against the actual ' +
    'statement. Flag misread/missed/added constraints and ignored edge cases (zero, negatives, boundaries). ' +
    'Fix any error you find.';
const INVARIANT_BODY = 'Search for an INVARIANT: a quantity preserved by every allowed operation (parity, sum, alternating sum, ' +
    'product, mod residue, count of a color class, orientation). Evaluate at initial vs goal state — differing ' +
    'values prove impossibility. Also try a MONOVARIANT (strictly monotone measure) to prove termination. Use it to solve.';
const INSTANTIATE_BODY = 'Generate data first: instantiate the smallest concrete cases (n=1,2,3,4,5 or specific values), compute ' +
    'each fully, pattern-mine (sequence, periodicity, recurrence, closed form, symmetry). State a labeled ' +
    'conjecture, verify against ALL cases plus one new case, then prove it.';
const SYSTEM2_BODY = 'Two passes. PASS 1: immediate answer labeled HYPOTHESIS with confidence %. PASS 2: assume it is wrong — ' +
    'build the strongest refutation (edge case, reasoning error). Re-derive load-bearing steps slowly. ' +
    'Deliver the survivor with the refutation documented.';
const CODE_BODY = 'Write a Python script that computes the answer (sympy/fractions for exact arithmetic), one step per line, ' +
    'printing the final answer as its last line. Do NOT compute it yourself. Then reason about what it would ' +
    'output and give the final answer.';
const CONSTRAINT_BODY = 'Question your constraints: list every one, mark GIVEN vs ASSUMED. RELAX one ASSUMED constraint and solve ' +
    'the relaxed problem (often dramatically easier, reveals the mechanism). Re-impose: does the solution ' +
    'adapt? Also try ADDING structure. Use the insight to solve.';
const ANALOGY_BODY = 'Find an analog from a DIFFERENT domain (physics, games, programming, everyday life) with the same ' +
    'STRUCTURE. Build an explicit mapping table; discard if any relation breaks. Translate the solution back, ' +
    'verify against constraints, extract the ABSTRACT SCHEMA, use it to solve.';
// base roster by depth: easy 3, medium 5, hard 7. all answer-producing.
const BASE = {
    1: [
        { tag: 'scratchpad', body: SCRATCHPAD_BODY },
        { tag: 'compute', body: COMPUTE_BODY },
        { tag: 'strategy', body: STRATEGY_BODY }
    ],
    2: [
        { tag: 'scratchpad', body: SCRATCHPAD_BODY },
        { tag: 'compute', body: COMPUTE_BODY },
        { tag: 'strategy', body: STRATEGY_BODY },
        { tag: 'backward', body: BACKWARD_BODY },
        { tag: 'invariant', body: INVARIANT_BODY }
    ],
    3: [
        { tag: 'scratchpad', body: SCRATCHPAD_BODY },
        { tag: 'compute', body: COMPUTE_BODY },
        { tag: 'strategy', body: STRATEGY_BODY },
        { tag: 'backward', body: BACKWARD_BODY },
        { tag: 'invariant', body: INVARIANT_BODY },
        { tag: 'instantiate', body: INSTANTIATE_BODY },
        { tag: 'system2', body: SYSTEM2_BODY }
    ]
};
// conditional probes — the caller adds them via flags (code when the input
// is computational, constraint/analogy when it is hard).
const EXTRA = {
    code: { tag: 'code', body: CODE_BODY },
    constraint: { tag: 'constraint', body: CONSTRAINT_BODY },
    analogy: { tag: 'analogy', body: ANALOGY_BODY }
};
// full 10-paradigm roster for explicit probe counts (same names/order as sets.ts)
const FULL_ROSTER = [
    ...BASE[3],
    EXTRA.code,
    EXTRA.constraint,
    EXTRA.analogy
];
// extended temperature schedule for explicit probe counts; first 7 match TEMPS
const PROBE_TEMPS = [0.3, 0.5, 0.7, 0.9, 0.6, 0.8, 0.4, 0.2, 0.55, 0.75];
const VERIFY_SYS = 'You are an Independent Verifier. You see ONLY the claimed answer, never the reasoning. Solve the problem ' +
    'yourself from scratch and judge whether the claim is correct. If it is wrong, or you cannot confirm it, ' +
    'mark it unverified and state the specific flaw. Output ONLY valid JSON: {"verified": true|false, "feedback": "..."}';
const SYNTH_SYS = 'You are the internal reasoning coordinator. Below are independent solution attempts of the same ' +
    'problem, each produced by a separate reasoning pass. Consolidate them into ONE coherent reasoning ' +
    'document.\n\n' +
    'SCORING: for each pass, judge whether its reasoning is sound (correct math, no misread constraints, ' +
    'no logical leaps). Base the final document on the SOUND passes. Explicitly flag or discard unsound ones ' +
    'and say why. If passes disagree on a number, recompute the disputed step yourself and keep the correct ' +
    'value. State which pass you are trusting and why.\n\n' +
    'Be concise — no preamble, no repetition of what the passes already agree on. ' +
    ANSWER_LINE;
/** pull the LAST ANSWER: line out of a probe response */
function extractAnswer(text) {
    if (!text)
        return null;
    let last = null;
    const re = /ANSWER\s*:\s*/gi;
    for (let m = re.exec(text); m; m = re.exec(text)) {
        const rest = text.slice(m.index + m[0].length);
        const end = rest.search(/ANSWER\s*:|[\r\n]/i);
        const v = (end === -1 ? rest : rest.slice(0, end)).trim();
        if (v)
            last = v;
    }
    if (last)
        return last;
    // bracket-only replies: the final non-empty line ending in [value]
    const lines = text.trim().split('\n').map(l => l.trim()).filter(Boolean);
    const b = lines.length ? lines[lines.length - 1].match(/\[([^\]]+)\]\s*$/) : null;
    return b ? b[1].trim() : null;
}
/** pull the CONFIDENCE line (0-1 weight or a percentage); missing → neutral 0.5 */
function extractConfidence(text) {
    if (!text)
        return 0.5;
    const m = text.match(CONF_RE);
    if (!m)
        return 0.5;
    let v = parseFloat(m[1]);
    if (!isFinite(v))
        return 0.5;
    // "85%" or "85" is a percentage, not a weight
    if (m[2] || v > 1)
        v /= 100;
    return Math.min(Math.max(v, 0), 1);
}
/** loose equality for answer grouping: case, whitespace, trailing period */
function normAnswer(s) {
    return String(s).trim().toLowerCase().replace(/[.\s]+$/g, '').replace(/\s+/g, ' ');
}
function clamp01(x) {
    if (!Number.isFinite(x))
        return 0;
    return Math.min(1, Math.max(0, x));
}
// per-probe metric multiplier: trajectory shape times worst group; 1 without logprobs
function metricFactor(metrics) {
    if (!metrics)
        return 1;
    return (0.5 + 0.5 * clamp01(metrics.consilience)) * (0.5 + 0.5 * clamp01(metrics.lowestGroupConf));
}
// divide by the wave's mean multiplier so vote totals stay on the verbal
// confidence scale: three agreeing 0.9s still total 2.7 with or without logprobs
function waveMeanFactor(items) {
    if (!items.length)
        return 1;
    let sum = 0;
    for (const w of items)
        sum += metricFactor(w.metrics);
    const mean = sum / items.length;
    return mean > 0 ? mean : 1;
}
// logprob-less weight: decision-model soundness blended with verbal confidence
function fallbackWeight(conf, soundness) {
    return combineFallbackSignals({ soundness, verbalConfidence: conf }).score;
}
function wantsLogprobs(opts) {
    const o = (opts.options || {});
    if (opts.collectLogprobs === false || o.collectLogprobs === false)
        return false;
    if (opts.collectLogprobs === true)
        return true;
    const prov = String(opts.provider || '').toLowerCase();
    return prov !== 'claude' && prov !== 'anthropic' && prov !== 'gemini' && prov !== 'google' && prov !== 'gemini-web' && prov !== 'perplexity';
}
// content chunks become thinking tokens until native thinking shows up
function makeThinkingSink(userOnChunk, nativeHint) {
    let native = nativeHint;
    return (chunk, meta) => {
        if (meta?.kind === 'thinking') {
            native = true;
            if (!chunk)
                return;
            try {
                userOnChunk(chunk, { kind: 'thinking' });
            }
            catch { /* callback must not kill probes */ }
            return;
        }
        if (!chunk || native)
            return;
        try {
            userOnChunk(chunk, { kind: 'thinking' });
        }
        catch { /* same */ }
    };
}
function parseVerifyReply(text) {
    const t = String(text || '');
    const m = t.match(/\{[\s\S]*\}/);
    if (m) {
        try {
            const j = JSON.parse(m[0]);
            const verified = j.verified === true || j.verdict === true || (typeof j.verdict === 'string' && /^(yes|sound|ok)$/i.test(j.verdict));
            const fb = typeof j.feedback === 'string' && j.feedback.trim()
                ? j.feedback.trim()
                : typeof j.flaw === 'string' && j.flaw.trim()
                    ? j.flaw.trim()
                    : typeof j.reason === 'string' && j.reason.trim()
                        ? j.reason.trim()
                        : null;
            return { verified, feedback: verified ? null : fb };
        }
        catch { /* fall through to regex */ }
    }
    const vm = /\bverified\b\s*[:=]\s*(true|false|yes|no)/i.exec(t);
    const verified = !!vm && /^(true|yes)$/i.test(vm[1]);
    if (verified)
        return { verified: true, feedback: null };
    const reason = t.trim().slice(0, 200);
    return { verified: false, feedback: reason || 'verifier rejected the answer' };
}
async function blindVerify(callChat, inputText, cand, opts) {
    if (cand.sandboxOk === true)
        return { verified: true, feedback: null };
    const custom = opts.verifyCandidate;
    if (typeof custom === 'function') {
        try {
            const r = await custom(cand.text, cand.answer);
            if (typeof r === 'boolean')
                return { verified: r, feedback: r ? null : 'verifier rejected the answer' };
            const obj = (r || {});
            return { verified: obj.verified === true, feedback: obj.feedback ? String(obj.feedback) : null };
        }
        catch (err) {
            if (opts.signal?.aborted)
                throw err;
            return { verified: false, feedback: null };
        }
    }
    const rawOpts = (opts.options || {});
    const verifyOpts = { ...rawOpts, temperature: 0.1, num_predict: 250 };
    delete verifyOpts.logprobs;
    delete verifyOpts.top_logprobs;
    try {
        const r = await callChat([
            { role: 'system', content: VERIFY_SYS },
            { role: 'user', content: `Problem:\n${inputText}\n\nClaimed answer:\n${cand.answer ?? '(none)'}\n\nVerdict:` }
        ], false, null, { ...opts, think: false, autoSystemPrompt: false, samplingProfile: 'verify', _phase: 'sets_verify', _depth: 1, options: verifyOpts });
        return parseVerifyReply(r.content || '');
    }
    catch (err) {
        if (opts.signal?.aborted)
            throw err;
        return { verified: false, feedback: null };
    }
}
function refineDef(current, action, used) {
    if (action === 'RETHINK') {
        return FULL_ROSTER.find((p) => p.tag === current.tag) || { tag: current.tag, body: current.body || '' };
    }
    const unused = FULL_ROSTER.find((p) => !used.has(p.tag));
    if (unused)
        return unused;
    const idx = FULL_ROSTER.findIndex((p) => p.tag === current.tag);
    return FULL_ROSTER[(idx + 1 + FULL_ROSTER.length) % FULL_ROSTER.length];
}
async function probe(callChat, systemContent, userContent, opts, onChunk = null) {
    const r = await callChat([
        { role: 'system', content: systemContent },
        { role: 'user', content: userContent }
    ], typeof onChunk === 'function', onChunk, {
        ...opts,
        ...PROBE_OPTS,
        // PROBE_OPTS sets the default cap; the synthesis pass overrides num_predict
        options: { ...PROBE_OPTS.options, ...(opts.options || {}) }
    });
    // gemma's thinking mode routes the whole response into `thinking` and
    // leaves `content` empty when the task says "internal reasoning only" —
    // the probe's deliverable IS that internal stream, so fall back to it.
    const text = ((r.content || '').trim() || (r.thinking || '').trim());
    const logprobs = Array.isArray(r.logprobs) && r.logprobs.length ? r.logprobs : null;
    return { text, logprobs };
}
export async function runThink(callChat, inputText, depth, opts) {
    const results = {};
    // probes inherit opts.signal through the spread; abort stops the later waves
    const signal = opts.signal;
    const aborted = () => !!signal?.aborted;
    if (depth <= 0 || aborted())
        return results;
    const level = Math.min(Math.max(depth, 1), 3);
    // evolved guidance rides into the probes: the trained techniques are
    // reasoning moves, exactly what a probe should try. it's system-content,
    // so the KV-cache sharing across probes is preserved.
    const guide = opts.evolvedGuide || '';
    const domainList = Array.isArray(opts.probeDomains)
        ? opts.probeDomains.filter((d) => typeof d === 'string' && d.trim().length > 0).slice(0, 4)
        : [];
    const domainHint = domainList.length ? `\n\nLikely domain: ${domainList.join(', ')}. Lean on techniques built for it.` : '';
    const probeSys = (p) => `${THINK_SYS}\n${p.body}\n\n${ANSWER_LINE}` + domainHint + (guide ? `\n\nAlso apply these techniques to your reasoning:\n${guide}` : '');
    const probeCountRaw = Number(opts.probeCount);
    const probeCount = Number.isFinite(probeCountRaw) && probeCountRaw > 0 ? Math.floor(probeCountRaw) : 0;
    const refineRaw = Number(opts.refineRounds);
    const refineRounds = Number.isFinite(refineRaw) && refineRaw > 0 ? Math.floor(refineRaw) : 0;
    const probeNumPredictRaw = Number(opts.probeNumPredict);
    const probeNumPredict = Number.isFinite(probeNumPredictRaw) && probeNumPredictRaw > 0 ? Math.floor(probeNumPredictRaw) : 0;
    const setsActive = opts.sets === true || opts.useSets === true;
    const collectLogprobs = wantsLogprobs(opts);
    const userOnChunk = typeof opts.onChunk === 'function' ? opts.onChunk : null;
    const nativeHint = opts.nativeThinking === true;
    const analyzeOpts = typeof opts.difficulty === 'number' && Number.isFinite(opts.difficulty) ? { difficulty: opts.difficulty } : {};
    const probeSoundness = typeof opts.probeSoundness === 'number' && Number.isFinite(opts.probeSoundness)
        ? opts.probeSoundness
        : (typeof opts.soundness === 'number' && Number.isFinite(opts.soundness) ? opts.soundness : null);
    const sandboxCheck = typeof opts.sandboxCheck === 'function' ? opts.sandboxCheck : null;
    const baseWeight = (conf, metrics) => metrics ? conf : fallbackWeight(conf, probeSoundness);
    const baseOpts = collectLogprobs
        ? { ...opts, options: { ...(opts.options || {}), logprobs: true, top_logprobs: 5 } }
        : { ...opts };
    // conditional probes: code when computational, constraint when hard,
    // analogy when hard AND not computational (novel-reasoning problems).
    let roster;
    if (probeCount > 0) {
        roster = Array.from({ length: probeCount }, (_, i) => FULL_ROSTER[i % FULL_ROSTER.length]);
    }
    else {
        roster = [...BASE[level]];
        if (opts.codeProbe)
            roster.push(EXTRA.code);
        if (opts.hard)
            roster.push(EXTRA.constraint);
        if (opts.hard && !opts.codeProbe)
            roster.push(EXTRA.analogy);
    }
    const probeCallOpts = (temperature) => ({
        ...baseOpts,
        options: {
            ...(baseOpts.options || {}),
            temperature,
            ...(probeNumPredict ? { num_predict: probeNumPredict } : {})
        }
    });
    // wave 1: all probes in parallel — identical prefix, KV cache shared.
    // temperature SWEEP across probes (0.3 → 0.9): diverse sampling shows
    // sampling diversity beats raw count — identical temps collapse onto the
    // same error path. independent draws, not a chain.
    const TEMPS = [0.3, 0.5, 0.7, 0.9, 0.6, 0.8, 0.4];
    const runWave = async (defs, temps = TEMPS) => {
        const settled = await Promise.allSettled(defs.map((p, i) => {
            const temp = temps[i % temps.length];
            const sink = userOnChunk ? makeThinkingSink(userOnChunk, nativeHint) : null;
            return probe(callChat, probeSys(p), inputText, probeCallOpts(temp), sink);
        }));
        const out = [];
        settled.forEach((r, i) => {
            if (r.status !== 'fulfilled' || !r.value || !r.value.text)
                return;
            const temp = temps[i % temps.length];
            const logprobs = r.value.logprobs;
            const metrics = logprobs ? analyzeTrajectory(logprobs, analyzeOpts) : null;
            out.push({ tag: defs[i].tag, text: r.value.text, temperature: temp, logprobs, metrics });
        });
        return out;
    };
    let wave = await runWave(roster, probeCount > 0 ? PROBE_TEMPS : TEMPS);
    if (aborted())
        return results;
    let consensus = null;
    let agreement = 0;
    let answers = [];
    let consensusText;
    let setsReason = null;
    let setsWinner = null;
    let setsSettled = false;
    let analysisText = null;
    if (setsActive && wave.length) {
        const cands = [];
        const verbal = new Map();
        const baseByCand = new Map();
        const factorByCand = new Map();
        const reweigh = () => {
            const mean = waveMeanFactor(wave);
            for (const c of cands) {
                c.confidence = (baseByCand.get(c) ?? c.confidence) * ((factorByCand.get(c) ?? 1) / mean);
            }
        };
        const pushCand = (w) => {
            const conf = extractConfidence(w.text);
            const base = baseWeight(conf, w.metrics);
            const c = {
                index: cands.length,
                paradigm: w.tag,
                temperature: w.temperature,
                text: w.text,
                answer: extractAnswer(w.text) ?? extractFinalAnswer(w.text),
                confidence: base,
                metrics: w.metrics,
                verified: undefined,
                feedback: null
            };
            verbal.set(c, conf);
            baseByCand.set(c, base);
            factorByCand.set(c, metricFactor(w.metrics));
            cands.push(c);
            reweigh();
            return c;
        };
        for (const w of wave)
            pushCand(w);
        if (sandboxCheck) {
            // ground-truth stamp on the top distinct answers only; two runs max
            const ranked = cands.filter((c) => c.answer).sort((a, b) => b.confidence - a.confidence);
            const seen = new Set();
            let runs = 0;
            for (const c of ranked) {
                if (runs >= 2)
                    break;
                const key = canonicalAnswer(c.answer);
                if (seen.has(key))
                    continue;
                seen.add(key);
                runs++;
                let ok = null;
                try {
                    const r = await sandboxCheck({ tag: c.paradigm, answer: c.answer, text: c.text });
                    ok = typeof r === 'boolean' ? r : null;
                }
                catch (err) {
                    if (aborted())
                        throw err;
                    ok = null;
                }
                c.sandboxOk = ok;
            }
            if (aborted())
                return results;
        }
        const select = () => {
            let pool = vgSearchSelect(cands, { discardBottomFraction: 0.25 });
            // grounded candidates outrank verbal confidence; never let pruning drop one
            const grounded = cands.filter((c) => c.sandboxOk === true);
            if (grounded.length && !grounded.some((c) => pool.includes(c)))
                pool = [...pool, ...grounded];
            return pool.length ? selectWinner(pool) : null;
        };
        let sel = select();
        const settled = (s) => {
            if (!s)
                return true;
            if (s.reason === 'sandbox')
                return true;
            if (s.reason !== 'unanimous')
                return false;
            return groupByAnswer(cands).length <= 1;
        };
        if (sel) {
            for (let round = 0; round < refineRounds; round++) {
                if (aborted() || !sel)
                    break;
                if (settled(sel))
                    break;
                const cand = sel.winner;
                if (cand.verified === true)
                    break;
                const vr = cand.verified === false && cand.feedback
                    ? { verified: false, feedback: cand.feedback }
                    : await blindVerify(callChat, inputText, cand, baseOpts);
                if (aborted())
                    break;
                if (vr.verified) {
                    cand.verified = true;
                    cand.feedback = null;
                    break;
                }
                cand.verified = false;
                cand.feedback = vr.feedback || cand.feedback || 'verifier could not confirm the answer';
                const action = coRefineAction({
                    verified: false,
                    confidence: cand.confidence,
                    round,
                    maxRounds: refineRounds,
                    flawedFeedback: cand.feedback
                });
                if (action === 'HALT')
                    break;
                const usedTags = new Set(cands.map((c) => c.paradigm));
                const def = refineDef({ tag: cand.paradigm }, action, usedTags);
                const temp = action === 'RETHINK' ? 0.3 : PROBE_TEMPS[(round + 3) % PROBE_TEMPS.length];
                const sink = userOnChunk ? makeThinkingSink(userOnChunk, nativeHint) : null;
                let res = null;
                try {
                    res = await probe(callChat, probeSys(def), `${inputText}\n\nA previous attempt (paradigm: ${cand.paradigm}) was rejected by a verifier with this exact flaw:\n${cand.feedback}\n\nFix this flaw and re-derive carefully.`, probeCallOpts(temp), sink);
                }
                catch (err) {
                    if (opts.signal?.aborted)
                        throw err;
                    res = null;
                }
                if (!res || !res.text)
                    break;
                const metrics = res.logprobs ? analyzeTrajectory(res.logprobs, analyzeOpts) : null;
                const wi = { tag: def.tag, text: res.text, temperature: temp, logprobs: res.logprobs, metrics };
                wave.push(wi);
                pushCand(wi);
                sel = select();
            }
            if (sel) {
                const w = sel.winner;
                const raw = w.answer ?? extractAnswer(w.text) ?? extractFinalAnswer(w.text) ?? '';
                if (raw) {
                    consensus = normAnswer(raw);
                    const groups = groupByAnswer(cands);
                    const key = canonicalAnswer(raw);
                    const winGroup = groups.find((g) => g.answer === key);
                    const totalW = groups.reduce((s, g) => s + g.weight, 0);
                    agreement = winGroup && totalW > 0 ? winGroup.weight / totalW : 0;
                    const texts = winGroup ? winGroup.members.map((m) => m.text).filter(Boolean) : [w.text].filter(Boolean);
                    if (texts.length)
                        consensusText = texts.join('\n\n---\n\n');
                }
                setsReason = sel.reason;
                setsWinner = w.paradigm;
                answers = cands.map((c) => ({
                    tag: c.paradigm,
                    answer: c.answer,
                    conf: verbal.get(c) ?? c.confidence,
                    weight: c.confidence,
                    metrics: c.metrics ?? null,
                    temperature: c.temperature
                }));
                setsSettled = true;
            }
        }
    }
    if (!setsSettled || consensus == null) {
        const tally = (texts) => {
            const mean = waveMeanFactor(texts);
            const votes = texts.map((w) => {
                const conf = extractConfidence(w.text);
                return {
                    tag: w.tag,
                    answer: extractAnswer(w.text),
                    conf,
                    weight: baseWeight(conf, w.metrics) * (metricFactor(w.metrics) / mean),
                    metrics: w.metrics,
                    temperature: w.temperature
                };
            });
            const groups = new Map();
            let validWeight = 0; // probes with no ANSWER line carry no weight
            for (const a of votes) {
                if (!a.answer)
                    continue;
                const weight = a.weight ?? a.conf ?? 0;
                validWeight += weight;
                const k = normAnswer(a.answer);
                const g = groups.get(k) || { w: 0, n: 0 };
                g.w += weight;
                g.n++;
                groups.set(k, g);
            }
            return { votes, groups, validWeight };
        };
        const pickWinner = (groups, validWeight) => {
            let best = '';
            let bestW = 0;
            for (const [k, g] of groups)
                if (g.w > bestW) {
                    bestW = g.w;
                    best = k;
                }
            if (bestW < 2)
                return { consensus: null, agreement: 0 };
            return { consensus: best, agreement: validWeight > 0 ? bestW / validWeight : 0 };
        };
        let { votes, groups, validWeight } = tally(wave);
        let vote = pickWinner(groups, validWeight);
        // a lone probe cannot reach the pair threshold; its answer is the candidate
        if (probeCount === 1 && !vote.consensus) {
            const lone = votes.find((v) => v.answer);
            if (lone && lone.answer) {
                vote = { consensus: normAnswer(lone.answer), agreement: 1 };
            }
        }
        // depth-1 escalation: only when wave 1 produced no consensus. the easy
        // probes disagree → add the depth-2 extras (backward, invariant) and
        // re-select. cheap second wave, same cache.
        if (probeCount === 0 && level === 1 && !vote.consensus && !aborted()) {
            const extras = BASE[2].filter((p) => !roster.some((q) => q.tag === p.tag));
            if (extras.length) {
                const more = await runWave(extras);
                wave = [...wave, ...more];
                ({ votes, groups, validWeight } = tally(wave));
                vote = pickWinner(groups, validWeight);
            }
        }
        consensus = vote.consensus;
        agreement = vote.agreement;
        answers = votes;
        const chunks = wave.map((w) => `${w.tag.toUpperCase()}:\n${w.text}`);
        if (!chunks.length || aborted())
            return results; // every probe died; degrade to no think ctx
        // wave 2: synthesis ONLY when probes disagree (hard case). lower temp for
        // fidelity; the cap covers every probe document, so it sits above one probe's.
        if (!consensus && !aborted()) {
            const synthRes = await probe(callChat, SYNTH_SYS, `Problem:\n${inputText}\n\nIndependent passes:\n\n${chunks.join('\n\n')}\n\nCONSOLIDATED:`, { ...opts, options: { ...(opts.options || {}), temperature: 0.3, num_predict: SYNTH_NUM_PREDICT } });
            const synth = synthRes.text;
            if (synth) {
                chunks.push(`CONSOLIDATED:\n${synth}`);
                const sAns = extractAnswer(synth);
                if (sAns) {
                    // synthesis is the coordinator; it votes with full weight (it saw
                    // every pass, so its judgement outweighs any single probe).
                    answers.push({ tag: 'synthesis', answer: sAns, conf: 1, weight: 1, metrics: null, temperature: 0.3 });
                    validWeight += 1;
                    const k = normAnswer(sAns);
                    const g = groups.get(k) || { w: 0, n: 0 };
                    g.w += 1;
                    g.n++;
                    groups.set(k, g);
                    const v2 = pickWinner(groups, validWeight);
                    if (v2.consensus) {
                        consensus = v2.consensus;
                        agreement = v2.agreement;
                    }
                }
            }
        }
        // the winning group's actual reasoning; the caller hands it to an
        // external step-grader so a confidently-wrong consensus gets caught
        // before the final call commits to it. probe texts only; if the winner
        // is the synthesis pass itself, there's nothing to grade → null.
        if (consensus) {
            const winTags = answers.filter(a => a.answer && normAnswer(a.answer) === consensus).map(a => a.tag);
            const winTexts = wave.filter(w => winTags.includes(w.tag)).map(w => w.text).filter(Boolean);
            if (winTexts.length)
                consensusText = winTexts.join('\n\n---\n\n');
        }
        analysisText = chunks.join('\n\n');
    }
    if (!wave.length || aborted())
        return results;
    const probeMetrics = [];
    answers.forEach((a, i) => {
        if (!a.metrics)
            return;
        probeMetrics.push({
            ...a.metrics,
            tag: a.tag,
            index: i,
            answer: a.answer,
            confidence: a.conf ?? 0.5,
            weight: a.weight ?? a.conf ?? 0.5,
            temperature: a.temperature ?? 0
        });
    });
    results.analysis = analysisText ?? wave.map((w) => `${w.tag.toUpperCase()}:\n${w.text}`).join('\n\n');
    results.answers = answers;
    results.consensus = consensus;
    results.agreement = agreement;
    if (consensusText !== undefined)
        results.consensusText = consensusText;
    results.probeMetrics = probeMetrics;
    results.signalSource = probeMetrics.length
        ? 'logprobs'
        : (probeSoundness !== null ? 'decision_model' : 'heuristic');
    if (setsReason !== null)
        results.setsReason = setsReason;
    if (setsWinner !== null)
        results.setsWinner = setsWinner;
    return results;
}
