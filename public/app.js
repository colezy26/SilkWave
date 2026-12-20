// SilkWave 1.1 — Frontend Controller

const PREFS_KEY = 'silk2mp3_studio_prefs_v2';

const state = {
  mode: 'decode', // 'decode' | 'encode' | 'merge'
  format: 'mp3',
  encodePreset: { id: 'tencent_silk', ext: 'silk', tencent: true },
  exportSpeed: 1,
  filter: 'all',
  sort: 'default',
  search: '',
  visibleLimit: 100,
  renderQueued: false,
  autoPlayNext: false,
  tracks: [],
  selectedIds: new Set(),
  busy: false,
  status: null,
  playing: {
    kind: null, // 'track' | 'merged'
    id: null,
    source: 'source', // 'source' | 'output'
    title: '',
    sub: '',
    peaks: null,
    speedIdx: 0,
  },
  merged: null,
  recorder: {
    active: false,
    ctx: null,
    stream: null,
    processor: null,
    chunks: [],
    startedAt: 0,
    rafId: 0,
    analyser: null,
  },
};

const PREVIEW_SPEEDS = [1, 1.25, 1.5, 2];

const $ = (id) => document.getElementById(id);

function formatBytes(bytes) {
  if (bytes == null) return '-';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatMs(ms) {
  if (ms == null || Number.isNaN(ms)) return '--:--';
  const totalSec = Math.max(0, ms / 1000);
  const m = Math.floor(totalSec / 60);
  const s = (totalSec % 60).toFixed(1).padStart(4, '0');
  return `${String(m).padStart(2, '0')}:${s}`;
}

function formatTotalDuration(ms) {
  const sec = Math.round(Math.max(0, ms) / 1000);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function formatMtime(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function savePrefs() {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify({
      format: state.format,
      encodePreset: state.encodePreset,
      exportSpeed: state.exportSpeed,
      sort: state.sort,
      autoPlayNext: state.autoPlayNext,
      sampleRate: $('selSampleRate').value,
      bitrate: $('selBitrate').value,
      channels: $('selChannels').value,
      concurrency: $('rangeConcurrency').value,
      normalize: $('optNormalize').checked,
      denoise: $('optDenoise').checked,
      trimSilence: $('optTrimSilence').checked,
      saveToDisk: $('optSaveToDisk').checked,
      outputDir: $('inputOutputDir').value,
      nameTemplate: $('selNameTemplate').value,
      sameAsSource: $('optSameAsSource').checked,
      preserveTree: $('optPreserveTree').checked,
    }));
  } catch {
    // ignore storage errors
  }
}

function loadPrefs() {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (!raw) return;
    const p = JSON.parse(raw);
    if (p.format && document.querySelector(`#decodeFormatGrid .fmt-pill[data-format="${p.format}"]`)) {
      state.format = p.format;
      document.querySelectorAll('#decodeFormatGrid .fmt-pill').forEach((b) =>
        b.classList.toggle('active', b.dataset.format === p.format)
      );
      $('tagDecodeNote').textContent = (p.format === 'wav' || p.format === 'pcm') ? 'NATIVE ZERO-DEP' : 'FFMPEG PIPE';
    }
    if (p.encodePreset?.id) {
      const btn = document.querySelector(`#encodePresetList .preset-item[data-preset="${p.encodePreset.id}"]`);
      if (btn) {
        state.encodePreset = p.encodePreset;
        document.querySelectorAll('#encodePresetList .preset-item').forEach((b) =>
          b.classList.toggle('active', b === btn)
        );
      }
    }
    if (p.exportSpeed) {
      state.exportSpeed = Number(p.exportSpeed) || 1;
      document.querySelectorAll('#exportSpeedPills .speed-pill').forEach((b) =>
        b.classList.toggle('active', Number(b.dataset.speed) === state.exportSpeed)
      );
    }
    if (p.sort) {
      state.sort = p.sort;
      $('selSort').value = p.sort;
    }
    if (typeof p.autoPlayNext === 'boolean') {
      state.autoPlayNext = p.autoPlayNext;
      syncAutoPlayBtn();
    }
    if (p.sampleRate) $('selSampleRate').value = p.sampleRate;
    if (p.bitrate) $('selBitrate').value = p.bitrate;
    if (p.channels) $('selChannels').value = p.channels;
    if (p.concurrency) {
      $('rangeConcurrency').value = p.concurrency;
      $('txtConcurrency').textContent = `${p.concurrency} 线程`;
    }
    if (typeof p.normalize === 'boolean') $('optNormalize').checked = p.normalize;
    if (typeof p.denoise === 'boolean') $('optDenoise').checked = p.denoise;
    if (typeof p.trimSilence === 'boolean') $('optTrimSilence').checked = p.trimSilence;
    if (typeof p.saveToDisk === 'boolean') {
      $('optSaveToDisk').checked = p.saveToDisk;
      $('diskOutputOptions').classList.toggle('hidden', !p.saveToDisk);
    }
    if (p.outputDir) $('inputOutputDir').value = p.outputDir;
    if (p.nameTemplate) $('selNameTemplate').value = p.nameTemplate;
    if (typeof p.sameAsSource === 'boolean') $('optSameAsSource').checked = p.sameAsSource;
    if (typeof p.preserveTree === 'boolean') $('optPreserveTree').checked = p.preserveTree;
  } catch {
    // ignore corrupt prefs
  }
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function toast(message, type = 'info') {
  const stack = $('toastStack');
  const el = document.createElement('div');
  el.className = `toast ${type === 'ok' ? 'toast-ok' : type === 'error' ? 'toast-error' : ''}`;
  el.textContent = message;
  stack.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transform = 'translateY(6px)';
    el.style.transition = 'all 180ms ease';
    setTimeout(() => el.remove(), 200);
  }, 3400);
}

async function apiJson(url, options = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `请求失败 (${res.status})`);
  }
  return data;
}

// ---------- Theme ----------
function initTheme() {
  const saved = localStorage.getItem('silk2mp3_theme') || 'dark';
  applyTheme(saved);
  $('btnTheme').addEventListener('click', () => {
    const cur = document.documentElement.getAttribute('data-theme');
    applyTheme(cur === 'dark' ? 'light' : 'dark');
  });
}

function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
  localStorage.setItem('silk2mp3_theme', theme);
  $('iconSun').classList.toggle('hidden', theme === 'light');
  $('iconMoon').classList.toggle('hidden', theme === 'dark');
  drawScrubberWaveform();
}

// ---------- System Status & SSE ----------
async function refreshStatus() {
  const data = await apiJson('/api/status');
  state.status = data;

  const ff = data.ffmpeg;
  const led = $('ledFfmpeg');
  led.className = `led ${ff.available ? 'led-ok' : 'led-warn'}`;
  $('txtFfmpeg').textContent = ff.available ? `FFmpeg ${ff.version.split('-')[0]}` : 'FFmpeg 未安装';
  $('ffmpegBannerInfo').textContent = ff.available
    ? `已就绪：${ff.banner}`
    : '未检测到 FFmpeg。原生支持 SILK ↔ WAV / PCM；如需 MP3 / M4A / OGG / FLAC 或音频降噪增强，请指定 ffmpeg.exe 路径。';

  const cores = data.cpuCores || 4;
  $('txtCores').textContent = `${cores} 核可用`;
  const recConcurrency = Math.max(1, Math.min(16, Math.min(cores, 8)));
  $('rangeConcurrency').max = String(Math.max(8, Math.min(16, cores)));
  if (!localStorage.getItem(PREFS_KEY)) {
    $('rangeConcurrency').value = String(recConcurrency);
    $('txtConcurrency').textContent = `${recConcurrency} 线程`;
  }

  if (!$('inputOutputDir').value) {
    $('inputOutputDir').value = data.defaultOutputDir || '';
  }
}

async function refreshTracks() {
  const data = await apiJson('/api/tracks');
  state.tracks = data.tracks || [];
  // Keep selection synced
  const validIds = new Set(state.tracks.map((t) => t.id));
  for (const id of [...state.selectedIds]) {
    if (!validIds.has(id)) state.selectedIds.delete(id);
  }
  renderQueue();
}

function scheduleRenderQueue() {
  if (state.renderQueued) return;
  state.renderQueued = true;
  requestAnimationFrame(() => {
    state.renderQueued = false;
    renderQueue();
  });
}

function connectSSE() {
  const es = new EventSource('/api/events');
  es.addEventListener('track-added', (e) => {
    const track = JSON.parse(e.data);
    if (!state.tracks.some((t) => t.id === track.id)) {
      state.tracks.push(track);
      state.selectedIds.add(track.id);
      scheduleRenderQueue();
    }
  });
  es.addEventListener('track-updated', (e) => {
    const updated = JSON.parse(e.data);
    const idx = state.tracks.findIndex((t) => t.id === updated.id);
    if (idx !== -1) {
      state.tracks[idx] = updated;
      if (state.playing.kind === 'track' && state.playing.id === updated.id && updated.peaks) {
        state.playing.peaks = updated.peaks;
        drawScrubberWaveform();
      }
      scheduleRenderQueue();
    }
  });
  es.addEventListener('track-removed', (e) => {
    const { id } = JSON.parse(e.data);
    state.tracks = state.tracks.filter((t) => t.id !== id);
    state.selectedIds.delete(id);
    renderQueue();
  });
  es.addEventListener('tracks-cleared', () => {
    refreshTracks();
  });
  es.addEventListener('tracks-batch-added', () => {
    refreshTracks();
  });
  es.addEventListener('job-started', (e) => {
    const info = JSON.parse(e.data);
    $('batchMeter').classList.remove('hidden');
    $('batchMeterLabel').textContent = info.mode === 'encode'
      ? `正在 ${info.concurrency} 线程并行编码 SILK...`
      : `正在 ${info.concurrency} 线程并行解码转换...`;
    $('batchMeterText').textContent = `0 / ${info.total} (0%)`;
    $('batchMeterFill').style.width = '0%';
  });
  es.addEventListener('job-progress', (e) => {
    const p = JSON.parse(e.data);
    const pct = p.total > 0 ? Math.round((p.completed / p.total) * 100) : 100;
    const ratePart = p.ratePerSec ? ` · ${p.ratePerSec} 个/秒` : '';
    const etaPart = p.etaSec != null && p.completed < p.total ? ` · 约剩 ${p.etaSec}s` : '';
    $('batchMeterText').textContent = `${p.completed} / ${p.total} (${pct}%)${ratePart}${etaPart}`;
    $('batchMeterFill').style.width = `${pct}%`;
  });
  es.addEventListener('job-finished', (e) => {
    const summary = JSON.parse(e.data);
    const prefix = summary.cancelled ? '已停止' : '处理完成';
    $('batchMeterLabel').textContent = `${prefix}：成功 ${summary.okCount}，失败 ${summary.failCount}，总耗时 ${(summary.elapsedMs / 1000).toFixed(2)}s`;
    if (!summary.cancelled) $('batchMeterFill').style.width = '100%';
    scheduleRenderQueue();
  });
}

// ---------- Mode Switching ----------
function setMode(mode) {
  state.mode = mode;
  document.querySelectorAll('.mode-btn').forEach((btn) => {
    const active = btn.dataset.mode === mode;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  });

  const isDecode = mode === 'decode';
  const isEncode = mode === 'encode';
  const isMerge = mode === 'merge';

  $('panelDecodeFormats').classList.toggle('hidden', isEncode);
  $('panelEncodePresets').classList.toggle('hidden', !isEncode);
  $('panelMergeSettings').classList.toggle('hidden', !isMerge);
  $('fieldBitrate').classList.toggle('hidden', isEncode);
  $('fieldChannels').classList.toggle('hidden', isEncode);
  $('fieldConcurrency').classList.toggle('hidden', isMerge);
  $('btnRecordMic').classList.toggle('hidden', !isEncode);
  $('mergeBanner').classList.toggle('hidden', !isMerge || !state.merged);

  if (isDecode) {
    $('dropTitle').textContent = '拖入微信 / QQ 语音文件或整个文件夹';
    $('dropDesc').textContent = '自动识别真实文件头：兼容 .silk / .slk / .amr / .aud、微信小程序语音、无后缀缓存及真 AMR 自动回退';
  } else if (isEncode) {
    $('dropTitle').textContent = '拖入 MP3 / WAV / M4A / OGG 或直接麦克风录音';
    $('dropDesc').textContent = '自动重采样并编码为微信 / QQ 兼容 SILK v3（0x02#!SILK_V3）或标准 Skype SILK v3';
  } else {
    $('dropTitle').textContent = '拖入多条语音按顺序合并为完整音频';
    $('dropDesc').textContent = '可混合 SILK 语音与普通音频，点击列表左侧 ↑/↓ 调整先后顺序，自动拼接静音间隔';
  }

  updateCtaButton();
  renderQueue();
}

function updateCtaButton() {
  const count = getActionTargetIds().length;
  const suffix = count > 0 ? ` (${count})` : '';
  $('btnCancelJob').classList.toggle('hidden', !state.busy);
  if (state.busy) {
    $('txtRunAction').textContent = '正在高速处理...';
    $('btnRunAction').disabled = true;
  } else {
    $('btnRunAction').disabled = count === 0;
    if (state.mode === 'decode') {
      $('txtRunAction').textContent = `开始批量解码 → ${state.format.toUpperCase()}${suffix}`;
    } else if (state.mode === 'encode') {
      $('txtRunAction').textContent = `开始批量编码 → .${state.encodePreset.ext}${suffix}`;
    } else {
      $('txtRunAction').textContent = `合并所选语音 → ${state.format.toUpperCase()}${suffix}`;
    }
  }

  const doneCount = state.tracks.filter((t) => t.status === 'done' && t.hasOutput).length;
  $('btnDownloadZip').disabled = doneCount === 0;
  $('btnDownloadZip').textContent = doneCount > 0 ? `打包下载 ZIP (${doneCount})` : '打包下载 ZIP';

  const errorCount = state.tracks.filter((t) => t.status === 'error').length;
  $('btnRetryFailed').classList.toggle('hidden', errorCount === 0 || state.busy);
  if (errorCount > 0) $('btnRetryFailed').textContent = `重试失败 (${errorCount})`;

  syncAbToggleBtn();
}

function getActionTargetIds() {
  const ordered = getSortedTracks(state.tracks);
  if (state.selectedIds.size > 0) {
    return ordered.filter((t) => state.selectedIds.has(t.id)).map((t) => t.id);
  }
  return ordered.map((t) => t.id);
}

// ---------- File Uploading & Recursive Folder Drop ----------
async function uploadFile(file, relativePath = '') {
  const res = await fetch('/api/tracks/upload', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/octet-stream',
      'X-Filename': encodeURIComponent(file.name),
      'X-Relative-Path': encodeURIComponent(relativePath || file.webkitRelativePath || file.name),
      'X-Last-Modified': String(file.lastModified || Date.now()),
    },
    body: file,
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || '上传失败');
  return data.track;
}

async function handleUploadedFiles(entries) {
  if (!entries.length) return;
  let added = 0;
  for (const { file, relPath } of entries) {
    try {
      const track = await uploadFile(file, relPath);
      if (!state.tracks.some((t) => t.id === track.id)) {
        state.tracks.push(track);
        state.selectedIds.add(track.id);
      }
      added++;
    } catch (err) {
      toast(`${file.name}: ${err.message}`, 'error');
    }
  }
  if (added > 0) {
    renderQueue();
    toast(`已导入 ${added} 个音频文件`, 'ok');
  }
}

async function traverseEntry(entry, prefix = '') {
  if (entry.isFile) {
    return new Promise((resolve) => {
      entry.file(
        (file) => resolve([{ file, relPath: prefix ? `${prefix}/${file.name}` : file.name }]),
        () => resolve([])
      );
    });
  }
  if (entry.isDirectory) {
    const reader = entry.createReader();
    const allEntries = [];
    await new Promise((resolve) => {
      const readBatch = () => {
        reader.readEntries(
          (batch) => {
            if (!batch.length) return resolve();
            allEntries.push(...batch);
            readBatch();
          },
          () => resolve()
        );
      };
      readBatch();
    });
    const out = [];
    for (const child of allEntries) {
      const nextPrefix = prefix ? `${prefix}/${entry.name}` : entry.name;
      out.push(...(await traverseEntry(child, nextPrefix)));
    }
    return out;
  }
  return [];
}

function initDropDeck() {
  const deck = $('dropDeck');
  const fileInput = $('fileInput');

  $('btnPickFiles').addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', async () => {
    const list = [...(fileInput.files || [])].map((file) => ({ file, relPath: file.name }));
    fileInput.value = '';
    await handleUploadedFiles(list);
  });

  ['dragenter', 'dragover'].forEach((ev) => {
    deck.addEventListener(ev, (e) => {
      e.preventDefault();
      deck.classList.add('drag-over');
    });
  });

  ['dragleave', 'drop'].forEach((ev) => {
    deck.addEventListener(ev, (e) => {
      e.preventDefault();
      deck.classList.remove('drag-over');
    });
  });

  deck.addEventListener('drop', async (e) => {
    const items = [...(e.dataTransfer?.items || [])];
    const collected = [];
    if (items.length && typeof items[0].webkitGetAsEntry === 'function') {
      for (const item of items) {
        const entry = item.webkitGetAsEntry();
        if (entry) collected.push(...(await traverseEntry(entry)));
      }
    } else {
      for (const file of [...(e.dataTransfer?.files || [])]) {
        collected.push({ file, relPath: file.name });
      }
    }
    await handleUploadedFiles(collected);
  });

  // Native Windows Folder Scanner
  $('btnScanFolder').addEventListener('click', async () => {
    try {
      const res = await apiJson('/api/dialog/folder', {
        method: 'POST',
        body: JSON.stringify({ title: '选择包含微信/QQ 语音或音频的文件夹' }),
      });
      if (!res.path) return;
      await scanLocalDirectory(res.path, true);
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  $('btnInputPath').addEventListener('click', () => {
    $('modalPath').classList.remove('hidden');
    $('inputScanPath').focus();
  });

  $('btnModalBrowseScan').addEventListener('click', async () => {
    const res = await apiJson('/api/dialog/folder', {
      method: 'POST',
      body: JSON.stringify({ title: '选择待扫描的本地文件夹' }),
    });
    if (res.path) $('inputScanPath').value = res.path;
  });

  $('btnConfirmScan').addEventListener('click', async () => {
    const p = $('inputScanPath').value.trim();
    if (!p) return toast('请输入有效的文件夹路径', 'error');
    const recursive = $('chkScanRecursive').checked;
    $('modalPath').classList.add('hidden');
    await scanLocalDirectory(p, recursive);
  });
}

async function scanLocalDirectory(dirPath, recursive = true) {
  try {
    toast(`正在扫描目录：${dirPath}`);
    const data = await apiJson('/api/tracks/scan-dir', {
      method: 'POST',
      body: JSON.stringify({ dirPath, recursive }),
    });
    await refreshTracks();
    for (const item of data.added || []) {
      state.selectedIds.add(item.id);
    }
    renderQueue();
    if (data.count > 0) {
      const extras = [];
      if (data.skippedDuplicates > 0) extras.push(`去重 ${data.skippedDuplicates} 个`);
      if (data.skippedEmpty > 0) extras.push(`跳过空文件 ${data.skippedEmpty} 个`);
      const note = extras.length ? `（${extras.join('，')}）` : '';
      toast(`已导入 ${data.count} 个音频文件${note}`, 'ok');
    } else if (data.skippedDuplicates > 0) {
      toast(`目录中 ${data.skippedDuplicates} 个文件已在队列中，已自动去重`);
    } else {
      toast('该目录未发现可识别的 SILK 或音频文件');
    }
  } catch (err) {
    toast(err.message, 'error');
  }
}

// ---------- Built-in Microphone Recorder (Pure WAV -> SILK Encode) ----------
function writeWavFromFloat32(samples, sampleRate) {
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);
  const writeStr = (off, s) => {
    for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + samples.length * 2, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, samples.length * 2, true);
  let offset = 44;
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    offset += 2;
  }
  return new Blob([buffer], { type: 'audio/wav' });
}

async function toggleMicRecording() {
  if (state.recorder.active) {
    await stopMicRecording();
    return;
  }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const ctx = new AudioContext();
    const source = ctx.createMediaStreamSource(stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 256;
    const processor = ctx.createScriptProcessor(4096, 1, 1);

    const chunks = [];
    processor.onaudioprocess = (ev) => {
      if (!state.recorder.active) return;
      chunks.push(new Float32Array(ev.inputBuffer.getChannelData(0)));
    };

    source.connect(analyser);
    analyser.connect(processor);
    processor.connect(ctx.destination);

    state.recorder = {
      active: true,
      ctx,
      stream,
      processor,
      chunks,
      startedAt: performance.now(),
      rafId: 0,
      analyser,
    };

    $('micStrip').classList.remove('hidden');
    $('txtRecordMic').textContent = '录音中...';
    drawMicMeter();
  } catch (err) {
    toast(`无法打开麦克风：${err.message}`, 'error');
  }
}

function drawMicMeter() {
  if (!state.recorder.active) return;
  const elapsed = performance.now() - state.recorder.startedAt;
  $('micTimer').textContent = formatMs(elapsed);

  const canvas = $('micCanvas');
  const g = canvas.getContext('2d');
  const { width, height } = canvas;
  const data = new Uint8Array(state.recorder.analyser.frequencyBinCount);
  state.recorder.analyser.getByteFrequencyData(data);

  g.clearRect(0, 0, width, height);
  const bars = 44;
  const gap = 3;
  const bw = (width - gap * (bars - 1)) / bars;
  for (let i = 0; i < bars; i++) {
    const v = data[Math.floor((i / bars) * data.length * 0.7)] / 255;
    const h = Math.max(4, v * (height - 6));
    g.fillStyle = v > 0.72 ? '#f43f5e' : '#f59e0b';
    g.fillRect(i * (bw + gap), (height - h) / 2, bw, h);
  }
  state.recorder.rafId = requestAnimationFrame(drawMicMeter);
}

async function stopMicRecording() {
  if (!state.recorder.active) return;
  state.recorder.active = false;
  cancelAnimationFrame(state.recorder.rafId);

  const { ctx, stream, processor, chunks } = state.recorder;
  const sampleRate = ctx.sampleRate;
  processor.disconnect();
  stream.getTracks().forEach((t) => t.stop());
  await ctx.close();

  $('micStrip').classList.add('hidden');
  $('txtRecordMic').textContent = '麦克风录音';

  const totalLen = chunks.reduce((s, c) => s + c.length, 0);
  if (totalLen === 0) return;
  const merged = new Float32Array(totalLen);
  let off = 0;
  for (const c of chunks) {
    merged.set(c, off);
    off += c.length;
  }

  const wavBlob = writeWavFromFloat32(merged, sampleRate);
  const stamp = new Date().toTimeString().slice(0, 8).replace(/:/g, '');
  const file = new File([wavBlob], `mic_recording_${stamp}.wav`, { type: 'audio/wav' });
  await handleUploadedFiles([{ file, relPath: file.name }]);
}

// ---------- Render Queue ----------
function renderMiniWaveHtml(peaks) {
  const bars = peaks && peaks.length ? peaks.slice(0, 32) : [
    0.22, 0.36, 0.55, 0.42, 0.74, 0.58, 0.34, 0.65,
    0.82, 0.46, 0.32, 0.68, 0.78, 0.52, 0.38, 0.64,
    0.48, 0.30, 0.72, 0.60, 0.44, 0.36, 0.56, 0.28,
  ];
  // Downsample to 28 clean bars
  const count = 28;
  const html = [];
  for (let i = 0; i < count; i++) {
    const idx = Math.min(bars.length - 1, Math.floor((i / count) * bars.length));
    const h = Math.max(14, Math.round(bars[idx] * 100));
    html.push(`<span class="mini-bar" style="height:${h}%"></span>`);
  }
  return `<div class="mini-wave ${peaks ? 'has-peaks' : ''}">${html.join('')}</div>`;
}

function getSortedTracks(list) {
  if (state.sort === 'default') return list;
  const copy = [...list];
  switch (state.sort) {
    case 'mtime-desc':
      return copy.sort((a, b) => (b.mtimeMs || 0) - (a.mtimeMs || 0));
    case 'mtime-asc':
      return copy.sort((a, b) => (a.mtimeMs || 0) - (b.mtimeMs || 0));
    case 'duration-desc':
      return copy.sort((a, b) => (b.durationMs || 0) - (a.durationMs || 0));
    case 'duration-asc':
      return copy.sort((a, b) => (a.durationMs || 0) - (b.durationMs || 0));
    case 'size-desc':
      return copy.sort((a, b) => (b.size || 0) - (a.size || 0));
    case 'name-asc':
      return copy.sort((a, b) => a.filename.localeCompare(b.filename, undefined, { numeric: true }));
    default:
      return copy;
  }
}

function getFilteredTracks() {
  const q = state.search.trim().toLowerCase();
  const filtered = state.tracks.filter((t) => {
    if (state.filter === 'pending' && !['pending', 'queued', 'processing'].includes(t.status)) return false;
    if (state.filter === 'done' && t.status !== 'done') return false;
    if (state.filter === 'error' && t.status !== 'error') return false;
    if (q) {
      const hay = `${t.filename} ${t.relativePath} ${t.sourceInfo?.label || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
  return getSortedTracks(filtered);
}

function renderQueue() {
  const all = state.tracks;
  $('cntAll').textContent = String(all.length);
  $('cntPending').textContent = String(all.filter((t) => ['pending', 'queued', 'processing'].includes(t.status)).length);
  $('cntDone').textContent = String(all.filter((t) => t.status === 'done').length);
  $('cntError').textContent = String(all.filter((t) => t.status === 'error').length);

  // Aggregate telemetry bar
  const statsBar = $('queueStatsBar');
  if (all.length > 0) {
    statsBar.classList.remove('hidden');
    const totalSize = all.reduce((s, t) => s + (t.size || 0), 0);
    const totalDur = all.reduce((s, t) => s + (t.durationMs || 0), 0);
    const durText = totalDur > 0 ? ` · 总时长 ${formatTotalDuration(totalDur)}` : '';
    const selText = state.selectedIds.size > 0 ? ` · 已选 ${state.selectedIds.size} 条` : '';
    $('txtQueueStats').textContent = `共 ${all.length} 条音频${durText} · ${formatBytes(totalSize)}${selText}`;
  } else {
    statsBar.classList.add('hidden');
  }

  const visible = getFilteredTracks();
  const listEl = $('trackList');

  // Update Select-All checkbox
  const allSelected = visible.length > 0 && visible.every((t) => state.selectedIds.has(t.id));
  $('chkSelectAll').checked = allSelected;

  if (visible.length === 0) {
    const hasTracks = state.tracks.length > 0;
    listEl.innerHTML = `
      <div class="empty-state">
        <div class="empty-grid-icon" aria-hidden="true">
          <svg viewBox="0 0 64 40" width="64" height="40" fill="none" stroke="currentColor" stroke-opacity="0.35" stroke-width="2" stroke-linecap="round">
            <line x1="6" y1="20" x2="6" y2="20" />
            <line x1="12" y1="14" x2="12" y2="26" />
            <line x1="18" y1="8" x2="18" y2="32" />
            <line x1="24" y1="12" x2="24" y2="28" />
            <line x1="30" y1="5" x2="30" y2="35" />
            <line x1="36" y1="10" x2="36" y2="30" />
            <line x1="42" y1="16" x2="42" y2="24" />
            <line x1="48" y1="11" x2="48" y2="29" />
            <line x1="54" y1="17" x2="54" y2="23" />
            <line x1="58" y1="20" x2="58" y2="20" />
          </svg>
        </div>
        <div class="empty-title">${hasTracks ? '当前筛选条件下无匹配音频' : '队列空闲 · 等待导入音频'}</div>
        <div class="empty-sub">${hasTracks ? '尝试切换上方状态标签或清空搜索关键词' : '支持拖拽任意数量文件或子目录，导入后可直接点击播放按钮即时试听原始 .silk / .amr 语音'}</div>
      </div>`;
    updateCtaButton();
    return;
  }

  const isMerge = state.mode === 'merge';
  const sliced = visible.slice(0, state.visibleLimit);
  const remaining = visible.length - sliced.length;

  listEl.innerHTML = sliced
    .map((t, idx) => {
      const isPlaying = state.playing.kind === 'track' && state.playing.id === t.id && !$('audioPlayer').paused;
      const isActiveTrack = state.playing.kind === 'track' && state.playing.id === t.id;
      const checked = state.selectedIds.has(t.id) ? 'checked' : '';
      const info = t.sourceInfo || {};
      const badgeClass = info.isSilk ? 'badge-silk' : 'badge-audio';

      const statusText = {
        pending: '待处理',
        queued: '排队中',
        processing: '转换中...',
        done: '已完成',
        error: '失败',
      }[t.status] || t.status;

      const sizeLine = t.outputBytes != null
        ? `${formatBytes(t.size)} → ${formatBytes(t.outputBytes)}`
        : formatBytes(t.size);
      const timeLine = t.elapsedMs != null ? ` · ${t.elapsedMs}ms` : '';
      const durLine = t.durationMs != null ? `${formatMs(t.durationMs)} · ` : '';

      const orderControls = isMerge
        ? `<div class="order-btns">
             <button class="order-btn" data-action="move-up" data-id="${t.id}" title="上移" ${idx === 0 ? 'disabled' : ''}>▲</button>
             <button class="order-btn" data-action="move-down" data-id="${t.id}" title="下移" ${idx === visible.length - 1 ? 'disabled' : ''}>▼</button>
           </div>`
        : '';

      const subDir = t.relativePath && t.relativePath !== t.filename
        ? `<span class="badge-sub mono" title="${escapeHtml(t.relativePath)}">${escapeHtml(t.relativePath)}</span>`
        : '';
      const mtimeTag = t.mtimeMs
        ? `<span class="badge-sub mono" title="文件修改时间">${formatMtime(t.mtimeMs)}</span>`
        : '';

      return `
      <div class="track-row ${isActiveTrack ? 'playing' : ''}" data-id="${t.id}">
        <div class="track-select-col">
          <input type="checkbox" class="track-check" data-id="${t.id}" ${checked} />
          ${orderControls}
        </div>
        <button class="play-mini" data-action="preview" data-id="${t.id}" title="即时试听音频">
          ${isPlaying
            ? '<svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor"><rect x="6" y="4" width="4.5" height="16"/><rect x="13.5" y="4" width="4.5" height="16"/></svg>'
            : '<svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor"><polygon points="6,4 20,12 6,20"/></svg>'
          }
        </button>
        <div class="track-info">
          <div class="track-name-line">
            <span class="track-filename" title="${escapeHtml(t.filename)}">${escapeHtml(t.filename)}</span>
          </div>
          <div class="track-meta-line">
            <span class="badge ${badgeClass}">${escapeHtml(info.label || 'AUDIO')}</span>
            ${t.usedFallback ? '<span class="badge badge-fallback">FFMPEG 回退</span>' : ''}
            ${t.outputFormat ? `<span class="badge badge-audio">→ ${escapeHtml(t.outputFormat.toUpperCase())}</span>` : ''}
            ${mtimeTag}
            ${subDir}
          </div>
        </div>
        <div data-action="preview" data-id="${t.id}" title="点击试听波形">
          ${renderMiniWaveHtml(t.peaks)}
        </div>
        <div class="track-telemetry">
          <span class="status-chip status-${t.status}">${statusText}</span>
          ${t.error
            ? `<span class="track-error-msg" title="${escapeHtml(t.error)}">${escapeHtml(t.error)}</span>`
            : `<span class="telemetry-numbers mono">${durLine}${sizeLine}${timeLine}</span>`
          }
        </div>
        <div class="track-actions">
          ${t.hasOutput
            ? `<a class="icon-btn icon-btn-sm" href="/api/tracks/${t.id}/download" download title="下载转换结果">⬇</a>`
            : ''
          }
          ${t.savedPath
            ? `<button class="icon-btn icon-btn-sm" data-action="reveal" data-path="${escapeHtml(t.savedPath)}" title="在资源管理器中打开">📂</button>`
            : ''
          }
          <button class="icon-btn icon-btn-sm" data-action="remove" data-id="${t.id}" title="移除">✕</button>
        </div>
      </div>`;
    })
    .join('') +
    (remaining > 0
      ? `<div class="load-more-row">
           <span class="mono">当前显示 ${sliced.length} / ${visible.length} 条（批量转换与全选仍作用于全部 ${visible.length} 条）</span>
           <div class="load-more-actions">
             <button class="btn btn-secondary btn-xs" data-action="load-more">再加载 100 条</button>
             <button class="btn btn-ghost btn-xs" data-action="load-all">显示全部 (${visible.length})</button>
           </div>
         </div>`
      : '');

  updateCtaButton();
}

// ---------- Audio Preview Transport ----------
const audio = $('audioPlayer');

function syncAutoPlayBtn() {
  const btn = $('btnAutoPlay');
  if (!btn) return;
  btn.textContent = state.autoPlayNext ? '连播：开' : '连播：关';
  btn.classList.toggle('btn-pill-active', state.autoPlayNext);
}

function syncAbToggleBtn() {
  const btn = $('btnAbToggle');
  if (!btn) return;
  const track = state.playing.kind === 'track'
    ? state.tracks.find((t) => t.id === state.playing.id)
    : null;
  const canCompare = Boolean(track && track.status === 'done' && track.hasOutput);
  btn.classList.toggle('hidden', !canCompare);
  if (canCompare) {
    const isOut = state.playing.source === 'output';
    btn.textContent = isOut ? '当前：转换后' : '当前：原声';
    btn.classList.toggle('btn-pill-active', isOut);
  }
}

async function playTrackPreview(trackId, sourceMode = 'source', startAtSec = 0) {
  const track = state.tracks.find((t) => t.id === trackId);
  if (!track) return;

  if (state.playing.kind === 'track' && state.playing.id === trackId && state.playing.source === sourceMode && startAtSec === 0) {
    if (audio.paused) {
      if (audio.ended) audio.currentTime = 0;
      await audio.play();
    } else {
      audio.pause();
    }
    syncTransportUI();
    renderQueue();
    return;
  }

  state.playing = {
    kind: 'track',
    id: track.id,
    source: sourceMode,
    title: sourceMode === 'output' && track.outputName ? track.outputName : track.filename,
    sub: sourceMode === 'output'
      ? `转换输出 (${(track.outputFormat || '').toUpperCase()}) · A/B 对比试听`
      : `${track.sourceInfo?.label || 'AUDIO'} · 原始语音试听`,
    peaks: track.peaks,
    speedIdx: state.playing.speedIdx || 0,
  };

  $('transportBar').classList.remove('hidden');
  $('transportTitle').textContent = state.playing.title;
  $('transportSub').textContent = state.playing.sub;
  audio.src = `/api/tracks/${track.id}/preview?source=${sourceMode}&t=${Date.now()}`;
  audio.playbackRate = PREVIEW_SPEEDS[state.playing.speedIdx];
  if (startAtSec > 0) {
    audio.addEventListener('loadedmetadata', () => {
      if (Number.isFinite(audio.duration)) {
        audio.currentTime = Math.min(startAtSec, Math.max(0, audio.duration - 0.05));
      }
    }, { once: true });
  }
  try {
    await audio.play();
  } catch (err) {
    toast(`试听失败：${err.message}`, 'error');
  }
  syncTransportUI();
  syncAbToggleBtn();
  drawScrubberWaveform();
  renderQueue();
}

async function playAdjacentTrack(delta) {
  const list = getFilteredTracks();
  if (list.length === 0) return;
  const curIdx = state.playing.kind === 'track'
    ? list.findIndex((t) => t.id === state.playing.id)
    : -1;
  const nextIdx = curIdx === -1 ? 0 : curIdx + delta;
  if (nextIdx < 0 || nextIdx >= list.length) {
    if (delta > 0 && state.autoPlayNext) {
      toast('已播放至列表末尾');
    }
    return;
  }
  const target = list[nextIdx];
  // Ensure the target row is visible if beyond current visibleLimit
  if (nextIdx >= state.visibleLimit) {
    state.visibleLimit = nextIdx + 20;
  }
  await playTrackPreview(target.id, 'source');
  const row = document.querySelector(`.track-row[data-id="${target.id}"]`);
  if (row) row.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

async function playMergedPreview() {
  if (!state.merged) return;
  if (state.playing.kind === 'merged' && state.playing.id === state.merged.id) {
    if (audio.paused) await audio.play();
    else audio.pause();
    syncTransportUI();
    return;
  }
  state.playing = {
    kind: 'merged',
    id: state.merged.id,
    title: state.merged.outputName,
    sub: `合并音频 · ${state.merged.trackCount} 条片段`,
    peaks: state.merged.peaks,
    speedIdx: state.playing.speedIdx || 0,
  };
  $('transportBar').classList.remove('hidden');
  $('transportTitle').textContent = state.playing.title;
  $('transportSub').textContent = state.playing.sub;
  audio.src = `/api/merged/${state.merged.id}/preview?t=${Date.now()}`;
  audio.playbackRate = PREVIEW_SPEEDS[state.playing.speedIdx];
  await audio.play();
  syncTransportUI();
  drawScrubberWaveform();
}

function syncTransportUI() {
  const paused = audio.paused;
  $('iconPlay').classList.toggle('hidden', !paused);
  $('iconPause').classList.toggle('hidden', paused);
}

function drawScrubberWaveform() {
  const canvas = $('waveScrubber');
  if (!canvas) return;
  const g = canvas.getContext('2d');
  const dpr = window.devicePixelRatio || 1;
  const rect = canvas.getBoundingClientRect();
  const width = Math.max(200, Math.round(rect.width * dpr));
  const height = Math.max(36, Math.round(rect.height * dpr));
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }

  g.clearRect(0, 0, width, height);
  const style = getComputedStyle(document.documentElement);
  const accent = style.getPropertyValue('--accent').trim() || '#f59e0b';
  const muted = style.getPropertyValue('--text-muted').trim() || '#667085';

  const peaks = state.playing.peaks && state.playing.peaks.length
    ? state.playing.peaks
    : Array.from({ length: 64 }, (_, i) => 0.25 + 0.55 * Math.abs(Math.sin(i * 0.42)));

  const progress = audio.duration > 0 ? audio.currentTime / audio.duration : 0;
  const bars = peaks.length;
  const gap = 2 * dpr;
  const bw = Math.max(2 * dpr, (width - gap * (bars - 1)) / bars);

  for (let i = 0; i < bars; i++) {
    const x = i * (bw + gap);
    const barH = Math.max(4 * dpr, peaks[i] * (height - 8 * dpr));
    const y = (height - barH) / 2;
    g.fillStyle = i / bars <= progress ? accent : muted;
    g.globalAlpha = i / bars <= progress ? 0.96 : 0.35;
    g.fillRect(x, y, bw, barH);
  }
  g.globalAlpha = 1;
}

function initTransport() {
  audio.volume = Number($('rangeVolume').value);

  $('btnTransportPlay').addEventListener('click', () => {
    if (!audio.src) return;
    if (audio.paused) {
      if (audio.ended) audio.currentTime = 0;
      audio.play();
    } else {
      audio.pause();
    }
    syncTransportUI();
    renderQueue();
  });

  audio.addEventListener('timeupdate', () => {
    $('txtCurTime').textContent = formatMs(audio.currentTime * 1000);
    if (Number.isFinite(audio.duration)) {
      $('txtTotTime').textContent = formatMs(audio.duration * 1000);
    }
    drawScrubberWaveform();
  });

  audio.addEventListener('loadedmetadata', () => {
    $('txtTotTime').textContent = formatMs(audio.duration * 1000);
    drawScrubberWaveform();
  });

  audio.addEventListener('ended', () => {
    syncTransportUI();
    renderQueue();
    if (state.autoPlayNext && state.playing.kind === 'track') {
      playAdjacentTrack(1);
    }
  });

  $('btnPrevTrack').addEventListener('click', () => playAdjacentTrack(-1));
  $('btnNextTrack').addEventListener('click', () => playAdjacentTrack(1));

  $('btnAutoPlay').addEventListener('click', () => {
    state.autoPlayNext = !state.autoPlayNext;
    syncAutoPlayBtn();
    savePrefs();
  });

  $('btnAbToggle').addEventListener('click', async () => {
    if (state.playing.kind !== 'track' || !state.playing.id) return;
    const nextSource = state.playing.source === 'output' ? 'source' : 'output';
    const curSec = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
    await playTrackPreview(state.playing.id, nextSource, curSec);
  });

  $('waveScrubber').addEventListener('click', (e) => {
    if (!Number.isFinite(audio.duration) || audio.duration <= 0) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    audio.currentTime = ratio * audio.duration;
    drawScrubberWaveform();
  });

  $('btnPreviewSpeed').addEventListener('click', () => {
    state.playing.speedIdx = (state.playing.speedIdx + 1) % PREVIEW_SPEEDS.length;
    const rate = PREVIEW_SPEEDS[state.playing.speedIdx];
    audio.playbackRate = rate;
    $('btnPreviewSpeed').textContent = `${rate}x`;
  });

  $('rangeVolume').addEventListener('input', (e) => {
    audio.volume = Number(e.target.value);
  });

  $('btnCloseTransport').addEventListener('click', () => {
    audio.pause();
    $('transportBar').classList.add('hidden');
    state.playing.id = null;
    renderQueue();
  });
}

// ---------- Batch Convert / Merge / ZIP Actions ----------
function collectCommonParams() {
  return {
    format: state.format,
    sampleRate: Number($('selSampleRate').value) || 24000,
    outputSampleRate: Number($('selSampleRate').value) || 24000,
    bitrate: $('selBitrate').value || '192k',
    channels: Number($('selChannels').value) || 1,
    concurrency: Number($('rangeConcurrency').value) || 4,
    tencent: state.encodePreset.tencent,
    ext: state.encodePreset.ext,
    normalize: $('optNormalize').checked,
    denoise: $('optDenoise').checked,
    trimSilence: $('optTrimSilence').checked,
    speed: state.exportSpeed,
    saveToDisk: $('optSaveToDisk').checked,
    outputDir: $('inputOutputDir').value.trim(),
    nameTemplate: $('selNameTemplate').value || 'name',
    sameAsSource: $('optSameAsSource').checked,
    preserveTree: $('optPreserveTree').checked,
  };
}

async function runPrimaryAction(overrideTrackIds = null) {
  const targetIds = Array.isArray(overrideTrackIds) ? overrideTrackIds : getActionTargetIds();
  if (targetIds.length === 0 || state.busy) return;

  state.busy = true;
  updateCtaButton();

  try {
    const params = collectCommonParams();
    if (state.mode === 'merge') {
      const merged = await apiJson('/api/merge', {
        method: 'POST',
        body: JSON.stringify({
          ...params,
          trackIds: targetIds,
          gapMs: Number($('mergeGapRange').value) || 0,
          outputName: $('mergeOutputName').value.trim() || `merged_${targetIds.length}`,
        }),
      });
      state.merged = merged;
      $('mergeBanner').classList.remove('hidden');
      $('mergeOutName').textContent = merged.outputName;
      $('mergeOutStats').textContent = `已合并 ${merged.trackCount} 条语音 · 总时长 ${formatMs(merged.durationMs)} · ${formatBytes(merged.outputBytes)} · 耗时 ${merged.elapsedMs}ms`;
      $('btnOpenMergedDir').classList.toggle('hidden', !merged.savedPath);
      toast(`合并成功：${merged.outputName}`, 'ok');
    } else {
      const summary = await apiJson('/api/convert', {
        method: 'POST',
        body: JSON.stringify({
          ...params,
          mode: state.mode,
          trackIds: targetIds,
        }),
      });
      if (summary.cancelled) {
        toast(`已停止批量任务：已完成 ${summary.okCount} 个文件`);
      } else if (summary.failCount === 0) {
        toast(`全部转换完成：${summary.okCount} 个文件，耗时 ${(summary.elapsedMs / 1000).toFixed(2)}s`, 'ok');
      } else {
        toast(`转换完成：成功 ${summary.okCount}，失败 ${summary.failCount}`, 'error');
      }
    }
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    state.busy = false;
    updateCtaButton();
  }
}

async function downloadAllZip() {
  try {
    const selectedDone = state.tracks
      .filter((t) => state.selectedIds.has(t.id) && t.status === 'done' && t.hasOutput)
      .map((t) => t.id);
    const res = await fetch('/api/download-zip', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        trackIds: selectedDone.length > 0 ? selectedDone : undefined,
        preserveTree: $('optPreserveTree').checked,
      }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || '打包 ZIP 失败');
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `silkwave_export_${Date.now()}.zip`;
    a.click();
    URL.revokeObjectURL(url);
    toast('已开始下载 ZIP 压缩包', 'ok');
  } catch (err) {
    toast(err.message, 'error');
  }
}

// ---------- Bindings ----------
function bindEvents() {
  // Mode buttons
  document.querySelectorAll('.mode-btn').forEach((btn) => {
    btn.addEventListener('click', () => setMode(btn.dataset.mode));
  });

  // Decode formats
  document.querySelectorAll('#decodeFormatGrid .fmt-pill').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.format = btn.dataset.format;
      document.querySelectorAll('#decodeFormatGrid .fmt-pill').forEach((b) =>
        b.classList.toggle('active', b === btn)
      );
      const isNative = state.format === 'wav' || state.format === 'pcm';
      $('tagDecodeNote').textContent = isNative ? 'NATIVE ZERO-DEP' : 'FFMPEG PIPE';
      savePrefs();
      updateCtaButton();
    });
  });

  // Encode presets
  document.querySelectorAll('#encodePresetList .preset-item').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.encodePreset = {
        id: btn.dataset.preset,
        ext: btn.dataset.ext,
        tencent: btn.dataset.tencent === 'true',
      };
      document.querySelectorAll('#encodePresetList .preset-item').forEach((b) =>
        b.classList.toggle('active', b === btn)
      );
      savePrefs();
      updateCtaButton();
    });
  });

  // Export speed
  document.querySelectorAll('#exportSpeedPills .speed-pill').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.exportSpeed = Number(btn.dataset.speed) || 1;
      document.querySelectorAll('#exportSpeedPills .speed-pill').forEach((b) =>
        b.classList.toggle('active', b === btn)
      );
      savePrefs();
    });
  });

  // Persistable parameter inputs
  ['selSampleRate', 'selBitrate', 'selChannels', 'optNormalize', 'optDenoise', 'optTrimSilence', 'selNameTemplate', 'optSameAsSource', 'optPreserveTree', 'inputOutputDir'].forEach((id) => {
    $(id).addEventListener('change', savePrefs);
  });

  // Sliders
  $('rangeConcurrency').addEventListener('input', (e) => {
    $('txtConcurrency').textContent = `${e.target.value} 线程`;
    savePrefs();
  });
  $('mergeGapRange').addEventListener('input', (e) => {
    $('mergeGapVal').textContent = `${e.target.value} ms`;
  });

  // Disk save toggle
  $('optSaveToDisk').addEventListener('change', (e) => {
    $('diskOutputOptions').classList.toggle('hidden', !e.target.checked);
    savePrefs();
  });

  // Sort selector
  $('selSort').addEventListener('change', (e) => {
    state.sort = e.target.value;
    state.visibleLimit = 100;
    savePrefs();
    renderQueue();
  });

  // Output folder picker
  $('btnPickOutputDir').addEventListener('click', async () => {
    const res = await apiJson('/api/dialog/folder', {
      method: 'POST',
      body: JSON.stringify({ title: '选择转换结果保存目录' }),
    });
    if (res.path) {
      $('inputOutputDir').value = res.path;
      savePrefs();
    }
  });

  $('btnOpenOutputDir').addEventListener('click', async () => {
    const dir = $('inputOutputDir').value.trim();
    try {
      await apiJson('/api/open-folder', {
        method: 'POST',
        body: JSON.stringify({ path: dir }),
      });
    } catch (err) {
      toast('目录尚未创建，请先执行一次转换或选择有效目录', 'error');
    }
  });

  // Filter tabs & search
  document.querySelectorAll('.tab-chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.filter = btn.dataset.filter;
      state.visibleLimit = 100;
      document.querySelectorAll('.tab-chip').forEach((b) => b.classList.toggle('active', b === btn));
      renderQueue();
    });
  });
  $('searchInput').addEventListener('input', (e) => {
    state.search = e.target.value;
    state.visibleLimit = 100;
    renderQueue();
  });

  // Select all
  $('chkSelectAll').addEventListener('change', (e) => {
    const visible = getFilteredTracks();
    for (const t of visible) {
      if (e.target.checked) state.selectedIds.add(t.id);
      else state.selectedIds.delete(t.id);
    }
    renderQueue();
  });

  // Clear queue
  $('btnClearDone').addEventListener('click', async () => {
    await apiJson('/api/tracks/clear', { method: 'POST', body: JSON.stringify({ scope: 'done' }) });
    await refreshTracks();
  });
  $('btnClearAll').addEventListener('click', async () => {
    await apiJson('/api/tracks/clear', { method: 'POST', body: JSON.stringify({ scope: 'all' }) });
    state.selectedIds.clear();
    $('batchMeter').classList.add('hidden');
    await refreshTracks();
  });

  // Track list delegated clicks
  $('trackList').addEventListener('click', async (e) => {
    const chk = e.target.closest('.track-check');
    if (chk) {
      const id = chk.dataset.id;
      if (chk.checked) state.selectedIds.add(id);
      else state.selectedIds.delete(id);
      updateCtaButton();
      return;
    }

    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    const action = btn.dataset.action;
    const id = btn.dataset.id;

    if (action === 'preview') {
      await playTrackPreview(id);
    } else if (action === 'load-more') {
      state.visibleLimit += 100;
      renderQueue();
    } else if (action === 'load-all') {
      state.visibleLimit = state.tracks.length + 100;
      renderQueue();
    } else if (action === 'remove') {
      await fetch(`/api/tracks/${id}`, { method: 'DELETE' });
      state.tracks = state.tracks.filter((t) => t.id !== id);
      state.selectedIds.delete(id);
      renderQueue();
    } else if (action === 'reveal') {
      const full = btn.dataset.path;
      const dir = full.replace(/[\\/][^\\/]+$/, '');
      await apiJson('/api/open-folder', { method: 'POST', body: JSON.stringify({ path: dir }) });
    } else if (action === 'move-up' || action === 'move-down') {
      const idx = state.tracks.findIndex((t) => t.id === id);
      const swapIdx = action === 'move-up' ? idx - 1 : idx + 1;
      if (idx !== -1 && swapIdx >= 0 && swapIdx < state.tracks.length) {
        [state.tracks[idx], state.tracks[swapIdx]] = [state.tracks[swapIdx], state.tracks[idx]];
        renderQueue();
      }
    }
  });

  // Mic Recorder
  $('btnRecordMic').addEventListener('click', toggleMicRecording);
  $('btnStopMic').addEventListener('click', stopMicRecording);

  // Merge banner buttons
  $('btnPlayMerged').addEventListener('click', playMergedPreview);
  $('btnDownloadMerged').addEventListener('click', () => {
    if (!state.merged) return;
    window.location.href = `/api/merged/${state.merged.id}/download`;
  });
  $('btnOpenMergedDir').addEventListener('click', async () => {
    if (!state.merged?.savedPath) return;
    const dir = state.merged.savedPath.replace(/[\\/][^\\/]+$/, '');
    await apiJson('/api/open-folder', { method: 'POST', body: JSON.stringify({ path: dir }) });
  });

  // Primary, Cancel, Retry & ZIP buttons
  $('btnRunAction').addEventListener('click', () => runPrimaryAction());
  $('btnCancelJob').addEventListener('click', async () => {
    try {
      await apiJson('/api/convert/cancel', { method: 'POST', body: '{}' });
      toast('正在停止剩余转换任务...');
    } catch (err) {
      toast(err.message, 'error');
    }
  });
  $('btnRetryFailed').addEventListener('click', () => {
    const failedIds = state.tracks.filter((t) => t.status === 'error').map((t) => t.id);
    if (failedIds.length > 0) runPrimaryAction(failedIds);
  });
  $('btnDownloadZip').addEventListener('click', downloadAllZip);

  // FFmpeg Modal
  $('btnFfmpegStatus').addEventListener('click', () => {
    $('modalFfmpeg').classList.remove('hidden');
  });
  $('btnSaveFfmpeg').addEventListener('click', async () => {
    const customPath = $('inputFfmpegPath').value.trim();
    const res = await apiJson('/api/ffmpeg', {
      method: 'POST',
      body: JSON.stringify({ path: customPath }),
    });
    await refreshStatus();
    $('modalFfmpeg').classList.add('hidden');
    toast(res.ok ? `FFmpeg 检测成功：${res.ffmpeg.version}` : '未检测到有效的 FFmpeg 可执行文件', res.ok ? 'ok' : 'error');
  });

  // Modal close buttons
  document.querySelectorAll('[data-close-modal]').forEach((btn) => {
    btn.addEventListener('click', () => {
      $(btn.dataset.closeModal).classList.add('hidden');
    });
  });

  // Keyboard shortcuts
  document.addEventListener('keydown', (e) => {
    if (e.target.matches('input, select, textarea')) return;
    if (e.code === 'Space' && audio.src && !$('transportBar').classList.contains('hidden')) {
      e.preventDefault();
      $('btnTransportPlay').click();
    } else if (e.key === 'ArrowUp' && state.playing.kind === 'track') {
      e.preventDefault();
      playAdjacentTrack(-1);
    } else if (e.key === 'ArrowDown' && state.playing.kind === 'track') {
      e.preventDefault();
      playAdjacentTrack(1);
    } else if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      runPrimaryAction();
    }
  });
}

// ---------- Boot ----------
async function boot() {
  initTheme();
  loadPrefs();
  initDropDeck();
  initTransport();
  bindEvents();
  setMode('decode');
  await Promise.all([refreshStatus(), refreshTracks()]);
  connectSSE();
}

boot().catch((err) => {
  console.error(err);
  toast(`初始化失败: ${err.message}`, 'error');
});
