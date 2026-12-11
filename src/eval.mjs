// 共享评估层：两种求交引擎只负责“枚举条纹相交对”，
// 场景变换、缝线对齐度量、对花残差与能否缝合的结论全部在此统一计算。

import {
  segmentDistance,
  transformSegment,
  transformPoint,
  makeTransform,
  mulberry32,
  round2,
  DEG,
} from './geom.mjs';
import { seamPose } from './fixtures.mjs';

export const TOL = Object.freeze({
  seamGapMM: 0.2, // 两条缝线的法向间距上限
  seamAngleDeg: 0.08, // 缝线方向夹角上限
  seamAlongMM: 0.5, // 缝线起点沿缝线方向的错位上限
  overlapRatio: 0.99, // 缝线段投影重叠比例
  stripeAlignMM: 0.5, // 同序号条纹在缝线处的交点残差上限
  physicalReadMM: 0.15, // 计算交点与实物样片读数的允许误差
});

export function buildScene(pair, pose) {
  const tA = makeTransform({ x: 0, y: 0, theta: 0 });
  const tR = makeTransform(pose);
  const mapStripe = (s, t) => ({ id: s.id, k: s.k, ...transformSegment(t, { a: s.a, b: s.b }) });

  // 条纹在局部是水平线、缝线是竖直线，二者交点的局部坐标解析已知
  // （缝线 x = seam.a[0]，交点 y = 条纹中心 y），再随本片刚体变换到世界坐标。
  const seamCrossings = (piece, stripes, t) =>
    stripes.map((s) => {
      const [x, y] = transformPoint(t, [piece.seam.a[0], s.y]);
      return { id: s.id, k: s.k, x, y };
    });

  return {
    pairId: pair.id,
    pitch: pair.pitch,
    a: pair.L.stripes.map((s) => mapStripe(s, tA)),
    b: pair.R.stripes.map((s) => mapStripe(s, tR)),
    seamA: transformSegment(tA, pair.L.seam),
    seamB: transformSegment(tR, pair.R.seam),
    outerA: transformSegment(tA, { a: [pair.L.width, 0], b: [pair.L.width, pair.L.height] }),
    outerB: transformSegment(tR, { a: [0, 0], b: [0, pair.R.height] }),
    seamPoints: {
      A: seamCrossings(pair.L, pair.L.stripes, tA),
      B: seamCrossings(pair.R, pair.R.stripes, tR),
    },
  };
}

// 每条条纹与“本裁片走针缝线”的交点——对花读数的几何本体（解析值）。
export function seamReadingsOf(scene) {
  return { A: scene.seamPoints.A, B: scene.seamPoints.B };
}

function median(values) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((p, q) => p - q);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// 紧凑对位计算：热路径上只累积残差标量，不分配读数/配对对象。
function registrationCompact(scene, uax, uay) {
  const rByK = new Map(scene.seamPoints.B.map((r) => [r.k, { x: r.x, y: r.y }]));
  let maxResidual = 0;
  let count = 0;
  const alongDeltas = [];
  for (const ra of scene.seamPoints.A) {
    const rb = rByK.get(ra.k);
    if (!rb) continue;
    const dx = rb.x - ra.x;
    const dy = rb.y - ra.y;
    const d = Math.hypot(dx, dy);
    if (d > maxResidual) maxResidual = d;
    alongDeltas.push(dx * uax + dy * uay);
    count++;
  }
  return {
    matchedPairs: count,
    maxResidualMM: count ? maxResidual : null,
    phaseOffsetMM: median(alongDeltas),
  };
}

// 明细对位（实物核对 / 操作台画布刻度）：保留每条读数与配对坐标。
function registrationDetail(scene, uax, uay) {
  const readings = seamReadingsOf(scene);
  const rByK = new Map(readings.B.map((r) => [r.k, r]));
  const residuals = [];
  const alongDeltas = [];
  const pairs = [];
  for (const ra of readings.A) {
    const rb = rByK.get(ra.k);
    if (!rb) continue;
    const dx = rb.x - ra.x;
    const dy = rb.y - ra.y;
    const d = Math.hypot(dx, dy);
    const along = dx * uax + dy * uay;
    residuals.push(d);
    alongDeltas.push(along);
    pairs.push({ k: ra.k, a: ra.id, b: rb.id, xA: ra.x, yA: ra.y, xB: rb.x, yB: rb.y, residualMM: d, alongMM: along });
  }
  return {
    readings,
    pairs,
    summary: {
      matchedPairs: pairs.length,
      maxResidualMM: residuals.length ? Math.max(...residuals) : null,
      phaseOffsetMM: median(alongDeltas),
    },
  };
}

export function analyzeScene(scene, options = {}) {
  const detail = options.detail === true;
  const sA = scene.seamA;
  const sB = scene.seamB;
  const dax = sA.bx - sA.ax;
  const day = sA.by - sA.ay;
  const lenA = Math.hypot(dax, day);
  const uax = dax / lenA;
  const uay = day / lenA;

  const dbx = sB.bx - sB.ax;
  const dby = sB.by - sB.ay;
  const lenB = Math.hypot(dbx, dby);
  const ubx = dbx / lenB;
  const uby = dby / lenB;

  const gap = segmentDistance(sA, sB);
  const cross = dax * dby - day * dbx;
  const dot = dax * dbx + day * dby;
  const angleDeg = Math.abs(Math.atan2(cross, dot) * DEG);

  const alongStart = (sB.ax - sA.ax) * uax + (sB.ay - sA.ay) * uay;
  const projBEnd = alongStart + (ubx * uax + uby * uay) * lenB;
  const lo = Math.max(0, Math.min(alongStart, projBEnd));
  const hi = Math.min(lenA, Math.max(alongStart, projBEnd));
  const overlap = Math.max(0, hi - lo);

  const reasons = [];
  if (gap > TOL.seamGapMM) reasons.push('seam_gap');
  if (angleDeg > TOL.seamAngleDeg) reasons.push('seam_angle');
  if (Math.abs(alongStart) > TOL.seamAlongMM) reasons.push('seam_along');
  if (overlap < TOL.overlapRatio * lenA) reasons.push('seam_overlap');

  const reg = detail ? registrationDetail(scene, uax, uay).summary : registrationCompact(scene, uax, uay);
  if (reg.maxResidualMM === null || reg.maxResidualMM > TOL.stripeAlignMM) reasons.push('stripe_mismatch');

  const analysis = {
    seam: {
      gapMM: gap,
      angleDeg,
      alongMM: alongStart,
      overlapMM: overlap,
      seamLengthMM: lenA,
    },
    reg,
    reasons,
    sewable: reasons.length === 0,
  };
  if (detail) {
    const d = registrationDetail(scene, uax, uay);
    analysis.readings = d.readings;
    analysis.reg.pairs = d.pairs;
  }
  return analysis;
}

/** 把枚举器产出的相交对整理成统一契约结果（两个引擎完全同构）。 */
export function finalizeResult(pair, pl, scene, crossings, options = {}) {
  const analysis = analyzeScene(scene, { detail: options.includeReadings === true });
  const out = {
    i: pl.i,
    pair: pair.id,
    pairIndex: pair.index,
    mode: pl.mode || null,
    pose: { x: pl.x, y: pl.y, theta: pl.theta },
    crossings: crossings.map((c) => {
      const rec = { a: c.a, b: c.b, x: c.x, y: c.y };
      if (c.collinear) rec.collinear = true;
      return rec;
    }),
    crossingCount: crossings.length,
    seam: analysis.seam,
    reg: {
      matchedPairs: analysis.reg.matchedPairs,
      maxResidualMM: analysis.reg.maxResidualMM,
      phaseOffsetMM: analysis.reg.phaseOffsetMM,
    },
    sewable: analysis.sewable,
    reasons: analysis.reasons,
  };
  if (options.includeReadings) {
    out.readings = {
      A: analysis.readings.A,
      B: analysis.readings.B,
      pairs: analysis.reg.pairs,
    };
  }
  return out;
}

/**
 * 实物样片读数夹具：在标准缝线对齐铺放位上，
 * 对每条条纹×缝线交点给出带量具噪声（±0.04mm，读到 0.01mm）的“实测”坐标。
 * 验收时要求计算值与这些读数的偏差 < 0.15mm。
 */
export function buildPhysicalSamples(pairs) {
  const rnd = mulberry32(0x9e37_79b9);
  const readings = [];
  for (const pair of pairs) {
    const scene = buildScene(pair, seamPose(pair));
    const { A, B } = seamReadingsOf(scene);
    for (const r of A) {
      readings.push({
        pairId: pair.id,
        side: 'L',
        stripeId: r.id,
        k: r.k,
        x: round2(r.x + (rnd() * 2 - 1) * 0.04),
        y: round2(r.y + (rnd() * 2 - 1) * 0.04),
      });
    }
    for (const r of B) {
      readings.push({
        pairId: pair.id,
        side: 'R',
        stripeId: r.id,
        k: r.k,
        x: round2(r.x + (rnd() * 2 - 1) * 0.04),
        y: round2(r.y + (rnd() * 2 - 1) * 0.04),
      });
    }
  }
  return {
    meta: {
      unit: 'mm',
      instrument: '条纹布对花操作台 · 实物样片读数（确定性夹具）',
      resolutionMM: 0.01,
      noiseHalfWidthMM: 0.04,
      acceptanceErrorMM: TOL.physicalReadMM,
      layPose: 'seam-aligned',
      pairCount: pairs.length,
      readingCount: readings.length,
    },
    readings,
  };
}
