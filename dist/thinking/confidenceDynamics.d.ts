export interface TokenLogprob {
    token: string;
    logprob: number;
    top_logprobs?: Array<{
        token: string;
        logprob: number;
    }>;
}
export interface ConfidenceMetrics {
    signalSource: 'logprobs' | 'decision_model' | 'heuristic';
    tokenCount: number;
    meanConf: number;
    lowestGroupConf: number;
    bottom10GroupConf?: number;
    tailConf: number;
    consilience: number;
    groupSize: number;
    earlyAbort: boolean;
    abortAt: number | null;
    confScale?: 'deepconf' | 'probability';
}
export interface TrajectoryOptions {
    groupSize?: number;
    tailFraction?: number;
    warmup?: number;
    window?: number;
    abortThreshold?: number;
    difficulty?: number;
}
export declare function perTokenConfidence(t: TokenLogprob): number;
export declare function consilienceScore(confs: number[], opts?: {
    difficulty?: number;
}): number;
export declare function shouldAbortEarly(confs: number[], opts?: {
    warmup?: number;
    window?: number;
    threshold?: number;
}): {
    abort: boolean;
    at: number | null;
};
export declare function analyzeTrajectory(logprobs: TokenLogprob[], opts?: TrajectoryOptions): ConfidenceMetrics;
export declare function makeEarlyAbort(opts?: TrajectoryOptions): {
    push(t: TokenLogprob): {
        abort: boolean;
        at: number | null;
    };
    abortedAt(): number | null;
    reset(): void;
};
export declare function combineFallbackSignals(signals: {
    soundness?: number | null;
    verbalConfidence?: number | null;
    structural?: {
        hasExploration?: boolean;
        tokenCount?: number;
    } | null;
}): {
    score: number;
    signalSource: 'decision_model' | 'heuristic';
};
//# sourceMappingURL=confidenceDynamics.d.ts.map