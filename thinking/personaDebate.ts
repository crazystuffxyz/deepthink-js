import { messagesToText, stripThinkBlocks } from './dataTypes.js';
import { tryParseJsonSafe } from '../parse/json.js';
import { z } from 'zod';

type CallChat = (msgs: unknown[], stream: boolean, onChunk: null, opts: Record<string, unknown>) => Promise<{ content: string }>;

async function debateRound(
  callChat: CallChat,
  topic: string,
  persona: 'A' | 'B',
  priorText: string,
  opts: Record<string, unknown>
): Promise<string> {
  const sys = persona === 'A'
    ? 'Argue the strongest case for the right answer. Be clear about assumptions and revise if convinced. Max 180 words.'
    : 'Critique Agent A directly: find flaws, missing steps, or better interpretations. Agree if A is right. Max 180 words.';
  const user = priorText
    ? `Topic: ${topic}\n\nOpponent's last message:\n${priorText}\n\nYour reply:`
    : `Topic: ${topic}\n\nOpening argument (max 180 words):`;
  const r = await callChat(
    [{ role: 'system', content: sys }, { role: 'user', content: user }],
    false,
    null,
    { ...opts, think: false, autoSystemPrompt: false, samplingProfile: 'reasoning' }
  );
  return stripThinkBlocks(r.content || '').trim();
}

const VerdictSchema = z.object({
  winner: z.enum(['A', 'B', 'tie']),
  synthesis: z.string(),
  reason: z.string().optional(),
});

async function judgeOnce(
  callChat: CallChat,
  topic: string,
  first: string,
  second: string,
  opts: Record<string, unknown>
): Promise<z.infer<typeof VerdictSchema> | null> {
  const r = await callChat(
    [
      {
        role: 'system',
        content: 'Compare the two answers and pick the stronger one based on accuracy and reasoning, never length. Output JSON only: {"winner":"A"|"B"|"tie","synthesis":"merged final answer","reason":"short reason"}.',
      },
      { role: 'user', content: `Topic: ${topic}\n\nAgent A:\n${first}\n\nAgent B:\n${second}\n\nVerdict:` },
    ],
    false,
    null,
    { ...opts, think: false, autoSystemPrompt: false, samplingProfile: 'verify' }
  );
  return tryParseJsonSafe(r.content || '', VerdictSchema);
}

async function judge(
  callChat: CallChat,
  topic: string,
  textA: string,
  textB: string,
  opts: Record<string, unknown>
): Promise<z.infer<typeof VerdictSchema>> {
  // run both AB and BA orders so position bias cannot decide the winner
  const [ab, ba] = await Promise.all([
    judgeOnce(callChat, topic, textA, textB, opts),
    judgeOnce(callChat, topic, textB, textA, opts),
  ]);
  const flipped = ba ? (ba.winner === 'A' ? 'B' : (ba.winner === 'B' ? 'A' : 'tie')) : null;
  if (ab && flipped && ab.winner === flipped) return ab;
  if (ab && !flipped) return { ...ab, winner: 'tie', reason: `single order only (${ab.reason || 'other parse failed'})` };
  if (ba && !ab) return { winner: 'tie', synthesis: ba.synthesis, reason: `single order only (${ba.reason || 'other parse failed'})` };
  const merged = await callChat(
    [
      { role: 'system', content: 'Merge the accurate parts of both answers into one brief final response. No intro.' },
      { role: 'user', content: `Topic: ${topic}\n\nAnswer 1:\n${textA}\n\nAnswer 2:\n${textB}\n\nFinal answer:` },
    ],
    false,
    null,
    { ...opts, think: false, autoSystemPrompt: false, samplingProfile: 'verify' }
  );
  return {
    winner: 'tie',
    synthesis: stripThinkBlocks(merged.content || '').trim() || ab?.synthesis || ba?.synthesis || textA,
    reason: 'judges disagreed across AB/BA order',
  };
}

export async function runDebate(
  callChat: CallChat,
  input: unknown,
  opts: { debateRounds?: number; [k: string]: unknown } = {}
): Promise<{ topic: string; agentA: string; agentB: string; verdict: z.infer<typeof VerdictSchema>; answer: string }> {
  const topic = messagesToText(input);
  const rounds = Math.max(1, Math.min(opts.debateRounds || 2, 4));
  let a = '';
  let b = '';
  for (let i = 0; i < rounds; i++) {
    a = await debateRound(callChat, topic, 'A', b, opts);
    b = await debateRound(callChat, topic, 'B', a, opts);
  }
  const v = await judge(callChat, topic, a, b, opts);
  return { topic, agentA: a, agentB: b, verdict: v, answer: v.synthesis || (v.winner === 'A' ? a : b) };
}

export { debateRound, judge };