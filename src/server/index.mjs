import http from 'node:http';
import fs from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  inspectAudioHeader,
  decodeAudio,
  decodeToPreviewWav,
  encodeAudioToSilk,
  mergeAudioFiles,
  detectFfmpeg,
  setCustomFfmpegPath,
  replaceExtension,
  formatOutputFilename,
  sanitizeFilename,
  mapConcurrent,
  getSilkPool,
  createZipBuffer,
  DECODE_FORMATS,
  ENCODE_PRESETS,
} from '../index.mjs';
import { pickFolderDialog, openInExplorer } from './native-dialog.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..', '..');
const PUBLIC_DIR = path.join(PROJECT_ROOT, 'public');
const DEFAULT_OUTPUT_DIR = path.join(PROJECT_ROOT, 'output');
const MAX_PREVIEW_CACHE = 24;
const PKG_VERSION = JSON.parse(readFileSync(path.join(PROJECT_ROOT, 'package.json'), 'utf8')).version || '1.1.0';

function isAllowedHost(hostHeader) {
  if (!hostHeader) return true;
  const h = String(hostHeader).trim().toLowerCase();
  return /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(h);
}

function isAllowedOrigin(originHeader) {
  if (!originHeader) return true;
  try {
    const parsed = new URL(String(originHeader));
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '::1')
    );
  } catch {
    return false;
  }
}

const STATIC_MIMES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

const AUDIO_EXTENSIONS = new Set([
  '.silk', '.slk', '.amr', '.aud', '.pcm',
  '.mp3', '.wav', '.m4a', '.ogg', '.flac', '.aac', '.opus', '.wma', '.webm', '.mp4',
]);

function readBodyBuffer(req, maxBytes = 256 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('文件超出单文件大小上限 (256 MB)'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJsonBody(req) {
  const buf = await readBodyBuffer(req, 8 * 1024 * 1024);
  if (!buf.length) return {};
  return JSON.parse(buf.toString('utf8'));
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function contentDisposition(filename) {
  const clean = sanitizeFilename(filename);
  const asciiFallback = clean.replace(/[^\x20-\x7e]/g, '_') || 'audio';
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(clean)}`;
}

function serveAudioWithRange(req, res, buffer, mime) {
  const total = buffer.length;
  const range = req.headers.range;
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (match) {
      const start = match[1] ? parseInt(match[1], 10) : 0;
      const end = match[2] ? Math.min(parseInt(match[2], 10), total - 1) : total - 1;
      if (start <= end && start < total) {
        const chunk = buffer.subarray(start, end + 1);
        res.writeHead(206, {
          'Content-Type': mime,
          'Content-Length': chunk.length,
          'Content-Range': `bytes ${start}-${end}/${total}`,
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'no-store',
        });
        res.end(chunk);
        return;
      }
    }
  }
  res.writeHead(200, {
    'Content-Type': mime,
    'Content-Length': total,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store',
  });
  res.end(buffer);
}

/**
 * Fast header inspection for local files without loading huge non-SILK media into RAM.
 * Only reads full bytes when file is SILK (small voice files needing exact frame count).
 */
async function inspectLocalFileFast(fullPath) {
  const stat = await fs.stat(fullPath);
  if (stat.size === 0) {
    return {
      mtimeMs: stat.mtimeMs,
      info: { kind: 'empty', isSilk: false, label: '空文件', ext: path.extname(fullPath).slice(1).toLowerCase(), size: 0, durationMs: 0 },
    };
  }

  const headSize = Math.min(stat.size, 64);
  const fh = await fs.open(fullPath, 'r');
  let headBuf;
  try {
    headBuf = Buffer.alloc(headSize);
    await fh.read(headBuf, 0, headSize, 0);
  } finally {
    await fh.close();
  }

  const quickInfo = inspectAudioHeader(headBuf, fullPath);
  if (quickInfo.isSilk && stat.size <= 8 * 1024 * 1024) {
    const fullBuf = await fs.readFile(fullPath);
    return { mtimeMs: stat.mtimeMs, info: inspectAudioHeader(fullBuf, fullPath) };
  }

  // For WAV files, read first 64KB to capture fmt/data chunk duration accurately
  if (quickInfo.kind === 'wav') {
    const probeLen = Math.min(stat.size, 65536);
    const wavFh = await fs.open(fullPath, 'r');
    try {
      const wavHead = Buffer.alloc(probeLen);
      await wavFh.read(wavHead, 0, probeLen, 0);
      const wavInfo = inspectAudioHeader(wavHead, fullPath);
      wavInfo.size = stat.size;
      return { mtimeMs: stat.mtimeMs, info: wavInfo };
    } finally {
      await wavFh.close();
    }
  }

  quickInfo.size = stat.size;
  return { mtimeMs: stat.mtimeMs, info: quickInfo };
}

function makeUniquePath(dir, filename, usedSet) {
  const dot = filename.lastIndexOf('.');
  const base = dot > 0 ? filename.slice(0, dot) : filename;
  const ext = dot > 0 ? filename.slice(dot) : '';
  let candidateName = filename;
  let candidatePath = path.join(dir, candidateName);
  let counter = 2;
  while (usedSet.has(candidatePath.toLowerCase())) {
    candidateName = `${base}_${counter}${ext}`;
    candidatePath = path.join(dir, candidateName);
    counter += 1;
  }
  usedSet.add(candidatePath.toLowerCase());
  return { outName: candidateName, outPath: candidatePath };
}

export async function startServer(options = {}) {
  const preferredPort = Number(options.port) || 38620;
  const host = options.host || '127.0.0.1';

  const tracks = new Map();
  const trackOrder = [];
  const localPathIndex = new Map(); // normalized localPath -> trackId (dedup)
  const previewCacheOrder = []; // LRU queue of track IDs holding previewWav in RAM
  const mergedResults = new Map();
  const sseClients = new Set();
  let activeJob = null; // { jobId, controller }

  function broadcast(event, payload) {
    const msg = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const client of sseClients) {
      try {
        client.write(msg);
      } catch {
        sseClients.delete(client);
      }
    }
  }

  function cachePreviewWav(track, wavBuffer) {
    track.previewWav = wavBuffer;
    const existingIdx = previewCacheOrder.indexOf(track.id);
    if (existingIdx !== -1) previewCacheOrder.splice(existingIdx, 1);
    previewCacheOrder.push(track.id);
    while (previewCacheOrder.length > MAX_PREVIEW_CACHE) {
      const oldestId = previewCacheOrder.shift();
      const oldTrack = tracks.get(oldestId);
      if (oldTrack && oldestId !== track.id) {
        oldTrack.previewWav = null;
      }
    }
  }

  function serializeTrack(t) {
    return {
      id: t.id,
      filename: t.filename,
      relativePath: t.relativePath,
      localPath: t.localPath || null,
      size: t.size,
      mtimeMs: t.mtimeMs,
      sourceInfo: t.sourceInfo,
      status: t.status,
      mode: t.mode || null,
      outputName: t.outputName || null,
      outputFormat: t.outputFormat || null,
      outputBytes: t.outputBytes ?? null,
      savedPath: t.savedPath || null,
      durationMs: t.durationMs ?? t.sourceInfo?.durationMs ?? null,
      elapsedMs: t.elapsedMs ?? null,
      usedFallback: Boolean(t.usedFallback),
      peaks: t.peaks || null,
      error: t.error || null,
      hasOutput: Boolean(t.outputBuffer || (t.savedPath && t.status === 'done')),
      createdAt: t.createdAt,
    };
  }

  async function readTrackSourceBuffer(track) {
    if (track.sourceBuffer) return track.sourceBuffer;
    if (track.localPath) return await fs.readFile(track.localPath);
    throw new Error('源文件已不可用');
  }

  async function readTrackOutputBuffer(track) {
    if (track.outputBuffer) return track.outputBuffer;
    if (track.savedPath && existsSync(track.savedPath)) {
      return await fs.readFile(track.savedPath);
    }
    return null;
  }

  function removeTrackById(id) {
    const t = tracks.get(id);
    if (!t) return;
    if (t.localPath) {
      localPathIndex.delete(path.resolve(t.localPath).toLowerCase());
    }
    tracks.delete(id);
    const idx = trackOrder.indexOf(id);
    if (idx !== -1) trackOrder.splice(idx, 1);
    const pIdx = previewCacheOrder.indexOf(id);
    if (pIdx !== -1) previewCacheOrder.splice(pIdx, 1);
  }

  function registerTrack({ filename, relativePath, localPath, buffer, sourceInfo, mtimeMs }) {
    const id = crypto.randomBytes(6).toString('hex');
    const record = {
      id,
      filename: sanitizeFilename(filename),
      relativePath: relativePath || sanitizeFilename(filename),
      localPath: localPath || null,
      sourceBuffer: buffer || null,
      size: sourceInfo.size,
      mtimeMs: Number.isFinite(mtimeMs) && mtimeMs > 0 ? mtimeMs : Date.now(),
      sourceInfo,
      status: 'pending',
      mode: null,
      outputName: null,
      outputFormat: null,
      outputBuffer: null,
      outputMime: null,
      outputBytes: null,
      savedPath: null,
      previewWav: null,
      outputPreviewWav: null,
      durationMs: sourceInfo.durationMs,
      elapsedMs: null,
      usedFallback: false,
      peaks: null,
      error: null,
      createdAt: Date.now(),
    };
    tracks.set(id, record);
    trackOrder.push(id);
    if (localPath) {
      localPathIndex.set(path.resolve(localPath).toLowerCase(), id);
    }
    return record;
  }

  async function handleRequest(req, res) {
    // Guard against DNS rebinding and cross-site requests from untrusted web pages
    if (!isAllowedHost(req.headers.host)) {
      sendJson(res, 403, { error: 'Forbidden Host' });
      return;
    }
    const method = req.method || 'GET';
    if ((method === 'POST' || method === 'DELETE' || method === 'PUT') && !isAllowedOrigin(req.headers.origin)) {
      sendJson(res, 403, { error: 'Forbidden Cross-Origin Request' });
      return;
    }

    const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    const pathname = decodeURIComponent(url.pathname);

    // --- SSE Live Events ---
    if (method === 'GET' && pathname === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, busy: Boolean(activeJob) })}\n\n`);
      sseClients.add(res);
      const keepAlive = setInterval(() => {
        try {
          res.write(': ping\n\n');
        } catch {
          clearInterval(keepAlive);
          sseClients.delete(res);
        }
      }, 25000);
      req.on('close', () => {
        clearInterval(keepAlive);
        sseClients.delete(res);
      });
      return;
    }

    // --- System Status ---
    if (method === 'GET' && pathname === '/api/status') {
      const ffmpeg = await detectFfmpeg();
      const pool = getSilkPool().stats();
      sendJson(res, 200, {
        name: 'SilkWave',
        version: PKG_VERSION,
        platform: process.platform,
        arch: process.arch,
        nodeVersion: process.version,
        silkWasm: true,
        ffmpeg,
        pool,
        cpuCores: os.cpus().length,
        defaultOutputDir: DEFAULT_OUTPUT_DIR,
        decodeFormats: DECODE_FORMATS,
        encodePresets: ENCODE_PRESETS,
        busy: Boolean(activeJob),
      });
      return;
    }

    // --- Configure Custom FFmpeg ---
    if (method === 'POST' && pathname === '/api/ffmpeg') {
      const body = await readJsonBody(req);
      setCustomFfmpegPath(body.path || '');
      const ffmpeg = await detectFfmpeg(true);
      sendJson(res, 200, { ok: ffmpeg.available, ffmpeg });
      return;
    }

    // --- Native Windows Folder Picker ---
    if (method === 'POST' && pathname === '/api/dialog/folder') {
      const body = await readJsonBody(req);
      const selected = await pickFolderDialog(body.title || '选择文件夹');
      sendJson(res, 200, { path: selected });
      return;
    }

    // --- Open Folder in Explorer ---
    if (method === 'POST' && pathname === '/api/open-folder') {
      const body = await readJsonBody(req);
      const target = body.path || DEFAULT_OUTPUT_DIR;
      if (target === DEFAULT_OUTPUT_DIR && !existsSync(DEFAULT_OUTPUT_DIR)) {
        await fs.mkdir(DEFAULT_OUTPUT_DIR, { recursive: true });
      }
      const opened = openInExplorer(target);
      sendJson(res, opened ? 200 : 404, { ok: opened, path: target });
      return;
    }

    // --- List Tracks ---
    if (method === 'GET' && pathname === '/api/tracks') {
      const list = trackOrder.map((id) => tracks.get(id)).filter(Boolean).map(serializeTrack);
      sendJson(res, 200, { tracks: list });
      return;
    }

    // --- Upload Single Track ---
    if (method === 'POST' && pathname === '/api/tracks/upload') {
      const rawName = req.headers['x-filename']
        ? decodeURIComponent(String(req.headers['x-filename']))
        : 'audio.silk';
      const relPath = req.headers['x-relative-path']
        ? decodeURIComponent(String(req.headers['x-relative-path']))
        : rawName;
      const lastModHeader = Number(req.headers['x-last-modified']);
      const buf = await readBodyBuffer(req);
      const info = inspectAudioHeader(buf, rawName);
      if (info.kind === 'empty') {
        sendJson(res, 400, { error: `文件 "${rawName}" 为 0 字节空文件，已跳过` });
        return;
      }
      const track = registerTrack({
        filename: path.basename(rawName),
        relativePath: relPath,
        localPath: null,
        buffer: buf,
        sourceInfo: info,
        mtimeMs: Number.isFinite(lastModHeader) && lastModHeader > 0 ? lastModHeader : Date.now(),
      });
      const serialized = serializeTrack(track);
      broadcast('track-added', serialized);
      sendJson(res, 201, { track: serialized });
      return;
    }

    // --- Scan Local Directory (Concurrent Fast Header Inspection + Deduplication) ---
    if (method === 'POST' && pathname === '/api/tracks/scan-dir') {
      const body = await readJsonBody(req);
      const dirPath = (body.dirPath || '').trim();
      const recursive = body.recursive !== false;
      const acceptExtensionless = body.acceptExtensionless !== false;

      if (!dirPath || !existsSync(dirPath)) {
        sendJson(res, 400, { error: '目录不存在或路径无效' });
        return;
      }

      const rootResolved = path.resolve(dirPath);
      const stat = await fs.stat(rootResolved);
      if (!stat.isDirectory()) {
        sendJson(res, 400, { error: '请选择有效的文件夹路径' });
        return;
      }

      const foundFiles = [];
      async function walk(current) {
        const entries = await fs.readdir(current, { withFileTypes: true });
        entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
        for (const entry of entries) {
          const full = path.join(current, entry.name);
          if (entry.isDirectory()) {
            if (recursive && foundFiles.length < 10000) await walk(full);
          } else if (entry.isFile()) {
            const ext = path.extname(entry.name).toLowerCase();
            if (AUDIO_EXTENSIONS.has(ext) || (acceptExtensionless && ext === '')) {
              foundFiles.push(full);
              if (foundFiles.length >= 10000) return;
            }
          }
        }
      }
      await walk(rootResolved);

      let skippedDuplicates = 0;
      let skippedEmpty = 0;
      const toInspect = [];
      for (const fullPath of foundFiles) {
        const normKey = path.resolve(fullPath).toLowerCase();
        if (localPathIndex.has(normKey)) {
          skippedDuplicates += 1;
          continue;
        }
        toInspect.push(fullPath);
      }

      const inspected = await mapConcurrent(toInspect, 24, async (fullPath) => {
        const { mtimeMs, info } = await inspectLocalFileFast(fullPath);
        return { fullPath, mtimeMs, info };
      });

      const added = [];
      for (const item of inspected) {
        if (!item?.ok) continue;
        const { fullPath, mtimeMs, info } = item.value;
        if (info.kind === 'empty') {
          skippedEmpty += 1;
          continue;
        }
        const ext = path.extname(fullPath);
        if (ext === '' && !info.isSilk && info.kind === 'unknown') continue;

        const track = registerTrack({
          filename: path.basename(fullPath),
          relativePath: path.relative(rootResolved, fullPath),
          localPath: fullPath,
          buffer: null,
          sourceInfo: info,
          mtimeMs,
        });
        added.push(serializeTrack(track));
      }

      broadcast('tracks-batch-added', { count: added.length });
      sendJson(res, 200, {
        added,
        count: added.length,
        skippedDuplicates,
        skippedEmpty,
        dirPath: rootResolved,
      });
      return;
    }

    // --- Clear Tracks ---
    if (method === 'POST' && pathname === '/api/tracks/clear') {
      const body = await readJsonBody(req);
      const scope = body.scope || 'all';
      if (scope === 'done') {
        for (let i = trackOrder.length - 1; i >= 0; i--) {
          const id = trackOrder[i];
          const t = tracks.get(id);
          if (t && t.status === 'done') removeTrackById(id);
        }
      } else {
        tracks.clear();
        trackOrder.length = 0;
        localPathIndex.clear();
        previewCacheOrder.length = 0;
      }
      broadcast('tracks-cleared', { scope });
      sendJson(res, 200, { ok: true, remaining: trackOrder.length });
      return;
    }

    // --- Delete Single Track ---
    const deleteMatch = pathname.match(/^\/api\/tracks\/([a-f0-9]+)$/);
    if (method === 'DELETE' && deleteMatch) {
      const id = deleteMatch[1];
      removeTrackById(id);
      broadcast('track-removed', { id });
      sendJson(res, 200, { ok: true });
      return;
    }

    // --- Preview Track Audio (Source OR Converted Output for A/B Auditioning) ---
    const previewMatch = pathname.match(/^\/api\/tracks\/([a-f0-9]+)\/preview$/);
    if (method === 'GET' && previewMatch) {
      const track = tracks.get(previewMatch[1]);
      if (!track) {
        sendJson(res, 404, { error: '找不到该音频任务' });
        return;
      }
      const source = url.searchParams.get('source') || 'source';
      if (source === 'output') {
        const outBuf = await readTrackOutputBuffer(track);
        if (!outBuf) {
          sendJson(res, 404, { error: '该文件尚未转换完成' });
          return;
        }
        if (track.outputFormat === 'silk' || track.outputFormat === 'pcm') {
          if (!track.outputPreviewWav) {
            const dec = await decodeToPreviewWav(outBuf, {
              filename: track.outputName || track.filename,
              sampleRate: 24000,
              peakBars: 64,
            });
            track.outputPreviewWav = dec.data;
          }
          serveAudioWithRange(req, res, track.outputPreviewWav, 'audio/wav');
          return;
        }
        serveAudioWithRange(req, res, outBuf, track.outputMime || 'audio/mpeg');
        return;
      }

      if (!track.previewWav) {
        const raw = await readTrackSourceBuffer(track);
        const preview = await decodeToPreviewWav(raw, {
          filename: track.filename,
          sampleRate: 24000,
          peakBars: 64,
        });
        cachePreviewWav(track, preview.data);
        track.peaks = preview.peaks;
        track.durationMs = preview.durationMs;
        broadcast('track-updated', serializeTrack(track));
      }
      serveAudioWithRange(req, res, track.previewWav, 'audio/wav');
      return;
    }

    // --- Download Single Converted Track (Memory or Disk-Backed) ---
    const dlMatch = pathname.match(/^\/api\/tracks\/([a-f0-9]+)\/download$/);
    if (method === 'GET' && dlMatch) {
      const track = tracks.get(dlMatch[1]);
      const outBuf = track ? await readTrackOutputBuffer(track) : null;
      if (!track || !outBuf) {
        sendJson(res, 404, { error: '该文件尚未转换完成或输出文件已被移走' });
        return;
      }
      res.writeHead(200, {
        'Content-Type': track.outputMime || 'application/octet-stream',
        'Content-Length': outBuf.length,
        'Content-Disposition': contentDisposition(track.outputName || 'output.mp3'),
      });
      res.end(outBuf);
      return;
    }

    // --- Cancel Active Batch Convert ---
    if (method === 'POST' && pathname === '/api/convert/cancel') {
      if (!activeJob) {
        sendJson(res, 200, { ok: false, message: '当前没有运行中的转换任务' });
        return;
      }
      activeJob.controller.abort();
      sendJson(res, 200, { ok: true, jobId: activeJob.jobId });
      return;
    }

    // --- Batch Convert (Zero-RAM Disk Release + Collision Protection + Cancellation) ---
    if (method === 'POST' && pathname === '/api/convert') {
      if (activeJob) {
        sendJson(res, 409, { error: '已有批量转换任务正在运行，请等待完成或先点击停止' });
        return;
      }

      const body = await readJsonBody(req);
      const ids = Array.isArray(body.trackIds) && body.trackIds.length > 0
        ? body.trackIds
        : [...trackOrder];
      const targets = ids.map((id) => tracks.get(id)).filter(Boolean);

      if (targets.length === 0) {
        sendJson(res, 400, { error: '任务队列为空，请先导入音频文件' });
        return;
      }

      const mode = body.mode === 'encode' ? 'encode' : 'decode';
      const concurrency = Math.max(1, Math.min(16, Number(body.concurrency) || Math.min(os.cpus().length, 8)));
      const saveToDisk = Boolean(body.saveToDisk);
      const sameAsSource = Boolean(body.sameAsSource);
      const preserveTree = Boolean(body.preserveTree);
      const nameTemplate = body.nameTemplate || 'name';
      const outputDir = (body.outputDir || DEFAULT_OUTPUT_DIR).trim() || DEFAULT_OUTPUT_DIR;

      const jobId = crypto.randomBytes(5).toString('hex');
      const controller = new AbortController();
      activeJob = { jobId, controller };
      const startedAt = performance.now();
      const usedOutputPaths = new Set();

      for (const t of targets) {
        t.status = 'queued';
        t.error = null;
        t.mode = mode;
        t.outputPreviewWav = null;
        broadcast('track-updated', serializeTrack(t));
      }

      broadcast('job-started', { jobId, mode, total: targets.length, concurrency, startedAt: Date.now() });

      let okCount = 0;
      let failCount = 0;

      try {
        await mapConcurrent(
          targets,
          concurrency,
          async (track, idx) => {
            if (controller.signal.aborted) {
              track.status = 'pending';
              broadcast('track-updated', serializeTrack(track));
              return null;
            }
            track.status = 'processing';
            broadcast('track-updated', serializeTrack(track));

            const raw = await readTrackSourceBuffer(track);
            const converted =
              mode === 'decode'
                ? await decodeAudio(raw, {
                    filename: track.filename,
                    format: body.format || 'mp3',
                    sampleRate: Number(body.sampleRate) || 24000,
                    outputSampleRate: Number(body.outputSampleRate) || Number(body.sampleRate) || 24000,
                    bitrate: body.bitrate || '192k',
                    channels: Number(body.channels) || 1,
                    normalize: Boolean(body.normalize),
                    denoise: Boolean(body.denoise),
                    trimSilence: Boolean(body.trimSilence),
                    speed: Number(body.speed ?? 1),
                    includePeaks: true,
                    peakBars: 64,
                  })
                : await encodeAudioToSilk(raw, {
                    filename: track.filename,
                    sampleRate: Number(body.sampleRate) || 24000,
                    tencent: body.tencent !== false,
                    ext: body.ext || 'silk',
                    normalize: Boolean(body.normalize),
                    denoise: Boolean(body.denoise),
                    trimSilence: Boolean(body.trimSilence),
                    speed: Number(body.speed ?? 1),
                    includePeaks: true,
                    peakBars: 64,
                  });

            const outExt = mode === 'decode' ? converted.ext : (body.ext || 'silk');
            let outName = formatOutputFilename(track.filename, outExt, {
              template: nameTemplate,
              index: idx,
              mtimeMs: track.mtimeMs,
            });

            let savedPath = null;
            if (saveToDisk) {
              let destDir;
              if (sameAsSource && track.localPath) {
                destDir = path.dirname(track.localPath);
              } else if (preserveTree && track.relativePath.includes(path.sep)) {
                destDir = path.join(path.resolve(outputDir), path.dirname(track.relativePath));
              } else {
                destDir = path.resolve(outputDir);
              }
              await fs.mkdir(destDir, { recursive: true });
              const unique = makeUniquePath(destDir, outName, usedOutputPaths);
              outName = unique.outName;
              savedPath = unique.outPath;
              await fs.writeFile(savedPath, converted.data);
            }

            track.status = 'done';
            track.outputName = outName;
            track.outputFormat = converted.format;
            // Release outputBuffer from RAM when persisted to disk (saves ~95% RAM on 1,000+ batches!)
            track.outputBuffer = saveToDisk ? null : converted.data;
            track.outputMime = converted.mime;
            track.outputBytes = converted.outputBytes;
            track.savedPath = savedPath;
            track.durationMs = converted.durationMs;
            track.elapsedMs = converted.elapsedMs;
            track.usedFallback = Boolean(converted.usedFallback);
            if (converted.peaks) track.peaks = converted.peaks;
            track.error = null;

            okCount += 1;
            broadcast('track-updated', serializeTrack(track));
            return serializeTrack(track);
          },
          (completed, total, idx, res) => {
            if (!res.ok) {
              const track = targets[idx];
              track.status = 'error';
              track.error = res.error?.message || String(res.error);
              failCount += 1;
              broadcast('track-updated', serializeTrack(track));
            }
            const elapsedSec = Math.max(0.05, (performance.now() - startedAt) / 1000);
            const ratePerSec = completed / elapsedSec;
            const remaining = Math.max(0, total - completed);
            const etaSec = ratePerSec > 0 ? Math.round(remaining / ratePerSec) : null;
            broadcast('job-progress', {
              jobId,
              completed,
              total,
              okCount,
              failCount,
              ratePerSec: Number(ratePerSec.toFixed(1)),
              etaSec,
            });
          },
          controller.signal
        );

        const cancelled = controller.signal.aborted;
        if (cancelled) {
          for (const t of targets) {
            if (t.status === 'queued') {
              t.status = 'pending';
              broadcast('track-updated', serializeTrack(t));
            }
          }
        }

        const elapsedMs = Math.round(performance.now() - startedAt);
        const summary = {
          jobId,
          mode,
          total: targets.length,
          okCount,
          failCount,
          cancelled,
          elapsedMs,
          savedToDisk: saveToDisk,
          outputDir: saveToDisk ? path.resolve(outputDir) : null,
        };
        broadcast('job-finished', summary);
        sendJson(res, 200, summary);
      } finally {
        activeJob = null;
      }
      return;
    }

    // --- Merge Multiple Tracks ---
    if (method === 'POST' && pathname === '/api/merge') {
      const body = await readJsonBody(req);
      const ids = Array.isArray(body.trackIds) && body.trackIds.length > 0
        ? body.trackIds
        : [...trackOrder];
      const selected = ids.map((id) => tracks.get(id)).filter(Boolean);
      if (selected.length < 1) {
        sendJson(res, 400, { error: '请至少选择 1 条语音进行合并' });
        return;
      }

      const items = await Promise.all(
        selected.map(async (t) => ({
          filename: t.filename,
          buffer: await readTrackSourceBuffer(t),
        }))
      );

      const format = (body.format || 'mp3').toLowerCase();
      const merged = await mergeAudioFiles(items, {
        format,
        sampleRate: Number(body.sampleRate) || 24000,
        outputSampleRate: Number(body.outputSampleRate) || Number(body.sampleRate) || 24000,
        bitrate: body.bitrate || '192k',
        channels: Number(body.channels) || 1,
        gapMs: Number(body.gapMs ?? 300),
        concurrency: Number(body.concurrency) || 6,
        normalize: Boolean(body.normalize),
        denoise: Boolean(body.denoise),
        trimSilence: Boolean(body.trimSilence),
        speed: Number(body.speed ?? 1),
        tencent: body.tencent !== false,
      });

      const mergeId = crypto.randomBytes(6).toString('hex');
      const outputName = replaceExtension(body.outputName || `merged_voices_${selected.length}`, merged.ext);

      let savedPath = null;
      if (body.saveToDisk) {
        const destDir = path.resolve((body.outputDir || DEFAULT_OUTPUT_DIR).trim() || DEFAULT_OUTPUT_DIR);
        await fs.mkdir(destDir, { recursive: true });
        savedPath = path.join(destDir, outputName);
        await fs.writeFile(savedPath, merged.data);
      }

      const record = {
        id: mergeId,
        outputName,
        format: merged.format,
        mime: merged.mime,
        data: merged.data,
        trackCount: merged.trackCount,
        durationMs: merged.durationMs,
        outputBytes: merged.outputBytes,
        elapsedMs: merged.elapsedMs,
        peaks: merged.peaks,
        savedPath,
      };
      mergedResults.set(mergeId, record);

      sendJson(res, 200, {
        id: record.id,
        outputName: record.outputName,
        format: record.format,
        trackCount: record.trackCount,
        durationMs: record.durationMs,
        outputBytes: record.outputBytes,
        elapsedMs: record.elapsedMs,
        peaks: record.peaks,
        savedPath: record.savedPath,
      });
      return;
    }

    // --- Download / Preview Merged Result ---
    const mergedDlMatch = pathname.match(/^\/api\/merged\/([a-f0-9]+)\/(download|preview)$/);
    if (method === 'GET' && mergedDlMatch) {
      const record = mergedResults.get(mergedDlMatch[1]);
      if (!record) {
        sendJson(res, 404, { error: '合并结果不存在或已过期' });
        return;
      }
      if (mergedDlMatch[2] === 'preview') {
        if (record.format === 'silk' || record.format === 'pcm') {
          if (!record.previewWav) {
            const wav = await decodeToPreviewWav(record.data, {
              filename: record.outputName,
              sampleRate: 24000,
            });
            record.previewWav = wav.data;
          }
          serveAudioWithRange(req, res, record.previewWav, 'audio/wav');
        } else {
          serveAudioWithRange(req, res, record.data, record.mime);
        }
      } else {
        res.writeHead(200, {
          'Content-Type': record.mime,
          'Content-Length': record.data.length,
          'Content-Disposition': contentDisposition(record.outputName),
        });
        res.end(record.data);
      }
      return;
    }

    // --- Download All Completed as ZIP (Reads transparently from RAM or Disk!) ---
    if (method === 'POST' && pathname === '/api/download-zip') {
      const body = await readJsonBody(req);
      const ids = Array.isArray(body.trackIds) && body.trackIds.length > 0
        ? body.trackIds
        : [...trackOrder];
      const entries = [];
      for (const id of ids) {
        const t = tracks.get(id);
        if (t && t.status === 'done') {
          const data = await readTrackOutputBuffer(t);
          if (!data) continue;
          const entryName = body.preserveTree && t.relativePath && t.relativePath.includes(path.sep)
            ? `${path.dirname(t.relativePath).replace(/\\/g, '/')}/${t.outputName}`
            : t.outputName;
          entries.push({ name: entryName, data });
        }
      }
      if (entries.length === 0) {
        sendJson(res, 400, { error: '没有可打包的已完成文件' });
        return;
      }
      const zipBuf = createZipBuffer(entries);
      const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
      res.writeHead(200, {
        'Content-Type': 'application/zip',
        'Content-Length': zipBuf.length,
        'Content-Disposition': contentDisposition(`silkwave_export_${stamp}.zip`),
      });
      res.end(zipBuf);
      return;
    }

    // --- Static Files ---
    if (method === 'GET') {
      const reqRel = pathname === '/' ? '/index.html' : pathname;
      const safeRel = path.normalize(reqRel).replace(/^(\.\.[/\\])+/, '');
      const filePath = path.join(PUBLIC_DIR, safeRel);
      if (!filePath.startsWith(PUBLIC_DIR + path.sep) || !existsSync(filePath)) {
        sendJson(res, 404, { error: 'Not Found' });
        return;
      }
      const ext = path.extname(filePath).toLowerCase();
      const content = await fs.readFile(filePath);
      res.writeHead(200, {
        'Content-Type': STATIC_MIMES[ext] || 'application/octet-stream',
        'Content-Length': content.length,
        'Cache-Control': 'no-cache',
      });
      res.end(content);
      return;
    }

    sendJson(res, 405, { error: 'Method Not Allowed' });
  }

  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((err) => {
      if (!res.headersSent) {
        sendJson(res, 500, { error: err?.message || '服务器内部错误' });
      } else {
        res.end();
      }
    });
  });

  // Bind to preferredPort, incrementing up to 20 times if busy
  let boundPort = preferredPort;
  await new Promise((resolve, reject) => {
    let attempts = 0;
    const tryListen = (port) => {
      server.once('error', (err) => {
        if (err.code === 'EADDRINUSE' && attempts < 20) {
          attempts++;
          tryListen(port + 1);
        } else {
          reject(err);
        }
      });
      server.listen(port, host, () => {
        boundPort = server.address().port;
        resolve();
      });
    };
    tryListen(preferredPort);
  });

  const ffmpeg = await detectFfmpeg();
  const url = `http://${host}:${boundPort}`;

  return {
    server,
    host,
    port: boundPort,
    url,
    ffmpeg,
    close: () =>
      new Promise((resolve) => {
        if (activeJob) activeJob.controller.abort();
        for (const c of sseClients) c.end();
        sseClients.clear();
        server.close(() => resolve());
      }),
  };
}
