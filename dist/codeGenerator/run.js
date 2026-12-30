import { execFileSync, spawn } from 'child_process';
import crypto from 'crypto';
import http from 'http';
import net from 'net';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { getFetchResults, getSearchResults } from '../internet/interactWithInternet.js';
import { FILE_BLOCK_PROMPT, parseFilesFromResponse, applyPatchBlocks, checkSyntaxAST, detectExternalImages, detectBrokenLinks, generateAutomationScript, parseModelJSON, safeJoin } from './fileBlocks.js';
import { tmpSuffix } from './sandbox.js';
import { compareResults } from './python.js';
import { log } from '../thinking/events.js';
import { classifyComplexityDecision } from '../decision/router.js';
export { compareResults };
const EXCLUDED_DIRS = new Set(['node_modules', 'venv', '.venv', '__pycache__', '.cache', '.npm', 'dist', 'build', '.git']);
const EXCLUDED_FILES = new Set(['.DS_Store', 'Thumbs.db', 'package-lock.json', 'yarn.lock', 'Pipfile.lock']);
const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const NPM_PKG_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i;
function mergeSafeFiles(dst, src) {
    for (const [k, v] of Object.entries(src)) {
        if (!k || RESERVED_KEYS.has(k))
            continue;
        Object.defineProperty(dst, k, { value: v, enumerable: true, writable: true, configurable: true });
    }
}
function filesDigest(files) {
    const h = crypto.createHash('sha256');
    const keys = Object.keys(files).sort();
    for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        h.update(k).update('\0').update(files[k] || '').update('\0');
    }
    return h.digest('hex');
}
function safeChildEnv(port) {
    const env = {
        PATH: process.env.PATH || '',
        NODE_ENV: 'test',
    };
    if (port !== undefined)
        env.PORT = String(port);
    if (process.platform === 'win32') {
        for (const k of ['SystemRoot', 'WINDIR', 'TEMP', 'TMP']) {
            if (process.env[k])
                env[k] = process.env[k];
        }
    }
    return env;
}
function safeRmSync(dir) {
    try {
        if (fs.existsSync(dir))
            fs.rmSync(dir, { recursive: true, force: true });
    }
    catch (e) {
        log({ level: 'warn', source: 'codeGenerator', msg: `[CLEANUP] Could not remove ${dir}: ${e.message}` });
    }
}
function writeProjectFile(projectDir, fname, content) {
    let filePath;
    try {
        filePath = safeJoin(projectDir, fname);
    }
    catch {
        log({ level: 'warn', source: 'codeGenerator', msg: `[SECURITY] Rejected unsafe project path: ${String(fname).slice(0, 120)}` });
        return false;
    }
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    // re-check after mkdir and open with O_NOFOLLOW to close symlink swap race
    try {
        safeJoin(projectDir, fname);
    }
    catch {
        return false;
    }
    const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | (fs.constants.O_NOFOLLOW ?? 0);
    const fd = fs.openSync(filePath, flags, 0o600);
    try {
        fs.writeFileSync(fd, content || '', 'utf-8');
    }
    finally {
        fs.closeSync(fd);
    }
    return true;
}
function parseModelJsonLogged(raw, label) {
    const parsed = parseModelJSON(raw);
    if (!parsed) {
        const snippet = String(raw ?? '').replace(/\s+/g, ' ').slice(0, 160);
        log({ level: 'warn', source: 'codeGenerator', msg: `[${label}] JSON parse failed, snippet: ${snippet}` });
    }
    return parsed;
}
function npmInstallSafe(projectDir) {
    const npmExec = process.env.npm_execpath;
    const env = safeChildEnv();
    if (npmExec && /\.c?js$/i.test(npmExec) && fs.existsSync(npmExec)) {
        execFileSync(process.execPath, [npmExec, 'install', '--ignore-scripts', '--no-audit', '--no-fund'], {
            cwd: projectDir,
            stdio: 'pipe',
            timeout: 120_000,
            env,
        });
        return;
    }
    execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund'], {
        cwd: projectDir,
        stdio: 'pipe',
        timeout: 120_000,
        env,
        shell: process.platform === 'win32',
    });
}
export async function visualVerifyProject(_projectDir, port, opts = {}) {
    const errors = [];
    const overflow = [];
    let pw;
    try {
        const modName = 'playwright';
        pw = await import(modName);
    }
    catch {
        return { ok: false, skipped: true, reason: 'playwright not installed', errors, overflow };
    }
    let browser = null;
    try {
        browser = await pw.chromium.launch({ headless: true });
        const page = await browser.newPage();
        page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
        page.on('console', (m) => { if (m.type() === 'error')
            errors.push(`console: ${m.text()}`); });
        const viewports = opts.viewports || [{ width: 375, height: 812 }, { width: 1280, height: 800 }];
        for (let i = 0; i < viewports.length; i++) {
            const vp = viewports[i];
            await page.setViewportSize(vp);
            await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'domcontentloaded', timeout: 10_000 });
            const wider = await page.evaluate('document.documentElement.scrollWidth > document.documentElement.clientWidth');
            if (wider)
                overflow.push(`${vp.width}x${vp.height}`);
        }
        return { ok: errors.length === 0 && overflow.length === 0, skipped: false, errors, overflow };
    }
    catch (e) {
        return { ok: false, skipped: false, reason: e.message, errors, overflow };
    }
    finally {
        try {
            await browser?.close();
        }
        catch { }
    }
}
export async function fetchPackageDocumentation(callChat, packageNames, opts = {}) {
    if (!packageNames || packageNames.length === 0)
        return {};
    const valid = packageNames.map((p) => String(p || '').trim()).filter((p) => NPM_PKG_RE.test(p) && !p.includes('..'));
    if (!valid.length)
        return {};
    log({ level: 'info', source: 'codeGenerator', msg: `[PKG DOCS] Fetching docs for ${valid.length} packages: ${valid.join(', ')}` });
    const docs = {};
    for (let i = 0; i < valid.length; i++) {
        const pkg = valid[i];
        const encoded = pkg.startsWith('@')
            ? '@' + pkg.slice(1).split('/').map(encodeURIComponent).join('/')
            : encodeURIComponent(pkg);
        const npmUrl = `https://www.npmjs.com/package/${encoded}`;
        let docText = '';
        let searchContext = '';
        try {
            docText = await getFetchResults(npmUrl);
            if (!docText || docText.startsWith('Error:') || docText.length < 100) {
                const results = await getSearchResults(`${pkg} npm package documentation usage examples`, opts);
                if (results && results.length > 0)
                    searchContext = results.slice(0, 3).map((r) => `${r.title}: ${r.snippet}`).join('\n');
            }
        }
        catch {
            try {
                const results = await getSearchResults(`${pkg} npm usage api examples`, opts);
                if (results && results.length > 0)
                    searchContext = results.slice(0, 3).map((r) => `${r.title}: ${r.snippet}`).join('\n');
            }
            catch { }
        }
        const combined = [docText, searchContext].filter(Boolean).join('\n\n');
        if (combined.length > 50) {
            try {
                const r = await callChat([{ role: 'system', content: 'Summarize the install command, import style, main API signatures, and 1-2 short examples from these docs. Max 400 words.' },
                    { role: 'user', content: `Package: ${pkg}\n\nDocs:\n${combined.slice(0, 6000)}` }], false, null, { ...opts, think: false, samplingProfile: 'json' });
                docs[pkg] = (r.content || '').trim();
            }
            catch {
                docs[pkg] = combined.slice(0, 400);
            }
        }
        else {
            docs[pkg] = `Package: ${pkg} (docs unavailable).`;
        }
    }
    return docs;
}
export async function extractPackageList(callChat, task, requirementsSpec, opts = {}) {
    const r = await callChat([{ role: 'system', content: 'List the npm packages needed for this Node.js project.\n' +
                '- Only include real packages you are sure exist on npm.\n' +
                '- Skip Node built-ins (fs, path, http, crypto, etc.).\n' +
                '- Prefer minimal dependencies.\n' +
                'Output JSON only: {"dependencies":["pkg1"],"devDependencies":["pkg2"]}',
        }, { role: 'user', content: `Task: ${task}\n\nSpec: ${JSON.stringify(requirementsSpec, null, 2)}` }], false, null, { ...opts, think: false, samplingProfile: 'json' });
    const parsed = parseModelJsonLogged(r.content, 'PACKAGES');
    if (!parsed)
        return { dependencies: [], devDependencies: [] };
    const clean = (arr) => Array.isArray(arr) ? arr.map(String).filter((p) => NPM_PKG_RE.test(p) && !p.includes('..')) : [];
    return { dependencies: clean(parsed.dependencies), devDependencies: clean(parsed.devDependencies) };
}
async function requirementExpanderAgent(callChat, task, opts) {
    log({ level: 'info', source: 'codeGenerator', msg: '[STEP 1] Expanding requirements...' });
    const r = await callChat([{ role: 'system', content: 'Turn this user prompt into a clear engineering spec.\n' +
                'Cover what it does, how it is built, user flow, security, deployment, missing basics (validation, error handling, mobile fit), and explicit non-goals.\n' +
                'Stack: Node.js + Express backend, static HTML/CSS/JS or EJS frontend. Inline SVG only (no external image URLs or base64).\n' +
                'Output JSON only:\n' +
                '{"expandedSpec":"...","targetAudience":"...","coreFeatures":["..."],"impliedFeatures":["..."],"techConstraints":["..."],"stackDecision":"...","outOfScope":["..."]}',
        }, { role: 'user', content: `User prompt: ${task}` }], false, null, { ...opts, think: false, samplingProfile: 'json' });
    const spec = parseModelJsonLogged(r.content, 'STEP 1');
    if (spec)
        return spec;
    return {
        expandedSpec: task,
        targetAudience: 'general users',
        coreFeatures: [],
        impliedFeatures: [],
        techConstraints: ['Node.js backend', 'SVG-only graphics', 'fullstack'],
        stackDecision: 'Express.js + EJS + vanilla JS',
        outOfScope: [],
    };
}
async function architectureAgent(callChat, task, requirementsSpec, packageDocs, opts) {
    log({ level: 'info', source: 'codeGenerator', msg: '[STEP 2] Architecture planning...' });
    const docsBlock = Object.keys(packageDocs).length
        ? `\nPackage docs:\n${Object.entries(packageDocs).map(([k, v]) => `${k}:\n${v}`).join('\n\n---\n\n')}`
        : '';
    const r = await callChat([{ role: 'system', content: 'Design the file tree, API contract, storage, and worker breakdown so the app runs with `node server.js`.\n' +
                'Stack: Node.js + Express backend, static HTML/CSS/JS or EJS frontend. Inline SVG only. Use better-sqlite3 or JSON files unless an external DB is requested.\n' +
                'Output JSON only:\n' +
                '{"folderStructure":["server.js"],"entryPoint":"server.js","apiRoutes":[{"method":"GET","path":"/api/...","description":"..."}],"frontendPages":["public/index.html"],"stateManagement":"...","databaseStrategy":"...","authStrategy":"...","performanceStrategy":"...","tasksForWorkers":[{"id":1,"label":"...","files":["..."],"description":"..."}]}',
        }, { role: 'user', content: `Task: ${task}\n\nSpec: ${JSON.stringify(requirementsSpec, null, 2)}${docsBlock}` }], false, null, { ...opts, think: true, samplingProfile: 'planning' });
    const arch = parseModelJsonLogged(r.content, 'STEP 2');
    if (arch)
        return arch;
    return {
        folderStructure: ['server.js', 'package.json', 'public/index.html', 'public/style.css', 'public/app.js'],
        entryPoint: 'server.js',
        apiRoutes: [],
        frontendPages: ['public/index.html'],
        stateManagement: 'server-side sessions',
        databaseStrategy: 'JSON file storage',
        authStrategy: 'none',
        performanceStrategy: 'static file serving',
        tasksForWorkers: [
            { id: 1, label: 'Backend', files: ['server.js', 'package.json'], description: 'Express server and API' },
            { id: 2, label: 'Frontend', files: ['public/index.html', 'public/style.css', 'public/app.js'], description: 'UI pages' },
        ],
    };
}
async function projectManagerAgent(callChat, task, architecture, requirementsSpec, opts) {
    log({ level: 'info', source: 'codeGenerator', msg: '[STEP 3] Breaking plan into tickets...' });
    const r = await callChat([{ role: 'system', content: 'Split the architecture into small tickets with dependencies, owner (backend, frontend, database, auth, testing), and testable pass/fail criteria.\n' +
                'Output JSON only:\n' +
                '{"tickets":[{"id":1,"title":"Setup Express server","owner":"backend","priority":"critical","files":["server.js","package.json"],"dependsOn":[],"acceptanceCriteria":["server starts on port 3000","GET / returns 200"]}]}',
        }, { role: 'user', content: `Task: ${task}\n\nArchitecture:\n${JSON.stringify(architecture, null, 2)}\n\nSpec:\n${JSON.stringify(requirementsSpec, null, 2)}` }], false, null, { ...opts, think: false, samplingProfile: 'planning' });
    const pm = parseModelJsonLogged(r.content, 'STEP 3');
    return pm || { tickets: architecture.tasksForWorkers || [] };
}
async function coderWorkerAgent(callChat, task, ticket, existingFiles, architecture, requirementsSpec, packageDocs, opts) {
    const owner = ticket.owner || ticket.label || 'coder';
    log({ level: 'info', source: 'codeGenerator', msg: `[STEP 4] Worker [${owner}]: ${ticket.title || ticket.label}` });
    const existingContext = Object.entries(existingFiles)
        .filter(([f]) => (ticket.files ? ticket.files.some((tf) => f.includes(path.basename(tf))) : true))
        .map(([f, c]) => `\n// ${f}\n${(c || '').slice(0, 2000)}\n`)
        .join('\n\n');
    const docsBlock = Object.keys(packageDocs).length
        ? `\nPackage docs:\n${Object.entries(packageDocs).map(([k, v]) => `${k}: ${v.slice(0, 300)}`).join('\n---\n')}\n`
        : '';
    const r = await callChat([{ role: 'system', content: `Implement your assigned ${owner} ticket exactly as specified. No extra features, no placeholders, no TODOs.\n` +
                `${FILE_BLOCK_PROMPT}\n\n` +
                `Rules:\n` +
                `- Node.js + Express backend, static HTML/CSS/JS or EJS frontend.\n` +
                `- Inline SVG only (no external image URLs or base64 images).\n` +
                `- Serve static assets from /public/ and link only files that exist.\n` +
                `- Use CommonJS require() unless package.json sets "type":"module".\n` +
                `- Use path.join(__dirname, ...) for local data files.\n` +
                `${docsBlock}`,
        }, { role: 'user', content: `Task: ${task}\n\nTicket:\n${JSON.stringify(ticket, null, 2)}\n\nArchitecture:\n${JSON.stringify(architecture, null, 2)}\n\nSpec:\n${JSON.stringify(requirementsSpec, null, 2)}\n\n` +
                (existingContext ? `Existing files:\n${existingContext}\n\n` : '') +
                `Generate the files for this ticket:` }], false, null, { ...opts, think: true, samplingProfile: 'code' });
    const responseContent = r.content || '';
    const next = parseFilesFromResponse(responseContent);
    const merged = applyPatchBlocks(responseContent, { ...existingFiles, ...next });
    const onlyNew = {};
    for (const [k, v] of Object.entries(merged)) {
        if (!RESERVED_KEYS.has(k) && (!Object.hasOwn(existingFiles, k) || merged[k] !== existingFiles[k])) {
            Object.defineProperty(onlyNew, k, { value: v, enumerable: true, writable: true, configurable: true });
        }
    }
    return onlyNew;
}
export async function staticAnalysisAgent(_callChat, files, _task, _opts) {
    log({ level: 'info', source: 'codeGenerator', msg: '[STEP 5] Static analysis...' });
    const issues = [];
    for (const [fname, content] of Object.entries(files)) {
        const ext = path.extname(fname).toLowerCase();
        if (ext !== '.js' && ext !== '.mjs' && ext !== '.cjs' && ext !== '.py')
            continue;
        const tmp = path.join(os.tmpdir(), `lint_${tmpSuffix()}${ext}`);
        try {
            fs.writeFileSync(tmp, content, { encoding: 'utf-8', flag: 'wx', mode: 0o600 });
            const r = checkSyntaxAST(tmp);
            if (!r.valid)
                issues.push({ file: fname, type: 'syntax', error: r.error ?? 'unknown' });
        }
        catch (e) {
            issues.push({ file: fname, type: 'write_error', error: e.message });
        }
        finally {
            try {
                fs.unlinkSync(tmp);
            }
            catch { }
        }
    }
    const imgIssues = detectExternalImages(files);
    const linkIssues = detectBrokenLinks(files);
    issues.push(...imgIssues.map((i) => ({ ...i, type: `asset_${i.type}` })));
    issues.push(...linkIssues.map((i) => ({ ...i, type: `link_${i.type}` })));
    return issues;
}
async function testGenerationAgent(callChat, files, task, architecture, opts) {
    log({ level: 'info', source: 'codeGenerator', msg: '[STEP 6] Generating tests...' });
    const filesSummary = Object.entries(files).map(([f, c]) => `// FILE: ${f}\n${(c || '').slice(0, 1500)}`).join('\n\n---\n\n');
    const apiRoutes = (Array.isArray(architecture.apiRoutes) ? architecture.apiRoutes : []).map((r) => `${r.method || 'GET'} ${r.path || '/'}: ${r.description || ''}`).join('\n');
    let pkgType = 'commonjs';
    try {
        if (JSON.parse(files['package.json'] || '{}')?.type === 'module')
            pkgType = 'module';
    }
    catch { }
    const moduleRule = pkgType === 'module'
        ? '- package.json has "type": "module". Use ESM imports.'
        : '- package.json is CommonJS. Use require().';
    const r = await callChat([{ role: 'system', content: `Write a standalone Node test script named _tests.js using ### FILE: format.\n${FILE_BLOCK_PROMPT}\n` +
                `- Built-ins only: assert, http, fs, path, child_process.\n` +
                `${moduleRule}\n` +
                `- Runs against http://127.0.0.1:\${process.env.PORT || 3000}.\n` +
                `- Print "ALL TESTS PASSED" and exit 0 on pass, exit 1 on failure.\n` +
                `- Test API happy paths, empty/missing/large payloads, XSS/SQLi inputs, HTML 200/content-type, and 404.\n` +
                `- Plain async functions, no jest/mocha.`,
        }, { role: 'user', content: `Task: ${task}\n\nAPI Routes:\n${apiRoutes || '(none)'}\n\nCode:\n${filesSummary}\n\nWrite _tests.js:` }], false, null, { ...opts, think: false, samplingProfile: 'code' });
    const testFiles = parseFilesFromResponse(r.content || '');
    const testEntry = Object.keys(testFiles)[0];
    if (testEntry)
        return { testFile: testEntry, testCode: testFiles[testEntry] };
    const raw = (r.content || '').replace(/^```[a-z]*\n?/i, '').replace(/\n?```$/i, '').trim();
    return raw.length > 10 ? { testFile: '_tests.js', testCode: raw } : null;
}
async function debuggingAgent(callChat, files, errorLog, task, opts) {
    log({ level: 'info', source: 'codeGenerator', msg: `[STEP 7] Debugging ${errorLog.length} issues...` });
    const currentFilesBlock = Object.entries(files).map(([fname, code]) => `\n// FILE: ${fname}\n${(code || '').slice(0, 3000)}\n`).join('\n\n');
    const r = await callChat([{ role: 'system', content: `Fix the root cause of the errors below. Output only changed files.\n${FILE_BLOCK_PROMPT}\n` +
                `- Check relative paths against the folder structure.\n` +
                `- Replace external/base64 images with inline SVG.\n` +
                `- Swap hallucinated npm packages for stdlib or existing deps.\n` +
                `- Prefer ### PATCH: for small edits.`,
        }, { role: 'user', content: `Task: ${task}\n\nErrors:\n${errorLog.join('\n')}\n\nFiles:\n${currentFilesBlock}\n\nFixes:` }], false, null, { ...opts, samplingProfile: 'code' });
    const responseContent = r.content || '';
    const updated = {};
    mergeSafeFiles(updated, files);
    applyPatchBlocks(responseContent, updated);
    mergeSafeFiles(updated, parseFilesFromResponse(responseContent));
    return updated;
}
async function uxDesignAgent(callChat, files, task, requirementsSpec, opts) {
    const htmlCssFiles = Object.entries(files)
        .filter(([f]) => f.endsWith('.html') || f.endsWith('.css') || f.endsWith('.ejs'))
        .map(([f, c]) => `\n// FILE: ${f}\n${(c || '').slice(0, 3000)}\n`)
        .join('\n\n');
    if (!htmlCssFiles)
        return null;
    const audience = requirementsSpec?.targetAudience || 'general users';
    const r = await callChat([{ role: 'system', content: `Review these frontend files for hierarchy, focus/hover/active states, mobile fit, WCAG AA contrast, loading/empty/error states, and inline SVG compliance. Audience: ${audience}.\n` +
                'Output JSON only: {"issues":["..."],"suggestions":["..."],"score":0}',
        }, { role: 'user', content: `Task: ${task}\n\nFiles:\n${htmlCssFiles}` }], false, null, { ...opts, think: false, samplingProfile: 'reasoning' });
    return parseModelJsonLogged(r.content, 'STEP 8/UX');
}
async function securityPerformanceAgent(callChat, files, task, opts) {
    const filesSummary = Object.entries(files).map(([f, c]) => `\n// ${f}\n${(c || '').slice(0, 2000)}\n`).join('\n\n');
    const r = await callChat([{ role: 'system', content: 'Audit these files for XSS, SQLi, CSRF, broken access control, missing headers/rate limits, blocking I/O, N+1 queries, memory leaks, bad deps, external/base64 images, and leaked secrets.\n' +
                'Output JSON only: {"criticalIssues":[{"file":"...","line":"...","type":"security|performance|asset","description":"...","fix":"..."}],"warnings":["..."],"dependencyRisks":["..."],"securityScore":0,"performanceScore":0}',
        }, { role: 'user', content: `Task: ${task}\n\nFiles:\n${filesSummary}` }], false, null, { ...opts, think: false, samplingProfile: 'verify' });
    return parseModelJsonLogged(r.content, 'STEP 9/SEC');
}
async function deploymentAgent(callChat, files, task, _projectDir, opts) {
    const fileList = Object.keys(files).join(', ');
    const r = await callChat([{ role: 'system', content: `Generate deployment files for this Node.js app.\n${FILE_BLOCK_PROMPT}\n` +
                'Include: .env.example (every var explained), multi-stage node:20-alpine Dockerfile (non-root user), docker-compose.yml (restart policy, volumes, healthcheck), .gitignore, and README.md (install, env vars, API examples, troubleshooting).',
        }, { role: 'user', content: `Task: ${task}\n\nProject files: ${fileList}` }], false, null, { ...opts, think: false, samplingProfile: 'code' });
    return parseFilesFromResponse(r.content || '');
}
async function continuousFeedbackAgent(callChat, files, testResults, staticIssues, securityResult, uxResult, userSimResult, _task, iterationNumber, opts) {
    const allIssues = [];
    if (staticIssues?.length)
        allIssues.push(...staticIssues.map((i) => `[STATIC/${i.type?.toUpperCase()}] ${i.file}: ${i.error || i.ref || i.match}`));
    if (securityResult?.criticalIssues?.length) {
        for (const issue of securityResult.criticalIssues)
            allIssues.push(`[SECURITY/${issue.type?.toUpperCase() ?? 'CRITICAL'}] ${issue.file}: ${issue.description} - Fix: ${issue.fix}`);
    }
    if (uxResult?.issues?.length)
        for (const issue of uxResult.issues)
            allIssues.push(`[UX] ${issue}`);
    if (userSimResult?.topBlockers?.length)
        for (const blocker of userSimResult.topBlockers)
            allIssues.push(`[USER_SIM] ${blocker}`);
    if (testResults?.failed > 0 && testResults?.errors?.length)
        for (const err of testResults.errors)
            allIssues.push(`[TEST_FAIL] ${err}`);
    if (!allIssues.length)
        return { files, done: true };
    const currentFilesBlock = Object.entries(files).map(([fname, code]) => `\n// FILE: ${fname}\n${(code || '').slice(0, 2000)}\n`).join('\n\n');
    const r = await callChat([{ role: 'system', content: `Fix the listed issues (pass ${iterationNumber}). Output only files that changed.\n${FILE_BLOCK_PROMPT}\n` +
                '- Replace external or base64 images with inline SVG.\n' +
                '- Fix broken relative paths, security bugs, and failing tests.',
        }, { role: 'user', content: `Issues:\n${allIssues.map((x, n) => `${n + 1}. ${x}`).join('\n')}\n\nFiles:\n${currentFilesBlock}` }], false, null, { ...opts, samplingProfile: 'code' });
    const responseContent = r.content || '';
    const updated = {};
    mergeSafeFiles(updated, files);
    applyPatchBlocks(responseContent, updated);
    mergeSafeFiles(updated, parseFilesFromResponse(responseContent));
    return { files: updated, done: false };
}
function allocatePort() {
    return new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.once('error', reject);
        srv.listen(0, '127.0.0.1', () => {
            const addr = srv.address();
            const port = typeof addr === 'object' && addr ? addr.port : 0;
            srv.close(() => resolve(port));
        });
    });
}
function probeHttp(port) {
    return new Promise((resolve) => {
        const req = http.get({ host: '127.0.0.1', port, path: '/', timeout: 1000 }, (res) => {
            res.resume();
            resolve(true);
        });
        req.on('error', () => resolve(false));
        req.on('timeout', () => { req.destroy(); resolve(false); });
    });
}
async function waitForServer(port, exited, timeoutMs = 15000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (exited())
            return false;
        if (await probeHttp(port))
            return true;
        await new Promise((r) => setTimeout(r, 200));
    }
    return false;
}
async function runFullAutomationTests(projectDir, entryPoint, files, architecture, task, visualVerify = false) {
    let serverProc = null;
    const results = { passed: 0, failed: 0, errors: [], warnings: [] };
    try {
        const port = await allocatePort();
        const automationScript = generateAutomationScript(files, architecture, task, port);
        writeProjectFile(projectDir, '_automation.js', automationScript);
        const entryPath = safeJoin(projectDir, entryPoint || 'server.js');
        const childEnv = safeChildEnv(port);
        let serverExited = false;
        let serverStderr = '';
        serverProc = spawn(process.execPath, [entryPath], {
            cwd: projectDir,
            env: childEnv,
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        serverProc.stdout?.on('data', () => { });
        serverProc.stderr?.on('data', (d) => {
            const msg = d.toString();
            serverStderr = (serverStderr + msg).slice(-4000);
            if (msg.toLowerCase().includes('error') || msg.toLowerCase().includes('failed'))
                results.errors.push(`SERVER STDERR: ${msg.trim()}`);
        });
        serverProc.on('error', (e) => { serverExited = true; results.errors.push(`SERVER SPAWN ERROR: ${e.message}`); });
        serverProc.on('exit', () => { serverExited = true; });
        const ready = await waitForServer(port, () => serverExited);
        if (!ready) {
            const why = `Server not ready on port ${port}${serverExited ? ' (exited early)' : ' (timed out)'}${serverStderr ? `: ${serverStderr.slice(-300).trim()}` : ''}`;
            results.errors.push(why);
            return results;
        }
        const testOutput = await new Promise((resolve) => {
            let out = '';
            let err = '';
            let t;
            const done = (r) => {
                if (t)
                    clearTimeout(t);
                resolve(r);
            };
            const testProc = spawn(process.execPath, ['_automation.js'], { cwd: projectDir, env: childEnv, timeout: 60000 });
            testProc.stdout?.on('data', (c) => { out = (out + c.toString()).slice(-2_000_000); });
            testProc.stderr?.on('data', (c) => { err = (err + c.toString()).slice(-200_000); });
            testProc.on('error', (e) => done({ out, err: err + e.message, exitCode: null }));
            t = setTimeout(() => { try {
                testProc.kill('SIGKILL');
            }
            catch { } }, 60000);
            testProc.on('close', (code) => done({ out, err, exitCode: code }));
        });
        const passMatch = testOutput.out.match(/Passed:\s*(\d+)/);
        const failMatch = testOutput.out.match(/Failed:\s*(\d+)/);
        if (passMatch)
            results.passed = parseInt(passMatch[1], 10);
        if (failMatch)
            results.failed = parseInt(failMatch[1], 10);
        const failLines = testOutput.out.split('\n').filter((l) => l.trim().startsWith('x ') || l.includes('FAIL ['));
        results.errors.push(...failLines);
        if (testOutput.err)
            results.errors.push(`TEST RUNNER STDERR: ${testOutput.err.slice(0, 500)}`);
        if (visualVerify) {
            results.visual = await visualVerifyProject(projectDir, port);
            if (!results.visual.skipped && !results.visual.ok) {
                for (let i = 0; i < results.visual.errors.length; i++)
                    results.errors.push(`VISUAL: ${results.visual.errors[i]}`);
                if (results.visual.overflow.length)
                    results.errors.push(`VISUAL OVERFLOW: ${results.visual.overflow.join(', ')}`);
            }
        }
    }
    catch (e) {
        results.errors.push(`Automation runner error: ${e.message}`);
    }
    finally {
        if (serverProc && serverProc.exitCode === null) {
            try {
                serverProc.kill();
            }
            catch { }
            await new Promise((r) => setTimeout(r, 400));
            if (serverProc.exitCode === null) {
                try {
                    serverProc.kill('SIGKILL');
                }
                catch { }
            }
        }
    }
    return results;
}
async function oracleFixLoop(callChat, files, oracleTrace, opts) {
    const currentFilesBlock = Object.entries(files).map(([fname, code]) => `\n// FILE: ${fname}\n${(code || '').slice(0, 2000)}\n`).join('\n\n');
    const r = await callChat([{ role: 'system', content: `Fix the app so the failing tests pass. Output only changed files.\n${FILE_BLOCK_PROMPT}\n` +
                '- Leave _tests.js and _automation.js alone unless clearly wrong.\n' +
                '- Add missing routes for 404s, error handling/validation for 500s, and inline SVG for asset issues.',
        }, { role: 'user', content: `Files:\n\n${currentFilesBlock}\n\nFailures:\n${oracleTrace}` }], false, null, { ...opts, samplingProfile: 'code' });
    const responseContent = r.content || '';
    const updated = {};
    mergeSafeFiles(updated, files);
    applyPatchBlocks(responseContent, updated);
    mergeSafeFiles(updated, parseFilesFromResponse(responseContent));
    return updated;
}
export async function classifyTaskComplexity(callChat, task, opts = {}) {
    try {
        const decision = await classifyComplexityDecision(task, {
            model: opts.decisionModel,
            provider: opts.decisionProvider,
            signal: opts.signal,
            timeoutMs: 1500,
            maxRetries: 0,
        });
        if (decision && decision.ok === true && decision.backend !== 'heuristic' && decision.fallbackUsed === false) {
            const level = decision.level === 'small' || decision.level === 'medium' || decision.level === 'large' ? decision.level : 'medium';
            return {
                level,
                backend: !!decision.backendNeeded,
                frontend: !!decision.frontend,
                packages: [],
                reason: String(decision.reason || '').slice(0, 120) || `decision model: ${level} task`,
            };
        }
    }
    catch { }
    try {
        const r = await callChat([{ role: 'system', content: 'Classify this Node.js build task as "small" (single file/page, no backend/db/auth), "medium" (multi-file or API/db, not production hardened), or "large" (full-stack with auth/db/sessions or production hardening).\n' +
                    'Output JSON only: {"level":"small|medium|large","backend":true|false,"frontend":true|false,"packages":["..."],"reason":"one line"}' },
            { role: 'user', content: `Task: ${task}` }], false, null, { ...opts, think: false, samplingProfile: 'json' });
        const p = parseModelJsonLogged(r.content, 'GATE/classify');
        if (!p)
            return { level: 'medium', backend: true, frontend: true, packages: [], reason: 'classifier parse failed, defaulting to medium' };
        const level = ['small', 'medium', 'large'].includes(p.level) ? p.level : 'medium';
        return {
            level,
            backend: !!p.backend,
            frontend: !!p.frontend,
            packages: Array.isArray(p.packages) ? p.packages.slice(0, 10) : [],
            reason: String(p.reason || '').slice(0, 120),
        };
    }
    catch {
        return { level: 'medium', backend: true, frontend: true, packages: [], reason: 'classifier failed, defaulting to medium' };
    }
}
export function pipelinePlan(level) {
    switch (level) {
        case 'small':
            return { expand: true, packages: true, docs: false, architecture: false, pm: false, ux: false, security: false, deployment: false, maxBugLoops: 2, maxOracleLoops: 1, maxFeedbackLoops: 1 };
        case 'medium':
            return { expand: true, packages: true, docs: true, architecture: true, pm: false, ux: false, security: false, deployment: false, maxBugLoops: 4, maxOracleLoops: 2, maxFeedbackLoops: 2 };
        case 'large':
        default:
            return { expand: true, packages: true, docs: true, architecture: true, pm: true, ux: true, security: true, deployment: true, maxBugLoops: 6, maxOracleLoops: 3, maxFeedbackLoops: 3 };
    }
}
export async function generateAndRunProject(callChat, task, opts = {}) {
    const thinkingDepth = opts.thinkingDepth ?? 2;
    const projectDir = path.join(os.tmpdir(), `project_gen_${tmpSuffix()}`);
    try {
        let plan;
        if (opts.complexity) {
            plan = pipelinePlan(opts.complexity);
        }
        else {
            const cls = await classifyTaskComplexity(callChat, task, opts);
            plan = pipelinePlan(cls.level);
            log({ level: 'info', source: 'codeGenerator', msg: `[GATE] complexity=${cls.level} (${cls.reason})` });
        }
        const maxBugFixLoops = opts.maxProjectLoops || plan.maxBugLoops;
        const maxOracleLoops = opts.maxOracleLoops || plan.maxOracleLoops;
        const maxFeedbackLoops = opts.maxFeedbackLoops || plan.maxFeedbackLoops;
        const requirementsSpec = await requirementExpanderAgent(callChat, task, opts);
        const expandedTask = requirementsSpec.expandedSpec || task;
        const packageList = await extractPackageList(callChat, expandedTask, requirementsSpec, opts);
        const allPackages = [...(packageList.dependencies || []), ...(packageList.devDependencies || [])];
        const packageDocs = plan.docs ? await fetchPackageDocumentation(callChat, allPackages, opts) : {};
        const architecture = plan.architecture
            ? await architectureAgent(callChat, expandedTask, requirementsSpec, packageDocs, opts)
            : { entryPoint: 'server.js', folderStructure: [], tasksForWorkers: [] };
        let tickets = [];
        if (plan.pm) {
            const projectPlan = await projectManagerAgent(callChat, expandedTask, architecture, requirementsSpec, opts);
            tickets = projectPlan.tickets || architecture.tasksForWorkers || [];
        }
        let files = {};
        const ownerOf = (t) => String(t.owner || t.label || '').toLowerCase();
        const workerGroups = [
            tickets.filter((t) => ownerOf(t).includes('backend') || ownerOf(t).includes('server')),
            tickets.filter((t) => ownerOf(t).includes('frontend') || ownerOf(t).includes('ui')),
            tickets.filter((t) => ownerOf(t).includes('db') || ownerOf(t).includes('database') || ownerOf(t).includes('auth')),
            tickets.filter((t) => !/backend|server|frontend|ui|db|database|auth/.test(ownerOf(t))),
        ].filter((g) => g.length > 0);
        if (!workerGroups.length && !tickets.length) {
            workerGroups.push([{ id: 1, label: 'fullstack', owner: 'fullstack', title: 'Generate complete project', files: architecture.folderStructure || [], description: expandedTask }]);
        }
        for (let i = 0; i < workerGroups.length; i++) {
            const groupResults = await Promise.all(workerGroups[i].map((ticket) => coderWorkerAgent(callChat, expandedTask, ticket, files, architecture, requirementsSpec, packageDocs, opts)
                .catch((e) => { log({ level: 'warn', source: 'codeGenerator', msg: `[WORKER] Ticket ${ticket.id} failed: ${e.message}` }); return {}; })));
            for (let j = 0; j < groupResults.length; j++)
                mergeSafeFiles(files, groupResults[j]);
        }
        if (!Object.keys(files).length) {
            const r = await callChat([{ role: 'system', content: `Generate a full Node.js + Express project.\n\n${FILE_BLOCK_PROMPT}\n- Inline SVG only, no external image URLs.\n- Include package.json.` },
                { role: 'user', content: `Task: ${expandedTask}\n\nArchitecture:\n${JSON.stringify(architecture, null, 2)}` }], false, null, { ...opts, think: thinkingDepth >= 2, samplingProfile: 'code' });
            files = {};
            mergeSafeFiles(files, parseFilesFromResponse(r.content || ''));
            applyPatchBlocks(r.content || '', files);
        }
        if (!Object.hasOwn(files, 'package.json')) {
            const deps = {};
            for (const pkg of (packageList.dependencies || [])) {
                if (!RESERVED_KEYS.has(pkg))
                    deps[pkg] = 'latest';
            }
            files['package.json'] = JSON.stringify({
                name: task.toLowerCase().replace(/[^a-z0-9]/g, '-').slice(0, 50) || 'generated-app',
                version: '1.0.0',
                description: task,
                main: architecture.entryPoint || 'server.js',
                scripts: { start: `node ${architecture.entryPoint || 'server.js'}`, test: 'node _tests.js' },
                dependencies: { express: '^4.18.0', ...deps },
                devDependencies: {},
            }, null, 2);
        }
        fs.mkdirSync(projectDir, { recursive: true, mode: 0o700 });
        let buildCmds = '';
        const runCmds = `node ${architecture.entryPoint || 'server.js'}`;
        for (const [fname, fcontent] of Object.entries(files))
            writeProjectFile(projectDir, fname, fcontent || '');
        let staticIssues = await staticAnalysisAgent(callChat, files, expandedTask, opts);
        try {
            if (fs.existsSync(path.join(projectDir, 'package.json'))) {
                npmInstallSafe(projectDir);
                buildCmds = 'npm install --ignore-scripts';
            }
        }
        catch (e) {
            staticIssues.push({ file: 'package.json', type: 'npm_install_error', error: e.message.slice(0, 200) });
        }
        const testOracle = await testGenerationAgent(callChat, files, expandedTask, architecture, opts);
        if (testOracle?.testCode) {
            const testName = testOracle.testFile || '_tests.js';
            if (writeProjectFile(projectDir, testName, testOracle.testCode))
                mergeSafeFiles(files, { [testName]: testOracle.testCode });
        }
        const automationScript = generateAutomationScript(files, architecture, expandedTask);
        writeProjectFile(projectDir, '_automation.js', automationScript);
        files['_automation.js'] = automationScript;
        let execErrorMsg = '';
        let syntaxPassed = true;
        for (const [fname] of Object.entries(files)) {
            if (fname.startsWith('_'))
                continue;
            let filePath;
            try {
                filePath = safeJoin(projectDir, fname);
            }
            catch {
                continue;
            }
            if (!fs.existsSync(filePath))
                continue;
            const chk = checkSyntaxAST(filePath);
            if (!chk.valid) {
                syntaxPassed = false;
                execErrorMsg += `[Syntax Error in ${fname}]:\n${chk.error}\n\n`;
            }
        }
        if (!syntaxPassed) {
            files = await debuggingAgent(callChat, files, [execErrorMsg], expandedTask, opts);
            for (const [fname, fcontent] of Object.entries(files))
                writeProjectFile(projectDir, fname, fcontent || '');
        }
        for (let i = 1; i <= maxBugFixLoops; i++) {
            let runtimeErr = '';
            try {
                const entryPath = safeJoin(projectDir, architecture.entryPoint || 'server.js');
                const chk = checkSyntaxAST(entryPath);
                if (!chk.valid)
                    runtimeErr = chk.error || 'syntax error';
            }
            catch (e) {
                runtimeErr = e.message || '';
            }
            const allErrors = [
                ...staticIssues.filter((x) => x.type !== 'asset_external_img_tag' && x.type !== 'link_broken_href').map((x) => `[${x.type}] ${x.file}: ${x.error || x.ref || ''}`),
                ...(runtimeErr ? [`[RUNTIME] ${runtimeErr.slice(0, 500)}`] : []),
            ];
            if (!allErrors.length)
                break;
            const before = filesDigest(files);
            files = await debuggingAgent(callChat, files, allErrors, expandedTask, opts);
            for (const [fname, fcontent] of Object.entries(files))
                writeProjectFile(projectDir, fname, fcontent || '');
            if (filesDigest(files) === before) {
                log({ level: 'warn', source: 'codeGenerator', msg: `[STEP 7] debugger made no changes on iteration ${i}: stopping` });
                break;
            }
            staticIssues = await staticAnalysisAgent(callChat, files, expandedTask, opts);
        }
        const uxResult = plan.ux ? await uxDesignAgent(callChat, files, expandedTask, requirementsSpec, opts) : null;
        const securityResult = plan.security ? await securityPerformanceAgent(callChat, files, expandedTask, opts) : null;
        let automationTestResults = { passed: 0, failed: 0, errors: [] };
        try {
            automationTestResults = await runFullAutomationTests(projectDir, architecture.entryPoint || 'server.js', files, architecture, expandedTask, opts.visualVerify === true);
        }
        catch (e) {
            automationTestResults.errors.push(e.message);
        }
        for (let i = 0; i < maxOracleLoops; i++) {
            if (automationTestResults.failed === 0 && automationTestResults.errors.length === 0)
                break;
            files = await oracleFixLoop(callChat, files, automationTestResults.errors.join('\n'), opts);
            for (const [fname, fcontent] of Object.entries(files)) {
                if (fname === '_automation.js')
                    continue;
                writeProjectFile(projectDir, fname, fcontent || '');
            }
            try {
                automationTestResults = await runFullAutomationTests(projectDir, architecture.entryPoint || 'server.js', files, architecture, expandedTask, opts.visualVerify === true);
            }
            catch (e) {
                automationTestResults.errors.push(e.message);
            }
        }
        if (plan.deployment) {
            const deployFiles = await deploymentAgent(callChat, files, expandedTask, projectDir, opts);
            mergeSafeFiles(files, deployFiles);
            for (const [fname, fcontent] of Object.entries(deployFiles))
                writeProjectFile(projectDir, fname, fcontent || '');
        }
        for (let i = 1; i <= maxFeedbackLoops; i++) {
            const currentStaticIssues = await staticAnalysisAgent(callChat, files, expandedTask, opts);
            const { files: updatedFiles, done } = await continuousFeedbackAgent(callChat, files, automationTestResults, currentStaticIssues, securityResult, uxResult, null, expandedTask, i, opts);
            files = updatedFiles;
            for (const [fname, fcontent] of Object.entries(files)) {
                if (fname === '_automation.js')
                    continue;
                writeProjectFile(projectDir, fname, fcontent || '');
            }
            if (done)
                break;
        }
        const finalStaticIssues = await staticAnalysisAgent(callChat, files, expandedTask, opts);
        const remainingImgIssues = finalStaticIssues.filter((i) => i.type?.includes('asset'));
        if (remainingImgIssues.length > 0) {
            files = await debuggingAgent(callChat, files, remainingImgIssues.map((i) => `[ASSET] ${i.file}: ${i.match || i.ref} (replace with inline SVG)`), expandedTask, opts);
            for (const [fname, fcontent] of Object.entries(files)) {
                if (fname === '_automation.js')
                    continue;
                writeProjectFile(projectDir, fname, fcontent || '');
            }
        }
        const finalFilesMap = {};
        for (const [fname] of Object.entries(files)) {
            if (RESERVED_KEYS.has(fname))
                continue;
            if (fname.split(/[/\\]/).some((p) => EXCLUDED_DIRS.has(p)))
                continue;
            if (EXCLUDED_FILES.has(path.basename(fname)))
                continue;
            let finalPath;
            try {
                finalPath = safeJoin(projectDir, fname);
            }
            catch {
                continue;
            }
            if (fs.existsSync(finalPath)) {
                try {
                    Object.defineProperty(finalFilesMap, fname, { value: fs.readFileSync(finalPath, 'utf-8'), enumerable: true, writable: true, configurable: true });
                }
                catch { }
            }
        }
        safeRmSync(projectDir);
        return {
            files: finalFilesMap,
            buildCommands: buildCmds || 'npm install --ignore-scripts',
            runCommands: runCmds,
            success: true,
            automationResults: automationTestResults,
        };
    }
    catch (e) {
        safeRmSync(projectDir);
        log({ level: 'error', source: 'codeGenerator', msg: `[CRITICAL] generateAndRunProject failed: ${e.message}` });
        return { success: false, error: e.message };
    }
}
