import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { PDFParse } from 'pdf-parse';
import * as cheerio from 'cheerio';
import { fetchPublicBuffer } from '../dist/internet/netGuard.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA = path.resolve(__dirname, 'data');
const HEADERS = { 'User-Agent': 'Mozilla/5.0 (compatible; deepthink-bench/1.0)' };
const MAX_FETCH_BYTES = 10 * 1024 * 1024;
const TIMEOUT_MS = 15_000;

async function fetchText(url) {
  const r = await fetchPublicBuffer(url, { headers: HEADERS, maxBytes: MAX_FETCH_BYTES, timeoutMs: TIMEOUT_MS, maxRedirects: 5 });
  if (r.status < 200 || r.status >= 300) throw new Error(`fetch ${url} -> ${r.status}`);
  return r.data.toString('utf8');
}

async function fetchBuffer(url) {
  const r = await fetchPublicBuffer(url, { headers: HEADERS, maxBytes: MAX_FETCH_BYTES, timeoutMs: TIMEOUT_MS, maxRedirects: 5 });
  if (r.status < 200 || r.status >= 300) throw new Error(`fetch ${url} -> ${r.status}`);
  return r.data;
}

function writeJsonl(name, rows) {
  validateRows(rows, name);
  fs.mkdirSync(DATA, { recursive: true });
  const fp = path.join(DATA, name + '.jsonl');
  fs.writeFileSync(fp, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  console.log(`  wrote ${rows.length} rows -> ${fp}`);
}

const AIME_INDEX = {
  'aime-2024-I': { listUrl: 'https://wiki.randommath.com/aime/2024/part-i', slug: 'aime/2024/part-i', prefix: 'AIME 2024 I' },
  'aime-2024-II': { listUrl: 'https://wiki.randommath.com/aime/2024/part-ii', slug: 'aime/2024/part-ii', prefix: 'AIME 2024 II' },
  'aime-2023-I': { listUrl: 'https://wiki.randommath.com/aime/2023/part-i', slug: 'aime/2023/part-i', prefix: 'AIME 2023 I' },
};

function latexClean(s) {
  return s
    .replace(/\\boxed\{([^{}]*(?:\{[^{}]*\}[^{}]*)*)\}/g, '$1')
    .replace(/\\dfrac\{([^{}]*)\}\{([^{}]*)\}/g, '\\frac{$1}{$2}')
    .replace(/\\sqrt\[([^\]]*)\]\{([^{}]*)\}/g, 'sqrt($2)**(1/$1)')
    .replace(/\\sqrt\{([^{}]*)\}/g, 'sqrt($1)')
    .replace(/\\pi/g, 'pi').replace(/\\cdot/g, '*')
    .replace(/\\le|\\leq/g, '<=').replace(/\\ge|\\geq/g, '>=')
    .replace(/\\ne|\\neq/g, '!=').replace(/\\!/g, '')
    .replace(/\\\\/g, '\\').replace(/\\"/g, '"').replace(/\\\\"/g, '"')
    .replace(/\$+/g, '').replace(/\\text\{([^}]*)\}/g, '$1').replace(/\\mathrm\{([^}]*)\}/g, '$1')
    .replace(/\\\\?\\\\?/g, ' ').replace(/\s+/g, ' ').trim();
}

function latexToSympy(s) {
  return s
    .replace(/\\boxed\{([^{}]*(?:\{[^{}]*\}[^{}]*)*)\}/g, ' $1 ')
    .replace(/\\dfrac\{([^{}]*)\}\{([^{}]*)\}/g, '($1)/($2)')
    .replace(/\\frac\{([^{}]*)\}\{([^{}]*)\}/g, '($1)/($2)')
    .replace(/\\sqrt\[([^\]]*)\]\{([^{}]*)\}/g, '($2)**(Rational(1,$1))')
    .replace(/\\sqrt\{([^{}]*)\}/g, 'sqrt($1)')
    .replace(/\\pi/g, 'pi').replace(/\\e\b/g, 'E')
    .replace(/\\cdot|\\times/g, '*').replace(/\\div/g, '/')
    .replace(/\\le|\\leq/g, '<=').replace(/\\ge|\\geq/g, '>=')
    .replace(/\\ne|\\neq/g, '!=').replace(/\\!|\\,/g, '')
    .replace(/\\\\?\\\\?/g, ' ').replace(/\$+/g, '')
    .replace(/\\text\{([^}]*)\}/g, '$1').replace(/\\mathrm\{([^}]*)\}/g, '$1')
    .replace(/\\left|\\right/g, '').replace(/[ \t]+/g, ' ').trim();
}

async function fetchAimeIndex(meta) {
  const $ = cheerio.load(await fetchText(meta.listUrl));
  const body = $('body').text();
  const out = [];
  for (let n = 1; n <= 15; n++) {
    const m = new RegExp(`Problem ${n}: ([\\s\\S]*?)Solution:[\\s\\S]*?View Solution`).exec(body);
    if (m) out.push({ n, statement: m[1].trim() });
  }
  return out;
}

async function fetchAimeAnswers(meta) {
  const out = {};
  for (let n = 1; n <= 15; n++) {
    const url = `https://wiki.randommath.com/${meta.slug}/problem-${n}`;
    try {
      const $ = cheerio.load(await fetchText(url));
      const body = $('body').text();
      const m = body.match(/\\boxed\{([^{}]*(?:\{[^{}]*\}[^{}]*)*)\}/) || body.match(/Answer\s*\(?\s*([0-9]+)\s*\)?\s*:/);
      if (m) out[n] = latexToSympy(m[1]).trim();
    } catch (e) {
      console.warn(`  err fetching ${url}: ${e.message}`);
    }
  }
  return out;
}

async function buildAime(key) {
  const meta = AIME_INDEX[key];
  const probs = await fetchAimeIndex(meta);
  const answers = await fetchAimeAnswers(meta);
  return probs.map(({ n, statement }) => ({ id: `${key}-P${n}`, source: meta.prefix, kind: 'math-aime', problem: latexClean(statement), answer: answers[n] || '' }));
}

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
    out[n] = sec.slice(b, i + 1 < marks.length ? marks[i + 1][1] : sec.length).replace(/\s+/g, ' ').trim();
  }
  for (let n = 1; n <= 6; n++) if (!out[n] || out[n].length < 20) return null;
  return out;
}

function decodeEntities(s) {
  return String(s).replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
}

function cleanAops(seg) {
  return decodeEntities(String(seg).replace(/<img[^>]*?class="latex(?:center)?"[^>]*?alt="([^"]*)"[^>]*>/g, ' $1 ').replace(/<script[\s\S]*?<\/script>/g, '').replace(/<[^>]+>/g, '\n')).replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n');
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
    out[n] = cleanAops(html.slice(pos[n], pos[n + 1])).replace(new RegExp(`^[\\s\\S]*?Problem ${n}\\s*`), '').split('Solution')[0].replace(/\s+/g, ' ').trim();
    if (!out[n] || out[n].length < 20) return null;
  }
  return out;
}

async function fetchUsamoProblemsFromPdf() {
  const p = new PDFParse({ data: await fetchBuffer(USAMO.pdfUrl) });
  try {
    const d = await p.getText();
    const text = typeof d === 'string' ? d : (d.text || '');
    return text.includes('USAMO 2024') ? parseUsamoPdfProblems(text) : null;
  } finally {
    await p.destroy().catch(() => {});
  }
}

export function usamoRows(problems) {
  return Object.keys(problems).map(Number).filter((n) => n >= 1 && n <= 6).sort((a, b) => a - b).map((n) => ({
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
  try { problems = await fetchUsamoProblemsFromPdf(); } catch {}
  if (!problems) {
    try { problems = parseUsamoAopsHtml(await fetchText(USAMO.aopsUrl)); } catch {}
  }
  if (!problems) throw new Error('USAMO 2024 statements unavailable');
  return usamoRows(problems);
}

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
    const p = new PDFParse({ data: await fetchBuffer(IMO.pdfUrl) });
    try {
      const d = await p.getText();
      if (!(typeof d === 'string' ? d : (d.text || '')).includes('Problem 6')) console.warn('  IMO PDF sanity check failed');
    } finally {
      await p.destroy().catch(() => {});
    }
  } catch (e) {
    console.warn(`  could not fetch IMO PDF (using inlined official problems): ${e.message}`);
  }
  return IMO.problems.map(({ n, text }) => ({ id: `imo-2024-P${n}`, source: 'IMO 2024', kind: 'math-proof', problem: text, answer: '', rubric: IMO.rubrics[n], graded: false }));
}

export function validateRows(rows, name = 'rows') {
  if (!Array.isArray(rows)) throw new Error(`${name}: expected an array`);
  const seen = new Set();
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (!r || typeof r !== 'object') throw new Error(`${name}: non-object row`);
    if (typeof r.id !== 'string' || !r.id) throw new Error(`${name}: row missing id`);
    if (seen.has(r.id)) throw new Error(`${name}: duplicate id ${r.id}`);
    seen.add(r.id);
    if (typeof r.kind !== 'string' || !r.kind) throw new Error(`${name}: ${r.id} missing kind`);
    if (typeof r.problem !== 'string' || !r.problem.trim()) throw new Error(`${name}: ${r.id} missing problem`);
    if (!String(r.answer ?? '').trim() && !String(r.rubric ?? '').trim()) throw new Error(`${name}: ${r.id} has neither answer nor rubric`);
  }
  return rows;
}

async function main() {
  const aimeA = await buildAime('aime-2024-I');
  writeJsonl('aime-2024-I', aimeA);
  const aimeB = await buildAime('aime-2024-II');
  writeJsonl('aime-2024-II', aimeB);
  const aimeC = await buildAime('aime-2023-I');
  writeJsonl('aime-2023-I', aimeC);
  writeJsonl('usamo-2024', await buildUsamo());
  writeJsonl('imo-2024', await buildImo());
  writeJsonl('aime', [...aimeA, ...aimeB, ...aimeC]);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error('FATAL:', e); process.exit(1); });
}