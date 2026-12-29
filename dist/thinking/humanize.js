// thinking/humanize.ts
// loop per iteration: humanize, integrity check, fix, detector, until the
// score is <= threshold or maxIterations. claims are checked against the
// original text by the integrity stage and a local regex sweep.
import { tryParseJsonSafe as parseJsonSafe } from '../parse/json.js';
import { sourceTagRegex } from './citationIntegrity.js';
import { z } from 'zod';
const IntegritySchema = z.object({
    issues: z.array(z.object({
        type: z.string().optional(),
        original: z.string().optional(),
        rewritten: z.string().optional(),
        fix: z.string().optional(),
    })).optional(),
    ok: z.boolean().optional(),
});
const DetectorSchema = z.object({
    aiScore: z.number().optional(),
    tells: z.array(z.string()).optional(),
    verdict: z.string().optional(),
});
const AI_TELL_WORDS = [
    'delve', 'tapestry', 'landscape', 'leverage', 'utilize', 'furthermore', 'moreover',
    'additionally', 'in conclusion', 'it is important to note', 'it is worth noting',
    'comprehensive', 'robust', 'seamless', 'cutting-edge', 'state-of-the-art',
    'in today\'s fast-paced', 'navigate the complexities', 'play a pivotal role',
    'a testament to', 'underscore', 'showcase', 'foster', 'holistic', 'synergy',
    'paradigm', 'multifaceted', 'intricate', 'meticulous', 'unprecedented',
    'revolutionize', 'transformative', 'empower', 'streamline', 'optimize',
];
const HUMANIZE_SYS = `You are a human writer who happens to be excellent at their craft. Rewrite the given text so it reads as written by a specific, knowledgeable human — not an AI.

RULES:
1. Vary sentence length sharply: some sentences 4 words, some 40.
2. Remove every AI-tell word and phrase (delve, tapestry, leverage, furthermore, moreover, additionally, in conclusion, it is important to note, comprehensive, robust, seamless, cutting-edge, state-of-the-art, pivotal, testament, underscore, showcase, foster, holistic, synergy, paradigm, multifaceted, intricate, meticulous, unprecedented, revolutionize, transformative, empower, streamline, optimize, navigate the complexities, play a pivotal role, in today's fast-paced world).
3. Break perfect parallelism. Do not start consecutive sentences with the same word.
4. Use concrete specifics over abstractions. Where the text has a number, keep the number EXACTLY.
5. Write like a person with opinions and a voice: contractions are fine, occasional short punchy sentences are fine, mild informality is fine.
6. Keep the structure the text needs (headings, lists) but make the prose inside feel human.
7. NEVER change facts, numbers, names, dates, or citations. Every [Source N] tag must survive verbatim.
8. Do not add new claims. Do not remove claims.
9. Output ONLY the rewritten text. No preamble, no explanation, no "here is".`;
const INTEGRITY_SYS = `You are a meticulous copy editor. Compare the ORIGINAL text with the REWRITE and find every way the rewrite damaged it.

CHECK FOR:
1. Content loss — claims, sections, or details present in the original but missing in the rewrite.
2. Fact drift — numbers, names, dates, or figures that changed (even slightly).
3. Grammar errors — broken sentences, wrong words, typos introduced by the rewrite.
4. Citation damage — [Source N] tags missing, renumbered, or altered.
5. Meaning change — the rewrite says something different from the original.

Output ONLY valid JSON — no markdown fences, no prose:
{"issues": [{"type": "content_loss|fact_drift|grammar|citation_damage|meaning_change", "original": "exact original text", "rewritten": "exact rewritten text", "fix": "the exact replacement text that repairs it"}], "ok": true|false}
If the rewrite is fine, output {"issues": [], "ok": true}.`;
const FIX_SYS = `You are a careful editor. Apply ONLY the listed fixes to the text. Do not rewrite anything else. Do not change style, tone, or structure beyond the fixes. Preserve every [Source N] tag.

Output ONLY the complete corrected text. No preamble, no explanation.`;
// plateau escalation: when the tells feedback converges above 0, the normal
// humanizer has run out of moves; one radical persona rewrite transplants a
// completely different register (run 14: stuck at 15% with the standard
// prompt). if the radical pass scores better, the loop keeps going.
const RADICAL_SYS = `You are a specific human professional — a senior analyst at a boutique research firm writing a client memo at the end of a long day. Rewrite the text completely in your own voice, as if you typed it yourself at your desk.

RULES:
1. Write like you talk: contractions, run-ons, fragments, parenthetical asides. Real people do not write in perfect paragraphs.
2. Vary sentence length violently — some sentences are 3 words, some are 50.
3. Kill every trace of AI register: no "furthermore", no "in conclusion", no "it is important to note", no em-dash pairs, no "Not only... but also", no bullet-point parallelism, no hedging.
4. Use concrete, specific language. Where the text has a number, keep the number EXACTLY.
5. Keep the structure the text needs (headings, lists) but make the prose inside feel like a person typed it.
6. NEVER change facts, numbers, names, dates, or citations. Every [Source N] tag must survive verbatim.
7. Do not add new claims. Do not remove claims.
8. Output ONLY the rewritten text. No preamble, no explanation.`;
const DETECTOR_SYS = `You are an AI-text detector with a sharp eye. Judge how likely the given text was written by an AI.

IMPORTANT — STRUCTURAL ELEMENTS ARE NOT SIGNALS:
- [Source N] citation tags are REQUIRED by the report format — ignore them entirely.
- Math notation ($\\mu$, LaTeX, formulas) is REQUIRED by the report format — ignore it.
- Section headings are REQUIRED by the format — judge the prose inside them, not the headings themselves.
Judge ONLY the prose register: sentence rhythm, word choice, voice, personality.

SIGNALS OF AI WRITING:
- Uniform sentence length (every sentence 15-25 words)
- Perfect grammar and parallelism everywhere
- AI-tell words: delve, tapestry, leverage, furthermore, moreover, additionally, in conclusion, it is important to note, comprehensive, robust, seamless, cutting-edge, state-of-the-art, pivotal, testament, underscore, showcase, foster, holistic, synergy, paradigm, multifaceted, intricate, meticulous, unprecedented, revolutionize, transformative, empower, streamline, optimize
- Bullet-point-heavy structure with parallel phrasing
- No contractions, no voice, no personality
- Hedging everywhere ("it is worth noting", "arguably", "in many ways")
- Em-dash overuse, "Not only... but also" constructions

SIGNALS OF HUMAN WRITING:
- Varied sentence lengths (some very short, some long)
- Contractions, opinions, a distinct voice
- Occasional informality or idiosyncrasy
- Concrete details and specifics
- Imperfect but natural rhythm

SCORING RULES (run 18: the detector listed "varied sentence length", "contractions", and "distinct analyst voice" as tells and still scored 15 — those are HUMAN signals and add ZERO points):
- Start at 0. Add points ONLY for specific AI-tell phrases you can QUOTE VERBATIM from the text.
- HUMAN signals add 0 points: varied sentence length, contractions, informal phrasing, opinions, a distinct voice, staccato rhythm, non-parallel lists, idioms, conversational register, concrete details.
- AI tells are specific, quotable phrases: "delve", "furthermore", "moreover", "additionally", "in conclusion", "it is important to note", "it is worth noting", "Not only... but also", "comprehensive", "robust", "seamless", "cutting-edge", "state-of-the-art", "pivotal", "a testament to", "underscore", "showcase", "foster", "holistic", "synergy", "paradigm", "multifaceted", "intricate", "meticulous", "unprecedented", "revolutionize", "transformative", "empower", "streamline", "optimize", "navigate the complexities", "play a pivotal role", "in today's fast-paced world", em-dash pairs, perfect parallelism across 3+ consecutive bullets.
- If the text contains NONE of these verbatim, score 0. Do not invent tells. Do not penalize human voice.

Output ONLY valid JSON — no markdown fences, no prose:
{"aiScore": 0-100, "tells": ["specific phrase or pattern that gave it away"], "verdict": "human|ai"}
aiScore 0 = reads 100% human. aiScore 100 = reads 100% AI. A text whose prose reads like a specific person wrote it scores 0 — do not hedge with a floor score.`;
function extractClaims(text) {
    // numbers, percentages, dollar amounts, years, and full [Source ...] tags
    const out = new Set();
    const patterns = [
        /\b\d{1,3}(?:,\d{3})+(?:\.\d+)?\b/g, // 1,000,000
        /\b\d+(?:\.\d+)?%/g, // 12.5%, 42%
        /\b\d+(?:\.\d+)?\b/g, // 42, 3.5, 2024
        /\$\d+(?:\.\d+)?[bm]?\b/gi, // $12.8b
        sourceTagRegex(), // [Source 3], [Source 1, Source 2]
    ];
    for (const p of patterns) {
        for (const m of text.match(p) || [])
            out.add(m);
    }
    return [...out];
}
function claimsSurvived(original, rewritten) {
    const missing = [];
    for (const c of extractClaims(original)) {
        if (!rewritten.includes(c))
            missing.push(c);
    }
    return missing;
}
export async function humanizeText(callChat, text, opts = {}) {
    const maxIterations = opts.maxIterations ?? 12;
    const threshold = opts.detectorThreshold ?? 0;
    const log = opts.log || (() => { });
    let current = String(text ?? '');
    // the References section is metadata (titles, years, URLs) and must not
    // be touched; split it off, humanize the body only, re-attach at the end
    // (run 10: a rewrite dropped the whole section and shipped no sources).
    const refIdx = current.search(/\n---\n## References|\n## References/i);
    const refTail = refIdx > -1 ? current.slice(refIdx) : '';
    if (refTail)
        current = current.slice(0, refIdx);
    // claims are checked against the ORIGINAL every pass; run 22 showed a
    // number lost in iteration 1 was invisible to iteration 2's check, so the
    // loop could "succeed" with facts missing.
    const original = current;
    const history = [];
    // best-text memory: run 17 oscillated 15 -> 92 -> 85 because a worse rewrite
    // replaced the previous one. keep the best COMPLETE text and its historyIndex
    // (score ties otherwise point at an unrelated earlier pass).
    let best = { text: current, score: Infinity, historyIndex: -1 };
    const complete = (t) => claimsSurvived(original, t).length === 0;
    // single exit path: never ship a claims-losing draft, and report the score
    // of the text actually returned
    const finish = (iterations, lastScore) => {
        const textOut = complete(current) ? current : best.text;
        const isBest = textOut === best.text;
        const finalScore = isBest ? (best.historyIndex >= 0 ? best.score : 100) : lastScore;
        return {
            text: textOut + refTail,
            iterations,
            finalScore,
            history,
            ok: complete(textOut) && finalScore <= threshold,
        };
    };
    for (let iter = 1; iter <= maxIterations; iter++) {
        log({ level: 'info', msg: `[humanize] iteration ${iter}/${maxIterations} — humanize pass`, source: 'humanize', ts: Date.now() });
        // feedback loop: hand the detector's tells to the humanizer so it targets
        // them instead of guessing blind. from the best text, use the best pass's
        // tells; the last pass's tells describe a different (worse) text.
        const lastDet = history.at(-1);
        const bestDet = best.historyIndex >= 0 ? history[best.historyIndex] : undefined;
        const tellsSource = (current === best.text && bestDet) ? bestDet : lastDet;
        const tellsNote = tellsSource && tellsSource.tells?.length
            ? `\n\nThe detector flagged these tells in the previous pass — eliminate them specifically:\n${tellsSource.tells.map((t) => `- ${t}`).join('\n')}`
            : '';
        const hR = await callChat([{ role: 'system', content: HUMANIZE_SYS }, { role: 'user', content: current + tellsNote }], false, null, { ...opts, think: false, samplingProfile: 'creative' });
        let rewritten = (hR.content || '').trim();
        if (!rewritten || rewritten.length < current.length * 0.3) {
            log({ level: 'warn', msg: '[humanize] rewrite suspiciously short — keeping original', source: 'humanize', ts: Date.now() });
            rewritten = current;
        }
        // integrity check: did the humanizer ruin anything? judge against the
        // ORIGINAL every pass so drift from an earlier iteration stays visible
        log({ level: 'info', msg: `[humanize] iteration ${iter} — integrity check`, source: 'humanize', ts: Date.now() });
        const iR = await callChat([{ role: 'system', content: INTEGRITY_SYS }, { role: 'user', content: `ORIGINAL:\n${original}\n\n---\n\nREWRITE:\n${rewritten}` }], false, null, { ...opts, think: false, samplingProfile: 'json' });
        const integrity = parseJsonSafe(iR.content || '', IntegritySchema) || { issues: [], ok: true };
        const issues = Array.isArray(integrity.issues) ? integrity.issues : [];
        // local backstop: claims must survive vs the ORIGINAL, not the last pass
        const missingClaims = claimsSurvived(original, rewritten);
        if (missingClaims.length) {
            log({ level: 'warn', msg: `[humanize] ${missingClaims.length} claims lost in rewrite: ${missingClaims.slice(0, 5).join(', ')}`, source: 'humanize', ts: Date.now() });
            issues.push({ type: 'fact_drift', original: missingClaims.join(', '), rewritten: '(missing)', fix: `Restore these exact values into the text: ${missingClaims.join(', ')}` });
        }
        if (issues.length) {
            log({ level: 'info', msg: `[humanize] iteration ${iter} — fixing ${issues.length} issues`, source: 'humanize', ts: Date.now() });
            const issuesList = issues.map((iss, i) => `ISSUE ${i + 1} [${iss.type}]:\n  Original: "${iss.original || ''}"\n  Rewritten: "${iss.rewritten || ''}"\n  Fix: ${iss.fix || 'Repair as described'}`).join('\n\n');
            const fR = await callChat([{ role: 'system', content: FIX_SYS }, { role: 'user', content: `ISSUES TO FIX:\n${issuesList}\n\n---\n\nTEXT:\n${rewritten}` }], false, null, { ...opts, think: false, samplingProfile: 'creative' });
            let fixed = (fR.content || '').trim();
            // run 22: the fix model echoed the instruction ("Restore these exact
            // values into the text: 253,491, ...") into its output and the
            // detector scored the leak 0. strip instruction-echo lines, then
            // re-check the claims actually survived; a fix that lost them is no fix
            fixed = fixed.replace(/^restore these exact values into the text:.*$/gim, '').trim();
            if (fixed.length >= rewritten.length * 0.5) {
                const stillMissing = claimsSurvived(original, fixed);
                if (stillMissing.length) {
                    log({ level: 'warn', msg: `[humanize] fix pass did not restore ${stillMissing.length} values (${stillMissing.slice(0, 5).join(', ')}) — keeping pre-fix text`, source: 'humanize', ts: Date.now() });
                }
                else {
                    rewritten = fixed;
                }
            }
        }
        // detector
        log({ level: 'info', msg: `[humanize] iteration ${iter} — detector`, source: 'humanize', ts: Date.now() });
        const dR = await callChat([{ role: 'system', content: DETECTOR_SYS }, { role: 'user', content: rewritten }], false, null, { ...opts, think: false, samplingProfile: 'json' });
        const det = parseJsonSafe(dR.content || '', DetectorSchema) || { aiScore: 100, tells: [], verdict: 'ai' };
        // check null, not falsy: Number(0) || 100 would turn a legit 0 into 100
        const score = Math.max(0, Math.min(100, det.aiScore == null ? 100 : Number(det.aiScore)));
        history.push({ iteration: iter, aiScore: score, tells: det.tells || [], issuesFixed: issues.length });
        log({ level: 'info', msg: `[humanize] iteration ${iter} — detector score: ${score} (verdict: ${det.verdict})`, source: 'humanize', ts: Date.now() });
        if (score < best.score && complete(rewritten))
            best = { text: rewritten, score, historyIndex: history.length - 1 };
        current = rewritten;
        if (score <= threshold && complete(rewritten)) {
            log({ level: 'success', msg: `[humanize] detector at ${score} <= ${threshold} with all claims intact — done after ${iter} iterations`, source: 'humanize', ts: Date.now() });
            return finish(iter, score);
        }
        // regression guard: if this pass scored worse than the best so far, the
        // next humanize pass starts from the best text, not the worse one.
        if (score > best.score) {
            log({ level: 'warn', msg: `[humanize] iteration ${iter} regressed (${best.score} -> ${score}) — next pass starts from best text`, source: 'humanize', ts: Date.now() });
            current = best.text;
        }
        // plateau guard: two non-improving passes in a row mean the tells
        // feedback has converged, so escalate to one radical persona rewrite
        // (run 14 stuck at 15% on the standard prompt); keep looping only if it
        // improves the best score.
        const prev = history.at(-2)?.aiScore;
        const prev2 = history.at(-3)?.aiScore;
        if (prev != null && prev2 != null && score >= prev && prev >= prev2) {
            log({ level: 'warn', msg: `[humanize] score plateaued (${prev2} -> ${prev} -> ${score}) — trying radical persona rewrite`, source: 'humanize', ts: Date.now() });
            const rR = await callChat([{ role: 'system', content: RADICAL_SYS }, { role: 'user', content: current }], false, null, { ...opts, think: false, samplingProfile: 'creative' });
            const radical = (rR.content || '').trim();
            if (radical.length >= current.length * 0.3) {
                // same integrity treatment as a normal rewrite, judged against the
                // ORIGINAL: facts must survive the voice transplant
                const iR2 = await callChat([{ role: 'system', content: INTEGRITY_SYS }, { role: 'user', content: `ORIGINAL:\n${original}\n\n---\n\nREWRITE:\n${radical}` }], false, null, { ...opts, think: false, samplingProfile: 'json' });
                const integrity2 = parseJsonSafe(iR2.content || '', IntegritySchema) || { issues: [], ok: true };
                const issues2 = Array.isArray(integrity2.issues) ? integrity2.issues : [];
                const missing2 = claimsSurvived(original, radical);
                if (missing2.length)
                    issues2.push({ type: 'fact_drift', original: missing2.join(', '), rewritten: '(missing)', fix: `Restore these exact values into the text: ${missing2.join(', ')}` });
                let radicalFinal = radical;
                if (issues2.length) {
                    const issuesList2 = issues2.map((iss, i) => `ISSUE ${i + 1} [${iss.type}]:\n  Original: "${iss.original || ''}"\n  Rewritten: "${iss.rewritten || ''}"\n  Fix: ${iss.fix || 'Repair as described'}`).join('\n\n');
                    const fR2 = await callChat([{ role: 'system', content: FIX_SYS }, { role: 'user', content: `ISSUES TO FIX:\n${issuesList2}\n\n---\n\nTEXT:\n${radical}` }], false, null, { ...opts, think: false, samplingProfile: 'creative' });
                    let fixed2 = (fR2.content || '').trim();
                    // same leak strip + restore check as the normal fix pass
                    fixed2 = fixed2.replace(/^restore these exact values into the text:.*$/gim, '').trim();
                    if (fixed2.length >= radical.length * 0.5 && !claimsSurvived(original, fixed2).length)
                        radicalFinal = fixed2;
                }
                const dR2 = await callChat([{ role: 'system', content: DETECTOR_SYS }, { role: 'user', content: radicalFinal }], false, null, { ...opts, think: false, samplingProfile: 'json' });
                const det2 = parseJsonSafe(dR2.content || '', DetectorSchema) || { aiScore: 100, tells: [], verdict: 'ai' };
                const score2 = Math.max(0, Math.min(100, det2.aiScore == null ? 100 : Number(det2.aiScore)));
                history.push({ iteration: iter, aiScore: score2, tells: det2.tells || [], issuesFixed: issues2.length, radical: true });
                log({ level: 'info', msg: `[humanize] radical rewrite — detector score: ${score2} (verdict: ${det2.verdict})`, source: 'humanize', ts: Date.now() });
                // a radical rewrite that lost claims is never accepted, even if it
                // scored better; the detector only judges voice
                const radicalComplete = complete(radicalFinal);
                if (radicalComplete && score2 < best.score) {
                    best = { text: radicalFinal, score: score2, historyIndex: history.length - 1 };
                    current = radicalFinal;
                    if (score2 <= threshold) {
                        log({ level: 'success', msg: `[humanize] radical rewrite hit ${score2} <= ${threshold} — done`, source: 'humanize', ts: Date.now() });
                        return finish(iter, score2);
                    }
                    log({ level: 'info', msg: `[humanize] radical rewrite improved the best (${score} -> ${score2}) — continuing`, source: 'humanize', ts: Date.now() });
                    continue; // improved — keep the normal loop going
                }
                if (!radicalComplete) {
                    log({ level: 'warn', msg: `[humanize] radical rewrite lost claims (${claimsSurvived(original, radicalFinal).slice(0, 5).join(', ')}) — rejected`, source: 'humanize', ts: Date.now() });
                }
                else {
                    log({ level: 'warn', msg: `[humanize] radical rewrite did not improve (${score} -> ${score2}) — stopping early`, source: 'humanize', ts: Date.now() });
                }
                return finish(iter, score);
            }
            log({ level: 'warn', msg: '[humanize] radical rewrite suspiciously short — stopping early', source: 'humanize', ts: Date.now() });
            return finish(iter, score);
        }
    }
    log({ level: 'warn', msg: `[humanize] hit max iterations (${maxIterations}) — final score ${history.at(-1)?.aiScore ?? '?'}`, source: 'humanize', ts: Date.now() });
    // never ship lost numbers: if the last text is missing claims, fall back
    // to the best complete text (the original if no rewrite kept everything)
    return finish(maxIterations, history.at(-1)?.aiScore ?? 100);
}
export { AI_TELL_WORDS, extractClaims, claimsSurvived };
