import { exec, execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fetchPublicBuffer, safeHttpUrl } from '../../dist/internet/netGuard.js';

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);

const MAX_FETCH_BYTES = 5 * 1024 * 1024;
const MAX_DIR_ENTRIES = 5000;
const MAX_PIPE_BYTES = 5 * 1024 * 1024;
const MAX_HTTP_TIMEOUT_MS = 60_000;
const SECRET_ENV_RE = /(?:^|_)(?:API_?KEY|TOKEN|SECRET|PASSWORD|PASSWD|COOKIE|AUTH)(?:$|_)/i;
const DANGEROUS_ENV_RE = /^(?:NODE_OPTIONS|PATH|PYTHON_BIN|PYTHONPATH|LD_PRELOAD|LD_LIBRARY_PATH|DYLD_.*|ELECTRON_RUN_AS_NODE|COMSPEC|PATHEXT|HOME|USERPROFILE|APPDATA|TMPDIR|TEMP|TMP|SHELL|OLLAMA_HOST|OLLAMA_API_KEY)$/i;
const SAFE_ENV_WRITE_RE = /^(?:DEEPTHINK_LOG_LEVEL|DEEPTHINK_MODEL|OLLAMA_MODEL|TZ|LANG|DEBUG)$/i;
const GIT_BAD_FLAGS = new Set(['-c', '-C', '--config-env', '--exec', '--upload-pack', '--receive-pack', '--exec-path', '--ext-cmd', '--ext-diff', '--textconv', '--output', '--pager', '--ssh', '--git-dir', '--work-tree', '--template']);
const GIT_BAD_CMDS = new Set(['config', 'alias']);

function safeChildEnv(extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (SECRET_ENV_RE.test(k) || k === 'NODE_OPTIONS') continue;
    env[k] = v;
  }
  return { ...env, ...extra };
}

function minimalScriptEnv() {
  const env = { PATH: process.env.PATH || '' };
  if (process.platform === 'win32') {
    for (const k of ['SystemRoot', 'WINDIR', 'TEMP', 'TMP']) {
      if (process.env[k]) env[k] = process.env[k];
    }
  }
  return env;
}

function normCase(p) {
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

function allowedRoots() {
  const extra = process.env.DEEPTHINK_FS_ROOTS
    ? process.env.DEEPTHINK_FS_ROOTS.split(path.delimiter).map((s) => s.trim()).filter(Boolean)
    : [process.cwd(), os.tmpdir()];
  return extra.map((r) => {
    const abs = path.resolve(r);
    try { return fs.realpathSync(abs); } catch { return abs; }
  });
}

function isWithin(root, target) {
  const nr = normCase(root);
  const nt = normCase(target);
  return nt === nr || nt.startsWith(nr + path.sep);
}

function deepestRealPath(p) {
  let cur = path.resolve(p);
  const missing = [];
  for (;;) {
    try {
      const real = fs.realpathSync(cur);
      return missing.length ? path.join(real, ...missing.reverse()) : real;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return path.resolve(p);
      missing.push(path.basename(cur));
      cur = parent;
    }
  }
}

function assertAllowedPath(filePath, { allowAny = process.env.DEEPTHINK_ALLOW_ANY_FS === '1', rejectSymlinkLeaf = false } = {}) {
  const raw = String(filePath || '');
  if (!raw || raw.includes('\0')) throw new Error('invalid path');
  const abs = path.resolve(raw);
  if (rejectSymlinkLeaf) {
    try {
      if (fs.lstatSync(abs).isSymbolicLink()) throw new Error(`symlink rejected: ${raw}`);
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
  }
  const real = deepestRealPath(abs);
  if (!allowAny && !allowedRoots().some((r) => isWithin(r, real))) {
    throw new Error(`path outside allowed roots: ${raw}`);
  }
  return real;
}

function assertWithinBase(baseDir, file) {
  const raw = String(file || '');
  if (!raw || raw.includes('\0')) throw new Error('invalid script path');
  const root = fs.realpathSync(path.resolve(baseDir));
  const real = fs.realpathSync(path.resolve(root, raw));
  if (!isWithin(root, real)) throw new Error(`script path escapes allowed directory: ${raw}`);
  return real;
}

function dropTx(ctx, filePath) {
  ctx.tx.ops = ctx.tx.ops.filter((t) => !(t.kind === 'write' && t.path === filePath));
}

function missingDirs(dir) {
  const out = [];
  let cur = path.resolve(dir);
  for (;;) {
    if (fs.existsSync(cur)) break;
    out.push(cur);
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return out.reverse();
}

function toInt(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? Math.trunc(v) : null;
  if (typeof v === 'string') {
    const s = v.trim();
    if (!s) return null;
    const n = Number(s);
    return Number.isFinite(n) ? Math.trunc(n) : null;
  }
  return null;
}

function splitArgs(str) {
  const out = [];
  let cur = '';
  let quote = '';
  let has = false;
  for (let i = 0; i < String(str).length; i++) {
    const ch = str[i];
    if (quote) {
      if (ch === quote) quote = '';
      else if (ch === '\\' && quote === '"' && (str[i + 1] === '"' || str[i + 1] === '\\')) cur += str[++i];
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      has = true;
    } else if (/\s/.test(ch)) {
      if (has) { out.push(cur); cur = ''; has = false; }
    } else {
      cur += ch;
      has = true;
    }
  }
  if (has) out.push(cur);
  return out;
}

async function execFileTool(file, argv, { cwd, timeout = 30000, env } = {}) {
  const safeTimeout = Math.max(100, Math.min(Number(timeout) || 30000, 120_000));
  try {
    const { stdout, stderr } = await execFileAsync(file, argv || [], {
      cwd: cwd || os.homedir(),
      timeout: safeTimeout,
      maxBuffer: 20 * 1024 * 1024,
      env: env || minimalScriptEnv(),
      windowsHide: true,
    });
    return { ok: true, stdout: String(stdout).trim(), stderr: String(stderr).trim() };
  } catch (err) {
    return {
      ok: false,
      error: err.message,
      stdout: err.stdout ? String(err.stdout) : '',
      stderr: err.stderr ? String(err.stderr) : '',
    };
  }
}

function pipeTool(file, argv, input, { cwd, timeout = 30000 } = {}) {
  const safeTimeout = Math.max(100, Math.min(Number(timeout) || 30000, 120_000));
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(file, argv || [], { cwd: cwd || os.homedir(), stdio: ['pipe', 'pipe', 'pipe'], env: minimalScriptEnv(), windowsHide: true });
    } catch (e) {
      return resolve({ ok: false, error: e.message, stdout: '', stderr: '' });
    }
    let out = '';
    let err = '';
    let settled = false;
    const finish = (r) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      finish({ ok: false, error: `Timeout after ${safeTimeout}ms`, stdout: out, stderr: err });
    }, safeTimeout);
    child.stdout.on('data', (c) => { if (out.length < MAX_PIPE_BYTES) out += String(c).slice(0, MAX_PIPE_BYTES - out.length); });
    child.stderr.on('data', (c) => { if (err.length < MAX_PIPE_BYTES) err += String(c).slice(0, MAX_PIPE_BYTES - err.length); });
    child.on('error', (e) => finish({ ok: false, error: e.message, stdout: out, stderr: err }));
    child.on('close', (code) => {
      const r = { ok: code === 0, stdout: out.trim(), stderr: err.trim() };
      if (code !== 0) r.error = `exit code ${code}`;
      finish(r);
    });
    try { child.stdin.end(input); } catch {}
  });
}

function psQuote(s) {
  return `'${String(s).replace(/'/g, "''")}'`;
}

function escapeSendKeys(s) {
  return String(s).replace(/[+^%~(){}\[\]]/g, (ch) => `{${ch}}`);
}

function runPs(script, { cwd, timeout = 30000 } = {}) {
  const b64 = Buffer.from(script, 'utf16le').toString('base64');
  return execFileTool('powershell', ['-NoProfile', '-NonInteractive', '-EncodedCommand', b64], { cwd, timeout, env: safeChildEnv() });
}

async function deepthink_shell(args) {
  const { command, cwd, timeout = 30000 } = args;
  if (!command || typeof command !== 'string') return { ok: false, error: 'shell: "command" is required' };
  const safeTimeout = Math.max(100, Math.min(Number(timeout) || 30000, 120_000));
  try {
    const { stdout, stderr } = await execAsync(command, {
      cwd: cwd || os.homedir(),
      timeout: safeTimeout,
      maxBuffer: 20 * 1024 * 1024,
      env: safeChildEnv(),
    });
    return { ok: true, stdout: String(stdout).trim(), stderr: String(stderr).trim() };
  } catch (err) {
    return { ok: false, error: err.message, stdout: err.stdout ? String(err.stdout) : '', stderr: err.stderr ? String(err.stderr) : '' };
  }
}

async function deepthink_powershell(args) {
  const { command, cwd, timeout = 30000 } = args;
  if (!command || typeof command !== 'string') return { ok: false, error: 'powershell: "command" is required' };
  if (process.platform === 'win32') return runPs(command, { cwd, timeout });
  return execFileTool('bash', ['-c', command], { cwd, timeout, env: safeChildEnv() });
}

async function deepthink_js_execute(args, ctx) {
  const { code, state, timeout = 15000 } = args;
  if (typeof code !== 'string') return { ok: false, error: 'js_execute: "code" is required' };
  try {
    const r = await ctx.pool.eval(code, state && typeof state === 'object' ? state : {}, { timeout });
    return r.ok ? { ok: true, result: r.result, output: r.output, state: r.state } : { ok: false, error: r.error, stack: r.stack, state: r.state };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

async function deepthink_cancel(_args, ctx) {
  ctx.cancel.set();
  return { ok: true, cancelled: true };
}

async function deepthink_read_file(args) {
  const { path: filePath, encoding = 'utf8' } = args;
  if (!filePath) return { ok: false, error: 'read_file: "path" is required' };
  try {
    const safe = assertAllowedPath(filePath);
    const content = fs.readFileSync(safe, encoding);
    return { ok: true, content, size: Buffer.byteLength(content, encoding) };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

async function deepthink_write_file(args, ctx) {
  const { path: filePath, content = '', encoding = 'utf8', append = false } = args;
  if (!filePath) return { ok: false, error: 'write_file: "path" is required' };
  try {
    const safe = assertAllowedPath(filePath, { rejectSymlinkLeaf: true });
    const dir = path.dirname(safe);
    const created = missingDirs(dir);
    if (created.length) {
      fs.mkdirSync(dir, { recursive: true });
      for (let i = 0; i < created.length; i++) ctx.tx.record({ kind: 'mkdir', path: created[i] });
    }
    let prev = null;
    let hadPrev = false;
    try { prev = fs.readFileSync(safe); hadPrev = true; } catch {}
    ctx.tx.record({ kind: 'write', path: safe, prev, hadPrev });
    const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | (append ? fs.constants.O_APPEND : fs.constants.O_TRUNC) | (fs.constants.O_NOFOLLOW ?? 0);
    const fd = fs.openSync(safe, flags, 0o600);
    try { fs.writeFileSync(fd, content, encoding); } finally { fs.closeSync(fd); }
    return { ok: true, path: safe, bytes: Buffer.byteLength(content, encoding) };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

async function deepthink_list_dir(args) {
  const { path: dirPath = '.', recursive = false } = args;
  try {
    const safe = assertAllowedPath(dirPath);
    const result = [];
    const walk = (dir, depth) => {
      if (result.length >= MAX_DIR_ENTRIES) return;
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (let i = 0; i < entries.length && result.length < MAX_DIR_ENTRIES; i++) {
        const e = entries[i];
        const full = path.join(dir, e.name);
        result.push({ name: e.name, type: e.isDirectory() ? 'dir' : 'file', path: full, depth });
        if (recursive && e.isDirectory() && !e.isSymbolicLink() && depth < 32) {
          try { walk(full, depth + 1); } catch {}
        }
      }
    };
    walk(safe, 0);
    return { ok: true, entries: result, count: result.length, truncated: result.length >= MAX_DIR_ENTRIES, recursive: !!recursive };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

async function deepthink_create_dir(args, ctx) {
  const { path: dirPath } = args;
  if (!dirPath) return { ok: false, error: 'create_dir: "path" is required' };
  try {
    const safe = assertAllowedPath(dirPath);
    const created = missingDirs(safe);
    if (!created.length) return { ok: true, path: safe, created: false };
    fs.mkdirSync(safe, { recursive: true });
    for (let i = 0; i < created.length; i++) ctx.tx.record({ kind: 'mkdir', path: created[i] });
    return { ok: true, path: safe, created: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

async function deepthink_delete_file(args, ctx) {
  const { path: filePath } = args;
  if (!filePath) return { ok: false, error: 'delete_file: "path" is required' };
  try {
    const safe = assertAllowedPath(filePath, { rejectSymlinkLeaf: true });
    let prev = null;
    let hadPrev = false;
    try { prev = fs.readFileSync(safe); hadPrev = true; } catch {}
    ctx.tx.record({ kind: 'delete', path: safe, prev, hadPrev });
    fs.unlinkSync(safe);
    return { ok: true, path: safe };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

async function deepthink_copy_file(args, ctx) {
  const { src, dest } = args;
  if (!src || !dest) return { ok: false, error: 'copy_file: "src" and "dest" are required' };
  try {
    const safeSrc = assertAllowedPath(src);
    const safeDest = assertAllowedPath(dest, { rejectSymlinkLeaf: true });
    let prev = null;
    let hadPrev = false;
    try { prev = fs.readFileSync(safeDest); hadPrev = true; } catch {}
    ctx.tx.record({ kind: 'write', path: safeDest, prev, hadPrev });
    fs.copyFileSync(safeSrc, safeDest);
    return { ok: true, src: safeSrc, dest: safeDest };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

async function deepthink_rollback(_args, ctx) {
  const undone = await ctx.tx.rollback();
  return { ok: true, undone: undone.length, remaining: ctx.tx.ops.length };
}

function scoreUrl(url) {
  let score = 50;
  let host = '';
  try { host = new URL(url).hostname.toLowerCase(); } catch { return score; }
  const hostMatches = (d) => (d.startsWith('.') ? host.endsWith(d) || host.includes(d + '.') : host === d || host.endsWith('.' + d));
  for (const d of ['wikipedia.org', 'github.com', '.gov', '.edu', 'arxiv.org', 'developer.mozilla.org', 'w3.org', 'stackoverflow.com', 'mozilla.org', 'ietf.org', 'w3schools.com', 'npmjs.com']) {
    if (hostMatches(d)) score += 20;
  }
  for (const d of ['fiverr.com', 'pinterest.com', 'quora.com', 'instagram.com', 'facebook.com', 'twitter.com', 'x.com', 'tiktok.com']) {
    if (hostMatches(d)) score -= 25;
  }
  const lower = url.toLowerCase();
  for (const d of ['clickbait', 'coupon', 'deals', 'spam']) {
    if (lower.includes(d)) score -= 25;
  }
  return score;
}

async function fetchUrlText(url) {
  const res = await fetchPublicBuffer(url, {
    maxBytes: MAX_FETCH_BYTES,
    timeoutMs: 10_000,
    maxRedirects: 5,
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36',
      Accept: 'text/html,application/xhtml+xml,*/*',
      'Accept-Encoding': 'gzip, deflate, br',
    },
  });
  return res.data.toString('utf8');
}

async function searchViaDuckDuckGo(query, maxResults) {
  const html = await fetchUrlText(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`);
  const urlRegex = /<a class="result__a"[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/g;
  const snippetRegex = /<a class="result__snippet"[^>]*>([\s\S]*?)<\/a>/g;
  const urls = [];
  let m;
  while ((m = urlRegex.exec(html)) && urls.length < maxResults * 2) {
    const raw = m[1].replace(/\/\/duckduckgo\.com\/l\/\?uddg=/, '').replace(/&rut=.*/, '');
    let url = raw;
    try { url = decodeURIComponent(raw); } catch {}
    const clean = safeHttpUrl(url);
    if (clean) urls.push({ url: clean, title: m[2].replace(/<[^>]*>/g, '').trim() });
  }
  const snippets = [];
  while ((m = snippetRegex.exec(html))) snippets.push(m[1].replace(/<[^>]*>/g, '').trim());
  return urls
    .map((u, i) => ({ ...u, snippet: snippets[i] || '', rating: scoreUrl(u.url) }))
    .sort((a, b) => b.rating - a.rating)
    .slice(0, maxResults);
}

async function deepthink_web_search(args) {
  const { query, maxResults = 8 } = args;
  if (!query) return { ok: false, error: 'web_search: "query" is required' };
  const cap = Math.min(Math.max(1, maxResults), 10);
  let results = [];
  try {
    const { getSearchResults } = await import('../../dist/internet/interactWithInternet.js');
    const r = await getSearchResults(String(query), { maxResults: cap, reformulate: true });
    results = (r || []).map((x) => ({ title: x.title || '', url: x.link, snippet: x.snippet || '', rating: scoreUrl(x.link) }));
  } catch (e) {
    console.error(`[web_search] engine tier failed: ${e.message}`);
  }
  if (!results.length) {
    try { results = await searchViaDuckDuckGo(query, cap); }
    catch (e) { return { ok: false, error: e.message, results: [] }; }
  }
  return { ok: true, results: results.slice(0, cap), query };
}

async function deepthink_web_fetch(args) {
  const { url, maxLength = 10000 } = args;
  if (!url) return { ok: false, error: 'web_fetch: "url" is required' };
  try {
    const html = await fetchUrlText(url);
    let text = html.replace(/<script[\s\S]*?<\/script>/gi, '').replace(/<style[\s\S]*?<\/style>/gi, '').replace(/<noscript[\s\S]*?<\/noscript>/gi, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    if (text.length > maxLength) text = text.slice(0, maxLength) + '... [truncated]';
    return { ok: true, content: text, url, length: text.length };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

async function deepthink_open_url(args) {
  const target = safeHttpUrl(String(args?.url || ''));
  if (!target) return { ok: false, error: 'open_url: valid http/https "url" is required' };
  if (process.platform === 'win32') return runPs(`Start-Process -FilePath ${psQuote(target)}`);
  return process.platform === 'darwin' ? execFileTool('open', ['--', target]) : execFileTool('xdg-open', ['--', target]);
}

async function deepthink_http_request(args) {
  const { url, method = 'GET', headers = {}, body, timeout = 10000 } = args;
  if (!url) return { ok: false, error: 'http_request: "url" is required' };
  const safeTimeout = Math.max(100, Math.min(Number(timeout) || 10000, MAX_HTTP_TIMEOUT_MS));
  const cleanHeaders = {};
  for (const [k, v] of Object.entries(headers || {})) {
    if (k.toLowerCase() === 'host' || v == null) continue;
    cleanHeaders[k] = String(v);
  }
  try {
    const res = await fetchPublicBuffer(url, {
      method: String(method || 'GET').toUpperCase(),
      headers: { 'User-Agent': 'deepthink/3.0', ...cleanHeaders },
      body: body === undefined || body === null ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
      maxBytes: MAX_FETCH_BYTES,
      timeoutMs: safeTimeout,
      maxRedirects: 5,
    });
    const data = res.data.toString('utf8');
    try { return { ok: true, status: res.status, body: JSON.parse(data) }; }
    catch { return { ok: true, status: res.status, body: data }; }
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

async function deepthink_screenshot(args) {
  const { save = false } = args;
  const file = path.join(os.tmpdir(), `deepthink_screenshot_${crypto.randomUUID()}.png`);
  let result;
  if (process.platform === 'win32') {
    const script = [
      'Add-Type -AssemblyName System.Windows.Forms',
      'Add-Type -AssemblyName System.Drawing',
      '$b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds',
      '$bmp = New-Object System.Drawing.Bitmap -ArgumentList $b.Width, $b.Height',
      '$g = [System.Drawing.Graphics]::FromImage($bmp)',
      '$g.CopyFromScreen($b.X, $b.Y, 0, 0, $b.Size)',
      `$bmp.Save(${psQuote(file)}, [System.Drawing.Imaging.ImageFormat]::Png)`,
      '$g.Dispose()',
      '$bmp.Dispose()',
    ].join('; ');
    result = await runPs(script);
  } else if (process.platform === 'darwin') {
    result = await execFileTool('screencapture', ['-x', file]);
  } else {
    result = await execFileTool('scrot', [file]);
  }
  if (!result.ok) { try { fs.unlinkSync(file); } catch {} return { ok: false, message: result.error, path: null }; }
  if (save) return { ok: true, message: `Screenshot saved to ${file}`, path: file };
  try {
    const b64 = fs.readFileSync(file).toString('base64');
    return { ok: true, message: 'Screenshot captured', base64: b64, path: null };
  } finally {
    try { fs.unlinkSync(file); } catch {}
  }
}

async function deepthink_mouse_move(args) {
  const nx = toInt(args.x);
  const ny = toInt(args.y);
  if (nx === null || ny === null) return { ok: false, error: 'mouse_move: "x" and "y" must be numbers' };
  if (process.platform === 'win32') {
    return runPs(`Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing; [System.Windows.Forms.Cursor]::Position = New-Object System.Drawing.Point(${nx}, ${ny})`);
  }
  return execFileTool('xdotool', ['mousemove', String(nx), String(ny)]);
}

async function deepthink_mouse_click(args) {
  const { button = 'left', double = false } = args;
  const nx = toInt(args.x);
  const ny = toInt(args.y);
  if (nx === null || ny === null) return { ok: false, error: 'mouse_click: "x" and "y" must be numbers' };
  const btn = button === 'right' ? 3 : (button === 'middle' ? 2 : 1);
  if (process.platform === 'win32') {
    const down = 0x8000 | (button === 'right' ? 0x0008 : (button === 'middle' ? 0x0020 : 0x0002));
    const up = 0x8000 | (button === 'right' ? 0x0010 : (button === 'middle' ? 0x0040 : 0x0004));
    const calls = Array.from({ length: double ? 2 : 1 }, () => `[W.U]::mouse_event(0x8001,${nx},${ny},0,0);[W.U]::mouse_event(${down},${nx},${ny},0,0);[W.U]::mouse_event(${up},${nx},${ny},0,0)`).join(';');
    return runPs(`Add-Type -Name U -Namespace W -MemberDefinition '[DllImport("user32.dll")] public static extern void mouse_event(int f,int x,int y,int c,int i);'; ${calls}`);
  }
  return execFileTool('xdotool', double ? ['mousemove', String(nx), String(ny), 'click', '--repeat', '2', String(btn)] : ['mousemove', String(nx), String(ny), 'click', String(btn)]);
}

async function deepthink_type_text(args) {
  const str = String(args.text ?? '');
  if (process.platform === 'win32') return runPs(`$wsh = New-Object -ComObject WScript.Shell; $wsh.SendKeys(${psQuote(escapeSendKeys(str))})`);
  return execFileTool('xdotool', ['type', '--delay', String(Math.max(0, toInt(args.delay) ?? 0)), '--', str]);
}

async function deepthink_keyboard(args) {
  const { key, modifiers = [] } = args;
  if (!key || typeof key !== 'string' || !/^[a-zA-Z0-9_]+$/.test(key)) return { ok: false, error: 'keyboard: invalid key' };
  const mods = (Array.isArray(modifiers) ? modifiers : []).map((m) => String(m).toLowerCase());
  if (process.platform === 'win32') {
    const pfx = (mods.includes('ctrl') ? '^' : '') + (mods.includes('alt') ? '%' : '') + (mods.includes('shift') ? '+' : '');
    return runPs(`$wsh = New-Object -ComObject WScript.Shell; $wsh.SendKeys(${psQuote(pfx + '{' + key + '}')})`);
  }
  const combo = mods.length ? `${mods.join('+')}+${key}` : key;
  if (!/^[a-zA-Z0-9_+\-]+$/.test(combo)) return { ok: false, error: 'keyboard: bad key combo' };
  return execFileTool('xdotool', ['key', '--', combo]);
}

async function deepthink_get_clipboard() {
  const r = process.platform === 'win32'
    ? await runPs('Get-Clipboard')
    : (process.platform === 'darwin' ? await execFileTool('pbpaste', []) : await execFileTool('xclip', ['-selection', 'clipboard', '-o']));
  return { ok: r.ok, text: r.stdout || '' };
}

async function deepthink_set_clipboard(args) {
  const str = String(args.text ?? '');
  const r = process.platform === 'win32'
    ? await runPs(`Set-Clipboard -Value ${psQuote(str)}`)
    : (process.platform === 'darwin' ? await pipeTool('pbcopy', [], str) : await pipeTool('xclip', ['-selection', 'clipboard'], str));
  return { ok: r.ok };
}

async function deepthink_system_info() {
  return {
    ok: true, platform: process.platform, arch: process.arch, hostname: os.hostname(),
    username: os.userInfo().username, homeDir: os.homedir(), tmpDir: os.tmpdir(),
    cpus: os.cpus().length, totalMem: os.totalmem(), freeMem: os.freemem(),
    uptime: os.uptime(), node: process.version, pid: process.pid,
  };
}

async function deepthink_list_processes() {
  return process.platform === 'win32' ? execFileTool('tasklist', ['/fo', 'csv', '/nh']) : execFileTool('ps', ['aux', '--no-headers']);
}

async function deepthink_kill_process(args) {
  const { pid, name } = args;
  if (pid == null && !name) return { ok: false, error: 'kill_process: "pid" or "name" is required' };
  if (name) {
    if (typeof name !== 'string' || !/^[A-Za-z0-9._-]+$/.test(name)) return { ok: false, error: 'kill_process: invalid process name' };
    return process.platform === 'win32' ? execFileTool('taskkill', ['/IM', name, '/F']) : execFileTool('pkill', ['-f', '--', name]);
  }
  const n = toInt(pid);
  if (n === null || n <= 0) return { ok: false, error: 'kill_process: "pid" must be a positive integer' };
  return process.platform === 'win32' ? execFileTool('taskkill', ['/PID', String(n), '/F']) : execFileTool('kill', ['-9', String(n)]);
}

async function deepthink_env_var(args) {
  const { name, value } = args;
  if (!name || typeof name !== 'string') return { ok: false, error: 'env_var: "name" is required' };
  if (SECRET_ENV_RE.test(name) || DANGEROUS_ENV_RE.test(name)) {
    return { ok: false, error: `env_var: access to "${name}" is blocked` };
  }
  if (value !== undefined) {
    if (!SAFE_ENV_WRITE_RE.test(name)) return { ok: false, error: `env_var: writing "${name}" is blocked` };
    process.env[name] = String(value);
  }
  return { ok: true, name, value: process.env[name] };
}

async function deepthink_node_run(args, ctx) {
  const { code, file, timeout = 30000 } = args;
  if (file) {
    try { return await execFileTool('node', [assertWithinBase(os.homedir(), file)], { timeout, env: minimalScriptEnv() }); }
    catch (e) { return { ok: false, error: e.message }; }
  }
  if (typeof code !== 'string') return { ok: false, error: 'node_run: "code" or "file" is required' };
  const tmpFile = path.join(os.tmpdir(), `deepthink_node_${crypto.randomUUID()}.js`);
  fs.writeFileSync(tmpFile, code, { flag: 'wx', mode: 0o600 });
  try {
    return await execFileTool('node', [tmpFile], { timeout, env: minimalScriptEnv() });
  } finally {
    try { fs.unlinkSync(tmpFile); } catch {}
    dropTx(ctx, tmpFile);
  }
}

async function deepthink_python_run(args, ctx) {
  const { code, file, timeout = 30000 } = args;
  const runCmd = async (pyCmd) => {
    if (file) {
      try { return await execFileTool(pyCmd, ['-I', assertWithinBase(os.homedir(), file)], { timeout, env: minimalScriptEnv() }); }
      catch (e) { return { ok: false, error: e.message }; }
    }
    if (typeof code !== 'string') return { ok: false, error: 'python_run: "code" or "file" is required' };
    const tmpFile = path.join(os.tmpdir(), `deepthink_py_${crypto.randomUUID()}.py`);
    fs.writeFileSync(tmpFile, code, { flag: 'wx', mode: 0o600 });
    try {
      return await execFileTool(pyCmd, ['-I', tmpFile], { timeout, env: minimalScriptEnv() });
    } finally {
      try { fs.unlinkSync(tmpFile); } catch {}
      dropTx(ctx, tmpFile);
    }
  };
  let result = await runCmd('python3');
  const err = [result.error, result.stdout, result.stderr].filter(Boolean).join('\n');
  if (!result.ok && (err.includes('Python was not found') || err.includes('not recognized') || err.includes('ENOENT'))) {
    result = await runCmd('python');
  }
  return result;
}

async function deepthink_git(args) {
  const { command, cwd } = args;
  if (!command || typeof command !== 'string') return { ok: false, error: 'git: "command" is required' };
  const argv = splitArgs(command);
  if (!argv.length) return { ok: false, error: 'git: empty command' };
  if (GIT_BAD_CMDS.has(argv[0].toLowerCase())) return { ok: false, error: `git: subcommand "${argv[0]}" is blocked` };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const flag = a.includes('=') ? a.slice(0, a.indexOf('=')) : a;
    if (/^-[cC]/.test(a) || GIT_BAD_FLAGS.has(flag) || flag.startsWith('--upload-pack') || flag.startsWith('--receive-pack') || flag.startsWith('--exec') || flag.startsWith('--output')) {
      return { ok: false, error: `git: flag "${flag}" is blocked` };
    }
  }
  let safeCwd = process.cwd();
  if (cwd) {
    try { safeCwd = assertAllowedPath(cwd); } catch (e) { return { ok: false, error: e.message }; }
  }
  return execFileTool('git', argv, { cwd: safeCwd, env: minimalScriptEnv() });
}

async function deepthink_ai_analyze(args, ctx) {
  const { data, question, model } = args;
  if (!data || !question) return { ok: false, error: 'ai_analyze: "data" and "question" are required' };
  const content = typeof data === 'string' ? data : JSON.stringify(data, null, 2);
  try {
    return { ok: true, analysis: await ctx.engine.generateJSON(`Analyze the data and answer: ${question}\n\nData:\n${content.slice(0, 8000)}`, { model }) };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

function isRawBase64(s) {
  return s.length > 0 && s.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(s);
}

function looksPathOrUrl(s) {
  if (/^[a-z][a-z0-9+.-]*:/i.test(s) || /^[\\~.]/.test(s) || s.includes('\\')) return true;
  return s.includes('/') && !isRawBase64(s);
}

function sniffImageMime(b64) {
  const head = Buffer.from(b64.slice(0, 32), 'base64');
  if (head.length >= 8 && head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47) return 'image/png';
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'image/jpeg';
  if (head.length >= 6 && head.subarray(0, 4).toString('latin1') === 'GIF8') return 'image/gif';
  if (head.length >= 12 && head.subarray(0, 4).toString('latin1') === 'RIFF' && head.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  if (head.length >= 2 && head[0] === 0x42 && head[1] === 0x4d) return 'image/bmp';
  if (head.length >= 4 && ((head[0] === 0x49 && head[1] === 0x49 && head[2] === 0x2a) || (head[0] === 0x4d && head[1] === 0x4d && head[2] === 0x00 && head[3] === 0x2a))) return 'image/tiff';
  const t = head.subarray(0, 16).toString('latin1').trimStart().toLowerCase();
  return t.startsWith('<svg') || t.startsWith('<?xml') ? 'image/svg+xml' : '';
}

async function deepthink_analyze_image(args, ctx) {
  const { base64, question, model = 'llava' } = args;
  if (!base64 || typeof base64 !== 'string') return { ok: false, error: 'analyze_image: base64 string is required' };
  const raw = base64.trim();
  let source;
  if (/^data:/i.test(raw)) {
    if (!/^data:image\//i.test(raw)) return { ok: false, error: 'analyze_image: data URI must be an image' };
    source = raw;
  } else {
    if (looksPathOrUrl(raw) || !isRawBase64(raw)) return { ok: false, error: 'analyze_image: expected raw base64 image data' };
    const mime = sniffImageMime(raw);
    if (!mime && raw.includes('/')) return { ok: false, error: 'analyze_image: looks like a file path, not image data' };
    source = `data:${mime || 'image/png'};base64,${raw}`;
  }
  try {
    return { ok: true, analysis: await ctx.engine.describe([source], { model, prompt: question || 'What do you see in this image?' }) };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

async function deepthink_wait(args) {
  const t = Math.max(0, Math.min(Number(args.ms ?? 1000) || 0, 60000));
  await new Promise((r) => setTimeout(r, t));
  return { ok: true, waited: t };
}

export default {
  deepthink_shell, deepthink_powershell, deepthink_js_execute, deepthink_cancel,
  deepthink_python_run, deepthink_node_run, deepthink_git, deepthink_read_file,
  deepthink_write_file, deepthink_list_dir, deepthink_create_dir, deepthink_delete_file,
  deepthink_copy_file, deepthink_rollback, deepthink_web_search, deepthink_web_fetch,
  deepthink_http_request, deepthink_open_url, deepthink_system_info, deepthink_list_processes,
  deepthink_kill_process, deepthink_env_var, deepthink_wait, deepthink_screenshot,
  deepthink_mouse_move, deepthink_mouse_click, deepthink_type_text, deepthink_keyboard,
  deepthink_get_clipboard, deepthink_set_clipboard, deepthink_ai_analyze, deepthink_analyze_image,
};