// tests/proofWorkflow.test.ts
// proof-detection workflow checks against the SHIPPED Deepthink pipeline.
// runs as a plain node test (node strips the types; node >= 22.18 default):
//   node tests/proofWorkflow.test.ts
// all model calls go through a stubbed callChat — no network, no ollama.

import Deepthink from '../dist/index.js';

type Msg = { role: string; content: string };
type Call = { messages: Msg[]; opts: Record<string, unknown> };

function makeStub(reply = '42') {
  const calls: Call[] = [];
  const dt = new Deepthink('stub-model', [], { provider: 'ollama' });
  (dt as unknown as { callChat: (...a: unknown[]) => Promise<{ content: string }> }).callChat = async (
    messages: Msg[],
    _stream: boolean,
    _onChunk: unknown,
    opts: Record<string, unknown>
  ) => {
    calls.push({ messages, opts });
    return { content: reply, promptTokens: 1, responseTokens: 1 };
  };
  return { dt, calls };
}

let pass = 0;
let fail = 0;
function check(label: string, cond: boolean): void {
  if (cond) {
    pass++;
    console.log(`  ok  ${label}`);
  } else {
    fail++;
    console.log(`  FAIL ${label}`);
  }
}

const allText = (calls: Call[]): string =>
  calls.map((c) => c.messages.map((m) => m.content).join('\n')).join('\n');

const proofInputs = [
  'Prove that for all integers n ≥ 3, the sum of the first n cubes is a square.',
  'Show that the sequence is monotonic.',
  'Find all functions f: R -> R such that f(x + y) = f(x) + f(y).',
  'Determine all integers n such that n^2 - n + 41 is prime.',
  'For every positive integer n, prove the identity holds.',
  'Must be divisible by 3 for all n.',
];

const nonProofInputs = [
  'Compute 2^100',
  'What is the value of x?',
  'Calculate the sum of 1 to 100',
  'Evaluate the integral of x^2 from 0 to 1',
  'Find the value of n that satisfies 2n = 10',
];

// ---- isProofProblem: proof-only checker personas fire on proof inputs ----
for (const p of proofInputs) {
  const { dt, calls } = makeStub('{"verdict":"YES","reason":"ok"}');
  await dt.runChecks(p, 'ANSWER: yes', 3, { checkStyle: 'full' });
  const text = allText(calls);
  check(
    `proof personas fire: ${p.slice(0, 44)}`,
    text.includes('Case Exhaustion Checker') && text.includes('Lemma Validator') && text.includes('Counterexample Hunter')
  );
}
for (const p of nonProofInputs) {
  const { dt, calls } = makeStub('{"verdict":"YES","reason":"ok"}');
  await dt.runChecks(p, 'ANSWER: 42', 3, { checkStyle: 'full' });
  const text = allText(calls);
  check(
    `no proof personas: ${p.slice(0, 44)}`,
    !/Case Exhaustion Checker|Lemma Validator|Counterexample Hunter/.test(text)
  );
}

// ---- estimateDifficulty: budget forcing lands on hard proof problems ----
{
  const hardProof =
    'Prove that for all integers n ≥ 3, if we list the divisors of n! in increasing order, the differences between consecutive divisors form a non-decreasing sequence. Consider the prime factorization and the distribution of divisors, the multiplicative structure of factorials, and construct a rigorous argument by induction for every integer n in the range.';
  const { dt, calls } = makeStub('42');
  await dt.generate(hardProof, { depth: 0, checks: 0 });
  const user = calls[calls.length - 1].messages.filter((m) => m.role === 'user').map((m) => m.content).join('\n');
  check('long proof problem gets budget forcing', user.includes('Wait. Let me reconsider this step by step.'));
  check('enumeration problem gets edge-case directive', user.includes('explicitly list ALL edge cases and boundary values'));
  check('hard proof fires at least one model call', calls.length >= 1);
}
{
  const { dt, calls } = makeStub('42');
  await dt.generate('Compute 2^100', { depth: 0, checks: 0 });
  const user = calls[calls.length - 1].messages.filter((m) => m.role === 'user').map((m) => m.content).join('\n');
  check('short compute problem gets no budget forcing', !user.includes('Wait. Let me reconsider this step by step.'));
  check('non-enumeration gets no edge-case directive', !user.includes('explicitly list ALL edge cases and boundary values'));
}
{
  const borderline = 'Find all primes p such that p + 2 is also prime';
  const { dt, calls } = makeStub('42');
  await dt.generate(borderline, { depth: 0, checks: 0 });
  const user = calls[calls.length - 1].messages.filter((m) => m.role === 'user').map((m) => m.content).join('\n');
  check('enumeration primes question gets edge-case directive', user.includes('explicitly list ALL edge cases and boundary values'));
}

console.log(`\nproofWorkflow: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
