// A minimal MP4 writer for one H.264 video track: encodes canvas frames with WebCodecs (VideoEncoder)
// and writes a plain (non-fragmented) MP4 with the index (moov) at the front, which PowerPoint,
// QuickTime and Windows' player accept. (MediaRecorder's MP4 is fragmented, which PowerPoint rejects.)

const CODECS = ['avc1.640033', 'avc1.4d0033', 'avc1.640028', 'avc1.42e01f']; // High 5.1, Main 5.1, High 4.0, Baseline 3.1

export async function pickAvcConfig(width, height, bitrate, framerate) {
  if (!window.VideoEncoder) return null;
  for (const hardwareAcceleration of ['prefer-hardware', 'no-preference']) // the GPU encoder keeps up at 30 fps
    for (const codec of CODECS) {
      const cfg = { codec, width, height, bitrate, framerate, hardwareAcceleration, avc: { format: 'avc' }, latencyMode: 'realtime' };
      try { if ((await VideoEncoder.isConfigSupported(cfg)).supported) return cfg; } catch { /* try the next */ }
    }
  return null;
}

/** Start recording: returns { addFrame(source), finish() -> Promise<Blob> }. */
export function createMp4Recorder(cfg) {
  const TIMESCALE = 90000;
  const samples = []; // { data: Uint8Array, time (us), key }
  let description = null, error = null;
  const enc = new VideoEncoder({
    output: (chunk, meta) => {
      if (meta?.decoderConfig?.description && !description) description = new Uint8Array(meta.decoderConfig.description);
      const data = new Uint8Array(chunk.byteLength);
      chunk.copyTo(data);
      samples.push({ data, time: chunk.timestamp, key: chunk.type === 'key' });
    },
    error: e => (error = e),
  });
  enc.configure(cfg);
  let n = 0;

  // Frame-locked: every frame handed in is encoded and stamped n / framerate, so the video is always a
  // smooth cfg.framerate even when the encoder is slower than real time. The caller waits while busy().
  const stats = { encoded: 0 };
  function addFrame(source) {
    if (error) return;
    const frame = new VideoFrame(source, { timestamp: Math.round((n * 1e6) / cfg.framerate), duration: Math.round(1e6 / cfg.framerate) });
    enc.encode(frame, { keyFrame: n % (cfg.framerate * 2) === 0 }); // a keyframe every 2 s (for seeking)
    frame.close();
    n++; stats.encoded++;
  }
  const busy = () => enc.encodeQueueSize > 1;

  async function finish() {
    await enc.flush();
    enc.close();
    if (error) throw error;
    if (!samples.length || !description) throw new Error('no frames were encoded');
    return new Blob([build()], { type: 'video/mp4' });
  }
  return { addFrame, finish, busy, stats };

  // ---------- box writing ----------
  function build() {
    const ts = samples.map(s => Math.round((s.time * TIMESCALE) / 1e6));
    const durs = ts.map((t, i) => (i + 1 < ts.length ? Math.max(1, ts[i + 1] - t) : Math.round(TIMESCALE / cfg.framerate)));
    const total = durs.reduce((a, b) => a + b, 0);
    const mdatSize = 8 + samples.reduce((a, s) => a + s.data.length, 0);

    const ftyp = box('ftyp', str('isom'), u32(512), str('isom'), str('iso2'), str('avc1'), str('mp41'));
    // moov is written twice: once to learn its size (chunk offset points past it), then for real
    const moovFor = offset => moov(total, durs, offset);
    const firstMoov = moovFor(0);
    const moovBox = moovFor(ftyp.length + firstMoov.length + 8);

    const out = new Uint8Array(ftyp.length + moovBox.length + mdatSize);
    let p = 0;
    out.set(ftyp, p); p += ftyp.length;
    out.set(moovBox, p); p += moovBox.length;
    out.set(u32(mdatSize), p); out.set(str('mdat'), p + 4); p += 8;
    for (const s of samples) { out.set(s.data, p); p += s.data.length; }
    return out;
  }

  function moov(total, durs, dataOffset) {
    const { width: w, height: h } = cfg;
    const movieDur = Math.round((total * 1000) / TIMESCALE);
    const matrix = [0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000].map(u32);
    const mvhd = full('mvhd', 0, 0, u32(0), u32(0), u32(1000), u32(movieDur), u32(0x10000), u16(0x100), zeros(10), ...matrix, zeros(24), u32(2));
    const tkhd = full('tkhd', 0, 3, u32(0), u32(0), u32(1), u32(0), u32(movieDur), zeros(8), u16(0), u16(0), u16(0), u16(0), ...matrix, u32(w << 16), u32(h << 16));
    const mdhd = full('mdhd', 0, 0, u32(0), u32(0), u32(TIMESCALE), u32(total), u16(0x55c4), u16(0));
    const hdlr = full('hdlr', 0, 0, u32(0), str('vide'), zeros(12), str('VideoHandler\0'));
    const avcC = box('avcC', description);
    const avc1 = box('avc1', zeros(6), u16(1), zeros(16), u16(w), u16(h), u32(0x480000), u32(0x480000), u32(0), u16(1), zeros(32), u16(0x18), u16(0xffff), avcC);
    const stsd = full('stsd', 0, 0, u32(1), avc1);
    // stts: run-length of sample durations
    const runs = [];
    for (const d of durs) { const r = runs[runs.length - 1]; if (r && r[1] === d) r[0]++; else runs.push([1, d]); }
    const stts = full('stts', 0, 0, u32(runs.length), ...runs.flatMap(([c, d]) => [u32(c), u32(d)]));
    const keys = samples.map((s, i) => (s.key ? i + 1 : 0)).filter(Boolean);
    const stss = full('stss', 0, 0, u32(keys.length), ...keys.map(u32));
    const stsz = full('stsz', 0, 0, u32(0), u32(samples.length), ...samples.map(s => u32(s.data.length)));
    const stsc = full('stsc', 0, 0, u32(1), u32(1), u32(samples.length), u32(1)); // everything in one chunk
    const stco = full('stco', 0, 0, u32(1), u32(dataOffset));
    const stbl = box('stbl', stsd, stts, stss, stsz, stsc, stco);
    const vmhd = full('vmhd', 0, 1, zeros(8));
    const dinf = box('dinf', full('dref', 0, 0, u32(1), full('url ', 0, 1)));
    const minf = box('minf', vmhd, dinf, stbl);
    const mdia = box('mdia', mdhd, hdlr, minf);
    const trak = box('trak', tkhd, mdia);
    return box('moov', mvhd, trak);
  }
}

// ---------- byte helpers ----------
const u32 = v => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, v >>> 0); return b; };
const u16 = v => { const b = new Uint8Array(2); new DataView(b.buffer).setUint16(0, v); return b; };
const str = s => new Uint8Array([...s].map(c => c.charCodeAt(0)));
const zeros = n => new Uint8Array(n);
function box(type, ...parts) {
  const size = 8 + parts.reduce((a, p) => a + p.length, 0);
  const out = new Uint8Array(size);
  out.set(u32(size), 0); out.set(str(type), 4);
  let p = 8;
  for (const part of parts) { out.set(part, p); p += part.length; }
  return out;
}
const full = (type, version, flags, ...parts) => box(type, new Uint8Array([version, (flags >> 16) & 255, (flags >> 8) & 255, flags & 255]), ...parts);
