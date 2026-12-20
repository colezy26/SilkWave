import { Buffer } from 'node:buffer';
import {
  inspectAudioHeader,
  pcmToWavBuffer,
  extractPcmPeaks,
  VALID_SILK_SAMPLE_RATES,
  DECODE_FORMATS,
} from './formats.mjs';
import {
  detectFfmpeg,
  transcodePcmWithFfmpeg,
  audioBufferToPcm,
} from './ffmpeg.mjs';
import { runSilkDecode, runSilkEncode, mapConcurrent } from './pool.mjs';

function hasActiveEnhancements(options = {}) {
  return Boolean(
    options.normalize ||
    options.denoise ||
    options.trimSilence ||
    (options.speed && Math.abs(Number(options.speed) - 1) > 0.01)
  );
}

/**
 * Decode a SILK v3 audio file (or gracefully fallback for real AMR / other audio files)
 * into MP3, WAV, M4A, OGG, FLAC, AMR, or PCM.
 */
export async function decodeAudio(inputBuffer, options = {}) {
  const startedAt = performance.now();
  const buf = Buffer.isBuffer(inputBuffer) ? inputBuffer : Buffer.from(inputBuffer);
  const filename = options.filename || 'audio.silk';
  const format = (options.format || 'mp3').toLowerCase();

  if (!DECODE_FORMATS[format]) {
    throw new Error(`不支持的目标解码格式: ${format}`);
  }

  const silkSampleRate = VALID_SILK_SAMPLE_RATES.includes(Number(options.sampleRate))
    ? Number(options.sampleRate)
    : 24000;
  const outputSampleRate = Number(options.outputSampleRate) || silkSampleRate;
  const channels = Number(options.channels) === 2 ? 2 : 1;
  const bitrate = options.bitrate || '192k';

  const info = inspectAudioHeader(buf, filename);
  if (info.kind === 'empty') {
    throw new Error('音频文件为空');
  }

  let pcm;
  let usedFallback = false;

  if (info.isSilk) {
    const decoded = await runSilkDecode(buf, silkSampleRate);
    pcm = Buffer.from(decoded.data);
  } else if (info.kind === 'pcm') {
    pcm = buf;
    usedFallback = true;
  } else {
    // Smart fallback: handles genuine AMR-NB/AMR-WB and standard audio files seamlessly
    pcm = await audioBufferToPcm(buf, {
      sampleRate: silkSampleRate,
      inputExt: info.ext || info.kind || 'bin',
    });
    usedFallback = true;
  }

  const durationMs = Math.round((pcm.length / 2 / silkSampleRate) * 1000);
  const peaks = options.includePeaks ? extractPcmPeaks(pcm, options.peakBars || 48) : undefined;

  let output;
  const needsFilters = hasActiveEnhancements(options);
  const needsResampleOrStereo = outputSampleRate !== silkSampleRate || channels !== 1;

  if (format === 'pcm' && !needsFilters && !needsResampleOrStereo) {
    output = pcm;
  } else if (format === 'wav' && !needsFilters && !needsResampleOrStereo) {
    // Instant pure-JS WAV creation — works even without FFmpeg!
    output = pcmToWavBuffer(pcm, silkSampleRate, 1, 16);
  } else {
    output = await transcodePcmWithFfmpeg(pcm, {
      format,
      inputSampleRate: silkSampleRate,
      outputSampleRate,
      channels,
      bitrate,
      normalize: Boolean(options.normalize),
      denoise: Boolean(options.denoise),
      trimSilence: Boolean(options.trimSilence),
      speed: Number(options.speed ?? 1),
    });
  }

  const elapsedMs = Math.round(performance.now() - startedAt);
  const speed = Number(options.speed ?? 1);
  const finalDurationMs =
    Number.isFinite(speed) && Math.abs(speed - 1) > 0.01
      ? Math.round(durationMs / Math.max(0.5, Math.min(4, speed)))
      : durationMs;

  return {
    data: output,
    pcm: options.returnPcm ? pcm : undefined,
    format,
    ext: DECODE_FORMATS[format].ext,
    mime: DECODE_FORMATS[format].mime,
    sourceInfo: info,
    usedFallback,
    sampleRate: outputSampleRate,
    durationMs: finalDurationMs,
    inputBytes: buf.length,
    outputBytes: output.length,
    elapsedMs,
    peaks,
  };
}

/**
 * Decode any audio file (SILK or standard) directly to playable WAV bytes for instant UI preview.
 */
export async function decodeToPreviewWav(inputBuffer, options = {}) {
  const result = await decodeAudio(inputBuffer, {
    filename: options.filename,
    format: 'wav',
    sampleRate: options.sampleRate || 24000,
    includePeaks: true,
    peakBars: options.peakBars || 64,
  });
  return result;
}

/**
 * Encode any standard audio/video file (MP3, WAV, M4A, OGG, FLAC, WebM, PCM...)
 * into Tencent (WeChat/QQ) or Standard Skype SILK v3 format.
 */
export async function encodeAudioToSilk(inputBuffer, options = {}) {
  const startedAt = performance.now();
  const buf = Buffer.isBuffer(inputBuffer) ? inputBuffer : Buffer.from(inputBuffer);
  const filename = options.filename || 'audio.wav';
  const sampleRate = VALID_SILK_SAMPLE_RATES.includes(Number(options.sampleRate))
    ? Number(options.sampleRate)
    : 24000;
  const tencent = options.tencent !== false;
  const outExt = (options.ext || 'silk').replace(/^\./, '').toLowerCase();

  const info = inspectAudioHeader(buf, filename);
  if (info.kind === 'empty') {
    throw new Error('音频文件为空');
  }

  let pcm;
  const needsFilters = hasActiveEnhancements(options);

  if (info.isSilk) {
    // Re-encode SILK with new settings or convert between Tencent <-> Standard header
    const decoded = await runSilkDecode(buf, sampleRate);
    pcm = Buffer.from(decoded.data);
    if (needsFilters) {
      pcm = await transcodePcmWithFfmpeg(pcm, {
        format: 'pcm',
        inputSampleRate: sampleRate,
        outputSampleRate: sampleRate,
        channels: 1,
        normalize: Boolean(options.normalize),
        denoise: Boolean(options.denoise),
        trimSilence: Boolean(options.trimSilence),
        speed: Number(options.speed ?? 1),
      });
    }
  } else if (info.kind === 'pcm' && !needsFilters) {
    pcm = buf;
  } else if (info.kind === 'wav' && !needsFilters) {
    // Check if FFmpeg is available for reliable resampling to target sampleRate;
    // if not, pass WAV directly to silk-wasm (which natively decodes WAV!)
    const ff = await detectFfmpeg();
    if (ff.available) {
      pcm = await audioBufferToPcm(buf, { sampleRate, inputExt: 'wav' });
    } else {
      const encoded = await runSilkEncode(buf, 0, { tencent });
      const elapsedMs = Math.round(performance.now() - startedAt);
      return {
        data: Buffer.from(encoded.data),
        format: 'silk',
        ext: outExt,
        mime: 'application/octet-stream',
        tencent,
        sourceInfo: info,
        sampleRate,
        durationMs: encoded.duration,
        inputBytes: buf.length,
        outputBytes: encoded.data.length,
        elapsedMs,
      };
    }
  } else {
    pcm = await audioBufferToPcm(buf, {
      sampleRate,
      inputExt: info.ext || info.kind || 'bin',
      normalize: Boolean(options.normalize),
      denoise: Boolean(options.denoise),
      trimSilence: Boolean(options.trimSilence),
      speed: Number(options.speed ?? 1),
    });
  }

  const peaks = options.includePeaks ? extractPcmPeaks(pcm, options.peakBars || 48) : undefined;
  const encoded = await runSilkEncode(pcm, sampleRate, { tencent });
  const elapsedMs = Math.round(performance.now() - startedAt);

  return {
    data: Buffer.from(encoded.data),
    format: 'silk',
    ext: outExt,
    mime: 'application/octet-stream',
    tencent,
    sourceInfo: info,
    sampleRate,
    durationMs: encoded.duration || Math.round((pcm.length / 2 / sampleRate) * 1000),
    inputBytes: buf.length,
    outputBytes: encoded.data.length,
    elapsedMs,
    peaks,
  };
}

/**
 * Merge multiple audio files (SILK and/or standard audio) into a single continuous audio file,
 * inserting an optional silence gap (in ms) between clips.
 */
export async function mergeAudioFiles(items, options = {}) {
  if (!Array.isArray(items) || items.length === 0) {
    throw new Error('至少需要 1 个音频文件进行合并');
  }

  const startedAt = performance.now();
  const sampleRate = VALID_SILK_SAMPLE_RATES.includes(Number(options.sampleRate))
    ? Number(options.sampleRate)
    : 24000;
  const gapMs = Math.max(0, Math.min(10000, Number(options.gapMs ?? 300)));
  const format = (options.format || 'mp3').toLowerCase();
  const silenceBytes = Math.round((sampleRate * gapMs) / 1000) * 2;
  const silenceBuf = silenceBytes > 0 ? Buffer.alloc(silenceBytes) : null;

  // Decode all input clips in parallel while strictly preserving their original order
  const concurrency = Math.max(2, Math.min(8, Number(options.concurrency) || 6));
  const decodedList = await mapConcurrent(items, concurrency, (item) =>
    decodeAudio(item.buffer, {
      filename: item.filename,
      format: 'pcm',
      sampleRate,
    })
  );

  const pcmParts = [];
  for (let i = 0; i < decodedList.length; i++) {
    const entry = decodedList[i];
    if (!entry?.ok) {
      throw new Error(`第 ${i + 1} 条音频 (${items[i].filename}) 解码失败: ${entry?.error?.message || '未知错误'}`);
    }
    pcmParts.push(entry.value.data);
    if (silenceBuf && i < decodedList.length - 1) {
      pcmParts.push(silenceBuf);
    }
  }

  const mergedPcm = Buffer.concat(pcmParts);
  const durationMs = Math.round((mergedPcm.length / 2 / sampleRate) * 1000);
  const peaks = extractPcmPeaks(mergedPcm, 96);

  let output;
  const needsFilters = hasActiveEnhancements(options);
  const channels = Number(options.channels) === 2 ? 2 : 1;
  const outputSampleRate = Number(options.outputSampleRate) || sampleRate;

  if (format === 'silk') {
    const tencent = options.tencent !== false;
    const processedPcm = needsFilters
      ? await transcodePcmWithFfmpeg(mergedPcm, {
          format: 'pcm',
          inputSampleRate: sampleRate,
          outputSampleRate: sampleRate,
          channels: 1,
          normalize: Boolean(options.normalize),
          denoise: Boolean(options.denoise),
          trimSilence: Boolean(options.trimSilence),
          speed: Number(options.speed ?? 1),
        })
      : mergedPcm;
    const enc = await runSilkEncode(processedPcm, sampleRate, { tencent });
    output = Buffer.from(enc.data);
  } else if (format === 'wav' && !needsFilters && channels === 1 && outputSampleRate === sampleRate) {
    output = pcmToWavBuffer(mergedPcm, sampleRate, 1, 16);
  } else if (format === 'pcm' && !needsFilters && channels === 1 && outputSampleRate === sampleRate) {
    output = mergedPcm;
  } else {
    output = await transcodePcmWithFfmpeg(mergedPcm, {
      format,
      inputSampleRate: sampleRate,
      outputSampleRate,
      channels,
      bitrate: options.bitrate || '192k',
      normalize: Boolean(options.normalize),
      denoise: Boolean(options.denoise),
      trimSilence: Boolean(options.trimSilence),
      speed: Number(options.speed ?? 1),
    });
  }

  return {
    data: output,
    format,
    ext: format === 'silk' ? 'silk' : DECODE_FORMATS[format]?.ext || format,
    mime: format === 'silk' ? 'application/octet-stream' : DECODE_FORMATS[format]?.mime || 'application/octet-stream',
    trackCount: items.length,
    durationMs,
    outputBytes: output.length,
    elapsedMs: Math.round(performance.now() - startedAt),
    peaks,
  };
}
