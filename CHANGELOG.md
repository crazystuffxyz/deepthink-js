# Changelog

## v2.2.0

### Security
- Replaced `Function(...)` symbolic answer evaluation with the pure AST parser in `thinking/safeMath.ts` (`evalSymbolicMatch`) to prevent code execution from untrusted model replies (`CWE-94`).
- Switched `checkSyntaxAST` in `codeGenerator/fileBlocks.ts` from shell `execSync` interpolation to `execFileSync` with `--` / `-I` argument isolation (`CWE-78`).
- Removed `xlsx@0.18.5` dynamic fallbacks from `internet/extractFromUrl.ts` and `src/mcp-server/documents.js` and updated transitive overrides to resolve all `npm audit` advisories.
- Thanks to `@joaomhmpereira` for responsibly reporting the `evalSymbolic` and `checkSyntaxAST` issues.

### Added
- Restored `runCognitiveFlow` in `thinking/cognitive.ts` with a clean-context Phase 4 audit and re-exported `thinking/cognitiveMemory.ts` helpers.
- Added `thinking/worldModel.ts`: sandboxed `executeStateTrace`, `buildCoordinateSvgSketch`, `verifyDiagramWithVision`, `checkFermiDimensions`, `loadCalibrationWeights`, `calibrationWeightFor`, `checkAmbiguityAndAbstain`, and `formatAssumptionLedger`.
- Added Berlekamp-Massey recurrence recovery, modular period detection, Newton difference formulas, optional `mpmath.iv` interval bounds, Noether symmetry detection, boundary fuzzing, `verifyIntegralDerivative`, `verifySmallNBruteForce`, `runZ3Bridge`, and `runLeanBridge` in `thinking/geniusEngine.ts` (plus `FORMAL_TOOLS` / `ALL_TOOLS` in `thinking/toolUse.ts`).
- Added `max-flow`, `tree DP`, and `Mobius inversion` reductions plus `isomorphicDualize`, `checkWitnessAndImpossibility`, and `checkConstraintPerturbation` in `thinking/discovery.ts`.
- Added `primarySourceWeight`, typed `buildEvidenceGraph` (`SUPPORTS`, `CONTRADICTS`, `SUPERSEDES`, `DERIVED_FROM`), and causal-overreach checks in `thinking/researchAgent.ts`.
- Added `replayTrace` in `thinking/trace.ts`, streaming `onLogprob` callbacks in `providers/index.ts`, mid-stream `makeEarlyAbort` probe cancellation/respawn, calibration weights, discriminating synthesis prompts, and Schoenfeld pivot checks in `thinking/think.ts`.
- Added specialist `roleModels` routing, optional latent-intent framing via `decision/`, prospective reminders, and PRM JSONL logging in `thinking/deepthink.ts`.
- Added `deltaDebugInput` shrinking to `differentialFuzz` (`codeGenerator/python.ts`) and optional Playwright `visualVerifyProject` (`codeGenerator/run.ts`).
- Added 3D `(domain x style x budget)` `mapElites` and `exportParetoFront` (`thinking/evolvedThinking.ts`), self-play `generateCurriculum` and `paretoFront` (`scripts/rlLoop.js`), and offline `scripts/consolidateMemory.js`.

### Changed
- Tightened `deepthink_git` flag validation in `src/mcp-server/runner.js` to block attached `-c`/`-C` forms, `--ext-diff`, `--textconv`, and `--output`.
- Updated `src/mcp-server/schemas.js` descriptions to match hardened runtime behavior.
- Added opt-in `useAgentApi: true` for Perplexity's `POST https://api.perplexity.ai/v1/agent` endpoint (Sonar Chat Completions ended 2026-09-27); legacy `/chat/completions` remains the default for backward compatibility.
- Updated `Deepthink` default model fallback to `qwen3.8:27b` (`OLLAMA_MODEL` still overrides), updated `scripts/testMultimodal.js` and `examples/electron_explorer.js` vision defaults to `qwen3.8:27b`.
- Skipped startup `/api/tags` probe in `src/effortProxy.js` when `DEEPTHINK_PROXY_NO_LISTEN=1`.

### Fixed
- Fixed `TS7006` implicit `any` in `thinking/researchAgent.ts:922` (`resolveLocalFile`).
- Fixed `WriteStream` listener leak in `scan.cjs` (`writeChunk`).
- Fixed `BeliefGraph.refute()` queue shift complexity from `O(V^2)` to `O(V + E)`.
- Fixed `captureBounds` offset calculation in `thinking/quantEngine.ts` when trailing `%` or whitespace follows numeric capture groups.
- Fixed double `Deepthink` instantiation and missing `destroy()` in `scripts/rlLoop.js`.
- Fixed `ROOT` path bug in `scripts/benchmarks/putnamDiag.js`.
- Fixed stale call signatures in `scripts/smoke_v140.js`.

## v2.1.0

### Added
- Layered web search: `getSearchResults` walks SearXNG, signed-in device daemon (`$OLLAMA_HOST/api/experimental/web_search`, probed via `POST /api/me`), ollama.com REST with `OLLAMA_API_KEY` (one spaced retry on 429), and authenticated JS SDK, followed by one keyword-reformulated retry when all tiers return empty.
- Effort proxy (`npm run proxy`, `:11436`): forwards `/api/*` Ollama routes plus OpenAI `/v1/chat/completions`, Anthropic `/v1/messages`, `/v1/responses`, `/v1/completions`, and Gemini `generateContent`. Supports `reasoning_effort`, `reasoning.effort`, `output_config.effort`, `thinking.budget_tokens`, `thinkingBudget`, Ollama `think` levels, and `x-deepthink-effort`. Verified with codex 0.150 (`reasoning.effort`). Keeps a `GET /_capture` ring with `effortFields`.
- RL loop (`npm run rl`): `scripts/rlLoop.js` runs prompt-evolution cycles, re-scores winners on the full bank and OOD holdout, blocks regressions before promotion, and mirrors the champion to `data/evolved/rl-best/`.
- Latency harness (`npm run bench:latency`): compares plain vs `dt:d1c0` vs `dt:d2c1` wall clock (p50, p90, mean) and writes `benchmarks/results/latency.summary.json`.
- MCP `deep_research` schema exposes `useOllamaSearch`, `credibilityThreshold`, `maxSummaries`, and `enableCritique`.

### Changed
- Rewrote `ollamaSearch.ts` around the daemon tier, removed the dead string-signature SDK shim, passed `Authorization` headers to the SDK client, and fixed `max_results` threading.
- Ran think probes and sandbox codegen concurrently; ran MCTS approach generation in parallel with pre-assigned distinct domains; pooled Ollama clients per `host|key`; set `keep_alive: '30m'` for local models; raised blind checker `num_predict` to `1000`; added timeout-guarded fetch to non-Ollama adapters.
- Memoized extracted pages to avoid duplicate fetches; broadened zero-result crawls once; capped SearXNG instance-list fetch at 3 s.
- Routed `deepthink_web_search` (MCP) through the layered engine with raw DuckDuckGo scraping as last-resort fallback.
- Made `run.js` honor `BENCH_MODEL`.

## v2.0.0

### Added
- Expanded the MCP server (69 tools) on one shared context (`src/mcp-server/ctx.js`) reusing pooled model instances, memory store, worker pool, event log, and rollback log.
- Auto-agents: `deepthink_process`, `deepthink_plan`, `deepthink_agent` (14 node types), `deepthink_mcts_search`, and `deepthink_beam_search`.
- Skills subsystem: `deepthink_list_skills` and `deepthink_run_skill` (csv, markdown, json-spec, html-report, excel via sharp).
- Vision SVG loop (`deepthink_design_svg`), document parsing (`deepthink_parse_document`), code intelligence tools, persistent memory store with TTL/dedup, sandboxed `deepthink_js_execute`, and runner primitives.

### Changed
- Delegated `src/mcp.js` to `src/mcp-server/` (stdio or `/mcp` streamable HTTP on the proxy) and standardized tool names under `deepthink_*`.

## v1.8.22

### Added
- Confidence-weighted probe consensus (`ANSWER:` and `CONFIDENCE:` lines) with temperature sweep across probes (0.3 to 0.9).
- AIME 2026 I benchmark: plain 11/15 (73.3%) vs deepthink 13/15 (86.7%, +13.3 pts).
- HMMT February 2026 GUTS dataset (`benchmarks/data/hmmt-feb2026.jsonl`, 30 numeric problems verified against solutions).

### Changed
- Compressed `thinkCtx` per probe block (head 300 + tail 300 chars).
- Gated the code probe to depth >= 3.
- Capped consistency and reconcile calls at 300 / 400 tokens.
- Extended compute-detection regex for counting queries.

## v1.8.21

### Added
- IQ retrain #2 (`c-0007`, fitness 1.055, OOD 0.975, gap 0.080) with thinkBonus gated to correct answers.

### Changed
- Appended `opts.evolvedGuide` to probe system prompts while preserving shared KV prefixes.
- Moved evolved prompt injection after `thinkCtx` insertion so directives stay at the front of the merged system message.

### Fixed
- Fixed `freshRun` summary miscounting rows with commas in quoted answers (honest plain baseline 34/35, dt 35/35).

## v1.8.20

### Fixed
- Removed early return in `evolvedApply` so it runs the full pipeline.
- Gated `thinkBonus` in `scoreOne` to correct answers (`score > 0`).
- Updated `iqValidate.js` to match `freshRun`'s `ANSWER:` pin and shared grader, and added `--control`.

## v1.8.19

### Fixed
- Stripped trailing `%20`/`+` from search links and added direct static-HTML quote fallback pages (`stockscan.io`, `stockanalysis.com`, `tickzen.app`).

## v1.8.18

### Fixed
- Stripped echoed `Restore these exact values...` lines from humanizer fix passes and re-checked claims after repair.
- Compared humanizer rewrites against the original text on every pass, including radical escalation.
- Capped critique-loop surgical retries to one attempt and accepted nested `params.code` in `js_eval`/`py_eval`.

## v1.8.17

### Fixed
- Added raw summary fallback for EPS/price harvesting, prevented raw implied prices from rejecting quoted prices, and matched `<num> per share` phrasing.

## v1.8.16

### Fixed
- Ran `quantConformanceRepair` on partial models and again after humanization.

## v1.8.15

### Fixed
- Saved compact critic issue lists in meta history entries.

## v1.8.14

### Fixed
- Named the exact missing inputs in DCF "cannot compute" messages and writer prompts.

## v1.8.13

### Fixed
- Extended quote-recovery crawls to fetch missing revenue growth, forward P/E, and PEG ratio.

## v1.8.12

### Fixed
- Defaulted missing beta to 1.0 and volatility to beta * 18%, limited price forward scan to the first valid number per anchor, and expanded beta harvest patterns.

## v1.8.11

### Fixed
- Rejected date/time components in price harvests, validated 52-week range candidates, repaired invalid LaTeX backslash escapes in `parseJsonSafe`, paired tickers with company names during quote recovery, and calibrated the AI detector rubric from 0 upward.

## v1.8.10

### Fixed
- Coerced string numbers and booleans in LLM-facing Zod schemas, added best-text memory to humanization, and restricted the detector to prose register.

## v1.8.9

### Fixed
- Added 52-week-range price sanity check, theme-clustered claim chunking, Coverage Gaps placement after Conclusion, URL/srcMeta deduping, login-wall title filtering, enum normalization, and humanize log forwarding.

## v1.8.8

### Fixed
- Blocked growth percentages from matching EPS, tightened growth-rate regex windows, and capped DCF growth projections at 30% fading linearly to 3%.

## v1.8.7

### Fixed
- Normalized string query items in `crawlerAgent` and guarded `getSearchResults`/`getMullvadLetaResults` against empty queries.

## v1.8.6

### Fixed
- Normalized SearXNG instance URLs before shuffling so rate-limited instances rotate properly.

## v1.8.5

### Fixed
- Skipped parenthetical text in PEG/forward-P/E regexes and added implied-price cross-check (market cap / shares).

## v1.8.4

### Fixed
- Blocked valuation multiples (`x`, `times`, `P/E`) from matching as stock prices.

## v1.8.3

### Fixed
- Excluded the References section from humanization rewrites.

## v1.8.2

### Fixed
- Injected the computed quant section after humanization and widened quote recovery to EPS and beta.

## v1.8.1

### Fixed
- Added cluster-based consensus (25% tolerance) for price and beta and banned `after-hours` quotes.

## v1.8.0

### Added
- Added consensus price/beta harvesting, deterministic `quantConformanceRepair`, per-URL citation metadata, critique-loop regression guard, and `tests/test_quantEngine.js`.

## v1.7.0

### Added
- Added `thinking/quantEngine.ts`, quote recovery crawl, quant verifier ground truth, anti-hallucination writer rules, cross-source claim dedup, and citation author sanitization.

## v1.6.0

### Added
- Added local HTTP proxy (`src/proxy.js`, port `8000`) with OpenAI/Anthropic SSE streaming, thinking traces, per-request knobs, MCP stdio/HTTP server (`src/mcp.js`), and smoke tests.

## v1.5.0

### Added
- Added parallel-probe thinking, `checkStyle: 'blind'`, `answerFormat: 'bracket'`, check-loop escapes, cross-implementation sandbox validation, benchmark harness (`scripts/benchmarks/`), and MBPP code-gen plan.

## v1.4.0

### Added
- Migrated source to TypeScript (`dist/` output), switched `Deepthink` to `EventEmitter`, moved JS execution to `isolated-vm`, added Zod JSON parsing, and split `codeGenerator` into 6 modules.