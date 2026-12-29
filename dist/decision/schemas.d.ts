export type DecisionProviderName = 'ollama' | 'cloudflare' | 'openrouter' | 'typesafe' | 'compat' | 'heuristic';
export interface NoulQuestion {
    id: string;
    type: 'noul';
    instructions: string;
    criteria?: {
        false?: string;
        true?: string;
    };
}
export interface ChoiceQuestion {
    id: string;
    type: 'choice';
    instructions: string;
    criteria: Record<string, string | null>;
}
export interface ScoreQuestion {
    id: string;
    type: 'score';
    instructions: string;
    criteria: string[];
}
export type DecisionQuestion = NoulQuestion | ChoiceQuestion | ScoreQuestion;
export interface NoulAnswer {
    type: 'noul';
    noul: number;
}
export interface ChoiceAnswer {
    type: 'choice';
    choice: string;
    probabilities: Record<string, number>;
    confidence: number;
}
export interface ScoreAnswer {
    type: 'score';
    score: number;
    legend?: Record<string, string>;
    probabilities?: Record<string, number>;
    confidence?: number;
}
export type DecisionAnswer = NoulAnswer | ChoiceAnswer | ScoreAnswer;
export interface DecisionResult {
    ok: boolean;
    backend: DecisionProviderName;
    model: string;
    answers: Record<string, DecisionAnswer>;
    latencyMs: number;
    inputTokens: number | null;
    fallbackUsed: boolean;
    cached: boolean;
    error?: string;
}
export declare function withOther(criteria: Record<string, string | null>, otherLabel?: string): Record<string, string | null>;
export declare function validateState(state: unknown): string | null;
export declare function validateQuestion(q: DecisionQuestion): string | null;
export declare function normalizeQuestions(questions: DecisionQuestion[] | Record<string, DecisionQuestion>): Record<string, DecisionQuestion>;
export declare function estimateTokens(state: unknown, questions: DecisionQuestion[] | Record<string, DecisionQuestion>): number;
export declare function normalizeAnswers(raw: unknown, requested: Record<string, DecisionQuestion> | DecisionQuestion[]): Record<string, DecisionAnswer> | null;
export declare function entropyOf(probs: Record<string, number>): number;
//# sourceMappingURL=schemas.d.ts.map