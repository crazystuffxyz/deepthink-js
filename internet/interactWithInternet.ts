// internet/interactWithInternet.ts
// @ts-nocheck — pre-existing surface, runtime-tested, type cleanup deferred.
import TurndownService from 'turndown';
import { extractArticleText } from './extractFromUrl.js';
import { getMullvadLetaResults } from './mullvadLetaClient.js';
import { getOllamaSearchResults, reformulateQuery } from './ollamaSearch.js';

// stdout belongs to the MCP stdio transport — library diagnostics go to stderr
const log = (m: string) => { if (process.stderr?.write) process.stderr.write(m); };

// per-query result cache — research pipelines re-run the same queries a lot
const CACHE_TTL = 600_000;
const CACHE_MAX = 256;
const PAGE_CACHE_MAX = 128;
const _searchCache = new Map<string, { t: number; results: SearchResult[] }>();
const _inFlightSearch = new Map<string, Promise<SearchResult[]>>();

const turndownService = new TurndownService({
  headingStyle: 'atx', hr: '---', bulletListMarker: '*', codeBlockStyle: 'fenced',
  emDelimiter: '_', strongDelimiter: '**', linkStyle: 'inlined', preformattedCode: true
});
turndownService.addRule('strikethrough', {
  filter: ['del', 's', 'strike'],
  replacement: (content: string) => '~' + content + '~'
});
turndownService.addRule('images', {
  filter: 'img',
  replacement: (_content: string, node: any) => {
    const alt = node.getAttribute('alt') || '';
    const src = node.getAttribute('src') || '';
    const title = node.getAttribute('title') || '';
    if (!src) return '';
    return `![${alt}](${src}${title ? ` "${title}"` : ''})`;
  }
});
turndownService.keep(['table', 'thead', 'tbody', 'tr', 'th', 'td']);

type SearchResult = { link: string; title?: string; snippet?: string; cite?: string };

// extracted page cache — extraction AND citation-fetch pull the same URL
// every run; the second read must be a memory hit, not a refetch
const _pageCache = new Map<string, { t: number; html: string }>();
const _inFlightPage = new Map<string, Promise<string>>();

function lruGet<T extends { t: number }>(map: Map<string, T>, key: string, ttl: number): T | null {
  const hit = map.get(key);
  if (!hit) return null;
  if (Date.now() - hit.t >= ttl) {
    map.delete(key);
    return null;
  }
  map.delete(key);
  map.set(key, hit);
  return hit;
}

function lruSet<T>(map: Map<string, T>, key: string, val: T, max: number): void {
  map.delete(key);
  map.set(key, val);
  while (map.size > max) {
    const first = map.keys().next();
    if (first.done) break;
    map.delete(first.value);
  }
}

// extractArticleText signals failures with "Error:" or "<p>Error:" — never content
function isErrorText(text: unknown): boolean {
  if (typeof text !== 'string') return true;
  if (!text.trim()) return true;
  return /^\s*(?:<p[^>]*>\s*)?Error:/i.test(text);
}

export async function getFetchResults(url: string): Promise<string> {
  try {
    let articleHtmlOrError: string | undefined;
    const cached = lruGet(_pageCache, url, CACHE_TTL);
    // 10-min freshness on top of the size cap, else a long-lived MCP server
    // serves stale page-extractions forever
    if (cached) {
      articleHtmlOrError = cached.html;
    } else {
      let pending = _inFlightPage.get(url);
      if (!pending) {
        pending = extractArticleText(url).then((html) => {
          if (!isErrorText(html)) lruSet(_pageCache, url, { t: Date.now(), html }, PAGE_CACHE_MAX);
          return html;
        }).finally(() => {
          _inFlightPage.delete(url);
        });
        _inFlightPage.set(url, pending);
      }
      articleHtmlOrError = await pending;
    }
    if (isErrorText(articleHtmlOrError)) {
      if (typeof articleHtmlOrError === 'string' && articleHtmlOrError.trim()) return articleHtmlOrError;
      return `Error: Could not extract readable HTML content from ${url}.`;
    }
    return turndownService.turndown(articleHtmlOrError).trim();
  } catch (error) {
    const msg = `[getFetchResults] Unexpected error processing URL ${url}: ${error instanceof Error ? error.message : 'Unknown error'}`;
    log(msg + '\n' + (error instanceof Error ? error.stack : '') + '\n');
    return `Error: Failed to fetch or process content from ${url}. Details: ${error instanceof Error ? error.message : 'Unknown error'}`;
  }
}

export async function getSearchResults(query: string, opts: { useOllamaSearch?: boolean; maxResults?: number; reformulate?: boolean; [k: string]: unknown } = {}): Promise<SearchResult[] | null> {
  const q = String(query ?? '').trim();
  if (!q) return null;
  const max = Math.min(Math.max(1, Math.floor(Number(opts.maxResults) || 5)), 10);
  const ollamaFirst = !!opts.useOllamaSearch;
  const reformulate = opts.reformulate !== false;

  // short-lived per-query cache — research pipelines repeat queries a lot;
  // tier order and the retry pass depend on these flags so they key the entry
  const ck = `${q.toLowerCase()}\u0000${max}\u0000${ollamaFirst ? 'o' : 's'}\u0000${reformulate ? 'r' : 'n'}`;
  const hit = lruGet(_searchCache, ck, CACHE_TTL);
  if (hit) return hit.results;

  let pending = _inFlightSearch.get(ck);
  if (!pending) {
    pending = (async () => {
      let results = await runSearchTiers(q, max, ollamaFirst);

      // everything empty → one degraded retry with a keyword-normalised query
      if (results.length === 0 && reformulate) {
        const rf = reformulateQuery(q);
        if (rf) {
          log(`[getSearchResults] 0 results everywhere — retrying "${rf.slice(0, 60)}"\n`);
          results = await runSearchTiers(rf, max, ollamaFirst);
        }
      }

      // empty results are NOT cached — a transient outage (searx.space blip,
      // daemon restart) must not poison every lookup for the next 10 minutes
      if (results.length > 0) {
        lruSet(_searchCache, ck, { t: Date.now(), results }, CACHE_MAX);
      }
      return results;
    })().finally(() => {
      _inFlightSearch.delete(ck);
    });
    _inFlightSearch.set(ck, pending);
  }
  return pending;
}

// tier order matters: useOllamaSearch puts ollama-native first (signed-in
// daemon → key tier), any failure lands on SearXNG; keyless default flips it
// so SearXNG leads and the device daemon is the 0-results fallback.
async function runSearchTiers(q: string, max: number, ollamaFirst: boolean): Promise<SearchResult[]> {
  const tiers: Array<[string, () => Promise<SearchResult[]>]> = [
    ['ollama', async () => (await getOllamaSearchResults(q, max)) as unknown as SearchResult[]],
    ['searxng', async () => (await getMullvadLetaResults(q, max, 1, 1, 'google')) as unknown as SearchResult[]]
  ];
  const order = ollamaFirst ? tiers : [tiers[1], tiers[0]];
  let lastErr: unknown = null;
  for (const [name, run] of order) {
    try {
      const r = await run();
      if (Array.isArray(r) && r.length > 0) return r;
      log(`[getSearchResults] ${name} tier: 0 results — trying next\n`);
    } catch (error) {
      lastErr = error;
      log(`[getSearchResults] ${name} tier failed: ${(error as Error)?.message ?? error} — trying next\n`);
    }
  }
  if (lastErr) log(`[getSearchResults] all tiers exhausted for "${q.slice(0, 60)}"\n`);
  return [];
}