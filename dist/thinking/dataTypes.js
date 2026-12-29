// thinking/dataTypes.ts
export function stripThinkBlocks(t) {
    return String(t ?? '').replace(/<\s*think[^>]*>[\s\S]*?<\s*\/\s*think\s*>/gi, '').trim();
}
export function stripCodeFences(t) {
    return String(t ?? '').replace(/^```[a-z]*\n?/i, '').replace(/\n?```$/i, '').trim();
}
export function parseDataType(text, dataType) {
    const t = stripThinkBlocks(text);
    switch (String(dataType).toLowerCase()) {
        case 'integer': {
            const matches = t.match(/-?\d+/g);
            return matches ? parseInt(matches[matches.length - 1] ?? '0', 10) : 0;
        }
        case 'double': {
            const matches = t.match(/-?\d+(\.\d+)?([eE][+-]?\d+)?/g);
            return matches ? parseFloat(matches[matches.length - 1] ?? '0') : 0.0;
        }
        case 'boolean': {
            // whole-word matching only: "invalid" ends with "valid" and "10" ends
            // with "0", so suffix checks flip answers backwards
            const l = t.toLowerCase();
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
    if (firstBrace !== -1 && lastBrace !== -1 && lastBrace > firstBrace) {
        try {
            return JSON.parse(clean.substring(firstBrace, lastBrace + 1));
        }
        catch (e) {
            throw new Error(`JSON boundary extraction failed: ${e.message}`);
        }
    }
    const firstBracket = clean.indexOf('[');
    const lastBracket = clean.lastIndexOf(']');
    if (firstBracket !== -1 && lastBracket !== -1 && lastBracket > firstBracket) {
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
        o.tool_calls = m.tool_calls.map(tc => ({ ...tc }));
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
