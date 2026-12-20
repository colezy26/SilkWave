import { Buffer } from 'node:buffer';

const SILK_MAGIC = Buffer.from('#!SILK_V3', 'ascii');
const AMR_NB_MAGIC = Buffer.from('#!AMR\n', 'ascii');
const AMR_WB_MAGIC = Buffer.from('#!AMR-WB\n', 'ascii');

export const VALID_SILK_SAMPLE_RATES = [8000, 12000, 16000, 24000, 32000, 44100, 48000];

export const DECODE_FORMATS = {
  mp3: { ext: 'mp3', mime: 'audio/mpeg', label: 'MP3', needsFfmpeg: true },
  wav: { ext: 'wav', mime: 'audio/wav', label: 'WAV', needsFfmpeg: false },
  m4a: { ext: 'm4a', mime: 'audio/mp4', label: 'M4A (AAC)', needsFfmpeg: true },
  ogg: { ext: 'ogg', mime: 'audio/ogg', label: 'OGG (Opus)', needsFfmpeg: true },
  flac: { ext: 'flac', mime: 'audio/flac', label: 'FLAC', needsFfmpeg: true },
  amr: { ext: 'amr', mime: 'audio/amr', label: 'AMR-NB', needsFfmpeg: true },
  pcm: { ext: 'pcm', mime: 'application/octet-stream', label: 'PCM (s16le)', needsFfmpeg: false },
};

export const ENCODE_PRESETS = {
  tencent_silk: { ext: 'silk', tencent: true, label: '微信 / QQ (.silk)' },
  qq_slk: { ext: 'slk', tencent: true, label: 'QQ 语音 (.slk)' },
  wechat_amr: { ext: 'amr', tencent: true, label: '微信语音 (.amr)' },
  wechat_aud: { ext: 'aud', tencent: true, label: '微信旧版 (.aud)' },
  standard_silk: { ext: 'silk', tencent: false, label: '标准 Skype SILK (.silk)' },
};

/**
 * Find the offset of `#!SILK_V3` within the first 64 bytes.
 * Returns -1 if not found.
 */
export function findSilkMagicOffset(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input.buffer ?? input, input.byteOffset ?? 0, input.byteLength ?? input.length);
  const scanLimit = Math.min(buf.length, 64);
  const slice = buf.subarray(0, scanLimit);
  return slice.indexOf(SILK_MAGIC);
}

/**
 * Normalize any valid SILK v3 variant (standard `#!SILK_V3`, Tencent `0x02#!SILK_V3`,
 * or offset-prefixed captures) into Tencent format (`0x02` + `#!SILK_V3` + frames)
 * required by silk-wasm's decoder.
 */
export function normalizeSilkForDecode(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input.buffer ?? input, input.byteOffset ?? 0, input.byteLength ?? input.length);
  const magicOffset = findSilkMagicOffset(buf);
  if (magicOffset === -1) {
    throw new Error('输入数据不是有效的 SILK v3 文件（未找到 #!SILK_V3 魔数头）');
  }
  if (magicOffset === 1 && buf[0] === 0x02) {
    return buf;
  }
  const payload = buf.subarray(magicOffset);
  return Buffer.concat([Buffer.from([0x02]), payload]);
}

/**
 * Format silk-wasm encoded output (which defaults to Tencent `0x02#!SILK_V3` without trailer)
 * into either Tencent format or Standard Skype SILK v3 (`#!SILK_V3` + `0xFFFF` trailer).
 */
export function formatEncodedSilk(rawSilkBytes, { tencent = true } = {}) {
  const buf = Buffer.isBuffer(rawSilkBytes) ? rawSilkBytes : Buffer.from(rawSilkBytes);
  const magicOffset = findSilkMagicOffset(buf);
  if (magicOffset === -1) return buf;

  if (tencent) {
    // Ensure 0x02 prefix and strip any trailing 0xFFFF EOF marker
    let body = buf.subarray(magicOffset);
    if (body.length >= 11 && body[body.length - 2] === 0xff && body[body.length - 1] === 0xff) {
      body = body.subarray(0, body.length - 2);
    }
    if (magicOffset === 1 && buf[0] === 0x02 && body.length === buf.length - 1) {
      return buf;
    }
    return Buffer.concat([Buffer.from([0x02]), body]);
  }

  // Standard Skype SILK v3: starts directly with `#!SILK_V3` and terminates with `0xFFFF`
  const body = buf.subarray(magicOffset);
  const hasTrailer = body.length >= 11 && body[body.length - 2] === 0xff && body[body.length - 1] === 0xff;
  return hasTrailer ? Buffer.from(body) : Buffer.concat([body, Buffer.from([0xff, 0xff])]);
}

/**
 * Accurately calculate SILK frame count and duration (in milliseconds),
 * properly handling both Tencent headers (`0x02#!SILK_V3`) and standard EOF markers (`0xFFFF`).
 */
export function parseSilkFrames(input, frameMs = 20) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input.buffer ?? input, input.byteOffset ?? 0, input.byteLength ?? input.length);
  const magicOffset = findSilkMagicOffset(buf);
  if (magicOffset === -1) {
    return { frames: 0, durationMs: 0, hasTrailer: false };
  }

  let offset = magicOffset + SILK_MAGIC.length;
  let frames = 0;
  let hasTrailer = false;

  while (offset + 2 <= buf.length) {
    const nBytes = buf.readInt16LE(offset);
    if (nBytes < 0) {
      // Standard SILK EOF marker (-1 == 0xFFFF)
      hasTrailer = true;
      break;
    }
    if (nBytes === 0) {
      // DTX / zero-length frame
      frames += 1;
      offset += 2;
      continue;
    }
    if (offset + 2 + nBytes > buf.length) {
      // Truncated trailing frame
      break;
    }
    frames += 1;
    offset += 2 + nBytes;
  }

  return {
    frames,
    durationMs: frames * frameMs,
    hasTrailer,
  };
}

/**
 * Inspect magic bytes of any audio buffer to determine its real container/codec,
 * regardless of misleading file extensions (e.g., WeChat `.amr` files that are actually SILK v3).
 */
export function inspectAudioHeader(input, filename = '') {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input.buffer ?? input, input.byteOffset ?? 0, input.byteLength ?? input.length);
  const ext = (filename.split('.').pop() || '').toLowerCase();

  if (buf.length === 0) {
    return { kind: 'empty', isSilk: false, label: '空文件', ext, size: 0, durationMs: 0 };
  }

  const silkOffset = findSilkMagicOffset(buf);
  if (silkOffset !== -1) {
    const isTencent = silkOffset === 1 && buf[0] === 0x02;
    const { frames, durationMs, hasTrailer } = parseSilkFrames(buf);
    return {
      kind: isTencent ? 'tencent-silk' : 'standard-silk',
      isSilk: true,
      isTencent,
      hasTrailer,
      silkOffset,
      frames,
      durationMs,
      label: isTencent ? '微信/QQ SILK' : '标准 SILK v3',
      ext,
      size: buf.length,
    };
  }

  if (buf.length >= 9 && buf.subarray(0, 9).equals(AMR_WB_MAGIC)) {
    return { kind: 'amr-wb', isSilk: false, label: '标准 AMR-WB', ext, size: buf.length, durationMs: null };
  }
  if (buf.length >= 6 && buf.subarray(0, 6).equals(AMR_NB_MAGIC)) {
    return { kind: 'amr-nb', isSilk: false, label: '标准 AMR-NB', ext, size: buf.length, durationMs: null };
  }

  // RIFF WAVE
  if (buf.length >= 44 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WAVE') {
    let durationMs = null;
    try {
      const byteRate = buf.readUInt32LE(28);
      // Scan for data chunk
      let off = 12;
      while (off + 8 <= buf.length) {
        const id = buf.toString('ascii', off, off + 4);
        const len = buf.readUInt32LE(off + 4);
        if (id === 'data' && byteRate > 0) {
          durationMs = Math.round((len / byteRate) * 1000);
          break;
        }
        off += 8 + len + (len % 2);
      }
    } catch {
      // ignore malformed wav chunks
    }
    return { kind: 'wav', isSilk: false, label: 'WAV', ext, size: buf.length, durationMs };
  }

  // FLAC
  if (buf.length >= 4 && buf.toString('ascii', 0, 4) === 'fLaC') {
    return { kind: 'flac', isSilk: false, label: 'FLAC', ext, size: buf.length, durationMs: null };
  }

  // OGG / Opus
  if (buf.length >= 4 && buf.toString('ascii', 0, 4) === 'OggS') {
    return { kind: 'ogg', isSilk: false, label: 'OGG', ext, size: buf.length, durationMs: null };
  }

  // MP4 / M4A (ftyp box)
  if (buf.length >= 12 && buf.toString('ascii', 4, 8) === 'ftyp') {
    return { kind: 'm4a', isSilk: false, label: 'M4A / MP4', ext, size: buf.length, durationMs: null };
  }

  // WebM / Matroska
  if (buf.length >= 4 && buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) {
    return { kind: 'webm', isSilk: false, label: 'WebM', ext, size: buf.length, durationMs: null };
  }

  // MP3 (ID3 tag or MPEG audio frame sync)
  if (
    (buf.length >= 3 && buf.toString('ascii', 0, 3) === 'ID3') ||
    (buf.length >= 2 && buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0)
  ) {
    return { kind: 'mp3', isSilk: false, label: 'MP3', ext, size: buf.length, durationMs: null };
  }

  return {
    kind: ext === 'pcm' ? 'pcm' : 'unknown',
    isSilk: false,
    label: ext ? ext.toUpperCase() : '未知音频',
    ext,
    size: buf.length,
    durationMs: null,
  };
}

/**
 * Wrap raw signed 16-bit little-endian PCM bytes into a standard RIFF WAV buffer.
 * Zero FFmpeg dependency!
 */
export function pcmToWavBuffer(pcmInput, sampleRate = 24000, channels = 1, bitsPerSample = 16) {
  const pcm = Buffer.isBuffer(pcmInput)
    ? pcmInput
    : Buffer.from(pcmInput.buffer ?? pcmInput, pcmInput.byteOffset ?? 0, pcmInput.byteLength ?? pcmInput.length);

  const header = Buffer.alloc(44);
  const blockAlign = (channels * bitsPerSample) >> 3;
  const byteRate = sampleRate * blockAlign;

  header.write('RIFF', 0, 4, 'ascii');
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8, 4, 'ascii');
  header.write('fmt ', 12, 4, 'ascii');
  header.writeUInt32LE(16, 16); // PCM fmt chunk size
  header.writeUInt16LE(1, 20); // AudioFormat = 1 (PCM)
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36, 4, 'ascii');
  header.writeUInt32LE(pcm.length, 40);

  return Buffer.concat([header, pcm]);
}

/**
 * Compute normalized peak amplitudes (0..1) from raw s16le PCM data for UI waveform visualization.
 */
export function extractPcmPeaks(pcmInput, bars = 48) {
  const pcm = Buffer.isBuffer(pcmInput)
    ? pcmInput
    : Buffer.from(pcmInput.buffer ?? pcmInput, pcmInput.byteOffset ?? 0, pcmInput.byteLength ?? pcmInput.length);

  const sampleCount = Math.floor(pcm.length / 2);
  if (sampleCount === 0 || bars <= 0) {
    return Array.from({ length: Math.max(bars, 1) }, () => 0.05);
  }

  const samplesPerBar = Math.max(1, Math.floor(sampleCount / bars));
  const peaks = new Array(bars);
  let globalMax = 0.001;

  for (let i = 0; i < bars; i++) {
    const start = i * samplesPerBar;
    const end = Math.min(sampleCount, start + samplesPerBar);
    const step = Math.max(1, Math.floor((end - start) / 128));
    let sumSq = 0;
    let count = 0;
    let maxAbs = 0;

    for (let s = start; s < end; s += step) {
      const val = Math.abs(pcm.readInt16LE(s * 2)) / 32768;
      if (val > maxAbs) maxAbs = val;
      sumSq += val * val;
      count++;
    }
    const rms = count > 0 ? Math.sqrt(sumSq / count) : 0;
    const energy = maxAbs * 0.55 + rms * 0.45;
    peaks[i] = energy;
    if (energy > globalMax) globalMax = energy;
  }

  return peaks.map((p) => Number(Math.max(0.06, Math.min(1, p / globalMax)).toFixed(3)));
}

/**
 * Sanitize a file base name so output paths stay safe on Windows & Unix.
 */
export function sanitizeFilename(name) {
  return String(name || 'audio')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/\.+$/g, '')
    .trim() || 'audio';
}

/**
 * Replace the extension of a filename cleanly (handles extensionless WeChat cache files too).
 */
export function replaceExtension(filename, newExt) {
  const cleanExt = String(newExt).replace(/^\./, '');
  const idx = filename.lastIndexOf('.');
  const base = idx > 0 ? filename.slice(0, idx) : filename;
  return `${sanitizeFilename(base)}.${cleanExt}`;
}

/**
 * Format a timestamp (ms) into filesystem-safe `YYYYMMDD_HHmmss`.
 */
export function formatDateStamp(mtimeMs) {
  const d = new Date(Number.isFinite(mtimeMs) && mtimeMs > 0 ? mtimeMs : Date.now());
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

/**
 * Build an output filename using a naming template:
 * - 'name':  `<base>.<ext>` (default)
 * - 'date':  `YYYYMMDD_HHmmss_<base>.<ext>` (ideal for MD5-hashed WeChat voices)
 * - 'index': `0001_<base>.<ext>`
 */
export function formatOutputFilename(filename, newExt, { template = 'name', index = 0, mtimeMs = null } = {}) {
  const cleanExt = String(newExt).replace(/^\./, '');
  const idx = filename.lastIndexOf('.');
  const base = sanitizeFilename(idx > 0 ? filename.slice(0, idx) : filename);

  if (template === 'date') {
    return `${formatDateStamp(mtimeMs)}_${base}.${cleanExt}`;
  }
  if (template === 'index') {
    const num = String(index + 1).padStart(4, '0');
    return `${num}_${base}.${cleanExt}`;
  }
  return `${base}.${cleanExt}`;
}
