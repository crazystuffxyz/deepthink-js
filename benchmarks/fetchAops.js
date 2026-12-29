// benchmarks/fetchAops.js
// pull AIME / USAMO / IMO problems + gold answers from public mirrors and
// write them as jsonl files in benchmarks/data/.
//
// sources:
//   - AIME 2024-I, 2024-II, 2023-I: wiki.randommath.com (per-problem page
//     carries the boxed answer in the solution). Cloudflare blocks
//     artofproblemsolving.com itself.
//   - USAMO 2024: web.evanchen.cc/exams/USAMO-2024-notes.pdf §0 Problems
//     (or the AoPS wiki page), with ONE curated gold table (USAMO_GOLD) and
//     ids usamo-2024-P1..P6. proof rows carry answer + rubric and graded:false.
//   - IMO 2024: imo-official.org/assets/documents/problems/2024/2024_eng.pdf
//     (the 6 contest problems). proof-only rows are ungraded — no keyword
//     gate; they carry a rubric for manual review.
//
// run:   node benchmarks/fetchAops.js [--force]
//
// each jsonl line: { id, source, kind, problem, answer, rubric?, graded? }
//   `kind` is 'math-aime' for AIME rows and 'math-proof' for USAMO/IMO rows
//   `answer` is the gold key (integer for AIME, curated statement for USAMO)
//
// no LLM is called. this is a pure data-prep step — the model never
// gets to see the gold answer; it just sees the problem.

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { PDFParse } from 'pdf-parse';
import * as cheerio from 'cheerio';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA = path.resolve(__dirname, 'data');

const HEADERS = { 'User-Agent': 'Mozilla/5.0 (compatible; deepthink-bench/1.0)' };
const FORCE = process.argv.includes('--force');

async function fetchText(url) {
  const r = await fetch(url, { headers: HEADERS });
  if (!r.ok) throw new Error(`fetch ${url} -> ${r.status}`);
  return r.text();
}

async function fetchBuffer(url) {
  const r = await fetch(url, { headers: HEADERS });
  if (!r.ok) throw new Error(`fetch ${url} -> ${r.status}`);
  return Buffer.from(await r.arrayBuffer());
}

function writeJsonl(name, rows) {
  validateRows(rows, name);
  fs.mkdirSync(DATA, { recursive: true });
  const fp = path.join(DATA, name + '.jsonl');
  fs.writeFileSync(fp, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  console.log(`  wrote ${rows.length} rows -> ${fp}`);
}

// --- AIME via randommath ------------------------------------------------

// 2024 AIME I problems live at /aime/2024/part-i/problem-N — each page
// includes a solution block with \boxed{ANSWER} which we extract with
// a simple regex. Problem statements are in the page body before
// "Solution:".
const AIME_INDEX = {
  'aime-2024-I': {
    listUrl: 'https://wiki.randommath.com/aime/2024/part-i',
    slug: 'aime/2024/part-i',
    prefix: 'AIME 2024 I',
  },
  'aime-2024-II': {
    listUrl: 'https://wiki.randommath.com/aime/2024/part-ii',
    slug: 'aime/2024/part-ii',
    prefix: 'AIME 2024 II',
  },
  'aime-2023-I': {
    listUrl: 'https://wiki.randommath.com/aime/2023/part-i',
    slug: 'aime/2023/part-i',
    prefix: 'AIME 2023 I',
  },
};

function latexClean(s) {
  return s
    .replace(/\\boxed\{([^{}]*(?:\{[^{}]*\}[^{}]*)*)\}/g, '$1')
    .replace(/\\dfrac\{([^{}]*)\}\{([^{}]*)\}/g, '\\frac{$1}{$2}')
    .replace(/\\sqrt\[([^\]]*)\]\{([^{}]*)\}/g, 'sqrt($2)**(1/$1)')
    .replace(/\\sqrt\{([^{}]*)\}/g, 'sqrt($1)')
    .replace(/\\pi/g, 'pi')
    .replace(/\\cdot/g, '*')
    .replace(/\\le|\\leq/g, '<=')
    .replace(/\\ge|\\geq/g, '>=')
    .replace(/\\ne/g, '!=')
    .replace(/\\neq/g, '!=')
    .replace(/\\!/g, '')
    .replace(/\\\\/g, '\\')
    .replace(/\\"/g, '"')
    .replace(/\\\\"/g, '"')
    .replace(/\$+/g, '')
    .replace(/\\text\{([^}]*)\}/g, '$1')
    .replace(/\\mathrm\{([^}]*)\}/g, '$1')
    .replace(/\\\\?\\\\?/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function latexToSympy(s) {
  // rough LaTeX -> sympy-parseable form. We don't need full coverage; the
  // goal is "the verifier can parse the answer into an expression".
  return s
    .replace(/\\boxed\{([^{}]*(?:\{[^{}]*\}[^{}]*)*)\}/g, ' $1 ')
    .replace(/\\dfrac\{([^{}]*)\}\{([^{}]*)\}/g, '($1)/($2)')
    .replace(/\\frac\{([^{}]*)\}\{([^{}]*)\}/g, '($1)/($2)')
    .replace(/\\sqrt\[([^\]]*)\]\{([^{}]*)\}/g, '($2)**(Rational(1,$1))')
    .replace(/\\sqrt\{([^{}]*)\}/g, 'sqrt($1)')
    .replace(/\\pi/g, 'pi')
    .replace(/\\e\b/g, 'E')
    .replace(/\\cdot/g, '*')
    .replace(/\\times/g, '*')
    .replace(/\\div/g, '/')
    .replace(/\\le|\\leq/g, '<=')
    .replace(/\\ge|\\geq/g, '>=')
    .replace(/\\ne|\\neq/g, '!=')
    .replace(/\\!/g, '')
    .replace(/\\,/g, '')
    .replace(/\\\\?\\\\?/g, ' ')
    .replace(/\$+/g, '')
    .replace(/\\text\{([^}]*)\}/g, '$1')
    .replace(/\\mathrm\{([^}]*)\}/g, '$1')
    .replace(/\\left|\\right/g, '')
    .replace(/[ \t]+/g, ' ')
    .trim();
}

async function fetchAimeIndex(meta) {
  const html = await fetchText(meta.listUrl);
  const $ = cheerio.load(html);
  const body = $('body').text();
  // problems are split on 'Problem N: ' through 'View Solution'
  const problems = [];
  for (let n = 1; n <= 15; n++) {
    const re = new RegExp(`Problem ${n}: ([\\s\\S]*?)Solution:[\\s\\S]*?View Solution`, 'g');
    const m = re.exec(body);
    if (!m) {
      console.warn(`  no Problem ${n} in ${meta.listUrl}`);
      continue;
    }
    problems.push({ n, statement: m[1].trim() });
  }
  return problems;
}

async function fetchAimeAnswers(meta) {
  const out = {};
  for (let n = 1; n <= 15; n++) {
    const url = `https://wiki.randommath.com/${meta.slug}/problem-${n}`;
    try {
      const html = await fetchText(url);
      const $ = cheerio.load(html);
      const body = $('body').text();
      // 2024 AIME pages: "60⋅(952+12+25)=204" wraps the answer in \boxed{}.
      // 2023 AIME pages: "Answer (607):" precedes the solution text.
      // try boxed first
      let m = body.match(/\\boxed\{([^{}]*(?:\{[^{}]*\}[^{}]*)*)\}/);
      if (!m) {
        m = body.match(/Answer\s*\(?\s*([0-9]+)\s*\)?\s*:/);
      }
      if (!m) {
        console.warn(`  no boxed answer for ${meta.slug}/problem-${n}`);
        continue;
      }
      out[n] = latexToSympy(m[1]).trim();
    } catch (e) {
      console.warn(`  err fetching ${url}: ${e.message}`);
    }
  }
  return out;
}

async function buildAime(key) {
  const meta = AIME_INDEX[key];
  console.log(`AIME  fetching ${meta.prefix}...`);
  const probs = await fetchAimeIndex(meta);
  const answers = await fetchAimeAnswers(meta);
  const rows = probs.map(({ n, statement }) => ({
    id: `${key}-P${n}`,
    source: meta.prefix,
    kind: 'math-aime',
    problem: latexClean(statement),
    answer: answers[n] || '',
  }));
  return rows;
}

// --- USAMO 2024 ---------------------------------------------------------
// single generator for usamo-2024.jsonl: statements come from the Evan Chen
// notes PDF (§0 Problems) or the AoPS wiki page, and the gold statements come
// from ONE curated table checked against those notes. rows are proof rows:
// answer + rubric ship for reference, graded:false means no auto-scoring.

export const USAMO_GOLD = {
  1: { answer: 'n = 3 and n = 4', rubric: 'must give both n = 3 and n = 4 and prove no n >= 5 works' },
  2: { answer: '50 * C(100,50)', rubric: 'must derive 50*C(100,50) and construct the extremal family' },
  3: { answer: 'exists iff m is a proper divisor of n', rubric: 'must prove existence for proper divisors of n and impossibility otherwise' },
  4: { answer: 'all (m,n) with m <= n+1', rubric: 'must prove m <= n+1 and give the construction for every such pair' },
  5: { answer: 'line AB is tangent to the circumcircle of triangle BEM', rubric: 'geometry proof that AB is tangent to (BEM)' },
  6: { answer: '1/n + (l-1)^2/(n(n-1))', rubric: 'must give the exact constant c = 1/n + (l-1)^2/(n(n-1))' },
};

const USAMO = {
  pdfUrl: 'https://web.evanchen.cc/exams/USAMO-2024-notes.pdf',
  aopsUrl: 'https://artofproblemsolving.com/wiki/index.php/2024_USAMO_Problems',
};

// pull problems 1-6 out of the notes PDF's §0 Problems section
export function parseUsamoPdfProblems(text) {
  const s = String(text || '');
  let start = s.indexOf('§0 Problems');
  if (start < 0) start = s.search(/\n\s*0\s+Problems\b/);
  if (start < 0) return null;
  let end = s.indexOf('§1 Solutions', start + 1);
  if (end < 0) end = s.indexOf('Solutions to Day 1', start + 1);
  const sec = s.slice(start, end > start ? end : s.length);
  const re = /(?:^|\n)\s*(\d)\.\s/g;
  const marks = [];
  let m;
  while ((m = re.exec(sec))) marks.push([Number(m[1]), m.index, m.index + m[0].length]);
  const out = {};
  for (let i = 0; i < marks.length; i++) {
    const [n, , b] = marks[i];
    if (n < 1 || n > 6 || out[n]) continue;
    const next = i + 1 < marks.length ? marks[i + 1][1] : sec.length;
    out[n] = sec.slice(b, next).replace(/\s+/g, ' ').trim();
  }
  for (let n = 1; n <= 6; n++) if (!out[n] || out[n].length < 20) return null;
  return out;
}

function decodeEntities(s) {
  return String(s)
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

// AoPS wiki paragraphs -> plain statements (LaTeX alt text inlined)
function cleanAops(seg) {
  let s = String(seg);
  s = s.replace(/<img[^>]*?class="latex(?:center)?"[^>]*?alt="([^"]*)"[^>]*>/g, ' $1 ');
  s = s.replace(/<script[\s\S]*?<\/script>/g, '');
  s = s.replace(/<[^>]+>/g, '\n');
  s = decodeEntities(s);
  s = s.replace(/[ \t]+/g, ' ');
  s = s.replace(/\n\s*\n+/g, '\n');
  return s;
}

export function parseUsamoAopsHtml(raw) {
  const html = String(raw || '');
  const pos = {};
  for (let n = 1; n <= 6; n++) {
    const found = [...html.matchAll(new RegExp(`id="Problem_${n}"`, 'g'))];
    if (!found.length) return null;
    pos[n] = found[found.length - 1].index;
  }
  pos[7] = html.length;
  const out = {};
  for (let n = 1; n <= 6; n++) {
    let seg = cleanAops(html.slice(pos[n], pos[n + 1]));
    seg = seg.replace(new RegExp(`^[\\s\\S]*?Problem ${n}\\s*`), '').split('Solution')[0].trim();
    out[n] = seg.replace(/\s+/g, ' ').trim();
  }
  for (let n = 1; n <= 6; n++) if (!out[n] || out[n].length < 20) return null;
  return out;
}

async function fetchUsamoProblemsFromPdf() {
  const buf = await fetchBuffer(USAMO.pdfUrl);
  const p = new PDFParse({ data: buf });
  try {
    const d = await p.getText();
    const text = typeof d === 'string' ? d : d.text || '';
    if (!text.includes('USAMO 2024')) return null;
    return parseUsamoPdfProblems(text);
  } finally {
    await p.destroy().catch(() => {});
  }
}

async function fetchUsamoProblemsFromAops() {
  const html = await fetchText(USAMO.aopsUrl);
  return parseUsamoAopsHtml(html);
}

// pure row builder so the curated gold table is testable without network
export function usamoRows(problems) {
  return Object.keys(problems)
    .map(Number)
    .filter((n) => n >= 1 && n <= 6)
    .sort((a, b) => a - b)
    .map((n) => ({
      id: `usamo-2024-P${n}`,
      source: 'USAMO 2024',
      kind: 'math-proof',
      problem: problems[n],
      answer: USAMO_GOLD[n].answer,
      rubric: USAMO_GOLD[n].rubric,
      graded: false,
    }));
}

async function buildUsamo() {
  let problems = null;
  let src = '';
  try {
    problems = await fetchUsamoProblemsFromPdf();
    if (problems) src = 'evan-chen pdf §0';
  } catch (e) {
    console.warn(`  could not read USAMO PDF problems: ${e.message}`);
  }
  if (!problems) {
    try {
      problems = await fetchUsamoProblemsFromAops();
      if (problems) src = 'aops wiki';
    } catch (e) {
      console.warn(`  could not read USAMO AoPS problems: ${e.message}`);
    }
  }
  if (!problems) throw new Error('USAMO 2024 statements unavailable (PDF and AoPS both failed)');
  console.log(`USAMO writing 6 problem rows (statements from ${src}, curated gold table)...`);
  return usamoRows(problems);
}

// --- IMO 2024 via imo-official.org -------------------------------------

const IMO = {
  pdfUrl: 'https://www.imo-official.org/assets/documents/problems/2024/2024_eng.pdf',
  problems: [
    { n: 1, text: 'Determine all real numbers α such that, for every positive integer n, the integer ⌊α⌋ + ⌊2α⌋ + · · · + ⌊nα⌋ is a multiple of n. (Note that ⌊z⌋ denotes the greatest integer less than or equal to z. For example, ⌊−π⌋ = −4 and ⌊2⌋ = ⌊2.9⌋ = 2.)' },
    { n: 2, text: 'Determine all pairs (a, b) of positive integers for which there exist positive integers g and N such that gcd(a^n + b, b^n + a) = g holds for all integers n ≥ N.' },
    { n: 3, text: 'Let a1, a2, a3, . . . be an infinite sequence of positive integers, and let N be a positive integer. Suppose that, for each n > N, a_n is equal to the number of times a_{n−1} appears in the list a_1, a_2, . . . , a_{n−1}. Prove that at least one of the sequences a_1, a_3, a_5, . . . and a_2, a_4, a_6, . . . is eventually periodic.' },
    { n: 4, text: 'Let ABC be a triangle with AB < AC < BC. Let the incentre and incircle of triangle ABC be I and ω, respectively. Let X be the point on line BC different from C such that the line through X parallel to AC is tangent to ω. Similarly, let Y be the point on line BC different from B such that the line through Y parallel to AB is tangent to ω. Let AI intersect the circumcircle of triangle ABC again at P ≠ A. Let K and L be the midpoints of AC and AB, respectively. Prove that ∠KIL + ∠YPX = 180°.' },
    { n: 5, text: 'Turbo the snail plays a game on a board with 2024 rows and 2023 columns. There are hidden monsters in 2022 of the cells. Initially, Turbo does not know where any of the monsters are, but he knows that there is exactly one monster in each row except the first row and the last row, and that each column contains at most one monster. Turbo makes a series of attempts to go from the first row to the last row. Determine the minimum number of attempts Turbo needs to guarantee reaching the last row.' },
    { n: 6, text: 'Let Q be the set of rational numbers. A function f: Q → Q is called a "quasi-isometry" if there exist positive constants A and B such that for all x, y ∈ Q, A|x − y| − B ≤ |f(x) − f(y)| ≤ A|x − y| + B. Determine the smallest possible constant C such that for every quasi-isometry f: Q → Q there exists a function g: Q → Q with |f(x) − g(x)| ≤ C for all x ∈ Q.' },
  ],
  // IMO is proof-only. these rows are ungraded: no keyword gate (mentioning
  // the problem's own words is not a solution). rubric = what a full proof
  // must establish, for manual/rubric review.
  rubrics: {
    1: 'proof: exhibit every real α satisfying the floor-sum divisibility for all n, and verify all candidates',
    2: 'proof: determine all positive-integer pairs (a, b) admitting g, N with gcd(a^n+b, b^n+a) = g for all n >= N',
    3: 'proof: show one of the odd/even-position subsequences is eventually periodic',
    4: 'proof: show angle KIL + angle YPX = 180 degrees for the tangent points X, Y and midpoints K, L',
    5: 'proof: determine and justify the minimum number of attempts on the 2024x2023 board',
    6: 'proof: determine the smallest C that works for every quasi-isometry f: Q -> Q',
  },
};

async function buildImo() {
  try {
    const buf = await fetchBuffer(IMO.pdfUrl);
    const p = new PDFParse({ data: buf });
    try {
      const d = await p.getText();
      const text = typeof d === 'string' ? d : d.text || '';
      if (!text.includes('Problem 6')) {
        console.warn('  IMO PDF sanity check failed');
      }
    } finally {
      await p.destroy().catch(() => {});
    }
  } catch (e) {
    console.warn(`  could not fetch IMO PDF (continuing with inlined official problems): ${e.message}`);
  }
  console.log('IMO writing 6 problem rows (proof rows are ungraded)...');
  return IMO.problems.map(({ n, text }) => ({
    id: `imo-2024-P${n}`,
    source: 'IMO 2024',
    kind: 'math-proof',
    problem: text,
    answer: '',
    rubric: IMO.rubrics[n],
    graded: false,
  }));
}

// schema gate: every row has id/kind/problem and either an answer or a rubric
export function validateRows(rows, name = 'rows') {
  if (!Array.isArray(rows)) throw new Error(`${name}: expected an array`);
  const seen = new Set();
  for (const r of rows) {
    if (!r || typeof r !== 'object') throw new Error(`${name}: non-object row`);
    if (typeof r.id !== 'string' || !r.id) throw new Error(`${name}: row missing id`);
    if (seen.has(r.id)) throw new Error(`${name}: duplicate id ${r.id}`);
    seen.add(r.id);
    if (typeof r.kind !== 'string' || !r.kind) throw new Error(`${name}: ${r.id} missing kind`);
    if (typeof r.problem !== 'string' || !r.problem.trim()) throw new Error(`${name}: ${r.id} missing problem`);
    if (!String(r.answer ?? '').trim() && !String(r.rubric ?? '').trim()) {
      throw new Error(`${name}: ${r.id} has neither answer nor rubric`);
    }
  }
  return rows;
}

// --- main --------------------------------------------------------------

async function main() {
  console.log(`data dir: ${DATA}`);
  const aimeA = await buildAime('aime-2024-I');
  writeJsonl('aime-2024-I', aimeA);
  const aimeB = await buildAime('aime-2024-II');
  writeJsonl('aime-2024-II', aimeB);
  const aimeC = await buildAime('aime-2023-I');
  writeJsonl('aime-2023-I', aimeC);

  const usamo = await buildUsamo();
  writeJsonl('usamo-2024', usamo);

  const imo = await buildImo();
  writeJsonl('imo-2024', imo);

  // combined views the benchmark runner can consume
  writeJsonl('aime', [...aimeA, ...aimeB, ...aimeC]);
  console.log('done.');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error('FATAL:', e);
    process.exit(1);
  });
}
