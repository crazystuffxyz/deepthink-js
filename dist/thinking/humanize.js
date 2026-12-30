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
    "in today's fast-paced", 'navigate the complexities', 'play a pivotal role',
    'a testament to', 'stands as', 'serves as', 'underscore', 'showcase', 'foster',
    'holistic', 'synergy', 'paradigm', 'multifaceted', 'intricate', 'meticulous',
    'unprecedented', 'revolutionize', 'transformative', 'empower', 'streamline',
    'optimize', 'evolving landscape', 'deep dive', 'game-changing',
];
const HUMANIZE_SYS = `Rewrite the text so it reads like a knowledgeable human wrote it.

Rules:
1. Vary sentence length naturally: mix short sentences with longer detailed ones.
2. Cut AI tells and buzzwords (${AI_TELL_WORDS.slice(0, 22).join(', ')}, negative parallelisms like "not just X, but also Y", filler openers).
3. Use plain verbs (is, are, has, used, wrote) instead of stiff swaps.
4. Keep every fact, number, name, date, and [Source N] tag exact. Do not add or drop claims.
5. Contractions and direct wording are fine. Do not force fragments or slang.
6. Output only the rewritten text, with no intro.`;
const INTEGRITY_SYS = `Compare ORIGINAL and REWRITE and list any loss of claims, changed numbers/names/dates, broken grammar, altered [Source N] tags, or changed meaning.

Output JSON only:
{"issues": [{"type": "content_loss|fact_drift|grammar|citation_damage|meaning_change", "original": "...", "rewritten": "...", "fix": "..."}], "ok": true|false}
If intact, return {"issues": [], "ok": true}.`;
const FIX_SYS = `Apply only the listed fixes to the text. Keep everything else and every [Source N] tag intact. Never echo the instruction text itself. Output only the corrected text.`;
const RADICAL_SYS = `You are an analyst rewriting a memo in your own direct voice at the end of a long day.

Rules:
1. Use natural contractions, plain verbs, and uneven sentence lengths.
2. Drop all stiff transitions, em-dash spam, negative parallelisms ("not just X, but also Y"), and forced triples.
3. Keep every fact, number, name, date, and [Source N] tag verbatim. Do not add or drop claims.
4. Output only the rewritten text.`;
const DETECTOR_SYS = `Score how strongly this prose reads like AI output (0 = fully human, 100 = clearly AI).
Ignore required structural pieces: [Source N] tags, LaTeX math, and section headings.

Start at 0 and add points only for quotable AI tells present verbatim (buzzwords like delve/tapestry/robust/seamless/underscore/showcase/foster/pivotal/testament/evolving landscape, stiff transitions like furthermore/moreover/additionally/in conclusion, hedging boilerplate, "not just X, but also Y", em-dash pairs, 3+ parallel bullets). Natural contractions, uneven rhythm, and direct opinions add 0.

Output JSON only:
{"aiScore": 0-100, "tells": ["exact quoted tell"], "verdict": "human|ai"}`;
function neutralizeTags(text) {
    return String(text || '').replace(/<\/?(?:original|rewrite|text|system|assistant)>/gi, (m) => `[${m.slice(1, -1)}]`);
}
function escapeRe(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
function extractClaims(text) {
    const out = new Set();
    const patterns = [
        /\b\d{1,3}(?:,\d{3})+(?:\.\d+)?\b/g,
        /\b\d+(?:\.\d+)?%/g,
        /\$\d+(?:\.\d+)?[bm]?\b/gi,
        /\b\d+(?:\.\d+)?\b/g,
        sourceTagRegex(),
    ];
    for (let i = 0; i < patterns.length; i++) {
        const matches = text.match(patterns[i]) || [];
        for (let j = 0; j < matches.length; j++)
            out.add(matches[j]);
    }
    return [...out];
}
// match claims on token boundaries so "1" never passes inside "10" or "2012"
function hasClaim(text, claim) {
    if (claim.startsWith('[Source '))
        return text.includes(claim);
    const pre = /^[$\d]/.test(claim) ? '(?<![\\d.])' : '';
    const post = /[\d%]$/.test(claim) ? '(?![\\d.])' : '';
    const re = new RegExp(`${pre}${escapeRe(claim)}${post}`);
    return re.test(text);
}
function claimsSurvived(original, rewritten) {
    const missing = [];
    const claims = extractClaims(original);
    for (let i = 0; i < claims.length; i++) {
        if (!hasClaim(rewritten, claims[i]))
            missing.push(claims[i]);
    }
    return missing;
}
export function stylometricScore(text) {
    const clean = String(text || '').replace(sourceTagRegex(), '').replace(/\$\$?[^$]+\$\$?/g, '');
    const sentences = clean.split(/(?<=[.!?])\s+/).map((s) => s.trim()).filter((s) => s.split(/\s+/).length >= 3);
    const tells = [];
    let score = 0;
    const lengths = sentences.map((s) => s.split(/\s+/).length);
    const meanLen = lengths.length ? lengths.reduce((a, b) => a + b, 0) / lengths.length : 0;
    const variance = lengths.length > 1
        ? lengths.reduce((a, b) => a + (b - meanLen) ** 2, 0) / lengths.length
        : 0;
    const burstiness = meanLen > 0 ? Math.sqrt(variance) / meanLen : 0;
    if (sentences.length >= 6 && burstiness < 0.25) {
        score += 15;
        tells.push('uniform sentence length');
    }
    const words = clean.toLowerCase().match(/[a-z]{2,}/g) || [];
    const ttr = words.length ? new Set(words).size / words.length : 1;
    let openerRepeats = 0;
    for (let i = 1; i < sentences.length; i++) {
        const a = (sentences[i - 1].match(/^[A-Za-z]+/)?.[0] || '').toLowerCase();
        const b = (sentences[i].match(/^[A-Za-z]+/)?.[0] || '').toLowerCase();
        if (a && a === b)
            openerRepeats++;
    }
    const repeatedOpeners = sentences.length > 1 ? openerRepeats / (sentences.length - 1) : 0;
    if (sentences.length >= 6 && repeatedOpeners > 0.35) {
        score += 10;
        tells.push('repeated sentence openers');
    }
    const lower = clean.toLowerCase();
    for (let i = 0; i < AI_TELL_WORDS.length; i++) {
        const w = AI_TELL_WORDS[i];
        if (new RegExp(`\\b${escapeRe(w)}\\b`, 'i').test(lower)) {
            score += 8;
            tells.push(w);
        }
    }
    const emDashes = (clean.match(/ — /g) || []).length;
    if (sentences.length >= 3 && emDashes > Math.max(2, sentences.length * 0.4)) {
        score += 10;
        tells.push('em-dash overuse');
    }
    if (/\bnot (?:just|only)\b[^.!?\n]{1,60}\bbut\b/i.test(clean)) {
        score += 8;
        tells.push('negative parallelism');
    }
    return { score: Math.min(100, score), tells, burstiness, ttr, repeatedOpeners };
}
export async function humanizeText(callChat, text, opts = {}) {
    const maxIterations = opts.maxIterations ?? 12;
    const threshold = opts.detectorThreshold ?? 0;
    const log = opts.log || (() => { });
    let current = String(text ?? '');
    const refIdx = current.search(/\n---\n## References|\n## References/i);
    const refTail = refIdx > -1 ? current.slice(refIdx) : '';
    if (refTail)
        current = current.slice(0, refIdx);
    const original = current;
    const history = [];
    let best = { text: current, score: Infinity, historyIndex: -1 };
    const complete = (t) => claimsSurvived(original, t).length === 0;
    const finish = (iterations, lastScore) => {
        const textOut = complete(current) ? current : best.text;
        const isBest = textOut === best.text;
        const finalScore = isBest ? (best.historyIndex >= 0 ? best.score : 100) : lastScore;
        return { text: textOut + refTail, iterations, finalScore, history, ok: complete(textOut) && finalScore <= threshold };
    };
    const evaluate = async (candidate, iter) => {
        const sty = stylometricScore(candidate);
        const dR = await callChat([{ role: 'system', content: DETECTOR_SYS }, { role: 'user', content: neutralizeTags(candidate) }], false, null, { ...opts, think: false, samplingProfile: 'json' });
        const det = parseJsonSafe(dR.content || '', DetectorSchema) || { aiScore: 100, tells: [], verdict: 'ai' };
        const llmScore = Math.max(0, Math.min(100, det.aiScore == null ? 100 : Number(det.aiScore)));
        const score = Math.max(llmScore, Math.min(100, sty.score));
        const tells = [...new Set([...(det.tells || []), ...sty.tells])];
        return { score, tells, verdict: score <= threshold ? 'human' : det.verdict, iter };
    };
    const repairCandidate = async (candidate, label, iter) => {
        const iR = await callChat([{ role: 'system', content: INTEGRITY_SYS }, { role: 'user', content: `<original>\n${neutralizeTags(original)}\n</original>\n\n<rewrite>\n${neutralizeTags(candidate)}\n</rewrite>` }], false, null, { ...opts, think: false, samplingProfile: 'json' });
        const integrity = parseJsonSafe(iR.content || '', IntegritySchema) || { issues: [], ok: true };
        const issues = Array.isArray(integrity.issues) ? integrity.issues : [];
        const missing = claimsSurvived(original, candidate);
        if (missing.length) {
            log({ level: 'warn', msg: `[humanize] ${missing.length} claims lost (${label} ${iter}): ${missing.slice(0, 5).join(', ')}`, source: 'humanize', ts: Date.now() });
            issues.push({ type: 'fact_drift', original: missing.join(', '), rewritten: '(missing)', fix: `Restore these exact values: ${missing.join(', ')}` });
        }
        if (!issues.length)
            return { text: candidate, issuesCount: 0 };
        const list = issues.map((iss, i) => `ISSUE ${i + 1} [${iss.type}]:\n  Original: "${iss.original || ''}"\n  Rewritten: "${iss.rewritten || ''}"\n  Fix: ${iss.fix || 'Repair'}`).join('\n\n');
        const fR = await callChat([{ role: 'system', content: FIX_SYS }, { role: 'user', content: `ISSUES:\n${list}\n\n---\n\nTEXT:\n${candidate}` }], false, null, { ...opts, think: false, samplingProfile: 'creative' });
        const fixed = (fR.content || '').trim().replace(/^restore these exact values.*$/gim, '').trim();
        if (fixed.length >= candidate.length * 0.5 && !claimsSurvived(original, fixed).length) {
            return { text: fixed, issuesCount: issues.length };
        }
        return { text: candidate, issuesCount: issues.length };
    };
    for (let iter = 1; iter <= maxIterations; iter++) {
        const lastDet = history.at(-1);
        const bestDet = best.historyIndex >= 0 ? history[best.historyIndex] : undefined;
        const tellsSource = current === best.text && bestDet ? bestDet : lastDet;
        const tellsNote = tellsSource && tellsSource.tells?.length
            ? `\n\nRemove these flagged tells:\n${tellsSource.tells.map((t) => `- ${t}`).join('\n')}`
            : '';
        const hR = await callChat([{ role: 'system', content: HUMANIZE_SYS }, { role: 'user', content: current + tellsNote }], false, null, { ...opts, think: false, samplingProfile: 'creative' });
        let rewritten = (hR.content || '').trim();
        if (!rewritten || rewritten.length < current.length * 0.3)
            rewritten = current;
        const rep = await repairCandidate(rewritten, 'iter', iter);
        rewritten = rep.text;
        const ev = await evaluate(rewritten, iter);
        history.push({ iteration: iter, aiScore: ev.score, tells: ev.tells, issuesFixed: rep.issuesCount });
        log({ level: 'info', msg: `[humanize] iter ${iter}/${maxIterations} score=${ev.score}`, source: 'humanize', ts: Date.now() });
        if (ev.score < best.score && complete(rewritten))
            best = { text: rewritten, score: ev.score, historyIndex: history.length - 1 };
        current = rewritten;
        if (ev.score <= threshold && complete(rewritten))
            return finish(iter, ev.score);
        if (ev.score > best.score)
            current = best.text;
        const prev = history.at(-2)?.aiScore;
        const prev2 = history.at(-3)?.aiScore;
        if (prev != null && prev2 != null && ev.score >= prev && prev >= prev2) {
            log({ level: 'warn', msg: `[humanize] plateaued (${prev2} -> ${prev} -> ${ev.score}), trying radical rewrite`, source: 'humanize', ts: Date.now() });
            const rR = await callChat([{ role: 'system', content: RADICAL_SYS }, { role: 'user', content: current }], false, null, { ...opts, think: false, samplingProfile: 'creative' });
            const radical = (rR.content || '').trim();
            if (radical.length >= current.length * 0.3) {
                const rep2 = await repairCandidate(radical, 'radical', iter);
                const ev2 = await evaluate(rep2.text, iter);
                history.push({ iteration: iter, aiScore: ev2.score, tells: ev2.tells, issuesFixed: rep2.issuesCount, radical: true });
                if (complete(rep2.text) && ev2.score < best.score) {
                    best = { text: rep2.text, score: ev2.score, historyIndex: history.length - 1 };
                    current = rep2.text;
                    if (ev2.score <= threshold)
                        return finish(iter, ev2.score);
                    continue;
                }
            }
            return finish(iter, ev.score);
        }
    }
    return finish(maxIterations, history.at(-1)?.aiScore ?? 100);
}
export { AI_TELL_WORDS, extractClaims, claimsSurvived };
