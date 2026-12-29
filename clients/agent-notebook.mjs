// Use your Agent Notebook from JavaScript (Node 20+). Start the app first.
//   import { run } from './clients/agent-notebook.mjs';
//   console.log(await run('my-first-notebook', { inputs: { c1: 'a fox who paints' } }));
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';

async function call(path, body) {
  const home = process.env.AGENT_NOTEBOOK_CONFIG || join(homedir(), '.agent-notebook');
  const app = await readFile(join(home, 'server.json'), 'utf8').then(JSON.parse).catch(() => { throw new Error('Start Agent Notebook first.'); });
  const res = await fetch(`${app.url}/api/v1/${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { 'x-notebook-token': app.token, 'content-type': 'application/json' },
    body: body && JSON.stringify(body),
  }).catch(() => { throw new Error('Start Agent Notebook first.'); });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error);
  return data;
}

export const notebooks = async () => (await call('notebooks')).notebooks;

/** Run a notebook (or one step). Returns { step: answer }; full: true returns pictures, sound and cost too. */
export async function run(notebook, { cell, inputs = {}, files = {}, fresh = false, full = false } = {}) {
  const sent = {};
  for (const [step, paths] of Object.entries(files)) {
    sent[step] = await Promise.all(paths.map(async (p) => ({ name: basename(p), data: (await readFile(p)).toString('base64') })));
  }
  const result = await call('run', { notebook, cell, inputs, files: sent, fresh });
  if (full) return result;
  const failed = Object.entries(result.errors);
  if (failed.length) throw new Error(failed.map(([step, why]) => `${step}: ${why}`).join('; '));
  return Object.fromEntries(Object.entries(result.outputs).map(([step, out]) => [step, out.text || '']));
}

export const search = async (notebook, cell, query, k = 5) => (await call('search', { notebook, cell, query, k })).results;

export const embed = async (texts, { provider, model } = {}) => (await call('embed', { texts, provider, model })).vectors;
