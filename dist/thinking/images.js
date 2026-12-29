// thinking/images.ts
// turns paths / URLs / base64 into data URIs and describes images with a
// vision model. loadImages: data:image and bare base64 pass; http(s) URLs must
// be public hosts, image content, size-capped; string paths only in cwd or tmp.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import dns from 'node:dns/promises';
import axios from '../internet/axios.js';
const MIME_BY_EXT = {
    '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
    '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp',
    '.svg': 'image/svg+xml', '.avif': 'image/avif',
};
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
function extMime(name) {
    return MIME_BY_EXT[path.extname(name).toLowerCase()] || null;
}
function ipv6Hextets(a) {
    const parts = a.split('::');
    if (parts.length > 2)
        return null;
    const left = parts[0] ? parts[0].split(':') : [];
    const right = parts.length === 2 && parts[1] ? parts[1].split(':') : [];
    const fill = parts.length === 2 ? 8 - left.length - right.length : 0;
    const all = [...left, ...Array(Math.max(0, fill)).fill('0'), ...right];
    if (all.length !== 8)
        return null;
    const nums = all.map((h) => parseInt(h, 16));
    if (nums.some((n) => !Number.isFinite(n) || n < 0 || n > 0xffff))
        return null;
    return nums;
}
function isPrivateIpv4(ip) {
    const p = ip.split('.').map(Number);
    if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255))
        return true;
    const [a, b] = p;
    if (a === 0 || a === 10 || a === 127 || a >= 224)
        return true;
    if (a === 169 && b === 254)
        return true;
    if (a === 172 && b >= 16 && b <= 31)
        return true;
    if (a === 192 && b === 168)
        return true;
    if (a === 100 && b >= 64 && b <= 127)
        return true; // CGNAT
    if (a === 198 && (b === 18 || b === 19))
        return true;
    if (a === 192 && (b === 0 || b === 2))
        return true;
    if (a === 198 && b === 51)
        return true;
    if (a === 203 && b === 0)
        return true;
    return false;
}
function isPrivateIp(addr) {
    let a = addr.trim().toLowerCase();
    if (a.startsWith('[') && a.endsWith(']'))
        a = a.slice(1, -1);
    const kind = net.isIP(a);
    if (kind === 4)
        return isPrivateIpv4(a);
    if (kind === 6) {
        const h = ipv6Hextets(a);
        if (!h)
            return true;
        if (h.every((x) => x === 0))
            return true; // ::
        if (h.slice(0, 7).every((x) => x === 0) && h[7] === 1)
            return true; // ::1
        if (h.slice(0, 5).every((x) => x === 0) && h[5] === 0xffff) {
            // IPv4-mapped ::ffff:a.b.c.d
            return isPrivateIpv4(`${h[6] >> 8}.${h[6] & 255}.${h[7] >> 8}.${h[7] & 255}`);
        }
        if ((h[0] & 0xfe00) === 0xfc00)
            return true; // ULA fc00::/7
        if ((h[0] & 0xffc0) === 0xfe80)
            return true; // link-local
        if ((h[0] & 0xff00) === 0xff00)
            return true; // multicast
        if (h[0] === 0x2001 && h[1] === 0x0db8)
            return true; // documentation
        return false;
    }
    return true;
}
async function urlRejectReason(u) {
    if (u.protocol !== 'http:' && u.protocol !== 'https:')
        return `blocked scheme ${u.protocol}`;
    const host = u.hostname.replace(/^\[|\]$/g, '');
    if (!host)
        return 'missing host';
    let addrs;
    if (net.isIP(host)) {
        addrs = [host];
    }
    else {
        try {
            const res = await dns.lookup(host, { all: true, verbatim: true });
            addrs = res.map((r) => r.address);
        }
        catch {
            return `cannot resolve ${host}`;
        }
    }
    if (!addrs.length)
        return `cannot resolve ${host}`;
    for (const a of addrs) {
        if (isPrivateIp(a))
            return `blocked address ${a}`;
    }
    return null;
}
async function fetchImageUrl(rawUrl, maxBytes, timeoutMs) {
    let current = rawUrl;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        let u;
        try {
            u = new URL(current);
        }
        catch {
            return { reason: 'invalid url' };
        }
        const bad = await urlRejectReason(u);
        if (bad)
            return { reason: bad };
        let r;
        try {
            r = await axios.get(u.toString(), {
                responseType: 'arraybuffer',
                timeout: timeoutMs,
                maxRedirects: 0,
                maxContentLength: maxBytes,
                maxBodyLength: maxBytes,
                validateStatus: (s) => s >= 200 && s < 400,
            });
        }
        catch (e) {
            return { reason: `fetch failed: ${e.message}` };
        }
        if (r.status >= 300 && r.status < 400) {
            const loc = r.headers?.location ?? r.headers?.Location;
            if (typeof loc !== 'string' || !loc)
                return { reason: 'redirect without location' };
            try {
                current = new URL(loc, u).toString();
            }
            catch {
                return { reason: 'bad redirect target' };
            }
            continue;
        }
        const ct = String(r.headers?.['content-type'] ?? r.headers?.['Content-Type'] ?? '').split(';')[0].trim().toLowerCase();
        const declared = Number(r.headers?.['content-length'] ?? r.headers?.['Content-Length']);
        if (Number.isFinite(declared) && declared > maxBytes)
            return { reason: 'image too large' };
        const buf = Buffer.isBuffer(r.data) ? r.data : Buffer.from(r.data);
        if (buf.length > maxBytes)
            return { reason: 'image too large' };
        const ext = extMime(u.pathname);
        if (ct) {
            if (!ct.startsWith('image/') && ct !== 'application/octet-stream')
                return { reason: `not an image (${ct})` };
        }
        else if (!ext) {
            return { reason: 'no content-type' };
        }
        if (!ct.startsWith('image/') && !ext)
            return { reason: `not an image (${ct || 'no content-type'})` };
        const mime = ct.startsWith('image/') ? ct : (ext || 'image/jpeg');
        return { dataUri: `data:${mime};base64,${buf.toString('base64')}` };
    }
    return { reason: 'too many redirects' };
}
function isWithin(child, root) {
    const rel = path.relative(path.resolve(root), path.resolve(child));
    return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}
function localPathAllowed(file, allowLocalFiles) {
    if (allowLocalFiles)
        return true;
    return [process.cwd(), os.tmpdir()].some((root) => isWithin(file, root));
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
    return { dataUri: `data:${mime};base64,${buf.toString('base64')}` };
}
// bare base64 without a filename look: padded or long enough to be real bytes
function looksBase64(s) {
    return BASE64_RE.test(s) && s.length % 4 === 0 && (s.length >= 16 || s.endsWith('='));
}
function fitsCap(encodedLen, maxBytes) {
    return encodedLen * 0.75 <= maxBytes;
}
// normalize any image source to a base64 data URI
export async function loadImages(sources, opts = {}) {
    const maxBytes = opts.maxBytes ?? MAX_IMAGE_BYTES;
    const timeoutMs = opts.timeoutMs ?? 20000;
    const allowLocalFiles = opts.allowLocalFiles === true;
    const reject = (reason, source) => { opts.onReject?.(reason, source); };
    const out = [];
    for (const src of sources) {
        if (typeof src === 'string') {
            const s = src.trim();
            if (!s) {
                reject('empty source', src);
                continue;
            }
            if (/^data:/i.test(s)) {
                if (!/^data:image\//i.test(s))
                    reject('non-image data URI', src);
                else if (!fitsCap(s.length, maxBytes))
                    reject('image too large', src);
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
            if (!/^data:image\//i.test(src.data))
                reject('non-image data URI', src);
            else if (!fitsCap(src.data.length, maxBytes))
                reject('image too large', src);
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
            // explicit object form is opt-in, so skip the cwd/tmp confinement
            const r = readLocalImage(src.path, true, maxBytes);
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
            continue;
        }
    }
    return out;
}
// describe images with a vision model so a text-only model can reason about
// them. returns a single text block with one description per image.
export async function describeImages(callChat, images, opts = {}) {
    const visionModel = opts.visionModel || process.env.DEEPTHINK_VISION_MODEL;
    const parts = [];
    for (let i = 0; i < images.length; i++) {
        const r = await callChat([{ role: 'system', content: 'You are a precise image describer. Describe this image in exhaustive detail: every object, number, text, diagram, chart axis, label, and relationship. If it is a chart or graph, transcribe the exact values. If it is a math problem, transcribe the problem exactly. Do not interpret — transcribe.' },
            { role: 'user', content: `Image ${i + 1} of ${images.length}.`, images: [images[i]] }], false, null, { ...opts, think: false, autoSystemPrompt: false, model: visionModel || undefined });
        parts.push(`[Image ${i + 1}]\n${(r.content || '').trim()}`);
    }
    return parts.join('\n\n');
}
// a hint only: the real test is whether the provider accepts the image.
// gemma4 is not listed because an unknown model defaults to "describe".
export function looksVisionCapable(model) {
    const m = String(model || '').toLowerCase();
    return /vision|vl|multimodal|gemma3|llava|qwen2?-?vl|qwen3\.5|minimax-m3|gpt-4o|gpt-5|claude|gemini|pixtral/i.test(m);
}
