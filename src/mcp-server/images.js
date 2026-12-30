import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fetchPublicBuffer } from '../../dist/internet/netGuard.js';

export const CACHE_DIR = path.join(process.cwd(), 'data', 'img-cache');
const B64_RE = /^[A-Za-z0-9+/=\s]+$/;
const MAX_SVG_DIM = 4096;
const MAX_FETCH_BYTES = 32 * 1024 * 1024;
const MAX_CACHE_FILES = 100;
const SVG_DROP_TAGS = new Set(['script', 'foreignobject', 'iframe', 'object', 'embed', 'style', 'image', 'feimage', 'use']);

function looksLikeBase64(s) {
  const compact = String(s).replace(/\s+/g, '');
  return compact.length >= 16 && compact.length % 4 === 0 && B64_RE.test(compact);
}

function normCase(p) {
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

function isFilePath(s) {
  if (s && s.length <= 1024) {
    try { if (fs.existsSync(s)) return true; } catch {}
  }
  if (looksLikeBase64(s)) return false;
  return /[\\/]/.test(s) || /\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(s);
}

function assertLocalAllowed(filePath, allowLocalFiles) {
  const real = fs.realpathSync(path.resolve(String(filePath)));
  if (!allowLocalFiles && process.env.DEEPTHINK_ALLOW_ANY_FS !== '1') {
    const roots = [process.cwd(), os.tmpdir()].map((r) => {
      try { return fs.realpathSync(path.resolve(r)); } catch { return path.resolve(r); }
    });
    if (!roots.some((r) => normCase(real).startsWith(normCase(r) + path.sep))) {
      throw new Error(`image-utils: path outside cwd/tmp: ${filePath}`);
    }
  }
  return real;
}

export function sniffMime(buf) {
  if (!buf || buf.length < 4) return 'application/octet-stream';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return 'image/gif';
  if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 && buf.length >= 12 && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) return 'image/webp';
  if (buf[0] === 0x42 && buf[1] === 0x4d) return 'image/bmp';
  const head = buf.slice(0, 64).toString('utf8').trim().toLowerCase();
  return head.startsWith('<svg') || head.startsWith('<?xml') ? 'image/svg+xml' : 'application/octet-stream';
}

export function extForMime(mime) {
  const map = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'image/bmp': 'bmp', 'image/svg+xml': 'svg' };
  return Object.hasOwn(map, mime) ? map[mime] : 'bin';
}

async function ensureCacheDir() {
  await fsp.mkdir(CACHE_DIR, { recursive: true, mode: 0o700 });
}

async function pruneCache() {
  try {
    const names = await fsp.readdir(CACHE_DIR);
    if (names.length <= MAX_CACHE_FILES) return;
    const stats = [];
    for (let i = 0; i < names.length; i++) {
      const fp = path.join(CACHE_DIR, names[i]);
      try { stats.push({ fp, mtime: (await fsp.stat(fp)).mtimeMs }); } catch {}
    }
    stats.sort((a, b) => a.mtime - b.mtime);
    for (let i = 0; i < stats.length - MAX_CACHE_FILES; i++) {
      await fsp.unlink(stats[i].fp).catch(() => {});
    }
  } catch {}
}

export async function fetchUrlWithRedirects(url, { timeoutMs = 30_000, maxBytes = MAX_FETCH_BYTES } = {}) {
  const res = await fetchPublicBuffer(url, { timeoutMs, maxBytes, maxRedirects: 5 });
  if (res.status >= 400) throw new Error(`http ${res.status} fetching ${url}`);
  return res.data;
}

async function readClipboardImage() {
  const pExec = promisify(execFile);
  const tmp = path.join(CACHE_DIR, `clip-${crypto.randomUUID()}.png`);
  await ensureCacheDir();
  try {
    if (process.platform === 'win32') {
      const ps = `Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing; if (-not [System.Windows.Forms.Clipboard]::ContainsImage()) { exit 2 }; $img = [System.Windows.Forms.Clipboard]::GetImage(); $img.Save('${tmp.replace(/'/g, "''")}', [System.Drawing.Imaging.ImageFormat]::Png); exit 0`;
      await pExec('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps]);
      return await fsp.readFile(tmp);
    }
    if (process.platform === 'darwin') {
      const macTmp = tmp.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      await pExec('osascript', ['-e', `set pngData to the clipboard as «class PNGf»\nset outFile to open for access POSIX file "${macTmp}" with write permission\nwrite pngData to outFile\nclose access outFile`]);
      return await fsp.readFile(tmp);
    }
    try {
      const r = await pExec('xclip', ['-selection', 'clipboard', '-t', 'image/png', '-o'], { encoding: 'buffer', maxBuffer: MAX_FETCH_BYTES, stdio: ['ignore', 'pipe', 'ignore'] });
      return Buffer.isBuffer(r.stdout) ? r.stdout : Buffer.from(r.stdout);
    } catch {
      const r = await pExec('wl-paste', ['-t', 'image/png'], { encoding: 'buffer', maxBuffer: MAX_FETCH_BYTES, stdio: ['ignore', 'pipe', 'ignore'] });
      return Buffer.isBuffer(r.stdout) ? r.stdout : Buffer.from(r.stdout);
    }
  } finally {
    await fsp.unlink(tmp).catch(() => {});
  }
}

export class ImageUtils {
  static normalize(input) {
    if (input == null) return { type: 'base64', payload: '', isBase64: true };
    if (Buffer.isBuffer(input)) return { type: 'buffer', payload: input };
    if (typeof input === 'string') {
      if (input.startsWith('data:')) {
        const m = input.match(/^data:([^;,]+)?(;base64)?,(.*)$/s);
        if (m) return { type: 'base64', payload: m[3], mime: m[1] || '', isBase64: !!m[2] };
      }
      if (/^https?:\/\//i.test(input)) return { type: 'url', payload: input };
      return isFilePath(input) ? { type: 'file', payload: input } : { type: 'base64', payload: input, isBase64: true };
    }
    if (typeof input === 'object') {
      if (input.type === 'base64' || input.base64) return { type: 'base64', payload: input.data || input.base64, mime: input.mime || '', isBase64: true };
      if (input.type === 'file' || input.path) return { type: 'file', payload: input.path };
      if (input.type === 'url' || input.url) return { type: 'url', payload: input.url };
      if (input.type === 'clipboard') return { type: 'clipboard', payload: null };
    }
    return { type: 'base64', payload: '', isBase64: true };
  }

  static async resolve(input, opts = {}) {
    const norm = ImageUtils.normalize(input);
    let buf;
    let source = norm.type;
    const hint = norm.mime || '';

    if (norm.type === 'base64') {
      if (!norm.payload) throw new Error('image-utils: empty base64 payload');
      if (norm.isBase64 === false) {
        let decoded = norm.payload;
        try { decoded = decodeURIComponent(norm.payload); } catch {}
        buf = Buffer.from(decoded, 'utf8');
      } else {
        buf = Buffer.from(norm.payload, 'base64');
      }
    } else if (norm.type === 'buffer') {
      if (!norm.payload || !norm.payload.length) throw new Error('image-utils: empty buffer payload');
      buf = norm.payload;
    } else if (norm.type === 'file') {
      try {
        const real = assertLocalAllowed(norm.payload, opts.allowLocalFiles === true);
        const st = await fsp.stat(real);
        if (!st.isFile() || st.size > MAX_FETCH_BYTES) throw new Error('image-utils: invalid or oversized file');
        buf = await fsp.readFile(real);
        source = `file:${real}`;
      } catch (e) {
        if (!looksLikeBase64(norm.payload)) throw e;
        buf = Buffer.from(norm.payload, 'base64');
        source = 'base64';
      }
    } else if (norm.type === 'url') {
      await ensureCacheDir();
      const hash = crypto.createHash('sha1').update(norm.payload).digest('hex').slice(0, 16);
      const cached = path.join(CACHE_DIR, `${hash}.bin`);
      if (fs.existsSync(cached) && !opts.force) {
        buf = await fsp.readFile(cached);
      } else {
        buf = await fetchUrlWithRedirects(norm.payload, { timeoutMs: opts.timeoutMs || 30_000 });
        await fsp.writeFile(cached, buf, { mode: 0o600 });
        await pruneCache();
      }
      source = `url:${norm.payload}`;
    } else if (norm.type === 'clipboard') {
      await ensureCacheDir();
      buf = await readClipboardImage();
      source = 'clipboard';
    } else {
      throw new Error(`image-utils: cannot resolve source "${norm.type}"`);
    }

    if (!buf || !buf.length || buf.length > MAX_FETCH_BYTES) throw new Error('image-utils: invalid buffer size');
    const mime = hint || sniffMime(buf);
    let width = 0;
    let height = 0;
    try {
      const meta = await sharp(buf).metadata();
      width = meta.width || 0;
      height = meta.height || 0;
    } catch {}
    return { base64: buf.toString('base64'), mimeType: mime, source, bytes: buf.length, width, height, raw: buf };
  }

  static async toPngBase64(input) {
    const r = await ImageUtils.resolve(input);
    if (r.mimeType === 'image/png') return r;
    const out = await sharp(r.raw).png().toBuffer();
    return { base64: out.toString('base64'), mimeType: 'image/png', source: r.source, bytes: out.length, width: r.width, height: r.height, raw: out };
  }

  static async saveToFile(input, filePath, opts = {}) {
    const target = path.resolve(String(filePath));
    const parent = assertLocalAllowed(path.dirname(target), opts.allowLocalFiles === true);
    const finalPath = path.join(parent, path.basename(target));
    const r = await ImageUtils.resolve(input, opts);
    await fsp.mkdir(parent, { recursive: true });
    await fsp.writeFile(finalPath, r.raw, { mode: 0o600 });
    return { ok: true, path: finalPath, bytes: r.bytes };
  }

  static async fetchToFile(source, dir = CACHE_DIR, opts = {}) {
    await ensureCacheDir();
    const safeDir = assertLocalAllowed(dir, opts.allowLocalFiles === true);
    const r = await ImageUtils.resolve(source, opts);
    const fp = path.join(safeDir, `${crypto.createHash('sha1').update(r.base64).digest('hex').slice(0, 16)}.${extForMime(r.mimeType)}`);
    await fsp.writeFile(fp, r.raw, { mode: 0o600 });
    return { path: fp, mime: r.mimeType, bytes: r.bytes, width: r.width, height: r.height };
  }
}

function clampDim(n, fallback) {
  const v = Number(n);
  return !Number.isFinite(v) || v <= 0 ? fallback : Math.max(1, Math.min(MAX_SVG_DIM, Math.round(v)));
}

function findTagEnd(src, start) {
  let quote = '';
  for (let i = start + 1; i < src.length; i++) {
    const c = src[i];
    if (quote) { if (c === quote) quote = ''; continue; }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (c === '>') return i;
  }
  return -1;
}

function decodeXmlEntities(s) {
  return String(s || '').replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);?/gi, (m, body) => {
    const b = body.toLowerCase();
    if (b.startsWith('#x')) return String.fromCodePoint(Math.min(0x10ffff, parseInt(b.slice(2), 16) || 32));
    if (b.startsWith('#')) return String.fromCodePoint(Math.min(0x10ffff, parseInt(b.slice(1), 10) || 32));
    const map = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
    return Object.hasOwn(map, b) ? map[b] : m;
  });
}

// quote-aware svg sanitizer dropping active tags, namespaced scripts, handlers, external refs and css url()
export function stripUnsafeSvg(svg) {
  const src = String(svg || '');
  const parts = [];
  let i = 0;
  let dropTag = '';
  let dropDepth = 0;
  while (i < src.length) {
    const lt = src.indexOf('<', i);
    if (lt === -1) { if (!dropTag) parts.push(src.slice(i)); break; }
    if (!dropTag && lt > i) parts.push(src.slice(i, lt));
    if (src.startsWith('<!--', lt)) {
      const end = src.indexOf('-->', lt + 4);
      i = end === -1 ? src.length : end + 3;
      continue;
    }
    if (src.startsWith('<!', lt)) {
      const gt = findTagEnd(src, lt);
      i = gt === -1 ? src.length : gt + 1;
      continue;
    }
    const gt = findTagEnd(src, lt);
    if (gt === -1) break;
    const tok = src.slice(lt, gt + 1);
    i = gt + 1;
    const nm = /^<\/?\s*([a-zA-Z_][\w:.-]*)/.exec(tok);
    if (!nm) continue;
    const close = tok[1] === '/';
    const rawName = nm[1].toLowerCase();
    const localName = rawName.includes(':') ? rawName.split(':').pop() : rawName;
    const selfClose = /\/>\s*$/.test(tok);
    if (dropTag) {
      if (localName === dropTag) {
        if (close) { if (--dropDepth <= 0) dropTag = ''; }
        else if (!selfClose) dropDepth++;
      }
      continue;
    }
    if (SVG_DROP_TAGS.has(localName) || (rawName.includes(':') && !rawName.startsWith('svg:'))) {
      if (!close && !selfClose) { dropTag = localName; dropDepth = 1; }
      continue;
    }
    if (close) { parts.push(`</${rawName}>`); continue; }
    const tail = tok.slice(nm[0].length, tok.length - 1).replace(/\/$/, '');
    const cleanAttrs = [];
    const rx = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
    let m;
    while ((m = rx.exec(tail)) !== null) {
      const k = m[1].toLowerCase();
      const rawVal = m[2] ?? m[3] ?? m[4] ?? '';
      const decoded = decodeXmlEntities(rawVal).replace(/[\u0000-\u0020\u007f]/g, '');
      if (k.startsWith('on')) continue;
      if ((k === 'href' || k === 'xlink:href') && !decoded.startsWith('#')) continue;
      if (k === 'style' && (/@import|url\(/i.test(decoded) || /expression\(/i.test(decoded))) continue;
      if (/url\(/i.test(decoded) && !/^url\(#[\w-]+\)$/i.test(decoded)) continue;
      const escVal = rawVal.replace(/"/g, '&quot;');
      cleanAttrs.push(`${k}="${escVal}"`);
    }
    parts.push(`<${rawName}${cleanAttrs.length ? ' ' + cleanAttrs.join(' ') : ''}${selfClose ? '/>' : '>'}`);
  }
  return parts.join('');
}

export class SvgRenderer {
  static looksLikeSvg(s) {
    if (typeof s !== 'string') return false;
    const t = s.trim().toLowerCase();
    return t.startsWith('<svg') || t.startsWith('<?xml');
  }

  static dims(svg, fallbackW = 800, fallbackH = 600) {
    if (!svg) return { width: fallbackW, height: fallbackH };
    const wb = /viewBox\s*=\s*"([^"]+)"/i.exec(svg);
    if (wb) {
      const p = wb[1].trim().split(/[\s,]+/).map(Number);
      if (p.length === 4 && Number.isFinite(p[2]) && Number.isFinite(p[3]) && p[2] > 0 && p[3] > 0) {
        return { width: clampDim(p[2], fallbackW), height: clampDim(p[3], fallbackH) };
      }
    }
    const wm = /<svg[^>]*\swidth\s*=\s*"(\d+(?:\.\d+)?)"/i.exec(svg);
    const hm = /<svg[^>]*\sheight\s*=\s*"(\d+(?:\.\d+)?)"/i.exec(svg);
    return { width: wm ? clampDim(wm[1], fallbackW) : fallbackW, height: hm ? clampDim(hm[1], fallbackH) : fallbackH };
  }

  static wrap(svg, w = 800, h = 600) {
    const cw = clampDim(w, 800);
    const ch = clampDim(h, 600);
    if (!svg) return `<svg xmlns="http://www.w3.org/2000/svg" width="${cw}" height="${ch}" viewBox="0 0 ${cw} ${ch}"></svg>`;
    const t = svg.trim();
    return t.toLowerCase().startsWith('<svg') ? t : `<svg xmlns="http://www.w3.org/2000/svg" width="${cw}" height="${ch}" viewBox="0 0 ${cw} ${ch}">${t}</svg>`;
  }

  static async toPng(svg, { width, height, density = 96, background = '#ffffff' } = {}) {
    if (!SvgRenderer.looksLikeSvg(svg)) throw new Error('svg-renderer: input is not an svg');
    const d = SvgRenderer.dims(svg, clampDim(width, 800), clampDim(height, 600));
    const safeDensity = Math.max(36, Math.min(300, Number(density) || 96));
    const wrapped = stripUnsafeSvg(SvgRenderer.wrap(svg, d.width, d.height));
    return sharp(Buffer.from(wrapped), { density: safeDensity, limitInputPixels: MAX_SVG_DIM * MAX_SVG_DIM })
      .resize({ width: clampDim(width, d.width), height: clampDim(height, d.height), fit: 'inside' })
      .flatten({ background })
      .png()
      .toBuffer();
  }

  static async toPngBase64(svg, opts = {}) {
    const buf = await SvgRenderer.toPng(svg, opts);
    return { base64: buf.toString('base64'), bytes: buf.length, mimeType: 'image/png' };
  }

  static async toFile(svg, filePath, opts = {}) {
    const target = path.resolve(String(filePath));
    const parent = assertLocalAllowed(path.dirname(target), opts.allowLocalFiles === true);
    const finalPath = path.join(parent, path.basename(target));
    const buf = await SvgRenderer.toPng(svg, opts);
    await fsp.mkdir(parent, { recursive: true });
    await fsp.writeFile(finalPath, buf, { mode: 0o600 });
    return { ok: true, path: finalPath, bytes: buf.length };
  }

  static async validate(svg) {
    try {
      const buf = await SvgRenderer.toPng(svg, { width: 64, height: 64 });
      return { ok: buf.length > 0, bytes: buf.length };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  }
}