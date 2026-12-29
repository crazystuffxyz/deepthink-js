// scripts/benchmarks/json.js
// pull the first JSON object out of an LLM reply (fenced or bare).
export function extractJson(text) {
  if (!text) return null;
  const t = String(text);
  const fb = t.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fb ? fb[1] : t;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end === -1) return null;
  try {
    return JSON.parse(candidate.slice(start, end + 1));
  } catch {
    return null;
  }
}
