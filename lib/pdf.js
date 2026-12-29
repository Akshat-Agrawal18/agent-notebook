// Plain text out of a PDF, for brains that cannot read PDFs themselves.
// shortcut: handles Flate streams and ToUnicode fonts; scans and encrypted files give ''.
import { inflateSync } from 'node:zlib';

const nameRef = (dict, key) => Number(new RegExp(`/${key}\\s+(\\d+)\\s+\\d+\\s+R`).exec(dict)?.[1] || 0);

function objectsOf(buf) {
  const src = buf.toString('latin1'), objects = new Map(), re = /(\d+)\s+\d+\s+obj\b/g;
  let m;
  while ((m = re.exec(src))) {
    const start = m.index + m[0].length;
    let end = src.indexOf('endobj', start);
    const s = src.indexOf('stream', start);
    let stream = null, dict;
    if (s !== -1 && (s < end || end === -1)) {
      dict = src.slice(start, s);
      let from = s + 6;
      if (src[from] === '\r') from++;
      if (src[from] === '\n') from++;
      const to = src.indexOf('endstream', from);
      if (to === -1) break;
      stream = buf.subarray(from, to);
      end = src.indexOf('endobj', to);
    } else dict = src.slice(start, end);
    objects.set(Number(m[1]), { dict, stream });
    re.lastIndex = Math.max(re.lastIndex, end);
  }
  return objects;
}

function decode(o) {
  if (!o?.stream) return '';
  if (!/\/Filter/.test(o.dict)) return o.stream.toString('latin1');
  if (!/\/FlateDecode/.test(o.dict) || /\/(DCT|JPX|CCITT|LZW)/.test(o.dict)) return '';
  try { return inflateSync(o.stream, { maxOutputLength: 4e7 }).toString('latin1'); } catch { return ''; }
}

// The "<< ... >>" that follows /key, either inline or in its own object.
function sub(objects, dict, key) {
  const ref = nameRef(dict, key);
  if (ref) return objects.get(ref)?.dict || '';
  const at = dict.search(new RegExp(`/${key}\\s*<<`));
  if (at === -1) return '';
  const open = dict.indexOf('<<', at);
  let depth = 0;
  for (let i = open; i < dict.length - 1; i++) {
    if (dict[i] === '<' && dict[i + 1] === '<') { depth++; i++; }
    else if (dict[i] === '>' && dict[i + 1] === '>') { depth--; i++; if (!depth) return dict.slice(open, i + 1); }
  }
  return '';
}

const utf16 = (hex) => (hex.match(/.{1,4}/g) || []).map((h) => String.fromCharCode(parseInt(h, 16))).join('');

function cmapOf(text) {
  if (!text) return null;
  const map = new Map();
  const bytes = (/begincodespacerange\s*<([0-9a-f]+)>/i.exec(text)?.[1].length || 4) / 2;
  for (const [, block] of text.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const [, a, b] of block.matchAll(/<([0-9a-f]+)>\s*<([0-9a-f]*)>/gi)) map.set(parseInt(a, 16), utf16(b));
  }
  for (const [, block] of text.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    for (const [, lo, hi, one, many] of block.matchAll(/<([0-9a-f]+)>\s*<([0-9a-f]+)>\s*(?:<([0-9a-f]+)>|\[([^\]]*)\])/gi)) {
      const from = parseInt(lo, 16), to = Math.min(parseInt(hi, 16), from + 65535);
      const list = many ? [...many.matchAll(/<([0-9a-f]*)>/gi)].map((x) => utf16(x[1])) : null;
      for (let c = from; c <= to; c++) {
        if (list) map.set(c, list[c - from] || '');
        else { const base = utf16(one); map.set(c, base.slice(0, -1) + String.fromCharCode(base.charCodeAt(base.length - 1) + c - from)); }
      }
    }
  }
  return { map, bytes };
}

function fontsOf(objects, resources) {
  const fonts = new Map();
  for (const [, name, ref] of sub(objects, resources, 'Font').matchAll(/\/([^\s/<>[\]]+)\s+(\d+)\s+\d+\s+R/g)) {
    const font = objects.get(Number(ref))?.dict || '';
    const cmap = cmapOf(decode(objects.get(nameRef(font, 'ToUnicode'))));
    fonts.set(name, cmap || (/\/Type0/.test(font) ? { map: new Map(), bytes: 2 } : null));
  }
  return fonts;
}

const TOKEN = /\(((?:\\[\s\S]|[^\\()]|\((?:\\[\s\S]|[^\\()])*\))*)\)|<<|>>|<([0-9a-f\s]*)>|(\[)|(\])|\/([^\s/<>[\]()]*)|([-+]?\d*\.?\d+)|(BI\b[\s\S]*?\bEI\b)|([A-Za-z'"*]+)/gi;
const ESC = { n: '\n', r: '\r', t: '\t', b: '', f: '' };
const unescape = (s) => s.replace(/\\(\d{1,3}|\r\n|[\s\S])/g, (_, c) => (/^\d/.test(c) ? String.fromCharCode(parseInt(c, 8)) : /^[\r\n]/.test(c) ? '' : ESC[c] ?? c));

function show(raw, font) {
  if (!font) return raw;
  let out = '';
  for (let i = 0; i < raw.length; i += font.bytes) {
    let code = 0;
    for (let j = 0; j < font.bytes; j++) code = code * 256 + (raw.charCodeAt(i + j) || 0);
    out += font.map.get(code) ?? '';
  }
  return out;
}

function textOf(content, fonts) {
  let out = '', font = null, stack = [], array = null, lineY = null;
  const nl = () => { if (out && !out.endsWith('\n')) out += '\n'; };
  for (const m of content.matchAll(TOKEN)) {
    const [, lit, hex, open, close, name, number, , op] = m;
    const push = (v) => (array || stack).push(v);
    if (lit !== undefined) push({ s: unescape(lit) });
    else if (hex !== undefined) push({ s: (hex.replace(/\s/g, '').match(/.{1,2}/g) || []).map((h) => String.fromCharCode(parseInt(h.padEnd(2, '0'), 16))).join('') });
    else if (open) array = [];
    else if (close) { stack.push(array || []); array = null; }
    else if (name !== undefined) push({ name });
    else if (number !== undefined) push(Number(number));
    else if (op) {
      const last = stack.at(-1);
      if (op === 'Tf') font = fonts.get(stack.at(-2)?.name) ?? null;
      else if (op === 'Tj' && last?.s !== undefined) out += show(last.s, font);
      else if ((op === "'" || op === '"') && last?.s !== undefined) { nl(); out += show(last.s, font); }
      else if (op === 'TJ' && Array.isArray(last)) for (const part of last) { if (typeof part === 'number') { if (part < -180) out += ' '; } else if (part.s !== undefined) out += show(part.s, font); }
      else if (op === 'T*') nl();
      else if ((op === 'Td' || op === 'TD') && last !== 0) nl();
      else if (op === 'Tm') { if (lineY !== null && Math.abs(last - lineY) > 2) nl(); lineY = last; }
      stack = [];
    }
  }
  return out;
}

export function pdfText(buf) {
  if (/\/Encrypt\s+\d+\s+\d+\s+R/.test(buf.toString('latin1'))) return '';
  const objects = objectsOf(buf);
  for (const o of [...objects.values()]) {
    if (!/\/Type\s*\/ObjStm/.test(o.dict)) continue;
    const data = decode(o), first = Number(/\/First\s+(\d+)/.exec(o.dict)?.[1]);
    const head = (data.slice(0, first).match(/\d+/g) || []).map(Number);
    for (let i = 0; i + 1 < head.length; i += 2) {
      if (!objects.has(head[i])) objects.set(head[i], { dict: data.slice(first + head[i + 1], i + 3 < head.length ? first + head[i + 3] : undefined), stream: null });
    }
  }
  const pages = [];
  const walk = (id, resources, seen = new Set()) => {
    const o = objects.get(id);
    if (!o || seen.has(id) || pages.length > 2000) return;
    seen.add(id);
    const own = sub(objects, o.dict, 'Resources') || resources;
    const kids = /\/Kids\s*\[([^\]]*)\]/.exec(o.dict)?.[1];
    if (kids !== undefined) for (const [, k] of kids.matchAll(/(\d+)\s+\d+\s+R/g)) walk(Number(k), own, seen);
    else pages.push({ dict: o.dict, resources: own });
  };
  const root = [...objects].find(([, o]) => /\/Type\s*\/Pages\b/.test(o.dict) && !/\/Parent\b/.test(o.dict));
  if (root) walk(root[0], '');
  const text = pages.map(({ dict, resources }) => {
    let list = /\/Contents\s*\[([^\]]*)\]/.exec(dict)?.[1];
    if (list === undefined) {
      const one = nameRef(dict, 'Contents');
      list = one && !objects.get(one)?.stream ? objects.get(one)?.dict || '' : `${one} 0 R`;
    }
    const content = [...list.matchAll(/(\d+)\s+\d+\s+R/g)].map(([, r]) => decode(objects.get(Number(r)))).join('\n');
    return textOf(content, fontsOf(objects, resources));
  }).join('\n\n').replace(/[^\S\n]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  // Mostly unreadable symbols means the fonts could not be decoded: better to say nothing.
  const readable = (text.match(/[\p{L}\p{N}\p{P}\s]/gu) || []).length;
  return text && readable / text.length > 0.85 ? text : '';
}
