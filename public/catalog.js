// Turns an Xtream account or an M3U playlist into one shape:
// { live, movies, series, epg, cats: { live, movies, series } }
import { parseM3u } from './m3u.js';

const VIDEO_FILE = /\.(mp4|mkv|avi|mov|webm|m4v|mpg|wmv)$/i;
const EPISODE = /^(.*?)[\s._-]*\bS(\d{1,2})[\s._-]*E(\d{1,4})\b[\s._:-]*(.*)$/i;

export function splitTitle(raw) {
  const name = String(raw ?? '').trim();
  const m = /[\s(\[]+((?:19|20)\d{2})[)\]]?\s*$/.exec(name);
  const useful = m && /[(\[]/.test(m[0]);
  return { name: (useful ? name.slice(0, m.index).trim() : name) || 'Untitled', year: useful ? m[1] : '' };
}
export const is4k = item => /\b(4K|UHD|2160p)\b/i.test(item.name + ' ' + (item.cat || ''));

/* ---------- M3U ---------- */
export function classify(c) {
  if (/^movies?$/i.test(c.type)) return 'movie';
  if (/^(series|tvshows?)$/i.test(c.type)) return 'series';
  if (/^live$/i.test(c.type)) return 'live';
  let path = c.url;
  try { path = new URL(c.url).pathname; } catch { /* keep the raw text */ }
  if (/\/series\//.test(path)) return 'series';
  if (VIDEO_FILE.test(path)) return EPISODE.test(c.name) ? 'series' : 'movie';
  return /\/movie\//.test(path) ? 'movie' : 'live';
}
export function catalogFromM3u(text, sourceUrl) {
  const { epg, channels } = parseM3u(text, sourceUrl);
  const live = [], movies = [], shows = new Map();
  for (const c of channels) {
    const base = { url: c.url, ua: c.ua, ref: c.ref, cat: c.group, img: c.logo, plot: c.plot, backdrop: c.backdrop };
    const kind = classify(c);
    if (kind === 'live') live.push({ ...base, kind, id: c.url, name: c.name, epgId: c.id });
    else if (kind === 'movie') movies.push({ ...base, kind, id: c.url, ...splitTitle(c.name) });
    else {
      const m = EPISODE.exec(c.name) || [, c.name, 1, 0, ''];
      const { name, year } = splitTitle(m[1] || c.name);
      const id = `${c.group}/${name}`;
      if (!shows.has(id)) shows.set(id, { kind, id, name, year, cat: c.group, img: c.logo, backdrop: c.backdrop || '', episodes: [] });
      const list = shows.get(id).episodes;
      const e = +m[3] || list.length + 1;
      list.push({ kind: 'episode', id: c.url, url: c.url, ua: c.ua, ref: c.ref, img: c.logo, plot: c.plot, season: +m[2], episode: e, name: m[4] || `Episode ${e}` });
    }
  }
  return finish({ epg, live, movies, series: [...shows.values()] });
}
function finish(c) {
  const cats = list => [...new Set(list.map(i => i.cat))];
  c.cats ??= { live: cats(c.live), movies: cats(c.movies), series: cats(c.series) };
  return c;
}

/* ---------- Xtream Codes ---------- */
export function parseServerUrl(s) {
  const u = new URL(/^https?:\/\//i.test(s) ? s : 'http://' + s);
  return u.origin + u.pathname.replace(/\/(player_api|get|xmltv)\.php$|\/+$/i, '').replace(/\/+$/, '');
}
/** An M3U link that is really an Xtream account gives a much richer library through the API. */
export function xtreamFromLink(link) {
  try {
    const u = new URL(link), q = u.searchParams;
    if (/\/get\.php$/.test(u.pathname) && q.get('username') && q.get('password')) {
      return { url: parseServerUrl(link), username: q.get('username'), password: q.get('password') };
    }
  } catch { /* not a link */ }
  return null;
}
const creds = s => `${encodeURIComponent(s.username)}/${encodeURIComponent(s.password)}`;
const query = s => new URLSearchParams({ username: s.username, password: s.password });
export const xtreamEpg = s => `${s.url}/xmltv.php?${query(s)}`;
export const apiUrl = (s, extra = {}) => `${s.url}/player_api.php?${query(s)}&${new URLSearchParams(extra)}`;

/** Built when needed, so an edited password also applies to saved items. */
export function streamUrl(server, item, liveFormat = 'm3u8') {
  if (item.url) return item.url;
  const dir = { live: 'live', movie: 'movie', episode: 'series' }[item.kind];
  return `${server.url}/${dir}/${creds(server)}/${item.id}.${item.kind === 'live' ? liveFormat : item.ext || 'mp4'}`;
}

const arr = v => Array.isArray(v) ? v : v && typeof v === 'object' ? Object.values(v) : [];
const text = v => (v == null || typeof v === 'object' ? '' : String(v).trim());

export function checkAccount(data) {
  const u = data?.user_info;
  if (!u) throw new Error('This server did not answer like an Xtream server. Check the address.');
  if (+u.auth !== 1) throw new Error('The username or password is wrong.');
  if (u.status && u.status !== 'Active') throw new Error(`This account is ${String(u.status).toLowerCase()}.`);
  return { expires: +u.exp_date ? +u.exp_date * 1000 : 0, connections: +u.max_connections || 0,
    formats: arr(u.allowed_output_formats) };
}
export function catalogFromXtream(raw) {
  const names = list => new Map(arr(list).map(c => [String(c.category_id), text(c.category_name) || 'Other']));
  const lc = names(raw.liveCats), mc = names(raw.movieCats), sc = names(raw.seriesCats);
  const cat = (map, i) => map.get(String(i.category_id ?? arr(i.category_ids)[0])) || 'Other';
  const c = {
    live: arr(raw.live).map(i => ({ kind: 'live', id: String(i.stream_id), name: text(i.name) || 'Untitled', img: text(i.stream_icon), cat: cat(lc, i), epgId: text(i.epg_channel_id) })),
    movies: arr(raw.movies).map(i => ({ kind: 'movie', id: String(i.stream_id), ...splitTitle(i.name), img: text(i.stream_icon), cat: cat(mc, i), rating: +i.rating || 0, added: +i.added || 0, ext: text(i.container_extension) })),
    series: arr(raw.series).map(i => ({ kind: 'series', id: String(i.series_id), ...splitTitle(i.name), img: text(i.cover), cat: cat(sc, i), rating: +i.rating || 0, added: +i.last_modified || 0,
      plot: text(i.plot), backdrop: text(arr(i.backdrop_path)[0]) })),
  };
  // Keep the provider's own category order, minus empty ones
  const order = (map, list) => { const used = new Set(list.map(i => i.cat)); return [...new Set([...map.values(), 'Other'])].filter(n => used.has(n)); };
  c.cats = { live: order(lc, c.live), movies: order(mc, c.movies), series: order(sc, c.series) };
  return c;
}
const unbase = s => { try { return new TextDecoder().decode(Uint8Array.from(atob(s), c => c.charCodeAt(0))).trim(); } catch { return text(s); } };
export function shortEpg(data) {
  return arr(data?.epg_listings).map(p => ({ start: +p.start_timestamp * 1000, stop: +p.stop_timestamp * 1000, title: unbase(p.title || ''), desc: unbase(p.description || '') }))
    .filter(p => p.title && p.stop > p.start).sort((a, b) => a.start - b.start);
}
export function detailsFromXtream(item, data) {
  const i = data?.info && !Array.isArray(data.info) ? data.info : {};
  const release = text(i.releasedate || i.release_date || i.releaseDate);
  const out = {
    plot: text(i.plot || i.description) || item.plot || '', cast: text(i.cast || i.actors), director: text(i.director),
    genre: text(i.genre), year: item.year || (/\d{4}/.exec(release)?.[0] ?? ''), rating: +i.rating || item.rating || 0,
    duration: +i.duration_secs || 0, released: release, backdrop: text(arr(i.backdrop_path)[0] ?? (typeof i.backdrop_path === 'string' ? i.backdrop_path : '')) || item.backdrop || '',
    img: item.img || text(i.movie_image || i.cover_big || i.cover),
  };
  if (item.kind === 'movie') out.ext = text(data?.movie_data?.container_extension) || item.ext;
  else out.episodes = Object.entries(data?.episodes || {}).flatMap(([s, list]) => arr(list).map(e => ({
    kind: 'episode', id: String(e.id), season: +(e.season ?? s) || 0, episode: +e.episode_num || 0,
    name: (EPISODE.exec(text(e.title))?.[4]) || text(e.title) || `Episode ${e.episode_num}`,
    ext: text(e.container_extension), img: text(e.info?.movie_image), plot: text(e.info?.plot || e.info?.overview),
    duration: +e.info?.duration_secs || 0,
  })));
  return out;
}
export const sortEpisodes = list => [...list].sort((a, b) => a.season - b.season || a.episode - b.episode);
