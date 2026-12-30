import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const RESERVED = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_ITEMS = 400;
const STOP_WORDS = new Set(['the', 'and', 'for', 'with', 'that', 'this', 'from', 'are', 'was', 'were', 'not', 'but', 'have', 'has', 'had', 'always', 'never', 'when', 'use', 'used']);

export const STRUCTURAL_PATTERNS: Array<{ tag: string; re: RegExp }> = [
  { tag: 'invariant_parity', re: /\b(?:parity|even|odd|invariant|monovariant|coloring|checkerboard)\b/i },
  { tag: 'extremal', re: /\b(?:minimum|maximum|smallest|largest|extremal|least|most)\b/i },
  { tag: 'pigeonhole', re: /\b(?:pigeonhole|at least one|must share|guarantee)\b/i },
  { tag: 'recurrence', re: /\b(?:recurrence|fibonacci|sequence|a_n|f\(n\)|iterative)\b/i },
  { tag: 'generating_function', re: /\b(?:generating function|polynomial coefficient|power series)\b/i },
  { tag: 'inclusion_exclusion', re: /\b(?:inclusion[- ]exclusion|at least one of|none of the|derangement)\b/i },
  { tag: 'modular_arithmetic', re: /\b(?:mod|modulo|remainder|divisible|prime|gcd|lcm|congruen)\b/i },
  { tag: 'conditional_probability', re: /\b(?:given that|conditional|bayes|expected value|markov|random)\b/i },
  { tag: 'absorbing_markov', re: /\b(?:absorbing|until (?:both|two|three|head|tail|win)|first hitting|ruin|random walk)\b/i },
  { tag: 'binary_search_monotone', re: /\b(?:monotone|sorted|binary search|threshold)\b/i },
  { tag: 'graph_matching', re: /\b(?:graph|vertex|vertices|edges?|matching|tree|cycle)\b/i },
  { tag: 'bipartite', re: /\b(?:bipartite|hall(?:'s)?|two-color|2-color|assignment|pairing)\b/i },
  { tag: 'max_flow', re: /\b(?:max[- ]flow|min[- ]cut|capacity|network flow|ford[- ]fulkerson)\b/i },
  { tag: 'tree_dp', re: /\b(?:rooted tree|subtree|tree dp|diameter|centroid|lca)\b/i },
  { tag: 'two_sat', re: /\b(?:2-?sat|implication graph|clause of size 2)\b/i },
  { tag: 'crt', re: /\b(?:chinese remainder|simultaneous congruences?|pairwise coprime)\b/i },
  { tag: 'pell_equation', re: /\b(?:pell|x\^2\s*-\s*\d+\s*y\^2\s*=\s*1)\b/i },
  { tag: 'mobius_inversion', re: /\b(?:mobius|möbius|mu\(n\)|dirichlet convolution|totient)\b/i },
  { tag: 'symmetry_noether', re: /\b(?:symmetr|cyclic|permutation|homogeneous|invariant under)\b/i },
  { tag: 'induction', re: /\b(?:for all (?:positive )?integers|for every n|induction)\b/i },
  { tag: 'geometry_circle', re: /\b(?:triangle|circle|circumcircle|incircle|tangent|angle|perpendicular)\b/i },
];

export function extractStructuralSignatures(text: string): string[] {
  const s = String(text || '');
  const tags: string[] = [];
  for (let i = 0; i < STRUCTURAL_PATTERNS.length; i++) {
    if (STRUCTURAL_PATTERNS[i].re.test(s)) tags.push(STRUCTURAL_PATTERNS[i].tag);
  }
  return tags;
}

export type BeliefStatus = 'GIVEN' | 'ASSUMED' | 'DERIVED' | 'VERIFIED' | 'REFUTED';

export interface BeliefNode {
  id: string;
  text: string;
  status: BeliefStatus;
  dependsOn: string[];
  confidence: number;
  evidence?: string;
  invalidatedBy?: string;
}

export class BeliefGraph {
  private nodes = new Map<string, BeliefNode>();

  add(node: Omit<BeliefNode, 'dependsOn'> & { dependsOn?: string[] }): BeliefNode {
    const clean: BeliefNode = { ...node, dependsOn: [...(node.dependsOn || [])] };
    this.nodes.set(clean.id, clean);
    return clean;
  }

  get(id: string): BeliefNode | undefined {
    return this.nodes.get(id);
  }

  list(): BeliefNode[] {
    return [...this.nodes.values()];
  }

  dependenciesOf(id: string): string[] {
    const node = this.nodes.get(id);
    return node ? [...node.dependsOn] : [];
  }

  refute(id: string, reason: string): string[] {
    const root = this.nodes.get(id);
    if (!root) return [];
    const rev = new Map<string, string[]>();
    for (const n of this.nodes.values()) {
      for (let i = 0; i < n.dependsOn.length; i++) {
        const dep = n.dependsOn[i];
        let list = rev.get(dep);
        if (!list) {
          list = [];
          rev.set(dep, list);
        }
        list.push(n.id);
      }
    }
    const affected: string[] = [id];
    const queue: string[] = [id];
    let head = 0;
    const seen = new Set<string>([id]);
    root.status = 'REFUTED';
    root.invalidatedBy = reason;
    while (head < queue.length) {
      const cur = queue[head++];
      const kids = rev.get(cur) || [];
      for (let i = 0; i < kids.length; i++) {
        const k = kids[i];
        if (seen.has(k)) continue;
        seen.add(k);
        const kn = this.nodes.get(k);
        if (kn && kn.status !== 'GIVEN') {
          kn.status = 'REFUTED';
          kn.invalidatedBy = `depends on refuted "${id}" (${reason})`;
          affected.push(k);
          queue.push(k);
        }
      }
    }
    return affected;
  }

  active(): BeliefNode[] {
    return [...this.nodes.values()].filter((n) => n.status !== 'REFUTED');
  }

  refuted(): BeliefNode[] {
    return [...this.nodes.values()].filter((n) => n.status === 'REFUTED');
  }

  summary(): string {
    return this.active().map((n) => `[${n.status}] ${n.id}: ${n.text}`).join('\n');
  }
}

export interface ConstraintLedgerEntry {
  symbol: string;
  domain: string;
  relation: string;
}

export function extractConstraintLedger(prompt: string): ConstraintLedgerEntry[] {
  const s = String(prompt || '');
  const out: ConstraintLedgerEntry[] = [];
  const seen = new Set<string>();
  const add = (symbol: string, domain: string, relation: string): void => {
    const key = `${symbol}|${relation}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ symbol, domain, relation });
  };
  for (const m of s.matchAll(/\b([a-zA-Z])\s*(?:>=|<=|>|<|!=|=|≥|≤|≠|∈)\s*([^\s,.;)\n]{1,30})/g)) {
    add(m[1], /integer|n|k|m|p/i.test(m[1]) ? 'numeric' : 'unknown', m[0].trim());
  }
  for (const m of s.matchAll(/\b(positive integers?|non-?negative integers?|real numbers?|rational numbers?|prime numbers?|integers?)\s+([a-zA-Z](?:\s*,\s*[a-zA-Z])*)/gi)) {
    add(m[2].replace(/\s+/g, ''), m[1].toLowerCase(), `${m[2]} in ${m[1].toLowerCase()}`);
  }
  return out.slice(0, 20);
}

export function formatConstraintLedger(entries: ConstraintLedgerEntry[]): string {
  if (!entries.length) return '';
  return 'CONSTRAINT LEDGER:\n' + entries.map((e) => `- ${e.symbol} (${e.domain}): ${e.relation}`).join('\n');
}

export function analyzeCausalStructure(text: string): { hasCausalClaims: boolean; warnings: string[] } {
  const s = String(text || '');
  const hasCausal = /\b(?:causes?|caused by|leads to|drives|results in|because of)\b/i.test(s);
  const warnings: string[] = [];
  if (hasCausal && /\b(?:correlat|associat|observational|survey)\b/i.test(s) && !/\b(?:randomiz|rct|experiment|intervention|control group)\b/i.test(s)) {
    warnings.push('causal claim rests on correlational or observational wording without random assignment or intervention');
  }
  if (hasCausal && !/\b(?:confound|selection bias|collider|reverse caus)\b/i.test(s) && /\bpredicts\b/i.test(s)) {
    warnings.push('verify potential confounders before asserting causal direction');
  }
  return { hasCausalClaims: hasCausal, warnings };
}

export interface Episode {
  id: string;
  problem: string;
  answer: string;
  solved: boolean;
  priority: number;
  signatures: string[];
  hits: number;
  ts: number;
}

export interface SemanticFact {
  key: string;
  fact: string;
  confidence: number;
  ts: number;
}

export interface SkillEntry {
  name: string;
  description: string;
  code: string;
  language: 'js' | 'python';
  verified: boolean;
  ts: number;
}

export interface ProspectiveReminder {
  id: string;
  pattern: string;
  reminder: string;
  once: boolean;
  ts: number;
}

function isSafeReminderPattern(pattern: string): boolean {
  return typeof pattern === 'string' && pattern.length > 0 && pattern.length <= 200 && !/\([^)]*[+*][^)]*\)[+*{]/.test(pattern);
}

function factTokens(text: string): Set<string> {
  const raw = String(text || '').toLowerCase().match(/[a-z0-9]{3,}/g) || [];
  const out = new Set<string>();
  for (let i = 0; i < raw.length; i++) {
    if (!STOP_WORDS.has(raw[i])) out.add(raw[i]);
  }
  return out;
}

function hasNegation(text: string): boolean {
  return /\b(?:not|never|cannot|can't|avoid|do not|don't|false|wrong|invalid|impossible)\b/i.test(text);
}

export class CognitiveMemory {
  path: string;
  episodic: Episode[] = [];
  semantic: SemanticFact[] = [];
  procedural: Record<string, SkillEntry> = Object.create(null);
  prospective: ProspectiveReminder[] = [];

  constructor(storePath = path.join(os.homedir(), '.deepthink-js', 'cognitive-memory.json')) {
    this.path = storePath;
    this._load();
  }

  private _load(): void {
    try {
      const raw = JSON.parse(fs.readFileSync(this.path, 'utf8'));
      if (Array.isArray(raw?.episodic)) this.episodic = raw.episodic.slice(-MAX_ITEMS);
      if (Array.isArray(raw?.semantic)) this.semantic = raw.semantic.slice(-MAX_ITEMS);
      if (Array.isArray(raw?.prospective)) this.prospective = raw.prospective.slice(-100);
      if (raw?.procedural && typeof raw.procedural === 'object') {
        for (const [k, v] of Object.entries(raw.procedural)) {
          if (!RESERVED.has(k) && v && typeof v === 'object') this.procedural[k] = v as SkillEntry;
        }
      }
    } catch {}
  }

  flush(): void {
    const tmp = `${this.path}.${crypto.randomUUID()}.tmp`;
    try {
      fs.mkdirSync(path.dirname(this.path), { recursive: true, mode: 0o700 });
      fs.writeFileSync(tmp, JSON.stringify({ episodic: this.episodic, semantic: this.semantic, procedural: this.procedural, prospective: this.prospective }, null, 2), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      fs.renameSync(tmp, this.path);
    } catch {
      try { fs.unlinkSync(tmp); } catch {}
    }
  }

  addEpisode(ep: Omit<Episode, 'id' | 'signatures' | 'hits' | 'ts'>): Episode {
    const entry: Episode = {
      id: crypto.randomUUID().slice(0, 8),
      problem: ep.problem.slice(0, 2000),
      answer: ep.answer.slice(0, 1000),
      solved: ep.solved,
      priority: ep.priority,
      signatures: extractStructuralSignatures(ep.problem),
      hits: 1,
      ts: Date.now(),
    };
    this.episodic.push(entry);
    if (this.episodic.length > MAX_ITEMS) this.evictWeakestEpisodes();
    return entry;
  }

  private evictWeakestEpisodes(): void {
    const now = Date.now();
    this.episodic.sort((a, b) => {
      const aa = a.priority * 2 + Math.log(a.hits + 1) - Math.log(Math.max(1, (now - a.ts) / 86_400_000) + 1);
      const bb = b.priority * 2 + Math.log(b.hits + 1) - Math.log(Math.max(1, (now - b.ts) / 86_400_000) + 1);
      return bb - aa;
    });
    this.episodic = this.episodic.slice(0, MAX_ITEMS);
  }

  addFact(key: string, fact: string, confidence = 0.8): void {
    const idx = this.semantic.findIndex((f) => f.key === key);
    if (idx >= 0) this.semantic[idx] = { key, fact, confidence, ts: Date.now() };
    else this.semantic.push({ key, fact, confidence, ts: Date.now() });
    if (this.semantic.length > MAX_ITEMS) this.semantic = this.semantic.slice(-MAX_ITEMS);
  }

  contradictions(): Array<{ a: string; b: string; reason: string }> {
    const found: Array<{ a: string; b: string; reason: string }> = [];
    const tokens = this.semantic.map((f) => factTokens(`${f.key} ${f.fact}`));
    const negs = this.semantic.map((f) => hasNegation(f.fact));
    for (let i = 0; i < this.semantic.length; i++) {
      for (let j = i + 1; j < this.semantic.length; j++) {
        if (negs[i] === negs[j]) continue;
        let shared = 0;
        for (const t of tokens[i]) if (tokens[j].has(t)) shared++;
        const minSize = Math.min(tokens[i].size, tokens[j].size);
        if (minSize >= 2 && shared / minSize >= 0.7) {
          found.push({ a: this.semantic[i].key, b: this.semantic[j].key, reason: 'opposing polarity on overlapping terms' });
        }
      }
    }
    return found;
  }

  pruneContradictoryFacts(): number {
    const pairs = this.contradictions();
    if (!pairs.length) return 0;
    const byKey = new Map<string, SemanticFact>();
    for (let i = 0; i < this.semantic.length; i++) byKey.set(this.semantic[i].key, this.semantic[i]);
    const drop = new Set<string>();
    for (let i = 0; i < pairs.length; i++) {
      const fa = byKey.get(pairs[i].a);
      const fb = byKey.get(pairs[i].b);
      if (!fa || !fb || drop.has(fa.key) || drop.has(fb.key)) continue;
      const keepA = fa.confidence !== fb.confidence ? fa.confidence > fb.confidence : fa.ts >= fb.ts;
      drop.add(keepA ? fb.key : fa.key);
    }
    if (!drop.size) return 0;
    this.semantic = this.semantic.filter((f) => !drop.has(f.key));
    return drop.size;
  }

  pruneStale(maxAgeDays = 90, now = Date.now()): number {
    const cutoff = now - maxAgeDays * 86_400_000;
    const epBefore = this.episodic.length;
    this.episodic = this.episodic.filter((e) => e.solved || e.hits >= 2 || e.ts >= cutoff);
    const semBefore = this.semantic.length;
    this.semantic = this.semantic.filter((f) => f.confidence >= 0.4 || f.ts >= cutoff);
    return (epBefore - this.episodic.length) + (semBefore - this.semantic.length);
  }

  registerSkill(skill: Omit<SkillEntry, 'ts'>): boolean {
    if (!skill.name || RESERVED.has(skill.name) || !skill.verified) return false;
    this.procedural[skill.name] = { ...skill, ts: Date.now() };
    return true;
  }

  async verifyAndRegisterSkill(
    skill: Omit<SkillEntry, 'ts' | 'verified'>,
    verifyFn: (code: string, language: 'js' | 'python') => Promise<boolean>
  ): Promise<boolean> {
    if (!skill.name || RESERVED.has(skill.name) || !skill.code.trim()) return false;
    let ok = false;
    try {
      ok = await verifyFn(skill.code, skill.language);
    } catch {
      ok = false;
    }
    return ok ? this.registerSkill({ ...skill, verified: true }) : false;
  }

  exportProceduralSkills(): SkillEntry[] {
    return Object.values(this.procedural).sort((a, b) => b.ts - a.ts);
  }

  findSkill(query: string): SkillEntry[] {
    const q = String(query || '').toLowerCase();
    return Object.values(this.procedural).filter((s) => `${s.name} ${s.description}`.toLowerCase().includes(q));
  }

  addReminder(pattern: string, reminder: string, once = false): ProspectiveReminder {
    const item: ProspectiveReminder = { id: crypto.randomUUID().slice(0, 8), pattern, reminder, once, ts: Date.now() };
    this.prospective.push(item);
    return item;
  }

  checkReminders(text: string): string[] {
    const fired: string[] = [];
    const keep: ProspectiveReminder[] = [];
    const lower = text.toLowerCase();
    for (let i = 0; i < this.prospective.length; i++) {
      const r = this.prospective[i];
      let hit = false;
      if (isSafeReminderPattern(r.pattern)) {
        try { hit = new RegExp(r.pattern, 'i').test(text); } catch { hit = lower.includes(r.pattern.toLowerCase()); }
      } else {
        hit = lower.includes(String(r.pattern || '').toLowerCase());
      }
      if (hit) fired.push(r.reminder);
      if (!hit || !r.once) keep.push(r);
    }
    this.prospective = keep;
    return fired;
  }

  findAnalogs(problemText: string, limit = 3): Episode[] {
    const sigs = new Set(extractStructuralSignatures(problemText));
    if (!sigs.size) return [];
    const scored: Array<{ ep: Episode; score: number }> = [];
    for (let i = 0; i < this.episodic.length; i++) {
      const ep = this.episodic[i];
      if (!ep.solved) continue;
      let shared = 0;
      for (let j = 0; j < ep.signatures.length; j++) if (sigs.has(ep.signatures[j])) shared++;
      if (shared > 0) scored.push({ ep, score: shared / Math.max(sigs.size, ep.signatures.length) });
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, limit).map((x) => { x.ep.hits++; return x.ep; });
  }

  sleepConsolidate(now = Date.now()): { promoted: number; pruned: number; contradictionsRemoved: number } {
    let promoted = 0;
    const bySig = new Map<string, Episode[]>();
    for (let i = 0; i < this.episodic.length; i++) {
      const ep = this.episodic[i];
      if (!ep.solved || !ep.signatures.length) continue;
      const k = ep.signatures.slice().sort().join('+');
      let list = bySig.get(k);
      if (!list) {
        list = [];
        bySig.set(k, list);
      }
      list.push(ep);
    }
    for (const [sig, eps] of bySig) {
      if (eps.length >= 2) {
        this.addFact(`pattern:${sig}`, `${eps.length} solved episodes used [${sig.replace(/\+/g, ', ')}]`, Math.min(1, 0.6 + eps.length * 0.1));
        promoted++;
      }
    }
    const contradictionsRemoved = this.pruneContradictoryFacts();
    const staleRemoved = this.pruneStale(90, now);
    const before = this.episodic.length;
    this.evictWeakestEpisodes();
    return { promoted, pruned: staleRemoved + (before - this.episodic.length), contradictionsRemoved };
  }

  stats(): { episodic: number; semantic: number; procedural: number; prospective: number } {
    return {
      episodic: this.episodic.length,
      semantic: this.semantic.length,
      procedural: Object.keys(this.procedural).length,
      prospective: this.prospective.length,
    };
  }
}

export class ProcessRewardLogger {
  path: string;
  constructor(logPath: string) {
    this.path = logPath;
  }
  logRows(problem: string, rows: Array<Record<string, unknown>>): void {
    if (!rows.length) return;
    fs.mkdirSync(path.dirname(this.path), { recursive: true, mode: 0o700 });
    const lines = rows.map((r) => JSON.stringify({ ts: Date.now(), problem: problem.slice(0, 1200), ...r })).join('\n') + '\n';
    fs.appendFileSync(this.path, lines, { encoding: 'utf8', mode: 0o600 });
  }
}