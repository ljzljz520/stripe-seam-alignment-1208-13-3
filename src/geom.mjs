// 原生二维几何内核（单位：毫米）。
// 批查询引擎与逐条参照引擎共用同一套求交原语，保证交点读数逐位一致。

export const RAD = Math.PI / 180;
export const DEG = 180 / Math.PI;

export function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// 摆位：把 R 裁片的局部坐标经平移 (x,y) + 绕原点旋转 theta(弧度) 变到工作台世界坐标。
export function makeTransform(pose) {
  const theta = pose.theta || 0;
  return { c: Math.cos(theta), s: Math.sin(theta), x: pose.x || 0, y: pose.y || 0 };
}

export function transformPoint(t, p) {
  return [
    t.x + p[0] * t.c - p[1] * t.s,
    t.y + p[0] * t.s + p[1] * t.c,
  ];
}

export function transformSegment(t, seg) {
  return {
    ax: t.x + seg.a[0] * t.c - seg.a[1] * t.s,
    ay: t.y + seg.a[0] * t.s + seg.a[1] * t.c,
    bx: t.x + seg.b[0] * t.c - seg.b[1] * t.s,
    by: t.y + seg.b[0] * t.s + seg.b[1] * t.c,
  };
}

const EPS = 1e-10;

/**
 * 线段 P1P2 与 P3P4 求交。
 * 返回 { x, y, t, u, collinear } ；无交点返回 null。
 * 端点落在另一线段上按相交处理（容差 1e-9 mm）。
 * 共线重叠时返回重叠段中点并标记 collinear:true（两条引擎走同一函数，结果一致）。
 */
export function segmentIntersect(s1, s2) {
  const p1x = s1.ax, p1y = s1.ay;
  const p2x = s1.bx, p2y = s1.by;
  const p3x = s2.ax, p3y = s2.ay;
  const p4x = s2.bx, p4y = s2.by;

  const rx = p2x - p1x, ry = p2y - p1y;
  const sx = p4x - p3x, sy = p4y - p3y;
  const denom = rx * sy - ry * sx;

  if (Math.abs(denom) <= EPS * Math.max(1, Math.abs(rx * sy), Math.abs(ry * sx))) {
    // 平行或共线：仅当共线且投影区间重叠时，取重叠中点作为代表交点。
    const qpx = p3x - p1x, qpy = p3y - p1y;
    if (Math.abs(qpx * ry - qpy * rx) > 1e-7 * Math.max(1, Math.hypot(rx, ry))) return null;
    const rLen2 = rx * rx + ry * ry;
    if (rLen2 < 1e-18) return null;
    const t3 = (qpx * rx + qpy * ry) / rLen2;
    const t4 = ((p4x - p1x) * rx + (p4y - p1y) * ry) / rLen2;
    const lo = Math.max(0, Math.min(t3, t4));
    const hi = Math.min(1, Math.max(t3, t4));
    if (hi < lo - 1e-9) return null;
    const tm = (lo + hi) / 2;
    return { x: p1x + tm * rx, y: p1y + tm * ry, t: tm, u: 0, collinear: true };
  }

  const qpx = p3x - p1x, qpy = p3y - p1y;
  const t = (qpx * sy - qpy * sx) / denom;
  const u = (qpx * ry - qpy * rx) / denom;
  if (t < -1e-9 || t > 1 + 1e-9 || u < -1e-9 || u > 1 + 1e-9) return null;
  const tc = Math.min(1, Math.max(0, t));
  return { x: p1x + tc * rx, y: p1y + tc * ry, t: tc, u };
}

export function pointSegmentDistance(px, py, s) {
  const rx = s.bx - s.ax, ry = s.by - s.ay;
  const len2 = rx * rx + ry * ry;
  let t = len2 > 0 ? ((px - s.ax) * rx + (py - s.ay) * ry) / len2 : 0;
  t = Math.min(1, Math.max(0, t));
  const cx = s.ax + t * rx, cy = s.ay + t * ry;
  return Math.hypot(px - cx, py - cy);
}

/** 两条有限线段的最小距离（2D）。相交返回 0。 */
export function segmentDistance(s1, s2) {
  if (segmentIntersect(s1, s2)) return 0;
  return Math.min(
    pointSegmentDistance(s1.ax, s1.ay, s2),
    pointSegmentDistance(s1.bx, s1.by, s2),
    pointSegmentDistance(s2.ax, s2.ay, s1),
    pointSegmentDistance(s2.bx, s2.by, s1),
  );
}

export function pointInRect(x, y, rect) {
  return x >= rect.minX && x <= rect.maxX && y >= rect.minY && y <= rect.maxY;
}

// 把局部矩形四角按摆位变换到世界坐标，返回 {minX,minY,maxX,maxY, corners}。
export function transformedRect(piece, pose) {
  const t = makeTransform(pose);
  const w = piece.width, h = piece.height;
  const local = [[0, 0], [w, 0], [w, h], [0, h]];
  const corners = local.map((p) => transformPoint(t, p));
  const xs = corners.map((p) => p[0]);
  const ys = corners.map((p) => p[1]);
  return {
    minX: Math.min(...xs),
    minY: Math.min(...ys),
    maxX: Math.max(...xs),
    maxY: Math.max(...ys),
    corners,
  };
}

export function round2(v) {
  return Math.round(v * 100) / 100;
}
