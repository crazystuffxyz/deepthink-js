import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CognitiveMemory } from '../dist/thinking/cognitiveMemory.js';

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : fallback;
}

export function consolidateTraces({
  traceDir = path.resolve('benchmarks/results/traces'),
  memoryPath = path.join(os.homedir(), '.deepthink-js', 'cognitive-memory.json'),
  reflexionPath = '',
  now = Date.now(),
} = {}) {
  const mem = new CognitiveMemory(memoryPath);
  let filesRead = 0;
  let episodesAdded = 0;
  if (traceDir && fs.existsSync(traceDir)) {
    const entries = fs.readdirSync(traceDir).filter((f) => f.endsWith('.json'));
    for (let i = 0; i < entries.length; i++) {
      const fp = path.join(traceDir, entries[i]);
      let data;
      try { data = JSON.parse(fs.readFileSync(fp, 'utf8')); } catch { continue; }
      filesRead++;
      const problem = String(data?.row?.problem || data?.problem || data?.id || '');
      const answer = String(data?.answer || '');
      const solved = data?.ok === 1 || data?.ok === true || (Array.isArray(data?.events) && data.events.length > 0 && data.events.every((e) => e.status === 'ok'));
      if (problem && answer) {
        mem.addEpisode({ problem, answer, solved, priority: solved ? 6 : 3 });
        episodesAdded++;
      }
    }
  }
  let lessonsImported = 0;
  if (reflexionPath && fs.existsSync(reflexionPath)) {
    try {
      const raw = JSON.parse(fs.readFileSync(reflexionPath, 'utf8'));
      const list = Array.isArray(raw) ? raw : (Array.isArray(raw?.lessons) ? raw.lessons : []);
      for (let i = 0; i < list.length; i++) {
        const l = list[i];
        if (l && typeof l.lesson === 'string' && l.lesson.trim()) {
          const key = `lesson:${String(l.key || i).slice(0, 80)}`;
          mem.addFact(key, l.lesson.trim(), l.verified ? 0.9 : 0.6);
          lessonsImported++;
        }
      }
    } catch {}
  }
  const result = mem.sleepConsolidate(now);
  mem.flush();
  return {
    filesRead,
    episodesAdded,
    lessonsImported,
    ...result,
    stats: mem.stats(),
    memoryPath,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const summary = consolidateTraces({
    traceDir: arg('traces', path.resolve('benchmarks/results/traces')),
    memoryPath: arg('store', path.join(os.homedir(), '.deepthink-js', 'cognitive-memory.json')),
    reflexionPath: arg('reflexion', ''),
  });
  console.log(JSON.stringify(summary, null, 2));
}