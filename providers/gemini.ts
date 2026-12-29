// providers/gemini.ts
// direct Gemini Web API via cookies, no SDK.
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';

const GEMINI_APP_URL = 'https://gemini.google.com/app';
const GEMINI_STREAM_GENERATE_URL =
    'https://gemini.google.com/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate';
const GEMINI_UPLOAD_URL = 'https://content-push.googleapis.com/upload';
const GEMINI_UPLOAD_PUSH_ID = 'feeds/mcudyrk2a4khkz';
const GOOGLE_LIST_ACCOUNTS_URL =
    'https://accounts.google.com/ListAccounts?gpsia=1&source=ChromiumBrowser&laf=b64bin&json=standard';

const USER_AGENT =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

const MODEL_HEADER_NAME = 'x-goog-ext-525001261-jspb';
const MODEL_HEADERS: Record<string, string> = {
    '3.0 Pro': '[1,null,null,null,"9d8ca3786ebdfbea",null,null,0,[4],null,null,1]',
    '3.0 Flash': '[1,null,null,null,"fbb127bbb056c959",null,null,0,[4],null,null,1]',
    '3.0 Flash Thinking': '[1,null,null,null,"5bf011840784117a",null,null,0,[4],null,null,1]',
    '3.0 Pro Plus': '[1,null,null,null,"e6fa609c3fa255c0",null,null,0,[4],null,null,4]',
    '3.0 Flash Plus': '[1,null,null,null,"56fdd199312815e2",null,null,0,[4],null,null,4]',
    '3.0 Flash Thinking Plus': '[1,null,null,null,"e051ce1aa80aa576",null,null,0,[4],null,null,4]',
    '3.0 Pro Advanced': '[1,null,null,null,"e6fa609c3fa255c0",null,null,0,[4],null,null,2]',
    '3.0 Flash Advanced': '[1,null,null,null,"56fdd199312815e2",null,null,0,[4],null,null,2]',
    '3.0 Flash Thinking Advanced': '[1,null,null,null,"e051ce1aa80aa576",null,null,0,[4],null,null,2]'
};

// every model sent to Gemini Web must resolve to a MODEL_HEADERS row — an
// unknown name used to serialize the header value as the literal "undefined"
export const DEFAULT_MODEL = '3.0 Flash';

function normalizeModelKey(name: string): string {
    return name.trim().toLowerCase().replace(/^gemini-/, '').replace(/[-_]+/g, ' ');
}

export function resolveModel(requested?: string): string {
    if (!requested) return DEFAULT_MODEL;
    if (MODEL_HEADERS[requested]) return requested;
    const wanted = normalizeModelKey(requested);
    const match = Object.keys(MODEL_HEADERS).find((key) => normalizeModelKey(key) === wanted);
    if (match) return match;
    throw new Error(`Unknown Gemini Web model "${requested}". Supported models: ${Object.keys(MODEL_HEADERS).join(', ')}`);
}

function modelHeader(model: string): string {
    const header = MODEL_HEADERS[model];
    if (!header) {
        throw new Error(`No Gemini Web model header for "${model}". Supported models: ${Object.keys(MODEL_HEADERS).join(', ')}`);
    }
    return header;
}

// filenames can carry quotes/CRLF — keep the multipart part header on one line
export function sanitizeMultipartFilename(name: string): string {
    return String(name || '')
        .replace(/[\r\n]+/g, ' ')
        .replace(/["\\]/g, '_')
        .trim() || 'upload.bin';
}

const REQUIRED_COOKIES = ['__Secure-1PSID', '__Secure-1PSIDTS'];

function buildCookieHeader(cookieMap: Record<string, string>): string {
    return Object.entries(cookieMap)
        .filter(([, value]) => typeof value === 'string' && value.length > 0)
        .map(([name, value]) => `${name}=${value}`)
        .join('; ');
}

function getNestedValue(value: unknown, pathParts: number[]): unknown {
    let current: unknown = value;
    for (const part of pathParts) {
        if (current == null) return undefined;
        if (!Array.isArray(current)) return undefined;
        current = (current as unknown[])[part];
    }
    return current;
}

function trimJsonEnvelope(text: string): string {
    const start = text.indexOf('[');
    const end = text.lastIndexOf(']');
    if (start === -1 || end === -1 || end <= start) {
        throw new Error('Gemini response did not contain a JSON payload.');
    }
    return text.slice(start, end + 1);
}

function extractErrorCode(responseJson: unknown): number | undefined {
    const code = getNestedValue(responseJson, [0, 5, 2, 0, 1, 0]);
    return typeof code === 'number' && code >= 0 ? code : undefined;
}

function isModelUnavailable(errorCode: number | undefined): boolean {
    return errorCode === 1052;
}

function decodeEmailEscapes(value: string): string {
    return value
        .replace(/\\u0040/gi, '@')
        .replace(/\\x40/gi, '@')
        .replace(/&#64;/gi, '@')
        .replace(/&commat;/gi, '@')
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, '\\');
}

function normalizeEmail(value: string | undefined): string | null {
    if (!value) return null;
    const normalized = decodeEmailEscapes(value.trim());
    return /^[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}$/i.test(normalized) ? normalized : null;
}

function findFirstEmail(text: string): string | null {
    const normalized = decodeEmailEscapes(text);
    const match = normalized.match(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i);
    return match?.[0] ?? null;
}

function findEmailInValue(value: unknown): string | null {
    if (typeof value === 'string') return normalizeEmail(value);
    if (Array.isArray(value)) {
        for (const item of value) {
            const email = findEmailInValue(item);
            if (email) return email;
        }
        return null;
    }
    if (value && typeof value === 'object') {
        for (const item of Object.values(value)) {
            const email = findEmailInValue(item);
            if (email) return email;
        }
    }
    return null;
}

function extractEmailFromGeminiHtml(html: string): string | null {
    const patterns = [
        /"email"\s*:\s*"([^"]+)"/,
        /"displayEmail"\s*:\s*"([^"]+)"/,
        /"identifier"\s*:\s*"([^"]+)"/,
        /"defaultEmail"\s*:\s*"([^"]+)"/,
        /"gaiaIdentifier"\s*:\s*"([^"]+)"/,
    ];
    for (const pattern of patterns) {
        const match = html.match(pattern);
        const email = normalizeEmail(match?.[1]);
        if (email) return email;
    }
    return findFirstEmail(html);
}

function extractEmailFromListAccounts(text: string): string | null {
    const trimmed = text.replace(/^\)\]\}'\s*/, '');
    try {
        return findEmailInValue(JSON.parse(trimmed)) ?? findFirstEmail(trimmed);
    } catch {
        return findFirstEmail(trimmed);
    }
}

async function fetchWithCookieRedirects(url: string, cookieHeader: string, maxRedirects: number, signal: AbortSignal): Promise<string> {
    let current = url;
    for (let i = 0; i <= maxRedirects; i++) {
        const res = await fetch(current, {
            headers: { 'user-agent': USER_AGENT, cookie: cookieHeader },
            redirect: 'manual',
            signal
        });
        if (res.status >= 300 && res.status < 400) {
            const location = res.headers.get('location');
            if (location) {
                current = new URL(location, current).toString();
                continue;
            }
        }
        return await res.text();
    }
    throw new Error(`Too many redirects (>${maxRedirects})`);
}

async function fetchAccessToken(cookieHeader: string, signal: AbortSignal): Promise<string> {
    const html = await fetchWithCookieRedirects(GEMINI_APP_URL, cookieHeader, 10, signal);
    for (const key of ['SNlM0e', 'thykhd']) {
        const match = html.match(new RegExp(`"${key}":"(.*?)"`));
        if (match?.[1]) return match[1];
    }
    throw new Error('Unable to authenticate with Gemini. Make sure you are signed into gemini.google.com in a supported Chromium-based browser.');
}

async function uploadFile(filePath: string, cookieHeader: string, signal: AbortSignal): Promise<{ id: string; name: string }> {
    const data = readFileSync(filePath);
    const fileName = basename(filePath);
    const boundary = '----FormBoundary' + Math.random().toString(36).slice(2);
    const header = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${sanitizeMultipartFilename(fileName)}"\r\nContent-Type: application/octet-stream\r\n\r\n`;
    const footer = `\r\n--${boundary}--\r\n`;
    const body = Buffer.concat([Buffer.from(header, 'utf-8'), data, Buffer.from(footer, 'utf-8')]);
    const res = await fetch(GEMINI_UPLOAD_URL, {
        method: 'POST',
        headers: {
            'content-type': `multipart/form-data; boundary=${boundary}`,
            'push-id': GEMINI_UPLOAD_PUSH_ID,
            'user-agent': USER_AGENT,
            cookie: cookieHeader
        },
        body,
        signal
    });
    if (!res.ok) {
        const text = await res.text();
        throw new Error(`File upload failed: ${res.status} (${text.slice(0, 200)})`);
    }
    return { id: await res.text(), name: fileName };
}

function buildFReqPayload(prompt: string, uploaded: Array<{ id: string; name: string }>): string {
    const promptPayload = uploaded.length > 0
        ? [prompt, 0, null, uploaded.map((file) => [[file.id, 1]])]
        : [prompt];
    const innerList = [promptPayload, null, null];
    return JSON.stringify([null, JSON.stringify(innerList)]);
}

function withTimeout(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
    const timeout = AbortSignal.timeout(timeoutMs);
    return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function parseStreamGenerateResponse(rawText: string): { text: string; errorCode?: number } {
    const responseJson = JSON.parse(trimJsonEnvelope(rawText));
    const errorCode = extractErrorCode(responseJson);
    const parts = Array.isArray(responseJson) ? responseJson : [];
    let body: unknown = null;
    for (let i = 0; i < parts.length; i++) {
        const partBody = getNestedValue(parts[i], [2]);
        if (!partBody || typeof partBody !== 'string') continue;
        try {
            const parsed = JSON.parse(partBody);
            const candidateList = getNestedValue(parsed, [4]);
            if (Array.isArray(candidateList) && candidateList.length > 0) {
                body = parsed;
                break;
            }
        } catch { /* try next */ }
    }
    const candidateList = getNestedValue(body, [4]);
    const firstCandidate = Array.isArray(candidateList) ? candidateList[0] : undefined;
    const textRaw = getNestedValue(firstCandidate, [1, 0]);
    let text = (textRaw as string) ?? '';
    if (/^http:\/\/googleusercontent\.com\/card_content\/\d+/.test(text)) {
        const alt = getNestedValue(firstCandidate, [22, 0]);
        if (alt) text = alt as string;
    }
    return { text, errorCode };
}

async function runGeminiWebOnce(prompt: string, cookieMap: Record<string, string>, model: string, files: string[] | undefined, timeoutMs: number, signal: AbortSignal | undefined): Promise<{ text: string; errorCode?: number; errorMessage?: string }> {
    const effectiveSignal = withTimeout(signal, timeoutMs);
    const cookieHeader = buildCookieHeader(cookieMap);
    const accessToken = await fetchAccessToken(cookieHeader, effectiveSignal);
    const uploaded: Array<{ id: string; name: string }> = [];
    if (files) {
        for (const filePath of files) {
            uploaded.push(await uploadFile(filePath, cookieHeader, effectiveSignal));
        }
    }
    const fReq = buildFReqPayload(prompt, uploaded);
    const params = new URLSearchParams();
    params.set('at', accessToken);
    params.set('f.req', fReq);
    const res = await fetch(GEMINI_STREAM_GENERATE_URL, {
        method: 'POST',
        headers: {
            'content-type': 'application/x-www-form-urlencoded;charset=utf-8',
            host: 'gemini.google.com',
            origin: 'https://gemini.google.com',
            referer: 'https://gemini.google.com/',
            'x-same-domain': '1',
            'user-agent': USER_AGENT,
            cookie: cookieHeader,
            [MODEL_HEADER_NAME]: modelHeader(model)
        },
        body: params.toString(),
        signal: effectiveSignal
    });
    const rawText = await res.text();
    if (!res.ok) return { text: '', errorMessage: `Gemini request failed: ${res.status}` };
    try {
        return parseStreamGenerateResponse(rawText);
    } catch (err) {
        let errorCode: number | undefined;
        try {
            const json = JSON.parse(trimJsonEnvelope(rawText));
            errorCode = extractErrorCode(json);
        } catch { /* ignore */ }
        return { text: '', errorCode, errorMessage: err instanceof Error ? err.message : String(err) };
    }
}

export function isGeminiWebAvailable(cookieMap: Record<string, string>): boolean {
    return REQUIRED_COOKIES.every((key) => typeof cookieMap[key] === 'string' && (cookieMap[key] as string).length > 0);
}

export async function getActiveGoogleEmail(cookieMap: Record<string, string>): Promise<string | null> {
    const cookieHeader = buildCookieHeader(cookieMap);
    if (!cookieHeader) return null;
    try {
        const html = await fetchWithCookieRedirects(GEMINI_APP_URL, cookieHeader, 10, AbortSignal.timeout(10000));
        const email = extractEmailFromGeminiHtml(html);
        if (email) return email;
    } catch { /* fall through */ }
    try {
        const response = await fetchWithCookieRedirects(GOOGLE_LIST_ACCOUNTS_URL, cookieHeader, 10, AbortSignal.timeout(10000));
        return extractEmailFromListAccounts(response);
    } catch {
        return null;
    }
}

export type QueryOptions = {
    model?: string;
    youtubeUrl?: string;
    files?: string[];
    signal?: AbortSignal;
    timeoutMs?: number;
};

export async function queryWithCookies(prompt: string, cookieMap: Record<string, string>, options: QueryOptions = {}): Promise<string> {
    const model = resolveModel(options.model);
    const timeoutMs = options.timeoutMs ?? 120000;
    let fullPrompt = prompt;
    if (options.youtubeUrl) {
        fullPrompt = `${fullPrompt}\n\nYouTube video: ${options.youtubeUrl}`;
    }
    const result = await runGeminiWebOnce(fullPrompt, cookieMap, model, options.files, timeoutMs, options.signal);
    if (isModelUnavailable(result.errorCode) && model !== DEFAULT_MODEL) {
        const fallback = await runGeminiWebOnce(fullPrompt, cookieMap, DEFAULT_MODEL, options.files, timeoutMs, options.signal);
        if (fallback.errorMessage) throw new Error(fallback.errorMessage);
        if (!fallback.text) throw new Error('Gemini Web returned empty response (fallback model)');
        return fallback.text;
    }
    if (result.errorMessage) throw new Error(result.errorMessage);
    if (!result.text) throw new Error('Gemini Web returned empty response');
    return result.text;
}

export const MODELS = Object.keys(MODEL_HEADERS);
