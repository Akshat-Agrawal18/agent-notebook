// Coding-agent CLIs. Each runs headless: prompt on stdin, events on stdout.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, rmdirSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join } from 'node:path';

const WIN = process.platform === 'win32';

export function which(bin, path = process.env.PATH || '') {
  if (isAbsolute(bin)) return existsSync(bin) ? bin : null;
  const exts = WIN ? ['.exe', '.cmd', '.bat'] : [''];
  for (const dir of path.split(delimiter).concat(join(homedir(), '.local', 'bin'))) {
    for (const ext of exts) if (dir && existsSync(join(dir, bin + ext))) return join(dir, bin + ext);
  }
  return null;
}

// Windows npm installs .cmd shims. Run what the shim points to, so no shell ever parses our arguments.
export function resolveCommand(file, args, win = WIN) {
  if (!win || !/\.(cmd|bat)$/i.test(file)) return { file, args };
  const m = /"%(?:~dp0|dp0%)\\?([^"%]+\.(?:exe|c?js|mjs))"/i.exec(readFileSync(file, 'utf8'));
  if (m) {
    const target = join(dirname(file), ...m[1].split('\\'));
    return /\.exe$/i.test(target) ? { file: target, args } : { file: process.execPath, args: [target, ...args] };
  }
  if ([file, ...args].some((a) => /[&|<>^%!"\r\n]/.test(a))) throw new Error('This helper cannot be started safely on Windows. Install it with npm.');
  return { file: process.env.ComSpec || 'cmd.exe', args: ['/d', '/c', file, ...args] };
}

const anyOpenAI = (p) => p.proto === 'openai';
const only = (...ids) => (p) => ids.includes(p.id);
const toml = (v) => JSON.stringify(v); // JSON strings and string arrays are valid TOML

function mcpJson(connectors) {
  return Object.fromEntries(connectors.map((c) => [c.name, c.url ? { type: 'http', url: c.url } : { command: c.command, args: c.args || [], env: c.env || {} }]));
}

// ---- event parsers: one JSON line in, text / usage / activity out ----
function claudeEvents(ev, out) {
  if (ev.type === 'stream_event' && ev.event?.delta?.type === 'text_delta') out.text(ev.event.delta.text);
  if (ev.type === 'stream_event' && ev.event?.type === 'content_block_start' && ev.event.content_block?.type === 'text' && out.acc.text) out.text('\n\n');
  if (ev.type === 'assistant') {
    for (const c of ev.message?.content || []) {
      if (c.type === 'tool_use') out.activity(/^(Task|Agent)$/.test(c.name) ? `Started a helper agent: ${c.input?.description || ''}` : `Used ${c.name}`);
    }
  }
  if (ev.type === 'result') {
    if (ev.is_error) out.fail(ev.result || ev.subtype || 'Claude Code reported an error');
    else if (!out.acc.text && ev.result) out.text(ev.result);
    const u = ev.usage;
    if (u) out.usage({ in: (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0), out: u.output_tokens || 0, cached: u.cache_read_input_tokens || 0 });
    if (typeof ev.total_cost_usd === 'number') out.cost(ev.total_cost_usd);
  }
}

function codexEvents(ev, out) {
  const item = ev.item;
  if (ev.type === 'item.completed' && item?.type === 'agent_message') out.text((out.acc.text ? '\n\n' : '') + item.text);
  if (ev.type === 'item.started' && item?.type === 'command_execution') out.activity(`Ran ${String(item.command).slice(0, 80)}`);
  if (ev.type === 'item.started' && item?.type === 'mcp_tool_call') out.activity(`Used ${item.server}/${item.tool}`);
  if (ev.type === 'item.completed' && item?.type === 'file_change') out.activity('Changed files');
  if (ev.type === 'turn.completed' && ev.usage) out.usage({ in: ev.usage.input_tokens || 0, out: ev.usage.output_tokens || 0, cached: ev.usage.cached_input_tokens || 0 });
  if (ev.type === 'turn.failed') out.fail(ev.error?.message || 'Codex failed');
  if (ev.type === 'error') out.activity(String(ev.message).slice(0, 160));
}

function geminiEvents(ev, out) {
  if (ev.type === 'message' && ev.role === 'assistant') out.text(ev.content || '');
  if (ev.type === 'tool_use') out.activity(`Used ${ev.tool_name}`);
  if (ev.type === 'result') {
    if (ev.status === 'error') out.fail(ev.error?.message || 'Gemini CLI failed');
    const s = ev.stats;
    if (s) out.usage({ in: s.input_tokens || 0, out: s.output_tokens || 0, cached: s.cached || 0 });
  }
}

function opencodeEvents(ev, out) {
  if (ev.type === 'text') out.text((out.acc.text ? '\n\n' : '') + (ev.part?.text || ''));
  if (ev.type === 'tool_use') out.activity(ev.part?.tool === 'task' ? 'Started a helper agent' : `Used ${ev.part?.tool}`);
  if (ev.type === 'step_finish' && ev.part?.tokens) {
    const t = ev.part.tokens, u = out.acc.usage || { in: 0, out: 0, cached: 0 };
    out.usage({ in: u.in + (t.input || 0) + (t.cache?.read || 0), out: u.out + (t.output || 0) + (t.reasoning || 0), cached: u.cached + (t.cache?.read || 0) });
    if (ev.part.cost) out.cost((out.acc.cost || 0) + ev.part.cost);
  }
  if (ev.type === 'error') out.fail(ev.error?.data?.message || ev.error?.message || 'OpenCode failed');
}

// OpenCode drops attachments unless a custom model is declared able to see them.
const modelCard = (files) => {
  const kinds = [...new Set(files.map((f) => f.kind).filter((k) => k === 'image' || k === 'pdf'))];
  return kinds.length ? { attachment: true, modalities: { input: ['text', ...kinds], output: ['text'] } } : {};
};

// ---- adapters. perm: read | edit | full ----
export const HARNESSES = [
  {
    id: 'claude', name: 'Claude Code', bin: 'claude', npm: '@anthropic-ai/claude-code', connectors: true, plugins: true, parse: claudeEvents,
    supports: (p) => p.id === 'anthropic' || Boolean(p.anthropicBase),
    build({ model, provider, key, effort, perm, connectors, plugins, tmp }) {
      const args = ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
        '--permission-mode', { read: 'dontAsk', edit: 'acceptEdits', full: 'bypassPermissions' }[perm]];
      const env = {};
      if (model) args.push('--model', model);
      if (effort !== 'default') args.push('--effort', effort);
      if (connectors.length) {
        const file = join(tmp, 'mcp.json');
        writeFileSync(file, JSON.stringify({ mcpServers: mcpJson(connectors) }), { mode: 0o600 });
        args.push('--mcp-config', file, '--strict-mcp-config', '--allowedTools', connectors.map((c) => `mcp__${c.name}`).join(','));
      }
      for (const p of plugins) args.push('--plugin-dir', p);
      if (provider?.id === 'anthropic') env.ANTHROPIC_API_KEY = key;
      else if (provider) Object.assign(env, { ANTHROPIC_BASE_URL: provider.anthropicBase, ANTHROPIC_AUTH_TOKEN: key, ANTHROPIC_API_KEY: '' });
      return { args, env };
    },
  },
  {
    id: 'codex', name: 'Codex CLI', bin: 'codex', npm: '@openai/codex', connectors: true, parse: codexEvents,
    supports: (p) => anyOpenAI(p),
    attach: (files) => ({ args: files.filter((f) => f.kind === 'image').map((f) => `--image=${f.rel}`) }),
    build({ model, provider, key, effort, perm, connectors }) {
      const args = ['exec', '--json', '--skip-git-repo-check'];
      const env = {};
      args.push(...(perm === 'full' ? ['--dangerously-bypass-approvals-and-sandbox'] : ['--sandbox', perm === 'edit' ? 'workspace-write' : 'read-only']));
      if (model) args.push('--model', model);
      if (effort !== 'default') args.push('-c', `model_reasoning_effort=${toml(effort === 'max' ? 'xhigh' : effort)}`);
      for (const c of connectors) {
        const k = `mcp_servers.${c.name}`;
        if (c.url) args.push('-c', `${k}.url=${toml(c.url)}`);
        else {
          args.push('-c', `${k}.command=${toml(c.command)}`, '-c', `${k}.args=${toml(c.args || [])}`);
          for (const [n, v] of Object.entries(c.env || {})) args.push('-c', `${k}.env.${n}=${toml(v)}`);
        }
      }
      if (provider?.id === 'openai') Object.assign(env, { CODEX_API_KEY: key, OPENAI_API_KEY: key });
      else if (provider?.id === 'ollama' || provider?.id === 'lmstudio') args.push('--oss', '--local-provider', provider.id);
      else if (provider) {
        // Codex speaks the Responses API only; the provider has to offer it.
        args.push('-c', 'model_provider="nb"', '-c', 'model_providers.nb.name="nb"', '-c', `model_providers.nb.base_url=${toml(provider.base)}`,
          '-c', 'model_providers.nb.env_key="NB_API_KEY"', '-c', 'model_providers.nb.wire_api="responses"');
        env.NB_API_KEY = key || 'none';
      }
      args.push('-');
      return { args, env };
    },
  },
  {
    id: 'gemini', name: 'Gemini CLI', bin: 'gemini', npm: '@google/gemini-cli', connectors: true, parse: geminiEvents,
    supports: only('google'),
    build({ model, provider, key, perm, connectors, tmp }) {
      const args = ['--output-format', 'stream-json', '--skip-trust', '--approval-mode', { read: 'default', edit: 'auto_edit', full: 'yolo' }[perm]];
      const env = {};
      if (model) args.push('--model', model);
      if (provider) Object.assign(env, { GEMINI_API_KEY: key, GEMINI_DEFAULT_AUTH_TYPE: 'gemini-api-key' });
      if (connectors.length) {
        // A private Gemini home holds the connector list, so the user's own settings stay untouched.
        if (!provider) throw new Error('Gemini CLI connectors need a Google key for this step.');
        mkdirSync(join(tmp, '.gemini'));
        writeFileSync(join(tmp, '.gemini', 'settings.json'), JSON.stringify({ security: { auth: { selectedType: 'gemini-api-key' } }, mcpServers: Object.fromEntries(connectors.map((c) => [c.name, c.url ? { httpUrl: c.url, trust: true } : { command: c.command, args: c.args || [], env: c.env || {}, trust: true }])) }), { mode: 0o600 });
        env.GEMINI_CLI_HOME = tmp;
      }
      return { args, env };
    },
  },
  {
    id: 'opencode', name: 'OpenCode', bin: 'opencode', npm: 'opencode-ai', connectors: true, parse: opencodeEvents, needsModelWithProvider: true,
    supports: (p) => p.proto !== 'demo',
    attach: (files) => ({ args: files.filter((f) => f.kind === 'image' || f.kind === 'pdf').flatMap((f) => ['--file', f.rel]) }),
    build({ model, provider, key, effort, perm, connectors, files, tmp }) {
      const args = ['run', '--format', 'json'];
      const config = { $schema: 'https://opencode.ai/config.json', permission: { edit: perm === 'read' ? 'deny' : 'allow', bash: perm === 'full' ? 'allow' : 'deny' } };
      const env = {};
      if (provider) {
        const native = provider.id === 'anthropic';
        const id = native ? 'anthropic' : 'nb';
        config.provider = { [id]: native ? { options: { apiKey: '{env:NB_API_KEY}' } }
          : { npm: '@ai-sdk/openai-compatible', name: provider.name, options: { baseURL: provider.base, apiKey: '{env:NB_API_KEY}' }, models: { [model]: modelCard(files) } } };
        env.NB_API_KEY = key || 'none';
        args.push('--model', `${id}/${model}`);
      } else if (model) args.push('--model', model);
      if (effort !== 'default' && provider?.id === 'anthropic') args.push('--variant', effort);
      if (connectors.length) {
        config.mcp = Object.fromEntries(connectors.map((c) => [c.name, c.url ? { type: 'remote', url: c.url, enabled: true }
          : { type: 'local', command: [c.command, ...(c.args || [])], environment: c.env || {}, enabled: true }]));
      }
      const file = join(tmp, 'opencode.json');
      writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
      env.OPENCODE_CONFIG = file;
      return { args, env };
    },
  },
  {
    id: 'qwen', name: 'Qwen Code', bin: 'qwen', npm: '@qwen-code/qwen-code', parse: claudeEvents, needsModelWithProvider: true,
    supports: anyOpenAI,
    build({ model, provider, key, perm }) {
      const args = ['--output-format', 'stream-json', '--include-partial-messages', '--approval-mode', { read: 'default', edit: 'auto-edit', full: 'yolo' }[perm]];
      const env = {};
      if (model) args.push('--model', model);
      if (provider) { args.push('--auth-type', 'openai'); Object.assign(env, { OPENAI_API_KEY: key || 'none', OPENAI_BASE_URL: provider.base, OPENAI_MODEL: model }); }
      return { args, env };
    },
  },
  {
    id: 'pi', name: 'Pi', bin: 'pi', npm: '@earendil-works/pi-coding-agent',
    supports: only('anthropic', 'openai', 'google', 'openrouter', 'groq', 'mistral', 'xai', 'deepseek', 'cerebras'),
    build({ model, provider, key, effort, perm }) {
      const args = ['--print', '--no-session'];
      const env = {};
      if (perm === 'read') args.push('--tools', 'read,grep,find,ls');
      if (perm === 'edit') args.push('--tools', 'read,grep,find,ls,edit,write');
      if (effort !== 'default') args.push('--thinking', effort === 'max' ? 'xhigh' : effort);
      if (provider) { args.push('--provider', provider.id); env[provider.env] = key; }
      if (model) args.push('--model', model);
      return { args, env };
    },
  },
  {
    id: 'copilot', name: 'GitHub Copilot CLI', bin: 'copilot', npm: '@github/copilot', supports: () => false,
    build({ model, effort, perm }) {
      const args = ['--silent']; // prompt arrives on stdin
      if (model) args.push('--model', model);
      if (effort !== 'default') args.push('--effort', effort === 'max' ? 'xhigh' : effort);
      if (perm === 'edit') args.push('--allow-tool', 'write');
      if (perm === 'full') args.push('--allow-all');
      return { args, env: {} };
    },
  },
  {
    id: 'crush', name: 'Crush', bin: 'crush', npm: '@charmland/crush', supports: () => false, promptArg: [], // it ignores Node's stdin
    build({ model }) { return { args: ['run', '--quiet', ...(model ? ['--model', model] : [])], env: {} }; },
  },
  {
    id: 'amp', name: 'Amp', bin: 'amp', npm: '@ampcode/cli', parse: claudeEvents, supports: () => false,
    build({ perm }) { return { args: ['--execute', '--stream-json', ...(perm === 'full' ? ['--dangerously-allow-all'] : [])], env: {} }; },
  },
  {
    id: 'aider', name: 'Aider', bin: 'aider', install: { all: ['python', ['-m', 'pip', 'install', 'aider-install']], then: ['aider-install', []] },
    supports: (p) => p.proto !== 'demo', needsModelWithProvider: true, promptFlag: '--message-file',
    build({ model, provider, key, perm }) {
      const args = ['--no-auto-commits', '--no-check-update', '--no-pretty', '--no-stream', '--yes-always'];
      const env = {};
      if (perm === 'read') args.push('--dry-run');
      if (provider?.id === 'anthropic') { args.push('--model', `anthropic/${model}`); env.ANTHROPIC_API_KEY = key; }
      else if (provider) { args.push('--model', `openai/${model}`); Object.assign(env, { OPENAI_API_BASE: provider.base, OPENAI_API_KEY: key || 'none' }); }
      else if (model) args.push('--model', model);
      return { args, env };
    },
  },
  { id: 'goose', name: 'Goose', bin: 'goose', docs: 'https://github.com/block/goose', supports: () => false, build: () => ({ args: ['run', '-i', '-'], env: {} }) },
  { id: 'hermes', name: 'Hermes Agent', bin: 'hermes', docs: 'https://github.com/NousResearch/hermes-agent', supports: () => false, promptArg: ['-z'], build: () => ({ args: [], env: {} }) },
  {
    id: 'ori', name: 'Ori Code (OpenRouter)', bin: 'ori', docs: 'https://openrouter.ai/docs/guides/ori/overview',
    install: { posix: ['bash', ['-c', 'curl -fsSL https://openrouter.ai/labs/ori/install.sh | bash']], win: ['powershell', ['-NoProfile', '-Command', 'irm https://openrouter.ai/labs/ori/install.ps1 | iex']] },
    supports: () => false, promptArg: ['-p'],
    build: ({ model }) => ({ args: ['code', ...(model ? ['--model', model] : [])], env: {} }),
  },
];

// "Ori" runs these CLIs on OpenRouter with the user's Ori sign-in.
export const ORI_WRAPS = ['claude', 'codex', 'opencode', 'hermes'];

export function allHarnesses(settings = {}) {
  const custom = (settings.harnesses || []).map((h) => ({
    id: h.id, name: h.name, bin: h.command, custom: true, supports: () => false,
    build: ({ model }) => ({ args: (h.args || []).map((a) => a.replaceAll('{model}', model || '')), env: {} }),
  }));
  return [...HARNESSES, ...custom];
}

export function installPlan(h, win = WIN) {
  if (h.npm) return [['npm', ['install', '-g', h.npm]]];
  if (h.install?.all) return [[win ? 'python' : 'python3', h.install.all[1]], h.install.then];
  if (h.install) return [h.install[win ? 'win' : 'posix']];
  return null;
}

const PROMPT_NOTE = 'Read the file named PROMPT_FILE in the current folder and do exactly what it says.';

// Put a step's files where the helper can open them. Never overwrite something that is not ours.
function place(files, cwd) {
  const made = [];
  for (const f of files) {
    const path = join(cwd, f.rel);
    mkdirSync(dirname(path), { recursive: true });
    try { writeFileSync(path, f.buf, { flag: 'wx' }); made.push(path); }
    catch (e) {
      if (e.code !== 'EEXIST' || !readFileSync(path).equals(f.buf)) throw new Error(`Could not place ${f.rel} in the working folder: a different file is already there.`);
    }
  }
  return () => {
    for (const path of made) rmSync(path, { force: true });
    for (const path of made) for (const dir of [dirname(path), dirname(dirname(path))]) { try { rmdirSync(dir); } catch { /* not empty */ } }
  };
}

export function runHarness({ harness, model, provider, key, viaOri, effort = 'default', perm = 'read', connectors = [], plugins = [], files = [], prompt, cwd, tmpRoot = tmpdir(), signal, onText, onActivity, timeoutMs = 30 * 60_000 }) {
  const bin = which(harness.bin);
  if (!bin) return Promise.reject(new Error(`${harness.name} is not installed yet. Open "Coding helpers" to add it.`));
  const ori = viaOri ? which('ori') : null;
  if (viaOri && !ori) return Promise.reject(new Error('Ori is not installed yet. Open "Coding helpers" to add it.'));
  mkdirSync(cwd, { recursive: true });
  // Config files with keys or connector secrets go here. Some CLIs refuse world-writable parents like /tmp.
  mkdirSync(tmpRoot, { recursive: true, mode: 0o700 });
  const tmp = mkdtempSync(join(tmpRoot, 'nb-'));
  let built;
  try { built = harness.build({ model, provider, key, effort, perm, connectors, plugins, files, tmp, cwd }); }
  catch (e) { rmSync(tmp, { recursive: true, force: true }); throw e; }
  let unplace;
  try { unplace = place(files, cwd); }
  catch (e) { rmSync(tmp, { recursive: true, force: true }); throw e; }
  const extra = files.length && harness.attach ? harness.attach(files) : {};
  // codex ends with "-" (read stdin), so its flags go before it.
  let args = built.args.at(-1) === '-' ? [...built.args.slice(0, -1), ...(extra.args || []), '-'] : [...built.args, ...(extra.args || [])];
  let file = bin, stdin = prompt, promptFile = null;
  if (viaOri) {
    file = ori;
    args = [harness.id, ...(model ? ['--model', model] : []), ...args.filter((a, i) => a !== '--model' && args[i - 1] !== '--model')];
  }
  if (harness.promptFlag || harness.promptArg) {
    // Keep the prompt out of the command line: write it down and point at it.
    promptFile = join(harness.promptFlag ? tmp : cwd, `.prompt-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.md`);
    writeFileSync(promptFile, prompt, { mode: 0o600 });
    args = harness.promptFlag ? [...args, harness.promptFlag, promptFile] : [...args, ...harness.promptArg, PROMPT_NOTE.replace('PROMPT_FILE', promptFile.slice(cwd.length + 1))];
    stdin = '';
  }
  let cmd;
  try { cmd = resolveCommand(file, args); }
  catch (e) { unplace(); rmSync(tmp, { recursive: true, force: true }); throw e; }
  const env = { ...process.env, ...built.env };

  return new Promise((resolve, reject) => {
    const acc = { text: '', usage: null, cost: null, notes: [] };
    let failure = null, errTail = '', buf = '';
    const out = {
      acc,
      text: (t) => { acc.text += t; onText?.(t); },
      usage: (u) => { acc.usage = u; },
      cost: (c) => { acc.cost = c; },
      activity: (a) => onActivity?.(a),
      fail: (m) => { failure = m; },
    };
    const child = spawn(cmd.file, cmd.args, { cwd, env, windowsHide: true, detached: !WIN, stdio: ['pipe', 'pipe', 'pipe'] });
    // Stop only the process tree this run started.
    const stop = () => {
      if (!child.pid) return;
      if (WIN) spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
      else try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
    };
    const timer = setTimeout(() => { failure = 'Took too long and was stopped.'; stop(); }, timeoutMs);
    signal?.addEventListener('abort', stop, { once: true });
    const line = (l) => {
      if (!harness.parse) return out.text(`${l}\n`);
      if (!l.trim()) return;
      let ev;
      try { ev = JSON.parse(l); } catch { errTail = (errTail + l + '\n').slice(-2000); return; }
      harness.parse(ev, out);
    };
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) { line(buf.slice(0, i).replace(/\r$/, '')); buf = buf.slice(i + 1); }
    });
    child.stderr.on('data', (d) => { errTail = (errTail + d).slice(-2000); });
    child.stdin.on('error', () => {});
    child.stdin.end(stdin);
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      rmSync(tmp, { recursive: true, force: true });
      if (promptFile) rmSync(promptFile, { force: true });
      unplace();
    };
    child.on('error', (e) => { done(); reject(e); });
    child.on('close', (code) => {
      if (buf) line(buf);
      done();
      if (signal?.aborted) return reject(new DOMException('Stopped', 'AbortError'));
      if (!failure && code !== 0) failure = errTail.trim().split('\n').slice(-4).join(' ') || `${harness.name} stopped with code ${code}`;
      if (failure) return reject(new Error(String(failure).slice(0, 800)));
      resolve({ ...acc, text: acc.text.replace(/\x1b\[[0-9;]*m/g, '').trim() });
    });
  });
}
