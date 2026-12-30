import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const GEMINI_APP_URL = 'https://gemini.google.com/app';
const GEMINI_STREAM_GENERATE_URL = 'https://gemini.google.com/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate';
const GEMINI_UPLOAD_URL = 'https://content-push.googleapis.com/upload';
const GEMINI_UPLOAD_PUSH_ID = 'feeds/mcudyrk2a4khkz';
const GOOGLE_LIST_ACCOUNTS_URL = 'https://accounts.google.com/ListAccounts?gpsia=1&source=ChromiumBrowser&laf=b64bin&json=standard';
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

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
  '3.0 Flash Thinking Advanced': '[1,null,null,null,"e051ce1aa80aa576",null,null,0,[4],null,null,2]',
};

export const DEFAULT_MODEL = '3.0 Flash';

function normalizeModelKey(name: string): string {
  return name.trim().toLowerCase().replace(/^gemini-/, '').replace(/[-_]+/g, ' ');
}

export function resolveModel(requested?: string): string {
  if (!requested) return DEFAULT_MODEL;
  if (Object.hasOwn(MODEL_HEADERS, requested)) return requested;
  const wanted = normalizeModelKey(requested);
  const match = Object.keys(MODEL_HEADERS).find((k) => normalizeModelKey(k) === wanted);
  if (match) return match;
  throw new Error(`Unknown Gemini Web model "${requested}". Supported: ${Object.keys(MODEL_HEADERS).join(', ')}`);
}

function modelHeader(model: string): string {
  if (!Object.hasOwn(MODEL_HEADERS, model)) {
    throw new Error(`No Gemini Web model header for "${model}".`);
  }
  return MODEL_HEADERS[model];
}

export function sanitizeMultipartFilename(name: string): string {
  return String(name || '').replace(/[\r\n]+/g, ' ').replace(/["\\]/g, '_').trim() || 'upload.bin';
}

const REQUIRED_COOKIES = ['__Secure-1PSID', '__Secure-1PSIDTS'];

function buildCookieHeader(cookieMap: Record<string, string>): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(cookieMap || {})) {
    if (typeof v !== 'string' || !v.length) continue;
    if (/[\r\n;=]/.test(k) || /[\r\n;]/.test(v)) continue;
    parts.push(`${k}=${v}`);
  }
  return parts.join('; ');
}

function isGoogleHost(urlStr: string): boolean {
  try {
    const u = new URL(urlStr);
    if (u.protocol !== 'https:') return false;
    const h = u.hostname.toLowerCase();
    return h === 'google.com' || h.endsWith('.google.com') || h === 'googleapis.com' || h.endsWith('.googleapis.com');
  } catch {
    return false;
  }
}

function isWithin(child: string, root: string): boolean {
  const norm = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const rel = path.relative(norm(root), norm(child));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function readAllowedUpload(filePath: string, allowLocalFiles: boolean): { data: Buffer; fileName: string } {
  const real = fs.realpathSync(path.resolve(filePath));
  if (!allowLocalFiles) {
    const roots = [process.cwd(), os.tmpdir()].map((r) => {
      try { return fs.realpathSync(r); } catch { return path.resolve(r); }
    });
    if (!roots.some((r) => isWithin(real, r))) {
      throw new Error(`Upload path outside cwd/tmp: ${filePath}`);
    }
  }
  const st = fs.statSync(real);
  if (!st.isFile()) throw new Error(`Upload path is not a file: ${filePath}`);
  if (st.size > MAX_UPLOAD_BYTES) throw new Error(`Upload exceeds ${MAX_UPLOAD_BYTES} bytes`);
  return { data: fs.readFileSync(real), fileName: path.basename(real) };
}

function getNestedValue(value: unknown, pathParts: number[]): unknown {
  let cur: unknown = value;
  for (let i = 0; i < pathParts.length; i++) {
    if (cur == null || !Array.isArray(cur)) return undefined;
    cur = cur[pathParts[i]];
  }
  return cur;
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
  const n = decodeEmailEscapes(value.trim());
  return /^[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}$/i.test(n) ? n : null;
}

function findFirstEmail(text: string): string | null {
  const m = decodeEmailEscapes(text).match(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i);
  return m?.[0] ?? null;
}

function findEmailInValue(value: unknown): string | null {
  if (typeof value === 'string') return normalizeEmail(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const email = findEmailInValue(value[i]);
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
  for (let i = 0; i < patterns.length; i++) {
    const email = normalizeEmail(html.match(patterns[i])?.[1]);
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

async function fetchGoogleWithRedirects(
  url: string,
  cookieHeader: string,
  init: { method?: string; headers?: Record<string, string>; body?: BodyInit },
  maxRedirects: number,
  signal: AbortSignal
): Promise<Response> {
  let cur = url;
  let method = init.method || 'GET';
  let body = init.body;
  for (let i = 0; i <= maxRedirects; i++) {
    if (!isGoogleHost(cur)) {
      throw new Error(`Refused to send Google cookies to non-Google URL: ${cur}`);
    }
    const res = await fetch(cur, {
      method,
      headers: { 'user-agent': USER_AGENT, cookie: cookieHeader, ...(init.headers || {}) },
      body,
      redirect: 'manual',
      signal,
    });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      await res.body?.cancel?.().catch(() => {});
      if (location) {
        const next = new URL(location, cur).toString();
        if (!isGoogleHost(next)) {
          throw new Error(`Refused to follow cookie-bearing redirect outside Google: ${next}`);
        }
        cur = next;
        if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === 'POST')) {
          method = 'GET';
          body = undefined;
        }
        continue;
      }
    }
    return res;
  }
  throw new Error(`Too many redirects (>${maxRedirects})`);
}

async function fetchAccessToken(cookieHeader: string, signal: AbortSignal): Promise<string> {
  const res = await fetchGoogleWithRedirects(GEMINI_APP_URL, cookieHeader, {}, 10, signal);
  const html = await res.text();
  for (const key of ['SNlM0e', 'thykhd']) {
    const m = html.match(new RegExp(`"${key}":"(.*?)"`));
    if (m?.[1]) return m[1];
  }
  throw new Error('Could not authenticate with Gemini. Sign into gemini.google.com in a Chromium browser and retry.');
}

async function uploadFile(
  filePath: string,
  cookieHeader: string,
  allowLocalFiles: boolean,
  signal: AbortSignal
): Promise<{ id: string; name: string }> {
  const { data, fileName } = readAllowedUpload(filePath, allowLocalFiles);
  const boundary = '----FormBoundary' + randomUUID().replace(/-/g, '');
  const header = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${sanitizeMultipartFilename(fileName)}"\r\nContent-Type: application/octet-stream\r\n\r\n`;
  const footer = `\r\n--${boundary}--\r\n`;
  const body = Buffer.concat([Buffer.from(header, 'utf-8'), data, Buffer.from(footer, 'utf-8')]);
  const res = await fetchGoogleWithRedirects(
    GEMINI_UPLOAD_URL,
    cookieHeader,
    {
      method: 'POST',
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}`, 'push-id': GEMINI_UPLOAD_PUSH_ID },
      body,
    },
    5,
    signal
  );
  if (!res.ok) {
    const text = (await res.text()).slice(0, 200);
    throw new Error(`File upload failed: ${res.status} (${text})`);
  }
  return { id: await res.text(), name: fileName };
}

function buildFReqPayload(prompt: string, uploaded: Array<{ id: string; name: string }>): string {
  const promptPayload = uploaded.length > 0
    ? [prompt, 0, null, uploaded.map((f) => [[f.id, 1]])]
    : [prompt];
  return JSON.stringify([null, JSON.stringify([promptPayload, null, null])]);
}

function withTimeout(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function parseStreamGenerateResponse(rawText: string): { text: string; errorCode?: number } {
  const json = JSON.parse(trimJsonEnvelope(rawText));
  const errorCode = extractErrorCode(json);
  const parts = Array.isArray(json) ? json : [];
  let body: unknown = null;
  for (let i = 0; i < parts.length; i++) {
    const partBody = getNestedValue(parts[i], [2]);
    if (!partBody || typeof partBody !== 'string') continue;
    try {
      const parsed = JSON.parse(partBody);
      const cands = getNestedValue(parsed, [4]);
      if (Array.isArray(cands) && cands.length > 0) { body = parsed; break; }
    } catch {}
  }
  const cands = getNestedValue(body, [4]);
  const first = Array.isArray(cands) ? cands[0] : undefined;
  let text = (getNestedValue(first, [1, 0]) as string) ?? '';
  if (/^http:\/\/googleusercontent\.com\/card_content\/\d+/.test(text)) {
    const alt = getNestedValue(first, [22, 0]);
    if (alt) text = alt as string;
  }
  return { text, errorCode };
}

async function runGeminiWebOnce(
  prompt: string,
  cookieMap: Record<string, string>,
  model: string,
  files: string[] | undefined,
  allowLocalFiles: boolean,
  timeoutMs: number,
  signal: AbortSignal | undefined
): Promise<{ text: string; errorCode?: number; errorMessage?: string }> {
  const effectiveSignal = withTimeout(signal, timeoutMs);
  const cookieHeader = buildCookieHeader(cookieMap);
  const accessToken = await fetchAccessToken(cookieHeader, effectiveSignal);
  const uploaded: Array<{ id: string; name: string }> = [];
  if (files) {
    for (let i = 0; i < files.length; i++) {
      uploaded.push(await uploadFile(files[i], cookieHeader, allowLocalFiles, effectiveSignal));
    }
  }
  const params = new URLSearchParams();
  params.set('at', accessToken);
  params.set('f.req', buildFReqPayload(prompt, uploaded));
  const res = await fetchGoogleWithRedirects(
    GEMINI_STREAM_GENERATE_URL,
    cookieHeader,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded;charset=utf-8',
        origin: 'https://gemini.google.com',
        referer: 'https://gemini.google.com/',
        'x-same-domain': '1',
        [MODEL_HEADER_NAME]: modelHeader(model),
      },
      body: params.toString(),
    },
    3,
    effectiveSignal
  );
  const rawText = await res.text();
  if (!res.ok) return { text: '', errorMessage: `Gemini request failed: ${res.status}` };
  try {
    return parseStreamGenerateResponse(rawText);
  } catch (err) {
    let errorCode: number | undefined;
    try { errorCode = extractErrorCode(JSON.parse(trimJsonEnvelope(rawText))); } catch {}
    return { text: '', errorCode, errorMessage: err instanceof Error ? err.message : String(err) };
  }
}

export function isGeminiWebAvailable(cookieMap: Record<string, string>): boolean {
  return REQUIRED_COOKIES.every((k) => typeof cookieMap?.[k] === 'string' && cookieMap[k].length > 0);
}

export async function getActiveGoogleEmail(cookieMap: Record<string, string>): Promise<string | null> {
  const cookieHeader = buildCookieHeader(cookieMap);
  if (!cookieHeader) return null;
  try {
    const res = await fetchGoogleWithRedirects(GEMINI_APP_URL, cookieHeader, {}, 10, AbortSignal.timeout(10000));
    const email = extractEmailFromGeminiHtml(await res.text());
    if (email) return email;
  } catch {}
  try {
    const res = await fetchGoogleWithRedirects(GOOGLE_LIST_ACCOUNTS_URL, cookieHeader, {}, 10, AbortSignal.timeout(10000));
    return extractEmailFromListAccounts(await res.text());
  } catch {
    return null;
  }
}

export type QueryOptions = {
  model?: string;
  youtubeUrl?: string;
  files?: string[];
  allowLocalFiles?: boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
};

export async function queryWithCookies(prompt: string, cookieMap: Record<string, string>, options: QueryOptions = {}): Promise<string> {
  const model = resolveModel(options.model);
  const timeoutMs = options.timeoutMs ?? 120000;
  const allowLocalFiles = options.allowLocalFiles === true;
  const fullPrompt = options.youtubeUrl ? `${prompt}\n\nYouTube video: ${options.youtubeUrl}` : prompt;
  const result = await runGeminiWebOnce(fullPrompt, cookieMap, model, options.files, allowLocalFiles, timeoutMs, options.signal);
  if (isModelUnavailable(result.errorCode) && model !== DEFAULT_MODEL) {
    const fallback = await runGeminiWebOnce(fullPrompt, cookieMap, DEFAULT_MODEL, options.files, allowLocalFiles, timeoutMs, options.signal);
    if (fallback.errorMessage) throw new Error(fallback.errorMessage);
    if (!fallback.text) throw new Error('Gemini Web returned empty response (fallback model)');
    return fallback.text;
  }
  if (result.errorMessage) throw new Error(result.errorMessage);
  if (!result.text) throw new Error('Gemini Web returned empty response');
  return result.text;
}

export const MODELS = Object.keys(MODEL_HEADERS);