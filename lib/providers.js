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

async function openaiChat({ provider, key, model, system, messages, effort, maxTokens, signal, onText }) {
  const body = { model, messages: [{ role: 'system', content: system }, ...messages], stream: true, stream_options: { include_usage: true } };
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
    model, max_tokens: maxTokens || 16000, messages, stream: true,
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

// Offline stand-in so the whole app can be tried with no key and no spend.
async function demoChat({ system, messages, signal, onText }) {
  const ask = messages.at(-1).content;
  let text;
  if (/Reply with JSON only: \{"pass"/.test(ask)) text = '{"pass": true, "problems": []}';
  else if (/Return a JSON array of/.test(ask)) text = '["First half of the job", "Second half of the job"]';
  else {
    const first = ask.replace(/<[^>]+>|[*_`#>|]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160);
    text = `**Practice answer.** No model was called.\n\nI was asked: _${first}_\n\n- Instructions read: ${ask.split(/\s+/).length} words\n- Shared rules read: ${system.split(/\s+/).length} words\n\nPick a real brain for this step to get a real answer.`;
  }
  for (const piece of text.match(/\S+\s*/g) || []) {
    if (signal?.aborted) throw new DOMException('Stopped', 'AbortError');
    onText?.(piece);
    await new Promise((r) => setTimeout(r, 8));
  }
  return { text, usage: { in: Math.ceil((system.length + ask.length) / 4), out: Math.ceil(text.length / 4), cached: 0 }, cost: 0, notes: [] };
}

export function chat(opts) {
  const run = { openai: openaiChat, anthropic: anthropicChat, demo: demoChat }[opts.provider.proto];
  return run(opts);
}

export async function listModels(provider, key, signal) {
  if (provider.proto === 'demo') return provider.models;
  const anth = provider.proto === 'anthropic';
  const res = await fetch(anth ? `${provider.base}/v1/models?limit=100` : `${provider.base}/models`, {
    headers: anth ? { 'x-api-key': key || '', 'anthropic-version': '2023-06-01' } : key ? { authorization: `Bearer ${key}` } : {},
    signal: signal || AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new ApiError(res.status, `${res.status} ${(await res.text()).slice(0, 300)}`);
  const j = await res.json();
  return (j.data || j.models || []).map((m) => m.id || m.name).filter(Boolean).sort();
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
