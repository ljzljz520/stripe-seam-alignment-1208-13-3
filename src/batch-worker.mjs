// 批查询 worker：处理一个连续分片，逐摆位走原生宽相批查询内核。
import { parentPort } from 'node:worker_threads';
import { buildPairs } from './fixtures.mjs';
import { evaluateBatchOne } from './batch-kernel.mjs';

const pairs = buildPairs();

parentPort.on('message', (msg) => {
  const { id, placements } = msg;
  const results = new Array(placements.length);
  for (let i = 0; i < placements.length; i++) {
    const pl = placements[i];
    results[i] = evaluateBatchOne(pairs[pl.pair], pl);
  }
  parentPort.postMessage({ id, results });
});
