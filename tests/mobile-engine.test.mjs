import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

describe('SilkWave Android Offline Engine Tests', () => {
  let dsp;
  let engine;
  let sampleWav;

  before(async () => {
    await execFileAsync('node', [path.join(ROOT, 'scripts', 'sync-android-web.mjs')], { windowsHide: true });
    const wwwDir = path.join(ROOT, 'android', 'app', 'src', 'main', 'assets', 'www');
    dsp = await import(pathToFileURL(path.join(wwwDir, 'dsp.mjs')).href);
    engine = await import(pathToFileURL(path.join(wwwDir, 'engine.mjs')).href);

    const pcm = new Int16Array(24000);
    for (let i = 0; i < pcm.length; i++) {
      const env = Math.min(1, i / 400, (pcm.length - i) / 400);
      pcm[i] = Math.round(Math.sin((2 * Math.PI * 440 * i) / 24000) * 18000 * env);
    }
    sampleWav = dsp.pcmToWavBytes(dsp.int16ToPcmBytes(pcm), 24000, 1);
  });

  it('encodes WAV to both Tencent and Standard SILK v3 offline', async () => {
    const tencent = await engine.encodeTrackOffline(sampleWav, { filename: 'note.wav', tencent: true, ext: 'slk' });
    assert.equal(tencent.data[0], 0x02);
    assert.equal(dsp.inspectAudioHeader(tencent.data, 'note.slk').kind, 'tencent-silk');
    assert.ok(tencent.durationMs >= 900 && tencent.durationMs <= 1200);

    const std = await engine.encodeTrackOffline(sampleWav, { filename: 'note.wav', tencent: false, ext: 'silk' });
    assert.equal(dsp.inspectAudioHeader(std.data, 'note.silk').kind, 'standard-silk');
    assert.equal(std.data[std.data.length - 2], 0xff);
    assert.equal(std.data[std.data.length - 1], 0xff);
  });

  it('decodes SILK to MP3, WAV, and PCM offline with DSP enhancement & WSOLA speed', async () => {
    const enc = await engine.encodeTrackOffline(sampleWav, { filename: 'voice.wav', tencent: true });

    const mp3 = await engine.decodeTrackOffline(enc.data, {
      filename: 'voice.amr',
      format: 'mp3',
      bitrate: '192k',
      normalize: true,
      denoise: true,
      trimSilence: true,
      speed: 1.5,
    });
    assert.equal(dsp.inspectAudioHeader(mp3.data, 'voice.mp3').kind, 'mp3');
    assert.ok(mp3.durationMs >= 550 && mp3.durationMs <= 800, `Unexpected WSOLA duration ${mp3.durationMs}ms`);
    assert.equal(mp3.peaks.length, 56);

    const wav = await engine.decodeTrackOffline(enc.data, { filename: 'voice.amr', format: 'wav', channels: 2 });
    assert.equal(dsp.inspectAudioHeader(wav.data, 'voice.wav').kind, 'wav');

    const pcm = await engine.decodeTrackOffline(enc.data, { filename: 'voice.amr', format: 'pcm' });
    assert.ok(pcm.data.length >= 44000);
  });

  it('merges mixed SILK and WAV clips offline into MP3 with silence gap', async () => {
    const enc = await engine.encodeTrackOffline(sampleWav, { filename: 'p1.wav', tencent: true });
    const merged = await engine.mergeTracksOffline(
      [
        { filename: 'p1.amr', bytes: enc.data },
        { filename: 'p2.wav', bytes: sampleWav },
      ],
      { format: 'mp3', gapMs: 300, bitrate: '128k' }
    );
    assert.equal(merged.trackCount, 2);
    assert.equal(dsp.inspectAudioHeader(merged.data, 'merged.mp3').kind, 'mp3');
    assert.ok(merged.durationMs >= 2100 && merged.durationMs <= 2600);
  });

  it('builds UTF-8 ZIP archives purely with Uint8Array', () => {
    const zip = dsp.createZipUint8([
      { name: '微信语音_01.mp3', data: new Uint8Array([1, 2, 3, 4]) },
      { name: '微信语音_01.mp3', data: new Uint8Array([5, 6, 7, 8]) },
    ]);
    const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
    assert.equal(view.getUint32(0, true), 0x04034b50);
    assert.equal(view.getUint32(zip.length - 22, true), 0x06054b50);
  });
});
