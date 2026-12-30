// @ts-nocheck — mammoth, pdf-parse and rtf-to-html lack bundled types in package.json
import axios from './axios.js';
import { JSDOM } from 'jsdom';
import { Readability } from '@mozilla/readability';
import * as cheerio from 'cheerio';
import { marked } from 'marked';
import mammoth from 'mammoth';
import { PDFParse } from 'pdf-parse';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import { XMLParser } from 'fast-xml-parser';
import rtfToHtml from '@iarna/rtf-to-html';
import Papa from 'papaparse';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { assertPublicUrl } from './netGuard.js';
const log = (m) => { if (process.stderr?.write)
    process.stderr.write(m); };
const MAX_FETCH_BYTES = 25 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 200;
const MAX_ZIP_TEXT_BYTES = 25 * 1024 * 1024;
const MAX_SPREADSHEET_BYTES = 15 * 1024 * 1024;
const MAX_SHEET_ROWS = 5000;
const MAX_SHEET_COLS = 200;
const MAX_XML_NODES = 50_000;
const MAX_XML_DEPTH = 64;
const ALLOWED_TAGS = new Set([
    'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'br', 'hr', 'strong', 'b', 'em', 'i', 'u', 's',
    'code', 'pre', 'blockquote', 'ul', 'ol', 'li', 'table', 'thead', 'tbody', 'tfoot',
    'tr', 'th', 'td', 'caption', 'a', 'span', 'div', 'section', 'article', 'figure',
    'figcaption', 'small', 'sub', 'sup', 'mark', 'dl', 'dt', 'dd',
]);
const DROP_SUBTREE_TAGS = new Set([
    'script', 'style', 'iframe', 'object', 'embed', 'noscript', 'template', 'svg', 'math',
    'form', 'textarea', 'select', 'title', 'xmp', 'plaintext', 'option', 'button', 'link', 'meta', 'base',
]);
const VOID_TAGS = new Set(['br', 'hr', 'img', 'embed', 'link', 'meta', 'base', 'input', 'area', 'col', 'param', 'source', 'track', 'wbr']);
const ALLOWED_ATTRS = {
    a: new Set(['href', 'title']),
    th: new Set(['colspan', 'rowspan', 'scope']),
    td: new Set(['colspan', 'rowspan']),
    ol: new Set(['start']),
};
const SAFE_RASTER_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/bmp', 'image/avif']);
function escapeHtml(str) {
    return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function escapeText(str) {
    return String(str).replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
function decodeEntities(s) {
    return String(s || '').replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);?/gi, (m, body) => {
        const b = body.toLowerCase();
        if (b.startsWith('#x')) {
            const n = parseInt(b.slice(2), 16);
            return Number.isNaN(n) ? m : String.fromCodePoint(Math.min(0x10ffff, n));
        }
        if (b.startsWith('#')) {
            const n = parseInt(b.slice(1), 10);
            return Number.isNaN(n) ? m : String.fromCodePoint(Math.min(0x10ffff, n));
        }
        const named = {
            amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", colon: ':', tab: '\t',
            newline: '\n', sol: '/', bsol: '\\', lpar: '(', rpar: ')', num: '#', semi: ';', nbsp: ' ',
        };
        return Object.hasOwn(named, b) ? named[b] : m;
    });
}
function decodeXmlBasic(s) {
    return s.replace(/&(lt|gt|quot|apos|amp);/g, (_m, k) => {
        if (k === 'lt')
            return '<';
        if (k === 'gt')
            return '>';
        if (k === 'quot')
            return '"';
        if (k === 'apos')
            return "'";
        return '&';
    });
}
function safeHref(raw) {
    const decoded = decodeEntities(raw);
    const compact = decoded.replace(/[\u0000-\u0020\u007f]/g, '');
    if (/^(https?:|mailto:)/i.test(compact) || compact.startsWith('#'))
        return escapeHtml(decoded.trim());
    if (compact.startsWith('/') && !compact.startsWith('//'))
        return escapeHtml(decoded.trim());
    return null;
}
// quote-aware tag boundary scan so '>' inside attributes cannot split a tag
function findTagEnd(src, start) {
    let quote = '';
    for (let i = start + 1; i < src.length; i++) {
        const c = src[i];
        if (quote) {
            if (c === quote)
                quote = '';
            continue;
        }
        if (c === '"' || c === "'") {
            quote = c;
            continue;
        }
        if (c === '>')
            return i;
    }
    return -1;
}
export function sanitizeHtml(html) {
    const src = String(html || '');
    const parts = [];
    let i = 0;
    let dropTag = '';
    let dropDepth = 0;
    while (i < src.length) {
        const lt = src.indexOf('<', i);
        if (lt === -1) {
            if (!dropTag)
                parts.push(escapeText(src.slice(i)));
            break;
        }
        if (!dropTag && lt > i)
            parts.push(escapeText(src.slice(i, lt)));
        if (src.startsWith('<!--', lt)) {
            const end = src.indexOf('-->', lt + 4);
            i = end === -1 ? src.length : end + 3;
            continue;
        }
        if (src.startsWith('<![CDATA[', lt)) {
            const end = src.indexOf(']]>', lt + 9);
            i = end === -1 ? src.length : end + 3;
            continue;
        }
        const gt = findTagEnd(src, lt);
        if (gt === -1) {
            if (!dropTag)
                parts.push(escapeText(src.slice(lt)));
            break;
        }
        const tok = src.slice(lt, gt + 1);
        i = gt + 1;
        if (tok.startsWith('<!'))
            continue;
        const nm = /^<\/?\s*([a-zA-Z][a-zA-Z0-9-]*)/.exec(tok);
        if (!nm) {
            if (!dropTag)
                parts.push(escapeText(tok));
            continue;
        }
        const close = tok[1] === '/';
        const tag = nm[1].toLowerCase();
        const selfClose = /\/>\s*$/.test(tok) || VOID_TAGS.has(tag);
        if (dropTag) {
            if (tag === dropTag) {
                if (close) {
                    if (--dropDepth <= 0)
                        dropTag = '';
                }
                else if (!selfClose)
                    dropDepth++;
            }
            continue;
        }
        if (DROP_SUBTREE_TAGS.has(tag)) {
            if (!close && !selfClose) {
                dropTag = tag;
                dropDepth = 1;
            }
            continue;
        }
        if (!ALLOWED_TAGS.has(tag))
            continue;
        if (close) {
            parts.push(`</${tag}>`);
            continue;
        }
        if (tag === 'br' || tag === 'hr') {
            parts.push(`<${tag}>`);
            continue;
        }
        let attrs = '';
        const allowed = Object.hasOwn(ALLOWED_ATTRS, tag) ? ALLOWED_ATTRS[tag] : undefined;
        if (allowed) {
            const tail = tok.slice(nm[0].length, tok.length - 1).replace(/\/$/, '');
            const rx = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
            let m;
            while ((m = rx.exec(tail)) !== null) {
                const key = m[1].toLowerCase();
                if (!allowed.has(key))
                    continue;
                const val = m[2] ?? m[3] ?? m[4] ?? '';
                if (key === 'href') {
                    const href = safeHref(val);
                    if (href !== null)
                        attrs += ` href="${href}"`;
                    continue;
                }
                if ((key === 'colspan' || key === 'rowspan' || key === 'start') && !/^\d{1,4}$/.test(val.trim()))
                    continue;
                attrs += ` ${key}="${escapeHtml(val)}"`;
            }
        }
        parts.push(`<${tag}${attrs}>`);
    }
    return parts.join('');
}
function wrapPre(text) {
    return `<pre style="white-space:pre-wrap;word-break:break-word;">${escapeHtml(text)}</pre>`;
}
function mimeFromExtension(urlOrPath) {
    let pathname = urlOrPath;
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(urlOrPath)) {
        try {
            pathname = new URL(urlOrPath).pathname;
        }
        catch {
            pathname = urlOrPath;
        }
    }
    const ext = path.extname(pathname).toLowerCase();
    const map = {
        '.pdf': 'application/pdf', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        '.doc': 'application/msword', '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        '.xls': 'application/vnd.ms-excel', '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
        '.ppt': 'application/vnd.ms-powerpoint', '.csv': 'text/csv', '.tsv': 'text/tab-separated-values',
        '.json': 'application/json', '.xml': 'application/xml', '.md': 'text/markdown', '.markdown': 'text/markdown',
        '.txt': 'text/plain', '.rtf': 'application/rtf', '.odt': 'application/vnd.oasis.opendocument.text',
        '.ods': 'application/vnd.oasis.opendocument.spreadsheet', '.epub': 'application/epub+zip',
        '.zip': 'application/zip', '.gz': 'application/gzip', '.tar': 'application/x-tar',
        '.mp3': 'audio/mpeg', '.mp4': 'video/mp4', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
        '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif', '.svg': 'image/svg+xml',
    };
    return Object.hasOwn(map, ext) ? map[ext] : null;
}
function normaliseMime(contentType = '') {
    return contentType.split(';')[0].trim().toLowerCase();
}
function safeZipJoin(dir, href) {
    const raw = String(href || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (!raw || raw.includes('\0'))
        return null;
    const norm = path.posix.normalize(dir + raw);
    if (!norm || norm.startsWith('..') || norm.includes('/../') || norm.startsWith('/'))
        return null;
    return norm;
}
function assertZipEntryCount(zip) {
    const names = Object.keys(zip.files);
    if (names.length > MAX_ZIP_ENTRIES) {
        throw new Error(`Archive has too many entries (${names.length} > ${MAX_ZIP_ENTRIES})`);
    }
    return names;
}
async function readZipEntryBounded(entry, budget) {
    if (!entry || budget.left <= 0)
        return '';
    const declared = Number(entry._data?.uncompressedSize);
    if (Number.isFinite(declared) && declared > budget.left) {
        throw new Error(`Archive exceeds maximum decompressed text budget (${MAX_ZIP_TEXT_BYTES} bytes)`);
    }
    if (typeof entry.nodeStream === 'function') {
        return new Promise((resolve, reject) => {
            const chunks = [];
            let used = 0;
            const stream = entry.nodeStream('nodebuffer');
            stream.on('data', (c) => {
                used += c.length;
                if (used > budget.left) {
                    stream.destroy();
                    reject(new Error(`Archive exceeds maximum decompressed text budget (${MAX_ZIP_TEXT_BYTES} bytes)`));
                    return;
                }
                chunks.push(c);
            });
            stream.on('error', reject);
            stream.on('end', () => {
                budget.left -= used;
                resolve(Buffer.concat(chunks).toString('utf8'));
            });
        });
    }
    const data = await entry.async('uint8array');
    if (data.byteLength > budget.left) {
        throw new Error(`Archive exceeds maximum decompressed text budget (${MAX_ZIP_TEXT_BYTES} bytes)`);
    }
    budget.left -= data.byteLength;
    return Buffer.from(data).toString('utf8');
}
function parseSafeXml(xml) {
    if (/<!DOCTYPE\b|<!ENTITY\b/i.test(xml))
        throw new Error('XML DOCTYPE/ENTITY declarations rejected');
    const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_', processEntities: false });
    return parser.parse(xml);
}
function collectXmlStrings(root, onlyKey) {
    const texts = [];
    const stack = [{ val: root, depth: 0, inTarget: !onlyKey }];
    let n = 0;
    while (stack.length && n < MAX_XML_NODES) {
        const { val, depth, inTarget } = stack.pop();
        n++;
        if (depth > MAX_XML_DEPTH || val === null || val === undefined)
            continue;
        if (typeof val === 'string') {
            if (inTarget && val)
                texts.push(decodeXmlBasic(val));
            continue;
        }
        if (Array.isArray(val)) {
            for (let i = val.length - 1; i >= 0; i--)
                stack.push({ val: val[i], depth: depth + 1, inTarget });
            continue;
        }
        if (typeof val === 'object') {
            const entries = Object.entries(val);
            for (let i = entries.length - 1; i >= 0; i--) {
                const [k, v] = entries[i];
                stack.push({ val: v, depth: depth + 1, inTarget: onlyKey ? k === onlyKey : true });
            }
        }
    }
    return texts;
}
async function extractPdf(buffer) {
    const parser = new PDFParse({ data: buffer });
    try {
        if (typeof parser.load === 'function')
            await parser.load();
        const data = await parser.getText();
        let info = {};
        try {
            info = await parser.getInfo();
        }
        catch { }
        const title = info?.info?.Title || info?.Title || '';
        const pages = escapeHtml(data.text)
            .split(/\f/)
            .map((page, i) => `<section><h2>Page ${i + 1}</h2><p>${page.replace(/\n{2,}/g, '</p><p>').replace(/\n/g, '<br>')}</p></section>`)
            .join('\n');
        return `<article><h1>PDF Document${title ? ': ' + escapeHtml(title) : ''}</h1><p><em>${data.total} page(s) · ${data.text.length} chars extracted</em></p>${pages}</article>`;
    }
    finally {
        await parser.destroy?.().catch(() => { });
    }
}
async function extractDocx(buffer) {
    const result = await mammoth.convertToHtml({ buffer });
    if (result.messages.length)
        log(`[extractDocx] warnings: ${JSON.stringify(result.messages)}\n`);
    return `<article>${sanitizeHtml(result.value)}</article>`;
}
function cellText(v) {
    if (v === null || v === undefined)
        return '';
    if (typeof v === 'object') {
        const o = v;
        if ('result' in o && o.result !== undefined)
            return String(o.result);
        if (Array.isArray(o.richText))
            return o.richText.map((r) => String(r?.text ?? '')).join('');
        if ('text' in o && o.text !== undefined)
            return String(o.text);
    }
    return String(v);
}
async function extractXlsx(buffer) {
    if (buffer.byteLength > MAX_SPREADSHEET_BYTES)
        throw new Error(`Spreadsheet exceeds size limit (${MAX_SPREADSHEET_BYTES} bytes)`);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buffer);
    const parts = [];
    wb.eachSheet((ws) => {
        const rows = [];
        ws.eachRow({ includeEmpty: false }, (row, rowNo) => {
            if (rowNo > MAX_SHEET_ROWS)
                return;
            const cells = [];
            const count = Math.min(row.cellCount, MAX_SHEET_COLS);
            for (let i = 1; i <= count; i++)
                cells.push(`<td>${escapeHtml(cellText(row.getCell(i).value))}</td>`);
            rows.push(`<tr>${cells.join('')}</tr>`);
        });
        parts.push(`<section><h2>Sheet: ${escapeHtml(ws.name)}</h2><table border="1" cellpadding="4" cellspacing="0"><tbody>${rows.join('\n')}</tbody></table></section>`);
    });
    return `<article>${parts.join('\n')}</article>`;
}
function extractLegacySpreadsheet() {
    return '<article><p>Legacy .xls and .ods parsing is disabled because xlsx@0.18.5 was removed for unpatched npm advisories. Convert to .xlsx or .csv and retry.</p></article>';
}
function extractCsv(text, delimiter = ',') {
    const result = Papa.parse(text.trim(), { header: true, delimiter, skipEmptyLines: true });
    if (!result.data.length)
        return '<p>No data found in CSV.</p>';
    const headers = result.meta.fields || Object.keys(result.data[0]);
    const head = headers.map((h) => `<th>${escapeHtml(h)}</th>`).join('');
    const body = result.data.slice(0, MAX_SHEET_ROWS).map((row) => `<tr>${headers.map((h) => `<td>${escapeHtml(row[h] ?? '')}</td>`).join('')}</tr>`).join('\n');
    return `<article><table border="1" cellpadding="4" cellspacing="0"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></article>`;
}
async function extractPptx(buffer) {
    const zip = await JSZip.loadAsync(buffer);
    const names = assertZipEntryCount(zip);
    const budget = { left: MAX_ZIP_TEXT_BYTES };
    const slideFiles = names
        .filter((f) => /^ppt\/slides\/slide\d+\.xml$/.test(f))
        .sort((a, b) => parseInt(a.match(/(\d+)\.xml$/)?.[1] || '0', 10) - parseInt(b.match(/(\d+)\.xml$/)?.[1] || '0', 10));
    const slides = [];
    for (let i = 0; i < slideFiles.length; i++) {
        const xml = await readZipEntryBounded(zip.files[slideFiles[i]], budget);
        const parsed = parseSafeXml(xml);
        const content = collectXmlStrings(parsed, 'a:t').filter(Boolean).join(' ');
        slides.push(`<section><h2>Slide ${i + 1}</h2><p>${escapeHtml(content)}</p></section>`);
    }
    return `<article>${slides.join('\n')}</article>`;
}
async function extractOdt(buffer) {
    const zip = await JSZip.loadAsync(buffer);
    assertZipEntryCount(zip);
    const contentFile = zip.files['content.xml'];
    if (!contentFile)
        return '<p>No content.xml found in ODT file.</p>';
    const xml = await readZipEntryBounded(contentFile, { left: MAX_ZIP_TEXT_BYTES });
    const parsed = parseSafeXml(xml);
    const paragraphs = collectXmlStrings(parsed).filter(Boolean).map((t) => `<p>${escapeHtml(t)}</p>`).join('\n');
    return `<article>${paragraphs}</article>`;
}
async function extractEpub(buffer) {
    const zip = await JSZip.loadAsync(buffer);
    assertZipEntryCount(zip);
    const budget = { left: MAX_ZIP_TEXT_BYTES };
    const containerEntry = zip.files['META-INF/container.xml'];
    if (!containerEntry)
        return '<p>Invalid EPUB: missing META-INF/container.xml.</p>';
    const container = parseSafeXml(await readZipEntryBounded(containerEntry, budget));
    const rootfiles = container?.container?.rootfiles?.rootfile;
    const firstRoot = Array.isArray(rootfiles) ? rootfiles[0] : rootfiles;
    const opfPath = firstRoot?.['@_full-path'];
    if (typeof opfPath !== 'string' || !opfPath)
        return '<p>Could not locate OPF manifest in EPUB.</p>';
    const safeOpf = safeZipJoin('', opfPath);
    if (!safeOpf || !zip.files[safeOpf])
        return '<p>OPF manifest file not found.</p>';
    const opfDir = safeOpf.includes('/') ? safeOpf.slice(0, safeOpf.lastIndexOf('/') + 1) : '';
    const opf = parseSafeXml(await readZipEntryBounded(zip.files[safeOpf], budget));
    const manifest = opf?.package?.manifest?.item || [];
    const items = Array.isArray(manifest) ? manifest : [manifest];
    const spine = opf?.package?.spine?.itemref || [];
    const spineRefs = Array.isArray(spine) ? spine : [spine];
    const idToHref = new Map();
    for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (item && typeof item['@_id'] === 'string' && typeof item['@_href'] === 'string')
            idToHref.set(item['@_id'], item['@_href']);
    }
    const chapters = [];
    for (let i = 0; i < spineRefs.length; i++) {
        const href = idToHref.get(spineRefs[i]?.['@_idref']);
        if (!href)
            continue;
        const fullPath = safeZipJoin(opfDir, href);
        if (!fullPath || !zip.files[fullPath])
            continue;
        const html = await readZipEntryBounded(zip.files[fullPath], budget);
        const bodyMatch = /<body[^>]*>([\s\S]*?)<\/body>/i.exec(html);
        chapters.push(sanitizeHtml(bodyMatch ? bodyMatch[1] : html));
    }
    return `<article>${chapters.join('\n<hr>\n')}</article>`;
}
async function extractRtf(buffer) {
    return new Promise((resolve, reject) => {
        rtfToHtml.fromString(buffer.toString('utf8'), (err, html) => {
            if (err)
                reject(err);
            else
                resolve(`<article>${sanitizeHtml(html)}</article>`);
        });
    });
}
function extractJson(text) {
    try {
        return `<article><pre style="white-space:pre-wrap;">${escapeHtml(JSON.stringify(JSON.parse(text), null, 2))}</pre></article>`;
    }
    catch {
        return `<article>${wrapPre(text)}</article>`;
    }
}
function extractXml(text) {
    return `<article><h2>XML Document</h2>${wrapPre(text)}</article>`;
}
function extractMarkdown(text) {
    return `<article>${sanitizeHtml(marked.parse(text))}</article>`;
}
function extractPlainText(text) {
    const paragraphs = text.split(/\n{2,}/).map((block) => `<p>${escapeHtml(block).replace(/\n/g, '<br>')}</p>`).join('\n');
    return `<article>${paragraphs}</article>`;
}
function extractImage(buffer, mimeType, source) {
    const safeMime = SAFE_RASTER_MIMES.has(mimeType.toLowerCase()) ? mimeType.toLowerCase() : '';
    if (!safeMime)
        return extractUnknown(mimeType, source, buffer.byteLength);
    return `<article><p><em>Image fetched from: ${escapeHtml(source)}</em></p><img src="data:${safeMime};base64,${buffer.toString('base64')}" alt="Fetched image" style="max-width:100%;"></article>`;
}
function extractSvg(text) {
    return `<article><h2>SVG Document</h2>${wrapPre(text)}</article>`;
}
function extractUnknown(mimeType, source, byteLength) {
    return `<article><p><strong>Unsupported or binary content</strong></p><ul><li>Source: ${escapeHtml(source)}</li><li>MIME type: ${escapeHtml(mimeType)}</li><li>Size: ${byteLength.toLocaleString()} bytes</li></ul><p>This content type cannot be rendered as text or HTML.</p></article>`;
}
function extractHtml(html, url) {
    const $ = cheerio.load(html);
    $('script, style, link, iframe, aside, form, noscript, [aria-hidden="true"], .ads, .advertisement, embed, video, canvas').remove();
    $('img').each((_, img) => {
        const alt = escapeHtml($(img).attr('alt')?.trim() || 'No description');
        const src = escapeHtml($(img).attr('src')?.trim() || '');
        $(img).replaceWith(`<p>Image<br>Description: ${alt}<br>Link: ${src}</p>`);
    });
    const dom = new JSDOM($.html(), { url });
    const article = new Readability(dom.window.document).parse();
    if (article?.content)
        return sanitizeHtml(article.content);
    log(`[extractHtml] Readability found no main content on ${url}\n`);
    return `Error: Could not extract readable content from ${url}.`;
}
async function extractByMime(buffer, mime, source, allowZipList) {
    if (mime.includes('html'))
        return extractHtml(buffer.toString('utf8'), source);
    if (mime === 'application/pdf')
        return await extractPdf(buffer);
    if (mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' || mime === 'application/docx')
        return await extractDocx(buffer);
    if (mime === 'application/msword') {
        try {
            return await extractDocx(buffer);
        }
        catch {
            return '<article><p>Legacy .doc format could not be parsed. Convert to .docx and retry.</p></article>';
        }
    }
    if (mime === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' || mime === 'application/vnd.openxmlformats-officedocument.spreadsheetml.template') {
        return await extractXlsx(buffer);
    }
    if (mime === 'application/vnd.ms-excel' || mime === 'application/vnd.oasis.opendocument.spreadsheet') {
        return extractLegacySpreadsheet();
    }
    if (mime === 'application/vnd.openxmlformats-officedocument.presentationml.presentation' || mime === 'application/vnd.ms-powerpoint')
        return await extractPptx(buffer);
    if (mime === 'application/vnd.oasis.opendocument.text')
        return await extractOdt(buffer);
    if (mime === 'application/epub+zip')
        return await extractEpub(buffer);
    if (mime === 'application/rtf' || mime === 'text/rtf')
        return await extractRtf(buffer);
    if (mime === 'text/csv' || mime === 'application/csv')
        return extractCsv(buffer.toString('utf8'), ',');
    if (mime === 'text/tab-separated-values')
        return extractCsv(buffer.toString('utf8'), '\t');
    if (mime === 'application/json' || mime === 'text/json')
        return extractJson(buffer.toString('utf8'));
    if (mime === 'application/xml' || mime === 'text/xml' || mime === 'application/rss+xml' || mime === 'application/atom+xml' || mime === 'application/soap+xml')
        return extractXml(buffer.toString('utf8'));
    if (mime === 'image/svg+xml')
        return extractSvg(buffer.toString('utf8'));
    if (mime === 'text/markdown' || mime === 'text/x-markdown')
        return extractMarkdown(buffer.toString('utf8'));
    if (mime.startsWith('text/'))
        return extractPlainText(buffer.toString('utf8'));
    if (mime.startsWith('image/'))
        return extractImage(buffer, mime, source);
    if (allowZipList && (mime === 'application/zip' || mime === 'application/x-zip-compressed')) {
        const zip = await JSZip.loadAsync(buffer);
        const list = assertZipEntryCount(zip).map((f) => `<li>${escapeHtml(f)}</li>`).join('\n');
        return `<article><h2>ZIP Archive Contents</h2><ul>${list}</ul></article>`;
    }
    return extractUnknown(mime, source, buffer.byteLength);
}
function isWithin(child, root) {
    const norm = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
    const rel = path.relative(norm(root), norm(child));
    return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}
export async function extractLocalFile(filePath, opts = {}) {
    const maxBytes = opts.maxBytes ?? MAX_FETCH_BYTES;
    const real = fsSync.realpathSync(path.resolve(String(filePath)));
    if (!opts.allowAnyLocal) {
        const roots = (opts.allowedRoots?.length ? opts.allowedRoots : [process.cwd(), os.tmpdir()]).map((r) => {
            try {
                return fsSync.realpathSync(path.resolve(r));
            }
            catch {
                return path.resolve(r);
            }
        });
        if (!roots.some((r) => isWithin(real, r))) {
            throw new Error(`local file outside allowed roots: ${filePath}`);
        }
    }
    const st = fsSync.statSync(real);
    if (!st.isFile())
        throw new Error(`not a regular file: ${filePath}`);
    if (st.size > maxBytes)
        throw new Error(`file exceeds size limit (${maxBytes} bytes)`);
    const buffer = await fs.readFile(real);
    const mime = mimeFromExtension(real) || 'application/octet-stream';
    return extractByMime(buffer, mime, real, false);
}
export async function extractArticleText(url) {
    try {
        await assertPublicUrl(url);
        log(`[extractArticleText] Fetching URL: ${url}\n`);
        const response = await axios.get(url, {
            responseType: 'arraybuffer',
            blockPrivateIps: true,
            maxRedirects: 5,
            maxContentLength: MAX_FETCH_BYTES,
            maxBodyLength: MAX_FETCH_BYTES,
            headers: {
                accept: '*/*',
                'accept-language': 'en-US,en;q=0.9',
                dnt: '1',
                'sec-fetch-dest': 'document',
                'sec-fetch-mode': 'navigate',
                'sec-fetch-site': 'none',
                'sec-fetch-user': '?1',
                'upgrade-insecure-requests': '1',
                'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36',
            },
            timeout: 15000,
        });
        const buffer = Buffer.from(response.data);
        if (buffer.byteLength > MAX_FETCH_BYTES) {
            return `Error: Response from ${url} exceeded ${MAX_FETCH_BYTES} bytes.`;
        }
        const rawMime = normaliseMime(response.headers['content-type'] || '');
        const mime = rawMime === 'application/octet-stream' || rawMime === 'binary/octet-stream' || !rawMime
            ? (mimeFromExtension(url) || rawMime)
            : rawMime;
        log(`[extractArticleText] Detected MIME type: ${mime}\n`);
        if (mime.startsWith('audio/') || mime.startsWith('video/'))
            return extractUnknown(mime, url, buffer.byteLength);
        return await extractByMime(buffer, mime, url, true);
    }
    catch (error) {
        let msg = `Error processing URL ${url}: `;
        if (axios.isAxiosError(error)) {
            const status = error.response?.status;
            if (status === 404)
                return `Error: Content not found (404) at ${url}.`;
            if (status === 403)
                return `Error: Access forbidden (403) at ${url}.`;
            msg += `Status ${status || 'N/A'} - ${error.message}`;
            if (error.code === 'ECONNABORTED')
                msg += ' (Timeout)';
        }
        else {
            msg += error.message || 'Unknown error';
        }
        log(`[extractArticleText] ${msg}\n`);
        return `Error: ${msg}`;
    }
}
