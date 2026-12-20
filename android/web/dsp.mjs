// SilkWave Mobile — Pure Uint8Array / TypedArray Format Inspector, DSP, WAV & ZIP Utilities
// Runs 100% offline in Android WebView & Node.js (zero Node Buffer dependency)

const SILK_MAGIC = new Uint8Array([0x23, 0x21, 0x53, 0x49, 0x4c, 0x4b, 0x5f, 0x56, 0x33]); // #!SILK_V3
const AMR_NB_MAGIC = new Uint8Array([0x23, 0x21, 0x41, 0x4d, 0x52, 0x0a]); // #!AMR\n
const AMR_WB_MAGIC = new Uint8Array([0x23, 0x21, 0x41, 0x4d, 0x52, 0x2d, 0x57, 0x42, 0x0a]); // #!AMR-WB\n

export const VALID_SILK_RATES = [8000, 12000, 16000, 24000, 32000, 44100, 48000];

const textDecoder = new TextDecoder('utf-8');
const textEncoder = new TextEncoder();

function startsWithBytes(buf, magic, offset = 0) {
  if (buf.length < offset + magic.length) return false;
  for (let i = 0; i < magic.length; i++) {
    if (buf[offset + i] !== magic[i]) return false;
  }
  return true;
}

function asciiSlice(buf, start, end) {
  let s = '';
  const limit = Math.min(end, buf.length);
  for (let i = start; i < limit; i++) s += String.fromCharCode(buf[i]);
  return s;
}

export function findSilkMagicOffset(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const limit = Math.min(u8.length, 64) - SILK_MAGIC.length;
  for (let i = 0; i <= limit; i++) {
    if (startsWithBytes(u8, SILK_MAGIC, i)) return i;
  }
  return -1;
}

export function normalizeSilkForDecode(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const magicOffset = findSilkMagicOffset(u8);
  if (magicOffset === -1) {
    throw new Error('不是有效的 SILK v3 文件（未找到 #!SILK_V3 头部）');
  }
  if (magicOffset === 1 && u8[0] === 0x02) return u8;
  const payload = u8.subarray(magicOffset);
  const out = new Uint8Array(1 + payload.length);
  out[0] = 0x02;
  out.set(payload, 1);
  return out;
}

export function formatEncodedSilk(rawBytes, { tencent = true } = {}) {
  const u8 = rawBytes instanceof Uint8Array ? rawBytes : new Uint8Array(rawBytes);
  const magicOffset = findSilkMagicOffset(u8);
  if (magicOffset === -1) return u8;

  if (tencent) {
    let body = u8.subarray(magicOffset);
    if (body.length >= 11 && body[body.length - 2] === 0xff && body[body.length - 1] === 0xff) {
      body = body.subarray(0, body.length - 2);
    }
    if (magicOffset === 1 && u8[0] === 0x02 && body.length === u8.length - 1) return u8;
    const out = new Uint8Array(1 + body.length);
    out[0] = 0x02;
    out.set(body, 1);
    return out;
  }

  const body = u8.subarray(magicOffset);
  const hasTrailer = body.length >= 11 && body[body.length - 2] === 0xff && body[body.length - 1] === 0xff;
  if (hasTrailer) return new Uint8Array(body);
  const out = new Uint8Array(body.length + 2);
  out.set(body, 0);
  out[body.length] = 0xff;
  out[body.length + 1] = 0xff;
  return out;
}

export function parseSilkFrames(bytes, frameMs = 20) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const magicOffset = findSilkMagicOffset(u8);
  if (magicOffset === -1) return { frames: 0, durationMs: 0, hasTrailer: false };

  const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  let offset = magicOffset + SILK_MAGIC.length;
  let frames = 0;
  let hasTrailer = false;

  while (offset + 2 <= u8.length) {
    const nBytes = view.getInt16(offset, true);
    if (nBytes < 0) {
      hasTrailer = true;
      break;
    }
    if (nBytes === 0) {
      frames += 1;
      offset += 2;
      continue;
    }
    if (offset + 2 + nBytes > u8.length) break;
    frames += 1;
    offset += 2 + nBytes;
  }
  return { frames, durationMs: frames * frameMs, hasTrailer };
}

export function inspectAudioHeader(bytes, filename = '') {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const ext = (filename.split('.').pop() || '').toLowerCase();

  if (u8.length === 0) {
    return { kind: 'empty', isSilk: false, label: '空文件', ext, size: 0, durationMs: 0 };
  }

  const silkOffset = findSilkMagicOffset(u8);
  if (silkOffset !== -1) {
    const isTencent = silkOffset === 1 && u8[0] === 0x02;
    const { frames, durationMs, hasTrailer } = parseSilkFrames(u8);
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
      size: u8.length,
    };
  }

  if (startsWithBytes(u8, AMR_WB_MAGIC)) {
    return { kind: 'amr-wb', isSilk: false, label: '标准 AMR-WB', ext, size: u8.length, durationMs: null };
  }
  if (startsWithBytes(u8, AMR_NB_MAGIC)) {
    return { kind: 'amr-nb', isSilk: false, label: '标准 AMR-NB', ext, size: u8.length, durationMs: null };
  }

  if (u8.length >= 44 && asciiSlice(u8, 0, 4) === 'RIFF' && asciiSlice(u8, 8, 12) === 'WAVE') {
    let durationMs = null;
    try {
      const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
      const byteRate = view.getUint32(28, true);
      let off = 12;
      while (off + 8 <= u8.length) {
        const id = asciiSlice(u8, off, off + 4);
        const len = view.getUint32(off + 4, true);
        if (id === 'data' && byteRate > 0) {
          durationMs = Math.round((len / byteRate) * 1000);
          break;
        }
        off += 8 + len + (len % 2);
      }
    } catch {
      // ignore malformed chunks
    }
    return { kind: 'wav', isSilk: false, label: 'WAV', ext, size: u8.length, durationMs };
  }

  if (u8.length >= 4 && asciiSlice(u8, 0, 4) === 'fLaC') {
    return { kind: 'flac', isSilk: false, label: 'FLAC', ext, size: u8.length, durationMs: null };
  }
  if (u8.length >= 4 && asciiSlice(u8, 0, 4) === 'OggS') {
    return { kind: 'ogg', isSilk: false, label: 'OGG', ext, size: u8.length, durationMs: null };
  }
  if (u8.length >= 12 && asciiSlice(u8, 4, 8) === 'ftyp') {
    return { kind: 'm4a', isSilk: false, label: 'M4A / MP4', ext, size: u8.length, durationMs: null };
  }
  if (u8.length >= 4 && u8[0] === 0x1a && u8[1] === 0x45 && u8[2] === 0xdf && u8[3] === 0xa3) {
    return { kind: 'webm', isSilk: false, label: 'WebM', ext, size: u8.length, durationMs: null };
  }
  if (
    (u8.length >= 3 && asciiSlice(u8, 0, 3) === 'ID3') ||
    (u8.length >= 2 && u8[0] === 0xff && (u8[1] & 0xe0) === 0xe0)
  ) {
    return { kind: 'mp3', isSilk: false, label: 'MP3', ext, size: u8.length, durationMs: null };
  }

  return {
    kind: ext === 'pcm' ? 'pcm' : 'unknown',
    isSilk: false,
    label: ext ? ext.toUpperCase() : '未知音频',
    ext,
    size: u8.length,
    durationMs: null,
  };
}

export function pcmBytesToInt16(u8) {
  const bytes = u8 instanceof Uint8Array ? u8 : new Uint8Array(u8);
  const count = Math.floor(bytes.byteLength / 2);
  const out = new Int16Array(count);
  const view = new DataView(bytes.buffer, bytes.byteOffset, count * 2);
  for (let i = 0; i < count; i++) {
    out[i] = view.getInt16(i * 2, true);
  }
  return out;
}

export function int16ToPcmBytes(int16) {
  const out = new Uint8Array(int16.length * 2);
  const view = new DataView(out.buffer);
  for (let i = 0; i < int16.length; i++) {
    view.setInt16(i * 2, int16[i], true);
  }
  return out;
}

export function pcmToWavBytes(pcmBytes, sampleRate = 24000, channels = 1) {
  const pcm = pcmBytes instanceof Uint8Array ? pcmBytes : new Uint8Array(pcmBytes);
  const out = new Uint8Array(44 + pcm.length);
  const view = new DataView(out.buffer);
  const writeStr = (off, str) => {
    for (let i = 0; i < str.length; i++) out[off + i] = str.charCodeAt(i);
  };
  const blockAlign = channels * 2;
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + pcm.length, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, pcm.length, true);
  out.set(pcm, 44);
  return out;
}

export function duplicateMonoToStereoInt16(monoInt16) {
  const out = new Int16Array(monoInt16.length * 2);
  for (let i = 0; i < monoInt16.length; i++) {
    out[i * 2] = monoInt16[i];
    out[i * 2 + 1] = monoInt16[i];
  }
  return out;
}

export function resampleMonoFloat32(samples, srcRate, dstRate) {
  if (srcRate === dstRate || samples.length === 0) return samples;
  const ratio = srcRate / dstRate;
  const outLen = Math.max(1, Math.round(samples.length / ratio));
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const a = samples[idx] ?? 0;
    const b = samples[Math.min(samples.length - 1, idx + 1)] ?? a;
    out[i] = a + (b - a) * frac;
  }
  return out;
}

/**
 * 2nd-order Butterworth High-Pass Biquad (85Hz) + gentle adaptive noise gate
 * Cleans wind rumble, handling noise, and quiet background hiss in voice messages.
 */
function applyHighPassAndDenoise(samples, sampleRate) {
  const fc = 85;
  const omega = (2 * Math.PI * fc) / sampleRate;
  const sinW = Math.sin(omega);
  const cosW = Math.cos(omega);
  const alpha = sinW / Math.SQRT2;

  const b0 = (1 + cosW) / 2;
  const b1 = -(1 + cosW);
  const b2 = (1 + cosW) / 2;
  const a0 = 1 + alpha;
  const a1 = -2 * cosW;
  const a2 = 1 - alpha;

  const nb0 = b0 / a0;
  const nb1 = b1 / a0;
  const nb2 = b2 / a0;
  const na1 = a1 / a0;
  const na2 = a2 / a0;

  const out = new Float32Array(samples.length);
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < samples.length; i++) {
    const x0 = samples[i];
    const y0 = nb0 * x0 + nb1 * x1 + nb2 * x2 - na1 * y1 - na2 * y2;
    out[i] = y0;
    x2 = x1; x1 = x0;
    y2 = y1; y1 = y0;
  }

  // Smooth soft noise gate (attenuates frames below -44 dBFS)
  const frameLen = Math.max(128, Math.round(sampleRate * 0.02));
  const threshold = 0.008;
  let envGain = 1.0;
  for (let start = 0; start < out.length; start += frameLen) {
    const end = Math.min(out.length, start + frameLen);
    let sumSq = 0;
    for (let i = start; i < end; i++) sumSq += out[i] * out[i];
    const rms = Math.sqrt(sumSq / Math.max(1, end - start));
    const targetGain = rms < threshold ? Math.max(0.18, rms / threshold) : 1.0;
    for (let i = start; i < end; i++) {
      envGain += (targetGain - envGain) * 0.015;
      out[i] *= envGain;
    }
  }
  return out;
}

/**
 * Trim leading & trailing silence frames (< -40 dBFS) with 40ms safety padding.
 */
function applyTrimSilence(samples, sampleRate) {
  const threshold = 0.01;
  const pad = Math.round(sampleRate * 0.04);
  let start = 0;
  let end = samples.length - 1;
  while (start < samples.length && Math.abs(samples[start]) < threshold) start++;
  while (end > start && Math.abs(samples[end]) < threshold) end--;
  if (start >= end) return samples;
  const s = Math.max(0, start - pad);
  const e = Math.min(samples.length, end + pad);
  return samples.subarray(s, e);
}

/**
 * Dynamic speech loudness leveling (windowed AGC + soft-knee limiter).
 * Lifts quiet WeChat voice messages to clear, consistent playback volume without clipping.
 */
function applySpeechNormalize(samples, sampleRate) {
  const out = new Float32Array(samples.length);
  const winLen = Math.max(256, Math.round(sampleRate * 0.15));
  const targetRms = 0.22;
  const maxGain = 6.0;
  let smoothGain = 1.0;

  for (let start = 0; start < samples.length; start += winLen) {
    const end = Math.min(samples.length, start + winLen);
    let sumSq = 0;
    for (let i = start; i < end; i++) sumSq += samples[i] * samples[i];
    const rms = Math.sqrt(sumSq / Math.max(1, end - start));
    const desired = rms > 0.008 ? Math.min(maxGain, Math.max(0.5, targetRms / rms)) : 1.0;
    for (let i = start; i < end; i++) {
      smoothGain += (desired - smoothGain) * 0.004;
      let v = samples[i] * smoothGain;
      // Soft-knee tanh limiter above 0.85 to guarantee zero digital clipping
      if (Math.abs(v) > 0.85) {
        v = Math.sign(v) * (0.85 + 0.14 * Math.tanh((Math.abs(v) - 0.85) / 0.14));
      }
      out[i] = v;
    }
  }
  return out;
}

/**
 * Pitch-preserving WSOLA time-scale modification (for 0.5x ~ 2.0x speech playback speed).
 */
function applyWsolaSpeed(samples, sampleRate, speed) {
  if (!Number.isFinite(speed) || Math.abs(speed - 1) < 0.01 || samples.length < 1024) {
    return samples;
  }
  const safeSpeed = Math.max(0.5, Math.min(2.5, speed));
  const winSize = Math.round(sampleRate * 0.032); // 32ms Hann window
  const synHop = Math.round(winSize / 2);
  const anaHop = Math.round(synHop * safeSpeed);
  const searchRadius = Math.round(sampleRate * 0.006);

  const hann = new Float32Array(winSize);
  for (let i = 0; i < winSize; i++) {
    hann[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (winSize - 1)));
  }

  const outLen = Math.max(winSize, Math.round(samples.length / safeSpeed));
  const out = new Float32Array(outLen + winSize);
  const norm = new Float32Array(outLen + winSize);

  let inPos = 0;
  let outPos = 0;

  while (inPos + winSize < samples.length && outPos + winSize < out.length) {
    let bestOffset = 0;
    if (outPos > 0) {
      let bestCorr = -Infinity;
      const minD = Math.max(-searchRadius, -inPos);
      const maxD = Math.min(searchRadius, samples.length - winSize - inPos);
      for (let d = minD; d <= maxD; d += 2) {
        let corr = 0;
        for (let k = 0; k < synHop; k += 4) {
          corr += out[outPos + k] * samples[inPos + d + k];
        }
        if (corr > bestCorr) {
          bestCorr = corr;
          bestOffset = d;
        }
      }
    }

    const srcStart = inPos + bestOffset;
    for (let i = 0; i < winSize; i++) {
      const w = hann[i];
      out[outPos + i] += samples[srcStart + i] * w;
      norm[outPos + i] += w;
    }

    inPos += anaHop;
    outPos += synHop;
  }

  const finalLen = Math.min(outLen, outPos + synHop);
  const trimmed = new Float32Array(finalLen);
  for (let i = 0; i < finalLen; i++) {
    trimmed[i] = norm[i] > 1e-4 ? Math.max(-1, Math.min(1, out[i] / norm[i])) : out[i];
  }
  return trimmed;
}

/**
 * Full offline Voice DSP pipeline on mono Int16Array PCM.
 */
export function applyVoiceDsp(monoInt16, sampleRate, options = {}) {
  const needsDsp = Boolean(
    options.denoise ||
    options.trimSilence ||
    options.normalize ||
    (options.speed && Math.abs(Number(options.speed) - 1) > 0.01) ||
    (options.outputSampleRate && Number(options.outputSampleRate) !== sampleRate)
  );
  if (!needsDsp) return { pcm: monoInt16, sampleRate };

  let f32 = new Float32Array(monoInt16.length);
  for (let i = 0; i < monoInt16.length; i++) f32[i] = monoInt16[i] / 32768;

  if (options.denoise) f32 = applyHighPassAndDenoise(f32, sampleRate);
  if (options.trimSilence) f32 = applyTrimSilence(f32, sampleRate);
  if (options.normalize) f32 = applySpeechNormalize(f32, sampleRate);

  const speed = Number(options.speed ?? 1);
  if (Number.isFinite(speed) && Math.abs(speed - 1) > 0.01) {
    f32 = applyWsolaSpeed(f32, sampleRate, speed);
  }

  let outRate = sampleRate;
  if (options.outputSampleRate && Number(options.outputSampleRate) !== sampleRate) {
    outRate = Number(options.outputSampleRate);
    f32 = resampleMonoFloat32(f32, sampleRate, outRate);
  }

  const out = new Int16Array(f32.length);
  for (let i = 0; i < f32.length; i++) {
    const s = Math.max(-1, Math.min(1, f32[i]));
    out[i] = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
  }
  return { pcm: out, sampleRate: outRate };
}

export function extractPcmPeaks(monoInt16, bars = 48) {
  const len = monoInt16.length;
  if (len === 0 || bars <= 0) return Array.from({ length: Math.max(bars, 1) }, () => 0.06);

  const perBar = Math.max(1, Math.floor(len / bars));
  const peaks = new Array(bars);
  let globalMax = 0.001;

  for (let i = 0; i < bars; i++) {
    const start = i * perBar;
    const end = Math.min(len, start + perBar);
    const step = Math.max(1, Math.floor((end - start) / 128));
    let sumSq = 0;
    let count = 0;
    let maxAbs = 0;
    for (let s = start; s < end; s += step) {
      const v = Math.abs(monoInt16[s]) / 32768;
      if (v > maxAbs) maxAbs = v;
      sumSq += v * v;
      count++;
    }
    const rms = count > 0 ? Math.sqrt(sumSq / count) : 0;
    const energy = maxAbs * 0.55 + rms * 0.45;
    peaks[i] = energy;
    if (energy > globalMax) globalMax = energy;
  }

  return peaks.map((p) => Number(Math.max(0.06, Math.min(1, p / globalMax)).toFixed(3)));
}

export function sanitizeFilename(name) {
  return String(name || 'audio')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/\.+$/g, '')
    .trim() || 'audio';
}

export function formatDateStamp(mtimeMs) {
  const d = new Date(Number.isFinite(mtimeMs) && mtimeMs > 0 ? mtimeMs : Date.now());
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

export function formatOutputFilename(filename, newExt, { template = 'name', index = 0, mtimeMs = null } = {}) {
  const cleanExt = String(newExt).replace(/^\./, '');
  const idx = filename.lastIndexOf('.');
  const base = sanitizeFilename(idx > 0 ? filename.slice(0, idx) : filename);
  if (template === 'date') return `${formatDateStamp(mtimeMs)}_${base}.${cleanExt}`;
  if (template === 'index') return `${String(index + 1).padStart(4, '0')}_${base}.${cleanExt}`;
  return `${base}.${cleanExt}`;
}

export function uint8ToBase64(u8) {
  const bytes = u8 instanceof Uint8Array ? u8 : new Uint8Array(u8);
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export function base64ToUint8(b64) {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

// Pure Uint8Array UTF-8 ZIP Builder (STORE method)
const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let j = 0; j < 8; j++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  CRC32_TABLE[i] = c >>> 0;
}

function crc32(u8) {
  let crc = 0xffffffff;
  for (let i = 0; i < u8.length; i++) crc = CRC32_TABLE[(crc ^ u8[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

export function createZipUint8(entries) {
  const localParts = [];
  const centralParts = [];
  const usedNames = new Map();
  let offset = 0;
  const now = new Date();
  const dosDate = ((Math.max(1980, now.getFullYear()) - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  const dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);

  for (const entry of entries) {
    const rawName = String(entry.name || 'file.bin').replace(/\\/g, '/').replace(/^\/+/, '');
    let finalName = rawName;
    if (usedNames.has(finalName.toLowerCase())) {
      const n = usedNames.get(finalName.toLowerCase()) + 1;
      usedNames.set(finalName.toLowerCase(), n);
      const dot = rawName.lastIndexOf('.');
      finalName = dot > 0 ? `${rawName.slice(0, dot)}_${n}${rawName.slice(dot)}` : `${rawName}_${n}`;
    } else {
      usedNames.set(finalName.toLowerCase(), 1);
    }

    const nameBuf = textEncoder.encode(finalName);
    const dataBuf = entry.data instanceof Uint8Array ? entry.data : new Uint8Array(entry.data);
    const checksum = crc32(dataBuf);
    const size = dataBuf.length;

    const lh = new Uint8Array(30);
    const lhv = new DataView(lh.buffer);
    lhv.setUint32(0, 0x04034b50, true);
    lhv.setUint16(4, 20, true);
    lhv.setUint16(6, 0x0800, true);
    lhv.setUint16(8, 0, true);
    lhv.setUint16(10, dosTime, true);
    lhv.setUint16(12, dosDate, true);
    lhv.setUint32(14, checksum, true);
    lhv.setUint32(18, size, true);
    lhv.setUint32(22, size, true);
    lhv.setUint16(26, nameBuf.length, true);
    lhv.setUint16(28, 0, true);
    localParts.push(lh, nameBuf, dataBuf);

    const ch = new Uint8Array(46);
    const chv = new DataView(ch.buffer);
    chv.setUint32(0, 0x02014b50, true);
    chv.setUint16(4, 20, true);
    chv.setUint16(6, 20, true);
    chv.setUint16(8, 0x0800, true);
    chv.setUint16(10, 0, true);
    chv.setUint16(12, dosTime, true);
    chv.setUint16(14, dosDate, true);
    chv.setUint32(16, checksum, true);
    chv.setUint32(20, size, true);
    chv.setUint32(24, size, true);
    chv.setUint16(28, nameBuf.length, true);
    chv.setUint16(30, 0, true);
    chv.setUint16(32, 0, true);
    chv.setUint16(34, 0, true);
    chv.setUint16(36, 0, true);
    chv.setUint32(38, 0, true);
    chv.setUint32(42, offset, true);
    centralParts.push(ch, nameBuf);

    offset += lh.length + nameBuf.length + dataBuf.length;
  }

  const centralSize = centralParts.reduce((s, b) => s + b.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);

  const all = [...localParts, ...centralParts, eocd];
  const total = all.reduce((s, b) => s + b.length, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const part of all) {
    out.set(part, pos);
    pos += part.length;
  }
  return out;
}

export { textDecoder, textEncoder };
