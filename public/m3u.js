/** Parse an M3U playlist into { epg, channels }. */
export function parseM3u(text, sourceUrl = '') {
  // A direct HLS stream rather than a channel list
  if (/^#EXT-X-(STREAM-INF|TARGETDURATION)/m.test(text)) {
    const name = sourceUrl.split(/[?#]/)[0].split('/').pop() || 'Stream';
    return { epg: '', channels: sourceUrl ? [{ name, url: sourceUrl, group: 'Ungrouped', logo: '', id: '' }] : [] };
  }
  const channels = [];
  let epg = '', cur = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/^\uFEFF/, '').trim();
    if (!line) continue;
    if (line.startsWith('#EXTM3U')) {
      epg = (/(?:x-tvg-url|url-tvg)="([^"]+)"/i.exec(line)?.[1] || '').split(',')[0].trim();
    } else if (line.startsWith('#EXTINF:')) {
      const a = {};
      const rest = line.replace(/([\w-]+)="([^"]*)"/g, (_, k, v) => { a[k.toLowerCase()] = v.trim(); return ''; });
      const comma = rest.indexOf(',');
      cur = {
        name: (comma >= 0 ? rest.slice(comma + 1).trim() : '') || a['tvg-name'] || '',
        id: a['tvg-id'] || '', logo: a['tvg-logo'] || '', group: a['group-title'] || '',
        ua: a['user-agent'] || a['http-user-agent'], ref: a['http-referrer'],
        type: a['tvg-type'] || a.type || '', plot: a.plot || '', backdrop: a.backdrop || '',
      };
    } else if (line.startsWith('#EXTGRP:')) {
      cur.group ||= line.slice(8).trim();
    } else if (/^#EXTVLCOPT:http-user-agent=/i.test(line)) {
      cur.ua = line.slice(line.indexOf('=') + 1);
    } else if (/^#EXTVLCOPT:http-referrer=/i.test(line)) {
      cur.ref = line.slice(line.indexOf('=') + 1);
    } else if (line[0] !== '#') {
      // Kodi style: url|User-Agent=x&Referer=y
      const [url, opts] = line.split('|');
      if (opts) for (const [k, v] of new URLSearchParams(opts)) {
        if (/^user-agent$/i.test(k)) cur.ua = v;
        if (/^referr?er$/i.test(k)) cur.ref = v;
      }
      if (/^[a-z][\w+.-]*:\/\//i.test(url)) {
        channels.push({ ...cur, url, name: cur.name || url, group: cur.group || 'Ungrouped', logo: cur.logo || '', id: cur.id || '' });
      }
      cur = {};
    }
  }
  return { epg, channels };
}

