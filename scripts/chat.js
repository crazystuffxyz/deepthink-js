import readline from 'node:readline';
import Deepthink from '../dist/index.js';

const MODEL = process.env.DEEPTHINK_MODEL || 'deepseek-v4.1-flash:1214-cloud';
const DECISION_MODEL = process.env.DEEPTHINK_DECISION_MODEL || 'clef-2:cloud';
const HOST = process.env.OLLAMA_HOST || 'http://localhost:11434';
process.env.OLLAMA_HOST = HOST;

const VALID_EFFORTS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'auto']);

function parseArgs(argv) {
  let effort = 'medium';
  let showThinking = true;
  let prefill = false;
  let systemPrompt = '';
  const promptParts = [];

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--no-think' || a === '--hide-thinking') {
      showThinking = false;
    } else if (a === '--prefill') {
      prefill = true;
    } else if (a === '--system' && argv[i + 1] !== undefined) {
      systemPrompt = argv[++i];
    } else if (a.startsWith('--system=')) {
      systemPrompt = a.slice('--system='.length);
    } else if (a === '--effort' && argv[i + 1]) {
      effort = argv[++i].toLowerCase();
    } else if (a.startsWith('--effort=')) {
      effort = a.slice('--effort='.length).toLowerCase();
    } else if (promptParts.length === 0 && VALID_EFFORTS.has(a.toLowerCase())) {
      effort = a.toLowerCase();
    } else {
      promptParts.push(a);
    }
  }

  if (!VALID_EFFORTS.has(effort)) {
    console.error(`Unknown effort "${effort}". Valid: ${[...VALID_EFFORTS].join(', ')}`);
    process.exit(1);
  }
  return { effort, showThinking, prefill, systemPrompt, oneShot: promptParts.join(' ').trim() };
}

const isTTY = Boolean(process.stdout.isTTY);
const dim = (s) => (isTTY ? `\x1b[2m${s}\x1b[0m` : s);

const state = parseArgs(process.argv.slice(2));
const dt = new Deepthink(MODEL, [], { provider: 'ollama', host: HOST });
const history = [];
let activeAbort = null;

async function ask(userText) {
  history.push({ role: 'user', content: userText });
  const ac = new AbortController();
  activeAbort = ac;

  let phase = 'idle'; // 'idle' | 'thinking' | 'content'
  let sawContent = false;
  const directModel = state.effort === 'minimal' || state.effort === 'off';

  const onChunk = (chunk, meta) => {
    const text = String(chunk || '');
    if (!text) return;

    if (meta?.kind === 'thinking') {
      if (!state.showThinking) return;
      if (phase === 'idle') {
        phase = 'thinking';
        process.stdout.write(dim('Thinking...\n'));
      } else if (phase === 'content') {
        phase = 'thinking';
        process.stdout.write(dim('\n\nThinking...\n'));
      }
      process.stdout.write(dim(text));
      return;
    }

    if (phase === 'thinking') {
      process.stdout.write(dim('\n...done thinking.\n\n'));
    }
    phase = 'content';
    sawContent = true;
    process.stdout.write(text);
  };

  try {
    const baseOpts = {
      ...(state.systemPrompt ? { systemPrompt: state.systemPrompt } : {}),
      signal: ac.signal,
      onChunk,
    };
    const runOpts = directModel
      ? {
          ...baseOpts,
          depth: 0,
          checks: 0,
          enableCode: false,
          think: true,
        }
      : {
          ...baseOpts,
          effort: state.effort,
          decisionModel: DECISION_MODEL,
          decisionProvider: 'ollama',
          pipelineThinking: state.showThinking,
          replaceThinking: true,
          thinkingPrefill: state.prefill,
        };

    const out = await dt.generate(history, runOpts);
    const answer = typeof out === 'string' ? out : JSON.stringify(out, null, 2);
    if (!sawContent && answer) {
      if (phase === 'thinking') process.stdout.write(dim('\n...done thinking.\n\n'));
      process.stdout.write(answer);
    }
    process.stdout.write('\n\n');
    if (answer) history.push({ role: 'assistant', content: answer });
  } catch (err) {
    history.pop();
    if (ac.signal.aborted || err?.name === 'AbortError') {
      process.stdout.write('\n[aborted]\n\n');
    } else {
      process.stderr.write(`\nerror: ${err?.message || err}\n\n`);
    }
  } finally {
    activeAbort = null;
  }
}

function showHelp() {
  console.log([
    'Available Commands:',
    '  /effort <tier>  Set effort (off, minimal, low, medium, high, xhigh, max, auto)',
    '                  off / minimal stream the model directly with no deepthink',
    '  /system <text>  Set a custom system prompt (or "/system clear" to remove)',
    '  /clear          Clear conversation history',
    '  /show           Show current model, decision model, host, effort, and system prompt',
    '  /help, /?       Show this help',
    '  /bye, /exit     Exit',
    '',
  ].join('\n'));
}

async function main() {
  if (state.oneShot) {
    await ask(state.oneShot);
    dt.destroy();
    return;
  }

  console.log(dim(`${MODEL} + ${DECISION_MODEL} @ ${HOST}  (effort: ${state.effort})`));
  console.log('Send a message (/? for help)\n');

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: '>>> ',
  });

  let busy = false;
  rl.prompt();

  rl.on('line', async (raw) => {
    const line = raw.trim();
    if (!line) {
      if (!busy) rl.prompt();
      return;
    }
    if (line === '/bye' || line === '/exit') {
      rl.close();
      return;
    }
    if (line === '/help' || line === '/?') {
      showHelp();
      rl.prompt();
      return;
    }
    if (line === '/clear') {
      history.length = 0;
      console.log('Conversation cleared.\n');
      rl.prompt();
      return;
    }
    if (line === '/show') {
      console.log(`model: ${MODEL}\ndecision: ${DECISION_MODEL}\nhost: ${HOST}\neffort: ${state.effort}\nsystem: ${state.systemPrompt ? state.systemPrompt.slice(0, 120) : '(default)'}\nturns: ${history.length}\n`);
      rl.prompt();
      return;
    }
    if (line.startsWith('/system')) {
      const rest = line.slice('/system'.length).trim();
      if (!rest || rest === 'clear' || rest === 'off') {
        state.systemPrompt = '';
        console.log('system prompt cleared.\n');
      } else {
        state.systemPrompt = rest;
        console.log(`system prompt set (${state.systemPrompt.length} chars).\n`);
      }
      rl.prompt();
      return;
    }
    if (line.startsWith('/effort')) {
      const next = line.split(/\s+/)[1]?.toLowerCase();
      if (!next || !VALID_EFFORTS.has(next)) {
        console.log(`Valid efforts: ${[...VALID_EFFORTS].join(', ')}\n`);
      } else {
        state.effort = next;
        console.log(`effort -> ${state.effort}\n`);
      }
      rl.prompt();
      return;
    }

    busy = true;
    rl.pause();
    try {
      await ask(line);
    } finally {
      busy = false;
      rl.resume();
      rl.prompt();
    }
  });

  rl.on('SIGINT', () => {
    if (activeAbort) {
      activeAbort.abort();
      return;
    }
    rl.close();
  });

  rl.on('close', () => {
    activeAbort?.abort();
    dt.destroy();
    process.exit(0);
  });
}

main().catch((err) => {
  console.error('fatal:', err?.message || err);
  dt.destroy();
  process.exit(1);
});