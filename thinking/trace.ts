// thinking/trace.ts
// call-audit trail for every LLM call. each callChat() is a TraceEvent with a
// sequential id, parent id, depth, phase, model, prompt/response, latency and
// status. modes: off, flat (default), hierarchical, calls.

export type TraceMode = 'off' | 'flat' | 'hierarchical' | 'calls';

export type TraceStatus = 'ok' | 'error' | 'timeout' | 'aborted';

export interface TraceEvent {
  callId: number;               // sequential (positive), assigned at begin()
  parentCallId: number | null;  // parent call id, or a negative scope id
  depth: number;                // nesting depth of the scope
  ts: number;                   // epoch ms at begin
  model: string;
  phase: string;                // 'think' | 'checks' | 'final' | 'compute' | 'meta' | 'generate' | ...
  prompt: string;               // full serialized messages
  response: string;
  latencyMs: number;
  promptTokens: number | null;
  responseTokens: number | null;
  status: TraceStatus;
  error: string | null;
  concurrency: number;          // in-flight calls at begin time
}

interface Scope {
  id: number;      // negative, so scope ids never collide with callIds
  phase: string;
  depth: number;
}

/**
 * TraceStore: append-only record of LLM calls. Scopes model the pipeline
 * hierarchy (generate -> think -> final), so parallel calls inside one scope
 * share a parent and keep deterministic ids.
 */
export class TraceStore {
  events: TraceEvent[] = [];
  mode: TraceMode;
  maxEvents: number;          // memory guard; overflow drops oldest
  dropped = 0;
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

  /** push a pipeline scope; returns a handle for pop() */
  pushScope(phase: string, depthOffset = 0): number {
    const depth = this.depth + 1 + depthOffset;
    // negative ids keep scopes out of the callId space (call 1 previously
    // self-parented to scope 1 and formatHierarchical rendered nothing)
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
    this.events.push({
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
    });
    if (this.events.length > this.maxEvents) {
      this.events.shift();
      this.dropped++;
    }
    return id;
  }

  end(callId: number, patch: Partial<TraceEvent>): void {
    const ev = this.events.find((e) => e.callId === callId);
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

  /** structured export — machine readable, independent of the XML formatters */
  toJSON(): TraceEvent[] {
    return this.events.map((e) => ({ ...e }));
  }

  /** one big <thinking> block containing the entire internal transcript */
  formatFlat(): string {
    if (!this.events.length) return '';
    const parts = this.events.map((e) => {
      const head = `[call #${e.callId} | ${e.phase} | ${e.model} | ${e.latencyMs}ms${e.promptTokens != null ? ' | ' + e.promptTokens + ' in / ' + e.responseTokens + ' out tok' : ''}]`;
      const promptTxt = e.prompt.length > 6000 ? e.prompt.slice(0, 6000) + '\n…[truncated]' : e.prompt;
      const respTxt = e.response.length > 6000 ? e.response.slice(0, 6000) + '\n…[truncated]' : e.response;
      const statusTxt = e.status !== 'ok' ? `\n[status: ${e.status}${e.error ? ' — ' + e.error : ''}]` : '';
      return `${head}\nPROMPT:\n${promptTxt}\n\nRESPONSE:\n${respTxt}${statusTxt}`;
    });
    return `<thinking>\n${parts.join('\n\n---\n\n')}\n</thinking>`;
  }

  /** nested depth-labelled blocks; children are calls whose parentCallId is
   *  another call's callId (scope ids are negative and never match) */
  formatHierarchical(): string {
    if (!this.events.length) return '';
    const byCall = new Map<number, TraceEvent>();
    for (const e of this.events) byCall.set(e.callId, e);
    const kids = new Map<number, TraceEvent[]>();
    const roots: TraceEvent[] = [];
    for (const e of this.events) {
      const p = e.parentCallId;
      if (p != null && p > 0 && p !== e.callId && byCall.has(p)) {
        if (!kids.has(p)) kids.set(p, []);
        kids.get(p)!.push(e);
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
      return (
        `<thinking depth="${label}">\n[call #${e.callId} | ${e.phase} | ${e.model} | ${e.latencyMs}ms]\n` +
        `PROMPT:\n${e.prompt.slice(0, 2000)}` +
        `\n\nRESPONSE:\n${e.response.slice(0, 2000)}` +
        (inner.length ? '\n' + inner.join('\n') : '') +
        `\n</thinking>`
      );
    };
    const out = roots.map((e) => render(e, 1)).filter(Boolean);
    // cyclic parent links leave events unreachable from roots; emit them anyway
    for (const e of this.events) {
      if (!seen.has(e.callId)) {
        const block = render(e, 1);
        if (block) out.push(block);
      }
    }
    return out.join('\n');
  }

  /** one block per LLM call, tagged with its id */
  formatCalls(): string {
    if (!this.events.length) return '';
    return this.events
      .map((e) => {
        const tag = e.parentCallId != null && e.parentCallId > 0 ? ` parent="#${e.parentCallId}"` : '';
        return (
          `<thinking callId="${e.callId}" phase="${e.phase}" depth="${e.depth}"${tag}>\n` +
          `[${e.model} | ${e.latencyMs}ms]\n` +
          `PROMPT:\n${e.prompt.slice(0, 3000)}\n\n` +
          `RESPONSE:\n${e.response.slice(0, 3000)}\n` +
          `</thinking>`
        );
      })
      .join('\n');
  }

  /** format according to the configured mode */
  format(): string {
    switch (this.mode) {
      case 'off':
        return '';
      case 'hierarchical':
        return this.formatHierarchical();
      case 'calls':
        return this.formatCalls();
      case 'flat':
      default:
        return this.formatFlat();
    }
  }

  /** human-readable summary line for pipeline end */
  summarize(): string {
    const total = this.events.length;
    const tokIn = this.events.reduce((a, e) => a + (e.promptTokens ?? 0), 0);
    const tokOut = this.events.reduce((a, e) => a + (e.responseTokens ?? 0), 0);
    const ms = this.events.reduce((a, e) => a + e.latencyMs, 0);
    const errs = this.events.filter((e) => e.status !== 'ok').length;
    const byPhase = new Map<string, number>();
    for (const e of this.events) byPhase.set(e.phase, (byPhase.get(e.phase) || 0) + 1);
    const phaseSummary = [...byPhase.entries()].map(([p, n]) => `${p}×${n}`).join(', ');
    return `trace: ${total} calls, ${tokIn} in / ${tokOut} out tokens, ${(ms / 1000).toFixed(1)}s llm time, ${errs} errors | phases: ${phaseSummary}${this.dropped ? ` | ${this.dropped} dropped (overflow)` : ''}`;
  }
}
