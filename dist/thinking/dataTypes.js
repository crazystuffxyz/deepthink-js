export function stripThinkBlocks(t) {
    return String(t ?? '').replace(/<\s*think[^>]*>[\s\S]*?<\s*\/\s*think\s*>/gi, '').trim();
}
export function stripCodeFences(t) {
    return String(t ?? '').replace(/^```[a-z]*\n?/i, '').replace(/\n?```$/i, '').trim();
}
function numericText(t) {
    const noConf = t.replace(/\bCONFIDENCE\s*:\s*(?:\d+(?:\.\d+)?|\.\d+)\s*%?/gi, '').trim();
    let last = '';
    const re = /\bANSWER\s*:\s*([^\r\n]+)/gi;
    for (let m = re.exec(noConf); m; m = re.exec(noConf))
        last = m[1].trim();
    return /\d/.test(last) ? last : noConf;
}
export function parseDataType(text, dataType) {
    const t = stripThinkBlocks(text);
    switch (String(dataType).toLowerCase()) {
        case 'integer': {
            const cleaned = numericText(t).replace(/(\d),(?=\d{3}(?!\d))/g, '$1');
            const matches = cleaned.match(/-?\d+(?:\.\d+)?/g);
            if (!matches)
                return 0;
            const v = Math.trunc(parseFloat(matches[matches.length - 1] ?? '0'));
            return Object.is(v, -0) ? 0 : v;
        }
        case 'double': {
            const cleaned = numericText(t).replace(/(\d),(?=\d{3}(?!\d))/g, '$1');
            const matches = cleaned.match(/-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g);
            return matches ? parseFloat(matches[matches.length - 1] ?? '0') : 0.0;
        }
        case 'boolean': {
            // whole-word matching only: "invalid" ends with "valid" and "10" ends
            // with "0", so suffix checks flip answers backwards
            const l = t.toLowerCase();
            if (/\b(?:not|never)\b[\s-]*(?:false|incorrect|invalid|wrong|untrue)\b/.test(l))
                return true;
            if (/\b(?:not|never|no)\b[\s-]*(?:true|yes|correct|valid|right|1)\b/.test(l))
                return false;
            if (/\b(?:false|incorrect|invalid|wrong|untrue|nope)\b/.test(l))
                return false;
            if (/\b(?:true|yes|correct|valid|right|1)\b/.test(l))
                return true;
            return false;
        }
        case 'json': {
            try {
                return extractJSON(t);
            }
            catch {
                return t;
            }
        }
        default:
            return t;
    }
}
export function extractJSON(text) {
    const clean = stripThinkBlocks(text);
    const firstBrace = clean.indexOf('{');
    const lastBrace = clean.lastIndexOf('}');
    const firstBracket = clean.indexOf('[');
    const lastBracket = clean.lastIndexOf(']');
    const hasBrace = firstBrace !== -1 && lastBrace > firstBrace;
    const hasBracket = firstBracket !== -1 && lastBracket > firstBracket;
    // try array first when '[' precedes '{' so arrays of objects parse cleanly
    if (hasBracket && (!hasBrace || firstBracket < firstBrace)) {
        try {
            return JSON.parse(clean.substring(firstBracket, lastBracket + 1));
        }
        catch { /* fall through to object/plain parse */ }
    }
    if (hasBrace) {
        try {
            return JSON.parse(clean.substring(firstBrace, lastBrace + 1));
        }
        catch (e) {
            throw new Error(`JSON boundary extraction failed: ${e.message}`);
        }
    }
    if (hasBracket) {
        try {
            return JSON.parse(clean.substring(firstBracket, lastBracket + 1));
        }
        catch { /* fall through to the plain parse */ }
    }
    return JSON.parse(stripCodeFences(clean));
}
export const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
export const isChatMessage = (m) => isPlainObject(m) && typeof m.role === 'string' && typeof m.content === 'string';
export function cloneMessage(m) {
    const o = {
        role: m.role,
        content: String(m.content ?? '')
    };
    if (Array.isArray(m.images))
        o.images = [...m.images];
    if (typeof m.name === 'string')
        o.name = m.name;
    if (Array.isArray(m.tool_calls)) {
        o.tool_calls = m.tool_calls.map((tc) => ({ ...tc }));
    }
    return o;
}
export function messagesToText(input) {
    if (typeof input === 'string')
        return input;
    if (Array.isArray(input)) {
        return input
            .map((m, i) => isChatMessage(m) ? `[${m.role.toUpperCase()} ${i + 1}]\n${m.content}` : `[ITEM ${i + 1}]\n${JSON.stringify(m, null, 2)}`)
            .join('\n\n');
    }
    if (isPlainObject(input))
        return JSON.stringify(input, null, 2);
    return String(input);
}
export function normalizeInputToMessages(input) {
    if (typeof input === 'string')
        return [{ role: 'user', content: input }];
    if (Array.isArray(input)) {
        if (input.every(isChatMessage))
            return input.map(cloneMessage);
        return [{ role: 'user', content: JSON.stringify(input, null, 2) }];
    }
    if (isPlainObject(input)) {
        const msgs = input.messages;
        if (Array.isArray(msgs) && msgs.every(isChatMessage))
            return msgs.map(cloneMessage);
        if (typeof input.role === 'string') {
            return [cloneMessage(input)];
        }
        return [{ role: 'user', content: JSON.stringify(input, null, 2) }];
    }
    return [{ role: 'user', content: String(input) }];
}
export function createDefaultSystemPrompt(type, depth) {
    const parts = ['You are Deepthink, a precise and helpful assistant.'];
    parts.push(type === 'string' ? 'Respond clearly and helpfully.' : `Return only a valid ${type} and nothing else.`);
    if (depth > 0)
        parts.push('Use careful internal reasoning but keep it out of your final answer.');
    return parts.join(' ');
}
