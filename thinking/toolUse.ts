import { z } from 'zod';
import { tryParseJsonSafe } from '../parse/json.js';
import { ToolCallSchema } from '../parse/llmSchemas.js';
import { stripThinkBlocks, messagesToText } from './dataTypes.js';
import { runJSSandbox, runPythonSandbox } from '../codeGenerator/index.js';
import { runZ3Bridge, runLeanBridge } from './geniusEngine.js';

type Tool = { name: string; description: string; params: Record<string, string>; run?: (params: Record<string, unknown>) => Promise<unknown> };
type ToolCall = { tool: string; params?: Record<string, unknown>; code?: string };
type ChatResult = { content: string; thinking?: string };
type CallChat = (msgs: ChatMessage[], stream: boolean, onChunk: null, opts: Record<string, unknown>) => Promise<ChatResult>;
type ChatMessage = { role: string; content: string };

const ToolCallLooseSchema = ToolCallSchema.extend({
  code: z.string().optional(),
});

const DEFAULT_TOOLS: Tool[] = [
  { name: 'js_eval', description: 'Run JavaScript in a sandbox and return the printed output.', params: { code: 'string: complete Node.js script' } },
  { name: 'py_eval', description: 'Run Python in a sandbox and return the printed output.', params: { code: 'string: complete Python 3 script' } },
  { name: 'finish', description: 'Call this when the answer is ready. params.answer holds the final text.', params: { answer: 'string: the final user-facing answer' } },
];

const FORMAL_TOOLS: Tool[] = [
  { name: 'z3_eval', description: 'Check an SMT-LIB 2 constraint problem with z3 (returns available:false if z3 is absent).', params: { smt: 'string: SMT-LIB 2 script' } },
  { name: 'lean_check', description: 'Type-check a Lean 4 proof snippet with lean (returns available:false if lean is absent).', params: { code: 'string: Lean 4 source' } },
];

const ALL_TOOLS: Tool[] = [...DEFAULT_TOOLS, ...FORMAL_TOOLS];

function describeTools(tools: Tool[]): string {
  return tools.map((t) => `- ${t.name}: ${t.description}\n  params: ${JSON.stringify(t.params)}`).join('\n');
}

function parseToolCall(text: string): ToolCall | null {
  const parsed = tryParseJsonSafe(String(text || ''), ToolCallLooseSchema);
  return parsed && parsed.tool ? parsed : null;
}

async function executeTool(call: ToolCall, tools: Tool[]): Promise<{ name: string; run: () => Promise<unknown> }> {
  const map = new Map(tools.map((t) => [t.name, t]));
  return {
    name: call.tool,
    async run() {
      const t = map.get(call.tool);
      if (!t) throw new Error(`Unknown tool: ${call.tool}`);
      const params = call.params && typeof call.params === 'object' && !Array.isArray(call.params) ? call.params : {};
      const code = String(params.code ?? call.code ?? '');
      if (call.tool === 'js_eval') return await runJSSandbox(code);
      if (call.tool === 'py_eval') return await runPythonSandbox(code);
      if (call.tool === 'z3_eval') return JSON.stringify(runZ3Bridge(String(params.smt ?? code)));
      if (call.tool === 'lean_check') return JSON.stringify(runLeanBridge(code));
      if (typeof t.run === 'function') return await t.run(params);
      return null;
    },
  };
}

type TraceStep = { step: number; call: ToolCall; output?: unknown };

async function toolLoop(callChat: CallChat, input: unknown, opts: { tools?: Tool[] | boolean; maxSteps?: number; signal?: AbortSignal; [k: string]: unknown } = {}): Promise<{ answer: string; steps: TraceStep[]; finished: boolean }> {
  const tools = Array.isArray(opts.tools) ? (opts.tools as Tool[]) : DEFAULT_TOOLS;
  const max = Math.max(1, Math.min(opts.maxSteps || 5, 12));
  const sys = 'You have access to tools. When you want to use one, output ONLY valid JSON of the form ' +
    '{"tool":"<name>","params":{...}}. To finish, output {"tool":"finish","params":{"answer":"..."}}.\n\n' +
    'Tools available:\n' + describeTools(tools);
  const msgs: ChatMessage[] = [
    { role: 'system', content: sys },
    { role: 'user', content: messagesToText(input) },
  ];
  const trace: TraceStep[] = [];
  for (let i = 0; i < max; i++) {
    if (opts.signal?.aborted) {
      const err = new Error('aborted');
      err.name = 'AbortError';
      throw err;
    }
    const r = await callChat(msgs, false, null, { ...opts, think: false, autoSystemPrompt: false, samplingProfile: 'reasoning' } as unknown as Record<string, unknown>);
    const text = stripThinkBlocks(r.content || '');
    const call = parseToolCall(text);
    if (!call) return { answer: text.trim(), steps: trace, finished: true };
    trace.push({ step: i + 1, call });
    if (call.tool === 'finish') return { answer: String(call.params?.answer ?? '').trim(), steps: trace, finished: true };
    let output: unknown = '';
    try {
      const exec = await executeTool(call, tools);
      output = await exec.run();
    } catch (e) {
      output = `ERROR: ${(e as Error).message}`;
    }
    trace[trace.length - 1].output = output;
    msgs.push({ role: 'assistant', content: text.trim() });
    msgs.push({ role: 'user', content: `Tool ${call.tool} returned:\n${String(output).slice(0, 2000)}\n\nDecide next step.` });
  }
  return { answer: String(trace.at(-1)?.output ?? ''), steps: trace, finished: false };
}

export { toolLoop, parseToolCall, describeTools, DEFAULT_TOOLS, FORMAL_TOOLS, ALL_TOOLS };
export type { Tool, ToolCall, TraceStep };