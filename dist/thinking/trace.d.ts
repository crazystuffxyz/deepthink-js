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
export declare class TraceStore {
    events: TraceEvent[];
    mode: TraceMode;
    maxEvents: number;
    dropped: number;
    private byId;
    private nextCallId;
    private nextScopeId;
    private scopes;
    private startedAt;
    constructor(mode?: TraceMode, maxEvents?: number);
    get depth(): number;
    get parentCallId(): number | null;
    pushScope(phase: string, depthOffset?: number): number;
    popScope(): void;
    markStart(): void;
    begin(opts: {
        phase: string;
        model: string;
        prompt: string;
        concurrency: number;
        parentCallId?: number | null;
        depth?: number;
    }): number;
    end(callId: number, patch: Partial<TraceEvent>): void;
    get size(): number;
    get durationMs(): number;
    toJSON(): TraceEvent[];
    replaySlice(fromCallId: number): {
        prior: TraceEvent[];
        target: TraceEvent | null;
        after: TraceEvent[];
    };
    toProcessRewardRows(label?: number | null): ProcessRewardRow[];
    formatFlat(): string;
    formatHierarchical(): string;
    formatCalls(): string;
    format(): string;
    summarize(): string;
}
export interface ReplayOverride {
    prompt?: string;
    model?: string;
    messages?: Array<{
        role: string;
        content: string;
    }>;
    opts?: Record<string, unknown>;
}
export declare function replayTrace(callChat: (msgs: Array<{
    role: string;
    content: string;
}>, stream: boolean, onChunk: null, opts: Record<string, unknown>) => Promise<{
    content: string;
    thinking?: string;
}>, trace: TraceStore, fromCallId: number, override?: ReplayOverride): Promise<{
    ok: boolean;
    prior: TraceEvent[];
    original: TraceEvent | null;
    response: string;
    error?: string;
}>;
//# sourceMappingURL=trace.d.ts.map