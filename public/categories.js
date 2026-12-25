// Turns a provider's long category list ("PAKISTAN | NEWS", "CRI | T20 WORLD CUP") into a short grouped menu.
const COUNTRIES = {
  Bangladesh: 'BD BAN BANGLADESH BANGLADESHI', India: 'IN IND INDIA INDIAN', Pakistan: 'PK PAK PAKISTAN PAKISTANI', 'United Kingdom': 'UK GB ENGLAND BRITISH',
  'United States': 'US USA AMERICA AMERICAN', Canada: 'CA CAN CANADA CANADIAN', Australia: 'AU AUS AUSTRALIA', Nepal: 'NP NEPAL NEPALI', 'Sri Lanka': 'LK SRILANKA',
  Afghanistan: 'AF AFG AFGHANISTAN AFGHAN', Arabic: 'AR ARA ARAB ARABIC', 'Saudi Arabia': 'KSA SA SAUDI', UAE: 'AE UAE', Turkey: 'TR TUR TURKEY TURKISH', Iran: 'IR IRAN PERSIAN', France: 'FR FRA FRANCE FRENCH',
  Germany: 'DE GER GERMANY GERMAN', Spain: 'ES ESP SPAIN SPANISH', Italy: 'IT ITA ITALY ITALIAN', Portugal: 'PT POR PORTUGAL PORTUGUESE', Netherlands: 'NL NETHERLANDS DUTCH', Malaysia: 'MY MALAYSIA', Indonesia: 'ID INDONESIA', Philippines: 'PH PHILIPPINES', Brazil: 'BR BRAZIL', Russia: 'RU RUSSIA RUSSIAN',
};
const COUNTRY = new Map(Object.entries(COUNTRIES).flatMap(([name, words]) => words.split(' ').map(w => [w, name])));
const SPORT_CODES = { CRI: 'Cricket', FTB: 'Football', FOOT: 'Football' };
const THEMES = [
  ['Sports', /sport|cricket|football|soccer|golf|tennis|snooker|\b(wwe|ufc|mma|nba|nfl|nhl|mlb|ipl|bpl|psl|fifa|uefa|epl|ppv|f1)\b|boxing|wrestling|rugby|racing|motogp|hockey|basketball|badminton|olympic|premier league|la ?liga|bundesliga|serie a|champions league|world cup/i],
  ['Religious', /islam|quran|religio|christian|church|hindu|\b(gurbani|bhakti|madani|makkah|azan)\b/i],
  ['24/7 channels', /24\s*[/x-]\s*7/i],
  ['Movies', /movie|film|cinema/i], ['News', /news/i], ['Kids', /\bkids?\b|cartoon|child/i], ['Music', /music|songs?\b/i],
];
const ACRONYM = /^(usa|uae|ksa|uk|us|ufc|vip|epl|ipl|bpl|psl|nba|abp|ary|itv|espn|uhd|fhd|hd|3d|ppv)$/;
const SMALL = /^(and|of|the|in|for|on)$/;

/** Calms down ALL CAPS, but leaves short codes such as WWE, T20 and VIP alone. */
export function tidy(s) {
  s = s.replace(/\s+/g, ' ').trim();
  if (/\p{Ll}/u.test(s)) return s;
  return s.replace(/[\p{L}\p{N}'’]+/gu, (w, i) => {
    const low = w.toLowerCase();
    if (SMALL.test(low)) return i ? low : low[0].toUpperCase() + low.slice(1);
    return ACRONYM.test(low) || /\d/.test(w) || (w.length <= 3 && !/[aeiou]/.test(low)) ? w : w[0] + low.slice(1);
  });
}
function place(cat, themes) {
  const m = /^(.+?)(?:\s*[|:]+\s*|\s+[-–]\s+)(.+)$/.exec(cat.trim());
  const head = m?.[1].replace(/^[^\p{L}\p{N}]+/u, '').trim(), code = head?.toUpperCase();
  if (m && COUNTRY.has(code)) return { group: COUNTRY.get(code), label: tidy(m[2]) };
  if (m && SPORT_CODES[code]) return { group: themes ? 'Sports' : SPORT_CODES[code], label: `${SPORT_CODES[code]}: ${tidy(m[2])}` };
  const theme = themes && THEMES.find(([, re]) => re.test(cat));
  if (theme?.[0] === 'Sports') return { group: 'Sports', label: tidy(cat) };
  if (m) return { group: tidy(head), label: tidy(m[2]), head: true };
  const [first, ...rest] = cat.trim().split(/\s+/); // "PAKISTANI DRAMA": whole names only, "IN" is also a word
  if (rest.length && first.length > 3 && COUNTRY.has(first.toUpperCase())) return { group: COUNTRY.get(first.toUpperCase()), label: tidy(rest.join(' ')) };
  if (COUNTRY.has(cat.trim().toUpperCase()) && cat.trim().length > 3) return { group: COUNTRY.get(cat.trim().toUpperCase()), label: 'General' };
  return { group: theme?.[0] || '', label: tidy(cat) };
}
/** @returns [{ name, items: [{ cat, label }] } | { cat, label }] in the provider's own order */
export function groupCategories(cats, { themes = true } = {}) {
  if (cats.length <= 8) return cats.map(cat => ({ cat, label: tidy(cat) }));
  const placed = cats.map(cat => ({ cat, ...place(cat, themes) }));
  // A prefix used once is not a group; see whether the theme fits instead
  const uses = new Map();
  for (const p of placed) uses.set(p.group, (uses.get(p.group) || 0) + 1);
  for (const p of placed) if (p.head && uses.get(p.group) < 2) {
    p.group = (themes && THEMES.find(([, re]) => re.test(p.cat))?.[0]) || '';
    p.label = tidy(p.cat);
  }
  const groups = new Map(), out = [];
  for (const p of placed) {
    if (!p.group) { out.push({ cat: p.cat, label: p.label }); continue; }
    if (!groups.has(p.group)) { const g = { name: p.group, items: [] }; groups.set(p.group, g); out.push(g); }
    groups.get(p.group).items.push({ cat: p.cat, label: p.label });
  }
  return out.map(g => g.items?.length === 1 ? { cat: g.items[0].cat, label: tidy(g.items[0].cat) } : g);
}
