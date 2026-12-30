import path from 'path';
import { fileURLToPath } from 'url';
import Deepthink from '../dist/thinking/deepthink.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : def;
}

const IMG = arg('image', path.join(ROOT, 'examples', 'test-image.svg'));
const MODEL = arg('model', process.env.DEEPTHINK_MODEL || 'deepseek-v4.1-flash:1214-cloud');
const VISION = arg('vision', process.env.DEEPTHINK_VISION_MODEL || 'qwen3.8:27b');

const dt = new Deepthink(MODEL, [], { provider: 'ollama' });

async function main() {
  console.log(`[mm] model=${MODEL} vision=${VISION} image=${IMG}`);
  const t0 = Date.now();
  const r = await dt.generate('Look at the attached image and answer the question it asks. Give ONLY the number as your answer.', {
    images: [IMG],
    visionModel: VISION,
    depth: 0,
    options: { temperature: 0.1 },
  });
  const ms = Date.now() - t0;
  const text = typeof r === 'object' && r !== null ? JSON.stringify(r) : String(r);
  console.log(`[mm] answer: ${text.slice(0, 300)}`);
  console.log(`[mm] ${(ms / 1000).toFixed(1)}s`);
  const ok = /42/.test(text);
  console.log(`[mm] ${ok ? 'PASS (got 42)' : 'FAIL (expected 42)'}`);
  dt.destroy();
  process.exit(ok ? 0 : 1);
}

main().catch((e) => {
  console.error('[mm] fatal:', e);
  dt.destroy();
  process.exit(1);
});