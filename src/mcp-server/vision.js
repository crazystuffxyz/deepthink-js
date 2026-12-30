import { ImageUtils, SvgRenderer, stripUnsafeSvg } from './images.js';

let stripThink = (t) => String(t);
try {
  const mod = await import('../../dist/thinking/dataTypes.js');
  if (typeof mod.stripThinkBlocks === 'function') stripThink = mod.stripThinkBlocks;
} catch {
  stripThink = (t) => String(t).replace(/<\s*think[^>]*>[\s\S]*?<\s*\/\s*think\s*>/gi, '');
}

const HAS_TAG = /<[a-z][\w:-]*[\s/>]/i;

async function tryRender(svg, w, h) {
  const safe = stripUnsafeSvg(svg);
  try {
    const r = await SvgRenderer.toPngBase64(safe, { width: w, height: h });
    return { ...r, svg: safe };
  } catch (e1) {
    if (!HAS_TAG.test(safe)) return { error: e1.message || 'not an svg' };
    const wrapped = stripUnsafeSvg(SvgRenderer.wrap(safe, w, h));
    try {
      const r = await SvgRenderer.toPngBase64(wrapped, { width: w, height: h });
      return { ...r, svg: wrapped };
    } catch (e2) {
      return { error: e2.message || e1.message };
    }
  }
}

class VisionLoop {
  constructor(ctx) {
    this.ctx = ctx;
    this.engine = ctx.engine;
  }

  _emit(stage, data) {
    try { this.ctx.pushLog({ channel: 'deepthink:vision-loop', data: { stage, ts: Date.now(), ...data }, ts: Date.now() }); } catch {}
  }

  static async pickVisionModel(engine) {
    const envModel = (process.env.DEEPTHINK_VISION_MODEL || '').trim();
    if (envModel) return envModel;
    try {
      const r = await engine.listModels();
      if (r.ok && r.models?.length) {
        const cap = r.models.find((m) => engine.looksVisionCapable(m.name));
        if (cap) return cap.name;
      }
    } catch {}
    return engine.defaultModel;
  }

  static extractSvg(text) {
    if (!text) return '';
    let t = stripThink(String(text)).trim().replace(/```[a-zA-Z]*\s*/g, '').replace(/```/g, '').trim();
    const m = t.match(/<svg[\s\S]*?<\/svg>/i);
    if (m) return stripUnsafeSvg(m[0]);
    const start = t.toLowerCase().indexOf('<svg');
    return stripUnsafeSvg(start >= 0 ? t.slice(start) : t);
  }

  static scoreParse(text) {
    if (!text) return null;
    const t = String(text);
    const labelled = t.match(/score\s*[:=]?\s*(-?\d{1,3})(?:\s*[\/outof\s]+\s*(\d{1,3}))?/i);
    if (labelled) return Math.max(0, Math.min(100, Number(labelled[1])));
    const bare = t.match(/\b(\d{1,3})\b/);
    if (bare) {
      const n = Number(bare[1]);
      if (n >= 0 && n <= 100) return n;
    }
    return null;
  }

  static draftPrompt({ goal, w, h, prevSvg, feedback }) {
    const base = `Create a clean SVG matching the attached image.\nGoal: ${goal || 'reproduce the image'}\nSize: ${w} x ${h} (width/height/viewBox).\nUse <rect>, <circle>, <path>, <text>, <g> with hex colors. Return only the <svg>...</svg> markup with no prose, fences, scripts, or external URLs.`;
    return prevSvg && feedback ? `${base}\n\nPrevious SVG:\n${prevSvg}\n\nCritique:\n${feedback}\n\nRevise it now:` : base;
  }

  static critiquePrompt({ goal, w, h, draftSvg }) {
    return `Compare the reference image and the rendered SVG.\nGoal: ${goal || 'reproduce the image'}\nReply in this format:\nscore: <0-100>\ncritique: <short paragraph with 2-4 concrete issues>\nfixes:\n- <fix 1>\n- <fix 2>\n\nSVG (${w}x${h}):\n${draftSvg}`;
  }

  static revisionPrompt({ draftSvg, critique, fixes, w, h }) {
    return `Revise this ${w}x${h} SVG to apply the listed fixes. Return only <svg>...</svg> with no prose, fences, scripts, or external URLs.\n\nSVG:\n${draftSvg}\n\nCritique:\n${critique}\n\nFixes:\n${fixes}`;
  }

  static parseCritique(text) {
    if (!text) return { score: null, critique: '', fixes: '' };
    const t = String(text).trim();
    if (t.startsWith('{') || t.startsWith('[')) {
      try {
        const o = JSON.parse(t);
        return { score: typeof o.score === 'number' ? o.score : null, critique: o.critique || '', fixes: Array.isArray(o.fixes) ? o.fixes.join('\n- ') : (o.fixes || '') };
      } catch {}
    }
    const cMatch = t.match(/critique\s*:\s*([\s\S]*?)(?:\n\s*fixes\s*:|$)/i);
    const fMatch = t.match(/fixes\s*:\s*([\s\S]*?)$/i);
    return { score: VisionLoop.scoreParse(t), critique: cMatch ? cMatch[1].trim() : t, fixes: fMatch ? fMatch[1].trim() : '' };
  }

  async run({ source, goal = 'reproduce this image as a clean svg', iterations = 3, model, threshold = 90, width, height } = {}) {
    const engine = this.engine;
    const img = await ImageUtils.resolve(source);
    const w = width || img.width || 800;
    const h = height || img.height || 600;
    const m = model || await VisionLoop.pickVisionModel(engine) || engine.defaultModel;
    this._emit('start', { model: m, w, h, iterations, threshold, source: img.source, bytes: img.bytes });
    const scores = [];
    let svg = '';
    let pngBase64 = '';
    let critique = '';
    let fixes = '';
    let renderedAny = false;
    let lastRenderError = '';
    if (iterations <= 0) return { ok: true, svg: '', pngBase64: '', model: m, iterations: 0, scores, width: w, height: h };

    for (let i = 0; i < iterations; i++) {
      const draft = await engine.chatVision({ model: m, base64: img.base64, prompt: VisionLoop.draftPrompt({ goal, w, h, prevSvg: svg, feedback: critique }) });
      if (!draft.ok) return { ok: false, error: draft.error, model: m, iterations: i, scores };
      const rendered = await tryRender(VisionLoop.extractSvg(draft.content), w, h);
      if (rendered.error) { lastRenderError = rendered.error; continue; }
      renderedAny = true;
      svg = rendered.svg;
      pngBase64 = rendered.base64;

      const crit = await engine.chatVision({ model: m, base64: img.base64, images: [pngBase64], prompt: VisionLoop.critiquePrompt({ goal, w, h, draftSvg: svg }) });
      if (!crit.ok) return { ok: false, error: crit.error, model: m, svg, pngBase64, iterations: i + 1, scores };
      const parsed = VisionLoop.parseCritique(crit.content);
      critique = parsed.critique;
      fixes = parsed.fixes;
      scores.push({ iter: i, score: parsed.score, critique, fixes });
      if (parsed.score != null && parsed.score >= threshold) {
        return { ok: true, svg, pngBase64, model: m, iterations: i + 1, finalScore: parsed.score, scores, source: img.source, width: w, height: h };
      }
      if (i === iterations - 1) break;
      const rev = await engine.chatVision({ model: m, base64: img.base64, images: [pngBase64], prompt: VisionLoop.revisionPrompt({ draftSvg: svg, critique, fixes, w, h }) });
      if (rev.ok) {
        const revRender = await tryRender(VisionLoop.extractSvg(rev.content), w, h);
        if (!revRender.error) { svg = revRender.svg; pngBase64 = revRender.base64; }
      }
    }
    return renderedAny
      ? { ok: true, svg, pngBase64, model: m, iterations: scores.length, finalScore: scores.length ? scores[scores.length - 1].score : null, scores, source: img.source, width: w, height: h }
      : { ok: false, error: lastRenderError || 'svg never rendered', model: m, iterations: scores.length, scores, source: img.source, width: w, height: h };
  }
}

export default {
  async deepthink_design_svg(args, ctx) {
    return new VisionLoop(ctx).run(args || {});
  },
};