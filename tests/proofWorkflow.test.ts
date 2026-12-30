// tests/proofWorkflow.test.ts
// proof-detection workflow checks against the SHIPPED Deepthink pipeline.
// runs as a plain node test (node strips the types; node >= 22.18 default):
//   node tests/proofWorkflow.test.ts
// all model calls go through a stubbed callChat — no network, no ollama.

import Deepthink from '../dist/index.js';

type Msg = { role: string; content: string };
type Call = { messages: Msg[]; opts: Record<string, unknown> };
type StubResult = { content: string; promptTokens: number; responseTokens: number };
type CallChatFn = (
  messages: Msg[],
  stream: boolean,
  onChunk: unknown,
  opts: Record<string, unknown>
) => Promise<StubResult>;

function makeStub(reply = '42') {
  const calls: Call[] = [];
  const dt = new Deepthink('stub-model', [], { provider: 'ollama' });
  const stubbed: CallChatFn = async (messages, _stream, _onChunk, opts) => {
    calls.push({ messages, opts });
    return { content: reply, promptTokens: 1, responseTokens: 1 };
  };
  (dt as unknown as { callChat: CallChatFn }).callChat = stubbed;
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

for (let i = 0; i < proofInputs.length; i++) {
  const p = proofInputs[i];
  const { dt, calls } = makeStub('{"verdict":"YES","reason":"ok"}');
  try {
    await dt.runChecks(p, 'ANSWER: yes', 3, { checkStyle: 'full' });
    const text = allText(calls);
    check(
      `proof personas fire: ${p.slice(0, 44)}`,
      text.includes('Check for missing boundary cases')
        && text.includes('Flag unjustified')
        && text.includes('Hunt a counterexample')
    );
  } finally {
    dt.destroy();
  }
}

for (let i = 0; i < nonProofInputs.length; i++) {
  const p = nonProofInputs[i];
  const { dt, calls } = makeStub('{"verdict":"YES","reason":"ok"}');
  try {
    await dt.runChecks(p, 'ANSWER: 42', 3, { checkStyle: 'full' });
    const text = allText(calls);
    check(
      `no proof personas: ${p.slice(0, 44)}`,
      !/Check for missing boundary cases|Flag unjustified|Hunt a counterexample/.test(text)
    );
  } finally {
    dt.destroy();
  }
}

{
  const hardProof =
    'Prove that for all integers n ≥ 3, if we list the divisors of n! in increasing order, the differences between consecutive divisors form a non-decreasing sequence. Consider the prime factorization and the distribution of divisors, the multiplicative structure of factorials, and construct a rigorous argument by induction for every integer n in the range.';
  const { dt, calls } = makeStub('42');
  try {
    await dt.generate(hardProof, { depth: 0, checks: 0 });
    const user = calls[calls.length - 1].messages.filter((m) => m.role === 'user').map((m) => m.content).join('\n');
    check('long proof problem gets re-check directive', user.includes('Re-check this step by step before answering.'));
    check('enumeration problem gets boundary-values directive', user.includes('Explicitly check boundary values'));
    check('hard proof fires at least one model call', calls.length >= 1);
  } finally {
    dt.destroy();
  }
}
{
  const { dt, calls } = makeStub('42');
  try {
    await dt.generate('Compute 2^100', { depth: 0, checks: 0 });
    const user = calls[calls.length - 1].messages.filter((m) => m.role === 'user').map((m) => m.content).join('\n');
    check('short compute problem gets no re-check directive', !user.includes('Re-check this step by step before answering.'));
    check('non-enumeration gets no boundary-values directive', !user.includes('Explicitly check boundary values'));
  } finally {
    dt.destroy();
  }
}
{
  const borderline = 'Find all primes p such that p + 2 is also prime';
  const { dt, calls } = makeStub('42');
  try {
    await dt.generate(borderline, { depth: 0, checks: 0 });
    const user = calls[calls.length - 1].messages.filter((m) => m.role === 'user').map((m) => m.content).join('\n');
    check('enumeration primes question gets boundary-values directive', user.includes('Explicitly check boundary values'));
  } finally {
    dt.destroy();
  }
}

console.log(`\nproofWorkflow: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);