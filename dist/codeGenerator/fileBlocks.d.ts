export declare const FILE_BLOCK_PROMPT = "Output format (parsed automatically; keep exact headers):\nFor a complete file:\n### FILE: filename.ext\n```language\n[complete file contents, no placeholders or truncation]\n```\nFor targeted edits to an existing file:\n### PATCH: filename.ext\n---FIND---\n[exact original lines]\n---REPLACE---\n[replacement lines]\n---END---\nRules:\n1. Put \"### FILE:\" and \"### PATCH:\" at column 0 on their own line.\n2. Match filenames and extensions exactly with no stray spaces.\n3. Put a language tag after the opening backticks.\n4. Emit complete code with no TODOs or omitted sections.\n5. Do not wrap the whole reply in an outer fence.\n6. Only include brief context if needed; otherwise output blocks only.\n7. Use inline SVG for icons/graphics instead of external image URLs.\n8. Do not inline base64 images.\n9. Use relative paths for local href/src references.";
export declare function parseFilesFromResponse(content: string): Record<string, string>;
export declare function applyPatchBlocks(content: string, files: Record<string, string>): Record<string, string>;
export declare function safeJoin(projectDir: string, fname: string): string;
export declare function parseModelJSON<T = any>(text: string | null | undefined): T | null;
export declare function checkSyntaxAST(filePath: string): {
    valid: boolean;
    error: string | null;
};
export declare function detectExternalImages(files: Record<string, string>): Array<{
    file: string;
    type: string;
    match: string;
}>;
export declare function detectBrokenLinks(files: Record<string, string>): Array<{
    file: string;
    type: string;
    ref: string;
}>;
export declare function generateAutomationScript(files: Record<string, string>, architecture: any, _task: string, port?: number): string;
//# sourceMappingURL=fileBlocks.d.ts.map