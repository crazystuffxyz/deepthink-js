import axios from './axios.js';
import { assertPublicUrl, safeHttpUrl } from './netGuard.js';
const headerconfig = {
    accept: '*/*',
    'accept-language': 'en-US,en;q=0.9',
    dnt: '1',
    'sec-ch-ua': '"Google Chrome";v="147", "Not.A/Brand";v="8", "Chromium";v="147"',
    'sec-ch-ua-mobile': '?0',
    'sec-ch-ua-platform': '"Windows"',
    'sec-fetch-dest': 'empty',
    'sec-fetch-mode': 'cors',
    'sec-fetch-site': 'same-origin',
    'upgrade-insecure-requests': '1',
    'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36',
};
const log = (m) => { if (process.stderr?.write)
    process.stderr.write(m); };
const INSTANCES_TTL_MS = 600_000;
const INSTANCES_FAIL_TTL_MS = 30_000;
const MAX_INSTANCE_JSON_BYTES = 2 * 1024 * 1024;
const MAX_SEARCH_HTML_BYTES = 4 * 1024 * 1024;
const FALLBACK_INSTANCES = ['https://search.rhscz.eu', 'https://search.mdosch.de', 'https://searx.tiekoetter.com', 'https://search.bus-hit.me'];
let instancesPromise = null;
let instancesFetchedAt = 0;
let instancesTtl = INSTANCES_TTL_MS;
export function sanitizeResultLink(link) {
    const trimmed = String(link ?? '').replace(/(?:%20|\+)+$/i, '').trim();
    return safeHttpUrl(trimmed) || '';
}
function safeInstanceUrl(raw) {
    const clean = safeHttpUrl(String(raw ?? '').replace(/\/+$/, ''), { httpsOnly: true });
    if (!clean)
        return null;
    try {
        const u = new URL(clean);
        if (u.hostname.endsWith('.onion'))
            return null;
        return u.origin;
    }
    catch {
        return null;
    }
}
function shuffle(arr) {
    const out = arr.slice();
    for (let i = out.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        const tmp = out[i];
        out[i] = out[j];
        out[j] = tmp;
    }
    return out;
}
async function getWorkingSearxngInstances() {
    if (instancesPromise && Date.now() - instancesFetchedAt < instancesTtl)
        return instancesPromise;
    instancesFetchedAt = Date.now();
    instancesTtl = INSTANCES_TTL_MS;
    const pending = (async () => {
        log('[mullvad] Fetching SearXNG instance list from searx.space...\n');
        const t0 = Date.now();
        try {
            const { data } = await axios.get('https://searx.space/data/instances.json', {
                timeout: 3000,
                blockPrivateIps: true,
                maxRedirects: 2,
                maxContentLength: MAX_INSTANCE_JSON_BYTES,
            });
            const map = data && data.instances && typeof data.instances === 'object' ? data.instances : {};
            const urls = [];
            for (const rawUrl of Object.keys(map)) {
                const clean = safeInstanceUrl(rawUrl);
                if (!clean)
                    continue;
                const inst = map[rawUrl];
                // searx.space dropped generator in 2026 so accept git_url or version stamp too
                const isSearxng = inst.generator === 'searxng'
                    || /searxng/i.test(inst.git_url || '')
                    || typeof inst.version === 'string';
                const isOk = inst.http?.status_code === 200 && inst.http?.error === null;
                const works = (inst.timing?.search?.success_percentage ?? 0) > 0;
                if (isSearxng && isOk && works)
                    urls.push(clean);
            }
            log(`[mullvad] Instance list fetched in ${Date.now() - t0}ms — ${urls.length} https clearnet instances\n`);
            if (!urls.length)
                instancesTtl = INSTANCES_FAIL_TTL_MS;
            return urls;
        }
        catch (error) {
            log(`[mullvad] Failed to fetch instance list: ${error.message} — using fallback list\n`);
            instancesTtl = INSTANCES_FAIL_TTL_MS;
            return FALLBACK_INSTANCES.map(safeInstanceUrl).filter(Boolean);
        }
    })();
    instancesPromise = pending;
    return pending;
}
function cleanHtml(text) {
    if (!text)
        return '';
    return text
        .replace(/<\/?[^>]+(>|$)/g, '')
        .replace(/&amp;/g, '&')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/\s+/g, ' ')
        .trim();
}
function parseSearxngResults(html) {
    const out = [];
    let pos = 0;
    for (;;) {
        const start = html.indexOf('<article class="result', pos);
        if (start === -1)
            break;
        const end = html.indexOf('</article>', start);
        if (end === -1)
            break;
        const art = html.slice(start, end);
        pos = end + 10;
        const h3Start = art.indexOf('<h3');
        if (h3Start === -1)
            continue;
        const h3End = art.indexOf('</h3>', h3Start);
        const h3 = h3End === -1 ? art.slice(h3Start) : art.slice(h3Start, h3End);
        const aMatch = /<a\b[^>]*\bhref\s*=\s*(?:"([^"]+)"|'([^']+)')[^>]*>([\s\S]*?)<\/a>/i.exec(h3);
        if (!aMatch)
            continue;
        const link = sanitizeResultLink(aMatch[1] ?? aMatch[2] ?? '');
        if (!link)
            continue;
        const title = cleanHtml(aMatch[3]);
        let snippet = '';
        const pStart = art.indexOf('<p class="content');
        if (pStart !== -1) {
            const pBody = art.indexOf('>', pStart);
            const pEnd = pBody !== -1 ? art.indexOf('</p>', pBody) : -1;
            if (pBody !== -1 && pEnd !== -1)
                snippet = cleanHtml(art.slice(pBody + 1, pEnd));
        }
        let cite = '';
        try {
            cite = new URL(link).hostname;
        }
        catch { }
        out.push({ title, link, snippet, cite });
    }
    return out;
}
async function fetchSearxngPage(query, pageNo, baseUrl, retries = 1, engine = '') {
    const maxRetries = Math.min(retries, 3);
    for (let a = 1; a <= maxRetries + 1; a++) {
        const t0 = Date.now();
        try {
            await assertPublicUrl(baseUrl, { httpsOnly: true });
            log(`[mullvad] POST ${baseUrl}/search query="${query.slice(0, 50)}" page=${pageNo} attempt=${a}/${maxRetries + 1}\n`);
            const form = new URLSearchParams({
                q: query,
                category_general: '1',
                pageno: String(pageNo),
                language: 'auto',
                time_range: '',
                safesearch: '0',
                theme: 'simple',
            });
            if (engine)
                form.set('engines', engine);
            const response = await axios.post(`${baseUrl}/search`, form.toString(), {
                responseType: 'text',
                blockPrivateIps: true,
                maxRedirects: 0,
                maxContentLength: MAX_SEARCH_HTML_BYTES,
                headers: { ...headerconfig, origin: baseUrl, 'content-type': 'application/x-www-form-urlencoded' },
                timeout: 10000,
            });
            const html = response.data;
            if (typeof html !== 'string' || !html)
                return { results: [], hasMore: false, actualResultsOnPage: 0 };
            const results = parseSearxngResults(html);
            const pagenoMatch = /name="pageno"[^>]*value="(\d+)"/.exec(html);
            const hasMore = pagenoMatch
                ? parseInt(pagenoMatch[1], 10) > pageNo
                : (html.includes('Next page') || html.includes('next_page') || html.includes(`value="${pageNo + 1}"`));
            log(`[mullvad] page=${pageNo} done in ${Date.now() - t0}ms — ${results.length} results, hasMore=${hasMore}\n`);
            return { results, hasMore, actualResultsOnPage: results.length };
        }
        catch (error) {
            const status = error.response?.status;
            const fastFail = status === 401 || status === 403 || status === 429 || status === 503 || /blocked private/i.test(error.message);
            if (fastFail || a > maxRetries) {
                log(`[mullvad] ${status === 429 ? 'RATE LIMITED' : 'FAILED'} page=${pageNo} on ${baseUrl}: ${error.message.slice(0, 100)}\n`);
                return { results: [], hasMore: false, actualResultsOnPage: 0 };
            }
            const delay = 1000 * a;
            log(`[mullvad] Retry page=${pageNo} in ${delay}ms (attempt ${a}): ${error.message.slice(0, 80)}\n`);
            await new Promise((r) => setTimeout(r, delay));
        }
    }
    return { results: [], hasMore: false, actualResultsOnPage: 0 };
}
export async function getMullvadLetaResults(query, desiredResultCount = 20, maxPagesToFetch = 5, perPageRetries = 1, engine = 'google') {
    const q = String(query ?? '').trim();
    if (!q)
        return [];
    const engineName = String(engine ?? '').trim();
    const t0 = Date.now();
    log(`[mullvad] getMullvadLetaResults: query="${q.slice(0, 60)}" want=${desiredResultCount} maxPages=${maxPagesToFetch}\n`);
    const instances = await getWorkingSearxngInstances();
    if (!instances.length) {
        log('[mullvad] No working SearXNG instances available.\n');
        return [];
    }
    const normalized = [...new Set(instances.map(safeInstanceUrl).filter(Boolean))];
    const shuffled = shuffle(normalized);
    const max = Math.min(8, shuffled.length);
    const results = [];
    const seen = new Set();
    let tried = 0;
    let extraAfterHit = 0;
    for (let i = 0; i < max; i++) {
        const baseUrl = shuffled[i];
        tried++;
        log(`[mullvad] Selected instance: ${baseUrl} (attempt ${i + 1}/${max})\n`);
        let page = 1;
        let more = true;
        let pages = 0;
        let hit = false;
        while (pages < maxPagesToFetch && more && results.length < desiredResultCount) {
            const pageData = await fetchSearxngPage(q, page, baseUrl, perPageRetries, engineName);
            pages++;
            if (pageData.results.length) {
                hit = true;
                for (let j = 0; j < pageData.results.length; j++) {
                    const item = pageData.results[j];
                    if (item.link && !seen.has(item.link)) {
                        results.push(item);
                        seen.add(item.link);
                        if (results.length >= desiredResultCount) {
                            more = false;
                            break;
                        }
                    }
                }
            }
            if (!pageData.hasMore || pageData.actualResultsOnPage === 0)
                more = false;
            if (more)
                page++;
        }
        if (results.length >= desiredResultCount)
            break;
        if (!hit && results.length === 0)
            continue;
        if (results.length > 0 && extraAfterHit < 2 && i < max - 1) {
            extraAfterHit++;
            continue;
        }
        break;
    }
    const slice = results.slice(0, desiredResultCount);
    log(`[mullvad] DONE query="${q.slice(0, 50)}" — ${slice.length} results in ${Date.now() - t0}ms (tried ${tried} instances)\n`);
    return slice;
}
