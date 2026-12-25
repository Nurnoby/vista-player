import { h, icon, settings, store, request, sourceQuery, duration, toast } from './ui.js';

const DIRECT = { m3u8: 'hls', flv: 'flv', mp4: 'native', m4v: 'native', webm: 'native', mp3: 'native', aac: 'native', m4a: 'native', ogg: 'native' };
const hevc = MediaSource.isTypeSupported('video/mp4; codecs="hvc1.1.6.L153.B0"');
const langName = code => { try { return new Intl.DisplayNames([navigator.language], { type: 'language' }).of(code); } catch { return code; } };

/** One player, moved between the Live TV pane and the movie page. */
export function createPlayer(hooks) {
  const video = h('video', { playsInline: true });
  const status = h('div', { class: 'p-status', role: 'status' });
  const btn = (name, label, fn, cls = '') => h('button', { class: `p-btn ${cls}`, title: label, 'aria-label': label, onclick: fn }, icon(name));
  const back = btn('back', 'Back', () => hooks.close(), 'p-vod');
  const title = h('div', { class: 'p-title' });
  const live = h('button', { class: 'p-live', title: 'Jump to live', onclick: () => { catchUp(true); video.play().catch(() => {}); } }, 'LIVE');
  const playBtn = btn('pause', 'Pause', () => toggle());
  const seek = h('input', { type: 'range', class: 'p-seek p-vod', min: 0, max: 1000, value: 0, step: 1, 'aria-label': 'Position' });
  const time = h('span', { class: 'p-time p-vod' });
  const muteBtn = btn('volume', 'Mute', () => { video.muted = !video.muted; });
  const vol = h('input', { type: 'range', class: 'p-vol', min: 0, max: 1, step: .05, value: 1, 'aria-label': 'Volume' });
  const liveBtns = [btn('panel', 'Channel list', () => hooks.lists(), 'p-tv'), btn('prev', 'Previous channel (Page Up)', () => hooks.zap(-1), 'p-tv'), btn('down', 'Next channel (Page Down)', () => hooks.zap(1), 'p-tv')];
  const nextBtn = btn('next', 'Next episode', () => hooks.next());
  const menu = h('div', { class: 'p-menu', hidden: true });
  let openMenu = '', menuBtn = null;
  const chip = (name, label, iconName, cls = '') => {
    const text = h('span', {});
    const b = h('button', { class: `p-btn p-chip ${cls}`, title: label, 'aria-label': label, 'aria-haspopup': 'menu', onclick: () => {
      if (!menu.hidden && openMenu === name) { menu.hidden = true; return; }
      openMenu = name; menuBtn = b; menu.hidden = false; drawMenu(); (menu.querySelector('[aria-checked=true]') || menu.querySelector('button'))?.focus();
    } }, iconName && icon(iconName), text);
    b.text = text;
    return b;
  };
  const speedBtn = chip('speed', 'Speed', '', 'p-vod'), audioBtn = chip('audio', 'Audio', 'audio'), subBtn = chip('subs', 'Subtitles', 'cc'), qualityBtn = chip('quality', 'Quality', 'tune');
  const FITS = [['contain', 'Whole picture'], ['cover', 'Fill the screen'], ['fill', 'Stretch']];
  let fit = 0, speed = 1;
  const pipBtn = btn('pip', 'Small window', () => (document.pictureInPictureElement ? document.exitPictureInPicture() : video.requestPictureInPicture()).catch(() => toast('The small window is not available yet')));
  const fitBtn = btn('fit', 'Picture size', () => { fit = (fit + 1) % FITS.length; video.style.objectFit = FITS[fit][0]; toast(FITS[fit][1]); });
  const root = h('div', { class: 'player', tabIndex: -1 }, video, status,
    h('div', { class: 'p-top' }, back, title, live), menu,
    h('div', { class: 'p-bar' }, seek, h('div', { class: 'p-row' }, playBtn,
      btn('back10', 'Back 10 seconds', () => skip(-10), 'p-vod'), btn('fwd10', 'Forward 10 seconds', () => skip(10), 'p-vod'),
      liveBtns, nextBtn, muteBtn, vol, time, h('span', { class: 'grow' }), pipBtn, fitBtn, speedBtn, audioBtn, subBtn, qualityBtn, btn('full', 'Fullscreen', () => fullscreen()))));

  let cur = null, engine = null, session = 0, mode = '', offset = 0, info = null, audioIndex = null;
  let stall;
  let limit = 0, fullHeight = 0, baseMode = '';
  let force = false, played = false, retries = 0, target = null, seekTimer, idle, watchdog;

  const captions = video.addTextTrack('subtitles', 'Subtitles');
  captions.mode = 'hidden';
  let subIndex = null, subTimer;
  const clearCaptions = () => { clearInterval(subTimer); for (const c of [...captions.cues || []]) captions.removeCue(c); captions.mode = 'hidden'; };
  /** FFmpeg writes the subtitles next to the picture; collect them as they appear. */
  function followSubtitles(id, me) {
    let from = 0, rest = '';
    captions.mode = 'showing';
    const secs = t => t.split(':').reduce((a, x) => a * 60 + +x, 0);
    subTimer = setInterval(async () => {
      const { text } = await request(`/api/subs?id=${id}&from=${from}`).then(r => r.json()).catch(() => ({ text: '' }));
      if (me !== session || (!text && !rest)) return;
      from += text.length;
      const blocks = (rest + text).split(/\r?\n\r?\n/);
      rest = text ? blocks.pop() : ''; // nothing new: the last one is complete
      for (const b of blocks) {
        const m = /([\d:.]+) --> ([\d:.]+)[^\n]*\n([\s\S]+)/.exec(b);
        if (m) { const c = new VTTCue(secs(m[1]), secs(m[2]), m[3]); c.line = -4; captions.addCue(c); } // clear of the controls
      }
    }, 1000);
  }

  const say = (text, bad) => { status.replaceChildren(...(text ? [h('p', {}, text)] : [])); status.classList.toggle('bad', !!bad); };
  const now = () => target ?? offset + video.currentTime;
  const total = () => mode === 'convert' ? info?.duration || 0 : Number.isFinite(video.duration) ? video.duration : 0;

  let cushion = 2; // seconds of safety buffer for live; grows if the connection stutters
  function catchUp(jump) {
    if (!cur?.live || mode === 'native' || !video.buffered.length) return;
    if (mode === 'hls') { if (jump && engine?.liveSyncPosition) video.currentTime = engine.liveSyncPosition; return; }
    if (settings.liveDelay !== 'low' && !jump) return;
    const end = video.buffered.end(video.buffered.length - 1), behind = end - video.currentTime;
    if (jump || behind > cushion + 4) { if (behind > cushion) video.currentTime = end - cushion; video.playbackRate = 1; }
    else if (behind > cushion + 1) video.playbackRate = 1.1;
    else if (behind <= cushion) video.playbackRate = 1;
  }

  function release() {
    session++;
    clearTimeout(seekTimer); clearTimeout(watchdog); clearTimeout(stall);
    target = null;
    clearCaptions();
    video.playbackRate = video.defaultPlaybackRate = cur && !cur.live ? speed : 1;
    try { engine?.destroy(); } catch { /* already gone */ }
    engine = null;
    video.removeAttribute('src');
    video.load();
  }
  function stop() {
    if (cur) report();
    release();
    cur = null; mode = '';
    menu.hidden = true;
    if (document.fullscreenElement === root) document.exitFullscreen();
  }
  function report() { if (cur && !cur.live && played && total() > 0) hooks.progress(cur, now(), total()); }

  /** @param item {url, ua, ref, title, sub, live, start, hasNext} */
  async function play(item) {
    if (cur) report();
    release();
    cur = item; info = null; audioIndex = subIndex = null; speed = 1; force = played = false; retries = 0; offset = 0; cushion = 2; limit = fullHeight = 0;
    root.classList.toggle('is-live', !!item.live);
    captions.mode = 'hidden';
    title.replaceChildren(h('strong', {}, item.title), item.sub ? h('span', {}, item.sub) : '');
    nextBtn.hidden = !item.hasNext;
    menu.hidden = true; labels();
    seek.value = 0; time.textContent = '';
    wake();
    say('Loading…');
    const me = session;
    let kind = 'convert';
    if (/^https?:/i.test(item.url)) {
      const ext = /\.(\w+)$/.exec(new URL(item.url).pathname)?.[1].toLowerCase();
      kind = DIRECT[ext] || (ext === 'ts' && item.live ? 'mpegts' : ext && ext !== 'php' ? 'convert' : '');
      if (!kind) {
        try { kind = (await (await request(`/api/probe?${sourceQuery(item)}`)).json()).type; }
        catch (e) { if (me === session) problem(e.message); return; }
        if (me !== session) return;
        if (kind === 'native') kind = 'convert';
      }
    }
    baseMode = kind;
    load(kind, item.start || 0);
  }

  async function load(kind, at = 0) {
    release();
    const me = session;
    mode = kind; offset = 0;
    const src = `${location.origin}/proxy?${sourceQuery(cur)}`;
    if (kind === 'hls') loadHls(src, me, at);
    else if (kind === 'mpegts' || kind === 'flv') {
      engine = mpegts.createPlayer({ type: kind, url: src, isLive: !!cur.live }, { autoCleanupSourceBuffer: true, enableStashBuffer: settings.liveDelay !== 'low' });
      engine.on(mpegts.Events.ERROR, type => setTimeout(() => me === session && broken(type === mpegts.ErrorTypes.MEDIA_ERROR)));
      engine.on(mpegts.Events.LOADING_COMPLETE, () => setTimeout(() => me === session && cur.live && broken(false), 4000));
      engine.attachMediaElement(video);
      engine.load();
    } else if (kind === 'native') {
      video.src = src + (at ? `#t=${at}` : '');
    } else {
      try { info ??= await (await request(`/api/media?${sourceQuery(cur)}`)).json(); }
      catch (e) { if (me === session) cur.live && (played || cur.alt) ? broken(false) : problem(e.message); return; }
      if (me !== session) return;
      const want = settings.audioLang && info.audio.find(a => a.lang.slice(0, 2) === settings.audioLang);
      audioIndex ??= (want || info.audio[0])?.index ?? null;
      if (subIndex == null) subIndex = (settings.subLang && info.subs.find(s => s.lang.slice(0, 2) === settings.subLang)?.index) || -1;
      if (at && !cur.live) at = await request(`/api/keyframe?${sourceQuery(cur, { t: at })}`).then(r => r.json()).then(r => r.t, () => at);
      if (me !== session) return;
      offset = cur.live ? 0 : at;
      const q = sourceQuery(cur, { t: offset });
      if (audioIndex != null) q.set('a', audioIndex);
      if (hevc) q.set('hevc', 1);
      if (force) q.set('force', 1);
      if (limit) q.set('h', limit);
      if (subIndex > 0) { const id = crypto.randomUUID(); q.set('s', subIndex); q.set('id', id); followSubtitles(id, me); }
      video.src = `/convert?${q}`;
    }
    // Nothing on screen and no error either: see whether FFmpeg understands the stream
    if (kind !== 'convert') watchdog = setTimeout(async () => {
      if (video.readyState >= 2) return;
      const found = await request(`/api/media?${sourceQuery(cur)}`).then(r => r.json()).catch(() => null);
      if (me !== session || video.readyState >= 2) return;
      if (found) { info = found; load('convert', at); } else if (cur.live) broken(false);
    }, 9000);
    video.play().catch(e => { if (me === session && e.name === 'NotAllowedError') say('Press play to start'); });
  }

  function loadHls(src, me, at) {
    const hls = engine = new Hls({ lowLatencyMode: false, ...(cur.live && settings.liveDelay === 'low' ? { liveSyncDurationCount: 2, maxLiveSyncPlaybackRate: 1.1 } : {}), startPosition: at || -1, capLevelToPlayerSize: false });
    let recovered = 0;
    hls.on(Hls.Events.ERROR, (_, d) => {
      if (me !== session) return;
      // Codecs the browser has never heard of (MPEG-2 video) only show up as unreadable segments
      if (!d.fatal && !played && d.details === Hls.ErrorDetails.FRAG_PARSING_ERROR) return void setTimeout(() => me === session && broken(true));
      if (!d.fatal) return;
      const media = d.type === Hls.ErrorTypes.MEDIA_ERROR || /codec|incompatible/i.test(d.details);
      if (media && !/codec|incompatible/i.test(d.details) && recovered++ < 1) return hls.recoverMediaError();
      setTimeout(() => me === session && broken(media));
    });
    hls.on(Hls.Events.MANIFEST_PARSED, () => {
      const max = +settings.quality;
      if (max) hls.autoLevelCapping = Math.max(0, hls.levels.reduce((b, l, i) => l.height <= max && l.height > (hls.levels[b]?.height ?? 0) ? i : b, -1));
      else if (settings.quality === 'best') hls.nextLevel = hls.levels.length - 1;
    });
    const prefer = (tracks, lang) => tracks.findIndex(t => (t.lang || '').slice(0, 2) === lang);
    hls.on(Hls.Events.AUDIO_TRACKS_UPDATED, () => { const i = settings.audioLang ? prefer(hls.audioTracks, settings.audioLang) : -1; if (i >= 0) hls.audioTrack = i; });
    hls.on(Hls.Events.SUBTITLE_TRACKS_UPDATED, () => { hls.subtitleTrack = settings.subLang ? prefer(hls.subtitleTracks, settings.subLang) : -1; });
    hls.loadSource(src);
    hls.attachMedia(video);
  }

  /** Something failed: convert it, reconnect a live channel, or explain. */
  async function broken(formatProblem) {
    const at = now() || cur.start || 0;
    if (formatProblem && mode !== 'convert') { say('Converting this format…'); return load('convert', at); }
    if (formatProblem && !force && mode === 'convert') { force = true; say('Converting this format…'); return load('convert', at); }
    if (cur.live && played && retries < 4) {
      const me = session, kind = mode;
      retries++;
      say('Connection lost. Reconnecting…');
      setTimeout(() => { if (me === session) { info = null; load(kind); } }, 1500 * retries);
      return;
    }
    if (cur.live && !played && cur.alt) return play({ ...cur, url: cur.alt, alt: null }); // direct stream refused: use HLS
    const me = session;
    let why = '';
    if (/^http/i.test(cur.url)) await request(`/api/probe?${sourceQuery(cur)}`).catch(e => { why = e.message; });
    if (me === session) problem(why || 'The stream stopped or its format is not supported');
  }
  function problem(text) {
    const at = now();
    release();
    say(`${cur.live ? 'This channel' : 'This video'} cannot be played. ${text}.`, true);
    status.append(h('div', { class: 'actions' },
      h('button', { class: 'btn', onclick: () => play({ ...cur, start: at || cur.start }) }, 'Try again'),
      h('button', { class: 'btn', onclick: async () => { await navigator.clipboard.writeText(cur.url); toast('Link copied. It may contain your login, so keep it private.'); } }, 'Copy link')));
  }

  function toggle() { if (!cur) return; if (video.paused) video.play().catch(() => {}); else video.pause(); wake(); }
  function seekTo(t) {
    if (!cur || cur.live || !total()) return;
    t = Math.max(0, Math.min(total() - 1, t));
    if (mode !== 'convert') { video.currentTime = t; return paint(); }
    const local = t - offset;
    for (let i = 0; i < video.buffered.length; i++) {
      if (local >= video.buffered.start(i) && local < video.buffered.end(i) - 1) { clearTimeout(seekTimer); target = null; video.currentTime = local; return paint(); }
    }
    target = t; // restart the conversion there, once the user has settled on a position
    paint();
    clearTimeout(seekTimer);
    seekTimer = setTimeout(() => { say('Loading…'); load('convert', t); }, 350);
  }
  const skip = d => { seekTo(now() + d); wake(); };
  function fullscreen() {
    if (document.fullscreenElement) document.exitFullscreen();
    else root.requestFullscreen().catch(() => toast('Fullscreen is not available here'));
  }
  function wake() {
    root.classList.remove('idle');
    clearTimeout(idle);
    idle = setTimeout(() => { if (!video.paused && menu.hidden) root.classList.add('idle'); }, 3000);
  }
  function paint() {
    if (!cur || cur.live) return;
    const d = total();
    seek.max = d || 1;
    if (document.activeElement !== seek || !seek.matches(':active')) seek.value = now();
    fill(seek);
    seek.setAttribute('aria-valuetext', duration(now()));
    time.textContent = d ? `${duration(now())} / ${duration(d)}` : duration(now());
  }
  const fill = r => r.style.setProperty('--at', `${(r.value - r.min) / (r.max - r.min) * 100}%`);

  const trackName = (t, i) => t.title || t.name || (t.lang && langName(t.lang)) || `Track ${i + 1}`;
  /** Each menu is a list of [label, selected, action]. */
  const MENUS = {
    speed: () => [.5, .75, 1, 1.25, 1.5, 2].map(v => [`${v}×`, v === speed, () => { speed = v; video.playbackRate = video.defaultPlaybackRate = v; }]),
    audio: () => mode === 'hls' ? engine.audioTracks.map((t, i) => [trackName(t, i), i === engine.audioTrack, () => { engine.audioTrack = i; }])
      : mode === 'convert' && info ? info.audio.map((t, i) => [`${trackName(t, i)}, ${t.codec.toUpperCase()}`, t.index === audioIndex, () => { const at = now(); audioIndex = t.index; load('convert', cur.live ? 0 : at); }]) : [],
    subs: () => {
      if (mode === 'hls' && engine.subtitleTracks.length) return [['Off', engine.subtitleTrack < 0, () => { engine.subtitleTrack = -1; }], ...engine.subtitleTracks.map((t, i) => [trackName(t, i), i === engine.subtitleTrack, () => { engine.subtitleTrack = i; }])];
      if (mode !== 'convert' || !info?.subs.length || cur.live) return [];
      const set = v => () => { const at = now(); subIndex = v; load('convert', at); };
      return [['Off', !(subIndex > 0), set(-1)], ...info.subs.map((t, i) => [trackName(t, i), t.index === subIndex, set(t.index)])];
    },
    quality: () => {
      const rows = hooks.versions(cur).map(o => [o.name, false, o.play]);
      if (rows.length) rows.unshift([cur.title, true, () => {}]);
      if (mode === 'hls' && engine.levels.length > 1) return [...rows, ['Auto', engine.autoLevelEnabled, () => { engine.nextLevel = -1; }],
        ...engine.levels.map((l, i) => [`${l.height ? l.height + 'p, ' : ''}${(l.bitrate / 1e6).toFixed(1)} Mbps`, !engine.autoLevelEnabled && i === engine.currentLevel, () => { engine.nextLevel = i; }]).reverse()];
      // One quality only: smaller sizes can still be made here
      const sizes = [1080, 720, 480, 360, 240].filter(s => s < fullHeight);
      const set = v => () => { const at = now(); limit = v; say('Changing quality…'); load(v ? 'convert' : baseMode, cur.live ? 0 : at); };
      return sizes.length ? [...rows, [`Original, ${fullHeight}p`, !limit, set(0)], ...sizes.map(s => [`${s}p`, limit === s, set(s)])] : rows;
    },
  };
  function drawMenu() {
    menu.replaceChildren(...MENUS[openMenu]().map(([label, on, fn]) => h('button', { role: 'menuitemradio', 'aria-checked': String(on), onclick: () => { menu.hidden = true; menuBtn.focus(); fn(); labels(); } }, label)),
      openMenu === 'quality' && !(mode === 'hls' && engine.levels.length > 1) ? h('small', {}, 'Smaller sizes are converted on this PC, so they do not use less internet.') : '');
  }
  function labels() {
    const ready = cur && mode && (mode !== 'hls' || engine) && (mode !== 'convert' || info);
    const get = k => ready ? MENUS[k]() : [];
    const short = (list, i) => (list?.[i]?.lang || '').slice(0, 3).toUpperCase();
    speedBtn.text.textContent = `${speed}×`;
    audioBtn.hidden = get('audio').length < 2;
    audioBtn.text.textContent = mode === 'hls' ? short(engine?.audioTracks, engine?.audioTrack) : short(info?.audio, info?.audio.findIndex(t => t.index === audioIndex));
    subBtn.hidden = !get('subs').length;
    subBtn.text.textContent = mode === 'hls' ? short(engine?.subtitleTracks, engine?.subtitleTrack) : short(info?.subs, info?.subs.findIndex(t => t.index === subIndex));
    qualityBtn.hidden = get('quality').length < 2;
    qualityBtn.text.textContent = video.videoHeight ? `${mode === 'hls' && engine?.autoLevelEnabled && engine.levels.length > 1 ? 'Auto ' : ''}${limit || video.videoHeight}p` : '';
  }
  video.addEventListener('resize', labels);

  video.addEventListener('playing', () => {
    if (!limit) fullHeight = info?.video?.height || video.videoHeight || 0;
    labels();
    hooks.media({ height: fullHeight, audio: info?.audio || [], duration: total() });
    played = true; target = null; say(''); wake();
    const me = session;
    clearTimeout(watchdog);
    if (mode === 'convert') return;
    // Picture without sound (AC3, DTS) or sound without picture (HEVC) raises no error, so look for it
    watchdog = setTimeout(async () => {
      retries = 0;
      if (video.paused || me !== session) return;
      const silent = video.webkitAudioDecodedByteCount === 0, blind = video.videoWidth === 0;
      if (!silent && !blind) return;
      const found = await request(`/api/media?${sourceQuery(cur)}`).then(r => r.json()).catch(() => null);
      if (me !== session || !found) return;
      if ((silent && found.audio.length) || (blind && found.video)) { info = found; load('convert', cur.live ? 0 : now()); }
    }, 4000);
  });
  video.addEventListener('waiting', () => {
    if (!cur) return;
    if (cur.live && played && video.currentTime > 5) cushion = Math.min(8, cushion + 1.5);
    say('Buffering…');
    clearTimeout(stall);
    const me = session;
    // A live stream that stays frozen has usually lost its connection without saying so
    if (cur.live && played) stall = setTimeout(() => { if (me === session && !video.paused && video.readyState < 3) broken(false); }, 8000);
  });
  video.addEventListener('error', () => { if (cur && video.getAttribute('src') && !engine) broken(true); });
  video.addEventListener('ended', () => {
    if (!cur) return;
    if (cur.live) return broken(false);
    if (mode === 'convert' && total() - now() > 30) return load('convert', now()); // connection dropped midway
    hooks.progress(cur, total(), total());
    hooks.ended();
  });
  let last = 0;
  video.addEventListener('timeupdate', () => { catchUp(); paint(); if (Math.abs(video.currentTime - last) > 5) { last = video.currentTime; report(); } });
  const showPlay = () => {
    const label = video.paused ? 'Play' : 'Pause';
    playBtn.replaceChildren(icon(video.paused ? 'play' : 'pause'));
    playBtn.title = label; playBtn.setAttribute('aria-label', label);
  };
  video.addEventListener('play', showPlay);
  video.addEventListener('pause', () => { showPlay(); report(); wake(); });
  video.volume = vol.value = store.get('volume', 1);
  video.addEventListener('volumechange', () => {
    store.set('volume', video.volume);
    vol.value = video.muted ? 0 : video.volume; fill(vol);
    muteBtn.replaceChildren(icon(video.muted || !video.volume ? 'muted' : 'volume'));
  });
  fill(vol);
  vol.addEventListener('input', () => { video.muted = false; video.volume = vol.value; });
  seek.addEventListener('input', () => { fill(seek); time.textContent = `${duration(+seek.value)} / ${duration(total())}`; });
  seek.addEventListener('change', () => seekTo(+seek.value));
  video.addEventListener('click', toggle);
  video.addEventListener('dblclick', fullscreen);
  root.addEventListener('pointermove', wake);
  root.addEventListener('focusin', wake);
  addEventListener('pagehide', report);

  return { root, video, play, stop, toggle, skip, fullscreen, wake, get current() { return cur; }, get mode() { return mode; },
    closeMenu() { const open = !menu.hidden; menu.hidden = true; if (open) menuBtn?.focus(); return open; },
    message: text => say(text), focusControls() { wake(); playBtn.focus(); } };
}
