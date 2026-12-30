import crypto from 'node:crypto';
import axios from './axios.js';
import { Ollama } from 'ollama';
import { makeTimeoutFetch } from '../providers/index.js';
import { sanitizeResultLink } from './mullvadLetaClient.js';
const WEB_SEARCH_URL = 'https://ollama.com/api/web_search';
const SEARCH_CLIENT_CACHE_MAX = 16;
const MAX_SEARCH_JSON_BYTES = 4 * 1024 * 1024;
function host() {
    const h = (process.env.OLLAMA_HOST || '').trim() || 'http://127.0.0.1:11434';
    return h.replace(/\/+$/, '');
}
class Concurrency {
    _limit;
    _running;
    _queue;
    _head;
    constructor(limit) {
        this._limit = limit;
        this._running = 0;
        this._queue = [];
        this._head = 0;
    }
    run(task) {
        return new Promise((resolve, reject) => {
            const execute = async () => {
                this._running++;
                try {
                    resolve(await task());
                }
                catch (e) {
                    reject(e);
                }
                finally {
                    this._running--;
                    if (this._head < this._queue.length) {
                        const next = this._queue[this._head++];
                        if (this._head > 64 && this._head * 2 >= this._queue.length) {
                            this._queue = this._queue.slice(this._head);
                            this._head = 0;
                        }
                        next();
                    }
                }
            };
            if (this._running < this._limit)
                execute();
            else
                this._queue.push(execute);
        });
    }
}
const _clientQueue = new Concurrency(3);
const _searchClients = new Map();
function getSearchClient(apiKey) {
    // hash keys so plaintext tokens do not sit inside map keys
    const keyHash = crypto.createHash('sha256').update(apiKey).digest('hex');
    const hit = _searchClients.get(keyHash);
    if (hit) {
        _searchClients.delete(keyHash);
        _searchClients.set(keyHash, hit);
        return hit;
    }
    const client = new Ollama({
        fetch: makeTimeoutFetch(15_000),
        headers: { Authorization: `Bearer ${apiKey}` },
    });
    _searchClients.set(keyHash, client);
    while (_searchClients.size > SEARCH_CLIENT_CACHE_MAX) {
        const oldest = _searchClients.keys().next();
        if (oldest.done)
            break;
        _searchClients.delete(oldest.value);
    }
    return client;
}
const say = (m) => { if (process.stderr?.write)
    process.stderr.write(m); };
let _daemonHost = '';
let _daemonState = 'unknown';
let _daemonFailedAt = 0;
let _probePromise = null;
let _notifiedNoKey = false;
function daemonRetryMs() {
    return Number(process.env.OLLAMA_DAEMON_RETRY_MS) || 60_000;
}
function daemonVerdict(err) {
    const e = err;
    if (e?.response?.status === 401 || e?.response?.status === 403)
        return 'signed-out';
    if (e?.response?.status === 404)
        return 'no-endpoint';
    return 'down';
}
const daemonHint = {
    'signed-out': 'not signed in — run `ollama signin`, falling through',
    'no-endpoint': 'daemon lacks /api/experimental/web_search (update ollama), falling through',
    down: 'daemon unreachable, falling through',
};
async function probeDaemon() {
    const curHost = host();
    if (_daemonHost !== curHost) {
        _daemonHost = curHost;
        _daemonState = 'unknown';
        _daemonFailedAt = 0;
        _probePromise = null;
    }
    if (_daemonState === 'ok')
        return true;
    if (_daemonState !== 'unknown' && Date.now() - _daemonFailedAt < daemonRetryMs())
        return false;
    if (_probePromise)
        return _probePromise;
    _probePromise = (async () => {
        try {
            await axios.post(`${curHost}/api/me`, {}, { timeout: 4000, maxContentLength: MAX_SEARCH_JSON_BYTES });
            if (_daemonHost === curHost)
                _daemonState = 'ok';
            return true;
        }
        catch (err) {
            if (_daemonHost === curHost) {
                _daemonState = daemonVerdict(err);
                _daemonFailedAt = Date.now();
                say(_daemonState === 'signed-out'
                    ? `[ollamaSearch/daemon] ${daemonHint['signed-out']}\n`
                    : `[ollamaSearch/daemon] no device search (${_daemonState})\n`);
            }
            return false;
        }
        finally {
            if (_daemonHost === curHost)
                _probePromise = null;
        }
    })();
    return _probePromise;
}
async function searchViaDaemon(query, maxResults) {
    const t0 = Date.now();
    const response = await axios.post(`${host()}/api/experimental/web_search`, { query, max_results: maxResults }, { headers: { 'Content-Type': 'application/json' }, timeout: 12_000, maxContentLength: MAX_SEARCH_JSON_BYTES });
    const results = normalise(response.data?.results);
    say(`[ollamaSearch/daemon] ${results.length} results in ${Date.now() - t0}ms\n`);
    return results;
}
async function with429Retry(run) {
    try {
        return await run();
    }
    catch (err) {
        if (err?.response?.status !== 429)
            throw err;
        await new Promise((r) => setTimeout(r, 900));
        return await run();
    }
}
async function searchViaApiKey(query, maxResults, apiKey) {
    const t0 = Date.now();
    const response = await with429Retry(() => axios.post(WEB_SEARCH_URL, { query, max_results: maxResults }, {
        headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
            'User-Agent': 'deepthink-research-agent/1.0',
        },
        timeout: 12_000,
        maxContentLength: MAX_SEARCH_JSON_BYTES,
        blockPrivateIps: true,
    }));
    const results = normalise(response.data?.results);
    say(`[ollamaSearch/api-key] ${results.length} results in ${Date.now() - t0}ms\n`);
    return results;
}
async function searchViaClient(query, apiKey, maxResults) {
    const t0 = Date.now();
    const client = getSearchClient(apiKey);
    if (typeof client.webSearch !== 'function') {
        throw new Error('ollama package does not expose webSearch(). Run: npm install ollama@latest');
    }
    const response = await _clientQueue.run(() => client.webSearch({ query, max_results: maxResults }));
    const results = normalise(response?.results).slice(0, maxResults);
    say(`[ollamaSearch/client] ${results.length} results in ${Date.now() - t0}ms\n`);
    return results;
}
function normalise(rawResults) {
    if (!Array.isArray(rawResults))
        return [];
    const out = [];
    for (let i = 0; i < rawResults.length; i++) {
        const r = rawResults[i];
        const link = sanitizeResultLink(String(r?.url || r?.link || ''));
        if (!link)
            continue;
        let cite = '';
        try {
            cite = new URL(link).hostname;
        }
        catch { }
        out.push({
            title: String(r?.title || '').trim(),
            link,
            snippet: String(r?.content || r?.snippet || '').trim(),
            cite,
        });
    }
    return out;
}
export async function getOllamaSearchResults(query, maxResults = 5) {
    const max = Math.min(Math.max(1, Math.floor(Number(maxResults) || 5)), 10);
    const apiKey = process.env.OLLAMA_API_KEY;
    const daemonLive = await probeDaemon();
    const tiers = [];
    if (daemonLive)
        tiers.push(['daemon', () => searchViaDaemon(query, max)]);
    if (apiKey) {
        tiers.push(['api-key', () => searchViaApiKey(query, max, apiKey)]);
        tiers.push(['client', () => searchViaClient(query, apiKey, max)]);
    }
    else if (!_notifiedNoKey) {
        _notifiedNoKey = true;
        say('[ollamaSearch] no OLLAMA_API_KEY — ollama.com tiers skipped; device daemon + SearXNG still in play\n');
    }
    for (let i = 0; i < tiers.length; i++) {
        const [name, run] = tiers[i];
        try {
            const results = await run();
            if (results.length > 0)
                return results;
            say(`[ollamaSearch/${name}] 0 results — next tier\n`);
        }
        catch (err) {
            if (name === 'daemon' && _daemonHost === host()) {
                _daemonState = daemonVerdict(err);
                _daemonFailedAt = Date.now();
            }
            say(`[ollamaSearch/${name}] ${String(err?.message ?? err).slice(0, 90)} — next tier\n`);
        }
    }
    return [];
}
const STOP = new Set([
    'the', 'a', 'an', 'of', 'in', 'on', 'for', 'to', 'and', 'or', 'with',
    'how', 'what', 'whats', 'is', 'are', 'was', 'were', 'do', 'does', 'did', 'best', 'vs',
    'versus', 'latest', 'news', 'today', 'current', 'about', 'from', 'by', 'at', 'as', 'it',
    'its', 'that', 'this', 'your', 'me', 'my', 'can', 'you', 'please',
]);
export function reformulateQuery(q) {
    const normOrig = String(q || '').toLowerCase().replace(/\s+/g, ' ').trim();
    const toks = normOrig.replace(/[^a-z0-9\s.+#-]/g, ' ').split(/\s+/).filter(Boolean);
    const keep = toks.filter((t) => !STOP.has(t));
    const out = (keep.length >= 2 ? keep : toks).slice(0, 8).join(' ').trim();
    return out && out !== normOrig ? out : null;
}
