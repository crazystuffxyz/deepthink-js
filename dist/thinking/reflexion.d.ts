export declare function keyFor(text: string): string;
export declare function findRelevant<T extends {
    key?: string;
    uses?: number;
    wins?: number;
}>(lessons: T[], input: string, k?: number, threshold?: number): T[];
type CallChat = (msgs: unknown[], stream: boolean, onChunk: null, opts: Record<string, unknown>) => Promise<{
    content: string;
}>;
export declare function writeLesson(callChat: CallChat, input: unknown, failure: string, opts: Record<string, unknown>): Promise<string>;
export interface Lesson {
    input?: string;
    lesson: string;
    key?: string;
    at?: number;
    verified?: boolean;
    skipped?: boolean;
    uses?: number;
    wins?: number;
    lastUsedAt?: number;
}
export interface LearnProof {
    verified?: boolean;
    kind?: string;
}
export interface ReflexionStore {
    list(): Lesson[];
    add(l: Lesson): Lesson;
    recall(input: string, k?: number): Lesson[];
    recordOutcome(lessonKey: string, helped: boolean): void;
    prune(maxSize?: number): number;
    size(): number;
}
export declare function makeReflexionStore(initial?: Lesson[]): ReflexionStore;
export interface Reflexion {
    store: ReflexionStore;
    getHint(): Promise<string>;
    learn(failure: string, proof?: boolean | LearnProof): Promise<Lesson>;
}
export declare function attachReflexion(callChat: CallChat, input: unknown, opts?: {
    lessons?: Lesson[];
    memory?: ReflexionStore;
    topK?: number;
    groundedOnly?: boolean;
    [k: string]: unknown;
}): Reflexion;
export {};
//# sourceMappingURL=reflexion.d.ts.map