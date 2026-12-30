import type { TraceStore } from '../thinking/trace.js';
import type { DecisionAnswer, DecisionProviderName, DecisionQuestion, DecisionResult } from './schemas.js';
export interface DecideOptions {
    state: any;
    questions: DecisionQuestion[] | Record<string, DecisionQuestion>;
    images?: string[];
    model?: string;
    provider?: DecisionProviderName;
    timeoutMs?: number;
    signal?: AbortSignal;
    baseUrl?: string;
    apiKey?: string;
    accountId?: string;
    maxRetries?: number;
    bypassCache?: boolean;
    maxPayloadBytes?: number;
    blockPrivateIps?: boolean;
    trace?: TraceStore;
    heuristic?: (state: any, questions: Record<string, DecisionQuestion>) => Record<string, DecisionAnswer> | null;
    calibrationPath?: string;
    onCalibration?: (rec: CalibrationRecord) => void;
}
export interface CalibrationRecord {
    ts: number;
    backend: string;
    model: string;
    latencyMs: number;
    predictedProb?: number;
    confidence: number;
    chosenConfig: string;
    actualOutcome: number | null;
    [k: string]: unknown;
}
export interface CalibrationSummary {
    n: number;
    meanBrier: number | null;
    meanConfidence: number | null;
    outcomesFilled: number;
}
export declare function appendCalibration(filePath: string, rec: CalibrationRecord): void;
export declare function readCalibration(filePath: string): CalibrationRecord[];
export declare function brierScore(preds: Array<{
    p: number;
    y: number;
}>): number;
export declare function calibrationSummary(records: CalibrationRecord[] | unknown): CalibrationSummary;
export declare function decisionCacheKey(input: {
    state: unknown;
    questions: DecisionQuestion[] | Record<string, DecisionQuestion>;
    model?: string;
    provider?: string;
    images?: string[];
}): string;
export declare class DecisionCache {
    private store;
    private ttlOverride;
    readonly maxEntries: number;
    constructor(opts?: {
        ttlMs?: number;
        maxEntries?: number;
    });
    get ttlMs(): number;
    get size(): number;
    get(key: string): DecisionResult | null;
    set(key: string, value: DecisionResult): void;
    delete(key: string): boolean;
    clear(): void;
}
export declare const decisionCache: DecisionCache;
export declare function resetDecisionCache(): void;
export declare function setDecisionDiscoveryFailTtlMs(ms: number | null): void;
export declare function resetDecisionDiscoveryCache(): void;
export declare function heuristicAnswers(_state: any, questions: DecisionQuestion[] | Record<string, DecisionQuestion>): Record<string, DecisionAnswer> | null;
export declare function decide(opts: DecideOptions): Promise<DecisionResult>;
//# sourceMappingURL=client.d.ts.map