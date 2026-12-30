import { z } from 'zod';

const str = (d) => z.string().describe(d);
const num = (d) => z.number().describe(d);
const optStr = (d) => z.string().optional().describe(d);
const optNum = (d) => z.number().optional().describe(d);
const optBool = (d) => z.boolean().optional().describe(d);
const optObj = (d) => z.record(z.string(), z.any()).optional().describe(d);
const optArr = (d) => z.array(z.string()).optional().describe(d);
const anyVal = (d) => z.any().describe(d);

const engineKnobs = {
  enableCode: optBool('Allow sandboxed code execution (default true)'),
  checkStyle: z.enum(['full', 'blind']).optional().describe('Verification check style: full audits the whole draft, blind is default'),
  answerFormat: optStr('Answer format hint (e.g. "bracket" forces [value] finals)'),
  effort: optStr('Reasoning effort hint passed through to the engine'),
};
const reason = {
  prompt: str('The problem or question to reason about'),
  type: z.enum(['string', 'integer', 'double', 'boolean', 'json']).optional().describe('Expected output type (default string)'),
  depth: z.number().min(0).max(3).optional().describe('Reasoning depth 0-3 (default 1)'),
  model: optStr('Model to use (defaults to the configured model)'),
  ...engineKnobs,
};
const generate = {
  prompt: str('The prompt to generate a response for'),
  type: optStr('Expected output type (string|integer|double|boolean|json)'),
  depth: optNum('DeepThink reasoning depth 0-3'),
  checks: optNum('Number of verification checks (0-3)'),
  mcts: optBool('Run MCTS tree search over the reasoning path'),
  model: optStr('Model to use'),
  ...engineKnobs,
};
const generateJSON = {
  prompt: str('The prompt; the model must return valid JSON'),
  depth: optNum('DeepThink reasoning depth'),
  checks: optNum('Verification checks'),
  mcts: optBool('Use MCTS'),
  model: optStr('Model to use'),
  ...engineKnobs,
};
const deepResearch = {
  topic: str('The research topic or question'),
  model: optStr('Model to use'),
  maxQueries: optNum('Max search queries (default 12)'),
  maxConcurrency: optNum('Max concurrent fetches'),
  files: optArr('Local files inside allowed roots to inject as high-credibility sources'),
  academicFilter: optBool('Prefer academic sources'),
  useOllamaSearch: optBool('Prefer Ollama web search (device daemon / API key) with SearXNG fallback'),
  credibilityThreshold: optNum('Minimum source credibility 0-100'),
  maxSummaries: optNum('Max sources after diversity filter'),
  enableCritique: optBool('Run the critique-and-repair loop'),
  mode: optStr('research mode (e.g. stock)'),
  ticker: optStr('Stock ticker for mode "stock" (required there)'),
  companyName: optStr('Company name used alongside ticker'),
  outputFormat: optStr('Report format: markdown (default) or json'),
  humanize: optBool('Rewrite the final report in a human voice'),
};
const ollamaChat = {
  messages: z.array(z.any()).describe('Chat messages [{role, content}]'),
  model: optStr('Model to use'),
  system: optStr('Optional system prompt'),
  stream: optBool('Stream tokens as they arrive'),
};
const setApiKey = {
  apiKey: str('Ollama API key to use'),
};
const checkScore = {
  text: str('Text to score for human-likeness'),
  mode: optStr('Scoring mode'),
};
const humanizeText = {
  text: str('Text to humanize'),
  intensity: optNum('Aggressiveness 0-1 (maps to maxIterations + detectorThreshold)'),
  maxIterations: optNum('Max humanize passes (default 12)'),
  detectorThreshold: optNum('Stop once the AI score drops to this (default 0)'),
  model: optStr('Model to use'),
};

const mctsSearch = {
  goal: str('The goal the tool sequence should achieve'),
  state: optObj('Current state (feeds loop detection + scoring)'),
  candidates: z.array(z.object({ tool: str('tool name'), params: optObj('tool params'), narration: optStr('narration') })).describe('Candidate tool calls to rank'),
  iterations: optNum('MCTS iterations (default 12)'),
  exploration: optNum('UCB1 exploration constant'),
  maxBranching: optNum('Max child nodes per expansion'),
  cheap: optBool('Skip the LLM self-rating pass (heuristics only)'),
};
const beamSearch = {
  goal: str('The goal the tool sequence should achieve'),
  state: optObj('Current state'),
  candidates: z.array(z.any()).describe('Candidate tool calls'),
  k: optNum('How many top candidates to return'),
  maxPairs: optNum('Max pairwise comparisons'),
};
const agentRun = {
  program: z.object({
    nodes: z.record(z.string(), z.any()).describe('Named graph nodes'),
    entry: optStr('Starting node name'),
    state: optObj('Initial state'),
    maxSteps: optNum('Step cap (max 2000)'),
    maxLoopIterations: optNum('Loop cap (max 500)'),
    allowRiskyTools: optBool('Allow RISKY_TOOLS nodes to bypass decision-gate blocking (default false)'),
  }).describe('Agent graph program; RISKY_TOOLS are fail-closed unless decision-approved or allowRiskyTools is true'),
};
const historyItem = z
  .union([z.object({ role: z.string(), content: z.string() }), z.string()])
  .describe('Conversation history entry: {role, content} or plain string');
const historyArr = (d) => z.array(historyItem).optional().describe(d);
const commanderProcess = {
  request: str('The user request to plan and execute'),
  model: optStr('Main model'),
  modelConfig: optObj('Per-role model overrides'),
  history: historyArr('Conversation history [{role, content}]'),
};
const commanderPlan = {
  request: str('The user request to decompose into steps'),
  model: optStr('Planner model'),
  history: historyArr('Conversation history [{role, content}]'),
};

const shell = {
  command: str('The shell command to run (secrets stripped from child env)'),
  cwd: optStr('Working directory'),
  timeout: optNum('Timeout in ms (max 120000)'),
};
const powershell = {
  command: str('The command to run (secrets stripped from child env)'),
  cwd: optStr('Working directory'),
};
const jsExecute = {
  code: str('JavaScript to run inside an isolated-vm worker isolate (state in scope, no Node require)'),
  state: optObj('JSON-serializable state passed to the script'),
};
const readFile = {
  path: str('File path inside allowed roots (cwd/tmp unless DEEPTHINK_FS_ROOTS or DEEPTHINK_ALLOW_ANY_FS=1 is set)'),
  encoding: optStr('Text encoding (default utf8)'),
};
const writeFile = {
  path: str('Target file path inside allowed roots (symlinks rejected, tracked for rollback)'),
  content: str('Content to write'),
  append: optBool('Append instead of overwrite'),
};
const listDir = {
  path: str('Directory inside allowed roots (default cwd)'),
  recursive: optBool('Recurse into subdirectories'),
};
const createDir = {
  path: str('Directory path inside allowed roots to create (recursive)'),
};
const deleteFile = {
  path: str('File path inside allowed roots to delete (symlinks rejected, tracked for rollback)'),
};
const copyFile = {
  src: str('Source path inside allowed roots'),
  dest: str('Destination path inside allowed roots (symlinks rejected)'),
};
const rollback = {
  _unused: optStr('No arguments'),
};
const webSearch = {
  query: str('Search query'),
  maxResults: optNum('Max results (1-10)'),
};
const webFetch = {
  url: str('Public http/https URL to fetch (private/loopback IPs blocked)'),
  maxLength: optNum('Max characters of extracted text'),
};
const httpRequest = {
  url: str('Public http/https URL to request (DNS-pinned SSRF guard blocks loopback, RFC1918, link-local, and metadata IPs)'),
  method: optStr('HTTP method (default GET)'),
  headers: optObj('Request headers (Host header stripped)'),
  body: optStr('Request body'),
};
const openUrl = {
  url: str('Valid http/https URL to open in the default browser (non-http schemes rejected)'),
};
const systemInfo = {
  _unused: optStr('No arguments'),
};
const listProcesses = {
  _unused: optStr('No arguments'),
};
const killProcess = {
  pid: optNum('Positive process id to kill'),
  name: optStr('Process name to kill ([A-Za-z0-9._-]+ only)'),
};
const envVar = {
  name: str('Environment variable name (secret and loader vars are blocked; writes limited to DEEPTHINK_LOG_LEVEL, DEEPTHINK_MODEL, OLLAMA_MODEL, TZ, LANG, DEBUG)'),
  value: optStr('Value to set for allow-listed writable vars (omit to read)'),
};
const wait = {
  ms: optNum('Milliseconds to sleep (max 60000)'),
};
const screenshot = {
  save: optBool('Save the screenshot to disk'),
};
const mouseMove = {
  x: num('X coordinate'),
  y: num('Y coordinate'),
};
const mouseClick = {
  x: num('X coordinate'),
  y: num('Y coordinate'),
  button: optStr('Button (left/right/middle)'),
  double: optBool('Double click'),
};
const typeText = {
  text: str('Text to type'),
  delay: optNum('Delay between keystrokes in ms'),
};
const keyboard = {
  key: str('Key to press (e.g. Enter, Tab, F5)'),
  modifiers: optArr('Modifier keys (e.g. ctrl, alt, shift)'),
};
const cancel = {
  _unused: optStr('No arguments'),
};
const getClipboard = {
  _unused: optStr('No arguments'),
};
const setClipboard = {
  text: str('Text to write to the clipboard'),
};
const aiAnalyze = {
  data: str('Data blob to analyze'),
  question: str('Question to answer about the data'),
  model: optStr('Model to use'),
};
const analyzeImage = {
  base64: str('Base64-encoded image data or image data URI'),
  question: optStr('Specific question about the image'),
  model: optStr('Vision model to use'),
};
const git = {
  command: str('Git subcommand and args (blocks config, alias, -c/-C, --config-env, --exec*, --upload-pack, --receive-pack, --ext-diff, --textconv, --output, --pager, --ssh, --git-dir, --work-tree, --template)'),
  cwd: optStr('Working directory inside allowed roots'),
};
const nodeRun = {
  code: optStr('Node.js code to run with stripped env'),
  file: optStr('Script file inside homedir to run'),
};
const pythonRun = {
  code: optStr('Python code to run in -I mode with stripped env'),
  file: optStr('Script file inside homedir to run'),
};

const searchCode = {
  root: optStr('Codebase root inside allowed roots (default cwd)'),
  query: str('Text or safe regex to search for'),
  regex: optBool('Treat query as regex'),
  caseSensitive: optBool('Case sensitive match'),
  filePattern: optStr('Restrict to matching file paths'),
  limit: optNum('Max matches'),
};
const findFiles = {
  root: optStr('Codebase root inside allowed roots (default cwd)'),
  namePattern: str('Glob-ish name pattern (supports * and **)'),
  limit: optNum('Max results'),
};
const projectOverview = {
  root: optStr('Codebase root inside allowed roots (default cwd)'),
  limit: optNum('Top entries per category'),
};
const importMap = {
  root: optStr('Codebase root inside allowed roots (default cwd)'),
};
const listFunctions = {
  file: str('Path to a JS/TS file inside allowed roots'),
};
const auditDeps = {
  root: optStr('Codebase root inside allowed roots (default cwd)'),
};

const parseDocument = {
  path: str('Path inside allowed roots to a pdf/docx/xlsx/csv/html/md/json file (legacy .xls disabled)'),
};
const designSvg = {
  source: str('Image source (path, public url, or base64)'),
  goal: optStr('Design goal'),
  iterations: optNum('Draft->critique->revise iterations'),
  model: optStr('Vision model'),
  threshold: optNum('Score at which to stop (0-100)'),
  width: optNum('Target width'),
  height: optNum('Target height'),
};

const listSkills = {
  _unused: optStr('No arguments'),
};
const runSkill = {
  name: str('Skill name'),
  _rest: z.record(z.string(), z.any()).optional().describe('Skill-specific parameters'),
};

const memorySet = {
  namespace: optStr('Namespace (default "default")'),
  key: str('Key'),
  value: anyVal('Value to store (must be JSON-serializable)'),
  ttlMs: optNum('Optional time-to-live in ms'),
  dedup: optBool('Return an existing identical entry instead of storing a duplicate'),
};
const memoryGet = {
  namespace: optStr('Namespace (default "default")'),
  key: str('Key'),
};
const memorySearch = {
  namespace: optStr('Namespace (default "default")'),
  query: str('Query terms'),
  limit: optNum('Max results'),
};
const memoryList = {
  namespace: optStr('Namespace (default "default")'),
};
const memoryDelete = {
  namespace: optStr('Namespace (default "default")'),
  key: str('Key'),
};
const memoryGc = {
  _unused: optStr('No arguments'),
};

const getCurrentTime = { _unused: optStr('No arguments') };
const rollDice = { sides: optNum('Number of sides (default 6)') };
const coinFlip = { _unused: optStr('No arguments') };
const echoMessage = { message: str('Message to echo back') };
const randomNumber = { min: optNum('Inclusive lower bound'), max: optNum('Inclusive upper bound') };
const getEventLog = {
  last: optNum('How many recent events to return'),
  channel: optStr('Only events on this channel'),
  since: optNum('Only events after this ms timestamp'),
};

export const SCHEMAS = {
  deepthink_reason: reason,
  deepthink_generate: generate,
  deepthink_json: generateJSON,
  deep_research: deepResearch,
  ollama_chat: ollamaChat,
  deepthink_set_api_key: setApiKey,
  deepthink_check_score: checkScore,
  deepthink_humanize_text: humanizeText,
  list_models: {},
  ollama_health: {},
  deepthink_mcts_search: mctsSearch,
  deepthink_beam_search: beamSearch,
  deepthink_agent: agentRun,
  deepthink_process: commanderProcess,
  deepthink_plan: commanderPlan,
  deepthink_shell: shell,
  deepthink_powershell: powershell,
  deepthink_js_execute: jsExecute,
  deepthink_read_file: readFile,
  deepthink_write_file: writeFile,
  deepthink_list_dir: listDir,
  deepthink_create_dir: createDir,
  deepthink_delete_file: deleteFile,
  deepthink_copy_file: copyFile,
  deepthink_rollback: rollback,
  deepthink_web_search: webSearch,
  deepthink_web_fetch: webFetch,
  deepthink_http_request: httpRequest,
  deepthink_open_url: openUrl,
  deepthink_system_info: systemInfo,
  deepthink_list_processes: listProcesses,
  deepthink_kill_process: killProcess,
  deepthink_env_var: envVar,
  deepthink_wait: wait,
  deepthink_screenshot: screenshot,
  deepthink_mouse_move: mouseMove,
  deepthink_mouse_click: mouseClick,
  deepthink_type_text: typeText,
  deepthink_keyboard: keyboard,
  deepthink_cancel: cancel,
  deepthink_get_clipboard: getClipboard,
  deepthink_set_clipboard: setClipboard,
  deepthink_ai_analyze: aiAnalyze,
  deepthink_analyze_image: analyzeImage,
  deepthink_git: git,
  deepthink_node_run: nodeRun,
  deepthink_python_run: pythonRun,
  deepthink_search_code: searchCode,
  deepthink_find_files: findFiles,
  deepthink_project_overview: projectOverview,
  deepthink_import_map: importMap,
  deepthink_list_functions: listFunctions,
  deepthink_audit_deps: auditDeps,
  deepthink_parse_document: parseDocument,
  deepthink_design_svg: designSvg,
  deepthink_list_skills: listSkills,
  deepthink_run_skill: runSkill,
  deepthink_memory_set: memorySet,
  deepthink_memory_get: memoryGet,
  deepthink_memory_search: memorySearch,
  deepthink_memory_list: memoryList,
  deepthink_memory_delete: memoryDelete,
  deepthink_memory_gc: memoryGc,
  get_current_time: getCurrentTime,
  roll_dice: rollDice,
  coin_flip: coinFlip,
  echo_message: echoMessage,
  random_number: randomNumber,
  get_event_log: getEventLog,
};

const LOOSE_SCHEMAS = new Set(['deepthink_run_skill']);
const REFINERS = {
  deep_research: (v) => (v.mode === 'stock' && !v.ticker ? 'mode "stock" requires ticker' : null),
};

export function toZod(spec, name) {
  const clean = {};
  for (const [k, v] of Object.entries(spec)) {
    if (k === '_unused') continue;
    clean[k] = v;
  }
  let schema = z.object(clean);
  if (name && LOOSE_SCHEMAS.has(name)) schema = schema.catchall(z.any());
  const refine = name && REFINERS[name];
  if (refine) {
    schema = schema.superRefine((val, ctx) => {
      const msg = refine(val);
      if (msg) ctx.addIssue({ code: 'custom', message: msg });
    });
  }
  return schema;
}

export function getInputSchema(name) {
  const spec = SCHEMAS[name];
  return spec ? toZod(spec, name) : undefined;
}

export function normalizeToolArgs(name, args) {
  if (!args || typeof args !== 'object') return {};
  if (name === 'deepthink_run_skill') {
    const { _rest, ...rest } = args;
    if (_rest && typeof _rest === 'object' && !Array.isArray(_rest)) {
      return { ..._rest, ...rest };
    }
    return rest;
  }
  if ((name === 'deepthink_process' || name === 'deepthink_plan') && Array.isArray(args.history)) {
    return {
      ...args,
      history: args.history.map((h) => (typeof h === 'string' ? { role: 'user', content: h } : h)),
    };
  }
  return args;
}