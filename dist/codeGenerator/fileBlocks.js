import fs from 'fs';
import path from 'path';
import { PYTHON_BIN } from './sandbox.js';
import { execFileSync } from 'child_process';
import { log } from '../thinking/events.js';
const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
function setSafeFile(map, name, content) {
    if (!name || RESERVED_KEYS.has(name))
        return;
    Object.defineProperty(map, name, { value: content, enumerable: true, writable: true, configurable: true });
}
export const FILE_BLOCK_PROMPT = `\
Output format (parsed automatically; keep exact headers):
For a complete file:
### FILE: filename.ext
\`\`\`language
[complete file contents, no placeholders or truncation]
\`\`\`
For targeted edits to an existing file:
### PATCH: filename.ext
---FIND---
[exact original lines]
---REPLACE---
[replacement lines]
---END---
Rules:
1. Put "### FILE:" and "### PATCH:" at column 0 on their own line.
2. Match filenames and extensions exactly with no stray spaces.
3. Put a language tag after the opening backticks.
4. Emit complete code with no TODOs or omitted sections.
5. Do not wrap the whole reply in an outer fence.
6. Only include brief context if needed; otherwise output blocks only.
7. Use inline SVG for icons/graphics instead of external image URLs.
8. Do not inline base64 images.
9. Use relative paths for local href/src references.`;
export function parseFilesFromResponse(content) {
    const files = {};
    const lines = String(content ?? '').split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
        const hdr = /^###\s+FILE:\s+([a-zA-Z0-9_./@-][a-zA-Z0-9_./@\- ]*?)\s*$/.exec(lines[i]);
        if (!hdr)
            continue;
        const fname = hdr[1].trim();
        let j = i + 1;
        while (j < lines.length && lines[j].trim() === '')
            j++;
        if (j >= lines.length)
            break;
        const open = /^(`{3,})[a-zA-Z0-9_+#.-]*\s*$/.exec(lines[j]);
        if (!open)
            continue;
        const closeRe = new RegExp(`^\`{${open[1].length},}\\s*$`);
        const body = [];
        j++;
        let closed = false;
        while (j < lines.length) {
            if (closeRe.test(lines[j])) {
                closed = true;
                break;
            }
            body.push(lines[j]);
            j++;
        }
        if (closed && fname) {
            setSafeFile(files, fname, body.join('\n') + (body.length ? '\n' : ''));
            i = j;
        }
    }
    if (Object.keys(files).length > 0)
        return files;
    const fallbackA = /```(?:\w+)?\r?\n(?:\/\/\s*|#\s*|---\s*)([a-zA-Z0-9_.-]+)\r?\n([\s\S]*?)```/g;
    let match;
    while ((match = fallbackA.exec(content)) !== null) {
        const fname = match[1].trim();
        if (fname && /\.[a-z]{1,6}$/.test(fname))
            setSafeFile(files, fname, match[2]);
    }
    if (Object.keys(files).length > 0)
        return files;
    const fallbackB = /```([a-zA-Z0-9_.-]+\.[a-z]{1,6})\r?\n([\s\S]*?)```/g;
    while ((match = fallbackB.exec(content)) !== null) {
        setSafeFile(files, match[1].trim(), match[2]);
    }
    return files;
}
function replaceOnceLiteral(src, needle, replacement) {
    return src.replace(needle, () => replacement);
}
export function applyPatchBlocks(content, files) {
    const src = String(content ?? '').replace(/\r\n/g, '\n');
    const patchRegex = /^###\s+PATCH:\s+([a-zA-Z0-9_./@-][a-zA-Z0-9_./@\- ]*?)\s*\n---FIND---\s*\n([\s\S]*?)\n---REPLACE---\s*\n([\s\S]*?)\n---END---/gm;
    let match;
    while ((match = patchRegex.exec(src)) !== null) {
        const fname = match[1].trim();
        if (RESERVED_KEYS.has(fname) || !Object.hasOwn(files, fname))
            continue;
        const findBlock = match[2];
        const replBlock = match[3];
        if (files[fname].includes(findBlock)) {
            setSafeFile(files, fname, replaceOnceLiteral(files[fname], findBlock, replBlock));
            log({ level: 'info', source: 'codeGenerator', msg: `[PATCH] Applied patch to ${fname}` });
        }
        else {
            const trimFind = findBlock.trim();
            if (trimFind && files[fname].includes(trimFind)) {
                setSafeFile(files, fname, replaceOnceLiteral(files[fname], trimFind, replBlock.trim()));
                log({ level: 'info', source: 'codeGenerator', msg: `[PATCH] Applied trimmed patch to ${fname}` });
            }
            else {
                log({ level: 'warn', source: 'codeGenerator', msg: `[PATCH] FIND block not matched in ${fname}, skipping patch` });
            }
        }
    }
    let pos = 0;
    for (;;) {
        const start = src.indexOf('<<<SEARCH\n', pos);
        if (start === -1)
            break;
        const sep = src.indexOf('\n=======\n', start + 10);
        if (sep === -1)
            break;
        const end = src.indexOf('\n>>>REPLACE ', sep + 9);
        if (end === -1)
            break;
        const fnameStart = end + 12;
        let fnameEnd = src.indexOf('\n', fnameStart);
        if (fnameEnd === -1)
            fnameEnd = src.length;
        const searchBlock = src.slice(start + 10, sep).trim();
        const replaceBlock = src.slice(sep + 9, end).trim();
        const fname = src.slice(fnameStart, fnameEnd).trim().split(/\s+/)[0] || '';
        if (fname && !RESERVED_KEYS.has(fname) && searchBlock && Object.hasOwn(files, fname) && files[fname].includes(searchBlock)) {
            setSafeFile(files, fname, replaceOnceLiteral(files[fname], searchBlock, replaceBlock));
            log({ level: 'info', source: 'codeGenerator', msg: `[PATCH] Applied legacy patch to ${fname}` });
        }
        pos = fnameEnd;
    }
    return files;
}
function normCase(p) {
    return process.platform === 'win32' ? p.toLowerCase() : p;
}
function isInsideRoot(root, target) {
    return normCase(target).startsWith(normCase(root) + path.sep);
}
function deepestRealPath(p) {
    let cur = path.resolve(p);
    const missing = [];
    for (;;) {
        try {
            const real = fs.realpathSync(cur);
            return missing.length ? path.join(real, ...missing.reverse()) : real;
        }
        catch {
            const parent = path.dirname(cur);
            if (parent === cur)
                return path.resolve(p);
            missing.push(path.basename(cur));
            cur = parent;
        }
    }
}
export function safeJoin(projectDir, fname) {
    const root = path.resolve(projectDir);
    const name = String(fname ?? '').replace(/\\/g, '/').trim();
    if (!name || /[\0-\x1f\x7f]/.test(name) || path.isAbsolute(name) || /^[a-zA-Z]:/.test(name) || name.startsWith('/')) {
        throw new Error(`unsafe project path rejected: ${fname}`);
    }
    const parts = name.split('/');
    if (parts.some((p) => p === '..' || p === '.' || p === '' || RESERVED_KEYS.has(p))) {
        throw new Error(`unsafe project path rejected: ${fname}`);
    }
    const joined = path.resolve(root, name);
    if (joined === root || !isInsideRoot(root, joined)) {
        throw new Error(`unsafe project path rejected: ${fname}`);
    }
    const realRoot = deepestRealPath(root);
    // inspect every segment so dangling or escaping symlinks cannot sneak writes outside projectDir
    let cur = realRoot;
    for (let i = 0; i < parts.length; i++) {
        cur = path.join(cur, parts[i]);
        let st;
        try {
            st = fs.lstatSync(cur);
        }
        catch {
            break;
        }
        if (st.isSymbolicLink()) {
            let real;
            try {
                real = fs.realpathSync(cur);
            }
            catch {
                throw new Error(`unsafe project path rejected (dangling symlink): ${fname}`);
            }
            if (normCase(real) !== normCase(realRoot) && !isInsideRoot(realRoot, real)) {
                throw new Error(`unsafe project path rejected (symlink escape): ${fname}`);
            }
        }
    }
    const realJoined = deepestRealPath(joined);
    if (normCase(realJoined) === normCase(realRoot) || !isInsideRoot(realRoot, realJoined)) {
        throw new Error(`unsafe project path rejected (symlink escape): ${fname}`);
    }
    return joined;
}
function repairJsonText(input) {
    const out = [];
    let inStr = false;
    for (let i = 0; i < input.length; i++) {
        const ch = input[i];
        if (inStr) {
            if (ch === '\\') {
                out.push(ch);
                if (i + 1 < input.length)
                    out.push(input[++i]);
                continue;
            }
            if (ch === '"') {
                inStr = false;
                out.push(ch);
                continue;
            }
            if (ch === '“' || ch === '”') {
                inStr = false;
                out.push('"');
                continue;
            }
            out.push(ch);
            continue;
        }
        if (ch === '"') {
            inStr = true;
            out.push(ch);
            continue;
        }
        if (ch === '“' || ch === '”') {
            inStr = true;
            out.push('"');
            continue;
        }
        if (ch === '/' && input[i + 1] === '/') {
            while (i < input.length && input[i] !== '\n')
                i++;
            out.push('\n');
            continue;
        }
        if (ch === '/' && input[i + 1] === '*') {
            i += 2;
            while (i < input.length && !(input[i] === '*' && input[i + 1] === '/'))
                i++;
            i++;
            continue;
        }
        if (ch === ',') {
            let j = i + 1;
            while (j < input.length && /\s/.test(input[j]))
                j++;
            if (input[j] === '}' || input[j] === ']')
                continue;
        }
        out.push(ch);
    }
    return out.join('');
}
function balancedObject(text) {
    const start = text.indexOf('{');
    if (start === -1)
        return null;
    let depth = 0;
    let inStr = false;
    for (let i = start; i < text.length; i++) {
        const ch = text[i];
        if (inStr) {
            if (ch === '\\') {
                i++;
                continue;
            }
            if (ch === '"')
                inStr = false;
            continue;
        }
        if (ch === '"') {
            inStr = true;
            continue;
        }
        if (ch === '{')
            depth++;
        else if (ch === '}') {
            depth--;
            if (depth === 0)
                return text.slice(start, i + 1);
        }
    }
    return null;
}
export function parseModelJSON(text) {
    const raw = String(text ?? '');
    const cleaned = raw.replace(/^\s*```[a-z]*\s*\n?/i, '').replace(/\n?\s*```\s*$/i, '').trim();
    if (!cleaned)
        return null;
    const candidates = [];
    const balanced = balancedObject(cleaned);
    if (balanced)
        candidates.push(balanced);
    const first = cleaned.indexOf('{');
    const last = cleaned.lastIndexOf('}');
    if (first !== -1 && last > first)
        candidates.push(cleaned.slice(first, last + 1));
    candidates.push(cleaned);
    for (let i = 0; i < candidates.length; i++) {
        const c = candidates[i];
        for (const attempt of [c, repairJsonText(c)]) {
            try {
                const v = JSON.parse(attempt);
                if (v && typeof v === 'object' && !Array.isArray(v))
                    return v;
            }
            catch { }
        }
    }
    return null;
}
export function checkSyntaxAST(filePath) {
    const abs = path.resolve(String(filePath || ''));
    if (!abs || abs.startsWith('-') || /[\0\r\n]/.test(abs)) {
        return { valid: false, error: `invalid file path: ${filePath}` };
    }
    try {
        if (abs.endsWith('.js') || abs.endsWith('.mjs') || abs.endsWith('.cjs')) {
            execFileSync(process.execPath, ['--check', '--', abs], { stdio: 'pipe', timeout: 15_000 });
        }
        else if (abs.endsWith('.py')) {
            const py = process.env.PYTHON_BIN || PYTHON_BIN;
            // -I + -c prevents cwd module shadowing and argparse flag injection
            if (py) {
                execFileSync(py, ['-I', '-c', 'import py_compile, sys; py_compile.compile(sys.argv[1], doraise=True)', abs], {
                    stdio: 'pipe',
                    timeout: 15_000,
                });
            }
        }
        return { valid: true, error: null };
    }
    catch (e) {
        const err = e;
        return { valid: false, error: err?.stderr ? err.stderr.toString() : e.message };
    }
}
export function detectExternalImages(files) {
    const issues = [];
    const externalImgRe = /src=["']https?:\/\/[^"']+\.(png|jpg|jpeg|gif|webp|ico|bmp)["']/gi;
    const externalBgRe = /url\(["']?https?:\/\/[^"')]+\.(png|jpg|jpeg|gif|webp|ico|bmp)["']?\)/gi;
    const base64Re = /src=["']data:image\/(png|jpg|jpeg|gif|webp);base64,[^"']{50,}["']/gi;
    for (const [fname, content] of Object.entries(files)) {
        let m;
        while ((m = externalImgRe.exec(content)) !== null)
            issues.push({ file: fname, type: 'external_img_tag', match: m[0] });
        while ((m = externalBgRe.exec(content)) !== null)
            issues.push({ file: fname, type: 'external_bg_url', match: m[0] });
        while ((m = base64Re.exec(content)) !== null)
            issues.push({ file: fname, type: 'base64_image', match: m[0].slice(0, 80) + '...' });
    }
    return issues;
}
export function detectBrokenLinks(files) {
    const issues = [];
    const hrefRe = /href=["']([^"'#?]+)["']/gi;
    const srcRe = /src=["']([^"']+)["']/gi;
    const allFileNames = new Set(Object.keys(files).map((f) => path.basename(f)));
    for (const [fname, content] of Object.entries(files)) {
        if (!/\.(html|ejs|css|js|mjs|cjs)$/i.test(fname))
            continue;
        let m;
        while ((m = hrefRe.exec(content)) !== null) {
            const href = m[1];
            if (href.startsWith('http') || href.startsWith('mailto') || href.startsWith('#'))
                continue;
            const base = path.basename(href);
            if (base && !allFileNames.has(base) && !href.startsWith('/api/'))
                issues.push({ file: fname, type: 'broken_href', ref: href });
        }
        while ((m = srcRe.exec(content)) !== null) {
            const src = m[1];
            if (src.startsWith('http') || src.startsWith('data:'))
                continue;
            const base = path.basename(src);
            if (base && /\.(png|jpg|jpeg|gif|webp|ico|bmp)$/i.test(base))
                issues.push({ file: fname, type: 'external_or_missing_img_src', ref: src });
        }
    }
    return issues;
}
export function generateAutomationScript(files, architecture, _task, port = 3000) {
    const serverWaitRetries = 15;
    const apiRoutes = Array.isArray(architecture?.apiRoutes) ? architecture.apiRoutes : [];
    const htmlPages = Array.isArray(architecture?.frontendPages) ? architecture.frontendPages : ['public/index.html'];
    let isEsm = false;
    try {
        isEsm = JSON.parse(files['package.json'] || '{}')?.type === 'module';
    }
    catch { }
    const moduleHead = isEsm
        ? `import http from 'node:http';\nimport assert from 'node:assert';`
        : `const http = require('http');\nconst assert = require('assert');`;
    const firstPostPath = apiRoutes.find((r) => r && typeof r === 'object' && String(r.method || '').toUpperCase() === 'POST')?.path || '/api/data';
    const routeTests = apiRoutes.map((route) => {
        if (typeof route !== 'object' || !route)
            return '';
        const method = String(route.method || 'GET').toUpperCase();
        const rpath = String(route.path || '/');
        const bodyArg = method === 'GET' ? '' : ', {}';
        return `
  await runTest(${JSON.stringify(`Route: ${method} ${rpath}`)}, async () => {
    const res = await httpRequest(${JSON.stringify(method)}, ${JSON.stringify(rpath)}${bodyArg});
    assert(res.statusCode < 500, ${JSON.stringify(`Server error on ${rpath}: `)} + res.statusCode);
    console.log(${JSON.stringify(`  ${method} ${rpath} -> `)} + res.statusCode);
  });`;
    }).join('');
    const pageTests = htmlPages.map((p) => {
        if (typeof p !== 'string')
            return '';
        const urlPath = p.replace(/^public/, '').replace(/index\.html$/, '') || '/';
        return `
  await runTest(${JSON.stringify(`Page: ${urlPath}`)}, async () => {
    const res = await httpRequest('GET', ${JSON.stringify(urlPath)});
    assert(res.statusCode === 200, ${JSON.stringify(`Page not found: ${urlPath} (`)} + res.statusCode + ')');
    const ct = res.headers['content-type'] || '';
    assert(ct.includes('text/html'), ${JSON.stringify(`Wrong content-type for ${urlPath}: `)} + ct);
    console.log(${JSON.stringify(`  GET ${urlPath} -> `)} + res.statusCode + ' OK');
  });`;
    }).join('');
    const formActions = [];
    for (const [fname, content] of Object.entries(files)) {
        if (!fname.endsWith('.html') && !fname.endsWith('.ejs'))
            continue;
        const formRe = /<form[^>]*action=["']([^"']*)["'][^>]*>/gi;
        let m;
        while ((m = formRe.exec(content)) !== null)
            formActions.push(m[1]);
    }
    return `'use strict';
${moduleHead}

const PORT = Number(process.env.PORT || ${port});
const errors = [];
const results = { passed: 0, failed: 0 };

function httpRequest(method, urlPath, body, extraHeaders = {}) {
  return new Promise((resolve) => {
    const bodyStr = body ? JSON.stringify(body) : '';
    const options = {
      hostname: '127.0.0.1',
      port: PORT,
      path: urlPath,
      method: method.toUpperCase(),
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/html,application/json',
        'Content-Length': Buffer.byteLength(bodyStr),
        ...extraHeaders,
      },
      timeout: 8000,
    };
    const req = http.request(options, (res) => {
      let data = '';
      res.on('data', (chunk) => { if (data.length < 2_000_000) data += chunk; });
      res.on('end', () => resolve({ statusCode: res.statusCode, headers: res.headers, body: data }));
    });
    req.on('error', (e) => resolve({ statusCode: 0, headers: {}, body: '', error: e.message }));
    req.on('timeout', () => { req.destroy(); resolve({ statusCode: 0, headers: {}, body: '', error: 'timeout' }); });
    if (bodyStr) req.write(bodyStr);
    req.end();
  });
}

async function runTest(name, fn) {
  try {
    await fn();
    results.passed++;
    console.log(\`  ok \${name}\`);
  } catch (e) {
    results.failed++;
    errors.push(\`FAIL [\${name}]: \${e.message}\`);
    console.error(\`  x \${name}: \${e.message}\`);
  }
}

async function waitForServer(maxRetries = ${serverWaitRetries}) {
  for (let i = 0; i < maxRetries; i++) {
    const res = await httpRequest('GET', '/');
    if (res.statusCode > 0) return true;
    await new Promise((r) => setTimeout(r, 1000));
  }
  return false;
}

function checkHtmlForIssues(html, pageName) {
  const issues = [];
  const externalImgRe = /src=["']https?:\\/\\/[^"']+\\.(png|jpg|jpeg|gif|webp|ico)["']/gi;
  const base64Re = /src=["']data:image\\/(png|jpg|jpeg|gif|webp);base64,/gi;
  let m;
  while ((m = externalImgRe.exec(html)) !== null) issues.push(\`External image URL in \${pageName}: \${m[0].slice(0, 80)}\`);
  while ((m = base64Re.exec(html)) !== null) issues.push(\`Base64 image in \${pageName} (use SVG instead)\`);
  if (!html.includes('<meta name="viewport"')) issues.push(\`Missing viewport meta tag in \${pageName}\`);
  return issues;
}

async function main() {
  const ready = await waitForServer();
  if (!ready) {
    console.error('Server did not start within ${serverWaitRetries}s');
    process.exit(1);
  }
${pageTests}
${routeTests}
  await runTest('Edge: 404 for unknown route', async () => {
    const res = await httpRequest('GET', '/nonexistent_route_that_does_not_exist_abc123');
    assert(res.statusCode === 404, \`Expected 404, got \${res.statusCode}\`);
  });

  await runTest('Edge: XSS payload in query', async () => {
    const res = await httpRequest('GET', '/api/search?q=<script>alert(1)</script>');
    assert(res.statusCode < 500, \`Server crashed on XSS input: \${res.statusCode}\`);
    if ((res.body || '').includes('<script>alert(1)</script>')) errors.push('WARNING: XSS payload reflected unescaped');
  });

  await runTest('Edge: empty body POST', async () => {
    const res = await httpRequest('POST', ${JSON.stringify(firstPostPath)}, {});
    assert(res.statusCode < 500, \`Server crashed on empty POST: \${res.statusCode}\`);
  });

  await runTest('Edge: large payload', async () => {
    const res = await httpRequest('POST', ${JSON.stringify(firstPostPath)}, { data: 'x'.repeat(100000) });
    assert(res.statusCode < 500, \`Server crashed on large payload: \${res.statusCode}\`);
  });

  await runTest('HTML: asset check', async () => {
    const pages = ${JSON.stringify(htmlPages)};
    for (const page of pages) {
      const urlPath = page.replace(/^public/, '').replace(/index\\.html$/, '') || '/';
      const res = await httpRequest('GET', urlPath);
      if (res.statusCode === 200 && res.body) {
        for (const issue of checkHtmlForIssues(res.body, page)) errors.push('HTML ISSUE: ' + issue);
      }
    }
  });

  await runTest('HTML: form actions', async () => {
    const actions = ${JSON.stringify(formActions)};
    for (const action of actions) {
      if (!action || action.startsWith('#') || action.startsWith('http')) continue;
      const res = await httpRequest('POST', action, { test: 'automation' });
      assert(res.statusCode !== 404, \`Form action \${action} returns 404\`);
    }
  });

  await runTest('Concurrency: 10 requests', async () => {
    const responses = await Promise.all(Array.from({ length: 10 }, () => httpRequest('GET', '/')));
    const bad = responses.filter((r) => r.statusCode === 0 || r.statusCode >= 500);
    assert(bad.length === 0, \`\${bad.length}/10 concurrent requests failed\`);
  });

  console.log(\`Passed: \${results.passed}\`);
  console.log(\`Failed: \${results.failed}\`);
  console.log(\`Warnings: \${errors.filter((e) => e.startsWith('WARNING')).length}\`);
  for (const e of errors) console.log('  ' + e);
  process.exit(results.failed === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error('Fatal error:', e);
  process.exit(1);
});
`;
}
