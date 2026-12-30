import { stripThinkBlocks } from './dataTypes.js';

export function approxTokens(text: string): number {
  return Math.ceil((text || '').length / 4);
}

export function totalTokens(messages: { content: string }[]): number {
  let n = 0;
  for (let i = 0; i < messages.length; i++) n += approxTokens(messages[i].content);
  return n;
}

function oldestSystem(messages: { role: string }[]): number {
  return messages.findIndex((m) => m.role !== 'system');
}

// keep equations, constraints, boundary checks, and final lines instead of chopping the middle blind
export function extractStructuredChunk(text: string, maxChars = 700): string {
  const s = String(text || '').trim();
  if (!s || s.length <= maxChars) return s;
  const lines = s.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const keep: string[] = [];
  const used = new Set<number>();
  const take = (i: number) => {
    if (i < 0 || i >= lines.length || used.has(i)) return;
    used.add(i);
    keep.push(lines[i]);
  };
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (/^(?:ANSWER|CONFIDENCE|GIVEN|KNOWN|GOAL|CONSTRAINTS?|ASSUM(?:E|PTION)|EDGE|BOUNDARY|CHECK|DIFF|RESULT)\b/i.test(l)
      || /[=≈≤≥≠∫∑∏√]|\\frac|\\boxed/.test(l)) {
      take(i);
    }
  }
  take(0);
  take(lines.length - 1);
  if (lines.length >= 2) take(lines.length - 2);
  let out = '';
  for (let i = 0; i < keep.length; i++) {
    const next = out ? out + '\n' + keep[i] : keep[i];
    if (next.length > maxChars) break;
    out = next;
  }
  return out || `${s.slice(0, Math.floor(maxChars / 2))}\n[...]\n${s.slice(-Math.floor(maxChars / 2))}`;
}

type CallChat = (messages: unknown[], stream: boolean, onChunk: null, opts: Record<string, unknown>) => Promise<{ content: string }>;

export async function compress(
  callChat: CallChat,
  messages: { role: string; content: string }[],
  opts: { maxTokens?: number; think?: boolean; autoSystemPrompt?: boolean; samplingProfile?: string; [k: string]: unknown } = {}
): Promise<{ role: string; content: string }[]> {
  const max = opts.maxTokens || 6000;
  if (totalTokens(messages) <= max) return messages;
  const cutAt = Math.max(0, oldestSystem(messages) + 1);
  const head = messages.slice(0, cutAt);
  const middle = messages.slice(cutAt, -2);
  const tail = messages.slice(-2);
  if (!middle.length) return messages;
  const blob = middle.map((m, i) => `[${m.role.toUpperCase()} ${i + 1}]\n${m.content}`).join('\n\n');
  const r = await callChat(
    [
      { role: 'system', content: 'Compress this excerpt into the smallest set of facts keeping decisions, constraints, numbers, and names. Plain text only.' },
      { role: 'user', content: blob },
    ],
    false,
    null,
    { ...opts, think: false, autoSystemPrompt: false, samplingProfile: 'reasoning' }
  );
  const summary = stripThinkBlocks(r.content || '').trim();
  if (!summary) return messages;
  return [...head, { role: 'system', content: `[COMPRESSED CONTEXT]\n${summary}` }, ...tail];
}

export function truncateMiddle(
  messages: { role: string; content: string }[],
  keepFirst = 4,
  keepLast = 8
): { role: string; content: string }[] {
  if (messages.length <= keepFirst + keepLast) return messages;
  return [
    ...messages.slice(0, keepFirst),
    { role: 'system', content: `[... ${messages.length - keepFirst - keepLast} earlier messages truncated ...]` },
    ...messages.slice(-keepLast),
  ];
}