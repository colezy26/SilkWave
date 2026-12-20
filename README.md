# SilkWave

> 现代高性能 **SILK v3** 音频编解码工作台 & 命令行工具（WeChat / QQ 语音批量解码、反向编码、多条合并与波形试听）

[![CI](https://github.com/colezy26/SilkWave/actions/workflows/ci.yml/badge.svg)](https://github.com/colezy26/SilkWave/actions/workflows/ci.yml)
[![Android APK](https://github.com/colezy26/SilkWave/actions/workflows/android-apk.yml/badge.svg)](https://github.com/colezy26/SilkWave/actions/workflows/android-apk.yml)
[![Release](https://img.shields.io/github/v/release/colezy26/SilkWave?style=flat-square&color=F59E0B)](https://github.com/colezy26/SilkWave/releases/latest)
![Node.js >= 18](https://img.shields.io/badge/Node.js-%3E%3D18-339933?style=flat-square&logo=node.js&logoColor=white)
![SILK WASM](https://img.shields.io/badge/Codec-SILK%20v3%20WASM-F59E0B?style=flat-square)
![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux%20%7C%20Android-38BDF8?style=flat-square)
![License: MIT](https://img.shields.io/badge/License-MIT-10B981?style=flat-square)

![SilkWave 暗夜控制台界面](./docs/screenshot-dark.png)

## 简介

**SilkWave** 是在经典开源项目 [`kn007/silk-v3-decoder`](https://github.com/kn007/silk-v3-decoder) 的基础上，面向现代 64 位系统与大规模微信/QQ 语音整理场景重新设计的全开源音频工作台与 CLI 工具。

它使用纯 WebAssembly 内核（[`silk-wasm`](https://github.com/idranme/silk-wasm)）替代老旧的 32 位预编译编解码器和易被误报的 AutoIt 打包壳，结合 Node.js 多核 `worker_threads` 线程池与 64 位 FFmpeg 内存管道，提供**零杀软误报、千条文件秒级并发、转换前即可波形试听、按时间轴合并导出**的一站式体验。

## 相比传统 Silk2MP3 (v1.0.3.3) 的升级

| 维度 | 传统 `silk2mp3` (1.0.3.3) | **SilkWave (v1.1.0)** |
|---|---|---|
| 运行内核 | 32 位 AutoIt3 + UPX 打包 + 2016 年 32 位编解码器 | 纯 64 位 Node.js + **WebAssembly (`silk-wasm`)** + 系统 64 位 FFmpeg |
| 安全与跨平台 | 易触发杀毒软件误报；仅限 Windows | 全开源透明代码、零杀软误报、原生支持 Windows / macOS / Linux |
| 并发与内存 | 单线程串行，读写大量临时 `.pcm` 中间文件 | **多核 `worker_threads` 并行** + FFmpeg 管道零临时文件 + 落盘零内存驻留 |
| 格式智能识别 | 依赖后缀名 | **真实魔数头深度嗅探**：兼容微信/QQ (`0x02#!SILK_V3`)、标准 Skype (`#!SILK_V3+0xFFFF`)、微信小程序、无后缀缓存，**真 AMR-NB/WB 自动回退 FFmpeg** |
| 微信语音整理 | 仅基础转码列表 | 支持按**修改时间 / 时长 / 大小 / 名称**排序、**日期时间前缀命名模板**、**多条语音合并**、重名自动防覆盖、重复目录去重与 0 字节文件过滤 |
| 试听与音频增强 | 无法试听、无音频处理 | **原始 `.silk`/`.amr` 即时波形试听**、自动连播、`↑`/`↓` 快捷键切条、**原声 vs 转换后 A/B 对比**、麦克风现场录音转 SILK、响度均衡/降噪/切静音/倍速 |

## 快速开始

### 环境要求

- **Node.js** `>= 18.0.0`（推荐 20 / 22 / 24 LTS）
- **FFmpeg**（可选但强烈推荐）：用于导出 `MP3 / M4A / OGG / FLAC / AMR` 及人声增强滤镜；即使未安装 FFmpeg，仍原生支持 `SILK ↔ WAV / PCM` 无损互转。

### 方式一：直接下载成品安装包（推荐普通用户）

前往 [**GitHub Releases 页面**](https://github.com/colezy26/SilkWave/releases/latest) 直接下载：
- **Android 手机**：下载 `SilkWave-v1.1.0-android.apk` 直接安装，100% 离线使用。
- **Windows / macOS / Linux 电脑**：下载 `SilkWave-v1.1.0-portable.zip`（已预装依赖，免 `npm install`），解压后 Windows 直接双击 `启动-SilkWave.bat`。

### 方式二：从源码安装运行

```bash
git clone https://github.com/colezy26/SilkWave.git
cd SilkWave
npm install
```

- **Windows（推荐）**：直接双击 [`启动-SilkWave.bat`](./启动-SilkWave.bat)，自动以无地址栏独立桌面应用窗口打开（支持单实例复用，重复双击不产生多余后台进程）。
- **macOS / Linux / 命令行**：
  ```bash
  npm run app     # 独立应用窗口模式（Edge / Chrome --app）
  npm start       # 默认浏览器打开 http://127.0.0.1:38620
  ```

> **提示**：全部音频处理均在本地 `127.0.0.1` 完成，不会上传至任何远程服务器；本地接口内置 `Host` 与跨站 `Origin` 校验，保障本机安全。

## 命令行 CLI 用法

Windows 可直接使用 `.\silkwave.cmd`，跨平台可使用 `node bin/silk2mp3.mjs`（或 `npm link` 后全局使用 `silkwave` / `silk2mp3`）：

```bash
# 1. 递归批量解码微信语音目录为 192k MP3，按日期时间重命名并开启人声响度均衡
.\silkwave.cmd decode "D:\WeChat\Voice2" -R --preserve-tree --name-template date -f mp3 -b 192k --normalize -o .\out_mp3

# 2. 将常见音频反向编码为微信/QQ 兼容 SILK (.silk / .slk / .amr)
.\silkwave.cmd encode .\voice.mp3 --ext slk -o .\out_silk

# 3. 编码为标准 Skype SILK v3（无 0x02 前缀，带 0xFFFF 尾标识）
.\silkwave.cmd encode .\voice.wav --standard -o .\out_std_silk

# 4. 将多条语音按顺序合并为单个 MP3（片段间插入 400ms 静音）
.\silkwave.cmd merge .\v1.amr .\v2.amr .\v3.amr --gap 400 --normalize -o .\conversation.mp3

# 5. 检测任意文件的真实魔数头、帧数与精确时长
.\silkwave.cmd info .\msg_001.amr

# 6. 查看完整参数帮助
.\silkwave.cmd --help
```

### 常用参数速查

| 参数 | 说明 | 默认值 |
|---|---|---|
| `-f, --format <fmt>` | 输出格式：`mp3` / `wav` / `m4a` / `ogg` / `flac` / `amr` / `pcm` | `mp3` |
| `-r, --rate <Hz>` | 采样率：`8000` ~ `48000` | `24000` |
| `-b, --bitrate <rate>` | 输出码率（如 `128k` / `192k` / `320k`） | `192k` |
| `-j, --jobs <N>` | 并行工作线程数 | `min(CPU核数, 8)` |
| `-R, --recursive` | 递归扫描子目录 | 关闭 |
| `--preserve-tree` | 输出时保留原目录层级 | 关闭 |
| `--name-template <t>` | 命名模板：`name`（原名）/ `date`（日期时间_原名）/ `index`（序号_原名） | `name` |
| `--normalize` / `--denoise` / `--trim-silence` | 人声响度均衡 / 降噪高通滤波 / 自动切除首尾静音 | 关闭 |
| `--speed <x>` | 倍速导出（如 `1.25` / `1.5` / `2.0`） | `1.0` |

## 作为 Node.js 库调用

```js
import fs from 'node:fs/promises';
import { decodeAudio, encodeAudioToSilk, mergeAudioFiles, shutdownSilkPool } from './src/index.mjs';

const silkBuf = await fs.readFile('./voice.amr');

// 1. 解码 SILK v3（或真 AMR）为 MP3
const mp3 = await decodeAudio(silkBuf, {
  filename: 'voice.amr',
  format: 'mp3',
  bitrate: '192k',
  normalize: true,
});
await fs.writeFile('./voice.mp3', mp3.data);

// 2. 反向编码 MP3 为微信/QQ 兼容 SILK
const encoded = await encodeAudioToSilk(mp3.data, {
  filename: 'voice.mp3',
  sampleRate: 24000,
  tencent: true,
});
await fs.writeFile('./reply.silk', encoded.data);

await shutdownSilkPool();
```

## 项目结构

```text
SilkWave/
├── 启动-SilkWave.bat              # Windows 一键独立应用窗口启动器（严格 CRLF）
├── silkwave.cmd                   # Windows CLI 快捷命令
├── bin/silk2mp3.mjs               # 命令行主入口
├── src/
│   ├── index.mjs                  # 公共 API 导出
│   ├── core/
│   │   ├── formats.mjs            # 魔数头嗅探、SILK 帧/时长解析、WAV 打包、波形峰值与命名模板
│   │   ├── ffmpeg.mjs             # FFmpeg 自动探测、管道转码与人声增强 DSP 滤镜链
│   │   ├── codec.mjs              # 统一解码 / 编码 / 多核并行合并管线
│   │   ├── silk-worker.mjs        # Worker Thread SILK WASM 执行器
│   │   ├── pool.mjs               # 多核 Worker 线程池与可中断并发队列
│   │   └── zip.mjs                # 零依赖 UTF-8 ZIP 打包器
│   └── server/
│       ├── index.mjs              # 本地安全 HTTP 服务、SSE 实时进度、A/B 试听与 LRU 缓存
│       └── native-dialog.mjs      # Windows 原生目录选择器与资源管理器联动
├── public/                        # SilkWave 前端工作台（零构建依赖）
├── tests/silk2mp3.test.mjs        # 端到端全量自动化测试套件
├── docs/screenshot-dark.png       # 工作台界面预览图
└── .github/workflows/ci.yml       # Linux + Windows 双平台 CI
```

## 安卓客户端（SilkWave Android）

仓库内 [`android/`](./android) 包含完整的原生 Android 客户端工程（Kotlin + `WebViewAssetLoader` + 离线 `silk-wasm` / `lamejs` + 安卓原生 `MediaCodec` / `MediaStore` / `FileProvider`），**APK 体积仅约 3~5 MB，100% 离线运行**：

- **一键直扫微信 / QQ 语音目录**：内置「扫微信语音」「扫 QQ 语音」「扫文件夹」快捷入口，自动预定位到 `MicroMsg` / `MobileQQ`（授权一次永久记住），采用 `DocumentsContract` 原生游标高速扫描 + 智能跳过图片/头像缓存 + 懒加载按需读取，扫数千条语音不卡顿不爆内存；同时支持 **「用 SilkWave 打开 / 分享到 SilkWave」**。
- 支持解码导出 `MP3`、`WAV`、`M4A (安卓硬件 AAC)`、`PCM`，以及反向编码微信/QQ 兼容 SILK、现场麦克风录音、多条语音按时间合并、人声响度均衡/降噪/不变调倍速。
- 转换结果通过 Android `MediaStore` 自动保存至 `Music/SilkWave/`（SILK/ZIP 存入 `Download/SilkWave/`），并支持一键调起系统分享发回微信/QQ。
- 每次推送更新后，[Build Android APK](https://github.com/colezy26/SilkWave/actions/workflows/android-apk.yml) 工作流会自动编译可直接安装的签名 APK。

## 测试

```bash
npm test
```

## 致谢与协议

- 灵感与格式兼容参考：[kn007/silk-v3-decoder](https://github.com/kn007/silk-v3-decoder)
- WebAssembly SILK v3 编解码内核：[idranme/silk-wasm](https://github.com/idranme/silk-wasm)
- 音频转码与 DSP 滤镜：[FFmpeg](https://ffmpeg.org/)
- 本项目源码采用 [MIT License](./LICENSE) 开源发布。
