// Plain DOM, no framework, no build step.
import { KINDS, modelJob, takes } from './caps.js';
import { prepare, wav } from './media.js';

const token = location.hash.slice(1) || sessionStorage.nbToken || '';
if (location.hash) { sessionStorage.nbToken = token; history.replaceState(null, '', '/'); }

const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const COLORS = ['#3d6bff', '#e5544a', '#0e9e93', '#8e5cf7', '#c57b00', '#d83f81'];
const color = (id) => COLORS[((parseInt(String(id).slice(1), 10) || 1) - 1) % COLORS.length];
const PLAY = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.6c0-1.2 1.3-2 2.4-1.3l9 6.4c.9.6.9 2 0 2.6l-9 6.4c-1.1.7-2.4-.1-2.4-1.3z"/></svg>';
const STOP = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2.5"/></svg>';

const S = { app: null, nb: null, live: {}, errors: {}, open: new Set(), models: {}, runs: new Map(), timeline: [], dirty: null, thumbs: {}, busy: {}, recording: null };

async function api(path, body, method = body ? 'POST' : 'GET') {
  const res = await fetch(`/api/${path}`, { method, headers: { 'x-notebook-token': token, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
  const data = await res.json().catch(() => ({ error: `Server error ${res.status}` }));
  if (!res.ok) throw new Error(data.error);
  return data;
}

async function stream(path, body, onEvent, signal) {
  const res = await fetch(`/api/${path}`, { method: 'POST', signal, headers: { 'x-notebook-token': token, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  if (!res.ok) throw new Error((await res.json()).error);
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    buf += value;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) { onEvent(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); }
  }
}

// ---- small, safe markdown: everything is escaped first ------------------------------------
const inline = (s) => s
  .replace(/`([^`]+)`/g, '<code>$1</code>')
  .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
  .replace(/(^|\s)_([^_]+)_(?=\s|$|[.,!?])/g, '$1<em>$2</em>')
  .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noreferrer noopener">$1</a>');

function markdown(src) {
  return String(src || '').split('```').map((part, i) => {
    if (i % 2) return `<pre><code>${esc(part.replace(/^[\w+-]*\n/, ''))}</code></pre>`;
    let html = '', list = '', para = [];
    const flush = () => {
      if (para.length) html += `<p>${para.join('<br>')}</p>`;
      para = [];
      if (list) html += `</${list}>`;
      list = '';
    };
    for (const line of esc(part).split('\n')) {
      const h = /^(#{1,4})\s+(.*)/.exec(line), li = /^\s*(?:[-*]|(\d+)[.)])\s+(.*)/.exec(line);
      if (h) { flush(); html += `<h3>${inline(h[2])}</h3>`; }
      else if (li) {
        const kind = li[1] ? 'ol' : 'ul';
        if (list !== kind) { flush(); html += `<${kind}>`; list = kind; }
        html += `<li>${inline(li[2])}</li>`;
      } else if (!line.trim()) flush();
      else { if (list) flush(); para.push(inline(line)); }
    }
    flush();
    return html;
  }).join('');
}

// ---- helpers -------------------------------------------------------------------------------
const cellById = (id) => S.nb.cells.find((c) => c.id === id);
const provider = (id) => S.app.providers.find((p) => p.id === id);
const harnessOf = (c) => (c.harness && c.harness !== 'api' ? S.app.harnesses.find((h) => h.id === c.harness) : null);
const brainName = (b) => (b.provider === 'demo' ? 'Practice' : b.model || provider(b.provider)?.name || 'not set');
const option = (value, label, current) => `<option value="${esc(value)}"${value === current ? ' selected' : ''}>${esc(label)}</option>`;
const seg = (field, current, pairs) => `<div class="seg" role="group">${pairs.map(([v, label]) => `<button type="button" data-act="seg" data-field="${field}" data-value="${v}" aria-pressed="${v === current}">${label}</button>`).join('')}</div>`;
const num = (n) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n || 0));
const money = (n) => (n === 0 ? '$0' : n < 0.01 ? `$${n.toFixed(4)}` : `$${n.toFixed(2)}`);

function depsOf(c) {
  const text = c.continues ? c.ask : `${S.nb.mds[c.md] || ''} ${c.ask || ''}`;
  const refs = [...String(text || '').matchAll(/(?<![\w.])@([a-z0-9][a-z0-9_-]*)/gi)].map((m) => m[1]);
  return [...new Set([...refs, c.target, c.continues, c.replaces])].filter((id) => id && id !== c.id && cellById(id));
}

// ---- what goes in ----------------------------------------------------------------------------
const EMBED_MODELS = { openai: 'text-embedding-3-small', google: 'gemini-embedding-001', openrouter: 'openai/text-embedding-3-small', mistral: 'mistral-embed', ollama: 'nomic-embed-text' };

// Mirrors the server's pickRunner, so the step shows the right inputs before it runs.
function brainOf(c) {
  const s = S.app.settings;
  const b = c.brain === 'own' ? c : s[c.brain === 'saver' ? 'saver' : 'main'];
  let { provider: p, model = '' } = b;
  const h = harnessOf(c);
  if (h && p !== 'ori' && !h.providers.includes(p)) { p = undefined; model = ''; }
  return { provider: p, model, harness: h?.id || 'api', perm: c.perm, override: s.caps?.[`${p}/${model}`], listed: s.listed?.[`${p}/${model}`] };
}
const jobOf = (c) => (c.type === 'embed' ? 'embed' : c.type === 'ask' ? modelJob(brainOf(c).model) : c.type);
const acceptsOf = (c) => (c.type === 'note' ? Object.keys(KINDS) : takes(brainOf(c))); // a note only holds things for others
const canRecord = (c) => jobOf(c) === 'transcribe' || (!['image', 'voice'].includes(jobOf(c)) && acceptsOf(c).includes('audio'));

// Which files the file window offers. Documents and PDFs can always become words.
function acceptFor(c) {
  const can = acceptsOf(c);
  if (jobOf(c) === 'transcribe') return 'audio/*,video/*';
  if (harnessOf(c) && c.perm === 'full') return '';
  return ['.txt,.md,.csv,.tsv,.json,.log,.html,.xml,.yml,.yaml,.js,.ts,.py,.java,.c,.cpp,.go,.rs,.sql,text/*,.docx,.xlsx,.pptx,.pdf',
    can.includes('image') && 'image/*', can.includes('audio') && 'audio/*', (can.includes('video') || can.includes('image')) && 'video/*'].filter(Boolean).join(',');
}

// Plain warning for a file the chosen brain cannot take; the server checks again before any paid call.
function trouble(c, f) {
  const can = acceptsOf(c);
  if (jobOf(c) === 'transcribe') return ['audio', 'video'].includes(f.kind) ? '' : 'This step only listens. It will ignore this.';
  if (['text', 'doc', 'pdf'].includes(f.kind) || can.includes(f.kind) || (harnessOf(c) && c.perm === 'full')) return '';
  if (f.kind === 'video' && can.includes('image') && f.frames?.length) return '';
  return `This brain cannot use ${KINDS[f.kind] || 'this kind of file'}. Pick another brain or remove it.`;
}

const ICON = { image: '🖼', pdf: '📄', audio: '🎵', video: '🎬', doc: '📄', text: '📄', other: '📦' };
function tray(c) {
  const job = jobOf(c);
  if (job === 'image' || job === 'voice') return '';
  const rec = S.recording?.cell === c.id;
  const chips = (c.files || []).map((f, i) => {
    const bad = trouble(c, f);
    const face = f.kind === 'image' ? `<img data-thumb="${esc(c.id)}/${esc(f.name)}" alt="">` : `<span aria-hidden="true">${ICON[f.kind] || '📦'}</span>`;
    return `<span class="file${bad ? ' warn' : ''}"${bad ? ` title="${esc(bad)}"` : ''}>${f.kind === 'audio' ? `<button class="ghost" data-act="play" data-i="${i}" aria-label="Play ${esc(f.name)}">▶</button>` : face}<span>${esc(f.name)}</span><button class="ghost" data-act="unfile" data-i="${i}" aria-label="Remove ${esc(f.name)}">✕</button></span>`;
  }).join('');
  const warnings = [...new Set((c.files || []).map((f) => trouble(c, f)).filter(Boolean))];
  const takesText = job === 'transcribe' ? 'sound' : acceptsOf(c).map((k) => KINDS[k]).join(', ');
  return `${chips ? `<div class="files">${chips}</div>` : ''}${warnings.map((w) => `<p class="warn-text">${esc(w)}</p>`).join('')}
    <div class="row">
      ${canRecord(c) ? `<button data-act="record" class="${job === 'transcribe' ? 'primary big' : ''}${rec ? ' rec' : ''}">${rec ? 'Stop recording' : 'Record'}</button>` : ''}
      <button data-act="addfile">${job === 'transcribe' ? 'Add a sound file' : 'Add file'}</button>
      <span class="label">${S.busy[c.id] ? 'Adding…' : `Takes ${takesText}. Or drop files here.`}</span>
    </div>`;
}

async function fileUrl(cellId, name) {
  const key = `${S.nb.name}/${cellId}/${name}`;
  if (!S.thumbs[key]) {
    const res = await fetch(`/api/file?nb=${S.nb.name}&cell=${cellId}&name=${encodeURIComponent(name)}`, { headers: { 'x-notebook-token': token } });
    if (!res.ok) throw new Error('That file is gone.');
    const blob = await res.blob();
    S.thumbs[key] = URL.createObjectURL(new Blob([blob], { type: /\.(mp3)$/i.test(name) ? 'audio/mpeg' : /\.wav$/i.test(name) ? 'audio/wav' : '' }));
  }
  return S.thumbs[key];
}
const thumbs = (root = document) => root.querySelectorAll('img[data-thumb]').forEach((img) => {
  const [cell, ...name] = img.dataset.thumb.split('/');
  fileUrl(cell, name.join('/')).then((url) => { img.src = url; }).catch(() => {});
});
function patchTray(id) {
  const box = $(`.cell[data-id="${id}"] .tray`), c = cellById(id);
  if (!box || !c) return;
  box.innerHTML = tray(c);
  thumbs(box);
}

async function upload(c, files) {
  const nb = S.nb;
  S.busy[c.id] = (S.busy[c.id] || 0) + 1;
  patchTray(c.id);
  try {
    for (const file of files) {
      const parts = await prepare(file);
      let entry = null;
      for (const part of parts) {
        const res = await fetch(`/api/upload?nb=${nb.name}&cell=${c.id}&name=${encodeURIComponent(part.name)}`, { method: 'POST', headers: { 'x-notebook-token': token }, body: part.blob });
        const meta = await res.json();
        if (!res.ok) throw new Error(meta.error);
        if (!part.still) entry = meta;
        else (entry.frames ||= []).push(meta.name);
      }
      c.files = [...(c.files || []).filter((f) => f.name !== entry.name), entry];
    }
    if (S.nb === nb) { changed(); await flush(); }
  } finally {
    S.busy[c.id]--;
    patchTray(c.id);
  }
}

async function record(c) {
  if (S.recording) {
    const stopHere = S.recording.cell === c.id;
    S.recording.rec.stop();
    if (stopHere) return;
  }
  if (!navigator.mediaDevices?.getUserMedia) throw new Error('This browser cannot record. Add a sound file instead.');
  let stream;
  try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }); }
  catch { throw new Error('No microphone, or it was not allowed. Add a sound file instead.'); }
  const rec = new MediaRecorder(stream), bits = [];
  rec.ondataavailable = (e) => bits.push(e.data);
  rec.onstop = async () => {
    stream.getTracks().forEach((t) => t.stop());
    S.recording = null;
    patchTray(c.id);
    try {
      const blob = await wav(new Blob(bits, { type: rec.mimeType }));
      await upload(c, [new File([blob], `recording-${new Date().toTimeString().slice(0, 8).replaceAll(':', '-')}.wav`, { type: 'audio/wav' })]);
    } catch (e) { toast(e.message || 'Could not save that recording.'); }
  };
  rec.start();
  S.recording = { cell: c.id, rec };
  patchTray(c.id);
}

// ---- cell ------------------------------------------------------------------------------------
function ownBrain(c) {
  if (c.brain !== 'own') return '';
  const h = harnessOf(c);
  let choices;
  if (h) choices = [['', 'Its own sign-in'], ...(h.ori ? [['ori', 'Ori (OpenRouter sign-in)']] : []), ...h.providers.map((id) => [id, provider(id).name])];
  else choices = [['', 'Choose a provider'], ...(c.type === 'embed' ? [['demo', 'Free word search']] : []), ...S.app.providers.filter((p) => p.id !== 'demo' && (c.type !== 'embed' || p.proto === 'openai')).map((p) => [p.id, p.hasKey || p.local ? p.name : `${p.name} (needs key)`])];
  const picker = `<select data-f="provider" aria-label="Provider">${choices.map(([v, l]) => option(v, l, c.provider || '')).join('')}</select>`;
  if (c.type === 'embed' && c.provider === 'demo') return `<div class="row"><span class="label">Search with</span>${picker}</div>`;
  return `<div class="row">${picker}
    <input class="grow" data-f="model" list="models-${c.id}" value="${esc(c.model)}" placeholder="Model name" aria-label="Model">
    <datalist id="models-${c.id}">${(S.models[c.provider] || provider(c.provider)?.models || []).map((m) => `<option value="${esc(m)}">`).join('')}</datalist>
    <button data-act="models">Show models</button></div>`;
}

function options(c) {
  const h = harnessOf(c), rules = c.rules || {};
  const others = S.nb.cells.filter((x) => x.id !== c.id && x.type !== 'note');
  const connectors = S.app.settings.connectors, plugins = S.app.settings.plugins;
  const tick = (field, list, id, label) => `<label class="tick"><input type="checkbox" data-list="${field}" value="${esc(id)}"${list?.includes(id) ? ' checked' : ''}> ${esc(label)}</label>`;
  const kind = `<div class="field wide">This step will ${seg('type', c.type, [['ask', 'Ask'], ['check', 'Check'], ['note', 'Note'], ['embed', 'Search'], ['image', 'Picture'], ['voice', 'Voice']])}</div>`;
  const shell = (rest) => `<details class="more"${S.open.has(c.id) ? ' open' : ''}><summary>All settings</summary><div class="options">${kind}${rest}</div></details>`;
  if (c.type === 'embed' || jobOf(c) === 'transcribe') return shell('');
  return shell(`
    ${!h && brainOf(c).provider && brainOf(c).provider !== 'demo' && c.type !== 'embed' ? `<div class="field wide">This brain can take <span class="ticks">${Object.entries(KINDS).map(([k, label]) => `<label class="tick"><input type="checkbox" data-cap="${k}"${acceptsOf(c).includes(k) ? ' checked' : ''}> ${label}</label>`).join('')}</span></div>` : ''}
    <div class="field">Think how hard ${seg('effort', c.effort || 'default', [['default', 'Auto'], ['low', 'Low'], ['medium', 'Mid'], ['high', 'High'], ['max', 'Max']])}</div>
    <div class="field">Earlier answers to send ${seg('context', c.context || 'smart', [['tight', 'Less'], ['smart', 'Smart'], ['full', 'All']])}</div>
    <label>Team <select data-f="team">${[1, 2, 3, 4, 5].map((n) => option(String(n), n === 1 ? 'Just one agent' : `${n} agents, then merge`, String(c.team || 1))).join('')}</select></label>
    ${h ? `<div class="field">It may ${seg('perm', c.perm || 'read', [['read', 'Only read'], ['edit', 'Edit files'], ['full', 'Do anything']])}</div>` : ''}
    <label>Answer must contain <input data-rule="must" value="${esc(rules.must)}" placeholder="any words"></label>
    <label>At most this many words <input data-rule="maxWords" type="number" min="0" value="${esc(rules.maxWords)}" placeholder="no limit"></label>
    <div class="field">Checks <span class="tick"><input type="checkbox" data-rule="json"${rules.json ? ' checked' : ''}> Valid JSON</span>
      <span class="tick"><input type="checkbox" data-f="judge"${c.judge ? ' checked' : ''}> Saver brain judges it</span></div>
    <label>If a check fails <select data-f="retries">${[0, 1, 2, 3].map((n) => option(String(n), n ? `Try again up to ${n}×` : 'Just tell me', String(c.retries || 0))).join('')}</select></label>
    <label>Rewrite another step with this answer <select data-f="replaces">${option('', 'No', c.replaces || '')}${others.map((x) => option(x.id, `Rewrite ${x.id}`, c.replaces)).join('')}</select></label>
    ${h?.connectors ? `<div class="field">Connectors (they can act, not just read) ${connectors.map((x) => tick('connectors', c.connectors, x.name, x.name)).join('') || '<span>Add them in Settings.</span>'}</div>` : ''}
    ${h?.plugins ? `<div class="field">Plugins ${plugins.map((x) => tick('plugins', c.plugins, x.id, x.id)).join('') || '<span>Add them in Settings.</span>'}</div>` : ''}`);
}

function output(c) {
  const live = S.live[c.id], out = S.nb.outputs[c.id], error = S.errors[c.id];
  if (live) {
    return `${live.activity.slice(-3).map((a) => `<p class="log">${esc(a)}</p>`).join('')}<div class="answer">${markdown(live.text) || '<p class="log">Thinking…</p>'}</div>`;
  }
  let html = error ? `<p class="error" role="alert">${esc(error)}</p>` : '';
  if (!out || c.type === 'note') return html;
  const stats = [
    out.cached ? '<span class="ok">Reused, free</span>' : `<span>${(out.ms / 1000).toFixed(1)} s</span>`,
    out.passed === true ? '<span class="ok">Checks passed</span>' : out.passed === false ? '<span class="bad">Checks failed</span>' : '',
    `<span>${esc(out.provider === 'demo' ? 'Practice' : out.model || out.harness)}</span>`,
    out.usage ? `<span>${num(out.usage.in)} tokens in, ${num(out.usage.out)} out</span>` : '',
    out.cost !== null && out.cost !== undefined ? `<span>${money(out.cost)}${out.estimated ? ' (estimate)' : ''}</span>` : '',
    out.saved ? `<span class="ok">about ${num(out.saved)} tokens not sent</span>` : '',
    ...(out.notes || []).map((n) => `<span>${esc(n)}</span>`),
  ].join('');
  const media = `${out.image?.startsWith('data:image/') ? `<img src="${esc(out.image)}" alt="Picture made by step ${c.id}">` : ''}${out.audio?.startsWith('data:audio/') ? `<audio controls src="${esc(out.audio)}"></audio>` : ''}`;
  html += `${media}<div class="answer">${markdown(out.text)}</div>
    ${out.passed === false && out.problems?.length && c.type !== 'check' ? `<p class="bad">${out.problems.map(esc).join(' ')}</p>` : ''}
    <div class="stats">${stats}</div>
    <div class="row">
      ${c.type === 'ask' ? '<button data-act="continue">Continue this chat</button>' : ''}
      ${c.type === 'check' && out.passed === false && c.target ? `<button data-act="fix">Fix ${esc(c.target)}</button>` : ''}
      <button data-act="copy">Copy</button>
      ${out.history?.length ? '<button data-act="undo">Previous answer</button>' : ''}
    </div>
    <details class="more"><summary>What was sent, and what happened</summary>${(out.activity || []).map((a) => `<p class="log">${esc(a)}</p>`).join('')}<pre>${esc(out.prompt)}</pre></details>`;
  return html;
}

function cellHtml(c) {
  const note = c.type === 'note', live = Boolean(S.live[c.id]);
  const main = S.app.settings.main, saver = S.app.settings.saver;
  const job = jobOf(c), search = c.type === 'embed';
  const hint = { ask: 'What should this step do? Type here.', check: 'What must be true for the work to pass?', note: 'Write a note. Other steps can use it.', embed: `Paste or add what to remember. Other steps search it with @${c.id}`, image: 'Describe the picture.', voice: 'What should be read aloud?' }[c.type];
  return `<li class="cell${live ? ' running' : ''}${note ? ' note' : ''}" data-id="${c.id}" style="--c:${color(c.id)}">
    <div>${note ? '' : `<button class="orb" data-act="${live ? 'stop' : 'run'}" aria-label="${live ? 'Stop' : 'Run'} step ${c.id}" title="${live ? 'Stop' : 'Run (Ctrl+Enter)'}">${live ? STOP : PLAY}</button>`}</div>
    <div class="card glass">
      <div class="head">
        <span class="chip">${c.id}</span>
        <input class="title" data-f="title" value="${esc(c.title)}" aria-label="Step name" placeholder="Name this step">
        ${note || search ? '' : `<select data-f="brain" aria-label="Brain">${option('main', `Main brain: ${brainName(main)}`, c.brain)}${option('saver', `Saver brain: ${brainName(saver)}`, c.brain)}${option('own', 'Pick for this step', c.brain)}</select>
        <select data-f="harness" aria-label="Helper">${option('api', 'Just the model', c.harness)}${S.app.harnesses.map((h) => option(h.id, h.installed ? h.name : `${h.name} (not added)`, c.harness)).join('')}</select>`}
        <span class="tools"><button class="ghost" data-act="up" aria-label="Move step up">↑</button><button class="ghost" data-act="down" aria-label="Move step down">↓</button><button class="ghost" data-act="remove" aria-label="Delete step">✕</button></span>
      </div>
      ${note ? '' : ownBrain(c)}
      ${c.type === 'check' ? `<div class="row"><span class="label">Check the answer of</span><select data-f="target">${option('', 'choose a step', c.target || '')}${S.nb.cells.filter((x) => x.id !== c.id).map((x) => option(x.id, `${x.id} ${x.title}`, c.target)).join('')}</select></div>` : ''}
      ${c.continues ? `<div class="row"><span class="label">Carries on from</span><span class="chip" style="--c:${color(c.continues)}">${c.continues}</span><button data-act="editmd">Edit shared ${esc(c.md)}.md</button></div>` : ''}
      ${job === 'transcribe' ? '<p class="label">This brain only listens: record or add a sound, then press play.</p>' : `<textarea class="prompt" data-f="${c.continues ? 'ask' : 'md'}" aria-label="Instructions for ${c.id}" placeholder="${c.continues ? 'Your next message' : hint}">${esc(c.continues ? c.ask : S.nb.mds[c.md])}</textarea>`}
      <div class="tray">${tray(c)}</div>
      <div class="row">${S.nb.cells.indexOf(c) > 0 && !note ? `<span class="label">Use answer of</span>${S.nb.cells.slice(0, S.nb.cells.indexOf(c)).map((x) => `<button class="chip-btn" style="--c:${color(x.id)}" data-act="ref" data-ref="${x.id}" title="${esc(x.title)}">${x.id}</button>`).join('')}` : ''}
        ${c.continues || note || search || job === 'transcribe' ? '' : '<button data-act="wish">Write it for me</button>'}</div>
      ${note ? `<div class="row">${seg('type', 'note', [['ask', 'Turn into a step'], ['note', 'Note']])}</div>` : options(c)}
      <div class="out">${output(c)}</div>
    </div></li>`;
}

// ---- page ------------------------------------------------------------------------------------
function renderFlow() {
  const depth = new Map();
  const depthOf = (c, seen = new Set()) => {
    if (depth.has(c.id)) return depth.get(c.id);
    if (seen.has(c.id)) return 0;
    seen.add(c.id);
    const d = Math.max(-1, ...depsOf(c).map((id) => depthOf(cellById(id), seen))) + 1;
    depth.set(c.id, d);
    return d;
  };
  const levels = [];
  for (const c of S.nb.cells) if (c.type !== 'note') (levels[depthOf(c)] ||= []).push(c);
  const linked = S.nb.cells.some((c) => depsOf(c).length);
  const total = Math.max(1, ...S.timeline.map((t) => t.end || 0));
  $('#flow').innerHTML = (linked ? `<div class="flow" aria-label="How steps connect">${levels.filter(Boolean).map((level) => `<div class="level">${level.map((c) => `<button class="chip" style="--c:${color(c.id)}" data-act="goto" data-ref="${c.id}">${c.id} ${esc(c.title)}</button>`).join('')}</div>`).join('<span class="wire" aria-hidden="true"></span>')}</div>` : '')
    + (S.timeline.some((t) => t.end) ? `<details class="timeline"><summary>Last run, ${(total / 1000).toFixed(1)} s</summary>${S.timeline.filter((t) => t.end).map((t) => `<div style="--c:${color(t.id)}"><span>${t.id} ${esc(cellById(t.id)?.title)}</span><span><b style="margin-left:${(t.start / total) * 100}%;width:${Math.max(1, ((t.end - t.start) / total) * 100)}%"></b></span><span>${((t.end - t.start) / 1000).toFixed(1)} s</span></div>`).join('')}</details>` : '');
}

function renderMeter() {
  const outs = Object.values(S.nb.outputs);
  const cost = outs.reduce((n, o) => n + (o.cost || 0), 0);
  const saved = outs.reduce((n, o) => n + (o.saved || 0), 0);
  const helpers = S.nb.cells.some((c) => c.type !== 'note' && c.harness && c.harness !== 'api');
  $('#meter').textContent = S.app.settings.main.provider === 'demo'
    ? (helpers ? 'Practice mode, but steps with a helper use that helper\'s own sign-in and can cost money.' : 'Practice mode: free, nothing leaves this computer. Add a key to use real models.')
    : `Answers on screen cost ${money(cost)}. About ${num(saved)} tokens were not sent thanks to smart context.`;
}

function render() {
  $('#books').innerHTML = S.app.notebooks.map((n) => option(n.name, n.title, S.nb.name)).join('');
  $('#cells').innerHTML = S.nb.cells.map(cellHtml).join('');
  renderFlow();
  renderMeter();
  renderRunAll();
  thumbs($('#cells'));
}

function patch(id) {
  const li = $(`.cell[data-id="${id}"]`), c = cellById(id);
  if (!li || !c) return;
  const live = Boolean(S.live[id]);
  li.classList.toggle('running', live);
  const orb = $('.orb', li);
  if (orb) { orb.dataset.act = live ? 'stop' : 'run'; orb.innerHTML = live ? STOP : PLAY; orb.setAttribute('aria-label', `${live ? 'Stop' : 'Run'} step ${id}`); }
  const box = $('.out', li);
  const old = $('.answer', box);
  const follow = !old || old.scrollHeight - old.scrollTop - old.clientHeight < 40;
  box.innerHTML = output(c);
  if (live && follow) { const a = $('.answer', box); a.scrollTop = a.scrollHeight; }
}

const pending = new Set();
const patchSoon = (id) => { if (!pending.size) requestAnimationFrame(() => { pending.forEach(patch); pending.clear(); }); pending.add(id); };
const renderRunAll = () => { const b = $('#runall'); b.textContent = S.runs.size ? 'Stop' : 'Run all'; };

function toast(text, undo) {
  const t = $('#toast');
  t.innerHTML = `<span>${esc(text)}</span>${undo ? '<button>Undo</button>' : ''}`;
  if (undo) $('button', t).onclick = () => { t.hidden = true; undo(); };
  t.hidden = false;
  clearTimeout(t.timer);
  t.timer = setTimeout(() => { t.hidden = true; }, 6000);
}

// ---- saving and running -------------------------------------------------------------------
function changed() {
  clearTimeout(S.dirty);
  S.dirty = setTimeout(() => flush().catch((e) => toast(e.message)), 500);
}
async function flush() {
  clearTimeout(S.dirty);
  S.dirty = null;
  const { name, title, budget, workdir, cells, aimd, mds } = S.nb;
  await api(`nb/${name}`, { title, budget, workdir, seq: S.nb.seq, cells, aimd, mds }, 'PUT');
}

async function start(cell, extra = {}) {
  if (cell && S.live[cell]) return;
  if (!cell && S.runs.size) return;
  await flush();
  const nb = S.nb, ctl = new AbortController(), key = Symbol(), mine = new Set(), t0 = performance.now();
  S.runs.set(key, { ctl, mine });
  if (cell) delete S.errors[cell]; else S.errors = {};
  S.timeline = [];
  renderRunAll();
  const end = (id) => { delete S.live[id]; mine.delete(id); const t = S.timeline.find((x) => x.id === id); if (t) t.end = performance.now() - t0; };
  try {
    await stream('run', { nb: nb.name, cell, ...extra }, (e) => {
      if (S.nb !== nb) return;
      if (e.type === 'start') { delete S.errors[e.cell]; S.live[e.cell] = { text: '', activity: [] }; mine.add(e.cell); S.timeline.push({ id: e.cell, start: performance.now() - t0 }); }
      if (e.type === 'delta' && S.live[e.cell]) S.live[e.cell].text += e.text;
      if (e.type === 'reset' && S.live[e.cell]) S.live[e.cell].text = '';
      if (e.type === 'activity' && S.live[e.cell]) S.live[e.cell].activity.push(e.text);
      if (e.type === 'done') { nb.outputs[e.cell] = e.output; end(e.cell); }
      if (e.type === 'error' || e.type === 'skipped') { S.errors[e.cell] = e.error; end(e.cell); }
      if (e.type === 'fatal') toast(e.error);
      if (e.cell) patchSoon(e.cell);
    }, ctl.signal);
  } catch (e) {
    if (e.name !== 'AbortError') toast(e.message);
  } finally {
    S.runs.delete(key);
    for (const id of mine) { delete S.live[id]; if (ctl.signal.aborted) S.errors[id] = 'Stopped.'; patch(id); }
    renderRunAll();
    renderFlow();
    renderMeter();
  }
}
const stopRuns = (cell) => { for (const r of S.runs.values()) if (!cell || r.mine.has(cell)) r.ctl.abort(); };

// ---- editing ---------------------------------------------------------------------------------
const lastId = () => Math.max(S.nb.seq || 0, ...S.nb.cells.map((c) => parseInt(c.id.slice(1), 10) || 0), ...Object.keys(S.nb.mds).map((k) => parseInt(k.slice(1), 10) || 0));

function addCell(at = S.nb.cells.length, extra = {}) {
  const id = `c${lastId() + 1}`;
  S.nb.seq = lastId() + 1;
  const cell = { id, md: id, title: '', type: 'ask', brain: 'main', harness: 'api', provider: '', model: '', effort: 'default', perm: 'read', ...extra };
  S.nb.mds[cell.md] ??= '';
  S.nb.cells.splice(at, 0, cell);
  changed();
  render();
  $(`.cell[data-id="${id}"] .prompt`).focus();
}

async function open(name) {
  if (S.dirty) await flush();
  stopRuns();
  S.nb = await api(`nb/${name}`);
  Object.assign(S, { live: {}, errors: {}, timeline: [] });
  localStorage.nbLast = name;
  render();
}

async function refresh(app) {
  S.app = app || await api('state');
  if (S.nb) render();
}

async function loadModels(id) {
  if (!id || id === 'ori') return [];
  const { models, modalities } = await api(`models?provider=${encodeURIComponent(id)}`);
  for (const [m, kinds] of Object.entries(modalities || {})) (S.app.settings.listed ||= {})[`${id}/${m}`] = kinds;
  S.models[id] = models;
  return models;
}

// ---- sheets ------------------------------------------------------------------------------------
function sheet(title, body) {
  $('#sheet-body').innerHTML = `<div class="sheet-head"><h2>${title}</h2><button data-act="close" class="ghost" aria-label="Close">✕</button></div>${body}`;
  if (!$('#sheet').open) $('#sheet').showModal();
}
const templateCards = () => `<div class="cards">${S.app.templates.map((t) => `<button data-act="make" data-template="${t.id}"><strong>${esc(t.name)}</strong><span>${esc(t.blurb)}</span></button>`).join('')}</div>`;

const SHEETS = {
  new: () => sheet('New notebook', `<label class="field">Name it <input id="newname" placeholder="My project" maxlength="60"></label><h3>Start from</h3>${templateCards()}`),
  rules: () => sheet('Shared rules (AI.md)', `<p class="label">Every step reads this first.</p>
    <textarea id="aimd" rows="12">${esc(S.nb.aimd)}</textarea>
    <div class="row"><button data-act="remember">Add highlights from the answers</button></div>
    <div class="options"><label>Stop a run after spending (USD, 0 = no limit) <input id="budget" type="number" min="0" step="0.1" value="${esc(S.nb.budget)}"></label>
    <label>Folder that helpers work in <input id="workdir" value="${esc(S.nb.workdir)}" placeholder="${esc(S.app.folder)}/${esc(S.nb.name)}/work"></label></div>`),
  helpers: () => sheet('Helpers', `<p class="label">Coding agents a step can use. Adding one runs the command shown on this computer.</p>
    <div class="list">${S.app.harnesses.map((h) => `<div class="item"><input type="checkbox" value="${esc(h.id)}" aria-label="Add ${esc(h.name)}"${h.installed || !h.command ? ' disabled' : ''}${h.installed ? ' checked' : ''}><strong>${esc(h.name)}</strong>
      <span>${h.installed ? '<span class="ok">Added</span>' : !h.command && h.docs ? `<a href="${esc(h.docs)}" target="_blank" rel="noreferrer noopener">How to add</a>` : '<span class="label">Not added</span>'}</span>${h.command && !h.installed ? `<small>${esc(h.command)}</small>` : ''}</div>`).join('')}</div>
    <div class="row"><button data-act="install" class="primary">Add the ticked ones</button><button data-act="installall">Add all</button></div>
    <pre id="installlog" hidden></pre>`),
  keys: () => sheet('Keys', `<p class="label">Saved only on this computer and never shown again. Coding helpers can also use their own sign-in, with no key here.</p>
    <div class="list">${S.app.providers.filter((p) => p.id !== 'demo' && !(p.local && !p.custom)).sort((a, b) => b.hasKey - a.hasKey).map((p) => `<form class="item" data-key="${esc(p.id)}"><span class="${p.hasKey ? 'ok' : 'label'}">${p.hasKey ? 'Saved' : 'No key'}</span>
      <input type="password" autocomplete="off" placeholder="${esc(p.name)} key" aria-label="${esc(p.name)} key"><span><button>Save</button>${p.hasKey ? '<button type="button" class="ghost" data-act="forget">Remove</button>' : ''}</span></form>`).join('')}</div>`),
  settings: () => {
    const s = S.app.settings;
    const brain = (which, label, help) => `<h3>${label}</h3><p class="label">${help}</p><div class="row" data-brain="${which}"><select data-brain-f="provider" aria-label="${label} provider">${S.app.providers.map((p) => option(p.id, p.name, s[which].provider)).join('')}</select>
      <input class="grow" data-brain-f="model" list="dl-${which}" value="${esc(s[which].model)}" placeholder="Model name" aria-label="${label} model"><datalist id="dl-${which}">${(S.models[s[which].provider] || provider(s[which].provider)?.models || []).map((m) => `<option value="${esc(m)}">`).join('')}</datalist><button data-act="brainmodels">Show models</button></div>`;
    const list = (key, title, items, fields) => `<h3>${title}</h3><div class="list">${items.map((x, i) => `<div class="item"><span></span><strong>${esc(x.name || x.id)}</strong><button class="ghost" data-act="drop" data-list="${key}" data-i="${i}">Remove</button><small>${esc(x.url || x.base || x.path || [x.command, ...(x.args || [])].join(' '))}</small></div>`).join('')}</div>
      <form class="row" data-add="${key}">${fields.map(([n, ph]) => `<input class="grow" name="${n}" placeholder="${ph}" aria-label="${ph}">`).join('')}<button>Add</button></form>`;
    sheet('Settings', `${brain('main', 'Main brain', 'Steps use this unless you pick another.')}${brain('saver', 'Saver brain', 'A small, cheap model. It writes instructions, judges checks and keeps highlights.')}
      ${list('connectors', 'Connectors (MCP)', s.connectors, [['name', 'name'], ['target', 'command or https address']])}
      ${list('plugins', 'Plugin folders (Claude Code)', s.plugins, [['name', 'name'], ['target', 'folder path']])}
      ${list('providers', 'Your own model servers', s.providers, [['name', 'name'], ['target', 'base address'], ['proto', 'openai or anthropic']])}
      ${list('harnesses', 'Your own helpers', s.harnesses, [['name', 'name'], ['target', 'command that reads the prompt from stdin, {model} allowed']])}
      <h3>Prices for cost estimates</h3><p class="label">USD per million tokens. Claude prices are built in.</p>
      <div class="list">${Object.entries(s.prices).map(([m, p]) => `<div class="item"><span></span><strong>${esc(m)}</strong><span>${esc(p[0])} in, ${esc(p[1])} out</span></div>`).join('')}</div>
      <form class="row" data-add="prices"><input class="grow" name="name" placeholder="model name"><input name="in" type="number" step="any" min="0" placeholder="in"><input name="out" type="number" step="any" min="0" placeholder="out"><button>Add</button></form>`);
  },
  welcome: () => sheet('Hello', `<p>Each step below is one AI job. Press its round button to run it. Steps can use each other's answers.</p>
    <p>It starts in practice mode, which is free and needs nothing.</p>
    <div class="row"><button data-act="helpers">Choose helpers to add</button><button data-act="installall">Add all helpers</button><button data-act="keys">Add a key</button></div>
    <h3>Try an example</h3>${templateCards()}`),
};

async function saveSettings(patchObj) {
  await refresh(await api('settings', patchObj));
}

async function install(ids) {
  if (!ids.length) return toast('Nothing left to add.');
  if (!$('#installlog')) SHEETS.helpers();
  const log = $('#installlog');
  log.hidden = false;
  log.textContent = '';
  await stream('install', { ids }, (e) => {
    if (e.type === 'log') { log.textContent += e.text; log.scrollTop = log.scrollHeight; }
    if (e.type === 'end') { log.textContent += '\nDone.'; refresh(); }
  });
}

// ---- events ------------------------------------------------------------------------------------
const ACTIONS = {
  run: (c) => start(c.id, { force: true }),
  stop: (c) => stopRuns(c.id),
  runall: () => (S.runs.size ? stopRuns() : start(null)),
  fix: (c) => start(c.target, { force: true, feedback: (S.nb.outputs[c.id].problems || []).join('\n') }),
  add: () => addCell(),
  continue: (c) => addCell(S.nb.cells.indexOf(c) + 1, { md: c.md, continues: c.id, ask: '', title: `${c.title || c.id}, more`, brain: c.brain, harness: c.harness, provider: c.provider, model: c.model, effort: c.effort, perm: c.perm }),
  up: (c) => move(c, -1),
  down: (c) => move(c, 1),
  addfile: (c) => {
    const picker = $('#picker');
    picker.value = '';
    picker.accept = acceptFor(c);
    picker.onchange = () => upload(c, [...picker.files]).catch((e) => toast(e.message));
    picker.click();
  },
  record,
  play: async (c, el) => new Audio(await fileUrl(c.id, c.files[el.dataset.i].name)).play(),
  unfile: (c, el) => {
    const i = Number(el.dataset.i), [file] = c.files.splice(i, 1), nb = S.nb.name;
    changed();
    patchTray(c.id);
    // The copy on disk goes once the chance to undo has passed.
    const timer = setTimeout(() => {
      for (const name of [file.name, ...(file.frames || [])]) api(`file?nb=${nb}&cell=${c.id}&name=${encodeURIComponent(name)}`, undefined, 'DELETE').catch(() => {});
      delete S.thumbs[`${nb}/${c.id}/${file.name}`];
    }, 6500);
    toast(`Removed ${file.name}.`, () => { clearTimeout(timer); c.files.splice(i, 0, file); changed(); patchTray(c.id); });
  },
  remove: (c) => {
    S.nb.seq = lastId();
    const before = JSON.stringify(S.nb.cells);
    S.nb.cells = S.nb.cells.filter((x) => x !== c);
    for (const x of S.nb.cells) for (const f of ['target', 'continues', 'replaces']) if (x[f] === c.id) delete x[f];
    changed();
    render();
    toast(`Step ${c.id} deleted.`, () => { S.nb.cells = JSON.parse(before); changed(); render(); });
  },
  ref: (c, el) => {
    const box = $(`.cell[data-id="${c.id}"] .prompt`);
    box.setRangeText(`@${el.dataset.ref} `, box.selectionStart, box.selectionEnd, 'end');
    box.focus();
    box.dispatchEvent(new Event('input', { bubbles: true }));
    renderFlow();
  },
  goto: (_, el) => $(`.cell[data-id="${el.dataset.ref}"]`).scrollIntoView({ behavior: 'smooth', block: 'center' }),
  seg: (c, el) => {
    const was = c.type;
    c[el.dataset.field] = el.dataset.value;
    // A search step needs an embedding brain: a real one if there is a key, else free word search.
    if (c.type === 'embed' && was !== 'embed') {
      const real = ['openai', 'google'].find((id) => provider(id)?.hasKey);
      Object.assign(c, { brain: 'own', harness: 'api', team: 1, provider: real || 'demo', model: real ? EMBED_MODELS[real] : 'practice' });
    } else if (was === 'embed' && c.type !== 'embed') Object.assign(c, { brain: 'main', provider: '', model: '' });
    changed();
    render();
  },
  copy: (c) => navigator.clipboard.writeText(S.nb.outputs[c.id].text).then(() => toast('Copied.')),
  undo: (c) => {
    const o = S.nb.outputs[c.id];
    // Shows the older answer and keeps the newer one in the list, so nothing is lost.
    [o.text, o.history] = [o.history[0], [...o.history.slice(1), o.text]];
    patch(c.id);
  },
  editmd: (c) => sheet(`${esc(c.md)}.md`, `<p class="label">Shared by every step that carries on this chat.</p><textarea data-md="${esc(c.md)}" rows="10">${esc(S.nb.mds[c.md])}</textarea>`),
  wish: (c) => sheet('Write it for me', `<form data-wish="${c.id}"><label class="field">Say what you want in one line <input name="wish" placeholder="Check my essay for mistakes" required></label><div class="row"><button class="primary">Write the instructions</button></div></form>`),
  models: async (c) => { await loadModels(c.provider); render(); toast(`${S.models[c.provider]?.length || 0} models listed. Type in the model box to search.`); },
  brainmodels: async (_, el) => { const which = el.closest('[data-brain]').dataset.brain; await loadModels(S.app.settings[which].provider); SHEETS.settings(); toast('Models listed. Type in the model box to search.'); },
  new: SHEETS.new,
  rules: SHEETS.rules,
  helpers: SHEETS.helpers,
  keys: SHEETS.keys,
  settings: SHEETS.settings,
  close: () => $('#sheet').close(),
  make: async (_, el) => { const { name } = await api('nb', { title: $('#newname')?.value, template: el.dataset.template }); $('#sheet').close(); await refresh(); await open(name); },
  install: () => install([...document.querySelectorAll('#sheet .item input:checked:not(:disabled)')].map((i) => i.value)),
  installall: () => install(S.app.harnesses.filter((h) => h.command && !h.installed).map((h) => h.id)),
  remember: async () => { await flush(); const { aimd, lines } = await api('remember', { nb: S.nb.name }); S.nb.aimd = aimd; await flush(); SHEETS.rules(); toast(`Added ${lines.length} highlights.`); },
  forget: async (_, el) => { await refresh(await api('keys', { provider: el.closest('[data-key]').dataset.key, key: '' })); SHEETS.keys(); },
  drop: async (_, el) => { const { list, i } = el.dataset; await saveSettings({ [list]: S.app.settings[list].filter((x, n) => n !== Number(i)) }); SHEETS.settings(); },
};

function move(c, by) {
  const i = S.nb.cells.indexOf(c), j = i + by;
  if (j < 0 || j >= S.nb.cells.length) return;
  [S.nb.cells[i], S.nb.cells[j]] = [S.nb.cells[j], S.nb.cells[i]];
  changed();
  render();
}

const cellOf = (el) => { const li = el.closest('.cell'); return li && cellById(li.dataset.id); };

document.addEventListener('click', async (e) => {
  if (e.target === $('#sheet')) return $('#sheet').close();
  const el = e.target.closest('[data-act]');
  if (!el) return;
  try { await ACTIONS[el.dataset.act](cellOf(el), el); } catch (err) { toast(err.message); }
});

document.addEventListener('toggle', (e) => {
  const c = e.target.matches?.('.options') ? null : e.target.closest?.('.cell');
  if (c && e.target.querySelector('.options')) S.open[e.target.open ? 'add' : 'delete'](c.dataset.id);
}, true);

document.addEventListener('input', (e) => {
  const el = e.target, c = cellOf(el);
  if (el.id === 'aimd') S.nb.aimd = el.value;
  else if (el.id === 'budget') S.nb.budget = Number(el.value);
  else if (el.id === 'workdir') S.nb.workdir = el.value;
  else if (el.dataset.md) { S.nb.mds[el.dataset.md] = el.value; const box = $(`.cell[data-id="${el.dataset.md}"] .prompt[data-f="md"]`); if (box) box.value = el.value; }
  else if (c && el.dataset.f === 'md') S.nb.mds[c.md] = el.value;
  else if (c && (el.dataset.f === 'ask' || el.dataset.f === 'title' || el.dataset.f === 'model')) c[el.dataset.f] = el.value.slice(0, el.dataset.f === 'model' ? 120 : 100000);
  else if (c && el.dataset.rule && el.type !== 'checkbox') c.rules = { ...c.rules, [el.dataset.rule]: el.dataset.rule === 'maxWords' ? Number(el.value) : el.value };
  else return;
  changed();
});

document.addEventListener('change', async (e) => {
  const el = e.target, c = cellOf(el);
  try {
    if (el.id === 'books') return await open(el.value);
    if (el.dataset.brainF) {
      const which = el.closest('[data-brain]').dataset.brain;
      const value = { ...S.app.settings[which], [el.dataset.brainF]: el.value };
      if (el.dataset.brainF === 'provider') value.model = provider(el.value).models[0] || '';
      await saveSettings({ [which]: value });
      return SHEETS.settings();
    }
    if (!c) return;
    if (el.dataset.cap) {
      const { provider: p, model } = brainOf(c);
      const chosen = [...el.closest('.ticks').querySelectorAll('input:checked')].map((x) => x.dataset.cap);
      await saveSettings({ caps: { ...S.app.settings.caps, [`${p}/${model}`]: chosen.length ? chosen : ['text'] } });
      return;
    }
    if (el.dataset.list) c[el.dataset.list] = [...el.closest('label').parentElement.querySelectorAll(`[data-list="${el.dataset.list}"]:checked`)].map((x) => x.value);
    else if (el.dataset.rule === 'json') c.rules = { ...c.rules, json: el.checked };
    else if (el.dataset.f === 'judge') c.judge = el.checked;
    else if (['brain', 'harness', 'provider', 'target', 'replaces'].includes(el.dataset.f)) {
      c[el.dataset.f] = el.value;
      if (el.dataset.f === 'provider') c.model = c.type === 'embed' ? EMBED_MODELS[el.value] || (el.value === 'demo' ? 'practice' : '') : provider(el.value)?.models[0] || '';
      if (el.dataset.f === 'harness') { c.provider = ''; if (c.brain === 'own') c.model = ''; }
      changed();
      return render();
    } else if (el.dataset.f === 'team' || el.dataset.f === 'retries') c[el.dataset.f] = Number(el.value);
    else if (el.dataset.f === 'model') return render(); // the inputs depend on the model
    else if (el.dataset.f === 'md' || el.dataset.f === 'ask') return renderFlow();
    else return;
    changed();
  } catch (err) { toast(err.message); }
});

const words = (line) => (line.match(/"[^"]*"|\S+/g) || []).map((w) => w.replace(/^"|"$/g, ''));

document.addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.target;
  try {
    if (form.dataset.key) {
      const value = $('input', form).value.trim(), id = form.dataset.key;
      if (!value) return;
      await refresh(await api('keys', { provider: id, key: value }));
      // First real key: move both brains off practice mode.
      if (S.app.settings.main.provider === 'demo') {
        const models = provider(id).models.length ? provider(id).models : await loadModels(id).catch(() => []);
        // Never guess a model from an alphabetical list: only Claude has a known good default here.
        S.models[id] = models;
        const main = { provider: id, model: id === 'anthropic' ? 'claude-opus-5-6' : '' };
        await saveSettings({ main, saver: id === 'anthropic' ? { provider: id, model: 'claude-haiku-5-5' } : main });
        SHEETS.settings();
        return toast(id === 'anthropic' ? 'Key saved. Check the two brains below.' : 'Key saved. Now pick a model for both brains.');
      }
      SHEETS.keys();
      toast('Key saved on this computer.');
    } else if (form.dataset.wish) {
      const c = cellById(form.dataset.wish), button = $('button', form);
      button.disabled = true;
      button.textContent = 'Writing…';
      await flush();
      const { text } = await api('draft', { nb: S.nb.name, cell: c.id, wish: form.wish.value });
      S.nb.mds[c.md] = text;
      $('#sheet').close();
      changed();
      render();
    } else if (form.dataset.add) {
      const key = form.dataset.add, f = Object.fromEntries(new FormData(form));
      const name = f.name.trim().replace(/\s+/g, '-');
      if (!name) return;
      if (key === 'prices') await saveSettings({ prices: { ...S.app.settings.prices, [f.name.trim()]: [Number(f.in), Number(f.out)] } });
      else {
        const target = f.target.trim();
        if (!target) return;
        const [command, ...args] = words(target);
        const item = key === 'connectors' ? (/^https?:\/\//.test(target) ? { name, url: target } : { name, command, args })
          : key === 'plugins' ? { id: name, path: target }
          : key === 'providers' ? { id: name.toLowerCase(), name, base: target.replace(/\/$/, ''), proto: f.proto.trim() === 'anthropic' ? 'anthropic' : 'openai' }
          : { id: name.toLowerCase(), name, command, args };
        await saveSettings({ [key]: [...S.app.settings[key], item] });
      }
      SHEETS.settings();
    }
  } catch (err) { toast(err.message); }
});

// Drop or paste files straight onto a step.
let over = null;
const hover = (li) => { over?.classList.remove('drop'); over = li; li?.classList.add('drop'); };
document.addEventListener('dragover', (e) => {
  if (!e.dataTransfer?.types.includes('Files')) return;
  e.preventDefault(); // never let a stray drop replace the app with the file
  hover(e.target.closest?.('.cell') || null);
});
document.addEventListener('dragleave', (e) => { if (!e.relatedTarget) hover(null); });
document.addEventListener('drop', (e) => {
  if (!e.dataTransfer?.types.includes('Files')) return;
  e.preventDefault();
  const li = e.target.closest?.('.cell'), c = li && cellById(li.dataset.id);
  hover(null);
  if (!c || !$('.tray [data-act="addfile"]', li)) return toast('Drop files onto a step that takes them.');
  upload(c, [...e.dataTransfer.files]).catch((err) => toast(err.message));
});
document.addEventListener('paste', (e) => {
  const c = cellOf(e.target), files = [...(e.clipboardData?.files || [])];
  if (!c || !files.length || jobOf(c) === 'image' || jobOf(c) === 'voice') return;
  e.preventDefault();
  upload(c, files).catch((err) => toast(err.message));
});

document.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' || !e.target.matches('.prompt') || !(e.shiftKey || e.ctrlKey || e.metaKey)) return;
  e.preventDefault();
  const c = cellOf(e.target);
  if (c.type !== 'note') start(c.id, { force: true }).catch((err) => toast(err.message));
  if (e.shiftKey) $(`.cell[data-id="${c.id}"]`).nextElementSibling?.querySelector('.prompt')?.focus();
});

(async () => {
  try {
    await refresh();
    let name = S.app.notebooks.find((n) => n.name === localStorage.nbLast)?.name || S.app.notebooks[0]?.name;
    if (!name) { name = (await api('nb', { title: 'My first notebook', template: 'story' })).name; await refresh(); }
    await open(name);
    if (!S.app.settings.welcomed) { SHEETS.welcome(); saveSettings({ welcomed: true }); }
  } catch (e) {
    $('#meter').textContent = e.message;
  }
})();
