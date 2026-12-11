// 原生批查询内核：y 区间扫描宽相 + 包围盒/x 窄预筛 + 共享求交原语。
//
// 宽相严格无损：两线段相交则其轴对齐包围盒必相交，故 y 区间重叠与 x 包围盒
// 检查是必要条件；这里先把 R 片条纹按包围盒 y0 排序，对每条 A 条纹用二分
// 取 y 区间重叠的前缀候选，再做 x 包围盒与精确线段求交。候选数近似与条纹数
// 线性相关，避免逐条全配对的 O(nA*nB)。并行分片由 batch.mjs 的 worker 池承担。

import { segmentIntersect } from './geom.mjs';
import { buildScene, finalizeResult } from './eval.mjs';

function fillBounds(segments, b) {
  for (let i = 0; i < segments.length; i++) {
    const s = segments[i];
    b.x0[i] = Math.min(s.ax, s.bx);
    b.x1[i] = Math.max(s.ax, s.bx);
    b.y0[i] = Math.min(s.ay, s.by);
    b.y1[i] = Math.max(s.ay, s.by);
  }
}

/** 批量枚举一个场景内全部跨片条纹相交对，按 (ai, bi) 规范排序。 */
export function enumerateBatch(scene) {
  const A = scene.a;
  const B = scene.b;
  const nA = A.length;
  const nB = B.length;

  const ax0 = new Float64Array(nA), ax1 = new Float64Array(nA);
  const ay0 = new Float64Array(nA), ay1 = new Float64Array(nA);
  const bx0 = new Float64Array(nB), bx1 = new Float64Array(nB);
  const by0 = new Float64Array(nB), by1 = new Float64Array(nB);
  fillBounds(A, { x0: ax0, x1: ax1, y0: ay0, y1: ay1 });
  fillBounds(B, { x0: bx0, x1: bx1, y0: by0, y1: by1 });

  const orderB = Array.from({ length: nB }, (_, i) => i);
  orderB.sort((i, j) => by0[i] - by0[j] || i - j);

  const crossings = [];
  for (let ia = 0; ia < nA; ia++) {
    // 排序后满足 by0 <= ay1[ia] 的 B 条纹构成前缀；二分求其长度。
    let lo = 0;
    let hi = nB;
    const aY1 = ay1[ia];
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (by0[orderB[mid]] <= aY1) lo = mid + 1;
      else hi = mid;
    }
    const prefixEnd = lo;
    const aX0 = ax0[ia], aX1 = ax1[ia], aY0 = ay0[ia];
    const sa = A[ia];

    for (let p = 0; p < prefixEnd; p++) {
      const ib = orderB[p];
      if (by1[ib] < aY0) continue; // y 区间不重叠
      if (aX1 < bx0[ib] || bx1[ib] < aX0) continue; // x 包围盒不重叠
      const hit = segmentIntersect(sa, B[ib]);
      if (hit) {
        crossings.push({
          ai: ia,
          bi: ib,
          a: sa.id,
          b: B[ib].id,
          x: hit.x,
          y: hit.y,
          collinear: hit.collinear === true,
        });
      }
    }
  }

  crossings.sort((p, q) => p.ai - q.ai || p.bi - q.bi);
  return crossings;
}

/** 单摆位原生批查询路径（操作台实时查询与验收测量共用）。 */
export function evaluateBatchOne(pair, placement, options = {}) {
  const scene = buildScene(pair, placement);
  const crossings = enumerateBatch(scene);
  return finalizeResult(pair, placement, scene, crossings, options);
}
