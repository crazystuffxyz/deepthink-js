export declare function sanitizeHtml(html: string): string;
export declare function extractLocalFile(filePath: string, opts?: {
    allowedRoots?: string[];
    allowAnyLocal?: boolean;
    maxBytes?: number;
}): Promise<string>;
export declare function extractArticleText(url: string): Promise<string>;
//# sourceMappingURL=extractFromUrl.d.ts.map