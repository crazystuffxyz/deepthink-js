import { decide } from './client.js';
import type { DecisionAnswer, DecisionProviderName, DecisionQuestion } from './schemas.js';
import type { TraceStore } from '../thinking/trace.js';
export type TaskKind = 'factual_qa' | 'math_numeric' | 'math_proof' | 'coding' | 'algorithmic' | 'research_synthesis' | 'logic_puzzle' | 'creative' | 'multimodal' | 'other';
export type SamplingProfile = 'code' | 'json' | 'creative' | 'reasoning' | 'verify' | 'planning';
export type IntuitionStrategy = 'invariant' | 'extremal' | 'working_backward' | 'auxiliary_element' | 'instantiate_patterns' | 'contradiction' | 'decomposition' | 'analogy' | 'direct_compute';
export type ExplorationMode = 'narrow' | 'balanced' | 'divergent';
export interface IntuitionAssessment {
    ok: boolean;
    backend: DecisionProviderName;
    model: string;
    fallbackUsed: boolean;
    latencyMs: number;
    trapRisk: number;
    strategy: IntuitionStrategy;
    explorationMode: ExplorationMode;
    novelty: number;
    checkFocus: string;
    bridgeDomains: string[];
    confidence: number;
    promptHint: string;
}
export interface CandidateBatchScore {
    ok: boolean;
    backend: DecisionProviderName;
    model: string;
    fallbackUsed: boolean;
    latencyMs: number;
    scores: number[];
}
export interface EffortPlan {
    ok: boolean;
    backend: DecisionProviderName;
    model: string;
    fallbackUsed: boolean;
    cached: boolean;
    latencyMs: number;
    difficulty: number;
    taskKind: TaskKind;
    needsCodeSandbox: boolean;
    needsParallelCompute: boolean;
    isProof: boolean;
    isDecomposable: boolean;
    recommendedDepth: 0 | 1 | 2 | 3;
    recommendedChecks: 0 | 1 | 2 | 3 | 4;
    samplingProfile: SamplingProfile;
    probeDomains: string[];
    confidence: number;
    entropy: number;
    answers?: Record<string, DecisionAnswer>;
}
interface BaseDecisionOptions {
    model?: string;
    provider?: DecisionProviderName;
    timeoutMs?: number;
    maxRetries?: number;
    signal?: AbortSignal;
    trace?: TraceStore;
    bypassCache?: boolean;
    baseUrl?: string;
    apiKey?: string;
    _decide?: typeof decide;
}
export interface PlanOptions extends BaseDecisionOptions {
    decisionModel?: string;
    decisionProvider?: DecisionProviderName;
}
export interface GateOptions extends BaseDecisionOptions {
}
export declare const PROBE_DOMAINS: string[];
export interface ToolRiskAssessment {
    ok: boolean;
    backend: DecisionProviderName;
    model: string;
    fallbackUsed: boolean;
    latencyMs: number;
    safeToRun: boolean;
    irreversible: boolean;
    verdict: 'run' | 'ask' | 'reject' | 'alternative';
    confidence: number;
    answers?: Record<string, DecisionAnswer>;
}
export interface CheckTriage {
    ok: boolean;
    backend: DecisionProviderName;
    model: string;
    fallbackUsed: boolean;
    latencyMs: number;
    soundness: number;
    confidence: number;
    action: 'accept' | 'recheck' | 'rethink' | 'alternative';
    shouldRunChecks: boolean;
}
export interface RelevanceAssessment {
    ok: boolean;
    backend: DecisionProviderName;
    model: string;
    fallbackUsed: boolean;
    latencyMs: number;
    aboutTarget: boolean;
    claimSupported: boolean;
    probability: number;
    claimProbability: number;
}
export interface DomainSelection {
    ok: boolean;
    backend: DecisionProviderName;
    model: string;
    fallbackUsed: boolean;
    latencyMs: number;
    domains: string[];
}
export interface ComplexityDecision {
    ok: boolean;
    backend: DecisionProviderName;
    model: string;
    fallbackUsed: boolean;
    latencyMs: number;
    level: 'small' | 'medium' | 'large';
    backendNeeded: boolean;
    frontend: boolean;
    reason: string;
}
export declare function buildPlanQuestions(): DecisionQuestion[];
export declare function heuristicPlanConfig(inputText: string): EffortPlan;
export declare function planEffortConfig(input: unknown, opts?: PlanOptions): Promise<EffortPlan>;
export declare function assessIntuition(input: unknown, opts?: PlanOptions): Promise<IntuitionAssessment>;
export declare function scoreToolCandidates(input: {
    goal: string;
    candidates: Array<Record<string, unknown> | string>;
    state?: unknown;
}, opts?: GateOptions): Promise<CandidateBatchScore>;
export declare function assessToolRisk(input: {
    tool: string;
    params: Record<string, unknown>;
    context?: string;
}, opts?: GateOptions): Promise<ToolRiskAssessment>;
export declare function triageCandidate(input: {
    problem: string;
    candidate: string;
    deterministicOk?: boolean | null;
    deterministicDetail?: string;
}, opts?: GateOptions): Promise<CheckTriage>;
export declare function assessResearchInput(input: {
    query: string;
    targetCompany?: string;
    ticker?: string;
    snippet?: string;
}, opts?: GateOptions): Promise<RelevanceAssessment>;
export declare function selectProbeDomains(problem: string, opts?: GateOptions & {
    count?: number;
}): Promise<DomainSelection>;
export declare function classifyComplexityDecision(task: string, opts?: GateOptions): Promise<ComplexityDecision>;
export {};
//# sourceMappingURL=router.d.ts.map