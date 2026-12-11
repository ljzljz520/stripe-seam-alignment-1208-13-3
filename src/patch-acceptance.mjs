// 余布补裁 · 专项验收。
//
// 闸门：
//   [1] 原生搜索 vs 逐位置枚举参照：即使整卷布沿条纹法向平移半个/整条纹间距，
//       两者筛出的可签发段集合也必须逐位一致（覆盖 18 对纸样的 L/R 两侧）。
//   [2] 24 对封样抽查补片结果：凡错开一条纹一律严禁签发；签发结果无一处错开一条纹。
//   [3] 抢料冲突：两名裁缝同时锁同一段，只允许一份成功。
//   [4] 性能：整卷 1 万段余布、双核扫描单卷耗时 < 1500 ms，且至少比枚举参照快 3 倍。

import { performance } from 'node:perf_hooks';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildPairs } from './fixtures.mjs';
import {
  buildPatchScenario,
  searchPatchNative,
  searchPatchReference,
  evaluatePatchReference,
  DEFAULT_SEGMENT_COUNT,
} from './remnant.mjs';
import { PatchSearchPool } from './patch.mjs';
import { PatchLockStore } from './locks.mjs';

const SHIFT_FRACTIONS = [0, 0.5, 1, 0.25, 1.5]; // 0/半格/整条纹/四分之一/一格半
const SIDES = ['L', 'R'];
const SPOT_COUNT = 24;
const TIMING_PAIRS = 18; // 18 对 × 1 万段
const TIMING_GATE_MS = 1500;
const SPEEDUP_GATE = 3;

function sameArray(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

// 逐位置枚举参照（无剪枝）在整卷上的可签发集合。
function referenceIssuableSet(scenario) {
  const out = [];
  for (const segment of scenario.segments) {
    if (evaluatePatchReference(scenario, segment).issuable) out.push(segment.id);
  }
  return out;
}

function checkParityUnderShifts(pairs) {
  let comparisons = 0;
  let mismatches = 0;
  const samples = [];
  for (const shiftFrac of SHIFT_FRACTIONS) {
    for (const side of SIDES) {
      for (let i = 0; i < pairs.length; i++) {
        const pair = pairs[i];
        const scenario = buildPatchScenario(pair, side, {
          count: 1500,
          seed: 0x8f31 + i * 131 + (side === 'L' ? 0 : 7919) + Math.round(shiftFrac * 1000),
          shiftStripes: pair.pitch * shiftFrac,
        });
        const native = searchPatchNative(scenario);
        const ref = referenceIssuableSet(scenario);
        comparisons++;
        if (!sameArray(native, ref)) {
          mismatches++;
          if (samples.length < 6) {
            samples.push({ pair: pair.id, side, shiftFrac, native: native.length, reference: ref.length });
          }
        }
      }
    }
  }
  return {
    comparisons,
    scenarios: `${SHIFT_FRACTIONS.length} 位移 × ${SIDES.length} 侧 × ${pairs.length} 对`,
    shiftFractions: SHIFT_FRACTIONS,
    mismatches,
    samples,
    pass: mismatches === 0,
  };
}

function isOffByOne(scenario, segment) {
  const e = segment.phase - scenario.retainedPhase;
  const kShift = Math.round(e / scenario.patch.pitch);
  return kShift !== 0 && Math.abs(e - kShift * scenario.patch.pitch) <= scenario.patch.pitch / 2;
}

function checkSpotSamples(pairs, samples) {
  const pairById = new Map(pairs.map((p) => [p.id, p]));
  const rows = [];
  let offByOneCandidates = 0;
  let offByOneIssued = 0;
  let issuedChecked = 0;

  for (const sample of samples) {
    const scenario = buildPatchScenario(pairById.get(sample.pair), sample.side, {
      count: 900,
      seed: sample.seed,
    });
    const ids = searchPatchNative(scenario);
    const byId = new Map(scenario.segments.map((s) => [s.id, s]));
    let bad = 0;
    for (const id of ids) {
      const seg = byId.get(id);
      issuedChecked++;
      if (isOffByOne(scenario, seg)) {
        bad++;
        offByOneIssued++;
      }
    }
    // 统计该卷中“错开整条纹且几何能被蒙混”的诱饵数量，确认抽查真的覆盖到了。
    for (const seg of scenario.segments) {
      if (seg.kind === 'off-by-one') offByOneCandidates++;
    }
    rows.push({ pair: sample.pair, side: sample.side, issued: ids.length, offByOneIssued: bad });
  }

  return {
    samples: rows.length,
    issuedChecked,
    offByOneCandidates,
    offByOneIssued,
    rows,
    pass: offByOneIssued === 0 && rows.length === SPOT_COUNT && offByOneCandidates > 0,
  };
}

function pickSpotSamples(pairs) {
  const samples = [];
  for (let i = 0; i < SPOT_COUNT; i++) {
    const pair = pairs[i % pairs.length];
    samples.push({ pair: pair.id, side: i % 2 === 0 ? 'L' : 'R', seed: 0x51ce + i * 2654435761 });
  }
  return samples;
}

function checkLockRace(pairs) {
  const pair = pairs[0];
  const scenario = buildPatchScenario(pair, 'R', { count: 1500, seed: 0x100c });
  const ids = searchPatchNative(scenario);
  if (!ids.length) return { pass: false, reason: '没有可签发段可供抢料测试' };
  const contested = ids[Math.floor(ids.length / 2)];

  const store = new PatchLockStore();
  const a = store.claim(scenario, contested, 'tailor-A');
  const b = store.claim(scenario, contested, 'tailor-B');
  const aAgain = store.claim(scenario, contested, 'tailor-A');

  // 错开一条纹的诱饵：即使无人占锁也必须拒绝。
  const offByOne = scenario.segments.find((s) => s.kind === 'off-by-one');
  const bait = offByOne ? store.claim(scenario, offByOne.id, 'tailor-C') : { ok: false };

  const successCount = [a.ok, b.ok].filter(Boolean).length;
  const pass =
    successCount === 1 &&
    a.ok === true &&
    b.ok === false &&
    b.conflict?.seamstressId === 'tailor-A' &&
    aAgain.ok === true &&
    aAgain.alreadyOwned === true &&
    bait.ok === false;

  return {
    contested,
    tailorA: a.ok,
    tailorB: b.ok,
    conflictOwner: b.conflict?.seamstressId ?? null,
    sameOwnerIdempotent: Boolean(aAgain.ok && aAgain.alreadyOwned),
    offByOneLockRejected: bait.ok === false,
    offByOneLockReasons: bait.rejection?.reasons ?? [],
    pass,
  };
}

function checkTiming(pairs, options) {
  const workers = options.workers ?? 2;
  const scenarios = [];
  for (let i = 0; i < TIMING_PAIRS; i++) {
    const pair = pairs[i % pairs.length];
    scenarios.push(buildPatchScenario(pair, i % 2 === 0 ? 'L' : 'R', {
      count: DEFAULT_SEGMENT_COUNT,
      seed: 0xc0de + i * 2654435761,
    }));
  }

  return (async () => {
    const pool = new PatchSearchPool(workers);
    await pool.start();
    try {
      // 预热一次，让 worker 与 JIT 就绪后再计时（worker 为常驻池，不重复启动）。
      await pool.search(scenarios[0]);

      const tNative0 = performance.now();
      let nativeIssued = 0;
      const perRollMs = [];
      for (const sc of scenarios) {
        const t0 = performance.now();
        const { ids } = await pool.search(sc);
        perRollMs.push(performance.now() - t0);
        nativeIssued += ids.length;
      }
      const nativeMs = performance.now() - tNative0;
      await pool.close();

      // 参照计时用同一批摆位、单线程逐位置枚举。
      const tRef0 = performance.now();
      let refIssued = 0;
      for (const sc of scenarios) refIssued += searchPatchReference(sc).length;
      const referenceMs = performance.now() - tRef0;

      const sortedRoll = perRollMs.slice().sort((a, b) => a - b);
      const medianRollMs = sortedRoll[sortedRoll.length >> 1];
      const maxRollMs = sortedRoll[sortedRoll.length - 1];
      const refMedianRollMs = referenceMs / scenarios.length;
      const singleRollSpeedup = refMedianRollMs / medianRollMs;

      return {
        scans: scenarios.length,
        segmentsPerScan: DEFAULT_SEGMENT_COUNT,
        workers,
        totalSegments: scenarios.length * DEFAULT_SEGMENT_COUNT,
        nativeMs,
        referenceMs,
        medianRollMs,
        maxRollMs,
        refMedianRollMs,
        singleRollSpeedup,
        speedup: referenceMs / nativeMs,
        nativeIssued,
        refIssued,
        under1_5s: maxRollMs < TIMING_GATE_MS,
        speedupAtLeast3: singleRollSpeedup >= SPEEDUP_GATE && referenceMs / nativeMs >= SPEEDUP_GATE,
        pass:
          maxRollMs < TIMING_GATE_MS &&
          singleRollSpeedup >= SPEEDUP_GATE &&
          nativeIssued === refIssued,
      };
    } finally {
      await pool.close();
    }
  })();
}

export async function runPatchAcceptance(options = {}) {
  const pairs = buildPairs();

  // 预热：原生与参照各跑一小卷，避免把首轮 JIT 计入闸门。
  {
    const warm = buildPatchScenario(pairs[0], 'R', { count: 500 });
    searchPatchNative(warm);
    searchPatchReference(warm);
  }

  const parity = checkParityUnderShifts(pairs);
  const spot = checkSpotSamples(pairs, pickSpotSamples(pairs));
  const lock = checkLockRace(pairs);
  const timing = await checkTiming(pairs, options);

  const gates = {
    parityUnderShifts: parity.pass,
    spotOffByOne: spot.pass,
    lockRace: lock.pass,
    speedup: timing.speedupAtLeast3,
    under1_5s: timing.under1_5s,
  };
  const pass = Object.values(gates).every(Boolean);

  return { parity, spot, lock, timing, gates, pass };
}

export function printPatchReport(r) {  const line = (label, value, ok) => {
    const mark = ok === undefined ? '·' : ok ? 'PASS' : 'FAIL';
    const color = ok === undefined ? '' : ok ? '\x1b[32m' : '\x1b[31m';
    console.log(`  ${color}${mark.padEnd(4)}\x1b[0m ${label}: ${value}`);
  };
  console.log('\n============ 余布补裁 · 原生搜索 / 抢料锁 / 性能验收 ============');
  console.log('\n[1] 平移半格与整条纹后，原生搜索 vs 逐位置枚举可签发集合');
  line('比对场景', `${r.parity.scenarios}（${r.parity.comparisons} 次集合比对）`, r.parity.pass);
  line('集合不一致', `${r.parity.mismatches} 处`, r.parity.mismatches === 0);
  console.log('\n[2] 24 对封样抽查（错开一条纹严禁签发）');
  line('抽查卷数 / 已签发段', `${r.spot.samples} 卷 / ${r.spot.issuedChecked} 段`, r.spot.pass);
  line('错开一条纹诱饵 / 被误签发', `${r.spot.offByOneCandidates} / ${r.spot.offByOneIssued}`, r.spot.offByOneIssued === 0);
  console.log('\n[3] 抢料冲突（两名裁缝同锁一段）');
  line('抢料段', r.lock.contested ?? '–');
  line('A / B 落锁结果', `A=${r.lock.tailorA ? '成功' : '失败'}，B=${r.lock.tailorB ? '成功' : '失败'}；冲突持有者 ${r.lock.conflictOwner ?? '–'}`, r.lock.pass);
  line('错开一条纹落锁', `${r.lock.offByOneLockRejected ? '拒绝' : '误放行'} ${r.lock.offByOneLockReasons.join('/')}`);
  console.log('\n[4] 性能（整卷 1 万段余布，双核）');
  line('单卷扫描（中位 / 最慢）', `${r.timing.medianRollMs.toFixed(1)} / ${r.timing.maxRollMs.toFixed(1)} ms（门槛 ${TIMING_GATE_MS} ms，1 万段/卷）`, r.timing.under1_5s);
  line('18 卷扫描总耗时', `${r.timing.nativeMs.toFixed(1)} ms（${r.timing.totalSegments.toLocaleString()} 段）`);
  line('枚举参照 单卷中位耗时', `${r.timing.refMedianRollMs.toFixed(1)} ms（单线程逐位置枚举）`);
  line('单卷加速比', `${r.timing.singleRollSpeedup.toFixed(2)}×（要求 ≥ ${SPEEDUP_GATE}×）`, r.timing.speedupAtLeast3);
  line('总加速比', `${r.timing.speedup.toFixed(2)}×`);
  console.log(`\n总判定: ${r.pass ? '\x1b[32m全部闸门通过 ✓\x1b[0m' : '\x1b[31m存在未通过闸门 ✗\x1b[0m'}\n`);
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
  runPatchAcceptance({ workers: Number(process.env.PATCH_WORKERS || 2) })
    .then((r) => { printPatchReport(r); process.exit(r.pass ? 0 : 2); })
    .catch((err) => { console.error('补裁验收运行失败:', err); process.exit(1); });
}
