// Channel names differ between providers and guides: "BD-loc: SOMOY tv NEWS", "Somoy TV (HD)", "Somoy News TV".
const PREFIX = /^\s*(?:[\[(|]\s*)?([a-z]{2,3})(?:[-_ ][a-z0-9]{1,8})?\s*(?:[\])|:]+|\s[-–]\s)\s*/i;
export const plainName = name => String(name).replace(PREFIX, '') || name;
/** Two-letter country from a prefix such as "BD-loc:", "[IN]" or "UK |". */
export function countryOf(name) {
  const c = PREFIX.exec(name || '')?.[1].toUpperCase() || '';
  return { GB: 'UK', USA: 'US', IND: 'IN', BAN: 'BD', BGD: 'BD', PAK: 'PK' }[c] || (c.length === 2 ? c : '');
}
export function nameKeys(name) {
  const words = String(name || '').replace(PREFIX, '').toLowerCase().normalize('NFKD').replace(/\p{M}(?<=[\u0300-\u036f])/gu, '')
    .replace(/[\[(].*?[\])]/g, ' ').replace(/\b(f?u?hd|sd|4k|8k|hevc|h\.?26[45]|1080[pi]?|720p?|raw|vip|backup|live)\b/g, ' ')
    .replace(/&/g, ' and ').match(/[\p{L}\p{M}\p{N}+]+/gu) || [];
  const strict = words.join('');
  const loose = words.filter(w => !/^(tv|news|television)$/.test(w)).join('').replace(/tv$/, '');
  return { strict, loose: loose.length >= 4 && !/^\d+$/.test(loose) ? loose : '' };
}
