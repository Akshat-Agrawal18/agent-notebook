// Manual check: drives whichever real CLIs are installed, against the local mock server. No real model, no spend.
//   node test/real-harnesses.mjs claude codex gemini opencode qwen
import { mkdtempSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { HARNESSES, runHarness, which } from '../lib/harnesses.js';
import { startMock } from './mock.js';

const mock = await startMock(() => 'MOCK-REPLY-OK');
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
for (const id of process.argv.slice(2)) {
  const harness = HARNESSES.find((h) => h.id === id);
  if (!which(harness.bin)) { console.log(`${id}: not installed, skipped`); continue; }
  const before = mock.seen.length;
  const activity = [];
  try {
    const r = await runHarness({ harness, provider: providers[id], model: id === 'claude' ? 'claude-sonnet-5-6' : id === 'gemini' ? 'gemini-2.5-flash' : 'mock-model', key: 'test-key', effort: 'high',
      perm: 'read', tmpRoot: join(homedir(), 'tmp'), prompt: 'Reply with one word.', cwd: mkdtempSync(join(tmpdir(), 'nb-h-')), onActivity: (a) => activity.push(a), timeoutMs: 90_000 });
    const ok = r.text.includes('MOCK-REPLY-OK');
    if (!ok) failed++;
    console.log(`${id}: ${ok ? 'PASS' : 'FAIL'} text=${JSON.stringify(r.text.slice(0, 120))} usage=${JSON.stringify(r.usage)} cost=${r.cost} requests=${mock.seen.slice(before).map((s) => s.url.split('?')[0]).join(',')}`);
  } catch (e) {
    failed++;
    console.log(`${id}: FAIL ${e.message.slice(0, 500)} requests=${mock.seen.slice(before).map((s) => s.url.split('?')[0]).join(',')}`);
  }
}
await mock.close();
process.exit(failed ? 1 : 0);
