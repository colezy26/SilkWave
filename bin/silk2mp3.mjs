#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  decodeAudio,
  encodeAudioToSilk,
  mergeAudioFiles,
  inspectAudioHeader,
  detectFfmpeg,
  setCustomFfmpegPath,
  replaceExtension,
  formatOutputFilename,
  mapConcurrent,
  shutdownSilkPool,
} from '../src/index.mjs';
import { startServer } from '../src/server/index.mjs';

const __cliDir = path.dirname(fileURLToPath(import.meta.url));
const APP_VERSION = JSON.parse(readFileSync(path.resolve(__cliDir, '..', 'package.json'), 'utf8')).version || '1.1.0';

const AUDIO_EXTENSIONS = new Set([
  '.silk', '.slk', '.amr', '.aud', '.pcm',
  '.mp3', '.wav', '.m4a', '.ogg', '.flac', '.aac', '.opus', '.wma', '.webm', '.mp4',
]);

function printHelp() {
  console.log(`
SilkWave v${APP_VERSION} — 现代高性能微信/QQ SILK v3 音频编解码工作台 & CLI

用法:
  silkwave serve [选项]                启动本地 Web 桌面工作台（默认命令）
  silkwave decode <文件/目录...> [选项] 批量解码 SILK / 微信语音为 MP3/WAV/M4A/OGG/FLAC/PCM
  silkwave encode <文件/目录...> [选项] 批量将常见音频编码为微信/QQ/标准 SILK v3
  silkwave merge  <文件/目录...> [选项] 将多条语音按顺序合并为单个音频文件
  silkwave info   <文件...>            深度检测文件真实魔数头、时长与格式

通用选项:
  -o, --out <目录/文件>    指定输出目录（merge 命令下为输出文件路径）
  -f, --format <格式>      目标格式: mp3 | wav | m4a | ogg | flac | amr | pcm (默认: mp3)
  -r, --rate <Hz>          采样率: 8000/12000/16000/24000/32000/44100/48000 (默认: 24000)
  -b, --bitrate <码率>     输出比特率，如 128k / 192k / 320k (默认: 192k)
  -c, --channels <1|2>     声道数 (默认: 1)
  -j, --jobs <数量>        并发处理线程数 (默认: ${Math.min(os.cpus().length, 8)})
  -R, --recursive          递归扫描子目录
  --preserve-tree          输出时保留原目录层级结构
  --name-template <模式>   输出命名模板: name(原名) | date(日期时间_原名) | index(序号_原名)
  --normalize              开启人声响度均衡 (dynaudnorm)
  --denoise                开启背景降噪 + 高通滤波
  --trim-silence           自动切除首尾静音
  --speed <倍率>           倍速导出 (如 1.25 / 1.5 / 2.0)
  --ffmpeg <路径>          自定义 FFmpeg 可执行文件路径

编码专属选项 (encode):
  --ext <后缀>             输出后缀: silk | slk | amr | aud (默认: silk)
  --standard               输出标准 Skype SILK v3（默认输出微信/QQ 兼容头 0x02#!SILK_V3）

合并专属选项 (merge):
  --gap <毫秒>             片段间静音间隔毫秒数 (默认: 300)

工作台选项 (serve):
  -p, --port <端口>        监听端口 (默认: 38620，占用时自动顺延)
  --open                   在默认浏览器中打开
  --app                    以独立桌面应用窗口打开 (Edge/Chrome --app 模式)

示例:
  silkwave serve --app
  silkwave decode ./wechat_voices -R -f mp3 -b 192k --normalize -o ./out_mp3
  silkwave encode ./voice.mp3 --ext slk -o ./out_silk
  silkwave merge ./v1.amr ./v2.amr ./v3.amr --gap 400 -o ./conversation.mp3
  silkwave info ./msg_001.amr
`);
}

function parseArgs(argv) {
  const args = [...argv];
  let command = 'serve';
  if (args.length > 0 && !args[0].startsWith('-')) {
    command = args.shift().toLowerCase();
  }

  const opts = {
    inputs: [],
    out: '',
    format: 'mp3',
    rate: 24000,
    bitrate: '192k',
    channels: 1,
    jobs: Math.max(2, Math.min(os.cpus().length, 8)),
    recursive: false,
    preserveTree: false,
    nameTemplate: 'name',
    normalize: false,
    denoise: false,
    trimSilence: false,
    speed: 1,
    ext: 'silk',
    standard: false,
    gap: 300,
    port: 38620,
    open: false,
    app: false,
    ffmpeg: '',
    help: false,
    version: false,
  };

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '-h' || a === '--help') opts.help = true;
    else if (a === '-v' || a === '--version') opts.version = true;
    else if (a === '-o' || a === '--out') opts.out = args[++i] || '';
    else if (a === '-f' || a === '--format') opts.format = (args[++i] || 'mp3').toLowerCase();
    else if (a === '-r' || a === '--rate') opts.rate = Number(args[++i]) || 24000;
    else if (a === '-b' || a === '--bitrate') opts.bitrate = args[++i] || '192k';
    else if (a === '-c' || a === '--channels') opts.channels = Number(args[++i]) || 1;
    else if (a === '-j' || a === '--jobs') opts.jobs = Number(args[++i]) || opts.jobs;
    else if (a === '-R' || a === '--recursive') opts.recursive = true;
    else if (a === '--preserve-tree') opts.preserveTree = true;
    else if (a === '--name-template') opts.nameTemplate = (args[++i] || 'name').toLowerCase();
    else if (a === '--normalize') opts.normalize = true;
    else if (a === '--denoise') opts.denoise = true;
    else if (a === '--trim-silence') opts.trimSilence = true;
    else if (a === '--speed') opts.speed = Number(args[++i]) || 1;
    else if (a === '--ext') opts.ext = (args[++i] || 'silk').replace(/^\./, '');
    else if (a === '--standard') opts.standard = true;
    else if (a === '--gap') opts.gap = Number(args[++i]) ?? 300;
    else if (a === '-p' || a === '--port') opts.port = Number(args[++i]) || 38620;
    else if (a === '--open') opts.open = true;
    else if (a === '--app') opts.app = true;
    else if (a === '--ffmpeg') opts.ffmpeg = args[++i] || '';
    else if (!a.startsWith('-')) opts.inputs.push(a);
  }

  return { command, opts };
}

async function collectFiles(inputs, { recursive = false, acceptExtensionless = true } = {}) {
  const collected = [];

  async function walk(targetPath, rootDir) {
    const stat = await fs.stat(targetPath);
    if (stat.isFile()) {
      const ext = path.extname(targetPath).toLowerCase();
      if (AUDIO_EXTENSIONS.has(ext) || (acceptExtensionless && ext === '')) {
        collected.push({
          fullPath: path.resolve(targetPath),
          rootDir: path.resolve(rootDir),
          relPath: path.relative(rootDir, targetPath) || path.basename(targetPath),
        });
      }
      return;
    }
    if (stat.isDirectory()) {
      const entries = await fs.readdir(targetPath, { withFileTypes: true });
      entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
      for (const entry of entries) {
        const next = path.join(targetPath, entry.name);
        if (entry.isDirectory()) {
          if (recursive) await walk(next, rootDir);
        } else if (entry.isFile()) {
          const ext = path.extname(entry.name).toLowerCase();
          if (AUDIO_EXTENSIONS.has(ext) || (acceptExtensionless && ext === '')) {
            collected.push({
              fullPath: path.resolve(next),
              rootDir: path.resolve(rootDir),
              relPath: path.relative(rootDir, next),
            });
          }
        }
      }
    }
  }

  for (const inp of inputs) {
    const resolved = path.resolve(inp);
    const stat = await fs.stat(resolved);
    const root = stat.isDirectory() ? resolved : path.dirname(resolved);
    await walk(resolved, root);
  }

  return collected;
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatMs(ms) {
  if (ms == null) return '-';
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(2)}s`;
  const m = Math.floor(sec / 60);
  const s = (sec % 60).toFixed(1).padStart(4, '0');
  return `${m}:${s}`;
}

function openBrowserUrl(url, appMode = false) {
  if (process.platform === 'win32') {
    if (appMode) {
      const browserPaths = [
        'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
        'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      ];
      const browser = browserPaths.find((p) => existsSync(p));
      if (browser) {
        const child = spawn(browser, [`--app=${url}`, '--window-size=1280,820'], {
          detached: true,
          stdio: 'ignore',
          windowsHide: false,
        });
        child.unref();
        return;
      }
    }
    const child = spawn('cmd', ['/c', 'start', '', url], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
  } else if (process.platform === 'darwin') {
    const child = spawn('open', [url], { detached: true, stdio: 'ignore' });
    child.unref();
  } else {
    const child = spawn('xdg-open', [url], { detached: true, stdio: 'ignore' });
    child.unref();
  }
}

async function cmdInfo(opts) {
  if (opts.inputs.length === 0) {
    console.error('请提供至少一个待检测文件，例如: silk2mp3 info voice.amr');
    process.exit(1);
  }
  const files = await collectFiles(opts.inputs, { recursive: opts.recursive, acceptExtensionless: true });
  for (const f of files) {
    const buf = await fs.readFile(f.fullPath);
    const info = inspectAudioHeader(buf, f.fullPath);
    console.log(
      `${path.basename(f.fullPath)} | 类型: ${info.label} (${info.kind}) | 时长: ${formatMs(info.durationMs)} | 大小: ${formatBytes(info.size)}${info.isSilk ? ` | 帧数: ${info.frames}` : ''}`
    );
  }
}

async function cmdBatch(mode, opts) {
  if (opts.inputs.length === 0) {
    console.error(`请提供待处理的文件或文件夹，例如: silk2mp3 ${mode} ./voices`);
    process.exit(1);
  }
  const files = await collectFiles(opts.inputs, {
    recursive: opts.recursive,
    acceptExtensionless: mode === 'decode',
  });
  if (files.length === 0) {
    console.error('未找到可处理的音频文件。');
    process.exit(1);
  }

  const ff = await detectFfmpeg();
  console.log(
    `[SilkWave] 模式: ${mode === 'decode' ? `解码 → ${opts.format.toUpperCase()}` : `编码 → ${opts.standard ? '标准' : '微信/QQ'} SILK (.${opts.ext})`} | 文件数: ${files.length} | 并发: ${opts.jobs} | FFmpeg: ${ff.available ? ff.version : '未启用'}`
  );

  const startedAt = performance.now();
  let okCount = 0;
  let failCount = 0;

  await mapConcurrent(
    files,
    opts.jobs,
    async (item, idx) => {
      const [raw, stat] = await Promise.all([fs.readFile(item.fullPath), fs.stat(item.fullPath)]);
      const result =
        mode === 'decode'
          ? await decodeAudio(raw, {
              filename: path.basename(item.fullPath),
              format: opts.format,
              sampleRate: opts.rate,
              outputSampleRate: opts.rate,
              bitrate: opts.bitrate,
              channels: opts.channels,
              normalize: opts.normalize,
              denoise: opts.denoise,
              trimSilence: opts.trimSilence,
              speed: opts.speed,
            })
          : await encodeAudioToSilk(raw, {
              filename: path.basename(item.fullPath),
              sampleRate: opts.rate,
              tencent: !opts.standard,
              ext: opts.ext,
              normalize: opts.normalize,
              denoise: opts.denoise,
              trimSilence: opts.trimSilence,
              speed: opts.speed,
            });

      const targetExt = mode === 'decode' ? result.ext : opts.ext;
      const outName = formatOutputFilename(path.basename(item.fullPath), targetExt, {
        template: opts.nameTemplate,
        index: idx,
        mtimeMs: stat.mtimeMs,
      });
      let outPath;
      if (opts.out) {
        const outDir = opts.preserveTree
          ? path.join(path.resolve(opts.out), path.dirname(item.relPath))
          : path.resolve(opts.out);
        await fs.mkdir(outDir, { recursive: true });
        outPath = path.join(outDir, outName);
      } else {
        outPath = path.join(path.dirname(item.fullPath), outName);
      }

      await fs.writeFile(outPath, result.data);
      return { outPath, result };
    },
    (done, total, idx, res) => {
      const name = path.basename(files[idx].fullPath);
      if (res.ok) {
        okCount++;
        const r = res.value.result;
        console.log(
          `[${done}/${total}] ✓ ${name} → ${path.basename(res.value.outPath)} (${formatMs(r.durationMs)}, ${formatBytes(r.outputBytes)}, ${r.elapsedMs}ms)`
        );
      } else {
        failCount++;
        console.error(`[${done}/${total}] ✗ ${name} → ${res.error?.message || res.error}`);
      }
    }
  );

  const totalSec = ((performance.now() - startedAt) / 1000).toFixed(2);
  console.log(`\n完成: 成功 ${okCount} 个，失败 ${failCount} 个，总耗时 ${totalSec}s`);
  if (failCount > 0) process.exitCode = 1;
}

async function cmdMerge(opts) {
  if (opts.inputs.length === 0) {
    console.error('请提供至少一个待合并文件，例如: silk2mp3 merge a.amr b.amr -o merged.mp3');
    process.exit(1);
  }
  const files = await collectFiles(opts.inputs, { recursive: opts.recursive, acceptExtensionless: true });
  if (files.length === 0) {
    console.error('未找到可合并的音频文件。');
    process.exit(1);
  }

  const items = await Promise.all(
    files.map(async (f) => ({
      filename: path.basename(f.fullPath),
      buffer: await fs.readFile(f.fullPath),
    }))
  );

  const outPath = path.resolve(opts.out || `merged.${opts.format}`);
  const outExt = path.extname(outPath).replace(/^\./, '').toLowerCase() || opts.format;
  const format = outExt || opts.format;

  const res = await mergeAudioFiles(items, {
    format,
    sampleRate: opts.rate,
    outputSampleRate: opts.rate,
    bitrate: opts.bitrate,
    channels: opts.channels,
    gapMs: opts.gap,
    normalize: opts.normalize,
    denoise: opts.denoise,
    trimSilence: opts.trimSilence,
    speed: opts.speed,
  });

  await fs.mkdir(path.dirname(outPath), { recursive: true });
  await fs.writeFile(outPath, res.data);
  console.log(
    `✓ 已合并 ${res.trackCount} 条语音 → ${outPath} (总时长 ${formatMs(res.durationMs)}, ${formatBytes(res.outputBytes)}, 耗时 ${res.elapsedMs}ms)`
  );
}

async function main() {
  const { command, opts } = parseArgs(process.argv.slice(2));
  if (opts.version || command === 'version') {
    console.log(`SilkWave v${APP_VERSION}`);
    return;
  }
  if (opts.help || command === 'help') {
    printHelp();
    return;
  }
  if (opts.ffmpeg) {
    setCustomFfmpegPath(opts.ffmpeg);
  }

  try {
    if (command === 'info') {
      await cmdInfo(opts);
    } else if (command === 'decode' || command === 'd') {
      await cmdBatch('decode', opts);
    } else if (command === 'encode' || command === 'e') {
      await cmdBatch('encode', opts);
    } else if (command === 'merge' || command === 'm') {
      await cmdMerge(opts);
    } else if (command === 'serve' || command === 'ui' || command === 'web') {
      // If Silk2MP3 Studio is already running on the target port and user asked to open UI, reuse it cleanly
      if (opts.app || opts.open) {
        const existingUrl = `http://127.0.0.1:${opts.port}`;
        try {
          const probe = await fetch(`${existingUrl}/api/status`, { signal: AbortSignal.timeout(800) });
          if (probe.ok) {
            const data = await probe.json().catch(() => null);
            if (data?.name === 'SilkWave' || data?.name === 'Silk2MP3 Studio') {
              console.log(`\n  检测到 SilkWave 已在运行: ${existingUrl}`);
              console.log(`  正在直接打开工作台窗口...\n`);
              openBrowserUrl(existingUrl, opts.app);
              return;
            }
          }
        } catch {
          // Not running yet, proceed to start fresh server
        }
      }

      const serverInfo = await startServer({ port: opts.port });
      console.log(`\n  SilkWave v${APP_VERSION} 已启动`);
      console.log(`  本地工作台: ${serverInfo.url}`);
      console.log(`  FFmpeg:     ${serverInfo.ffmpeg.available ? serverInfo.ffmpeg.version : '未检测到（原生支持 WAV/PCM/SILK）'}`);
      console.log(`  按 Ctrl+C 停止服务\n`);
      if (opts.app || opts.open) {
        openBrowserUrl(serverInfo.url, opts.app);
      }
      const graceful = async () => {
        await serverInfo.close();
        await shutdownSilkPool();
        process.exit(0);
      };
      process.on('SIGINT', graceful);
      process.on('SIGTERM', graceful);
      return;
    } else {
      console.error(`未知命令: ${command}`);
      printHelp();
      process.exit(1);
    }
  } finally {
    if (command !== 'serve' && command !== 'ui' && command !== 'web') {
      await shutdownSilkPool();
    }
  }
}

main().catch((err) => {
  console.error('执行错误:', err?.message || err);
  process.exit(1);
});
