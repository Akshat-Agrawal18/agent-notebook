// Plain DOM, no framework, no build step.
import { KINDS, modelJob, takes } from './caps.js';
import { icon } from './icons.js';
import { prepare, wav } from './media.js';

const token = location.hash.slice(1) || sessionStorage.nbToken || '';
if (location.hash) { sessionStorage.nbToken = token; history.replaceState(null, '', '/'); }

const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const COLORS = ['#2f5ae8', '#c93b32', '#0b7f76', '#7c47e0', '#96600a', '#bd2e6a'];
const numberOf = (id) => /^c(\d+)$/.exec(id)?.[1] || id;
const color = (id) => COLORS[((Number(numberOf(id)) || 1) - 1) % COLORS.length];

const S = { app: null, nb: null, live: {}, errors: {}, open: new Set(), openSub: new Set(), models: {}, runs: new Map(), timeline: [], dirty: null, thumbs: {}, busy: {}, recording: null, pick: null, choose: null, hint: false, speaking: null, allRefs: new Set(), queued: new Set() };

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
const brainName = (b) => (b.provider === 'demo' ? 'Practice' : b.model || provider(b.provider)?.name || 'Not set');
const option = (value, label, current) => `<option value="${esc(value)}"${value === current ? ' selected' : ''}>${esc(label)}</option>`;
const seg = (field, current, pairs, label) => `<div class="seg" role="group" aria-label="${label}">${pairs.map(([v, text, ic]) => `<button type="button" data-act="seg" data-field="${field}" data-value="${v}" aria-pressed="${v === current}">${ic ? icon(ic) : ''}<span>${text}</span></button>`).join('')}</div>`;
const num = (n) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n || 0));
const money = (n) => (n === 0 ? 'Free' : n < 0.01 ? `$${n.toFixed(4)}` : `$${n.toFixed(2)}`);
const btn = (act, ic, text, more = '') => `<button type="button" data-act="${act}" ${more}>${icon(ic)}<span>${text}</span></button>`;

function depsOf(c) {
  const text = c.continues ? c.ask : `${S.nb.mds[c.md] || ''} ${c.ask || ''}`;
  const refs = [...String(text || '').matchAll(/(?<![\w.])@([a-z0-9][a-z0-9_-]*)/gi)].map((m) => m[1].replace(/^step(?=\d+$)/i, 'c'));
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
const takesFiles = (c) => !['image', 'voice'].includes(jobOf(c));
const canRecord = (c) => jobOf(c) === 'transcribe' || (takesFiles(c) && acceptsOf(c).includes('audio'));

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
  if (jobOf(c) === 'transcribe') return ['audio', 'video'].includes(f.kind) ? '' : 'This step only listens, so it skips this file.';
  if (['text', 'doc', 'pdf'].includes(f.kind) || can.includes(f.kind) || (harnessOf(c) && c.perm === 'full')) return '';
  if (f.kind === 'video' && can.includes('image') && f.frames?.length) return '';
  return `This brain cannot use ${KINDS[f.kind] || 'this kind of file'}. Change the brain or remove the file.`;
}

const FILE_ICON = { image: 'image', pdf: 'file', audio: 'sound', video: 'video', doc: 'file', text: 'file', other: 'file' };
function tray(c) {
  if (!takesFiles(c)) return '';
  const chips = (c.files || []).map((f, i) => {
    const bad = trouble(c, f);
    const face = f.kind === 'image' ? `<img data-thumb="${esc(c.id)}/${esc(f.name)}" alt="">`
      : f.kind === 'audio' ? `<button type="button" class="quiet" data-act="play" data-i="${i}" aria-label="Play ${esc(f.name)}">${icon('play')}</button>` : icon(FILE_ICON[f.kind] || 'file');
    return `<span class="file${bad ? ' warn' : ''}">${face}<span title="${esc(f.name)}">${esc(f.name)}</span><button type="button" class="quiet" data-act="unfile" data-i="${i}" aria-label="Remove ${esc(f.name)}">${icon('x')}</button></span>`;
  }).join('');
  const warnings = [...new Set((c.files || []).map((f) => trouble(c, f)).filter(Boolean))];
  if (!chips && !S.busy[c.id]) return '';
  return `<div class="files">${chips}${S.busy[c.id] ? '<span class="file">Adding…</span>' : ''}</div>${warnings.map((w) => `<p class="warn-text">${icon('alert')}${esc(w)}</p>`).join('')}`;
}

// The row under the box: ways to add things on the left, the one big button on the right.
function dock(c) {
  const job = jobOf(c), listens = job === 'transcribe', note = c.type === 'note', live = busyCell(c.id);
  const rec = S.recording?.cell === c.id;
  const before = S.nb.cells.slice(0, S.nb.cells.indexOf(c));
  const near = S.allRefs.has(c.id) ? before : before.slice(-4);
  const takesText = listens ? 'sound' : acceptsOf(c).map((k) => KINDS[k]).join(', ');
  return `<div class="adds">
      ${canRecord(c) ? btn('record', rec ? 'stop' : 'mic', rec ? 'Stop recording' : 'Talk', `class="${listens ? 'primary' : ''}${rec ? ' rec' : ''}"`) : ''}
      ${takesFiles(c) ? btn('addfile', 'clip', listens ? 'Add sound' : 'Add file', `title="Takes ${takesText}. You can also drop files here."`) : ''}
      ${!c.continues && !note && job !== 'embed' && !listens && S.app.settings.saver.provider !== 'demo' ? btn('wish', 'wand', 'Write it for me', 'class="wish"') : ''}
      ${before.length && !note && !listens ? `<span class="refs"><span>Use answer</span>${before.length > near.length ? `<button type="button" class="ref" data-act="allrefs" aria-label="Show all earlier steps" title="All earlier steps">${icon('dots')}</button>` : ''}${near.map((x) => `<button type="button" class="ref" style="--c:${color(x.id)}" data-act="ref" data-ref="${x.id}" aria-label="Use the answer of step ${numberOf(x.id)}${x.title ? `, ${esc(x.title)}` : ''}" title="${esc(x.title || `Step ${numberOf(x.id)}`)}">${numberOf(x.id)}</button>`).join('')}</span>` : ''}
    </div>
    ${note ? '' : `<button type="button" class="go${live ? ' stop' : ''}" data-act="${live ? 'stop' : 'run'}" aria-label="${live ? 'Stop' : 'Play'} step ${numberOf(c.id)}" title="${live ? 'Stop' : 'Ctrl+Enter'}">${icon(live ? 'stop' : 'play')}<span>${live ? 'Stop' : 'Play'}</span></button>`}`;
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
  const li = $(`.cell[data-id="${id}"]`), c = cellById(id);
  if (!li || !c) return;
  const box = $('.tray', li);
  box.innerHTML = tray(c);
  $('.dock', li).innerHTML = dock(c);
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
  let mic;
  try { mic = await navigator.mediaDevices.getUserMedia({ audio: true }); }
  catch { throw new Error('No microphone, or it was not allowed. Add a sound file instead.'); }
  const rec = new MediaRecorder(mic), bits = [];
  rec.ondataavailable = (e) => bits.push(e.data);
  rec.onstop = async () => {
    mic.getTracks().forEach((t) => t.stop());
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

// Read an answer out loud with a voice that lives on this computer, so no text is sent anywhere.
const localVoice = () => {
  const voices = window.speechSynthesis?.getVoices().filter((v) => v.localService) || [];
  return voices.find((v) => v.lang.startsWith(navigator.language.slice(0, 2))) || voices[0];
};
function speak(c) {
  const was = S.speaking;
  speechSynthesis.cancel();
  S.speaking = null;
  if (was !== c.id) {
    const say = new SpeechSynthesisUtterance(S.nb.outputs[c.id].text.replace(/```[\s\S]*?```/g, ' code. ').replace(/[*_`#>|]/g, ''));
    say.voice = localVoice();
    say.onend = () => { if (S.speaking === c.id) { S.speaking = null; patch(c.id); } };
    S.speaking = c.id;
    speechSynthesis.speak(say);
  }
  patch(c.id);
  if (was && was !== c.id) patch(was);
}

// ---- cell ------------------------------------------------------------------------------------
const TYPES = [['ask', 'Ask', 'chat'], ['check', 'Check', 'check'], ['image', 'Picture', 'image'], ['voice', 'Voice', 'sound'], ['embed', 'Search', 'search'], ['note', 'Note', 'note']];

function ownBrain(c) {
  const h = harnessOf(c), search = c.type === 'embed';
  if (c.brain !== 'own') return '';
  let choices;
  if (h) choices = [['', 'Its own sign-in'], ...(h.ori ? [['ori', 'Ori (OpenRouter sign-in)']] : []), ...h.providers.map((id) => [id, provider(id).name])];
  else choices = [['', 'Choose who'], ...(search ? [['demo', 'Free word search']] : []), ...S.app.providers.filter((p) => p.id !== 'demo' && (!search || p.proto === 'openai')).map((p) => [p.id, p.hasKey || p.local ? p.name : `${p.name} (needs key)`])];
  const picker = `<label>${search ? 'Search with' : 'From'} <select data-f="provider">${choices.map(([v, l]) => option(v, l, c.provider || '')).join('')}</select></label>`;
  if (search && c.provider === 'demo') return picker;
  return `${picker}<label class="wide">Model <span class="row"><input class="grow" data-f="model" list="models-${c.id}" value="${esc(c.model)}" placeholder="Model name">
    <datalist id="models-${c.id}">${(S.models[c.provider] || provider(c.provider)?.models || []).map((m) => `<option value="${esc(m)}">`).join('')}</datalist>
    <button type="button" data-act="models">Show list</button></span></label>`;
}

const fold = (c, key, title, body) => `<details class="fold" data-fold="${c.id}:${key}"${S.openSub.has(`${c.id}:${key}`) ? ' open' : ''}><summary>${title}${icon('down')}</summary><div class="grid">${body}</div></details>`;

function options(c) {
  const h = harnessOf(c), rules = c.rules || {}, job = jobOf(c);
  const note = c.type === 'note', search = c.type === 'embed';
  const others = S.nb.cells.filter((x) => x.id !== c.id && x.type !== 'note');
  const { connectors, plugins, main, saver } = S.app.settings;
  const tick = (field, list, id, label) => `<label class="tick"><input type="checkbox" data-list="${field}" value="${esc(id)}"${list?.includes(id) ? ' checked' : ''}> ${esc(label)}</label>`;
  const real = !h && !search && brainOf(c).provider && brainOf(c).provider !== 'demo';
  const brain = note ? '' : search ? `<div class="grid">${ownBrain(c)}</div>` : `<div class="grid">
      <label>Brain <select data-f="brain">${option('main', `Main: ${brainName(main)}`, c.brain)}${option('saver', `Saver: ${brainName(saver)}`, c.brain)}${option('own', 'Pick one for this step', c.brain)}</select></label>
      ${ownBrain(c)}
      <label>Coding helper <select data-f="harness">${option('api', 'No helper', c.harness)}${S.app.harnesses.map((x) => option(x.id, x.installed ? x.name : `${x.name} (not added)`, c.harness)).join('')}</select></label>
      ${h ? `<div class="field">The helper may ${seg('perm', c.perm || 'read', [['read', 'Only read'], ['edit', 'Edit files'], ['full', 'Do anything']], 'The helper may')}</div>` : ''}
    </div>`;
  const more = note || search || job === 'transcribe' ? '' : `
    ${fold(c, 'think', 'How it thinks', `
      <div class="field wide">How hard ${seg('effort', c.effort || 'default', [['default', 'Auto'], ['low', 'A little'], ['medium', 'Some'], ['high', 'A lot'], ['max', 'Most']], 'How hard to think')}</div>
      <label>How many AIs <select data-f="team">${[1, 2, 3, 4, 5].map((n) => option(String(n), n === 1 ? 'Just one' : `${n}, then join their work`, String(c.team || 1))).join('')}</select></label>
      <div class="field">Earlier answers to send ${seg('context', c.context || 'smart', [['tight', 'Less'], ['smart', 'Smart'], ['full', 'All']], 'Earlier answers to send')}</div>
      ${real ? `<div class="field wide">This brain can take <span class="ticks">${Object.entries(KINDS).map(([k, label]) => `<label class="tick"><input type="checkbox" data-cap="${k}"${acceptsOf(c).includes(k) ? ' checked' : ''}> ${label}</label>`).join('')}</span></div>` : ''}
      ${h?.connectors ? `<div class="field wide">Connectors (they can act, not just read) <span class="ticks">${connectors.map((x) => tick('connectors', c.connectors, x.name, x.name)).join('') || 'Add them in Settings.'}</span></div>` : ''}
      ${h?.plugins ? `<div class="field wide">Plugins <span class="ticks">${plugins.map((x) => tick('plugins', c.plugins, x.id, x.id)).join('') || 'Add them in Settings.'}</span></div>` : ''}`)}
    ${fold(c, 'check', 'Check its answer', `
      <label>Must contain <input data-rule="must" value="${esc(rules.must)}" placeholder="any words"></label>
      <label>Most words <input data-rule="maxWords" type="number" min="0" value="${esc(rules.maxWords)}" placeholder="no limit"></label>
      <div class="field wide"><span class="ticks"><label class="tick"><input type="checkbox" data-rule="json"${rules.json ? ' checked' : ''}> Valid JSON</label>
        <label class="tick"><input type="checkbox" data-f="judge"${c.judge ? ' checked' : ''}> Saver brain judges it</label></span></div>
      <label>If a check fails <select data-f="retries">${[0, 1, 2, 3].map((n) => option(String(n), n ? `Try again, up to ${n} ${n === 1 ? 'time' : 'times'}` : 'Just tell me', String(c.retries || 0))).join('')}</select></label>
      <label>Also rewrite <select data-f="replaces">${option('', 'No other step', c.replaces || '')}${others.map((x) => option(x.id, `Step ${numberOf(x.id)}${x.title ? `: ${x.title}` : ''}`, c.replaces)).join('')}</select></label>`)}`;
  return `<div class="field">This step will ${seg('type', c.type, TYPES, 'This step will')}</div>
    ${brain}${more}
    <div class="row foot">${btn('up', 'up', 'Move up')}${btn('down', 'lower', 'Move down')}${btn('below', 'plus', 'Add step below')}${btn('remove', 'trash', 'Delete step', 'class="danger"')}</div>`;
}

// What to offer next to an error, so it is never a dead end.
const remedy = (message) => (/This step is empty|Add words or files/.test(message) ? ['write', 'note', 'Write here']
  : /Connect AI/.test(message) ? ['keys', 'spark', 'Connect AI']
  : /Coding helpers/.test(message) ? ['helpers', 'tool', 'Coding helpers']
    : /options|model|helper|brain|empty/i.test(message) ? ['options', 'gear', 'Change this step'] : null);

function output(c) {
  const live = S.live[c.id], out = S.nb.outputs[c.id], error = S.errors[c.id];
  if (live) {
    return `<p class="working"><i></i><i></i><i></i> ${esc(live.activity.at(-1) || 'Working on it')}</p>${live.text ? `<div class="answer">${markdown(live.text)}</div>` : ''}`;
  }
  if (S.queued.has(c.id)) {
    const before = depsOf(c).filter(busyCell).map(numberOf);
    return `<p class="working"><i></i><i></i><i></i> ${before.length ? `Waiting for step ${before.join(' and ')}` : 'Starting'}</p>`;
  }
  const fix = error && remedy(error);
  let html = error ? `<div class="error" role="alert">${icon('alert')}<p>${esc(error)}</p>${fix ? btn(...fix) : ''}</div>` : '';
  if (!out || c.type === 'note') return html;
  const demo = out.provider === 'demo';
  const cost = out.cached ? 'Reused, free' : demo ? 'Free' : out.cost !== null && out.cost !== undefined ? `${money(out.cost)}${out.estimated ? ' (estimate)' : ''}` : '';
  const facts = [
    demo ? 'Practice mode' : out.model || out.harness,
    out.cached ? '' : `${(out.ms / 1000).toFixed(1)} s`,
    out.usage ? `${num(out.usage.in)} tokens in, ${num(out.usage.out)} out` : '',
    out.saved ? `About ${num(out.saved)} tokens not sent` : '',
  ].filter(Boolean);
  const media = `${out.image?.startsWith('data:image/') ? `<img src="${esc(out.image)}" alt="Picture made by step ${numberOf(c.id)}">` : ''}${out.audio?.startsWith('data:audio/') ? `<audio controls src="${esc(out.audio)}"></audio>` : ''}`;
  const badge = c.type === 'check' ? '' : out.passed === true ? `<p class="badge ok">${icon('check')}Passed</p>` : out.passed === false ? `<p class="badge bad">${icon('alert')}Needs fixing</p>` : '';
  html += `${badge}${media}<div class="answer">${markdown(out.text)}</div>
    ${out.passed === false && out.problems?.length && c.type !== 'check' ? `<p class="bad">${out.problems.map(esc).join(' ')}</p>` : ''}
    ${(out.notes || []).map((n) => `<p class="note-line">${esc(n)}</p>`).join('')}
    <div class="row actions">
      ${c.type === 'check' && out.passed === false && c.target ? btn('fix', 'wand', `Fix step ${numberOf(c.target)}`, 'class="primary"') : ''}
      ${c.type === 'ask' ? btn('continue', 'chat', 'Keep talking') : ''}
      ${out.text && localVoice() ? btn('speak', S.speaking === c.id ? 'stop' : 'sound', S.speaking === c.id ? 'Stop reading' : 'Read to me') : ''}
      ${btn('copy', 'copy', 'Copy')}
      ${out.history?.length ? btn('undo', 'undo', 'Older answer') : ''}
      <span class="cost">${cost}</span>
    </div>
    <details class="fold"><summary>Details${icon('down')}</summary><p class="facts">${facts.map((f) => `<span>${esc(f)}</span>`).join('')}</p>${(out.activity || []).map((a) => `<p class="log">${esc(a)}</p>`).join('')}<p class="log">What was sent:</p><pre>${esc(out.prompt)}</pre></details>`;
  return html;
}

const PLACEHOLDER = { ask: 'What should I do?', check: 'What must be true?', note: 'Write a note for other steps to use.', embed: 'Paste or add the things to remember.', image: 'What picture do you want?', voice: 'What should I read out loud?' };

function cellHtml(c) {
  const live = Boolean(S.live[c.id]), open = S.open.has(c.id), n = numberOf(c.id);
  const job = jobOf(c), type = TYPES.find(([v]) => v === c.type);
  const h = harnessOf(c);
  const who = c.type === 'note' ? '' : c.type === 'embed' ? (c.provider === 'demo' ? 'Word search' : brainName(c))
    : h ? h.name : brainName(c.brain === 'own' ? c : S.app.settings[c.brain === 'saver' ? 'saver' : 'main']);
  return `<li class="cell${live ? ' running' : ''}${c.type === 'note' ? ' note' : ''}" data-id="${c.id}" style="--c:${color(c.id)}">
    <div class="rail"><span class="num" aria-hidden="true">${n}</span></div>
    <div class="card">
      <div class="head">
        <input class="title" data-f="title" value="${esc(c.title)}" aria-label="Name of step ${n}" placeholder="Name this step">
        ${c.type === 'ask' || c.title.trim().toLowerCase() === type?.[1].toLowerCase() ? '' : `<span class="tag">${icon(type?.[2])}${type?.[1]}</span>`}
        <button type="button" class="who" data-act="options" aria-expanded="${open}" aria-controls="opt-${c.id}" aria-label="Options for step ${n}${who ? `. Brain: ${esc(who)}` : ''}">${icon(who ? 'spark' : 'gear')}<span>${esc(who || 'Options')}</span>${icon('down')}</button>
      </div>
      <div class="options" id="opt-${c.id}"${open ? '' : ' hidden'}>${open ? options(c) : ''}</div>
      ${c.type === 'check' ? `<label class="row pick">Check the answer of <select data-f="target">${option('', 'Choose a step', c.target || '')}${S.nb.cells.filter((x) => x.id !== c.id).map((x) => option(x.id, `Step ${numberOf(x.id)}${x.title ? `: ${x.title}` : ''}`, c.target)).join('')}</select></label>` : ''}
      ${c.continues ? `<div class="row pick"><span>Keeps talking after step ${numberOf(c.continues)}</span>${btn('editmd', 'note', 'Shared instructions')}</div>` : ''}
      ${job === 'transcribe' ? '<p class="listen">Talk or add a sound, then press Play.</p>' : `<textarea class="prompt" rows="2" data-f="${c.continues ? 'ask' : 'md'}" aria-label="What step ${n} should do" placeholder="${c.continues ? 'What next?' : PLACEHOLDER[c.type]}">${esc(c.continues ? c.ask : S.nb.mds[c.md])}</textarea>`}
      <div class="tray">${tray(c)}</div>
      <div class="dock">${dock(c)}</div>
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
  const name = (id) => cellById(id)?.title || `Step ${numberOf(id)}`;
  $('#flow').innerHTML = (linked ? `<div class="flow" aria-label="Which step feeds which">${levels.filter(Boolean).map((level) => `<div class="level">${level.map((c) => `<button type="button" class="chip" style="--c:${color(c.id)}" data-act="goto" data-ref="${c.id}"><b>${numberOf(c.id)}</b>${esc(name(c.id))}</button>`).join('')}</div>`).join(`<span class="wire">${icon('down')}</span>`)}</div>` : '')
    + (S.timeline.some((t) => t.end) ? `<details class="fold timeline"><summary>Last run, ${(total / 1000).toFixed(1)} s${icon('down')}</summary>${S.timeline.filter((t) => t.end).map((t) => `<div style="--c:${color(t.id)}"><span>${esc(name(t.id))}</span><span><b style="margin-left:${(t.start / total) * 100}%;width:${Math.max(1, ((t.end - t.start) / total) * 100)}%"></b></span><span>${((t.end - t.start) / 1000).toFixed(1)} s</span></div>`).join('')}</details>` : '');
  [...$('#cells').children].forEach((li, i) => li.classList.toggle('feeds', Boolean(S.nb.cells[i + 1]) && depsOf(S.nb.cells[i + 1]).includes(S.nb.cells[i].id)));
}

function renderMeter() {
  const outs = Object.values(S.nb.outputs);
  const cost = outs.reduce((n, o) => n + (o.cost || 0), 0);
  const saved = outs.reduce((n, o) => n + (o.saved || 0), 0);
  const helpers = S.nb.cells.some((c) => c.type !== 'note' && c.harness && c.harness !== 'api');
  const demo = S.app.settings.main.provider === 'demo';
  const real = cost ? `Answers on screen cost ${money(cost)}.`
    : provider(S.app.settings.main.provider)?.local ? 'Your AI runs on this computer: free.' : 'Real AI connected. Playing a step can cost money.';
  $('#meter').textContent = demo
    ? (helpers ? 'Practice mode. Steps with a coding helper use its own sign-in, which can cost money.' : 'Practice mode: free, and nothing leaves your computer.')
    : `${real}${saved ? ` About ${num(saved)} tokens were not sent.` : ''}`;
  const ai = $('#ai');
  ai.innerHTML = `${icon(demo ? 'spark' : 'check')}<span>${demo ? 'Connect AI' : esc(provider(S.app.settings.main.provider)?.name.replace(/ \(.*/, '') || 'AI')}</span>`;
  ai.classList.toggle('on', !demo);
}

const COUNT_WORDS = 'Once a day this app sends a random number so its maker can count users. Nothing else.';
const countNotice = () => (S.app.count && !S.app.count.seen && !S.app.count.blocked
  ? `<div class="hint"><p>${COUNT_WORDS}</p><button type="button" data-act="count" data-on="1">OK</button><button type="button" data-act="count" data-on="" class="quiet">Turn it off</button></div>` : '');
const countRow = () => (!S.app.count ? '' : `<h3>Counting users</h3><p class="hintline">${COUNT_WORDS}</p>${S.app.count.blocked ? '<p>Off, because DO_NOT_TRACK is set on this computer.</p>'
  : `<div class="row"><button type="button" data-act="count" data-on="${S.app.count.on && S.app.count.seen ? '' : '1'}">${S.app.count.on && S.app.count.seen ? 'On. Turn it off' : 'Off. Turn it on'}</button></div>`}`);

// First visit only: point at the one button to press.
function renderHint() {
  $('#hint').innerHTML = S.hint ? `<div class="hint">
    <p><strong>Press Play on step 1.</strong> Practice mode is free.</p>
    ${btn('helpers', 'tool', 'Add coding helpers', 'class="quiet"')}
    <button type="button" data-act="hintok">Got it</button></div>` : '';
  $('#hint').innerHTML += countNotice();
  $('#cells').classList.toggle('nudge', S.hint);
  $('#meter').hidden = S.hint;
}

// The control in use keeps focus when the page is redrawn.
function focusKey() {
  const el = document.activeElement, li = el?.closest?.('.cell');
  const key = li && ['act', 'field', 'value', 'f', 'rule', 'list', 'cap'].map((k) => (el.dataset[k] !== undefined ? `[data-${k}="${CSS.escape(el.dataset[k])}"]` : '')).join('');
  return key ? `.cell[data-id="${li.dataset.id}"] ${key}` : '';
}

// Removing a focused box fires its "change" again, so a redraw must not start inside another one.
let drawing = false;
const draw = (paint) => { if (drawing) return; drawing = true; try { paint(); } finally { drawing = false; } };

const render = () => draw(paintAll);
function paintAll() {
  const focus = focusKey();
  $('#books').innerHTML = S.app.notebooks.map((n) => option(n.name, n.title, S.nb.name)).join('');
  $('#cells').innerHTML = S.nb.cells.map(cellHtml).join('');
  renderFlow();
  renderMeter();
  renderRunAll();
  renderHint();
  thumbs($('#cells'));
  if (focus) $(focus)?.focus({ preventScroll: true });
}

// Redraw one step; the rest of the page keeps its DOM, so long notebooks stay quick.
const redraw = (c) => draw(() => {
  const focus = focusKey();
  $(`.cell[data-id="${c.id}"]`).outerHTML = cellHtml(c);
  renderFlow();
  renderMeter();
  thumbs($(`.cell[data-id="${c.id}"]`));
  if (focus) $(focus)?.focus({ preventScroll: true });
});

// A new model name only changes what the step accepts, so the box being typed in stays put.
function remodel(c) {
  const li = $(`.cell[data-id="${c.id}"]`);
  if (Boolean($('.prompt', li)) === (jobOf(c) === 'transcribe')) return redraw(c);
  patchTray(c.id);
  if (c.brain === 'own' && !harnessOf(c)) $('.who span', li).textContent = brainName(c);
}

function patch(id) {
  const li = $(`.cell[data-id="${id}"]`), c = cellById(id);
  if (!li || !c) return;
  const live = Boolean(S.live[id]);
  li.classList.toggle('running', live);
  const busy = busyCell(id);
  if (li.dataset.live !== String(busy)) { li.dataset.live = String(busy); $('.dock', li).innerHTML = dock(c); }
  const box = $('.out', li);
  const old = $('.answer', box);
  const follow = !old || old.scrollHeight - old.scrollTop - old.clientHeight < 40;
  box.innerHTML = output(c);
  if (live && follow) { const a = $('.answer', box); if (a) a.scrollTop = a.scrollHeight; }
}

const pending = new Set();
const patchSoon = (id) => { if (!pending.size) requestAnimationFrame(() => { pending.forEach(patch); pending.clear(); }); pending.add(id); };
const renderRunAll = () => {
  const b = $('#runall'), runs = [...S.runs.values()];
  const total = runs.reduce((n, r) => n + r.total, 0), done = runs.reduce((n, r) => n + r.done, 0);
  b.innerHTML = `${icon(runs.length ? 'stop' : 'play')}<span>${!runs.length ? 'Play all' : total > 1 ? `Stop, ${done} of ${total} done` : 'Stop'}</span>`;
  b.style.setProperty('--done', total > 1 ? `${(done / total) * 100}%` : '0%');
};

function toast(text, action, label = 'Undo') {
  const t = $('#toast');
  t.innerHTML = `<span>${esc(text)}</span>${action ? `<button type="button">${label}</button>` : ''}`;
  if (action) $('button', t).onclick = () => { t.hidden = true; action(); };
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

// The steps a Play will run, picked the way the server picks them: the step, plus earlier ones with no answer yet.
function plan(cell) {
  const asked = new Set(cell ? [cell] : S.nb.cells.map((c) => c.id)), todo = new Set();
  const visit = (id) => {
    const c = cellById(id);
    if (!c || todo.has(id) || c.type === 'note' || (!asked.has(id) && S.nb.outputs[id])) return;
    todo.add(id);
    depsOf(c).forEach(visit);
  };
  asked.forEach(visit);
  return [...todo];
}

const busyCell = (id) => Boolean(S.live[id]) || S.queued.has(id);
const show = (id) => $(`.cell[data-id="${id}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });

async function start(cell, extra = {}) {
  if (cell && busyCell(cell)) return;
  if (!cell && S.runs.size) return;
  if (S.hint) { S.hint = false; renderHint(); renderMeter(); }
  const nb = S.nb, ctl = new AbortController(), key = Symbol(), t0 = performance.now();
  const todo = plan(cell).filter((id) => !busyCell(id)), mine = new Set(todo), done = new Set();
  const run = { ctl, mine, total: todo.length, done: 0 };
  let fatal = false;
  S.runs.set(key, run);
  if (cell) delete S.errors[cell]; else S.errors = {};
  S.timeline = [];
  for (const id of todo) S.queued.add(id);
  todo.forEach(patch);
  renderRunAll();
  const end = (id) => {
    delete S.live[id];
    S.queued.delete(id);
    mine.delete(id);
    if (todo.includes(id)) { done.add(id); run.done = done.size; renderRunAll(); }
    const t = S.timeline.find((x) => x.id === id);
    if (t) t.end = performance.now() - t0;
  };
  try {
    await flush();
    await stream('run', { nb: nb.name, cell, ...extra }, (e) => {
      if (S.nb !== nb) return;
      if (e.type === 'start') { S.queued.delete(e.cell); delete S.errors[e.cell]; S.live[e.cell] = { text: '', activity: [] }; mine.add(e.cell); S.timeline.push({ id: e.cell, start: performance.now() - t0 }); }
      if (e.type === 'delta' && S.live[e.cell]) S.live[e.cell].text += e.text;
      if (e.type === 'reset' && S.live[e.cell]) S.live[e.cell].text = '';
      if (e.type === 'activity' && S.live[e.cell]) S.live[e.cell].activity.push(e.text);
      if (e.type === 'done') { nb.outputs[e.cell] = e.output; end(e.cell); }
      if (e.type === 'error' || e.type === 'skipped') { S.errors[e.cell] = e.error; end(e.cell); }
      if (e.type === 'fatal') { fatal = true; toast(e.error); }
      if (e.cell) patchSoon(e.cell);
    }, ctl.signal);
  } catch (e) {
    if (e.name !== 'AbortError') toast(e.message);
  } finally {
    S.runs.delete(key);
    for (const id of mine) { if (ctl.signal.aborted && S.live[id]) S.errors[id] = 'Stopped.'; delete S.live[id]; S.queued.delete(id); patch(id); }
    renderRunAll();
    renderFlow();
    renderMeter();
  }
  if (run.total < 2 || fatal || ctl.signal.aborted || S.nb !== nb) return;
  const bad = todo.filter((id) => S.errors[id] || nb.outputs[id]?.passed === false);
  if (bad.length) toast(`${run.total - bad.length} of ${run.total} steps done. Step ${numberOf(bad[0])} needs a look.`, () => show(bad[0]), 'Show');
  else toast(`All ${run.total} steps done.`);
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
  const li = $(`.cell[data-id="${id}"]`);
  li.classList.add('new');
  $('.prompt', li)?.focus();
  li.scrollIntoView({ block: 'nearest' });
}

// A search step needs an embedding brain: a real one if there is a key, else free word search.
function shape(c, type) {
  const was = c.type;
  c.type = type;
  if (type === 'embed' && was !== 'embed') {
    const real = ['openai', 'google'].find((id) => provider(id)?.hasKey);
    Object.assign(c, { brain: 'own', harness: 'api', team: 1, provider: real || 'demo', model: real ? EMBED_MODELS[real] : 'practice' });
  } else if (was === 'embed' && type !== 'embed') Object.assign(c, { brain: 'main', provider: '', model: '' });
}

async function open(name) {
  if (S.dirty) await flush();
  stopRuns();
  S.nb = await api(`nb/${name}`);
  Object.assign(S, { live: {}, errors: {}, timeline: [], open: new Set(), openSub: new Set(), allRefs: new Set(), queued: new Set() });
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
  $('#sheet-body').innerHTML = `<div class="sheet-head"><h2>${title}</h2><button type="button" data-act="close" class="quiet round" aria-label="Close">${icon('x')}</button></div>${body}`;
  if (!$('#sheet').open) $('#sheet').showModal();
}

const TEMPLATE_ICON = { blank: 'plus', story: 'book', research: 'search', website: 'window' };
const templateCards = () => `<div class="tiles">${S.app.templates.map((t) => `<button type="button" class="tile" data-act="make" data-template="${t.id}">${icon(TEMPLATE_ICON[t.id] || 'note')}<strong>${esc(t.name)}</strong><span>${esc(t.blurb)}</span></button>`).join('')}</div>`;

// The few most people want, with where to get a key. Everyone else is under "More".
const POPULAR = [
  ['anthropic', 'Claude', 'spark', 'https://platform.claude.com/settings/keys'],
  ['openai', 'ChatGPT (OpenAI)', 'chat', 'https://platform.openai.com/api-keys'],
  ['google', 'Gemini', 'image', 'https://aistudio.google.com/apikey'],
  ['openrouter', 'OpenRouter', 'window', 'https://openrouter.ai/keys'],
  ['ollama', 'On this computer', 'computer', 'https://ollama.com/download'],
];

function connectPanel() {
  const id = S.pick;
  if (!id) return '';
  if (id === 'more') {
    const rest = S.app.providers.filter((p) => p.id !== 'demo' && !POPULAR.some(([x]) => x === p.id));
    return `<label class="field">Which one? <select data-pick>${option('', 'Choose', '')}${rest.map((p) => option(p.id, `${p.name}${p.hasKey ? ' (connected)' : ''}`, '')).join('')}</select></label>`;
  }
  const p = provider(id), url = POPULAR.find(([x]) => x === id)?.[3];
  const using = S.app.settings.main.provider === id;
  const list = S.models[id] || [], current = using ? S.app.settings.main.model : '';
  const picker = list.length && list.length <= 60
    ? `<select name="model" required>${option('', 'Choose a model', current)}${list.map((m) => option(m, m, current)).join('')}</select>`
    : `<input name="model" list="dl-choose" required value="${esc(current)}" placeholder="Pick or type a model"><datalist id="dl-choose">${list.map((m) => `<option value="${esc(m)}">`).join('')}</datalist>`;
  const choose = S.choose === id ? `<form class="step" data-use="${esc(id)}"><label class="field">Which model should your steps use?
      ${picker}</label><button class="primary">Use it</button></form>` : '';
  if (p.local && !p.custom) {
    return `<div class="step"><p>Runs on your computer. No key and no cost. <a href="${url || 'https://lmstudio.ai'}" target="_blank" rel="noreferrer noopener">Get ${esc(p.name.replace(/ \(.*/, ''))}</a></p>
      ${choose || `<button type="button" class="primary" data-act="useprovider">Use it</button>`}</div>`;
  }
  return `<form class="step" data-key="${esc(id)}">
      <label class="field">${p.hasKey ? 'Change your key' : 'Paste your key'} <input type="password" autocomplete="off" placeholder="${esc(p.name)} key" required></label>
      <button class="${S.choose === id ? '' : 'primary'}">Save</button></form>
    ${url ? `<p class="hintline"><a href="${url}" target="_blank" rel="noreferrer noopener">Where do I get a key?</a> It can cost money to use.</p>` : ''}
    ${p.hasKey ? `<div class="row"><span class="badge ok">${icon('check')}${using ? 'Your steps use this' : 'Connected'}</span>${using || S.choose === id ? '' : '<button type="button" data-act="useprovider">Use for my steps</button>'}<button type="button" class="quiet" data-act="forget">Disconnect</button></div>` : ''}
    ${choose}`;
}

const MAIN_HELPERS = ['claude', 'codex', 'gemini', 'opencode'];
const helperRow = (h) => `<label class="item"><input type="checkbox" value="${esc(h.id)}" aria-label="Add ${esc(h.name)}"${h.installed || !h.command ? ' disabled' : ''}${h.installed ? ' checked' : ''}><strong>${esc(h.name)}</strong>
  <span>${h.installed ? '<span class="ok">Added</span>' : !h.command && h.docs ? `<a href="${esc(h.docs)}" target="_blank" rel="noreferrer noopener">How to add</a>` : ''}</span>${h.command && !h.installed ? `<small>${esc(h.command)}</small>` : ''}</label>`;

const SHEETS = {
  new: () => sheet('What do you want to make?', `${templateCards()}<label class="field">Name (you can skip this) <input id="newname" placeholder="My project" maxlength="60"></label>`),
  help: () => sheet('How it works', `<ul class="how">
      <li>${icon('note')}<span>Say what you want in a step.</span></li>
      <li>${icon('play')}<span>Press Play. Ctrl+Enter works too.</span></li>
      <li>${icon('chat')}<span>Press a number to use that step's answer in this one.</span></li>
      <li>${icon('clip')}<span>Add a picture or a file, or talk, if the brain can take it.</span></li>
    </ul><h3>Start something new</h3>${templateCards()}`),
  rules: () => sheet('Shared rules', `<p class="hintline">Every step reads this first. It is the file AI.md.</p>
    <textarea id="aimd" rows="12" aria-label="Shared rules">${esc(S.nb.aimd)}</textarea>
    <div class="row">${btn('remember', 'wand', 'Add highlights from the answers')}</div>
    <details class="fold"><summary>Limits and folders${icon('down')}</summary><div class="grid"><label>Stop a run after spending (USD, 0 = no limit) <input id="budget" type="number" min="0" step="0.1" value="${esc(S.nb.budget)}"></label>
    <label>Folder that coding helpers work in <input id="workdir" value="${esc(S.nb.workdir)}" placeholder="${esc(S.app.folder)}/${esc(S.nb.name)}/work"></label></div></details>`),
  helpers: () => sheet('Coding helpers', (([main, rest]) => `<p class="hintline">Agents like Claude Code that a step can use. Adding one runs the command shown, on this computer.</p>
    <div class="list">${main.map(helperRow).join('')}</div>
    ${rest.length ? `<details class="fold" data-fold="helpers:more"${S.openSub.has('helpers:more') ? ' open' : ''}><summary>${rest.length} more helpers${icon('down')}</summary><div class="list">${rest.map(helperRow).join('')}</div></details>` : ''}
    <div class="row sticky">${btn('install', 'plus', 'Add ticked', 'class="primary"')}<button type="button" data-act="installall">Add all</button></div>
    <pre id="installlog" hidden></pre>`)([true, false].map((top) => S.app.harnesses.filter((h) => (h.installed || MAIN_HELPERS.includes(h.id)) === top)))),
  keys: () => sheet('Connect an AI', `<p class="hintline">Pick one. Your key is saved only on this computer.</p>
    <div class="tiles small">${[...POPULAR.map(([id, label, ic]) => [id, label, ic]), ['more', 'More', 'dots']].map(([id, label, ic]) => `<button type="button" class="tile" data-act="pick" data-id="${id}" aria-pressed="${S.pick === id}">${icon(ic)}<strong>${label}</strong>${provider(id)?.hasKey ? `<span class="ok">${icon('check')}Connected</span>` : ''}</button>`).join('')}</div>
    <div id="connect">${connectPanel()}</div>`),
  settings: () => {
    const s = S.app.settings;
    const brain = (which, label, help) => `<h3>${label}</h3><p class="hintline">${help}</p><div class="grid" data-brain="${which}"><label>From <select data-brain-f="provider">${S.app.providers.map((p) => option(p.id, p.name, s[which].provider)).join('')}</select></label>
      <label>Model <span class="row"><input class="grow" data-brain-f="model" list="dl-${which}" value="${esc(s[which].model)}" placeholder="Model name"><datalist id="dl-${which}">${(S.models[s[which].provider] || provider(s[which].provider)?.models || []).map((m) => `<option value="${esc(m)}">`).join('')}</datalist><button type="button" data-act="brainmodels">Show list</button></span></label></div>`;
    const list = (key, title, items, fields) => `<h3>${title}</h3><div class="list">${items.map((x, i) => `<div class="item"><span></span><strong>${esc(x.name || x.id)}</strong><button type="button" class="quiet" data-act="drop" data-list="${key}" data-i="${i}">Remove</button><small>${esc(x.url || x.base || x.path || [x.command, ...(x.args || [])].join(' '))}</small></div>`).join('')}</div>
      <form class="row" data-add="${key}">${fields.map(([n, ph]) => `<input class="grow" name="${n}" placeholder="${ph}" aria-label="${ph}">`).join('')}<button>Add</button></form>`;
    const group = (key, title, body) => `<details class="fold big" data-fold="settings:${key}"${S.openSub.has(`settings:${key}`) ? ' open' : ''}><summary>${title}${icon('down')}</summary>${body}</details>`;
    sheet('Settings', `${brain('main', 'Main brain', 'Steps use this unless you pick another.')}${brain('saver', 'Saver brain', 'A small, cheap one. It writes instructions, judges checks and keeps highlights.')}
      ${group('tools', 'Connectors and plugins', `${list('connectors', 'Connectors (MCP)', s.connectors, [['name', 'name'], ['target', 'command or https address']])}
        ${list('plugins', 'Plugin folders (Claude Code)', s.plugins, [['name', 'name'], ['target', 'folder path']])}`)}
      ${group('more', 'For experts', `${list('providers', 'Your own model servers', s.providers, [['name', 'name'], ['target', 'base address'], ['proto', 'openai or anthropic']])}
        ${list('harnesses', 'Your own coding helpers', s.harnesses, [['name', 'name'], ['target', 'command that reads the prompt from stdin, {model} allowed']])}
        <h3>Prices for cost estimates</h3><p class="hintline">USD per million tokens. Claude prices are built in.</p>
        <div class="list">${Object.entries(s.prices).map(([m, p]) => `<div class="item"><span></span><strong>${esc(m)}</strong><span>${esc(p[0])} in, ${esc(p[1])} out</span></div>`).join('')}</div>
        <form class="row" data-add="prices"><input class="grow" name="name" placeholder="model name" aria-label="model name"><input name="in" type="number" step="any" min="0" placeholder="in" aria-label="price in"><input name="out" type="number" step="any" min="0" placeholder="out" aria-label="price out"><button>Add</button></form>`)}
      ${countRow()}`);
  },
};

async function saveSettings(patchObj) {
  await refresh(await api('settings', patchObj));
}

// Point both brains at a provider. Only Claude has a model we can safely choose for the user.
async function useProvider(id) {
  if (id === 'anthropic') {
    await saveSettings({ main: { provider: id, model: 'claude-opus-5-6' }, saver: { provider: id, model: 'claude-haiku-5-5' } });
    S.choose = null;
    toast('Connected. Your steps now use Claude, which costs money.');
    return SHEETS.keys();
  }
  const models = provider(id).models.length ? provider(id).models : await loadModels(id).catch(() => []);
  S.models[id] = models;
  if (!models.length && provider(id).local) throw new Error(`Could not reach ${provider(id).name}. Start it, then try again.`);
  S.choose = id;
  SHEETS.keys();
  $('#sheet [data-use] [name="model"]')?.focus();
}

async function install(ids, none = 'Nothing left to add.') {
  if (!ids.length) return toast(none);
  if (!$('#installlog')) SHEETS.helpers();
  const log = $('#installlog');
  log.hidden = false;
  log.textContent = '';
  await stream('install', { ids }, (e) => {
    if (e.type === 'log') { log.textContent += e.text; log.scrollTop = log.scrollHeight; }
    if (e.type === 'end') { log.textContent += '\nDone.'; refresh(); }
  });
}

// Slow buttons say so the moment they are pressed.
async function waitOn(button, text, job) {
  const was = button.innerHTML;
  button.disabled = true;
  button.textContent = text;
  try { return await job(); } finally { button.disabled = false; button.innerHTML = was; }
}

// People paste keys with quotes, spaces or a whole "export X_API_KEY=..." line.
const cleanKey = (s) => s.trim().replace(/^(export\s+|set\s+)?[A-Z0-9_]*(KEY|TOKEN)\s*=\s*/i, '').replace(/^["'`]+|["'`;]+$/g, '').replace(/\s+/g, '');

// ---- events ------------------------------------------------------------------------------------
const ACTIONS = {
  write: (c) => $(`.cell[data-id="${c.id}"] .prompt`)?.focus(),
  below: (c) => addCell(S.nb.cells.indexOf(c) + 1),
  run: (c) => start(c.id, { force: true }),
  stop: (c) => stopRuns(c.id),
  runall: () => (S.runs.size ? stopRuns() : start(null)),
  fix: (c) => start(c.target, { force: true, feedback: (S.nb.outputs[c.id].problems || []).join('\n') }),
  add: () => addCell(),
  addkind: (_, el) => {
    const extra = { type: el.dataset.kind };
    if (extra.type === 'check') extra.target = S.nb.cells.findLast((x) => x.type !== 'note')?.id || '';
    if (extra.type === 'embed') { shape(extra, 'ask'); shape(extra, 'embed'); }
    addCell(S.nb.cells.length, extra);
  },
  options: (c, el) => {
    const panel = $(`#opt-${c.id}`), show = panel.hidden || !el.classList.contains('who');
    S.open[show ? 'add' : 'delete'](c.id);
    panel.hidden = !show;
    panel.innerHTML = show ? options(c) : '';
    $(`.cell[data-id="${c.id}"] .who`).setAttribute('aria-expanded', show);
    if (!show) return;
    if (!matchMedia('(prefers-reduced-motion: reduce)').matches) panel.animate([{ opacity: 0, transform: 'translateY(-4px)' }, { opacity: 1, transform: 'none' }], { duration: 160, easing: 'cubic-bezier(.23,1,.32,1)' });
    panel.scrollIntoView({ block: 'nearest' });
  },
  continue: (c) => addCell(S.nb.cells.indexOf(c) + 1, { md: c.md, continues: c.id, ask: '', title: `${c.title || `Step ${numberOf(c.id)}`}, more`, brain: c.brain, harness: c.harness, provider: c.provider, model: c.model, effort: c.effort, perm: c.perm }),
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
  speak,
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
    toast(`Step ${numberOf(c.id)} deleted.`, () => { S.nb.cells = JSON.parse(before); changed(); render(); });
  },
  allrefs: (c) => { S.allRefs.add(c.id); $(`.cell[data-id="${c.id}"] .dock`).innerHTML = dock(c); },
  ref: (c, el) => {
    const box = $(`.cell[data-id="${c.id}"] .prompt`);
    const at = box.selectionStart, gap = at && !/\s/.test(box.value[at - 1]) ? ' ' : '';
    box.setRangeText(`${gap}@${el.dataset.ref.replace(/^c(?=\d+$)/, 'step')} `, at, box.selectionEnd, 'end');
    box.focus();
    box.dispatchEvent(new Event('input', { bubbles: true }));
    renderFlow();
  },
  goto: (_, el) => $(`.cell[data-id="${el.dataset.ref}"]`).scrollIntoView({ behavior: 'smooth', block: 'center' }),
  seg: (c, el) => {
    if (el.dataset.field === 'type') shape(c, el.dataset.value); else c[el.dataset.field] = el.dataset.value;
    changed();
    redraw(c);
  },
  copy: (c) => navigator.clipboard.writeText(S.nb.outputs[c.id].text).then(() => toast('Copied.')),
  undo: (c) => {
    const o = S.nb.outputs[c.id];
    // Shows the older answer and keeps the newer one in the list, so nothing is lost.
    [o.text, o.history] = [o.history[0], [...o.history.slice(1), o.text]];
    patch(c.id);
  },
  editmd: (c) => sheet('Shared instructions', `<p class="hintline">Used by every step that keeps this talk going. It is the file ${esc(c.md)}.md.</p><textarea data-md="${esc(c.md)}" rows="10" aria-label="Shared instructions">${esc(S.nb.mds[c.md])}</textarea>`),
  wish: (c) => sheet('Write it for me', `<form data-wish="${c.id}"><label class="field">Say what you want in one line <input name="wish" placeholder="Check my story for mistakes" required></label><div class="row"><button class="primary">Write it</button></div></form>`),
  models: async (c, el) => { await waitOn(el, 'Looking…', () => loadModels(c.provider)); redraw(c); toast(`${S.models[c.provider]?.length || 0} models listed. Type in the model box to search.`); },
  brainmodels: async (_, el) => { const which = el.closest('[data-brain]').dataset.brain; await waitOn(el, 'Looking…', () => loadModels(S.app.settings[which].provider)); SHEETS.settings(); toast('Models listed. Type in the model box to search.'); },
  new: SHEETS.new,
  help: SHEETS.help,
  rules: SHEETS.rules,
  helpers: SHEETS.helpers,
  keys: () => { S.choose = null; S.pick ||= S.app.settings.main.provider === 'demo' ? null : S.app.settings.main.provider; SHEETS.keys(); },
  pick: (_, el) => { S.pick = el.dataset.id; S.choose = null; SHEETS.keys(); $('#connect input')?.focus(); },
  useprovider: (_, el) => waitOn(el, 'Connecting…', () => useProvider(S.pick)),
  settings: SHEETS.settings,
  close: () => $('#sheet').close(),
  hintok: () => { S.hint = false; renderHint(); },
  count: async (_, el) => { await refresh(await api('count', { on: el.dataset.on === '1' })); renderHint(); if ($('#sheet').open) SHEETS.settings(); },
  make: async (_, el) => { const { name } = await api('nb', { title: $('#newname')?.value, template: el.dataset.template }); $('#sheet').close(); await refresh(); await open(name); },
  install: () => install([...document.querySelectorAll('#sheet .item input:checked:not(:disabled)')].map((i) => i.value), 'Tick a helper first.'),
  installall: () => install(S.app.harnesses.filter((h) => h.command && !h.installed).map((h) => h.id)),
  remember: async (_, el) => { await flush(); const { aimd, lines } = await waitOn(el, 'Reading…', () => api('remember', { nb: S.nb.name })); S.nb.aimd = aimd; await flush(); SHEETS.rules(); toast(`Added ${lines.length} highlights.`); },
  forget: async () => { await refresh(await api('keys', { provider: S.pick, key: '' })); SHEETS.keys(); },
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
  if (el.closest('#menu')) $('#menu').hidePopover();
  try { await ACTIONS[el.dataset.act](cellOf(el), el); } catch (err) { toast(err.message); }
});

// Remember which folds are open, so a redraw does not slam them shut.
document.addEventListener('toggle', (e) => {
  const key = e.target.dataset?.fold;
  if (key) S.openSub[e.target.open ? 'add' : 'delete'](key);
}, true);

document.addEventListener('input', (e) => {
  const el = e.target, c = cellOf(el);
  if (el.id === 'aimd') S.nb.aimd = el.value;
  else if (el.id === 'budget') S.nb.budget = Number(el.value);
  else if (el.id === 'workdir') S.nb.workdir = el.value;
  else if (el.dataset.md) { S.nb.mds[el.dataset.md] = el.value; const box = $(`.cell[data-id="${el.dataset.md}"] .prompt[data-f="md"]`); if (box) box.value = el.value; }
  else if (c && el.dataset.f === 'md') S.nb.mds[c.md] = el.value;
  else if (c && (el.dataset.f === 'ask' || el.dataset.f === 'title' || el.dataset.f === 'model')) c[el.dataset.f] = el.dataset.f === 'model' ? el.value.trim().slice(0, 120) : el.value.slice(0, 100000);
  else if (c && el.dataset.rule && el.type !== 'checkbox') c.rules = { ...c.rules, [el.dataset.rule]: el.dataset.rule === 'maxWords' ? Number(el.value) : el.value };
  else return;
  changed();
});

document.addEventListener('change', async (e) => {
  const el = e.target, c = cellOf(el);
  try {
    if (el.id === 'books') return await open(el.value);
    if (el.hasAttribute('data-pick')) { if (el.value) { S.pick = el.value; S.choose = null; SHEETS.keys(); $('#connect input')?.focus(); } return; }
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
    if (el.dataset.list) c[el.dataset.list] = [...el.closest('.ticks').querySelectorAll(`[data-list="${el.dataset.list}"]:checked`)].map((x) => x.value);
    else if (el.dataset.rule === 'json') c.rules = { ...c.rules, json: el.checked };
    else if (el.dataset.f === 'judge') c.judge = el.checked;
    else if (['brain', 'harness', 'provider', 'target', 'replaces'].includes(el.dataset.f)) {
      c[el.dataset.f] = el.value;
      if (el.dataset.f === 'provider') c.model = c.type === 'embed' ? EMBED_MODELS[el.value] || (el.value === 'demo' ? 'practice' : '') : provider(el.value)?.models[0] || '';
      if (el.dataset.f === 'harness') { c.provider = ''; if (c.brain === 'own') c.model = ''; }
      changed();
      return redraw(c);
    } else if (el.dataset.f === 'team' || el.dataset.f === 'retries') c[el.dataset.f] = Number(el.value);
    else if (el.dataset.f === 'model') return remodel(c);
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
      const value = cleanKey($('input', form).value), id = form.dataset.key;
      if (!value) return;
      await waitOn($('button', form), 'Saving…', async () => {
        await refresh(await api('keys', { provider: id, key: value }));
        // First real key: move the steps off practice mode straight away.
        if (S.app.settings.main.provider === 'demo') return useProvider(id);
        SHEETS.keys();
        toast('Key saved on this computer.');
      });
    } else if (form.dataset.use) {
      const id = form.dataset.use, model = form.elements.model.value.trim();
      if (!model) return;
      await saveSettings({ main: { provider: id, model }, saver: { provider: id, model } });
      S.choose = null;
      $('#sheet').close();
      toast(`Connected. Your steps now use ${model}.`);
    } else if (form.dataset.wish) {
      const c = cellById(form.dataset.wish), button = $('button', form);
      button.disabled = true;
      button.textContent = 'Writing…';
      try {
        await flush();
        const { text } = await api('draft', { nb: S.nb.name, cell: c.id, wish: form.wish.value });
        S.nb.mds[c.md] = text;
        $('#sheet').close();
        changed();
        redraw(c);
      } finally { button.disabled = false; button.textContent = 'Write it'; }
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
  if (!c || !takesFiles(c)) return toast('Drop files onto a step that takes them.');
  upload(c, [...e.dataTransfer.files]).catch((err) => toast(err.message));
});
document.addEventListener('paste', (e) => {
  const c = cellOf(e.target), files = [...(e.clipboardData?.files || [])];
  if (!c || !files.length || !takesFiles(c)) return;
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

document.querySelectorAll('[data-icon]').forEach((el) => { el.outerHTML = icon(el.dataset.icon); });
window.speechSynthesis?.addEventListener('voiceschanged', () => { if (S.nb && !S.runs.size) Object.keys(S.nb.outputs).forEach(patch); });

(async () => {
  try {
    await refresh();
    let name = S.app.notebooks.find((n) => n.name === localStorage.nbLast)?.name || S.app.notebooks[0]?.name;
    if (!name) { name = (await api('nb', { title: 'My first notebook', template: 'story' })).name; await refresh(); }
    await open(name);
    if (!S.app.settings.welcomed) { S.hint = true; renderHint(); saveSettings({ welcomed: true }); }
  } catch (e) {
    $('#meter').textContent = e.message;
  }
})();
