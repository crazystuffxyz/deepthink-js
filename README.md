# deepthink-js

Reasoning orchestration, sandboxed code verification, web research, and MCP/HTTP tooling for local and cloud LLMs. Works with Ollama, OpenAI, Anthropic Claude, Google Gemini, xAI Grok, Perplexity, LM Studio, and OpenAI-compatible servers.

## Install

```bash
npm install deepthink-js
```

Requires Node.js 18+ (`"type": "module"`). Optional extras:

- `python3` + `sympy` (`pip install sympy`) for Python math sandboxing, `mpmath` interval bounds, and benchmark verification
- `z3` / `lean` CLIs for optional SMT and Lean 4 tool bridges (`FORMAL_TOOLS`)
- `playwright` for optional headless browser overflow checks (`visualVerify: true`)
- `electron` + `pdf-parse` for `examples/electron_explorer.js`

## Quick start

```js
import Deepthink from 'deepthink-js';

const dt = new Deepthink('qwen3.8:27b');

const answer = await dt.generate('What is the capital of Peru?');

const primes = await dt.generate('How many primes are below 50?', {
  type: 'integer',
  depth: 2,
  checks: 2,
});

await dt.generate('Explain how RSA key exchange works.', {
  depth: 1,
  onChunk: (chunk, meta) => {
    if (meta.kind === 'content') process.stdout.write(chunk);
  },
});

dt.destroy();
```

## Multi-provider setup

Set `clientOptions.provider` in the `Deepthink` constructor:

```js
const oai = new Deepthink('gpt-6.3-astra', [process.env.OPENAI_API_KEY], { provider: 'openai' });
const claude = new Deepthink('claude-opus-5-6', [process.env.ANTHROPIC_API_KEY], { provider: 'claude' });
const gemini = new Deepthink('gemini-helium', [process.env.GEMINI_API_KEY], { provider: 'gemini' });
const grok = new Deepthink('grok-4.7', [process.env.XAI_API_KEY], { provider: 'grok' });
// Perplexity retired Sonar /chat/completions on 2026-09-27; pass useAgentApi: true for /v1/agent.
const pplx = new Deepthink('perplexity/sonar', [process.env.PERPLEXITY_API_KEY], {
  provider: 'perplexity',
  useAgentApi: true,
});
const lms = new Deepthink('qwen3.8-27b', [], { provider: 'lmstudio' });
const compat = new Deepthink('my-model', [process.env.CUSTOM_KEY], {
  provider: 'openai-compat',
  baseUrl: 'https://your-endpoint.example.com/v1',
});
```

Environment variables read as fallbacks: `OLLAMA_HOST`, `OLLAMA_API_KEY`, `OLLAMA_MODEL`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `XAI_API_KEY`, `PERPLEXITY_API_KEY`.

## `Deepthink` API

### Constructor

```js
new Deepthink(model, apiKeys, clientOptions, concurrency, auditModel, extra)
```

- `model`: model identifier (defaults to `process.env.OLLAMA_MODEL || 'qwen3.8:27b'`)
- `apiKeys`: array of API keys rotated across requests (quarantined 60 s after consecutive failures)
- `clientOptions`: `{ provider, baseUrl, host, apiKey, headers, anthropicVersion, blockPrivateIps, useAgentApi }`
- `concurrency`: max concurrent LLM calls (adaptive scaler enabled unless `extra.adaptiveConcurrency === false`)
- `auditModel`: optional separate model for verification checkers (defaults to `model`)

Subscribe to pipeline events with `dt.on('log', e => ...)` and `dt.on('trace', trace => ...)`. Call `dt.destroy()` when finished so listeners and adaptive concurrency state shut down cleanly.

### `generate(input, opts)`

Common options:

- `type`: `'string' | 'integer' | 'double' | 'boolean' | 'json'`
- `depth`: `0-3` (parallel internal reasoning passes before the final answer)
- `checks`: `0-5` (verification checkers plus revision loop)
- `checkStyle`: `'blind'` (checkers see only the claimed answer) or `'full'` (checkers read the full draft)
- `effort`: `'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'auto'`
- `roleModels`: per-role model overrides (`planner`, `algebra`, `geometry`, `code`, `bisociation`, `critic`, `formalizer`, `writer`, `vision`)
- `cognitiveFlow`: run the multi-phase cognitive flow with a clean-context Phase 4 audit
- `cognitiveMemory`: `CognitiveMemory` instance for episodic/semantic/procedural/prospective recall
- `prmLogPath` (or `DEEPTHINK_PRM_LOG`): append `toProcessRewardRows()` records as JSONL
- `calibrationPath` (or `DEEPTHINK_RL_BRIER`): apply Brier-calibrated ballot weights to probes
- `enableCode`: run `isolated-vm` JS + guarded Python sandboxes for numeric and counting queries (default `true`)
- `mcts`: run multi-approach Python consensus when enabled (default `true`)
- `earlyAbort`: cancel collapsing streaming probes mid-generation via `onLogprob` and respawn under a different paradigm
- `answerFormat`: `'bracket'` forces `[value]` on the last line
- `onChunk`: `(chunk, { kind: 'content' | 'thinking' }) => void`
- `onLogprob`: `(entries) => void`
- `images`: data URIs, base64 strings, public `http(s)` image URLs, or local paths in `cwd`/`tmp` (`allowLocalFiles: true` lifts the path cap)
- `signal`: `AbortSignal` to cancel in-flight calls and stop between stages

Alternate reasoning modes passed in `opts`:

- `selfConsistency: true` (`selfConsistencySamples: 5`): parallel temperature-varied sampling and vote
- `debate: true` (`debateRounds: 2`): two-agent debate with AB/BA position-swapped judging
- `planExecute: true`: decompose into steps, execute, self-check, and synthesize
- `tools: true` (or custom tool array, e.g. `ALL_TOOLS` to add `z3_eval` and `lean_check`)
- `reflexion: true`: recall relevant past lessons and store new ones after verifier/sandbox confirmation
- `mixtureModels: ['gpt-6.2-sol', 'claude-sonnet-5-6']`: fan out across models and merge with a judge
- `evolve: true`: evolve system prompt candidates on `BENCH`, updating 1D `nicheBest`, 3D `mapElites`, and `paretoFront`

## Deep research

`runDeepResearch(callChat, topic, opts)` plans queries across 3 depths, crawls via SearXNG and/or Ollama web search, filters by credibility and MMR diversity, verifies claims, builds a typed `evidenceGraph` (`SUPPORTS`, `CONTRADICTS`, `SUPERSEDES`, `DERIVED_FROM`) with primary-source authority weighting, runs causal-overreach checks, writes a cited report, and executes critic/repair passes.

Legacy `.xls` and `.ods` extraction via `xlsx@0.18.5` is disabled because npm stops at `0.18.5` with unpatched advisories; convert spreadsheets to `.xlsx` or `.csv`.

## Code generation, sandboxing & formal tools

- `generateAndRunCode(callChat, task, problem, opts)` runs parallel MCTS Python algorithms or paired JS + Python implementations with optional multi-input `differentialFuzz` and `deltaDebugInput` shrinking.
- `generateAndRunProject(callChat, task, opts)` generates multi-file Node/Express apps, checks syntax without executing files, runs `npm install --ignore-scripts`, tests endpoints in a stripped env, and runs optional Playwright overflow checks when `visualVerify: true`.
- `runJSSandbox(code)` executes inside an `isolated-vm` isolate (32 MB cap, `require` blocked). `runPythonSandbox(code)` runs in `-I` mode with a restricted import hook (best-effort isolation; use OS containers for hostile multi-tenant input).
- `thinking/geniusEngine.ts` exposes Berlekamp-Massey, modular period detection, Newton differences, interval arithmetic (plus optional `mpmath.iv`), Noether symmetry hints, boundary fuzzing, `verifyIntegralDerivative`, `runZ3Bridge`, and `runLeanBridge`.

## HTTP proxies & MCP server

- **Effort proxy (`npm run proxy`, port `11436`)**: proxies `/api/*` Ollama routes to `$OLLAMA_HOST`, plus `/v1/chat/completions`, `/v1/responses`, `/v1/completions`, `/v1/messages`, and `/v1beta/models/:model:generateContent`.
- **Engine proxy (`npm run proxy:engine`, port `8000`)**: routes OpenAI `/v1/chat/completions`, Anthropic `/v1/messages`, and streamable HTTP `/mcp` through the engine.
- **MCP server (`npm run mcp`)**: stdio server exposing LLM, research, graph-agent, MCTS/beam search, document parsing, codebase search, memory, skill export, SVG vision, and runner tools.

Set `DEEPTHINK_API_KEY` before binding either proxy off loopback (`127.0.0.1` / `::1`). Set `DEEPTHINK_FS_ROOTS` (or `DEEPTHINK_ALLOW_ANY_FS=1`) if MCP file tools need access outside `cwd` and `os.tmpdir()`.

## Decision models, evolution & memory consolidation

`decision/client.ts` wraps fast structured classification (`decide()`, `planEffortConfig()`, `assessIntuition()`, `triageCandidate()`, `assessToolRisk()`) and falls back to heuristics when unreachable.

```bash
npm run evolve
npm run rl -- --pop 4 --gens 2
npm run consolidate -- --traces benchmarks/results/traces
```

## Build & test

```bash
npm run build
npm run test:fast
node scripts/smokeOffline.js
```

Run `npm test` when an LLM provider is configured to execute the live integration suite.

## Security

If you discover a security vulnerability in `deepthink-js`, please report it privately through [GitHub's private vulnerability reporting](https://github.com/crazystuffxyz/deepthink-js/security/advisories/new).

Please avoid opening public issues for unpatched security vulnerabilities. Responsible disclosure is appreciated.

## Acknowledgements

Special thanks to [@joaomhmpereira](https://github.com/joaomhmpereira) for responsibly reporting security vulnerabilities and helping improve the security of `deepthink-js`.

## License

MIT