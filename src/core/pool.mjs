import { Worker } from 'node:worker_threads';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKER_FILE = path.join(__dirname, 'silk-worker.mjs');

class SilkWorkerPool {
  constructor(maxWorkers = Math.max(2, Math.min(os.cpus().length, 8))) {
    this.maxWorkers = maxWorkers;
    this.workers = [];
    this.idleWorkers = [];
    this.queue = [];
    this.pending = new Map();
    this.nextId = 1;
  }

  _spawnWorker() {
    const worker = new Worker(WORKER_FILE);
    worker.unref();
    const slot = { worker, busy: false, currentTaskId: null };

    worker.on('message', (msg) => {
      const entry = this.pending.get(msg.id);
      if (entry) {
        this.pending.delete(msg.id);
        if (msg.ok) {
          entry.resolve({
            data: new Uint8Array(msg.data),
            duration: msg.duration,
          });
        } else {
          entry.reject(new Error(msg.error || 'SILK worker 处理失败'));
        }
      }
      slot.busy = false;
      slot.currentTaskId = null;
      this.idleWorkers.push(slot);
      this._drain();
    });

    worker.on('error', (err) => {
      this._handleWorkerFailure(slot, err);
    });

    worker.on('exit', (code) => {
      if (code !== 0) {
        this._handleWorkerFailure(slot, new Error(`SILK worker 异常退出 (code=${code})`));
      } else {
        this._removeSlot(slot);
      }
    });

    this.workers.push(slot);
    return slot;
  }

  _removeSlot(slot) {
    this.workers = this.workers.filter((s) => s !== slot);
    this.idleWorkers = this.idleWorkers.filter((s) => s !== slot);
  }

  _handleWorkerFailure(slot, err) {
    if (slot.currentTaskId != null) {
      const entry = this.pending.get(slot.currentTaskId);
      if (entry) {
        this.pending.delete(slot.currentTaskId);
        entry.reject(err);
      }
      slot.currentTaskId = null;
    }
    this._removeSlot(slot);
    this._drain();
  }

  _drain() {
    while (this.queue.length > 0) {
      let slot = this.idleWorkers.pop();
      if (!slot && this.workers.length < this.maxWorkers) {
        slot = this._spawnWorker();
      }
      if (!slot) return;

      const task = this.queue.shift();
      slot.busy = true;
      slot.currentTaskId = task.id;
      this.pending.set(task.id, { resolve: task.resolve, reject: task.reject });

      const copy = new Uint8Array(task.input.byteLength);
      copy.set(task.input);
      slot.worker.postMessage(
        {
          id: task.id,
          op: task.op,
          buffer: copy.buffer,
          sampleRate: task.sampleRate,
          tencent: task.tencent,
        },
        [copy.buffer]
      );
    }
  }

  exec(op, input, options = {}) {
    const bytes = input instanceof Uint8Array
      ? input
      : new Uint8Array(input.buffer ?? input, input.byteOffset ?? 0, input.byteLength ?? input.length);

    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      this.queue.push({
        id,
        op,
        input: bytes,
        sampleRate: options.sampleRate,
        tencent: options.tencent,
        resolve,
        reject,
      });
      this._drain();
    });
  }

  async shutdown() {
    const toTerminate = [...this.workers];
    this.workers = [];
    this.idleWorkers = [];
    for (const task of this.queue) {
      task.reject(new Error('Worker pool 已关闭'));
    }
    this.queue = [];
    for (const [, entry] of this.pending) {
      entry.reject(new Error('Worker pool 已关闭'));
    }
    this.pending.clear();
    await Promise.allSettled(toTerminate.map((s) => s.worker.terminate()));
  }

  stats() {
    return {
      cpuCores: os.cpus().length,
      maxWorkers: this.maxWorkers,
      activeWorkers: this.workers.length,
      busyWorkers: this.workers.filter((w) => w.busy).length,
      queued: this.queue.length,
    };
  }
}

let defaultPool = null;

export function getSilkPool() {
  if (!defaultPool) {
    defaultPool = new SilkWorkerPool();
  }
  return defaultPool;
}

export function runSilkDecode(input, sampleRate = 24000) {
  return getSilkPool().exec('decode', input, { sampleRate });
}

export function runSilkEncode(input, sampleRate = 24000, options = {}) {
  return getSilkPool().exec('encode', input, {
    sampleRate,
    tencent: options.tencent !== false,
  });
}

export async function shutdownSilkPool() {
  if (defaultPool) {
    await defaultPool.shutdown();
    defaultPool = null;
  }
}

/**
 * Run async tasks over an array with bounded concurrency, progress callback, and optional AbortSignal.
 */
export async function mapConcurrent(items, concurrency, fn, onProgress = null, signal = null) {
  const limit = Math.max(1, Math.min(32, Number(concurrency) || 4));
  const results = new Array(items.length);
  let cursor = 0;
  let completed = 0;

  async function workerLoop() {
    while (true) {
      if (signal?.aborted) break;
      const idx = cursor++;
      if (idx >= items.length) break;
      try {
        results[idx] = { ok: true, value: await fn(items[idx], idx) };
      } catch (err) {
        results[idx] = { ok: false, error: err };
      }
      completed += 1;
      if (onProgress) {
        onProgress(completed, items.length, idx, results[idx]);
      }
    }
  }

  const runners = Array.from({ length: Math.min(limit, items.length) }, () => workerLoop());
  await Promise.all(runners);
  return results;
}
