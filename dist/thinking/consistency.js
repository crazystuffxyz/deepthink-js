// thinking/consistency.ts
import { messagesToText } from './dataTypes.js';
async function sampleOnce(callChat, input, opts) {
    const msgs = Array.isArray(input) ? input : [{ role: 'user', content: messagesToText(input) }];
    const r = await callChat(msgs, false, null, {
        ...opts,
        samplingProfile: opts.samplingProfile || 'reasoning',
        think: opts.think !== false,
        autoSystemPrompt: opts.autoSystemPrompt ?? false
    });
    return (r.content || '').trim();
}
function tally(samples) {
    if (!samples.length)
        return { winner: '', count: 0 };
    const counts = new Map();
    for (const s of samples) {
        const k = s.replace(/\s+/g, ' ').trim();
        counts.set(k, (counts.get(k) || 0) + 1);
    }
    let best = '';
    let bestN = 0;
    for (const [k, n] of counts) {
        if (n > bestN || (n === bestN && k.length > best.length)) {
            best = k;
            bestN = n;
        }
    }
    return { winner: best, count: bestN };
}
export function vote(samples) {
    return tally(samples).winner;
}
export async function selfConsistency(callChat, input, opts = {}) {
    const n = Math.max(1, Math.min(opts.samples || 5, 11));
    const profile = opts.samplingProfile || 'reasoning';
    const tasks = [];
    for (let i = 0; i < n; i++) {
        tasks.push(sampleOnce(callChat, input, { ...opts, samplingProfile: profile }));
    }
    const out = await Promise.allSettled(tasks);
    const ok = out.filter(r => r.status === 'fulfilled').map(r => r.value);
    if (!ok.length)
        throw new Error('selfConsistency: all samples failed');
    const { winner, count } = tally(ok);
    return { answer: winner, samples: ok, count: ok.length, votes: count };
}
export { sampleOnce };
