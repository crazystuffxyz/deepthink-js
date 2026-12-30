import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fetchPublicBuffer } from '../internet/netGuard.js';
const MIME_BY_EXT = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.bmp': 'image/bmp',
    '.svg': 'image/svg+xml',
    '.avif': 'image/avif',
};
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
function extMime(name) {
    const ext = path.extname(name).toLowerCase();
    return Object.hasOwn(MIME_BY_EXT, ext) ? MIME_BY_EXT[ext] : null;
}
function isUnsafeSvg(buf) {
    const text = buf.toString('utf8');
    return /<\s*(?:[a-z0-9_-]+:)?(?:script|foreignObject|iframe|object|embed|image|feImage|use)\b/i.test(text)
        || /\son[a-z]+\s*=/i.test(text)
        || /\b(?:xlink:)?href\s*=\s*["']?\s*(?:javascript:|https?:|file:|data:)/i.test(text)
        || /@import\b|url\(\s*["']?\s*(?:https?:|javascript:|file:|data:)/i.test(text);
}
async function fetchImageUrl(rawUrl, maxBytes, timeoutMs) {
    try {
        const res = await fetchPublicBuffer(rawUrl, { maxBytes, timeoutMs, maxRedirects: MAX_REDIRECTS });
        if (res.status < 200 || res.status >= 400)
            return { reason: `fetch failed: http ${res.status}` };
        const ctRaw = res.headers['content-type'];
        const ct = String(Array.isArray(ctRaw) ? ctRaw[0] : (ctRaw ?? '')).split(';')[0].trim().toLowerCase();
        const ext = extMime(new URL(res.url).pathname);
        if (ct) {
            if (!ct.startsWith('image/') && ct !== 'application/octet-stream')
                return { reason: `not an image (${ct})` };
        }
        else if (!ext) {
            return { reason: 'no content-type' };
        }
        const mime = ct.startsWith('image/') ? ct : (ext || 'image/jpeg');
        if (mime === 'image/svg+xml' && isUnsafeSvg(res.data))
            return { reason: 'unsafe svg rejected' };
        return { dataUri: `data:${mime};base64,${res.data.toString('base64')}` };
    }
    catch (e) {
        return { reason: `fetch failed: ${e.message}` };
    }
}
function isWithin(child, root) {
    const norm = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
    const rel = path.relative(norm(path.resolve(root)), norm(path.resolve(child)));
    return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}
function localPathAllowed(file, allowLocalFiles) {
    if (allowLocalFiles)
        return true;
    return [process.cwd(), os.tmpdir()].some((root) => {
        try {
            return isWithin(file, fs.realpathSync(root));
        }
        catch {
            return isWithin(file, root);
        }
    });
}
function readLocalImage(file, allowLocalFiles, maxBytes) {
    let real;
    try {
        real = fs.realpathSync(file);
    }
    catch {
        return { reason: 'not found' };
    }
    if (!localPathAllowed(real, allowLocalFiles))
        return { reason: 'local path outside cwd/tmp' };
    const mime = extMime(real);
    if (!mime)
        return { reason: 'not an image extension' };
    let st;
    try {
        st = fs.statSync(real);
    }
    catch {
        return { reason: 'not found' };
    }
    if (!st.isFile())
        return { reason: 'not a file' };
    if (st.size > maxBytes)
        return { reason: 'image too large' };
    const buf = fs.readFileSync(real);
    if (mime === 'image/svg+xml' && isUnsafeSvg(buf))
        return { reason: 'unsafe svg rejected' };
    return { dataUri: `data:${mime};base64,${buf.toString('base64')}` };
}
function looksBase64(s) {
    return BASE64_RE.test(s) && s.length % 4 === 0 && (s.length >= 16 || s.endsWith('='));
}
function fitsCap(encodedLen, maxBytes) {
    return encodedLen * 0.75 <= maxBytes;
}
function checkDataUri(s, maxBytes) {
    if (!/^data:image\//i.test(s))
        return 'non-image data URI';
    if (!fitsCap(s.length, maxBytes))
        return 'image too large';
    if (/^data:image\/svg\+xml/i.test(s)) {
        const comma = s.indexOf(',');
        if (comma === -1)
            return 'malformed svg data URI';
        const meta = s.slice(0, comma).toLowerCase();
        const body = s.slice(comma + 1);
        const buf = meta.includes(';base64') ? Buffer.from(body, 'base64') : Buffer.from(decodeURIComponent(body), 'utf8');
        if (isUnsafeSvg(buf))
            return 'unsafe svg rejected';
    }
    return null;
}
export async function loadImages(sources, opts = {}) {
    const maxBytes = opts.maxBytes ?? MAX_IMAGE_BYTES;
    const timeoutMs = opts.timeoutMs ?? 20000;
    const allowLocalFiles = opts.allowLocalFiles === true;
    const reject = (reason, source) => { opts.onReject?.(reason, source); };
    const out = [];
    for (let i = 0; i < sources.length; i++) {
        const src = sources[i];
        if (typeof src === 'string') {
            const s = src.trim();
            if (!s) {
                reject('empty source', src);
                continue;
            }
            if (/^data:/i.test(s)) {
                const bad = checkDataUri(s, maxBytes);
                if (bad)
                    reject(bad, src);
                else
                    out.push(s);
                continue;
            }
            if (/^https?:\/\//i.test(s)) {
                const r = await fetchImageUrl(s, maxBytes, timeoutMs);
                if ('dataUri' in r)
                    out.push(r.dataUri);
                else
                    reject(r.reason, src);
                continue;
            }
            const winAbs = /^[A-Za-z]:[\\/]/.test(s) || s.startsWith('\\\\');
            if (!winAbs && /^[a-z][a-z0-9+.-]*:/i.test(s)) {
                reject('unsupported scheme', src);
                continue;
            }
            if (fs.existsSync(s)) {
                const r = readLocalImage(s, allowLocalFiles, maxBytes);
                if ('dataUri' in r)
                    out.push(r.dataUri);
                else
                    reject(r.reason, src);
                continue;
            }
            if (looksBase64(s)) {
                if (!fitsCap(s.length, maxBytes))
                    reject('image too large', src);
                else
                    out.push(`data:image/jpeg;base64,${s}`);
            }
            else {
                reject('not a recognised image source', src);
            }
            continue;
        }
        if (!src || typeof src !== 'object')
            continue;
        if (typeof src.data === 'string' && src.data) {
            const bad = checkDataUri(src.data, maxBytes);
            if (bad)
                reject(bad, src);
            else
                out.push(src.data);
            continue;
        }
        if (typeof src.base64 === 'string' && src.base64) {
            if (!BASE64_RE.test(src.base64))
                reject('invalid base64', src);
            else if (!fitsCap(src.base64.length, maxBytes))
                reject('image too large', src);
            else
                out.push(`data:image/jpeg;base64,${src.base64}`);
            continue;
        }
        if (typeof src.path === 'string' && src.path) {
            const r = readLocalImage(src.path, allowLocalFiles, maxBytes);
            if ('dataUri' in r)
                out.push(r.dataUri);
            else
                reject(r.reason, src);
            continue;
        }
        if (typeof src.url === 'string' && src.url) {
            const r = await fetchImageUrl(src.url, maxBytes, timeoutMs);
            if ('dataUri' in r)
                out.push(r.dataUri);
            else
                reject(r.reason, src);
        }
    }
    return out;
}
export async function describeImages(callChat, images, opts = {}) {
    const visionModel = opts.visionModel || process.env.DEEPTHINK_VISION_MODEL;
    const parts = [];
    for (let i = 0; i < images.length; i++) {
        const r = await callChat([{ role: 'system', content: 'Describe this image precisely: every object, number, text, diagram, axis, label, and relationship. For charts or math problems, transcribe exact values and wording.' },
            { role: 'user', content: `Image ${i + 1} of ${images.length}.`, images: [images[i]] }], false, null, { ...opts, think: false, autoSystemPrompt: false, model: visionModel || undefined });
        parts.push(`[Image ${i + 1}]\n${(r.content || '').trim()}`);
    }
    return parts.join('\n\n');
}
export function looksVisionCapable(model) {
    const m = String(model || '').toLowerCase();
    return /vision|vl|multimodal|gemma3|llava|qwen2?-?vl|qwen3\.5|minimax-m3|gpt-4o|gpt-5|claude|gemini|pixtral/i.test(m);
}
