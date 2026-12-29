// The phone link in front of the real notebook server, with a stand-in for Tailscale.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server.js';
import { createStore } from '../lib/store.js';
import app from '../phone/config.mjs';
import { startLink } from '../phone/link.mjs';

const NAME = 'laptop.tail1234.ts.net';
const temp = () => mkdtempSync(join(tmpdir(), 'nbphone-'));

const tailscale = {
  run: async (args) => (args[0] === 'status' ? JSON.stringify({ BackendState: 'Running', Self: { DNSName: `${NAME}.` } }) : '{}'),
  watch: async () => ({ done: Promise.resolve(0), stop() {} }),
  runNow() {},
};

function call(port, path, { method = 'GET', headers, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method, headers, agent: false }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('phone: a paired phone uses the notebook without ever holding its secret', async (t) => {
  const config = temp();
  const env = { AGENT_NOTEBOOK_HOME: temp(), AGENT_NOTEBOOK_CONFIG: config };
  const { server } = createApp({ store: createStore(env), token: 'laptop-secret' });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  writeFileSync(join(config, 'server.json'), JSON.stringify({ url: `http://127.0.0.1:${server.address().port}`, token: 'laptop-secret' }));
  const before = process.env.AGENT_NOTEBOOK_CONFIG;
  process.env.AGENT_NOTEBOOK_CONFIG = config;
  const link = await startLink({ app: { ...app, localPort: 0, controlPort: 0 }, home: temp(), cli: tailscale, log: () => {}, everyMs: 60_000 });
  await link.first;
  t.after(() => {
    link.close();
    server.closeAllConnections();
    server.close();
    if (before === undefined) delete process.env.AGENT_NOTEBOOK_CONFIG;
    else process.env.AGENT_NOTEBOOK_CONFIG = before;
  });

  assert.equal(await link.running(), true);
  const host = `${NAME}:8444`;
  const origin = `https://${host}`;
  assert.equal((await call(link.localPort, '/api/state', { headers: { host } })).status, 401);

  const { pair } = JSON.parse((await call(link.controlPort, '/state', { headers: { 'x-link-key': link.key } })).text);
  const claim = await call(link.localPort, '/_phone/claim', { method: 'POST', headers: { host }, body: JSON.stringify({ code: pair.code }) });
  const headers = { host, cookie: `agentnotebook_phone=${JSON.parse(claim.text).token}` };

  const page = await call(link.localPort, '/', { headers });
  assert.equal(page.status, 200);
  assert.ok(!page.text.includes('laptop-secret'));
  const state = await call(link.localPort, '/api/state', { headers });
  assert.equal(state.status, 200);

  const made = await call(link.localPort, '/api/nb', { method: 'POST', headers: { ...headers, origin, 'content-type': 'application/json' }, body: JSON.stringify({ title: 'From my phone' }) });
  assert.equal(made.status, 200, made.text);
  const stranger = await call(link.localPort, '/api/nb', { method: 'POST', headers: { ...headers, origin: `https://${NAME}:8443` }, body: '{}' });
  assert.equal(stranger.status, 403);
});
