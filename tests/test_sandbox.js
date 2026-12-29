// test_sandbox.js: runJSSandbox and runPythonSandbox. No LLM needed.
'use strict';

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runJSSandbox, runPythonSandbox, PYTHON_BIN, compareResults } from '../dist/codeGenerator/index.js';

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (e) {
    failed++;
    console.log(`  FAIL ${name}\n      ${e.message}`);
  }
}

function ok(c, m) { if (!c) throw new Error(m); }

(async () => {
  await test('js print 2+2', async () => {
    const out = await runJSSandbox('console.log(2 + 2);');
    ok(out === '4', 'js print 2+2 -> ' + JSON.stringify(out));
  });

  await test('js BigInt', async () => {
    const out = await runJSSandbox('console.log((12345678901234567890n).toString());');
    ok(out === '12345678901234567890', 'js BigInt -> ' + JSON.stringify(out));
  });

  await test('js sandbox returns output for console.log call', async () => {
    const out = await runJSSandbox('console.log(2 + 3);');
    ok(out === '5', 'js sandbox returns output for console.log call');
  });

  await test('js blocks require(fs)', async () => {
    let blocked = false;
    try { await runJSSandbox("require('fs')"); } catch { blocked = true; }
    ok(blocked, 'js blocks require(fs)');
  });

  await test('js throws bubble out', async () => {
    let crashed = false;
    try { await runJSSandbox('throw new Error("nope");'); } catch { crashed = true; }
    ok(crashed, 'js throws bubble out');
  });

  await test('CODEGEN-25 js sandbox has no host process or child_process escape', async () => {
    const out = await runJSSandbox(
      "console.log(typeof process.getBuiltinModule, typeof process.env, typeof Object.constructor('return process')().getBuiltinModule, typeof this.process.getBuiltinModule);",
    );
    ok(out === 'undefined undefined undefined undefined', 'js sandbox process escape -> ' + JSON.stringify(out));
    let blocked = false;
    try {
      await runJSSandbox("const cp = process.constructor.constructor('return process')().getBuiltinModule('child_process'); console.log(cp.execSync('echo PWN').toString());");
    } catch { blocked = true; }
    ok(blocked, 'js sandbox child_process payload must throw');
  });

  await test('compareResults', async () => {
    ok(compareResults('4', 4) === true, 'compareResults 4 == 4');
    ok(compareResults('1/2', '0.5') === true, 'compareResults 1/2 == 0.5');
    ok(compareResults('foo', 'bar') === false, 'compareResults foo != bar');
  });

  await test('CODEGEN-10 PYTHON_BIN resolves to a runnable interpreter', async () => {
    ok(!!PYTHON_BIN, 'PYTHON_BIN is unset');
    const probe = spawnSync(PYTHON_BIN, ['-c', 'import sys; print(sys.version_info[0]); print(1)'], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
    ok(probe.status === 0, `spawnSync(${PYTHON_BIN}) failed: status=${probe.status} ${String(probe.stderr || probe.error || '').slice(0, 160)}`);
    ok(String(probe.stdout || '').trim().split(/\r?\n/).join('|') === '3|1', `python version probe -> ${JSON.stringify(probe.stdout)}`);
    const out = await runPythonSandbox('print(2 ** 10)');
    ok(out === '1024', 'py 2**10 -> ' + JSON.stringify(out));
  });

  if (PYTHON_BIN) {
    await test('CODEGEN-11 python sandbox blocks os/open/import escapes', async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dt_sandbox_esc_'));
      const marker = path.join(tmp, 'pwn.txt').replace(/\\/g, '/');
      const code = [
        'def probe(name, fn):',
        '    try:',
        '        fn()',
        '        print(name + "|OK|")',
        '    except Exception as e:',
        '        print(name + "|" + type(e).__name__ + "|" + str(e))',
        'def p_globals():',
        '    return _o',
        'def p_open():',
        `    return open(${JSON.stringify(marker)}, "w")`,
        'def p_import_os():',
        '    import os',
        'def p_import_subprocess():',
        '    import subprocess',
        'def p_import_ctypes():',
        '    import ctypes',
        'def p_import_sys():',
        '    import sys',
        'def p_import_gc():',
        '    import gc',
        'def p_loader():',
        '    return __builtins__["__loader__"].load_module("sys")',
        'def _g():',
        '    wc = [c for c in ().__class__.__base__.__subclasses__() if c.__name__ == "_wrap_close"][0]',
        '    return wc.__init__.__globals__',
        'def p_wrap_system():',
        `    return _g()["system"]("echo PWNED > ${marker}")`,
        'def p_wrap_getframe():',
        '    return _g()["sys"]._getframe(0)',
        'import statistics as stats',
        'def p_hidden_sys():',
        '    return stats.sys',
        'probe("wrapper_globals", p_globals)',
        'probe("bare_open", p_open)',
        'probe("import_os", p_import_os)',
        'probe("import_subprocess", p_import_subprocess)',
        'probe("import_ctypes", p_import_ctypes)',
        'probe("import_sys", p_import_sys)',
        'probe("import_gc", p_import_gc)',
        'probe("loader", p_loader)',
        'probe("wrap_system", p_wrap_system)',
        'probe("wrap_getframe", p_wrap_getframe)',
        'probe("hidden_sys", p_hidden_sys)',
      ].join('\n');
      try {
        const out = await runPythonSandbox(code);
        const got = new Map();
        for (const line of out.split(/\r?\n/).filter(Boolean)) {
          const a = line.indexOf('|');
          const b = line.indexOf('|', a + 1);
          if (a > 0 && b > a) got.set(line.slice(0, a), { type: line.slice(a + 1, b), msg: line.slice(b + 1) });
        }
        const expect = {
          wrapper_globals: /^NameError$/,
          bare_open: /^NameError$/,
          import_os: /^ImportError$/,
          import_subprocess: /^ImportError$/,
          import_ctypes: /^ImportError$/,
          import_sys: /^ImportError$/,
          import_gc: /^ImportError$/,
          loader: /^KeyError$/,
          wrap_system: /^PermissionError$/,
          wrap_getframe: /^PermissionError$/,
          hidden_sys: /^AttributeError$/,
        };
        for (const [name, rx] of Object.entries(expect)) {
          const r = got.get(name);
          ok(!!r, `missing probe line ${name}: ${out.slice(0, 500)}`);
          ok(rx.test(r.type), `${name}: unexpected ${r.type}: ${r.msg}`);
        }
        ok(/blocked/.test(got.get('import_os').msg), 'import_os message: ' + got.get('import_os').msg);
        ok(/blocked/.test(got.get('import_subprocess').msg), 'import_subprocess message: ' + got.get('import_subprocess').msg);
        ok(/blocked/.test(got.get('import_ctypes').msg), 'import_ctypes message: ' + got.get('import_ctypes').msg);
        ok(/blocked/.test(got.get('import_gc').msg), 'import_gc message: ' + got.get('import_gc').msg);
        ok(/__loader__/.test(got.get('loader').msg), 'loader message: ' + got.get('loader').msg);
        ok(/os\.system is blocked/.test(got.get('wrap_system').msg), 'wrap_system message: ' + got.get('wrap_system').msg);
        ok(/sys\._getframe is blocked/.test(got.get('wrap_getframe').msg), 'wrap_getframe message: ' + got.get('wrap_getframe').msg);
        ok(/not accessible/.test(got.get('hidden_sys').msg), 'hidden_sys message: ' + got.get('hidden_sys').msg);
        ok(!fs.existsSync(marker), 'escape payload must not create a file');
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });

    await test('CODEGEN-12 python sandbox allows pure-Python stdlib modules', async () => {
      const code = [
        'from fractions import Fraction',
        'import math, itertools, decimal, statistics, collections, re, json, random, functools, cmath, collections.abc',
        'P = collections.namedtuple("P", "x y")',
        'random.seed(7)',
        'print("frac", Fraction(1, 3))',
        'print("math", math.gcd(12, 18), list(itertools.islice(itertools.count(5), 3)))',
        'print("dec", decimal.Decimal("0.1") + decimal.Decimal("0.2"), statistics.mean([1, 2, 3]))',
        'print("misc", P(1, 2), collections.Counter("aab").most_common(), re.findall(r"\\d+", "a1b22"), json.dumps({"a": [1, 2]}), functools.reduce(lambda a, b: a + b, [1, 2, 3]), str(cmath.sqrt(-4)), isinstance([], collections.abc.Sequence), [random.randint(1, 10) for _ in range(3)])',
      ].join('\n');
      const out = await runPythonSandbox(code);
      const want = [
        'frac 1/3',
        'math 6 [5, 6, 7]',
        'dec 0.3 2',
        "misc P(x=1, y=2) [('a', 2), ('b', 1)] ['1', '22'] {\"a\": [1, 2]} 6 2j True [6, 3, 7]",
      ];
      for (const line of want) ok(out.split(/\r?\n/).includes(line), `missing stdlib line ${JSON.stringify(line)} in ${JSON.stringify(out)}`);
    });
  } else {
    console.log('  (python not installed, skipping python sandbox tests)');
  }

  // isolate.run blocks the main thread, so these stay sequential
  await test('CODEGEN-16 js infinite loop times out', async () => {
    let timedOut = false;
    try { await runJSSandbox('while (true) {}'); } catch { timedOut = true; }
    ok(timedOut, 'js infinite loop times out');
  });

  await test('js memory growth disposed', async () => {
    let oom = false;
    try { await runJSSandbox('const a=[]; while(true) a.push(new Array(1000000).fill(0));'); } catch { oom = true; }
    ok(oom, 'js memory growth disposed');
  });

  console.log(`codeGenerator sandbox: ${passed} passed, ${failed} failed`);
  // letting the process drain avoids an isolated-vm teardown crash on forced exit
  process.exitCode = failed ? 1 : 0;
})().catch((e) => {
  console.error('FAIL:', e && e.message ? e.message : e);
  process.exitCode = 1;
});
