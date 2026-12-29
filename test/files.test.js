import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { run } from '../lib/engine.js';
import { kindOf, textFrom } from '../lib/files.js';
import { chat, embed } from '../lib/providers.js';
import { createStore } from '../lib/store.js';
import { createApp } from '../server.js';
import { takes } from '../web/caps.js';
import * as client from '../clients/agent-notebook.mjs';
import { startMock } from './mock.js';

const freshStore = () => {
  const root = mkdtempSync(join(tmpdir(), 'nb-files-'));
  return createStore({ AGENT_NOTEBOOK_HOME: join(root, 'books'), AGENT_NOTEBOOK_CONFIG: join(root, 'config') });
};
const cell = (id, extra = {}) => ({ id, md: id, title: id, type: 'ask', brain: 'main', harness: 'api', effort: 'default', perm: 'read', ...extra });
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhWpr9QAAAABJRU5ErkJggg==', 'base64');
const WAV = Buffer.concat([Buffer.from('RIFF\x24\0\0\0WAVEfmt ', 'latin1'), Buffer.alloc(28)]);
const attach = (store, name, id, file, data) => { store.writeFile(name, id, file, data); return { name: file, ...kindOf(file, data), size: data.length }; };

// Smallest possible zip, enough for a .docx.
function docx(text) {
  const name = Buffer.from('word/document.xml'), raw = Buffer.from(`<w:document><w:p><w:t>${text}</w:t></w:p></w:document>`), packed = deflateRawSync(raw);
  const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(8, 8); local.writeUInt32LE(packed.length, 18); local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46); central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(8, 10); central.writeUInt32LE(packed.length, 20); central.writeUInt16LE(name.length, 28);
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 10); end.writeUInt32LE(30 + name.length + packed.length, 16);
  return Buffer.concat([local, name, packed, central, name, end]);
}

test('each brain says what it takes; files are read by their bytes', () => {
  assert.deepEqual(takes({ provider: 'deepseek', model: 'deepseek-chat' }), ['text']);
  assert.deepEqual(takes({ provider: 'openai', model: 'whisper-1' }), ['audio']);
  assert.ok(takes({ provider: 'google', model: 'gemini-x' }).includes('video'));
  assert.deepEqual(takes({ provider: 'x', model: 'y', override: ['image', 'text'] }), ['text', 'image']);
  assert.equal(kindOf('lies.txt', PNG).kind, 'image');
  assert.equal(textFrom('doc', docx('Refunds take 14 days')), 'Refunds take 14 days');
});

test('files reach the model in its own format; what it cannot take stops before any paid call', async (t) => {
  const mock = await startMock(() => 'seen');
  t.after(mock.close);
  const store = freshStore();
  store.saveSettings({ providers: [{ id: 'mo', name: 'Mock', base: mock.url, proto: 'openai' }] });
  store.setKey('mo', 'sk-mock-mock-mock');
  const own = (id, model, files) => cell(id, { brain: 'own', provider: 'mo', model, files });
  store.save('n', { cells: [cell('c1')], mds: { c1: 'x' } });
  const pic = attach(store, 'n', 'c1', 'dot.png', PNG), doc = attach(store, 'n', 'c1', 'policy.docx', docx('Refunds take 14 days'));
  store.save('n', { cells: [own('c1', 'gpt-4o', [pic, doc])], mds: { c1: 'describe' } });
  const events = [];
  const go = () => { events.length = 0; return run({ store, nb: store.load('n'), force: true, emit: (e) => events.push(e) }); };
  await go();
  const sent = mock.seen.at(-1).body.messages.at(-1).content;
  assert.equal(sent[0].type, 'image_url');
  assert.match(sent[0].image_url.url, /^data:image\/png;base64,/);
  assert.match(sent.at(-1).text, /Refunds take 14 days/);

  const before = mock.seen.length;
  store.save('n', { cells: [own('c1', 'plain-text-model', [pic])], mds: { c1: 'describe' } });
  await go();
  assert.match(events.find((e) => e.type === 'error').error, /cannot see pictures/);
  assert.equal(mock.seen.length, before);
});

test('Claude and Gemini get files in their own wire formats', async (t) => {
  const mock = await startMock((body, url) => (url.includes(':batchEmbedContents') ? { json: { embeddings: body.requests.map(() => ({ values: [1, 0] })) } } : 'ok'));
  t.after(mock.close);
  const media = (type, mime, name) => ({ type, mime, name, data: 'AAAA' });
  const messages = [{ role: 'user', content: [media('pdf', 'application/pdf', 'a.pdf'), media('video', 'video/mp4', 'b.mp4'), { type: 'text', text: 'hi' }] }];
  await chat({ provider: { id: 'anthropic', proto: 'anthropic', base: mock.url }, key: 'k', model: 'claude-x', system: 's', messages: [{ role: 'user', content: [messages[0].content[0], messages[0].content[2]] }] });
  assert.equal(mock.seen.at(-1).body.messages[0].content[0].type, 'document');
  const google = { id: 'google', proto: 'openai', base: mock.url, nativeBase: mock.url };
  await chat({ provider: google, key: 'k', model: 'gemini-x', system: 's', messages });
  assert.match(mock.seen.at(-1).url, /models\/gemini-x:streamGenerateContent/);
  assert.equal(mock.seen.at(-1).body.contents[0].parts[1].inlineData.mimeType, 'video/mp4');
  const { vectors } = await embed({ provider: google, key: 'k', model: 'gemini-embedding-2', inputs: ['words', media('image', 'image/png', 'c.png')] });
  assert.equal(vectors.length, 2);
  assert.equal(mock.seen.at(-1).body.requests[1].content.parts[0].inlineData.mimeType, 'image/png');
});

test('speech models get the sound; search steps index once and hand over only the closest pieces', async (t) => {
  const mock = await startMock((body, url) => {
    if (url.includes('/embeddings')) return { json: { data: body.input.map((s, index) => ({ index, embedding: [/refund/i.test(s) ? 1 : 0, /cat/i.test(s) ? 1 : 0, 0.1] })), usage: { prompt_tokens: 5 } } };
    if (url.includes('/audio/transcriptions')) return { json: { text: 'hello from the recording' } };
    return 'ok';
  });
  t.after(mock.close);
  const store = freshStore();
  store.saveSettings({ providers: [{ id: 'mo', name: 'Mock', base: mock.url, proto: 'openai' }] });
  store.setKey('mo', 'sk-mock-mock-mock');
  const own = (id, model, extra = {}) => cell(id, { brain: 'own', provider: 'mo', model, ...extra });
  store.save('n', { cells: [cell('c1')], mds: { c1: '' } });
  const sound = attach(store, 'n', 'c1', 'memo.wav', WAV);
  const long = `${'Cats sleep a lot and nap in the sun. '.repeat(60)}\n\nRefunds are paid within 14 days of return.\n\n${'Cats purr when content. '.repeat(80)}`;
  store.save('n', {
    cells: [own('c1', 'whisper-1', { files: [sound] }), own('c2', 'embed-small', { type: 'embed' }), own('c3', 'm', { context: 'tight' })],
    mds: { c1: '', c2: long, c3: 'How long does a refund take? Look in @c2 and note @c1' },
  });
  const events = [];
  await run({ store, nb: store.load('n'), emit: (e) => events.push(e) });
  assert.deepEqual(events.filter((e) => e.type === 'error'), []);
  const nb = store.load('n');
  assert.equal(nb.outputs.c1.text, 'hello from the recording');
  assert.match(nb.outputs.c2.text, /Ready to search: \d+ pieces/);
  const asked = nb.outputs.c3.prompt;
  assert.match(asked, /<search_results step="c2">[\s\S]*Refunds are paid within 14 days/);
  assert.match(asked, /hello from the recording/);
  const embeds = () => mock.seen.filter((r) => r.url.includes('/embeddings')).length;
  const calls = embeds();
  events.length = 0;
  await run({ store, nb: store.load('n'), targets: ['c2'], emit: (e) => events.push(e) });
  assert.equal(events.find((e) => e.type === 'done').output.cached, true);
  assert.equal(embeds(), calls);
});

test('uploads stay inside the step folder, and your own code can run, search and embed', async (t) => {
  const store = freshStore();
  const { server, token } = createApp({ store });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => { server.closeAllConnections(); server.close(r); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { 'x-notebook-token': token };
  const name = store.create('code', 'blank');
  const nb = store.load(name);
  nb.cells.push(cell('c2', { type: 'embed', brain: 'own', provider: 'demo', model: 'practice' }), cell('c3'));
  Object.assign(nb.mds, { c1: 'Say hello to', c2: 'Refunds take 14 days.\n\nCats sleep.', c3: '@c1 and @c2' });
  store.save(name, nb);

  const up = (file, data) => fetch(`${base}/api/upload?nb=${name}&cell=c1&name=${encodeURIComponent(file)}`, { method: 'POST', headers, body: data });
  assert.equal((await (await up('../../keys.json', Buffer.from('{}'))).json()).name, 'keys.json');
  assert.ok(existsSync(join(store.books, name, 'files', 'c1', 'keys.json')));
  assert.equal((await (await up('keys.json', Buffer.from('[1]'))).json()).name, 'keys 2.json');
  assert.equal((await fetch(`${base}/api/file?nb=${name}&cell=c1&name=..%2F..%2Fnotebook.json`, { headers })).status, 400);
  assert.equal((await fetch(`${base}/api/file?nb=${name}&cell=c1&name=keys.json`)).status, 401);

  const config = store.config;
  const { writeFileSync } = await import('node:fs');
  writeFileSync(join(config, 'server.json'), JSON.stringify({ url: base, token }));
  process.env.AGENT_NOTEBOOK_CONFIG = config;
  t.after(() => { delete process.env.AGENT_NOTEBOOK_CONFIG; });
  assert.equal((await client.notebooks())[0].steps.length, 3);
  const photo = join(store.books, 'dot.png');
  writeFileSync(photo, PNG);
  const first = await client.run(name, { inputs: { c1: 'Ada' }, files: { c1: [photo] } });
  assert.match(first.c1, /Say hello to[\s\S]*Ada/);
  assert.match(first.c1, /dot\.png/);
  // Nothing sent from code is written into the notebook, and new words are not answered from the cache.
  assert.equal(store.load(name).mds.c1, 'Say hello to');
  assert.equal(store.load(name).cells[0].files, undefined);
  assert.ok(!readdirSync(join(store.books, name, 'files', 'c1')).includes('dot.png'));
  const second = await client.run(name, { cell: 'c3', inputs: { c1: 'Grace' } });
  assert.match(store.load(name).outputs.c1.prompt, /Grace/);
  assert.ok(second.c3);
  assert.match((await client.search(name, 'c2', 'refund days', 1))[0].text, /Refunds/);
  assert.equal((await client.embed(['a b c', 'd']))[0].length, 512);
  await assert.rejects(client.run(name, { inputs: { c9: 'x' } }), /No step called c9/);
});
