import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import path from 'node:path';
import { parseXmltv } from './epg.js';
import { countryOf } from './public/names.js';
import { logoIndex, findLogo } from './logos.js';
import { mediaInfo, convert, keyframe, subtitleText } from './media.js';

const PORT = Number(process.env.PORT) || 8420;
const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_UA = 'VLC/3.0.20 LibVLC/3.0.20'; // many providers reject browser user agents
const TYPES = { html: 'text/html', js: 'text/javascript', css: 'text/css', m3u: 'text/plain', txt: 'text/plain', jpg: 'image/jpeg', png: 'image/png', woff2: 'font/woff2' };
const FONT = 'node_modules/@fontsource-variable/red-hat-display/files/red-hat-display-';
const VENDOR = {
  '/vendor/hls.js': 'node_modules/hls.js/dist/hls.min.js',
  '/vendor/mpegts.js': 'node_modules/mpegts.js/dist/mpegts.js',
  '/vendor/font.woff2': FONT + 'latin-wght-normal.woff2',
  '/vendor/font-ext.woff2': FONT + 'latin-ext-wght-normal.woff2',
};
/** Only plain names are served, so a path can never climb out of public/. */
function staticFile(pathname) {
  if (pathname === '/') return 'public/index.html';
  return VENDOR[pathname] || (/^(\/[\w-]+){1,2}\.\w+$/.test(pathname) ? 'public' + pathname : null);
}

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

async function upstream(params, { signal, range } = {}) {
  let url;
  try { url = new URL(params.get('url')); } catch { throw new HttpError(400, 'That is not a valid URL'); }
  if (!/^https?:$/.test(url.protocol)) throw new HttpError(400, `${url.protocol}// links are not supported`);
  const headers = { 'user-agent': params.get('ua') || DEFAULT_UA, 'accept-encoding': 'identity' };
  if (params.get('ref')) headers.referer = params.get('ref');
  if (range) headers.range = range;
  // fetch() refuses URLs with embedded credentials, so send them as a header
  if (url.username) {
    headers.authorization = 'Basic ' + Buffer.from(
      `${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`).toString('base64');
    url.username = url.password = '';
  }
  // Time out only the connection; live streams stay open indefinitely
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 20000);
  try {
    const signals = signal ? [signal, ctl.signal] : [ctl.signal];
    const res = await fetch(url, { headers, signal: AbortSignal.any(signals) });
    if (!res.ok) {
      res.body?.cancel().catch(() => {});
      throw new HttpError(502, `The provider answered with error ${res.status}`);
    }
    return res;
  } catch (e) {
    if (e instanceof HttpError) throw e;
    if (ctl.signal.aborted) throw new HttpError(504, 'The provider did not respond in time');
    throw new HttpError(502, `Could not reach the provider (${e.cause?.code || e.message})`);
  } finally { clearTimeout(timer); }
}

/** Point every URI in an HLS playlist back at this proxy. */
export function rewriteHls(text, base, params) {
  const wrap = uri => {
    let abs;
    try { abs = new URL(uri, base); } catch { return uri; }
    if (!/^https?:$/.test(abs.protocol)) return uri;
    const q = new URLSearchParams({ url: abs.href });
    for (const k of ['ua', 'ref']) if (params.get(k)) q.set(k, params.get(k));
    return `/proxy?${q}`;
  };
  return text.split(/\r?\n/).map(line => {
    const t = line.trim();
    if (!t) return line;
    if (t[0] === '#') return line.replace(/URI="([^"]+)"/g, (_, u) => `URI="${wrap(u)}"`);
    return wrap(t);
  }).join('\n');
}

const isPlaylist = buf => /^\uFEFF?\s*#EXTM3U/.test(new TextDecoder('utf-8', { ignoreBOM: true }).decode(buf.subarray(0, 64)));

async function proxy(req, res, params) {
  const ctl = new AbortController();
  res.on('close', () => ctl.abort());
  const up = await upstream(params, { signal: ctl.signal, range: req.headers.range });
  const reader = up.body?.getReader();
  const first = reader ? await reader.read() : { done: true };
  const rest = async function* () {
    if (first.done) return;
    yield first.value;
    for (let n; !(n = await reader.read()).done;) yield n.value;
  };
  // Upstream content shares our origin, so never let it run as a page
  const headers = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'content-security-policy': 'sandbox' };

  if (!first.done && !params.has('raw') && isPlaylist(first.value)) {
    const parts = [];
    for await (const c of rest()) parts.push(c);
    res.writeHead(200, { ...headers, 'content-type': 'application/vnd.apple.mpegurl' });
    return res.end(rewriteHls(Buffer.concat(parts).toString('utf8').replace(/^\uFEFF/, ''), up.url, params));
  }
  for (const h of ['content-type', 'content-range', 'accept-ranges']) {
    if (up.headers.get(h)) headers[h] = up.headers.get(h);
  }
  if (up.headers.get('content-length') && !up.headers.get('content-encoding')) {
    headers['content-length'] = up.headers.get('content-length');
  }
  res.writeHead(up.status, headers);
  await pipeline(Readable.from(rest(), { objectMode: false }), res);
}

/** Work out what an extension-less stream URL actually contains. */
async function probe(params) {
  const up = await upstream(params);
  const reader = up.body.getReader();
  const { value = new Uint8Array() } = await reader.read();
  reader.cancel().catch(() => {});
  if (isPlaylist(value)) return 'hls';
  if (value[0] === 0x47) return 'mpegts';
  if (value[0] === 0x46 && value[1] === 0x4c && value[2] === 0x56) return 'flv';
  return /mp2t|mpegts/i.test(up.headers.get('content-type') || '') ? 'mpegts' : 'native';
}

const guides = new Map(); // url -> { at, guide: Promise }
function getGuide(url, rememberFailure) {
  const hit = guides.get(url);
  if (hit && Date.now() - hit.at < 3 * 3600e3) return hit.guide;
  const guide = upstream(new URLSearchParams({ url })).then(up => parseXmltv(up.body));
  guides.set(url, { at: Date.now(), guide });
  guide.catch(() => { if (!rememberFailure) guides.delete(url); });
  return guide;
}

/** The provider's guide first, then a public guide for the channel's country. */
async function schedules(url, channels) {
  let failed = !url;
  const own = url ? await getGuide(url).catch(() => { failed = true; return null; }) : null;
  const lists = channels.map(c => own?.lookup(c.id, c.name) || []);
  const byCountry = Map.groupBy(channels.keys().filter(i => !lists[i].length), i => (countryOf(channels[i].name) || countryOf(channels[i].cat)).toLowerCase());
  await Promise.all([...byCountry].map(async ([cc, rows]) => {
    if (!cc) return;
    const guide = await getGuide(`https://iptv-epg.org/files/epg-${cc}.xml.gz`, true).catch(() => null);
    if (guide) for (const i of rows) lists[i] = guide.lookup('', channels[i].name);
  }));
  return { lists, failed };
}

async function readJson(req) {
  let body = '';
  for await (const c of req) if ((body += c).length > 1e6) throw new HttpError(413, 'Request too large');
  try { return JSON.parse(body); } catch { throw new HttpError(400, 'Invalid request'); }
}

export const server = http.createServer(async (req, res) => {
  const json = (status, data) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(data));
  };
  try {
    // Only our own page may use the proxy, not other sites open in the browser
    const port = server.address().port;
    if (![`localhost:${port}`, `127.0.0.1:${port}`].includes(req.headers.host)
      || ['cross-site', 'same-site'].includes(req.headers['sec-fetch-site']) && req.url !== '/') {
      throw new HttpError(403, 'Forbidden');
    }
    const { pathname, searchParams } = new URL(req.url, 'http://localhost');
    if (pathname === '/proxy') return await proxy(req, res, searchParams);
    if (pathname === '/api/media') return json(200, await mediaInfo(searchParams));
    if (pathname === '/api/keyframe') return json(200, { t: await keyframe(searchParams) });
    if (pathname === '/api/subs') return json(200, { text: subtitleText(searchParams.get('id'), Number(searchParams.get('from')) || 0) });
    if (pathname === '/convert') return await convert(res, searchParams);
    if (pathname === '/api/probe') return json(200, { type: await probe(searchParams) });
    if (pathname === '/api/epg' && req.method === 'POST') {
      const { url, channels } = await readJson(req);
      return json(200, await schedules(url, channels || []));
    }
    if (pathname === '/api/logos' && req.method === 'POST') {
      const { channels } = await readJson(req);
      const index = await logoIndex();
      return json(200, (channels || []).map(c => findLogo(index, c.name, c.cat)));
    }
    const file = staticFile(pathname);
    const type = TYPES[file?.split('.').pop()];
    const data = type && await readFile(path.join(ROOT, file)).catch(() => null);
    if (!data) throw new HttpError(404, 'Not found');
    res.writeHead(200, { 'content-type': /^text/.test(type) ? `${type}; charset=utf-8` : type, 'cache-control': 'no-cache' });
    res.end(data);
  } catch (e) {
    if (res.headersSent || res.destroyed) return res.destroy();
    json(e.status || 500, { error: e.message });
  }
});

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const url = `http://localhost:${PORT}`;
  const open = () => {
    if (!process.argv.includes('--open')) return;
    const [cmd, args] = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]]
      : [process.platform === 'darwin' ? 'open' : 'xdg-open', [url]];
    spawn(cmd, args, { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
  };
  server.on('error', e => {
    if (e.code !== 'EADDRINUSE') throw e;
    console.log(`Port ${PORT} is in use. The player may already be running at ${url}`);
    open();
  });
  server.listen(PORT, '127.0.0.1', () => {
    console.log(`IPTV player running at ${url}\nKeep this window open while you watch. Press Ctrl+C to stop.`);
    open();
  });
}
