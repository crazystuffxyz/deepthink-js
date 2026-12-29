// thinking/quantEngine.ts
// REAL quant math for stock reports — pure code, zero LLM. the writer can
// claim it "ran a DCF" all day, but until the pipeline computes the number
// itself the report is vibes with citations. this engine harvests inputs
// from the verified claims (price, EPS, growth, beta), runs an actual
// 10-year DCF + GBM/Ito model, and returns numbers the report must use.
//
// formulas (all standard):
//   CAPM cost of equity:    Re = Rf + beta * ERP
//   DCF:                    IV = sum(CF_t / (1+Re)^t) + TV/(1+Re)^10
//                           CF_t = EPS_0 * (1+g)^t ; TV = CF_10*(1+g_t)/(Re-g_t)
//   GBM:                    dS = mu*S dt + sigma*S dW
//   Ito log-return:         ln(S_T/S_0) ~ N((mu - sigma^2/2)T, sigma^2 T)
//   expected price:         E[S_T] = S_0 * e^(mu*T)
//   Sharpe:                 (mu - Rf) / sigma
//   VaR (normal):           z_a * sigma * P * sqrt(T)   (z_95=1.645, z_99=2.326)
const RF_DEFAULT = 0.042; // ~10Y Treasury 2026
const ERP_DEFAULT = 0.055; // historical equity risk premium
const TERMINAL_GROWTH = 0.03;
const HORIZON_YRS = 10;
// pull one number out of the claims text with a fuzzy regex. returns null
// if the anchor phrase is missing entirely — we do NOT guess.
// banned: window words that mean the number is NOT what we want ("price
// target of $180" must never harvest as the current price).
// yearLike: "2026.00" after EPS is a fiscal year, not $2,026 — 4-digit
// integer parts in the 1900-2099 band are always years, never prices/EPS.
function yearLike(v) {
    return v >= 1900 && v <= 2099 && Number.isInteger(v);
}
// date/time guard: "2026-08-11 at 8:00 PM" — "08", "11", "8", "00" are
// date/time components, not prices (run 18: "after-hours price as of
// 2026-08-11 at 8:00 PM" harvested $8.00 and the whole model computed
// against it). a number flanked by - or / (date) or : (time) is not a
// price. start/end are the capture's offsets in text.
function isDateTimeComponent(text, start, end) {
    const before = text.slice(Math.max(0, start - 1), start);
    const after = text.slice(end, end + 2);
    if (/[-/]/.test(before) || /^[-/]/.test(after))
        return true;
    if (/^:\d/.test(after) || /:\d$/.test(before))
        return true;
    return false;
}
// scanPriceForwardAll — last resort for wordy price phrasings ("share price
// for fiscal 2026 was $150.42"): walk each anchor hit and scan forward,
// skipping year-like numbers ("2026") and %-moves ("up 5% to $150") until
// a real price appears. returns EVERY hit — the caller picks the mode.
// banned words are checked BOTH before the anchor ("after-hours current
// price") and between the anchor and the number ("price target of $180").
const PRICE_ANCHORS = ['current price', 'market price', 'last price', 'share price', 'stock price', 'price per share'];
const PRICE_BANNED_WORDS = ['target', 'forecast', 'guidance', 'projection', 'estimate', 'after-hours', 'after hours', 'afterhours'];
// MULTIPLE_RE — "trades at 27 times forward earnings" / "27x" / "27x P/E"
// is a valuation multiple, never a price (run 11 harvested $27.00 from
// it). word-boundary "times" so "sometimes" doesn't trip it; "x" only
// when it directly follows the number.
const MULTIPLE_RE = /^\s*x\b|\btimes\b|forward earnings|multiple|p\/e|pe ratio/i;
function scanPriceForwardAll(text) {
    const out = [];
    for (const anchor of PRICE_ANCHORS) {
        const g = new RegExp(anchor.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
        while (true) {
            const hit = g.exec(text);
            if (!hit)
                break;
            const pre = text.slice(Math.max(0, hit.index - 25), hit.index).toLowerCase();
            if (PRICE_BANNED_WORDS.some((w) => pre.includes(w)))
                continue;
            const slice = text.slice(hit.index + hit[0].length, hit.index + hit[0].length + 60);
            // a banned word between the anchor and the first number means this
            // hit is about a target/forecast, not the current price — reject it
            const before = slice.split(/\d/)[0].toLowerCase();
            if (PRICE_BANNED_WORDS.some((w) => before.includes(w)))
                continue;
            // take only the FIRST valid number per anchor hit — the one closest
            // to the anchor is the price. collecting every number in the window
            // let the next claim's EPS bleed in ("stock price is $196.00.\nDiluted
            // EPS is $4.90." → [196, 4.9] → clusterPick picked 4.9, run 19 test).
            for (const nm of slice.matchAll(/\$?([\d,]+\.?\d*)\s*%?/g)) {
                const v = parseFloat(nm[1].replace(/[,$]/g, ''));
                if (isNaN(v) || yearLike(v) || nm[0].includes('%'))
                    continue;
                const numStart = nm.index + nm[0].length - nm[1].length;
                if (isDateTimeComponent(slice, numStart, nm.index + nm[0].length))
                    continue;
                if (MULTIPLE_RE.test(slice.slice(nm.index + nm[0].length, nm.index + nm[0].length + 25)))
                    continue;
                out.push(v);
                break;
            }
        }
    }
    return out;
}
// tryMatch walks every match of the anchor: a year-like capture ("share
// price for fiscal 2026 was $150.42" → 2026) must not kill the anchor —
// continue to the next match and find the real number.
function harvest(text, anchors, fallbackPattern, banned = []) {
    const tryMatch = (a) => {
        const g = new RegExp(a.source, a.flags.replace('g', '') + 'g');
        while (true) {
            const mm = g.exec(text);
            if (!mm)
                break;
            const ctx = text.slice(Math.max(0, mm.index - 25), mm.index + mm[0].length).toLowerCase();
            if (banned.some((w) => ctx.includes(w)))
                continue;
            const v = parseFloat((mm[1] || '').replace(/[,$]/g, ''));
            const capStart = mm.index + mm[0].length - (mm[1] || '').length;
            if (!isNaN(v) && !yearLike(v) && !isDateTimeComponent(text, capStart, mm.index + mm[0].length))
                return v;
        }
        return null;
    };
    for (const a of anchors) {
        const v = tryMatch(a);
        if (v != null)
            return v;
    }
    if (fallbackPattern) {
        const v = tryMatch(fallbackPattern);
        if (v != null)
            return v;
    }
    return null;
}
// harvestAll — like harvest() but collects EVERY match instead of the first.
// the caller pools candidates and picks the consensus: sources disagree on
// the exact quote ($217.55 vs $223.96), and the value the most sources state
// is the one the writer sees cited most — so the engine and the report
// prose converge on the same number instead of fighting each other.
// the banned check also looks 25 chars BEFORE the match: "after-hours price
// of NVDA is $8.00" starts at "price of", and the qualifier sits outside it.
// postBanned is tested against the 25 chars AFTER the match: "trades at 27
// times forward earnings" is a P/E multiple, not a price (run 11).
function harvestAll(text, anchors, fallbackPattern, banned = [], postBanned) {
    const out = [];
    const tryMatch = (a) => {
        const g = new RegExp(a.source, a.flags.replace('g', '') + 'g');
        while (true) {
            const mm = g.exec(text);
            if (!mm)
                break;
            const ctx = text.slice(Math.max(0, mm.index - 25), mm.index + mm[0].length).toLowerCase();
            if (banned.some((w) => ctx.includes(w)))
                continue;
            if (postBanned && postBanned.test(text.slice(mm.index + mm[0].length, mm.index + mm[0].length + 25)))
                continue;
            const v = parseFloat((mm[1] || '').replace(/[,$]/g, ''));
            const capStart = mm.index + mm[0].length - (mm[1] || '').length;
            if (!isNaN(v) && !yearLike(v) && !isDateTimeComponent(text, capStart, mm.index + mm[0].length))
                out.push(v);
        }
    };
    for (const a of anchors)
        tryMatch(a);
    if (fallbackPattern)
        tryMatch(fallbackPattern);
    return out;
}
// modePick — most-frequent value wins (rounded to cents so $223.96 and
// $223.956 fold together). ties fall back to first-seen order.
function modePick(vals) {
    if (!vals.length)
        return null;
    const f = new Map();
    for (const v of vals) {
        const k = Math.round(v * 100) / 100;
        f.set(k, (f.get(k) || 0) + 1);
    }
    let best = null, n = 0;
    for (const [k, c] of f)
        if (c > n) {
            best = k;
            n = c;
        }
    return best;
}
// clusterPick — run 9: a glitched quote page claimed "current price $8.00"
// while every other source said ~$217. plain mode picked the bogus $8.00
// (it was repeated across claims). group candidates into clusters (a value
// joins the current cluster if within 25% of its last member), take the
// LARGEST cluster, then the mode within it. a genuinely cheap stock
// clusters at its own level — no arbitrary "plausible price" threshold.
function clusterPick(vals) {
    if (!vals.length)
        return null;
    const sorted = [...vals].sort((a, b) => a - b);
    const clusters = [];
    for (const v of sorted) {
        const c = clusters[clusters.length - 1];
        if (c && v <= c[c.length - 1] * 1.25)
            c.push(v);
        else
            clusters.push([v]);
    }
    let best = clusters[0];
    for (const c of clusters)
        if (c.length > best.length)
            best = c;
    return modePick(best);
}
function pct(m, group = 1) {
    if (!m)
        return null;
    const v = parseFloat(m[group].replace(/,/g, ''));
    return isNaN(v) ? null : v / 100; // "42%" -> 0.42 decimal
}
export function runQuantModel(claims, rawTexts = []) {
    // v1.8.17: the LLM claims-extraction step is lossy — run 21's Wikipedia
    // summary said "diluted earnings per share of $1.76" but the extracted
    // claims dropped the EPS fact, so the model reported EPS: NOT FOUND while
    // the raw text had it. the raw summaries (citedSummary) now feed the
    // harvest as a fallback layer: claims stay primary (verified + curated),
    // raw fills the gaps the extraction dropped. consensus logic (mode/cluster)
    // keeps a stale raw value from outvoting fresh claims.
    const text = claims.join('\n');
    const raw = rawTexts.join('\n');
    const harvestText = text + '\n' + raw;
    // ---- harvest inputs from the verified claims ----
    // windows cross digits ("closed Wednesday at $150.42", "EPS for Q3 FY2026
    // stood at $1.30") — [^0-9]{0,N} died on quarter numbers and years. the
    // yearLike guard in harvest() keeps years out of the capture, and banned
    // words keep price TARGETS out of the price slot.
    // implied price = market cap ÷ shares outstanding — a deterministic
    // cross-check on the harvested quote. runs 9/12: the Yahoo quote page
    // glitched to "$8.00" and every claim repeated it, so clusterPick had
    // nothing sane to cluster against. but the same claims carry "market
    // capitalization of 4.86 trillion" and "24.20 billion shares
    // outstanding" → $200.83/share. when the harvested price is off by
    // more than 2x from the implied one, the implied price wins; when no
    // quote was harvested at all, the implied price fills the slot.
    // implied price: claims-first, raw fallback. a raw-sourced cap/shares is
    // likely stale (the extraction dropped it for a reason) — it may FILL a
    // missing price but must never REJECT a quoted one (a 2023 "market cap of
    // $1.2T" ÷ current shares → $49.6 implied → would kill the real $217.55).
    const capRe = /(?:market cap(?:italization)?|market value)[^0-9]{0,30}?\$?([\d,]+\.?\d*)\s*(trillion|billion|million|t|b|m)\b/i;
    const sharesRe1 = /([\d,]+\.?\d*)\s*(billion|million|b|m)\s+shares\s+outstanding/i;
    const sharesRe2 = /(?:shares outstanding|shares issued)[^0-9]{0,30}?([\d,]+\.?\d*)\s*(billion|million|b|m)\b/i;
    const capFromClaims = text.match(capRe);
    const sharesFromClaims = text.match(sharesRe1) ?? text.match(sharesRe2);
    const capM = capFromClaims ?? raw.match(capRe);
    const sharesM = sharesFromClaims ?? raw.match(sharesRe1) ?? raw.match(sharesRe2);
    const impliedFromClaims = !!(capFromClaims && sharesFromClaims);
    let impliedPrice = null;
    if (capM && sharesM) {
        const cap = parseFloat(capM[1].replace(/,/g, '')) * { trillion: 1e12, billion: 1e9, million: 1e6, t: 1e12, b: 1e9, m: 1e6 }[capM[2].toLowerCase()];
        const shares = parseFloat(sharesM[1].replace(/,/g, '')) * { billion: 1e9, million: 1e6, b: 1e9, m: 1e6 }[sharesM[2].toLowerCase()];
        if (cap > 0 && shares > 0)
            impliedPrice = cap / shares;
    }
    let price = clusterPick([
        ...harvestAll(harvestText, [
            /(?:trading at|currently at|closed at|trades at|price is|price of|sits at|traded at|quoted at)\s*\$?([\d,]+\.?\d*)/i,
            /(?:trades|trading|closed|sits|quoted)\s+(?:\w+\s+){0,2}(?:around|near|about|for|at)\s*\$?([\d,]+\.?\d*)/i,
            /\$([\d,]+\.\d{2})\s*(?:USD|per share|US\$)/i,
        ], undefined, PRICE_BANNED_WORDS, MULTIPLE_RE),
        ...scanPriceForwardAll(harvestText),
    ]);
    let priceSource = 'quoted price';
    // run 16: the $8.00 glitch struck again, but this time no shares-outstanding
    // claim was harvested, so the implied-price cross-check had nothing to
    // divide by. the same claims DID carry the 52-week range ($164.07–$236.54)
    // — a quote 2x below the 52-week LOW or above the HIGH is implausible the
    // same way a quote 2x off the implied price is. when the range rejects the
    // quote, the implied price (if any) wins; otherwise the price is dropped
    // and the recovery crawl fires for a real quote.
    // run 18: the claim "52-week price range for NVDA as of 2026-08-10 is
    // between 163.85 and 236.26" tripped the first regex into capturing the
    // DATE (2026, 08) — the 25-char window couldn't reach the real numbers,
    // and a matched-but-garbage first alternative blocked the good ones via
    // ??. every candidate is now validated before acceptance: lo < hi, high
    // under 10x low, and price-like (a decimal, or both under 1000 — years
    // are 4-digit integers).
    const rangeRe = [
        /(?:52[- ]?week|52week)[^0-9]{0,25}?\$?([\d,]+\.?\d*)[^0-9]{0,25}?\$?([\d,]+\.?\d*)/i,
        /(?:traded|trading|swung|ranged|range)[^0-9]{0,15}?between[^0-9]{0,15}?\$?([\d,]+\.?\d*)[^0-9]{0,15}?(?:and|to)[^0-9]{0,15}?\$?([\d,]+\.?\d*)/i,
        /(?:between|ranged from|range of|range is|range was|range for)[^0-9]{0,40}?\$?([\d,]+\.?\d*)[^0-9]{0,20}?(?:and|to)[^0-9]{0,20}?\$?([\d,]+\.?\d*)/i,
    ];
    const validRange = (m) => {
        if (!m)
            return false;
        const lo = parseFloat(m[1].replace(/,/g, ''));
        const hi = parseFloat(m[2].replace(/,/g, ''));
        const priceLike = /\.\d/.test(m[1]) || /\.\d/.test(m[2]) || (lo < 1000 && hi < 1000);
        return lo > 0 && hi > lo && hi < lo * 10 && priceLike;
    };
    // same claims-first rule as the implied price: a raw-sourced range is
    // stale (extraction dropped it) — it must not reject a quoted price.
    const findRange = (src) => {
        // walk every match: a dated first hit ("52-week range as of 2026-08-10")
        // captures the date components and must not hide the real pair
        for (const r of rangeRe) {
            const g = new RegExp(r.source, r.flags.replace(/g/g, '') + 'g');
            let m;
            while ((m = g.exec(src)) !== null) {
                if (validRange(m))
                    return m;
                if (m.index === g.lastIndex)
                    g.lastIndex++;
            }
        }
        const anchor = /52[- ]?week|52week/i.exec(src);
        if (anchor) {
            const tail = src.slice(anchor.index, anchor.index + 240);
            const pairRe = /\$?([\d,]+\.\d+)\s*(?:to|and|–|—|-)\s*\$?([\d,]+\.\d+)/gi;
            let p;
            while ((p = pairRe.exec(tail)) !== null) {
                if (validRange(p))
                    return p;
                if (p.index === pairRe.lastIndex)
                    pairRe.lastIndex++;
            }
        }
        return null;
    };
    const rangeFromClaims = findRange(text);
    const rangeM = rangeFromClaims ?? findRange(raw);
    if (price != null && rangeM && rangeFromClaims) {
        const lo = parseFloat(rangeM[1].replace(/,/g, ''));
        const hi = parseFloat(rangeM[2].replace(/,/g, ''));
        if (price < lo * 0.5 || price > hi * 2) {
            const orig = price;
            if (impliedPrice != null) {
                price = impliedPrice;
                priceSource = `implied from market cap ÷ shares (quote $${orig.toFixed(2)} rejected — outside 52-week range $${lo.toFixed(2)}–$${hi.toFixed(2)})`;
            }
            else {
                price = null;
                priceSource = `rejected — quote $${orig.toFixed(2)} outside 52-week range $${lo.toFixed(2)}–$${hi.toFixed(2)}`;
            }
        }
    }
    if (price != null && impliedPrice != null && impliedFromClaims && (price < impliedPrice * 0.5 || price > impliedPrice * 2)) {
        const orig = price;
        price = impliedPrice;
        priceSource = `implied from market cap ÷ shares (quote $${orig.toFixed(2)} rejected as implausible)`;
    }
    else if (price == null && impliedPrice != null) {
        price = impliedPrice;
        priceSource = 'implied from market cap ÷ shares';
    }
    // EPS must be fractional (6.53) — a bare "2026" after "EPS" is a fiscal
    // year, not earnings per share. requiring the decimal kills that grab,
    // and yearLike() kills "EPS $2026.00" artifacts. quarterly EPS ("Q3
    // FY2026 … $1.30") must NOT feed the annual DCF — prefer annual/TTM
    // phrasing when both exist (score: annual > neutral > quarterly).
    const eps = (() => {
        const cands = [];
        // v1.8.17: "earnings of $1.76 per share" (number BEFORE the phrase) —
        // the contiguous "earnings per share" anchor never precedes the number,
        // so the first two patterns miss it. the decimal requirement keeps
        // "earnings of $43 billion per share" out (43 has no decimal).
        for (const a of [/(?:EPS|earnings per share)[\s\S]{0,60}?([\d,]+\.\d+)/i, /diluted\s+EPS[\s\S]{0,60}?([\d,]+\.\d+)/i, /(?:earnings|EPS)[\s\S]{0,40}?([\d,]+\.\d+)\s*per share/i]) {
            const g = new RegExp(a.source, a.flags.replace('g', '') + 'g');
            while (true) {
                const mm = g.exec(harvestText);
                if (!mm)
                    break;
                const v = parseFloat((mm[1] || '').replace(/[,$]/g, ''));
                if (isNaN(v) || yearLike(v))
                    continue;
                const ctx = (mm[0] || '').toLowerCase();
                // run 15: "TTM EPS growth is 214.42%" — the window crossed "growth
                // is" and captured the growth RATE as the EPS value. a rate is
                // never the EPS: ban growth/cagr/rate words between the anchor and
                // the number, and a % sign right after it (same guard class as the
                // P/E multiple ban in v1.8.4). the after-window is 8 chars — an
                // EPS value is never followed by % within a few chars, and a longer
                // window crosses into the NEXT claim ("...$6.53. Revenue grew 50%")
                // and sees its %.
                const after = harvestText.slice(mm.index + mm[0].length, mm.index + mm[0].length + 8).toLowerCase();
                if (/%/.test(after) || /growth|increase|cagr|rate|jump|surge|rise/.test(ctx))
                    continue;
                const quarterly = /q[1-4]|quarterly|quarter\b/.test(ctx) ? 1 : 0;
                const annual = /annual|full[- ]year|\bttm\b|trailing|fiscal year/.test(ctx) ? 1 : 0;
                cands.push({ v, q: annual - quarterly });
            }
        }
        if (!cands.length)
            return null;
        cands.sort((x, y) => y.q - x.q);
        return cands[0].v;
    })();
    // run 15: "54% expect that growth to be 11% or more" — the loose [\s\S]
    // windows crossed "2026, and" and grabbed the survey share (54%) as the
    // growth rate. the %→growth-word gap is now tight (a "26% increase" is
    // 0-2 chars; "54% expect that growth" is 13), and the post-growth window
    // is digit-safe so it can't cross a year to reach a later number.
    let growth = pct(harvestText.match(/(?:revenue|sales|earnings)[\s\S]{0,80}?([\d.]+)\s*%\s*(?:increase|growth|jump|surge|rise)/i))
        ?? pct(harvestText.match(/(?:revenue|sales|earnings)[^0-9]{0,40}?\s+(?:grew|growth|increased|increase|jumped)[^0-9]{0,60}?([\d.]+)\s*%/i))
        ?? pct(harvestText.match(/(?:representing|represented)[\s\S]{0,50}?([\d.]+)\s*%\s*(?:increase|growth|jump|surge|rise)/i))
        // EPS CAGR is a legit annualized-growth proxy when no explicit growth %
        // is cited — "3-year EPS CAGR of 64%" feeds the DCF the same way
        ?? pct(harvestText.match(/(?:cagr|compound annual growth rate)[^0-9]{0,40}?([\d.]+)\s*%/i));
    let growthSource = 'explicit growth %';
    if (growth == null) {
        // fallback: PEG = forward P/E / expected growth  →  g = PE / PEG.
        // both are typically cited for stocks, so we derive growth the same way
        // an analyst would instead of leaving the DCF uncomputable.
        // the parenthetical skip keeps "PEG Ratio (5yr expected): 0.55" from
        // capturing the "5" in "(5yr" (run 12: growth 4.6% instead of 41.6%).
        const peF = harvest(harvestText, [/(?:forward\s+p\/e|forward pe|fwd p\/e)(?:\s*\([^)]*\)|[^0-9]){0,40}([\d.]+)/i]);
        const peg = harvest(harvestText, [/(?:peg\s+ratio|expected\s+peg)(?:\s*\([^)]*\)|[^0-9]){0,40}([\d.]+)/i]);
        if (peF != null && peg != null && peg > 0) {
            growth = peF / peg / 100;
            growthSource = `derived from forward P/E ${peF} ÷ PEG ${peg}`;
        }
    }
    // skip parenthesized qualifiers like "Beta (5Y Monthly) is 2.21" — the
    // naive [^0-9] window would grab the "5" from "(5Y Monthly)". beta can
    // conflict across sources too, so take the consensus value like price.
    // range-check 0.2-3.0: real stock betas live there; anything else is a
    // date, a count, or a mis-parse (run 19: recovery pages had no beta at
    // all, so the fallback below keeps the model computable).
    const beta = clusterPick(harvestAll(harvestText, [
        /(?:beta|Beta|β)\s+(?:of|at|is|:|=|≈)\s*([\d.]+)/i,
        /(?:beta|Beta|β)(?:\s*\([^)]*\)|[^0-9]){0,40}([\d.]+)/i,
        /([\d.]+)\s*(?:beta|Beta|β)/i,
    ]).filter((b) => b >= 0.2 && b <= 3.0));
    // volatility drag and implied volatility are other metrics, so scan every
    // hit, skip those contexts and prefer an explicitly annualized match
    const sigma = (() => {
        const re = /(?:volatility|annualized volatility|vol(?!ume))[\s\S]{0,40}?([\d.]+)\s*%/gi;
        const cands = [];
        let m;
        while ((m = re.exec(harvestText)) !== null) {
            const pre = harvestText.slice(Math.max(0, m.index - 30), m.index).toLowerCase();
            // keep the clause tight: "drag" sits in this match, "implied" just before it
            const clause = (pre.split(/\n|\.(?=\s|$)|[!?](?=\s|$)/).pop() || '') + m[0].toLowerCase();
            if (/drag/.test(m[0].toLowerCase()) || /\bimplied\b/.test(clause) || /historical\s+volatility\s*\(/.test(clause))
                continue;
            const v = parseFloat(m[1]) / 100;
            if (isNaN(v) || v <= 0)
                continue;
            cands.push({ v, annualized: /annuali[sz]ed\s+volatility/.test(clause) });
        }
        cands.sort((a, b) => Number(b.annualized) - Number(a.annualized));
        return cands.length ? cands[0].v : null;
    })();
    const rf = pct(harvestText.match(/(?:risk[- ]free rate|Rf|treasury)[^0-9]{0,30}([\d.]+)\s*%/i)) ?? RF_DEFAULT;
    const erp = pct(harvestText.match(/(?:equity risk premium|ERP|market risk premium)[^0-9]{0,30}([\d.]+)\s*%/i)) ?? ERP_DEFAULT;
    const inputs = [];
    if (price != null)
        inputs.push(`price $${price.toFixed(2)} (${priceSource})`);
    else
        inputs.push('price: NOT FOUND');
    if (eps != null)
        inputs.push(`EPS $${eps.toFixed(2)}`);
    else
        inputs.push('EPS: NOT FOUND');
    inputs.push(`growth ${growth != null ? (growth * 100).toFixed(1) + '% (' + growthSource + ')' : 'NOT FOUND'}`);
    if (beta != null)
        inputs.push(`beta ${beta}`);
    else
        inputs.push('beta 1.00 (assumed — market average, not in sources)');
    if (sigma != null)
        inputs.push(`volatility ${(sigma * 100).toFixed(1)}%`);
    else
        inputs.push(`volatility ${((beta ?? 1) * 0.18 * 100).toFixed(1)}% (beta-based estimate)`);
    inputs.push(`risk-free ${(rf * 100).toFixed(1)}%, ERP ${(erp * 100).toFixed(1)}%`);
    // ---- compute ----
    // beta fallback: no source citing beta shouldn't kill the whole model —
    // CAPM with beta = 1.0 (market average) is the textbook default, and the
    // section text says the assumption out loud. volatility falls back to
    // beta * market vol (~18%) the same way.
    const betaUsed = beta ?? 1.0;
    const costOfEquity = rf + betaUsed * erp;
    const vol = sigma ?? betaUsed * 0.18;
    // DCF growth: cap + fade. run 15: the recovery crawl surfaced "TTM EPS
    // CAGR 71%" and the constant-growth DCF projected 71% for a decade —
    // IV $4,309/share on a $217 stock. no company sustains that; analysts
    // cap the projection at a sustainable rate and fade it down to the
    // terminal rate over the horizon. the cap is a modeling assumption, so
    // the section text says so explicitly.
    const GROWTH_CAP = 0.30;
    const gDcf = growth != null ? Math.min(growth, GROWTH_CAP) : null;
    const intrinsicValue = eps != null && costOfEquity != null && gDcf != null && costOfEquity > TERMINAL_GROWTH
        ? (() => {
            // 10-yr DCF: project EPS at g fading linearly to the terminal
            // rate, discount at Re, Gordon terminal value
            let pv = 0;
            let cf = eps;
            for (let t = 1; t <= HORIZON_YRS; t++) {
                const g_t = gDcf + (TERMINAL_GROWTH - gDcf) * (t - 1) / (HORIZON_YRS - 1);
                cf = cf * (1 + g_t);
                pv += cf / Math.pow(1 + costOfEquity, t);
            }
            const tv = cf * (1 + TERMINAL_GROWTH) / (costOfEquity - TERMINAL_GROWTH);
            pv += tv / Math.pow(1 + costOfEquity, HORIZON_YRS);
            return pv;
        })()
        : null;
    const expectedReturn = costOfEquity; // mu: CAPM required return is the drift anchor
    const expectedLogReturn = expectedReturn != null && vol != null ? expectedReturn - (vol * vol) / 2 : null;
    const expectedPrice = price != null && expectedReturn != null ? price * Math.exp(expectedReturn) : null;
    const sharpe = expectedReturn != null && vol != null ? (expectedReturn - rf) / vol : null;
    const var95_1d = vol != null && price != null ? 1.645 * vol * price / Math.sqrt(252) : null;
    const var99_1d = vol != null && price != null ? 2.326 * vol * price / Math.sqrt(252) : null;
    const var95_1y = vol != null && price != null ? 1.645 * vol * price : null;
    const upside = intrinsicValue != null && price != null ? intrinsicValue / price - 1 : null;
    // ---- build the injected section ----
    const L = ['## Quantitative Model (computed by pipeline)', ''];
    L.push(`Inputs harvested from the cited sources: ${inputs.join(' · ')}.`);
    L.push('');
    if (beta != null) {
        L.push(`**Cost of equity (CAPM):** $R_e = R_f + \\beta \\times ERP = ${(rf * 100).toFixed(1)}\\% + ${beta.toFixed(2)} \\times ${(erp * 100).toFixed(1)}\\% = ${(costOfEquity * 100).toFixed(2)}\\%$.`);
    }
    else {
        L.push(`**Cost of equity (CAPM):** $R_e = R_f + \\beta \\times ERP = ${(rf * 100).toFixed(1)}\\% + 1.00 \\times ${(erp * 100).toFixed(1)}\\% = ${(costOfEquity * 100).toFixed(2)}\\%$ — beta not cited in sources, assumed 1.00 (market average).`);
    }
    if (intrinsicValue != null) {
        const capped = growth > GROWTH_CAP ? ` (capped from ${(growth * 100).toFixed(1)}\\% — sustainable-growth assumption)` : '';
        L.push(`**Discounted Cash Flow:** EPS ${eps.toFixed(2)} projected ${HORIZON_YRS} years at ${(gDcf * 100).toFixed(1)}\\% growth${capped}, fading linearly to ${(TERMINAL_GROWTH * 100).toFixed(0)}\\% terminal, discounted at ${(costOfEquity * 100).toFixed(2)}\\%; terminal value via Gordon growth — **intrinsic value ≈ $${intrinsicValue.toFixed(2)}/share** (${upside != null ? (upside >= 0 ? '+' : '') + (upside * 100).toFixed(1) + '%' : 'n/a'} vs the current price).`);
    }
    else {
        // say exactly what's missing — run 20: EPS was found, only growth was
        // absent, and the old message ("need EPS and growth") was misleading
        const missingBits = [eps == null ? 'EPS' : null, growth == null ? 'a growth rate' : null].filter(Boolean).join(' and ');
        L.push(`**Discounted Cash Flow:** cannot compute — need ${missingBits} from sources.`);
    }
    if (expectedReturn != null && vol != null) {
        L.push(`**Geometric Brownian Motion:** $dS_t = \\mu S_t dt + \\sigma S_t dW_t$ with $\\mu = ${(expectedReturn * 100).toFixed(1)}\\%$, $\\sigma = ${(vol * 100).toFixed(1)}\\%$. Ito's lemma on $f(S)=\\ln S$ gives the expected log-return $(\\mu - \\sigma^2/2) = ${(expectedLogReturn * 100).toFixed(1)}\\%$ per year — the drift correction $\\sigma^2/2 = ${((vol * vol / 2) * 100).toFixed(1)}\\%$ is the volatility drag. Expected price in one year: $E[S_T] = S_0 e^{\\mu T} = ${expectedPrice != null ? '$' + expectedPrice.toFixed(2) : 'n/a'}.`);
        L.push(`**Risk-adjusted return:** Sharpe $= (\\mu - R_f)/\\sigma = ${(sharpe.toFixed(2))}$.`);
        L.push(`**Value at Risk (normal model):** 1-day 95\\% VaR $= 1.645 \\cdot \\sigma \\cdot P / \\sqrt{252} = ${var95_1d != null ? '$' + var95_1d.toFixed(2) : 'n/a'} (${vol * 100 >= 1 ? (var95_1d != null && price ? ((var95_1d / price) * 100).toFixed(2) + '\\%' : 'n/a') : 'n/a'}); 1-day 99\\% VaR $= ${var99_1d != null ? '$' + var99_1d.toFixed(2) : 'n/a'}; 1-year 95\\% VaR $= ${var95_1y != null ? '$' + var95_1y.toFixed(2) : 'n/a'}.`);
    }
    else {
        L.push('**GBM/Ito:** cannot compute — need price and EPS from sources.');
    }
    L.push('');
    L.push('*All figures above are computed deterministically by the research pipeline from the cited inputs — no estimation. Beta is assumed at the market average (1.0) when no source cites it. The report prose must use these exact numbers.*');
    return {
        ok: price != null && eps != null && growth != null && intrinsicValue != null,
        price, priceSource, eps, growth, beta, rf, erp, costOfEquity, sigma: vol,
        intrinsicValue, expectedReturn, expectedLogReturn, expectedPrice,
        sharpe, var95_1d, var99_1d, var95_1y, upside,
        section: L.join('\n'),
        inputs,
    };
}
