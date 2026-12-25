// Fills in missing channel logos from the public iptv-org database. Only the database is downloaded; no channel names leave this PC.
import { readFile, writeFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { countryOf, nameKeys } from './public/names.js';

const API = 'https://iptv-org.github.io/api/';
const FILE = path.join(os.tmpdir(), 'vista-logos-2.json');

export function buildIndex(channels, logos) {
  const urls = new Map();
  for (const l of logos) if (/^https?:/.test(l.url)) {
    const list = urls.get(l.channel) || [];
    if (l.in_use && !l.feed) list.unshift(l.url); else list.push(l.url);
    urls.set(l.channel, list.slice(0, 4)); // some links are dead, so keep alternatives
  }
  const strict = {}, loose = {};
  const add = (map, key, entry) => { if (key) (Object.hasOwn(map, key) ? map[key] : map[key] = []).push(entry); };
  for (const c of channels) {
    if (!urls.has(c.id)) continue;
    const entry = [c.country, urls.get(c.id)];
    for (const n of [c.name, ...(c.alt_names || [])]) {
      const k = nameKeys(n);
      add(strict, k.strict, entry); add(loose, k.loose, entry);
    }
  }
  return { strict, loose };
}
export function findLogo(index, name, cat = '') {
  const cc = countryOf(name) || countryOf(cat), k = nameKeys(name);
  const get = (map, key) => key && Object.hasOwn(map, key) ? map[key] : [];
  const exact = get(index.strict, k.strict);
  const near = cc ? get(index.loose, k.loose).find(e => e[0] === cc) : null;
  const sameCountry = cc && exact.find(e => e[0] === cc);
  // Without a country match, accept a name only when a single channel in the world has it
  return (sameCountry || near || (new Set(exact.map(e => e[1][0])).size === 1 ? exact[0] : null))?.[1] || [];
}

let index;
export function logoIndex() {
  index ??= (async () => {
    const age = await stat(FILE).then(s => Date.now() - s.mtimeMs, () => Infinity);
    if (age < 14 * 864e5) try { return JSON.parse(await readFile(FILE, 'utf8')); } catch { /* rebuild */ }
    const load = async f => { const r = await fetch(API + f, { signal: AbortSignal.timeout(60000) }); if (!r.ok) throw new Error(`Logo list: error ${r.status}`); return r.json(); };
    const built = buildIndex(...await Promise.all([load('channels.json'), load('logos.json')]));
    writeFile(FILE, JSON.stringify(built)).catch(() => {});
    return built;
  })();
  index.catch(() => { index = null; });
  return index;
}
