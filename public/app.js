import { h, icon, store, settings, saveSettings, request, sourceQuery, duration, runtime, clock, toast } from './ui.js';
import * as C from './catalog.js';
import { groupCategories, tidy } from './categories.js';
import { createPlayer } from './player.js';
import { nameKeys, countryOf, plainName } from './names.js';

const $ = id => document.getElementById(id);
const EMPTY = { live: [], movies: [], series: [], cats: { live: [], movies: [], series: [] }, epg: '' };
let servers = [], server = null, full = EMPTY, lib = EMPTY, unlocked = false, busy = '';
const health = new Map(); // pid -> { state: 'on' | 'off' | '', text }

/* ================= storage ================= */
const db = new Promise((ok, no) => {
  const r = indexedDB.open('iptv', 2);
  r.onupgradeneeded = () => {
    for (const s of ['playlists', 'catalogs']) if (!r.result.objectStoreNames.contains(s)) r.result.createObjectStore(s, { keyPath: 'pid' });
  };
  r.onsuccess = () => ok(r.result);
  r.onerror = () => no(r.error);
});
async function idb(name, mode, fn) {
  const tx = (await db).transaction(name, mode);
  const req = fn(tx.objectStore(name));
  return new Promise((ok, no) => { tx.oncomplete = () => ok(req.result); tx.onerror = tx.onabort = () => no(tx.error); });
}
const KEEP = ['kind', 'id', 'name', 'year', 'img', 'backdrop', 'cat', 'url', 'ua', 'ref', 'ext', 'season', 'episode', 'seriesId', 'seriesName', 'epgId', 'rating'];
const slim = i => Object.fromEntries(KEEP.filter(k => i[k]).map(k => [k, i[k]]));
const keyOf = i => `${i.kind}:${i.id}`;

const myList = {
  all: () => store.get(`list:${server?.pid}`, []),
  has: i => myList.keys.has(keyOf(i)),
  keys: new Set(),
  sync() { this.keys = new Set(this.all().map(keyOf)); },
  toggle(i, where = 'My List') {
    const k = keyOf(i), had = this.keys.has(k);
    store.set(`list:${server.pid}`, had ? this.all().filter(x => keyOf(x) !== k) : [slim(i), ...this.all()]);
    this.sync();
    toast(had ? `Removed from ${where}` : `Added to ${where}`);
  },
};
const progress = {
  data: {},
  sync() { this.data = store.get(`progress:${server?.pid}`, {}); },
  get(i) { return this.data[keyOf(i)]; },
  ratio(i) { const p = this.get(i); return p ? (p.done ? 1 : p.t / p.d) : 0; },
  save(i, t, d) {
    if (t < 15 && !this.get(i)) return;
    this.data[keyOf(i)] = { item: slim(i), t, d, at: Date.now(), done: t > d * .95 };
    const entries = Object.entries(this.data);
    if (entries.length > 600) this.data = Object.fromEntries(entries.sort((a, b) => b[1].at - a[1].at).slice(0, 500));
    store.set(`progress:${server.pid}`, this.data);
  },
  remove(i) { delete this.data[keyOf(i)]; store.set(`progress:${server.pid}`, this.data); },
  unfinished() {
    const seen = new Set();
    return Object.values(this.data).sort((a, b) => b.at - a.at).filter(p => {
      const k = p.item.seriesId || keyOf(p.item);
      if (seen.has(k)) return false;
      seen.add(k); // only the latest episode of each series
      return !p.done && allowed(p.item);
    });
  },
};

/* ================= library ================= */
const getJson = async url => {
  const res = await request(`/proxy?${sourceQuery({ url }, { raw: 1 })}`);
  try { return await res.json(); } catch { throw new Error('This server did not answer like an Xtream server. Check the address'); }
};
async function download(link) {
  const ctl = new AbortController();
  const res = await request(`/proxy?${sourceQuery({ url: link }, { raw: 1 })}`, { signal: ctl.signal });
  const reader = res.body.getReader(), dec = new TextDecoder();
  let text = '', checked = false;
  for (let n; !(n = await reader.read()).done;) {
    text += dec.decode(n.value, { stream: true });
    // A link straight to a video would never finish downloading
    if (!checked && text.length > 16) { checked = true; if (!/^\uFEFF?\s*#EXT/.test(text)) { ctl.abort(); return null; } }
  }
  return checked ? text : null;
}
async function fetchCatalog(s, step = () => {}) {
  if (s.type === 'xtream') {
    step('Signing in…');
    const account = C.checkAccount(await getJson(C.apiUrl(s)));
    const get = action => getJson(C.apiUrl(s, { action }));
    const pair = async (what, a, b) => { step(`Loading ${what}…`); try { return [await get(a), await get(b)]; } catch { return null; } };
    const live = await pair('channels', 'get_live_categories', 'get_live_streams');
    const movies = await pair('movies', 'get_vod_categories', 'get_vod_streams');
    const series = await pair('series', 'get_series_categories', 'get_series');
    if (!live && !movies && !series) throw new Error('Signed in, but the server did not send any channels. Try again later');
    const c = C.catalogFromXtream({ liveCats: live?.[0], live: live?.[1], movieCats: movies?.[0], movies: movies?.[1], seriesCats: series?.[0], series: series?.[1] });
    return { ...c, epg: s.epg || C.xtreamEpg(s), account };
  }
  step('Loading playlist…');
  let text = s.text;
  if (!text) {
    text = await download(s.url);
    if (text === null) {
      if (/\.m3u(\?|$)|get\.php/i.test(s.url)) throw new Error('The link did not return a playlist. Check the address and login');
      const info = await request(`/api/media?${sourceQuery(s)}`).then(r => r.json()).catch(() => null);
      if (!info) throw new Error('No playlist or video was found at that link');
      text = `#EXTM3U\n#EXTINF:-1,${s.name}\n${s.url}`;
    }
  }
  const c = C.catalogFromM3u(text, s.url);
  if (!c.live.length && !c.movies.length && !c.series.length) throw new Error('No channels were found in that playlist');
  return { ...c, epg: s.epg || c.epg };
}
const lockedWords = () => settings.pin && !unlocked ? settings.lockWords.toLowerCase().split(',').map(w => w.trim()).filter(Boolean) : [];
const allowed = i => { const c = (i.cat || '').toLowerCase(); return !lockedWords().some(w => c.includes(w)); };
function applyLocks() {
  const f = list => list.filter(allowed), fc = list => list.filter(cat => allowed({ cat }));
  lib = lockedWords().length ? { ...full, live: f(full.live), movies: f(full.movies), series: f(full.series),
    cats: { live: fc(full.cats.live), movies: fc(full.cats.movies), series: fc(full.cats.series) } } : full;
}
function useCatalog(s, c) {
  if (server?.pid !== s.pid) { player.stop(); live.item = null; live.cat = ''; live.text = ''; saved.clear(); }
  server = s; full = c;
  store.set('active', s.pid);
  details.cache.clear();
  heroIndex = 0;
  myList.sync(); progress.sync(); applyLocks();
  epg.reset(c.epg);
  // Favorites from the first version of the player were a plain list of links
  const old = new Set(store.get('favs', []));
  if (old.size) {
    const found = c.live.filter(i => old.has(i.url) && !myList.has(i));
    if (found.length) { store.set(`list:${s.pid}`, [...found.map(slim), ...myList.all()]); myList.sync(); found.forEach(i => old.delete(i.url)); store.set('favs', [...old]); }
  }
}
async function connect(s, { fresh = false, step } = {}) {
  const cached = await idb('catalogs', 'readonly', t => t.get(s.pid));
  if (cached && !fresh) {
    useCatalog(s, cached.data);
    if (Date.now() - cached.at > 12 * 3600e3 && !s.text) connect(s, { fresh: true }).then(() => { if (!player.current) route(); }).catch(() => {});
    else check(s);
    return;
  }
  try {
    const data = await fetchCatalog(s, step);
    await idb('catalogs', 'readwrite', t => t.put({ pid: s.pid, at: Date.now(), data }));
    health.set(s.pid, { state: 'on', text: 'Connected', expires: data.account?.expires });
    if (fresh && server && server.pid !== s.pid && !step) return; // switched away meanwhile
    useCatalog(s, data);
  } catch (e) { health.set(s.pid, { state: 'off', text: e.message }); drawTools(); throw e; }
}
async function check(s) {
  if (s.type !== 'xtream') { health.set(s.pid, { state: 'on', text: s.text ? 'Saved on this device' : 'Playlist saved' }); return drawTools(); }
  try { const a = C.checkAccount(await getJson(C.apiUrl(s))); health.set(s.pid, { state: 'on', text: 'Connected', expires: a.expires }); }
  catch (e) { health.set(s.pid, { state: 'off', text: e.message }); }
  drawTools();
}
async function details(item) {
  const k = keyOf(item);
  if (!details.cache.has(k)) {
    const load = server.type === 'xtream' && item.kind !== 'live'
      ? getJson(C.apiUrl(server, item.kind === 'movie' ? { action: 'get_vod_info', vod_id: item.id } : { action: 'get_series_info', series_id: item.id })).then(d => ({ ...item, ...C.detailsFromXtream(item, d) }))
      : Promise.resolve({ ...item });
    details.cache.set(k, load);
    load.catch(() => details.cache.delete(k));
  }
  return details.cache.get(k);
}
details.cache = new Map();

/* ================= channel logos ================= */
const logos = {
  found: new Map(), queue: new Map(), pending: new Set(), timer: 0,
  /** Provider logo, then the same one through our server (some hosts block browsers), then the public database. */
  source(i) {
    if (okImage(i.img)) {
      if (!badImages.has(i.img)) return i.img;
      const via = /^http/.test(i.img) ? `/proxy?${sourceQuery({ url: i.img }, { raw: 1 })}` : '';
      if (via && !badImages.has(via)) return via;
    }
    if (!this.found.has(i.name)) { if (!this.pending.has(i.name)) this.want(i); return ''; }
    return this.found.get(i.name).find(u => !badImages.has(u)) || '';
  },
  want(i) {
    this.queue.set(i.name, i);
    clearTimeout(this.timer);
    this.timer = setTimeout(async () => {
      const items = [...this.queue.values()].slice(-300);
      this.queue.clear();
      for (const x of items) this.pending.add(x.name);
      const urls = await request('/api/logos', { method: 'POST', body: JSON.stringify({ channels: items.map(x => ({ name: x.name, cat: x.cat })) }) }).then(r => r.json()).catch(() => []);
      items.forEach((x, n) => { this.pending.delete(x.name); this.found.set(x.name, urls[n] || []); });
      for (const t of document.querySelectorAll('.tile[data-wait]')) t.replaceWith(logoTile(t.item));
    }, 120);
  },
};
function logoTile(i) {
  const src = logos.source(i), t = h('div', { class: `tile${src ? '' : ' none'}` });
  t.item = i;
  if (src) t.append(h('img', { src, alt: '', loading: 'lazy', referrerPolicy: 'no-referrer', onerror: () => { badImages.add(src); t.replaceWith(logoTile(i)); } }));
  else { t.textContent = plainName(i.name); if (!logos.found.has(i.name)) t.dataset.wait = ''; }
  return t;
}

/* ================= TV guide ================= */
const epg = {
  url: '', data: new Map(), queue: new Map(), timer: 0, gen: 0, failed: false,
  reset(url) { this.url = url || ''; this.asked = new Set(); this.data.clear(); this.queue.clear(); this.gen++; this.failed = false; },
  list(i) { const t = Date.now(); return (this.data.get(i.id) || []).filter(p => p.stop > t); },
  now(i) { const p = this.list(i)[0]; return p && p.start <= Date.now() ? p : null; },
  want(items) {
    if (!server) return;
    for (const i of items) if (!this.data.has(i.id)) this.queue.set(i.id, i);
    if (!this.queue.size) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.load(), 150);
  },
  async load() {
    const items = [...this.queue.values()].slice(-300), gen = this.gen;
    this.queue.clear();
    for (const i of items) this.data.set(i.id, []);
    try {
      const data = await (await request('/api/epg', { method: 'POST', body: JSON.stringify({ url: this.url, channels: items.map(i => ({ id: i.epgId, name: i.name, cat: i.cat })) }) })).json();
      if (gen !== this.gen) return;
      items.forEach((i, n) => this.data.set(i.id, data.lists[n]));
      this.failed = data.failed;
    } catch (e) {
      if (gen !== this.gen) return;
      this.failed = true;
    }
    live.paint?.();
  },
  /** Some Xtream servers answer for a single channel even when their full guide leaves it out. */
  async ask(i) {
    if (server?.type !== 'xtream' || this.asked.has(i.id) || !this.data.has(i.id) || this.data.get(i.id).length) return;
    this.asked.add(i.id);
    const gen = this.gen;
    const d = await getJson(C.apiUrl(server, { action: 'get_short_epg', stream_id: i.id, limit: 12 })).catch(() => null);
    const list = C.shortEpg(d);
    if (gen !== this.gen || !list.length || this.data.get(i.id)?.length) return;
    this.data.set(i.id, list);
    live.paint?.();
  },
};
setInterval(() => live.paint?.(), 60e3);
setInterval(() => { epg.data.clear(); live.paint?.(); }, 3 * 3600e3);

/* ================= playback ================= */
let queue = [], at = -1, autoplay = '', stage = null; // stage: the movie or series page on screen
const player = createPlayer({
  progress: (cur, t, d) => { if (cur.item && Object.is(cur.server, server)) progress.save(cur.item, t, d); },
  ended: () => { if (settings.autoNext && queue[at + 1]) playQueue(at + 1); else { if (document.fullscreenElement) document.exitFullscreen(); player.stop(); stage?.cover(); } },
  media: m => stage?.media(m),
  next: () => queue[at + 1] && playQueue(at + 1),
  close: () => goBack(),
  zap: d => live.zap?.(d),
  lists: () => live.lists?.(),
  // The same channel is often listed more than once: HD, FHD, SD, backup
  versions: cur => {
    if (!cur.channel || !live.play) return [];
    const key = nameKeys(cur.channel.name).strict, cc = countryOf(cur.channel.name);
    return key ? lib.live.filter(c => c.id !== cur.channel.id && nameKeys(c.name).strict === key && countryOf(c.name) === cc).slice(0, 12).map(c => ({ name: c.name, play: () => live.play?.(c) })) : [];
  },
});
const applySubSize = () => player.root.style.setProperty('--sub', settings.subSize / 100);
applySubSize();
function playQueue(n, restart) {
  at = n;
  const i = queue[n], p = progress.get(i);
  stage?.now(i);
  player.play({
    item: i, server, url: C.streamUrl(server, i), ua: i.ua, ref: i.ref,
    title: i.seriesName || i.name, sub: i.kind === 'episode' ? `S${i.season} E${i.episode}  ${i.name}` : i.year,
    start: p && !p.done && !restart ? p.t : 0, hasNext: !!queue[n + 1],
  });
}
const goBack = () => document.fullscreenElement ? document.exitFullscreen() : history.length > 1 ? history.back() : go('home');
const samePage = i => stage && stage.key === (i.kind === 'episode' ? `series:${i.seriesId}` : keyOf(i));
/** Films play on their own page: open it first when we are somewhere else. */
function playVod(list, n = 0, restart = false) {
  const i = list[n];
  if (!samePage(i)) { autoplay = i.id; return go(`${i.kind === 'episode' ? 'series' : 'movie'}/${encodeURIComponent(i.kind === 'episode' ? i.seriesId : i.id)}`); }
  queue = list;
  stage.uncover();
  playQueue(n, restart);
  $('view').scrollTo({ top: 0, behavior: 'smooth' });
  player.root.focus({ preventScroll: true });
}
const asEpisodes = s => C.sortEpisodes(s.episodes || []).map(e => ({ ...e, seriesId: s.id, seriesName: s.name, cat: s.cat, img: e.img || s.img, backdrop: s.backdrop }));
const resume = item => playVod([item]);

/* ================= shared pieces ================= */
const okImage = u => /^(https?:\/\/|\/demo\/)/i.test(u || '');
const badImages = new Set();
function image(src, fallback) {
  if (!okImage(src) || badImages.has(src)) return fallback ?? null;
  return h('img', { src, alt: '', loading: 'lazy', referrerPolicy: 'no-referrer', onerror: e => { badImages.add(src); e.target.replaceWith(fallback ?? ''); } });
}
const cssUrl = u => `url("${u.replace(/["\\\n]/g, encodeURIComponent)}")`;
const meter = r => h('div', { class: 'meter' }, h('i', { style: `width:${Math.min(100, r * 100)}%` }));
const link = i => `#/${i.kind}/${encodeURIComponent(i.id)}`;
const rating = i => i.rating ? `${(+i.rating).toFixed(1)}/10` : '';
function posterCard(i) {
  const r = i.kind === 'movie' ? progress.ratio(i) : 0;
  return h('a', { class: 'poster', href: link(i) },
    h('div', { class: 'art' }, h('b', {}, i.name), image(i.img), r > 0 && r < 1 && meter(r)),
    h('div', { class: 'n', title: i.name }, i.name), h('div', { class: 'm' }, [i.year, rating(i)].filter(Boolean).join(', ')));
}
function channelCard(i) {
  return h('button', { class: 'chan', title: i.name, onclick: () => { live.start = i; go('live'); } }, logoTile(i), h('strong', {}, plainName(i.name)));
}
function listButton(i, cls = '') {
  const b = h('button', { class: `btn ${cls}`, onclick: () => { myList.toggle(i); draw(); } });
  const draw = () => { const on = myList.has(i); b.replaceChildren(icon(on ? 'check' : 'plus'), 'My List'); b.setAttribute('aria-pressed', on); };
  draw();
  return b;
}
const shelf = (title, href, cards) => cards.length ? h('section', {}, h('div', { class: 'row-head' }, h('h2', {}, title), href && h('a', { href }, 'See all', icon('chevron'))), h('div', { class: 'shelf' }, cards)) : null;
const empty = (title, text, ...actions) => h('div', { class: 'empty' }, h('h2', {}, title), h('p', {}, text), h('div', { class: 'actions' }, actions));
const catIcon = name => icon([[/sport|cricket|football|soccer|ppv/i, 'sports'], [/movie|film|cinema/i, 'film'], [/series|drama/i, 'series'], [/news/i, 'news'], [/kid|cartoon|child|anim/i, 'kids'], [/music/i, 'music'], [/docu|discover|nature|science/i, 'doc']].find(([re]) => re.test(name))?.[1] || 'tv');
const recentIds = () => store.get(`recent:${server.pid}`, []);
/** What a menu choice means: '' everything, 'fav', 'recent', 'c:<category>' or 'g:<group>'. */
function choice(kind, key) {
  if (key === 'recent') { const ids = new Set(recentIds()); return { label: 'Recently watched', test: i => ids.has(i.id) }; }
  if (key === 'fav') return { label: 'Favorites', test: myList.has };
  if (key.startsWith('c:')) { const cat = key.slice(2); return { label: tidy(cat), test: i => i.cat === cat }; }
  if (key.startsWith('g:')) {
    const g = groupCategories(lib.cats[kind], { themes: kind === 'live' }).find(x => x.name === key.slice(2));
    const cats = new Set(g?.items.map(x => x.cat));
    return { label: key.slice(2), test: i => cats.has(i.cat) };
  }
  return { label: '', test: () => true };
}
function catList(title, all, kind, current, pick) {
  const count = new Map();
  for (const i of lib[kind]) count.set(i.cat, (count.get(i.cat) || 0) + 1);
  const menu = groupCategories(lib.cats[kind], { themes: kind === 'live' });
  const flat = menu.flatMap(g => g.items ? g.items.map(x => ({ ...x, group: g.name })) : [g]);
  const pinKey = `pins:${server.pid}:${kind}`;
  let pins = store.get(pinKey, []), words = '';
  const open = new Set(menu.filter(g => g.items && (current === `g:${g.name}` || g.items.some(x => current === `c:${x.cat}`))).map(g => g.name));
  const box = h('div', { class: 'cats' });
  const choose = key => { current = key; pick(key); draw(key); };
  const item = (key, label, ic, n, cat) => {
    const pinned = pins.includes(cat);
    return h('div', { class: 'cat' }, h('button', { 'data-key': key, title: cat || label, 'aria-current': key === current ? 'true' : null, onclick: () => choose(key) }, ic, h('span', {}, label), n != null && h('small', {}, n.toLocaleString())),
      cat && h('button', { class: `pin${pinned ? ' on' : ''}`, tabIndex: -1, title: pinned ? 'Unpin' : 'Pin to top', 'aria-label': pinned ? `Unpin ${label}` : `Pin ${label} to top`, onclick: () => {
        pins = pinned ? pins.filter(c => c !== cat) : [...pins, cat];
        store.set(pinKey, pins);
        draw();
      } }, icon('pin')));
  };
  const one = (x, label = x.label) => item(`c:${x.cat}`, label, catIcon(x.cat), count.get(x.cat) || 0, x.cat);
  const group = g => {
    const on = open.has(g.name), sum = g.items.reduce((n, x) => n + (count.get(x.cat) || 0), 0), inside = !on && g.items.some(x => current === `c:${x.cat}`);
    return h('div', { class: 'group' }, h('button', { class: `fold${inside ? ' inside' : ''}`, 'data-key': `fold:${g.name}`, 'aria-expanded': String(on), onclick: () => { if (on) open.delete(g.name); else open.add(g.name); draw(`fold:${g.name}`); } },
      catIcon(g.name), h('span', {}, g.name), h('small', {}, sum.toLocaleString()), icon('chevron')),
    on && h('div', { class: 'sub' }, item(`g:${g.name}`, `All ${g.name}`, null, sum), g.items.map(x => one(x))));
  };
  const draw = focus => {
    const top = side.scrollTop, find = words.toLowerCase().split(/\s+/).filter(Boolean);
    if (find.length) {
      const hits = flat.filter(x => find.every(w => `${x.cat} ${x.group || ''} ${x.label}`.toLowerCase().includes(w)));
      box.replaceChildren(...hits.map(x => one(x, x.group ? `${x.group}: ${x.label}` : x.label)), hits.length ? '' : h('p', { class: 'dim none' }, 'No category matches.'));
    } else {
      const pinnedItems = pins.map(c => flat.find(x => x.cat === c)).filter(Boolean);
      box.replaceChildren(item('', all, icon('tv'), lib[kind].length), kind === 'live' ? item('fav', 'Favorites', icon('star'), lib.live.filter(myList.has).length) : '', kind === 'live' ? item('recent', 'Recently watched', icon('history')) : '',
        ...(pinnedItems.length ? [h('h3', {}, 'Pinned'), ...pinnedItems.map(x => one(x, x.group && x.group !== 'Sports' ? `${x.group}: ${x.label}` : x.label)), h('h3', {}, 'All categories')] : []),
        ...menu.map(x => x.items ? group(x) : one(x)));
    }
    side.scrollTop = top;
    if (focus != null) [...box.querySelectorAll('[data-key]')].find(b => b.dataset.key === focus)?.focus({ preventScroll: true });
  };
  const side = h('div', { class: 'side' }, h('h2', {}, title),
    flat.length > 12 && h('input', { type: 'search', placeholder: 'Find a category', 'aria-label': 'Find a category', oninput: e => { words = e.target.value; draw(); } }), box);
  side.redraw = () => draw();
  draw();
  return side;
}

/* ================= views ================= */
const go = r => { const to = `#/${r}`; if (location.hash === to) route(); else location.hash = to; };
let heroIndex = 0, heroTimer;
const byRating = list => list.filter(i => i.rating > 0 && i.rating <= 10).sort((a, b) => b.rating - a.rating);
const byAdded = list => [...list].sort((a, b) => (b.added || 0) - (a.added || 0));

function hero() {
  const pool = [...byAdded(lib.movies.filter(i => okImage(i.img) || i.backdrop)).slice(0, 4)];
  if (!pool.length) pool.push(...byAdded(lib.series.filter(i => okImage(i.img))).slice(0, 4));
  if (!pool.length) return null;
  const box = h('section', { class: 'hero', 'aria-label': 'Featured' });
  const show = async (n, byUser) => {
    heroIndex = n % pool.length;
    const mine = heroIndex;
    const d = await details(pool[mine]).catch(() => pool[mine]);
    if (mine !== heroIndex || (!box.isConnected && box.childElementCount)) return;
    const back = okImage(d.backdrop) ? d.backdrop : '';
    const p = progress.get(d);
    box.replaceChildren(
      h('div', { class: `art${back ? '' : ' soft'}`, style: `background-image:${cssUrl(back || d.img)}` }),
      h('div', { class: 'hero-text' }, h('h1', {}, d.name),
        h('div', { class: 'facts' }, d.year && h('span', {}, d.year), h('span', {}, d.genre?.split(/[,/]/)[0] || d.cat), rating(d) && h('span', {}, rating(d)), C.is4k(d) && h('span', { class: 'tag' }, '4K')),
        d.plot && h('p', { class: 'plot' }, d.plot),
        h('div', { class: 'actions' }, d.kind === 'movie'
          ? h('button', { class: 'btn primary big', onclick: () => playVod([d]) }, icon('play'), p && !p.done ? 'Resume' : 'Play')
          : h('a', { class: 'btn primary big', href: link(d) }, icon('play'), 'Episodes'),
        listButton(d, 'big'), d.kind === 'movie' && h('a', { class: 'btn big', href: link(d) }, 'Details'))),
      pool.length > 1 && h('div', { class: 'dots' }, pool.map((x, i) => h('button', { 'aria-label': `Show ${x.name}`, 'aria-current': i === mine ? 'true' : null, onclick: () => show(i, true) }))) || '');
    if (byUser) box.querySelectorAll('.dots button')[mine]?.focus();
  };
  show(heroIndex);
  clearInterval(heroTimer);
  if (!matchMedia('(prefers-reduced-motion: reduce)').matches) heroTimer = setInterval(() => {
    if (!box.isConnected) return clearInterval(heroTimer);
    if (!box.matches(':hover, :focus-within') && !document.hidden) show(heroIndex + 1);
  }, 9000);
  return box;
}
function homeView() {
  const resumeCards = progress.unfinished().slice(0, 12).map(p => h('button', { class: 'wide', onclick: () => resume(p.item) },
    image(p.item.backdrop || p.item.img), h('div', { class: 'cap' },
      h('strong', {}, p.item.seriesName || p.item.name), h('div', { class: 'sub' }, p.item.kind === 'episode' ? `Series, S${p.item.season} E${p.item.episode}` : ['Movie', p.item.year].filter(Boolean).join(', ')),
      h('span', { class: 'go' }, icon('play')), meter(p.t / p.d), h('span', { class: 't' }, `${duration(p.t)} / ${duration(p.d)}`))));
  const top = byRating(lib.movies).slice(0, 20), favs = myList.all().filter(i => i.kind === 'live' && allowed(i));
  return h('div', { style: 'padding-bottom:36px' }, hero(),
    shelf('Continue watching', '', resumeCards),
    shelf('Favorite channels', '#/mylist', favs.slice(0, 20).map(channelCard)),
    shelf('Popular movies', '#/movies', top.length >= 5 ? top.map(posterCard) : []),
    shelf(top.length >= 5 ? 'New movies' : 'Movies', '#/movies', byAdded(lib.movies).slice(0, 20).map(posterCard)),
    shelf('Series', '#/series', byAdded(lib.series).slice(0, 20).map(posterCard)),
    shelf('Live channels', '#/live', lib.live.slice(0, 20).map(channelCard)));
}

const saved = new Map(); // remembers category, sort and scroll position per library page
function gridView(kind) {
  const label = kind === 'movies' ? 'Movies' : 'Series';
  if (!lib[kind].length) return empty(`No ${label.toLowerCase()} here`, `${server.name} does not include any ${label.toLowerCase()}.`, h('a', { class: 'btn', href: '#/live' }, 'Watch Live TV'));
  const st = saved.get(kind) || { cat: '', sort: 'added', text: '', count: 60, top: 0 };
  saved.set(kind, st);
  const grid = h('div', { class: 'grid' }), count = h('span', { class: 'dim' }), more = h('div', { style: 'height:1px' });
  const head = h('h2', {}, ''), none = h('p', { class: 'dim' }, 'Nothing matches. Try another word or genre.');
  let items = [], shown = 0;
  const add = to => { grid.append(...items.slice(shown, to).map(posterCard)); shown = Math.max(shown, Math.min(to, items.length)); st.count = shown; };
  const fill = (n = 60) => {
    const words = st.text.toLowerCase().split(/\s+/).filter(Boolean);
    const chosen = choice(kind, st.cat);
    items = lib[kind].filter(i => chosen.test(i) && words.every(w => i.name.toLowerCase().includes(w)));
    if (st.sort === 'name') items.sort((a, b) => a.name.localeCompare(b.name));
    else if (st.sort === 'rating') items.sort((a, b) => (b.rating <= 10 ? b.rating || 0 : 0) - (a.rating <= 10 ? a.rating || 0 : 0));
    else items = byAdded(items);
    head.textContent = chosen.label || `All ${label.toLowerCase()}`;
    count.textContent = items.length.toLocaleString();
    none.hidden = items.length > 0;
    shown = 0; grid.replaceChildren(); add(n);
  };
  const content = h('div', { class: 'content', onscroll: e => { st.top = e.target.scrollTop; } },
    h('div', { class: 'bar' }, head, count,
      h('input', { type: 'search', placeholder: `Search ${label.toLowerCase()}`, 'aria-label': `Search ${label.toLowerCase()}`, value: st.text, oninput: e => { st.text = e.target.value; fill(); } }),
      h('select', { 'aria-label': 'Sort by', onchange: e => { st.sort = e.target.value; fill(); } }, [['added', 'Newest'], ['rating', 'Rating'], ['name', 'A to Z']].map(([v, t]) => new Option(t, v, false, v === st.sort)))),
    grid, none, more);
  new IntersectionObserver(e => { if (e[0].isIntersecting && shown < items.length) add(shown + 60); }, { root: content, rootMargin: '900px' }).observe(more);
  const top = st.top;
  fill(st.count);
  requestAnimationFrame(() => { content.scrollTop = top; });
  return h('div', { class: 'split' }, catList('Genres', `All ${label.toLowerCase()}`, kind, st.cat, c => { st.cat = c; fill(); content.scrollTop = 0; }), content);
}

function findTitle(kind, id) {
  const watched = Object.values(progress.data).map(p => p.item);
  const item = lib[kind === 'movie' ? 'movies' : 'series'].find(i => i.id === id) || myList.all().find(i => i.kind === kind && i.id === id)
    || (kind === 'movie' ? watched.find(i => i.kind === 'movie' && i.id === id) : watched.filter(i => i.seriesId === id).map(i => ({ kind, id, name: i.seriesName, cat: i.cat, img: i.img }))[0]);
  return item && allowed(item) ? item : null;
}
function similar(base) {
  const pool = lib[base.kind === 'movie' ? 'movies' : 'series'].filter(i => i.id !== base.id);
  const same = pool.filter(i => i.cat === base.cat);
  return [...byAdded(same).slice(0, 12), ...byAdded(pool.filter(i => i.cat !== base.cat)).slice(0, 12)].slice(0, 12);
}
function detailView(kind, id) {
  const base = findTitle(kind, id);
  if (!base) return empty('Not found', 'This title is no longer on the server.', h('a', { class: 'btn', href: '#/home' }, 'Go home'));
  let d = base, eps = kind === 'series' ? asEpisodes(base) : [], media = null, ready = kind === 'movie', season = null;
  const cover = h('div', { class: 'cover' }), card = h('section', { class: 'panel about' }), below = h('div');
  const nextUp = () => {
    const last = eps.map((e, n) => ({ n, p: progress.get(e) })).filter(x => x.p).sort((a, b) => b.p.at - a.p.at)[0];
    return !last ? 0 : last.p.done ? Math.min(last.n + 1, eps.length - 1) : last.n;
  };
  const begin = restart => kind === 'movie' ? playVod([d], 0, restart) : eps.length && playVod(eps, nextUp());
  const drawCover = () => {
    const back = [d.backdrop, base.backdrop].find(okImage), p = kind === 'movie' ? progress.get(d) : null, e = eps[nextUp()];
    const label = kind === 'series' ? e ? `${progress.get(e) ? 'Continue' : 'Play'} S${e.season} E${e.episode}` : '' : p && !p.done ? `Resume at ${duration(p.t)}` : 'Play';
    cover.replaceChildren(
      back || okImage(d.img) ? h('div', { class: `art${back ? '' : ' soft'}`, style: `background-image:${cssUrl(back || d.img)}` }) : '',
      h('div', { class: 'p-top' }, h('button', { class: 'p-btn', title: 'Back', 'aria-label': 'Back', onclick: goBack }, icon('back')), h('div', { class: 'p-title' }, h('strong', {}, d.name), h('span', {}, [d.year, d.genre || d.cat].filter(Boolean).join(', ')))),
      ready && label ? h('button', { class: 'bigplay', onclick: () => begin(false) }, h('i', {}, icon('play')), h('span', {}, label)) : h('p', {}, ready ? 'The server lists no episodes for this series.' : 'Loading episodes…'),
      p && !p.done ? h('button', { class: 'btn over', onclick: () => begin(true) }, 'Start over') : '');
  };
  const drawCard = note => {
    const chips = list => list.map(x => h('span', { class: 'pill' }, x));
    const split = s => (s || '').split(/\s*[,/|]\s*/).filter(Boolean);
    const langs = [...new Set((media?.audio || []).map(a => a.lang).filter(Boolean))].map(c => { try { return new Intl.DisplayNames(['en'], { type: 'language' }).of(c); } catch { return c; } });
    const rows = [['Genres', chips(split(d.genre))], ['Audio', chips(langs)], ['Category', chips([d.cat].filter(Boolean))], ['Director', d.director], ['Released', d.released]].filter(x => x[1]?.length);
    const cast = split(d.cast).slice(0, 14), len = d.duration || (kind === 'movie' && media?.duration);
    card.replaceChildren(
      h('div', { class: 'poster' }, h('div', { class: 'art' }, h('b', {}, d.name), image(d.img))),
      h('div', { class: 'body' }, h('div', { class: 'headline' }, h('h1', {}, d.name), listButton(base)),
        h('div', { class: 'facts' }, [d.year, runtime(len), rating(d)].filter(Boolean).map(x => h('span', { class: 'fact' }, x)), (media?.height || C.is4k(d)) && h('span', { class: 'fact hot' }, media?.height ? `${media.height}p` : '4K')),
        d.plot && h('p', { class: 'plot' }, d.plot), note && h('p', { class: 'dim' }, note),
        rows.length > 0 && h('dl', {}, rows.map(([a, b]) => h('div', {}, h('dt', {}, a), h('dd', {}, b))))));
    below.replaceChildren(
      eps.length ? episodes(eps, season ?? eps[nextUp()].season, s => { season = s; }) : '',
      cast.length ? h('section', {}, h('h2', {}, 'Cast'), h('ul', { class: 'cast' }, cast.map(n => h('li', {}, h('i', { 'aria-hidden': 'true' }, n.split(/\s+/).map(w => w[0]).slice(0, 2).join('').toUpperCase()), n)))) : '');
  };
  const more = similar(base);
  const box = h('div', { class: 'watch' }, h('div', { class: 'col' }, h('div', { class: 'stage' }, player.root, cover), card, below),
    more.length > 0 && h('aside', {}, h('h2', {}, 'More like this'), more.map(i => h('a', { class: 'also', href: link(i) }, h('div', { class: 'th' }, icon(kind === 'movie' ? 'film' : 'series'), image(i.backdrop || i.img)),
      h('div', {}, h('strong', {}, i.name), h('span', {}, [i.year, rating(i)].filter(Boolean).join(', ')), h('span', { class: 'pill' }, C.is4k(i) ? '4K' : i.cat))))));
  stage = {
    key: `${kind}:${id}`,
    cover: () => { cover.hidden = false; drawCover(); drawCard(); },
    uncover: () => { cover.hidden = true; },
    media: m => { const change = !media || media.height !== m.height || media.audio.length !== m.audio.length; media = m; if (change) drawCard(); },
    now: e => { if (e.kind === 'episode') { season = e.season; stage.playing = e.id; drawCard(); } },
  };
  drawCover(); drawCard();
  const wanted = autoplay;
  autoplay = '';
  requestAnimationFrame(async () => {
    if (wanted && kind === 'movie') begin(false);
    let note = '';
    try { d = await details(base); } catch (e) { note = `More details could not be loaded. ${e.message.replace(/\.?$/, '.')}`; }
    if (!box.isConnected) return;
    if (kind === 'series') eps = asEpisodes(d);
    ready = true;
    drawCover(); drawCard(note);
    const n = eps.findIndex(e => e.id === wanted);
    if (n >= 0) playVod(eps, n);
  });
  return box;
}
function episodes(eps, season, changed) {
  const list = h('div', {}), seasons = [...new Set(eps.map(e => e.season))];
  const tabs = h('div', { class: 'seasons' }, seasons.map(s => h('button', { onclick: () => { changed(s); pick(s); } }, s ? `Season ${s}` : 'Specials')));
  const pick = s => {
    [...tabs.children].forEach((b, i) => b.setAttribute('aria-pressed', seasons[i] === s));
    list.replaceChildren(...eps.map((e, n) => e.season === s && h('button', { class: 'ep', 'aria-current': stage?.playing === e.id ? 'true' : null, onclick: () => playVod(eps, n) },
      h('div', { class: 'th' }, icon('play'), image(e.img), progress.ratio(e) > 0 && meter(progress.ratio(e))),
      h('div', {}, h('strong', {}, `${e.episode}. ${e.name}`), e.plot && h('p', {}, e.plot)),
      h('span', { class: 'dim' }, stage?.playing === e.id ? 'Playing' : progress.get(e)?.done ? 'Watched' : e.duration ? runtime(e.duration) : ''))).filter(Boolean));
  };
  pick(season);
  return h('section', {}, tabs, list);
}

/* ---------- Live TV ---------- */
const live = { cat: '', text: '', item: null, start: null, paint: null, zap: null, fav: null, openGuide: false };
function playLive(i) {
  live.item = i;
  store.set(`last:${server.pid}`, i.id);
  store.set(`recent:${server.pid}`, [i.id, ...recentIds().filter(x => x !== i.id)].slice(0, 40));
  // The direct stream runs seconds closer to live than HLS, which waits for whole segments
  const can = f => !full.account?.formats?.length || full.account.formats.includes(f);
  const fmt = (settings.liveDelay === 'low' && can('ts')) || !can('m3u8') ? 'ts' : 'm3u8';
  const alt = !i.url && fmt === 'ts' && can('m3u8') ? C.streamUrl(server, i, 'm3u8') : null;
  queue = []; at = -1;
  player.play({ live: true, channel: i, url: C.streamUrl(server, i, fmt), alt, ua: i.ua, ref: i.ref, title: plainName(i.name), sub: epg.now(i)?.title });
}
function liveView() {
  if (!lib.live.length) return empty('No channels here', `${server.name} does not include live channels.`, h('a', { class: 'btn', href: '#/movies' }, 'Browse movies'));
  let shown = [], cursor = -1, frame = 0, cols = 1, ROW = 54;
  const rows = h('div', { id: 'rows' }), list = h('div', { id: 'list', role: 'listbox', tabIndex: 0, 'aria-label': 'Channels' }, rows);
  const none = h('p', { class: 'nothing dim' });
  const head = h('h2'), guide = h('section', { class: 'epg', 'aria-label': 'TV guide' });

  const isGrid = () => settings.channelView === 'grid';
  const measure = () => {
    const w = list.clientWidth - 22;
    cols = isGrid() ? Math.max(2, Math.floor(w / 150)) : 1;
    ROW = isGrid() ? Math.round((w / cols - 8) * .72) + 62 : 60;
    rows.style.height = `${Math.ceil(shown.length / cols) * ROW}px`;
  };
  const render = () => {
    measure();
    const from = Math.max(0, Math.floor(list.scrollTop / ROW) - 2) * cols, to = Math.min(shown.length, (Math.ceil((list.scrollTop + list.clientHeight) / ROW) + 2) * cols);
    rows.replaceChildren(...shown.slice(from, to).map((c, n) => {
      const i = from + n, on = myList.has(c), playing = c.id === live.item?.id;
      return h('div', { class: `ch${isGrid() ? ' card' : ''}${i === cursor ? ' cursor' : ''}${playing ? ' playing' : ''}`, id: `ch-${i}`, role: 'option', 'aria-selected': String(playing), 'aria-setsize': shown.length, 'aria-posinset': i + 1, 'data-i': i, style: `top:${Math.floor(i / cols) * ROW}px;height:${ROW - 6}px;left:calc(12px + (100% - 20px) / ${cols} * ${i % cols});width:calc((100% - 20px) / ${cols} - 6px)` },
        logoTile(c),
        h('div', { class: 'txt', title: c.name }, h('div', {}, isGrid() ? plainName(c.name) : c.name), epg.now(c) && h('div', { class: 'on' }, epg.now(c).title)),
        h('button', { class: `fav${on ? ' on' : ''}`, tabIndex: -1, title: on ? 'Remove from favorites' : 'Add to favorites', 'aria-label': 'Favorite' }, icon('star')));
    }));
    none.replaceChildren(...(shown.length ? [] : live.text ? ['No channel matches. Try a shorter word.'] : live.cat === 'fav' ? ['Press the star on a channel to keep it here.'] : ['Nothing here yet.']));
    if (cursor >= from && cursor < to) list.setAttribute('aria-activedescendant', `ch-${cursor}`); else list.removeAttribute('aria-activedescendant');
    epg.want(shown.slice(from, to));
  };
  const drawGuide = () => {
    const i = live.item, items = i ? epg.list(i) : [], cur = i && epg.now(i), next = items.find(p => p !== cur);
    if (i) { epg.want([i]); epg.ask(i); }
    if (!i) return guide.replaceChildren();
    const on = myList.has(i), cat = choice('live', `c:${i.cat}`).label;
    const focused = guide.contains(document.activeElement) ? document.activeElement.dataset.act : null;
    const act = (name, label, ic, fn, props = {}) => h('button', { class: `btn ${props.cls || ''}`, 'data-act': name, title: props.title || label, ...props.attrs, onclick: fn }, icon(ic), h('span', {}, label));
    guide.replaceChildren(
      logoTile(i),
      h('div', { class: 'now' }, h('div', { class: 'prog' }, plainName(i.name)),
        cur ? [h('div', { class: 'show' }, cur.title), h('div', { class: 'when' }, `${clock(cur.start)} to ${clock(cur.stop)}`, meter((Date.now() - cur.start) / (cur.stop - cur.start)))] : h('div', { class: 'when' }, cat)),
      next ? h('div', { class: 'nxt' }, h('div', { class: 'lab' }, `Next at ${clock(next.start)}`), h('div', { class: 'show' }, next.title)) : h('div'),
      h('div', { class: 'actions' },
        act('fav', on ? 'Favorite' : 'Add to favorites', 'star', () => { live.toggleFav(i); }, { cls: on ? 'starred' : '', attrs: { 'aria-pressed': String(on) } }),
        items.length > 0 && act('guide', 'TV guide', 'guide', () => { live.openGuide = !live.openGuide; drawGuide(); }, { attrs: { 'aria-expanded': String(live.openGuide) } })),
      live.openGuide && items.length ? h('ol', {}, items.slice(0, 30).map(p => h('li', {}, h('span', { class: 'dim' }, `${clock(p.start)} to ${clock(p.stop)}`), h('strong', {}, p.title), p.desc && h('p', {}, p.desc)))) : '');
    if (focused) guide.querySelector(`[data-act=${focused}]`)?.focus();
  };
  const move = i => {
    if (!shown.length) return;
    cursor = Math.max(0, Math.min(shown.length - 1, i));
    const top = Math.floor(cursor / cols) * ROW;
    if (top < list.scrollTop) list.scrollTop = top;
    else if (top + ROW > list.scrollTop + list.clientHeight) list.scrollTop = top + ROW - list.clientHeight;
    render();
  };
  const filter = () => {
    const words = live.text.toLowerCase().split(/\s+/).filter(Boolean);
    // Searching always covers every channel, whatever category is open
    const chosen = words.length ? { label: 'Results', test: () => true } : choice('live', live.cat);
    shown = lib.live.filter(c => chosen.test(c) && words.every(w => c.name.toLowerCase().includes(w)));
    if (live.cat === 'recent' && !words.length) { const order = new Map(recentIds().map((id, n) => [id, n])); shown.sort((a, b) => order.get(a.id) - order.get(b.id)); }
    cursor = shown.findIndex(c => c.id === live.item?.id);
    head.textContent = `${chosen.label || 'All Channels'} (${shown.length.toLocaleString()})`;
    measure();
    list.scrollTop = Math.max(0, Math.floor(cursor / cols) * ROW - 120);
    render();
  };
  const start = i => { playLive(i); const n = shown.indexOf(i); if (n >= 0) move(n); else render(); drawGuide(); };

  list.addEventListener('scroll', () => { cancelAnimationFrame(frame); frame = requestAnimationFrame(render); });
  rows.addEventListener('click', e => {
    const c = shown[e.target.closest('.ch')?.dataset.i];
    if (!c) return;
    if (e.target.closest('.fav')) live.toggleFav(c); else start(c);
  });
  list.addEventListener('keydown', e => {
    const col = cursor % cols;
    const to = { ArrowDown: cursor + cols, ArrowUp: cursor - cols, Home: 0, End: shown.length - 1,
      ...(col > 0 && { ArrowLeft: cursor - 1 }), ...(col < cols - 1 && cursor < shown.length - 1 && { ArrowRight: cursor + 1 }) }[e.key];
    if (e.key === 'ArrowUp' && cursor < cols) return; // leave the list upwards
    if (to !== undefined) { e.preventDefault(); e.stopPropagation(); move(to); }
    if (e.key === 'Enter' && shown[cursor]) { if (shown[cursor].id === live.item?.id) player.fullscreen(); else start(shown[cursor]); }
  });
  new ResizeObserver(() => list.isConnected && render()).observe(list);
  live.paint = () => { render(); drawGuide(); };
  live.play = start;
  live.zap = d => {
    const within = shown.some(c => c.id === live.item?.id) ? shown : lib.live;
    const n = within.findIndex(c => c.id === live.item?.id);
    start(within[(n + d + within.length) % within.length]);
  };
  /** In the window: hide the lists for a bigger picture. In fullscreen: slide the channel list over the video. */
  const drawer = on => {
    player.root.classList.toggle('drawer', on);
    if (on) player.root.append(panel); else if (panel.parentNode !== box) side.after(panel);
    filter();
    if (on) list.focus();
  };
  live.lists = () => {
    if (document.fullscreenElement) return drawer(panel.parentNode === box);
    saveSettings({ wideLive: !settings.wideLive });
    box.classList.toggle('big', settings.wideLive);
  };
  live.closeDrawer = () => { if (!panel || panel.parentNode === box) return false; drawer(false); player.root.focus(); return true; };
  live.fav = () => { const c = document.activeElement === list ? shown[cursor] : live.item; if (c) live.toggleFav(c); };
  live.toggleFav = c => { myList.toggle(c, 'favorites'); if (live.cat === 'fav') filter(); else render(); side.redraw(); drawGuide(); };

  const viewBtn = h('button', { class: 'p-btn', onclick: () => { saveSettings({ channelView: isGrid() ? 'list' : 'grid' }); drawView(); filter(); } });
  const drawView = () => { viewBtn.replaceChildren(icon(isGrid() ? 'rows' : 'grid')); viewBtn.title = isGrid() ? 'Show as list' : 'Show as logos'; viewBtn.setAttribute('aria-label', viewBtn.title); };
  drawView();
  let side = catList('Channels', 'All Channels', 'live', live.cat, c => { live.cat = c; list.scrollTop = 0; filter(); });
  const panel = h('div', { class: 'channels' }, h('div', { class: 'find' }, h('div', { class: 'headline' }, head, viewBtn), h('input', { type: 'search', placeholder: 'Search all channels', 'aria-label': 'Search all channels', value: live.text,
      oninput: e => { live.text = e.target.value; filter(); }, onkeydown: e => { if (e.key === 'Enter') { list.focus(); move(Math.max(0, cursor)); } } })), none, list);
  const box = h('div', { class: `live${settings.wideLive ? ' big' : ''}` }, side, panel, h('div', { class: 'screen' }, player.root), guide);
  requestAnimationFrame(() => {
    if (!box.isConnected) return;
    const wanted = live.start || live.item || lib.live.find(c => c.id === store.get(`last:${server.pid}`)) || lib.live[0];
    live.start = null;
    if (!choice('live', live.cat).test(wanted)) live.cat = ''; // opened from elsewhere: show it in the full list
    if (!live.cat) side.replaceWith(side = catList('Channels', 'All Channels', 'live', '', c => { live.cat = c; list.scrollTop = 0; filter(); }));
    live.item = wanted;
    filter();
    playLive(wanted);
    live.paint();
  });
  return box;
}

/* ---------- My List and search ---------- */
function results(live_, movies, series) {
  return [shelf('Channels', '', live_.map(channelCard)), shelf('Movies', '', movies.map(posterCard)), shelf('Series', '', series.map(posterCard))].filter(Boolean);
}
function listView() {
  const all = myList.all().filter(allowed), of = k => all.filter(i => i.kind === k);
  return all.length ? h('div', { style: 'padding-bottom:36px' }, results(of('live'), of('movie'), of('series')))
    : empty('Your list is empty', 'Use the My List button on a movie, series or channel to keep it here.', h('a', { class: 'btn primary', href: '#/movies' }, 'Browse movies'));
}
function searchView() {
  const out = h('div'), input = h('input', { type: 'search', placeholder: 'Search channels, movies and series', 'aria-label': 'Search everything', value: searchView.text || '', style: 'width:min(620px,100%);min-height:50px;font-size:18px', oninput: () => run() });
  const run = () => {
    const words = (searchView.text = input.value).toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) return out.replaceChildren();
    const find = list => list.filter(i => words.every(w => i.name.toLowerCase().includes(w))).slice(0, 40);
    const r = results(find(lib.live), find(lib.movies), find(lib.series));
    out.replaceChildren(...(r.length ? r : [empty('No results', 'Check the spelling or try a shorter word.')]));
  };
  run();
  requestAnimationFrame(() => input.focus());
  return h('div', { style: 'padding-bottom:36px' }, h('div', { class: 'page', style: 'padding-bottom:0' }, input), out);
}

/* ---------- Servers ---------- */
const adminSide = current => h('div', { class: 'side' }, [['servers', 'Servers', 'server'], ['settings', 'Settings', 'gear']].map(([r, t, i]) => h('a', { href: `#/${r}`, 'aria-current': r === current ? 'page' : null }, icon(i), h('span', {}, t))));
let editing = null;
function serversView() {
  const s = editing === 'new' ? null : servers.find(x => x.pid === editing) || server;
  const kind = s ? (s.type === 'xtream' ? 'xtream' : s.text ? 'file' : 'm3u') : 'xtream';
  const err = h('p', { class: 'err', role: 'alert' }), f = {};
  const field = (key, label, props = {}, wrap) => { f[key] = h('input', { value: s?.[key] || '', autocomplete: 'off', spellcheck: false, ...props }); return h('label', {}, label, wrap ? wrap(f[key]) : f[key]); };
  const proto = h('select', { onchange: () => sync() }, [['xtream', 'Xtream Codes'], ['m3u', 'M3U link'], ['file', 'M3U file']].map(([v, t]) => new Option(t, v, false, v === kind)));
  const url = field('url', '', { placeholder: 'http://example.com:8080' }), urlText = url.firstChild;
  const parts = {
    url, username: field('username', 'Username'),
    password: field('password', 'Password', { type: 'password' }, i => h('span', { class: 'pass' }, i, h('button', { type: 'button', title: 'Show password', 'aria-label': 'Show password', onclick: () => { i.type = i.type === 'password' ? 'text' : 'password'; } }, icon('eye')))),
    file: h('label', {}, s?.text ? 'Replace file (optional)' : 'M3U file', f.file = h('input', { type: 'file', accept: '.m3u,.m3u8,.txt', style: 'padding-top:8px' })),
    epg: field('epg', 'TV guide link (optional, XMLTV)'),
  };
  const sync = () => {
    const k = proto.value;
    url.hidden = k === 'file'; parts.file.hidden = k !== 'file';
    parts.username.hidden = parts.password.hidden = k !== 'xtream';
    urlText.textContent = k === 'xtream' ? 'Server URL' : 'Playlist link';
    f.url.placeholder = k === 'xtream' ? 'http://example.com:8080' : 'http://example.com/playlist.m3u';
  };
  sync();
  const saveBtn = h('button', { class: 'btn primary' }, 'Save');
  const form = h('form', { class: 'panel', onsubmit: async e => {
    e.preventDefault();
    err.textContent = '';
    const v = k => f[k].value.trim();
    let next = { pid: s?.pid || crypto.randomUUID(), type: proto.value === 'xtream' ? 'xtream' : 'm3u', name: v('name'), url: v('url'), epg: v('epg') };
    try {
      if (proto.value === 'file') {
        next.url = '';
        next.text = f.file.files[0] ? await f.file.files[0].text() : s?.text;
        if (!next.text) throw new Error('Choose an M3U file first');
        next.name ||= f.file.files[0]?.name.replace(/\.\w+$/, '') || 'Playlist';
      } else {
        if (!next.url) throw new Error('Enter the address first');
        const fromLink = C.xtreamFromLink(next.url);
        if (proto.value === 'xtream') {
          Object.assign(next, { username: v('username'), password: f.password.value.trim() });
          if (fromLink && !next.username) Object.assign(next, fromLink);
          if (!next.username || !next.password) throw new Error('Enter the username and password');
          try { next.url = C.parseServerUrl(next.url); } catch { throw new Error('That server address is not valid'); }
        } else if (!/^\w+:\/\//.test(next.url)) next.url = 'http://' + next.url;
        try { next.name ||= new URL(next.url).hostname; } catch { throw new Error('That link is not valid'); }
        // Prefer the account API when an M3U link carries a login, but fall back to the plain list
        if (proto.value === 'm3u' && fromLink) {
          const rich = { ...next, type: 'xtream', ...fromLink };
          saveBtn.textContent = 'Checking…';
          if (await getJson(C.apiUrl(rich)).then(C.checkAccount).catch(() => null)) next = rich;
        }
      }
      saveBtn.disabled = true;
      await connect(next, { fresh: true, step: t => { saveBtn.textContent = t; } });
      await idb('playlists', 'readwrite', t => t.put(next));
      const n = servers.findIndex(x => x.pid === next.pid);
      if (n >= 0) servers[n] = next; else servers.push(next);
      editing = null;
      toast(`${next.name} is ready`);
      if (s) route(); else go('home');
    } catch (x) { err.textContent = x.message.replace(/\.?$/, '.'); saveBtn.disabled = false; saveBtn.textContent = 'Save'; }
  } }, h('h2', {}, s ? 'Server details' : 'Add server'), field('name', 'Server name', { placeholder: 'My Server' }), h('label', {}, 'Protocol', proto), parts.url, parts.username, parts.password, parts.file, parts.epg, err,
  h('div', { class: 'actions' }, s && h('button', { type: 'button', class: 'btn danger', onclick: () => removeServer(s) }, 'Remove'), h('span', { class: 'grow' }),
    (servers.length > 0) && h('button', { type: 'button', class: 'btn', onclick: () => { editing = null; route(); } }, 'Cancel'), saveBtn));

  const row = x => {
    const st = health.get(x.pid) || {};
    return h('button', { class: 'srv', 'aria-current': x === s ? 'true' : null, onclick: () => { editing = x.pid; route(); } }, icon('server'),
      h('span', {}, h('strong', {}, x.name), h('small', {}, h('i', { class: `dot ${st.state || ''}` }), st.state ? st.text + (st.expires ? `, expires ${new Date(st.expires).toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' })}` : '') : 'Checking…')),
      h('span', { class: 'grow' }), x === server && h('em', {}, 'In use'));
  };
  const access = (href, name, ic, n) => h('a', { class: 'srv', href }, icon(ic), h('strong', {}, name), h('span', { class: 'grow' }), h('span', { class: 'dim' }, n.toLocaleString()), icon('chevron'));
  const reload = async (x, fresh) => {
    busy = 'Loading…'; route();
    try { await connect(x, { fresh, step: t => { busy = t; const b = $('busy'); if (b) b.textContent = t; } }); toast(fresh ? 'Library refreshed' : `Now using ${x.name}`); }
    catch (e) { toast(e.message); }
    busy = ''; route();
  };
  if (!serversView.checked) { serversView.checked = true; Promise.all(servers.filter(x => !health.get(x.pid)).map(check)).then(() => { if (location.hash === '#/servers' && !document.activeElement?.closest('form')) route(); }); }
  return h('div', { class: 'split' }, adminSide('servers'), h('div', { class: 'content' }, h('div', { class: 'servers' },
    h('div', {}, h('div', { class: 'bar' }, h('h2', {}, 'Servers'), h('button', { class: 'btn primary', onclick: () => { editing = 'new'; route(); $('view').querySelector('form input')?.focus(); } }, icon('plus'), 'Add server')),
      servers.length ? servers.map(row) : h('p', { class: 'dim', style: 'margin-bottom:16px' }, 'Add your Xtream login or M3U playlist, or look around with free sample films.'),
      busy ? h('p', { class: 'dim', id: 'busy' }, busy) : h('div', { class: 'actions', style: 'margin:4px 0 26px' },
        s && s !== server && h('button', { class: 'btn primary', onclick: () => reload(s, false) }, 'Use this server'),
        s && s === server && !s.text && h('button', { class: 'btn', onclick: () => reload(s, true) }, icon('refresh'), 'Refresh library'),
        !servers.some(x => x.demo) && h('button', { class: 'btn', onclick: addDemo }, 'Try the demo')),
      server && [h('h2', { style: 'margin-bottom:14px' }, 'Library access'), access('#/live', 'Live TV', 'tv', lib.live.length), access('#/movies', 'Movies', 'film', lib.movies.length), access('#/series', 'Series', 'series', lib.series.length)]),
    form)));
}
async function removeServer(s) {
  if (!confirm(`Remove "${s.name}"? Its My List and watch history are deleted too.`)) return;
  await idb('playlists', 'readwrite', t => t.delete(s.pid));
  await idb('catalogs', 'readwrite', t => t.delete(s.pid));
  for (const k of ['list', 'progress', 'last', 'recent']) localStorage.removeItem(`${k}:${s.pid}`);
  for (const k of ['live', 'movies', 'series']) localStorage.removeItem(`pins:${s.pid}:${k}`);
  servers = servers.filter(x => x !== s);
  editing = null;
  if (s === server) {
    player.stop(); server = null; full = lib = EMPTY; live.item = null; epg.reset('');
    if (servers[0]) await connect(servers[0]).catch(e => toast(e.message));
  }
  route();
}
async function addDemo() {
  const s = { pid: crypto.randomUUID(), type: 'm3u', demo: true, name: 'Demo', url: '', epg: '', text: await (await request('/demo.m3u')).text() };
  await connect(s, { fresh: true, step: () => {} });
  await idb('playlists', 'readwrite', t => t.put(s));
  servers.push(s);
  go('home');
}

/* ---------- Settings ---------- */
const hash = async pin => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('vista:' + pin)))].map(b => b.toString(16).padStart(2, '0')).join('');
function settingsView() {
  const choose = (key, label, options) => h('label', {}, label, h('select', { onchange: e => { saveSettings({ [key]: e.target.value }); applySubSize(); } }, options.map(([v, t]) => new Option(t, v, false, String(settings[key]) === String(v)))));
  const LANGS = [['bn', 'Bangla'], ['en', 'English'], ['hi', 'Hindi'], ['ar', 'Arabic'], ['ur', 'Urdu'], ['es', 'Spanish'], ['fr', 'French'], ['de', 'German'], ['tr', 'Turkish'], ['pt', 'Portuguese'], ['it', 'Italian'], ['ru', 'Russian']];
  const err = h('p', { class: 'err', role: 'alert' });
  const pin = h('input', { type: 'password', inputMode: 'numeric', autocomplete: 'off', maxLength: 8, style: 'max-width:200px' });
  const relock = () => { applyLocks(); if (live.item && !allowed(live.item)) live.item = null; route(); };
  let parental;
  if (settings.pin && !unlocked) parental = h('form', { class: 'panel', onsubmit: async e => {
    e.preventDefault();
    if (await hash(pin.value) !== settings.pin) { err.textContent = 'That PIN is wrong.'; pin.value = ''; return; }
    unlocked = true; relock();
  } }, h('h2', {}, 'Parental controls'), h('p', { class: 'dim' }, 'Locked categories are hidden. Enter the PIN to show them until the app closes.'), h('label', {}, 'PIN', pin), err, h('div', { class: 'actions' }, h('button', { class: 'btn primary' }, icon('lock'), 'Unlock')));
  else parental = h('form', { class: 'panel', onsubmit: async e => {
    e.preventDefault();
    if (!settings.pin && !/^\d{4,8}$/.test(pin.value)) { err.textContent = 'Choose a PIN of 4 to 8 digits.'; return; }
    saveSettings({ lockWords: words.value, ...(settings.pin ? {} : { pin: await hash(pin.value) }) });
    unlocked = false; relock(); toast('Categories locked');
  } }, h('h2', {}, 'Parental controls'), h('p', { class: 'dim' }, 'Hide categories whose name contains any of these words. They stay hidden until the PIN is entered.'),
  (parental = null, h('label', {}, 'Words, separated by commas', settingsView.words = h('input', { value: settings.lockWords }))),
  !settings.pin && h('label', {}, 'New PIN', pin), err,
  h('div', { class: 'actions' }, h('button', { class: 'btn primary' }, icon('lock'), settings.pin ? 'Lock again' : 'Turn on'),
    settings.pin && h('button', { type: 'button', class: 'btn', onclick: () => { saveSettings({ pin: '' }); unlocked = false; relock(); toast('Parental controls are off'); } }, 'Turn off')));
  const words = settingsView.words;
  return h('div', { class: 'split' }, adminSide('settings'), h('div', { class: 'content' }, h('div', { class: 'settings' },
    h('section', { class: 'panel' }, h('h2', {}, 'Playback'),
      choose('quality', 'Video quality', [['auto', 'Auto'], ['best', 'Always the best'], ['1080', 'Up to 1080p'], ['720', 'Up to 720p'], ['480', 'Up to 480p, saves data']]),
      choose('audioLang', 'Preferred audio language', [['', 'As broadcast'], ...LANGS]),
      choose('liveDelay', 'Live TV delay', [['low', 'Shortest, closest to live'], ['smooth', 'Longer, for a slow or unstable connection']]),
      h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: settings.autoNext, onchange: e => saveSettings({ autoNext: e.target.checked }) }), 'Play the next episode automatically')),
    h('section', { class: 'panel' }, h('h2', {}, 'Subtitles'), choose('subLang', 'Preferred subtitles', [['', 'Off'], ...LANGS]), choose('subSize', 'Size', [['80', 'Small'], ['100', 'Normal'], ['130', 'Large'], ['170', 'Very large']])),
    parental)));
}

/* ================= shell ================= */
const NAV = [['home', 'Home'], ['live', 'Live TV'], ['movies', 'Movies'], ['series', 'Series'], ['mylist', 'My List']];
function drawTools() {
  const page = location.hash.slice(2).split('/')[0], st = health.get(server?.pid);
  $('tools').replaceChildren(
    h('a', { href: '#/search', title: 'Search', 'aria-label': 'Search', 'aria-current': page === 'search' ? 'page' : null }, icon('search')),
    h('a', { href: '#/servers', title: st?.text || 'Servers', 'aria-current': page === 'servers' ? 'page' : null }, h('i', { class: `dot ${st?.state || ''}` }), h('span', { class: 'srvname' }, server?.name || 'Add server')),
    h('a', { href: '#/settings', title: 'Settings', 'aria-label': 'Settings', 'aria-current': page === 'settings' ? 'page' : null }, icon('gear')));
}
let lastPage = '';
function route() {
  const [page = 'home', id = ''] = location.hash.replace(/^#\/?/, '').split('/');
  if (page !== 'live') { if (live.closeDrawer) player.root.classList.remove('drawer');
    if (live.closeDrawer) player.root.querySelector('.channels')?.remove();
    live.paint = live.zap = live.fav = live.play = live.lists = live.closeDrawer = null; player.stop(); }
  stage = null;
  if (page !== 'servers') editing = null;
  const views = { home: homeView, live: liveView, movies: () => gridView('movies'), series: () => id ? detailView('series', decodeURIComponent(id)) : gridView('series'),
    movie: () => detailView('movie', decodeURIComponent(id)), mylist: listView, search: searchView, servers: serversView, settings: settingsView };
  const name = views[page] ? page : 'home';
  const top = $('view').scrollTop;
  const node = !server && !['servers', 'settings'].includes(name)
    ? empty('Welcome to VISTA', 'Connect your Xtream login or M3U playlist to watch live TV, movies and series.', h('button', { class: 'btn primary big', onclick: () => { editing = 'new'; go('servers'); } }, icon('plus'), 'Add server'), h('button', { class: 'btn big', onclick: addDemo }, 'Try the demo'))
    : views[name]();
  $('view').replaceChildren(node);
  $('view').scrollTop = location.hash === lastPage ? top : 0;
  lastPage = location.hash;
  const section = { movie: 'movies' }[name] || name;
  $('nav').replaceChildren(...NAV.map(([r, t]) => h('a', { href: `#/${r}`, 'aria-current': r === section ? 'page' : null }, t)));
  drawTools();
}
addEventListener('hashchange', () => {
  const inNav = document.activeElement?.closest('nav');
  route();
  if (inNav) $('nav').querySelector('[aria-current]')?.focus();
  else if (document.activeElement === document.body) ($('view').querySelector('.bigplay, .btn.primary, .poster, #list') || $('nav').querySelector('[aria-current]'))?.focus({ preventScroll: true });
});

document.addEventListener('fullscreenchange', () => { if (!document.fullscreenElement) live.closeDrawer?.(); });

/** Move focus to the nearest control in a direction, for TV remotes and keyboards. */
function moveFocus(key, scope) {
  const items = [...scope.querySelectorAll('a[href], button:not(:disabled):not([tabindex="-1"]), input, select, [tabindex="0"]')].filter(e => e.checkVisibility());
  const cur = document.activeElement;
  if (!scope.contains(cur) || cur === document.body || cur === scope) { items[0]?.focus(); return; }
  const a = cur.getBoundingClientRect(), vertical = key === 'ArrowUp' || key === 'ArrowDown', sign = /Down|Right/.test(key) ? 1 : -1;
  let best = null, score = Infinity;
  for (const e of items) {
    if (e === cur || e.contains(cur)) continue;
    const b = e.getBoundingClientRect();
    const main = vertical ? (sign > 0 ? b.top - a.bottom : a.top - b.bottom) : (sign > 0 ? b.left - a.right : a.left - b.right);
    if (main < -6) continue;
    const gap = vertical ? Math.max(0, b.left - a.right, a.left - b.right) : Math.max(0, b.top - a.bottom, a.top - b.bottom);
    const off = vertical ? Math.abs(b.left - a.left) : Math.abs(b.top + b.bottom - a.top - a.bottom) / 2;
    const s = Math.max(0, main) + gap * 3 + off * .3;
    if (s < score) { score = s; best = e; }
  }
  best?.focus({ preventScroll: true });
  best?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}
document.addEventListener('keydown', e => {
  if (e.ctrlKey || e.altKey || e.metaKey) return;
  const t = e.target, k = e.key, arrow = k.startsWith('Arrow'), range = t.type === 'range';
  const typing = t.tagName === 'SELECT' || (t.tagName === 'INPUT' && !['range', 'checkbox'].includes(t.type));
  const over = !!stage && !!player.current, isLive = !!live.paint;
  const inPlayer = player.root.contains(t) || document.fullscreenElement === player.root;
  if (typing) { if (t.tagName === 'INPUT' && (k === 'ArrowUp' || k === 'ArrowDown')) { e.preventDefault(); moveFocus(k, document.body); } else if (k === 'Escape') t.blur(); return; }
  const done = () => e.preventDefault();
  if (k === 'Escape' || k === 'Backspace' || k === 'BrowserBack' || k === 'GoBack') {
    done();
    if (player.closeMenu() || live.closeDrawer?.()) return;
    if (document.fullscreenElement || stage) goBack();
    return;
  }
  if (over || isLive) {
    if (k === 'f' || k === 'F') { done(); return player.fullscreen(); }
    if (k === 'm' || k === 'M') { done(); player.video.muted = !player.video.muted; return player.wake(); }
    if (k === 'MediaPlayPause' || k === 'k' || k === 'K' || (k === ' ' && (t === player.root || t === document.body || (inPlayer && t.tagName !== 'BUTTON')))) { done(); return player.toggle(); }
  }
  if (isLive) {
    const full = !!document.fullscreenElement && !t.closest('.channels');
    if (k === 'l' || k === 'L' || (full && k === 'Enter' && t.tagName !== 'BUTTON')) { done(); return live.lists(); }
    if (k === 'PageDown' || k === 'ChannelDown' || (full && t.closest('.p-row') === null && k === 'ArrowDown')) { done(); return live.zap(1); }
    if (k === 'PageUp' || k === 'ChannelUp' || (full && t.closest('.p-row') === null && k === 'ArrowUp')) { done(); return live.zap(-1); }
    if (k === 's' || k === 'S') { done(); return live.fav(); }
  }
  if (over) {
    // Left and right seek, unless the focus is on the control buttons
    if ((k === 'ArrowLeft' || k === 'ArrowRight') && (t === player.root || t === document.body || t.classList.contains('p-seek'))) { done(); return player.skip(k === 'ArrowLeft' ? -10 : 10); }
    if (arrow && t === player.root) { done(); return player.focusControls(); }
  }
  if (k === '/' && !document.fullscreenElement) { done(); return go('search'); }
  if (arrow && !(range && /Left|Right/.test(k))) { done(); player.wake(); moveFocus(k, document.fullscreenElement ? player.root : document.body); }
});

/* ================= start ================= */
// One copy of the app at a time writes My List and history; two open tabs would overwrite each other
servers = await idb('playlists', 'readonly', s => s.getAll());
for (const s of servers) if (!s.type) { // entries from the first version
  const x = C.xtreamFromLink(s.url);
  Object.assign(s, x ? { type: 'xtream', ...x, epg: '', text: undefined } : { type: 'm3u' }, s.url && !x ? { text: undefined } : {});
  await idb('playlists', 'readwrite', t => t.put(s));
}
const first = servers.find(s => s.pid === store.get('active')) || servers[0];
if (first) {
  $('view').replaceChildren(empty(first.name, 'Loading your library…'));
  try { await connect(first); } catch (e) { server = first; toast(e.message); if (!location.hash) location.hash = '#/servers'; }
}
route();
