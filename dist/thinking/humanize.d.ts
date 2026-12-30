declare const AI_TELL_WORDS: string[];
declare function extractClaims(text: string): string[];
declare function claimsSurvived(original: string, rewritten: string): string[];
export declare function stylometricScore(text: string): {
    score: number;
    tells: string[];
    burstiness: number;
    ttr: number;
    repeatedOpeners: number;
};
export declare function humanizeText(callChat: any, text: string, opts?: any): Promise<any>;
export { AI_TELL_WORDS, extractClaims, claimsSurvived };
//# sourceMappingURL=humanize.d.ts.map