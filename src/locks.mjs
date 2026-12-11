// 补裁锁料台账：同一段余布同一时刻只允许一名裁缝锁成功。
//
// Node 单线程事件循环里，claim() 的“查重 + 写入”是同步临界区，两次并发请求
// 不可能交错进入，因此天然做到互斥；类比数据库的唯一约束（PRIMARY KEY）。
// 落锁前必须先通过原生几何复核：未签发的段（含错开一条纹）一律拒绝落锁。

import { evaluatePatchNative } from './remnant.mjs';

export function segmentLockKey(pairId, brokenSide, segmentId) {
  return `${pairId}|${brokenSide}|${segmentId}`;
}

export class PatchLockStore {
  constructor() {
    this.held = new Map(); // key -> { pairId, brokenSide, segmentId, seamstressId, lockedAt }
  }

  /**
   * 原子锁料。返回 { ok, key, conflict?, rejection? }。
   * - rejection: 该段几何复核不通过（严禁签发），不会占锁。
   * - conflict: 该段已被他人锁定，返回持有者。
   */
  claim(scenario, segmentId, seamstressId) {
    if (!seamstressId) throw new Error('缺少裁缝标识');
    const segment = scenario.segments.find((s) => s.id === segmentId);
    if (!segment) return { ok: false, rejection: { code: 'unknown_segment', message: `余布段 ${segmentId} 不存在` } };

    // 复核（原生几何）——错开一条纹 / 半格 / 瑕疵 / 尺寸不足统统拒绝。
    const verdict = evaluatePatchNative(scenario, segment);
    if (!verdict.issuable) {
      return {
        ok: false,
        rejection: { code: 'not_issuable', message: '该余布段未通过落锁前复核，严禁签发', reasons: verdict.reasons },
      };
    }

    const key = segmentLockKey(scenario.pairId, scenario.brokenSide, segmentId);
    const existing = this.held.get(key);
    if (existing) {
      if (existing.seamstressId === seamstressId) {
        return { ok: true, key, alreadyOwned: true, lock: existing };
      }
      return { ok: false, conflict: existing, key };
    }

    const lock = {
      pairId: scenario.pairId,
      brokenSide: scenario.brokenSide,
      segmentId,
      seamstressId,
      lockedAt: new Date().toISOString(),
    };
    this.held.set(key, lock);
    return { ok: true, key, lock };
  }

  release(key, seamstressId) {
    const existing = this.held.get(key);
    if (!existing) return { ok: false, reason: 'not_locked' };
    if (existing.seamstressId !== seamstressId) return { ok: false, reason: 'not_owner', owner: existing };
    this.held.delete(key);
    return { ok: true };
  }

  has(key) {
    return this.held.has(key);
  }

  snapshot() {
    return Array.from(this.held.values()).sort(
      (a, b) => a.pairId.localeCompare(b.pairId) || a.brokenSide.localeCompare(b.brokenSide) || a.segmentId.localeCompare(b.segmentId),
    );
  }
}
