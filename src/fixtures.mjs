// 18 对条纹纸样 + 60000 次摆位序列的唯一事实来源（确定性生成，无外部数据）。
// 单位均为毫米。P13（下标 12）是埋入的“假对齐”坑：
// 外边沿与缝线几何都能完全齐平，但 R 片条纹相对缝线 datum 整体错开半个条纹循环。

import { mulberry32 } from './geom.mjs';

export const PAIR_COUNT = 18;
export const N_PLACEMENTS = 60000;
export const TRAP_INDEX = 12; // P13
export const PLACEMENT_SEED = 0x517a_7e11;

const PITCH_TABLE = [6, 7, 8, 7];
const SA_TABLE = [10, 12, 14, 12];
const CELLS_MIN = 70;
const CELLS_SPAN = 31; // 普通纸样每片 70..100 条密条纹
const PALETTES = [
  ['#2f6fed', '#cfe0ff'],
  ['#d24b3a', '#f6d6d1'],
  ['#1f9d6b', '#cdeedd'],
  ['#b07a1e', '#f3e3c2'],
  ['#7a4fd0', '#e2d7f8'],
  ['#0e8fa8', '#cdeef5'],
];

function makeStripes(pieceId, width, pitch, phase, cells) {
  const stripes = [];
  for (let k = 0; k < cells; k++) {
    const y = phase + k * pitch;
    stripes.push({
      id: `${pieceId}-S${String(k).padStart(2, '0')}`,
      k,
      y,
      bandWidth: Math.round(pitch * 0.34 * 10) / 10,
      a: [0, y],
      b: [width, y],
    });
  }
  return stripes;
}

export function buildPairs() {
  const pairs = [];
  for (let i = 0; i < PAIR_COUNT; i++) {
    const rnd = mulberry32(0x57a7e000 + i * 2654435761);
    const id = `P${String(i + 1).padStart(2, '0')}`;
    const isTrap = i === TRAP_INDEX;
    // 埋坑纸样用更宽的 16mm 节距，让“半格 = 8mm”在操作台与读数中都醒目。
    const pitch = isTrap ? 16 : PITCH_TABLE[i % PITCH_TABLE.length];
    const seamAllowance = SA_TABLE[i % SA_TABLE.length];
    const cells = isTrap ? 40 + Math.floor(rnd() * 6) : CELLS_MIN + Math.floor(rnd() * CELLS_SPAN);
    const height = (cells + 1) * pitch;
    const width = 220 + Math.floor(rnd() * 41); // 220..260
    const phaseA = pitch / 2;
    // 坑：R 片条纹相位平移半个循环（半格），缝线本身的位置定义不变。
    const phaseR = isTrap ? phaseA + pitch / 2 : phaseA;
    const [ink, wash] = PALETTES[i % PALETTES.length];

    const left = {
      id: `${id}-L`,
      pairId: id,
      role: 'L',
      label: `${id} 左裁片`,
      width,
      height,
      seamSide: 'right',
      seamAllowance,
      // 走针缝线：距右外边沿 seamAllowance，纵向贯通。
      seam: { a: [width - seamAllowance, 0], b: [width - seamAllowance, height] },
      stripes: makeStripes(`${id}-L`, width, pitch, phaseA, cells),
    };
    const right = {
      id: `${id}-R`,
      pairId: id,
      role: 'R',
      label: `${id} 右裁片`,
      width,
      height,
      seamSide: 'left',
      seamAllowance,
      // 走针缝线：距左外边沿 seamAllowance。
      seam: { a: [seamAllowance, 0], b: [seamAllowance, height] },
      stripes: makeStripes(`${id}-R`, width, pitch, phaseR, cells),
    };

    pairs.push({
      id,
      index: i,
      name: `条纹纸样 ${id}`,
      unit: 'mm',
      pitch,
      cells,
      width,
      height,
      seamAllowance,
      phaseA,
      phaseR,
      halfCell: pitch / 2,
      palette: { ink, wash },
      L: left,
      R: right,
      // 答案键仅用于验收脚本核对检测器是否恰好命中埋入坑；操作台检测只依赖几何。
      plantedDefect: isTrap
        ? { kind: 'stripe_phase_half_cell', offsetMM: pitch / 2, side: 'R' }
        : null,
    });
  }
  return pairs;
}

/** 外边沿齐平摆位：R 左 Cut 边与 A 右外边沿重合（视觉上“完全齐平”）。 */
export function edgePose(pair) {
  return { x: pair.L.width, y: 0, theta: 0, mode: 'edge-reference' };
}

/** 缝线对齐摆位：两条走针缝线线段重合（对花/缝合的目标位）。 */
export function seamPose(pair) {
  return {
    x: pair.L.seam.a[0] - pair.R.seam.a[0],
    y: 0,
    theta: 0,
    mode: 'seam-reference',
  };
}

/** 坑位演示：沿缝线方向补偿半格后，条纹能对上但缝线端点错开半格。 */
export function halfCellCompensationPose(pair) {
  const p = seamPose(pair);
  return { ...p, y: -pair.halfCell, mode: 'half-cell-compensated' };
}

function jitter(rnd, range) {
  return (rnd() * 2 - 1) * range;
}

/**
 * 生成 60000 个摆位，顺序固定：按 P01..P18 轮转分配纸样，
 * 每个摆位带 mode（edge/seam/free）与确定性抖动。两个引擎必须收到同一数组。
 */
export function generatePlacements(pairs = buildPairs(), n = N_PLACEMENTS, seed = PLACEMENT_SEED) {
  const rnd = mulberry32(seed);
  const seq = new Array(n);
  for (let i = 0; i < n; i++) {
    const pairIndex = i % pairs.length;
    const pair = pairs[pairIndex];
    const roll = rnd();
    const edge = edgePose(pair);
    const seam = seamPose(pair);
    let mode;
    let x;
    let y;
    let theta;
    if (roll < 0.4) {
      mode = 'edge';
      x = edge.x + jitter(rnd, 8);
      y = jitter(rnd, 8);
      theta = jitter(rnd, 0.9 * (Math.PI / 180));
    } else if (roll < 0.75) {
      mode = 'seam';
      x = seam.x + jitter(rnd, 1.2);
      y = jitter(rnd, 1.2);
      theta = jitter(rnd, 0.12 * (Math.PI / 180));
    } else {
      mode = 'free';
      x = edge.x + jitter(rnd, 34);
      y = jitter(rnd, 34);
      theta = jitter(rnd, 4 * (Math.PI / 180));
    }
    seq[i] = { i, pair: pairIndex, mode, x, y, theta };
  }
  return seq;
}
