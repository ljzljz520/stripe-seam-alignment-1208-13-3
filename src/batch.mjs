// 原生批查询调度：把 60000 个摆位按连续分片交给 4 个 worker（四核口径），
// worker 内走 batch-kernel 的包围盒宽相批查询；主进程按分片起始位置回填，
// 结果严格保持输入顺序。
import { Worker } from 'node:worker_threads';
import { evaluateBatchOne } from './batch-kernel.mjs';

export { evaluateBatchOne, enumerateBatch } from './batch-kernel.mjs';

export async function runBatch(placements, pairs, options = {}) {
  const workerCount = Math.max(1, options.workers ?? 4);

  if (workerCount === 1) {
    return placements.map((pl) => evaluateBatchOne(pairs[pl.pair], pl));
  }

  const shardSize = Math.ceil(placements.length / workerCount);
  const shards = [];
  for (let w = 0; w < workerCount; w++) {
    const start = w * shardSize;
    if (start >= placements.length) break;
    const end = Math.min(placements.length, start + shardSize);
    shards.push({ start, placements: placements.slice(start, end) });
  }

  const workerURL = new URL('./batch-worker.mjs', import.meta.url);
  const workers = shards.map(() => new Worker(workerURL));

  try {
    const tasks = shards.map((shard, w) => {
      const worker = workers[w];
      return new Promise((resolve, reject) => {
        worker.once('message', (msg) => resolve({ start: shard.start, results: msg.results }));
        worker.once('error', reject);
        worker.postMessage({ id: w, placements: shard.placements });
      });
    });
    const parts = await Promise.all(tasks);
    const ordered = new Array(placements.length);
    for (const part of parts) {
      for (let j = 0; j < part.results.length; j++) {
        ordered[part.start + j] = part.results[j];
      }
    }
    return ordered;
  } finally {
    await Promise.all(workers.map((w) => w.terminate().catch(() => {})));
  }
}
