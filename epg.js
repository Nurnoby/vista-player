// Streaming XMLTV reader. Guides can be 100 MB+, so only a time window is kept.
import zlib from 'node:zlib';
import { Readable } from 'node:stream';
import { nameKeys } from './public/names.js';

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decode = s => s
  .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
  .replace(/&(#x[\da-f]+|#\d+|\w+);/gi, (m, e) => {
    if (e[0] !== '#') return ENT[e] ?? m;
    const n = /^#x/i.test(e) ? parseInt(e.slice(2), 16) : +e.slice(1);
    return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
  }).trim();

export function parseTime(s) {
  const m = /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)?\s*(?:([+-])(\d\d):?(\d\d))?/.exec(s || '');
  if (!m) return NaN;
  const offset = m[7] ? (m[7] === '-' ? -1 : 1) * (+m[8] * 60 + +m[9]) : 0;
  return Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0)) - offset * 60000;
}

const attr = (s, name) => {
  const m = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(s);
  return m ? decode(m[1] ?? m[2]) : '';
};
const child = (s, name) => {
  const m = new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)</${name}>`).exec(s);
  return m ? decode(m[1]) : '';
};

/** @param chunks async iterable of Uint8Array (plain or gzipped XML) */
export async function parseXmltv(chunks, now = Date.now(), hours = 24) {
  const programmes = new Map(); // lower-case channel id -> [{start, stop, title, desc}]
  const strict = new Map(), loose = new Map(); // simplified display name -> channel ids
  const until = now + hours * 3600e3;

  const it = chunks[Symbol.asyncIterator]();
  const first = await it.next();
  const all = (async function* () {
    if (first.done) return;
    yield first.value;
    for (let n; !(n = await it.next()).done;) yield n.value;
  })();
  let source = Readable.from(all, { objectMode: false });
  if (first.value?.[0] === 0x1f && first.value?.[1] === 0x8b) {
    const gunzip = zlib.createGunzip();
    source.on('error', e => gunzip.destroy(e));
    source = source.pipe(gunzip);
  }

  const text = new TextDecoder();
  let buf = '';
  for await (const chunk of source) {
    buf += text.decode(chunk, { stream: true });
    const re = /<(channel|programme)\b([^>]*)>([\s\S]*?)<\/\1>/g;
    let end = 0;
    for (let m; (m = re.exec(buf));) {
      end = re.lastIndex;
      const [, tag, attrs, body] = m;
      if (tag === 'channel') {
        const id = attr(attrs, 'id').toLowerCase();
        for (const n of body.matchAll(/<display-name\b[^>]*>([\s\S]*?)<\/display-name>/g)) {
          const k = nameKeys(decode(n[1]));
          for (const [map, key] of [[strict, k.strict], [loose, k.loose]]) if (key) map.set(key, (map.get(key) || new Set()).add(id));
        }
        continue;
      }
      const start = parseTime(attr(attrs, 'start'));
      const stop = parseTime(attr(attrs, 'stop'));
      if (!(stop > now && start < until)) continue;
      const id = attr(attrs, 'channel').toLowerCase();
      if (!programmes.has(id)) programmes.set(id, []);
      programmes.get(id).push({ start, stop, title: child(body, 'title'), desc: child(body, 'desc') });
    }
    if (end) buf = buf.slice(end);
    if (buf.length > 20e6) throw new Error('This does not look like an XMLTV guide');
  }
  for (const list of programmes.values()) list.sort((a, b) => a.start - b.start);
  return {
    lookup(id, name) {
      const own = programmes.get((id || '').toLowerCase());
      if (own) return own;
      const k = nameKeys(name), withData = ids => [...ids || []].filter(i => programmes.has(i));
      const exact = withData(strict.get(k.strict));
      if (exact.length) return programmes.get(exact[0]);
      const near = withData(loose.get(k.loose)); // a rough match must be the only one
      return near.length === 1 ? programmes.get(near[0]) : [];
    },
  };
}
