// 余布补裁搜索池：常驻 worker 按连续下标分片并行搜索。
//
// 只发送场景常量与分片区间，worker 按 spec 只重建本分片的余料段（每个下标由
// seed 独立派生，故任意分片可单独重建）。主进程按分片起点顺序拼接，保持原序。
// 常驻池让 worker 启动与模块加载不计入逐卷搜索耗时。

import { Worker } from 'node:worker_threads';
import { searchPatchNative, generateSegments } from './remnant.mjs';

export { searchPatchNative, searchPatchReference, generateSegments } from './remnant.mjs';

export class PatchSearchPool {
  constructor(workers = 2) {
    this.workerCount = Math.max(1, workers);
    this.workers = [];
    this.pending = new Map();
    this.nextId = 1;
  }

  async start() {
    if (this.workers.length || this.workerCount <= 1) return this;
    const url = new URL('./patch-worker.mjs', import.meta.url);
    for (let w = 0; w < this.workerCount; w++) {
      const worker = new Worker(url);
      worker.on('message', (msg) => {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(msg.error));
        else entry.resolve(msg.ids);
      });
      worker.on('error', (err) => {
        for (const entry of this.pending.values()) entry.reject(err);
        this.pending.clear();
      });
      this.workers.push(worker);
    }
    return this;
  }

  async search(scenario) {
    if (this.workerCount <= 1) {
      return { ids: searchPatchNative(scenario), segmentsScanned: scenario.segments.length, workers: 1 };
    }
    if (!this.workers.length) await this.start();

    const total = scenario.segments.length;
    const shardSize = Math.ceil(total / this.workerCount);
    const { segments: _omit, ...scenarioConst } = scenario;
    void _omit;

    const tasks = [];
    for (let w = 0; w < this.workerCount; w++) {
      const start = w * shardSize;
      if (start >= total) break;
      const end = Math.min(total, start + shardSize);
      const id = this.nextId++;
      const worker = this.workers[w % this.workers.length];
      const promise = new Promise((resolve, reject) => {
        this.pending.set(id, { resolve, reject });
      });
      worker.postMessage({ id, scenario: scenarioConst, start, end });
      tasks.push(promise.then((ids) => ({ start, ids })));
    }

    const parts = await Promise.all(tasks);
    parts.sort((a, b) => a.start - b.start);
    const ids = [];
    for (const part of parts) ids.push(...part.ids);
    return { ids, segmentsScanned: total, workers: this.workers.length };
  }

  async close() {
    await Promise.all(this.workers.map((w) => w.terminate().catch(() => {})));
    this.workers = [];
    this.pending.clear();
  }
}

/** 一次性便利封装：起池、搜索、收池。批量多卷请改用 PatchSearchPool 复用。 */
export async function searchPatchPool(scenario, options = {}) {
  const pool = new PatchSearchPool(options.workers ?? 2);
  await pool.start();
  try {
    return await pool.search(scenario);
  } finally {
    await pool.close();
  }
}
