#!/usr/bin/env node
// Local web app. Listens on this computer only; every API call needs the start-up token.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
import { countStatus, countUser, setCounting } from './lib/count.js';
import { draft, remember, run, search } from './lib/engine.js';
import { kindOf, MAX_BYTES, safeName } from './lib/files.js';
import { allHarnesses, installPlan, ORI_WRAPS, resolveCommand, which } from './lib/harnesses.js';
import { allProviders, embed, listModels, PRICES, wordVector } from './lib/providers.js';
import { BadInput, createStore } from './lib/store.js';
import { TEMPLATES } from './lib/templates.js';

const STATIC = { '/': ['index.html', 'text/html'], '/app.js': ['app.js', 'text/javascript'], '/caps.js': ['caps.js', 'text/javascript'], '/media.js': ['media.js', 'text/javascript'], '/icons.js': ['icons.js', 'text/javascript'], '/style.css': ['style.css', 'text/css'] };
const CSP = "default-src 'self'; img-src 'self' data: blob:; media-src data: blob:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'";
const SAFE = { 'content-security-policy': CSP, 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' };

// The page's own files are read and compressed once, then re-sent only when they change.
const assets = new Map();
function asset(path) {
  if (!assets.has(path)) {
    const [file, type] = STATIC[path];
    const body = readFileSync(new URL(`./web/${file}`, import.meta.url));
    assets.set(path, { type, body, gz: gzipSync(body, { level: 9 }), etag: `"${createHash('sha1').update(body).digest('base64url')}"` });
  }
  return assets.get(path);
}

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
    count: countStatus(store),
    notebooks: store.list(), settings, prices: { ...PRICES, ...settings.prices }, folder: store.books,
  };
}

async function readRaw(req, limit) {
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw new BadInput(`Too large. The limit is ${Math.round(limit / 1e6)} MB.`);
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

async function readBody(req, limit = 5e6) {
  const raw = await readRaw(req, limit);
  try { return raw.length ? JSON.parse(raw) : {}; } catch { throw new BadInput('Bad request.'); }
}

// Save one upload under a free name in its step's folder.
function addFile(store, nbName, cellId, wanted, data) {
  if (!data.length) throw new BadInput('That file is empty.');
  if (data.length > MAX_BYTES) throw new BadInput(`Too large. The limit is ${MAX_BYTES / 1e6} MB per file.`);
  const clean = safeName(wanted);
  const [, stem, ext] = /^(.*?)(\.[^.]*)?$/.exec(clean);
  for (let i = 1; ; i++) {
    const name = i === 1 ? clean : safeName(`${stem} ${i}${ext || ''}`);
    let held = null;
    try { held = store.readFile(nbName, cellId, name); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    if (held && !held.equals(data)) continue;
    store.writeFile(nbName, cellId, name, data);
    return { name, ...kindOf(name, data), size: data.length };
  }
}

// ---- the same notebooks, from your own code -------------------------------------------------
async function codeApi(store, route, body) {
  if (route === 'GET notebooks') {
    return { notebooks: store.list().map(({ name, title }) => ({ name, title, steps: store.load(name).cells.map((c) => ({ id: c.id, title: c.title || '', type: c.type })) })) };
  }
  if (route === 'POST run') {
    const nb = store.load(body.notebook);
    const added = [];
    try {
      // Files sent from code are used for this run only.
      for (const [id, files] of Object.entries(body.files || {})) {
        const cell = nb.cells.find((c) => c.id === id);
        if (!cell) throw new BadInput(`No step called ${id}.`);
        for (const f of files) {
          const meta = addFile(store, nb.name, id, f.name, Buffer.from(String(f.data || ''), 'base64'));
          if (!(cell.files || []).some((x) => x.name === meta.name)) { cell.files = [...(cell.files || []), meta]; added.push([id, meta.name]); }
        }
      }
      const outputs = {}, errors = {};
      let cost = 0, fatal = null;
      await run({
        store, nb, targets: body.cell ? [body.cell] : null, force: Boolean(body.fresh), inputs: body.inputs || {}, changed: Object.keys(body.files || {}),
        emit: (e) => {
          if (e.type === 'done') { outputs[e.cell] = e.output; if (!e.output.cached) cost += e.output.cost || 0; }
          if (e.type === 'error' || e.type === 'skipped') errors[e.cell] = e.error;
          if (e.type === 'fatal') fatal = e.error;
        },
      });
      if (fatal) throw new BadInput(fatal);
      return { outputs, errors, cost };
    } finally {
      for (const [id, name] of added) store.removeFile(nb.name, id, name);
    }
  }
  if (route === 'POST search') {
    const nb = store.load(body.notebook);
    const { results } = await search({ store, nb, cellId: String(body.cell), query: String(body.query || ''), k: Math.max(1, Number(body.k) || 5) });
    return { results: results.map(({ source, text, score }) => ({ source, text, score })) };
  }
  if (route === 'POST embed') {
    const texts = [body.texts ?? body.text ?? []].flat().map(String);
    if (!texts.length) throw new BadInput('Send "texts".');
    // Free word search unless a provider is named, so code never spends by accident.
    const id = String(body.provider || 'demo');
    const p = allProviders(store.settings()).find((x) => x.id === id);
    if (!p) throw new BadInput('No such provider.');
    if (p.proto === 'demo') return { provider: id, model: 'words', vectors: texts.map(wordVector) };
    if (!body.model) throw new BadInput('Send "model" too.');
    const { vectors, tokens } = await embed({ provider: p, key: store.key(p), model: String(body.model), inputs: texts });
    return { provider: id, model: String(body.model), vectors, tokens };
  }
  return null;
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
      res.writeHead(status, { 'content-type': `${type}; charset=utf-8`, ...SAFE, 'cache-control': 'no-store' });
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
        const a = asset(url.pathname);
        const head = { 'content-type': `${a.type}; charset=utf-8`, ...SAFE, 'cache-control': 'no-cache', etag: a.etag, vary: 'accept-encoding' };
        if (req.headers['if-none-match'] === a.etag) { res.writeHead(304, head); return res.end(); }
        const zip = /\bgzip\b/.test(req.headers['accept-encoding'] || '');
        res.writeHead(200, zip ? { ...head, 'content-encoding': 'gzip' } : head);
        return res.end(zip ? a.gz : a.body);
      }
      if (!url.pathname.startsWith('/api/')) return send(404, { error: 'Not found.' });
      const given = Buffer.from(String(req.headers['x-notebook-token'] || ''));
      if (given.length !== Buffer.byteLength(token) || !timingSafeEqual(given, Buffer.from(token))) return send(401, { error: 'Open the app with the link printed when it started.' });

      const [, , what, name] = url.pathname.split('/');
      const route = `${req.method} ${what}`;
      const at = () => ['nb', 'cell', 'name'].map((k) => url.searchParams.get(k) || '');
      if (route === 'POST upload') {
        const [nb, cell, file] = at();
        store.load(nb);
        return send(200, addFile(store, nb, cell, file, await readRaw(req, MAX_BYTES)));
      }
      if (route === 'GET file') {
        try { return send(200, store.readFile(...at()), 'application/octet-stream'); }
        catch (e) { if (e.code === 'ENOENT') return send(404, { error: 'That file is gone.' }); throw e; }
      }
      if (route === 'DELETE file') { store.removeFile(...at()); return send(200, { ok: true }); }

      const body = req.method === 'GET' ? {} : await readBody(req, what === 'v1' && name === 'run' ? MAX_BYTES * 1.5 : 5e6);
      if (what === 'v1') {
        const answer = await codeApi(store, `${req.method} ${name}`, body);
        return answer ? send(200, answer) : send(404, { error: 'Not found.' });
      }
      if (route === 'GET state') return send(200, state(store));
      if (route === 'GET nb') return send(200, store.load(name));
      if (route === 'POST nb') return send(200, { name: store.create(body.title, body.template) });
      if (route === 'PUT nb') { store.save(name, body); return send(200, { ok: true }); }
      if (route === 'POST keys') { store.setKey(body.provider, body.key); return send(200, state(store)); }
      if (route === 'POST settings') { store.saveSettings(body); countUser(store); return send(200, state(store)); }
      if (route === 'POST count') { setCounting(store, body.on === true); countUser(store); return send(200, state(store)); }
      if (route === 'GET models') {
        const p = allProviders(store.settings()).find((x) => x.id === url.searchParams.get('provider'));
        if (!p) throw new BadInput('No such provider.');
        const { ids, modalities } = await listModels(p, store.key(p));
        // Remember what the provider says each model takes, so steps show the right inputs.
        const listed = Object.entries(modalities).map(([m, kinds]) => [`${p.id}/${m}`, kinds]);
        if (listed.length) store.saveSettings({ listed: { ...store.settings().listed, ...Object.fromEntries(listed) } });
        return send(200, { models: ids, modalities });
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
  const note = join(store.config, 'server.json'); // lets your own code find the app
  const forget = () => { try { if (JSON.parse(readFileSync(note, 'utf8')).token === token) rmSync(note, { force: true }); } catch { /* not ours */ } };
  process.on('exit', forget);
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => process.exit(0));
  server.on('listening', () => {
    countUser(store);
    rmSync(note, { force: true }); // so the new one gets owner-only rights
    writeFileSync(note, JSON.stringify({ url: `http://127.0.0.1:${server.address().port}`, token }), { mode: 0o600 });
    const url = `http://127.0.0.1:${server.address().port}/#${token}`;
    console.log(`Agent Notebook is running.\nOpen: ${url}\nNotebooks: ${store.books}\nStop: close this window or press Ctrl+C.`);
    if (!process.env.NO_OPEN) openBrowser(url);
  });
  server.listen(port, '127.0.0.1');
}
