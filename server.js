#!/usr/bin/env node
// Local web app. Listens on this computer only; every API call needs the start-up token.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { draft, remember, run } from './lib/engine.js';
import { allHarnesses, installPlan, ORI_WRAPS, resolveCommand, which } from './lib/harnesses.js';
import { allProviders, listModels, PRICES } from './lib/providers.js';
import { BadInput, createStore } from './lib/store.js';
import { TEMPLATES } from './lib/templates.js';

const STATIC = { '/': ['index.html', 'text/html'], '/app.js': ['app.js', 'text/javascript'], '/style.css': ['style.css', 'text/css'] };
const CSP = "default-src 'self'; img-src 'self' data:; media-src data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'";

function state(store) {
  const settings = store.settings();
  const providers = allProviders(settings);
  return {
    providers: providers.map((p) => ({ id: p.id, name: p.name, proto: p.proto, local: Boolean(p.local), custom: Boolean(p.custom), models: p.models || [], hasKey: Boolean(store.key(p)) })),
    harnesses: allHarnesses(settings).map((h) => ({
      id: h.id, name: h.name, installed: Boolean(which(h.bin)), connectors: Boolean(h.connectors), plugins: Boolean(h.plugins), custom: Boolean(h.custom),
      docs: h.docs, command: installPlan(h)?.map(([c, a]) => [c, ...a].join(' ')).join(' && ') || null,
      providers: providers.filter((p) => p.proto !== 'demo' && h.supports(p)).map((p) => p.id), ori: ORI_WRAPS.includes(h.id),
    })),
    templates: TEMPLATES.map(({ id, name, blurb }) => ({ id, name, blurb })),
    notebooks: store.list(), settings, prices: { ...PRICES, ...settings.prices }, folder: store.books,
  };
}

async function readBody(req) {
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > 5e6) throw new BadInput('Too large.');
    chunks.push(c);
  }
  try { return chunks.length ? JSON.parse(Buffer.concat(chunks)) : {}; } catch { throw new BadInput('Bad request.'); }
}

function runCommand([command, args], emit, signal) {
  const bin = which(command);
  if (!bin) return Promise.reject(new Error(`"${command}" is not on this computer.`));
  const c = resolveCommand(bin, args);
  return new Promise((resolve, reject) => {
    const child = spawn(c.file, c.args, { windowsHide: true, signal });
    for (const s of [child.stdout, child.stderr]) s.on('data', (d) => emit({ type: 'log', text: String(d) }));
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`Install stopped with code ${code}.`))));
  });
}

export function createApp({ store = createStore(), token = randomBytes(18).toString('base64url') } = {}) {
  const server = createServer(async (req, res) => {
    const port = server.address().port;
    const send = (status, body, type = 'application/json') => {
      res.writeHead(status, { 'content-type': `${type}; charset=utf-8`, 'content-security-policy': CSP, 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'cache-control': 'no-store' });
      res.end(type === 'application/json' ? JSON.stringify(body) : body);
    };
    // Long jobs answer as one JSON event per line; closing the page stops the job.
    const stream = async (job) => {
      const ctl = new AbortController();
      res.on('close', () => ctl.abort());
      res.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
      const emit = (e) => { if (!res.writableEnded && !res.destroyed) res.write(`${JSON.stringify(e)}\n`); };
      try { await job(emit, ctl.signal); } catch (e) { emit({ type: 'fatal', error: store.scrub(e.message) }); }
      res.end();
    };
    try {
      // A web page elsewhere must not be able to reach this server, even by renaming its domain.
      if (![`127.0.0.1:${port}`, `localhost:${port}`].includes(req.headers.host)) return send(403, { error: 'Wrong host.' });
      const url = new URL(req.url, `http://127.0.0.1:${port}`);
      if (req.method === 'GET' && STATIC[url.pathname]) {
        const [file, type] = STATIC[url.pathname];
        return send(200, readFileSync(new URL(`./web/${file}`, import.meta.url)), type);
      }
      if (!url.pathname.startsWith('/api/')) return send(404, { error: 'Not found.' });
      const given = Buffer.from(String(req.headers['x-notebook-token'] || ''));
      if (given.length !== Buffer.byteLength(token) || !timingSafeEqual(given, Buffer.from(token))) return send(401, { error: 'Open the app with the link printed when it started.' });

      const body = req.method === 'GET' ? {} : await readBody(req);
      const [, , what, name] = url.pathname.split('/');
      const route = `${req.method} ${what}`;
      if (route === 'GET state') return send(200, state(store));
      if (route === 'GET nb') return send(200, store.load(name));
      if (route === 'POST nb') return send(200, { name: store.create(body.title, body.template) });
      if (route === 'PUT nb') { store.save(name, body); return send(200, { ok: true }); }
      if (route === 'POST keys') { store.setKey(body.provider, body.key); return send(200, state(store)); }
      if (route === 'POST settings') { store.saveSettings(body); return send(200, state(store)); }
      if (route === 'GET models') {
        const p = allProviders(store.settings()).find((x) => x.id === url.searchParams.get('provider'));
        if (!p) throw new BadInput('No such provider.');
        return send(200, { models: await listModels(p, store.key(p)) });
      }
      if (route === 'POST run') {
        const nb = store.load(body.nb);
        return stream((emit, signal) => run({ store, nb, targets: body.cell ? [body.cell] : null, emit, signal, force: Boolean(body.force), feedback: String(body.feedback || '') }));
      }
      if (route === 'POST draft') return send(200, { text: await draft({ store, nb: store.load(body.nb), cellId: body.cell, wish: String(body.wish || '').slice(0, 2000) }) });
      if (route === 'POST remember') return send(200, await remember({ store, nb: store.load(body.nb) }));
      if (route === 'POST install') {
        const all = allHarnesses(store.settings());
        const chosen = (body.ids || []).map((id) => all.find((h) => h.id === id && installPlan(h)));
        if (!chosen.length || chosen.includes(undefined)) throw new BadInput('Pick helpers that can be installed from here.');
        return stream(async (emit, signal) => {
          for (const h of chosen) {
            emit({ type: 'log', text: `\nInstalling ${h.name}…\n` });
            try {
              for (const step of installPlan(h)) await runCommand(step, emit, signal);
              emit({ type: 'installed', id: h.id });
            } catch (e) { emit({ type: 'log', text: `${h.name}: ${e.message}\n` }); }
          }
          emit({ type: 'end' });
        });
      }
      return send(404, { error: 'Not found.' });
    } catch (e) {
      send(e instanceof BadInput ? 400 : 500, { error: store.scrub(e.message) });
    }
  });
  return { server, token, store };
}

function openBrowser(url) {
  const [cmd, args] = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  spawn(cmd, args, { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { server, token, store } = createApp();
  let port = Number(process.env.PORT) || 4317;
  server.on('error', (e) => {
    if (e.code !== 'EADDRINUSE' || port > 4337) throw e;
    server.listen(++port, '127.0.0.1');
  });
  server.on('listening', () => {
    const url = `http://127.0.0.1:${server.address().port}/#${token}`;
    console.log(`Agent Notebook is running.\nOpen: ${url}\nNotebooks: ${store.books}\nStop: close this window or press Ctrl+C.`);
    if (!process.env.NO_OPEN) openBrowser(url);
  });
  server.listen(port, '127.0.0.1');
}
