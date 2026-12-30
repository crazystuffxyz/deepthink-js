import { fingerprint, fableMetaPrompt } from './thinkingPatterns.js';
import { stripCodeFences, stripThinkBlocks } from './dataTypes.js';

type Candidate = { id: string; parent: string | null; operator: string; systemPrompt: string; n: number; names: string[]; thinkers: string[]; tone: string; [k: string]: unknown };
type Ctx = { callChat: (msgs: ChatMessage[], stream: boolean, onChunk: null, opts: Record<string, unknown>) => Promise<{ content: string }>; opts: Record<string, unknown>; leaderboard?: { score: number; systemPrompt: string }[] };
type Op = { name: string; description: string; apply: (this: Op, parent: Candidate, ctx: Ctx) => Promise<Candidate[]> };
type ChatMessage = { role: string; content: string };

function compactByHalf(sys: string): string {
  const flat = sys.replace(/\s+/g, ' ').replace(/\.\s+/g, '. ').trim();
  const target = Math.max(40, Math.floor(flat.length / 2));
  const sentences = flat.match(/[^.!?]+[.!?]?/g) || [flat];
  if (sentences.length >= 2) {
    const kept: string[] = [sentences[0].trim()];
    let len = kept[0].length;
    for (let i = 1; i < sentences.length - 1; i++) {
      const s = sentences[i].trim();
      if (!s) continue;
      if (i % 2 === 1 && len + s.length + 1 <= target + 40) { kept.push(s); len += s.length + 1; }
    }
    const tail = sentences[sentences.length - 1].trim();
    if (tail && tail !== kept[0]) kept.push(tail);
    const out = kept.join(' ').trim();
    if (out.length > 0 && out.length < flat.length) return out;
  }
  const cut = flat.lastIndexOf(' ', target);
  return (cut > 20 ? flat.slice(0, cut) : flat.slice(0, target)).trim();
}

const OPERATORS: Op[] = [
  {
    name: 'addReconsider',
    description: 'Add a reconsider prompt after major steps.',
    async apply(parent) {
      return [await rewrite(parent, this.name, (sys) =>
        sys + '\n\n7. mid-flight-reconsider (Kahneman) — After each step, ask: "Would I bet on this step?" Revise before moving on if not.'
      )];
    },
  },
  {
    name: 'addFeynmanElaboration',
    description: 'Force a plain-language restatement before the final answer.',
    async apply(parent) {
      return [await rewrite(parent, this.name, (sys) =>
        sys + '\n\n8. feynman-elaborate (Richard Feynman) — Restate the reasoning in plain words before answering. Fix any hand-wavy step.'
      )];
    },
  },
  {
    name: 'addCounterExample',
    description: 'Insert a counter-example search after each claim.',
    async apply(parent) {
      return [await rewrite(parent, this.name, (sys) =>
        sys + '\n\n9. erdos-counterexample (Paul Erdős) — Try to construct a counter-example for each main claim; revise if one breaks it.'
      )];
    },
  },
  {
    name: 'addVerification',
    description: 'Verify the answer using a second method.',
    async apply(parent) {
      return [await rewrite(parent, this.name, (sys) =>
        sys + '\n\n10. knuth-worst-case (Donald Knuth) — Cross-check the final answer with a different method. If they disagree, find which step broke.'
      )];
    },
  },
  {
    name: 'addDevilsAdvocate',
    description: 'Attack your own candidate answer briefly.',
    async apply(parent) {
      return [await rewrite(parent, this.name, (sys) =>
        sys + '\n\n11. skeptic-stance (Carl Sagan / Kahneman) — Write 3 sentences attacking your answer like a tough reviewer. Fix anything plausible.'
      )];
    },
  },
  {
    name: 'addNumericalSanity',
    description: 'Estimate the order of magnitude first.',
    async apply(parent) {
      return [await rewrite(parent, this.name, (sys) =>
        sys + '\n\n12. hard-sf-check (Fermi) — Bound each number roughly ("between X and Y") before committing. Re-check units if outside the band.'
      )];
    },
  },
  {
    name: 'addAnalogy',
    description: 'Add a structural analogy from another domain.',
    async apply(parent) {
      return [await rewrite(parent, this.name, (sys) =>
        sys + '\n\n13. lovelace-poetical-science (Ada Lovelace) — Map the structure to one unrelated domain in a sentence to check your intuition.'
      )];
    },
  },
  {
    name: 'addParallelDrafts',
    description: 'Sketch two distinct drafts and test both.',
    async apply(parent) {
      return [await rewrite(parent, this.name, (sys) =>
        sys + '\n\n14. neumann-parallel-drafts (John von Neumann) — Sketch two different approaches before refining either; keep the one that holds up better.'
      )];
    },
  },
  {
    name: 'addLemmaDecompose',
    description: 'Break into small lemmas and prove each.',
    async apply(parent) {
      return [await rewrite(parent, this.name, (sys) =>
        sys + '\n\n15. ttao-lemma-decompose (Terence Tao) — State the smallest unblocking lemma, prove it, then move to the next.'
      )];
    },
  },
  {
    name: 'addIncubation',
    description: 'Reframe when stuck on the same approach.',
    async apply(parent) {
      return [await rewrite(parent, this.name, (sys) =>
        sys + '\n\n16. poincare-incubate (Henri Poincaré) — If the same path stalls twice, stop and ask what shape a valid answer must have.'
      )];
    },
  },
  {
    name: 'changeToneSocratic',
    description: 'Rewrite the intro in Socratic question-first mode.',
    async apply(parent) {
      const socraticIntro = 'For each step below, ask yourself the question it implies, answer it, then act.';
      return [await rewrite(parent, this.name, (sys) => {
        const replaced = sys.replace(
          /^(?:For each technique below, follow the instruction\. Do not skip any\.|You will work through this problem step by step\. Use every technique listed below, in order\. After each, briefly note what you learned\.|Apply each technique\. Be concise — one short paragraph per step\. No preamble\.)/,
          socraticIntro
        );
        return replaced !== sys ? replaced : `${socraticIntro}\n\n${sys}`;
      })];
    },
  },
  {
    name: 'compressToHalf',
    description: 'Trim the prompt to roughly half its length.',
    async apply(parent) {
      return [await rewrite(parent, this.name, compactByHalf)];
    },
  },
  {
    name: 'fableThinkFormat',
    description: 'Use a visible <thinking> block with explicit self-checks.',
    async apply(parent) {
      const fable = fableMetaPrompt({ profile: 'default', intensity: 'medium' });
      return [await rewrite(parent, this.name, () => fable)];
    },
  },
  {
    name: 'fableClassify',
    description: 'Classify the task first (ASSERTION, STUCK, BUILD, ANOMALY).',
    async apply(parent) {
      return [await rewrite(parent, this.name, (sys) =>
        sys + '\n\n17. classify-then-route — Classify the problem as ASSERTION, STUCK, BUILD, or ANOMALY, then apply matching checks.'
      )];
    },
  },
  {
    name: 'fableInternalCritic',
    description: 'Add a quick hostile-critic revision step.',
    async apply(parent) {
      return [await rewrite(parent, this.name, (sys) =>
        sys + '\n\n18. neumann-internal-critic — Spot the most likely embarrassing mistake in your draft and patch it.'
      )];
    },
  },
  {
    name: 'fableCalibrate',
    description: 'Tag key claims with confidence and grounds.',
    async apply(parent) {
      return [await rewrite(parent, this.name, (sys) =>
        sys + '\n\n19. explicit-uncertainty — Tag each load-bearing claim with CLAIM, CONFIDENCE (0-100%), and GROUNDS.'
      )];
    },
  },
  {
    name: 'fableHighIntensity',
    description: 'Switch to a five-stage classify/decompose/attack/reconsider/verify workflow.',
    async apply(parent) {
      const fable = fableMetaPrompt({ profile: 'default', intensity: 'high' });
      return [await rewrite(parent, this.name, () => fable)];
    },
  },
];

async function rewrite(parent: Candidate, op: string, mutateFn: (sys: string) => string): Promise<Candidate> {
  const newPrompt = mutateFn(parent.systemPrompt);
  return { id: parent.id, parent: parent.id, operator: op, systemPrompt: newPrompt, ...fingerprint(newPrompt) };
}

export function crossover(parentA: Candidate, parentB: Candidate): Candidate {
  const blocksA = parentA.systemPrompt.split(/\n{2,}/).filter(Boolean);
  const blocksB = parentB.systemPrompt.split(/\n{2,}/).filter(Boolean);
  const head = blocksA.slice(0, Math.max(1, Math.ceil(blocksA.length / 2)));
  const seen = new Set(head.map((b) => b.trim()));
  const tail: string[] = [];
  for (let i = Math.floor(blocksB.length / 2); i < blocksB.length; i++) {
    const b = blocksB[i].trim();
    if (b && !seen.has(b)) { seen.add(b); tail.push(blocksB[i]); }
  }
  const merged = [...head, ...tail].join('\n\n').slice(0, 1800);
  return {
    id: parentA.id,
    parent: `${parentA.id}+${parentB.id}`,
    operator: 'crossover',
    systemPrompt: merged,
    ...fingerprint(merged),
  };
}

async function llmRewrite(parent: Candidate, ctx: Ctx, op: Op): Promise<Candidate | null> {
  const board = ctx.leaderboard
    ? '\n\nTop prompts:\n' + ctx.leaderboard.map((c, i) => `${i + 1}. (${c.score.toFixed(2)}) ${c.systemPrompt.slice(0, 400)}`).join('\n\n')
    : '';
  const r = await ctx.callChat(
    [
      { role: 'system', content: 'Produce one new system prompt for a reasoning LLM given the parent and operator. Output only the prompt text.' },
      { role: 'user', content: `Parent:\n"""\n${parent.systemPrompt}\n"""\n\nOperator: ${op.name} — ${op.description}${board}\n\nKeep under 1200 chars, preserve at least 2 ideas from the parent, and add 1 new idea.` },
    ],
    false, null,
    {
      ...ctx.opts,
      think: false,
      autoSystemPrompt: false,
      samplingProfile: 'reasoning',
      temperature: 0.7,
      options: { ...((ctx.opts.options as Record<string, unknown>) || {}), temperature: 0.7 },
    }
  );
  let text = stripCodeFences(stripThinkBlocks(r.content || '')).trim();
  if (text.length > 1500) text = text.slice(0, 1500);
  if (text.length < 80) return null;
  return { id: parent.id, parent: parent.id, operator: op.name, systemPrompt: text, ...fingerprint(text) };
}

async function mutate(parent: Candidate, ctx: Ctx, rand: () => number = Math.random): Promise<Candidate[]> {
  if (rand() < 0.10 && ctx.leaderboard && ctx.leaderboard.length >= 2) {
    const op = OPERATORS[Math.floor(rand() * OPERATORS.length)];
    const child = await llmRewrite(parent, ctx, op);
    if (child) return [child];
  }
  const op = OPERATORS[Math.floor(rand() * OPERATORS.length)];
  return op.apply(parent, ctx);
}

export { OPERATORS, mutate };
export type { Candidate, Ctx, Op };