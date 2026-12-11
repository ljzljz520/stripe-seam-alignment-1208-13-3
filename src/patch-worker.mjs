// 余布补裁批量搜索 worker：只收场景常量与分片下标区间，按需重建该段余料再搜索。
import { parentPort } from 'node:worker_threads';
import { generateSegments, searchPatchNative } from './remnant.mjs';

parentPort.on('message', (msg) => {
  const { id, scenario, start, end } = msg;
  const segmentSlice = generateSegments(scenario.spec, start, end);
  const ids = searchPatchNative({
    ...scenario,
    retainedPhase: scenario.retainedPhase,
    segments: segmentSlice,
  });
  parentPort.postMessage({ id, ids });
});
