// 总验收：60000 个摆位按同一顺序分别送入原生批查询（4 worker）与逐条参照，
// 逐项核对条纹编号 / 交点坐标 / 缝合结论；再核对实物读数 <0.15mm、
// 恰好揪出 P13 半格假对齐，并执行四核 2 秒与 1/3 耗时闸门。
// 运行：node src/acceptance.mjs   （npm test / npm run verify）

import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { availableParallelism } from 'node:os';
import { performance } from 'node:perf_hooks';

import {
  buildPairs,
  generatePlacements,
  N_PLACEMENTS,
  TRAP_INDEX,
  seamPose,
} from './fixtures.mjs';
import { buildPhysicalSamples, TOL } from './eval.mjs';
import { runReference, evaluateReference } from './reference.mjs';
import { runBatch, evaluateBatchOne } from './batch.mjs';
import { detectFalseAlignments } from './detect.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const REPORT_PATH = join(ROOT, 'data', 'report.json');
const COORD_TOL = 1e-9;
const METRIC_TOL = 1e-9;

function compareResults(refResults, batchResults) {
  let maxCoordDiff = 0;
  let sewableRef = 0;
  let sewableBatch = 0;
  let crossingTotalRef = 0;
  let crossingTotalBatch = 0;
  const mismatches = [];

  for (let i = 0; i < refResults.length; i++) {
    const a = refResults[i];
    const b = batchResults[i];
    if (a.sewable) sewableRef++;
    if (b.sewable) sewableBatch++;
    crossingTotalRef += a.crossingCount;
    crossingTotalBatch += b.crossingCount;

    const problems = [];
    if (a.crossingCount !== b.crossingCount) {
      problems.push(`crossingCount ${a.crossingCount}!=${b.crossingCount}`);
    }
    const n = Math.min(a.crossings.length, b.crossings.length);
    for (let k = 0; k < n; k++) {
      const c1 = a.crossings[k];
      const c2 = b.crossings[k];
      if (c1.a !== c2.a || c1.b !== c2.b) {
        problems.push(`crossing#${k} id ${c1.a}×${c1.b} != ${c2.a}×${c2.b}`);
      }
      const dx = Math.abs(c1.x - c2.x);
      const dy = Math.abs(c1.y - c2.y);
      if (dx > maxCoordDiff) maxCoordDiff = dx;
      if (dy > maxCoordDiff) maxCoordDiff = dy;
      if (dx > COORD_TOL || dy > COORD_TOL) {
        problems.push(`crossing#${k} coord diff (${dx.toExponential(2)},${dy.toExponential(2)})`);
      }
      if (Boolean(c1.collinear) !== Boolean(c2.collinear)) {
        problems.push(`crossing#${k} collinear flag mismatch`);
      }
    }
    if (a.sewable !== b.sewable) problems.push(`sewable ${a.sewable}!=${b.sewable}`);
    if (JSON.stringify(a.reasons) !== JSON.stringify(b.reasons)) {
      problems.push(`reasons ${JSON.stringify(a.reasons)} != ${JSON.stringify(b.reasons)}`);
    }
    const metricKeys = [
      ['seam', 'gapMM'], ['seam', 'angleDeg'], ['seam', 'alongMM'], ['seam', 'overlapMM'],
      ['reg', 'maxResidualMM'], ['reg', 'phaseOffsetMM'],
    ];
    for (const [grp, key] of metricKeys) {
      const v1 = a[grp][key];
      const v2 = b[grp][key];
      if (v1 === null || v2 === null) {
        if (v1 !== v2) problems.push(`${grp}.${key} ${v1}!=${v2}`);
      } else if (Math.abs(v1 - v2) > METRIC_TOL) {
        problems.push(`${grp}.${key} ${v1}!=${v2}`);
      }
    }
    if (problems.length && mismatches.length < 25) {
      mismatches.push({ index: i, pair: a.pair, mode: a.mode, problems: problems.slice(0, 8) });
    }
  }

  return {
    checked: refResults.length,
    mismatches: mismatches.length,
    mismatchSamples: mismatches,
    maxCoordinateDiffMM: maxCoordDiff,
    sewableCounts: { reference: sewableRef, batch: sewableBatch },
    crossingTotals: { reference: crossingTotalRef, batch: crossingTotalBatch },
    perfect: mismatches.length === 0 && maxCoordDiff <= COORD_TOL && sewableRef === sewableBatch,
  };
}

function checkPhysicalSamples(pairs, samples) {
  const worst = [];
  let maxErr = 0;
  let sumErr = 0;
  let checked = 0;
  for (const pair of pairs) {
    const pl = { i: -1, pair: pair.index, mode: 'physical', ...seamPose(pair) };
    const refOne = evaluateReference(pair, pl, { includeReadings: true });
    const batchOne = evaluateBatchOne(pair, pl, { includeReadings: true });
    const refMap = new Map(refOne.readings.A.concat(refOne.readings.B).map((r) => [r.id, r]));
    const batchMap = new Map(batchOne.readings.A.concat(batchOne.readings.B).map((r) => [r.id, r]));
    for (const rec of samples.readings.filter((r) => r.pairId === pair.id)) {
      const calc = refMap.get(rec.stripeId);
      const calcBatch = batchMap.get(rec.stripeId);
      if (!calc || !calcBatch) throw new Error(`实物读数缺少计算交点: ${rec.stripeId}`);
      const engineDiff = Math.hypot(calc.x - calcBatch.x, calc.y - calcBatch.y);
      if (engineDiff > 1e-9) throw new Error(`双引擎读数不一致 ${rec.stripeId}: ${engineDiff}`);
      const err = Math.hypot(calc.x - rec.x, calc.y - rec.y);
      sumErr += err;
      checked++;
      if (err > maxErr) maxErr = err;
      worst.push({ pairId: rec.pairId, stripeId: rec.stripeId, measured: [rec.x, rec.y], computed: [calc.x, calc.y], errorMM: err });
    }
  }
  worst.sort((p, q) => q.errorMM - p.errorMM);
  return {
    readings: checked,
    maxAbsErrorMM: maxErr,
    meanAbsErrorMM: sumErr / checked,
    gateMM: TOL.physicalReadMM,
    pass: maxErr < TOL.physicalReadMM,
    worst: worst.slice(0, 8),
  };
}

export async function runAcceptance(options = {}) {
  const workers = options.workers ?? Number(process.env.BATCH_WORKERS || 4);
  const writeReport = options.writeReport !== false;
  const pairs = buildPairs();
  const seq = generatePlacements(pairs, N_PLACEMENTS);
  const samples = buildPhysicalSamples(pairs);
  const detection = detectFalseAlignments(pairs);

  // 单次预热（不计入计时），让 JIT / 网格路径先热起来。
  evaluateBatchOne(pairs[0], seq[0]);

  const tRef0 = performance.now();
  const refResults = runReference(seq, pairs);
  const referenceMs = performance.now() - tRef0;

  const tBatch0 = performance.now();
  const batchResults = await runBatch(seq, pairs, { workers });
  const batchMs = performance.now() - tBatch0;

  const parity = compareResults(refResults, batchResults);
  const physical = checkPhysicalSamples(pairs, samples);

  const flaggedIds = detection.flagged.map((r) => r.pairId);
  const trapRow = detection.rows[TRAP_INDEX];
  const trapPass =
    detection.flagged.length === 1 &&
    flaggedIds[0] === pairs[TRAP_INDEX].id &&
    trapRow.falseAlignment === true &&
    Math.abs(Math.abs(trapRow.phaseOffsetAtSeamMM) - trapRow.halfCellMM) < 0.05;

  const batchUnder2s = batchMs < 2000;
  const ratioOK = batchMs < referenceMs / 3;

  const gates = {
    parity: parity.perfect,
    physical: physical.pass,
    trap: trapPass,
    batchUnder2s,
    speedRatio: ratioOK,
  };
  const pass = Object.values(gates).every(Boolean);

  const sampleIndexes = [0, 1, 2, seq.findIndex((p) => p.pair === TRAP_INDEX && p.mode === 'seam')];
  const sampleOutputs = sampleIndexes
    .filter((i) => i >= 0)
    .map((i) => ({
      index: i,
      placement: seq[i],
      reference: compact(refResults[i]),
      nativeBatch: compact(batchResults[i]),
    }));

  const report = {
    generatedAt: new Date().toISOString(),
    environment: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      hostCores: availableParallelism(),
      batchWorkers: workers,
    },
    spec: {
      pairCount: pairs.length,
      placementCount: seq.length,
      orderSeed: 0x517a7e11,
      order: 'P01..P18 轮转；同一 seq 数组先后送入两引擎',
      physicalErrorGateMM: TOL.physicalReadMM,
      batchTimeGateMS: 2000,
      ratioGate: 'nativeBatchMs < referenceMs / 3',
      coordinateCompareTolMM: COORD_TOL,
    },
    parity,
    physical,
    trap: {
      plantedPairId: pairs[TRAP_INDEX].id,
      detectedIds: flaggedIds,
      exactlyOne: detection.flagged.length === 1,
      row: trapRow,
      allRows: detection.rows,
      pass: trapPass,
    },
    timing: {
      referencePerStripeMs: referenceMs,
      nativeBatchMs: batchMs,
      speedupVsReference: referenceMs / batchMs,
      batchVsReferenceRatio: batchMs / referenceMs,
      batchUnder2s,
      ratioUnderOneThird: ratioOK,
    },
    gates,
    pass,
    sampleOutputs,
  };

  if (writeReport) {
    mkdirSync(dirname(REPORT_PATH), { recursive: true });
    writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2), 'utf8');
  }

  if (!options.silent) printReport(report);
  return report;
}

function compact(r) {
  return {
    i: r.i,
    pair: r.pair,
    mode: r.mode,
    pose: r.pose,
    crossings: r.crossings.slice(0, 12),
    crossingCount: r.crossingCount,
    seam: r.seam,
    reg: r.reg,
    sewable: r.sewable,
    reasons: r.reasons,
  };
}

function line(label, value, ok) {
  const mark = ok === undefined ? '·' : ok ? 'PASS' : 'FAIL';
  const color = ok === undefined ? '' : ok ? '\x1b[32m' : '\x1b[31m';
  const reset = '\x1b[0m';
  console.log(`  ${color}${mark.padEnd(4)}${reset} ${label}: ${value}`);
}

export function printReport(r) {
  console.log('\n================ 条纹布对花 · 6 万摆位双引擎验收 ================');
  console.log(`环境: Node ${r.environment.node} ${r.environment.platform}/${r.environment.arch}，主机 ${r.environment.hostCores} 核，批查询 worker=${r.environment.batchWorkers}`);
  console.log(`\n[1] 同序核对 (${r.spec.placementCount} 摆位 × ${r.spec.pairCount} 对纸样)`);
  line('结果完全一致', `${r.parity.perfect ? '是' : '否'}；不一致摆位 ${r.parity.mismatches}；交点最大坐标差 ${r.parity.maxCoordinateDiffMM.toExponential(2)} mm`, r.parity.perfect);
  line('相交条纹总数', `参照 ${r.parity.crossingTotals.reference} / 批查询 ${r.parity.crossingTotals.batch}`);
  line('可缝合结论计数', `参照 ${r.parity.sewableCounts.reference} / 批查询 ${r.parity.sewableCounts.batch}`);
  console.log('\n[2] 实物样片交点读数 (误差门槛 0.15 mm)');
  line('读数数量 / 最大误差', `${r.physical.readings} 点；max=${r.physical.maxAbsErrorMM.toFixed(4)} mm；mean=${r.physical.meanAbsErrorMM.toFixed(4)} mm`, r.physical.pass);
  console.log('\n[3] 半格假对齐坑检测');
  line('命中纸样', `${r.trap.detectedIds.join(', ') || '无'}（埋坑为 ${r.trap.plantedPairId}，恰好 1 对）`, r.trap.pass);
  const tr = r.trap.row;
  console.log(`      ${tr.pairId}: 外边沿齐平误差=${tr.edgeFlushMM.toExponential(1)}mm，缝线间隙=${tr.seamGapMM.toFixed(3)}mm，` +
    `相位偏移=${tr.phaseOffsetAtSeamMM.toFixed(3)}mm（半格=${tr.halfCellMM}mm），结论=${tr.sewableAtSeamPose ? '可缝合' : '不可缝合'} ${tr.reasonsAtSeamPose.join('/')}`);
  console.log('\n[4] 性能闸门（四核口径，4 worker）');
  line('原生批查询耗时', `${r.timing.nativeBatchMs.toFixed(1)} ms（门槛 2000 ms）`, r.timing.batchUnder2s);
  line('逐条参照耗时', `${r.timing.referencePerStripeMs.toFixed(1)} ms（单线程朴素双循环）`);
  line('加速比 / 占比', `加速 ${r.timing.speedupVsReference.toFixed(2)}×；批查询占参照 ${(r.timing.batchVsReferenceRatio * 100).toFixed(1)}%（要求 < 33.3%）`, r.timing.ratioUnderOneThird);
  console.log(`\n总判定: ${r.pass ? '\x1b[32m全部闸门通过 ✓\x1b[0m' : '\x1b[31m存在未通过闸门 ✗\x1b[0m'}`);
  console.log(`报告已写入 data/report.json\n`);
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
  runAcceptance()
    .then((r) => process.exit(r.pass ? 0 : 2))
    .catch((err) => {
      console.error('验收运行失败:', err);
      process.exit(1);
    });
}
