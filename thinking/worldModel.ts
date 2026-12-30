import fs from 'node:fs';
import { BeliefGraph } from './cognitiveMemory.js';
import { detectAmbiguity, intervalEval } from './geniusEngine.js';
import { evalMathExpr } from './safeMath.js';
import { PYTHON_BIN, runJSSandbox, runPythonSandbox } from '../codeGenerator/sandbox.js';

export interface TraceFrame {
  label: string;
  vars: Record<string, unknown> | string;
}

export interface StateTraceResult {
  ok: boolean;
  stdout: string;
  trace: TraceFrame[];
  output: unknown;
  error?: string;
}

export async function executeStateTrace(
  code: string,
  language: 'js' | 'python' = 'js'
): Promise<StateTraceResult> {
  const src = String(code || '');
  if (!src.trim()) return { ok: false, stdout: '', trace: [], output: null, error: 'empty code' };
  if (language === 'python') {
    if (!PYTHON_BIN) return { ok: false, stdout: '', trace: [], output: null, error: 'python unavailable' };
    const indented = src.split(/\r?\n/).map((line) => `    ${line}`).join('\n');
    const wrapped = [
      'import json as _json',
      '_TRACE = []',
      'def trace(label, vars=None):',
      '    if len(_TRACE) < 200:',
      '        try:',
      '            _TRACE.append({"label": str(label), "vars": _json.loads(_json.dumps(vars if vars is not None else {}))})',
      '        except Exception:',
      '            _TRACE.append({"label": str(label), "vars": str(vars)})',
      '_err = None',
      'try:',
      indented,
      'except Exception as _e:',
      '    _err = str(_e)',
      'print("__DT_TRACE__:" + _json.dumps({"ok": _err is None, "error": _err, "trace": _TRACE}))',
    ].join('\n');
    try {
      const raw = await runPythonSandbox(wrapped);
      const marker = raw.lastIndexOf('__DT_TRACE__:');
      if (marker === -1) return { ok: true, stdout: raw, trace: [], output: null };
      const parsed = JSON.parse(raw.slice(marker + 13));
      return {
        ok: Boolean(parsed.ok),
        stdout: raw.slice(0, marker).trim(),
        trace: Array.isArray(parsed.trace) ? parsed.trace : [],
        output: null,
        error: parsed.error || undefined,
      };
    } catch (e) {
      return { ok: false, stdout: '', trace: [], output: null, error: (e as Error).message };
    }
  }

  const wrapped = [
    'const __TRACE = [];',
    'function trace(label, vars) {',
    '  if (__TRACE.length < 200) {',
    '    try { __TRACE.push({ label: String(label), vars: JSON.parse(JSON.stringify(vars ?? {})) }); }',
    '    catch { __TRACE.push({ label: String(label), vars: String(vars) }); }',
    '  }',
    '}',
    'let __OUT = null;',
    'try {',
    '  __OUT = await (async () => {',
    src,
    '  })();',
    '} catch (e) {',
    '  return JSON.stringify({ ok: false, error: e && e.message ? String(e.message) : String(e), trace: __TRACE });',
    '}',
    'return JSON.stringify({ ok: true, output: __OUT ?? null, trace: __TRACE });',
  ].join('\n');

  try {
    const raw = await runJSSandbox(wrapped);
    const nl = raw.lastIndexOf('\n');
    const tail = nl >= 0 ? raw.slice(nl + 1) : raw;
    const stdout = nl >= 0 ? raw.slice(0, nl) : '';
    const parsed = JSON.parse(tail);
    return {
      ok: Boolean(parsed.ok),
      stdout,
      trace: Array.isArray(parsed.trace) ? parsed.trace : [],
      output: parsed.output ?? null,
      error: parsed.error || undefined,
    };
  } catch (e) {
    return { ok: false, stdout: '', trace: [], output: null, error: (e as Error).message };
  }
}

export interface DiagramPoint { x: number; y: number; label?: string }
export interface DiagramSegment { x1: number; y1: number; x2: number; y2: number; label?: string }
export interface DiagramCircle { cx: number; cy: number; r: number; label?: string }

export interface CoordinateDiagramSpec {
  points?: DiagramPoint[];
  segments?: DiagramSegment[];
  circles?: DiagramCircle[];
  width?: number;
  height?: number;
  title?: string;
}

function escXml(s: string): string {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function buildCoordinateSvgSketch(spec: CoordinateDiagramSpec): string {
  const w = Math.max(200, Math.min(1200, Math.round(spec.width || 480)));
  const h = Math.max(200, Math.min(900, Math.round(spec.height || 360)));
  const pad = 40;
  const pts = spec.points || [];
  const segs = spec.segments || [];
  const circs = spec.circles || [];

  const xs: number[] = [0];
  const ys: number[] = [0];
  for (let i = 0; i < pts.length; i++) { xs.push(pts[i].x); ys.push(pts[i].y); }
  for (let i = 0; i < segs.length; i++) { xs.push(segs[i].x1, segs[i].x2); ys.push(segs[i].y1, segs[i].y2); }
  for (let i = 0; i < circs.length; i++) {
    xs.push(circs[i].cx - circs[i].r, circs[i].cx + circs[i].r);
    ys.push(circs[i].cy - circs[i].r, circs[i].cy + circs[i].r);
  }
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  const span = Math.max(maxX - minX, maxY - minY, 1);
  const scale = Math.min((w - 2 * pad) / span, (h - 2 * pad) / span);
  const ox = (w - (maxX - minX) * scale) / 2 - minX * scale;
  const oy = (h + (maxY - minY) * scale) / 2 + minY * scale;
  const px = (x: number) => +(ox + x * scale).toFixed(1);
  const py = (y: number) => +(oy - y * scale).toFixed(1);

  const parts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">`,
    `<rect width="${w}" height="${h}" fill="#ffffff"/>`,
    `<line x1="${pad}" y1="${py(0)}" x2="${w - pad}" y2="${py(0)}" stroke="#cbd5e1" stroke-width="1"/>`,
    `<line x1="${px(0)}" y1="${pad}" x2="${px(0)}" y2="${h - pad}" stroke="#cbd5e1" stroke-width="1"/>`,
  ];
  if (spec.title) {
    parts.push(`<text x="${w / 2}" y="20" text-anchor="middle" font-family="sans-serif" font-size="13" fill="#0f172a">${escXml(spec.title)}</text>`);
  }
  for (let i = 0; i < circs.length; i++) {
    const c = circs[i];
    parts.push(`<circle cx="${px(c.cx)}" cy="${py(c.cy)}" r="${(c.r * scale).toFixed(1)}" fill="none" stroke="#1e3a5f" stroke-width="1.5"/>`);
  }
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i];
    parts.push(`<line x1="${px(s.x1)}" y1="${py(s.y1)}" x2="${px(s.x2)}" y2="${py(s.y2)}" stroke="#334155" stroke-width="1.5"/>`);
  }
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    const x = px(p.x);
    const y = py(p.y);
    parts.push(`<circle cx="${x}" cy="${y}" r="3.5" fill="#0f172a"/>`);
    if (p.label) parts.push(`<text x="${x + 6}" y="${y - 6}" font-family="sans-serif" font-size="11" fill="#0f172a">${escXml(p.label)}</text>`);
  }
  parts.push('</svg>');
  return parts.join('');
}

type VisionChat = (
  msgs: Array<{ role: string; content: string; images?: string[] }>,
  stream: boolean,
  onChunk: null,
  opts: Record<string, unknown>
) => Promise<{ content: string }>;

export async function verifyDiagramWithVision(
  callChat: VisionChat,
  svg: string,
  goal: string,
  opts: Record<string, unknown> = {}
): Promise<{ checked: boolean; note: string; error?: string }> {
  try {
    const sharpMod = await import('sharp');
    const sharp = sharpMod.default;
    const png = await sharp(Buffer.from(svg), { density: 144 }).png().toBuffer();
    const res = await callChat(
      [
        { role: 'system', content: 'Inspect this coordinate diagram against the geometric goal. Flag any intersection, tangency, or containment mismatch in 2 sentences.' },
        { role: 'user', content: `Goal: ${goal}`, images: [png.toString('base64')] },
      ],
      false,
      null,
      { ...opts, think: false, autoSystemPrompt: false }
    );
    return { checked: true, note: (res.content || '').trim() };
  } catch (e) {
    return { checked: false, note: '', error: (e as Error).message };
  }
}

const UNIT_GROUPS: Record<string, { group: string; toBase: number }> = {
  mm: { group: 'len', toBase: 0.001 },
  cm: { group: 'len', toBase: 0.01 },
  m: { group: 'len', toBase: 1 },
  km: { group: 'len', toBase: 1000 },
  in: { group: 'len', toBase: 0.0254 },
  ft: { group: 'len', toBase: 0.3048 },
  mi: { group: 'len', toBase: 1609.34 },
  s: { group: 'time', toBase: 1 },
  sec: { group: 'time', toBase: 1 },
  min: { group: 'time', toBase: 60 },
  hr: { group: 'time', toBase: 3600 },
  h: { group: 'time', toBase: 3600 },
  day: { group: 'time', toBase: 86400 },
  g: { group: 'mass', toBase: 0.001 },
  kg: { group: 'mass', toBase: 1 },
  lb: { group: 'mass', toBase: 0.453592 },
};

export interface FermiCheckResult {
  ok: boolean;
  warnings: string[];
  quantities: Array<{ raw: string; value: number; unit: string; baseValue: number; group: string }>;
}

export function checkFermiDimensions(text: string): FermiCheckResult {
  const s = String(text || '');
  const quantities: FermiCheckResult['quantities'] = [];
  const groups = new Map<string, Set<string>>();
  const warnings: string[] = [];

  for (const m of s.matchAll(/\b(-?\d+(?:\.\d+)?)\s*(mm|cm|km|m|in|ft|mi|sec|min|hr|day|kg|lb|g|h|s)\b/gi)) {
    const val = evalMathExpr(m[1]);
    const unit = m[2].toLowerCase();
    const spec = UNIT_GROUPS[unit];
    if (val === null || !spec) continue;
    quantities.push({ raw: m[0], value: val, unit, baseValue: val * spec.toBase, group: spec.group });
    let set = groups.get(spec.group);
    if (!set) { set = new Set(); groups.set(spec.group, set); }
    set.add(unit);
  }
  for (const [group, units] of groups) {
    if (units.size >= 2) warnings.push(`mixed ${group} units detected (${[...units].join(', ')})`);
  }
  for (const m of s.matchAll(/\bprobability\s*(?:is|=|equals)\s*(-?\d+(?:\.\d+)?(?:\s*\/\s*\d+)?)\b(?!\s*%)/gi)) {
    const iv = intervalEval(m[1]);
    if (iv && (iv.hi < 0 || iv.lo > 1)) warnings.push(`probability ${m[1]} lies outside [0, 1]`);
  }
  return { ok: warnings.length === 0, warnings, quantities };
}

export interface CalibrationTable {
  weights: Record<string, number>;
  counts: Record<string, number>;
}

export function loadCalibrationWeights(brierFile: string): CalibrationTable {
  const acc = new Map<string, { sum: number; n: number }>();
  const add = (key: string, err: number): void => {
    const cur = acc.get(key) || { sum: 0, n: 0 };
    cur.sum += err;
    cur.n += 1;
    acc.set(key, cur);
  };
  try {
    const lines = fs.readFileSync(brierFile, 'utf8').split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      let rec: Record<string, unknown>;
      try { rec = JSON.parse(line); } catch { continue; }
      const p = Number(rec.predictedProb);
      const y = Number(rec.actualOutcome);
      if (!Number.isFinite(p) || !Number.isFinite(y)) continue;
      const err = (Math.max(0, Math.min(1, p)) - y) ** 2;
      const model = String(rec.decisionModel || rec.model || '*');
      const domain = String(rec.domain || rec.itemKind || '*');
      const difficulty = String(rec.difficulty ?? '*');
      const paradigm = String(rec.paradigm || '*');
      add(`${domain}|${difficulty}|${paradigm}|${model}`, err);
      add(`${domain}|*|*|${model}`, err);
      add(`*|*|*|${model}`, err);
    }
  } catch {}
  const weights: Record<string, number> = Object.create(null);
  const counts: Record<string, number> = Object.create(null);
  for (const [k, v] of acc) {
    const meanBrier = v.sum / v.n;
    const raw = Math.max(0.5, Math.min(1.5, 1.5 - 2 * meanBrier));
    const shrink = v.n / (v.n + 5);
    weights[k] = shrink * raw + (1 - shrink);
    counts[k] = v.n;
  }
  return { weights, counts };
}

export function calibrationWeightFor(
  table: CalibrationTable | null | undefined,
  key: { domain?: string; difficulty?: string | number; paradigm?: string; model?: string }
): number {
  if (!table) return 1;
  const domain = key.domain || '*';
  const difficulty = key.difficulty ?? '*';
  const paradigm = key.paradigm || '*';
  const model = key.model || '*';
  const probes = [
    `${domain}|${difficulty}|${paradigm}|${model}`,
    `${domain}|*|*|${model}`,
    `*|*|*|${model}`,
  ];
  for (let i = 0; i < probes.length; i++) {
    const w = table.weights[probes[i]];
    if (typeof w === 'number' && Number.isFinite(w)) return w;
  }
  return 1;
}

export function checkAmbiguityAndAbstain(prompt: string): { abstain: boolean; reasons: string[]; questions: string[] } {
  const base = detectAmbiguity(prompt);
  const reasons = [...base.reasons];
  const questions: string[] = [];
  const s = String(prompt || '').trim();
  if (/^\s*(?:it|this|that|they)\s+(?:failed|broke|stopped)\b/i.test(s) && s.length < 40) {
    reasons.push('missing referent or reproducer');
    questions.push('Which file, error message, or input triggered the failure?');
  }
  if (reasons.some((r) => r.includes('dimensions'))) {
    questions.push('What are the missing dimensions or symbolic variables?');
  }
  if (reasons.some((r) => r.includes('contradictory'))) {
    questions.push('Which bound constraint is authoritative?');
  }
  return { abstain: reasons.length > 0, reasons, questions };
}

export function formatAssumptionLedger(graph: BeliefGraph): string {
  const active = graph.active();
  const refuted = graph.refuted();
  const lines: string[] = [];
  if (active.length) lines.push('ACTIVE ASSUMPTIONS:', ...active.map((n) => `- [${n.status}] ${n.id}: ${n.text}`));
  if (refuted.length) lines.push('REFUTED ASSUMPTIONS:', ...refuted.map((n) => `- [REFUTED] ${n.id}: ${n.invalidatedBy || n.text}`));
  return lines.join('\n');
}