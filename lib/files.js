// Uploads: what kind of thing a file is, and free local ways to turn documents into text.
import { inflateRawSync } from 'node:zlib';
import { pdfText } from './pdf.js';

export const MAX_BYTES = 50e6;
const has = (buf, at, str) => buf.toString('latin1', at, at + str.length) === str;

export function kindOf(name, buf) {
  const ext = (/\.([a-z0-9]+)$/i.exec(name)?.[1] || '').toLowerCase();
  const is = (kind, mime) => ({ kind, mime });
  if (has(buf, 0, '\x89PNG')) return is('image', 'image/png');
  if (has(buf, 0, '\xff\xd8\xff')) return is('image', 'image/jpeg');
  if (has(buf, 0, 'GIF8')) return is('image', 'image/gif');
  if (has(buf, 0, 'RIFF') && has(buf, 8, 'WEBP')) return is('image', 'image/webp');
  if (has(buf, 0, '%PDF')) return is('pdf', 'application/pdf');
  if (has(buf, 0, 'RIFF') && has(buf, 8, 'WAVE')) return is('audio', 'audio/wav');
  if (has(buf, 0, 'ID3') || (ext === 'mp3' && buf[0] === 0xff)) return is('audio', 'audio/mpeg');
  if (has(buf, 0, 'OggS')) return is('audio', 'audio/ogg');
  if (has(buf, 0, 'fLaC')) return is('audio', 'audio/flac');
  if (has(buf, 4, 'ftyp')) return has(buf, 8, 'M4A') || ext === 'm4a' ? is('audio', 'audio/mp4') : is('video', ext === 'mov' ? 'video/quicktime' : 'video/mp4');
  if (has(buf, 0, '\x1a\x45\xdf\xa3')) return ext === 'weba' ? is('audio', 'audio/webm') : is('video', 'video/webm');
  if (has(buf, 0, 'PK\x03\x04') && ['docx', 'xlsx', 'pptx'].includes(ext)) return is('doc', `application/vnd.openxmlformats.${ext}`);
  const head = buf.subarray(0, 8000);
  if (!head.includes(0) && (head.toString('utf8').match(/\ufffd/g) || []).length < 4) return is('text', 'text/plain');
  return is('other', 'application/octet-stream');
}

function unzip(buf) {
  const end = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const files = new Map();
  if (end < 0) return files;
  let at = buf.readUInt32LE(end + 16);
  for (let i = 0; i < buf.readUInt16LE(end + 10) && buf.readUInt32LE(at) === 0x02014b50; i++) {
    const method = buf.readUInt16LE(at + 10), size = buf.readUInt32LE(at + 20), n = buf.readUInt16LE(at + 28), local = buf.readUInt32LE(at + 42);
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const raw = buf.subarray(start, start + size);
    files.set(buf.toString('utf8', at + 46, at + 46 + n), () => (method === 8 ? inflateRawSync(raw, { maxOutputLength: 3e7 }) : raw).toString('utf8'));
    at += 46 + n + buf.readUInt16LE(at + 30) + buf.readUInt16LE(at + 32);
  }
  return files;
}

const plain = (xml) => xml.replace(/<[^>]+>/g, '').replace(/&(lt|gt|amp|quot|apos);/g, (_, e) => ({ lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" }[e])).replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)));
const numbered = (files, re) => [...files.keys()].filter((k) => re.test(k)).sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0]));

function officeText(buf) {
  const files = unzip(buf);
  if (files.has('word/document.xml')) return plain(files.get('word/document.xml')().replace(/<\/w:p>|<w:br\/>/g, '\n').replace(/<w:tab\/>/g, '\t')).trim();
  const slides = numbered(files, /^ppt\/slides\/slide\d+\.xml$/);
  if (slides.length) return slides.map((k, i) => `Slide ${i + 1}:\n${plain(files.get(k)().replace(/<\/a:p>/g, '\n')).trim()}`).join('\n\n');
  const shared = [...(files.get('xl/sharedStrings.xml')?.() || '').matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => plain(m[1]));
  return numbered(files, /^xl\/worksheets\/sheet\d+\.xml$/).map((k, i) => `Sheet ${i + 1}:\n${[...files.get(k)().matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)].map(([, row]) =>
    [...row.matchAll(/<c([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)].map(([, attrs, inner = '']) => {
      const v = /<v>([\s\S]*?)<\/v>/.exec(inner)?.[1];
      return /t="s"/.test(attrs) ? shared[Number(v)] ?? '' : plain(v ?? inner);
    }).join('\t')).join('\n')}`).join('\n\n');
}

// Text for text, documents and PDFs; '' when there is none to be had.
export function textFrom(kind, buf) {
  try {
    if (kind === 'text') return buf.toString('utf8');
    if (kind === 'doc') return officeText(buf);
    if (kind === 'pdf') return pdfText(buf);
  } catch { /* damaged file */ }
  return '';
}

export function safeName(name) {
  const clean = String(name).split(/[\\/]/).pop().replace(/[^\p{L}\p{N} ._-]/gu, '_').replace(/^\.+/, '').slice(-80).trim();
  return clean || 'file';
}
