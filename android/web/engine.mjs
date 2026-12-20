// SilkWave Mobile — 100% Offline Audio Engine (WebAssembly SILK + Pure-JS MP3 + Android Native MediaCodec Bridge)

import { decode as silkWasmDecode, encode as silkWasmEncode } from './vendor/silk-wasm/index.mjs';
import { Mp3Encoder } from './vendor/lamejs.js';
import {
  VALID_SILK_RATES,
  normalizeSilkForDecode,
  formatEncodedSilk,
  inspectAudioHeader,
  pcmBytesToInt16,
  int16ToPcmBytes,
  pcmToWavBytes,
  duplicateMonoToStereoInt16,
  resampleMonoFloat32,
  applyVoiceDsp,
  extractPcmPeaks,
  uint8ToBase64,
  base64ToUint8,
} from './dsp.mjs';

export const MOBILE_FORMATS = {
  mp3: { ext: 'mp3', mime: 'audio/mpeg', label: 'MP3' },
  wav: { ext: 'wav', mime: 'audio/wav', label: 'WAV' },
  m4a: { ext: 'm4a', mime: 'audio/mp4', label: 'M4A (AAC)' },
  pcm: { ext: 'pcm', mime: 'application/octet-stream', label: 'PCM' },
};

function getNativeBridge() {
  return typeof globalThis !== 'undefined' && globalThis.SilkWaveAndroid ? globalThis.SilkWaveAndroid : null;
}

export function hasNativeBridge() {
  return Boolean(getNativeBridge());
}

/**
 * Pure-JS LAME MP3 encoder from Int16Array PCM (mono or stereo).
 */
export function encodeInt16ToMp3(monoInt16, sampleRate = 24000, channels = 1, kbps = 128) {
  const ch = channels === 2 ? 2 : 1;
  const bitrateNum = parseInt(String(kbps), 10) || 128;
  const encoder = new Mp3Encoder(ch, sampleRate, bitrateNum);
  const chunks = [];
  const blockSize = 1152;

  const pushChunk = (buf) => {
    if (buf && buf.length > 0) {
      chunks.push(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
    }
  };

  for (let i = 0; i < monoInt16.length; i += blockSize) {
    const slice = monoInt16.subarray(i, i + blockSize);
    if (ch === 2) {
      pushChunk(encoder.encodeBuffer(slice, slice));
    } else {
      pushChunk(encoder.encodeBuffer(slice));
    }
  }
  pushChunk(encoder.flush());

  const totalLen = chunks.reduce((s, c) => s + c.length, 0);
  const out = new Uint8Array(totalLen);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

/**
 * Decode non-SILK audio (MP3, WAV, M4A, OGG, FLAC, WebM, genuine AMR) into mono Int16Array PCM at targetSampleRate.
 */
async function decodeNonSilkToMonoInt16(u8, filename, targetSampleRate = 24000) {
  const info = inspectAudioHeader(u8, filename);

  // 1. Direct fast-path for standard PCM WAV (works in Node tests & Android without AudioContext)
  if (info.kind === 'wav') {
    const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    const fmtCode = view.getUint16(20, true);
    const ch = view.getUint16(22, true);
    const wavRate = view.getUint32(24, true);
    const bps = view.getUint16(34, true);
    if (fmtCode === 1 && bps === 16) {
      let off = 12;
      while (off + 8 <= u8.length) {
        let id = '';
        for (let k = 0; k < 4; k++) id += String.fromCharCode(u8[off + k]);
        const len = view.getUint32(off + 4, true);
        if (id === 'data') {
          const dataBytes = u8.subarray(off + 8, Math.min(u8.length, off + 8 + len));
          const frameCount = Math.floor(dataBytes.length / (ch * 2));
          const dv = new DataView(dataBytes.buffer, dataBytes.byteOffset, frameCount * ch * 2);
          let monoF32 = new Float32Array(frameCount);
          for (let i = 0; i < frameCount; i++) {
            let sum = 0;
            for (let c = 0; c < ch; c++) sum += dv.getInt16((i * ch + c) * 2, true) / 32768;
            monoF32[i] = sum / ch;
          }
          if (wavRate !== targetSampleRate) {
            monoF32 = resampleMonoFloat32(monoF32, wavRate, targetSampleRate);
          }
          const out = new Int16Array(monoF32.length);
          for (let i = 0; i < monoF32.length; i++) {
            const s = Math.max(-1, Math.min(1, monoF32[i]));
            out[i] = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
          }
          return out;
        }
        off += 8 + len + (len % 2);
      }
    }
  }

  // 2. For genuine AMR-NB / AMR-WB, prefer Android native MediaCodec decoder first!
  const bridge = getNativeBridge();
  if ((info.kind === 'amr-nb' || info.kind === 'amr-wb') && bridge && typeof bridge.decodeNativeAudioToPcm === 'function') {
    const resJson = bridge.decodeNativeAudioToPcm(uint8ToBase64(u8), filename, targetSampleRate);
    const parsed = JSON.parse(resJson);
    if (!parsed.ok) throw new Error(parsed.error || '原生解码 AMR 失败');
    return pcmBytesToInt16(base64ToUint8(parsed.pcmBase64));
  }

  // 3. Browser / WebView native Web Audio API decoding (MP3, M4A/AAC, OGG, FLAC, WebM, WAV)
  if (typeof AudioContext !== 'undefined' || typeof webkitAudioContext !== 'undefined') {
    const AudioCtx = globalThis.AudioContext || globalThis.webkitAudioContext;
    const ctx = new AudioCtx();
    try {
      const arrayBuf = u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
      const audioBuf = await ctx.decodeAudioData(arrayBuf);
      const numCh = audioBuf.numberOfChannels;
      const len = audioBuf.length;
      let mono = new Float32Array(len);
      if (numCh === 1) {
        mono.set(audioBuf.getChannelData(0));
      } else {
        for (let c = 0; c < numCh; c++) {
          const chData = audioBuf.getChannelData(c);
          for (let i = 0; i < len; i++) mono[i] += chData[i] / numCh;
        }
      }
      if (audioBuf.sampleRate !== targetSampleRate) {
        mono = resampleMonoFloat32(mono, audioBuf.sampleRate, targetSampleRate);
      }
      const out = new Int16Array(mono.length);
      for (let i = 0; i < mono.length; i++) {
        const s = Math.max(-1, Math.min(1, mono[i]));
        out[i] = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
      }
      return out;
    } catch (webAudioErr) {
      // Fallback to Android native MediaExtractor/MediaCodec if WebView AudioContext couldn't decode it
      if (bridge && typeof bridge.decodeNativeAudioToPcm === 'function') {
        const resJson = bridge.decodeNativeAudioToPcm(uint8ToBase64(u8), filename, targetSampleRate);
        const parsed = JSON.parse(resJson);
        if (parsed.ok) {
          return pcmBytesToInt16(base64ToUint8(parsed.pcmBase64));
        }
      }
      throw new Error(`解码音频失败 (${info.label}): ${webAudioErr?.message || '格式不受支持'}`);
    } finally {
      await ctx.close().catch(() => {});
    }
  }

  // 4. Native Android MediaCodec fallback (when running headless / no Web Audio)
  if (bridge && typeof bridge.decodeNativeAudioToPcm === 'function') {
    const resJson = bridge.decodeNativeAudioToPcm(uint8ToBase64(u8), filename, targetSampleRate);
    const parsed = JSON.parse(resJson);
    if (!parsed.ok) throw new Error(parsed.error || '原生解码音频失败');
    return pcmBytesToInt16(base64ToUint8(parsed.pcmBase64));
  }

  throw new Error(`当前运行环境不支持解码 ${info.label} 格式`);
}

async function decodeAnyToMonoInt16(u8, filename, sampleRate = 24000) {
  const info = inspectAudioHeader(u8, filename);
  if (info.kind === 'empty') throw new Error('音频文件为空');

  if (info.isSilk) {
    const normalized = normalizeSilkForDecode(u8);
    const res = await silkWasmDecode(normalized, sampleRate);
    return { pcm: pcmBytesToInt16(res.data), info, usedFallback: false };
  }
  if (info.kind === 'pcm') {
    return { pcm: pcmBytesToInt16(u8), info, usedFallback: true };
  }
  const pcm = await decodeNonSilkToMonoInt16(u8, filename, sampleRate);
  return { pcm, info, usedFallback: true };
}

/**
 * Decode a SILK v3 (or fallback audio) into MP3, WAV, M4A (Android native), or PCM — 100% offline!
 */
export async function decodeTrackOffline(inputBytes, options = {}) {
  const startedAt = performance.now();
  const u8 = inputBytes instanceof Uint8Array ? inputBytes : new Uint8Array(inputBytes);
  const filename = options.filename || 'voice.amr';
  const format = (options.format || 'mp3').toLowerCase();
  const sampleRate = VALID_SILK_RATES.includes(Number(options.sampleRate)) ? Number(options.sampleRate) : 24000;
  const outputSampleRate = Number(options.outputSampleRate) || sampleRate;
  const channels = Number(options.channels) === 2 ? 2 : 1;
  const bitrate = options.bitrate || '192k';

  const { pcm: rawPcm, info, usedFallback } = await decodeAnyToMonoInt16(u8, filename, sampleRate);
  const { pcm, sampleRate: finalRate } = applyVoiceDsp(rawPcm, sampleRate, {
    denoise: Boolean(options.denoise),
    trimSilence: Boolean(options.trimSilence),
    normalize: Boolean(options.normalize),
    speed: Number(options.speed ?? 1),
    outputSampleRate,
  });

  const durationMs = Math.round((pcm.length / finalRate) * 1000);
  const peaks = extractPcmPeaks(pcm, options.peakBars || 56);

  let data;
  let ext = MOBILE_FORMATS[format]?.ext || format;
  let mime = MOBILE_FORMATS[format]?.mime || 'application/octet-stream';

  if (format === 'mp3') {
    data = encodeInt16ToMp3(pcm, finalRate, channels, bitrate);
  } else if (format === 'wav') {
    const finalPcm = channels === 2 ? duplicateMonoToStereoInt16(pcm) : pcm;
    data = pcmToWavBytes(int16ToPcmBytes(finalPcm), finalRate, channels);
  } else if (format === 'pcm') {
    const finalPcm = channels === 2 ? duplicateMonoToStereoInt16(pcm) : pcm;
    data = int16ToPcmBytes(finalPcm);
  } else if (format === 'm4a') {
    const bridge = getNativeBridge();
    if (!bridge || typeof bridge.encodePcmToM4a !== 'function') {
      throw new Error('M4A (AAC) 硬编码需在 SilkWave 安卓 App 中运行（网页预览请选择 MP3 或 WAV）');
    }
    const finalPcm = channels === 2 ? duplicateMonoToStereoInt16(pcm) : pcm;
    const bitrateBps = (parseInt(String(bitrate), 10) || 128) * 1000;
    const resJson = bridge.encodePcmToM4a(uint8ToBase64(int16ToPcmBytes(finalPcm)), finalRate, channels, bitrateBps);
    const parsed = JSON.parse(resJson);
    if (!parsed.ok) throw new Error(parsed.error || 'M4A 硬件编码失败');
    data = base64ToUint8(parsed.dataBase64);
  } else {
    throw new Error(`不支持的目标格式: ${format}`);
  }

  return {
    data,
    format,
    ext,
    mime,
    sourceInfo: info,
    usedFallback,
    sampleRate: finalRate,
    durationMs,
    inputBytes: u8.length,
    outputBytes: data.length,
    elapsedMs: Math.round(performance.now() - startedAt),
    peaks,
  };
}

/**
 * Instant WAV preview decoding for playing raw `.silk`/`.amr` right on the phone.
 */
export async function decodePreviewWavOffline(inputBytes, options = {}) {
  return await decodeTrackOffline(inputBytes, {
    filename: options.filename,
    format: 'wav',
    sampleRate: options.sampleRate || 24000,
    peakBars: 56,
  });
}

/**
 * Encode any audio (MP3/WAV/M4A/OGG/Mic recording) into Tencent (WeChat/QQ) or Standard Skype SILK v3.
 */
export async function encodeTrackOffline(inputBytes, options = {}) {
  const startedAt = performance.now();
  const u8 = inputBytes instanceof Uint8Array ? inputBytes : new Uint8Array(inputBytes);
  const filename = options.filename || 'audio.wav';
  const sampleRate = VALID_SILK_RATES.includes(Number(options.sampleRate)) ? Number(options.sampleRate) : 24000;
  const tencent = options.tencent !== false;
  const ext = (options.ext || 'silk').replace(/^\./, '').toLowerCase();

  const { pcm: rawPcm, info } = await decodeAnyToMonoInt16(u8, filename, sampleRate);
  const { pcm, sampleRate: finalRate } = applyVoiceDsp(rawPcm, sampleRate, {
    denoise: Boolean(options.denoise),
    trimSilence: Boolean(options.trimSilence),
    normalize: Boolean(options.normalize),
    speed: Number(options.speed ?? 1),
    outputSampleRate: sampleRate,
  });

  const peaks = extractPcmPeaks(pcm, 56);
  const enc = await silkWasmEncode(int16ToPcmBytes(pcm), finalRate);
  const formatted = formatEncodedSilk(enc.data, { tencent });

  return {
    data: formatted,
    format: 'silk',
    ext,
    mime: 'application/octet-stream',
    tencent,
    sourceInfo: info,
    sampleRate: finalRate,
    durationMs: enc.duration || Math.round((pcm.length / finalRate) * 1000),
    inputBytes: u8.length,
    outputBytes: formatted.length,
    elapsedMs: Math.round(performance.now() - startedAt),
    peaks,
  };
}

/**
 * Merge multiple mixed SILK & standard audio files sequentially with silence gaps.
 */
export async function mergeTracksOffline(items, options = {}) {
  if (!Array.isArray(items) || items.length === 0) {
    throw new Error('请至少选择 1 条音频进行合并');
  }
  const startedAt = performance.now();
  const sampleRate = VALID_SILK_RATES.includes(Number(options.sampleRate)) ? Number(options.sampleRate) : 24000;
  const gapMs = Math.max(0, Math.min(5000, Number(options.gapMs ?? 300)));
  const gapSamples = Math.round((sampleRate * gapMs) / 1000);
  const format = (options.format || 'mp3').toLowerCase();

  const decodedParts = [];
  let totalSamples = 0;

  for (let i = 0; i < items.length; i++) {
    const { pcm } = await decodeAnyToMonoInt16(items[i].bytes, items[i].filename, sampleRate);
    decodedParts.push(pcm);
    totalSamples += pcm.length;
    if (gapSamples > 0 && i < items.length - 1) totalSamples += gapSamples;
  }

  const merged = new Int16Array(totalSamples);
  let pos = 0;
  for (let i = 0; i < decodedParts.length; i++) {
    merged.set(decodedParts[i], pos);
    pos += decodedParts[i].length;
    if (gapSamples > 0 && i < decodedParts.length - 1) pos += gapSamples;
  }

  const { pcm, sampleRate: finalRate } = applyVoiceDsp(merged, sampleRate, {
    denoise: Boolean(options.denoise),
    trimSilence: Boolean(options.trimSilence),
    normalize: Boolean(options.normalize),
    speed: Number(options.speed ?? 1),
    outputSampleRate: Number(options.outputSampleRate) || sampleRate,
  });

  const durationMs = Math.round((pcm.length / finalRate) * 1000);
  const peaks = extractPcmPeaks(pcm, 72);
  const channels = Number(options.channels) === 2 ? 2 : 1;
  const bitrate = options.bitrate || '192k';

  let data;
  let ext;
  let mime;

  if (format === 'silk') {
    const enc = await silkWasmEncode(int16ToPcmBytes(pcm), finalRate);
    data = formatEncodedSilk(enc.data, { tencent: options.tencent !== false });
    ext = 'silk';
    mime = 'application/octet-stream';
  } else if (format === 'mp3') {
    data = encodeInt16ToMp3(pcm, finalRate, channels, bitrate);
    ext = 'mp3';
    mime = 'audio/mpeg';
  } else if (format === 'wav') {
    const finalPcm = channels === 2 ? duplicateMonoToStereoInt16(pcm) : pcm;
    data = pcmToWavBytes(int16ToPcmBytes(finalPcm), finalRate, channels);
    ext = 'wav';
    mime = 'audio/wav';
  } else if (format === 'm4a') {
    const bridge = getNativeBridge();
    if (!bridge || typeof bridge.encodePcmToM4a !== 'function') {
      throw new Error('M4A 合并导出需在安卓 App 中运行');
    }
    const finalPcm = channels === 2 ? duplicateMonoToStereoInt16(pcm) : pcm;
    const bitrateBps = (parseInt(String(bitrate), 10) || 128) * 1000;
    const parsed = JSON.parse(bridge.encodePcmToM4a(uint8ToBase64(int16ToPcmBytes(finalPcm)), finalRate, channels, bitrateBps));
    if (!parsed.ok) throw new Error(parsed.error || 'M4A 硬件编码失败');
    data = base64ToUint8(parsed.dataBase64);
    ext = 'm4a';
    mime = 'audio/mp4';
  } else {
    const finalPcm = channels === 2 ? duplicateMonoToStereoInt16(pcm) : pcm;
    data = int16ToPcmBytes(finalPcm);
    ext = 'pcm';
    mime = 'application/octet-stream';
  }

  return {
    data,
    format,
    ext,
    mime,
    trackCount: items.length,
    durationMs,
    outputBytes: data.length,
    elapsedMs: Math.round(performance.now() - startedAt),
    peaks,
  };
}
