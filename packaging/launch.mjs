// What the installed Agent Notebook icon runs: open the running copy, or start one.
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const app = path.resolve(import.meta.dirname, '..');
const config = process.env.AGENT_NOTEBOOK_CONFIG || path.join(homedir(), '.agent-notebook');
// The "add helpers" buttons use the npm that came with the app and keep helpers in your own folder.
// Tools you installed yourself come first on the PATH.
const helpers = path.join(config, 'helpers');
const windows = process.platform === 'win32';
const mac = process.platform === 'darwin' ? ['/usr/local/bin', '/opt/homebrew/bin'] : []; // Finder gives apps a short PATH
process.env.npm_config_prefix = helpers;
process.env.PATH = [process.env.PATH, ...mac, windows ? helpers : path.join(helpers, 'bin'), path.dirname(app)].filter(Boolean).join(path.delimiter);
process.title = 'Agent Notebook - close this window to stop';

const openBrowser = (url) => {
  console.log(`\n  Agent Notebook is already running: ${url}\n`);
  if (process.env.NO_OPEN) return;
  const [cmd, args] = windows ? ['cmd', ['/c', 'start', '', url]] : [process.platform === 'darwin' ? 'open' : 'xdg-open', [url]];
  spawn(cmd, args, { stdio: 'ignore', detached: true }).on('error', () => undefined).unref();
};
const running = async () => {
  try {
    const { url, token } = JSON.parse(readFileSync(path.join(config, 'server.json'), 'utf8'));
    const page = await (await fetch(url, { signal: AbortSignal.timeout(700) })).text();
    return page.includes('<title>Agent Notebook</title>') ? `${url}/#${token}` : '';
  } catch {
    return '';
  }
};

const open = await running();
if (open) {
  openBrowser(open);
} else {
  process.argv[1] = path.join(app, 'server.js'); // server.js starts only when run directly
  await import(pathToFileURL(process.argv[1]).href);
}
