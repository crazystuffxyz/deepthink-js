// codeGenerator/sandbox.ts
// isolated-vm for JS, subprocess fallback for python. never pass host
// modules across the isolation wall; the prototype chain leaks.
// python isolation is best-effort at the python level only, not an OS sandbox.
import ivm from 'isolated-vm';
import { spawn, spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
export const sandbox = 20_000;
export const tmpSuffix = () => `${Date.now()}_${Math.random().toString(36).slice(2)}`;
function resolvePython() {
    // probe like we spawn: the WindowsApps python3 alias only works through a shell
    for (const bin of ['python3', 'python', 'py']) {
        try {
            const r = spawnSync(bin, ['-c', 'import sys; print(sys.version_info[0])'], {
                encoding: 'utf8', timeout: 5000, windowsHide: true,
            });
            if (r.status === 0 && String(r.stdout || '').trim() === '3')
                return bin;
        }
        catch { /* try next */ }
    }
    return null;
}
export const PYTHON_BIN = resolvePython();
const MAX_OUTPUT = 1024 * 1024;
const PY_CPU_SECONDS = Math.ceil(sandbox / 1000);
const PY_WRAPPER = `def _dt_boot():
    import sys, builtins
    try:
        import resource
        resource.setrlimit(resource.RLIMIT_CPU, (${PY_CPU_SECONDS}, ${PY_CPU_SECONDS + 1}))
        resource.setrlimit(resource.RLIMIT_AS, (1024 * 1024 * 1024, 1024 * 1024 * 1024))
    except Exception:
        pass
    _oi = builtins.__import__
    _allowed = frozenset(('math', 'fractions', 'itertools', 'functools', 'statistics', 'decimal', 'cmath', 'random', 'collections', 're', 'json', 'sympy', '__future__'))
    _blocked = frozenset(('os', 'sys', 'subprocess', 'socket', 'ctypes', 'multiprocessing', 'importlib', 'shutil', 'pathlib', 'io', 'builtins', 'posix', 'nt', 'threading', 'signal', 'pickle', 'gc', 'inspect', 'types', 'tempfile', 'resource', 'enum', 'copyreg', 'codecs', 'urllib', 'http', 'ssl', 'webbrowser', 'marshal', 'pty', 'fcntl'))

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
        if str(name).split('.')[0] not in _allowed:
            raise ImportError("import of '%s' is blocked in sandbox" % (name,))
        return _Mod(_oi(name, globals, locals, fromlist, level))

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

    _ub = dict(vars(builtins))
    for _k in ('open', 'input', 'breakpoint', 'exit', 'quit', 'help', 'copyright', 'credits', 'license', 'eval', 'exec', 'compile'):
        _ub.pop(_k, None)
    _ub['__import__'] = _Imp(_safe_import)
    del _safe_import
    with open(sys.argv[1], 'r', encoding='utf-8') as _f:
        _src = _f.read()
    _code = compile(_src, '<solution>', 'exec')
    _g = {'__name__': '__main__', '__file__': '<solution>', '__builtins__': _ub}
    globals().clear()
    exec(_code, _g, _g)
_dt_boot()
`;
export async function runJSSandbox(code) {
    const isolate = new ivm.Isolate({ memoryLimit: 32 });
    const jail = isolate.createContextSync();
    let stdout = '';
    const fmt = (v) => {
        if (typeof v === 'string')
            return v;
        try {
            return JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x));
        }
        catch {
            return String(v);
        }
    };
    const log = (...args) => { stdout += args.map(fmt).join(' ') + '\n'; };
    const write = (s) => { stdout += String(s); };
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
    // require callback was a host-leak vector; block it instead
    await jail.global.set('require', new ivm.Callback((mod) => {
        throw new Error(`require("${mod}") blocked in sandbox`);
    }), { copy: true });
    const wrapped = `(async () => {\n${code}\n})();`;
    let script;
    try {
        script = isolate.compileScriptSync(wrapped, { filename: 'user.js' });
    }
    catch (e) {
        isolate.dispose();
        throw new Error(`compile: ${e.message}`);
    }
    let timer;
    let cpuLogger;
    let disposed = false;
    let timedOut = false;
    let oomed = false;
    const disposeOnce = () => {
        if (disposed)
            return;
        disposed = true;
        try {
            isolate.dispose();
        }
        catch { /* ignore */ }
    };
    const joinOut = (v) => {
        const trimmed = stdout.replace(/\n$/, '');
        if (v === undefined || v === '')
            return trimmed;
        if (!trimmed)
            return v;
        return stdout.endsWith('\n') ? stdout + v : trimmed + '\n' + v;
    };
    try {
        cpuLogger = setInterval(() => {
            if (disposed)
                return;
            try {
                const stats = isolate.getHeapStatisticsSync();
                if (stats.used_heap_size > 30 * 1024 * 1024) {
                    oomed = true;
                    disposeOnce();
                }
            }
            catch { /* isolate already gone */ }
        }, 1000);
        timer = setTimeout(() => {
            timedOut = true;
            disposeOnce();
        }, sandbox);
        const result = await script.run(jail, { reference: true, timeout: sandbox, promise: true });
        if (result && typeof result === 'object' && typeof result.copy === 'function') {
            // isolate ref; pull it across the boundary
            try {
                const v = await result.copy();
                if (v === undefined)
                    return joinOut(undefined);
                if (typeof v === 'string')
                    return joinOut(v);
                return joinOut(fmt(v));
            }
            catch {
                return joinOut('[unserializable]');
            }
        }
        return joinOut(result !== undefined && result !== null ? String(result) : undefined);
    }
    catch (e) {
        const msg = e?.message || String(e);
        if (timedOut || /timed out|timeout/i.test(msg))
            throw new Error(`Sandbox timeout (${sandbox / 1000}s)`);
        if (oomed || /disposed/i.test(msg))
            throw new Error('Sandbox OOM: memory limit exceeded');
        throw e;
    }
    finally {
        if (timer)
            clearTimeout(timer);
        if (cpuLogger)
            clearInterval(cpuLogger);
        disposeOnce();
    }
}
function killTree(proc) {
    try {
        if (process.platform === 'win32' && proc.pid) {
            spawnSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
        }
        else {
            proc.kill('SIGKILL');
        }
    }
    catch { /* already gone */ }
}
export function runPythonSandbox(code) {
    if (!PYTHON_BIN)
        return Promise.reject(new Error('Python not installed'));
    const base = `dt_run_${tmpSuffix()}`;
    const wrapperPath = path.join(os.tmpdir(), `${base}.py`);
    const userPath = path.join(os.tmpdir(), `${base}_user.py`);
    fs.writeFileSync(wrapperPath, PY_WRAPPER, 'utf-8');
    fs.writeFileSync(userPath, code, 'utf-8');
    return new Promise((resolve, reject) => {
        let out = '', err = '';
        let settled = false;
        let t;
        const cleanup = () => {
            try {
                fs.unlinkSync(wrapperPath);
            }
            catch { /* ignore */ }
            try {
                fs.unlinkSync(userPath);
            }
            catch { /* ignore */ }
        };
        const finish = (fn) => {
            if (settled)
                return;
            settled = true;
            if (t)
                clearTimeout(t);
            cleanup();
            fn();
        };
        const proc = spawn(PYTHON_BIN, ['-I', wrapperPath, userPath], {
            env: { PATH: process.env.PATH || '' },
            windowsHide: true,
        });
        proc.on('error', (e) => finish(() => reject(new Error(`Python spawn failed: ${e.message}`))));
        t = setTimeout(() => {
            killTree(proc);
            finish(() => reject(new Error(`Python timeout after ${sandbox / 1000}s`)));
        }, sandbox);
        proc.stdout.on('data', (c) => {
            if (settled)
                return;
            out += String(c);
            if (out.length > MAX_OUTPUT) {
                killTree(proc);
                finish(() => reject(new Error(`Python output limit exceeded (${MAX_OUTPUT} bytes)`)));
            }
        });
        proc.stderr.on('data', (c) => {
            if (err.length < MAX_OUTPUT)
                err += String(c);
        });
        proc.on('close', (exitCode) => {
            finish(() => {
                if (exitCode !== 0)
                    reject(new Error((err || `Exit ${exitCode}`).trim().slice(0, MAX_OUTPUT)));
                else
                    resolve(out.trim());
            });
        });
    });
}
