#!/usr/bin/env node
// 命令行：扫描 18 对纸样，输出每对的外边沿/缝线/半格相位核对表与假对齐命中。
import { detectFalseAlignments } from './detect.mjs';

const { rows, flagged } = detectFalseAlignments();
console.log('纸样     节距  半格   外边沿齐平  缝线间隙  夹角    沿轴错位  相位偏移   对花结论   假对齐');
for (const r of rows) {
  const verdict = r.sewableAtSeamPose ? '可缝合' : `不可缝(${r.reasonsAtSeamPose.join('+')})`;
  console.log(
    `${r.pairId}  ${String(r.pitchMM).padStart(4)}  ${String(r.halfCellMM).padStart(4)}  ` +
    `${r.edgeFlushMM.toFixed(3).padStart(9)}  ${r.seamGapMM.toFixed(3).padStart(7)}  ` +
    `${r.seamAngleDeg.toFixed(4).padStart(7)}  ${r.seamAlongMM.toFixed(3).padStart(8)}  ` +
    `${r.phaseOffsetAtSeamMM.toFixed(3).padStart(8)}  ${verdict.padEnd(22)}  ${r.falseAlignment ? '★ 命中' : ''}`,
  );
}
console.log(`\n假对齐命中: ${flagged.map((r) => r.pairId).join(', ') || '无'}（要求恰好 1 对：P13）`);
process.exit(flagged.length === 1 && flagged[0].pairId === 'P13' ? 0 : 2);
