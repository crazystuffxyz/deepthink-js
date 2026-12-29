export interface LoadImageOptions {
    allowLocalFiles?: boolean;
    maxBytes?: number;
    timeoutMs?: number;
    onReject?: (reason: string, source: unknown) => void;
}
export declare function loadImages(sources: Array<string | {
    path?: string;
    url?: string;
    data?: string;
    base64?: string;
}>, opts?: LoadImageOptions): Promise<string[]>;
export declare function describeImages(callChat: any, images: string[], opts?: any): Promise<string>;
export declare function looksVisionCapable(model: string): boolean;
//# sourceMappingURL=images.d.ts.map