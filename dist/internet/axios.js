// internet/axios.ts
// axios with an impit-backed adapter for bot-protected sites.
import axios from 'axios';
import { Readable } from 'node:stream';
// impit's native binding is an optional dependency — a missing binary must not
// crash the host at import time, so the import is lazy and null on failure
const impitClients = new Map();
function tlsIgnoredByEnv() {
    const v = String(process.env.DEEPTHINK_IGNORE_TLS_ERRORS ?? '').trim().toLowerCase();
    return v === '1' || v === 'true' || v === 'yes' || v === 'on';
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
// fallback path when the impit native binary is unavailable on this platform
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
            value.forEach(item => add(`${key}[]`, item));
        else
            add(key, value);
    }
    return sp.toString();
}
// axios core leaves baseURL + params to the adapter — built-ins resolve them here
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
        if (query)
            url += (url.includes('?') ? '&' : '?') + query;
    }
    return url;
}
async function impitAdapter(config) {
    const ignoreTls = config.ignoreTlsErrors !== undefined ? Boolean(config.ignoreTlsErrors) : tlsIgnoredByEnv();
    const impitClient = await getImpitClient(ignoreTls);
    if (!impitClient)
        return defaultAdapter(config);
    const controller = new AbortController();
    const timeoutMs = Number(config.timeout) || 0;
    let timeoutId;
    let onTimeout;
    let rejectDeadline;
    const deadline = new Promise((_, reject) => { rejectDeadline = reject; });
    // the stream path hands the body off and may never race this promise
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
                    value.forEach(v => fetchHeaders.append(key, String(v)));
                }
                else if (value !== undefined && value !== null) {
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
        const fetchOptions = {
            method,
            headers: fetchHeaders,
            body: (method !== 'GET' && method !== 'HEAD') ? body : undefined,
            signal: controller.signal,
            redirect: config.maxRedirects === 0 ? 'manual' : 'follow',
            ...(timeoutMs > 0 && { timeout: timeoutMs })
        };
        const response = await Promise.race([impitClient.fetch(resolveRequestUrl(config), fetchOptions), deadline]);
        const responseType = (config.responseType || 'json').toLowerCase();
        let responseData;
        if (responseType === 'stream') {
            const source = response.body ? Readable.fromWeb(response.body) : null;
            if (source) {
                const release = () => clearTimer();
                source.once('end', release);
                source.once('close', release);
                source.once('error', release);
                const streamTimeout = timeoutError();
                onTimeout = () => { source.destroy(streamTimeout); };
                streamOwnsTimer = timeoutMs > 0;
                if (!streamOwnsTimer)
                    release();
                responseData = source;
            }
            else {
                clearTimer();
                responseData = null;
            }
        }
        else if (responseType === 'arraybuffer') {
            const ab = await Promise.race([response.arrayBuffer(), deadline]);
            responseData = Buffer.from(ab);
        }
        else if (responseType === 'text') {
            responseData = await Promise.race([response.text(), deadline]);
        }
        else {
            const text = await Promise.race([response.text(), deadline]);
            try {
                responseData = text ? JSON.parse(text) : '';
            }
            catch {
                responseData = text;
            }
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
            config: config,
            request: { responseUrl: response.url || config.url, res: { responseUrl: response.url || config.url } }
        };
        const validateStatus = config.validateStatus || ((status) => status >= 200 && status < 300);
        if (!validateStatus(response.status)) {
            const error = new Error(`Request failed with status code ${response.status}`);
            error.config = config;
            error.response = axiosResponse;
            error.isAxiosError = true;
            throw error;
        }
        return axiosResponse;
    }
    catch (error) {
        error.config = config;
        error.isAxiosError = true;
        throw error;
    }
    finally {
        if (!streamOwnsTimer)
            clearTimer();
    }
}
// dedicated instance keeps the host's global axios defaults (and adapter) untouched
const client = Object.assign(axios.create(), {
    isAxiosError: axios.isAxiosError,
    isCancel: axios.isCancel
});
client.defaults.adapter = impitAdapter;
export default client;
