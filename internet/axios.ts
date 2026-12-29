// internet/axios.ts
// axios with an impit-backed adapter for bot-protected sites.
import axios, { type AxiosAdapter, type AxiosInstance, type AxiosStatic } from 'axios';
import { Readable } from 'node:stream';

declare module 'axios' {
  interface AxiosRequestConfig {
    // per-request TLS opt-in; DEEPTHINK_IGNORE_TLS_ERRORS=1 flips it process-wide
    ignoreTlsErrors?: boolean;
  }
}

type ImpitLike = { fetch: (url: string, init?: Record<string, unknown>) => Promise<any> };

// impit's native binding is an optional dependency — a missing binary must not
// crash the host at import time, so the import is lazy and null on failure
const impitClients = new Map<boolean, Promise<ImpitLike | null>>();

function tlsIgnoredByEnv(): boolean {
  const v = String(process.env.DEEPTHINK_IGNORE_TLS_ERRORS ?? '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes' || v === 'on';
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

// fallback path when the impit native binary is unavailable on this platform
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
    if (Array.isArray(value)) value.forEach(item => add(`${key}[]`, item));
    else add(key, value);
  }
  return sp.toString();
}

// axios core leaves baseURL + params to the adapter — built-ins resolve them here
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
    if (query) url += (url.includes('?') ? '&' : '?') + query;
  }
  return url;
}

async function impitAdapter(config: Record<string, any>): Promise<any> {
  const ignoreTls = config.ignoreTlsErrors !== undefined ? Boolean(config.ignoreTlsErrors) : tlsIgnoredByEnv();
  const impitClient = await getImpitClient(ignoreTls);
  if (!impitClient) return defaultAdapter(config as never);

  const controller = new AbortController();
  const timeoutMs = Number(config.timeout) || 0;
  let timeoutId: NodeJS.Timeout | undefined;
  let onTimeout: (() => void) | undefined;
  let rejectDeadline: ((err: Error) => void) | undefined;
  const deadline = new Promise<never>((_, reject) => { rejectDeadline = reject; });
  // the stream path hands the body off and may never race this promise
  deadline.catch(() => {});
  const timeoutError = (): Error => {
    const err: any = new Error(`timeout of ${timeoutMs}ms exceeded`);
    err.code = 'ECONNABORTED';
    return err;
  };
  const clearTimer = (): void => {
    if (timeoutId) {
      clearTimeout(timeoutId);
      timeoutId = undefined;
    }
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
  try {
    const method = (config.method || 'GET').toUpperCase();
    const fetchHeaders = new Headers();
    if (config.headers) {
      Object.entries(config.headers).forEach(([key, value]) => {
        if (Array.isArray(value)) {
          (value as unknown[]).forEach(v => fetchHeaders.append(key, String(v)));
        } else if (value !== undefined && value !== null) {
          fetchHeaders.set(key, String(value));
        }
      });
    }
    let body = config.data;
    if (body !== undefined && body !== null && method !== 'GET' && method !== 'HEAD') {
      if (typeof body === 'object' && !Buffer.isBuffer(body) && !(body instanceof Readable)) {
        if (Object.prototype.toString.call(body) === '[object Object]') {
          body = JSON.stringify(body);
          if (!fetchHeaders.has('Content-Type')) {
            fetchHeaders.set('Content-Type', 'application/json;charset=utf-8');
          }
        }
      }
    }
    const fetchOptions: Record<string, unknown> = {
      method,
      headers: fetchHeaders,
      body: (method !== 'GET' && method !== 'HEAD') ? body as BodyInit : undefined,
      signal: controller.signal,
      redirect: config.maxRedirects === 0 ? 'manual' : 'follow',
      ...(timeoutMs > 0 && { timeout: timeoutMs })
    };
    const response = await Promise.race([impitClient.fetch(resolveRequestUrl(config), fetchOptions), deadline]);
    const responseType = (config.responseType || 'json').toLowerCase();
    let responseData: unknown;
    if (responseType === 'stream') {
      const source = response.body ? Readable.fromWeb(response.body as any) : null;
      if (source) {
        const release = () => clearTimer();
        source.once('end', release);
        source.once('close', release);
        source.once('error', release);
        const streamTimeout = timeoutError();
        onTimeout = () => { source.destroy(streamTimeout); };
        streamOwnsTimer = timeoutMs > 0;
        if (!streamOwnsTimer) release();
        responseData = source;
      } else {
        clearTimer();
        responseData = null;
      }
    } else if (responseType === 'arraybuffer') {
      const ab = await Promise.race([response.arrayBuffer(), deadline]);
      responseData = Buffer.from(ab);
    } else if (responseType === 'text') {
      responseData = await Promise.race([response.text(), deadline]);
    } else {
      const text = await Promise.race([response.text(), deadline]);
      try {
        responseData = text ? JSON.parse(text) : '';
      } catch {
        responseData = text;
      }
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
      config: config,
      request: { responseUrl: response.url || config.url, res: { responseUrl: response.url || config.url } }
    };
    const validateStatus = config.validateStatus || ((status: number) => status >= 200 && status < 300);
    if (!validateStatus(response.status)) {
      const error: any = new Error(`Request failed with status code ${response.status}`);
      error.config = config;
      error.response = axiosResponse;
      error.isAxiosError = true;
      throw error;
    }
    return axiosResponse;
  } catch (error: unknown) {
    (error as any).config = config;
    (error as any).isAxiosError = true;
    throw error;
  } finally {
    if (!streamOwnsTimer) clearTimer();
  }
}

// dedicated instance keeps the host's global axios defaults (and adapter) untouched
const client: AxiosInstance & Pick<AxiosStatic, 'isAxiosError' | 'isCancel'> = Object.assign(axios.create(), {
  isAxiosError: axios.isAxiosError,
  isCancel: axios.isCancel
});
client.defaults.adapter = impitAdapter as unknown as AxiosAdapter;

export default client;
