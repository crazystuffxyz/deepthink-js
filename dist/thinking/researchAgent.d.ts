import { sanitizeHtml } from '../internet/extractFromUrl.js';
declare const DEFAULT_NEGATIVE_URL_PATTERNS: RegExp[];
declare const DEFAULT_ACADEMIC_WHITELIST: Set<string>;
declare const DEFAULT_ACADEMIC_BLACKLIST: Set<string>;
export declare function primarySourceWeight(url: string): number;
export interface EvidenceEdge {
    from: number;
    to: number;
    type: 'SUPPORTS' | 'CONTRADICTS' | 'SUPERSEDES' | 'DERIVED_FROM';
    weight: number;
}
export interface EvidenceGraph {
    nodes: Array<{
        id: number;
        claim: string;
        authority: number;
        publicationDate: string;
        urls: string[];
    }>;
    edges: EvidenceEdge[];
}
export declare function buildEvidenceGraph(deduped: any[], _refMap?: Map<string, any>): EvidenceGraph;
declare function isolatedCall(callChat: any, systemPrompt: string, userContent: string, opts?: any): Promise<any>;
declare function detectAnswerFormat(callChat: any, topic: string, opts?: any): Promise<any>;
declare function plannerAgent(callChat: any, topic: string, answerSpec: any, opts?: any): Promise<any[]>;
declare function crawlerAgent(queries: any[], maxConcurrency?: number, opts?: any): Promise<any[]>;
declare function scoreCredibility(result: any, opts?: any): number;
declare function verificationAgent(rawResults: any[], threshold?: number, opts?: any): any[];
declare function extractAndSummarize(callChat: any, source: any, topic: string, answerSpec: any, opts: any): Promise<any>;
declare function extractWithFallback(callChat: any, primarySources: any[], fallbackPool: any[], topic: string, answerSpec: any, opts: any): Promise<any[]>;
declare function applyMMR(summaries: any[], maxResults?: number, diversityLambda?: number): any[];
declare function factVerificationLoop(callChat: any, validSummaries: any[], topic: string, opts: any): Promise<any[]>;
declare function buildAPACitation(ref: any): string;
declare function buildCoverageGapsDisclaimer(plannedQueries: any[], verifiedNodes: any[]): string | null;
declare function mergeDuplicateClaims(nodes: any[]): any[];
declare function buildRefMap(deduped: any[]): Map<string, any>;
declare function reportWriterAgent(callChat: any, topic: string, answerSpec: any, verifiedNodes: any[], opts: any, plannedQueries?: any[], quantModel?: any): Promise<any>;
declare function detectResearchDomain(callChat: any, topic: string, opts?: any): Promise<any>;
declare function sourceFidelityVerifier(callChat: any, report: string, verifiedNodes: any[], opts?: any, refMap?: Map<string, any>): Promise<any>;
declare function mathLogicVerifier(callChat: any, report: string, domain: any, opts?: any): Promise<any>;
declare function domainExpertCritic(callChat: any, report: string, domainInfo: any, opts?: any): Promise<any>;
declare function adversarialCritic(callChat: any, report: string, topic: string, opts?: any): Promise<any>;
declare function constrainedRepairAgent(callChat: any, report: string, allIssues: any[], topic: string, opts?: any): Promise<string>;
declare function critiqueAndRepairLoop(callChat: any, report: string, verifiedNodes: any[], topic: string, opts?: any, quantModel?: any, refMapInput?: Map<string, any>): Promise<any>;
declare function quantConformanceRepair(report: string, quantModel: any): string;
declare function mdToHtml(md: string): string;
declare function mdToJson(md: string, topic: string, answerSpec: any, references: any[]): string;
declare function formatReport(report: string, opts: any, topic: string, answerSpec: any, references: any[]): string;
declare function recoverStockQuote(callChat: any, topic: string, opts?: any, missing?: string[]): Promise<any[]>;
declare function resolveLocalFile(file: string, opts: any): {
    path: string;
    error?: string;
    roots?: string[];
};
export default function runDeepResearch(callChat: any, topic: string, opts?: any): Promise<any>;
export { detectAnswerFormat, plannerAgent, crawlerAgent, verificationAgent, scoreCredibility, extractAndSummarize, extractWithFallback, applyMMR, factVerificationLoop, reportWriterAgent, buildAPACitation, buildCoverageGapsDisclaimer, detectResearchDomain, sourceFidelityVerifier, mathLogicVerifier, domainExpertCritic, adversarialCritic, constrainedRepairAgent, critiqueAndRepairLoop, quantConformanceRepair, isolatedCall, mergeDuplicateClaims, recoverStockQuote, DEFAULT_ACADEMIC_WHITELIST, DEFAULT_ACADEMIC_BLACKLIST, DEFAULT_NEGATIVE_URL_PATTERNS, mdToHtml, mdToJson, formatReport, buildRefMap, resolveLocalFile, sanitizeHtml, };
//# sourceMappingURL=researchAgent.d.ts.map