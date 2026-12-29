import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server.js';
import { createStore } from '../lib/store.js';

test('api needs the token and the right host, never returns keys, streams a run', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'nb-srv-'));
  const store = createStore({ AGENT_NOTEBOOK_HOME: join(root, 'b'), AGENT_NOTEBOOK_CONFIG: join(root, 'c') });
  const { server, token } = createApp({ store });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => { server.closeAllConnections(); server.close(r); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const api = (path, body, method = body ? 'POST' : 'GET') => fetch(`${base}/api/${path}`, { method, headers: { 'x-notebook-token': token, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });

  assert.equal((await fetch(`${base}/api/state`)).status, 401);
  assert.equal((await fetch(`${base}/`)).status, 200);
  // Every file the page loads is served, compressed, and not sent again until it changes.
  const raw = (path, headers) => new Promise((r) => request(`${base}${path}`, { headers }, (res) => { res.resume(); r(res); }).end());
  for (const file of ['/app.js', '/caps.js', '/icons.js', '/media.js', '/style.css']) {
    const first = await raw(file, { 'accept-encoding': 'gzip' });
    assert.equal(first.headers['content-encoding'], 'gzip', file);
    assert.equal((await raw(file, { 'if-none-match': first.headers.etag })).statusCode, 304, file);
  }
  const badHost = await new Promise((r) => request(`${base}/api/state`, { headers: { host: 'evil.example', 'x-notebook-token': token } }, (res) => r(res.statusCode)).end());
  assert.equal(badHost, 403);
  assert.equal((await fetch(`${base}/..%2fserver.js`)).status, 404);

  const state = await (await api('keys', { provider: 'openai', key: 'sk-very-secret-value' })).json();
  assert.equal(state.providers.find((p) => p.id === 'openai').hasKey, true);
  assert.ok(!JSON.stringify(state).includes('sk-very-secret-value'));

  const { name } = await (await api('nb', { title: 'Demo', template: 'story' })).json();
  const lines = (await (await api('run', { nb: name })).text()).trim().split('\n').map(JSON.parse);
  assert.equal(lines.filter((e) => e.type === 'done').length, 3);
  assert.equal(lines.at(-1).type, 'end');
  // Installing streams the package manager's output; a stand-in "npm" keeps the test offline.
  if (process.platform !== 'win32') {
    const bin = join(root, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'npm'), '#!/bin/sh\necho "fake npm $*"\n', { mode: 0o755 });
    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path}`;
    t.after(() => { process.env.PATH = path; });
    const log = await (await api('install', { ids: ['claude', 'codex'] })).text();
    assert.match(log, /fake npm install -g @anthropic-ai\/claude-code/);
    assert.match(log, /fake npm install -g @openai\/codex/);
  }
  assert.equal((await api('install', { ids: ['goose'] })).status, 400);
  assert.equal((await api('install', { ids: ['x; rm -rf /'] })).status, 400);
  assert.equal((await api('settings', { connectors: [{ name: 'bad name"' }] })).status, 400);
});

test('closing the run stops the helper process it started', { skip: process.platform === 'win32' }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'nb-stop-'));
  const store = createStore({ AGENT_NOTEBOOK_HOME: join(root, 'b'), AGENT_NOTEBOOK_CONFIG: join(root, 'c') });
  const pidFile = join(root, 'pid'), script = join(root, 'slow.cjs');
  writeFileSync(script, `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`);
  store.saveSettings({ harnesses: [{ id: 'slow', name: 'Slow', command: process.execPath, args: [script] }] });
  const { server, token } = createApp({ store });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => { server.closeAllConnections(); server.close(r); }));
  const name = store.create('s', 'blank');
  const nb = store.load(name);
  nb.cells[0].harness = 'slow';
  nb.mds.c1 = 'wait';
  store.save(name, nb);
  const ctl = new AbortController();
  const res = await fetch(`http://127.0.0.1:${server.address().port}/api/run`, { method: 'POST', signal: ctl.signal, headers: { 'x-notebook-token': token, 'content-type': 'application/json' }, body: JSON.stringify({ nb: name }) });
  const until = async (check) => { for (let i = 0; i < 100; i++) { if (check()) return true; await new Promise((r) => setTimeout(r, 50)); } return false; };
  assert.ok(await until(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8')));
  const pid = Number(readFileSync(pidFile, 'utf8'));
  ctl.abort();
  await res.body.cancel().catch(() => {});
  assert.ok(await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } }), 'helper still running');
});
