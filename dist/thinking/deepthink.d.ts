import { EventEmitter } from 'node:events';
import PQueue from 'p-queue';
import { compareResults } from '../codeGenerator/run.js';
import { TraceStore } from './trace.js';
import type { TraceMode } from './trace.js';
import { AdaptiveConcurrency } from './concurrency.js';
import type { EffortPlan, CheckTriage } from '../decision/router.js';
import type { DecisionProviderName } from '../decision/schemas.js';
declare const SAMPLING: {
    creative: {
        temperature: number;
        top_p: number;
        top_k: number;
    };
    reasoning: {
        temperature: number;
        top_p: number;
        top_k: number;
    };
    json: {
        temperature: number;
        top_p: number;
        top_k: number;
    };
    verify: {
        temperature: number;
        top_p: number;
        top_k: number;
    };
    code: {
        temperature: number;
        top_p: number;
        top_k: number;
    };
};
type LogLevel = 'info' | 'warn' | 'error' | 'debug';
type LogEvent = {
    level: LogLevel;
    msg: string;
    source: string;
    ts: number;
};
type Check = {
    correct: boolean;
    feedback: string | null;
};
type CheckResult = Check;
type ChatMessage = {
    role: string;
    content: string;
    images?: string[];
    name?: string;
};
type ChatParams = {
    model?: string;
    messages: ChatMessage[];
    stream?: boolean;
    options?: Record<string, unknown>;
    think?: boolean | string;
    format?: string | object;
    keep_alive?: string;
    max_tokens?: number;
    onChunk?: ((chunk: string, meta: {
        kind: 'content' | 'thinking';
    }) => void) | null;
    ollamaOutput?: boolean;
    signal?: AbortSignal;
};
type LogprobEntry = {
    token: string;
    logprob: number;
    top_logprobs?: Array<{
        token: string;
        logprob: number;
    }>;
};
type ChatResult = {
    content: string;
    thinking?: string;
    promptTokens?: number | null;
    responseTokens?: number | null;
    latencyMs?: number | null;
    logprobs?: LogprobEntry[] | null;
};
type ProviderClient = {
    chat: (p: ChatParams) => Promise<ChatResult>;
};
/** per-call wire stats feeding the adaptive concurrency scaler */
type BatchStats = {
    calls: number;
    errors: number;
    rateLimited: number;
    timeouts: number;
    latencies: number[];
};
/** one checker persona: base personas respect the checks budget, `full` ones read the whole draft */
type CheckerPersona = {
    label: string;
    system: string;
    model?: string;
    full?: boolean;
};
type DeepthinkOptions = {
    model?: string;
    type?: string;
    depth?: number;
    checks?: number;
    checkStyle?: 'full' | 'blind';
    onChunk?: ((chunk: string, meta: {
        kind: 'content' | 'thinking';
    }) => void) | null;
    mixtureModels?: Array<string | {
        name: string;
        callChat?: (...a: unknown[]) => Promise<unknown>;
    }>;
    mixtureJudge?: (...a: unknown[]) => Promise<unknown>;
    evolve?: boolean;
    evolveOnly?: boolean;
    evolvePop?: number;
    evolveGenerations?: number;
    evolveRunId?: string;
    evolvedApply?: string;
    tools?: boolean | object;
    planExecute?: boolean;
    debate?: boolean;
    selfConsistency?: boolean;
    selfConsistencySamples?: number;
    reflexion?: boolean;
    calibrate?: boolean;
    _calibration?: Record<string, {
        wins: number;
        losses: number;
    }>;
    _groundTruth?: unknown;
    analytical?: boolean;
    cognitiveFlow?: boolean;
    _skipAnalytical?: boolean;
    _skipCognitiveFlow?: boolean;
    systemPrompt?: string;
    autoSystemPrompt?: boolean;
    images?: string[];
    enableCode?: boolean;
    samplingProfile?: keyof typeof SAMPLING;
    options?: Record<string, unknown>;
    temperature?: number;
    top_p?: number;
    top_k?: number;
    num_predict?: number;
    format?: string | object;
    think?: boolean | string;
    keep_alive?: string;
    max_tokens?: number;
    ollamaOutput?: boolean;
    autoChoose?: boolean;
    forceStream?: boolean;
    _globalBudget?: {
        llmCalls: number;
        maxLLMCalls: number;
    };
    _brain?: Brain;
    humanBrain?: boolean;
    maxCheckIterations?: number;
    monitorWindowSize?: number;
    _lastResultFailed?: string;
    _compressMessages?: ChatMessage[];
    _truncatableMessages?: ChatMessage[];
    verbose?: boolean;
    provider?: string;
    _trace?: TraceStore;
    _batchStats?: BatchStats;
    _phase?: string;
    _depth?: number;
    _parentCallId?: number | null;
    signal?: AbortSignal;
    allowLocalFiles?: boolean;
    effort?: 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'auto';
    decisionModel?: string;
    decisionProvider?: DecisionProviderName;
    probeDomains?: string[];
    _coRefineHint?: string;
    [k: string]: unknown;
};
declare class Brain {
    workingMemory: Array<{
        _failCount?: number;
    } & Record<string, unknown>>;
    semantic: string[];
    capacity: number;
    constructor(opts?: {
        capacity?: number;
    });
    isOverCapacity(): boolean;
    evict(): Array<Record<string, unknown>>;
    appendToSemantic(s: string): void;
    add(k: string, v: string, p?: number): void;
    getContextBlock(): string;
}
declare class Async {
    private chain;
    run<T>(fn: () => Promise<T>): Promise<T>;
}
declare class Metacognitive {
    windowSize: number;
    similarityThreshold: number;
    maxSameFeedback: number;
    _rHist: string[];
    _fHist: string[];
    interventions: number;
    _best: string | null;
    _bestScore: number;
    emit: (event: string, payload: LogEvent) => void;
    constructor(opts?: {
        windowSize?: number;
        similarityThreshold?: number;
        maxSameFeedback?: number;
        emit?: (event: string, payload: LogEvent) => void;
    });
    _score(text: string, passed?: number): number;
    updateBest(text: string, passed?: number): void;
    _jaccard(a: string, b: string, n?: number): number;
    trackResponse(text: string): boolean;
    trackFeedback(failed: Check[]): boolean;
    interrupt(current: string): string;
    reset(): void;
}
export type EffortTier = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export interface EffortProfile {
    depth: number;
    checks: number;
    probeCount: number;
    probeNumPredict: number;
    refineRounds: number;
    num_predict: number;
    useSets: boolean;
    useSandbox: boolean;
}
export declare const EFFORT_PROFILES: Record<EffortTier, EffortProfile>;
/** ollama /api/show capability probe; null when the probe cannot answer */
export declare function modelSupportsThinking(model: string, opts?: string | {
    host?: string;
    provider?: string;
}): Promise<boolean | null>;
export declare class Deepthink extends EventEmitter {
    model: string;
    auditModel: string;
    apiKeys: string[];
    currentKeyIndex: number;
    clientOptions: Record<string, unknown>;
    limiter: PQueue;
    concurrencyScaler: AdaptiveConcurrency | null;
    traceMode: TraceMode;
    _keyFailures: Map<string, {
        count: number;
        quarantineUntil: number;
    }>;
    _keyMutex: Async;
    _globalLogBridge: (e: LogEvent) => void;
    _lastTrace: TraceStore | null;
    _lastPlan: EffortPlan | null;
    _lastTriage: CheckTriage | null;
    _lastSoundness: number | null;
    _activeCalls: number;
    _batch: BatchStats;
    static BrainMemory: typeof Brain;
    static MetacognitiveMonitor: typeof Metacognitive;
    static AsyncMutex: typeof Async;
    static compareResults: typeof compareResults;
    static PYTHON_BIN: string | null;
    static SANDBOX_GT_SENTINEL: string;
    static SAMPLING: {
        creative: {
            temperature: number;
            top_p: number;
            top_k: number;
        };
        reasoning: {
            temperature: number;
            top_p: number;
            top_k: number;
        };
        json: {
            temperature: number;
            top_p: number;
            top_k: number;
        };
        verify: {
            temperature: number;
            top_p: number;
            top_k: number;
        };
        code: {
            temperature: number;
            top_p: number;
            top_k: number;
        };
    };
    static QWEN_DEFAULTS: {
        temperature: number;
        top_p: number;
        top_k: number;
    };
    constructor(model?: string, apiKeys?: string[], clientOptions?: Record<string, unknown>, concurrency?: number, auditModel?: string | null, extra?: {
        adaptiveConcurrency?: boolean;
        traceMode?: string;
        maxConcurrency?: number;
    });
    /**
     * Cleans up global event listeners to prevent memory leaks.
     * Call this when you are finished with a Deepthink instance in long-running applications.
     */
    destroy(): void;
    _log(level: LogLevel, source: string, msg: string): void;
    /** synthetic trace event for decision gates that are not LLM calls */
    _traceNote(trace: TraceStore | null | undefined, phase: string, model: string, note: string, response?: string): void;
    _syncConcurrency(): void;
    _newBatch(): BatchStats;
    /** queue a task on the limiter; p-queue types add `void` for paused queues */
    private _enqueue;
    /** sibling modules type callChat with unknown[] messages; adapt once */
    private _looseCallChat;
    /** accumulate per-call stats (attempts that hit the wire) */
    _recordBatchCall(ok: boolean, rateLimited: boolean, timedOut: boolean, latencyMs: number, batch?: BatchStats): void;
    /** hand one finished batch to the scaler so it can double/hold/halve. */
    _flushBatch(b: BatchStats): void;
    /** when all in-flight direct calls drain, hand the instance batch to the scaler.
     *  generate() flows flush their own per-call batch instead (see generate). */
    _maybeFlushBatch(): void;
    getNextApiKey(): Promise<string | null>;
    _markKeyFailure(key: string | null): void;
    _markKeySuccess(key: string | null): void;
    buildClient(key: string | null): ProviderClient;
    normalizeMessages(input: unknown, opts?: DeepthinkOptions): ChatMessage[];
    /** hyperparameter tuner: bounded and fed a short task summary, never the
     *  whole prompt; falls back to null (profile defaults) if it won't emit JSON. */
    private _chooseSampling;
    callChat(messages: ChatMessage[], stream?: boolean, onChunk?: ((chunk: string, meta: {
        kind: 'content' | 'thinking';
    }) => void) | null, opts?: DeepthinkOptions): Promise<ChatResult>;
    detectComputeNeeds(input: unknown, opts?: DeepthinkOptions): Promise<{
        mode: 'none' | 'single' | 'parallel';
        task?: string;
        tasks?: string[];
    }>;
    /** the persona roster for one check pass (shared by runChecks and the loop's counts) */
    private _checkerRoster;
    /** fast triage gate before the checker pass; null unless the model itself answered */
    private _triageCheckPass;
    runChecks(input: unknown, response: string, checksCount: number, opts?: DeepthinkOptions, groundTruth?: {
        value: unknown;
        sandboxValidated?: boolean;
    } | null, sandboxPrefix?: ChatMessage[], roster?: CheckerPersona[]): Promise<CheckResult[]>;
    consolidateBrainMemory(brain: Brain, opts?: DeepthinkOptions): Promise<void>;
    /** effort=auto planning; any failure leaves depth/checks on legacy defaults */
    private _planEffort;
    generate(input: unknown, opts?: DeepthinkOptions): Promise<unknown>;
    private _generateInner;
}
export default Deepthink;
//# sourceMappingURL=deepthink.d.ts.map