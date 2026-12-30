import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import mammoth from 'mammoth';
import ExcelJS from 'exceljs';
import Papa from 'papaparse';
import * as cheerio from 'cheerio';
import { marked } from 'marked';
import TurndownService from 'turndown';
import { sanitizeHtml } from '../../dist/internet/extractFromUrl.js';

const MAX_DOC_BYTES = 25 * 1024 * 1024;
const MAX_SHEET_ROWS = 5000;

let PDFParse = null;
try {
  const mod = await import('pdf-parse');
  PDFParse = typeof mod.PDFParse === 'function' ? mod.PDFParse : null;
} catch {
  PDFParse = null;
}

const td = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced' });

function normCase(p) {
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

function assertAllowedFile(filePath) {
  const raw = String(filePath || '');
  if (!raw || raw.includes('\0')) throw new Error('invalid path');
  const real = fs.realpathSync(path.resolve(raw));
  if (process.env.DEEPTHINK_ALLOW_ANY_FS !== '1') {
    const roots = (process.env.DEEPTHINK_FS_ROOTS ? process.env.DEEPTHINK_FS_ROOTS.split(path.delimiter).filter(Boolean) : [process.cwd(), os.tmpdir()])
      .map((r) => { try { return fs.realpathSync(path.resolve(r)); } catch { return path.resolve(r); } });
    if (!roots.some((r) => normCase(real).startsWith(normCase(r) + path.sep))) {
      throw new Error(`file outside allowed roots: ${raw}`);
    }
  }
  const st = fs.statSync(real);
  if (!st.isFile()) throw new Error(`not a file: ${raw}`);
  if (st.size > MAX_DOC_BYTES) throw new Error(`file exceeds ${MAX_DOC_BYTES} bytes`);
  return real;
}

function cellValue(v) {
  if (v === null || v === undefined) return '';
  if (typeof v === 'object') {
    if ('result' in v && v.result !== undefined) return v.result;
    if (Array.isArray(v.richText)) return v.richText.map((r) => String(r?.text ?? '')).join('');
    if ('text' in v && v.text !== undefined) return v.text;
  }
  return v;
}

async function readPdf(filePath) {
  if (!PDFParse) return { ok: false, error: 'pdf-parse not installed' };
  let parser = null;
  try {
    parser = new PDFParse({ data: fs.readFileSync(filePath) });
    const text = await parser.getText();
    let pages = text.total ?? (text.pages ? text.pages.length : 0);
    let info = {};
    try {
      const meta = await parser.getInfo();
      info = meta.info || {};
      pages = meta.total ?? pages;
    } catch {}
    return { ok: true, type: 'pdf', text: text.text || '', pages: text.pages || [], metadata: { pages, info } };
  } catch (e) {
    return { ok: false, error: e.message };
  } finally {
    if (parser) { try { await parser.destroy(); } catch {} }
  }
}

async function readDocx(filePath) {
  try {
    const { value, messages } = await mammoth.extractRawText({ path: filePath });
    return { ok: true, type: 'docx', text: value, warnings: messages || [] };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

async function readXlsx(filePath) {
  try {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(filePath);
    const sheets = {};
    const sheetNames = [];
    wb.eachSheet((ws) => {
      sheetNames.push(ws.name);
      const rows = [];
      ws.eachRow({ includeEmpty: false }, (row, rowNo) => {
        if (rowNo > MAX_SHEET_ROWS) return;
        const vals = [];
        for (let i = 1; i <= row.cellCount; i++) vals.push(cellValue(row.getCell(i).value));
        rows.push(vals);
      });
      sheets[ws.name] = rows;
    });
    const flat = sheetNames.length
      ? sheets[sheetNames[0]].slice(0, 100).map((r) => r.map((x) => JSON.stringify(String(x ?? ''))).join(',')).join('\n').slice(0, 20000)
      : '';
    return { ok: true, type: 'xlsx', sheets, sheetNames, flat, path: filePath };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

async function readXlsLegacy() {
  return { ok: false, error: 'legacy .xls support disabled after removing xlsx@0.18.5; convert to .xlsx or .csv' };
}

async function readCsv(filePath) {
  try {
    const parsed = Papa.parse(fs.readFileSync(filePath, 'utf8'), { header: true, skipEmptyLines: true });
    return { ok: true, type: 'csv', rows: parsed.data, fields: parsed.meta.fields || [], errors: parsed.errors || [], rowCount: parsed.data.length };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

async function readHtml(filePath) {
  try {
    const clean = sanitizeHtml(fs.readFileSync(filePath, 'utf8'));
    const $ = cheerio.load(clean);
    const text = $('body').text().replace(/\s+/g, ' ').trim();
    const title = $('title').text().trim();
    const headings = [];
    $('h1, h2, h3').each((_, el) => headings.push({ level: el.tagName, text: $(el).text().trim() }));
    return { ok: true, type: 'html', title, text, headings, markdown: td.turndown(clean), html: clean, length: text.length };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

async function readMarkdown(filePath) {
  try {
    const html = sanitizeHtml(marked.parse(fs.readFileSync(filePath, 'utf8')));
    const $ = cheerio.load(html);
    const text = $('body').text().replace(/\s+/g, ' ').trim();
    return { ok: true, type: 'markdown', text, html, length: text.length };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

async function readJson(filePath) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    return { ok: true, type: 'json', value: JSON.parse(raw), length: raw.length };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

async function readAny(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const readers = {
    '.pdf': readPdf,
    '.docx': readDocx,
    '.xlsx': readXlsx,
    '.xls': readXlsLegacy,
    '.csv': readCsv,
    '.html': readHtml,
    '.htm': readHtml,
    '.md': readMarkdown,
    '.markdown': readMarkdown,
    '.json': readJson,
  };
  return Object.hasOwn(readers, ext) ? readers[ext](filePath) : { ok: false, error: `Unsupported file type: ${ext || '(none)'}` };
}

async function parseDocument(args) {
  if (!args?.path) return { ok: false, error: 'no path given' };
  try {
    return await readAny(assertAllowedFile(args.path));
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

export default { deepthink_parse_document: parseDocument };