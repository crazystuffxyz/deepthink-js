// scripts/evalSymbolic.test.js
// regression test for the symbolic-expression evaluator used by the
// Putnam scorers. run: node scripts/evalSymbolic.test.js
// the evaluator now lives in thinking/safeMath.ts (no Function/eval) — this
// file only pins its behaviour and the injection rejects.

import { evalSymbolicMatch } from '../dist/thinking/safeMath.js';

const cases = [
  ['frac dt form', '\\frac{1 - e^{-2}}{2}', 0.4323, true],
  ['frac plain form', '\\frac{1}{2}(1 - e^{-2})', 0.4323, true],
  ['plain parens', '1/2(1 - e^-2)', 0.4323, true],
  ['trailing chain', '(1 - e^-2)/2', 0.4323, true],
  ['1/pi', '\\frac{1}{\\pi}', 0.3183, true],
  ['neg half', '-1/2', -0.5, true],
  ['neg frac', '-\\frac{1}{2}', -0.5, true],
  ['no expr', 'the answer is clearly not here', 0.4323, false],
  ['wrong value', '(1 - e^-2)', 0.4323, false],
  ['long prose with expr', 'We compute the limit and find that \\frac{1 - e^{-2}}{2} is the final value, which completes the proof.', 0.4323, true],
  ['nested frac', '\\frac{\\frac{1}{2}}{3}', 1 / 6, true],
  ['sqrt form', '\\frac{\\sqrt{2}}{2}', 0.7071, true],
  // model output is untrusted: identifiers/globals must never be evaluated
  ['process.pid', 'process.pid+0', process.pid, false],
  ['process.exit', 'process.exit(1)', 42, false],
  ['global access', 'global.x+0', 0.4323, false],
];

let pass = 0;
for (const [name, input, ref, want] of cases) {
  const got = evalSymbolicMatch(input, ref, 0.01);
  const ok = got === want;
  if (ok) pass++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name} → ${got} (want ${want})`);
}
console.log(`\n${pass}/${cases.length} cases pass`);
process.exit(pass === cases.length ? 0 : 1);
