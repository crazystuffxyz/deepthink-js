// src/mcp-server/mcts.js
// MCTS for tool-call decision making. UCT-searches the action tree from
// the current state + candidate next actions, picks the highest simulated reward.
// optionally uses the System One decision API to batch-score all candidate
// actions in one forward pass, falling back to the LLM self-rate pass when absent.
import crypto from 'node:crypto';

let decisionScorer = undefined;
async function loadDecisionScorer() {
  if (decisionScorer !== undefined) return decisionScorer;
  try {
    const mod = await import('../../dist/decision/router.js');
    decisionScorer = typeof mod.scoreToolCandidates === 'function' ? mod.scoreToolCandidates : null;
  } catch {
    decisionScorer = null;
  }
  return decisionScorer;
}

function decisionConfigured(cfg, state) {
  if (cfg.useDecision === false) return false;
  if (cfg.useDecision === true) return true;
  if (cfg.decisionModel || cfg.decisionProvider || state?.decisionModel || state?.decisionProvider) return true;
  return !!(
    process.env.DEEPTHINK_DECISION_MODEL ||
    process.env.DEEPTHINK_DECISION_PROVIDER ||
    process.env.DEEPTHINK_DECISION_BASE_URL
  );
}

// required-arg schemas for the tools the risk gate actually sees. kept
// local so mcp-server/ never depends on commander/ (which imports us).
const TOOL_SCHEMAS = {
  shell: { required: { command: 'string' } },
  powershell: { required: { command: 'string' } },
  js_execute: { required: { code: 'string' } },
  read_file: { required: { path: 'string' } },
  write_file: { required: { path: 'string', content: 'string' } },
  list_dir: { required: {} },
  create_dir: { required: { path: 'string' } },
  delete_file: { required: { path: 'string' } },
  copy_file: { required: { src: 'string', dest: 'string' } },
  web_search: { required: { query: 'string' } },
  web_fetch: { required: { url: 'string' } },
  http_request: { required: { url: 'string' } },
  open_url: { required: { url: 'string' } },
  kill_process: { required: {} },
  env_var: { required: { name: 'string' } },
  mouse_move: { required: { x: 'number', y: 'number' } },
  mouse_click: { required: { x: 'number', y: 'number' } },
  type_text: { required: { text: 'string' } },
  set_clipboard: { required: { text: 'string' } },
  ai_analyze: { required: { data: 'string', question: 'string' } },
  analyze_image: { required: { base64: 'string' } },
  git: { required: { command: 'string' } },
};

const DEFAULT_CONFIG = {
  iterations: 12,
  exploration: 1.414, // sqrt(2) — UCB1 constant
  maxBranching: 4,
  discount: 0.95,
  cheap: false, // skip the LLM self-rate pass
};

class MCTSNode {
  constructor({ action, parent = null, prior = 0 }) {
    this.id = crypto.randomBytes(4).toString('hex');
    this.action = action; // { tool, params, narration }
    this.parent = parent;
    this.children = [];
    this.visits = 0;
    this.value = 0;
    this.prior = prior;
    this.depth = parent ? parent.depth + 1 : 0;
    this.expanded = false;
  }

  ucb(c) {
    if (this.visits === 0) return Infinity;
    const parentVisits = this.parent ? Math.max(1, this.parent.visits) : 1;
    return this.value / this.visits + c * Math.sqrt(Math.log(parentVisits) / this.visits);
  }

  bestChild(c) {
    // UCB1 pick; strict > keeps the earlier child on ties
    let best = this.children[0];
    let top = best.ucb(c);
    for (let i = 1; i < this.children.length; i++) {
      const s = this.children[i].ucb(c);
      if (s > top) {
        best = this.children[i];
        top = s;
      }
    }
    return best;
  }
}

class MCTS {
  constructor(engine, config = {}) {
    this.engine = engine;
    this.cfg = { ...DEFAULT_CONFIG, ...config };
  }

  // Public: run MCTS, return best action + search tree summary.
  async search({ state, goal, candidates, onProgress } = {}) {
    if (!Array.isArray(candidates) || candidates.length === 0) {
      return { best: null, tree: null, reason: 'no_candidates' };
    }
    const root = new MCTSNode({ action: null });

    const rootPriors = await this._scoreBatch(candidates, state, goal, /*allowDecision*/ true);
    for (let i = 0; i < candidates.length; i++) {
      root.children.push(new MCTSNode({ action: candidates[i], prior: rootPriors[i], parent: root }));
    }

    for (let i = 0; i < this.cfg.iterations; i++) {
      if (onProgress) onProgress({ iteration: i + 1, total: this.cfg.iterations });
      let node = root;

      // SELECT — descend via UCB1 until an unexpanded node
      while (node.expanded && node.children.length > 0 && node.depth < 6) {
        node = node.bestChild(this.cfg.exploration);
      }

      // EXPAND — generate continuations with the LLM (or use prior ranking)
      if (!node.expanded && node.depth < 4) {
        await this._expand(node, state, goal);
        node.expanded = true;
        if (node.children.length > 0) {
          node = node.children.reduce((a, b) => (b.prior > a.prior ? b : a));
        }
      }

      // simulate: prefer fast System One prior when already scored, else LLM self-rate
      const reward = !this.cfg.cheap && node._decisionScored
        ? node.prior
        : await this._scoreCandidate(node.action, state, goal, !this.cfg.cheap);
      node.value += reward;
      node.visits += 1;

      // backpropagate up every ancestor, discounting by step depth
      let stepReward = reward;
      let cur = node.parent;
      while (cur) {
        stepReward *= this.cfg.discount;
        cur.visits++;
        cur.value += stepReward;
        cur = cur.parent;
      }
    }

    // highest mean reward wins; more visits breaks ties, then child order
    const mean = (n) => (n.visits ? n.value / n.visits : -1);
    const best = root.children.reduce((a, b) => {
      const am = mean(a);
      const bm = mean(b);
      if (bm > am) return b;
      if (bm === am && b.visits > a.visits) return b;
      return a;
    });
    return {
      best: best.action,
      tree: this._summarizeTree(root),
      reason: 'mcts',
      confidence: this.cfg.iterations > 0 ? Math.min(1, best.visits / this.cfg.iterations) : 0,
    };
  }

  async _expand(node, state, goal) {
    if (!node.action) return;
    const prompt = this._continuationPrompt(node.action, state, goal);
    try {
      const result = await this.engine.generateJSON(prompt, {
        model: state?.model || this.engine.defaultModel,
        depth: 0,
        checks: 0,
        mcts: false,
      });
      const continuations = (result.continuations || []).slice(0, this.cfg.maxBranching);
      if (!continuations.length) return;
      const batch = await this._scoreBatchWithFlags(continuations, state, goal, true);
      for (let i = 0; i < continuations.length; i++) {
        const child = new MCTSNode({ action: continuations[i], prior: batch.scores[i], parent: node });
        child._decisionScored = batch.fromDecision;
        node.children.push(child);
      }
    } catch {
      // expansion failed — leave children empty
    }
  }

  async _scoreBatch(actions, state, goal, allowDecision) {
    const res = await this._scoreBatchWithFlags(actions, state, goal, allowDecision);
    return res.scores;
  }

  // one batched /v1/systemone call scores all candidate actions at once when a
  // decision model is configured; falls back seamlessly to heuristics/LLM otherwise.
  async _scoreBatchWithFlags(actions, state, goal, allowDecision) {
    const heuristic = actions.map((a) => this._deterministicScore(a, state));
    if (!allowDecision || !actions.length || !decisionConfigured(this.cfg, state)) {
      return { scores: heuristic, fromDecision: false };
    }
    try {
      const scorer = await loadDecisionScorer();
      if (!scorer) return { scores: heuristic, fromDecision: false };
      const res = await scorer(
        { goal: goal || 'unspecified', candidates: actions, state },
        {
          model: this.cfg.decisionModel || state?.decisionModel,
          provider: this.cfg.decisionProvider || state?.decisionProvider,
          timeoutMs: 1500,
          maxRetries: 0,
        },
      );
      if (!res || res.ok !== true || res.backend === 'heuristic' || res.fallbackUsed !== false || res.scores.length !== actions.length) {
        return { scores: heuristic, fromDecision: false };
      }
      const blended = actions.map((_, i) => Math.max(0, Math.min(1, heuristic[i] * 0.4 + res.scores[i] * 0.6)));
      return { scores: blended, fromDecision: true };
    } catch {
      return { scores: heuristic, fromDecision: false };
    }
  }

  _continuationPrompt(action, state, goal) {
    return `You are simulating the next steps in a tool-use trajectory. Given:
GOAL: ${goal || 'unspecified'}
CURRENT STATE: ${JSON.stringify(state || {}).slice(0, 800)}
LAST ACTION: ${JSON.stringify(action).slice(0, 400)}

Predict the top 2-4 plausible NEXT actions (tool calls) that a competent agent would take.
Respond ONLY with valid JSON: {"continuations":[{"tool":"...","params":{...},"narration":"..."}, ...]}`;
  }

  _deterministicScore(action, state) {
    if (!action) return 0;
    let score = 0.5;
    if (this._validateArgs(action)) score += 0.15;
    else score -= 0.25;
    if (this._isReadOnly(action.tool)) score += 0.15;
    if (this._isReversible(action.tool)) score += 0.1;
    if (this._isHighRisk(action.tool)) score -= 0.2;
    if (this._looksLikeLoop(action, state)) score -= 0.3;
    return Math.max(0, Math.min(1, score));
  }

  // score a candidate. deterministic signals first (arg schema, risk, loop),
  // optional System One decision score, then LLM self-rate fallback.
  async _scoreCandidate(action, state, goal, useLLM) {
    if (!action) return 0;
    let score = this._deterministicScore(action, state);

    if (useLLM) {
      if (decisionConfigured(this.cfg, state)) {
        const res = await this._scoreBatchWithFlags([action], state, goal, true);
        if (res.fromDecision) return res.scores[0];
      }
      try {
        const prompt = `Rate this proposed tool action on a 0-100 scale for whether it will help accomplish the goal.
GOAL: ${goal || 'unspecified'}
ACTION: ${JSON.stringify(action).slice(0, 600)}
Respond ONLY with JSON: {"score": <0-100>, "reason": "..."}`;
        const r = await this.engine.generateJSON(prompt, {
          model: state?.model || this.engine.defaultModel,
          depth: 0,
          checks: 0,
          mcts: false,
        });
        if (r && r.score !== null && r.score !== undefined && r.score !== '') {
          const llm = Number(r.score) / 100;
          if (Number.isFinite(llm)) score = score * 0.4 + Math.max(0, Math.min(1, llm)) * 0.6;
        }
      } catch {
        // LLM scoring is best-effort
      }
    }
    return Math.max(0, Math.min(1, score));
  }

  // check params against the tool's declared schema. unknown tools pass
  // (can't validate what we don't know); known tools need all required
  // params w/ the right types.
  _validateArgs(action) {
    const def = TOOL_SCHEMAS[_base(action.tool)];
    if (!def) return true;
    const params = action.params || {};
    for (const [k, type] of Object.entries(def.required || {})) {
      const v = params[k];
      if (v === undefined || v === null || v === '') return false;
      if (type === 'number' && typeof v !== 'number') return false;
      if (type === 'string' && typeof v !== 'string') return false;
    }
    return true;
  }

  _isReadOnly(tool) {
    return [
      'read_file',
      'list_dir',
      'web_search',
      'web_fetch',
      'ollama_health',
      'list_models',
      'get_current_time',
      'check_score',
      'system_info',
      'list_processes',
      'get_event_log',
    ].includes(_base(tool));
  }
  _isReversible(tool) {
    return ['write_file', 'copy_file', 'create_dir'].includes(_base(tool));
  }
  _isHighRisk(tool) {
    return ['delete_file', 'kill_process', 'shell', 'powershell', 'env_var', 'set_clipboard'].includes(_base(tool));
  }
  _looksLikeLoop(action, state) {
    if (!state || !state.__history) return false;
    const recent = state.__history.slice(-4);
    return recent.some(
      (h) => h && _base(h.tool) === _base(action.tool) && JSON.stringify(h.params) === JSON.stringify(action.params),
    );
  }

  _summarizeTree(root) {
    const out = [];
    const walk = (n, depth = 0) => {
      if (depth > 3) return;
      out.push({
        depth,
        id: n.id,
        action: n.action ? `${n.action.tool}` : 'root',
        visits: n.visits,
        value: Number(n.value.toFixed(3)),
        prior: Number(n.prior.toFixed(3)),
      });
      for (const c of n.children) walk(c, depth + 1);
    };
    walk(root);
    return out;
  }
}

// Cheap beam search: top-k candidates via a pairwise tournament.
// Research finding: list-wise ranking of 3+ candidates is unreliable —
// pairwise comparisons judged in BOTH orders, requiring agreement, are far
// more stable. on disagreement the pair falls back to heuristics.
// `maxPairs` caps judged pairs (each pair = 2 LLM calls) — pairs sorted by
// heuristic score so a cap still ranks the important ones.
async function beamSearch({ engine, candidates, state, goal, k = 3, useLLM = true, maxPairs = 12 }) {
  if (!candidates || candidates.length === 0) return { best: null };
  const scored = candidates.map((c) => ({
    action: c,
    score: _heuristicScore(c),
  }));

  if (useLLM && candidates.length > 1) {
    // round-robin pairwise tournament: each pair judged A/B and B/A.
    // pairs sorted by combined heuristic score — strongest judged first,
    // so a cap still ranks the important ones. roster capped so pair
    // generation stays O(1) in candidate count.
    const roster = scored
      .map((s, idx) => ({ idx, w: s.score }))
      .sort((a, b) => b.w - a.w)
      .slice(0, 24)
      .map((x) => x.idx);
    const pairs = [];
    for (let a = 0; a < roster.length; a++) {
      for (let b = a + 1; b < roster.length; b++) {
        const i = roster[a];
        const j = roster[b];
        pairs.push({ i, j, w: scored[i].score + scored[j].score });
      }
    }
    pairs.sort((a, b) => b.w - a.w);
    const capped = pairs.slice(0, maxPairs);
    const wins = new Array(candidates.length).fill(0);
    const batchSize = 4;
    for (let b = 0; b < capped.length; b += batchSize) {
      const slice = capped.slice(b, b + batchSize);
      const verdicts = await Promise.all(
        slice.map(({ i, j }) => _pairwiseJudge(engine, candidates[i], candidates[j], state, goal)),
      );
      for (let m = 0; m < slice.length; m++) {
        if (verdicts[m] === 'A') wins[slice[m].i]++;
        else if (verdicts[m] === 'B') wins[slice[m].j]++;
      }
    }
    const maxWins = Math.max(...wins);
    if (maxWins > 0) {
      for (let i = 0; i < scored.length; i++) {
        scored[i].score = 0.5 + (wins[i] / Math.max(1, maxWins)) * 0.5;
      }
    }
  }

  scored.sort((a, b) => b.score - a.score);
  return {
    best: scored.slice(0, k).map((s) => s.action),
    ranking: scored,
  };
}

function parseChoiceLetter(raw) {
  let t = String(raw || '').trim().toUpperCase().replace(/[*_`"'[\]()]/g, '');
  t = t.replace(/^(?:THE\s+)?(?:FINAL\s+)?(?:ANSWER|CHOICE|OPTION|WINNER)\s*(?:IS|:)?\s*/, '').trim();
  const m = /^(A|B)\b/.exec(t);
  if (m) return m[1];
  return 'tie';
}

// judge one pair in both orders, require agreement. returns 'A' | 'B' | 'tie'.
async function _pairwiseJudge(engine, a, b, state, goal) {
  const judge = async (first, second) => {
    const prompt = `Which tool action is more likely to accomplish the goal? Answer with ONLY the letter.
GOAL: ${goal || 'unspecified'}
A: ${JSON.stringify(first).slice(0, 300)}
B: ${JSON.stringify(second).slice(0, 300)}
Respond ONLY with "A" or "B".`;
    try {
      const raw = await engine.generate(prompt, {
        model: state?.model || engine.defaultModel,
        type: 'string',
      });
      return parseChoiceLetter(raw);
    } catch {
      return 'tie';
    }
  };
  const [ab, ba] = await Promise.all([judge(a, b), judge(b, a)]);
  if (ab === 'A' && ba === 'B') return 'A';
  if (ab === 'B' && ba === 'A') return 'B';
  return 'tie';
}

// strip the deepthink_ prefix so native + MCP tool names hit the same rules
function _base(tool) {
  return String(tool || '').replace(/^deepthink_/, '');
}

function _heuristicScore(action) {
  if (!action) return 0;
  let s = 0.5;
  const r = [
    'read_file',
    'list_dir',
    'web_search',
    'web_fetch',
    'ollama_health',
    'list_models',
    'get_current_time',
    'check_score',
    'system_info',
    'list_processes',
    'get_event_log',
  ];
  const risk = ['delete_file', 'kill_process', 'shell', 'powershell', 'env_var', 'set_clipboard'];
  if (r.includes(_base(action.tool))) s += 0.2;
  if (risk.includes(_base(action.tool))) s -= 0.2;
  return s;
}

export { MCTS, beamSearch, _heuristicScore };