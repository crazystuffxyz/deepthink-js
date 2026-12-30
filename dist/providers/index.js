// @ts-nocheck — optional bard-ai dynamic import and loose provider SDK shapes
import crypto from 'node:crypto';
import { Ollama } from 'ollama';
import { assertPublicUrl } from '../internet/netGuard.js';
const def = {
    ollama: 'http://localhost:11434',
    lmstudio: 'http://localhost:1234',
};
const MAX_SSE_LINE_BYTES = 2 * 1024 * 1024;
const MAX_ERR_BYTES = 4096;
const CLAUDE_THINK_PRESETS = {
    low: 1024,
    minimal: 1024,
    medium: 4096,
    med: 4096,
    default: 4096,
    high: 8192,
    xhigh: 12288,
    ultracode: 12288,
    max: 16384,
    highest: 16384,
};
function makeTimeoutFetch(timeoutMs, outerSignal) {
    return (async (input, init) => {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), timeoutMs);
        const signals = [];
        if (init?.signal)
            signals.push(init.signal);
        if (outerSignal)
            signals.push(outerSignal);
        const relayAbort = () => ctrl.abort();
        for (let i = 0; i < signals.length; i++) {
            if (signals[i].aborted)
                ctrl.abort();
            else
                signals[i].addEventListener('abort', relayAbort, { once: true });
        }
        const cleanup = () => {
            clearTimeout(timer);
            for (let i = 0; i < signals.length; i++)
                signals[i].removeEventListener('abort', relayAbort);
        };
        let response;
        try {
            response = await fetch(input, { ...init, signal: ctrl.signal });
        }
        catch (err) {
            cleanup();
            throw err;
        }
        if (!response.body) {
            cleanup();
            return response;
        }
        const reader = response.body.getReader();
        const body = new ReadableStream({
            async pull(controller) {
                try {
                    const { done, value } = await reader.read();
                    if (done) {
                        cleanup();
                        controller.close();
                    }
                    else
                        controller.enqueue(value);
                }
                catch (err) {
                    cleanup();
                    controller.error(err);
                }
            },
            cancel(reason) {
                cleanup();
                return reader.cancel(reason).catch(() => { });
            },
        });
        const wrapped = new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
        try {
            Object.defineProperty(wrapped, 'url', { value: response.url });
            Object.defineProperty(wrapped, 'redirected', { value: response.redirected });
        }
        catch { }
        return wrapped;
    });
}
const OLLAMA_CLIENT_CACHE_MAX = 32;
const _ollamaClientCache = new Map();
const httpFetch = makeTimeoutFetch(Number(process.env.HTTP_TIMEOUT_MS) || 300_000);
function _storeOllamaClient(key, client) {
    _ollamaClientCache.delete(key);
    _ollamaClientCache.set(key, client);
    while (_ollamaClientCache.size > OLLAMA_CLIENT_CACHE_MAX) {
        const oldest = _ollamaClientCache.keys().next();
        if (oldest.done)
            break;
        _ollamaClientCache.delete(oldest.value);
    }
}
function redactSecretSnippet(text) {
    return text
        .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [redacted]')
        .replace(/\b(?:sk|ghp|gho|AKIA)[A-Za-z0-9_-]{12,}\b/g, '[redacted]')
        .slice(0, 512);
}
async function readErrorCapped(response) {
    if (!response.body) {
        try {
            return redactSecretSnippet(await response.text());
        }
        catch {
            return '';
        }
    }
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done)
                break;
            total += value.byteLength;
            chunks.push(value.subarray(0, Math.max(0, MAX_ERR_BYTES - (total - value.byteLength))));
            if (total >= MAX_ERR_BYTES) {
                await reader.cancel().catch(() => { });
                break;
            }
        }
        return redactSecretSnippet(Buffer.concat(chunks).toString('utf8'));
    }
    catch {
        await reader.cancel().catch(() => { });
        return '';
    }
}
async function checkedUrl(url, blockPrivate) {
    if (blockPrivate)
        await assertPublicUrl(url);
    return url;
}
function buildOllamaClient(opts, apiKey) {
    const host = (opts.host || process.env.OLLAMA_HOST || def.ollama).replace(/\/api\/?$/, '').replace(/\/+$/, '') || undefined;
    const hdrs = { ...(opts.headers || {}) };
    if (apiKey)
        hdrs.Authorization = `Bearer ${apiKey}`;
    const sortedHdrs = Object.entries(hdrs).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => k + '=' + v).join(',');
    // hash credential-bearing cache key so plaintext tokens stay out of map keys
    const ck = crypto.createHash('sha256').update(`${host || ''}|${apiKey || ''}|${sortedHdrs}`).digest('hex');
    const hit = _ollamaClientCache.get(ck);
    if (hit) {
        _storeOllamaClient(ck, hit);
        return hit;
    }
    const cfg = {};
    if (host)
        cfg.host = host;
    if (Object.keys(hdrs).length)
        cfg.headers = hdrs;
    const timeoutMs = Number(process.env.OLLAMA_TIMEOUT_MS) || 900_000;
    cfg.fetch = makeTimeoutFetch(timeoutMs);
    const ollamaClient = new Ollama(cfg);
    const client = {
        async chat(params) {
            const { model, messages, stream, options, think, format, keep_alive: keep, onChunk, onLogprob, ollamaOutput, logprobs, top_logprobs, signal } = params;
            if (opts.blockPrivateIps && host)
                await assertPublicUrl(host);
            const t0 = Date.now();
            const ollamaMessages = (messages || []).map((m) => Array.isArray(m.images) && m.images.length
                ? { ...m, images: m.images.map((img) => String(img).replace(/^data:[^;]+;base64,/, '')) }
                : m);
            const { logprobs: optLogprobs, top_logprobs: optTopLogprobs, ...samplingOptions } = (options || {});
            const topLp = top_logprobs ?? (typeof optTopLogprobs === 'number' ? optTopLogprobs : undefined);
            const wantLogprobs = (logprobs ?? optLogprobs) ?? (topLp != null ? true : undefined);
            const chatOpts = {
                model,
                messages: ollamaMessages,
                stream: stream ?? false,
                options: samplingOptions,
                ...(think !== undefined && { think }),
                ...(format !== undefined && { format }),
                ...(wantLogprobs !== undefined && { logprobs: wantLogprobs }),
                ...(topLp != null && { top_logprobs: topLp }),
                keep_alive: keep ?? (/[-:]cloud$/i.test(String(model)) ? undefined : '30m'),
            };
            _stripUndefined(chatOpts);
            const activeClient = signal
                ? new Ollama({ ...cfg, fetch: makeTimeoutFetch(timeoutMs, signal) })
                : ollamaClient;
            const emitStream = stream && (typeof onChunk === 'function' || typeof onLogprob === 'function');
            if (emitStream) {
                const response = await activeClient.chat({ ...chatOpts, stream: true });
                let text = '';
                let thinking = '';
                let thinkingStarted = false;
                let thinkingEnded = false;
                let promptTokens = null;
                let responseTokens = null;
                let latencyMs = null;
                const streamLogprobs = [];
                for await (const part of response) {
                    const th = part?.message?.thinking || '';
                    const ct = part?.message?.content || '';
                    if (part?.done) {
                        if (part.prompt_eval_count != null)
                            promptTokens = part.prompt_eval_count;
                        if (part.eval_count != null)
                            responseTokens = part.eval_count;
                        if (part.total_duration != null)
                            latencyMs = part.total_duration / 1e6;
                    }
                    if (part?.logprobs) {
                        const lp = _normalizeLogprobs(part.logprobs);
                        if (lp) {
                            streamLogprobs.push(...lp);
                            if (typeof onLogprob === 'function')
                                onLogprob(lp);
                        }
                    }
                    if (typeof onChunk === 'function') {
                        if (ollamaOutput) {
                            if (th && !thinkingStarted) {
                                onChunk('<think>\n', { kind: 'content' });
                                thinkingStarted = true;
                            }
                            if (th)
                                onChunk(th, { kind: 'content' });
                            if (ct && thinkingStarted && !thinkingEnded) {
                                onChunk('\n</think>\n\n', { kind: 'content' });
                                thinkingEnded = true;
                            }
                            if (ct)
                                onChunk(ct, { kind: 'content' });
                        }
                        else {
                            if (th)
                                onChunk(th, { kind: 'thinking' });
                            if (ct)
                                onChunk(ct, { kind: 'content' });
                        }
                    }
                    if (th)
                        thinking += th;
                    if (ct)
                        text += ct;
                }
                if (typeof onChunk === 'function' && ollamaOutput && thinkingStarted && !thinkingEnded)
                    onChunk('\n</think>\n\n', { kind: 'content' });
                return { content: _stripThink(text), thinking: _stripThink(thinking), promptTokens: promptTokens ?? null, responseTokens: responseTokens ?? null, latencyMs: latencyMs ?? (Date.now() - t0), logprobs: streamLogprobs.length ? streamLogprobs : null };
            }
            const r = await activeClient.chat({ ...chatOpts, stream: false });
            const ct = r?.message?.content || '';
            const th = r?.message?.thinking || '';
            const nlp = _normalizeLogprobs(r?.logprobs);
            if (nlp && typeof onLogprob === 'function')
                onLogprob(nlp);
            if (stream && typeof onChunk === 'function') {
                if (ollamaOutput) {
                    if (th)
                        onChunk(`<think>\n${th}\n</think>\n\n`, { kind: 'content' });
                    if (ct)
                        onChunk(ct, { kind: 'content' });
                }
                else {
                    if (th)
                        onChunk(th, { kind: 'thinking' });
                    if (ct)
                        onChunk(ct, { kind: 'content' });
                }
            }
            return { content: _stripThink(ct), thinking: _stripThink(th), promptTokens: r?.prompt_eval_count ?? null, responseTokens: r?.eval_count ?? null, latencyMs: r?.total_duration != null ? r.total_duration / 1e6 : (Date.now() - t0), logprobs: nlp };
        },
    };
    _storeOllamaClient(ck, client);
    return client;
}
function _resolveMaxTokens(max, options) {
    const raw = options?.max_tokens ?? max ?? options?.num_predict;
    if (raw == null)
        return undefined;
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
}
function buildOpenAICompatClient(opts, apiKey) {
    const baseUrl = (opts.baseUrl || opts.host || 'https://api.openai.com/v1').replace(/\/+$/, '');
    const key = apiKey || opts.apiKey || process.env.OPENAI_API_KEY || '';
    const streamUsage = opts.streamUsage !== false;
    return {
        async chat(params) {
            const { model, messages, stream, options, max_tokens: max, onChunk, onLogprob, logprobs, top_logprobs, signal } = params;
            const t0 = Date.now();
            const topLp = top_logprobs ?? (typeof options?.top_logprobs === 'number' ? options.top_logprobs : undefined);
            const wantLogprobs = (logprobs ?? options?.logprobs) ?? (topLp != null ? true : undefined);
            const maxTokens = _resolveMaxTokens(max, options);
            const body = {
                model,
                messages: _convertMessagesToOpenAI(messages),
                stream: stream ?? false,
                temperature: options?.temperature,
                top_p: options?.top_p,
                ...(maxTokens != null && { max_tokens: maxTokens }),
                ...(wantLogprobs !== undefined && { logprobs: wantLogprobs }),
                ...(topLp != null && { top_logprobs: topLp }),
            };
            _stripUndefined(body);
            const url = await checkedUrl(`${baseUrl}/chat/completions`, opts.blockPrivateIps);
            const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${key}`, ...(opts.headers || {}) };
            if (stream && (typeof onChunk === 'function' || typeof onLogprob === 'function')) {
                const streamBody = { ...body, stream: true, ...(streamUsage && { stream_options: { include_usage: true } }) };
                const response = await httpFetch(url, { method: 'POST', headers, body: JSON.stringify(streamBody), signal });
                if (!response.ok)
                    throw new Error(`${response.status} ${response.statusText}: ${await readErrorCapped(response)}`);
                return _readOpenAIStream(response, onChunk ?? null, t0, onLogprob ?? null);
            }
            const response = await httpFetch(url, { method: 'POST', headers, body: JSON.stringify({ ...body, stream: false }), signal });
            if (!response.ok)
                throw new Error(`${response.status} ${response.statusText}: ${await readErrorCapped(response)}`);
            const data = await response.json();
            const choice = data.choices?.[0];
            const message = choice?.message || {};
            const usage = _readUsage(data.usage);
            const clp = _choiceLogprobs(choice);
            if (clp && typeof onLogprob === 'function')
                onLogprob(clp);
            return {
                content: _stripThink(message.content || ''),
                thinking: _stripThink(message.reasoning_content || message.reasoning || ''),
                promptTokens: usage.prompt,
                responseTokens: usage.completion,
                latencyMs: Date.now() - t0,
                logprobs: clp,
            };
        },
    };
}
function buildCustomClient(opts, apiKey) {
    const baseUrl = (opts.baseUrl || opts.host || 'http://localhost:8080/v1').replace(/\/+$/, '');
    const key = apiKey || opts.apiKey || 'unused';
    const streamUsage = opts.streamUsage !== false;
    return {
        async chat(params) {
            const { model, messages, stream, options, max_tokens: max, think, onChunk, onLogprob, logprobs, top_logprobs, signal } = params;
            const t0 = Date.now();
            const topLp = top_logprobs ?? (typeof options?.top_logprobs === 'number' ? options.top_logprobs : undefined);
            const wantLogprobs = (logprobs ?? options?.logprobs) ?? (topLp != null ? true : undefined);
            const maxTokens = _resolveMaxTokens(max, options);
            const body = {
                model,
                messages: _convertMessagesToOpenAI(messages),
                stream: stream ?? false,
                temperature: options?.temperature,
                top_p: options?.top_p,
                ...(maxTokens != null && { max_tokens: maxTokens }),
                ...(wantLogprobs !== undefined && { logprobs: wantLogprobs }),
                ...(topLp != null && { top_logprobs: topLp }),
                thinking: think ? (options?.thinkingLevel || 'low') : 'off',
                grounding: options?.grounding === true,
            };
            _stripUndefined(body);
            const url = await checkedUrl(`${baseUrl}/chat/completions`, opts.blockPrivateIps);
            const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${key}`, ...(opts.headers || {}) };
            if (stream && (typeof onChunk === 'function' || typeof onLogprob === 'function')) {
                const streamBody = { ...body, stream: true, ...(streamUsage && { stream_options: { include_usage: true } }) };
                const response = await httpFetch(url, { method: 'POST', headers, body: JSON.stringify(streamBody), signal });
                if (!response.ok)
                    throw new Error(`${response.status} ${response.statusText}: ${await readErrorCapped(response)}`);
                return _readCustomStream(response, onChunk ?? null, t0, onLogprob ?? null);
            }
            const response = await httpFetch(url, { method: 'POST', headers, body: JSON.stringify({ ...body, stream: false }), signal });
            if (!response.ok)
                throw new Error(`${response.status} ${response.statusText}: ${await readErrorCapped(response)}`);
            const data = await response.json();
            const choice = data.choices?.[0];
            const message = choice?.message || {};
            const usage = _readUsage(data.usage);
            const clp = _choiceLogprobs(choice);
            if (clp && typeof onLogprob === 'function')
                onLogprob(clp);
            return {
                content: _stripThink(message.content || ''),
                thinking: _stripThink(message.thinking || message.reasoning_content || message.reasoning || ''),
                promptTokens: usage.prompt,
                responseTokens: usage.completion,
                latencyMs: Date.now() - t0,
                logprobs: clp,
            };
        },
    };
}
function _claudeThinkBudget(think, maxTokens) {
    if (!think)
        return null;
    let desired = 8000;
    if (typeof think === 'string') {
        const level = think.trim().toLowerCase();
        if (!level || level === 'false' || level === 'off' || level === 'no' || level === 'none' || level === '0' || level === 'disabled')
            return null;
        desired = Object.hasOwn(CLAUDE_THINK_PRESETS, level) ? CLAUDE_THINK_PRESETS[level] : 8000;
    }
    if (!Number.isFinite(maxTokens) || maxTokens <= 1024)
        return null;
    return Math.min(Math.max(1024, desired), Math.floor(maxTokens) - 1);
}
function buildClaudeClient(opts, apiKey) {
    const baseUrl = (opts.baseUrl || opts.host || 'https://api.anthropic.com').replace(/\/+$/, '');
    const key = apiKey || opts.apiKey || process.env.ANTHROPIC_API_KEY || '';
    const version = opts.anthropicVersion || '2023-06-01';
    return {
        async chat(params) {
            const { model, messages, stream, options, max_tokens: max, think, onChunk, signal } = params;
            const t0 = Date.now();
            const systemText = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n').trim();
            const conversationMsgs = messages.filter((m) => m.role !== 'system');
            const rawMax = Number(max ?? options?.max_tokens ?? options?.num_predict ?? 8192);
            const maxTokens = Number.isFinite(rawMax) && rawMax > 0 ? Math.floor(rawMax) : 8192;
            const thinkBudget = _claudeThinkBudget(think, maxTokens);
            const body = {
                model,
                messages: _convertMessagesToClaude(conversationMsgs),
                max_tokens: maxTokens,
                stream: stream ?? false,
                ...(thinkBudget == null && { temperature: options?.temperature, top_p: options?.top_p }),
                ...(systemText && { system: systemText }),
                ...(thinkBudget != null && { thinking: { type: 'enabled', budget_tokens: thinkBudget } }),
            };
            _stripUndefined(body);
            const url = await checkedUrl(`${baseUrl}/v1/messages`, opts.blockPrivateIps);
            const headers = { 'Content-Type': 'application/json', 'x-api-key': key, 'anthropic-version': version, ...(opts.headers || {}) };
            if (stream && typeof onChunk === 'function') {
                const response = await httpFetch(url, { method: 'POST', headers, body: JSON.stringify({ ...body, stream: true }), signal });
                if (!response.ok)
                    throw new Error(`${response.status} ${response.statusText}: ${await readErrorCapped(response)}`);
                return _readClaudeStream(response, onChunk, t0);
            }
            const response = await httpFetch(url, { method: 'POST', headers, body: JSON.stringify({ ...body, stream: false }), signal });
            if (!response.ok)
                throw new Error(`${response.status} ${response.statusText}: ${await readErrorCapped(response)}`);
            const data = await response.json();
            const blocks = Array.isArray(data.content) ? data.content : [];
            const textOut = blocks.filter((b) => b?.type === 'text').map((b) => b.text || '').join('');
            const thinkOut = blocks.filter((b) => b?.type === 'thinking').map((b) => b.thinking || '').join('');
            const usage = _readUsage(data.usage);
            return {
                content: _stripThink(textOut),
                thinking: _stripThink(thinkOut),
                promptTokens: usage.prompt,
                responseTokens: usage.completion,
                latencyMs: Date.now() - t0,
                logprobs: null,
            };
        },
    };
}
function buildGeminiClient(opts, apiKey) {
    const key = apiKey || opts.apiKey || process.env.GEMINI_API_KEY || '';
    return buildOpenAICompatClient({ ...opts, baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', apiKey: key, streamUsage: opts.streamUsage ?? false }, key);
}
function buildGeminiWebClient(opts, apiKey) {
    const cookie = apiKey || opts.apiKey || process.env.GEMINI_WEB_COOKIE || '';
    let geminiInstance = null;
    return {
        async chat(params) {
            const { messages, stream, onChunk } = params;
            const t0 = Date.now();
            if (!geminiInstance) {
                try {
                    const BardModule = await import('bard-ai');
                    const Bard = BardModule.default || BardModule;
                    geminiInstance = new Bard(cookie);
                }
                catch {
                    throw new Error('bard-ai not found. Install it with: npm install bard-ai');
                }
            }
            let promptText = '';
            for (let i = 0; i < messages.length; i++) {
                const m = messages[i];
                promptText += m.role === 'system'
                    ? `[SYSTEM INSTRUCTIONS]\n${m.content}\n\n`
                    : `[${m.role.toUpperCase()}]\n${m.content}\n\n`;
            }
            const responseText = await geminiInstance.ask(promptText.trim());
            if (stream && typeof onChunk === 'function')
                onChunk(responseText, { kind: 'content' });
            return { content: _stripThink(responseText), thinking: '', latencyMs: Date.now() - t0, logprobs: null };
        },
    };
}
// perplexity retired sonar chat completions on 2026-09-27; useAgentApi targets /v1/agent while keeping legacy default for older mocks
function buildPerplexityClient(opts, apiKey) {
    const key = apiKey || opts.apiKey || process.env.PERPLEXITY_API_KEY || '';
    const baseUrl = (opts.baseUrl || 'https://api.perplexity.ai').replace(/\/+$/, '');
    if (!opts.useAgentApi) {
        return buildOpenAICompatClient({ ...opts, baseUrl, apiKey: key, streamUsage: opts.streamUsage ?? false }, key);
    }
    return {
        async chat(params) {
            const { model, messages, stream, options, onChunk, signal } = params;
            const t0 = Date.now();
            const instructions = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n').trim();
            const input = messages.filter((m) => m.role !== 'system').map((m) => `${m.role}: ${m.content}`).join('\n\n');
            const rawModel = String(model || 'perplexity/sonar');
            const mappedModel = rawModel.includes('/') ? rawModel : `perplexity/${rawModel}`;
            const body = {
                model: mappedModel,
                input,
                tools: [{ type: 'web_search' }],
                ...(instructions && { instructions }),
                ...(options?.effort && { effort: options.effort }),
            };
            const url = await checkedUrl(`${baseUrl}/v1/agent`, opts.blockPrivateIps);
            const response = await httpFetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}`, ...(opts.headers || {}) },
                body: JSON.stringify(body),
                signal,
            });
            if (!response.ok)
                throw new Error(`${response.status} ${response.statusText}: ${await readErrorCapped(response)}`);
            const data = await response.json();
            let text = typeof data.output_text === 'string' ? data.output_text : '';
            if (!text && Array.isArray(data.output)) {
                const parts = [];
                for (let i = 0; i < data.output.length; i++) {
                    const content = data.output[i]?.content;
                    if (!Array.isArray(content))
                        continue;
                    for (let j = 0; j < content.length; j++) {
                        if (typeof content[j]?.text === 'string')
                            parts.push(content[j].text);
                    }
                }
                text = parts.join('');
            }
            if (stream && typeof onChunk === 'function' && text)
                onChunk(text, { kind: 'content' });
            const usage = _readUsage(data.usage);
            return { content: _stripThink(text), thinking: '', promptTokens: usage.prompt, responseTokens: usage.completion, latencyMs: Date.now() - t0, logprobs: null };
        },
    };
}
function buildGrokClient(opts, apiKey) {
    const key = apiKey || opts.apiKey || process.env.XAI_API_KEY || '';
    return buildOpenAICompatClient({ ...opts, baseUrl: opts.baseUrl || 'https://api.x.ai/v1', apiKey: key }, key);
}
function buildLMStudioClient(opts, apiKey) {
    const baseUrl = (opts.baseUrl || opts.host || def.lmstudio + '/v1').replace(/\/+$/, '');
    return buildOpenAICompatClient({ ...opts, baseUrl, apiKey: apiKey || opts.apiKey || 'lm-studio' }, apiKey || opts.apiKey || 'lm-studio');
}
function buildProviderClient(opts = {}, apiKey = null) {
    const provider = (opts.provider || 'ollama').toLowerCase();
    switch (provider) {
        case 'openai':
            return buildOpenAICompatClient({ ...opts, baseUrl: opts.baseUrl || opts.host || 'https://api.openai.com/v1' }, apiKey || opts.apiKey || process.env.OPENAI_API_KEY);
        case 'claude':
        case 'anthropic':
            return buildClaudeClient(opts, apiKey || opts.apiKey || process.env.ANTHROPIC_API_KEY);
        case 'gemini':
        case 'google':
            return buildGeminiClient(opts, apiKey || opts.apiKey || process.env.GEMINI_API_KEY);
        case 'gemini-web':
            return buildGeminiWebClient(opts, apiKey || opts.apiKey || process.env.GEMINI_WEB_COOKIE);
        case 'perplexity':
            return buildPerplexityClient(opts, apiKey || opts.apiKey || process.env.PERPLEXITY_API_KEY);
        case 'grok':
        case 'xai':
            return buildGrokClient(opts, apiKey || opts.apiKey || process.env.XAI_API_KEY);
        case 'lmstudio':
            return buildLMStudioClient(opts, apiKey);
        case 'openai-compat':
            return buildOpenAICompatClient(opts, apiKey || opts.apiKey);
        case 'custom':
            return buildCustomClient(opts, apiKey);
        case 'ollama':
        default:
            return buildOllamaClient(opts, apiKey);
    }
}
function _stripThink(text) {
    return String(text ?? '').replace(/<think[^>]*>[\s\S]*?<\/think>/gi, '').trim();
}
function _stripUndefined(obj) {
    for (const k of Object.keys(obj)) {
        if (obj[k] === undefined)
            delete obj[k];
    }
}
function _numOrNull(v) {
    if (v === null || v === undefined)
        return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
}
function _readUsage(usage) {
    if (!usage || typeof usage !== 'object')
        return { prompt: null, completion: null };
    return {
        prompt: _numOrNull(usage.prompt_tokens ?? usage.input_tokens ?? usage.promptTokens),
        completion: _numOrNull(usage.completion_tokens ?? usage.output_tokens ?? usage.completionTokens),
    };
}
function _normalizeLogprobs(raw) {
    const list = Array.isArray(raw) ? raw : (raw && typeof raw === 'object' && Array.isArray(raw.content) ? raw.content : null);
    if (!list || !list.length)
        return null;
    const out = [];
    for (let i = 0; i < list.length; i++) {
        const item = list[i];
        if (!item || typeof item !== 'object')
            continue;
        const token = typeof item.token === 'string' ? item.token : '';
        const logprob = Number(item.logprob);
        if (!token || !Number.isFinite(logprob))
            continue;
        const topRaw = Array.isArray(item.top_logprobs) ? item.top_logprobs : (Array.isArray(item.topLogprobs) ? item.topLogprobs : null);
        const top = topRaw
            ? topRaw.flatMap((t) => {
                if (!t || typeof t !== 'object')
                    return [];
                const tk = typeof t.token === 'string' ? t.token : '';
                const lp = Number(t.logprob);
                return tk && Number.isFinite(lp) ? [{ token: tk, logprob: lp }] : [];
            })
            : undefined;
        out.push(top && top.length ? { token, logprob, top_logprobs: top } : { token, logprob });
    }
    return out.length ? out : null;
}
function _choiceLogprobs(choice) {
    return choice?.logprobs ? _normalizeLogprobs(choice.logprobs) : null;
}
function _convertMessagesToOpenAI(messages) {
    return messages.map((m) => Array.isArray(m.images) && m.images.length > 0
        ? {
            role: m.role,
            content: [
                { type: 'text', text: m.content || '' },
                ...m.images.map((img) => ({ type: 'image_url', image_url: { url: img.startsWith('data:') ? img : `data:image/jpeg;base64,${img}` } })),
            ],
        }
        : { role: m.role, content: m.content });
}
function _convertMessagesToClaude(messages) {
    return messages.map((m) => Array.isArray(m.images) && m.images.length > 0
        ? {
            role: m.role,
            content: [
                ...m.images.map((img) => {
                    const match = /^data:([^;]+);base64,/i.exec(img);
                    const mediaType = match ? match[1].toLowerCase() : 'image/jpeg';
                    return { type: 'image', source: { type: 'base64', media_type: mediaType, data: img.replace(/^data:[^;]+;base64,/i, '') } };
                }),
                { type: 'text', text: m.content || '' },
            ],
        }
        : { role: m.role, content: m.content });
}
async function _readSSE(response, handle) {
    if (!response.body)
        return;
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    const feed = (line) => {
        const trimmed = line.trim();
        if (!trimmed || !trimmed.startsWith('data:'))
            return;
        const payload = trimmed.slice(5).trim();
        if (!payload || payload === '[DONE]')
            return;
        try {
            handle(JSON.parse(payload));
        }
        catch { }
    };
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done)
                break;
            buf += decoder.decode(value, { stream: true });
            const lines = buf.split('\n');
            buf = lines.pop() || '';
            if (buf.length > MAX_SSE_LINE_BYTES)
                throw new Error('SSE line exceeded max buffer size');
            for (let i = 0; i < lines.length; i++)
                feed(lines[i]);
        }
        buf += decoder.decode();
        const rest = buf.split('\n');
        for (let i = 0; i < rest.length; i++)
            feed(rest[i]);
    }
    catch (err) {
        try {
            await reader.cancel();
        }
        catch { }
        throw err;
    }
}
async function _readOpenAIStream(response, onChunk, startedAt, onLogprob = null) {
    let text = '';
    let thinking = '';
    let promptTokens = null;
    let responseTokens = null;
    const streamLogprobs = [];
    await _readSSE(response, (json) => {
        const usage = _readUsage(json.usage);
        if (usage.prompt != null)
            promptTokens = usage.prompt;
        if (usage.completion != null)
            responseTokens = usage.completion;
        const choice = json.choices?.[0];
        if (!choice)
            return;
        const delta = choice.delta || {};
        const th = delta.reasoning_content || delta.reasoning || '';
        if (th) {
            thinking += th;
            if (typeof onChunk === 'function')
                onChunk(th, { kind: 'thinking' });
        }
        const ct = delta.content || '';
        if (ct) {
            text += ct;
            if (typeof onChunk === 'function')
                onChunk(ct, { kind: 'content' });
        }
        const lp = _choiceLogprobs(choice);
        if (lp) {
            streamLogprobs.push(...lp);
            if (typeof onLogprob === 'function')
                onLogprob(lp);
        }
    });
    return { content: _stripThink(text), thinking: _stripThink(thinking), promptTokens, responseTokens, latencyMs: Date.now() - startedAt, logprobs: streamLogprobs.length ? streamLogprobs : null };
}
async function _readCustomStream(response, onChunk, startedAt, onLogprob = null) {
    let text = '';
    let thinking = '';
    let promptTokens = null;
    let responseTokens = null;
    const streamLogprobs = [];
    await _readSSE(response, (json) => {
        const usage = _readUsage(json.usage);
        if (usage.prompt != null)
            promptTokens = usage.prompt;
        if (usage.completion != null)
            responseTokens = usage.completion;
        const choice = json.choices?.[0];
        if (!choice)
            return;
        const delta = choice.delta || {};
        const th = delta.thinking || delta.reasoning_content || delta.reasoning || '';
        if (th) {
            thinking += th;
            if (typeof onChunk === 'function')
                onChunk(th, { kind: 'thinking' });
        }
        const ct = delta.content || '';
        if (ct) {
            text += ct;
            if (typeof onChunk === 'function')
                onChunk(ct, { kind: 'content' });
        }
        const lp = _choiceLogprobs(choice);
        if (lp) {
            streamLogprobs.push(...lp);
            if (typeof onLogprob === 'function')
                onLogprob(lp);
        }
    });
    return { content: _stripThink(text), thinking: _stripThink(thinking), promptTokens, responseTokens, latencyMs: Date.now() - startedAt, logprobs: streamLogprobs.length ? streamLogprobs : null };
}
async function _readClaudeStream(response, onChunk, startedAt) {
    let text = '';
    let thinking = '';
    let promptTokens = null;
    let responseTokens = null;
    await _readSSE(response, (json) => {
        if (json.type === 'message_start') {
            const usage = _readUsage(json.message?.usage);
            if (usage.prompt != null)
                promptTokens = usage.prompt;
            if (usage.completion != null)
                responseTokens = usage.completion;
        }
        else if (json.type === 'message_delta') {
            const usage = _readUsage(json.usage);
            if (usage.prompt != null)
                promptTokens = usage.prompt;
            if (usage.completion != null)
                responseTokens = usage.completion;
        }
        else if (json.type === 'content_block_delta') {
            const delta = json.delta;
            if (delta?.type === 'text_delta' && delta.text) {
                text += delta.text;
                onChunk(delta.text, { kind: 'content' });
            }
            else if (delta?.type === 'thinking_delta' && delta.thinking) {
                thinking += delta.thinking;
                onChunk(delta.thinking, { kind: 'thinking' });
            }
        }
    });
    return { content: _stripThink(text), thinking: _stripThink(thinking), promptTokens, responseTokens, latencyMs: Date.now() - startedAt, logprobs: null };
}
export { makeTimeoutFetch, buildProviderClient, buildCustomClient, buildOllamaClient, buildOpenAICompatClient, buildClaudeClient, buildGeminiClient, buildGeminiWebClient, buildPerplexityClient, buildGrokClient, buildLMStudioClient };
