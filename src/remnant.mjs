// 余布补裁领域模型（单位：毫米，确定性生成）。
//
// 场景：一对纸样中有一边裁坏了（brokenSide = 'L' | 'R'），另一半“留存半片”完好；
// 需要从整卷余布（remnant roll）里找一段能切出替换补片的余料，使补片缝线上的
// 每一条条纹交点都与留存半片的同序号条纹交点严丝合缝。
//
// 余布被切成 SEGMENT_COUNT 个候选位置（段），每段带自己的条纹相位与可能的瑕疵。
// 校验同时看“几何残差”与“条纹序号”：
//   - 相位差落在容差内且序号不偏移 → 可签发；
//   - 相差整条纹节距（kShift != 0）→ 几何看似能对上，但错开一条纹，严禁签发；
//   - 相差半格/任意其它相位 → 对花残差超差，不可签发。

import { mulberry32, segmentIntersect } from './geom.mjs';
import { TOL } from './eval.mjs';

export const DEFAULT_SEGMENT_COUNT = 10000;
export const SEARCH_SEED = 0x8f31_2c7a;
export const HALF_CELL_SHIFT = 0.5;
export const ONE_STRIPE_SHIFT = 1;

/** 生成一段余料上、条纹中心线与竖直接缝线的全部交点（走原生线段求交）。 */
export function seamIntersections({ phase, pitch, width, height, seamX }) {
  const seam = { ax: seamX, ay: 0, bx: seamX, by: height };
  const eps = 1e-9;
  const k0 = Math.ceil((0 - phase) / pitch - eps);
  const k1 = Math.floor((height - phase) / pitch + eps);
  const points = [];
  for (let k = k0; k <= k1; k++) {
    const y = phase + k * pitch;
    if (y < -eps || y > height + eps) continue;
    const stripe = { ax: 0, ay: y, bx: width, by: y };
    const hit = segmentIntersect(stripe, seam);
    if (hit) points.push({ k, x: hit.x, y: hit.y });
  }
  return points;
}

/** 留存半片的缝线交点（每个场景只算一次）。 */
function retainedPointsOf(pair, retainedSide) {
  const retained = retainedSide === 'L' ? pair.L : pair.R;
  const seamX = retainedSide === 'L'
    ? pair.width - pair.seamAllowance
    : pair.seamAllowance;
  // 留存片自身的条纹相位：L 用 phaseA，R 用 phaseR。
  const phase = retainedSide === 'L' ? pair.phaseA : pair.phaseR;
  return {
    phase,
    seamX,
    points: seamIntersections({
      phase,
      pitch: pair.pitch,
      width: pair.width,
      height: pair.height,
      seamX,
    }),
  };
}

/**
 * 构造一个补裁场景。
 * @param pair   fixtures 纸样
 * @param brokenSide 'L' | 'R'  哪边裁坏了
 * @param options { count, seed, shiftStripes }  shiftStripes: 整卷布沿条纹法向的平移量
 */
export function buildPatchScenario(pair, brokenSide, options = {}) {
  const count = options.count ?? DEFAULT_SEGMENT_COUNT;
  const seed = options.seed ?? SEARCH_SEED;
  const stripeShift = options.shiftStripes ?? 0;
  const pitch = pair.pitch;
  const retainedSide = brokenSide === 'L' ? 'R' : 'L';
  const retained = retainedPointsOf(pair, retainedSide);
  const targetPhase = retained.phase + stripeShift;

  // 补片形状与留存半片同高同宽；接缝在补片朝向留存片的一侧。
  const patchSeamX = brokenSide === 'R' ? pair.seamAllowance : pair.width - pair.seamAllowance;
  const patch = {
    width: pair.width,
    height: pair.height,
    pitch,
    seamX: patchSeamX,
  };

  const spec = { count, seed, pitch, targetPhase, patch };
  const segments = generateSegments(spec, 0, count);

  const retainedK0 = retained.points.length ? retained.points[0].k : 0;
  const retainedY = new Float64Array(retained.points.map((p) => p.y));

  return {
    pairId: pair.id,
    pairIndex: pair.index,
    brokenSide,
    retainedSide,
    retainedPhase: retained.phase,
    targetPhase,
    stripeShift,
    patch,
    spec,
    retainedSeamX: retained.seamX,
    retainedK0,
    retainedY,
    retainedPoints: retained.points,
    segments,
  };
}

// 每个下标独立派生的确定性随机源：任意分片都能单独重建，无需从头回放。
function segmentRng(seed, i) {
  return mulberry32((seed ^ Math.imul(i + 1, 0x9e3779b1)) >>> 0);
}

function generateSegment(spec, i) {
  const { pitch, targetPhase, patch } = spec;
  const rnd = segmentRng(spec.seed, i);
  const roll = rnd();
  let phase;
  let kind;
  if (roll < 0.13) {
    // 对齐桶：相位落在容差带内（其中一部分会被瑕疵否掉）。
    phase = targetPhase + (rnd() * 2 - 1) * (TOL.stripeAlignMM * 0.7);
    kind = 'aligned';
  } else if (roll < 0.18) {
    // 错开整条纹（几何可对但序号偏移）——必须拒绝。
    phase = targetPhase + pitch * (rnd() < 0.5 ? 1 : -1);
    kind = 'off-by-one';
  } else if (roll < 0.23) {
    // 错开半格（P13 型假对齐）——必须拒绝。
    phase = targetPhase + pitch / 2;
    kind = 'half-cell';
  } else {
    phase = rnd() * pitch;
    kind = 'scrap';
  }

  // 高度偶发不足，用于覆盖“补片放不下”的拒绝分支。
  const tooShort = kind === 'aligned' && rnd() < 0.08;
  const height = tooShort ? patch.height - pitch * (0.5 + rnd()) : patch.height;

  const flaws = [];
  if (kind === 'aligned' && rnd() < 0.25) {
    // 把瑕疵精确压在某条条纹与接缝的交点上。
    const k = Math.floor(rnd() * Math.max(1, Math.floor(height / pitch)));
    const y = phase + k * pitch;
    if (y > 1 && y < height - 1) {
      flaws.push({ x: patch.seamX, y, r: 0.8 });
    }
  }

  return {
    id: `S${String(i).padStart(5, '0')}`,
    index: i,
    x0: i * (patch.width + 4),
    y0: 0,
    width: patch.width,
    height,
    phase,
    kind,
    flaws,
  };
}

/** 生成 [start, end) 区间内的余料段（供 worker 按分片独立重建）。 */
export function generateSegments(spec, start, end) {
  const out = new Array(Math.max(0, end - start));
  for (let i = start; i < end; i++) out[i - start] = generateSegment(spec, i);
  return out;
}

// 共有判定规则：相位/序号、补片尺寸、瑕疵覆盖。两套引擎调用同一函数，避免口径漂移。
function structuralReasons(scenario, segment) {
  const { patch, retainedPhase } = scenario;
  const pitch = patch.pitch;
  const reasons = [];

  // 1) 相位 / 条纹序号。绝对相位差必须落在容差带内；相差整节距即“错开一条纹”。
  const phaseErr = segment.phase - retainedPhase;
  const kShift = Math.round(phaseErr / pitch);
  const withinRepeat = Math.abs(phaseErr - kShift * pitch) <= TOL.stripeAlignMM;
  if (Math.abs(phaseErr) > TOL.stripeAlignMM) {
    reasons.push(withinRepeat && kShift !== 0 ? 'stripe_index_shifted' : 'stripe_phase');
  }

  // 2) 补片尺寸。
  if (segment.width + 1e-9 < patch.width || segment.height + 1e-9 < patch.height) {
    reasons.push('patch_too_short');
  }

  return { reasons, phaseErr, kShift, withinRepeat };
}

/**
 * 参照校验：逐条构造补片缝线交点对象，用 Map 按 k 配对后比对。
 * 这是“逐个位置硬枚举”的 ground truth，不做任何剪枝。
 */
export function evaluatePatchReference(scenario, segment) {
  const { patch } = scenario;
  const pitch = patch.pitch;
  const struct = structuralReasons(scenario, segment);
  const reasons = struct.reasons.slice();

  const patchPoints = seamIntersections({
    phase: segment.phase,
    pitch,
    width: patch.width,
    height: segment.height,
    seamX: patch.seamX,
  });
  const byK = new Map(patchPoints.map((p) => [p.k, p]));

  // 3) 逐条比对：接缝两片缝线被摆到同一竖直线，横向位置由摆位消除，
  //    故对花残差只看沿缝线方向（交点 y）与条纹序号 k。
  let matched = 0;
  let expected = 0;
  let maxResidual = 0;
  for (const rp of scenario.retainedPoints) {
    if (rp.y > segment.height + 1e-9) continue;
    expected++;
    const pp = byK.get(rp.k);
    if (!pp) {
      maxResidual = Infinity;
      continue;
    }
    const d = Math.abs(pp.y - rp.y);
    if (d > maxResidual) maxResidual = d;
    matched++;
  }
  if (matched < expected) reasons.push('stripe_coverage');
  if (maxResidual > TOL.stripeAlignMM) reasons.push('stripe_mismatch');
  if (hasSeamFlaw(segment, patchPoints)) reasons.push('seam_flaw');

  return {
    id: segment.id,
    index: segment.index,
    issuable: reasons.length === 0,
    reasons,
    phaseErr: struct.phaseErr,
    kShift: struct.kShift,
    withinRepeat: struct.withinRepeat,
    matched,
    maxResidualMM: Number.isFinite(maxResidual) ? maxResidual : null,
  };
}

function hasSeamFlaw(segment, points) {
  if (!segment.flaws.length) return false;
  for (const f of segment.flaws) {
    for (const pp of points) {
      if (Math.hypot(pp.x - f.x, pp.y - f.y) <= f.r) return true;
    }
  }
  return false;
}

/**
 * 原生校验：不分配交点对象、不用 Map。已知接缝竖直线与水平条纹的解析交点
 * （x=seamX，y=phase+k·pitch），直接按序号 k 做整数下标比对，沿缝线坐标用
 * Float64 读取，减少热路径分配与哈希开销。
 */
export function evaluatePatchNative(scenario, segment) {
  const { patch, retainedK0, retainedY } = scenario;
  const pitch = patch.pitch;
  const struct = structuralReasons(scenario, segment);
  const reasons = struct.reasons.slice();

  // 覆盖留存片全部交点所需的范围 [retainedK0, retainedK0 + nRetained)。
  const nRetained = retainedY.length;
  const segH = segment.height;
  const eps = 1e-9;
  const phase = segment.phase;

  let matched = 0;
  let expected = 0;
  let maxResidual = 0;
  for (let idx = 0; idx < nRetained; idx++) {
    const rk = retainedK0 + idx;
    const ry = retainedY[idx];
    if (ry > segH + eps) continue;
    expected++;
    const ky = phase + rk * pitch;
    if (ky < -eps || ky > segH + eps) {
      maxResidual = Infinity;
      continue;
    }
    const d = Math.abs(ky - ry);
    if (d > maxResidual) maxResidual = d;
    matched++;
  }
  if (matched < expected) reasons.push('stripe_coverage');
  if (maxResidual > TOL.stripeAlignMM) reasons.push('stripe_mismatch');

  if (segment.flaws.length) {
    const seamX = patch.seamX;
    // 只检查落在补片高度内的整数条纹序号，逐个对瑕疵做距离判断。
    const kStart = Math.ceil((-eps - phase) / pitch);
    const kEnd = Math.floor((segH + eps - phase) / pitch);
    let hit = false;
    for (const f of segment.flaws) {
      for (let k = kStart; k <= kEnd && !hit; k++) {
        const y = phase + k * pitch;
        if (Math.abs(seamX - f.x) <= f.r && Math.abs(y - f.y) <= f.r) {
          hit = true;
        }
      }
      if (hit) break;
    }
    if (hit) reasons.push('seam_flaw');
  }

  return {
    id: segment.id,
    index: segment.index,
    issuable: reasons.length === 0,
    reasons,
    phaseErr: struct.phaseErr,
    kShift: struct.kShift,
    withinRepeat: struct.withinRepeat,
    matched,
    maxResidualMM: Number.isFinite(maxResidual) ? maxResidual : null,
  };
}

/** 兼容旧调用名。 */
export const evaluatePatchCandidate = evaluatePatchReference;

/** 原生搜索：先用相位必要条件精确剪枝，再对幸存段做原生几何校验。 */
export function searchPatchNative(scenario) {
  const tol = TOL.stripeAlignMM;
  const out = [];
  const segs = scenario.segments;
  for (let i = 0; i < segs.length; i++) {
    const segment = segs[i];
    const e = segment.phase - scenario.retainedPhase;
    // 完整校验要求 |phaseErr| <= tol（同时保证序号不偏移），与参照同判据、严格无损。
    if (!(Math.abs(e) <= tol)) continue;
    if (evaluatePatchNative(scenario, segment).issuable) out.push(segment.id);
  }
  return out;
}

/** 参照枚举：逐个位置完整校验，不做任何剪枝。 */
export function searchPatchReference(scenario) {
  const out = [];
  for (const segment of scenario.segments) {
    if (evaluatePatchReference(scenario, segment).issuable) out.push(segment.id);
  }
  return out;
}
