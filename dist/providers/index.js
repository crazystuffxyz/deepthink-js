// providers/index.ts
// @ts-nocheck — large pre-existing surface, runtime-tested, full type coverage deferred.
import { Ollama } from 'ollama';
const def = {
    ollama: 'http://localhost:11434',
    lmstudio: 'http://localhost:1234'
};
// cloud-tier calls can hang forever with no timeout — wrap fetch so the abort
// timer lives until the response body is fully consumed, not just the headers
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
        for (const s of signals) {
            if (s.aborted)
                ctrl.abort();
            else
                s.addEventListener('abort', relayAbort, { once: true });
        }
        const cleanup = () => {
            clearTimeout(timer);
            for (const s of signals)
                s.removeEventListener('abort', relayAbort);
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
                    else {
                        controller.enqueue(value);
                    }
                }
                catch (err) {
                    cleanup();
                    controller.error(err);
                }
            },
            cancel(reason) {
                cleanup();
                return reader.cancel(reason).catch(() => { });
            }
        });
        const wrapped = new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
        try {
            Object.defineProperty(wrapped, 'url', { value: response.url });
            Object.defineProperty(wrapped, 'redirected', { value: response.redirected });
        }
        catch { /* metadata is best-effort */ }
        return wrapped;
    });
}
// one client per host|key — the old code rebuilt new Ollama(...) on every
// retry attempt, which drops keep-alive/agent pooling each time. apiKeys
// rotate so the cache is LRU-capped (oldest evicted on insert).
const OLLAMA_CLIENT_CACHE_MAX = 32;
const _ollamaClientCache = new Map();
// every non-ollama adapter calls raw fetch — give it the same hang-guard the
// ollama wrapper has (HTTP_TIMEOUT_MS, 5 min default)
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
function buildOllamaClient(opts, apiKey) {
    const host = (opts.host || process.env.OLLAMA_HOST || def.ollama).replace(/\/api\/?$/, '').replace(/\/+$/, '') || undefined;
    const hdrs = { ...(opts.headers || {}) };
    if (apiKey)
        hdrs.Authorization = `Bearer ${apiKey}`;
    const ck = `${host}|${apiKey || ''}|${Object.entries(hdrs).map(([k, v]) => k + '=' + v).join(',')}`;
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
            const { model, messages, stream, options, think, format, keep_alive: keep, onChunk, ollamaOutput, logprobs, top_logprobs, signal } = params;
            const t0 = Date.now();
            // ollama's API wants raw base64 in images[], not data URIs — strip the
            // prefix so vision models accept the payload
            const ollamaMessages = (messages || []).map(m => {
                if (Array.isArray(m.images) && m.images.length) {
                    return { ...m, images: m.images.map(img => String(img).replace(/^data:[^;]+;base64,/, '')) };
                }
                return m;
            });
            // callers pass logprobs top-level or inside options; ollama wants them on the request root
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
                // default keep_alive holds the model resident between the probe /
                // check / revision rounds — cloud models ignore it, so only locals.
                // both ':cloud' tags and '-cloud' suffixes name cloud models
                keep_alive: keep ?? (/[-:]cloud$/i.test(String(model)) ? undefined : '30m')
            };
            _stripUndefined(chatOpts);
            // signal calls get a throwaway client so the cached one stays signal-free
            const activeClient = signal
                ? new Ollama({ ...cfg, fetch: makeTimeoutFetch(timeoutMs, signal) })
                : ollamaClient;
            if (stream && typeof onChunk === 'function') {
                const response = await activeClient.chat({ ...chatOpts, stream: true });
                let text = '', thinking = '';
                let thinkingStarted = false, thinkingEnded = false;
                let promptTokens = null, responseTokens = null, latencyMs = null;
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
                        if (lp)
                            streamLogprobs.push(...lp);
                    }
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
                    if (th)
                        thinking += th;
                    if (ct)
                        text += ct;
                }
                if (ollamaOutput && thinkingStarted && !thinkingEnded)
                    onChunk('\n</think>\n\n', { kind: 'content' });
                return { content: _stripThink(text), thinking: _stripThink(thinking), promptTokens: promptTokens ?? null, responseTokens: responseTokens ?? null, latencyMs: latencyMs ?? (Date.now() - t0), logprobs: streamLogprobs.length ? streamLogprobs : null };
            }
            else {
                const r = await activeClient.chat({ ...chatOpts, stream: false });
                const ct = r?.message?.content || '';
                const th = r?.message?.thinking || '';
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
                return { content: _stripThink(ct), thinking: _stripThink(th), promptTokens: r?.prompt_eval_count ?? null, responseTokens: r?.eval_count ?? null, latencyMs: r?.total_duration != null ? r.total_duration / 1e6 : (Date.now() - t0), logprobs: _normalizeLogprobs(r?.logprobs) };
            }
        }
    };
    _storeOllamaClient(ck, client);
    return client;
}
function buildOpenAICompatClient(opts, apiKey) {
    const baseUrl = (opts.baseUrl || opts.host || 'https://api.openai.com/v1').replace(/\/+$/, '');
    const key = apiKey || opts.apiKey || process.env.OPENAI_API_KEY || '';
    const streamUsage = opts.streamUsage !== false;
    return {
        async chat(params) {
            const { model, messages, stream, options, max_tokens: max, onChunk, logprobs, top_logprobs, signal } = params;
            const t0 = Date.now();
            const topLp = top_logprobs ?? (typeof options?.top_logprobs === 'number' ? options.top_logprobs : undefined);
            const wantLogprobs = (logprobs ?? options?.logprobs) ?? (topLp != null ? true : undefined);
            const body = {
                model,
                messages: _convertMessagesToOpenAI(messages),
                stream: stream ?? false,
                temperature: options?.temperature,
                top_p: options?.top_p,
                ...(max != null && { max_tokens: max }),
                ...(options?.max_tokens != null && { max_tokens: options.max_tokens }),
                ...(wantLogprobs !== undefined && { logprobs: wantLogprobs }),
                ...(topLp != null && { top_logprobs: topLp })
            };
            _stripUndefined(body);
            const headers = { 'Content-Type': 'application/json', 'Authorization': `Bearer ${key}`, ...(opts.headers || {}) };
            if (stream && typeof onChunk === 'function') {
                const streamBody = { ...body, stream: true, ...(streamUsage && { stream_options: { include_usage: true } }) };
                const response = await httpFetch(`${baseUrl}/chat/completions`, { method: 'POST', headers, body: JSON.stringify(streamBody), signal });
                if (!response.ok) {
                    const txt = await response.text();
                    throw new Error(`${response.status} ${response.statusText}: ${txt}`);
                }
                return _readOpenAIStream(response, onChunk, t0);
            }
            else {
                const response = await httpFetch(`${baseUrl}/chat/completions`, { method: 'POST', headers, body: JSON.stringify({ ...body, stream: false }), signal });
                if (!response.ok) {
                    const txt = await response.text();
                    throw new Error(`${response.status} ${response.statusText}: ${txt}`);
                }
                const data = await response.json();
                const choice = data.choices?.[0];
                const message = choice?.message || {};
                const content = message.content || '';
                const thinking = message.reasoning_content || message.reasoning || '';
                const usage = _readUsage(data.usage);
                return {
                    content: _stripThink(content),
                    thinking: _stripThink(thinking),
                    promptTokens: usage.prompt,
                    responseTokens: usage.completion,
                    latencyMs: Date.now() - t0,
                    logprobs: _choiceLogprobs(choice)
                };
            }
        }
    };
}
function buildCustomClient(opts, apiKey) {
    const baseUrl = (opts.baseUrl || opts.host || 'http://localhost:8080/v1').replace(/\/+$/, '');
    const key = apiKey || opts.apiKey || 'unused';
    const streamUsage = opts.streamUsage !== false;
    return {
        async chat(params) {
            const { model, messages, stream, options, max_tokens: max, think, onChunk, logprobs, top_logprobs, signal } = params;
            const t0 = Date.now();
            const topLp = top_logprobs ?? (typeof options?.top_logprobs === 'number' ? options.top_logprobs : undefined);
            const wantLogprobs = (logprobs ?? options?.logprobs) ?? (topLp != null ? true : undefined);
            const body = {
                model,
                messages: _convertMessagesToOpenAI(messages),
                stream: stream ?? false,
                temperature: options?.temperature,
                top_p: options?.top_p,
                ...(max != null && { max_tokens: max }),
                ...(options?.max_tokens != null && { max_tokens: options.max_tokens }),
                ...(wantLogprobs !== undefined && { logprobs: wantLogprobs }),
                ...(topLp != null && { top_logprobs: topLp }),
                thinking: think ? (options?.thinkingLevel || 'low') : 'off',
                grounding: options?.grounding === true
            };
            _stripUndefined(body);
            const headers = { 'Content-Type': 'application/json', 'Authorization': `Bearer ${key}`, ...(opts.headers || {}) };
            if (stream && typeof onChunk === 'function') {
                const streamBody = { ...body, stream: true, ...(streamUsage && { stream_options: { include_usage: true } }) };
                const response = await httpFetch(`${baseUrl}/chat/completions`, { method: 'POST', headers, body: JSON.stringify(streamBody), signal });
                if (!response.ok) {
                    const txt = await response.text();
                    throw new Error(`${response.status} ${response.statusText}: ${txt}`);
                }
                return _readCustomStream(response, onChunk, t0);
            }
            else {
                const response = await httpFetch(`${baseUrl}/chat/completions`, { method: 'POST', headers, body: JSON.stringify({ ...body, stream: false }), signal });
                if (!response.ok) {
                    const txt = await response.text();
                    throw new Error(`${response.status} ${response.statusText}: ${txt}`);
                }
                const data = await response.json();
                const choice = data.choices?.[0];
                const message = choice?.message || {};
                const content = message.content || '';
                const thinking = message.thinking || message.reasoning_content || message.reasoning || '';
                const usage = _readUsage(data.usage);
                return {
                    content: _stripThink(content),
                    thinking: _stripThink(thinking),
                    promptTokens: usage.prompt,
                    responseTokens: usage.completion,
                    latencyMs: Date.now() - t0,
                    logprobs: _choiceLogprobs(choice)
                };
            }
        }
    };
}
// anthropic requires 1024 <= budget_tokens < max_tokens; string levels map to
// fixed budgets and explicit "off" spellings disable thinking entirely
function _claudeThinkBudget(think, maxTokens) {
    if (!think)
        return null;
    let desired = 8000;
    if (typeof think === 'string') {
        const level = think.trim().toLowerCase();
        if (!level || level === 'false' || level === 'off' || level === 'no' || level === 'none' || level === '0' || level === 'disabled')
            return null;
        const preset = { low: 1024, minimal: 1024, medium: 4096, med: 4096, default: 4096, high: 8192, max: 16384, highest: 16384 };
        desired = preset[level] ?? 8000;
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
            const systemMsgs = messages.filter(m => m.role === 'system');
            const conversationMsgs = messages.filter(m => m.role !== 'system');
            const systemText = systemMsgs.map(m => m.content).join('\n\n').trim();
            const rawMax = Number(max ?? options?.max_tokens ?? 8192);
            const maxTokens = Number.isFinite(rawMax) && rawMax > 0 ? Math.floor(rawMax) : 8192;
            const thinkBudget = _claudeThinkBudget(think, maxTokens);
            const body = {
                model,
                messages: _convertMessagesToClaude(conversationMsgs),
                max_tokens: maxTokens,
                stream: stream ?? false,
                // extended thinking only allows temperature 1 / top_p 0.95, so omit the sampling overrides
                ...(thinkBudget == null && { temperature: options?.temperature, top_p: options?.top_p }),
                ...(systemText && { system: systemText }),
                ...(thinkBudget != null && { thinking: { type: 'enabled', budget_tokens: thinkBudget } })
            };
            _stripUndefined(body);
            const headers = { 'Content-Type': 'application/json', 'x-api-key': key, 'anthropic-version': version, ...(opts.headers || {}) };
            if (stream && typeof onChunk === 'function') {
                const response = await httpFetch(`${baseUrl}/v1/messages`, { method: 'POST', headers, body: JSON.stringify({ ...body, stream: true }), signal });
                if (!response.ok) {
                    const txt = await response.text();
                    throw new Error(`${response.status} ${response.statusText}: ${txt}`);
                }
                return _readClaudeStream(response, onChunk, t0);
            }
            else {
                const response = await httpFetch(`${baseUrl}/v1/messages`, { method: 'POST', headers, body: JSON.stringify({ ...body, stream: false }), signal });
                if (!response.ok) {
                    const txt = await response.text();
                    throw new Error(`${response.status} ${response.statusText}: ${txt}`);
                }
                const data = await response.json();
                const textBlock = data.content?.find((b) => b.type === 'text');
                const thinkBlock = data.content?.find((b) => b.type === 'thinking');
                const usage = _readUsage(data.usage);
                return {
                    content: _stripThink(textBlock?.text || ''),
                    thinking: _stripThink(thinkBlock?.thinking || ''),
                    promptTokens: usage.prompt,
                    responseTokens: usage.completion,
                    latencyMs: Date.now() - t0,
                    logprobs: null
                };
            }
        }
    };
}
function buildGeminiClient(opts, apiKey) {
    const key = apiKey || opts.apiKey || process.env.GEMINI_API_KEY || '';
    const baseUrl = 'https://generativelanguage.googleapis.com/v1beta/openai';
    // gemini's openai-compat endpoint rejects unknown body fields, so no stream_options
    return buildOpenAICompatClient({ ...opts, baseUrl, apiKey: key, streamUsage: opts.streamUsage ?? false }, key);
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
                    throw new Error('bard-ai not found. Please install it using: npm install bard-ai');
                }
            }
            let promptText = '';
            for (const m of messages) {
                if (m.role === 'system')
                    promptText += `[SYSTEM INSTRUCTIONS]\n${m.content}\n\n`;
                else
                    promptText += `[${m.role.toUpperCase()}]\n${m.content}\n\n`;
            }
            const responseText = await geminiInstance.ask(promptText.trim());
            if (stream && typeof onChunk === 'function')
                onChunk(responseText, { kind: 'content' });
            return { content: _stripThink(responseText), thinking: '', latencyMs: Date.now() - t0, logprobs: null };
        }
    };
}
function buildPerplexityClient(opts, apiKey) {
    const key = apiKey || opts.apiKey || process.env.PERPLEXITY_API_KEY || '';
    const baseUrl = opts.baseUrl || 'https://api.perplexity.ai';
    // perplexity is strict about request fields — usage is parsed when it arrives anyway
    return buildOpenAICompatClient({ ...opts, baseUrl, apiKey: key, streamUsage: opts.streamUsage ?? false }, key);
}
function buildGrokClient(opts, apiKey) {
    const key = apiKey || opts.apiKey || process.env.XAI_API_KEY || '';
    const baseUrl = opts.baseUrl || 'https://api.x.ai/v1';
    return buildOpenAICompatClient({ ...opts, baseUrl, apiKey: key }, key);
}
function buildLMStudioClient(opts, apiKey) {
    const baseUrl = (opts.baseUrl || opts.host || def.lmstudio + '/v1').replace(/\/+$/, '');
    const key = apiKey || opts.apiKey || 'lm-studio';
    return buildOpenAICompatClient({ ...opts, baseUrl, apiKey: key }, key);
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
        completion: _numOrNull(usage.completion_tokens ?? usage.output_tokens ?? usage.completionTokens)
    };
}
function _normalizeLogprobs(raw) {
    const list = Array.isArray(raw) ? raw : (raw && typeof raw === 'object' && Array.isArray(raw.content) ? raw.content : null);
    if (!list || !list.length)
        return null;
    const out = [];
    for (const item of list) {
        if (!item || typeof item !== 'object')
            continue;
        const token = typeof item.token === 'string' ? item.token : '';
        const logprob = Number(item.logprob);
        if (!token || !Number.isFinite(logprob))
            continue;
        const topRaw = Array.isArray(item.top_logprobs) ? item.top_logprobs : (Array.isArray(item.topLogprobs) ? item.topLogprobs : null);
        const top = topRaw ? topRaw.flatMap((t) => {
            if (!t || typeof t !== 'object')
                return [];
            const tk = typeof t.token === 'string' ? t.token : '';
            const lp = Number(t.logprob);
            return tk && Number.isFinite(lp) ? [{ token: tk, logprob: lp }] : [];
        }) : undefined;
        out.push(top && top.length ? { token, logprob, top_logprobs: top } : { token, logprob });
    }
    return out.length ? out : null;
}
function _choiceLogprobs(choice) {
    const lp = choice?.logprobs;
    if (!lp)
        return null;
    return _normalizeLogprobs(lp);
}
function _convertMessagesToOpenAI(messages) {
    return messages.map(m => {
        if (Array.isArray(m.images) && m.images.length > 0) {
            return {
                role: m.role,
                content: [
                    { type: 'text', text: m.content || '' },
                    ...m.images.map(img => ({ type: 'image_url', image_url: { url: img.startsWith('data:') ? img : `data:image/jpeg;base64,${img}` } }))
                ]
            };
        }
        return { role: m.role, content: m.content };
    });
}
function _convertMessagesToClaude(messages) {
    return messages.map(m => {
        if (Array.isArray(m.images) && m.images.length > 0) {
            return {
                role: m.role,
                content: [
                    ...m.images.map(img => ({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: img.replace(/^data:[^;]+;base64,/, '') } })),
                    { type: 'text', text: m.content || '' }
                ]
            };
        }
        return { role: m.role, content: m.content };
    });
}
// shared SSE pump: keeps the decoder flush + final unterminated line, and
// cancels the body on read errors so the timeout timer can release
async function _readSSE(response, handle) {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    const feed = (line) => {
        const trimmed = line.trim();
        if (!trimmed || trimmed === 'data: [DONE]')
            return;
        if (!trimmed.startsWith('data: '))
            return;
        try {
            handle(JSON.parse(trimmed.slice(6)));
        }
        catch { /* malformed chunk */ }
    };
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done)
                break;
            buf += decoder.decode(value, { stream: true });
            const lines = buf.split('\n');
            buf = lines.pop() || '';
            for (const line of lines)
                feed(line);
        }
        buf += decoder.decode();
        for (const line of buf.split('\n'))
            feed(line);
    }
    catch (err) {
        try {
            await reader.cancel();
        }
        catch { /* already closed */ }
        throw err;
    }
}
async function _readOpenAIStream(response, onChunk, startedAt) {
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
            onChunk(th, { kind: 'thinking' });
        }
        const ct = delta.content || '';
        if (ct) {
            text += ct;
            onChunk(ct, { kind: 'content' });
        }
        const lp = _choiceLogprobs(choice);
        if (lp)
            streamLogprobs.push(...lp);
    });
    return {
        content: _stripThink(text),
        thinking: _stripThink(thinking),
        promptTokens,
        responseTokens,
        latencyMs: Date.now() - startedAt,
        logprobs: streamLogprobs.length ? streamLogprobs : null
    };
}
async function _readCustomStream(response, onChunk, startedAt) {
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
        const deltaObj = choice.delta || {};
        const th = deltaObj.thinking || deltaObj.reasoning_content || deltaObj.reasoning || '';
        if (th) {
            thinking += th;
            onChunk(th, { kind: 'thinking' });
        }
        const ct = deltaObj.content || '';
        if (ct) {
            text += ct;
            onChunk(ct, { kind: 'content' });
        }
        const lp = _choiceLogprobs(choice);
        if (lp)
            streamLogprobs.push(...lp);
    });
    return {
        content: _stripThink(text),
        thinking: _stripThink(thinking),
        promptTokens,
        responseTokens,
        latencyMs: Date.now() - startedAt,
        logprobs: streamLogprobs.length ? streamLogprobs : null
    };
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
    return {
        content: _stripThink(text),
        thinking: _stripThink(thinking),
        promptTokens,
        responseTokens,
        latencyMs: Date.now() - startedAt,
        logprobs: null
    };
}
export { makeTimeoutFetch, buildProviderClient, buildCustomClient, buildOllamaClient, buildOpenAICompatClient, buildClaudeClient, buildGeminiClient, buildGeminiWebClient, buildPerplexityClient, buildGrokClient, buildLMStudioClient };
