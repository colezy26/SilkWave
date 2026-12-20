import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import {
  pcmToWavBuffer,
  inspectAudioHeader,
  parseSilkFrames,
  decodeAudio,
  decodeToPreviewWav,
  encodeAudioToSilk,
  mergeAudioFiles,
  detectFfmpeg,
  createZipBuffer,
  formatOutputFilename,
  mapConcurrent,
  shutdownSilkPool,
} from '../src/index.mjs';
import { startServer } from '../src/server/index.mjs';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.resolve(__dirname, '..', 'bin', 'silk2mp3.mjs');

function generateTestPcm(durationSec = 1.0, sampleRate = 24000, freqHz = 440) {
  const count = Math.round(durationSec * sampleRate);
  const pcm = Buffer.alloc(count * 2);
  for (let i = 0; i < count; i++) {
    const env = Math.min(1, i / 400, (count - i) / 400);
    const s = (Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * 0.65 +
               Math.sin((2 * Math.PI * freqHz * 1.5 * i) / sampleRate) * 0.25) * env;
    pcm.writeInt16LE(Math.round(s * 24000), i * 2);
  }
  return pcm;
}

describe('SilkWave Core & End-to-End Tests', () => {
  const samplePcm = generateTestPcm(1.0, 24000, 440);
  const sampleWav = pcmToWavBuffer(samplePcm, 24000, 1, 16);
  let tencentSilk;
  let standardSilk;

  after(async () => {
    await shutdownSilkPool();
  });

  it('detects system FFmpeg cleanly', async () => {
    const ff = await detectFfmpeg(true);
    assert.equal(ff.available, true, 'FFmpeg should be available on this machine');
    assert.ok(ff.version && ff.version.length > 0);
  });

  it('encodes WAV to both Tencent SILK (0x02) and Standard Skype SILK (+0xFFFF)', async () => {
    const resTencent = await encodeAudioToSilk(sampleWav, {
      filename: 'chime.wav',
      sampleRate: 24000,
      tencent: true,
      ext: 'slk',
      includePeaks: true,
    });
    assert.equal(resTencent.data[0], 0x02);
    assert.equal(resTencent.data.subarray(1, 10).toString('ascii'), '#!SILK_V3');
    assert.notEqual(resTencent.data.readUInt16LE(resTencent.data.length - 2), 0xffff);
    assert.ok(resTencent.durationMs >= 900 && resTencent.durationMs <= 1200);
    assert.equal(resTencent.peaks.length, 48);
    tencentSilk = resTencent.data;

    const resStd = await encodeAudioToSilk(sampleWav, {
      filename: 'chime.wav',
      sampleRate: 24000,
      tencent: false,
      ext: 'silk',
    });
    assert.equal(resStd.data.subarray(0, 9).toString('ascii'), '#!SILK_V3');
    assert.equal(resStd.data.readUInt16LE(resStd.data.length - 2), 0xffff);
    standardSilk = resStd.data;
  });

  it('accurately inspects real magic headers and frame durations', () => {
    const tInfo = inspectAudioHeader(tencentSilk, 'wechat_msg.amr');
    assert.equal(tInfo.kind, 'tencent-silk');
    assert.equal(tInfo.isSilk, true);
    assert.equal(tInfo.isTencent, true);
    assert.ok(tInfo.durationMs >= 950 && tInfo.durationMs <= 1150);

    const sInfo = inspectAudioHeader(standardSilk, 'skype.silk');
    assert.equal(sInfo.kind, 'standard-silk');
    assert.equal(sInfo.isSilk, true);
    assert.equal(sInfo.isTencent, false);
    assert.equal(sInfo.hasTrailer, true);
    assert.equal(parseSilkFrames(standardSilk).frames, parseSilkFrames(tencentSilk).frames);

    // Offset-prefixed quirky capture
    const prefixed = Buffer.concat([Buffer.from([0x00, 0x01, 0x02]), standardSilk]);
    const pInfo = inspectAudioHeader(prefixed, 'weird_capture');
    assert.equal(pInfo.isSilk, true);
    assert.equal(pInfo.silkOffset, 3);

    const wInfo = inspectAudioHeader(sampleWav, 'voice.wav');
    assert.equal(wInfo.kind, 'wav');
    assert.equal(wInfo.isSilk, false);
    assert.equal(wInfo.durationMs, 1000);
  });

  it('decodes BOTH Tencent SILK and Standard Skype SILK into WAV, PCM, MP3, M4A, OGG, FLAC', async () => {
    // 1. Native zero-FFmpeg WAV from Tencent SILK
    const wavOut = await decodeAudio(tencentSilk, { filename: 'a.amr', format: 'wav', includePeaks: true });
    assert.equal(wavOut.data.subarray(0, 4).toString('ascii'), 'RIFF');
    assert.equal(wavOut.data.subarray(8, 12).toString('ascii'), 'WAVE');
    assert.equal(wavOut.usedFallback, false);
    assert.ok(wavOut.peaks.length === 48);

    // 2. Standard Skype SILK (no 0x02, with 0xFFFF) -> MP3
    const mp3Out = await decodeAudio(standardSilk, { filename: 'b.silk', format: 'mp3', bitrate: '192k' });
    assert.ok(mp3Out.data.length > 5000);
    assert.equal(inspectAudioHeader(mp3Out.data, 'b.mp3').kind, 'mp3');

    // 3. M4A (AAC faststart via temp file), OGG (Opus), FLAC, PCM
    const m4aOut = await decodeAudio(tencentSilk, { filename: 'a.slk', format: 'm4a', bitrate: '128k' });
    assert.equal(inspectAudioHeader(m4aOut.data, 'a.m4a').kind, 'm4a');

    const oggOut = await decodeAudio(tencentSilk, { filename: 'a.slk', format: 'ogg', bitrate: '96k' });
    assert.equal(inspectAudioHeader(oggOut.data, 'a.ogg').kind, 'ogg');

    const flacOut = await decodeAudio(tencentSilk, { filename: 'a.slk', format: 'flac' });
    assert.equal(inspectAudioHeader(flacOut.data, 'a.flac').kind, 'flac');

    const pcmOut = await decodeAudio(tencentSilk, { filename: 'a.slk', format: 'pcm' });
    assert.ok(pcmOut.data.length >= 44000);
  });

  it('gracefully falls back to FFmpeg for genuine non-SILK AMR-NB files', async () => {
    // Build a valid 1-second AMR-NB stream directly (#!AMR\n + 50 mode-0 frames of 13 bytes)
    // so this test passes on any FFmpeg build even without libopencore_amrnb encoder.
    const amrHeader = Buffer.from('#!AMR\n', 'ascii');
    const amrFrame = Buffer.alloc(13);
    amrFrame[0] = 0x04; // Mode 0 (4.75 kbps), Q=1 (good frame)
    const realAmrBytes = Buffer.concat([amrHeader, ...Array.from({ length: 50 }, () => amrFrame)]);

    const amrInfo = inspectAudioHeader(realAmrBytes, 'real_voice.amr');
    assert.equal(amrInfo.kind, 'amr-nb');
    assert.equal(amrInfo.isSilk, false);

    const decodedMp3 = await decodeAudio(realAmrBytes, { filename: 'real_voice.amr', format: 'mp3' });
    assert.equal(decodedMp3.usedFallback, true);
    assert.equal(inspectAudioHeader(decodedMp3.data, 'real_voice.mp3').kind, 'mp3');
  });

  it('applies voice enhancement filters (normalize, denoise, speed) cleanly', async () => {
    const enhanced = await decodeAudio(tencentSilk, {
      filename: 'quiet.amr',
      format: 'mp3',
      normalize: true,
      denoise: true,
      speed: 1.5,
    });
    assert.equal(inspectAudioHeader(enhanced.data, 'quiet.mp3').kind, 'mp3');
    assert.ok(enhanced.durationMs < 850, `Expected sped-up duration < 850ms, got ${enhanced.durationMs}`);
  });

  it('merges multiple mixed SILK & WAV clips with configurable silence gap', async () => {
    const merged = await mergeAudioFiles(
      [
        { filename: 'part1.amr', buffer: tencentSilk },
        { filename: 'part2.silk', buffer: standardSilk },
        { filename: 'part3.wav', buffer: sampleWav },
      ],
      { format: 'wav', gapMs: 300, sampleRate: 24000 }
    );
    assert.equal(merged.trackCount, 3);
    assert.equal(inspectAudioHeader(merged.data, 'merged.wav').kind, 'wav');
    // ~3.0s audio + 2 * 0.3s gaps = ~3.6s
    assert.ok(merged.durationMs >= 3300 && merged.durationMs <= 4000, `Unexpected merged duration ${merged.durationMs}ms`);
  });

  it('processes batch decode in parallel across worker pool', async () => {
    const inputs = Array.from({ length: 8 }, (_, i) => ({
      name: `batch_${i}.amr`,
      data: i % 2 === 0 ? tencentSilk : standardSilk,
    }));
    const results = await mapConcurrent(inputs, 4, (item) =>
      decodeAudio(item.data, { filename: item.name, format: 'wav' })
    );
    assert.equal(results.length, 8);
    assert.ok(results.every((r) => r.ok && r.value.data.length > 40000));
  });

  it('builds valid UTF-8 ZIP archive with Chinese filenames', () => {
    const zip = createZipBuffer([
      { name: '微信语音_01.mp3', data: Buffer.from('hello-mp3-1') },
      { name: '子目录/微信语音_02.wav', data: Buffer.from('hello-wav-2') },
    ]);
    assert.equal(zip.readUInt32LE(0), 0x04034b50); // Local File Header
    assert.equal(zip.readUInt32LE(zip.length - 22), 0x06054b50); // EOCD
    assert.ok(zip.includes(Buffer.from('微信语音_01.mp3', 'utf8')));
  });

  it('serves complete HTTP API workflow (upload, preview Range, convert, merge, zip, scan-dir)', async () => {
    const srv = await startServer({ port: 0 });
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'silk2mp3-api-test-'));
    const outDir = path.join(tmpDir, 'out');
    const scanDir = path.join(tmpDir, 'scan');
    await fs.mkdir(scanDir, { recursive: true });
    await fs.writeFile(path.join(scanDir, 'msg_中文.amr'), tencentSilk);

    try {
      // 1. Status
      const statusRes = await fetch(`${srv.url}/api/status`);
      assert.equal(statusRes.status, 200);
      const status = await statusRes.json();
      assert.equal(status.silkWasm, true);
      assert.equal(status.ffmpeg.available, true);

      // 2. Upload binary track
      const upRes = await fetch(`${srv.url}/api/tracks/upload`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-Filename': encodeURIComponent('测试语音.slk'),
        },
        body: standardSilk,
      });
      assert.equal(upRes.status, 201);
      const { track: t1 } = await upRes.json();
      assert.equal(t1.sourceInfo.kind, 'standard-silk');

      // 3. Scan local dir
      const scanRes = await fetch(`${srv.url}/api/tracks/scan-dir`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dirPath: scanDir, recursive: true }),
      });
      const scanData = await scanRes.json();
      assert.equal(scanData.count, 1);
      const t2 = scanData.added[0];
      assert.equal(t2.sourceInfo.kind, 'tencent-silk');

      // 4. Instant WAV preview + HTTP Range support
      const prevRes = await fetch(`${srv.url}/api/tracks/${t1.id}/preview`, {
        headers: { Range: 'bytes=0-1023' },
      });
      assert.equal(prevRes.status, 206);
      assert.equal(prevRes.headers.get('content-type'), 'audio/wav');
      const prevChunk = Buffer.from(await prevRes.arrayBuffer());
      assert.equal(prevChunk.length, 1024);
      assert.equal(prevChunk.subarray(0, 4).toString('ascii'), 'RIFF');

      // 5. Batch convert with disk save
      const convRes = await fetch(`${srv.url}/api/convert`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: 'decode',
          format: 'mp3',
          bitrate: '128k',
          saveToDisk: true,
          outputDir: outDir,
          trackIds: [t1.id, t2.id],
        }),
      });
      assert.equal(convRes.status, 200);
      const summary = await convRes.json();
      assert.equal(summary.okCount, 2);
      assert.equal(summary.failCount, 0);
      const savedFiles = await fs.readdir(outDir);
      assert.equal(savedFiles.length, 2);

      // 6. Download single converted track
      const dlRes = await fetch(`${srv.url}/api/tracks/${t1.id}/download`);
      assert.equal(dlRes.status, 200);
      const mp3Bytes = Buffer.from(await dlRes.arrayBuffer());
      assert.equal(inspectAudioHeader(mp3Bytes, 'out.mp3').kind, 'mp3');

      // 7. Download ZIP
      const zipRes = await fetch(`${srv.url}/api/download-zip`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(zipRes.status, 200);
      const zipBuf = Buffer.from(await zipRes.arrayBuffer());
      assert.equal(zipBuf.readUInt32LE(0), 0x04034b50);

      // 8. Merge endpoint
      const mergeRes = await fetch(`${srv.url}/api/merge`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          trackIds: [t1.id, t2.id],
          format: 'mp3',
          gapMs: 250,
          outputName: 'chat_merged',
        }),
      });
      assert.equal(mergeRes.status, 200);
      const mergeData = await mergeRes.json();
      assert.equal(mergeData.trackCount, 2);
      assert.equal(mergeData.outputName, 'chat_merged.mp3');

      const mergedDl = await fetch(`${srv.url}/api/merged/${mergeData.id}/download`);
      assert.equal(mergedDl.status, 200);
      assert.ok((await mergedDl.arrayBuffer()).byteLength > 5000);
    } finally {
      await srv.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('executes CLI info, decode, encode, and merge commands end-to-end', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'silk2mp3-cli-test-'));
    try {
      const inWav = path.join(tmpDir, 'input.wav');
      const silkOutDir = path.join(tmpDir, 'silks');
      const mp3OutDir = path.join(tmpDir, 'mp3s');
      const mergedOut = path.join(tmpDir, 'combined.mp3');
      await fs.writeFile(inWav, sampleWav);

      // Encode via CLI
      const enc = await execFileAsync('node', [CLI_PATH, 'encode', inWav, '--ext', 'slk', '-o', silkOutDir], {
        windowsHide: true,
      });
      assert.match(enc.stdout, /成功 1 个/);
      const slkFile = path.join(silkOutDir, 'input.slk');

      // Info via CLI
      const info = await execFileAsync('node', [CLI_PATH, 'info', slkFile], { windowsHide: true });
      assert.match(info.stdout, /tencent-silk/);

      // Decode via CLI
      const dec = await execFileAsync('node', [CLI_PATH, 'decode', slkFile, '-f', 'mp3', '--normalize', '-o', mp3OutDir], {
        windowsHide: true,
      });
      assert.match(dec.stdout, /成功 1 个/);
      const mp3Buf = await fs.readFile(path.join(mp3OutDir, 'input.mp3'));
      assert.equal(inspectAudioHeader(mp3Buf, 'input.mp3').kind, 'mp3');

      // Merge via CLI
      const mrg = await execFileAsync('node', [CLI_PATH, 'merge', slkFile, inWav, '--gap', '200', '-o', mergedOut], {
        windowsHide: true,
      });
      assert.match(mrg.stdout, /已合并 2 条语音/);
      const mergedBuf = await fs.readFile(mergedOut);
      assert.equal(inspectAudioHeader(mergedBuf, 'combined.mp3').kind, 'mp3');

      // CLI --name-template date
      const dateOutDir = path.join(tmpDir, 'dated');
      await execFileAsync('node', [CLI_PATH, 'decode', slkFile, '-f', 'wav', '--name-template', 'date', '-o', dateOutDir], {
        windowsHide: true,
      });
      const datedFiles = await fs.readdir(dateOutDir);
      assert.equal(datedFiles.length, 1);
      assert.match(datedFiles[0], /^\d{8}_\d{6}_input\.wav$/);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('supports naming templates, scan dedup + 0-byte filtering, collision guard, A/B preview, and abortable batches', async () => {
    // 1. Naming templates
    const fixedTs = new Date(2026, 11, 20, 19, 30, 15).getTime();
    assert.equal(formatOutputFilename('040cc8cf.amr', 'mp3', { template: 'name', mtimeMs: fixedTs }), '040cc8cf.mp3');
    assert.equal(formatOutputFilename('040cc8cf.amr', 'mp3', { template: 'date', mtimeMs: fixedTs }), '20261220_193015_040cc8cf.mp3');
    assert.equal(formatOutputFilename('040cc8cf.amr', 'mp3', { template: 'index', index: 4 }), '0005_040cc8cf.mp3');

    // 2. Abortable mapConcurrent
    const ac = new AbortController();
    let executed = 0;
    await mapConcurrent([1, 2, 3, 4, 5, 6], 1, async () => {
      executed += 1;
      if (executed === 2) ac.abort();
      await new Promise((r) => setTimeout(r, 15));
    }, null, ac.signal);
    assert.equal(executed, 2);

    // 3. Server scan dedup, 0-byte skipping, collision protection, and disk-backed A/B preview
    const srv = await startServer({ port: 0 });
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'silk2mp3-v21-test-'));
    const scanRoot = path.join(tmpDir, 'wechat');
    const subA = path.join(scanRoot, 'a');
    const subB = path.join(scanRoot, 'b');
    const outDir = path.join(tmpDir, 'flat_out');
    await fs.mkdir(subA, { recursive: true });
    await fs.mkdir(subB, { recursive: true });
    await fs.writeFile(path.join(scanRoot, 'just'), Buffer.alloc(0));
    await fs.writeFile(path.join(scanRoot, '.migration_switch'), Buffer.alloc(0));
    await fs.writeFile(path.join(subA, 'same.amr'), tencentSilk);
    await fs.writeFile(path.join(subB, 'same.amr'), standardSilk);

    try {
      // First scan skips 2 empty files, imports 2 real tracks
      const s1 = await (await fetch(`${srv.url}/api/tracks/scan-dir`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dirPath: scanRoot, recursive: true }),
      })).json();
      assert.equal(s1.count, 2);
      assert.equal(s1.skippedEmpty, 2);
      assert.ok(s1.added[0].mtimeMs > 0);

      // Re-scanning same folder deduplicates both tracks cleanly
      const s2 = await (await fetch(`${srv.url}/api/tracks/scan-dir`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dirPath: scanRoot, recursive: true }),
      })).json();
      assert.equal(s2.count, 0);
      assert.equal(s2.skippedDuplicates, 2);

      // Flatten into outDir with collision protection (`same.mp3` & `same_2.mp3`)
      const conv = await (await fetch(`${srv.url}/api/convert`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: 'decode',
          format: 'mp3',
          saveToDisk: true,
          preserveTree: false,
          outputDir: outDir,
          nameTemplate: 'name',
        }),
      })).json();
      assert.equal(conv.okCount, 2);
      const flatFiles = (await fs.readdir(outDir)).sort();
      assert.deepEqual(flatFiles, ['same.mp3', 'same_2.mp3']);

      // Verify disk-backed A/B output preview & ZIP work even after outputBuffer was freed from RAM
      const id0 = s1.added[0].id;
      const abRes = await fetch(`${srv.url}/api/tracks/${id0}/preview?source=output`);
      assert.equal(abRes.status, 200);
      assert.equal(abRes.headers.get('content-type'), 'audio/mpeg');
      assert.ok((await abRes.arrayBuffer()).byteLength > 5000);

      const zipRes = await fetch(`${srv.url}/api/download-zip`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(zipRes.status, 200);
      assert.ok((await zipRes.arrayBuffer()).byteLength > 10000);

      // Verify CSRF cross-origin protection rejects untrusted origins
      const csrfRes = await fetch(`${srv.url}/api/tracks/clear`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://evil.example.com',
        },
        body: JSON.stringify({ scope: 'all' }),
      });
      assert.equal(csrfRes.status, 403);
    } finally {
      await srv.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
