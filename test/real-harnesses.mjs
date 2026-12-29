// Manual check: drives whichever real CLIs are installed, against the local mock server. No real model, no spend.
//   node test/real-harnesses.mjs claude codex gemini opencode qwen
// With --files a picture is attached too, and the check is that its bytes reach the model.
import { mkdtempSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { HARNESSES, runHarness, which } from '../lib/harnesses.js';
import { startMock } from './mock.js';

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAFklEQVR4nGOwzf5PEmIY1TCqYfhqAAAe+acQUic4wwAAAABJRU5ErkJggg==';
const withFiles = process.argv.includes('--files');
// Claude Code and Gemini CLI open files with their own read tool, so the stand-in model asks for it once.
const READ = { claude: { name: 'Read', key: 'file_path' }, gemini: { name: 'read_file', key: 'file_path' } };
let reading = null;
const mock = await startMock((body) => {
  const t = JSON.stringify(body);
  return reading && !/tool_result|functionResponse/.test(t) && t.includes('notebook-inputs/c1/dot.png')
    ? { fn: { name: reading.name, args: { [reading.key]: reading.path } } } : 'MOCK-REPLY-OK';
});
// Gemini refuses a custom base URL in headless mode, so it is checked through its Vertex express-mode route.
Object.assign(process.env, { GOOGLE_GENAI_USE_VERTEXAI: 'true', GOOGLE_API_KEY: 'test-key', GOOGLE_VERTEX_BASE_URL: mock.url });
const providers = {
  claude: { id: 'mock', proto: 'anthropic', anthropicBase: mock.url },
  codex: { id: 'mock', proto: 'openai', base: mock.url },
  gemini: null,
  opencode: { id: 'mock', proto: 'openai', name: 'Mock', base: `${mock.url}/v1` },
  qwen: { id: 'mock', proto: 'openai', base: `${mock.url}/v1` },
};
let failed = 0;
for (const id of process.argv.slice(2).filter((a) => !a.startsWith('--'))) {
  const harness = HARNESSES.find((h) => h.id === id);
  if (!which(harness.bin)) { console.log(`${id}: not installed, skipped`); continue; }
  const before = mock.seen.length;
  const activity = [];
  const cwd = mkdtempSync(join(homedir(), 'work-nb-'));
  reading = withFiles && READ[id] ? { ...READ[id], path: join(cwd, 'notebook-inputs/c1/dot.png') } : null;
  try {
    const r = await runHarness({ harness, provider: providers[id], model: id === 'claude' ? 'claude-sonnet-5-6' : id === 'gemini' ? 'gemini-2.5-flash' : 'mock-model', key: 'test-key', effort: 'high',
      perm: 'read', tmpRoot: join(homedir(), 'tmp'), prompt: `Reply with one word.${withFiles ? '\n\nFiles for this step, in the current folder:\n- notebook-inputs/c1/dot.png' : ''}`,
      files: withFiles ? [{ rel: 'notebook-inputs/c1/dot.png', kind: 'image', buf: Buffer.from(PNG, 'base64') }] : [], cwd, onActivity: (a) => activity.push(a), timeoutMs: 90_000 });
    const carried = !withFiles || mock.seen.slice(before).some((s) => JSON.stringify(s.body).includes(PNG.slice(0, 40)));
    const ok = r.text.includes('MOCK-REPLY-OK') && carried;
    if (!carried) console.log(`${id}: the picture never reached the model`);
    if (!ok) failed++;
    console.log(`${id}: ${ok ? 'PASS' : 'FAIL'} text=${JSON.stringify(r.text.slice(0, 120))} usage=${JSON.stringify(r.usage)} cost=${r.cost} requests=${mock.seen.slice(before).map((s) => s.url.split('?')[0]).join(',')}`);
  } catch (e) {
    failed++;
    console.log(`${id}: FAIL ${e.message.slice(0, 500)} requests=${mock.seen.slice(before).map((s) => s.url.split('?')[0]).join(',')}`);
  }
}
await mock.close();
process.exit(failed ? 1 : 0);
