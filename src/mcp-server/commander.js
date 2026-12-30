import { beamSearch, _heuristicScore } from './mcts.js';

export const RISKY_TOOLS = new Set([
  'deepthink_shell', 'deepthink_powershell', 'deepthink_delete_file', 'deepthink_kill_process',
  'deepthink_env_var', 'deepthink_set_clipboard', 'deepthink_git', 'deepthink_node_run',
  'deepthink_python_run', 'deepthink_js_execute', 'deepthink_http_request', 'deepthink_open_url',
  'deepthink_write_file', 'deepthink_copy_file', 'deepthink_create_dir', 'deepthink_type_text',
  'deepthink_keyboard', 'deepthink_mouse_move', 'deepthink_mouse_click', 'deepthink_rollback',
  'deepthink_screenshot',
]);

const TOOL_DEFINITIONS = {
  deepthink_shell: { description: 'Run a shell command.', params: { command: 'string', cwd: 'optional string', timeout: 'optional number' } },
  deepthink_powershell: { description: 'Run PowerShell (Windows) or bash (Unix).', params: { command: 'string', cwd: 'optional string' } },
  deepthink_js_execute: { description: 'Run sandboxed JS in a worker isolate with state in scope.', params: { code: 'string' } },
  deepthink_read_file: { description: 'Read a file from disk.', params: { path: 'string', encoding: 'optional string' } },
  deepthink_write_file: { description: 'Write a file (tracked for rollback).', params: { path: 'string', content: 'string', append: 'optional boolean' } },
  deepthink_list_dir: { description: 'List files and directories.', params: { path: 'optional string', recursive: 'optional boolean' } },
  deepthink_create_dir: { description: 'Create a directory.', params: { path: 'string' } },
  deepthink_delete_file: { description: 'Delete a file (tracked for rollback).', params: { path: 'string' } },
  deepthink_copy_file: { description: 'Copy a file (dest tracked for rollback).', params: { src: 'string', dest: 'string' } },
  deepthink_web_search: { description: 'Search the web.', params: { query: 'string', maxResults: 'optional number' } },
  deepthink_web_fetch: { description: 'Fetch a URL as readable text.', params: { url: 'string', maxLength: 'optional number' } },
  deepthink_http_request: { description: 'Make a public HTTP/HTTPS request.', params: { url: 'string', method: 'optional string', headers: 'optional object', body: 'optional string' } },
  deepthink_open_url: { description: 'Open an http/https URL in the browser.', params: { url: 'string' } },
  deepthink_system_info: { description: 'Read host system info.', params: {} },
  deepthink_list_processes: { description: 'List running processes.', params: {} },
  deepthink_kill_process: { description: 'Kill a process by PID or name.', params: { pid: 'optional number', name: 'optional string' } },
  deepthink_env_var: { description: 'Get or set allowed non-secret env vars.', params: { name: 'string', value: 'optional string' } },
  deepthink_wait: { description: 'Sleep up to 60s.', params: { ms: 'optional number' } },
  deepthink_screenshot: { description: 'Capture the screen.', params: { save: 'optional boolean' } },
  deepthink_mouse_move: { description: 'Move cursor to (x, y).', params: { x: 'number', y: 'number' } },
  deepthink_mouse_click: { description: 'Click at (x, y).', params: { x: 'number', y: 'number', button: 'optional string', double: 'optional boolean' } },
  deepthink_type_text: { description: 'Type text.', params: { text: 'string', delay: 'optional number' } },
  deepthink_get_clipboard: { description: 'Read clipboard.', params: {} },
  deepthink_set_clipboard: { description: 'Write clipboard.', params: { text: 'string' } },
  deepthink_ai_analyze: { description: 'Analyze data with a model.', params: { data: 'string', question: 'string', model: 'optional string' } },
  deepthink_analyze_image: { description: 'Analyze a base64 image.', params: { base64: 'string', question: 'optional string', model: 'optional string' } },
  deepthink_git: { description: 'Run a safe git command.', params: { command: 'string', cwd: 'optional string' } },
  deepthink_node_run: { description: 'Run Node.js code or a file in homedir.', params: { code: 'optional string', file: 'optional string' } },
  deepthink_python_run: { description: 'Run Python code or a file in homedir.', params: { code: 'optional string', file: 'optional string' } },
  deepthink_rollback: { description: 'Undo recorded filesystem changes.', params: {} },
};

function toNativeTools() {
  return Object.entries(TOOL_DEFINITIONS).map(([name, def]) => {
    const properties = {};
    const required = [];
    for (const [k, v] of Object.entries(def.params || {})) {
      const isOpt = String(v).startsWith('optional');
      const t = isOpt ? String(v).split(' ')[1] : String(v);
      properties[k] = { type: t === 'number' ? 'number' : (t === 'boolean' ? 'boolean' : 'string'), description: k };
      if (!isOpt) required.push(k);
    }
    return { type: 'function', function: { name, description: def.description, parameters: { type: 'object', properties, required } } };
  });
}

const AGENT_PROFILES = {
  general: { system: 'You are the main task agent. Coordinate steps clearly and keep notes short.' },
  researcher: { system: 'You retrieve and check web sources. Prefer official docs, papers, and repos over spam.' },
  coder: { system: 'You write, run, and fix JS/Python code cleanly with explicit error checks.' },
  conversational: { system: 'Respond calmly and plainly.' },
};

function neutralizeControlTags(text) {
  return String(text || '').replace(/<\/?(?:task_complete|tool_call)>/gi, (m) => `[${m.slice(1, -1)}]`);
}

class Commander {
  constructor(ctx) {
    this.ctx = ctx;
    this.engine = ctx.engine;
    this._cancel = false;
    this.MAX_AGENT_ITERATIONS = 20;
    this.MAX_RETRIES = 3;
    this.TASK_DEADLINE_MS = 5 * 60 * 1000;
    this.MAX_LOOP_WARNINGS = 2;
    this.executionHistory = [];
  }

  cancel() { this._cancel = true; this.ctx.cancel.set(); }
  reset() { this._cancel = false; this.ctx.cancel.reset(); this.executionHistory = []; }
  emit(channel, data) { this.ctx.pushLog({ channel, data, ts: Date.now() }); }

  async process(userMessage, model, modelConfig = {}, history = []) {
    this.reset();
    const cfg = {
      mainModel: model || this.engine.defaultModel,
      plannerModel: modelConfig.plannerModel || model || this.engine.defaultModel,
      mctsModel: modelConfig.mctsModel || model || this.engine.defaultModel,
      verifierModel: modelConfig.verifierModel || model || this.engine.defaultModel,
      synthesisModel: modelConfig.synthesisModel || model || this.engine.defaultModel,
      researchModel: modelConfig.researchModel || model || this.engine.defaultModel,
      deepthinkDepth: Number(modelConfig.deepthinkDepth ?? 0),
      deepthinkChecks: Number(modelConfig.deepthinkChecks ?? 0),
      useMCTS: modelConfig.useMCTS !== false,
    };
    this.emit('deepthink:status', { status: 'thinking', message: 'Planning...' });
    const plan = await this._plan(userMessage, cfg, history);
    this.emit('deepthink:step', { type: 'plan', plan });
    if (this._cancel) return { cancelled: true };

    const taskResults = [];
    for (let i = 0; i < plan.tasks.length; i++) {
      if (this._cancel) break;
      const task = plan.tasks[i];
      this.emit('deepthink:step', { type: 'task-start', index: i, total: plan.tasks.length, task });
      const result = await this._executeTaskWithLoops(task, cfg, history, taskResults);
      taskResults.push({ task, result });
      this.emit('deepthink:step', { type: 'task-done', index: i, task, result: result.summary || result.output });
    }
    if (this._cancel) return { cancelled: true };

    this.emit('deepthink:status', { status: 'synthesizing', message: 'Summarizing...' });
    const synthesis = await this._synthesize(userMessage, taskResults, cfg, history);
    this.emit('deepthink:done', { synthesis });
    return { plan, taskResults, synthesis };
  }

  async _plan(userMessage, cfg, history) {
    const historyCtx = history.slice(-6).map((h) => `${h.role}: ${h.content}`).join('\n');
    const prompt = `Break this request into concrete ordered subtasks.\n\nRequest: "${userMessage}"${historyCtx ? `\nHistory:\n${historyCtx}` : ''}\nProfiles: ${Object.keys(AGENT_PROFILES).join(', ')}\nTools: ${Object.keys(TOOL_DEFINITIONS).join(', ')}\n\nJSON only:\n{"understanding":"...","complexity":"simple|medium|complex","tasks":[{"id":"t1","description":"...","agent":"general","depends_on":[],"expected_output":"..."}],"personality":"direct"}`;
    let plan;
    for (let i = 0; i < this.MAX_RETRIES; i++) {
      try {
        plan = await this.engine.generateJSON(prompt, { model: cfg.plannerModel, depth: cfg.deepthinkDepth, checks: cfg.deepthinkChecks, mcts: cfg.useMCTS });
        if (plan && Array.isArray(plan.tasks) && plan.tasks.length > 0) return plan;
      } catch {}
    }
    return {
      understanding: userMessage,
      complexity: 'simple',
      tasks: [{ id: 't1', description: userMessage, agent: 'general', depends_on: [], expected_output: 'completed task' }],
      personality: 'direct',
    };
  }

  async _executeTaskWithLoops(task, cfg, history, previousResults) {
    let feedback = '';
    for (let i = 1; i <= 3 && !this._cancel; i++) {
      const mark = typeof this.ctx.tx?.mark === 'function' ? this.ctx.tx.mark() : 0;
      const result = await this._executeTask(task, cfg, history, previousResults, feedback);
      const v = await this._metacognitiveVerify(task, result, cfg);
      if (v?.passed === true) return result;
      this.emit('deepthink:thought', { thought: `Verification failed: "${v.reason}". Rolling back.` });
      if (typeof this.ctx.tx?.rollbackTo === 'function') await this.ctx.tx.rollbackTo(mark);
      else await this.ctx.run('deepthink_rollback', {});
      feedback = `Previous attempt failed: ${v.reason}. Next step: ${v.recommendation}`;
    }
    return { summary: 'Task did not pass verification after retries.', output: null, success: false };
  }

  async _executeTask(task, cfg, history, previousResults, feedbackPrompt = '') {
    this.executionHistory = [];
    const agentProfile = AGENT_PROFILES[task.agent] || AGENT_PROFILES.general;
    const prevCtx = previousResults.length
      ? '\n\nPrevious results:\n' + previousResults.map((r) => `- ${r.task.description}: ${JSON.stringify(r.result?.summary || r.result?.output || 'done').slice(0, 400)}`).join('\n')
      : '';
    const systemPrompt = `${agentProfile.system}\n\nTASK: ${task.description}\nEXPECTED: ${task.expected_output}${prevCtx}${feedbackPrompt ? `\nADJUSTMENT:\n${feedbackPrompt}` : ''}\nCall tools one step at a time. When finished, reply:\n<task_complete>\n{"summary":"...","output":"...","success":true}\n</task_complete>`;
    const agentMemory = [...history.slice(-4), { role: 'user', content: `Start task: ${task.description}` }];
    const nativeTools = toNativeTools();
    let iterations = 0;
    let loopWarnings = 0;
    let xmlMode = false;
    const deadline = Date.now() + this.TASK_DEADLINE_MS;

    while (iterations < this.MAX_AGENT_ITERATIONS && !this._cancel) {
      iterations++;
      if (Date.now() > deadline) return { summary: 'Task exceeded wall-clock deadline.', output: null, success: false };
      if (this._contextWeight(agentMemory) > 40_000) {
        const evicted = this._evictOldToolResults(agentMemory);
        if (evicted > 0) agentMemory.push({ role: 'user', content: `[${evicted} older tool results cleared; re-run tools if needed.]` });
      }
      const loopCheck = this._detectExecutionLoop();
      if (!loopCheck.looping) loopWarnings = 0;
      else if (loopCheck.soft) agentMemory.push({ role: 'user', content: `Hint: "${loopCheck.tool}" ran 3x in a row with different params; try another tactic.` });
      else {
        if (++loopWarnings >= this.MAX_LOOP_WARNINGS) return { summary: `Aborted: stuck calling '${loopCheck.tool}'.`, output: null, success: false };
        agentMemory.push({ role: 'user', content: `Warning: repeated loop calling '${loopCheck.tool}'. Change strategy.` });
      }

      let fullResponse = '';
      let toolCalls = [];
      try {
        const res = await this.engine.chatTools({ model: cfg.mainModel, messages: agentMemory, system: systemPrompt, tools: xmlMode ? undefined : nativeTools, options: { temperature: 0.1 } });
        fullResponse = res.content;
        toolCalls = res.tool_calls || [];
      } catch (err) {
        return { summary: 'LLM error', output: err.message, success: false };
      }
      agentMemory.push({ role: 'assistant', content: fullResponse, tool_calls: toolCalls.length ? toolCalls : undefined });

      const doneMatch = fullResponse.match(/<task_complete>([\s\S]*?)<\/task_complete>/);
      if (doneMatch) {
        try { return JSON.parse(doneMatch[1].trim()); }
        catch { return { summary: fullResponse, output: fullResponse, success: true }; }
      }

      if (toolCalls.length) {
        const gated = [];
        for (let i = 0; i < toolCalls.length; i++) {
          const toolName = toolCalls[i].function?.name;
          const params = toolCalls[i].function?.arguments || {};
          if (!toolName) continue;
          this.executionHistory.push({ tool: toolName, params });
          if (RISKY_TOOLS.has(toolName)) {
            const decision = await this._mctsEvaluate({ tool: toolName, params }, cfg, task);
            if (!decision.approved) {
              agentMemory.push({ role: 'user', content: `Risk gate blocked "${toolName}": ${decision.reason}. ${decision.feedback || ''}` });
              continue;
            }
          }
          gated.push({ toolName, params });
        }
        const results = await Promise.all(gated.map((g) => this.ctx.run(g.toolName, g.params).catch((e) => ({ ok: false, error: e.message }))));
        for (let i = 0; i < results.length; i++) agentMemory.push({ role: 'tool', content: this._compressResult(results[i]) });
        continue;
      }

      const toolMatch = fullResponse.match(/<tool_call>([\s\S]*?)<\/tool_call>/);
      if (toolMatch) {
        let toolCall;
        try { toolCall = JSON.parse(toolMatch[1].trim()); }
        catch { agentMemory.push({ role: 'user', content: 'Invalid JSON in <tool_call>.' }); continue; }
        this.executionHistory.push({ tool: toolCall.tool, params: toolCall.params });
        if (RISKY_TOOLS.has(toolCall.tool)) {
          const decision = await this._mctsEvaluate(toolCall, cfg, task);
          if (!decision.approved) {
            agentMemory.push({ role: 'user', content: `Risk gate blocked "${toolCall.tool}": ${decision.reason}. ${decision.feedback || ''}` });
            continue;
          }
        }
        let toolResult;
        try { toolResult = await this.ctx.run(toolCall.tool, toolCall.params || {}); }
        catch (e) { toolResult = { ok: false, error: e.message }; }
        agentMemory.push({ role: 'user', content: `Result [${toolCall.tool}]:\n${this._compressResult(toolResult)}\n\nContinue or finish with <task_complete>.` });
        continue;
      }

      if (!xmlMode) {
        xmlMode = true;
        agentMemory.push({ role: 'user', content: 'Use <tool_call>{"tool":"name","params":{}}</tool_call> or finish with <task_complete>.' });
      } else if (iterations >= 2) {
        agentMemory.push({ role: 'user', content: 'Wrap your final reply in <task_complete>{"summary":"...","output":"...","success":true}</task_complete>.' });
      }
    }
    return { summary: 'Task hit time or iteration limit.', output: null, success: false };
  }

  _contextWeight(messages) {
    let w = 0;
    for (let i = 0; i < messages.length; i++) w += (messages[i].content || '').length;
    return w;
  }

  _evictOldToolResults(messages) {
    const idxs = [];
    for (let i = 0; i < messages.length; i++) {
      if (messages[i].role === 'tool') idxs.push(i);
    }
    const evict = idxs.slice(0, Math.max(0, idxs.length - 4));
    for (let i = 0; i < evict.length; i++) messages[evict[i]] = { role: 'tool', content: '[result cleared]' };
    return evict.length;
  }

  _compressResult(toolResult) {
    let s;
    try { s = JSON.stringify(toolResult); } catch { s = String(toolResult); }
    s = neutralizeControlTags(s.replace(/\x1b\[[0-9;]*m/g, '').replace(/\s+/g, ' ').trim());
    return s.length > 6000 ? s.slice(0, 6000) + '…' : s;
  }

  // fail closed whenever the risk gate errors or returns no winner
  async _mctsEvaluate(toolCall, cfg, task) {
    try {
      const candidates = await this._proposeAlternatives(toolCall, cfg, task);
      const origScore = _heuristicScore(toolCall);
      const bestAlt = candidates.reduce((m, c) => Math.max(m, _heuristicScore(c)), 0);
      if (bestAlt - origScore > 0.15) {
        const best = candidates.find((c) => _heuristicScore(c) === bestAlt) || candidates[0];
        return { approved: false, confidence: 0.3, reason: 'safer alternative exists', best, feedback: `Try: ${JSON.stringify(best).slice(0, 300)}` };
      }
      let decideRisk = null;
      try {
        const mod = await import('../../dist/decision/router.js');
        decideRisk = await mod.assessToolRisk({ tool: toolCall.tool, params: toolCall.params || {}, context: task?.description }, { timeoutMs: 1500, maxRetries: 0 });
      } catch {}
      if (decideRisk && decideRisk.ok === true && decideRisk.backend !== 'heuristic' && decideRisk.fallbackUsed === false) {
        const conf = Number.isFinite(decideRisk.confidence) ? decideRisk.confidence : 0.5;
        if (decideRisk.verdict === 'run' && decideRisk.safeToRun === true) {
          return { approved: true, confidence: conf, reason: 'decision gate approved', source: 'decision' };
        }
        if (decideRisk.verdict === 'reject') {
          const best = candidates[0] || toolCall;
          return { approved: false, confidence: conf, reason: 'decision gate rejected unsafe call', best, feedback: `Alternative: ${JSON.stringify(best).slice(0, 300)}` };
        }
      }
      const result = await beamSearch({
        engine: this.engine,
        candidates: [toolCall, ...candidates],
        state: { model: cfg.mainModel, task: task?.description, __history: this.executionHistory.slice(-10) },
        goal: task?.description,
        k: 1,
        maxPairs: 4,
      });
      const best = result.best?.[0];
      if (!best) return { approved: false, confidence: 0, reason: 'risk gate returned no candidate (fail-closed)' };
      const isOrig = best.tool === toolCall.tool && JSON.stringify(best.params) === JSON.stringify(toolCall.params);
      return {
        approved: isOrig,
        confidence: result.ranking?.[0]?.score ?? 0.5,
        reason: isOrig ? 'risk gate approved' : 'risk gate preferred an alternative',
        best,
        feedback: isOrig ? undefined : `Try: ${JSON.stringify(best).slice(0, 300)}`,
      };
    } catch {
      return { approved: false, confidence: 0, reason: 'risk gate unavailable (fail-closed)' };
    }
  }

  async _proposeAlternatives(toolCall, cfg, task) {
    try {
      const prompt = `Propose 2 safer or equivalent tool calls for this goal.\nGoal: ${task?.description || 'unspecified'}\nProposed: ${JSON.stringify(toolCall)}\nJSON only: {"alternatives":[{"tool":"...","params":{},"narration":"..."}]}`;
      const res = await this.engine.generateJSON(prompt, { model: cfg.mctsModel, depth: 0, checks: 0, mcts: false });
      return Array.isArray(res.alternatives) ? res.alternatives.slice(0, 2) : [];
    } catch {
      return [];
    }
  }

  async _metacognitiveVerify(task, result, cfg) {
    const prompt = `Verify whether this task met its criteria.\nTask: ${task.description}\nExpected: ${task.expected_output}\nResult: ${JSON.stringify(result).slice(0, 2000)}\nJSON only: {"passed":true,"reason":"...","recommendation":"..."}`;
    try {
      const v = await this.engine.generateJSON(prompt, { model: cfg.verifierModel, depth: 1, checks: 1, mcts: false });
      if (v?.passed === true) return { passed: true, reason: v.reason || 'passed', recommendation: v.recommendation };
      return { passed: false, reason: v?.reason || 'verifier did not return passed:true', recommendation: v?.recommendation || 'Retry.' };
    } catch (e) {
      return { passed: false, reason: `verifier unavailable: ${e.message}`, recommendation: 'Retry.' };
    }
  }

  _detectExecutionLoop() {
    if (this.executionHistory.length < 4) return { looping: false };
    const tail = this.executionHistory.slice(-3);
    const first = tail[0];
    if (tail.every((it) => it.tool === first.tool && JSON.stringify(it.params) === JSON.stringify(first.params))) {
      return { looping: true, tool: first.tool };
    }
    return tail.every((it) => it.tool === first.tool) ? { looping: true, tool: first.tool, soft: true } : { looping: false };
  }

  async _synthesize(originalRequest, taskResults, cfg, history) {
    const summaries = taskResults.map((r, i) => `Step ${i + 1} (${r.task.description}): ${JSON.stringify(r.result?.output || r.result?.summary || 'done').slice(0, 1000)}`).join('\n\n');
    let synthesis = '';
    try {
      await this.engine.streamChat({
        model: cfg.synthesisModel,
        messages: [...history.slice(-4), { role: 'user', content: `Request: "${originalRequest}"\n\nResults:\n${summaries}\n\nSummarize clearly.` }],
        system: 'Write a short, clear summary of the completed work in markdown.',
        onToken: (t) => { synthesis += t; },
      });
    } catch (err) {
      synthesis = `Synthesis failed: ${err.message}`;
    }
    return synthesis;
  }
}

export default {
  deepthink_plan: async ({ request, model, history }, ctx) => {
    const c = new Commander(ctx);
    return c._plan(request, { mainModel: model || ctx.engine.defaultModel, plannerModel: model || ctx.engine.defaultModel, verifierModel: model || ctx.engine.defaultModel, mctsModel: model || ctx.engine.defaultModel, deepthinkDepth: 0, deepthinkChecks: 0, useMCTS: true }, history || []);
  },
  deepthink_process: async ({ request, model, modelConfig, history }, ctx) => new Commander(ctx).process(request, model, modelConfig || {}, history || []),
};