import {
  BeliefGraph,
  CognitiveMemory,
  extractConstraintLedger,
  extractStructuralSignatures,
  formatConstraintLedger,
  analyzeCausalStructure,
} from './cognitiveMemory.js';
import { checkDimensionsAndBounds, detectAmbiguity } from './geniusEngine.js';

export * from './cognitiveMemory.js';

type ChunkMeta = { kind: 'content' | 'thinking' };
type OnChunk = (chunk: string, meta: ChunkMeta) => void;
type CallChat = (
  msgs: Array<{ role: string; content: string }>,
  stream: boolean,
  onChunk: OnChunk | null,
  opts: Record<string, unknown>
) => Promise<{ content: string; thinking?: string }>;

export interface CognitiveFlowOptions {
  signal?: AbortSignal;
  onChunk?: OnChunk;
  cognitiveMemory?: CognitiveMemory;
  resetContext?: boolean;
  [k: string]: unknown;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  const err = new Error('aborted');
  err.name = 'AbortError';
  throw err;
}

function emitThink(onChunk: OnChunk | undefined, msg: string): void {
  if (typeof onChunk !== 'function' || !msg) return;
  try { onChunk(msg, { kind: 'thinking' }); } catch {}
}

function escapeBlock(s: string): string {
  return String(s || '').replace(/<\/?(?:problem|candidate|constraints|plan)>/gi, (m) => `[${m.slice(1, -1)}]`);
}

export async function runCognitiveFlow(
  callChat: CallChat,
  input: string,
  opts: CognitiveFlowOptions = {}
): Promise<string> {
  const text = String(input || '').trim();
  const signal = opts.signal;
  const onChunk = opts.onChunk;
  const mem = opts.cognitiveMemory instanceof CognitiveMemory ? opts.cognitiveMemory : null;
  const callOpts: Record<string, unknown> = { ...opts, think: false, autoSystemPrompt: false };
  delete callOpts.onChunk;

  throwIfAborted(signal);
  const constraints = extractConstraintLedger(text);
  const ledger = formatConstraintLedger(constraints);
  const signatures = extractStructuralSignatures(text);
  const ambiguity = detectAmbiguity(text);
  const graph = new BeliefGraph();
  for (let i = 0; i < constraints.length; i++) {
    graph.add({ id: `c${i + 1}`, text: constraints[i].relation, status: 'GIVEN', confidence: 1 });
  }
  const reminders = mem ? mem.checkReminders(text) : [];
  const analogs = mem ? mem.findAnalogs(text, 2) : [];

  emitThink(onChunk, `[phase 1] sigs=${signatures.join(',') || 'none'} constraints=${constraints.length}\n`);

  const memNotes = [
    ledger,
    signatures.length ? `Structural tags: ${signatures.join(', ')}.` : '',
    reminders.length ? `Checks to remember: ${reminders.join('; ')}.` : '',
    analogs.length ? `Prior solved analogs:\n${analogs.map((a) => `- ${a.problem.slice(0, 140)} -> ${a.answer.slice(0, 80)}`).join('\n')}` : '',
    ambiguity.ambiguous ? `Ambiguity flags: ${ambiguity.reasons.join('; ')}.` : '',
  ].filter(Boolean).join('\n\n');

  throwIfAborted(signal);
  const planRes = await callChat(
    [
      { role: 'system', content: 'List the exact givens, hidden assumptions, and a short 2-4 step plan. Plain text only.' },
      { role: 'user', content: `<problem>\n${escapeBlock(text)}\n</problem>${memNotes ? `\n\n${memNotes}` : ''}` },
    ],
    false,
    null,
    { ...callOpts, samplingProfile: 'planning' }
  );
  const plan = (planRes.content || '').trim();
  graph.add({ id: 'plan', text: plan.slice(0, 400), status: 'ASSUMED', dependsOn: constraints.map((_, i) => `c${i + 1}`), confidence: 0.7 });
  emitThink(onChunk, `[phase 2] plan drafted (${plan.length} chars)\n`);

  throwIfAborted(signal);
  const draftRes = await callChat(
    [
      { role: 'system', content: 'Follow the plan and solve the problem directly. Show exact values and check every given constraint.' },
      { role: 'user', content: `<problem>\n${escapeBlock(text)}\n</problem>\n\n<plan>\n${escapeBlock(plan)}\n</plan>${ledger ? `\n\n<constraints>\n${escapeBlock(ledger)}\n</constraints>` : ''}` },
    ],
    false,
    null,
    { ...callOpts, samplingProfile: 'reasoning' }
  );
  const draft = (draftRes.content || '').trim();
  const dimWarnings = checkDimensionsAndBounds(`${text}\n${draft}`);
  const causal = analyzeCausalStructure(draft);
  const localWarnings = [...dimWarnings, ...causal.warnings];
  emitThink(onChunk, `[phase 3] draft (${draft.length} chars), warnings=${localWarnings.length}\n`);

  if (opts.resetContext === false) return draft;

  // phase 4 drops the plan and scratch prose so the checker does not anchor on earlier claims
  throwIfAborted(signal);
  const warnBlock = localWarnings.length ? `\n\nAutomated checks flagged:\n${localWarnings.map((w) => `- ${w}`).join('\n')}` : '';
  const resetRes = await callChat(
    [
      { role: 'system', content: 'Independent clean-context audit. Read only the problem, constraints, and candidate answer. Verify every number, unit, boundary case, and causal claim. If valid, return the answer cleanly; if flawed, return the corrected final answer only.' },
      { role: 'user', content: `<problem>\n${escapeBlock(text)}\n</problem>${ledger ? `\n\n<constraints>\n${escapeBlock(ledger)}\n</constraints>` : ''}\n\n<candidate>\n${escapeBlock(draft)}\n</candidate>${warnBlock}` },
    ],
    false,
    null,
    { ...callOpts, samplingProfile: 'verify' }
  );
  const finalText = (resetRes.content || '').trim() || draft;
  emitThink(onChunk, `[phase 4] clean-context audit complete (${finalText.length} chars)\n`);
  return finalText;
}