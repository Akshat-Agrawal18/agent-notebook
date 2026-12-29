// What each brain can take in. One source of truth for the server and the page.
export const KINDS = { text: 'words', image: 'pictures', audio: 'sound', video: 'video', pdf: 'PDFs' };
const ALL = Object.keys(KINDS);

// Some models are a different job altogether; the name is how providers tell them apart.
export function modelJob(model = '') {
  if (/embed/i.test(model)) return 'embed';
  if (/whisper|transcri|(^|[-_/])stt\b/i.test(model)) return 'transcribe';
  if (/(^|[-_/])tts\b|text-to-speech/i.test(model)) return 'voice';
  if (/dall-e|gpt-image|imagen|flux|stable-diffusion|sdxl/i.test(model)) return 'image';
  return 'chat';
}

function modelTakes(provider, model = '') {
  const job = modelJob(model);
  if (provider === 'demo') return ALL;
  if (job === 'transcribe') return ['audio'];
  if (job === 'embed') return /embedding-2|multimodal/i.test(model) ? ALL : ['text'];
  if (job === 'voice' || job === 'image') return ['text'];
  if (provider === 'anthropic' || /claude/i.test(model)) return ['text', 'image', 'pdf'];
  if (provider === 'google') return ALL;
  if (/audio/i.test(model)) return ['text', 'audio'];
  if (/(^|\/)(gpt-4o|gpt-4\.1|gpt-4-turbo|gpt-5|gpt-6|o[1-9])/i.test(model)) return ['text', 'image', 'pdf'];
  if (/vision|llava|multimodal|omni|pixtral|gemini|grok-4|llama-?4|gemma-?[34]|minicpm-v|[-_.]vl\b|\bvl[-_.]/i.test(model)) return ['text', 'image'];
  return ['text'];
}

// override: what the user ticked. listed: what the provider's model list says (OpenRouter does).
export function takes({ provider, model, harness = 'api', perm = 'read', override, listed }) {
  if (harness === 'api') {
    if (override?.length) return ALL.filter((k) => override.includes(k));
    if (listed?.length && provider !== 'demo') return ALL.filter((k) => listed.includes(k) || (k === 'pdf' && listed.includes('file')));
    return modelTakes(provider, model);
  }
  if (perm === 'full') return ALL; // it can open anything with its own tools
  if (harness === 'gemini') return ['text', 'image', 'audio', 'pdf']; // its read_file tool opens these
  if (harness === 'claude') return ['text', 'image', 'pdf'];
  if (harness === 'codex') return ['text', 'image'];
  if (harness === 'opencode') return provider ? modelTakes(provider, model) : ['text', 'image', 'pdf'];
  return ['text'];
}
