// thinking/citationIntegrity.ts
// checks the [Source N] tags the report actually carries, repairs missing
// ones, and removes orphan ids outside 1..refCount.

import { z } from 'zod';

const TagSchema = z.object({
  tags: z.array(z.string()).optional(),
});

// the tag grammar the pipeline emits: [Source 3], [Source 1, Source 2],
// and date-qualified [Source 3 [published 2026-08-10]] (researchAgent line 693)
export function sourceTagRegex(): RegExp {
  return /\[Source\s+(\d+(?:\s*,\s*(?:Source\s+)?\d+)*)(?:\s*\[published[^\]]*\])?\]/g;
}

function tagIds(tag: string): number[] {
  const m = /^\[Source\s+(\d+(?:\s*,\s*(?:Source\s+)?\d+)*)/.exec(tag);
  if (!m) return [];
  return m[1]
    .split(',')
    .map((p) => parseInt(p.replace(/Source/i, '').trim(), 10))
    .filter((n) => !isNaN(n));
}

// all [Source N] ids in a text as bare tags, in order of appearance
export function extractSourceTags(text: string): string[] {
  const out: string[] = [];
  const re = sourceTagRegex();
  const s = String(text || '');
  let m: RegExpExecArray | null;
  while ((m = re.exec(s)) !== null) {
    for (const id of tagIds(m[0])) out.push(`[Source ${id}]`);
  }
  return out;
}

// which ref ids are cited at least once, and which tags are orphans
export function checkCitationIntegrity(report: string, refCount: number): { cited: Set<number>; missing: number[]; orphans: string[] } {
  const cited = new Set<number>();
  const orphans: string[] = [];
  const re = sourceTagRegex();
  const s = String(report || '');
  let m: RegExpExecArray | null;
  while ((m = re.exec(s)) !== null) {
    for (const id of tagIds(m[0])) {
      if (id >= 1 && id <= refCount) cited.add(id);
      else if (!orphans.includes(`[Source ${id}]`)) orphans.push(`[Source ${id}]`);
    }
  }
  const missing: number[] = [];
  for (let i = 1; i <= refCount; i++) {
    if (!cited.has(i)) missing.push(i);
  }
  return { cited, missing, orphans };
}

// drop out-of-range ids from tags, keeping the valid ids of a multi-source tag
function stripOrphanTags(text: string, refCount: number): { text: string; orphans: string[] } {
  const re = sourceTagRegex();
  const orphans: string[] = [];
  let changed = false;
  const out = text.replace(re, (tag) => {
    const ids = tagIds(tag);
    const bad = ids.filter((id) => id < 1 || id > refCount);
    if (!bad.length) return tag;
    changed = true;
    for (const id of bad) {
      if (!orphans.includes(`[Source ${id}]`)) orphans.push(`[Source ${id}]`);
    }
    const keep = ids.filter((id) => id >= 1 && id <= refCount);
    if (!keep.length) return '';
    const pub = /\s*\[published[^\]]*\]/.exec(tag)?.[0] || '';
    return `[Source ${keep.join(', Source ')}${pub}]`;
  });
  if (!changed) return { text, orphans };
  const tidy = out.replace(/[ \t]{2,}/g, ' ').replace(/[ \t]+([.,;:!?])/g, '$1');
  return { text: tidy, orphans };
}

// every reference must appear in the References section as a line-start [N] entry
export function checkReferencesSection(report: string, refCount: number): { missingRefs: number[]; ok: boolean } {
  const refsSection = String(report || '').split(/## References/i).slice(1).join('## References');
  const missingRefs: number[] = [];
  for (let i = 1; i <= refCount; i++) {
    if (!new RegExp(`^\\s*\\[${i}\\]\\s`, 'm').test(refsSection)) missingRefs.push(i);
  }
  return { missingRefs, ok: missingRefs.length === 0 };
}

// LLM pass: re-insert the missing [Source N] tags at the right places.
// protects the References section verbatim so edits can never drop bibliography entries.
export async function restoreCitations(callChat: any, report: string, missingIds: number[], claimsByRef: Map<number, string[]>, opts: any = {}): Promise<string> {
  if (missingIds.length === 0) return report;
  const refIdx = report.search(/\n---\n## References|\n## References/i);
  const body = refIdx > -1 ? report.slice(0, refIdx) : report;
  const refTail = refIdx > -1 ? report.slice(refIdx) : '';
  const evidence = missingIds.map((id) => {
    const claims = (claimsByRef.get(id) || []).slice(0, 3).map((c: string) => `  - "${c.slice(0, 200)}"`).join('\n');
    return `[Source ${id}] backs these claims:\n${claims}`;
  }).join('\n\n');
  const r = await callChat(
    [{ role: 'system', content: `You are a citation restorer. The report below lost some of its [Source N] citation tags during editing.

YOUR JOB:
1. Find where each missing source's claims are discussed in the report.
2. Insert the [Source N] tag at that exact spot, inline with the claim (e.g. "Revenue grew 12% [Source 3]").
3. Do NOT change any other text. Do NOT rewrite sentences. Do NOT add or remove content.
4. If a claim genuinely is not in the report, add a short sentence with the claim AND its tag at the most relevant place.

Output ONLY the complete corrected report body. No preamble, no explanation.` },
     { role: 'user', content: `MISSING SOURCES:\n${evidence}\n\n---\n\nREPORT:\n${body}` }],
    false, null, { ...opts, think: false, samplingProfile: 'creative' });
  const restored = (r.content || '').trim();
  if (restored.length < body.length * 0.5) return report;
  return restored + refTail;
}

// one-shot: check + restore + re-check, returns the final report and what happened
export async function enforceCitations(callChat: any, report: string, refCount: number, claimsByRef: Map<number, string[]>, opts: any = {}): Promise<{ report: string; restored: number[]; orphans: string[] }> {
  let current = report;
  const first = checkCitationIntegrity(current, refCount);
  const orphans: string[] = [...first.orphans];
  let restored: number[] = [];
  if (first.missing.length) {
    current = await restoreCitations(callChat, current, first.missing, claimsByRef, opts);
    let after = checkCitationIntegrity(current, refCount);
    if (after.missing.length) {
      // second attempt with a stricter prompt
      current = await restoreCitations(callChat, current, after.missing, claimsByRef, { ...opts, strict: true });
      after = checkCitationIntegrity(current, refCount);
    }
    restored = first.missing.filter((id) => !after.missing.includes(id));
  }
  // orphan tags are actually removed now, not just reported
  const cleaned = stripOrphanTags(current, refCount);
  for (const o of cleaned.orphans) if (!orphans.includes(o)) orphans.push(o);
  return { report: cleaned.text, restored, orphans };
}

export { TagSchema };