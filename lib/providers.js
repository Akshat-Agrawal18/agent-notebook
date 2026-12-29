// Model providers. Two wire formats cover almost all of them: OpenAI chat and Anthropic messages.
const P = (id, name, base, env, extra = {}) => ({ id, name, base, env, proto: 'openai', ...extra });

export const PROVIDERS = [
  P('demo', 'Practice mode (free, no key)', '', '', { proto: 'demo', models: ['practice'] }),
  P('anthropic', 'Anthropic (Claude)', 'https://api.anthropic.com', 'ANTHROPIC_API_KEY', { proto: 'anthropic', models: ['claude-opus-5-6', 'claude-sonnet-5-6', 'claude-haiku-5-5', 'claude-fable-5-2'] }),
  P('openai', 'OpenAI', 'https://api.openai.com/v1', 'OPENAI_API_KEY'),
  P('google', 'Google Gemini', 'https://generativelanguage.googleapis.com/v1beta/openai', 'GEMINI_API_KEY'),
  P('openrouter', 'OpenRouter', 'https://openrouter.ai/api/v1', 'OPENROUTER_API_KEY', { anthropicBase: 'https://openrouter.ai/api' }),
  P('deepseek', 'DeepSeek', 'https://api.deepseek.com/v1', 'DEEPSEEK_API_KEY', { anthropicBase: 'https://api.deepseek.com/anthropic' }),
  P('groq', 'Groq', 'https://api.groq.com/openai/v1', 'GROQ_API_KEY'),
  P('mistral', 'Mistral', 'https://api.mistral.ai/v1', 'MISTRAL_API_KEY'),
  P('xai', 'xAI (Grok)', 'https://api.x.ai/v1', 'XAI_API_KEY'),
  P('together', 'Together AI', 'https://api.together.xyz/v1', 'TOGETHER_API_KEY'),
  P('fireworks', 'Fireworks', 'https://api.fireworks.ai/inference/v1', 'FIREWORKS_API_KEY'),
  P('cerebras', 'Cerebras', 'https://api.cerebras.ai/v1', 'CEREBRAS_API_KEY'),
  P('sambanova', 'SambaNova', 'https://api.sambanova.ai/v1', 'SAMBANOVA_API_KEY'),
  P('nvidia', 'NVIDIA NIM', 'https://integrate.api.nvidia.com/v1', 'NVIDIA_API_KEY'),
  P('huggingface', 'Hugging Face', 'https://router.huggingface.co/v1', 'HF_TOKEN'),
  P('perplexity', 'Perplexity', 'https://api.perplexity.ai', 'PERPLEXITY_API_KEY'),
  P('cohere', 'Cohere', 'https://api.cohere.ai/compatibility/v1', 'COHERE_API_KEY'),
  P('moonshot', 'Moonshot (Kimi)', 'https://api.moonshot.ai/v1', 'MOONSHOT_API_KEY', { anthropicBase: 'https://api.moonshot.ai/anthropic' }),
  P('zai', 'Z.ai (GLM)', 'https://api.z.ai/api/paas/v4', 'ZAI_API_KEY', { anthropicBase: 'https://api.z.ai/api/anthropic' }),
  P('qwen', 'Alibaba Qwen', 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1', 'DASHSCOPE_API_KEY'),
  P('minimax', 'MiniMax', 'https://api.minimax.io/v1', 'MINIMAX_API_KEY', { anthropicBase: 'https://api.minimax.io/anthropic' }),
  P('ollama', 'Ollama (on this computer)', 'http://127.0.0.1:11434/v1', '', { local: true }),
  P('lmstudio', 'LM Studio (on this computer)', 'http://127.0.0.1:1234/v1', '', { local: true }),
];

export function allProviders(settings = {}) {
  const custom = (settings.providers || []).map((p) => ({
    ...p, custom: true, env: '', local: true,
    proto: p.proto === 'anthropic' ? 'anthropic' : 'openai',
    anthropicBase: p.proto === 'anthropic' ? p.base : undefined,
  }));
  return [...PROVIDERS, ...custom];
}

// USD per million tokens [in, out]. Claude list prices, Dec 2026. Others: add in Settings.
export const PRICES = {
  'claude-fable-5-2': [8, 40], 'claude-opus-5-6': [4, 20], 'claude-sonnet-5-6': [2, 10],
  'claude-haiku-5-5': [0.1, 0.5], 'claude-haiku-4-5': [1, 5],
};

export function estimateCost(model, usage, prices = {}) {
  const p = prices[model] || PRICES[model];
  if (!p || !usage) return null;
  const cheap = model.startsWith('claude') ? (usage.cached || 0) * 0.9 : 0; // cache reads cost about a tenth
  return (((usage.in || 0) - cheap) * p[0] + (usage.out || 0) * p[1]) / 1e6;
}

export class ApiError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

async function post(url, headers, body, signal) {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body), signal });
  if (!res.ok) throw new ApiError(res.status, `${res.status} ${(await res.text()).slice(0, 600)}`);
  return res;
}

async function* sse(res) {
  const dec = new TextDecoder();
  let buf = '';
  for await (const chunk of res.body) {
    buf += dec.decode(chunk, { stream: true });
    let m;
    while ((m = /\r?\n\r?\n/.exec(buf))) {
      const block = buf.slice(0, m.index);
      buf = buf.slice(m.index + m[0].length);
      const data = block.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('\n');
      if (!data || data === '[DONE]') continue;
      try { yield JSON.parse(data); } catch { /* keep-alive or partial vendor noise */ }
    }
  }
}

// A message is a string, or parts: {type:'text', text} and {type:'image'|'audio'|'video'|'pdf', mime, data(base64), name}.
const dataUrl = (p) => `data:${p.mime};base64,${p.data}`;
const openaiPart = (p) => ({
  text: () => ({ type: 'text', text: p.text }),
  image: () => ({ type: 'image_url', image_url: { url: dataUrl(p) } }),
  audio: () => ({ type: 'input_audio', input_audio: { data: p.data, format: p.mime === 'audio/mpeg' ? 'mp3' : 'wav' } }),
  pdf: () => ({ type: 'file', file: { filename: p.name, file_data: dataUrl(p) } }),
  video: () => ({ type: 'video_url', video_url: { url: dataUrl(p) } }),
}[p.type]());
const anthropicPart = (p) => (p.type === 'text' ? { type: 'text', text: p.text }
  : { type: p.type === 'pdf' ? 'document' : p.type, source: { type: 'base64', media_type: p.mime, data: p.data } });
const geminiPart = (p) => (p.type === 'text' ? { text: p.text } : { inlineData: { mimeType: p.mime, data: p.data } });
const wire = (messages, part) => messages.map((m) => (Array.isArray(m.content) ? { role: m.role, content: m.content.map(part) } : m));
export const textOf = (content) => (Array.isArray(content) ? content.map((p) => (p.type === 'text' ? p.text : `[${p.type} ${p.name}]`)).join('\n') : content);
const GEMINI = 'https://generativelanguage.googleapis.com/v1beta';
const bearer = (key) => (key ? { authorization: `Bearer ${key}` } : {});

async function openaiChat({ provider, key, model, system, messages, effort, maxTokens, signal, onText }) {
  const body = { model, messages: [{ role: 'system', content: system }, ...wire(messages, openaiPart)], stream: true, stream_options: { include_usage: true } };
  if (maxTokens) body.max_tokens = maxTokens;
  if (provider.id === 'openrouter') body.usage = { include: true };
  const level = { low: 'low', medium: 'medium', high: 'high', max: 'xhigh' }[effort];
  if (level) Object.assign(body, provider.id === 'openrouter' ? { reasoning: { effort: level } } : { reasoning_effort: level });
  const headers = key ? { authorization: `Bearer ${key}` } : {};
  const notes = [];
  let res;
  for (let tries = 0; ; tries++) {
    try { res = await post(`${provider.base}/chat/completions`, headers, body, signal); break; }
    catch (e) {
      // Vendors differ on optional fields: drop the one they refuse and say so.
      if (e.status !== 400 && e.status !== 422) throw e;
      if (tries > 3) throw e;
      if (body.reasoning_effort === 'xhigh' && /effort|reasoning/i.test(e.message)) body.reasoning_effort = 'high';
      else if ((body.reasoning_effort || body.reasoning) && /effort|reasoning/i.test(e.message)) { delete body.reasoning_effort; delete body.reasoning; notes.push('This model ignored the thinking level.'); }
      else if (body.stream_options && /stream_options|include_usage/i.test(e.message)) delete body.stream_options;
      else throw e;
    }
  }
  let text = '', usage = null, cost = null;
  const take = (u) => {
    if (!u) return;
    usage = { in: u.prompt_tokens || 0, out: u.completion_tokens || 0, cached: u.prompt_tokens_details?.cached_tokens || 0 };
    if (typeof u.cost === 'number') cost = u.cost;
  };
  if ((res.headers.get('content-type') || '').includes('application/json')) {
    const j = await res.json();
    text = j.choices?.[0]?.message?.content || '';
    onText?.(text);
    take(j.usage);
  } else {
    for await (const ev of sse(res)) {
      if (ev.error) throw new ApiError(502, ev.error.message || JSON.stringify(ev.error));
      const d = ev.choices?.[0]?.delta?.content;
      if (d) { text += d; onText?.(d); }
      take(ev.usage);
    }
  }
  return { text, usage, cost, notes };
}

async function anthropicChat({ provider, key, model, system, messages, effort, maxTokens, signal, onText }) {
  const official = provider.base === 'https://api.anthropic.com';
  const body = {
    model, max_tokens: maxTokens || 16000, messages: wire(messages, anthropicPart), stream: true,
    // Shared rules sit first and are cached, so cells that reuse them pay less.
    system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
  };
  if (effort && effort !== 'default') body.output_config = { effort };
  const headers = { 'x-api-key': key || '', 'anthropic-version': official ? '2026-10-21' : '2023-06-01' };
  if (official && /^claude-(fable-5|opus-5|sonnet-5-[56])/.test(model)) {
    headers['anthropic-beta'] = 'server-side-fallback-2026-07-01';
    body.fallbacks = 'default';
  }
  const notes = [];
  let res;
  try { res = await post(`${provider.base}/v1/messages`, headers, body, signal); }
  catch (e) {
    if (e.status !== 400 || !body.output_config || !/effort|output_config/i.test(e.message)) throw e;
    delete body.output_config;
    notes.push('This model ignored the thinking level.');
    res = await post(`${provider.base}/v1/messages`, headers, body, signal);
  }
  let text = '', stop = null;
  const usage = { in: 0, out: 0, cached: 0 };
  for await (const ev of sse(res)) {
    if (ev.type === 'error') throw new ApiError(502, ev.error?.message || 'stream error');
    if (ev.type === 'message_start') {
      const u = ev.message?.usage || {};
      usage.cached = u.cache_read_input_tokens || 0;
      usage.in = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + usage.cached;
    }
    if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta') { text += ev.delta.text; onText?.(ev.delta.text); }
    if (ev.type === 'message_delta') { usage.out = ev.usage?.output_tokens || usage.out; stop = ev.delta?.stop_reason || stop; }
  }
  if (stop === 'refusal') notes.push('The model declined this request.');
  if (stop === 'max_tokens') notes.push('Cut off at the length limit.');
  return { text, usage, cost: null, notes };
}

// Google's own format takes every kind of file; the OpenAI-style one does not.
async function geminiChat({ provider, key, model, system, messages, effort, signal, onText }) {
  const body = {
    systemInstruction: { parts: [{ text: system }] },
    contents: messages.map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: Array.isArray(m.content) ? m.content.map(geminiPart) : [{ text: m.content }] })),
  };
  const res = await post(`${provider.nativeBase || GEMINI}/models/${model.replace(/^models\//, '')}:streamGenerateContent?alt=sse`, { 'x-goog-api-key': key || '' }, body, signal);
  let text = '', usage = null;
  for await (const ev of sse(res)) {
    if (ev.error) throw new ApiError(502, ev.error.message);
    const d = (ev.candidates?.[0]?.content?.parts || []).filter((p) => p.text && !p.thought).map((p) => p.text).join('');
    if (d) { text += d; onText?.(d); }
    const u = ev.usageMetadata;
    if (u) usage = { in: u.promptTokenCount || 0, out: (u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0), cached: u.cachedContentTokenCount || 0 };
  }
  const notes = effort && effort !== 'default' ? ['The thinking level is not sent together with files on Gemini.'] : [];
  return { text, usage, cost: null, notes };
}

// Offline stand-in so the whole app can be tried with no key and no spend.
async function demoChat({ system, messages, signal, onText }) {
  const last = messages.at(-1).content;
  const ask = textOf(last);
  const files = Array.isArray(last) ? last.filter((p) => p.type !== 'text').map((p) => `${p.type} ${p.name}`) : [];
  let text;
  if (/Reply with JSON only: \{"pass"/.test(ask)) text = '{"pass": true, "problems": []}';
  else if (/Return a JSON array of/.test(ask)) text = '["First half of the job", "Second half of the job"]';
  else {
    const first = ask.replace(/<[^>]+>|[*_`#>|]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160);
    text = `**Practice answer.** No model was called.\n\nI was asked: _${first}_\n\n- Instructions read: ${ask.split(/\s+/).length} words\n- Shared rules read: ${system.split(/\s+/).length} words\n${files.length ? `- Files received: ${files.join(', ')}\n` : ''}\nPick a real brain for this step to get a real answer.`;
  }
  for (const piece of text.match(/\S+\s*/g) || []) {
    if (signal?.aborted) throw new DOMException('Stopped', 'AbortError');
    onText?.(piece);
    await new Promise((r) => setTimeout(r, 8));
  }
  return { text, usage: { in: Math.ceil((system.length + ask.length) / 4), out: Math.ceil(text.length / 4), cached: 0 }, cost: 0, notes: [] };
}

export function chat(opts) {
  const media = opts.messages.some((m) => Array.isArray(m.content) && m.content.some((p) => p.type !== 'text'));
  const run = media && opts.provider.id === 'google' ? geminiChat : { openai: openaiChat, anthropic: anthropicChat, demo: demoChat }[opts.provider.proto];
  return run(opts);
}

export async function listModels(provider, key, signal) {
  if (provider.proto === 'demo') return { ids: provider.models, modalities: {} };
  const anth = provider.proto === 'anthropic';
  const res = await fetch(anth ? `${provider.base}/v1/models?limit=100` : `${provider.base}/models`, {
    headers: anth ? { 'x-api-key': key || '', 'anthropic-version': '2023-06-01' } : key ? { authorization: `Bearer ${key}` } : {},
    signal: signal || AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new ApiError(res.status, `${res.status} ${(await res.text()).slice(0, 300)}`);
  const j = await res.json();
  const all = j.data || j.models || [];
  const ids = all.map((m) => m.id || m.name).filter(Boolean);
  const modalities = Object.fromEntries(all.filter((m) => m.architecture?.input_modalities).map((m) => [m.id, m.architecture.input_modalities]));
  if (provider.id === 'openrouter') { // embedding models live on their own list there
    const more = await fetch(`${provider.base}/embeddings/models`, { signal: signal || AbortSignal.timeout(15000) }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
    ids.push(...(more?.data || []).map((m) => m.id));
  }
  return { ids: ids.sort(), modalities };
}

// Picture and voice cells. Both return a data: URL so the page never loads remote files.
export async function makeImage({ provider, key, model, prompt, signal }) {
  if (provider.proto !== 'openai') throw new ApiError(400, 'Pictures need an OpenAI-compatible provider.');
  const res = await post(`${provider.base}/images/generations`, key ? { authorization: `Bearer ${key}` } : {}, { model, prompt, n: 1 }, signal);
  const item = (await res.json()).data?.[0];
  if (item?.b64_json) return `data:image/png;base64,${item.b64_json}`;
  if (!item?.url?.startsWith('https://')) throw new ApiError(502, 'No picture came back.');
  const img = await fetch(item.url, { signal });
  const type = img.headers.get('content-type') || 'image/png';
  return `data:${type.startsWith('image/') ? type : 'image/png'};base64,${Buffer.from(await img.arrayBuffer()).toString('base64')}`;
}

export async function makeSpeech({ provider, key, model, text, voice = 'alloy', signal }) {
  if (provider.proto !== 'openai') throw new ApiError(400, 'Voice needs an OpenAI-compatible provider.');
  const res = await post(`${provider.base}/audio/speech`, key ? { authorization: `Bearer ${key}` } : {}, { model, input: text.slice(0, 4000), voice }, signal);
  return `data:audio/mpeg;base64,${Buffer.from(await res.arrayBuffer()).toString('base64')}`;
}

// ---- speech to text ------------------------------------------------------------------------
export async function transcribe({ provider, key, model, file, signal }) {
  if (provider.proto === 'demo') return `Practice mode: no words were really heard in ${file.name}.`;
  if (provider.proto !== 'openai') throw new ApiError(400, `${provider.name} has no speech-to-text here. Pick an OpenAI-compatible provider.`);
  const form = new FormData();
  form.set('file', new Blob([file.data], { type: file.mime }), file.name);
  form.set('model', model);
  const res = await fetch(`${provider.base}/audio/transcriptions`, { method: 'POST', headers: bearer(key), body: form, signal });
  if (!res.ok) throw new ApiError(res.status, `${res.status} ${(await res.text()).slice(0, 400)}`);
  return (await res.json()).text || '';
}

// ---- embeddings ----------------------------------------------------------------------------
// Free word search: words hashed into a vector. No model, no key, works offline.
export function wordVector(text) {
  const v = new Array(512).fill(0);
  for (const word of String(text).toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) || []) {
    const w = word.replace(/(ing|ed|es|s)$/, '') || word;
    let h = 2166136261;
    for (let i = 0; i < w.length; i++) h = Math.imul(h ^ w.charCodeAt(i), 16777619);
    v[(h >>> 0) % 512] += 1;
  }
  const size = Math.hypot(...v) || 1;
  return v.map((x) => x / size);
}

// inputs: strings, or {type, mime, data, name} parts for models that embed pictures and sound.
export async function embed({ provider, key, model, inputs, signal }) {
  const vectors = [];
  let tokens = 0;
  if (provider.proto === 'demo') return { vectors: inputs.map((i) => wordVector(typeof i === 'string' ? i : i.name)), tokens: 0 };
  if (provider.id === 'google' && /embedding-2/.test(model)) {
    const id = `models/${model.replace(/^models\//, '')}`;
    for (let i = 0; i < inputs.length; i += 50) {
      const requests = inputs.slice(i, i + 50).map((x) => ({ model: id, content: { parts: [typeof x === 'string' ? { text: x } : geminiPart(x)] } }));
      const res = await post(`${provider.nativeBase || GEMINI}/${id}:batchEmbedContents`, { 'x-goog-api-key': key || '' }, { requests }, signal);
      vectors.push(...(await res.json()).embeddings.map((e) => e.values));
    }
    return { vectors, tokens };
  }
  if (provider.proto !== 'openai') throw new ApiError(400, `${provider.name} has no embedding models. Pick another provider for this step.`);
  if (inputs.some((x) => typeof x !== 'string')) throw new ApiError(400, 'This embedding model takes words only.');
  for (let i = 0; i < inputs.length; i += 64) {
    const res = await post(`${provider.base}/embeddings`, bearer(key), { model, input: inputs.slice(i, i + 64) }, signal);
    const j = await res.json();
    vectors.push(...[...j.data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0)).map((d) => d.embedding));
    tokens += j.usage?.prompt_tokens || 0;
  }
  return { vectors, tokens };
}
