// 参照实现：逐条条纹线求交（朴素 O(nA*nB) 双重循环，无空间剪枝、单线程）。
// 作为核对口径的“ ground-truth 枚举器”，与原生批查询在同一 60000 摆位序列上比对。

import { segmentIntersect } from './geom.mjs';
import { buildScene, finalizeResult } from './eval.mjs';

function canonicalSort(crossings) {
  crossings.sort((p, q) => p.ai - q.ai || p.bi - q.bi);
  return crossings;
}

/** 单个摆位的逐条参照求交。 */
export function evaluateReference(pair, placement, options = {}) {
  const scene = buildScene(pair, placement);
  const crossings = [];
  for (let ia = 0; ia < scene.a.length; ia++) {
    const sa = scene.a[ia];
    for (let ib = 0; ib < scene.b.length; ib++) {
      const sb = scene.b[ib];
      const hit = segmentIntersect(sa, sb);
      if (hit) {
        crossings.push({
          ai: ia,
          bi: ib,
          a: sa.id,
          b: sb.id,
          x: hit.x,
          y: hit.y,
          collinear: hit.collinear === true,
        });
      }
    }
  }
  canonicalSort(crossings);
  return finalizeResult(pair, placement, scene, crossings, options);
}

/** 按输入顺序逐个摆位运行参照版，返回与序列等长、同序的结果数组。 */
export function runReference(placements, pairs, onProgress = null) {
  const results = new Array(placements.length);
  for (let i = 0; i < placements.length; i++) {
    const pl = placements[i];
    results[i] = evaluateReference(pairs[pl.pair], pl);
    if (onProgress && (i & 4095) === 0) onProgress(i, placements.length);
  }
  if (onProgress) onProgress(placements.length, placements.length);
  return results;
}
