export type CoRefineAction = 'HALT' | 'RETHINK' | 'ALTERNATIVE';
export interface ConfidenceMetrics {
    signalSource: 'logprobs' | 'decision_model' | 'heuristic';
    tokenCount: number;
    meanConf: number;
    lowestGroupConf: number;
    tailConf: number;
    consilience: number;
    groupSize: number;
    earlyAbort: boolean;
    abortAt: number | null;
}
export interface SetsCandidate {
    index: number;
    paradigm: string;
    temperature: number;
    text: string;
    answer: string | null;
    confidence: number;
    metrics?: ConfidenceMetrics | null;
    soundness?: number | null;
    verified?: boolean;
    sandboxOk?: boolean | null;
    feedback?: string | null;
}
export interface SetsBudget {
    candidates: number;
    refineRounds: number;
    discardBottomFraction: number;
    useSandbox: boolean;
    useBlindVerify: boolean;
    temperatureSchedule: number[];
    paradigms: string[];
}
export type SetsEffort = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export declare function setsBudgetForEffort(effort: SetsEffort): SetsBudget;
export declare function extractFinalAnswer(text: string | null | undefined): string | null;
export declare function canonicalAnswer(text: string | null | undefined): string;
export declare function groupByAnswer(cands: SetsCandidate[]): Array<{
    answer: string;
    members: SetsCandidate[];
    weight: number;
    count: number;
}>;
export declare function vgSearchSelect(cands: SetsCandidate[], opts?: {
    discardBottomFraction?: number;
}): SetsCandidate[];
export declare function coRefineAction(state: {
    verified: boolean;
    confidence: number;
    round: number;
    maxRounds: number;
    flawedFeedback?: string | null;
}): CoRefineAction;
export declare function selectWinner(cands: SetsCandidate[], opts?: {
    sandboxCrossValidated?: boolean;
}): {
    winner: SetsCandidate;
    reason: 'sandbox' | 'unanimous' | 'weighted' | 'tiebreak';
    groups: Array<{
        answer: string;
        weight: number;
        count: number;
    }>;
};
//# sourceMappingURL=sets.d.ts.map