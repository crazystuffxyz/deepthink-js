import axios from './axios.js';
import { JSDOM } from 'jsdom';
import { Readability } from '@mozilla/readability';
import * as cheerio from 'cheerio';
import { assertPublicUrl, safeHttpUrl } from './netGuard.js';
const MAX_CITATION_BYTES = 5 * 1024 * 1024;
function formatDate(date) {
    if (!date)
        return 'n.d.';
    const d = new Date(date);
    return isNaN(d.getTime()) ? 'n.d.' : d.toISOString().split('T')[0];
}
// Readability sometimes picks Wikipedia section headings as bylines
function sanitizeAuthor(raw) {
    const s = String(raw || '').replace(/\s+/g, ' ').trim().replace(/^By\s+/i, '');
    if (!s || s.length > 80)
        return 'Unknown Author';
    if (/^\d+(\.\d+)*\s+[A-Z]/.test(s))
        return 'Unknown Author';
    if (/wikipedia|wikimedia/i.test(s))
        return 'Unknown Author';
    if (/^(the|a|an)\s+(article|page|report|post)$/i.test(s))
        return 'Unknown Author';
    if (/^[a-z0-9]{1,3}$/.test(s))
        return 'Unknown Author';
    return s;
}
// drop login-wall and bot-blocker page titles
function sanitizeTitle(raw) {
    const s = String(raw || '').replace(/\s+/g, ' ').trim();
    if (!s || s.length > 200)
        return 'Untitled';
    const junk = /^(create account|sign in|log in|login|register|access denied|forbidden|page not found|not found|just a moment|attention required|verify you are a human|sorry, you have been blocked|access to this page has been denied|subscribe|membership|unlock|enable javascript|checking your browser|one more step|under maintenance|site is down|error \d{3}|404|403|401|500|welcome|home|homepage|index)$/i;
    if (junk.test(s))
        return 'Untitled';
    const base = s.split(/\s*[|–—-]\s*/)[0].trim();
    return junk.test(base) ? 'Untitled' : s;
}
function formatCitations(data) {
    const { author, title, year, site, url, accessed } = data;
    const a = author === 'Unknown Author' ? '' : author;
    const hasAuthor = a.length > 0;
    return {
        APA: hasAuthor ? `${a} (${year}). *${title}*. ${site}. ${url}` : `${title}. (${year}). ${site}. ${url}`,
        MLA: hasAuthor ? `${a}. "${title}." *${site}*, ${year}, ${url}. Accessed ${accessed}.` : `${title}. *${site}*, ${year}, ${url}. Accessed ${accessed}.`,
        Chicago: hasAuthor ? `${a}. "${title}." *${site}*, ${year}. Accessed ${accessed}. ${url}.` : `${title}. *${site}*, ${year}. Accessed ${accessed}. ${url}.`,
        Harvard: hasAuthor ? `${a}, ${year}. *${title}*, ${site}. Available at: ${url} (Accessed: ${accessed}).` : `${title}, ${year}. ${site}. Available at: ${url} (Accessed: ${accessed}).`,
        Vancouver: hasAuthor ? `${a}. ${title} [Internet]. ${year} [cited ${accessed}]. Available from: ${url}` : `${title} [Internet]. ${year} [cited ${accessed}]. Available from: ${url}`,
        IEEE: hasAuthor ? `${a}, "${title}," *${site}*, ${year}. [Online]. Available: ${url}. [Accessed: ${accessed}].` : `${title}, *${site}*, ${year}. [Online]. Available: ${url}. [Accessed: ${accessed}].`,
        Bluebook: hasAuthor ? `${a}, *${title}*, ${site} (${year}), available at ${url} (last visited ${accessed}).` : `${title}, ${site} (${year}), available at ${url} (last visited ${accessed}).`,
        ACS: hasAuthor ? `${a}. ${title}. ${site} ${year}. ${url} (accessed ${accessed}).` : `${title}. ${site} ${year}. ${url} (accessed ${accessed}).`,
        AMA: hasAuthor ? `${a}. ${title}. ${site}. Published ${year}. Accessed ${accessed}. ${url}` : `${title}. ${site}. Published ${year}. Accessed ${accessed}. ${url}`,
        Turabian: hasAuthor ? `${a}. "${title}." *${site}*, ${year}. Accessed ${accessed}. ${url}.` : `${title}. *${site}*, ${year}. Accessed ${accessed}. ${url}.`,
    };
}
export async function generateCitation(url) {
    if (!url || typeof url !== 'string') {
        return { error: 'Invalid URL provided. URL must be a non-empty string.' };
    }
    const cleanUrl = safeHttpUrl(url);
    if (!cleanUrl) {
        return { error: `Invalid or blocked URL: ${url}` };
    }
    try {
        await assertPublicUrl(cleanUrl);
        const response = await axios.get(cleanUrl, {
            responseType: 'text',
            blockPrivateIps: true,
            maxRedirects: 5,
            maxContentLength: MAX_CITATION_BYTES,
            maxBodyLength: MAX_CITATION_BYTES,
            headers: {
                accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7',
                'accept-language': 'en-US,en;q=0.9',
                dnt: '1',
                priority: 'u=0, i',
                'sec-ch-ua': '"Google Chrome";v="137", "Chromium";v="137", "Not/A)Brand";v="24"',
                'sec-ch-ua-mobile': '?0',
                'sec-ch-ua-platform': '"Windows"',
                'sec-fetch-dest': 'document',
                'sec-fetch-mode': 'navigate',
                'sec-fetch-site': 'none',
                'sec-fetch-user': '?1',
                'upgrade-insecure-requests': '1',
                'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36',
            },
            timeout: 15000,
        });
        const html = response.data;
        if (typeof html !== 'string' || !html) {
            return { error: `Non-HTML or empty response from ${cleanUrl}` };
        }
        const $ = cheerio.load(html);
        const metaAuthor = $('meta[name="author"]').attr('content')
            || $('meta[property="article:author"]').attr('content')
            || $('[class*="author"], [id*="author"], [class*="byline"], [id*="byline"]').first().text().trim()
            || '';
        const metaTitle = $('meta[property="og:title"]').attr('content') || $('title').first().text().trim() || '';
        const metaDate = $('meta[property="article:published_time"]').attr('content')
            || $('meta[name="date"]').attr('content')
            || $('time[datetime]').attr('datetime')
            || null;
        const metaSite = $('meta[property="og:site_name"]').attr('content') || '';
        const metaDesc = $('meta[name="description"]').attr('content') || '';
        $('script, style, iframe, aside, noscript, form, .ads, .advertisement, [aria-hidden="true"]').remove();
        $('img').each((_, img) => {
            const alt = $(img).attr('alt') || 'Image';
            $(img).replaceWith($('<p>').text(`[Image: ${alt}]`));
        });
        const dom = new JSDOM($.html(), { url: cleanUrl });
        const article = new Readability(dom.window.document).parse();
        const author = article?.byline || metaAuthor || 'Unknown Author';
        const title = article?.title || metaTitle || 'Untitled';
        const rawDate = metaDate || article?.publishedTime || null;
        const year = rawDate ? new Date(rawDate).getFullYear() : 'n.d.';
        const finalYear = isNaN(parseInt(year, 10)) ? 'n.d.' : parseInt(year, 10);
        const site = article?.siteName || metaSite || new URL(cleanUrl).hostname;
        const accessed = formatDate(new Date());
        const data = {
            author: sanitizeAuthor(author),
            title: sanitizeTitle(title),
            year: finalYear,
            site: site.replace(/\s+/g, ' ').trim(),
            url: cleanUrl,
            accessed,
            rawDate: rawDate || 'n.d.',
            excerpt: article?.excerpt || metaDesc,
            content: article?.textContent || '',
        };
        return { citations: formatCitations(data), data };
    }
    catch (err) {
        return { error: `Failed to extract citation from ${cleanUrl}: ${err.message}` };
    }
}
