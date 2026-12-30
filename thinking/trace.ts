export type TraceMode = 'off' | 'flat' | 'hierarchical' | 'calls';
export type TraceStatus = 'ok' | 'error' | 'timeout' | 'aborted';

export interface TraceEvent {
  callId: number;
  parentCallId: number | null;
  depth: number;
  ts: number;
  model: string;
  phase: string;
  prompt: string;
  response: string;
  latencyMs: number;
  promptTokens: number | null;
  responseTokens: number | null;
  status: TraceStatus;
  error: string | null;
  concurrency: number;
}

export interface ProcessRewardRow {
  callId: number;
  phase: string;
  model: string;
  prompt: string;
  response: string;
  status: TraceStatus;
  latencyMs: number;
  label: number | null;
}

interface Scope {
  id: number;
  phase: string;
  depth: number;
}

export class TraceStore {
  events: TraceEvent[] = [];
  mode: TraceMode;
  maxEvents: number;
  dropped = 0;
  private byId = new Map<number, TraceEvent>();
  private nextCallId = 1;
  private nextScopeId = 1;
  private scopes: Scope[] = [];
  private startedAt = 0;

  constructor(mode: TraceMode = 'flat', maxEvents = 500) {
    this.mode = mode;
    this.maxEvents = maxEvents;
  }

  get depth(): number {
    return this.scopes.length ? this.scopes[this.scopes.length - 1]!.depth : 0;
  }

  get parentCallId(): number | null {
    return this.scopes.length ? this.scopes[this.scopes.length - 1]!.id : null;
  }

  pushScope(phase: string, depthOffset = 0): number {
    const depth = this.depth + 1 + depthOffset;
    const id = -this.nextScopeId++;
    this.scopes.push({ id, phase, depth });
    return id;
  }

  popScope(): void {
    this.scopes.pop();
  }

  markStart(): void {
    this.startedAt = Date.now();
  }

  begin(opts: {
    phase: string;
    model: string;
    prompt: string;
    concurrency: number;
    parentCallId?: number | null;
    depth?: number;
  }): number {
    const id = this.nextCallId++;
    const ev: TraceEvent = {
      callId: id,
      parentCallId: opts.parentCallId !== undefined ? opts.parentCallId : this.parentCallId,
      depth: opts.depth !== undefined ? opts.depth : this.depth,
      ts: Date.now(),
      model: opts.model,
      phase: opts.phase,
      prompt: opts.prompt,
      response: '',
      latencyMs: 0,
      promptTokens: null,
      responseTokens: null,
      status: 'ok',
      error: null,
      concurrency: opts.concurrency,
    };
    this.events.push(ev);
    this.byId.set(id, ev);
    if (this.events.length > this.maxEvents) {
      const evicted = this.events.shift();
      if (evicted) this.byId.delete(evicted.callId);
      this.dropped++;
    }
    return id;
  }

  end(callId: number, patch: Partial<TraceEvent>): void {
    const ev = this.byId.get(callId);
    if (!ev) return;
    ev.latencyMs = patch.latencyMs ?? ev.latencyMs;
    ev.response = patch.response ?? ev.response;
    ev.promptTokens = patch.promptTokens ?? ev.promptTokens;
    ev.responseTokens = patch.responseTokens ?? ev.responseTokens;
    ev.status = patch.status ?? ev.status;
    ev.error = patch.error ?? ev.error;
  }

  get size(): number {
    return this.events.length;
  }

  get durationMs(): number {
    return this.startedAt ? Date.now() - this.startedAt : 0;
  }

  toJSON(): TraceEvent[] {
    return this.events.map((e) => ({ ...e }));
  }

  replaySlice(fromCallId: number): { prior: TraceEvent[]; target: TraceEvent | null; after: TraceEvent[] } {
    const idx = this.events.findIndex((e) => e.callId === fromCallId);
    if (idx === -1) return { prior: [], target: null, after: [] };
    return {
      prior: this.events.slice(0, idx).map((e) => ({ ...e })),
      target: { ...this.events[idx] },
      after: this.events.slice(idx + 1).map((e) => ({ ...e })),
    };
  }

  toProcessRewardRows(label: number | null = null): ProcessRewardRow[] {
    return this.events.map((e) => ({
      callId: e.callId,
      phase: e.phase,
      model: e.model,
      prompt: e.prompt,
      response: e.response,
      status: e.status,
      latencyMs: e.latencyMs,
      label,
    }));
  }

  formatFlat(): string {
    if (!this.events.length) return '';
    const parts = this.events.map((e) => {
      const tok = e.promptTokens != null ? ` | ${e.promptTokens} in / ${e.responseTokens} out tok` : '';
      const head = `[call #${e.callId} | ${e.phase} | ${e.model} | ${e.latencyMs}ms${tok}]`;
      const promptTxt = e.prompt.length > 6000 ? e.prompt.slice(0, 6000) + '\n…[truncated]' : e.prompt;
      const respTxt = e.response.length > 6000 ? e.response.slice(0, 6000) + '\n…[truncated]' : e.response;
      const statusTxt = e.status !== 'ok' ? `\n[status: ${e.status}${e.error ? ' - ' + e.error : ''}]` : '';
      return `${head}\nPROMPT:\n${promptTxt}\n\nRESPONSE:\n${respTxt}${statusTxt}`;
    });
    return `<thinking>\n${parts.join('\n\n---\n\n')}\n</thinking>`;
  }

  formatHierarchical(): string {
    if (!this.events.length) return '';
    const byCall = new Map<number, TraceEvent>();
    for (let i = 0; i < this.events.length; i++) byCall.set(this.events[i].callId, this.events[i]);
    const kids = new Map<number, TraceEvent[]>();
    const roots: TraceEvent[] = [];
    for (let i = 0; i < this.events.length; i++) {
      const e = this.events[i];
      const p = e.parentCallId;
      if (p != null && p > 0 && p !== e.callId && byCall.has(p)) {
        let list = kids.get(p);
        if (!list) { list = []; kids.set(p, list); }
        list.push(e);
      } else {
        roots.push(e);
      }
    }
    const seen = new Set<number>();
    const render = (e: TraceEvent, depth: number): string => {
      if (seen.has(e.callId)) return '';
      seen.add(e.callId);
      const inner = (kids.get(e.callId) || []).map((k) => render(k, depth + 1)).filter(Boolean);
      const label = Number.isFinite(e.depth) && e.depth > 0 ? e.depth : depth;
      return `<thinking depth="${label}">\n[call #${e.callId} | ${e.phase} | ${e.model} | ${e.latencyMs}ms]\nPROMPT:\n${e.prompt.slice(0, 2000)}\n\nRESPONSE:\n${e.response.slice(0, 2000)}${inner.length ? '\n' + inner.join('\n') : ''}\n</thinking>`;
    };
    const out = roots.map((e) => render(e, 1)).filter(Boolean);
    for (let i = 0; i < this.events.length; i++) {
      if (!seen.has(this.events[i].callId)) {
        const block = render(this.events[i], 1);
        if (block) out.push(block);
      }
    }
    return out.join('\n');
  }

  formatCalls(): string {
    if (!this.events.length) return '';
    return this.events
      .map((e) => {
        const tag = e.parentCallId != null && e.parentCallId > 0 ? ` parent="#${e.parentCallId}"` : '';
        return `<thinking callId="${e.callId}" phase="${e.phase}" depth="${e.depth}"${tag}>\n[${e.model} | ${e.latencyMs}ms]\nPROMPT:\n${e.prompt.slice(0, 3000)}\n\nRESPONSE:\n${e.response.slice(0, 3000)}\n</thinking>`;
      })
      .join('\n');
  }

  format(): string {
    switch (this.mode) {
      case 'off': return '';
      case 'hierarchical': return this.formatHierarchical();
      case 'calls': return this.formatCalls();
      case 'flat':
      default: return this.formatFlat();
    }
  }

  summarize(): string {
    const total = this.events.length;
    const tokIn = this.events.reduce((a, e) => a + (e.promptTokens ?? 0), 0);
    const tokOut = this.events.reduce((a, e) => a + (e.responseTokens ?? 0), 0);
    const ms = this.events.reduce((a, e) => a + e.latencyMs, 0);
    const errs = this.events.filter((e) => e.status !== 'ok').length;
    const byPhase = new Map<string, number>();
    for (let i = 0; i < this.events.length; i++) {
      const p = this.events[i].phase;
      byPhase.set(p, (byPhase.get(p) || 0) + 1);
    }
    const phaseSummary = [...byPhase.entries()].map(([p, n]) => `${p}x${n}`).join(', ');
    return `trace: ${total} calls, ${tokIn} in / ${tokOut} out tokens, ${(ms / 1000).toFixed(1)}s llm time, ${errs} errors | phases: ${phaseSummary}${this.dropped ? ` | ${this.dropped} dropped` : ''}`;
  }
}

export interface ReplayOverride {
  prompt?: string;
  model?: string;
  messages?: Array<{ role: string; content: string }>;
  opts?: Record<string, unknown>;
}

export async function replayTrace(
  callChat: (msgs: Array<{ role: string; content: string }>, stream: boolean, onChunk: null, opts: Record<string, unknown>) => Promise<{ content: string; thinking?: string }>,
  trace: TraceStore,
  fromCallId: number,
  override: ReplayOverride = {}
): Promise<{ ok: boolean; prior: TraceEvent[]; original: TraceEvent | null; response: string; error?: string }> {
  const slice = trace.replaySlice(fromCallId);
  if (!slice.target) return { ok: false, prior: [], original: null, response: '', error: `callId ${fromCallId} not found` };
  let msgs: Array<{ role: string; content: string }> = override.messages ? override.messages : [];
  if (!msgs.length) {
    if (override.prompt !== undefined) {
      msgs = [{ role: 'user', content: override.prompt }];
    } else {
      try {
        const parsed = JSON.parse(slice.target.prompt);
        msgs = Array.isArray(parsed) ? parsed : [{ role: 'user', content: slice.target.prompt }];
      } catch {
        msgs = [{ role: 'user', content: slice.target.prompt }];
      }
    }
  }
  const runOpts: Record<string, unknown> = { ...(override.opts || {}), model: override.model || slice.target.model };
  try {
    const res = await callChat(msgs, false, null, runOpts);
    return { ok: true, prior: slice.prior, original: slice.target, response: res.content || '' };
  } catch (e) {
    return { ok: false, prior: slice.prior, original: slice.target, response: '', error: (e as Error).message };
  }
}