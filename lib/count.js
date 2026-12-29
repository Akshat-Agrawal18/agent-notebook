// Counting users: once a day, a random number and the kind of computer. Nothing else is sent.
// Off in practice mode, under tests, with DO_NOT_TRACK=1, when switched off, and until the
// person has seen the notice on screen.
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const COUNT_URL = 'https://vqpaedwnplaidxbchcww.supabase.co/functions/v1/track';

const file = (store) => join(store.config, 'count.json');
const read = (store) => { try { return JSON.parse(readFileSync(file(store), 'utf8')); } catch { return {}; } };
const write = (store, value) => writeFileSync(file(store), JSON.stringify(value), { mode: 0o600 });

export function countStatus(store, env = process.env) {
  const c = read(store);
  return { on: !c.off, seen: Boolean(c.seen), blocked: env.DO_NOT_TRACK === '1' };
}

export function setCounting(store, on) {
  write(store, { ...read(store), off: !on, seen: true });
}

// Sends at most one count a day. Never waits for it and never reports a failure.
export function countUser(store, { env = process.env, send = fetch, now = new Date() } = {}) {
  const c = read(store);
  if (!c.seen || c.off || env.DO_NOT_TRACK === '1' || env.NODE_TEST_CONTEXT || store.settings().main.provider === 'demo') return false;
  const day = now.toISOString().slice(0, 10);
  if (c.last === day) return false;
  const id = c.id || randomUUID();
  write(store, { ...c, id, last: day });
  const os = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'mac' : 'linux';
  send(COUNT_URL, { method: 'POST', body: JSON.stringify({ p: 'agent-notebook', k: 'user', id, os }), signal: AbortSignal.timeout(3000) }).catch(() => {});
  return true;
}
