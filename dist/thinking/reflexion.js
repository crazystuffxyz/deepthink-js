import { messagesToText, stripThinkBlocks } from './dataTypes.js';
export function keyFor(text) {
    return text
        .toLowerCase()
        .replace(/[^a-z0-9 ]+/g, ' ')
        .split(/\s+/)
        .filter((w) => w.length > 3)
        .slice(0, 12)
        .join(' ');
}
function tokensOf(s) {
    return String(s || '').split(' ').filter(Boolean);
}
// normalized idf-weighted overlap so rare technical terms beat filler words
export function findRelevant(lessons, input, k = 3, threshold = 0.18) {
    const qToks = [...new Set(tokensOf(keyFor(input)))];
    if (!qToks.length || !lessons.length)
        return [];
    const docSets = lessons.map((l) => new Set(tokensOf(l.key || '')));
    const df = new Map();
    for (let i = 0; i < docSets.length; i++) {
        for (let j = 0; j < qToks.length; j++) {
            if (docSets[i].has(qToks[j]))
                df.set(qToks[j], (df.get(qToks[j]) || 0) + 1);
        }
    }
    const scored = [];
    for (let i = 0; i < lessons.length; i++) {
        const l = lessons[i];
        const dSet = docSets[i];
        if (!dSet.size)
            continue;
        let num = 0;
        let den = 0;
        for (let j = 0; j < qToks.length; j++) {
            const t = qToks[j];
            const w = Math.log(1 + (lessons.length + 1) / ((df.get(t) || 0) + 1));
            den += w;
            if (dSet.has(t))
                num += w;
        }
        const base = den > 0 ? num / den : 0;
        const uses = l.uses || 0;
        const wins = l.wins || 0;
        const utility = uses >= 3 ? (wins + 1) / (uses + 2) : 0.7;
        const s = base * (0.7 + 0.3 * utility);
        if (s >= threshold)
            scored.push({ l, s });
    }
    scored.sort((a, b) => b.s - a.s);
    return scored.slice(0, k).map((x) => x.l);
}
export async function writeLesson(callChat, input, failure, opts) {
    const r = await callChat([
        {
            role: 'system',
            content: 'Write one short imperative lesson from this failure that helps avoid repeating it on similar problems. One sentence, no intro.',
        },
        {
            role: 'user',
            content: `Problem: ${messagesToText(input).slice(0, 800)}\n\nFailure: ${failure}\n\nLesson:`,
        },
    ], false, null, { ...opts, think: false, autoSystemPrompt: false, samplingProfile: 'reasoning' });
    return stripThinkBlocks(r.content || '').trim();
}
export function makeReflexionStore(initial = []) {
    let lessons = [...initial];
    return {
        list() {
            return [...lessons];
        },
        add(l) {
            const entry = {
                ...l,
                key: l.key || keyFor(l.input || ''),
                at: Date.now(),
                uses: l.uses ?? 0,
                wins: l.wins ?? 0,
            };
            lessons.push(entry);
            return entry;
        },
        recall(input, k = 3) {
            const hits = findRelevant(lessons, input, k);
            const now = Date.now();
            for (let i = 0; i < hits.length; i++) {
                hits[i].uses = (hits[i].uses || 0) + 1;
                hits[i].lastUsedAt = now;
            }
            return hits;
        },
        recordOutcome(lessonKey, helped) {
            for (let i = 0; i < lessons.length; i++) {
                if (lessons[i].key === lessonKey && helped) {
                    lessons[i].wins = (lessons[i].wins || 0) + 1;
                }
            }
        },
        prune(maxSize = 200) {
            if (lessons.length <= maxSize)
                return 0;
            const before = lessons.length;
            const now = Date.now();
            lessons.sort((a, b) => {
                const ua = (a.wins || 0) + 1 / ((a.uses || 0) + 2);
                const ub = (b.wins || 0) + 1 / ((b.uses || 0) + 2);
                const ageA = Math.max(1, (now - (a.lastUsedAt || a.at || now)) / 86_400_000);
                const ageB = Math.max(1, (now - (b.lastUsedAt || b.at || now)) / 86_400_000);
                return (ub / Math.sqrt(ageB)) - (ua / Math.sqrt(ageA));
            });
            lessons = lessons.slice(0, maxSize);
            return before - lessons.length;
        },
        size() {
            return lessons.length;
        },
    };
}
export function attachReflexion(callChat, input, opts = {}) {
    const store = opts.memory && typeof opts.memory.list === 'function'
        ? opts.memory
        : makeReflexionStore(opts.lessons || []);
    const text = messagesToText(input);
    const key = keyFor(text);
    return {
        store,
        async getHint() {
            const relevant = store.recall(text, opts.topK || 3);
            if (!relevant.length)
                return '';
            return 'PAST LESSONS — apply if relevant:\n' + relevant.map((l, i) => `${i + 1}. ${l.lesson}`).join('\n');
        },
        async learn(failure, proof) {
            const hasProof = proof !== undefined && proof !== null;
            const verified = typeof proof === 'boolean' ? proof : proof?.verified === true;
            const grounded = opts.groundedOnly !== false;
            if (!verified && (grounded || hasProof)) {
                return { input: text, lesson: '', key, at: Date.now(), verified: false, skipped: true };
            }
            const lesson = await writeLesson(callChat, input, failure, opts);
            const entry = { input: text, lesson, key };
            if (hasProof)
                entry.verified = true;
            return store.add(entry);
        },
    };
}
