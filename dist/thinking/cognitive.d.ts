import { CognitiveMemory } from './cognitiveMemory.js';
export * from './cognitiveMemory.js';
type ChunkMeta = {
    kind: 'content' | 'thinking';
};
type OnChunk = (chunk: string, meta: ChunkMeta) => void;
type CallChat = (msgs: Array<{
    role: string;
    content: string;
}>, stream: boolean, onChunk: OnChunk | null, opts: Record<string, unknown>) => Promise<{
    content: string;
    thinking?: string;
}>;
export interface CognitiveFlowOptions {
    signal?: AbortSignal;
    onChunk?: OnChunk;
    cognitiveMemory?: CognitiveMemory;
    resetContext?: boolean;
    [k: string]: unknown;
}
export declare function runCognitiveFlow(callChat: CallChat, input: string, opts?: CognitiveFlowOptions): Promise<string>;
//# sourceMappingURL=cognitive.d.ts.map