// Turns the JPEG frames streamed by the extension (captures of the agent tab)
// into a video file. Frames go straight to disk so long recordings do not
// sit in memory. Encoding uses ffmpeg when it is installed and falls back to a
// dependency-free Motion-JPEG AVI writer otherwise.
import {spawn, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const sessions = new Map(); // recId -> session

let ffmpegPath;
export function findFfmpeg() {
  if (ffmpegPath !== undefined) return ffmpegPath;
  const candidates = [process.env.FIREFOX_PILOT_FFMPEG, 'ffmpeg'].filter(Boolean);
  ffmpegPath = null;
  for (const c of candidates) {
    const r = spawnSync(c, ['-hide_banner', '-version'], {stdio: 'ignore', windowsHide: true});
    if (r.status === 0) {
      ffmpegPath = c;
      break;
    }
  }
  return ffmpegPath;
}

function stamp() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

export function createSession({outputDir, tabId, url, format = 'mp4', fps = 15, maxSeconds = 600, name}) {
  const recId = `rec_${stamp()}_${Math.random().toString(36).slice(2, 6)}`;
  const base = (name || recId).replace(/[^\w.-]+/g, '_');
  const framesDir = path.join(outputDir, '.frames', recId);
  fs.mkdirSync(framesDir, {recursive: true});
  const session = {
    recId,
    tabId,
    url,
    format,
    fps,
    framesDir,
    outFile: path.join(outputDir, `${base}.${['webm', 'avi', 'gif'].includes(format) ? format : 'mp4'}`),
    frames: [], // {file, ts}
    writes: [],
    startedAt: Date.now(),
    endedAt: null,
    endReason: null,
    autoStopTimer: null,
    onAutoStop: null,
  };
  session.autoStopTimer = setTimeout(() => {
    session.endReason = `auto-stopped after ${maxSeconds}s`;
    session.onAutoStop?.(session);
  }, maxSeconds * 1000);
  session.autoStopTimer.unref?.();
  sessions.set(recId, session);
  return session;
}

export function getSession(recId) {
  return sessions.get(recId) || null;
}

export function listSessions() {
  return [...sessions.values()].map(s => ({
    recId: s.recId,
    tabId: s.tabId,
    url: s.url,
    frames: s.frames.length,
    seconds: Math.round((Date.now() - s.startedAt) / 1000),
  }));
}

export function addFrame(recId, base64, ts = Date.now()) {
  const s = sessions.get(recId);
  if (!s || s.endedAt) return;
  const file = path.join(s.framesDir, `f${String(s.frames.length).padStart(6, '0')}.jpg`);
  s.frames.push({file, ts});
  s.writes.push(fs.promises.writeFile(file, Buffer.from(base64, 'base64')));
}

export function markEnded(recId, reason) {
  const s = sessions.get(recId);
  if (s && !s.endReason) s.endReason = reason;
}

// Finish a session: flush writes, encode, clean up frames. Returns a summary.
export async function finalize(recId, {keepFrames = false} = {}) {
  const s = sessions.get(recId);
  if (!s) throw new Error(`Unknown recording ${recId}`);
  sessions.delete(recId);
  clearTimeout(s.autoStopTimer);
  s.endedAt = Date.now();
  await Promise.allSettled(s.writes);

  const seconds = (s.endedAt - s.startedAt) / 1000;
  if (s.frames.length === 0) {
    fs.rmSync(s.framesDir, {recursive: true, force: true});
    return {recId, frames: 0, seconds, path: null, note: 'No frames were captured.'};
  }

  // Each frame is shown until the next one arrives (capture timing varies);
  // the last one lasts until stop.
  const durations = s.frames.map((f, i) => {
    const next = i + 1 < s.frames.length ? s.frames[i + 1].ts : s.endedAt;
    return Math.max(1, next - f.ts) / 1000;
  });
  const {width, height} = jpegSize(fs.readFileSync(s.frames[0].file));

  let encoder;
  const ff = s.format === 'avi' ? null : findFfmpeg();
  if (ff) {
    await encodeWithFfmpeg(ff, s, durations, width, height);
    encoder = 'ffmpeg';
  } else {
    if (!s.outFile.endsWith('.avi')) s.outFile = s.outFile.replace(/\.\w+$/, '.avi');
    writeMjpegAvi(s.outFile, s.frames, durations, Math.min(s.fps, 10), width, height);
    encoder = 'mjpeg-avi';
  }
  if (!keepFrames) fs.rmSync(s.framesDir, {recursive: true, force: true});
  const bytes = fs.statSync(s.outFile).size;
  return {
    recId,
    path: s.outFile,
    frames: s.frames.length,
    seconds: Math.round(seconds * 10) / 10,
    size: `${width}x${height}`,
    bytes,
    encoder,
    ...(s.endReason ? {endReason: s.endReason} : {}),
    ...(keepFrames ? {framesDir: s.framesDir} : {}),
  };
}

function encodeWithFfmpeg(ff, s, durations, width, height) {
  const W = width - (width % 2);
  const H = height - (height % 2);
  const q = p => `'${p.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`;
  const lines = ['ffconcat version 1.0'];
  s.frames.forEach((f, i) => {
    lines.push(`file ${q(f.file)}`, `duration ${durations[i].toFixed(3)}`);
  });
  // The concat demuxer ignores the last duration unless the file repeats.
  lines.push(`file ${q(s.frames[s.frames.length - 1].file)}`);
  const listFile = path.join(s.framesDir, 'list.ffconcat');
  fs.writeFileSync(listFile, lines.join('\n'));

  let vf = `scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2,fps=${s.fps},format=yuv420p`;
  if (s.format === 'gif') {
    // Small shareable GIF: max 800px wide, max 10 fps, one palette per clip.
    const gw = Math.min(800, W);
    vf = `fps=${Math.min(s.fps, 10)},scale=${gw}:-1:flags=lanczos,split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4`;
  }
  const codec = s.format === 'gif'
    ? []
    : s.format === 'webm'
    ? ['-c:v', 'libvpx-vp9', '-b:v', '0', '-crf', '36', '-row-mt', '1', '-deadline', 'realtime']
    : ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '24', '-movflags', '+faststart'];
  const args = ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', listFile, '-vf', vf, ...codec, s.outFile];
  return new Promise((resolve, reject) => {
    const p = spawn(ff, args, {windowsHide: true});
    let err = '';
    p.stderr.on('data', d => (err += d));
    p.on('error', reject);
    p.on('close', code => (code === 0 ? resolve() : reject(new Error(`ffmpeg failed (${code}): ${err.slice(-600)}`))));
  });
}

export function jpegSize(buf) {
  let i = 2;
  while (i < buf.length) {
    if (buf[i] !== 0xff) {
      i++;
      continue;
    }
    const marker = buf[i + 1];
    const len = buf.readUInt16BE(i + 2);
    if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb)) {
      return {height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7)};
    }
    i += 2 + len;
  }
  return {width: 1280, height: 720};
}

// Minimal Motion-JPEG AVI (RIFF) writer, used when ffmpeg is not installed.
// Variable frame timing is resampled to a constant frame rate by repeating frames.
export function writeMjpegAvi(outFile, frames, durations, fps, width, height) {
  const order = [];
  let t = 0;
  const total = durations.reduce((a, b) => a + b, 0);
  let fi = 0;
  let acc = durations[0];
  for (let k = 0; t < total; k++, t = k / fps) {
    while (fi < frames.length - 1 && t >= acc) {
      fi++;
      acc += durations[fi];
    }
    order.push(fi);
  }
  if (order.length === 0) order.push(0);

  const fd = fs.openSync(outFile, 'w');
  let pos = 0;
  const write = buf => {
    fs.writeSync(fd, buf, 0, buf.length, pos);
    pos += buf.length;
  };
  const u32 = v => {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(v >>> 0);
    return b;
  };
  const fourcc = s => Buffer.from(s, 'ascii');

  const avih = Buffer.alloc(56);
  avih.writeUInt32LE(Math.round(1e6 / fps), 0);
  avih.writeUInt32LE(0x10, 12); // AVIF_HASINDEX
  avih.writeUInt32LE(order.length, 16);
  avih.writeUInt32LE(1, 24);
  avih.writeUInt32LE(width * height * 3, 28);
  avih.writeUInt32LE(width, 32);
  avih.writeUInt32LE(height, 36);

  const strh = Buffer.alloc(56);
  fourcc('vids').copy(strh, 0);
  fourcc('MJPG').copy(strh, 4);
  strh.writeUInt32LE(1, 20); // dwScale
  strh.writeUInt32LE(fps, 24); // dwRate
  strh.writeUInt32LE(order.length, 32); // dwLength
  strh.writeUInt32LE(width * height * 3, 36);
  strh.writeInt32LE(-1, 40); // dwQuality
  strh.writeUInt16LE(width, 52);
  strh.writeUInt16LE(height, 54);

  const strf = Buffer.alloc(40);
  strf.writeUInt32LE(40, 0);
  strf.writeInt32LE(width, 4);
  strf.writeInt32LE(height, 8);
  strf.writeUInt16LE(1, 12);
  strf.writeUInt16LE(24, 14);
  fourcc('MJPG').copy(strf, 16);
  strf.writeUInt32LE(width * height * 3, 20);

  const chunk = (id, data) => Buffer.concat([fourcc(id), u32(data.length), data]);
  const list = (type, parts) => {
    const body = Buffer.concat([fourcc(type), ...parts]);
    return Buffer.concat([fourcc('LIST'), u32(body.length), body]);
  };
  const strl = list('strl', [chunk('strh', strh), chunk('strf', strf)]);
  const hdrl = list('hdrl', [chunk('avih', avih), strl]);

  write(Buffer.concat([fourcc('RIFF'), u32(0), fourcc('AVI ')]));
  write(hdrl);
  const moviListPos = pos;
  write(Buffer.concat([fourcc('LIST'), u32(0), fourcc('movi')]));
  const moviFourccPos = moviListPos + 8;

  const index = [];
  const cache = new Map();
  for (const idx of order) {
    let data = cache.get(idx);
    if (!data) {
      data = fs.readFileSync(frames[idx].file);
      cache.clear();
      cache.set(idx, data);
    }
    index.push({offset: pos - moviFourccPos, size: data.length});
    write(Buffer.concat([fourcc('00dc'), u32(data.length), data, data.length % 2 ? Buffer.alloc(1) : Buffer.alloc(0)]));
  }
  const moviEnd = pos;
  const idx1 = Buffer.alloc(index.length * 16);
  index.forEach((e, i) => {
    fourcc('00dc').copy(idx1, i * 16);
    idx1.writeUInt32LE(0x10, i * 16 + 4);
    idx1.writeUInt32LE(e.offset, i * 16 + 8);
    idx1.writeUInt32LE(e.size, i * 16 + 12);
  });
  write(chunk('idx1', idx1));

  fs.writeSync(fd, u32(moviEnd - moviListPos - 8), 0, 4, moviListPos + 4);
  fs.writeSync(fd, u32(pos - 8), 0, 4, 4);
  fs.closeSync(fd);
}
