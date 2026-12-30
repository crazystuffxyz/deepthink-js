import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_IGNORES = new Set([
  'node_modules', '.git', '.svn', 'dist', 'build', 'coverage', '.next',
  '.cache', 'out', 'target', '.venv', 'venv', '__pycache__', '.idea', '.vscode',
]);
const MAX_TEXT_FILE_BYTES = 2 * 1024 * 1024;

function isSafeRegex(pattern) {
  if (typeof pattern !== 'string' || pattern.length > 200) return false;
  return !/\([^)]*[+*][^)]*\)[+*{]/.test(pattern);
}

function normCase(p) {
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

function checkAllowedPath(target) {
  const real = fs.realpathSync(path.resolve(String(target || process.cwd())));
  if (process.env.DEEPTHINK_ALLOW_ANY_FS === '1') return real;
  const roots = (process.env.DEEPTHINK_FS_ROOTS ? process.env.DEEPTHINK_FS_ROOTS.split(path.delimiter).filter(Boolean) : [process.cwd(), os.tmpdir()])
    .map((r) => { try { return fs.realpathSync(path.resolve(r)); } catch { return path.resolve(r); } });
  const ok = roots.some((r) => normCase(real) === normCase(r) || normCase(real).startsWith(normCase(r) + path.sep));
  if (!ok) throw new Error(`path outside allowed roots: ${target}`);
  return real;
}

function* walk(dir, { ignores = DEFAULT_IGNORES, maxDepth = 12, _depth = 0 } = {}) {
  if (_depth > maxDepth) return;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (ignores.has(e.name) || e.isSymbolicLink()) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* walk(p, { ignores, maxDepth, _depth: _depth + 1 });
    else if (e.isFile()) yield p;
  }
}

function readTextFile(file, maxBytes = MAX_TEXT_FILE_BYTES) {
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.isSymbolicLink() || st.size > maxBytes) return null;
    const buf = fs.readFileSync(file);
    return buf.includes(0) ? null : buf.toString('utf8');
  } catch {
    return null;
  }
}

function countLines(text) {
  if (!text) return 0;
  let n = 1;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) n++;
  return n;
}

function searchCodebase({ root, query, regex = false, caseSensitive = false, filePattern, limit = 200, maxFileBytes = MAX_TEXT_FILE_BYTES }) {
  const safeRoot = checkAllowedPath(root);
  if (regex && !isSafeRegex(query)) throw new Error('unsafe or oversized query regex');
  if (filePattern && !isSafeRegex(filePattern)) throw new Error('unsafe or oversized filePattern regex');
  const re = regex ? new RegExp(query, caseSensitive ? 'g' : 'gi') : null;
  const reFile = filePattern ? new RegExp(filePattern) : null;
  const needle = regex ? '' : (caseSensitive ? query : String(query).toLowerCase());
  const out = [];
  for (const file of walk(safeRoot)) {
    if (reFile && !reFile.test(file)) continue;
    const text = readTextFile(file, maxFileBytes);
    if (text === null) continue;
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      let hit = false;
      if (re) { re.lastIndex = 0; hit = re.test(line); }
      else hit = caseSensitive ? line.includes(needle) : line.toLowerCase().includes(needle);
      if (hit) {
        out.push({ file: path.relative(safeRoot, file).replace(/\\/g, '/'), line: i + 1, text: line.trim().slice(0, 400) });
        if (out.length >= limit) return out;
      }
    }
  }
  return out;
}

function globToRegExp(pattern) {
  const p = String(pattern || '').replace(/\\/g, '/');
  let out = '^';
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (c === '*') {
      if (p[i + 1] === '*') {
        if (p[i + 2] === '/') { out += '(?:.*/)?'; i += 2; }
        else { out += '.*'; i += 1; }
      } else {
        out += '[^/]*';
      }
    } else if ('\\^$.|?+()[]{}'.includes(c)) {
      out += '\\' + c;
    } else {
      out += c;
    }
  }
  return new RegExp(out + '$');
}

function findFiles({ root, namePattern, limit = 200 }) {
  const safeRoot = checkAllowedPath(root);
  const re = globToRegExp(namePattern);
  const out = [];
  for (const file of walk(safeRoot)) {
    const rel = path.relative(safeRoot, file).replace(/\\/g, '/');
    if (re.test(path.basename(file)) || re.test(rel)) {
      out.push({ path: rel });
      if (out.length >= limit) return out;
    }
  }
  return out;
}

function buildImportMap({ root, exts = new Set(['.js', '.cjs', '.mjs', '.ts', '.jsx', '.tsx']) } = {}) {
  const safeRoot = checkAllowedPath(root);
  const requireRe = /require\(\s*['"]([^'"]+)['"]\s*\)/g;
  const importRe = /import\s+(?:.+?\s+from\s+)?['"]([^'"]+)['"]/g;
  const map = {};
  for (const file of walk(safeRoot)) {
    if (!exts.has(path.extname(file))) continue;
    const text = readTextFile(file);
    if (text === null) continue;
    const rel = path.relative(safeRoot, file).replace(/\\/g, '/');
    const imports = new Set();
    for (const m of text.matchAll(requireRe)) imports.add(m[1]);
    for (const m of text.matchAll(importRe)) imports.add(m[1]);
    if (imports.size > 0) map[rel] = [...imports];
  }
  return map;
}

function auditPackageJson({ root }) {
  const safeRoot = checkAllowedPath(root);
  const raw = readTextFile(path.join(safeRoot, 'package.json'));
  if (raw === null) return { ok: false, error: 'package.json not found or too large' };
  const pkg = JSON.parse(raw);
  const all = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
  const installed = [];
  const missing = [];
  const nm = path.join(safeRoot, 'node_modules');
  for (const [name, ver] of Object.entries(all)) {
    if (fs.existsSync(path.join(nm, name)) || fs.existsSync(path.join(nm, ...name.split('/')))) installed.push({ name, version: ver });
    else missing.push({ name, version: ver });
  }
  return { ok: true, name: pkg.name, version: pkg.version, description: pkg.description, main: pkg.main, scripts: pkg.scripts || {}, totalDeps: Object.keys(all).length, installed: installed.length, missing, engines: pkg.engines || null, license: pkg.license || null };
}

function listFunctions({ file }) {
  const safeFile = checkAllowedPath(file);
  const text = readTextFile(safeFile);
  if (text === null) return { ok: false, error: 'file not found, binary, or too large' };
  const lines = text.split(/\r?\n/);
  const fns = [];
  const patterns = [
    /^\s*function\s+(\w+)\s*\(/,
    /^\s*async\s+function\s+(\w+)\s*\(/,
    /^\s*(?:const|let|var)\s+(\w+)\s*=\s*(?:async\s+)?(?:function|\()/,
    /^\s*(\w+)\s*\([^)]*\)\s*\{/,
    /^\s*(\w+)\s*:\s*(?:async\s+)?function/,
  ];
  const KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'with']);
  for (let i = 0; i < lines.length; i++) {
    for (let j = 0; j < patterns.length; j++) {
      const m = lines[i].match(patterns[j]);
      if (m && m[1] && !KEYWORDS.has(m[1])) { fns.push({ name: m[1], line: i + 1 }); break; }
    }
  }
  return { ok: true, file: safeFile, count: fns.length, functions: fns };
}

function projectOverview({ root, limit = 20 }) {
  const safeRoot = checkAllowedPath(root);
  const byExt = {};
  const byDir = {};
  let total = 0;
  let loc = 0;
  for (const file of walk(safeRoot)) {
    const ext = path.extname(file).toLowerCase() || '(none)';
    byExt[ext] = (byExt[ext] || 0) + 1;
    const dir = path.relative(safeRoot, path.dirname(file)).replace(/\\/g, '/') || '.';
    byDir[dir] = (byDir[dir] || 0) + 1;
    total++;
    const text = readTextFile(file);
    if (text !== null) loc += countLines(text);
  }
  return {
    ok: true,
    totalFiles: total,
    totalLoc: loc,
    byExt: Object.entries(byExt).sort((a, b) => b[1] - a[1]).slice(0, limit),
    byDir: Object.entries(byDir).sort((a, b) => b[1] - a[1]).slice(0, limit),
    root: safeRoot,
  };
}

function reqRoot(args) {
  return { ...args, root: typeof args.root === 'string' && args.root ? args.root : process.cwd() };
}

export default {
  async deepthink_search_code(args) {
    if (typeof args.query !== 'string' || !args.query) return { ok: false, error: 'missing or invalid arg: query' };
    try { return { ok: true, matches: searchCodebase(reqRoot(args)) }; } catch (e) { return { ok: false, error: e.message }; }
  },
  async deepthink_find_files(args) {
    if (typeof args.namePattern !== 'string' || !args.namePattern) return { ok: false, error: 'missing or invalid arg: namePattern' };
    try { return { ok: true, files: findFiles(reqRoot(args)) }; } catch (e) { return { ok: false, error: e.message }; }
  },
  async deepthink_project_overview(args) {
    try { return projectOverview(reqRoot(args)); } catch (e) { return { ok: false, error: e.message }; }
  },
  async deepthink_import_map(args) {
    try { return { ok: true, imports: buildImportMap(reqRoot(args)) }; } catch (e) { return { ok: false, error: e.message }; }
  },
  async deepthink_list_functions(args) {
    if (typeof args.file !== 'string' || !args.file) return { ok: false, error: 'missing or invalid arg: file' };
    try { return listFunctions(args); } catch (e) { return { ok: false, error: e.message }; }
  },
  async deepthink_audit_deps(args) {
    try { return auditPackageJson(reqRoot(args)); } catch (e) { return { ok: false, error: e.message }; }
  },
};