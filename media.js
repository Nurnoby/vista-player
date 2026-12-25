// FFmpeg bridge: repackages (or, when needed, re-encodes) anything the browser cannot play into MP4.
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';

const TEXT_SUBS = /^(subrip|srt|ass|ssa|mov_text|webvtt|text)$/;

let ffmpeg = process.env.FFMPEG_PATH;
try { ffmpeg ||= createRequire(import.meta.url)('ffmpeg-static'); } catch { /* reported below */ }
// Programs cannot run from inside the packaged app archive
ffmpeg = ffmpeg?.replace(/app\.asar(?=[\\/])/, 'app.asar.unpacked');

const PROTOCOLS = /^(https?|rtmps?|rtsps?|rtp|udp|mmsh?):\/\//i;
const fail = (status, message) => Object.assign(new Error(message), { status });

function inputArgs(p) {
  const url = p.get('url') || '';
  if (!ffmpeg || !existsSync(ffmpeg)) throw fail(501, 'The video converter is missing. Reinstall the app');
  if (!PROTOCOLS.test(url)) throw fail(400, 'This kind of link is not supported');
  const args = ['-hide_banner', '-nostdin'];
  if (/^http/i.test(url)) {
    args.push('-user_agent', p.get('ua') || 'VLC/3.0.20 LibVLC/3.0.20', '-rw_timeout', '20000000',
      '-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '4');
    if (p.get('ref')) args.push('-referer', p.get('ref'));
  } else if (/^rtsp/i.test(url)) args.push('-rtsp_transport', 'tcp');
  return { url, args };
}

export function parseInfo(log) {
  const d = /Duration: (\d+):(\d\d):(\d\d(?:\.\d+)?)/.exec(log);
  const info = { duration: d ? +d[1] * 3600 + +d[2] * 60 + +d[3] : 0, begin: +/Duration:[^\n]*start: (-?[\d.]+)/.exec(log)?.[1] || 0, video: null, audio: [], subs: [] };
  // Only the input section; a stream line may be followed by its own metadata block
  for (const m of log.matchAll(/^ +Stream #0:(\d+)(?:\[\w+\])?(?:\((\w+)\))?: (Video|Audio|Subtitle): (.*)$/gm)) {
    const [line, index, lang, kind, rest] = m;
    const codec = /^\w+/.exec(rest)?.[0] || '';
    if (kind !== 'Video') {
      const after = log.slice(m.index + line.length).split(/^ +Stream #/m)[0];
      if (kind === 'Subtitle' && !TEXT_SUBS.test(codec)) continue; // picture subtitles (PGS, DVD) have no text to show
      info[kind === 'Audio' ? 'audio' : 'subs'].push({ index: +index, codec, lang: lang === 'und' ? '' : lang || '', title: /^\s+title\s*: (.+)$/m.exec(after)?.[1].trim() || '' });
    } else if (!/attached pic/.test(rest)) {
      const size = /, (\d{2,5})x(\d{2,5})/.exec(rest);
      const v = { index: +index, codec, width: +size?.[1] || 0, height: +size?.[2] || 0, pix: /, (yuvj?\d+p\w*|\w+p\d+le)/.exec(rest)?.[1] || '' };
      if (!info.video || v.width > info.video.width) info.video = v;
    }
  }
  return info;
}

const cache = new Map();
export async function mediaInfo(p) {
  const { url, args } = inputArgs(p);
  const hit = cache.get(url);
  if (hit && Date.now() - hit.at < 600e3) return hit.info;
  const log = await new Promise((ok, no) => {
    let text = '';
    const child = spawn(ffmpeg, [...args, '-i', url], { windowsHide: true });
    const timer = setTimeout(() => child.kill(), 40000);
    child.stderr.on('data', d => { if (text.length < 1e6) text += d; });
    child.on('error', no);
    child.on('close', () => { clearTimeout(timer); ok(text); });
  });
  const info = parseInfo(log);
  if (!info.video && !info.audio.length) throw fail(502, reason(log));
  if (cache.size > 200) cache.clear();
  cache.set(url, { at: Date.now(), info });
  return info;
}
function reason(log) {
  const code = /Server returned (\d{3}|4XX|5XX)[^\n]*|HTTP error (\d{3})/.exec(log);
  if (code) return `The provider answered with error ${code[1] || code[2]}`;
  if (/Invalid data/.test(log)) return 'The link does not contain a playable video';
  return 'The stream could not be opened';
}

/** Copied video can only start on a keyframe; find the one at or before t so sound, subtitles and the clock agree. */
export async function keyframe(p) {
  const t = Math.max(0, Number(p.get('t')) || 0), info = await mediaInfo(p);
  if (!t || !info.video) return t;
  const { url, args } = inputArgs(p);
  const out = await new Promise(ok => {
    let text = '';
    const c = spawn(ffmpeg, [...args, '-v', 'error', '-ss', String(t), '-noaccurate_seek', '-i', url, '-map', `0:${info.video.index}`, '-c', 'copy', '-copyts', '-frames:v', '1', '-f', 'framecrc', 'pipe:1'], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const timer = setTimeout(() => c.kill(), 8000);
    c.stdout.on('data', d => { text += d; });
    c.on('error', () => ok('')).on('close', () => { clearTimeout(timer); ok(text); });
  });
  const tb = /#tb 0: (\d+)\/(\d+)/.exec(out), pts = /^0,\s*-?\d+,\s*(-?\d+)/m.exec(out);
  const at = tb && pts ? pts[1] * tb[1] / tb[2] - info.begin : t;
  return at >= 0 && at <= t ? at : t;
}

const subtitles = new Map(); // conversion id -> WebVTT text so far
export const subtitleText = (id, from) => (subtitles.get(id) || '').slice(from);

const ENCODERS = {
  h264_nvenc: ['-preset', 'p4', '-cq', '23'],
  h264_qsv: ['-global_quality', '23'],
  h264_amf: ['-quality', 'speed'],
  libx264: ['-preset', 'veryfast', '-crf', '22'],
};
let encoder;
/** Use the graphics card when it can encode; it keeps 4K smooth and the processor cool. */
function pickEncoder() {
  return encoder ??= (async () => {
    for (const name of Object.keys(ENCODERS).slice(0, 3)) {
      const code = await new Promise(ok => {
        const c = spawn(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=s=640x360:r=25', '-frames:v', '5', '-pix_fmt', 'yuv420p', '-c:v', name, '-f', 'null', '-'], { windowsHide: true, stdio: 'ignore' });
        const t = setTimeout(() => c.kill(), 6000);
        c.on('error', () => ok(1)).on('close', x => { clearTimeout(t); ok(x); });
      });
      if (code === 0) return name;
    }
    return 'libx264';
  })();
}

/** @param p url, t (start seconds), a (audio stream), hevc=1 if the browser decodes it, force=1 to re-encode */
export async function convert(res, p) {
  const info = await mediaInfo(p);
  const { url, args } = inputArgs(p);
  const start = Math.max(0, Number(p.get('t')) || 0);
  const v = info.video;
  const limit = Math.max(0, parseInt(p.get('h'), 10) || 0);
  const shrink = v && limit && v.height > limit;
  const copy = v && !p.has('force') && !shrink && (
    v.codec === 'h264' ? /^(yuvj?420p)?$/.test(v.pix)
    : v.codec === 'hevc' ? p.has('hevc') : ['vp9', 'av1'].includes(v.codec));
  args.push('-loglevel', 'error', '-fflags', '+genpts+discardcorrupt');
  if (v && !copy) args.push('-hwaccel', 'auto');
  // A hair past the keyframe, so rounding never selects the one before
  if (start) args.push('-ss', (start + .002).toFixed(3), '-noaccurate_seek');
  args.push('-i', url);
  if (v) {
    args.push('-map', `0:${v.index}`);
    if (copy) args.push('-c:v', 'copy', ...(v.codec === 'hevc' ? ['-tag:v', 'hvc1'] : []));
    else {
      const enc = await pickEncoder();
      args.push('-vf', `bwdif=deint=interlaced,scale=${shrink ? `-2:${limit}` : "'min(1920,iw)':-2"},format=yuv420p`, '-c:v', enc, ...ENCODERS[enc], '-g', '50');
    }
  }
  const a = info.audio.find(x => x.index === Number(p.get('a')) && p.has('a')) || info.audio[0];
  if (a) args.push('-map', `0:${a.index}`, '-c:a', 'aac', '-ac', '2', '-b:a', '192k', '-af', 'aresample=async=1');
  args.push('-sn', '-dn', '-map_metadata', '-1', '-map_chapters', '-1', '-max_muxing_queue_size', '4096',
    '-movflags', 'frag_keyframe+empty_moov+default_base_moof', '-frag_duration', '1000000', '-f', 'mp4', 'pipe:1');
  const sub = p.has('s') && info.subs.find(x => x.index === Number(p.get('s'))), id = p.get('id');
  if (sub && id) args.push('-map', `0:${sub.index}`, '-c:s', 'webvtt', '-flush_packets', '1', '-f', 'webvtt', 'pipe:3');
  if (res.destroyed) return;

  const child = spawn(ffmpeg, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'pipe'] });
  res.on('close', () => { child.kill(); setTimeout(() => subtitles.delete(id), 120e3).unref(); }); // the page may still be collecting
  child.stdio[3].on('error', () => {}).setEncoding('utf8').on('data', d => { if (sub && id) subtitles.set(id, (subtitles.get(id) || '') + d); });
  let log = '';
  child.stderr.on('data', d => { log = (log + d).slice(-4000); });
  await new Promise((ok, no) => {
    child.on('error', no);
    child.stdout.once('readable', ok);
    child.on('close', () => no(fail(502, reason(log))));
  });
  if (res.destroyed) return;
  if (child.stdout.readableLength === 0) throw fail(502, reason(log));
  res.writeHead(200, { 'content-type': 'video/mp4', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  child.stdout.pipe(res);
}
