// SilkWave Android v1.1.0 — 100% Offline Mobile Controller + Native Android Bridge

import {
  decodeTrackOffline,
  decodePreviewWavOffline,
  encodeTrackOffline,
  mergeTracksOffline,
  hasNativeBridge,
} from './engine.mjs';
import {
  inspectAudioHeader,
  formatOutputFilename,
  createZipUint8,
  uint8ToBase64,
  base64ToUint8,
} from './dsp.mjs';

const PREFS_KEY = 'silkwave_android_prefs_v1';
const PREVIEW_SPEEDS = [1, 1.25, 1.5, 2];

const state = {
  tab: 'decode', // 'decode' | 'encode' | 'merge' | 'params'
  workMode: 'decode', // 'decode' | 'encode' | 'merge'
  format: 'mp3',
  encodePreset: { id: 'tencent_silk', ext: 'silk', tencent: true },
  exportSpeed: 1,
  sort: 'default',
  search: '',
  visibleLimit: 60,
  autoPlayNext: false,
  busy: false,
  cancelRequested: false,
  lastScanPreset: 'wechat',
  tracks: [], // { id, nativeId, filename, relativePath, bytes, size, mtimeMs, sourceInfo, status, ... }
  selectedIds: new Set(),
  merged: null,
  playing: {
    kind: null, // 'track' | 'merged'
    id: null,
    source: 'source',
    peaks: null,
    speedIdx: 0,
  },
  recorder: {
    active: false,
    ctx: null,
    stream: null,
    processor: null,
    analyser: null,
    chunks: [],
    startedAt: 0,
    rafId: 0,
  },
};

const $ = (id) => document.getElementById(id);
const audio = $('audioPlayer');

function bridge() {
  return window.SilkWaveAndroid || null;
}

function genId() {
  return Math.random().toString(16).slice(2, 10) + Date.now().toString(16).slice(-4);
}

function formatBytes(b) {
  if (b == null) return '-';
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / (1024 * 1024)).toFixed(2)} MB`;
}

function formatMs(ms) {
  if (ms == null || Number.isNaN(ms)) return '--:--';
  const sec = Math.max(0, ms / 1000);
  const m = Math.floor(sec / 60);
  const s = (sec % 60).toFixed(1).padStart(4, '0');
  return `${String(m).padStart(2, '0')}:${s}`;
}

function formatMtime(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function escapeHtml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function toast(msg, kind = 'info') {
  const host = $('toastHost');
  const el = document.createElement('div');
  el.className = `toast ${kind === 'ok' ? 'ok' : kind === 'err' ? 'err' : ''}`;
  el.textContent = msg;
  host.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transition = 'opacity 180ms';
    setTimeout(() => el.remove(), 200);
  }, 3000);
}

// ---------- Theme & Native System Bars ----------
function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
  localStorage.setItem('silkwave_theme', theme);
  $('iconSun').classList.toggle('hidden', theme === 'light');
  $('iconMoon').classList.toggle('hidden', theme === 'dark');
  try {
    bridge()?.setSystemBars?.(theme === 'dark');
  } catch {
    // ignore outside Android
  }
  drawScrubber();
}

function initTheme() {
  applyTheme(localStorage.getItem('silkwave_theme') || 'dark');
  $('btnTheme').addEventListener('click', () => {
    const cur = document.documentElement.getAttribute('data-theme');
    applyTheme(cur === 'dark' ? 'light' : 'dark');
  });
}

// ---------- Preferences ----------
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
      nameTemplate: $('selNameTemplate').value,
      normalize: $('optNormalize').checked,
      denoise: $('optDenoise').checked,
      trimSilence: $('optTrimSilence').checked,
      autoSave: $('optAutoSave').checked,
      gapMs: $('mergeGapRange').value,
    }));
  } catch {
    // ignore
  }
  updateQuickSummary();
}

function loadPrefs() {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (!raw) return;
    const p = JSON.parse(raw);
    if (p.format) {
      state.format = p.format;
      document.querySelectorAll('#decodeFormatGrid .fmt-btn').forEach((b) =>
        b.classList.toggle('active', b.dataset.format === p.format)
      );
    }
    if (p.encodePreset?.id) {
      const btn = document.querySelector(`#encodePresetList .preset-btn[data-preset="${p.encodePreset.id}"]`);
      if (btn) {
        state.encodePreset = p.encodePreset;
        document.querySelectorAll('#encodePresetList .preset-btn').forEach((b) =>
          b.classList.toggle('active', b === btn)
        );
      }
    }
    if (p.exportSpeed) {
      state.exportSpeed = Number(p.exportSpeed) || 1;
      document.querySelectorAll('#exportSpeedPills .sp-btn').forEach((b) =>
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
    if (p.nameTemplate) $('selNameTemplate').value = p.nameTemplate;
    if (typeof p.normalize === 'boolean') $('optNormalize').checked = p.normalize;
    if (typeof p.denoise === 'boolean') $('optDenoise').checked = p.denoise;
    if (typeof p.trimSilence === 'boolean') $('optTrimSilence').checked = p.trimSilence;
    if (typeof p.autoSave === 'boolean') $('optAutoSave').checked = p.autoSave;
    if (p.gapMs) {
      $('mergeGapRange').value = p.gapMs;
      $('mergeGapVal').textContent = `${p.gapMs} ms`;
    }
  } catch {
    // ignore
  }
}

function updateQuickSummary() {
  const sr = $('selSampleRate').value;
  const br = $('selBitrate').value;
  const dsp = [];
  if ($('optNormalize').checked) dsp.push('响度均衡');
  if ($('optDenoise').checked) dsp.push('降噪');
  if ($('optTrimSilence').checked) dsp.push('切静音');
  if (state.exportSpeed !== 1) dsp.push(`${state.exportSpeed}x`);
  const dspStr = dsp.length ? ` · ${dsp.join('+')}` : '';

  if (state.workMode === 'encode') {
    $('txtQuickParams').textContent = `${state.encodePreset.tencent ? '微信/QQ' : '标准'} .${state.encodePreset.ext} · ${sr}Hz${dspStr}`;
  } else if (state.workMode === 'merge') {
    $('txtQuickParams').textContent = `${state.format.toUpperCase()} · 间隔 ${$('mergeGapRange').value}ms · ${br}${dspStr}`;
  } else {
    $('txtQuickParams').textContent = `${state.format.toUpperCase()} · ${br} · ${sr}Hz${dspStr}`;
  }
}

// ---------- Navigation Tabs ----------
function setTab(tab) {
  state.tab = tab;
  if (tab !== 'params') state.workMode = tab;

  document.querySelectorAll('.nav-item').forEach((btn) => {
    const active = btn.dataset.tab === tab;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  });

  const isParams = tab === 'params';
  $('viewWorkspace').classList.toggle('hidden', isParams);
  $('viewParams').classList.toggle('hidden', !isParams);

  const isEncode = state.workMode === 'encode';
  const isMerge = state.workMode === 'merge';
  $('btnRecordMic').classList.toggle('hidden', !isEncode);
  $('mergeCard').classList.toggle('hidden', !isMerge || !state.merged);

  if (state.workMode === 'decode') {
    $('heroTitle').textContent = '解码微信 / QQ 语音';
    $('heroSub').textContent = '自动识别 .silk / .slk / .amr / .aud 与真 AMR，纯离线极速转码';
  } else if (isEncode) {
    $('heroTitle').textContent = '音频 / 录音编码为微信 SILK';
    $('heroSub').textContent = '支持 MP3 / WAV / M4A / OGG 或直接麦克风录音，生成兼容微信/QQ 的 SILK v3';
  } else {
    $('heroTitle').textContent = '多条语音按顺序合并';
    $('heroSub').textContent = '可按时间排序或点击 ▲/▼ 调整顺序，一键拼接为完整音频';
  }

  updateQuickSummary();
  renderQueue();
}

// ---------- File Import, Lazy Native Loader & Directory Scan ----------
function addBinaryTrack(filename, bytes, mtimeMs = Date.now()) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const info = inspectAudioHeader(u8, filename);
  if (info.kind === 'empty') {
    return null;
  }
  const id = genId();
  const track = {
    id,
    nativeId: null,
    filename,
    relativePath: filename,
    bytes: u8,
    size: u8.length,
    mtimeMs,
    sourceInfo: info,
    status: 'pending',
    outputData: null,
    outputName: null,
    outputFormat: null,
    outputMime: null,
    outputBytes: null,
    savedLocation: null,
    previewUrl: null,
    outputUrl: null,
    peaks: null,
    durationMs: info.durationMs,
    elapsedMs: null,
    error: null,
  };
  state.tracks.push(track);
  state.selectedIds.add(id);
  return track;
}

function addLazyNativeTrack(meta) {
  const id = meta.id || genId();
  if (state.tracks.some((t) => t.id === id)) return null;
  const info = meta.sourceInfo || { kind: 'unknown', isSilk: false, label: 'AUDIO', size: meta.size || 0, durationMs: null };
  const track = {
    id,
    nativeId: id,
    filename: meta.filename || 'voice.amr',
    relativePath: meta.relativePath || meta.filename || 'voice.amr',
    bytes: null, // Loaded on-demand via SilkWaveAndroid.readNativeTrackBase64() to prevent OOM!
    size: meta.size || info.size || 0,
    mtimeMs: meta.mtimeMs || Date.now(),
    sourceInfo: info,
    status: 'pending',
    outputData: null,
    outputName: null,
    outputFormat: null,
    outputMime: null,
    outputBytes: null,
    savedLocation: null,
    previewUrl: null,
    outputUrl: null,
    peaks: null,
    durationMs: info.durationMs ?? null,
    elapsedMs: null,
    error: null,
  };
  state.tracks.push(track);
  state.selectedIds.add(id);
  return track;
}

function ensureTrackBytes(track) {
  if (track.bytes && track.bytes.length > 0) return track.bytes;
  if (track.nativeId && bridge()?.readNativeTrackBase64) {
    const res = JSON.parse(bridge().readNativeTrackBase64(track.nativeId));
    if (!res.ok) throw new Error(res.error || '无法读取原文件字节');
    return base64ToUint8(res.base64);
  }
  throw new Error('原文件数据不可用');
}

function refreshGrantStatus() {
  const br = bridge();
  if (!br || typeof br.getFolderGrantStatus !== 'function') return;
  try {
    const st = JSON.parse(br.getFolderGrantStatus());
    $('ledGrantWeChat')?.classList.toggle('granted', Boolean(st.wechat));
    $('ledGrantQQ')?.classList.toggle('granted', Boolean(st.qq));
    $('ledGrantCustom')?.classList.toggle('granted', Boolean(st.custom));
    if ($('txtWeChatGrant')) $('txtWeChatGrant').textContent = st.wechat ? '已授权（点击扫微信可一键秒扫）' : '未授权（点击扫微信自动定位）';
    if ($('txtQqGrant')) $('txtQqGrant').textContent = st.qq ? '已授权（点击扫 QQ 可一键秒扫）' : '未授权（点击扫 QQ 自动定位）';
  } catch {
    // ignore
  }
}

function triggerNativeScan(preset, forceRepick = false) {
  state.lastScanPreset = preset;
  const br = bridge();
  if (!br || typeof br.startDirectoryScan !== 'function') {
    toast('目录一键直扫需在 SilkWave 安卓 App 中运行（网页预览请点选择文件）');
    $('fileInput').click();
    return;
  }
  br.startDirectoryScan(preset, Boolean(forceRepick));
}

window.__onScanStarted = function onScanStarted(info) {
  $('progressCard').classList.remove('hidden');
  $('progressLabel').textContent = info?.message || '正在高速扫描语音目录...';
  $('progressText').textContent = '扫描中';
  $('progressFill').style.width = '35%';
};

window.__onScanComplete = function onScanComplete(result) {
  $('progressFill').style.width = '100%';
  setTimeout(() => {
    if (!state.busy) $('progressCard').classList.add('hidden');
  }, 600);
  refreshGrantStatus();

  if (!result || !result.ok) {
    toast(result?.error || '目录扫描失败', 'err');
    return;
  }

  let added = 0;
  for (const item of result.tracks || []) {
    if (addLazyNativeTrack(item)) added++;
  }
  if (state.tab === 'params') setTab(state.workMode);
  renderQueue();

  const extras = [];
  if (result.skippedDuplicates > 0) extras.push(`去重 ${result.skippedDuplicates}`);
  if (result.skippedEmpty > 0) extras.push(`跳过空文件 ${result.skippedEmpty}`);
  const note = extras.length ? `（${extras.join('，')}）` : '';

  if (added > 0) {
    toast(`扫描完成：发现 ${added} 条语音${note}`, 'ok');
  } else if (result.skippedDuplicates > 0) {
    toast(`目录中 ${result.skippedDuplicates} 条语音已在队列中`);
  } else {
    toast('所选目录未发现 SILK 或音频文件');
  }
};

window.__onScanCancelled = function onScanCancelled(info) {
  const preset = info?.preset || state.lastScanPreset;
  if (preset === 'wechat' || preset === 'qq') {
    state.lastScanPreset = preset;
    $('modalScanHelp').classList.remove('hidden');
  }
};

async function handleSelectedFiles(fileList) {
  let added = 0;
  let skippedEmpty = 0;
  for (const file of [...fileList]) {
    const buf = new Uint8Array(await file.arrayBuffer());
    const t = addBinaryTrack(file.name, buf, file.lastModified || Date.now());
    if (t) added++;
    else skippedEmpty++;
  }
  if (added > 0) {
    renderQueue();
    toast(`已导入 ${added} 条音频${skippedEmpty ? `（跳过 ${skippedEmpty} 个空文件）` : ''}`, 'ok');
  } else if (skippedEmpty > 0) {
    toast('所选文件均为 0 字节空文件', 'err');
  }
}

// Called by Android Kotlin MainActivity when files are shared or opened with SilkWave
window.__onNativeFilesReceived = function onNativeFilesReceived(items) {
  if (!Array.isArray(items) || items.length === 0) return;
  let added = 0;
  for (const item of items) {
    try {
      const bytes = base64ToUint8(item.base64);
      const t = addBinaryTrack(item.name || 'shared_voice.amr', bytes, item.lastModified || Date.now());
      if (t) added++;
    } catch {
      // ignore invalid item
    }
  }
  if (added > 0) {
    if (state.tab === 'params') setTab(state.workMode);
    renderQueue();
    toast(`已接收 ${added} 个分享文件`, 'ok');
  }
};

// Called by Android Back Button
window.__handleBackPress = function handleBackPress() {
  if (!$('modalScanHelp').classList.contains('hidden')) {
    $('modalScanHelp').classList.add('hidden');
    return true;
  }
  if (state.tab === 'params') {
    setTab(state.workMode);
    return true;
  }
  if (!$('playerDrawer').classList.contains('hidden')) {
    closePlayer();
    return true;
  }
  return false;
};

// ---------- Save & Share (Native Android MediaStore/FileProvider OR Browser Download fallback) ----------
function saveFileOutput(bytes, filename, mime) {
  const br = bridge();
  if (br && typeof br.saveAudioFile === 'function') {
    const res = JSON.parse(br.saveAudioFile(uint8ToBase64(bytes), filename, mime));
    if (!res.ok) throw new Error(res.error || '保存到手机失败');
    return res.location || 'Music/SilkWave';
  }
  // Browser preview fallback
  const blob = new Blob([bytes], { type: mime || 'application/octet-stream' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 3000);
  return '浏览器下载目录';
}

function shareFileOutput(bytes, filename, mime) {
  const br = bridge();
  if (br && typeof br.shareAudioFile === 'function') {
    const res = JSON.parse(br.shareAudioFile(uint8ToBase64(bytes), filename, mime));
    if (!res.ok) throw new Error(res.error || '分享失败');
    return;
  }
  if (navigator.share) {
    const file = new File([bytes], filename, { type: mime });
    navigator.share({ files: [file], title: filename }).catch(() => {});
  } else {
    saveFileOutput(bytes, filename, mime);
    toast('已触发下载保存');
  }
}

// ---------- Sorting & Queue Rendering ----------
function getSortedTracks(list) {
  if (state.sort === 'default') return list;
  const copy = [...list];
  switch (state.sort) {
    case 'mtime-desc': return copy.sort((a, b) => (b.mtimeMs || 0) - (a.mtimeMs || 0));
    case 'mtime-asc': return copy.sort((a, b) => (a.mtimeMs || 0) - (b.mtimeMs || 0));
    case 'duration-desc': return copy.sort((a, b) => (b.durationMs || 0) - (a.durationMs || 0));
    case 'name-asc': return copy.sort((a, b) => a.filename.localeCompare(b.filename, undefined, { numeric: true }));
    default: return copy;
  }
}

function getFilteredSortedTracks() {
  const q = state.search.trim().toLowerCase();
  const filtered = q
    ? state.tracks.filter((t) => `${t.filename} ${t.relativePath || ''} ${t.sourceInfo?.label || ''}`.toLowerCase().includes(q))
    : state.tracks;
  return getSortedTracks(filtered);
}

function getActionTargets() {
  const ordered = getFilteredSortedTracks();
  if (state.selectedIds.size > 0) return ordered.filter((t) => state.selectedIds.has(t.id));
  return ordered;
}

function miniWaveHtml(peaks) {
  const bars = peaks && peaks.length ? peaks : [0.24, 0.42, 0.65, 0.5, 0.78, 0.56, 0.34, 0.7, 0.85, 0.48, 0.35, 0.68, 0.58, 0.4, 0.72, 0.52, 0.36, 0.6, 0.44, 0.3];
  const count = 24;
  let out = '';
  for (let i = 0; i < count; i++) {
    const idx = Math.min(bars.length - 1, Math.floor((i / count) * bars.length));
    const h = Math.max(16, Math.round(bars[idx] * 100));
    out += `<span class="tc-bar" style="height:${h}%"></span>`;
  }
  return `<div class="tc-wave ${peaks ? 'live' : ''}">${out}</div>`;
}

function updateActionDock() {
  const showDock = state.tab !== 'params' && state.tracks.length > 0;
  $('actionDock').classList.toggle('hidden', !showDock);
  if (!showDock) return;

  const targets = getActionTargets();
  const doneCount = state.tracks.filter((t) => t.status === 'done' && t.outputData).length;
  const errCount = state.tracks.filter((t) => t.status === 'error').length;

  $('btnCancelJob').classList.toggle('hidden', !state.busy);
  $('btnExportZip').classList.toggle('hidden', doneCount === 0 || state.busy);
  $('btnRetryFailed').classList.toggle('hidden', errCount === 0 || state.busy);
  if (errCount > 0) $('btnRetryFailed').textContent = `重试(${errCount})`;

  const btnRun = $('btnRunAction');
  btnRun.disabled = state.busy || targets.length === 0;
  if (state.busy) {
    btnRun.textContent = '离线高速处理中...';
  } else if (state.workMode === 'decode') {
    btnRun.textContent = `开始解码 → ${state.format.toUpperCase()} (${targets.length})`;
  } else if (state.workMode === 'encode') {
    btnRun.textContent = `开始编码 → .${state.encodePreset.ext} (${targets.length})`;
  } else {
    btnRun.textContent = `合并所选语音 → ${state.format.toUpperCase()} (${targets.length})`;
  }
}

function renderQueue() {
  const all = state.tracks;
  $('searchRow').classList.toggle('hidden', all.length < 8 && !state.search);

  const list = getFilteredSortedTracks();
  const totalDur = list.reduce((s, t) => s + (t.durationMs || 0), 0);
  $('txtQueueCount').textContent = list.length > 0
    ? `队列 ${list.length} 条${totalDur ? ` · ${formatMs(totalDur)}` : ''}`
    : '队列 0 条';

  $('chkSelectAll').checked = list.length > 0 && list.every((t) => state.selectedIds.has(t.id));

  const container = $('trackList');
  if (list.length === 0) {
    container.innerHTML = `
      <div class="empty-box">
        <div style="font-size:26px;opacity:0.45">〰</div>
        <strong>${all.length > 0 ? '无匹配筛选结果' : '暂无待处理音频'}</strong>
        <p>${all.length > 0 ? '清空上方搜索关键词即可恢复全部队列' : '点上方「扫微信语音 / 扫 QQ 语音 / 选择文件」导入，导入后即可点击播放试听'}</p>
      </div>`;
    updateActionDock();
    return;
  }

  const isMerge = state.workMode === 'merge';
  const sliced = list.slice(0, state.visibleLimit);
  const remaining = list.length - sliced.length;

  container.innerHTML = sliced.map((t, idx) => {
    const isCurrent = state.playing.kind === 'track' && state.playing.id === t.id;
    const isPlaying = isCurrent && !audio.paused;
    const checked = state.selectedIds.has(t.id) ? 'checked' : '';
    const info = t.sourceInfo || {};
    const statusBadge = t.status === 'done'
      ? `<span class="badge badge-done">已完成</span>`
      : t.status === 'error'
      ? `<span class="badge badge-err">失败</span>`
      : t.status === 'processing'
      ? `<span class="badge badge-silk">处理中</span>`
      : '';

    const statLine = t.error
      ? `<span class="tc-err">${escapeHtml(t.error)}</span>`
      : `<span class="tc-stats mono">${t.durationMs ? `${formatMs(t.durationMs)} · ` : ''}${t.outputBytes ? `${formatBytes(t.size)} → ${formatBytes(t.outputBytes)}` : formatBytes(t.size)}${t.elapsedMs != null ? ` · ${t.elapsedMs}ms` : ''}</span>`;

    const orderBtns = isMerge
      ? `<div class="order-col">
           <button class="ord-btn" data-act="up" data-id="${t.id}" ${idx === 0 ? 'disabled' : ''}>▲</button>
           <button class="ord-btn" data-act="down" data-id="${t.id}" ${idx === list.length - 1 ? 'disabled' : ''}>▼</button>
         </div>`
      : '';

    return `
      <div class="track-card ${isCurrent ? 'playing' : ''}" data-id="${t.id}">
        <div class="tc-top">
          <input type="checkbox" class="tc-check" data-id="${t.id}" ${checked} />
          ${orderBtns}
          <button class="tc-play" data-act="play" data-id="${t.id}" aria-label="试听">${isPlaying ? '⏸' : '▶'}</button>
          <div class="tc-info">
            <div class="tc-name">${escapeHtml(t.filename)}</div>
            <div class="tc-badges">
              <span class="badge ${info.isSilk ? 'badge-silk' : 'badge-audio'}">${escapeHtml(info.label || 'AUDIO')}</span>
              ${t.outputFormat ? `<span class="badge badge-audio">→ ${escapeHtml(t.outputFormat.toUpperCase())}</span>` : ''}
              ${statusBadge}
              <span class="tc-sub mono">${formatMtime(t.mtimeMs)}</span>
            </div>
          </div>
        </div>
        <div data-act="play" data-id="${t.id}">${miniWaveHtml(t.peaks)}</div>
        <div class="tc-foot">
          ${statLine}
          <div class="tc-actions">
            ${t.outputData ? `<button class="btn btn-secondary btn-xs" data-act="save" data-id="${t.id}">保存</button>` : ''}
            ${t.outputData ? `<button class="btn btn-secondary btn-xs" data-act="share" data-id="${t.id}">分享</button>` : ''}
            <button class="btn btn-ghost btn-xs" data-act="remove" data-id="${t.id}">删除</button>
          </div>
        </div>
      </div>`;
  }).join('') + (remaining > 0
    ? `<div class="load-more-card">
         <span class="mono">显示 ${sliced.length} / ${list.length} 条</span>
         <button class="btn btn-secondary btn-xs" data-act="load-more">再加载 60 条</button>
       </div>`
    : '');

  updateActionDock();
  syncAbBtn();
}

// ---------- Batch Convert / Merge ----------
async function runPrimaryAction(overrideList = null) {
  const targets = overrideList || getActionTargets();
  if (targets.length === 0 || state.busy) return;

  state.busy = true;
  state.cancelRequested = false;
  updateActionDock();

  const sampleRate = Number($('selSampleRate').value) || 24000;
  const bitrate = $('selBitrate').value || '192k';
  const channels = Number($('selChannels').value) || 1;
  const nameTemplate = $('selNameTemplate').value || 'name';
  const dspOpts = {
    normalize: $('optNormalize').checked,
    denoise: $('optDenoise').checked,
    trimSilence: $('optTrimSilence').checked,
    speed: state.exportSpeed,
  };
  const autoSave = $('optAutoSave').checked;

  $('progressCard').classList.remove('hidden');
  $('progressFill').style.width = '0%';

  try {
    if (state.workMode === 'merge') {
      $('progressLabel').textContent = `正在离线合并 ${targets.length} 条语音...`;
      $('progressText').textContent = '处理中';
      const merged = await mergeTracksOffline(
        targets.map((t) => ({ filename: t.filename, bytes: ensureTrackBytes(t) })),
        {
          format: state.format,
          sampleRate,
          outputSampleRate: sampleRate,
          bitrate,
          channels,
          gapMs: Number($('mergeGapRange').value) || 0,
          ...dspOpts,
        }
      );
      if (state.merged?.url) URL.revokeObjectURL(state.merged.url);
      const outName = `${($('mergeOutputName').value.trim() || 'wechat_merged').replace(/[<>:"/\\|?*]/g, '_')}.${merged.ext}`;
      const previewBlob = merged.format === 'wav' || merged.format === 'mp3' || merged.format === 'm4a'
        ? new Blob([merged.data], { type: merged.mime })
        : new Blob([(await decodePreviewWavOffline(merged.data, { filename: outName })).data], { type: 'audio/wav' });

      state.merged = {
        ...merged,
        outputName: outName,
        url: URL.createObjectURL(previewBlob),
      };
      $('mergeCard').classList.remove('hidden');
      $('mergeOutName').textContent = outName;
      $('mergeOutStats').textContent = `${merged.trackCount} 条 · ${formatMs(merged.durationMs)} · ${formatBytes(merged.outputBytes)} · ${merged.elapsedMs}ms`;
      $('progressFill').style.width = '100%';
      $('progressText').textContent = '完成';
      if (autoSave && hasNativeBridge()) {
        const loc = saveFileOutput(merged.data, outName, merged.mime);
        toast(`合并完成并已保存至 ${loc}`, 'ok');
      } else {
        toast(`合并完成：${outName}`, 'ok');
      }
      return;
    }

    let okCount = 0;
    let failCount = 0;
    const t0 = performance.now();

    const keepOutputInRam = !(autoSave && hasNativeBridge() && targets.length > 60);

    for (let i = 0; i < targets.length; i++) {
      if (state.cancelRequested) break;
      const track = targets[i];
      track.status = 'processing';
      track.error = null;
      $('progressLabel').textContent = `正在处理 ${track.filename}...`;
      $('progressText').textContent = `${i} / ${targets.length}`;
      if (i < state.visibleLimit || i % 10 === 0) renderQueue();
      // Yield frame so UI stays responsive on mobile
      await new Promise((r) => setTimeout(r, 0));

      try {
        const srcBytes = ensureTrackBytes(track);
        const res = state.workMode === 'decode'
          ? await decodeTrackOffline(srcBytes, {
              filename: track.filename,
              format: state.format,
              sampleRate,
              outputSampleRate: sampleRate,
              bitrate,
              channels,
              ...dspOpts,
            })
          : await encodeTrackOffline(srcBytes, {
              filename: track.filename,
              sampleRate,
              tencent: state.encodePreset.tencent,
              ext: state.encodePreset.ext,
              ...dspOpts,
            });

        if (track.outputUrl) URL.revokeObjectURL(track.outputUrl);
        track.outputFormat = res.format;
        track.outputMime = res.mime;
        track.outputBytes = res.outputBytes;
        track.outputName = formatOutputFilename(track.filename, res.ext, {
          template: nameTemplate,
          index: i,
          mtimeMs: track.mtimeMs,
        });
        track.durationMs = res.durationMs;
        track.elapsedMs = res.elapsedMs;
        track.peaks = res.peaks;
        track.status = 'done';
        track.outputUrl = null;

        if (autoSave && hasNativeBridge()) {
          track.savedLocation = saveFileOutput(res.data, track.outputName, track.outputMime);
        }
        // Keep RAM bounded on large (>60) Android auto-saved batches
        track.outputData = keepOutputInRam ? res.data : null;
        okCount++;
      } catch (err) {
        track.status = 'error';
        track.error = err?.message || String(err);
        failCount++;
      }

      const pct = Math.round(((i + 1) / targets.length) * 100);
      $('progressFill').style.width = `${pct}%`;
      $('progressText').textContent = `${i + 1} / ${targets.length} (${pct}%)`;
    }

    const totalSec = ((performance.now() - t0) / 1000).toFixed(1);
    if (state.cancelRequested) {
      $('progressLabel').textContent = `已停止：完成 ${okCount} 条`;
      toast(`已停止：已完成 ${okCount} 条`);
    } else if (failCount === 0) {
      $('progressLabel').textContent = `全部完成：${okCount} 条，耗时 ${totalSec}s`;
      toast(`全部完成：${okCount} 条${autoSave && hasNativeBridge() ? '（已自动保存到手机）' : ''}`, 'ok');
    } else {
      $('progressLabel').textContent = `完成：成功 ${okCount}，失败 ${failCount}`;
      toast(`成功 ${okCount} 条，失败 ${failCount} 条`, 'err');
    }
  } catch (err) {
    toast(err?.message || '处理失败', 'err');
  } finally {
    state.busy = false;
    state.cancelRequested = false;
    renderQueue();
  }
}

// ---------- Instant Offline Audio Player ----------
function syncAutoPlayBtn() {
  const b = $('btnAutoPlay');
  b.textContent = state.autoPlayNext ? '连播:开' : '连播:关';
  b.classList.toggle('active', state.autoPlayNext);
}

function syncAbBtn() {
  const b = $('btnAbToggle');
  const t = state.playing.kind === 'track' ? state.tracks.find((x) => x.id === state.playing.id) : null;
  const ok = Boolean(t && t.status === 'done' && t.outputData);
  b.classList.toggle('hidden', !ok);
  if (ok) {
    const isOut = state.playing.source === 'output';
    b.textContent = isOut ? '转换后' : '原声';
    b.classList.toggle('active', isOut);
  }
}

async function playTrack(trackId, sourceMode = 'source', startAt = 0) {
  const track = state.tracks.find((t) => t.id === trackId);
  if (!track) return;

  if (state.playing.kind === 'track' && state.playing.id === trackId && state.playing.source === sourceMode && startAt === 0) {
    if (audio.paused) {
      if (audio.ended) audio.currentTime = 0;
      await audio.play();
    } else {
      audio.pause();
    }
    syncPlayBtn();
    renderQueue();
    return;
  }

  let url;
  if (sourceMode === 'output' && track.outputData) {
    if (!track.outputUrl) {
      if (track.outputFormat === 'silk' || track.outputFormat === 'pcm') {
        const wav = await decodePreviewWavOffline(track.outputData, { filename: track.outputName });
        track.outputUrl = URL.createObjectURL(new Blob([wav.data], { type: 'audio/wav' }));
      } else {
        track.outputUrl = URL.createObjectURL(new Blob([track.outputData], { type: track.outputMime }));
      }
    }
    url = track.outputUrl;
  } else {
    if (!track.previewUrl) {
      const srcBytes = ensureTrackBytes(track);
      const prev = await decodePreviewWavOffline(srcBytes, { filename: track.filename });
      track.previewUrl = URL.createObjectURL(new Blob([prev.data], { type: 'audio/wav' }));
      track.peaks = prev.peaks;
      track.durationMs = prev.durationMs;
    }
    url = track.previewUrl;
  }

  state.playing = {
    kind: 'track',
    id: track.id,
    source: sourceMode,
    peaks: track.peaks,
    speedIdx: state.playing.speedIdx || 0,
  };

  $('playerDrawer').classList.remove('hidden');
  $('playerTitle').textContent = sourceMode === 'output' && track.outputName ? track.outputName : track.filename;
  $('playerSub').textContent = sourceMode === 'output' ? '转换后 A/B 试听' : `${track.sourceInfo?.label || 'AUDIO'} · 离线试听`;
  audio.src = url;
  audio.playbackRate = PREVIEW_SPEEDS[state.playing.speedIdx];
  if (startAt > 0) {
    audio.addEventListener('loadedmetadata', () => {
      if (Number.isFinite(audio.duration)) audio.currentTime = Math.min(startAt, Math.max(0, audio.duration - 0.05));
    }, { once: true });
  }
  try {
    await audio.play();
  } catch (err) {
    toast(`播放失败：${err.message}`, 'err');
  }
  syncPlayBtn();
  syncAbBtn();
  drawScrubber();
  renderQueue();
}

async function playMerged() {
  if (!state.merged) return;
  state.playing = {
    kind: 'merged',
    id: 'merged',
    source: 'output',
    peaks: state.merged.peaks,
    speedIdx: state.playing.speedIdx || 0,
  };
  $('playerDrawer').classList.remove('hidden');
  $('playerTitle').textContent = state.merged.outputName;
  $('playerSub').textContent = `合并音频 · ${state.merged.trackCount} 条`;
  audio.src = state.merged.url;
  audio.playbackRate = PREVIEW_SPEEDS[state.playing.speedIdx];
  await audio.play();
  syncPlayBtn();
  syncAbBtn();
  drawScrubber();
}

async function playAdjacent(delta) {
  const list = getSortedTracks(state.tracks);
  if (!list.length) return;
  const idx = state.playing.kind === 'track' ? list.findIndex((t) => t.id === state.playing.id) : -1;
  const next = idx === -1 ? 0 : idx + delta;
  if (next < 0 || next >= list.length) return;
  await playTrack(list[next].id, 'source');
}

function closePlayer() {
  audio.pause();
  $('playerDrawer').classList.add('hidden');
  state.playing.id = null;
  renderQueue();
}

function syncPlayBtn() {
  $('btnPlayPause').textContent = audio.paused ? '▶' : '⏸';
}

function drawScrubber() {
  const canvas = $('waveScrubber');
  if (!canvas) return;
  const g = canvas.getContext('2d');
  const dpr = window.devicePixelRatio || 1;
  const rect = canvas.getBoundingClientRect();
  const w = Math.max(160, Math.round(rect.width * dpr));
  const h = Math.max(28, Math.round(rect.height * dpr));
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  g.clearRect(0, 0, w, h);

  const st = getComputedStyle(document.documentElement);
  const accent = st.getPropertyValue('--accent').trim() || '#f59e0b';
  const muted = st.getPropertyValue('--text-muted').trim() || '#687387';
  const peaks = state.playing.peaks && state.playing.peaks.length
    ? state.playing.peaks
    : Array.from({ length: 48 }, (_, i) => 0.25 + 0.5 * Math.abs(Math.sin(i * 0.45)));

  const progress = audio.duration > 0 ? audio.currentTime / audio.duration : 0;
  const gap = 2 * dpr;
  const bw = Math.max(2 * dpr, (w - gap * (peaks.length - 1)) / peaks.length);
  for (let i = 0; i < peaks.length; i++) {
    const bh = Math.max(4 * dpr, peaks[i] * (h - 6 * dpr));
    g.fillStyle = i / peaks.length <= progress ? accent : muted;
    g.globalAlpha = i / peaks.length <= progress ? 0.96 : 0.35;
    g.fillRect(i * (bw + gap), (h - bh) / 2, bw, bh);
  }
  g.globalAlpha = 1;
}

// ---------- Built-in Mic Recorder ----------
function makeWavBytes(samples, sampleRate) {
  const out = new Uint8Array(44 + samples.length * 2);
  const v = new DataView(out.buffer);
  const w = (off, s) => { for (let i = 0; i < s.length; i++) out[off + i] = s.charCodeAt(i); };
  w(0, 'RIFF');
  v.setUint32(4, 36 + samples.length * 2, true);
  w(8, 'WAVE');
  w(12, 'fmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  w(36, 'data');
  v.setUint32(40, samples.length * 2, true);
  let off = 44;
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    v.setInt16(off, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    off += 2;
  }
  return out;
}

async function toggleMic() {
  if (state.recorder.active) {
    await stopMic();
    return;
  }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    const ctx = new AudioCtx();
    const src = ctx.createMediaStreamSource(stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 128;
    const processor = ctx.createScriptProcessor(4096, 1, 1);
    const chunks = [];
    processor.onaudioprocess = (ev) => {
      if (state.recorder.active) chunks.push(new Float32Array(ev.inputBuffer.getChannelData(0)));
    };
    src.connect(analyser);
    analyser.connect(processor);
    processor.connect(ctx.destination);

    state.recorder = { active: true, ctx, stream, processor, analyser, chunks, startedAt: performance.now(), rafId: 0 };
    $('micBar').classList.remove('hidden');
    $('txtRecordMic').textContent = '录音中...';
    drawMic();
  } catch (err) {
    toast(`无法开启麦克风：${err.message}`, 'err');
  }
}

function drawMic() {
  if (!state.recorder.active) return;
  $('micTimer').textContent = formatMs(performance.now() - state.recorder.startedAt);
  const c = $('micCanvas');
  const g = c.getContext('2d');
  const data = new Uint8Array(state.recorder.analyser.frequencyBinCount);
  state.recorder.analyser.getByteFrequencyData(data);
  g.clearRect(0, 0, c.width, c.height);
  const bars = 32;
  const bw = (c.width - 2 * (bars - 1)) / bars;
  for (let i = 0; i < bars; i++) {
    const v = data[Math.floor((i / bars) * data.length * 0.7)] / 255;
    const bh = Math.max(4, v * (c.height - 6));
    g.fillStyle = v > 0.7 ? '#f43f5e' : '#f59e0b';
    g.fillRect(i * (bw + 2), (c.height - bh) / 2, bw, bh);
  }
  state.recorder.rafId = requestAnimationFrame(drawMic);
}

async function stopMic() {
  if (!state.recorder.active) return;
  state.recorder.active = false;
  cancelAnimationFrame(state.recorder.rafId);
  const { ctx, stream, processor, chunks } = state.recorder;
  const sr = ctx.sampleRate;
  processor.disconnect();
  stream.getTracks().forEach((t) => t.stop());
  await ctx.close();
  $('micBar').classList.add('hidden');
  $('txtRecordMic').textContent = '现场录音';

  const total = chunks.reduce((s, a) => s + a.length, 0);
  if (!total) return;
  const merged = new Float32Array(total);
  let off = 0;
  for (const a of chunks) { merged.set(a, off); off += a.length; }
  const wavBytes = makeWavBytes(merged, sr);
  const stamp = new Date().toTimeString().slice(0, 8).replace(/:/g, '');
  addBinaryTrack(`mic_${stamp}.wav`, wavBytes, Date.now());
  renderQueue();
  toast('录音已加入待编码队列', 'ok');
}

// ---------- Event Wiring ----------
function bindEvents() {
  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.addEventListener('click', () => setTab(btn.dataset.tab));
  });
  $('btnJumpParams').addEventListener('click', () => setTab('params'));

  $('btnPickFiles').addEventListener('click', () => $('fileInput').click());
  $('fileInput').addEventListener('change', async (e) => {
    if (e.target.files?.length) await handleSelectedFiles(e.target.files);
    e.target.value = '';
  });

  // Quick WeChat / QQ / Folder Scanner buttons
  $('btnScanWeChat').addEventListener('click', () => triggerNativeScan('wechat', false));
  $('btnScanQQ').addEventListener('click', () => triggerNativeScan('qq', false));
  $('btnScanFolder').addEventListener('click', () => triggerNativeScan('custom', true));

  $('btnRepickWeChat').addEventListener('click', () => triggerNativeScan('wechat', true));
  $('btnRepickQQ').addEventListener('click', () => triggerNativeScan('qq', true));
  $('btnResetGrants').addEventListener('click', () => {
    bridge()?.clearFolderGrant?.('all');
    refreshGrantStatus();
    toast('已清除记住的目录授权');
  });

  $('btnCloseScanHelp').addEventListener('click', () => $('modalScanHelp').classList.add('hidden'));
  $('btnHelpScanCustom').addEventListener('click', () => {
    $('modalScanHelp').classList.add('hidden');
    triggerNativeScan('custom', true);
  });
  $('btnHelpRetryPreset').addEventListener('click', () => {
    $('modalScanHelp').classList.add('hidden');
    triggerNativeScan(state.lastScanPreset || 'wechat', true);
  });

  $('searchInput').addEventListener('input', (e) => {
    state.search = e.target.value;
    state.visibleLimit = 60;
    renderQueue();
  });

  $('btnRecordMic').addEventListener('click', toggleMic);
  $('btnStopMic').addEventListener('click', stopMic);

  // Format & preset buttons
  document.querySelectorAll('#decodeFormatGrid .fmt-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.format = btn.dataset.format;
      document.querySelectorAll('#decodeFormatGrid .fmt-btn').forEach((b) => b.classList.toggle('active', b === btn));
      savePrefs();
      updateActionDock();
    });
  });

  document.querySelectorAll('#encodePresetList .preset-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.encodePreset = { id: btn.dataset.preset, ext: btn.dataset.ext, tencent: btn.dataset.tencent === 'true' };
      document.querySelectorAll('#encodePresetList .preset-btn').forEach((b) => b.classList.toggle('active', b === btn));
      savePrefs();
      updateActionDock();
    });
  });

  document.querySelectorAll('#exportSpeedPills .sp-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.exportSpeed = Number(btn.dataset.speed) || 1;
      document.querySelectorAll('#exportSpeedPills .sp-btn').forEach((b) => b.classList.toggle('active', b === btn));
      savePrefs();
    });
  });

  ['selSampleRate', 'selBitrate', 'selChannels', 'selNameTemplate', 'optNormalize', 'optDenoise', 'optTrimSilence', 'optAutoSave'].forEach((id) => {
    $(id).addEventListener('change', savePrefs);
  });

  $('mergeGapRange').addEventListener('input', (e) => {
    $('mergeGapVal').textContent = `${e.target.value} ms`;
    savePrefs();
  });

  $('selSort').addEventListener('change', (e) => {
    state.sort = e.target.value;
    savePrefs();
    renderQueue();
  });

  $('chkSelectAll').addEventListener('change', (e) => {
    if (e.target.checked) state.tracks.forEach((t) => state.selectedIds.add(t.id));
    else state.selectedIds.clear();
    renderQueue();
  });

  $('btnClearAll').addEventListener('click', () => {
    for (const t of state.tracks) {
      if (t.previewUrl) URL.revokeObjectURL(t.previewUrl);
      if (t.outputUrl) URL.revokeObjectURL(t.outputUrl);
    }
    bridge()?.clearNativeScanIndex?.();
    state.tracks = [];
    state.selectedIds.clear();
    state.visibleLimit = 60;
    $('progressCard').classList.add('hidden');
    closePlayer();
    renderQueue();
  });

  $('btnRetryFailed').addEventListener('click', () => {
    const failed = state.tracks.filter((t) => t.status === 'error');
    if (failed.length) runPrimaryAction(failed);
  });

  $('btnRunAction').addEventListener('click', () => runPrimaryAction());
  $('btnCancelJob').addEventListener('click', () => {
    state.cancelRequested = true;
    toast('正在停止剩余任务...');
  });

  $('btnExportZip').addEventListener('click', () => {
    const done = state.tracks.filter((t) => t.status === 'done' && t.outputData);
    if (!done.length) return;
    try {
      const zip = createZipUint8(done.map((t) => ({ name: t.outputName, data: t.outputData })));
      const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
      const loc = saveFileOutput(zip, `silkwave_export_${stamp}.zip`, 'application/zip');
      toast(`已打包 ${done.length} 个文件并保存至 ${loc}`, 'ok');
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  // Track cards delegated events
  $('trackList').addEventListener('click', async (e) => {
    const chk = e.target.closest('.tc-check');
    if (chk) {
      if (chk.checked) state.selectedIds.add(chk.dataset.id);
      else state.selectedIds.delete(chk.dataset.id);
      updateActionDock();
      return;
    }
    const actEl = e.target.closest('[data-act]');
    if (!actEl) return;
    const { act, id } = actEl.dataset;
    const track = state.tracks.find((t) => t.id === id);

    if (act === 'play') {
      await playTrack(id, 'source');
    } else if (act === 'load-more') {
      state.visibleLimit += 60;
      renderQueue();
    } else if (act === 'save' && track?.outputData) {
      try {
        const loc = saveFileOutput(track.outputData, track.outputName, track.outputMime);
        toast(`已保存至 ${loc}`, 'ok');
      } catch (err) {
        toast(err.message, 'err');
      }
    } else if (act === 'share' && track?.outputData) {
      try {
        shareFileOutput(track.outputData, track.outputName, track.outputMime);
      } catch (err) {
        toast(err.message, 'err');
      }
    } else if (act === 'remove') {
      if (track?.nativeId) bridge()?.removeNativeTrack?.(track.nativeId);
      if (track?.previewUrl) URL.revokeObjectURL(track.previewUrl);
      if (track?.outputUrl) URL.revokeObjectURL(track.outputUrl);
      state.tracks = state.tracks.filter((t) => t.id !== id);
      state.selectedIds.delete(id);
      renderQueue();
    } else if (act === 'up' || act === 'down') {
      const idx = state.tracks.findIndex((t) => t.id === id);
      const swap = act === 'up' ? idx - 1 : idx + 1;
      if (idx !== -1 && swap >= 0 && swap < state.tracks.length) {
        [state.tracks[idx], state.tracks[swap]] = [state.tracks[swap], state.tracks[idx]];
        renderQueue();
      }
    }
  });

  // Merge card actions
  $('btnPlayMerged').addEventListener('click', playMerged);
  $('btnSaveMerged').addEventListener('click', () => {
    if (!state.merged) return;
    try {
      const loc = saveFileOutput(state.merged.data, state.merged.outputName, state.merged.mime);
      toast(`已保存至 ${loc}`, 'ok');
    } catch (err) {
      toast(err.message, 'err');
    }
  });
  $('btnShareMerged').addEventListener('click', () => {
    if (!state.merged) return;
    shareFileOutput(state.merged.data, state.merged.outputName, state.merged.mime);
  });

  // Player controls
  $('btnPlayPause').addEventListener('click', () => {
    if (!audio.src) return;
    if (audio.paused) {
      if (audio.ended) audio.currentTime = 0;
      audio.play();
    } else {
      audio.pause();
    }
    syncPlayBtn();
    renderQueue();
  });
  $('btnPrevTrack').addEventListener('click', () => playAdjacent(-1));
  $('btnNextTrack').addEventListener('click', () => playAdjacent(1));
  $('btnClosePlayer').addEventListener('click', closePlayer);
  $('btnAutoPlay').addEventListener('click', () => {
    state.autoPlayNext = !state.autoPlayNext;
    syncAutoPlayBtn();
    savePrefs();
  });
  $('btnPreviewSpeed').addEventListener('click', () => {
    state.playing.speedIdx = (state.playing.speedIdx + 1) % PREVIEW_SPEEDS.length;
    const rate = PREVIEW_SPEEDS[state.playing.speedIdx];
    audio.playbackRate = rate;
    $('btnPreviewSpeed').textContent = `${rate}x`;
  });
  $('btnAbToggle').addEventListener('click', () => {
    if (state.playing.kind !== 'track' || !state.playing.id) return;
    const next = state.playing.source === 'output' ? 'source' : 'output';
    playTrack(state.playing.id, next, Number.isFinite(audio.currentTime) ? audio.currentTime : 0);
  });

  audio.addEventListener('timeupdate', () => {
    $('txtCurTime').textContent = formatMs(audio.currentTime * 1000);
    if (Number.isFinite(audio.duration)) $('txtTotTime').textContent = formatMs(audio.duration * 1000);
    drawScrubber();
  });
  audio.addEventListener('loadedmetadata', () => {
    $('txtTotTime').textContent = formatMs(audio.duration * 1000);
    drawScrubber();
  });
  audio.addEventListener('ended', () => {
    syncPlayBtn();
    renderQueue();
    if (state.autoPlayNext && state.playing.kind === 'track') playAdjacent(1);
  });

  $('waveScrubber').addEventListener('click', (e) => {
    if (!Number.isFinite(audio.duration) || audio.duration <= 0) return;
    const rect = e.currentTarget.getBoundingClientRect();
    audio.currentTime = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)) * audio.duration;
    drawScrubber();
  });
}

function boot() {
  initTheme();
  loadPrefs();
  bindEvents();
  if (hasNativeBridge()) {
    refreshGrantStatus();
    try {
      const info = JSON.parse(bridge().getDeviceInfo());
      $('txtRuntimeSub').textContent = `Android ${info.androidRelease} · 原生硬件编解码就绪`;
    } catch {
      $('txtRuntimeSub').textContent = 'Android 原生离线模式 · SILK v3 工作台';
    }
  }
  setTab('decode');
  // Signal native Android activity that JS bridge is ready to receive queued Share intents
  try {
    bridge()?.notifyWebReady?.();
  } catch {
    // ignore outside Android
  }
}

boot();
