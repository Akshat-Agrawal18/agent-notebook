// Turn what the user drops in into shapes models understand, using only the browser. Nothing leaves this computer here.
const toBlob = (canvas, type, quality) => new Promise((res, rej) => canvas.toBlob((b) => (b ? res(b) : rej(new Error('Could not convert that picture.'))), type, quality));
const stem = (name) => name.replace(/\.[^.]*$/, '');

function drawn(source, width, height, max) {
  const scale = Math.min(1, max / Math.max(width, height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  canvas.getContext('2d').drawImage(source, 0, 0, canvas.width, canvas.height);
  return canvas;
}

// Huge or unusual pictures are shrunk or converted; ordinary ones go as they are.
async function picture(file) {
  let bitmap;
  try { bitmap = await createImageBitmap(file); } catch { return [file, file.name]; }
  const usual = /^image\/(png|jpeg|gif|webp)$/.test(file.type);
  if (usual && file.size <= 4e6 && Math.max(bitmap.width, bitmap.height) <= 2048) return [file, file.name];
  const type = file.type === 'image/png' && file.size < 2e6 ? 'image/png' : 'image/jpeg';
  return [await toBlob(drawn(bitmap, bitmap.width, bitmap.height, 2048), type, 0.88), `${stem(file.name)}.${type === 'image/png' ? 'png' : 'jpg'}`];
}

// 16 kHz mono WAV: every speech model reads it.
export async function wav(blob) {
  const ctx = new AudioContext();
  try {
    const sound = await ctx.decodeAudioData(await blob.arrayBuffer());
    const rate = 16000;
    const off = new OfflineAudioContext(1, Math.max(1, Math.ceil(sound.duration * rate)), rate);
    const src = off.createBufferSource();
    src.buffer = sound;
    src.connect(off.destination);
    src.start();
    const samples = (await off.startRendering()).getChannelData(0);
    const view = new DataView(new ArrayBuffer(44 + samples.length * 2));
    const word = (at, text) => [...text].forEach((c, i) => view.setUint8(at + i, c.charCodeAt(0)));
    word(0, 'RIFF'); view.setUint32(4, 36 + samples.length * 2, true); word(8, 'WAVE'); word(12, 'fmt ');
    view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
    view.setUint32(24, rate, true); view.setUint32(28, rate * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
    word(36, 'data'); view.setUint32(40, samples.length * 2, true);
    samples.forEach((s, i) => view.setInt16(44 + i * 2, Math.max(-1, Math.min(1, s)) * 0x7fff, true));
    return new Blob([view.buffer], { type: 'audio/wav' });
  } finally { ctx.close(); }
}

// A few stills, so brains that see pictures but not video still get something.
async function frames(file, count = 6) {
  const video = document.createElement('video');
  video.muted = true;
  video.preload = 'auto';
  video.src = URL.createObjectURL(file);
  const wait = (event) => new Promise((res, rej) => {
    const timer = setTimeout(() => rej(new Error('timeout')), 8000);
    video.addEventListener(event, () => { clearTimeout(timer); res(); }, { once: true });
    video.addEventListener('error', () => { clearTimeout(timer); rej(new Error('unreadable')); }, { once: true });
  });
  const shots = [];
  try {
    await wait('loadeddata');
    if (!Number.isFinite(video.duration)) { // screen recordings often don't say how long they are until asked for the end
      const seeked = wait('seeked'); video.currentTime = 1e7; await seeked;
    }
    const length = Number.isFinite(video.duration) ? video.duration : 0;
    for (let i = 0; i < count; i++) {
      const at = (length * (i + 0.5)) / count;
      if (Math.abs(video.currentTime - at) > 0.01) { const seeked = wait('seeked'); video.currentTime = at; await seeked; }
      shots.push(await toBlob(drawn(video, video.videoWidth || 640, video.videoHeight || 360, 1024), 'image/jpeg', 0.8));
      if (!length) break;
    }
  } catch { /* this browser cannot read that video: send it as it is */ }
  URL.revokeObjectURL(video.src);
  return shots;
}

// Returns [{blob, name}] to upload; stills come after the file they belong to.
export async function prepare(file) {
  const type = file.type || '';
  if (type.startsWith('image/') && type !== 'image/svg+xml') { const [blob, name] = await picture(file); return [{ blob, name }]; }
  if (type.startsWith('audio/') && !/(mpeg|mp3|wav)/.test(type)) {
    try { return [{ blob: await wav(file), name: `${stem(file.name)}.wav` }]; } catch { return [{ blob: file, name: file.name }]; }
  }
  if (type.startsWith('video/')) return [{ blob: file, name: file.name }, ...(await frames(file)).map((blob, i) => ({ blob, name: `${stem(file.name)}-still-${i + 1}.jpg`, still: true }))];
  return [{ blob: file, name: file.name }];
}
