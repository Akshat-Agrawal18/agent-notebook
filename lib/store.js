// Plain files on disk: AI.md (shared rules), cells/<name>.md (exact instructions), notebook.json, outputs/.
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { safeName } from './files.js';
import { PROVIDERS } from './providers.js';
import { TEMPLATES } from './templates.js';

export const ID = /^[a-z0-9][a-z0-9_-]{0,39}$/i;
export const MODEL = /^[\w.:/@[\]+-]{0,120}$/;

export class BadInput extends Error {}

const must = (ok, msg) => { if (!ok) throw new BadInput(msg); };

export function createStore(env = process.env) {
  const books = env.AGENT_NOTEBOOK_HOME || join(homedir(), 'AgentNotebook');
  const config = env.AGENT_NOTEBOOK_CONFIG || join(homedir(), '.agent-notebook');
  mkdirSync(books, { recursive: true });
  mkdirSync(config, { recursive: true, mode: 0o700 });

  const readJson = (file, fallback) => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch (e) { if (e.code === 'ENOENT') return fallback; throw e; } };
  const write = (file, text, mode) => { // write then rename, so a crash never leaves half a file
    try { if (readFileSync(file, 'utf8') === text) return; } catch { /* a new file */ } // autosave touches only what changed
    writeFileSync(`${file}.tmp`, text, mode ? { mode } : undefined);
    renameSync(`${file}.tmp`, file);
  };
  const dir = (name) => { must(ID.test(name), 'Bad notebook name.'); return join(books, name); };
  // Every file path goes through here, so a name can never climb out of its step's folder.
  const filePath = (name, cellId, file) => {
    must(ID.test(cellId) && typeof file === 'string' && safeName(file) === file, 'Bad file name.');
    return join(dir(name), 'files', cellId, file);
  };

  const store = {
    books,
    config,
    tmp: join(config, 'tmp'),
    keys: () => readJson(join(config, 'keys.json'), {}),
    // A key typed in the app wins; otherwise the usual environment variable.
    key: (provider) => store.keys()[provider.id] || (provider.env ? env[provider.env] : '') || '',
    setKey(id, value) {
      must(ID.test(id), 'Bad provider.');
      const keys = store.keys();
      if (value) keys[id] = String(value).trim(); else delete keys[id];
      const file = join(config, 'keys.json');
      write(file, JSON.stringify(keys, null, 2), 0o600);
      try { chmodSync(file, 0o600); } catch { /* Windows has no mode bits */ }
    },
    // Never let a key travel back to the page, a log or a saved output.
    scrub(text) {
      const secrets = [...Object.values(store.keys()), ...PROVIDERS.map((p) => p.env && env[p.env])];
      return secrets.filter((v) => v && v.length >= 8).reduce((s, v) => s.split(v).join('•••'), String(text ?? ''));
    },
    settings: () => ({ main: { provider: 'demo', model: 'practice' }, saver: { provider: 'demo', model: 'practice' }, providers: [], harnesses: [], connectors: [], plugins: [], prices: {}, ...readJson(join(config, 'settings.json'), {}) }),
    saveSettings(patch) {
      const s = { ...store.settings() };
      for (const k of ['main', 'saver', 'providers', 'harnesses', 'connectors', 'plugins', 'prices', 'welcomed', 'caps', 'listed']) if (k in patch) s[k] = patch[k];
      for (const list of ['providers', 'harnesses', 'connectors', 'plugins']) {
        must(Array.isArray(s[list]), `Bad ${list}.`);
        for (const item of s[list]) must(ID.test(item.id ?? item.name ?? ''), `Names in ${list} use letters, numbers, - and _ only.`);
      }
      write(join(config, 'settings.json'), JSON.stringify(s, null, 2), 0o600);
      return s;
    },
    list: () => readdirSync(books, { withFileTypes: true }).filter((d) => d.isDirectory() && existsSync(join(books, d.name, 'notebook.json')))
      .map((d) => ({ name: d.name, title: readJson(join(books, d.name, 'notebook.json'), {}).title || d.name })),
    load(name) {
      const root = dir(name);
      const meta = readJson(join(root, 'notebook.json'), null);
      must(meta, 'No such notebook.');
      const read = (f) => (existsSync(f) ? readFileSync(f, 'utf8') : '');
      const mds = {}, outputs = {};
      for (const c of meta.cells) {
        mds[c.md] = read(join(root, 'cells', `${c.md}.md`));
        const o = readJson(join(root, 'outputs', `${c.id}.json`), null);
        if (o) outputs[c.id] = o;
      }
      return { name, ...meta, aimd: read(join(root, 'AI.md')), mds, outputs };
    },
    save(name, nb) {
      const root = dir(name);
      must(Array.isArray(nb.cells) && nb.cells.length <= 200, 'Bad cells.');
      const seen = new Set();
      for (const c of nb.cells) {
        must(ID.test(c.id) && ID.test(c.md) && !seen.has(c.id), 'Bad or repeated cell id.');
        must(MODEL.test(c.model || ''), 'Bad model name.');
        seen.add(c.id);
        for (const f of c.files || []) {
          for (const file of [f.name, ...(f.frames || [])]) must(typeof file === 'string' && safeName(file) === file, 'Bad file name.');
        }
      }
      mkdirSync(join(root, 'cells'), { recursive: true });
      mkdirSync(join(root, 'outputs'), { recursive: true });
      write(join(root, 'AI.md'), String(nb.aimd || ''));
      for (const c of nb.cells) if (typeof nb.mds?.[c.md] === 'string') write(join(root, 'cells', `${c.md}.md`), nb.mds[c.md]);
      write(join(root, 'notebook.json'), JSON.stringify({ title: String(nb.title || name).slice(0, 120), budget: Number(nb.budget) || 0, workdir: String(nb.workdir || ''), seq: Number(nb.seq) || 0, cells: nb.cells }, null, 2));
    },
    create(title, template = 'blank') {
      const t = TEMPLATES.find((x) => x.id === template) || TEMPLATES[0];
      const base = String(title || t.name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30) || 'notebook';
      let name = base;
      for (let i = 2; existsSync(join(books, name)); i++) name = `${base}-${i}`;
      const built = t.build();
      store.save(name, { title: title || t.name, ...built });
      return name;
    },
    saveOutput(name, cellId, output) {
      must(ID.test(cellId), 'Bad cell id.');
      mkdirSync(join(dir(name), 'outputs'), { recursive: true });
      write(join(dir(name), 'outputs', `${cellId}.json`), JSON.stringify(output));
    },
    readFile: (name, cellId, file) => readFileSync(filePath(name, cellId, file)),
    writeFile(name, cellId, file, data) {
      const path = filePath(name, cellId, file);
      mkdirSync(join(path, '..'), { recursive: true });
      writeFileSync(path, data);
    },
    removeFile: (name, cellId, file) => rmSync(filePath(name, cellId, file), { force: true }),
    saveIndex(name, cellId, index) {
      must(ID.test(cellId), 'Bad cell id.');
      mkdirSync(join(dir(name), 'outputs'), { recursive: true });
      write(join(dir(name), 'outputs', `${cellId}.index.json`), JSON.stringify(index));
    },
    loadIndex: (name, cellId) => { must(ID.test(cellId), 'Bad cell id.'); return readJson(join(dir(name), 'outputs', `${cellId}.index.json`), null); },
    workdir: (nb) => nb.workdir || join(dir(nb.name), 'work'),
  };
  return store;
}
