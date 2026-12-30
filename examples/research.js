import path from 'path';
import { fileURLToPath } from 'url';
import Deepthink from '../dist/thinking/deepthink.js';
import runDeepResearch from '../dist/thinking/researchAgent.js';

const model = process.env.DEEPTHINK_MODEL || 'deepseek-v4.1-flash:1214-cloud';
const visionModel = process.env.DEEPTHINK_VISION_MODEL || 'qwen3.8:27b';
const dt = new Deepthink(model, [], {}, Infinity, visionModel);

export const RESEARCH_PROMPT = `# Research Problem: Analytic Number Theory & Möbius Function

Let
\\[
F(s) = \\sum_{n=1}^{\\infty} \\frac{\\mu(n)}{n^s}
\\]
where \\( \\mu(n) \\) is the Möbius function.

---

## Part A — Analytic Identity

Show that for \\( \\operatorname{Re}(s) > 1 \\),
\\[
F(s) = \\frac{1}{\\zeta(s)}
\\]

---

## Part B — Behavior in the Critical Strip

Assume analytic continuation of \\( \\zeta(s) \\). Investigate the behavior of \\( F(s) \\) in:
\\[
0 < \\operatorname{Re}(s) < 1
\\]
Prove or disprove:

> There exists a sequence \\( s_k \\to \\frac{1}{2} + it_k \\) such that
> \\[
> |F(s_k)| \\to \\infty
> \\]

---

## Part C — Möbius Partial Sums

Define:
\\[
M(x) = \\sum_{n \\le x} \\mu(n)
\\]
Prove that
\\[
M(x) = O\\left(x^{1/2+\\epsilon}\\right)
\\quad \\text{for all } \\epsilon > 0
\\]
is equivalent to the Riemann Hypothesis.`;

export async function main() {
  if (typeof runDeepResearch !== 'function') throw new Error('researchAgent default export missing.');
  const result = await runDeepResearch(dt.callChat.bind(dt), RESEARCH_PROMPT, {
    maxQueries: 3,
    maxConcurrency: 20,
    credibilityThreshold: 35,
    maxSummaries: 5,
    useOllamaSearch: true,
    academicFilter: false,
  });
  console.log('\n================ DEEP RESEARCH REPORT ================\n');
  console.log(result.report || 'no report returned');
  console.log('\n================ METADATA ================\n');
  console.log(JSON.stringify({
    success: result.success,
    claimCount: result.claimCount,
    referenceCount: (result.references || []).length,
    stepSummary: result.stepSummary,
  }, null, 2));
  dt.destroy();
  if (!result.success) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error('fatal error:', err);
    dt.destroy();
    process.exit(1);
  });
}