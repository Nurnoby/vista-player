import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { parseM3u } from '../public/m3u.js';
import * as C from '../public/catalog.js';
import { parseXmltv, parseTime } from '../epg.js';
import { parseInfo } from '../media.js';
import { rewriteHls } from '../server.js';

test('m3u attributes, commas, groups and headers', () => {
  const r = parseM3u(`\uFEFF#EXTM3U x-tvg-url="http://e/g.xml"\r
#EXTINF:-1 tvg-id="a.uk" tvg-logo="http://l/a.png" group-title="News, UK",Alpha, HD\r
#EXTVLCOPT:http-user-agent=Foo/1\r
http://s/1.m3u8\r
#EXTINF:-1,Beta
#EXTGRP:Sport
http://s/2|User-Agent=Bar&Referer=http://r/
`);
  assert.equal(r.epg, 'http://e/g.xml');
  assert.equal(r.channels.length, 2);
  const [a, b] = r.channels;
  assert.deepEqual([a.name, a.group, a.id, a.ua], ['Alpha, HD', 'News, UK', 'a.uk', 'Foo/1']);
  assert.deepEqual([b.name, b.group, b.url, b.ua, b.ref], ['Beta', 'Sport', 'http://s/2', 'Bar', 'http://r/']);
});

test('a direct HLS stream becomes one channel', () => {
  assert.equal(parseM3u('#EXTM3U\n#EXT-X-TARGETDURATION:6\nx.ts', 'http://s/live.m3u8').channels[0].url, 'http://s/live.m3u8');
});

test('xtream addresses, links and escaping', () => {
  assert.equal(C.parseServerUrl('h.com:8080/'), 'http://h.com:8080');
  const s = C.xtreamFromLink('http://h.com:8080/get.php?username=a%26b&password=p%2Fw&type=m3u_plus');
  assert.deepEqual(s, { url: 'http://h.com:8080', username: 'a&b', password: 'p/w' });
  assert.equal(C.xtreamFromLink('http://h.com/list.m3u'), null);
  assert.equal(C.streamUrl(s, { kind: 'movie', id: '7', ext: 'mkv' }), 'http://h.com:8080/movie/a%26b/p%2Fw/7.mkv');
  assert.equal(C.streamUrl(s, { kind: 'live', id: '7' }, 'ts'), 'http://h.com:8080/live/a%26b/p%2Fw/7.ts');
});

test('m3u entries are sorted into live, movies and series', () => {
  const c = C.catalogFromM3u(`#EXTM3U
#EXTINF:-1 group-title="News",News 24
http://s/live/u/p/1.ts
#EXTINF:-1 group-title="Films",Heat (1995)
http://s/movie/u/p/2.mkv
#EXTINF:-1 group-title="Shows",Lost S01 E02 Pilot Two
http://s/series/u/p/3.mp4
#EXTINF:-1 group-title="Shows",Lost S01E01
http://s/series/u/p/4.mp4`);
  assert.equal(c.live[0].name, 'News 24');
  assert.deepEqual([c.movies[0].name, c.movies[0].year], ['Heat', '1995']);
  assert.equal(c.series.length, 1);
  assert.deepEqual(C.sortEpisodes(c.series[0].episodes).map(e => [e.episode, e.name]), [[1, 'Episode 1'], [2, 'Pilot Two']]);
  assert.deepEqual(c.cats.movies, ['Films']);
});

test('xtream responses tolerate missing and odd data', () => {
  assert.throws(() => C.checkAccount({ user_info: { auth: 0 } }), /wrong/);
  assert.throws(() => C.checkAccount({ user_info: { auth: 1, status: 'Expired' } }), /expired/);
  assert.throws(() => C.checkAccount([]), /Xtream/);
  const c = C.catalogFromXtream({ liveCats: [{ category_id: '1', category_name: 'A' }, { category_id: '2', category_name: 'Empty' }],
    live: [{ stream_id: 5, name: 'X', category_id: 1, stream_icon: null }], movies: { user_info: 0 }.none, series: null });
  assert.deepEqual([c.live[0].cat, c.live[0].img, c.cats.live], ['A', '', ['A']]);
  const d = C.detailsFromXtream({ kind: 'series', name: 'S' }, { info: [], episodes: [[{ id: 9, episode_num: '1', title: 'S - S01E01 - Go', season: 1 }]] });
  assert.deepEqual([d.episodes[0].name, d.episodes[0].season], ['Go', 1]);
});

test('hls rewriting covers segments, keys and headers', () => {
  const out = rewriteHls('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="k.bin"\nseg/1.ts?t=1&b=2', 'http://s/a/i.m3u8', new URLSearchParams({ ua: 'X' }));
  assert.ok(out.includes('URI="/proxy?url=http%3A%2F%2Fs%2Fa%2Fk.bin&ua=X"'));
  assert.ok(out.endsWith('/proxy?url=http%3A%2F%2Fs%2Fa%2Fseg%2F1.ts%3Ft%3D1%26b%3D2&ua=X'));
});

test('xmltv: gzip, tiny chunks, timezones, window, name fallback', async () => {
  const now = parseTime('20260101120000 +0000');
  assert.equal(parseTime('20260101140000 +0200'), now);
  const xml = `<tv><channel id="A.uk"><display-name>Alpha é</display-name></channel>
<programme start="20260101080000 +0000" stop="20260101090000 +0000" channel="A.uk"><title>Old</title></programme>
<programme channel="A.uk" stop="20260101150000 +0200" start="20260101133000 +0200"><title lang="en">Tom &amp; J</title></programme></tv>`;
  for (const data of [Buffer.from(xml), zlib.gzipSync(xml)]) {
    const g = await parseXmltv((async function* () { for (let i = 0; i < data.length; i += 7) yield data.subarray(i, i + 7); })(), now);
    assert.deepEqual(g.lookup('a.UK').map(p => p.title), ['Tom & J']);
    assert.equal(g.lookup('', 'ALPHA É').length, 1);
    assert.equal(g.lookup('zzz').length, 0);
  }
});

test('ffmpeg stream listing: languages, titles, cover art', () => {
  const i = parseInfo(`Input #0, matroska,webm, from 'x':
  Duration: 01:02:03.50, start: 0.000000, bitrate: 1 kb/s
  Stream #0:0: Video: hevc (Main 10), yuv420p10le(tv, bt2020nc), 3840x1600 [SAR 1:1], 24 fps
  Stream #0:1(eng): Audio: ac3, 48000 Hz, 5.1(side), fltp, 640 kb/s (default)
    Metadata:
      title           : Surround
  Stream #0:2[0x102](ben): Audio: dts (DTS), 48000 Hz
  Stream #0:3: Video: mjpeg, yuvj420p(pc), 4000x6000, 90k tbr (attached pic)
  Stream #0:4(ben): Subtitle: subrip
  Stream #0:5(eng): Subtitle: hdmv_pgs_subtitle
`);
  assert.equal(i.duration, 3723.5);
  assert.deepEqual(i.subs, [{ index: 4, codec: 'subrip', lang: 'ben', title: '' }]);
  assert.deepEqual(i.video, { index: 0, codec: 'hevc', width: 3840, height: 1600, pix: 'yuv420p10le' });
  assert.deepEqual(i.audio, [{ index: 1, codec: 'ac3', lang: 'eng', title: 'Surround' }, { index: 2, codec: 'dts', lang: 'ben', title: '' }]);
});

test('channel names match across providers', async () => {
  const { nameKeys, countryOf } = await import('../public/names.js');
  const { buildIndex, findLogo } = await import('../logos.js');
  assert.equal(countryOf('BD-loc: SOMOY tv NEWS'), 'BD');
  assert.equal(countryOf('Sky News'), '');
  assert.equal(countryOf('GREEN TV'), '');
  assert.equal(nameKeys('UK | BBC One (FHD)').strict, 'bbcone');
  assert.equal(nameKeys('সময় টিভি').strict, 'সময়টিভি'.normalize('NFKD'));
  const ix = buildIndex([{ id: 'S.bd', name: 'Somoy News TV', country: 'BD' }, { id: 'N.bd', name: 'NTV', country: 'BD' }, { id: 'N.in', name: 'NTV', country: 'IN' }],
    [{ channel: 'S.bd', url: 'http://l/s' }, { channel: 'N.bd', url: 'http://l/bd' }, { channel: 'N.in', url: 'http://l/in' }]);
  assert.equal(findLogo(ix, 'BD-loc: SOMOY tv NEWS')[0], 'http://l/s');
  assert.equal(findLogo(ix, 'IN: NTV HD')[0], 'http://l/in');
  assert.equal(findLogo(ix, 'NTV').length, 0);
  assert.equal(findLogo(ix, 'constructor').length, 0);
});
test('single-channel xtream guide', () => {
  const b = s => Buffer.from(s).toString('base64');
  assert.deepEqual(C.shortEpg({ epg_listings: [{ title: b('সংবাদ'), description: '', start_timestamp: '10', stop_timestamp: '20' }] }), [{ start: 10000, stop: 20000, title: 'সংবাদ', desc: '' }]);
  assert.deepEqual(C.shortEpg(null), []);
});

test('long category lists become a short grouped menu', async () => {
  const { groupCategories, tidy } = await import('../public/categories.js');
  const cats = ['ISLAMIC', 'CRICKET', 'CRI | T20 WORLD CUP (2026)', 'WWE (VIP)', 'Premier League (Live Events)', 'GOLF', 'TENNIS', 'SNOOKER', 'PAKISTAN | NEWS', 'PAKISTAN | ENTERTAINMENT',
    '24/7 RAMAZAN SPECIAL JEETO PAKISTAN SHOW', 'BIGG BOSS S20 2026 24/7', 'INDIAN | SHOW', 'INDIAN | SPORTS', 'FOO | ONE', 'FOO | TWO', 'BAR | ALONE'];
  const g = groupCategories(cats), names = g.map(x => x.name ? `${x.name}(${x.items.length})` : x.label);
  assert.deepEqual(names, ['Islamic', 'Sports(7)', 'Pakistan(2)', '24/7 channels(2)', 'India(2)', 'Foo(2)', 'Bar | Alone']);
  assert.deepEqual(g[2].items.map(x => x.label), ['News', 'Entertainment']);
  assert.equal(g[1].items[1].label, 'Cricket: T20 World Cup (2026)');
  assert.deepEqual(g.flatMap(x => x.items || [x]).map(x => x.cat).sort(), [...cats].sort());
  assert.equal(tidy('BIGG BOSS S20 2026 24/7'), 'Bigg Boss S20 2026 24/7');
  assert.equal(groupCategories(['A | B', 'A | C'])[0].items, undefined);
});
