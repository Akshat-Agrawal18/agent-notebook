import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compose, compress, deps, order, run } from '../lib/engine.js';
import { createStore } from '../lib/store.js';
import { resolveCommand } from '../lib/harnesses.js';
import { TEMPLATES } from '../lib/templates.js';
import { startMock } from './mock.js';

const freshStore = (env = {}) => {
  const root = mkdtempSync(join(tmpdir(), 'nb-test-'));
  return createStore({ AGENT_NOTEBOOK_HOME: join(root, 'books'), AGENT_NOTEBOOK_CONFIG: join(root, 'config'), ...env });
};
const cell = (id, extra = {}) => ({ id, md: id, title: id, type: 'ask', brain: 'main', harness: 'api', effort: 'default', perm: 'read', ...extra });
const notebook = (cells, mds, extra = {}) => ({ name: 'n', aimd: 'Shared rule: be brief.', cells, mds, outputs: {}, ...extra });
const collect = async (opts) => { const events = []; await run({ emit: (e) => events.push(e), ...opts }); return events; };

test('compress keeps the important lines and code, drops repeats', () => {
  const text = ['# Report', ...Array(200).fill('filler words that say nothing at all here'), 'Decision: ship on Friday, total 42.', '```js\nconst x = 1;\n```', 'filler again', 'The end.'].join('\n');
  const out = compress(text, 600, 'when do we ship');
  assert.ok(out.length <= 650, `${out.length}`);
  for (const must of ['# Report', 'Decision: ship on Friday', 'const x = 1;', 'The end.']) assert.ok(out.includes(must), must);
  assert.equal(out.match(/filler words/g)?.length ?? 0, 1);
  assert.equal(compress('short', 600), 'short');
});

test('references decide the order, and circles are refused', () => {
  const nb = notebook([cell('c1'), cell('c2'), cell('c3')], { c1: 'use @c3', c2: 'mail me@c1.com', c3: 'hi @nobody' });
  assert.deepEqual(order(nb), ['c3', 'c1', 'c2']);
  assert.deepEqual(deps(nb, nb.cells[1]), []);
  nb.mds.c3 = 'and @c1';
  assert.throws(() => order(nb), /circle/);
});

test('"@step1" means the same as "@c1", and a price written with @ is left alone', () => {
  const nb = notebook([cell('c1'), cell('c2'), cell('c3')], { c1: 'a', c2: 'b @step1.full', c3: '3 apples @2 each' });
  assert.deepEqual(deps(nb, nb.cells[1]), ['c1']);
  assert.deepEqual(deps(nb, nb.cells[2]), []);
});

test('every step gets AI.md plus its own file; referenced output is shrunk and fenced', () => {
  const nb = notebook([cell('c1'), cell('c2', { context: 'tight' })], { c1: 'a', c2: 'Summarise @c1' });
  nb.outputs.c1 = { text: 'line of output number one\n'.repeat(500) };
  const r = compose(nb, nb.cells[1]);
  assert.match(r.system, /Shared rule: be brief/);
  assert.match(r.prompt, /Summarise <output step="c1">/);
  assert.ok(r.prompt.length < 2300);
  assert.ok(r.saved > 2000);
  nb.mds.c2 = 'Summarise @c1.full';
  assert.ok(compose(nb, nb.cells[1]).prompt.length > 12000);
});

test('a step that continues another replays the talk and keeps the shared .md', () => {
  const nb = notebook([cell('c1'), cell('c2', { continues: 'c1', md: 'c1', ask: 'And in French?' })], { c1: 'You are a translator.' });
  nb.outputs.c1 = { text: 'Hola', prompt: 'Say hello in Spanish' };
  const r = compose(nb, nb.cells[1]);
  assert.match(r.system, /You are a translator/);
  assert.deepEqual(r.messages.map((m) => m.content), ['Say hello in Spanish', 'Hola', 'And in French?']);
});

test('practice mode runs every template end to end with no key', async () => {
  for (const t of TEMPLATES.filter((x) => x.id !== 'blank')) {
    const store = freshStore();
    const name = store.create('t', t.id);
    const events = await collect({ store, nb: store.load(name) });
    assert.deepEqual(events.filter((e) => e.type === 'error'), [], t.id);
    assert.equal(events.filter((e) => e.type === 'done').length, store.load(name).cells.length, t.id);
  }
});

test('real wire formats: keys, effort, shared-rules caching, usage and cost', async (t) => {
  const mock = await startMock(() => 'pong');
  t.after(mock.close);
  const store = freshStore();
  store.saveSettings({ providers: [{ id: 'mo', name: 'Mock OpenAI', base: mock.url, proto: 'openai' }, { id: 'ma', name: 'Mock Claude', base: mock.url, proto: 'anthropic' }], prices: { 'm-2': [10, 20] } });
  store.setKey('mo', 'sk-secret-openai-123');
  store.setKey('ma', 'sk-secret-anthropic-456');
  const nb = notebook([cell('c1', { brain: 'own', provider: 'mo', model: 'm-1', effort: 'high' }), cell('c2', { brain: 'own', provider: 'ma', model: 'm-2', effort: 'max' })], { c1: 'ping', c2: 'again @c1' });
  store.save('n', nb);
  const events = await collect({ store, nb: store.load('n') });
  const done = events.filter((e) => e.type === 'done').map((e) => e.output);
  assert.deepEqual(done.map((o) => o.text), ['pong', 'pong']);
  const [a, b] = mock.seen;
  assert.equal(a.url, '/chat/completions');
  assert.equal(a.headers.authorization, 'Bearer sk-secret-openai-123');
  assert.equal(a.body.reasoning_effort, 'high');
  assert.equal(b.url, '/v1/messages');
  assert.equal(b.headers['x-api-key'], 'sk-secret-anthropic-456');
  assert.deepEqual(b.body.output_config, { effort: 'max' });
  assert.equal(b.body.system[0].cache_control.type, 'ephemeral');
  assert.deepEqual(done[1].usage, { in: 48, out: 7, cached: 8 });
  assert.equal(done[1].cost, (48 * 10 + 7 * 20) / 1e6);
  assert.ok(!JSON.stringify(done).includes('sk-secret'));
});

test('unchanged steps are reused for free; a forced run calls again', async (t) => {
  const mock = await startMock(() => 'same');
  t.after(mock.close);
  const store = freshStore();
  store.saveSettings({ providers: [{ id: 'mo', name: 'Mock', base: mock.url, proto: 'openai' }], main: { provider: 'mo', model: 'm' } });
  store.save('n', notebook([cell('c1')], { c1: 'ping' }));
  await collect({ store, nb: store.load('n') });
  const second = await collect({ store, nb: store.load('n') });
  assert.equal(mock.seen.length, 1);
  assert.equal(second.find((e) => e.type === 'done').output.cached, true);
  await collect({ store, nb: store.load('n'), targets: ['c1'], force: true });
  assert.equal(mock.seen.length, 2);
});

test('refused options are dropped, bad answers are retried with the reason', async (t) => {
  const mock = await startMock((body, url, n) => (n === 1 ? { status: 400, message: 'reasoning_effort is not supported' } : n === 2 ? 'not json' : '{"ok":true}'));
  t.after(mock.close);
  const store = freshStore();
  store.saveSettings({ providers: [{ id: 'mo', name: 'Mock', base: mock.url, proto: 'openai' }], main: { provider: 'mo', model: 'm' } });
  store.save('n', notebook([cell('c1', { effort: 'low', rules: { json: true }, retries: 1 })], { c1: 'json please' }));
  const events = await collect({ store, nb: store.load('n') });
  const out = events.find((e) => e.type === 'done').output;
  assert.equal(out.text, '{"ok":true}');
  assert.equal(out.passed, true);
  assert.match(mock.seen.at(-1).body.messages.at(-1).content, /not valid JSON/);
});

test('check, rewrite, team and budget', async (t) => {
  const mock = await startMock((body) => {
    const ask = body.messages.at(-1).content;
    if (/Reply with JSON only/.test(ask)) return '{"pass": false, "problems": ["too long"]}';
    if (/Return a JSON array/.test(ask)) return '["left", "right"]';
    if (/Combine their work/.test(ask)) return 'merged';
    return 'draft';
  });
  t.after(mock.close);
  const store = freshStore();
  store.saveSettings({ providers: [{ id: 'mo', name: 'Mock', base: mock.url, proto: 'openai' }], main: { provider: 'mo', model: 'm' }, saver: { provider: 'mo', model: 'm' }, prices: { m: [1000, 1000] } });
  store.save('n', notebook([cell('c1', { team: 2 }), cell('c2', { type: 'check', target: 'c1' }), cell('c3', { replaces: 'c1' })], { c1: 'write', c2: 'short', c3: 'shorten @c1 using @c2' }));
  let events = await collect({ store, nb: store.load('n') });
  assert.equal(mock.seen.length, 6); // plan + 2 helpers + merge, check, rewrite
  assert.equal(store.load('n').outputs.c2.passed, false);
  assert.equal(store.load('n').outputs.c1.text, 'draft');
  assert.equal(store.load('n').outputs.c1.history[0], 'merged');
  events = await collect({ store, nb: store.load('n') });
  assert.equal(mock.seen.length, 6, 'second run is free');
  assert.equal(store.load('n').outputs.c1.text, 'draft', 'rewrite still applied');

  const nb = store.load('n');
  nb.budget = 0.001;
  events = await collect({ store, nb, force: true });
  assert.ok(events.some((e) => e.type === 'skipped' && /budget/.test(e.error)));
});

test('a failed step stops the steps that need it, and only those', async () => {
  const store = freshStore();
  store.save('n', notebook([cell('c1', { brain: 'own', provider: 'openai', model: 'x' }), cell('c2'), cell('c3')], { c1: 'a', c2: 'b @c1', c3: 'c' }));
  const events = await collect({ store, nb: store.load('n') });
  assert.match(events.find((e) => e.type === 'error').error, /No key for OpenAI/);
  assert.equal(events.find((e) => e.type === 'skipped').cell, 'c2');
  assert.equal(events.find((e) => e.type === 'done').cell, 'c3');
});

test('files on disk stay inside the notebook folder', () => {
  const store = freshStore();
  assert.throws(() => store.load('../../etc'), /Bad notebook name/);
  assert.throws(() => store.save('n', notebook([cell('c1', { md: '../x' })], {})), /cell id/);
  assert.throws(() => store.save('n', notebook([cell('c1', { model: 'a; rm -rf /' })], {})), /model/);
  store.save('n', notebook([cell('c1')], { c1: 'hello' }));
  assert.equal(readFileSync(join(store.books, 'n', 'cells', 'c1.md'), 'utf8'), 'hello');
  assert.equal(readFileSync(join(store.books, 'n', 'AI.md'), 'utf8'), 'Shared rule: be brief.');
});

test('any command-line tool can be a helper, and gets the prompt on stdin', async () => {
  const store = freshStore();
  const script = join(store.books, 'echo.cjs');
  writeFileSync(script, "let s=''; process.stdin.on('data',(d)=>{s+=d}).on('end',()=>console.log('got', s.includes('ping'), s.includes('Shared rule'), process.argv[2]))");
  store.saveSettings({ harnesses: [{ id: 'echo', name: 'Echo', command: process.execPath, args: [script, '{model}'] }] });
  store.save('n', notebook([cell('c1', { harness: 'echo', brain: 'own', provider: '', model: 'm-9' })], { c1: 'ping' }));
  const events = await collect({ store, nb: store.load('n') });
  assert.equal(events.find((e) => e.type === 'done')?.output.text, 'got true true m-9', JSON.stringify(events));
});

test('Windows npm shims are started directly, without a shell', () => {
  const root = mkdtempSync(join(tmpdir(), 'nb-shim-'));
  const shim = join(root, 'codex.cmd');
  writeFileSync(shim, '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n');
  assert.deepEqual(resolveCommand(shim, ['a & b'], true), { file: process.execPath, args: [join(root, 'node_modules', '@openai', 'codex', 'bin', 'codex.js'), 'a & b'] });
  writeFileSync(shim, '@echo custom\r\n');
  assert.throws(() => resolveCommand(shim, ['a & b'], true), /safely/);
});
