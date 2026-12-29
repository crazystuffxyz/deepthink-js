// src/mcp-server/runner.js
// fs/shell/desktop/web primitives the agent can call.
// every file-mutating op records into ctx.tx so rollback can undo it.
import { exec, execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import https from 'node:https';
import http from 'node:http';
import dns from 'node:dns';
import net from 'node:net';
import zlib from 'node:zlib';
import { promisify } from 'node:util';

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);

// 5MB ceiling for any single fetched response
const MAX_FETCH_BYTES = 5 * 1024 * 1024;

// track temp files written by node/python run so they're not left in tx
function dropTx(ctx, filePath) {
  ctx.tx.ops = ctx.tx.ops.filter((t) => !(t.kind === 'write' && t.path === filePath));
}

// dirs a recursive mkdir would create (shallow -> deep); empty when it exists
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

// Number(null) and Number("") are 0, so only take real numbers and numeric strings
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

// split a command line into argv, honoring single/double quotes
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
      if (has) {
        out.push(cur);
        cur = '';
        has = false;
      }
    } else {
      cur += ch;
      has = true;
    }
  }
  if (has) out.push(cur);
  return out;
}

// argv exec: data args never hit a shell, so quotes/metachars stay literal
async function execFileTool(file, argv, { cwd, timeout = 30000 } = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(file, argv || [], {
      cwd: cwd || os.homedir(),
      timeout,
      maxBuffer: 20 * 1024 * 1024,
      env: { ...process.env },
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

// feed stdin to a helper binary (clipboard writers)
function pipeTool(file, argv, input, { cwd, timeout = 30000 } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(file, argv || [], {
        cwd: cwd || os.homedir(),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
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
      try {
        child.kill();
      } catch {}
      finish({ ok: false, error: `Timeout after ${timeout}ms`, stdout: out, stderr: err });
    }, timeout);
    child.stdout.on('data', (c) => {
      out += c;
    });
    child.stderr.on('data', (c) => {
      err += c;
    });
    child.on('error', (e) => finish({ ok: false, error: e.message, stdout: out, stderr: err }));
    child.on('close', (code) => {
      const r = { ok: code === 0, stdout: out.trim(), stderr: err.trim() };
      if (code !== 0) r.error = `exit code ${code}`;
      finish(r);
    });
    try {
      child.stdin.end(input);
    } catch {
      // child died early; close handler reports it
    }
  });
}

// PowerShell single-quoted literal: nothing inside is expanded or parsed
function psQuote(s) {
  return `'${String(s).replace(/'/g, "''")}'`;
}

function runPs(script, { cwd, timeout = 30000 } = {}) {
  const b64 = Buffer.from(script, 'utf16le').toString('base64');
  return execFileTool('powershell', ['-NoProfile', '-NonInteractive', '-EncodedCommand', b64], { cwd, timeout });
}

// shell primitives
async function deepthink_shell(args, ctx) {
  const { command, cwd, timeout = 30000 } = args;
  if (!command || typeof command !== 'string') {
    return { ok: false, error: 'shell: "command" is required' };
  }
  try {
    const { stdout, stderr } = await execAsync(command, {
      cwd: cwd || os.homedir(),
      timeout,
      maxBuffer: 20 * 1024 * 1024,
      env: { ...process.env },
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

async function deepthink_powershell(args, ctx) {
  const { command, cwd, timeout = 30000 } = args;
  if (!command || typeof command !== 'string') {
    return { ok: false, error: 'powershell: "command" is required' };
  }
  if (process.platform === 'win32') return runPs(command, { cwd, timeout });
  return execFileTool('bash', ['-c', command], { cwd, timeout });
}

// js_execute runs user code in a pooled worker subprocess so it
// can't poison server state. workers stay warm between calls.
async function deepthink_js_execute(args, ctx) {
  const { code, state, timeout = 15000 } = args;
  if (typeof code !== 'string') {
    return { ok: false, error: 'js_execute: "code" is required' };
  }
  try {
    const inputState = state && typeof state === 'object' ? state : {};
    const r = await ctx.pool.eval(code, inputState, { timeout });
    if (r.ok) return { ok: true, result: r.result, output: r.output, state: r.state };
    return { ok: false, error: r.error, stack: r.stack, state: r.state };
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
    const content = fs.readFileSync(filePath, encoding);
    return { ok: true, content, size: Buffer.byteLength(content, encoding) };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

async function deepthink_write_file(args, ctx) {
  const { path: filePath, content = '', encoding = 'utf8', append = false } = args;
  if (!filePath) return { ok: false, error: 'write_file: "path" is required' };
  try {
    const dir = path.dirname(filePath);
    const created = missingDirs(dir);
    if (created.length) {
      fs.mkdirSync(dir, { recursive: true });
      for (const d of created) ctx.tx.record({ kind: 'mkdir', path: d });
    }
    let prev = null;
    let hadPrev = false;
    try {
      prev = fs.readFileSync(filePath);
      hadPrev = true;
    } catch {
      prev = null;
      hadPrev = false;
    }
    ctx.tx.record({ kind: 'write', path: filePath, prev, hadPrev });
    if (append) {
      fs.appendFileSync(filePath, content, encoding);
    } else {
      fs.writeFileSync(filePath, content, encoding);
    }
    return { ok: true, path: filePath, bytes: Buffer.byteLength(content, encoding) };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

async function deepthink_list_dir(args) {
  const { path: dirPath = '.', recursive = false } = args;
  try {
    const result = [];
    const walk = (dir, depth) => {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const e of entries) {
        const full = path.join(dir, e.name);
        result.push({
          name: e.name,
          type: e.isDirectory() ? 'dir' : 'file',
          path: full,
          depth,
        });
        // cap depth so a deep tree can't hang the loop
        if (recursive && e.isDirectory() && depth < 32) {
          try {
            walk(full, depth + 1);
          } catch {
            // unreadable subdir — skip
          }
        }
      }
    };
    walk(dirPath, 0);
    return { ok: true, entries: result, count: result.length, recursive: !!recursive };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

async function deepthink_create_dir(args, ctx) {
  const { path: dirPath } = args;
  if (!dirPath) return { ok: false, error: 'create_dir: "path" is required' };
  try {
    // record only the dirs this call actually creates; rollback can't touch
    // anything that was already on disk
    const created = missingDirs(dirPath);
    if (!created.length) return { ok: true, path: dirPath, created: false };
    fs.mkdirSync(dirPath, { recursive: true });
    for (const d of created) ctx.tx.record({ kind: 'mkdir', path: d });
    return { ok: true, path: dirPath, created: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

async function deepthink_delete_file(args, ctx) {
  const { path: filePath } = args;
  if (!filePath) return { ok: false, error: 'delete_file: "path" is required' };
  try {
    let prev = null;
    let hadPrev = false;
    try {
      prev = fs.readFileSync(filePath);
      hadPrev = true;
    } catch {
      prev = null;
      hadPrev = false;
    }
    ctx.tx.record({ kind: 'delete', path: filePath, prev, hadPrev });
    fs.unlinkSync(filePath);
    return { ok: true, path: filePath };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

async function deepthink_copy_file(args, ctx) {
  const { src, dest } = args;
  if (!src || !dest) return { ok: false, error: 'copy_file: "src" and "dest" are required' };
  try {
    let prev = null;
    let hadPrev = false;
    try {
      prev = fs.readFileSync(dest);
      hadPrev = true;
    } catch {
      prev = null;
      hadPrev = false;
    }
    ctx.tx.record({ kind: 'write', path: dest, prev, hadPrev });
    fs.copyFileSync(src, dest);
    return { ok: true, src, dest };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

async function deepthink_rollback(_args, ctx) {
  const undone = await ctx.tx.rollback();
  return { ok: true, undone: undone.length, remaining: ctx.tx.ops.length };
}

// hostname-aware credibility score for web_search ranking.
// matches host labels so wikipedia.org.evil.com doesn't score high.
function scoreUrl(url) {
  let score = 50;
  let host = '';
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return score;
  }
  const hostMatches = (d) => {
    // bare tld-ish suffixes like .gov / .edu
    if (d.startsWith('.')) return host.endsWith(d) || host.includes(d + '.');
    return host === d || host.endsWith('.' + d);
  };
  const good = [
    'wikipedia.org',
    'github.com',
    '.gov',
    '.edu',
    'arxiv.org',
    'developer.mozilla.org',
    'w3.org',
    'stackoverflow.com',
    'mozilla.org',
    'ietf.org',
    'w3schools.com',
    'npmjs.com',
  ];
  for (const d of good) if (hostMatches(d)) score += 20;
  const bad = [
    'fiverr.com',
    'pinterest.com',
    'quora.com',
    'instagram.com',
    'facebook.com',
    'twitter.com',
    'x.com',
    'tiktok.com',
  ];
  for (const d of bad) if (hostMatches(d)) score -= 25;
  // spam hints check the full url — host spoofing can't hide these
  const lower = url.toLowerCase();
  for (const d of ['clickbait', 'coupon', 'deals', 'spam']) {
    if (lower.includes(d)) score -= 25;
  }
  return score;
}

function isPrivateIp(ip) {
  const addr = String(ip || '').trim().toLowerCase();
  if (!addr) return true;
  const kind = net.isIP(addr);
  if (kind === 4) {
    const p = addr.split('.').map(Number);
    if (p.length !== 4 || p.some((n) => !Number.isFinite(n))) return true;
    if (p[0] === 10 || p[0] === 127 || p[0] === 0) return true;
    if (p[0] === 169 && p[1] === 254) return true;
    if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return true;
    if (p[0] === 192 && p[1] === 168) return true;
    if (p[0] === 100 && p[1] >= 64 && p[1] <= 127) return true;
    if (p[0] >= 224) return true;
    return false;
  }
  if (kind === 6) {
    if (addr === '::' || addr === '::1') return true;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(addr);
    if (mapped) return isPrivateIp(mapped[1]);
    if (/^::ffff:[0-9a-f]{1,4}:[0-9a-f]{1,4}$/.test(addr)) {
      const parts = addr.split(':').slice(-2).map((h) => parseInt(h, 16));
      const v4 = [(parts[0] >> 8) & 0xff, parts[0] & 0xff, (parts[1] >> 8) & 0xff, parts[1] & 0xff].join('.');
      return isPrivateIp(v4);
    }
    if (/^f[cd]/.test(addr)) return true;
    if (/^fe[89ab]/.test(addr)) return true;
    if (/^ff/.test(addr)) return true;
    return false;
  }
  return true;
}

// connect-time guard: reject any resolved address in a private range
function publicLookup(hostname, options, cb) {
  const opts = typeof options === 'object' && options ? options : {};
  dns.lookup(hostname, { ...opts, all: true }, (err, list) => {
    if (err) return cb(err);
    const good = (list || []).filter((a) => !isPrivateIp(a.address));
    if (!good.length) return cb(new Error(`blocked private address for host: ${hostname}`));
    if (opts.all) return cb(null, good);
    return cb(null, good[0].address, good[0].family);
  });
}

async function assertPublicUrl(raw) {
  let u;
  try {
    u = new URL(String(raw));
  } catch {
    throw new Error(`Invalid URL: ${raw}`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error(`blocked protocol: ${u.protocol}`);
  }
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (!host) throw new Error('missing host');
  let addrs;
  if (net.isIP(host)) addrs = [{ address: host, family: net.isIP(host) }];
  else {
    try {
      addrs = await dns.promises.lookup(host, { all: true });
    } catch (e) {
      throw new Error(`cannot resolve host ${host}: ${e.message}`);
    }
  }
  if (!addrs || !addrs.length) throw new Error(`cannot resolve host ${host}`);
  for (const a of addrs) {
    if (isPrivateIp(a.address)) throw new Error(`blocked private address for host: ${host}`);
  }
  return u;
}

// fetch a url, follow redirects (max 5), decompress gzip/brotli/deflate
async function fetchUrl(url, redirects = 0) {
  if (redirects > 5) throw new Error('Too many redirects');
  await assertPublicUrl(url);
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn, v) => {
      if (settled) return;
      settled = true;
      fn(v);
    };
    const mod = String(url).startsWith('https') ? https : http;
    const req = mod.get(
      url,
      {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
            '(KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36',
          Accept: 'text/html,application/xhtml+xml,*/*',
          'Accept-Encoding': 'gzip, deflate, br',
        },
        lookup: publicLookup,
      },
      (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          let next;
          try {
            next = new URL(res.headers.location, url).toString();
          } catch (e) {
            return done(reject, e);
          }
          return fetchUrl(next, redirects + 1).then(
            (v) => done(resolve, v),
            (e) => done(reject, e),
          );
        }
        // collect raw bytes, decompress by Content-Encoding — many
        // sites serve gzip/brotli; the old utf8 path garbled them
        const chunks = [];
        let size = 0;
        res.on('data', (c) => {
          size += c.length;
          if (size > MAX_FETCH_BYTES) {
            res.destroy();
            req.destroy();
            return done(reject, new Error(`response exceeds ${Math.round(MAX_FETCH_BYTES / 1024 / 1024)}MB limit`));
          }
          chunks.push(c);
        });
        res.on('error', (e) => done(reject, e));
        res.on('aborted', () => done(reject, new Error('response aborted')));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          const enc = String(res.headers['content-encoding'] || '').toLowerCase();
          let out = buf;
          try {
            const zopts = { maxOutputLength: MAX_FETCH_BYTES };
            if (enc.includes('gzip')) out = zlib.gunzipSync(buf, zopts);
            else if (enc.includes('br')) out = zlib.brotliDecompressSync(buf, zopts);
            else if (enc.includes('deflate')) out = zlib.inflateSync(buf, zopts);
          } catch (e) {
            const code = String((e && e.code) || '');
            if (code === 'ERR_BUFFER_TOO_LARGE') {
              return done(reject, new Error(`response exceeds ${Math.round(MAX_FETCH_BYTES / 1024 / 1024)}MB limit`));
            }
            // fall through with the raw buffer — better than failing
            out = buf;
          }
          if (out.length > MAX_FETCH_BYTES) {
            return done(reject, new Error(`response exceeds ${Math.round(MAX_FETCH_BYTES / 1024 / 1024)}MB limit`));
          }
          done(resolve, out.toString('utf8'));
        });
      },
    );
    req.on('error', (e) => done(reject, e));
    req.setTimeout(10000, () => {
      req.destroy();
      done(reject, new Error('Timeout'));
    });
  });
}

async function searchViaDuckDuckGo(query, maxResults) {
  const encoded = encodeURIComponent(query);
  const html = await fetchUrl(`https://html.duckduckgo.com/html/?q=${encoded}`);

  const urlRegex = /<a class="result__a"[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/g;
  const snippetRegex = /<a class="result__snippet"[^>]*>([\s\S]*?)<\/a>/g;
  const results = [];
  const urls = [];
  let m;
  while ((m = urlRegex.exec(html)) && urls.length < maxResults * 2) {
    const raw = m[1].replace(/\/\/duckduckgo\.com\/l\/\?uddg=/, '').replace(/&rut=.*/, '');
    let url;
    try {
      url = decodeURIComponent(raw);
    } catch {
      // one bad escape shouldn't kill every other result
      url = raw;
    }
    const title = m[2].replace(/<[^>]*>/g, '').trim();
    if (url.startsWith('http')) urls.push({ url, title });
  }
  const snippets = [];
  while ((m = snippetRegex.exec(html))) snippets.push(m[1].replace(/<[^>]*>/g, '').trim());
  urls.forEach((u, i) => results.push({ ...u, snippet: snippets[i] || '', rating: scoreUrl(u.url) }));
  results.sort((a, b) => b.rating - a.rating);
  return results.slice(0, maxResults);
}

// layered: deepthink's search engine (device daemon → ollama.com → SearXNG →
// reformulated retry), then raw DDG html as the keyless last resort.
async function deepthink_web_search(args) {
  const { query, maxResults = 8 } = args;
  if (!query) return { ok: false, error: 'web_search: "query" is required' };
  const cap = Math.min(Math.max(1, maxResults), 10);
  let results = [];
  try {
    const { getSearchResults } = await import('../../dist/internet/interactWithInternet.js');
    const r = await getSearchResults(String(query), { maxResults: cap, reformulate: true });
    results = (r || []).map((x) => ({
      title: x.title || '',
      url: x.link,
      snippet: x.snippet || '',
      rating: scoreUrl(x.link),
    }));
  } catch (e) {
    console.error(`[web_search] engine tier failed: ${e.message}`);
  }
  if (!results.length) {
    try {
      results = await searchViaDuckDuckGo(query, cap);
    } catch (e) {
      return { ok: false, error: e.message, results: [] };
    }
  }
  return { ok: true, results: results.slice(0, cap), query };
}

async function deepthink_web_fetch(args) {
  const { url, maxLength = 10000 } = args;
  if (!url) return { ok: false, error: 'web_fetch: "url" is required' };
  try {
    const html = await fetchUrl(url);
    let text = html
      .replace(/<script[\s\S]*?<\/script>/gi, '')
      .replace(/<style[\s\S]*?<\/style>/gi, '')
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (text.length > maxLength) text = text.slice(0, maxLength) + '... [truncated]';
    return { ok: true, content: text, url, length: text.length };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

async function deepthink_open_url(args, ctx) {
  const { url } = args;
  if (!url) return { ok: false, error: 'open_url: "url" is required' };
  const target = String(url);
  if (process.platform === 'win32') {
    return runPs(`Start-Process -FilePath ${psQuote(target)}`);
  }
  if (process.platform === 'darwin') return execFileTool('open', [target]);
  return execFileTool('xdg-open', [target]);
}

async function deepthink_http_request(args) {
  const { url, method = 'GET', headers = {}, body, timeout = 10000 } = args;
  if (!url) return { ok: false, error: 'http_request: "url" is required' };
  let u;
  try {
    u = await assertPublicUrl(url);
  } catch (e) {
    return { ok: false, error: e.message };
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (v) => {
      if (settled) return;
      settled = true;
      resolve(v);
    };
    const mod = u.protocol === 'https:' ? https : http;
    const opts = {
      hostname: u.hostname,
      port: u.port,
      path: u.pathname + u.search,
      method,
      headers: { 'User-Agent': 'deepthink/3.0', ...headers },
      lookup: publicLookup,
    };
    const req = mod.request(opts, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (c) => {
        size += c.length;
        if (size > MAX_FETCH_BYTES) {
          res.destroy();
          req.destroy();
          return finish({ ok: false, error: `response exceeds ${Math.round(MAX_FETCH_BYTES / 1024 / 1024)}MB limit` });
        }
        chunks.push(c);
      });
      res.on('error', (e) => finish({ ok: false, error: e.message }));
      res.on('aborted', () => finish({ ok: false, error: 'response aborted' }));
      res.on('end', () => {
        const data = Buffer.concat(chunks).toString('utf8');
        try {
          finish({ ok: true, status: res.statusCode, body: JSON.parse(data) });
        } catch {
          finish({ ok: true, status: res.statusCode, body: data });
        }
      });
    });
    req.on('error', (e) => finish({ ok: false, error: e.message }));
    req.setTimeout(timeout, () => {
      req.destroy();
      finish({ ok: false, error: 'Timeout' });
    });
    if (body) req.write(typeof body === 'string' ? body : JSON.stringify(body));
    req.end();
  });
}

async function deepthink_screenshot(args, ctx) {
  const { save = false } = args;
  const file = path.join(os.tmpdir(), `deepthink_screenshot_${Date.now()}.png`);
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
  if (result.ok && save) {
    return { ok: true, message: `Screenshot saved to ${file}`, path: file };
  }
  return {
    ok: result.ok,
    message: result.ok ? 'Screenshot captured' : result.error,
    path: result.ok ? file : null,
  };
}

async function deepthink_mouse_move(args, ctx) {
  const { x, y } = args;
  const nx = toInt(x);
  const ny = toInt(y);
  if (nx === null || ny === null) return { ok: false, error: 'mouse_move: "x" and "y" must be numbers' };
  if (process.platform === 'win32') {
    const script =
      `Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing; ` +
      `[System.Windows.Forms.Cursor]::Position = New-Object System.Drawing.Point(${nx}, ${ny})`;
    return runPs(script);
  }
  return execFileTool('xdotool', ['mousemove', String(nx), String(ny)]);
}

async function deepthink_mouse_click(args, ctx) {
  const { x, y, button = 'left', double = false } = args;
  const nx = toInt(x);
  const ny = toInt(y);
  if (nx === null || ny === null) return { ok: false, error: 'mouse_click: "x" and "y" must be numbers' };
  const btn = button === 'right' ? 3 : button === 'middle' ? 2 : 1;
  if (process.platform === 'win32') {
    // MOUSEEVENTF_ABSOLUTE|MOVE, then down/up for the chosen button
    const move = 0x8001;
    const down = 0x8000 | (button === 'right' ? 0x0008 : button === 'middle' ? 0x0020 : 0x0002);
    const up = 0x8000 | (button === 'right' ? 0x0010 : button === 'middle' ? 0x0040 : 0x0004);
    const clicks = double ? 2 : 1;
    const calls = Array.from(
      { length: clicks },
      () =>
        `[W.U]::mouse_event(${move},${nx},${ny},0,0);[W.U]::mouse_event(${down},${nx},${ny},0,0);[W.U]::mouse_event(${up},${nx},${ny},0,0)`,
    ).join(';');
    const script = `Add-Type -Name U -Namespace W -MemberDefinition '[DllImport("user32.dll")] public static extern void mouse_event(int f,int x,int y,int c,int i);'; ${calls}`;
    return runPs(script);
  }
  const argv = double
    ? ['mousemove', String(nx), String(ny), 'click', '--repeat', '2', String(btn)]
    : ['mousemove', String(nx), String(ny), 'click', String(btn)];
  return execFileTool('xdotool', argv);
}

async function deepthink_type_text(args, ctx) {
  const { text, delay = 0 } = args;
  const str = String(text ?? '');
  if (process.platform === 'win32') {
    const script = `$wsh = New-Object -ComObject WScript.Shell; $wsh.SendKeys(${psQuote(str)})`;
    return runPs(script);
  }
  const d = Math.max(0, toInt(delay) ?? 0);
  return execFileTool('xdotool', ['type', '--delay', String(d), '--', str]);
}

async function deepthink_keyboard(args, ctx) {
  const { key, modifiers = [] } = args;
  if (!key || typeof key !== 'string') return { ok: false, error: 'keyboard: "key" is required' };
  const mods = Array.isArray(modifiers) ? modifiers : [];
  const combo = mods.length ? `${mods.join('+')}+${key}` : key;
  if (process.platform === 'win32') {
    const script = `$wsh = New-Object -ComObject WScript.Shell; $wsh.SendKeys(${psQuote('{' + key + '}')})`;
    return runPs(script);
  }
  if (!/^[a-zA-Z0-9_+\-]+$/.test(combo)) return { ok: false, error: 'keyboard: bad key combo' };
  return execFileTool('xdotool', ['key', '--', combo]);
}

async function deepthink_get_clipboard(args, ctx) {
  const result =
    process.platform === 'win32'
      ? await runPs('Get-Clipboard')
      : process.platform === 'darwin'
        ? await execFileTool('pbpaste', [])
        : await execFileTool('xclip', ['-selection', 'clipboard', '-o']);
  return { ok: result.ok, text: result.stdout || '' };
}

async function deepthink_set_clipboard(args, ctx) {
  const { text } = args;
  const str = String(text ?? '');
  let result;
  if (process.platform === 'win32') {
    result = await runPs(`Set-Clipboard -Value ${psQuote(str)}`);
  } else if (process.platform === 'darwin') {
    result = await pipeTool('pbcopy', [], str);
  } else {
    result = await pipeTool('xclip', ['-selection', 'clipboard'], str);
  }
  return { ok: result.ok };
}

async function deepthink_system_info() {
  return {
    ok: true,
    platform: process.platform,
    arch: process.arch,
    hostname: os.hostname(),
    username: os.userInfo().username,
    homeDir: os.homedir(),
    tmpDir: os.tmpdir(),
    cpus: os.cpus().length,
    totalMem: os.totalmem(),
    freeMem: os.freemem(),
    uptime: os.uptime(),
    node: process.version,
    pid: process.pid,
  };
}

async function deepthink_list_processes(args, ctx) {
  return process.platform === 'win32'
    ? execFileTool('tasklist', ['/fo', 'csv', '/nh'])
    : execFileTool('ps', ['aux', '--no-headers']);
}

async function deepthink_kill_process(args, ctx) {
  const { pid, name } = args;
  if (pid == null && !name) {
    return { ok: false, error: 'kill_process: "pid" or "name" is required' };
  }
  if (name) {
    if (typeof name !== 'string') return { ok: false, error: 'kill_process: "name" must be a string' };
    return process.platform === 'win32'
      ? execFileTool('taskkill', ['/IM', name, '/F'])
      : execFileTool('pkill', ['-f', '--', name]);
  }
  const n = toInt(pid);
  if (n === null || n <= 0) return { ok: false, error: 'kill_process: "pid" must be a positive integer' };
  return process.platform === 'win32'
    ? execFileTool('taskkill', ['/PID', String(n), '/F'])
    : execFileTool('kill', ['-9', String(n)]);
}

async function deepthink_env_var(args) {
  const { name, value } = args;
  if (!name) return { ok: false, error: 'env_var: "name" is required' };
  if (value !== undefined) {
    process.env[name] = String(value);
    return { ok: true, name, value: process.env[name] };
  }
  return { ok: true, name, value: process.env[name] };
}

async function deepthink_node_run(args, ctx) {
  const { code, file, timeout = 30000 } = args;
  if (file) return execFileTool('node', [path.resolve(os.homedir(), String(file))], { timeout });
  if (typeof code !== 'string') {
    return { ok: false, error: 'node_run: "code" or "file" is required' };
  }
  const tmpFile = path.join(os.tmpdir(), `deepthink_node_${Date.now()}_${Math.random().toString(36).slice(2)}.js`);
  fs.writeFileSync(tmpFile, code);
  const result = await execFileTool('node', [tmpFile], { timeout });
  try {
    fs.unlinkSync(tmpFile);
  } catch {
    // best-effort
  }
  dropTx(ctx, tmpFile);
  return result;
}

async function deepthink_python_run(args, ctx) {
  const { code, file, timeout = 30000 } = args;
  const runCmd = async (pyCmd) => {
    if (file) return execFileTool(pyCmd, [path.resolve(String(file))], { timeout });
    if (typeof code !== 'string') {
      return { ok: false, error: 'python_run: "code" or "file" is required' };
    }
    const tmpFile = path.join(os.tmpdir(), `deepthink_py_${Date.now()}_${Math.random().toString(36).slice(2)}.py`);
    fs.writeFileSync(tmpFile, code);
    const res = await execFileTool(pyCmd, [tmpFile], { timeout });
    try {
      fs.unlinkSync(tmpFile);
    } catch {}
    dropTx(ctx, tmpFile);
    return res;
  };

  let result = await runCmd('python3');
  // only fall back when the interpreter itself failed to launch — a program
  // error (nonzero exit) is a real failure, not a missing python3
  const err = [result.error, result.stdout, result.stderr].filter(Boolean).join('\n');
  const isNotFound =
    err.includes('Python was not found') ||
    err.includes('not recognized') ||
    err.includes('ENOENT');
  if (!result.ok && isNotFound) {
    result = await runCmd('python');
  }
  return result;
}

async function deepthink_git(args, ctx) {
  const { command, cwd } = args;
  if (!command || typeof command !== 'string') return { ok: false, error: 'git: "command" is required' };
  const argv = splitArgs(command);
  if (!argv.length) return { ok: false, error: 'git: empty command' };
  return execFileTool('git', argv, { cwd: cwd || process.cwd() });
}

async function deepthink_ai_analyze(args, ctx) {
  const { data, question, model } = args;
  if (!data || !question) {
    return { ok: false, error: 'ai_analyze: "data" and "question" are required' };
  }
  const content = typeof data === 'string' ? data : JSON.stringify(data, null, 2);
  const prompt = `Analyze the following data and answer: ${question}\n\nData:\n${content.slice(0, 8000)}`;
  try {
    const analysis = await ctx.engine.generateJSON(prompt, { model });
    return { ok: true, analysis };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// '/' is legal base64, so path checks run before the base64 shape check
function isRawBase64(s) {
  return s.length > 0 && s.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(s);
}

function looksPathOrUrl(s) {
  if (/^[a-z][a-z0-9+.-]*:/i.test(s)) return true;
  if (/^[\\~.]/.test(s)) return true;
  if (s.includes('\\')) return true;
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
  const headText = head.subarray(0, 16).toString('latin1').trimStart().toLowerCase();
  if (headText.startsWith('<svg') || headText.startsWith('<?xml')) return 'image/svg+xml';
  return '';
}

async function deepthink_analyze_image(args, ctx) {
  const { base64, question, model = 'llava' } = args;
  if (!base64) return { ok: false, error: 'analyze_image: "base64" is required' };
  if (typeof base64 !== 'string') return { ok: false, error: 'analyze_image: "base64" must be a string' };
  const raw = base64.trim();
  let source;
  if (/^data:/i.test(raw)) {
    if (!/^data:image\//i.test(raw)) return { ok: false, error: 'analyze_image: "base64" data URI must be an image' };
    source = raw;
  } else {
    if (looksPathOrUrl(raw)) return { ok: false, error: 'analyze_image: "base64" must be base64 image data, not a file path or URL' };
    if (!isRawBase64(raw)) return { ok: false, error: 'analyze_image: "base64" is not valid base64 image data' };
    const mime = sniffImageMime(raw);
    if (!mime && raw.includes('/')) return { ok: false, error: 'analyze_image: "base64" looks like a file path, not image data' };
    source = `data:${mime || 'image/png'};base64,${raw}`;
  }
  try {
    const response = await ctx.engine.describe([source], { model, prompt: question || 'What do you see in this image?' });
    return { ok: true, analysis: response };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

async function deepthink_wait(args) {
  const { ms = 1000 } = args;
  const t = Math.max(0, Math.min(Number(ms) || 0, 60000));
  await new Promise((r) => setTimeout(r, t));
  return { ok: true, waited: t };
}

export default {
  deepthink_shell,
  deepthink_powershell,
  deepthink_js_execute,
  deepthink_cancel,
  deepthink_python_run,
  deepthink_node_run,
  deepthink_git,
  deepthink_read_file,
  deepthink_write_file,
  deepthink_list_dir,
  deepthink_create_dir,
  deepthink_delete_file,
  deepthink_copy_file,
  deepthink_rollback,
  deepthink_web_search,
  deepthink_web_fetch,
  deepthink_http_request,
  deepthink_open_url,
  deepthink_system_info,
  deepthink_list_processes,
  deepthink_kill_process,
  deepthink_env_var,
  deepthink_wait,
  deepthink_screenshot,
  deepthink_mouse_move,
  deepthink_mouse_click,
  deepthink_type_text,
  deepthink_keyboard,
  deepthink_get_clipboard,
  deepthink_set_clipboard,
  deepthink_ai_analyze,
  deepthink_analyze_image,
};
