// python isolation is best-effort only (restricted builtins + audit hook); use OS sandboxing for hostile input
import ivm from 'isolated-vm';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

export const sandbox = 20_000;
export const tmpSuffix = (): string => crypto.randomUUID();

function resolvePython(): string | null {
  for (const bin of ['python3', 'python', 'py']) {
    try {
      const r = spawnSync(bin, ['-c', 'import sys; print(sys.version_info[0])'], {
        encoding: 'utf8',
        timeout: 5000,
        windowsHide: true,
      });
      if (r.status === 0 && String(r.stdout || '').trim() === '3') return bin;
    } catch {}
  }
  return null;
}

export const PYTHON_BIN: string | null = resolvePython();

const MAX_OUTPUT = 1024 * 1024;
const PY_CPU_SECONDS = Math.ceil(sandbox / 1000);

const PY_WRAPPER = `def _dt_boot():
    import sys, builtins
    try:
        import resource
        resource.setrlimit(resource.RLIMIT_CPU, (${PY_CPU_SECONDS}, ${PY_CPU_SECONDS + 1}))
        resource.setrlimit(resource.RLIMIT_AS, (1024 * 1024 * 1024, 1024 * 1024 * 1024))
        del resource
    except Exception:
        pass
    with open(sys.argv[1], 'r', encoding='utf-8') as _f:
        _src = _f.read()
    _code = compile(_src, '<solution>', 'exec')
    _allowed = frozenset(('math', 'fractions', 'itertools', 'functools', 'statistics', 'decimal', 'cmath', 'random', 'collections', 're', 'json', 'sympy', '__future__'))
    _pre = {}
    for _n in _allowed:
        if _n != 'sympy':
            _pre[_n] = __import__(_n)
    try:
        _pre['sympy'] = __import__('sympy')
    except Exception:
        pass
    # preload lazy stdlib helpers before installing the audit hook
    for _n in ('heapq', 'copy', 'weakref', 'typing', 'collections.abc'):
        try:
            __import__(_n)
        except Exception:
            pass
    _blocked = frozenset(('os', 'sys', 'subprocess', 'socket', 'ctypes', 'multiprocessing', 'importlib', 'shutil', 'pathlib', 'io', 'builtins', 'posix', 'nt', 'threading', 'signal', 'pickle', 'gc', 'inspect', 'types', 'tempfile', 'resource', 'enum', 'copyreg', 'codecs', 'urllib', 'http', 'ssl', 'webbrowser', 'marshal', 'pty', 'fcntl', 'mmap', 'sqlite3', 'zipfile', 'tarfile', '_thread', '_io'))

    def _hidden(v):
        return type(v).__name__ == 'module' and getattr(v, '__name__', '').split('.')[0] in _blocked

    class _Mod:
        __slots__ = ('_m',)
        def __init__(self, m):
            object.__setattr__(self, '_m', m)
        def __getattribute__(self, k):
            if k == '__class__':
                return type(self)
            m = object.__getattribute__(self, '_m')
            if k in ('__name__', '__doc__', '__all__'):
                return getattr(m, k)
            if k == '__dict__':
                out = {}
                for a in dir(m):
                    if a.startswith('_'):
                        continue
                    try:
                        v = getattr(m, a)
                    except Exception:
                        continue
                    if not _hidden(v):
                        out[a] = v
                return out
            if k.startswith('_'):
                raise AttributeError(k)
            v = getattr(m, k)
            if _hidden(v):
                raise AttributeError("'%s' is not accessible in sandbox" % k)
            if type(v).__name__ == 'module':
                return _Mod(v)
            return v
        def __repr__(self):
            return '<sandboxed module %s>' % object.__getattribute__(self, '_m').__name__

    def _safe_import(name, globals=None, locals=None, fromlist=(), level=0):
        if level:
            raise ImportError('relative imports are blocked in sandbox')
        nm = str(name)
        _m = _pre.get(nm.split('.')[0])
        if _m is None:
            raise ImportError("import of '%s' is blocked in sandbox" % (nm,))
        if fromlist and '.' in nm:
            for _part in nm.split('.')[1:]:
                if _part.startswith('_'):
                    raise ImportError("import of '%s' is blocked in sandbox" % (nm,))
                _m = getattr(_m, _part)
                if _hidden(_m):
                    raise ImportError("import of '%s' is blocked in sandbox" % (nm,))
        return _Mod(_m)

    class _Imp:
        __slots__ = ('_f',)
        def __init__(self, f):
            object.__setattr__(self, '_f', f)
        def __getattribute__(self, k):
            if k.startswith('_'):
                raise AttributeError(k)
            return object.__getattribute__(self, k)
        def __call__(self, *a, **k):
            return object.__getattribute__(self, '_f')(*a, **k)

    _col = _pre['collections']
    _nt = _col.namedtuple
    def _nt_shim(typename, field_names, *a, **k):
        if not a and k.get('module') is None:
            k['module'] = '__main__'
        return _nt(typename, field_names, *a, **k)
    _col.namedtuple = _nt_shim
    _enum = sys.modules.get('enum')
    _em = None
    if _enum is not None:
        _em = _enum.EnumMeta
        _mk = _em._create_
        def _mk_shim(cls, *a, **k):
            if k.get('module') is None:
                k['module'] = '__main__'
            return _mk(cls, *a, **k)
        _em._create_ = _mk_shim

    _deny = frozenset(('open', 'io.FileIO', 'os.open', 'glob.glob', 'ctypes.dlopen', 'ctypes.dlsym', 'sys.exit', 'sys._getframe', 'sys._current_frames', 'sys.excepthook', 'sys.unraisablehook', 'sys.settrace', 'sys.setprofile', 'sys.addaudithook', 'sys.set_asyncgen_hooks', 'sys.set_asyncgen_hook_finalizer', 'sys.set_asyncgen_hook_firstiter', 'gc.get_objects', 'gc.get_referrers', 'gc.get_referents', 'builtins.input', 'builtins.breakpoint'))
    _deny_pfx = ('os.', 'posix.', 'nt.', 'subprocess.', 'ctypes.', 'socket.', 'shutil.', 'urllib.', 'http.', 'ftplib.', 'smtplib.', 'pty.', 'tempfile.', 'webbrowser.', '_winapi.', 'winreg.', 'mmap.', 'sqlite3.', 'signal.', 'gc.', 'resource.', 'fcntl.', 'select.', 'ssl.', 'importlib.', 'marshal.', 'pickle.', 'codecs.', 'io.', '_io.', '_thread.', 'threading.', 'pathlib.', 'zipfile.', 'tarfile.', 'glob.', 'scandir.')

    def _audit(ev, args, _a=_allowed, _d=_deny, _p=_deny_pfx, _t=type, _s=str, _e=PermissionError):
        if ev == 'import':
            nm = args[0] if (args and _t(args[0]) is _s) else None
            if nm is None or nm.split('.')[0] not in _a:
                raise _e("sandbox: import of '%s' is blocked" % (nm,))
            return
        if ev == 'exec' or ev == 'compile':
            return
        if ev in _d:
            raise _e('sandbox: %s is blocked' % (ev,))
        for _x in _p:
            if ev.startswith(_x):
                raise _e('sandbox: %s is blocked' % (ev,))

    _ub = dict(vars(builtins))
    for _k in ('open', 'input', 'breakpoint', 'exit', 'quit', 'help', 'copyright', 'credits', 'license', 'eval', 'exec', 'compile', '__loader__', '__spec__'):
        _ub.pop(_k, None)
    _ub['__import__'] = _Imp(_safe_import)
    del _safe_import
    sys.addaudithook(_audit)
    del _audit
    _g = {'__name__': '__main__', '__file__': '<solution>', '__builtins__': _ub}
    del sys, builtins, _ub, _col, _enum, _em, _Imp, _allowed, _deny, _deny_pfx, _n, _f, _src
    globals().clear()
    exec(_code, _g, _g)
_dt_boot()
`;

export async function runJSSandbox(code: string): Promise<string> {
  const isolate = new ivm.Isolate({ memoryLimit: 32 });
  const jail = isolate.createContextSync();
  let stdout = '';
  let outBytes = 0;
  let outputOverflow = false;
  let disposed = false;
  let timedOut = false;
  let oomed = false;
  const disposeOnce = (): void => {
    if (disposed) return;
    disposed = true;
    try { isolate.dispose(); } catch {}
  };
  const appendOut = (chunk: string): void => {
    if (outputOverflow) return;
    outBytes += Buffer.byteLength(chunk, 'utf8');
    if (outBytes > MAX_OUTPUT) {
      outputOverflow = true;
      disposeOnce();
      throw new Error(`Sandbox output limit exceeded (${MAX_OUTPUT} bytes)`);
    }
    stdout += chunk;
  };
  const fmt = (v: unknown): string => {
    if (typeof v === 'string') return v;
    try { return JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x)); }
    catch { return String(v); }
  };
  const log = (...args: unknown[]): void => { appendOut(args.map(fmt).join(' ') + '\n'); };
  const write = (s: unknown): void => { appendOut(String(s)); };
  await jail.global.set('console', {
    log: new ivm.Callback(log),
    error: new ivm.Callback(log),
    warn: new ivm.Callback(log),
    info: new ivm.Callback(log),
    debug: new ivm.Callback(log),
  }, { copy: true });
  await jail.global.set('process', {
    stdout: { write: new ivm.Callback(write) },
    stderr: { write: new ivm.Callback(write) },
  }, { copy: true });
  await jail.global.set('require', new ivm.Callback((mod: string) => {
    throw new Error(`require("${mod}") blocked in sandbox`);
  }), { copy: true });
  let script: ivm.Script;
  try {
    script = isolate.compileScriptSync(`(async () => {\n${code}\n})();`, { filename: 'user.js' });
  } catch (e) {
    disposeOnce();
    throw new Error(`compile: ${(e as Error).message}`);
  }
  let timer: NodeJS.Timeout | undefined;
  let heapWatch: NodeJS.Timeout | undefined;
  let resultRef: ivm.Reference | null = null;
  const joinOut = (v: string | undefined): string => {
    const trimmed = stdout.replace(/\n$/, '');
    if (v === undefined || v === '') return trimmed;
    if (!trimmed) return v;
    return stdout.endsWith('\n') ? stdout + v : trimmed + '\n' + v;
  };
  try {
    heapWatch = setInterval(() => {
      if (disposed) return;
      try {
        const stats = isolate.getHeapStatisticsSync();
        if (stats.used_heap_size + (stats.externally_allocated_size || 0) > 30 * 1024 * 1024) {
          oomed = true;
          disposeOnce();
        }
      } catch {}
    }, 1000);
    timer = setTimeout(() => {
      timedOut = true;
      disposeOnce();
    }, sandbox);
    const result = await script.run(jail, { reference: true, timeout: sandbox, promise: true });
    if (result && typeof result === 'object' && typeof (result as any).copy === 'function') {
      resultRef = result as ivm.Reference;
      try {
        const v = await (result as any).copy();
        if (v === undefined) return joinOut(undefined);
        return joinOut(typeof v === 'string' ? v : fmt(v));
      } catch {
        return joinOut('[unserializable]');
      }
    }
    return joinOut(result !== undefined && result !== null ? String(result) : undefined);
  } catch (e) {
    const msg = (e as Error)?.message || String(e);
    if (outputOverflow) throw new Error(`Sandbox output limit exceeded (${MAX_OUTPUT} bytes)`);
    if (timedOut || /timed out|timeout/i.test(msg)) throw new Error(`Sandbox timeout (${sandbox / 1000}s)`);
    if (oomed || /disposed/i.test(msg)) throw new Error('Sandbox OOM: memory limit exceeded');
    throw e;
  } finally {
    if (timer) clearTimeout(timer);
    if (heapWatch) clearInterval(heapWatch);
    try { resultRef?.release(); } catch {}
    disposeOnce();
  }
}

function killTree(proc: { pid?: number; kill(sig?: NodeJS.Signals | number): boolean }): void {
  try {
    if (process.platform === 'win32' && proc.pid) {
      spawnSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } else if (proc.pid) {
      try { process.kill(-proc.pid, 'SIGKILL'); }
      catch { proc.kill('SIGKILL'); }
    } else {
      proc.kill('SIGKILL');
    }
  } catch {}
}

function buildPythonEnv(): Record<string, string> {
  const env: Record<string, string> = { PATH: process.env.PATH || '' };
  if (process.platform === 'win32') {
    for (const k of ['SystemRoot', 'WINDIR', 'TEMP', 'TMP']) {
      if (process.env[k]) env[k] = process.env[k] as string;
    }
  }
  return env;
}

export function runPythonSandbox(code: string): Promise<string> {
  if (!PYTHON_BIN) return Promise.reject(new Error('Python not installed'));
  const base = `dt_run_${tmpSuffix()}`;
  const wrapperPath = path.join(os.tmpdir(), `${base}.py`);
  const userPath = path.join(os.tmpdir(), `${base}_user.py`);
  const cleanup = (): void => {
    try { fs.unlinkSync(wrapperPath); } catch {}
    try { fs.unlinkSync(userPath); } catch {}
  };
  try {
    fs.writeFileSync(wrapperPath, PY_WRAPPER, { encoding: 'utf-8', flag: 'wx', mode: 0o600 });
    fs.writeFileSync(userPath, code, { encoding: 'utf-8', flag: 'wx', mode: 0o600 });
  } catch (e) {
    cleanup();
    return Promise.reject(e);
  }
  return new Promise((resolve, reject) => {
    const outChunks: Buffer[] = [];
    let outBytes = 0;
    const errChunks: Buffer[] = [];
    let errBytes = 0;
    let settled = false;
    let t: NodeJS.Timeout | undefined;
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      if (t) clearTimeout(t);
      cleanup();
      fn();
    };
    const proc = spawn(PYTHON_BIN, ['-I', wrapperPath, userPath], {
      env: buildPythonEnv(),
      detached: process.platform !== 'win32',
      windowsHide: true,
    });
    proc.on('error', (e: Error) => finish(() => reject(new Error(`Python spawn failed: ${e.message}`))));
    t = setTimeout(() => {
      killTree(proc);
      finish(() => reject(new Error(`Python timeout after ${sandbox / 1000}s`)));
    }, sandbox);
    proc.stdout.on('data', (c: Buffer | string) => {
      if (settled) return;
      const b = Buffer.isBuffer(c) ? c : Buffer.from(c);
      outBytes += b.length;
      if (outBytes > MAX_OUTPUT) {
        killTree(proc);
        finish(() => reject(new Error(`Python output limit exceeded (${MAX_OUTPUT} bytes)`)));
        return;
      }
      outChunks.push(b);
    });
    proc.stderr.on('data', (c: Buffer | string) => {
      const b = Buffer.isBuffer(c) ? c : Buffer.from(c);
      if (errBytes < MAX_OUTPUT) {
        const take = b.subarray(0, MAX_OUTPUT - errBytes);
        errChunks.push(take);
        errBytes += take.length;
      }
    });
    proc.on('close', (exitCode: number | null) => {
      finish(() => {
        if (exitCode !== 0) {
          const errText = Buffer.concat(errChunks).toString('utf8').trim();
          reject(new Error((errText || `Exit ${exitCode}`).slice(0, MAX_OUTPUT)));
        } else {
          resolve(Buffer.concat(outChunks).toString('utf8').trim());
        }
      });
    });
  });
}