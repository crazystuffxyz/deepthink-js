import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import zlib from 'node:zlib';

const DEFAULT_MAX_BYTES = 25 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_REDIRECTS = 5;

export interface PublicFetchOptions {
  method?: string;
  headers?: Record<string, string | string[] | undefined>;
  body?: string | Buffer;
  maxBytes?: number;
  timeoutMs?: number;
  maxRedirects?: number;
  httpsOnly?: boolean;
}

export interface PublicFetchResponse {
  status: number;
  statusText: string;
  headers: Record<string, string | string[]>;
  url: string;
  data: Buffer;
}

export function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && (b === 0 || b === 2 || b === 168)) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 198 && (b === 18 || b === 19 || b === 51)) return true;
  return a === 203 && b === 0;
}

function ipv6Hextets(addr: string): number[] | null {
  let s = addr;
  const tail = /(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (tail) {
    const oct = tail[1].split('.').map(Number);
    if (oct.length !== 4 || oct.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    const h6 = ((oct[0] << 8) | oct[1]).toString(16);
    const h7 = ((oct[2] << 8) | oct[3]).toString(16);
    s = s.slice(0, tail.index) + `${h6}:${h7}`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const fill = halves.length === 2 ? 8 - left.length - right.length : 0;
  if (fill < 0) return null;
  const all = [...left, ...Array(fill).fill('0'), ...right];
  if (all.length !== 8) return null;
  const nums = all.map((h) => (/^[0-9a-f]{1,4}$/i.test(h) ? parseInt(h, 16) : NaN));
  return nums.some((n) => !Number.isFinite(n) || n < 0 || n > 0xffff) ? null : nums;
}

function hextetsToIpv4(hi: number, lo: number): string {
  return `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
}

export function isPrivateIp(addr: string): boolean {
  let s = String(addr || '').trim().toLowerCase();
  if (s.startsWith('[') && s.endsWith(']')) s = s.slice(1, -1);
  const zone = s.indexOf('%');
  if (zone !== -1) s = s.slice(0, zone);
  const kind = net.isIP(s);
  if (kind === 4) return isPrivateIpv4(s);
  if (kind !== 6) return true;
  const h = ipv6Hextets(s);
  if (!h) return true;
  // covers ::, ::1 and deprecated ipv4-compatible ::a.b.c.d
  if (h.slice(0, 6).every((x) => x === 0)) return true;
  if (h.slice(0, 5).every((x) => x === 0) && h[5] === 0xffff) return isPrivateIpv4(hextetsToIpv4(h[6], h[7]));
  if (h[0] === 0x0064 && h[1] === 0xff9b && h.slice(2, 6).every((x) => x === 0)) {
    return isPrivateIpv4(hextetsToIpv4(h[6], h[7]));
  }
  if (h[0] === 0x2002) return isPrivateIpv4(hextetsToIpv4(h[1], h[2]));
  if (h[0] === 0x0100 && h.slice(1, 4).every((x) => x === 0)) return true;
  if ((h[0] & 0xfe00) === 0xfc00) return true;
  if ((h[0] & 0xffc0) === 0xfe80) return true;
  if ((h[0] & 0xff00) === 0xff00) return true;
  return h[0] === 0x2001 && h[1] === 0x0db8;
}

export function safeHttpUrl(raw: string, opts: { httpsOnly?: boolean } = {}): string | null {
  const s = String(raw ?? '').trim();
  if (!s || /[\0-\x1f\x7f]/.test(s)) return null;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  const okScheme = opts.httpsOnly ? u.protocol === 'https:' : (u.protocol === 'http:' || u.protocol === 'https:');
  if (!okScheme || !u.hostname) return null;
  return u.toString();
}

type LookupCb = (err: NodeJS.ErrnoException | null, address: string | dns.LookupAddress[], family?: number) => void;

export function publicLookup(host: string, opts: dns.LookupOptions | number, cb: LookupCb): void {
  const o: dns.LookupOptions = typeof opts === 'object' && opts ? { ...opts, all: true } : { all: true };
  dns.lookup(host, o, (err, list) => {
    if (err) { cb(err, ''); return; }
    const arr = Array.isArray(list) ? list : [];
    const good = arr.filter((a) => !isPrivateIp(a.address));
    if (!good.length) {
      cb(new Error(`blocked private address for host: ${host}`), '');
      return;
    }
    if (typeof opts === 'object' && opts?.all) { cb(null, good); return; }
    cb(null, good[0].address, good[0].family);
  });
}

export async function assertPublicUrl(raw: string, opts: { httpsOnly?: boolean } = {}): Promise<URL> {
  const clean = safeHttpUrl(raw, opts);
  if (!clean) throw new Error(`blocked or invalid url: ${String(raw).slice(0, 120)}`);
  const u = new URL(clean);
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const addrs = net.isIP(host)
    ? [{ address: host, family: net.isIP(host) }]
    : await dns.promises.lookup(host, { all: true });
  if (!addrs.length) throw new Error(`cannot resolve host: ${host}`);
  for (let i = 0; i < addrs.length; i++) {
    if (isPrivateIp(addrs[i].address)) throw new Error(`blocked private address for host: ${host}`);
  }
  return u;
}

function stripCrossOriginAuth(headers: Record<string, string | string[] | undefined>): Record<string, string | string[] | undefined> {
  const out: Record<string, string | string[] | undefined> = {};
  for (const [k, v] of Object.entries(headers)) {
    const low = k.toLowerCase();
    if (low === 'authorization' || low === 'cookie' || low === 'proxy-authorization' || low === 'host') continue;
    out[k] = v;
  }
  return out;
}

function sanitizeHeaders(headers: Record<string, string | string[] | undefined> = {}): Record<string, string | string[] | undefined> {
  const out: Record<string, string | string[] | undefined> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === 'host' || v === undefined) continue;
    out[k] = v;
  }
  return out;
}

function decompressBody(buf: Buffer, encoding: string, maxBytes: number): Buffer {
  const enc = encoding.toLowerCase();
  if (!enc || enc === 'identity') return buf;
  const opts = { maxOutputLength: maxBytes };
  if (enc.includes('gzip')) return zlib.gunzipSync(buf, opts);
  if (enc.includes('br')) return zlib.brotliDecompressSync(buf, opts);
  if (enc.includes('deflate')) return zlib.inflateSync(buf, opts);
  return buf;
}

function collectHeaders(raw: http.IncomingHttpHeaders): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v !== undefined) out[k.toLowerCase()] = v;
  }
  return out;
}

function fetchHop(
  u: URL,
  method: string,
  headers: Record<string, string | string[] | undefined>,
  body: string | Buffer | undefined,
  maxBytes: number,
  timeoutMs: number
): Promise<{ status: number; statusText: string; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn: () => void) => {
      if (settled) return;
      settled = true;
      fn();
    };
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.request(
      {
        protocol: u.protocol,
        hostname: u.hostname.replace(/^\[|\]$/g, ''),
        port: u.port || undefined,
        path: u.pathname + u.search,
        method,
        headers: headers as http.OutgoingHttpHeaders,
        lookup: publicLookup as any,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume();
          done(() => resolve({ status, statusText: res.statusMessage || '', headers: res.headers, body: Buffer.alloc(0) }));
          return;
        }
        const declared = Number(res.headers['content-length']);
        if (Number.isFinite(declared) && declared > maxBytes) {
          res.destroy();
          req.destroy();
          done(() => reject(new Error(`response exceeds ${maxBytes} bytes`)));
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (c: Buffer) => {
          total += c.length;
          if (total > maxBytes) {
            res.destroy();
            req.destroy();
            done(() => reject(new Error(`response exceeds ${maxBytes} bytes`)));
            return;
          }
          chunks.push(c);
        });
        res.on('error', (e) => done(() => reject(e)));
        res.on('aborted', () => done(() => reject(new Error('response aborted'))));
        res.on('end', () => {
          try {
            const raw = Buffer.concat(chunks);
            const enc = String(res.headers['content-encoding'] || '');
            const data = decompressBody(raw, enc, maxBytes);
            done(() => resolve({ status, statusText: res.statusMessage || '', headers: res.headers, body: data }));
          } catch (e) {
            done(() => reject(e));
          }
        });
      }
    );
    req.on('error', (e) => done(() => reject(e)));
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`timeout after ${timeoutMs}ms`));
      done(() => reject(new Error(`timeout after ${timeoutMs}ms`)));
    });
    if (body !== undefined && method !== 'GET' && method !== 'HEAD') req.write(body);
    req.end();
  });
}

export async function fetchPublicBuffer(rawUrl: string, opts: PublicFetchOptions = {}): Promise<PublicFetchResponse> {
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxRedirects = opts.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  let method = (opts.method || 'GET').toUpperCase();
  let body = opts.body;
  let headers = sanitizeHeaders(opts.headers);
  let cur = rawUrl;
  let origin = '';
  for (let i = 0; i <= maxRedirects; i++) {
    const u = await assertPublicUrl(cur, { httpsOnly: opts.httpsOnly });
    if (i === 0) origin = u.origin;
    else if (u.origin !== origin) { headers = stripCrossOriginAuth(headers); origin = u.origin; }
    const hop = await fetchHop(u, method, headers, body, maxBytes, timeoutMs);
    if (hop.status >= 300 && hop.status < 400 && hop.headers.location) {
      if (i === maxRedirects) throw new Error('too many redirects');
      cur = new URL(String(hop.headers.location), u).toString();
      if (hop.status === 303 || ((hop.status === 301 || hop.status === 302) && method === 'POST')) {
        method = 'GET';
        body = undefined;
      }
      continue;
    }
    return { status: hop.status, statusText: hop.statusText, headers: collectHeaders(hop.headers), url: u.toString(), data: hop.body };
  }
  throw new Error('too many redirects');
}