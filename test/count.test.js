import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { countStatus, countUser, setCounting } from '../lib/count.js';

test('a user is counted once a day, with nothing but a random number and the computer kind', () => {
  let provider = 'demo';
  const store = { config: mkdtempSync(join(tmpdir(), 'count-')), settings: () => ({ main: { provider } }) };
  const sent = [];
  const send = async (url, init) => { sent.push(JSON.parse(init.body)); };
  const at = (day, env = {}) => ({ env, send, now: new Date(`${day}T12:00:00Z`) });

  setCounting(store, true);
  assert.equal(countUser(store, at('2027-01-01')), false, 'not in practice mode');
  provider = 'openai';
  assert.equal(countUser(store, at('2027-01-01')), true);
  assert.equal(countUser(store, at('2027-01-01')), false, 'only once a day');
  assert.equal(countUser(store, at('2027-01-02')), true);
  assert.equal(countUser(store, at('2027-01-03', { DO_NOT_TRACK: '1' })), false);
  setCounting(store, false);
  assert.equal(countUser(store, at('2027-01-04')), false, 'the off switch');

  assert.equal(countStatus(store, {}).on, false);
  assert.equal(sent.length, 2);
  assert.deepEqual(Object.keys(sent[0]).sort(), ['id', 'k', 'os', 'p']);
  assert.equal(sent[0].id, sent[1].id);
});
