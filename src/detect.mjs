// 假对齐检测：只依赖几何读数，不读取夹具里的 plantedDefect 答案键。
// 在“缝线对齐摆位”下，缝线几何应重合；此时沿缝线方向的同序号条纹相位残差
// 若稳定等于半个条纹循环，即判定为“外边沿/缝线几何齐平但对花错开半格”。

import { segmentDistance } from './geom.mjs';
import { buildScene, analyzeScene, TOL } from './eval.mjs';
import { buildPairs, edgePose, seamPose } from './fixtures.mjs';

export function detectPair(pair) {
  const edge = edgePose(pair);
  const seam = seamPose(pair);

  const edgeScene = buildScene(pair, edge);
  const seamScene = buildScene(pair, seam);
  const edgeAnalysis = analyzeScene(edgeScene);
  const seamAnalysis = analyzeScene(seamScene);

  const edgeFlushMM = segmentDistance(edgeScene.outerA, edgeScene.outerB);
  const phaseAtEdge = edgeAnalysis.reg.phaseOffsetMM;
  const phaseAtSeam = seamAnalysis.reg.phaseOffsetMM;
  const halfCell = pair.halfCell;

  const seamGeometryAligned =
    seamAnalysis.seam.gapMM <= TOL.seamGapMM &&
    seamAnalysis.seam.angleDeg <= TOL.seamAngleDeg &&
    Math.abs(seamAnalysis.seam.alongMM) <= TOL.seamAlongMM;

  const halfCellShift =
    seamGeometryAligned && Math.abs(Math.abs(phaseAtSeam) - halfCell) < 0.05;

  return {
    pairId: pair.id,
    index: pair.index,
    name: pair.name,
    pitchMM: pair.pitch,
    halfCellMM: halfCell,
    edgeFlushMM,
    edgePoseSeamGapMM: edgeAnalysis.seam.gapMM,
    phaseOffsetAtEdgeMM: phaseAtEdge,
    seamGapMM: seamAnalysis.seam.gapMM,
    seamAngleDeg: seamAnalysis.seam.angleDeg,
    seamAlongMM: seamAnalysis.seam.alongMM,
    phaseOffsetAtSeamMM: phaseAtSeam,
    stripeMaxResidualMM: seamAnalysis.reg.maxResidualMM,
    sewableAtSeamPose: seamAnalysis.sewable,
    reasonsAtSeamPose: seamAnalysis.reasons,
    falseAlignment: edgeFlushMM < 1e-6 && halfCellShift,
  };
}

export function detectFalseAlignments(pairs = buildPairs()) {
  const rows = pairs.map(detectPair);
  const flagged = rows.filter((r) => r.falseAlignment);
  return { rows, flagged };
}
