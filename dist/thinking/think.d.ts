import type { Message } from './types.js';
import type { ConfidenceMetrics, TokenLogprob } from './confidenceDynamics.js';
type ChunkMeta = {
    kind: 'content' | 'thinking';
};
type OnChunk = (chunk: string, meta: ChunkMeta) => void;
type CallChat = (messages: Message[], stream: boolean, onChunk: OnChunk | null, opts: Record<string, unknown>) => Promise<{
    content: string;
    thinking?: string;
    logprobs?: TokenLogprob[] | null;
}>;
export interface ProbeMetric extends ConfidenceMetrics {
    tag: string;
    index: number;
    answer: string | null;
    confidence: number;
    weight: number;
    temperature: number;
}
export interface ThinkAnswer {
    tag: string;
    answer: string | null;
    conf?: number;
    weight?: number;
    metrics?: ConfidenceMetrics | null;
    temperature?: number;
}
export interface ThinkResults {
    analysis?: string;
    answers?: ThinkAnswer[];
    consensus?: string | null;
    agreement?: number;
    consensusText?: string | null;
    syntheticThinking?: string | null;
    streamedThinking?: boolean;
    probeMetrics?: ProbeMetric[];
    signalSource?: ConfidenceMetrics['signalSource'];
    setsReason?: string | null;
    setsWinner?: string | null;
    earlyAborts?: number;
}
export declare function runThink(callChat: CallChat, inputText: string, depth: number, opts: Record<string, unknown>): Promise<ThinkResults>;
export {};
//# sourceMappingURL=think.d.ts.map