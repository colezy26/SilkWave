import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..', '..');

let cachedStatus = null;
let customFfmpegPath = process.env.FFMPEG_PATH || '';

export function setCustomFfmpegPath(binPath) {
  customFfmpegPath = (binPath || '').trim();
  cachedStatus = null;
}

async function probeBinary(bin) {
  try {
    const { stdout } = await execFileAsync(bin, ['-version'], {
      timeout: 5000,
      windowsHide: true,
    });
    const firstLine = (stdout || '').split(/\r?\n/)[0] || '';
    const versionMatch = firstLine.match(/ffmpeg version\s+([^\s]+)/i);
    return {
      ok: true,
      path: bin,
      version: versionMatch ? versionMatch[1] : firstLine.slice(0, 60),
      banner: firstLine.trim(),
    };
  } catch {
    return { ok: false };
  }
}

/**
 * Locate the best available FFmpeg binary on the system.
 */
export async function detectFfmpeg(forceRefresh = false) {
  if (cachedStatus && !forceRefresh) return cachedStatus;

  const candidates = [];
  if (customFfmpegPath) candidates.push(customFfmpegPath);
  candidates.push('ffmpeg');
  if (process.platform === 'win32') {
    candidates.push(path.join(PROJECT_ROOT, 'bin', 'ffmpeg.exe'));
    candidates.push(path.join(PROJECT_ROOT, 'ffmpeg.exe'));
  } else {
    candidates.push(path.join(PROJECT_ROOT, 'bin', 'ffmpeg'));
  }

  for (const candidate of candidates) {
    if (candidate !== 'ffmpeg' && !existsSync(candidate)) continue;
    const res = await probeBinary(candidate);
    if (res.ok) {
      cachedStatus = {
        available: true,
        path: res.path,
        version: res.version,
        banner: res.banner,
      };
      return cachedStatus;
    }
  }

  cachedStatus = {
    available: false,
    path: null,
    version: null,
    banner: '未检测到 FFmpeg（仍支持 SILK ↔ WAV / PCM 原生转换）',
  };
  return cachedStatus;
}

/**
 * Build FFmpeg audio filter chain from enhancement options.
 */
export function buildAudioFilters(options = {}) {
  const filters = [];

  if (options.denoise) {
    filters.push('highpass=f=80');
    filters.push('afftdn=nf=-25');
  }

  if (options.trimSilence) {
    filters.push(
      'silenceremove=start_periods=1:start_silence=0.12:start_threshold=-42dB:detection=peak',
      'areverse',
      'silenceremove=start_periods=1:start_silence=0.12:start_threshold=-42dB:detection=peak',
      'areverse'
    );
  }

  if (options.normalize) {
    filters.push('dynaudnorm=f=150:g=15:p=0.92');
  }

  const speed = Number(options.speed ?? 1);
  if (Number.isFinite(speed) && Math.abs(speed - 1) > 0.01) {
    let remaining = Math.max(0.5, Math.min(4.0, speed));
    while (remaining > 2.0) {
      filters.push('atempo=2.0');
      remaining /= 2.0;
    }
    while (remaining < 0.5) {
      filters.push('atempo=0.5');
      remaining /= 0.5;
    }
    filters.push(`atempo=${remaining.toFixed(3)}`);
  }

  return filters;
}

function runFfmpegProcess(ffmpegPath, args, inputBuffer = null) {
  return new Promise((resolve, reject) => {
    const proc = spawn(ffmpegPath, args, {
      stdio: [inputBuffer ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    const outChunks = [];
    const errChunks = [];

    proc.stdout.on('data', (chunk) => outChunks.push(chunk));
    proc.stderr.on('data', (chunk) => errChunks.push(chunk));

    proc.on('error', (err) => {
      reject(new Error(`启动 FFmpeg 失败: ${err.message}`));
    });

    proc.on('close', (code) => {
      const stderrText = Buffer.concat(errChunks).toString('utf8');
      if (code !== 0) {
        const tail = stderrText.trim().split(/\r?\n/).slice(-5).join(' | ');
        reject(new Error(`FFmpeg 退出码 ${code}: ${tail || '未知错误'}`));
        return;
      }
      resolve({
        output: Buffer.concat(outChunks),
        stderr: stderrText,
      });
    });

    if (inputBuffer) {
      proc.stdin.on('error', () => {
        // Ignore EPIPE when ffmpeg exits early; close handler reports the real error.
      });
      proc.stdin.end(inputBuffer);
    }
  });
}

async function withTempFile(ext, bufferOrNull, fn) {
  const id = crypto.randomBytes(8).toString('hex');
  const tmpPath = path.join(os.tmpdir(), `silk2mp3-${id}.${ext}`);
  try {
    if (bufferOrNull !== null) {
      await fs.writeFile(tmpPath, bufferOrNull);
    }
    return await fn(tmpPath);
  } finally {
    await fs.rm(tmpPath, { force: true }).catch(() => {});
  }
}

function buildOutputCodecArgs(format, { bitrate = '192k', sampleRate = 24000, channels = 1 } = {}) {
  const fmt = format.toLowerCase();
  const safeRate = Number(sampleRate) || 24000;
  const safeCh = Number(channels) === 2 ? 2 : 1;

  switch (fmt) {
    case 'mp3':
      return {
        args: ['-c:a', 'libmp3lame', '-b:a', bitrate, '-ar', String(safeRate), '-ac', String(safeCh), '-f', 'mp3'],
        needsTempOutput: false,
      };
    case 'wav':
      return {
        args: ['-c:a', 'pcm_s16le', '-ar', String(safeRate), '-ac', String(safeCh), '-f', 'wav'],
        needsTempOutput: false,
      };
    case 'm4a':
      return {
        args: ['-c:a', 'aac', '-b:a', bitrate, '-ar', String(safeRate), '-ac', String(safeCh), '-movflags', '+faststart', '-f', 'ipod'],
        needsTempOutput: true,
      };
    case 'ogg':
      return {
        args: ['-c:a', 'libopus', '-b:a', bitrate, '-ar', '48000', '-ac', String(safeCh), '-f', 'ogg'],
        needsTempOutput: false,
      };
    case 'flac':
      return {
        args: ['-c:a', 'flac', '-ar', String(safeRate), '-ac', String(safeCh), '-f', 'flac'],
        needsTempOutput: false,
      };
    case 'amr':
      // AMR-NB strictly requires 8000Hz mono and standard bitrates (12.2k max)
      return {
        args: ['-c:a', 'libopencore_amrnb', '-ar', '8000', '-ac', '1', '-b:a', '12.2k', '-f', 'amr'],
        needsTempOutput: false,
      };
    case 'pcm':
      return {
        args: ['-c:a', 'pcm_s16le', '-ar', String(safeRate), '-ac', String(safeCh), '-f', 's16le'],
        needsTempOutput: false,
      };
    default:
      throw new Error(`不支持的输出格式: ${format}`);
  }
}

/**
 * Convert raw s16le PCM buffer into target audio format using FFmpeg pipe.
 */
export async function transcodePcmWithFfmpeg(pcmBuffer, options = {}) {
  const status = await detectFfmpeg();
  if (!status.available) {
    throw new Error(`导出 ${String(options.format || 'mp3').toUpperCase()} 需要 FFmpeg，但当前未检测到 FFmpeg`);
  }

  const inputSampleRate = Number(options.inputSampleRate) || 24000;
  const outputSampleRate = Number(options.outputSampleRate) || inputSampleRate;
  const format = (options.format || 'mp3').toLowerCase();
  const filters = buildAudioFilters(options);

  const codecSpec = buildOutputCodecArgs(format, {
    bitrate: options.bitrate || '192k',
    sampleRate: outputSampleRate,
    channels: options.channels || 1,
  });

  const baseArgs = [
    '-hide_banner',
    '-loglevel', 'error',
    '-f', 's16le',
    '-ar', String(inputSampleRate),
    '-ac', '1',
    '-i', 'pipe:0',
  ];

  if (filters.length > 0) {
    baseArgs.push('-af', filters.join(','));
  }

  if (codecSpec.needsTempOutput) {
    return await withTempFile(format, null, async (outPath) => {
      await runFfmpegProcess(status.path, [...baseArgs, ...codecSpec.args, '-y', outPath], pcmBuffer);
      return await fs.readFile(outPath);
    });
  }

  const { output } = await runFfmpegProcess(status.path, [...baseArgs, ...codecSpec.args, 'pipe:1'], pcmBuffer);
  return output;
}

/**
 * Transcode any arbitrary audio/video buffer (MP3, M4A, OGG, true AMR, WebM, MP4...)
 * directly to raw mono s16le PCM at the target sample rate.
 */
export async function audioBufferToPcm(inputBuffer, options = {}) {
  const status = await detectFfmpeg();
  if (!status.available) {
    throw new Error('解码该音频格式需要 FFmpeg，但当前未检测到 FFmpeg');
  }

  const sampleRate = Number(options.sampleRate) || 24000;
  const inputExt = (options.inputExt || 'bin').replace(/[^a-z0-9]/gi, '') || 'bin';
  const filters = buildAudioFilters(options);

  const buildArgs = (inputSpec) => {
    const args = ['-hide_banner', '-loglevel', 'error', '-i', inputSpec, '-vn'];
    if (filters.length > 0) {
      args.push('-af', filters.join(','));
    }
    args.push('-f', 's16le', '-acodec', 'pcm_s16le', '-ar', String(sampleRate), '-ac', '1', 'pipe:1');
    return args;
  };

  // Containers like MP4/M4A/MOV/WebM may require random seeking for moov/cues atoms
  const needsSeekableInput = ['m4a', 'mp4', 'mov', 'aac', 'webm', 'mkv', '3gp'].includes(inputExt.toLowerCase());
  if (needsSeekableInput) {
    return await withTempFile(inputExt, inputBuffer, async (inPath) => {
      const { output } = await runFfmpegProcess(status.path, buildArgs(inPath), null);
      return output;
    });
  }

  try {
    const { output } = await runFfmpegProcess(status.path, buildArgs('pipe:0'), inputBuffer);
    return output;
  } catch {
    // Fallback to seekable temp file if pipe probing fails on exotic containers
    return await withTempFile(inputExt, inputBuffer, async (inPath) => {
      const { output } = await runFfmpegProcess(status.path, buildArgs(inPath), null);
      return output;
    });
  }
}

/**
 * Direct fallback conversion for non-SILK audio (e.g., genuine AMR-NB/AMR-WB files in WeChat folders)
 * into the desired output format.
 */
export async function transcodeDirectWithFfmpeg(inputBuffer, options = {}) {
  const pcm = await audioBufferToPcm(inputBuffer, {
    sampleRate: Number(options.sampleRate) || 24000,
    inputExt: options.inputExt || 'amr',
  });
  const format = (options.format || 'mp3').toLowerCase();
  if (format === 'pcm') {
    return { output: pcm, pcm };
  }
  const output = await transcodePcmWithFfmpeg(pcm, {
    ...options,
    inputSampleRate: Number(options.sampleRate) || 24000,
    outputSampleRate: Number(options.outputSampleRate) || Number(options.sampleRate) || 24000,
  });
  return { output, pcm };
}
