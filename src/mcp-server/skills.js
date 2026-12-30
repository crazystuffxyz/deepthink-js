import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { sanitizeHtml } from '../../dist/internet/extractFromUrl.js';

const REPORTS_DIR = path.join(process.cwd(), 'data', 'reports');
const UNSAFE_FILTER_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const DANGEROUS_EXCEL_FORMULA_RE = /\b(?:HYPERLINK|WEBSERVICE|FILTERXML|DDE|CALL|REGISTER|EXEC|CMD|SYSTEM|RTD|INDIRECT)\s*\(|\[[^\]]+\]|\\\\/i;
const MAX_FILTER_DEPTH = 32;

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]);
}

function safeColor(c, fallback) {
  const s = String(c || '').trim();
  return /^#[0-9a-f]{3,8}$/i.test(s) || /^[a-z]{3,20}$/i.test(s) ? s : fallback;
}

function neutralizeFormulaCell(v) {
  if (typeof v !== 'string') return v;
  return /^[=+\-@\t\r]/.test(v) ? `'${v}` : v;
}

function isSafeExcelFormula(expr) {
  const s = String(expr || '').trim();
  return s.length > 0 && s.length <= 500 && !DANGEROUS_EXCEL_FORMULA_RE.test(s);
}

function normCase(p) {
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

function deepestRealPath(p) {
  let cur = path.resolve(p);
  const missing = [];
  for (;;) {
    try {
      const real = fs.realpathSync(cur);
      return missing.length ? path.join(real, ...missing.reverse()) : real;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return path.resolve(p);
      missing.push(path.basename(cur));
      cur = parent;
    }
  }
}

function assertAllowedOutDir(outDir) {
  const target = deepestRealPath(path.resolve(outDir || REPORTS_DIR));
  if (process.env.DEEPTHINK_ALLOW_ANY_FS === '1') return target;
  const roots = (process.env.DEEPTHINK_FS_ROOTS ? process.env.DEEPTHINK_FS_ROOTS.split(path.delimiter).filter(Boolean) : [process.cwd(), os.tmpdir()])
    .map((r) => deepestRealPath(path.resolve(r)));
  if (!roots.some((r) => normCase(target) === normCase(r) || normCase(target).startsWith(normCase(r) + path.sep))) {
    throw new Error(`skill: outDir outside allowed roots: ${outDir}`);
  }
  return target;
}

function resolveOut({ outDir, filename, ext }) {
  const dir = assertAllowedOutDir(outDir);
  let name;
  if (filename == null || filename === '') {
    name = `report-${Date.now()}.${ext}`;
  } else {
    const raw = String(filename);
    const base = path.basename(raw);
    if (base !== raw || base === '.' || base === '..' || base.includes('\0')) {
      throw new Error(`skill: filename must be a plain file name: ${raw}`);
    }
    name = base;
  }
  if (!name.toLowerCase().endsWith(`.${ext}`)) name += `.${ext}`;
  const full = path.resolve(dir, name);
  if (!normCase(full).startsWith(normCase(dir) + path.sep)) throw new Error('skill: output path escapes outDir');
  return { dir, path: full, filename: name };
}

function numToColLetter(n) {
  let s = '';
  while (n > 0) {
    s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

function colLetterToNum(letters) {
  let n = 0;
  for (let i = 0; i < letters.length; i++) n = n * 26 + (letters.charCodeAt(i) - 64);
  return n;
}

function compileRowFilter(expr) {
  const keepAll = () => true;
  if (expr == null || expr === '' || typeof expr !== 'string') return keepAll;
  const src = expr.trim();
  if (!src) return keepAll;
  const reject = (msg) => { const fn = () => false; fn.error = msg; return fn; };
  if (src.length > 500) return reject('filter too long');
  if (/\b(require|process|globalThis|global|Function|eval|import|export|constructor|__proto__|prototype)\b/.test(src)) return reject('unsupported filter identifier');
  if (!/^[a-zA-Z0-9_\s.\[\]'"+\-*/%<>=!&|()?:.,]+$/.test(src)) return reject('unsupported characters in filter');

  let i = 0;
  let depth = 0;
  const peek = () => src[i];
  const eat = () => src[i++];
  const skip = () => { while (i < src.length && /\s/.test(src[i])) i++; };
  const fail = (msg) => { throw new Error(msg || 'bad filter'); };
  const enter = () => { if (++depth > MAX_FILTER_DEPTH) fail('filter nesting too deep'); };

  function parsePrimary() {
    skip();
    const c = peek();
    if (c === '(') {
      eat();
      enter();
      try {
        const v = parseOr();
        skip();
        if (peek() !== ')') fail('unclosed (');
        eat();
        return v;
      } finally { depth--; }
    }
    if (c === '"' || c === "'") {
      const q = eat();
      let s = '';
      while (i < src.length && peek() !== q) s += peek() === '\\' ? (eat(), eat() || '') : eat();
      if (peek() !== q) fail('unclosed string');
      eat();
      return { t: 'lit', v: s };
    }
    if (c === '.' || (c >= '0' && c <= '9')) {
      let n = '';
      while (i < src.length && /[0-9.]/.test(peek())) n += eat();
      const num = Number(n);
      if (Number.isNaN(num)) fail('bad number');
      return { t: 'lit', v: num };
    }
    if (/[a-zA-Z_]/.test(c || '')) {
      let id = '';
      while (i < src.length && /[a-zA-Z0-9_]/.test(peek())) id += eat();
      if (id === 'true') return { t: 'lit', v: true };
      if (id === 'false') return { t: 'lit', v: false };
      if (id === 'null') return { t: 'lit', v: null };
      if (id === 'r') return { t: 'ref', keys: [] };
      fail('unknown ident: ' + id);
    }
    fail('unexpected: ' + c);
  }

  function parsePostfix() {
    const node = parsePrimary();
    for (;;) {
      skip();
      if (peek() === '.') {
        eat(); skip();
        if (node.t !== 'ref') fail('property access on non-row value');
        let key = '';
        if (!/[a-zA-Z_]/.test(peek() || '')) fail('expected field name');
        while (i < src.length && /[a-zA-Z0-9_]/.test(peek())) key += eat();
        node.keys.push(key);
      } else if (peek() === '[') {
        eat(); skip();
        if (node.t !== 'ref') fail('index access on non-row value');
        enter();
        let k;
        try { k = parseOr(); } finally { depth--; }
        skip();
        if (peek() !== ']') fail('unclosed [');
        eat();
        node.keys.push({ expr: k });
      } else break;
    }
    return node;
  }

  function parseUnary() {
    skip();
    const c = peek();
    if (c === '!' || c === '-' || c === '+') {
      eat();
      enter();
      try { return { t: 'un', op: c, a: parseUnary() }; } finally { depth--; }
    }
    return parsePostfix();
  }

  function parseMul() {
    let left = parseUnary();
    for (;;) {
      skip();
      const op = peek();
      if (op !== '*' && op !== '/' && op !== '%') break;
      eat();
      left = { t: 'bin', op, l: left, r: parseUnary() };
    }
    return left;
  }

  function parseAdd() {
    let left = parseMul();
    for (;;) {
      skip();
      const op = peek();
      if (op !== '+' && op !== '-') break;
      eat();
      left = { t: 'bin', op, l: left, r: parseMul() };
    }
    return left;
  }

  function parseCmp() {
    const left = parseAdd();
    skip();
    const rest = src.slice(i);
    for (const op of ['===', '!==', '==', '!=', '<=', '>=', '<', '>']) {
      if (rest.startsWith(op)) { i += op.length; return { t: 'bin', op, l: left, r: parseAdd() }; }
    }
    return left;
  }

  function parseAnd() {
    let left = parseCmp();
    for (;;) {
      skip();
      if (src.slice(i, i + 2) !== '&&') break;
      i += 2;
      left = { t: 'and', l: left, r: parseCmp() };
    }
    return left;
  }

  function parseOr() {
    let left = parseAnd();
    for (;;) {
      skip();
      if (src.slice(i, i + 2) !== '||') break;
      i += 2;
      left = { t: 'or', l: left, r: parseAnd() };
    }
    return left;
  }

  let root;
  try {
    root = parseOr();
    skip();
    if (i < src.length) return reject(`unexpected token at ${i}`);
  } catch (e) {
    return reject(e.message || 'bad filter');
  }

  function evalNode(n, row) {
    if (!n) return undefined;
    if (n.t === 'lit') return n.v;
    if (n.t === 'ref') {
      let v = row;
      for (let j = 0; j < n.keys.length; j++) {
        if (v == null) return undefined;
        const k = n.keys[j];
        const key = typeof k === 'string' ? k : evalNode(k.expr, row);
        if (key == null || UNSAFE_FILTER_KEYS.has(String(key))) return undefined;
        v = Object.prototype.hasOwnProperty.call(v, key) ? v[key] : undefined;
      }
      return v;
    }
    if (n.t === 'un') {
      const v = evalNode(n.a, row);
      return n.op === '!' ? !v : (n.op === '-' ? -Number(v) : +Number(v));
    }
    if (n.t === 'and') { const l = evalNode(n.l, row); return l ? evalNode(n.r, row) : l; }
    if (n.t === 'or') { const l = evalNode(n.l, row); return l ? l : evalNode(n.r, row); }
    const l = evalNode(n.l, row);
    const r = evalNode(n.r, row);
    if (n.op === '*') return l * r;
    if (n.op === '/') return l / r;
    if (n.op === '%') return l % r;
    if (n.op === '+') return l + r;
    if (n.op === '-') return l - r;
    if (n.op === '===') return l === r;
    if (n.op === '!==') return l !== r;
    if (n.op === '==') return l == r; // eslint-disable-line eqeqeq
    if (n.op === '!=') return l != r; // eslint-disable-line eqeqeq
    if (n.op === '<=') return l <= r;
    if (n.op === '>=') return l >= r;
    if (n.op === '<') return l < r;
    return n.op === '>' ? l > r : undefined;
  }

  return (row) => { try { return !!evalNode(root, row); } catch { return false; } };
}

const PALETTE = ['#2B5B84', '#D97706', '#2F855A', '#6B46C1', '#0F766E', '#B45309', '#1E3A5F', '#7F1D1D', '#4D7C0F', '#155E75'];
const color = (s, i) => safeColor(s?.color, PALETTE[i % PALETTE.length]);

function axes(values, w, h) {
  const pad = { l: 60, r: 20, t: 36, b: 60 };
  const innerW = w - pad.l - pad.r;
  const innerH = h - pad.t - pad.b;
  const max = Math.max(0, ...values);
  const min = Math.min(0, ...values);
  const range = max - min || 1;
  const yTicks = Array.from({ length: 6 }, (_, i) => ({ v: min + (range * i) / 5, y: pad.t + innerH - (((min + (range * i) / 5) - min) / range) * innerH }));
  const yLines = yTicks.map((t) => `<line x1="${pad.l}" y1="${t.y}" x2="${pad.l + innerW}" y2="${t.y}" stroke="#e0e0e0" stroke-width="1"/>`).join('');
  const yLabels = yTicks.map((t) => `<text x="${pad.l - 6}" y="${t.y + 4}" font-family="Helvetica, Arial, sans-serif" font-size="10" fill="#555" text-anchor="end">${Number(t.v.toFixed(2))}</text>`).join('');
  const zeroY = pad.t + innerH - ((0 - min) / range) * innerH;
  const zeroLine = `<line x1="${pad.l}" y1="${zeroY}" x2="${pad.l + innerW}" y2="${zeroY}" stroke="#333" stroke-width="1"/>`;
  return { pad, innerW, innerH, min, max, range, zeroY, yLines, yLabels, zeroLine };
}

function drawBar(w, h, labels, series, opts = {}) {
  const a = axes(series.flatMap((s) => s.values), w, h);
  const groupW = a.innerW / Math.max(1, labels.length);
  const barW = Math.max(2, (groupW - 2 * (series.length + 1)) / Math.max(1, series.length));
  const bars = [];
  for (let i = 0; i < labels.length; i++) {
    for (let j = 0; j < series.length; j++) {
      const s = series[j];
      const v = Number(s.values[i] || 0);
      const x = a.pad.l + i * groupW + 2 + j * (barW + 2);
      const y1 = a.pad.t + a.innerH - ((v - a.min) / a.range) * a.innerH;
      bars.push(`<rect x="${x.toFixed(1)}" y="${Math.min(a.zeroY, y1).toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(1, Math.abs(y1 - a.zeroY)).toFixed(1)}" fill="${color(s, j)}"><title>${esc(labels[i])} / ${esc(s.name)}: ${v}</title></rect>`);
    }
  }
  const xLabels = labels.map((lbl, i) => `<text x="${a.pad.l + i * groupW + groupW / 2}" y="${a.pad.t + a.innerH + 16}" font-family="Helvetica, Arial, sans-serif" font-size="10" fill="#555" text-anchor="middle">${esc(lbl)}</text>`).join('');
  const legend = series.map((s, i) => `<rect x="${a.pad.l + i * 90}" y="${a.pad.t - 26}" width="10" height="10" fill="${color(s, i)}"/><text x="${a.pad.l + i * 90 + 14}" y="${a.pad.t - 18}" font-family="Helvetica, Arial, sans-serif" font-size="11" fill="#333">${esc(s.name)}</text>`).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><rect width="${w}" height="${h}" fill="#fff"/>${opts.title ? `<text x="${w / 2}" y="18" text-anchor="middle" font-family="Helvetica, Arial, sans-serif" font-size="14" fill="#222" font-weight="bold">${esc(opts.title)}</text>` : ''}${legend}${a.yLines}${a.yLabels}${a.zeroLine}${bars.join('')}${xLabels}</svg>`;
}

function drawLine(w, h, labels, series, opts = {}) {
  const a = axes(series.flatMap((s) => s.values), w, h);
  const step = labels.length > 1 ? a.innerW / (labels.length - 1) : 0;
  const paths = series.map((s, si) => {
    const c = color(s, si);
    const pts = s.values.map((v, i) => [a.pad.l + i * step, a.pad.t + a.innerH - ((Number(v || 0) - a.min) / a.range) * a.innerH]);
    if (!pts.length) return '';
    const d = pts.map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
    const fill = opts.area ? `<path d="${d} L${pts[pts.length - 1][0].toFixed(1)},${(a.pad.t + a.innerH).toFixed(1)} L${pts[0][0].toFixed(1)},${(a.pad.t + a.innerH).toFixed(1)} Z" fill="${c}" fill-opacity="0.2"/>` : '';
    const dots = pts.map(([x, y], i) => `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="3" fill="${c}"><title>${esc(labels[i])} / ${esc(s.name)}: ${Number(s.values[i] || 0)}</title></circle>`).join('');
    return `${fill}<path d="${d}" fill="none" stroke="${c}" stroke-width="2" stroke-linejoin="round"/>${dots}`;
  }).join('');
  const xLabels = labels.map((lbl, i) => `<text x="${a.pad.l + i * step}" y="${a.pad.t + a.innerH + 16}" font-family="Helvetica, Arial, sans-serif" font-size="10" fill="#555" text-anchor="middle">${esc(lbl)}</text>`).join('');
  const legend = series.map((s, i) => {
    const c = color(s, i);
    const x = a.pad.l + i * 90;
    return `<line x1="${x}" y1="${a.pad.t - 21}" x2="${x + 12}" y2="${a.pad.t - 21}" stroke="${c}" stroke-width="2"/><circle cx="${x + 6}" cy="${a.pad.t - 21}" r="3" fill="${c}"/><text x="${x + 18}" y="${a.pad.t - 18}" font-family="Helvetica, Arial, sans-serif" font-size="11" fill="#333">${esc(s.name)}</text>`;
  }).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><rect width="${w}" height="${h}" fill="#fff"/>${opts.title ? `<text x="${w / 2}" y="18" text-anchor="middle" font-family="Helvetica, Arial, sans-serif" font-size="14" fill="#222" font-weight="bold">${esc(opts.title)}</text>` : ''}${legend}${a.yLines}${a.yLabels}${paths}${xLabels}</svg>`;
}

function drawScatter(w, h, _labels, series, opts = {}) {
  const pad = { l: 60, r: 20, t: 36, b: 60 };
  const innerW = w - pad.l - pad.r;
  const innerH = h - pad.t - pad.b;
  const xs = series.flatMap((s) => s.values.map((_v, i) => Number(s.x?.[i] ?? i)));
  const ys = series.flatMap((s) => s.values);
  const minX = Math.min(0, ...xs);
  const maxX = Math.max(1, ...xs);
  const minY = Math.min(0, ...ys);
  const maxY = Math.max(1, ...ys);
  const projX = (v) => pad.l + ((v - minX) / (maxX - minX || 1)) * innerW;
  const projY = (v) => pad.t + innerH - ((v - minY) / (maxY - minY || 1)) * innerH;
  const dots = series.flatMap((s, si) => {
    const c = color(s, si);
    return s.values.map((y, i) => `<circle cx="${projX(Number(s.x?.[i] ?? i)).toFixed(1)}" cy="${projY(Number(y || 0)).toFixed(1)}" r="3" fill="${c}" fill-opacity="0.7"><title>(${Number(s.x?.[i] ?? i)}, ${Number(y || 0)})</title></circle>`);
  }).join('');
  const legend = series.map((s, i) => `<circle cx="${pad.l + i * 90 + 5}" cy="${pad.t - 21}" r="4" fill="${color(s, i)}"/><text x="${pad.l + i * 90 + 14}" y="${pad.t - 18}" font-family="Helvetica, Arial, sans-serif" font-size="11" fill="#333">${esc(s.name)}</text>`).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><rect width="${w}" height="${h}" fill="#fff"/>${opts.title ? `<text x="${w / 2}" y="18" text-anchor="middle" font-family="Helvetica, Arial, sans-serif" font-size="14" fill="#222" font-weight="bold">${esc(opts.title)}</text>` : ''}${legend}<line x1="${pad.l}" y1="${pad.t + innerH}" x2="${pad.l + innerW}" y2="${pad.t + innerH}" stroke="#333"/><line x1="${pad.l}" y1="${pad.t}" x2="${pad.l}" y2="${pad.t + innerH}" stroke="#333"/>${dots}</svg>`;
}

function drawPie(w, h, labels, series, opts = {}) {
  const values = (series[0]?.values || []).map(Number);
  const total = values.reduce((a, b) => a + Math.max(0, b), 0) || 1;
  const cx = w / 2;
  const cy = h / 2 + 6;
  const r = Math.min(w, h) / 2 - 60;
  let angle = -Math.PI / 2;
  const baseColor = series[0]?.color ? safeColor(series[0].color, PALETTE[0]) : null;
  const slices = values.map((v, i) => {
    const frac = Math.max(0, v) / total;
    const next = angle + frac * 2 * Math.PI;
    const c = baseColor || PALETTE[i % PALETTE.length];
    const a0 = angle;
    const a1 = next;
    const x0 = cx + r * Math.cos(a0);
    const y0 = cy + r * Math.sin(a0);
    const x1 = cx + r * Math.cos(a1);
    const y1 = cy + r * Math.sin(a1);
    const path = frac >= 0.999
      ? `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${c}"/>`
      : `<path d="M${cx},${cy} L${x0.toFixed(1)},${y0.toFixed(1)} A${r},${r} 0 ${a1 - a0 > Math.PI ? 1 : 0} 1 ${x1.toFixed(1)},${y1.toFixed(1)} Z" fill="${c}"><title>${esc(labels[i] || '')}: ${v} (${(frac * 100).toFixed(1)}%)</title></path>`;
    const mid = (a0 + a1) / 2;
    angle = next;
    return `${path}<text x="${(cx + (r + 24) * Math.cos(mid)).toFixed(1)}" y="${(cy + (r + 14) * Math.sin(mid)).toFixed(1)}" font-family="Helvetica, Arial, sans-serif" font-size="11" fill="#333" text-anchor="${Math.cos(mid) > 0 ? 'start' : 'end'}" dominant-baseline="middle">${esc(labels[i] || '')} (${(frac * 100).toFixed(1)}%)</text>`;
  }).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><rect width="${w}" height="${h}" fill="#fff"/>${opts.title ? `<text x="${w / 2}" y="18" text-anchor="middle" font-family="Helvetica, Arial, sans-serif" font-size="14" fill="#222" font-weight="bold">${esc(opts.title)}</text>` : ''}${slices}${opts.doughnut ? `<circle cx="${cx}" cy="${cy}" r="${r * 0.55}" fill="#fff"/>` : ''}</svg>`;
}

function chartSvgBuild(spec, { width = 720, height = 360 } = {}) {
  if (!spec || !spec.series) throw new Error('chart-svg: spec.series required');
  const labels = spec.labels || spec.series[0].values.map((_, i) => String(i + 1));
  const series = spec.series.map((s, i) => ({ name: s.name || `Series ${i + 1}`, values: s.values || [], x: s.x, color: safeColor(s.color, PALETTE[i % PALETTE.length]) }));
  const t = (spec.type || 'bar').toLowerCase();
  if (t === 'bar' || t === 'column' || t === 'histogram') return drawBar(width, height, labels, series, { title: spec.title });
  if (t === 'line' || t === 'area') return drawLine(width, height, labels, series, { title: spec.title, area: t === 'area' });
  if (t === 'pie' || t === 'doughnut') return drawPie(width, height, labels, series, { title: spec.title, doughnut: t === 'doughnut' });
  if (t === 'scatter') return drawScatter(width, height, labels, series, { title: spec.title });
  throw new Error(`chart-svg: unknown type "${spec.type}"`);
}

class Skill {
  constructor() {
    this.name = 'base';
    this.description = 'base skill';
    this.category = 'base';
    this.inputSchema = { type: 'object', properties: {} };
    this.outputKind = 'file';
  }
  validate(input) {
    if (!input || typeof input !== 'object') throw new Error(`skill ${this.name}: input must be an object`);
    return input;
  }
  async run() { throw new Error(`skill ${this.name}: run() not implemented`); }
  async deriveSpec(ctx, { goal, hint, format }) {
    if (!ctx?.engine?.generateJSON) throw new Error('deriveSpec: ctx.engine.generateJSON missing');
    return ctx.engine.generateJSON(`Respond only with valid ${format || 'JSON'}.\n\n${hint || ''}\n\nGoal: ${goal}`, { model: ctx.config?.defaultModel || ctx.engine.defaultModel });
  }
  async resolveSpec(ctx, input, hint) {
    if (input.specFromGoal && input.goal && ctx?.engine) {
      const derived = await this.deriveSpec(ctx, { goal: input.goal, format: 'JSON', hint });
      const extra = derived && typeof derived === 'object' && !Array.isArray(derived) ? { ...derived } : {};
      delete extra.outDir;
      delete extra.outFile;
      if (input.filename != null) delete extra.filename;
      return { ...input, ...extra };
    }
    return input;
  }
  async ensureOut(dir) {
    if (!dir) throw new Error('skill: output dir required');
    await fsp.mkdir(dir, { recursive: true });
    return dir;
  }
}

class SkillRegistry {
  constructor() { this.skills = new Map(); }
  register(skill) {
    if (!skill || !skill.name) throw new Error('skill registry: skill must have a name');
    this.skills.set(skill.name, skill);
    return skill;
  }
  get(name) { return this.skills.get(name); }
  list() { return [...this.skills.values()].map((s) => ({ name: s.name, description: s.description, category: s.category, inputSchema: s.inputSchema, outputKind: s.outputKind })); }
  async discover(dir, { allowDynamicLoad = false } = {}) {
    if (!allowDynamicLoad) return this.list();
    const safeDir = assertAllowedOutDir(dir);
    const files = await fsp.readdir(safeDir);
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      if (!f.endsWith('.js') || f === 'base.js' || f === 'index.js' || f === '_util.js' || f === 'skills.js') continue;
      const name = f.replace(/\.js$/, '');
      if (this.skills.has(name)) continue;
      const full = path.join(safeDir, f);
      try {
        const st = await fsp.lstat(full);
        if (!st.isFile() || st.isSymbolicLink()) continue;
        const mod = await import(pathToFileURL(full).href);
        const Klass = mod.default || mod;
        const inst = typeof Klass === 'function' ? new Klass() : Klass;
        if (inst?.name && typeof inst.run === 'function') this.register(inst);
      } catch {}
    }
    return this.list();
  }
}

class CsvSkill extends Skill {
  constructor() {
    super();
    this.name = 'csv';
    this.category = 'data';
    this.description = 'build .csv files from JSON rows or a goal';
    this.outputKind = 'file';
    this.inputSchema = {
      type: 'object',
      properties: {
        filename: { type: 'string' }, outDir: { type: 'string' }, delimiter: { type: 'string' },
        newline: { type: 'string' }, rows: { type: 'array' }, columns: { type: 'array' },
        sortBy: { type: 'string' }, sortDesc: { type: 'boolean' }, filter: { type: 'string' },
        specFromGoal: { type: 'boolean' }, goal: { type: 'string' }, schema: { type: 'array' }, rowCount: { type: 'number' },
      },
    };
  }
  validate(input) {
    super.validate(input);
    if (!input.rows && !input.specFromGoal) throw new Error('csv skill: need rows or specFromGoal + goal');
    return input;
  }
  async run(input, ctx = {}) {
    this.validate(input);
    const spec = await this.resolveSpec(ctx, input, `Return JSON {"columns":[{"key":"...","header":"..."}],"rows":[{"...":"..."}]} for goal: ${input.goal}. ${input.rowCount ? `Rows: ${input.rowCount}` : 'Rows: 20-100'}.`);
    const { dir, path: outPath, filename } = resolveOut({ outDir: spec.outDir, filename: spec.filename, ext: 'csv' });
    await this.ensureOut(dir);
    let rows = Array.isArray(spec.rows) ? spec.rows.slice() : [];
    const columns = spec.columns?.length ? spec.columns : Object.keys(rows[0] || {}).map((k) => ({ key: k, header: k }));
    if (spec.sortBy) {
      const k = spec.sortBy;
      const d = spec.sortDesc ? -1 : 1;
      rows.sort((a, b) => {
        if (a[k] == null) return 1;
        if (b[k] == null) return -1;
        return typeof a[k] === 'number' && typeof b[k] === 'number' ? (a[k] - b[k]) * d : String(a[k]).localeCompare(String(b[k])) * d;
      });
    }
    if (spec.filter) {
      const fn = compileRowFilter(spec.filter);
      if (fn.error) return { ok: false, error: `csv skill: invalid filter: ${fn.error}` };
      rows = rows.filter((r) => fn(r));
    }
    const data = rows.map((r) => {
      const out = {};
      for (let i = 0; i < columns.length; i++) {
        const c = columns[i];
        out[c.header || c.key] = neutralizeFormulaCell(r[c.key] ?? '');
      }
      return out;
    });
    let Papa;
    try { const mod = await import('papaparse'); Papa = mod.default ?? mod; }
    catch { return { ok: false, error: 'dependency not installed: papaparse' }; }
    await fsp.writeFile(outPath, Papa.unparse(data, { delimiter: spec.delimiter || ',', newline: spec.newline || '\r\n', header: true, quotes: true }), { encoding: 'utf8', mode: 0o600 });
    return { ok: true, path: outPath, filename, bytes: (await fsp.stat(outPath)).size, rows: rows.length, columns: columns.map((c) => c.header || c.key) };
  }
}

class MarkdownSkill extends Skill {
  constructor() {
    super();
    this.name = 'markdown';
    this.category = 'report';
    this.description = 'build markdown reports with TOC, sections, and citations';
    this.outputKind = 'file';
    this.inputSchema = {
      type: 'object',
      properties: { filename: { type: 'string' }, outDir: { type: 'string' }, title: { type: 'string' }, author: { type: 'string' }, sections: { type: 'array' }, citations: { type: 'array' }, specFromGoal: { type: 'boolean' }, goal: { type: 'string' } },
    };
  }
  validate(input) {
    super.validate(input);
    if (!input.sections && !input.specFromGoal) throw new Error('markdown skill: need sections or specFromGoal + goal');
    return input;
  }
  async run(input, ctx = {}) {
    this.validate(input);
    const spec = await this.resolveSpec(ctx, input, 'Return JSON {"filename":"...","title":"...","subtitle":"...","author":"...","sections":[{"heading":"...","level":2,"body":"..."}],"citations":["..."]}. Write concrete prose.');
    const { dir, path: outPath, filename } = resolveOut({ outDir: spec.outDir, filename: spec.filename, ext: 'md' });
    await this.ensureOut(dir);
    const yamlStr = (s) => JSON.stringify(String(s ?? '').replace(/[\r\n]+/g, ' ').trim());
    const sections = spec.sections || [];
    const lines = ['---', `title: ${yamlStr(spec.title || 'Untitled')}`];
    if (spec.subtitle) lines.push(`subtitle: ${yamlStr(spec.subtitle)}`);
    if (spec.author) lines.push(`author: ${yamlStr(spec.author)}`);
    lines.push(`date: ${yamlStr(new Date().toISOString().slice(0, 10))}`, 'generated_by: "deepthink-mcp-server"', '---', '', `# ${String(spec.title || 'Report').replace(/[\r\n]+/g, ' ')}`);
    if (spec.subtitle) lines.push(`*${String(spec.subtitle).replace(/[\r\n]+/g, ' ')}*`);
    lines.push('');
    if (sections.length) {
      lines.push('## Table of Contents', '');
      for (let i = 0; i < sections.length; i++) {
        const s = sections[i];
        const lvl = Math.max(1, Math.min(6, s.level || 2));
        const slug = String(s.heading || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
        lines.push(`${'  '.repeat(lvl - 1)}- [${String(s.heading || '').replace(/[\r\n]/g, ' ')}](#${slug})`);
      }
      lines.push('');
    }
    for (let i = 0; i < sections.length; i++) {
      const s = sections[i];
      lines.push(`${'#'.repeat(Math.max(1, Math.min(6, s.level || 2)))} ${String(s.heading || '').replace(/[\r\n]/g, ' ')}`, '');
      if (s.body) lines.push(String(s.body).trim().replace(/<script[\s\S]*?<\/script>/gi, ''), '');
    }
    if (Array.isArray(spec.citations) && spec.citations.length) {
      lines.push('## References', '');
      for (let i = 0; i < spec.citations.length; i++) lines.push(`${i + 1}. ${String(spec.citations[i]).replace(/[\r\n]+/g, ' ')}`);
      lines.push('');
    }
    await fsp.writeFile(outPath, lines.join('\n'), { encoding: 'utf8', mode: 0o600 });
    return { ok: true, path: outPath, filename, bytes: (await fsp.stat(outPath)).size, sections: sections.length, citations: (spec.citations || []).length };
  }
}

class JsonSpecSkill extends Skill {
  constructor() {
    super();
    this.name = 'json-spec';
    this.category = 'data';
    this.description = 'generate a JSON array matching a schema from a goal';
    this.outputKind = 'json';
    this.inputSchema = {
      type: 'object',
      properties: { goal: { type: 'string' }, schema: { type: 'array' }, count: { type: 'number' }, model: { type: 'string' }, outFile: { type: 'string' }, outDir: { type: 'string' } },
      required: ['goal'],
    };
  }
  validate(input) {
    super.validate(input);
    if (!input.goal) throw new Error('json-spec skill: "goal" required');
    if (input.count != null && (input.count < 1 || input.count > 500)) throw new Error('json-spec skill: count must be 1..500');
    return input;
  }
  async run(input, ctx = {}) {
    this.validate(input);
    const schema = input.schema || [{ key: 'name', type: 'string', hint: 'a name' }, { key: 'description', type: 'string', hint: 'short description' }];
    const res = await this.deriveSpec(ctx, { goal: input.goal, format: 'JSON', hint: `Return {"items":[...]} with ${input.count || 10} objects matching ${JSON.stringify(schema)}.` });
    const items = Array.isArray(res) ? res : (Array.isArray(res?.items) ? res.items : (res && typeof res === 'object' ? (Object.values(res).find((v) => Array.isArray(v)) || []) : []));
    if (input.outFile) {
      const { dir, path: fp } = resolveOut({ outDir: input.outDir, filename: input.outFile, ext: 'json' });
      await this.ensureOut(dir);
      await fsp.writeFile(fp, JSON.stringify(items, null, 2), { encoding: 'utf8', mode: 0o600 });
      return { ok: true, count: items.length, path: fp, items };
    }
    return { ok: true, count: items.length, items };
  }
}

const THEMES = {
  light: { bg: '#f8fafc', text: '#0f172a', accent: '#1e3a5f', card: '#ffffff', border: '#cbd5e1' },
  dark: { bg: '#0f172a', text: '#e2e8f0', accent: '#38bdf8', card: '#1e293b', border: '#334155' },
  slate: { bg: '#f1f5f9', text: '#1e293b', accent: '#1d4ed8', card: '#ffffff', border: '#cbd5e1' },
};

class HtmlReportSkill extends Skill {
  constructor() {
    super();
    this.name = 'html-report';
    this.category = 'report';
    this.description = 'build self-contained .html reports with inline SVG charts';
    this.outputKind = 'file';
    this.inputSchema = {
      type: 'object',
      properties: { filename: { type: 'string' }, outDir: { type: 'string' }, title: { type: 'string' }, author: { type: 'string' }, theme: { type: 'string' }, sections: { type: 'array' }, specFromGoal: { type: 'boolean' }, goal: { type: 'string' } },
    };
  }
  validate(input) {
    super.validate(input);
    if (!input.sections && !input.specFromGoal) throw new Error('html-report skill: need sections or specFromGoal');
    return input;
  }
  async run(input, ctx = {}) {
    this.validate(input);
    const spec = await this.resolveSpec(ctx, input, 'Return JSON {"filename":"...","title":"...","subtitle":"...","author":"...","theme":"light|dark|slate","sections":[{"heading":"...","body":"...","chart":{"type":"bar|line|pie|area|doughnut|scatter","title":"...","labels":[],"series":[{"name":"...","values":[]}]}}]}.');
    const { dir, path: outPath, filename } = resolveOut({ outDir: spec.outDir, filename: spec.filename, ext: 'html' });
    await this.ensureOut(dir);
    const theme = typeof spec.theme === 'string' && Object.hasOwn(THEMES, spec.theme) ? THEMES[spec.theme] : THEMES.slate;
    const html = renderHtml({ title: spec.title || 'Report', subtitle: spec.subtitle, author: spec.author, theme, sections: spec.sections || [] });
    await fsp.writeFile(outPath, html, { encoding: 'utf8', mode: 0o600 });
    return { ok: true, path: outPath, filename, bytes: (await fsp.stat(outPath)).size, sections: (spec.sections || []).length };
  }
}

function alignStyle(a) {
  if (a.startsWith(':') && a.endsWith(':')) return 'text-align:center';
  return a.endsWith(':') ? 'text-align:right' : '';
}

function themeCss(theme) {
  return `:root{--bg:${theme.bg};--text:${theme.text};--accent:${theme.accent};--card:${theme.card};--border:${theme.border}}*{box-sizing:border-box}body{margin:0;font-family:system-ui,-apple-system,"Segoe UI",sans-serif;background:var(--bg);color:var(--text);line-height:1.55}.wrap{max-width:920px;margin:0 auto;padding:32px 24px 72px}header{border-bottom:1px solid var(--border);padding-bottom:20px;margin-bottom:28px}h1{font-size:32px;margin:0 0 8px;color:var(--accent)}.subtitle,.meta{color:#64748b;margin:0 0 8px}h2{font-size:22px;margin:28px 0 12px;padding-bottom:6px;border-bottom:1px solid var(--border);color:var(--accent)}table{width:100%;border-collapse:collapse;margin:12px 0}th,td{text-align:left;padding:8px 12px;border-bottom:1px solid var(--border)}th{background:var(--card);font-weight:600;color:var(--accent)}code{background:var(--card);padding:2px 5px;border-radius:3px;font-size:13px}pre{background:var(--card);border:1px solid var(--border);padding:12px;border-radius:6px;overflow-x:auto}.chart-wrap{background:var(--card);border:1px solid var(--border);border-radius:6px;padding:16px;margin:12px 0}.chart-wrap svg{max-width:100%;height:auto;display:block;margin:0 auto}footer{margin-top:48px;padding-top:16px;border-top:1px solid var(--border);font-size:12px;color:#64748b;text-align:center}`;
}

const HTML_BODY_RX = /<\/?(?:p|div|section|article|ul|ol|li|table|thead|tbody|tr|th|td|h[1-6]|strong|em|b|i|code|pre|br|hr|a|span|blockquote|figure|figcaption)\b[^>]*>/i;

function renderHtml({ title, subtitle, author, theme, sections }) {
  const sectionHtml = sections.map((s) => {
    const raw = s.body || '';
    const isHtml = s.bodyFormat === 'html' || s.format === 'html' || HTML_BODY_RX.test(raw);
    const body = sanitizeHtml(isHtml ? raw : mdToHtml(raw));
    const chart = s.chart && Array.isArray(s.chart.series) && s.chart.series.length ? `<div class="chart-wrap">${chartSvgBuild(s.chart, { width: 720, height: 360 })}</div>` : '';
    return `<section><h2>${esc(s.heading || 'Section')}</h2>${body}${chart}</section>`;
  }).join('\n');
  return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"><title>${esc(title)}</title><style>${themeCss(theme)}</style></head><body><main class="wrap"><header><h1>${esc(title)}</h1>${subtitle ? `<p class="subtitle">${esc(subtitle)}</p>` : ''}<p class="meta">${author ? `By ${esc(author)} · ` : ''}${new Date().toISOString().slice(0, 10)}</p></header>${sectionHtml}<footer>Generated by deepthink</footer></main></body></html>`;
}

function inline(s) {
  return esc(s).replace(/`([^`]+)`/g, '<code>$1</code>').replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>').replace(/\*([^*]+)\*/g, '<em>$1</em>');
}

function mdToHtml(md) {
  if (!md) return '';
  const lines = String(md).split(/\r?\n/);
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (/^\|.*\|$/.test(line) && i + 1 < lines.length && /^\|[\s:-]+\|/.test(lines[i + 1])) {
      const headers = line.split('|').map((c) => c.trim()).filter(Boolean);
      const aligns = lines[i + 1].split('|').map((c) => c.trim());
      i += 2;
      const rows = [];
      while (i < lines.length && /^\|.*\|$/.test(lines[i])) { rows.push(lines[i].split('|').map((c) => c.trim()).filter(Boolean)); i++; }
      let t = '<table><thead><tr>' + headers.map((h, j) => `<th style="${alignStyle(aligns[j + 1] || '')}">${inline(h)}</th>`).join('') + '</tr></thead><tbody>';
      for (let r = 0; r < rows.length; r++) t += '<tr>' + rows[r].map((c, j) => `<td style="${alignStyle(aligns[j + 1] || '')}">${inline(c)}</td>`).join('') + '</tr>';
      out.push(t + '</tbody></table>');
      continue;
    }
    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    if (h) { out.push(`<h${h[1].length}>${inline(h[2])}</h${h[1].length}>`); i++; continue; }
    if (/^\s*[-*]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) items.push(`<li>${inline(lines[i++].replace(/^\s*[-*]\s+/, ''))}</li>`);
      out.push(`<ul>${items.join('')}</ul>`);
      continue;
    }
    if (/^\s*\d+\.\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) items.push(`<li>${inline(lines[i++].replace(/^\s*\d+\.\s+/, ''))}</li>`);
      out.push(`<ol>${items.join('')}</ol>`);
      continue;
    }
    if (!line.trim()) { i++; continue; }
    const para = [];
    while (i < lines.length && lines[i].trim() && !/^(#{1,6}\s|\s*[-*]\s|\s*\d+\.\s)/.test(lines[i])) para.push(lines[i++]);
    if (para.length) out.push(`<p>${inline(para.join(' '))}</p>`);
    else i++;
  }
  return out.join('\n');
}

const TOTAL_OPS = { SUM: 1, AVG: 1, AVERAGE: 1, COUNT: 1, MIN: 1, MAX: 1 };
const isNumericFormat = (f) => f && /[0#]/.test(f);

class ExcelSkill extends Skill {
  constructor() {
    super();
    this.name = 'excel';
    this.category = 'spreadsheet';
    this.description = 'build multi-sheet .xlsx reports with formulas, charts, and totals';
    this.outputKind = 'file';
    this.inputSchema = {
      type: 'object',
      properties: { filename: { type: 'string' }, outDir: { type: 'string' }, title: { type: 'string' }, author: { type: 'string' }, sheets: { type: 'array' }, namedRanges: { type: 'object' }, specFromGoal: { type: 'boolean' }, goal: { type: 'string' } },
      required: ['sheets'],
    };
  }
  validate(input) {
    super.validate(input);
    if (!input.specFromGoal && (!Array.isArray(input.sheets) || !input.sheets.length)) throw new Error('excel skill: "sheets" array required');
    return input;
  }
  async run(input, ctx = {}) {
    this.validate(input);
    const spec = await this.resolveSpec(ctx, input, 'Return JSON {"filename":"...","title":"...","author":"...","sheets":[{"name":"Sheet1","columns":[{"key":"...","header":"...","width":16,"format":null}],"rows":[{}],"totalRow":true,"chart":null}]}.');
    const { dir, path: outPath, filename } = resolveOut({ outDir: spec.outDir, filename: spec.filename, ext: 'xlsx' });
    await this.ensureOut(dir);
    let ExcelJS;
    let sharp;
    try { ExcelJS = (await import('exceljs')).default; } catch { return { ok: false, error: 'dependency not installed: exceljs' }; }
    try { sharp = (await import('sharp')).default; } catch { return { ok: false, error: 'dependency not installed: sharp' }; }
    const wb = new ExcelJS.Workbook();
    wb.creator = spec.author || 'deepthink';
    wb.created = new Date();
    wb.modified = new Date();
    if (spec.title) { wb.title = spec.title; wb.subject = spec.title; }
    for (let i = 0; i < (spec.sheets || []).length; i++) await this._buildSheet(wb, spec.sheets[i], ctx, sharp);
    if (spec.namedRanges && typeof spec.namedRanges === 'object') {
      for (const [name, ref] of Object.entries(spec.namedRanges)) {
        if (isSafeExcelFormula(ref)) { try { wb.definedNames.add(name, ref); } catch {} }
      }
    }
    await wb.xlsx.writeFile(outPath);
    return { ok: true, path: outPath, filename, bytes: (await fsp.stat(outPath)).size, sheets: (spec.sheets || []).length, title: spec.title || null };
  }
  async _buildSheet(wb, spec, ctx, sharp) {
    const ws = wb.addWorksheet(spec.name || 'Sheet', { properties: { defaultRowHeight: 16, tabColor: spec.tabColor || undefined } });
    if (spec.freeze) {
      const m = /([A-Z]+)(\d+)/.exec(spec.freeze);
      if (m) ws.views = [{ state: 'frozen', xSplit: colLetterToNum(m[1]) - 1, ySplit: Number(m[2]) - 1, activeCell: spec.freeze }];
    }
    let dataStartRow = 1;
    if (spec.title) {
      ws.getRow(1).getCell(1).value = neutralizeFormulaCell(spec.title);
      ws.getRow(1).font = { size: 16, bold: true, color: { argb: 'FF1E3A5F' } };
      ws.getRow(1).height = 28;
      dataStartRow = 2;
    }
    const cols = (spec.columns || []).map((c) => ({ ...c, key: c.key, width: c.width || 16 }));
    ws.columns = cols.map((c) => ({ key: c.key, width: c.width }));
    const headerRow = ws.getRow(dataStartRow);
    for (let j = 0; j < cols.length; j++) headerRow.getCell(j + 1).value = neutralizeFormulaCell(cols[j].header || cols[j].key);
    headerRow.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    headerRow.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E3A5F' } };
    headerRow.alignment = { vertical: 'middle', horizontal: 'center' };
    headerRow.height = 22;
    headerRow.commit();

    const rows = Array.isArray(spec.rows) ? spec.rows : [];
    const bodyStart = dataStartRow + 1;
    const colLetters = cols.map((_, j) => numToColLetter(j + 1));
    for (let i = 0; i < rows.length; i++) {
      const row = ws.getRow(bodyStart + i);
      if (spec.banding !== false && i % 2 === 1) row.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF1F5F9' } };
      for (let j = 0; j < cols.length; j++) {
        const c = cols[j];
        const cell = row.getCell(j + 1);
        const v = rows[i][c.key];
        if (v !== undefined && v !== null) cell.value = neutralizeFormulaCell(v);
        if (c.formula) {
          const f = String(c.formula).replace(/\{row\}/g, String(bodyStart + i)).replace(/\{col\}/g, colLetters[j]);
          if (isSafeExcelFormula(f)) cell.value = { formula: f };
        }
        if (c.format) cell.numFmt = c.format;
        if (c.style === 'body') cell.alignment = { vertical: 'middle' };
        if (c.style === 'accent') cell.font = { bold: true, color: { argb: 'FF1E3A5F' } };
      }
      row.commit();
    }
    const lastRow = bodyStart + rows.length - 1;
    if (spec.totalRow && rows.length > 0) this._addTotalRow(ws, spec, colLetters, bodyStart, lastRow);
    if (spec.conditionalFormat) this._addConditionalFormat(ws, spec, colLetters, bodyStart, lastRow);
    if (spec.chart) {
      try { await this._addChart(wb, ws, spec.chart, cols, rows, sharp); }
      catch (e) { if (typeof ctx.pushLog === 'function') ctx.pushLog({ channel: 'chart-failed', data: { sheet: spec.name, error: e.message }, ts: Date.now() }); }
    }
  }
  _pickTotalLabelCol(spec) {
    const cols = spec.columns || [];
    if (spec.totalKey) { const i = cols.findIndex((c) => c.key === spec.totalKey); if (i >= 0) return i; }
    const styled = cols.findIndex((c) => c.style === 'total');
    if (styled >= 0) return styled;
    const nonNum = cols.findIndex((c) => !isNumericFormat(c.format));
    return nonNum >= 0 ? nonNum : 0;
  }
  _addTotalRow(ws, spec, colLetters, bodyStart, lastRow) {
    const row = ws.getRow(lastRow + 1);
    const cols = spec.columns;
    const labelCol = this._pickTotalLabelCol(spec);
    row.getCell(labelCol + 1).value = neutralizeFormulaCell(spec.totalLabel || 'Total');
    for (let j = 0; j < cols.length; j++) {
      const c = cols[j];
      const cell = row.getCell(j + 1);
      if (j !== labelCol && c.totalFormula && isSafeExcelFormula(c.totalFormula)) {
        cell.value = { formula: c.totalFormula };
      } else if (j !== labelCol && (c.total === true || typeof c.total === 'string' || (isNumericFormat(c.format) && c.total !== false))) {
        const op = typeof c.total === 'string' ? c.total.toUpperCase() : 'SUM';
        if (Object.hasOwn(TOTAL_OPS, op)) cell.value = { formula: `=${op === 'AVG' ? 'AVERAGE' : op}(${colLetters[j]}${bodyStart}:${colLetters[j]}${lastRow})` };
      }
      cell.font = { bold: true };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9E1F2' } };
      if (c.format && j !== labelCol) cell.numFmt = c.format;
    }
    row.commit();
  }
  _addConditionalFormat(ws, spec, colLetters, bodyStart, lastRow) {
    const cf = spec.conditionalFormat;
    const idx = spec.columns.findIndex((c) => c.key === cf.column);
    if (idx < 0) return;
    const ref = `${colLetters[idx]}${bodyStart}:${colLetters[idx]}${lastRow}`;
    if (cf.type === 'colorScale') {
      ws.addConditionalFormatting({ ref, rules: [{ type: 'colorScale', cfvo: [{ type: 'min' }, { type: 'percentile', value: 50 }, { type: 'max' }], color: cf.options || [{ argb: 'FFF8696B' }, { argb: 'FFFFEB84' }, { argb: 'FF63BE7B' }] }] });
    } else if (cf.type === 'dataBar') {
      ws.addConditionalFormatting({ ref, rules: [{ type: 'dataBar', cfvo: [{ type: 'min' }, { type: 'max' }], color: cf.options?.color || { argb: 'FF638EC6' }, gradient: true }] });
    } else if (cf.type === 'iconSet') {
      ws.addConditionalFormatting({ ref, rules: [{ type: 'iconSet', iconSet: cf.options?.iconSet || '3TrafficLights1', cfvo: [{ type: 'percent', value: 0 }, { type: 'percent', value: 33 }, { type: 'percent', value: 67 }] }] });
    } else if (cf.type === 'expression' && isSafeExcelFormula(cf.formula)) {
      ws.addConditionalFormatting({ ref, rules: [{ type: 'expression', formulae: [cf.formula], style: cf.style || { fill: { type: 'pattern', pattern: 'solid', bgColor: { argb: 'FFFFC7CE' } } } }] });
    }
  }
  async _addChart(wb, ws, chart, cols, rows, sharp) {
    const w = chart.width || 720;
    const h = chart.height || 360;
    const series = Array.isArray(chart.series) && chart.series.length
      ? chart.series
      : (chart.valueColumns || []).map((vk) => {
          const c = cols.find((cc) => cc.key === vk);
          return { name: c ? (c.header || c.key) : vk, values: rows.map((r) => Number(r[vk] || 0)) };
        });
    if (!series.length) throw new Error('chart: no series');
    const labels = Array.isArray(chart.labels) && chart.labels.length
      ? chart.labels
      : (chart.labelColumn ? rows.map((r) => String(r[chart.labelColumn] ?? '')) : series[0].values.map((_, i) => String(i + 1)));
    const svg = chartSvgBuild({ type: chart.type, title: chart.title, labels, series }, { width: w, height: h });
    const png = await sharp(Buffer.from(svg), { density: 144 }).png().toBuffer();
    const imageId = wb.addImage({ buffer: png, extension: 'png' });
    const m = /([A-Z]+)(\d+)/.exec(chart.position || 'H2');
    ws.addImage(imageId, m ? { tl: { col: colLetterToNum(m[1]) - 1, row: Number(m[2]) - 1 }, ext: { width: w, height: h } } : { tl: { col: 7, row: 1 }, ext: { width: w, height: h } });
  }
}

const registry = new SkillRegistry();
registry.register(new CsvSkill());
registry.register(new MarkdownSkill());
registry.register(new JsonSpecSkill());
registry.register(new HtmlReportSkill());
registry.register(new ExcelSkill());

export function getRegistry() { return registry; }

export default {
  async deepthink_list_skills() {
    return { ok: true, skills: registry.list().map((s) => ({ name: s.name, description: s.description, category: s.category })) };
  },
  async deepthink_run_skill(args, ctx) {
    const { name, ...params } = args || {};
    const skill = registry.get(name);
    if (!skill) return { ok: false, error: `unknown skill: ${name}` };
    try { return await skill.run({ ...params }, ctx || {}); }
    catch (e) { return { ok: false, error: e?.message || String(e) }; }
  },
};