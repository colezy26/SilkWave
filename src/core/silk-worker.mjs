import { parentPort } from 'node:worker_threads';
import { decode, encode } from 'silk-wasm';
import { normalizeSilkForDecode, formatEncodedSilk } from './formats.mjs';

if (!parentPort) {
  throw new Error('silk-worker.mjs must be launched as a worker thread');
}

parentPort.on('message', async (msg) => {
  const { id, op, buffer, sampleRate, tencent } = msg;
  try {
    const input = new Uint8Array(buffer);
    if (op === 'decode') {
      const normalized = normalizeSilkForDecode(input);
      const res = await decode(normalized, sampleRate || 24000);
      const out = Uint8Array.from(res.data);
      parentPort.postMessage(
        { id, ok: true, data: out.buffer, duration: res.duration },
        [out.buffer]
      );
    } else if (op === 'encode') {
      const res = await encode(input, sampleRate ?? 24000);
      const formatted = formatEncodedSilk(res.data, { tencent: tencent !== false });
      const out = Uint8Array.from(formatted);
      parentPort.postMessage(
        { id, ok: true, data: out.buffer, duration: res.duration },
        [out.buffer]
      );
    } else {
      throw new Error(`Unknown worker op: ${op}`);
    }
  } catch (err) {
    parentPort.postMessage({
      id,
      ok: false,
      error: err?.message || String(err),
    });
  }
});
