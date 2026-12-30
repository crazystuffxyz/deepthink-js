export interface BatchStats {
    calls: number;
    errors: number;
    rateLimited: number;
    timeouts: number;
    avgLatencyMs: number;
    p95LatencyMs: number;
}
export interface ConcurrencyCache {
    [model: string]: {
        level: number;
        when: number;
    };
}
export declare function isRateLimitError(err: unknown): boolean;
export declare function isTimeoutError(err: unknown): boolean;
export declare function loadConcurrencyCache(): ConcurrencyCache;
export declare function saveConcurrencyCache(cache: ConcurrencyCache): void;
type State = 'discovering' | 'settling' | 'stable' | 'backoff';
export declare class AdaptiveConcurrency {
    model: string;
    current: number;
    min: number;
    max: number;
    probeCalls: number;
    state: State;
    lastGood: number;
    firstBad: number;
    private stateBeforeBackoff;
    private cleanCount;
    private backoffUntil;
    private backoffBaseMs;
    private consecutivePressure;
    private lastLatencyAvg;
    private latencies;
    private loggedFirst429;
    onEvent: (msg: string) => void;
    constructor(opts: {
        model: string;
        start?: number;
        min?: number;
        max?: number;
        probeCalls?: number;
        backoffBaseMs?: number;
        onEvent?: (msg: string) => void;
    });
    get level(): number;
    canDispatch(): boolean;
    waitForDispatch(): Promise<void>;
    private double;
    private hitRateLimit;
    private enterSettling;
    private reprobeMidpoint;
    private roundCalls;
    private settle;
    private halve;
    private backoffBriefly;
    onBatch(stats: BatchStats): void;
    onError(err: unknown): void;
    save(): void;
}
export {};
//# sourceMappingURL=concurrency.d.ts.map