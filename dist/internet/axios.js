import axios from 'axios';
import { Readable } from 'node:stream';
import { assertPublicUrl, fetchPublicBuffer } from './netGuard.js';
const impitClients = new Map();
let warnedTls = false;
function tlsIgnoredByEnv() {
    const v = String(process.env.DEEPTHINK_IGNORE_TLS_ERRORS ?? '').trim().toLowerCase();
    const on = v === '1' || v === 'true' || v === 'yes' || v === 'on';
    if (on && !warnedTls) {
        warnedTls = true;
        process.stderr?.write('[axios] warning: DEEPTHINK_IGNORE_TLS_ERRORS is enabled; TLS verification is off\n');
    }
    return on;
}
function getImpitClient(ignoreTls) {
    let pending = impitClients.get(ignoreTls);
    if (!pending) {
        pending = import('impit')
            .then(({ Impit }) => new Impit({ browser: 'chrome', ignoreTlsErrors: ignoreTls }))
            .catch(() => null);
        impitClients.set(ignoreTls, pending);
    }
    return pending;
}
const defaultAdapter = axios.getAdapter(axios.defaults.adapter);
function isAbsoluteUrl(url) {
    return /^[a-z][a-z0-9+.-]*:\/\//i.test(url);
}
function serializeParams(params) {
    const sp = new URLSearchParams();
    const add = (key, value) => {
        if (value === null || value === undefined)
            return;
        if (value instanceof Date)
            sp.append(key, value.toISOString());
        else if (typeof value === 'object')
            sp.append(key, JSON.stringify(value));
        else
            sp.append(key, String(value));
    };
    for (const [key, value] of Object.entries(params)) {
        if (Array.isArray(value))
            value.forEach((item) => add(`${key}[]`, item));
        else
            add(key, value);
    }
    return sp.toString();
}
function resolveRequestUrl(config) {
    let url = String(config.url ?? '');
    const base = String(config.baseURL ?? '');
    if (base && !isAbsoluteUrl(url)) {
        url = base.replace(/\/+$/, '') + '/' + url.replace(/^\/+/, '');
    }
    const params = config.params;
    if (params && typeof params === 'object') {
        const serializer = config.paramsSerializer;
        let query = '';
        if (typeof serializer === 'function')
            query = String(serializer(params) ?? '');
        else if (serializer && typeof serializer.serialize === 'function')
            query = String(serializer.serialize(params) ?? '');
        else
            query = serializeParams(params);
        if (query) {
            const hashIdx = url.indexOf('#');
            const hash = hashIdx >= 0 ? url.slice(hashIdx) : '';
            const main = hashIdx >= 0 ? url.slice(0, hashIdx) : url;
            url = main + (main.includes('?') ? '&' : '?') + query + hash;
        }
    }
    return url;
}
function plainHeaders(raw) {
    const out = {};
    if (!raw || typeof raw !== 'object')
        return out;
    for (const [k, v] of Object.entries(raw)) {
        if (v === undefined || v === null)
            continue;
        out[k] = Array.isArray(v) ? v.map(String).join(', ') : String(v);
    }
    return out;
}
function makeHttpError(status, config, response) {
    const err = new Error(`Request failed with status code ${status}`);
    err.config = config;
    err.response = response;
    err.isAxiosError = true;
    return err;
}
function bodyCapOf(config, key) {
    const n = Number(config[key]);
    return Number.isFinite(n) && n > 0 ? n : Infinity;
}
async function readResponseCapped(response, maxBytes, deadline) {
    const declared = Number(response.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > maxBytes) {
        await response.body?.cancel?.().catch(() => { });
        throw new Error(`response exceeds maxContentLength (${maxBytes} bytes)`);
    }
    if (!response.body) {
        const ab = await Promise.race([response.arrayBuffer(), deadline]);
        if (ab.byteLength > maxBytes)
            throw new Error(`response exceeds maxContentLength (${maxBytes} bytes)`);
        return Buffer.from(ab);
    }
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    try {
        for (;;) {
            const { done, value } = await Promise.race([reader.read(), deadline]);
            if (done)
                break;
            total += value.byteLength;
            if (total > maxBytes) {
                await reader.cancel().catch(() => { });
                throw new Error(`response exceeds maxContentLength (${maxBytes} bytes)`);
            }
            chunks.push(value);
        }
        return Buffer.concat(chunks);
    }
    catch (e) {
        await reader.cancel().catch(() => { });
        throw e;
    }
}
function prepareBody(config, method, fetchHeaders) {
    let body = config.data;
    if (body === undefined || body === null || method === 'GET' || method === 'HEAD')
        return undefined;
    if (typeof body === 'object' && !Buffer.isBuffer(body) && !(body instanceof Readable)) {
        if (Object.prototype.toString.call(body) === '[object Object]') {
            body = JSON.stringify(body);
            if (!fetchHeaders.has('Content-Type'))
                fetchHeaders.set('Content-Type', 'application/json;charset=utf-8');
        }
    }
    const maxBody = bodyCapOf(config, 'maxBodyLength');
    const size = typeof body === 'string' ? Buffer.byteLength(body) : (Buffer.isBuffer(body) ? body.length : 0);
    if (size > maxBody)
        throw new Error(`request body exceeds maxBodyLength (${maxBody} bytes)`);
    return body;
}
function decodePayload(buf, responseType) {
    if (responseType === 'arraybuffer')
        return buf;
    if (responseType === 'text')
        return buf.toString('utf8');
    const text = buf.toString('utf8');
    try {
        return text ? JSON.parse(text) : '';
    }
    catch {
        return text;
    }
}
async function runGuardedFetch(config, url) {
    const method = (config.method || 'GET').toUpperCase();
    const headers = plainHeaders(config.headers);
    const fHdr = new Headers(headers);
    const body = prepareBody(config, method, fHdr);
    const merged = {};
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
    const axiosResponse = {
        data,
        status: res.status,
        statusText: res.statusText || 'OK',
        headers: res.headers,
        config,
        request: { responseUrl: res.url, res: { responseUrl: res.url } },
    };
    const validateStatus = config.validateStatus || ((s) => s >= 200 && s < 300);
    if (!validateStatus(res.status))
        throw makeHttpError(res.status, config, axiosResponse);
    return axiosResponse;
}
async function impitAdapter(config) {
    const targetUrl = resolveRequestUrl(config);
    // impit cannot accept a custom dns.lookup hook, so ssrf-sensitive calls pin dns via node http(s)
    if (config.blockPrivateIps)
        return runGuardedFetch(config, targetUrl);
    const ignoreTls = config.ignoreTlsErrors !== undefined ? Boolean(config.ignoreTlsErrors) : tlsIgnoredByEnv();
    const impitClient = await getImpitClient(ignoreTls);
    if (!impitClient)
        return defaultAdapter(config);
    const controller = new AbortController();
    const outerSignal = config.signal;
    const onOuterAbort = () => controller.abort();
    if (outerSignal) {
        if (outerSignal.aborted)
            controller.abort();
        else
            outerSignal.addEventListener('abort', onOuterAbort, { once: true });
    }
    const timeoutMs = Number(config.timeout) || 0;
    let timeoutId;
    let onTimeout;
    let rejectDeadline;
    const deadline = new Promise((_, reject) => { rejectDeadline = reject; });
    deadline.catch(() => { });
    const timeoutError = () => {
        const err = new Error(`timeout of ${timeoutMs}ms exceeded`);
        err.code = 'ECONNABORTED';
        return err;
    };
    const clearTimer = () => {
        if (timeoutId) {
            clearTimeout(timeoutId);
            timeoutId = undefined;
        }
        if (outerSignal)
            outerSignal.removeEventListener('abort', onOuterAbort);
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
    let streamSource = null;
    try {
        let method = (config.method || 'GET').toUpperCase();
        const fetchHeaders = new Headers();
        if (config.headers) {
            Object.entries(config.headers).forEach(([key, value]) => {
                if (Array.isArray(value))
                    value.forEach((v) => fetchHeaders.append(key, String(v)));
                else if (value !== undefined && value !== null)
                    fetchHeaders.set(key, String(value));
            });
        }
        let body = prepareBody(config, method, fetchHeaders);
        const maxRedirects = typeof config.maxRedirects === 'number' && Number.isFinite(config.maxRedirects)
            ? Math.max(0, Math.floor(config.maxRedirects))
            : 5;
        let curUrl = targetUrl;
        let origin = '';
        try {
            origin = new URL(curUrl).origin;
        }
        catch { }
        let response;
        for (let i = 0; i <= maxRedirects; i++) {
            if (config.blockPrivateIps)
                await assertPublicUrl(curUrl);
            const fetchOptions = {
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
                if (maxRedirects === 0 || i === maxRedirects)
                    break;
                await response.body?.cancel?.().catch(() => { });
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
        let responseData;
        if (responseType === 'stream') {
            const source = response.body ? Readable.fromWeb(response.body) : null;
            streamSource = source;
            if (source) {
                const release = () => clearTimer();
                source.once('end', release);
                source.once('close', release);
                source.once('error', release);
                const streamTimeout = timeoutError();
                onTimeout = () => { source.destroy(streamTimeout); };
                streamOwnsTimer = timeoutMs > 0 || !!outerSignal;
                if (!streamOwnsTimer)
                    release();
                responseData = source;
            }
            else {
                clearTimer();
                responseData = null;
            }
        }
        else {
            const buf = await readResponseCapped(response, maxContent, deadline);
            responseData = decodePayload(buf, responseType);
        }
        const responseHeaders = {};
        response.headers.forEach((value, key) => {
            if (key.toLowerCase() === 'set-cookie')
                return;
            responseHeaders[key] = value;
        });
        if (typeof response.headers.getSetCookie === 'function') {
            const setCookies = response.headers.getSetCookie();
            if (setCookies && setCookies.length > 0)
                responseHeaders['set-cookie'] = setCookies;
        }
        else if (response.headers.has('set-cookie')) {
            const cookieStr = response.headers.get('set-cookie');
            if (cookieStr)
                responseHeaders['set-cookie'] = cookieStr.split(/,(?=\s*[A-Za-z0-9_-]+\=)/);
        }
        const axiosResponse = {
            data: responseData,
            status: response.status,
            statusText: response.statusText || 'OK',
            headers: responseHeaders,
            config,
            request: { responseUrl: response.url || curUrl, res: { responseUrl: response.url || curUrl } },
        };
        const validateStatus = config.validateStatus || ((s) => s >= 200 && s < 300);
        if (!validateStatus(response.status)) {
            if (streamSource) {
                streamSource.destroy();
                streamOwnsTimer = false;
            }
            throw makeHttpError(response.status, config, axiosResponse);
        }
        return axiosResponse;
    }
    catch (error) {
        const errObj = error && typeof error === 'object' ? error : new Error(String(error));
        errObj.config = config;
        errObj.isAxiosError = true;
        throw errObj;
    }
    finally {
        if (!streamOwnsTimer)
            clearTimer();
    }
}
const client = Object.assign(axios.create(), {
    isAxiosError: axios.isAxiosError,
    isCancel: axios.isCancel,
});
client.defaults.adapter = impitAdapter;
export default client;
