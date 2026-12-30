import axios, { type AxiosAdapter, type AxiosInstance, type AxiosStatic } from 'axios';
import { Readable } from 'node:stream';
import { assertPublicUrl, fetchPublicBuffer } from './netGuard.js';

declare module 'axios' {
  interface AxiosRequestConfig {
    // per-request TLS opt-in; DEEPTHINK_IGNORE_TLS_ERRORS=1 flips it process-wide
    ignoreTlsErrors?: boolean;
    blockPrivateIps?: boolean;
  }
}

type ImpitLike = { fetch: (url: string, init?: Record<string, unknown>) => Promise<any> };

const impitClients = new Map<boolean, Promise<ImpitLike | null>>();
let warnedTls = false;

function tlsIgnoredByEnv(): boolean {
  const v = String(process.env.DEEPTHINK_IGNORE_TLS_ERRORS ?? '').trim().toLowerCase();
  const on = v === '1' || v === 'true' || v === 'yes' || v === 'on';
  if (on && !warnedTls) {
    warnedTls = true;
    process.stderr?.write('[axios] warning: DEEPTHINK_IGNORE_TLS_ERRORS is enabled; TLS verification is off\n');
  }
  return on;
}

function getImpitClient(ignoreTls: boolean): Promise<ImpitLike | null> {
  let pending = impitClients.get(ignoreTls);
  if (!pending) {
    pending = import('impit')
      .then(({ Impit }) => new Impit({ browser: 'chrome', ignoreTlsErrors: ignoreTls }) as unknown as ImpitLike)
      .catch(() => null);
    impitClients.set(ignoreTls, pending);
  }
  return pending;
}

const defaultAdapter: AxiosAdapter = axios.getAdapter(axios.defaults.adapter);

function isAbsoluteUrl(url: string): boolean {
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(url);
}

function serializeParams(params: Record<string, unknown>): string {
  const sp = new URLSearchParams();
  const add = (key: string, value: unknown): void => {
    if (value === null || value === undefined) return;
    if (value instanceof Date) sp.append(key, value.toISOString());
    else if (typeof value === 'object') sp.append(key, JSON.stringify(value));
    else sp.append(key, String(value));
  };
  for (const [key, value] of Object.entries(params)) {
    if (Array.isArray(value)) value.forEach((item) => add(`${key}[]`, item));
    else add(key, value);
  }
  return sp.toString();
}

function resolveRequestUrl(config: Record<string, any>): string {
  let url = String(config.url ?? '');
  const base = String(config.baseURL ?? '');
  if (base && !isAbsoluteUrl(url)) {
    url = base.replace(/\/+$/, '') + '/' + url.replace(/^\/+/, '');
  }
  const params = config.params;
  if (params && typeof params === 'object') {
    const serializer = config.paramsSerializer;
    let query = '';
    if (typeof serializer === 'function') query = String(serializer(params) ?? '');
    else if (serializer && typeof serializer.serialize === 'function') query = String(serializer.serialize(params) ?? '');
    else query = serializeParams(params as Record<string, unknown>);
    if (query) {
      const hashIdx = url.indexOf('#');
      const hash = hashIdx >= 0 ? url.slice(hashIdx) : '';
      const main = hashIdx >= 0 ? url.slice(0, hashIdx) : url;
      url = main + (main.includes('?') ? '&' : '?') + query + hash;
    }
  }
  return url;
}

function plainHeaders(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (v === undefined || v === null) continue;
    out[k] = Array.isArray(v) ? v.map(String).join(', ') : String(v);
  }
  return out;
}

function makeHttpError(status: number, config: Record<string, any>, response: Record<string, unknown>): Error {
  const err: any = new Error(`Request failed with status code ${status}`);
  err.config = config;
  err.response = response;
  err.isAxiosError = true;
  return err;
}

function bodyCapOf(config: Record<string, any>, key: string): number {
  const n = Number(config[key]);
  return Number.isFinite(n) && n > 0 ? n : Infinity;
}

async function readResponseCapped(response: Response, maxBytes: number, deadline: Promise<never>): Promise<Buffer> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel?.().catch(() => {});
    throw new Error(`response exceeds maxContentLength (${maxBytes} bytes)`);
  }
  if (!response.body) {
    const ab = await Promise.race([response.arrayBuffer(), deadline]);
    if (ab.byteLength > maxBytes) throw new Error(`response exceeds maxContentLength (${maxBytes} bytes)`);
    return Buffer.from(ab);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), deadline]);
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`response exceeds maxContentLength (${maxBytes} bytes)`);
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks);
  } catch (e) {
    await reader.cancel().catch(() => {});
    throw e;
  }
}

function prepareBody(config: Record<string, any>, method: string, fetchHeaders: Headers): string | Buffer | undefined {
  let body = config.data;
  if (body === undefined || body === null || method === 'GET' || method === 'HEAD') return undefined;
  if (typeof body === 'object' && !Buffer.isBuffer(body) && !(body instanceof Readable)) {
    if (Object.prototype.toString.call(body) === '[object Object]') {
      body = JSON.stringify(body);
      if (!fetchHeaders.has('Content-Type')) fetchHeaders.set('Content-Type', 'application/json;charset=utf-8');
    }
  }
  const maxBody = bodyCapOf(config, 'maxBodyLength');
  const size = typeof body === 'string' ? Buffer.byteLength(body) : (Buffer.isBuffer(body) ? body.length : 0);
  if (size > maxBody) throw new Error(`request body exceeds maxBodyLength (${maxBody} bytes)`);
  return body;
}

function decodePayload(buf: Buffer, responseType: string): unknown {
  if (responseType === 'arraybuffer') return buf;
  if (responseType === 'text') return buf.toString('utf8');
  const text = buf.toString('utf8');
  try {
    return text ? JSON.parse(text) : '';
  } catch {
    return text;
  }
}

async function runGuardedFetch(config: Record<string, any>, url: string): Promise<any> {
  const method = (config.method || 'GET').toUpperCase();
  const headers = plainHeaders(config.headers);
  const fHdr = new Headers(headers);
  const body = prepareBody(config, method, fHdr);
  const merged: Record<string, string> = {};
  fHdr.forEach((v, k) => { merged[k] = v; });
  const maxContent = bodyCapOf(config, 'maxContentLength');
  const maxRedirects = typeof config.maxRedirects === 'number' && Number.isFinite(config.maxRedirects)
    ? Math.max(0, Math.floor(config.maxRedirects))
    : 5;
  const timeoutMs = Number(config.timeout) || 15_000;
  const res = await fetchPublicBuffer(url, {
    method,
    headers: merged,
    body: typeof body === 'string' || Buffer.isBuffer(body) ? body : undefined,
    maxBytes: Number.isFinite(maxContent) ? maxContent : 25 * 1024 * 1024,
    timeoutMs,
    maxRedirects,
  });
  const responseType = (config.responseType || 'json').toLowerCase();
  const data = responseType === 'stream' ? Readable.from([res.data]) : decodePayload(res.data, responseType);
  const axiosResponse: Record<string, unknown> = {
    data,
    status: res.status,
    statusText: res.statusText || 'OK',
    headers: res.headers,
    config,
    request: { responseUrl: res.url, res: { responseUrl: res.url } },
  };
  const validateStatus = config.validateStatus || ((s: number) => s >= 200 && s < 300);
  if (!validateStatus(res.status)) throw makeHttpError(res.status, config, axiosResponse);
  return axiosResponse;
}

async function impitAdapter(config: Record<string, any>): Promise<any> {
  const targetUrl = resolveRequestUrl(config);
  // impit cannot accept a custom dns.lookup hook, so ssrf-sensitive calls pin dns via node http(s)
  if (config.blockPrivateIps) return runGuardedFetch(config, targetUrl);
  const ignoreTls = config.ignoreTlsErrors !== undefined ? Boolean(config.ignoreTlsErrors) : tlsIgnoredByEnv();
  const impitClient = await getImpitClient(ignoreTls);
  if (!impitClient) return defaultAdapter(config as never);

  const controller = new AbortController();
  const outerSignal: AbortSignal | undefined = config.signal;
  const onOuterAbort = () => controller.abort();
  if (outerSignal) {
    if (outerSignal.aborted) controller.abort();
    else outerSignal.addEventListener('abort', onOuterAbort, { once: true });
  }
  const timeoutMs = Number(config.timeout) || 0;
  let timeoutId: NodeJS.Timeout | undefined;
  let onTimeout: (() => void) | undefined;
  let rejectDeadline: ((err: Error) => void) | undefined;
  const deadline = new Promise<never>((_, reject) => { rejectDeadline = reject; });
  deadline.catch(() => {});
  const timeoutError = (): Error => {
    const err: any = new Error(`timeout of ${timeoutMs}ms exceeded`);
    err.code = 'ECONNABORTED';
    return err;
  };
  const clearTimer = (): void => {
    if (timeoutId) { clearTimeout(timeoutId); timeoutId = undefined; }
    if (outerSignal) outerSignal.removeEventListener('abort', onOuterAbort);
  };
  if (timeoutMs > 0) {
    timeoutId = setTimeout(() => {
      timeoutId = undefined;
      controller.abort();
      onTimeout?.();
      rejectDeadline?.(timeoutError());
    }, timeoutMs);
  }
  let streamOwnsTimer = false;
  let streamSource: Readable | null = null;
  try {
    let method = (config.method || 'GET').toUpperCase();
    const fetchHeaders = new Headers();
    if (config.headers) {
      Object.entries(config.headers).forEach(([key, value]) => {
        if (Array.isArray(value)) (value as unknown[]).forEach((v) => fetchHeaders.append(key, String(v)));
        else if (value !== undefined && value !== null) fetchHeaders.set(key, String(value));
      });
    }
    let body: BodyInit | undefined = prepareBody(config, method, fetchHeaders) as BodyInit | undefined;
    const maxRedirects = typeof config.maxRedirects === 'number' && Number.isFinite(config.maxRedirects)
      ? Math.max(0, Math.floor(config.maxRedirects))
      : 5;
    let curUrl = targetUrl;
    let origin = '';
    try { origin = new URL(curUrl).origin; } catch {}
    let response: any;
    for (let i = 0; i <= maxRedirects; i++) {
      if (config.blockPrivateIps) await assertPublicUrl(curUrl);
      const fetchOptions: Record<string, unknown> = {
        method,
        headers: fetchHeaders,
        body: method !== 'GET' && method !== 'HEAD' ? body : undefined,
        signal: controller.signal,
        redirect: 'manual',
        ...(timeoutMs > 0 && { timeout: timeoutMs }),
      };
      response = await Promise.race([impitClient.fetch(curUrl, fetchOptions), deadline]);
      const loc = response.headers.get('location');
      if (response.status >= 300 && response.status < 400 && loc) {
        if (maxRedirects === 0 || i === maxRedirects) break;
        await response.body?.cancel?.().catch(() => {});
        const nextUrl = new URL(loc, curUrl);
        if (nextUrl.origin !== origin) {
          fetchHeaders.delete('authorization');
          fetchHeaders.delete('cookie');
          fetchHeaders.delete('proxy-authorization');
          origin = nextUrl.origin;
        }
        curUrl = nextUrl.toString();
        if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === 'POST')) {
          method = 'GET';
          body = undefined;
        }
        continue;
      }
      break;
    }
    const responseType = (config.responseType || 'json').toLowerCase();
    const maxContent = bodyCapOf(config, 'maxContentLength');
    let responseData: unknown;
    if (responseType === 'stream') {
      const source = response.body ? Readable.fromWeb(response.body as any) : null;
      streamSource = source;
      if (source) {
        const release = () => clearTimer();
        source.once('end', release);
        source.once('close', release);
        source.once('error', release);
        const streamTimeout = timeoutError();
        onTimeout = () => { source.destroy(streamTimeout); };
        streamOwnsTimer = timeoutMs > 0 || !!outerSignal;
        if (!streamOwnsTimer) release();
        responseData = source;
      } else {
        clearTimer();
        responseData = null;
      }
    } else {
      const buf = await readResponseCapped(response, maxContent, deadline);
      responseData = decodePayload(buf, responseType);
    }
    const responseHeaders: Record<string, unknown> = {};
    response.headers.forEach((value: string, key: string) => {
      if (key.toLowerCase() === 'set-cookie') return;
      responseHeaders[key] = value;
    });
    if (typeof response.headers.getSetCookie === 'function') {
      const setCookies = response.headers.getSetCookie();
      if (setCookies && setCookies.length > 0) responseHeaders['set-cookie'] = setCookies;
    } else if (response.headers.has('set-cookie')) {
      const cookieStr = response.headers.get('set-cookie');
      if (cookieStr) responseHeaders['set-cookie'] = cookieStr.split(/,(?=\s*[A-Za-z0-9_-]+\=)/);
    }
    const axiosResponse: Record<string, unknown> = {
      data: responseData,
      status: response.status,
      statusText: response.statusText || 'OK',
      headers: responseHeaders,
      config,
      request: { responseUrl: response.url || curUrl, res: { responseUrl: response.url || curUrl } },
    };
    const validateStatus = config.validateStatus || ((s: number) => s >= 200 && s < 300);
    if (!validateStatus(response.status)) {
      if (streamSource) { streamSource.destroy(); streamOwnsTimer = false; }
      throw makeHttpError(response.status, config, axiosResponse);
    }
    return axiosResponse;
  } catch (error: unknown) {
    const errObj: any = error && typeof error === 'object' ? error : new Error(String(error));
    errObj.config = config;
    errObj.isAxiosError = true;
    throw errObj;
  } finally {
    if (!streamOwnsTimer) clearTimer();
  }
}

const client: AxiosInstance & Pick<AxiosStatic, 'isAxiosError' | 'isCancel'> = Object.assign(axios.create(), {
  isAxiosError: axios.isAxiosError,
  isCancel: axios.isCancel,
});
client.defaults.adapter = impitAdapter as unknown as AxiosAdapter;

export default client;