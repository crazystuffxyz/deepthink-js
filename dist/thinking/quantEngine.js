const RF_DEFAULT = 0.042;
const ERP_DEFAULT = 0.055;
const TERMINAL_GROWTH = 0.03;
const HORIZON_YRS = 10;
const GROWTH_CAP = 0.30;
function yearLike(v) {
    return v >= 1900 && v <= 2099 && Number.isInteger(v);
}
function isDateTimeComponent(text, start, end) {
    const before = text.slice(Math.max(0, start - 1), start);
    const after = text.slice(end, end + 2);
    if (/[-/]/.test(before) || /^[-/]/.test(after))
        return true;
    return /^:\d/.test(after) || /:\d$/.test(before);
}
function captureBounds(matchText, matchIndex, rawVal) {
    const off = rawVal ? matchText.lastIndexOf(rawVal) : -1;
    const start = matchIndex + (off >= 0 ? off : 0);
    return { start, end: start + rawVal.length };
}
const PRICE_ANCHORS = ['current price', 'market price', 'last price', 'share price', 'stock price', 'price per share'];
const PRICE_BANNED_WORDS = ['target', 'forecast', 'guidance', 'projection', 'estimate', 'after-hours', 'after hours', 'afterhours'];
const MULTIPLE_RE = /^\s*x\b|\btimes\b|forward earnings|multiple|p\/e|pe ratio/i;
function scanPriceForwardAll(text) {
    const out = [];
    for (let i = 0; i < PRICE_ANCHORS.length; i++) {
        const anchor = PRICE_ANCHORS[i];
        const g = new RegExp(anchor.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
        let hit;
        while ((hit = g.exec(text)) !== null) {
            const pre = text.slice(Math.max(0, hit.index - 25), hit.index).toLowerCase();
            if (PRICE_BANNED_WORDS.some((w) => pre.includes(w)))
                continue;
            const slice = text.slice(hit.index + hit[0].length, hit.index + hit[0].length + 60);
            const before = slice.split(/\d/)[0].toLowerCase();
            if (PRICE_BANNED_WORDS.some((w) => before.includes(w)))
                continue;
            for (const nm of slice.matchAll(/\$?([\d,]+\.?\d*)\s*%?/g)) {
                const v = parseFloat(nm[1].replace(/[,$]/g, ''));
                if (isNaN(v) || yearLike(v) || nm[0].includes('%'))
                    continue;
                const { start, end } = captureBounds(nm[0], nm.index ?? 0, nm[1]);
                if (isDateTimeComponent(slice, start, end))
                    continue;
                if (MULTIPLE_RE.test(slice.slice(end, end + 25)))
                    continue;
                out.push(v);
                break;
            }
        }
    }
    return out;
}
function harvest(text, anchors, fallbackPattern, banned = []) {
    const tryMatch = (a) => {
        const g = new RegExp(a.source, a.flags.replace('g', '') + 'g');
        let mm;
        while ((mm = g.exec(text)) !== null) {
            const ctx = text.slice(Math.max(0, mm.index - 25), mm.index + mm[0].length).toLowerCase();
            if (banned.some((w) => ctx.includes(w)))
                continue;
            const rawVal = mm[1] || '';
            const v = parseFloat(rawVal.replace(/[,$]/g, ''));
            const { start, end } = captureBounds(mm[0], mm.index, rawVal);
            if (!isNaN(v) && !yearLike(v) && !isDateTimeComponent(text, start, end))
                return v;
        }
        return null;
    };
    for (let i = 0; i < anchors.length; i++) {
        const v = tryMatch(anchors[i]);
        if (v != null)
            return v;
    }
    return fallbackPattern ? tryMatch(fallbackPattern) : null;
}
function harvestAll(text, anchors, fallbackPattern, banned = [], postBanned) {
    const out = [];
    const tryMatch = (a) => {
        const g = new RegExp(a.source, a.flags.replace('g', '') + 'g');
        let mm;
        while ((mm = g.exec(text)) !== null) {
            const ctx = text.slice(Math.max(0, mm.index - 25), mm.index + mm[0].length).toLowerCase();
            if (banned.some((w) => ctx.includes(w)))
                continue;
            if (postBanned && postBanned.test(text.slice(mm.index + mm[0].length, mm.index + mm[0].length + 25)))
                continue;
            const rawVal = mm[1] || '';
            const v = parseFloat(rawVal.replace(/[,$]/g, ''));
            const { start, end } = captureBounds(mm[0], mm.index, rawVal);
            if (!isNaN(v) && !yearLike(v) && !isDateTimeComponent(text, start, end))
                out.push(v);
        }
    };
    for (let i = 0; i < anchors.length; i++)
        tryMatch(anchors[i]);
    if (fallbackPattern)
        tryMatch(fallbackPattern);
    return out;
}
function modePick(vals) {
    if (!vals.length)
        return null;
    const f = new Map();
    for (let i = 0; i < vals.length; i++) {
        const k = Math.round(vals[i] * 100) / 100;
        f.set(k, (f.get(k) || 0) + 1);
    }
    let best = null;
    let n = 0;
    for (const [k, c] of f) {
        if (c > n) {
            best = k;
            n = c;
        }
    }
    return best;
}
function clusterPick(vals) {
    if (!vals.length)
        return null;
    const sorted = [...vals].sort((a, b) => a - b);
    const clusters = [];
    for (let i = 0; i < sorted.length; i++) {
        const v = sorted[i];
        const c = clusters[clusters.length - 1];
        if (c && v <= c[c.length - 1] * 1.25)
            c.push(v);
        else
            clusters.push([v]);
    }
    let best = clusters[0];
    for (let i = 1; i < clusters.length; i++) {
        if (clusters[i].length > best.length)
            best = clusters[i];
    }
    return modePick(best);
}
function pct(m, group = 1) {
    if (!m)
        return null;
    const v = parseFloat(m[group].replace(/,/g, ''));
    return isNaN(v) ? null : v / 100;
}
function dcfValue(eps, gStart, re, gTerm = TERMINAL_GROWTH) {
    if (re <= gTerm + 0.001)
        return null;
    let pv = 0;
    let cf = eps;
    for (let i = 1; i <= HORIZON_YRS; i++) {
        const gt = gStart + ((gTerm - gStart) * (i - 1)) / (HORIZON_YRS - 1);
        cf *= 1 + gt;
        pv += cf / Math.pow(1 + re, i);
    }
    const tv = (cf * (1 + gTerm)) / (re - gTerm);
    return pv + tv / Math.pow(1 + re, HORIZON_YRS);
}
// deterministic seeded prng so mc percentiles are reproducible across runs
function mulberry32(seed) {
    let a = seed >>> 0;
    return () => {
        a |= 0;
        a = (a + 0x6d2b79f5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}
function simulateGbm1Y(price, mu, sigma, paths = 1000) {
    const rng = mulberry32(20261230);
    const drift = mu - (sigma * sigma) / 2;
    const out = new Float64Array(paths);
    let losses = 0;
    for (let i = 0; i < paths; i += 2) {
        const u1 = Math.max(1e-12, rng());
        const u2 = rng();
        const mag = Math.sqrt(-2 * Math.log(u1));
        const z0 = mag * Math.cos(2 * Math.PI * u2);
        const z1 = mag * Math.sin(2 * Math.PI * u2);
        const s0 = price * Math.exp(drift + sigma * z0);
        out[i] = s0;
        if (s0 < price)
            losses++;
        if (i + 1 < paths) {
            const s1 = price * Math.exp(drift + sigma * z1);
            out[i + 1] = s1;
            if (s1 < price)
                losses++;
        }
    }
    out.sort();
    return {
        p10: out[Math.floor(paths * 0.1)],
        p50: out[Math.floor(paths * 0.5)],
        p90: out[Math.floor(paths * 0.9)],
        pLoss: losses / paths,
        paths,
    };
}
export function runQuantModel(claims, rawTexts = []) {
    const text = claims.join('\n');
    const raw = rawTexts.join('\n');
    const harvestText = text + '\n' + raw;
    const capRe = /(?:market cap(?:italization)?|market value)[^0-9]{0,30}?\$?([\d,]+\.?\d*)\s*(trillion|billion|million|t|b|m)\b/i;
    const sharesRe1 = /([\d,]+\.?\d*)\s*(billion|million|b|m)\s+shares\s+outstanding/i;
    const sharesRe2 = /(?:shares outstanding|shares issued)[^0-9]{0,30}?([\d,]+\.?\d*)\s*(billion|million|b|m)\b/i;
    const capFromClaims = text.match(capRe);
    const sharesFromClaims = text.match(sharesRe1) ?? text.match(sharesRe2);
    const capM = capFromClaims ?? raw.match(capRe);
    const sharesM = sharesFromClaims ?? raw.match(sharesRe1) ?? raw.match(sharesRe2);
    const impliedFromClaims = !!(capFromClaims && sharesFromClaims);
    const scale = { trillion: 1e12, billion: 1e9, million: 1e6, t: 1e12, b: 1e9, m: 1e6 };
    let impliedPrice = null;
    if (capM && sharesM) {
        const cap = parseFloat(capM[1].replace(/,/g, '')) * scale[capM[2].toLowerCase()];
        const shares = parseFloat(sharesM[1].replace(/,/g, '')) * scale[sharesM[2].toLowerCase()];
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
    const findRange = (src) => {
        for (let i = 0; i < rangeRe.length; i++) {
            const r = rangeRe[i];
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
    if (price != null && rangeFromClaims) {
        const lo = parseFloat(rangeFromClaims[1].replace(/,/g, ''));
        const hi = parseFloat(rangeFromClaims[2].replace(/,/g, ''));
        if (price < lo * 0.5 || price > hi * 2) {
            const orig = price;
            if (impliedPrice != null) {
                price = impliedPrice;
                priceSource = `implied from market cap / shares (rejected $${orig.toFixed(2)} outside 52w range $${lo.toFixed(2)}-$${hi.toFixed(2)})`;
            }
            else {
                price = null;
                priceSource = `rejected $${orig.toFixed(2)} outside 52w range $${lo.toFixed(2)}-$${hi.toFixed(2)}`;
            }
        }
    }
    if (price != null && impliedPrice != null && impliedFromClaims && (price < impliedPrice * 0.5 || price > impliedPrice * 2)) {
        const orig = price;
        price = impliedPrice;
        priceSource = `implied from market cap / shares (rejected $${orig.toFixed(2)})`;
    }
    else if (price == null && impliedPrice != null) {
        price = impliedPrice;
        priceSource = 'implied from market cap / shares';
    }
    const eps = (() => {
        const cands = [];
        for (const a of [/(?:EPS|earnings per share)[\s\S]{0,60}?([\d,]+\.\d+)/i, /diluted\s+EPS[\s\S]{0,60}?([\d,]+\.\d+)/i, /(?:earnings|EPS)[\s\S]{0,40}?([\d,]+\.\d+)\s*per share/i]) {
            const g = new RegExp(a.source, a.flags.replace('g', '') + 'g');
            let mm;
            while ((mm = g.exec(harvestText)) !== null) {
                const v = parseFloat((mm[1] || '').replace(/[,$]/g, ''));
                if (isNaN(v) || yearLike(v))
                    continue;
                const ctx = mm[0].toLowerCase();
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
        cands.sort((a, b) => b.q - a.q);
        return cands[0].v;
    })();
    let growth = pct(harvestText.match(/(?:revenue|sales|earnings)[\s\S]{0,80}?([\d.]+)\s*%\s*(?:increase|growth|jump|surge|rise)/i))
        ?? pct(harvestText.match(/(?:revenue|sales|earnings)[^0-9]{0,40}?\s+(?:grew|growth|increased|increase|jumped)[^0-9]{0,60}?([\d.]+)\s*%/i))
        ?? pct(harvestText.match(/(?:representing|represented)[\s\S]{0,50}?([\d.]+)\s*%\s*(?:increase|growth|jump|surge|rise)/i))
        ?? pct(harvestText.match(/(?:cagr|compound annual growth rate)[^0-9]{0,40}?([\d.]+)\s*%/i));
    let growthSource = 'explicit growth %';
    if (growth == null) {
        const peF = harvest(harvestText, [/(?:forward\s+p\/e|forward pe|fwd p\/e)(?:\s*\([^)]*\)|[^0-9]){0,40}([\d.]+)/i]);
        const peg = harvest(harvestText, [/(?:peg\s+ratio|expected\s+peg)(?:\s*\([^)]*\)|[^0-9]){0,40}([\d.]+)/i]);
        if (peF != null && peg != null && peg > 0) {
            growth = peF / peg / 100;
            growthSource = `derived from forward P/E ${peF} / PEG ${peg}`;
        }
    }
    const beta = clusterPick(harvestAll(harvestText, [
        /(?:beta|Beta|β)\s+(?:of|at|is|:|=|≈)\s*([\d.]+)/i,
        /(?:beta|Beta|β)(?:\s*\([^)]*\)|[^0-9]){0,40}([\d.]+)/i,
        /([\d.]+)\s*(?:beta|Beta|β)/i,
    ]).filter((b) => b >= 0.2 && b <= 3.0));
    const sigma = (() => {
        const re = /(?:volatility|annualized volatility|vol(?!ume))[\s\S]{0,40}?([\d.]+)\s*%/gi;
        const cands = [];
        let m;
        while ((m = re.exec(harvestText)) !== null) {
            const pre = harvestText.slice(Math.max(0, m.index - 30), m.index).toLowerCase();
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
    const inputs = [
        price != null ? `price $${price.toFixed(2)} (${priceSource})` : 'price: NOT FOUND',
        eps != null ? `EPS $${eps.toFixed(2)}` : 'EPS: NOT FOUND',
        `growth ${growth != null ? (growth * 100).toFixed(1) + '% (' + growthSource + ')' : 'NOT FOUND'}`,
        beta != null ? `beta ${beta}` : 'beta 1.00 (assumed market average)',
        sigma != null ? `volatility ${(sigma * 100).toFixed(1)}%` : `volatility ${((beta ?? 1) * 0.18 * 100).toFixed(1)}% (beta-based estimate)`,
        `risk-free ${(rf * 100).toFixed(1)}%, ERP ${(erp * 100).toFixed(1)}%`,
    ];
    const betaUsed = beta ?? 1.0;
    const costOfEquity = rf + betaUsed * erp;
    const vol = sigma ?? betaUsed * 0.18;
    const gDcf = growth != null ? Math.min(growth, GROWTH_CAP) : null;
    const intrinsicValue = eps != null && gDcf != null ? dcfValue(eps, gDcf, costOfEquity) : null;
    const expectedReturn = costOfEquity;
    const expectedLogReturn = expectedReturn - (vol * vol) / 2;
    const expectedPrice = price != null ? price * Math.exp(expectedReturn) : null;
    const sharpe = (expectedReturn - rf) / vol;
    const var95_1d = price != null ? (1.645 * vol * price) / Math.sqrt(252) : null;
    const var99_1d = price != null ? (2.326 * vol * price) / Math.sqrt(252) : null;
    const var95_1y = price != null ? 1.645 * vol * price : null;
    const upside = intrinsicValue != null && price != null ? intrinsicValue / price - 1 : null;
    let scenarios = null;
    let sensitivity = null;
    if (eps != null && gDcf != null && intrinsicValue != null) {
        const bear = dcfValue(eps, Math.max(TERMINAL_GROWTH, gDcf - 0.05), costOfEquity + 0.015, Math.max(0.02, TERMINAL_GROWTH - 0.005)) ?? intrinsicValue;
        const bull = dcfValue(eps, Math.min(GROWTH_CAP, gDcf + 0.05), Math.max(TERMINAL_GROWTH + 0.01, costOfEquity - 0.01), TERMINAL_GROWTH + 0.005) ?? intrinsicValue;
        scenarios = { bear, base: intrinsicValue, bull };
        const swings = [
            { input: 'growth (±5pp)', lowIv: dcfValue(eps, Math.max(0, gDcf - 0.05), costOfEquity), highIv: dcfValue(eps, Math.min(GROWTH_CAP, gDcf + 0.05), costOfEquity) },
            { input: 'beta (±0.25)', lowIv: dcfValue(eps, gDcf, rf + (betaUsed + 0.25) * erp), highIv: dcfValue(eps, gDcf, rf + Math.max(0.2, betaUsed - 0.25) * erp) },
            { input: 'ERP (±1pp)', lowIv: dcfValue(eps, gDcf, rf + betaUsed * (erp + 0.01)), highIv: dcfValue(eps, gDcf, rf + betaUsed * Math.max(0.02, erp - 0.01)) },
            { input: 'terminal g (±1pp)', lowIv: dcfValue(eps, gDcf, costOfEquity, Math.max(0.01, TERMINAL_GROWTH - 0.01)), highIv: dcfValue(eps, gDcf, costOfEquity, Math.min(costOfEquity - 0.01, TERMINAL_GROWTH + 0.01)) },
        ];
        sensitivity = swings
            .filter((s) => s.lowIv != null && s.highIv != null)
            .map((s) => ({ input: s.input, lowIv: s.lowIv, highIv: s.highIv, swing: Math.abs(s.highIv - s.lowIv) }))
            .sort((a, b) => b.swing - a.swing);
    }
    const mc = price != null ? simulateGbm1Y(price, expectedReturn, vol, 1000) : null;
    const lines = ['## Quantitative Model (computed by pipeline)', ''];
    lines.push(`Inputs: ${inputs.join(' · ')}.`);
    lines.push('');
    lines.push(beta != null
        ? `**Cost of equity (CAPM):** $R_e = R_f + \\beta \\times ERP = ${(rf * 100).toFixed(1)}\\% + ${beta.toFixed(2)} \\times ${(erp * 100).toFixed(1)}\\% = ${(costOfEquity * 100).toFixed(2)}\\%$.`
        : `**Cost of equity (CAPM):** $R_e = R_f + \\beta \\times ERP = ${(rf * 100).toFixed(1)}\\% + 1.00 \\times ${(erp * 100).toFixed(1)}\\% = ${(costOfEquity * 100).toFixed(2)}\\%$ (beta assumed 1.00).`);
    if (intrinsicValue != null) {
        const capped = growth > GROWTH_CAP ? ` (capped from ${(growth * 100).toFixed(1)}\\%)` : '';
        lines.push(`**Discounted Cash Flow:** EPS ${eps.toFixed(2)} projected ${HORIZON_YRS} years at ${(gDcf * 100).toFixed(1)}\\%${capped}, fading linearly to ${(TERMINAL_GROWTH * 100).toFixed(0)}\\% terminal at ${(costOfEquity * 100).toFixed(2)}\\% discount rate: **intrinsic value ≈ $${intrinsicValue.toFixed(2)}/share** (${upside != null ? (upside >= 0 ? '+' : '') + (upside * 100).toFixed(1) + '%' : 'n/a'} vs price).`);
        if (scenarios) {
            lines.push(`**Scenarios:** bear $${scenarios.bear.toFixed(2)} / base $${scenarios.base.toFixed(2)} / bull $${scenarios.bull.toFixed(2)}.`);
        }
        if (sensitivity && sensitivity.length) {
            lines.push(`**Sensitivity (largest IV swing first):** ${sensitivity.map((s) => `${s.input}: $${s.lowIv.toFixed(2)}-$${s.highIv.toFixed(2)} (swing $${s.swing.toFixed(2)})`).join(' · ')}.`);
        }
    }
    else {
        const missingBits = [eps == null ? 'EPS' : null, growth == null ? 'a growth rate' : null].filter(Boolean).join(' and ');
        lines.push(`**Discounted Cash Flow:** cannot compute (need ${missingBits} from sources).`);
    }
    lines.push(`**Geometric Brownian Motion:** $dS_t = \\mu S_t dt + \\sigma S_t dW_t$ with $\\mu = ${(expectedReturn * 100).toFixed(1)}\\%$, $\\sigma = ${(vol * 100).toFixed(1)}\\%$. Expected log-return $(\\mu - \\sigma^2/2) = ${(expectedLogReturn * 100).toFixed(1)}\\%$ (volatility drag ${((vol * vol / 2) * 100).toFixed(1)}\\%). One-year expected price: ${expectedPrice != null ? '$' + expectedPrice.toFixed(2) : 'n/a'}.`);
    if (mc) {
        lines.push(`**1Y GBM Monte Carlo (${mc.paths} seeded paths):** p10 $${mc.p10.toFixed(2)} / p50 $${mc.p50.toFixed(2)} / p90 $${mc.p90.toFixed(2)}, loss probability ${(mc.pLoss * 100).toFixed(1)}%.`);
    }
    lines.push(`**Risk-adjusted return:** Sharpe $= (\\mu - R_f)/\\sigma = ${sharpe.toFixed(2)}$.`);
    lines.push(`**Value at Risk (normal):** 1-day 95\\% VaR ${var95_1d != null ? '$' + var95_1d.toFixed(2) : 'n/a'}${var95_1d != null && price ? ` (${((var95_1d / price) * 100).toFixed(2)}\\%)` : ''}; 1-day 99\\% VaR ${var99_1d != null ? '$' + var99_1d.toFixed(2) : 'n/a'}; 1-year 95\\% VaR ${var95_1y != null ? '$' + var95_1y.toFixed(2) : 'n/a'}.`);
    lines.push('');
    lines.push('*Computed deterministically in code from cited inputs. Beta defaults to 1.0 when absent.*');
    return {
        ok: price != null && eps != null && growth != null && intrinsicValue != null,
        price,
        priceSource,
        eps,
        growth,
        beta,
        rf,
        erp,
        costOfEquity,
        sigma: vol,
        intrinsicValue,
        expectedReturn,
        expectedLogReturn,
        expectedPrice,
        sharpe,
        var95_1d,
        var99_1d,
        var95_1y,
        upside,
        scenarios,
        sensitivity,
        mc,
        section: lines.join('\n'),
        inputs,
    };
}
