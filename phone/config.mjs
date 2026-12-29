// The only file that differs between OpenPolsia and Agent Notebook.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// The running notebook writes down its address and secret; the secret stays on this computer.
function upstream() {
  try {
    const folder = process.env.AGENT_NOTEBOOK_CONFIG || join(homedir(), '.agent-notebook');
    const { url, token } = JSON.parse(readFileSync(join(folder, 'server.json'), 'utf8'));
    return { port: Number(new URL(url).port), headers: { 'x-notebook-token': token } };
  } catch {
    return null; // not running
  }
}

export default {
  id: 'agentnotebook',
  name: 'Agent Notebook',
  scheme: 'agentnotebook-phone', // matches the Android app
  androidPackage: 'app.agentnotebook.phone',
  colors: { paper: '#edf0f8', ink: '#171a2c', accent: '#2b55e6' },
  controlPort: 4410, // the laptop page, this computer only
  localPort: 4411, // what Tailscale forwards to
  tailnetPort: 8444, // what the phone connects to
  home: join('.agent-notebook-phone'), // under your user folder: paired phones
  upstream,
  // How to start the app when it isn't running.
  start: { args: ['server.js'], cwd: root, env: { NO_OPEN: '1' } },
  refuse: () => null,
};
