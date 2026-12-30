// thinking/consistency.ts
import { messagesToText } from './dataTypes.js';

type CallChat = (msgs: unknown[], stream: boolean, onChunk: null, opts: Record<string, unknown>) => Promise<{ content: string }>;

const TEMP_SWEEP = [0.3, 0.5, 0.7, 0.85, 0.6, 0.9, 0.4, 0.75, 0.55, 0.65, 0.8];

async function sampleOnce(
  callChat: CallChat,
  input: unknown,
  opts: { samplingProfile?: string; think?: boolean; autoSystemPrompt?: boolean; [k: string]: unknown }
): Promise<string> {
  const msgs = Array.isArray(input) ? input : [{ role: 'user', content: messagesToText(input) }];
  const r = await callChat(msgs, false, null, {
    ...opts,
    samplingProfile: opts.samplingProfile || 'reasoning',
    think: opts.think !== false,
    autoSystemPrompt: opts.autoSystemPrompt ?? false
  });
  return (r.content || '').trim();
}

function tally(samples: string[]): { winner: string; count: number } {
  const nonEmpty = samples.map(s => s.replace(/\s+/g, ' ').trim()).filter(Boolean);
  if (!nonEmpty.length) return { winner: '', count: 0 };
  const counts = new Map<string, number>();
  for (const k of nonEmpty) {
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

export function vote(samples: string[]): string {
  return tally(samples).winner;
}

export async function selfConsistency(
  callChat: CallChat,
  input: unknown,
  opts: { samples?: number; samplingProfile?: string; temperature?: number; options?: Record<string, unknown>; [k: string]: unknown } = {}
): Promise<{ answer: string; samples: string[]; count: number; votes: number }> {
  const n = Math.max(1, Math.min(opts.samples || 5, 11));
  const profile = opts.samplingProfile || 'reasoning';
  const tempPinned = opts.temperature !== undefined || opts.options?.temperature !== undefined;
  const tasks: Promise<string>[] = [];
  for (let i = 0; i < n; i++) {
    const sampleOpts = tempPinned || n === 1
      ? { ...opts, samplingProfile: profile }
      : { ...opts, samplingProfile: profile, options: { ...(opts.options || {}), temperature: TEMP_SWEEP[i % TEMP_SWEEP.length] } };
    tasks.push(sampleOnce(callChat, input, sampleOpts));
  }
  const out = await Promise.allSettled(tasks);
  const ok = out.filter(r => r.status === 'fulfilled').map(r => (r as PromiseFulfilledResult<string>).value);
  if (!ok.length) throw new Error('selfConsistency: all samples failed');
  const { winner, count } = tally(ok);
  return { answer: winner, samples: ok, count: ok.length, votes: count };
}

export { sampleOnce };