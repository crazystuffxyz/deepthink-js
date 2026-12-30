import { RISKY_TOOLS } from './commander.js';

const RESERVED = new Set(['__proto__', 'constructor', 'prototype']);

function safeSet(obj, key, val) {
  if (!obj || typeof obj !== 'object' || RESERVED.has(String(key))) return;
  Object.defineProperty(obj, key, { value: val, enumerable: true, writable: true, configurable: true });
}

function hasCycle(value, stack = new WeakSet()) {
  if (value === null || typeof value !== 'object') return false;
  if (stack.has(value)) return true;
  stack.add(value);
  let cyclic = false;
  if (Array.isArray(value)) {
    cyclic = value.some((v) => hasCycle(v, stack));
  } else if (value instanceof Map) {
    for (const [k, v] of value) { if (hasCycle(k, stack) || hasCycle(v, stack)) { cyclic = true; break; } }
  } else if (value instanceof Set) {
    for (const v of value) { if (hasCycle(v, stack)) { cyclic = true; break; } }
  } else if (!(value instanceof Date) && !(value instanceof RegExp) && !ArrayBuffer.isView(value) && !(value instanceof ArrayBuffer)) {
    for (const k of Object.keys(value)) { if (hasCycle(value[k], stack)) { cyclic = true; break; } }
  }
  stack.delete(value);
  return cyclic;
}

function isSafeRegex(pattern, flags) {
  if (typeof pattern !== 'string' || pattern.length > 200) return false;
  if (!/^[dgimsuvy]*$/.test(String(flags || ''))) return false;
  return !/\([^)]*[+*][^)]*\)[+*{]/.test(pattern);
}

class AgentRuntime {
  constructor(ctx) {
    this.ctx = ctx;
  }

  _get(obj, dotPath) {
    const parts = String(dotPath || '').split('.');
    let cur = obj;
    for (let i = 0; i < parts.length; i++) {
      const k = parts[i];
      if (cur === undefined || cur === null || RESERVED.has(k) || !Object.prototype.hasOwnProperty.call(cur, k)) return undefined;
      cur = cur[k];
    }
    return cur;
  }

  _interpolate(value, state) {
    if (typeof value === 'string') {
      return value.replace(/\{\{([^}]+)\}\}/g, (_, p) => {
        const v = this._get(state, p.trim());
        return v !== undefined ? (typeof v === 'string' ? v : JSON.stringify(v)) : '';
      });
    }
    if (Array.isArray(value)) return value.map((v) => this._interpolate(v, state));
    if (value !== null && typeof value === 'object') {
      const out = {};
      for (const k of Object.keys(value)) safeSet(out, k, this._interpolate(value[k], state));
      return out;
    }
    return value;
  }

  _mergeState(state, patch) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return;
    for (const k of Object.keys(patch)) safeSet(state, k, patch[k]);
  }

  async _evalJS(code, state) {
    const r = await this.ctx.pool.eval(code, state, { timeout: 15000 });
    if (r.state && typeof r.state === 'object') {
      for (const k of Object.keys(r.state)) {
        if (!RESERVED.has(k) && state[k] !== r.state[k]) safeSet(state, k, r.state[k]);
      }
    }
    if (!r.ok) throw new Error(`JS eval error: ${r.error}`);
    return r.result;
  }

  async _evalCondition(expr, state) {
    return Boolean(await this._evalJS(`return !!(${expr});`, state));
  }

  async _evalExpression(expr, state) {
    return this._evalJS(`return (${expr});`, state);
  }

  async _pickCriticModel() {
    try {
      const names = ((await this.ctx.engine.listModels()).models || []).map((m) => m.name);
      return names.find((n) => n !== this.ctx.engine.defaultModel) || this.ctx.engine.defaultModel;
    } catch {
      return this.ctx.engine.defaultModel;
    }
  }

  async _execLlm(node, state) {
    const prompt = this._interpolate(node.prompt, state);
    const model = this._interpolate(node.model || '', state) || this.ctx.engine.defaultModel;
    const system = node.system ? this._interpolate(node.system, state) : undefined;
    const depth = node.depth !== undefined ? Number(node.depth) : 1;
    const checks = node.checks !== undefined ? Number(node.checks) : 0;
    const mcts = node.mcts !== undefined ? Boolean(node.mcts) : false;
    const storeAs = node.storeAs || 'llm_result';
    if (node.cacheKey && state.__cache && Object.hasOwn(state.__cache, node.cacheKey)) {
      const p = {};
      safeSet(p, storeAs, state.__cache[node.cacheKey]);
      return p;
    }
    const body = system ? `${system}\n\n${prompt}` : prompt;
    const result = node.json
      ? await this.ctx.engine.generateJSON(body, { model, depth, checks, mcts })
      : await this.ctx.engine.generate(body, { model, type: node.outputType || node.resultType || 'string', depth, checks, mcts });
    if (node.cacheKey) { state.__cache = state.__cache || Object.create(null); safeSet(state.__cache, node.cacheKey, result); }
    const patch = {};
    safeSet(patch, storeAs, result);
    return patch;
  }

  async _execTool(node, state, ctx) {
    const toolName = this._interpolate(node.tool, state);
    const rawParams = node.params ? this._interpolate(node.params, state) : {};
    const storeAs = node.storeAs || 'tool_result';
    if (!toolName) throw new Error('tool node: missing "tool" field');
    if (RISKY_TOOLS.has(toolName) && !ctx.allowRiskyTools) {
      let approved = false;
      try {
        const mod = await import('../../dist/decision/router.js');
        const res = await mod.assessToolRisk({ tool: toolName, params: rawParams || {}, context: 'agent graph node' }, { timeoutMs: 1500, maxRetries: 0 });
        approved = res?.ok === true && res.backend !== 'heuristic' && res.fallbackUsed === false && res.verdict === 'run' && res.safeToRun === true;
      } catch {}
      if (!approved) throw new Error(`risk gate blocked "${toolName}" (set program.allowRiskyTools=true to allow)`);
    }
    if (node.cacheKey && state.__cache && Object.hasOwn(state.__cache, node.cacheKey)) {
      const p = {};
      safeSet(p, storeAs, state.__cache[node.cacheKey]);
      return p;
    }
    const parsed = await this.ctx.run(toolName, rawParams);
    if (node.cacheKey) { state.__cache = state.__cache || Object.create(null); safeSet(state.__cache, node.cacheKey, parsed); }
    const patch = {};
    safeSet(patch, storeAs, parsed);
    return patch;
  }

  async _execJs(node, state) {
    const result = await this._evalJS(node.code, state);
    if (result && typeof result === 'object' && !Array.isArray(result)) return result;
    const patch = {};
    safeSet(patch, node.storeAs || 'js_result', result);
    return patch;
  }

  async _execRegex(node, state) {
    const input = String(this._interpolate(node.input, state));
    const pattern = String(this._interpolate(node.pattern, state));
    const flags = String(node.flags || '');
    if (!isSafeRegex(pattern, flags)) throw new Error('regex node: unsafe or invalid pattern/flags');
    const mode = node.mode || 'match';
    const storeAs = node.storeAs || 'regex_result';
    const re = new RegExp(pattern, flags);
    const patch = {};
    if (mode === 'match') {
      const m = input.match(re);
      safeSet(patch, storeAs, m ? (m.groups || m.slice(1).length ? (m.groups || m.slice(1)) : m[0]) : null);
    } else if (mode === 'matchAll') {
      safeSet(patch, storeAs, [...input.matchAll(re)].map((m) => m.groups || m.slice(1)));
    } else if (mode === 'replace') {
      safeSet(patch, storeAs, input.replace(re, this._interpolate(node.replacement || '', state)));
    } else if (mode === 'test') {
      safeSet(patch, storeAs, re.test(input));
    } else if (mode === 'split') {
      safeSet(patch, storeAs, input.split(re));
    } else if (mode === 'extract') {
      const m = input.match(re);
      if (m && node.groups && typeof node.groups === 'object') {
        for (const [alias, idx] of Object.entries(node.groups)) safeSet(patch, alias, m[idx] !== undefined ? m[idx] : null);
      } else {
        safeSet(patch, storeAs, m ? m[0] : null);
      }
    }
    return patch;
  }

  async _execSet(node, state) {
    const patch = {};
    for (const [k, v] of Object.entries(node.values || {})) safeSet(patch, k, this._interpolate(v, state));
    return patch;
  }

  async _execTap(node, state, ctx) {
    if (node.message) {
      const entry = { type: 'tap', step: ctx.steps, message: this._interpolate(node.message, state), state: { ...state } };
      ctx.log.push(entry);
      this.ctx.pushLog(entry);
      if (ctx.onStep) ctx.onStep({ phase: 'tap', message: entry.message, state: { ...state } });
    }
    return {};
  }

  async _execTry(node, state, ctx) {
    delete state.__tryCaught;
    try {
      const out = await this._runGraph(node.body, state, ctx);
      delete state.__tryCaught;
      return out;
    } catch (err) {
      const patch = {};
      safeSet(patch, node.storeAs || 'try_result', { error: err.message });
      patch.__tryCaught = true;
      if (node.errorKey) safeSet(patch, node.errorKey, err.message);
      if (node.recoverState) this._mergeState(patch, this._interpolate(node.recoverState, state));
      return patch;
    }
  }

  async _execCritiqueLoop(node, state, ctx) {
    const maxIter = Math.min(Math.max(1, Number(node.maxIterations) || 3), 20);
    const storeAs = node.storeAs || 'critique_result';
    const passKey = node.passKey || 'critique_passed';
    const reasonKey = node.reasonKey || 'critique_reason';
    const gen = node.generator || {};
    const genEntry = gen.entry || Object.keys(gen.nodes || {})[0];
    const genCtx = { ...ctx, nodes: { ...ctx.nodes, ...(gen.nodes || {}) }, steps: 0, done: false, log: [] };
    const snapshot = structuredClone(state);
    const history = [];
    const managed = new Set([passKey, reasonKey, 'critique_feedback', 'critique_history']);
    if (node.repairPromptKey) managed.add(node.repairPromptKey);
    const genKey = node.generatedKey || 'llm_result';

    for (let i = 0; i < maxIter; i++) {
      for (const k of Object.keys(state)) { if (!managed.has(k)) delete state[k]; }
      this._mergeState(state, structuredClone(snapshot));
      genCtx.done = false;
      genCtx.steps = 0;
      await this._runGraph(genEntry, state, genCtx);
      const criticModel = this._interpolate(node.criticModel || '', state) || await this._pickCriticModel();
      const criticPrompt = this._interpolate(node.criticPrompt || 'Evaluate the output and name exact changes needed. JSON only: {"passed":bool,"reason":"...","feedback":"..."}.', state);
      const generated = state[genKey] || '';
      let verdict;
      try {
        verdict = await this.ctx.engine.generateJSON(`${criticPrompt}\n\nContent:\n${typeof generated === 'string' ? generated : JSON.stringify(generated, null, 2)}`, { model: criticModel, depth: node.criticDepth !== undefined ? Number(node.criticDepth) : 1, checks: node.criticChecks !== undefined ? Number(node.criticChecks) : 0, mcts: false });
      } catch {
        verdict = { passed: false, reason: 'Critic returned invalid JSON', feedback: '' };
      }
      safeSet(state, passKey, Boolean(verdict.passed));
      safeSet(state, reasonKey, verdict.reason || '');
      history.push(verdict.feedback || verdict.reason || 'no feedback');
      state.critique_feedback = history[history.length - 1];
      state.critique_history = [...history];
      if (verdict.passed) { const p = {}; safeSet(p, storeAs, state[genKey]); return p; }
      if (node.repairPromptKey) safeSet(state, node.repairPromptKey, `Prior feedback:\n${history.map((f, j) => `${j + 1}. ${f}`).join('\n')}\n\nApply only those changes.`);
    }
    const patch = {};
    safeSet(patch, storeAs, state[genKey]);
    safeSet(state, passKey, false);
    return patch;
  }

  async _execParallel(node, state, ctx) {
    const nodeNames = node.nodes || [];
    const copy = structuredClone(state);
    const results = await Promise.all(nodeNames.map(async (nodeName) => {
      const branchState = structuredClone(copy);
      const branchCtx = { nodes: ctx.nodes, maxSteps: ctx.maxSteps, maxLoopIterations: ctx.maxLoopIterations, allowRiskyTools: ctx.allowRiskyTools, steps: ctx.steps, done: false, log: [], onStep: ctx.onStep };
      try { await this._runGraph(nodeName, branchState, branchCtx); }
      catch (err) { branchCtx.log.push({ error: err.message, node: nodeName }); }
      return { state: branchState, steps: branchCtx.steps, log: branchCtx.log };
    }));
    ctx.steps = results.reduce((m, r) => Math.max(m, r.steps), ctx.steps);
    for (let i = 0; i < results.length; i++) ctx.log.push(...results[i].log);
    const patch = {};
    for (let i = 0; i < results.length; i++) {
      for (const k of Object.keys(results[i].state)) {
        if (!Object.hasOwn(copy, k)) safeSet(patch, k, results[i].state[k]);
      }
    }
    if (node.storeAs && node.collectKey) safeSet(patch, node.storeAs, results.map((r) => r.state[node.collectKey] ?? null));
    return patch;
  }

  async _execNode(nodeName, state, ctx) {
    if (RESERVED.has(nodeName) || !Object.hasOwn(ctx.nodes, nodeName)) throw new Error(`Agent node not found: "${nodeName}"`);
    const node = ctx.nodes[nodeName];
    if (++ctx.steps > ctx.maxSteps) throw new Error(`Agent exceeded maxSteps (${ctx.maxSteps}).`);
    const stepEntry = { step: ctx.steps, node: nodeName, type: node.type, ts: Date.now(), status: 'running' };
    ctx.log.push(stepEntry);
    this.ctx.pushLog(stepEntry);
    if (ctx.onStep) ctx.onStep({ ...stepEntry, phase: 'start', state: { ...state } });
    let patch = {};
    let nextNode;
    const runOnce = async () => {
      switch (node.type) {
        case 'llm': patch = await this._execLlm(node, state); this._mergeState(state, patch); return node.next || null;
        case 'tool': patch = await this._execTool(node, state, ctx); this._mergeState(state, patch); return node.next || null;
        case 'js': patch = await this._execJs(node, state); this._mergeState(state, patch); return node.next || null;
        case 'regex': patch = await this._execRegex(node, state); this._mergeState(state, patch); return node.next || null;
        case 'set': patch = await this._execSet(node, state); this._mergeState(state, patch); return node.next || null;
        case 'tap': await this._execTap(node, state, ctx); return node.next || null;
        case 'try': patch = await this._execTry(node, state, ctx); this._mergeState(state, patch); return patch?.__tryCaught ? (node.catch || node.next || null) : (node.next || null);
        case 'if': return (await this._evalCondition(node.condition, state)) ? (node.then || null) : (node.else || null);
        case 'while': {
          let n = 0;
          while (await this._evalCondition(node.condition, state)) {
            if (++n > ctx.maxLoopIterations) throw new Error(`while "${nodeName}" exceeded maxLoopIterations`);
            if (++ctx.steps > ctx.maxSteps) throw new Error(`Agent exceeded maxSteps (${ctx.maxSteps})`);
            await this._runGraph(node.body, state, ctx);
            if (ctx.done) break;
          }
          return node.next || null;
        }
        case 'for': {
          const arr = state[node.arrayKey || 'items'];
          if (!Array.isArray(arr)) throw new Error(`for "${nodeName}": array missing`);
          for (let i = 0; i < arr.length; i++) {
            if (i >= ctx.maxLoopIterations) throw new Error(`for "${nodeName}" exceeded maxLoopIterations`);
            if (++ctx.steps > ctx.maxSteps) throw new Error(`Agent exceeded maxSteps (${ctx.maxSteps})`);
            safeSet(state, node.itemKey || 'item', arr[i]);
            safeSet(state, node.indexKey || 'index', i);
            await this._runGraph(node.body, state, ctx);
            if (ctx.done) break;
          }
          return node.next || null;
        }
        case 'switch': {
          const key = String(await this._evalExpression(node.expression, state));
          const cases = node.cases || {};
          return Object.hasOwn(cases, key) && !RESERVED.has(key) ? cases[key] : (node.default || null);
        }
        case 'goto': return node.target || null;
        case 'critique_loop': patch = await this._execCritiqueLoop(node, state, ctx); this._mergeState(state, patch); return node.next || null;
        case 'parallel': patch = await this._execParallel(node, state, ctx); this._mergeState(state, patch); return node.next || null;
        case 'return':
          if (node.value !== undefined) state.__output = this._interpolate(node.value, state);
          else if (node.fromKey) state.__output = state[node.fromKey];
          ctx.done = true;
          return null;
        default:
          throw new Error(`Unknown agent node type: "${node.type}"`);
      }
    };
    try {
      const attempts = Math.max(1, Math.min(Number(node.retries) || 1, 5));
      let lastErr;
      for (let i = 0; i < attempts; i++) {
        try { nextNode = await runOnce(); lastErr = null; break; }
        catch (err) {
          lastErr = err;
          if (i < attempts - 1) safeSet(state, node.retryKey || 'last_retry_error', err.message);
        }
      }
      if (lastErr) throw lastErr;
      stepEntry.status = 'success';
      stepEntry.patch = patch;
      stepEntry.next = nextNode;
      if (ctx.onStep) ctx.onStep({ ...stepEntry, phase: 'end', state: { ...state } });
      return nextNode;
    } catch (err) {
      stepEntry.status = 'error';
      stepEntry.error = err.message;
      if (ctx.onStep) ctx.onStep({ ...stepEntry, phase: 'end', state: { ...state } });
      throw err;
    }
  }

  async _runGraph(startNode, state, ctx) {
    let cur = startNode;
    let hops = 0;
    while (cur && !ctx.done) {
      if (++hops > 1000) throw new Error('runGraph: exceeded 1000 hops');
      cur = await this._execNode(cur, state, ctx);
    }
  }

  async run(program, onStep) {
    const nodes = program?.nodes || {};
    if (hasCycle(program?.state || {})) {
      return { output: null, state: {}, steps: 0, log: [], aborted: true, error: 'program.state contains a circular reference', durationMs: 0 };
    }
    let state;
    try { state = structuredClone(program?.state || {}); }
    catch (e) { return { output: null, state: {}, steps: 0, log: [], aborted: true, error: `program.state is not cloneable: ${e.message}`, durationMs: 0 }; }
    const ctx = {
      nodes,
      maxSteps: Math.min(program.maxSteps || 200, 2000),
      maxLoopIterations: Math.min(program.maxLoopIterations || 50, 500),
      allowRiskyTools: program.allowRiskyTools === true,
      steps: 0,
      done: false,
      log: [],
      onStep,
    };
    const t0 = Date.now();
    try { await this._runGraph(program.entry || Object.keys(nodes)[0], state, ctx); }
    catch (err) { state.__error = err.message; state.__aborted = true; }
    return { output: state.__output ?? null, state, steps: ctx.steps, log: ctx.log, aborted: state.__aborted || false, error: state.__error || null, durationMs: Date.now() - t0 };
  }
}

export default {
  async deepthink_agent(args, ctx) {
    return new AgentRuntime(ctx).run(args?.program, args?.onStep);
  },
};