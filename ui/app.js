'use strict';
/* 条纹布对花操作台前端：画布只负责渲染与交互，所有几何结论来自 /api/query（原生批查询内核）。 */

const $ = (id) => document.getElementById(id);
const RAD = Math.PI / 180;

const REASON_LABELS = {
  seam_gap: '两条缝线法向间距超差（> 0.20 mm）',
  seam_angle: '缝线夹角超差（> 0.08°）',
  seam_along: '缝线沿缝线方向错位超差（> 0.50 mm）',
  seam_overlap: '缝线段重叠长度不足 99%',
  stripe_mismatch: '条纹对位残差超差（> 0.50 mm，可能错开半格）',
};
const TOL = { seamGap: 0.2, seamAngle: 0.08, seamAlong: 0.5, stripe: 0.5 };

const state = {
  pairs: null,
  pairById: new Map(),
  detect: null,
  pairId: 'P01',
  pose: { x: 0, y: 0, theta: 0 },
  last: null,
  view: { scale: 1, cx: 0, cy: 0, w: 800, h: 600 },
  showGrid: true,
  drag: null,
  crossScreen: [],
  hoverIndex: -1,
  querySeq: 0,
  queryQueued: false,
  lastReport: null,
};

const canvas = $('benchCanvas');
const ctx = canvas.getContext('2d');
const wrap = $('canvasWrap');
const tip = $('hoverTip');

/* ---------------- 坐标与几何辅助（与 src/geom.mjs 同一套约定） ---------------- */

function transformLocal(p, pose) {
  const c = Math.cos(pose.theta);
  const s = Math.sin(pose.theta);
  return [pose.x + p[0] * c - p[1] * s, pose.y + p[0] * s + p[1] * c];
}

function w2sX(wx) { return state.view.w / 2 + (wx - state.view.cx) * state.view.scale; }
function w2sY(wy) { return state.view.h / 2 - (wy - state.view.cy) * state.view.scale; }
function s2w(sx, sy) {
  return [
    state.view.cx + (sx - state.view.w / 2) / state.view.scale,
    state.view.cy - (sy - state.view.h / 2) / state.view.scale,
  ];
}

function resizeCanvas() {
  const rect = wrap.getBoundingClientRect();
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  state.view.w = rect.width;
  state.view.h = rect.height;
  canvas.width = Math.round(rect.width * dpr);
  canvas.height = Math.round(rect.height * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  render();
}

function fitView() {
  const pair = state.pairById.get(state.pairId);
  if (!pair) return;
  const corners = [
    [0, 0], [pair.L.width, 0], [pair.L.width, pair.L.height], [0, pair.L.height],
  ].map((p) => p);
  const rPose = state.pose;
  const rc = [[0, 0], [pair.R.width, 0], [pair.R.width, pair.R.height], [0, pair.R.height]]
    .map((p) => transformLocal(p, rPose));
  const all = corners.concat(rc);
  const xs = all.map((p) => p[0]);
  const ys = all.map((p) => p[1]);
  const minX = Math.min(...xs), maxX = Math.max(...xs);
  const minY = Math.min(...ys), maxY = Math.max(...ys);
  const bw = Math.max(1, maxX - minX), bh = Math.max(1, maxY - minY);
  const scale = Math.min((state.view.w - 90) / bw, (state.view.h - 110) / bh);
  state.view.scale = Math.max(0.05, Math.min(8, scale));
  state.view.cx = (minX + maxX) / 2;
  state.view.cy = (minY + maxY) / 2;
  $('zoomLabel').textContent = `${Math.round(state.view.scale * 100)}%`;
  render();
}

/* ---------------- 渲染 ---------------- */

function pathWorld(points) {
  ctx.beginPath();
  points.forEach((p, i) => {
    const sx = w2sX(p[0]);
    const sy = w2sY(p[1]);
    if (i === 0) ctx.moveTo(sx, sy); else ctx.lineTo(sx, sy);
  });
  ctx.closePath();
}

function strokeWorldSeg(s, color, widthPx, dash = [], dashOffset = 0) {
  ctx.save();
  ctx.strokeStyle = color;
  ctx.lineWidth = widthPx;
  ctx.setLineDash(dash);
  ctx.lineDashOffset = dashOffset;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(w2sX(s.ax), w2sY(s.ay));
  ctx.lineTo(w2sX(s.bx), w2sY(s.by));
  ctx.stroke();
  ctx.restore();
}

function drawGrid() {
  if (!state.showGrid) return;
  const [wx0, wy1] = s2w(0, 0);
  const [wx1, wy0] = s2w(state.view.w, state.view.h);
  const step = 20;
  ctx.save();
  ctx.lineWidth = 1;
  ctx.font = '10px ui-monospace, monospace';
  for (let x = Math.floor(wx0 / step) * step; x <= wx1; x += step) {
    const major = Math.round(x / 100) === x / 100;
    ctx.strokeStyle = major ? 'rgba(30,41,59,.16)' : 'rgba(30,41,59,.07)';
    ctx.beginPath();
    ctx.moveTo(w2sX(x), 0);
    ctx.lineTo(w2sX(x), state.view.h);
    ctx.stroke();
    if (major) {
      ctx.fillStyle = 'rgba(71,85,105,.75)';
      ctx.fillText(`${x}`, w2sX(x) + 3, state.view.h - 6);
    }
  }
  for (let y = Math.floor(wy0 / step) * step; y <= wy1; y += step) {
    const major = Math.round(y / 100) === y / 100;
    ctx.strokeStyle = major ? 'rgba(30,41,59,.16)' : 'rgba(30,41,59,.07)';
    ctx.beginPath();
    ctx.moveTo(0, w2sY(y));
    ctx.lineTo(state.view.w, w2sY(y));
    ctx.stroke();
    if (major) {
      ctx.fillStyle = 'rgba(71,85,105,.75)';
      ctx.fillText(`${y}`, 4, w2sY(y) - 3);
    }
  }
  ctx.restore();
}

function drawPiece(piece, pose, palette, role) {
  const W = piece.width, H = piece.height;
  const transform = (p) => transformLocal(p, pose);
  const rectPts = [[0, 0], [W, 0], [W, H], [0, H]].map(transform);

  // 裁片底色
  pathWorld(rectPts);
  ctx.fillStyle = palette.wash;
  ctx.globalAlpha = 0.55;
  ctx.fill();
  ctx.globalAlpha = 1;

  // 条纹色带
  for (const st of piece.stripes) {
    const hw = st.bandWidth / 2;
    const quad = [
      [0, st.y - hw], [W, st.y - hw], [W, st.y + hw], [0, st.y + hw],
    ].map(transform);
    pathWorld(quad);
    ctx.fillStyle = palette.ink;
    ctx.globalAlpha = 0.82;
    ctx.fill();
    ctx.globalAlpha = 1;
    // 条纹中心线
    const a = transform([0, st.y]);
    const b = transform([W, st.y]);
    ctx.strokeStyle = 'rgba(15,23,42,.5)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(w2sX(a[0]), w2sY(a[1]));
    ctx.lineTo(w2sX(b[0]), w2sY(b[1]));
    ctx.stroke();
  }

  // 外边沿
  pathWorld(rectPts);
  ctx.strokeStyle = '#0f172a';
  ctx.lineWidth = 2.6;
  ctx.lineJoin = 'round';
  ctx.stroke();

  // 裁片标签：L 片放在左上角（远离右侧缝线），R 片放在右上角（远离左侧缝线）。
  const rightAligned = role === 'R';
  const labelAnchor = transform(rightAligned ? [W - 8, H - 14] : [8, H - 14]);
  const lx = w2sX(labelAnchor[0]), ly = w2sY(labelAnchor[1]);
  ctx.font = '600 12px "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif';
  const text = piece.label;
  const tw = ctx.measureText(text).width;
  const pillX = rightAligned ? lx - tw - 10 : lx - 6;
  ctx.fillStyle = 'rgba(15,23,42,.82)';
  roundRect(pillX, ly - 15, tw + 12, 20, 6);
  ctx.fill();
  ctx.fillStyle = '#fff';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  ctx.fillText(text, rightAligned ? pillX + 6 : lx, ly);
}

function roundRect(x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function drawSeamTicksAndCrossings() {
  const data = state.last;
  if (!data) return;
  const scene = data.scene;
  const readings = data.result.readings;
  const drawTicks = (points, seam, color, sideSign) => {
    const dx = seam.bx - seam.ax, dy = seam.by - seam.ay;
    const len = Math.hypot(dx, dy) || 1;
    // 世界方向 (dx,dy) 经 y 翻转映射到屏幕 (dx,-dy)，其屏幕法向取 (-dy,-dx) 方向。
    const nsx = -dy / len;
    const nsy = -dx / len;
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.8;
    ctx.lineCap = 'round';
    for (const r of points) {
      const sx = w2sX(r.x), sy = w2sY(r.y);
      ctx.beginPath();
      ctx.moveTo(sx, sy);
      ctx.lineTo(sx + nsx * 9 * sideSign, sy + nsy * 9 * sideSign);
      ctx.stroke();
    }
    ctx.restore();
  };
  if (readings) {
    // 缝线白色光晕（压在条纹色带之上保证可读），再画两条虚线；
    // 完全重合时红蓝虚线相位错开半周期，形成红蓝交错的“同一条缝线”信号。
    strokeWorldSeg(scene.seamA, 'rgba(255,255,255,.8)', 6.5);
    strokeWorldSeg(scene.seamB, 'rgba(255,255,255,.8)', 6.5);
    strokeWorldSeg(scene.seamA, 'rgba(220,38,38,.96)', 3.2, [11, 7], 0);
    strokeWorldSeg(scene.seamB, 'rgba(37,99,235,.96)', 3.2, [11, 7], 9);

    drawTicks(readings.A, scene.seamA, '#dc2626', 1);
    drawTicks(readings.B, scene.seamB, '#2563eb', -1);
  }

  // 缝线名称（带白底，避开交点列）
  ctx.font = '700 11px "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif';
  const midA = { x: (scene.seamA.ax + scene.seamA.bx) / 2, y: (scene.seamA.ay + scene.seamA.by) / 2 };
  const midB = { x: (scene.seamB.ax + scene.seamB.bx) / 2, y: (scene.seamB.ay + scene.seamB.by) / 2 };
  const labelAt = (worldX, worldY, text, color, dx) => {
    const sx = w2sX(worldX) + dx;
    const sy = w2sY(worldY) - 12;
    const tw = ctx.measureText(text).width;
    ctx.fillStyle = 'rgba(255,255,255,.85)';
    roundRect(sx - 3, sy - 11, tw + 6, 15, 4);
    ctx.fill();
    ctx.fillStyle = color;
    ctx.fillText(text, sx, sy);
  };
  labelAt(midA.x, midA.y, '缝线 A', '#dc2626', -48);
  labelAt(midB.x, midB.y, '缝线 R', '#2563eb', 16);

  // 条纹相交点
  state.crossScreen = [];
  for (const c of data.result.crossings) {
    const sx = w2sX(c.x), sy = w2sY(c.y);
    state.crossScreen.push({ sx, sy, rec: c });
    ctx.beginPath();
    ctx.arc(sx, sy, state.hoverIndex === state.crossScreen.length - 1 ? 7 : 5, 0, Math.PI * 2);
    ctx.fillStyle = '#f59e0b';
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.strokeStyle = '#fff';
    ctx.stroke();
  }
}

function render() {
  if (!state.pairs) return;
  const pair = state.pairById.get(state.pairId);
  if (!pair) return;
  ctx.clearRect(0, 0, state.view.w, state.view.h);
  ctx.fillStyle = '#fbfdff';
  ctx.fillRect(0, 0, state.view.w, state.view.h);
  drawGrid();
  drawPiece(pair.L, { x: 0, y: 0, theta: 0 }, pair.palette, 'L');
  drawPiece(pair.R, state.pose, pair.palette, 'R');
  drawSeamTicksAndCrossings();
}

/* ---------------- 服务端查询与指标面板 ---------------- */

function setStatus(text, busy = false) {
  const el = $('queryStatus');
  el.textContent = text;
  el.classList.toggle('busy', busy);
}

function scheduleQuery() {
  if (state.queryQueued) return;
  state.queryQueued = true;
  requestAnimationFrame(() => {
    state.queryQueued = false;
    runQuery();
  });
}

async function runQuery() {
  const seq = ++state.querySeq;
  setStatus('原生批查询计算中…', true);
  try {
    const res = await fetch('/api/query', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pairId: state.pairId, pose: state.pose }),
    });
    const data = await res.json();
    if (seq !== state.querySeq) return;
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    state.last = data;
    updateMetrics(data);
    render();
    setStatus(`已同步 · 批查询内核 ${data.elapsedMs} ms · ${data.result.crossingCount} 个条纹相交点`);
  } catch (err) {
    if (seq !== state.querySeq) return;
    setStatus(`查询失败：${err.message}`, false);
  }
}

function fmt(v, digits = 3) {
  if (v === null || v === undefined || Number.isNaN(v)) return '–';
  return Number(v).toFixed(digits);
}

function setMetric(id, value, ok, warn) {
  const el = $(id);
  el.textContent = value;
  el.className = ok ? 'good' : warn ? 'warn' : 'bad';
}

function updateMetrics(data) {
  const r = data.result;
  const s = r.seam;
  $('canvasPairName').textContent = `${data.pairId} · ${state.pairById.get(data.pairId).name}`;
  const modeText = { edge: '外边沿摆位', seam: '缝线对齐摆位', free: '自由摆位', ui: '手动摆位' }[r.mode] || '手动摆位';
  $('canvasMode').textContent = modeText;

  const ogEl = $('mOuterGap');
  ogEl.textContent = `${fmt(data.outerGapMM)} mm`;
  ogEl.className = data.outerGapMM <= 0.2 ? 'good' : data.outerGapMM <= 30 ? 'warn' : 'bad';
  ogEl.title = data.outerGapMM <= 0.2
    ? '两条拼合外边沿完全重合'
    : '外边沿尚未齐平；缝线对齐位该间距等于两侧缝份之和，属布局几何而非误差';
  setMetric('mSeamGap', `${fmt(s.gapMM)} mm`, s.gapMM <= TOL.seamGap, s.gapMM <= 1);
  setMetric('mSeamAngle', `${fmt(s.angleDeg, 4)}°`, s.angleDeg <= TOL.seamAngle, s.angleDeg <= 0.3);
  setMetric('mSeamAlong', `${fmt(s.alongMM)} mm`, Math.abs(s.alongMM) <= TOL.seamAlong, Math.abs(s.alongMM) <= 2);
  const ratio = s.overlapMM / s.seamLengthMM;
  setMetric('mSeamOverlap', `${fmt(s.overlapMM, 1)} / ${fmt(s.seamLengthMM, 0)} mm`, ratio >= 0.99, ratio >= 0.95);
  const maxR = r.reg.maxResidualMM;
  setMetric('mRegMax', maxR === null ? '–' : `${fmt(maxR)} mm`, maxR !== null && maxR <= TOL.stripe, maxR !== null && maxR <= 2);
  const phase = r.reg.phaseOffsetMM;
  const pair = state.pairById.get(data.pairId);
  const half = pair ? pair.halfCell : 0;
  const phaseBadHalf = Math.abs(Math.abs(phase) - half) < 0.05;
  setMetric('mPhaseOffset', `${fmt(phase)} mm`, Math.abs(phase) <= TOL.stripe && !phaseBadHalf, Math.abs(phase) <= 2);

  $('mCrossCount').textContent = r.crossingCount;
  $('mMatched').textContent = r.reg.matchedPairs;

  const badge = $('verdictBadge');
  if (r.sewable) {
    badge.textContent = '可缝合';
    badge.className = 'verdict-badge verdict-ok';
  } else {
    badge.textContent = '不可缝合';
    badge.className = 'verdict-badge verdict-bad';
  }
  const reasons = $('reasonList');
  reasons.innerHTML = '';
  if (r.sewable) {
    const li = document.createElement('li');
    li.className = 'ok-line';
    li.textContent = '缝线几何与条纹对花残差均在容差内，可以走针缝合';
    reasons.appendChild(li);
  } else {
    for (const code of r.reasons) {
      const li = document.createElement('li');
      li.textContent = REASON_LABELS[code] || code;
      reasons.appendChild(li);
    }
  }

  const tbody = $('pairsBody');
  tbody.innerHTML = '';
  const pairs = (data.result.readings?.pairs || []).slice()
    .sort((a, b) => b.residualMM - a.residualMM)
    .slice(0, 80);
  for (const p of pairs) {
    const tr = document.createElement('tr');
    if (p.residualMM > TOL.stripe) tr.className = 'bad-row';
    tr.innerHTML = `<td>${p.a}</td><td>${p.b}</td><td>${fmt(p.residualMM)}</td><td>${fmt(p.alongMM)}</td>`;
    tbody.appendChild(tr);
  }
}

/* ---------------- 纸样列表与假对齐面板 ---------------- */

function renderPairList() {
  const list = $('pairList');
  list.innerHTML = '';
  const flagMap = new Map((state.detect?.rows || []).map((r) => [r.pairId, r]));
  for (const p of state.pairs.pairs) {
    const row = flagMap.get(p.id);
    const item = document.createElement('button');
    item.className = 'pair-item' + (p.id === state.pairId ? ' active' : '');
    item.dataset.id = p.id;
    item.innerHTML = `
      <span class="pair-swatch" style="background:${p.palette.wash}"></span>
      <span class="pair-id">${p.id}${row?.falseAlignment ? ' <span class="pair-star">★</span>' : ''}</span>
      <span class="pair-meta">${p.pitch}mm · ${p.L.stripes.length}纹</span>
      <span class="pair-dot ${row?.falseAlignment ? 'bad' : ''}" title="${row?.falseAlignment ? '检测到半格假对齐' : '几何核对正常'}"></span>`;
    item.addEventListener('click', () => selectPair(p.id));
    list.appendChild(item);
  }
}

function renderTrapPanel() {
  const body = $('trapBody');
  const flagged = state.detect?.flagged || [];
  $('trapCount').textContent = flagged.length ? `${flagged.length} 对命中` : '无异常';
  $('trapCount').className = 'badge ' + (flagged.length ? 'badge-bad' : 'badge-ok');
  if (!flagged.length) {
    body.innerHTML = `<div class="trap-ok">18 对纸样在缝线对齐位全部通过：外边沿齐平且条纹相位无半格错位。</div>`;
    return;
  }
  const f = flagged[0];
  body.innerHTML = `
    <div class="trap-alert">
      <strong>★ ${f.pairId} 半格假对齐：外边沿完全齐平，缝线几何也能重合，条纹却错开半格</strong>
      外边沿齐平位误差 <b>${f.edgeFlushMM.toExponential(1)} mm</b>；缝线对齐位间隙 ${f.seamGapMM.toFixed(3)} mm、
      夹角 ${f.seamAngleDeg.toFixed(4)}°；但同序号条纹沿缝线的相位残差稳定为
      <b>${f.phaseOffsetAtSeamMM.toFixed(2)} mm</b>，恰为半格（节距 ${f.pitchMM} mm / 2 = ${f.halfCellMM} mm）。
      只对外边沿会误判“已对齐”；按走针缝线对花，结论为 <b>不可缝合（stripe_mismatch）</b>。
      <button class="btn btn-warn btn-locate" id="btnLocateTrap">从外边沿齐平位定位 ${f.pairId}</button>
    </div>
    <div>
      <div class="trap-row"><span>全部纸样 · 缝线对齐位相位扫描（点击定位）</span></div>
      ${state.detect.rows.map((r) => `
        <div class="trap-row" style="cursor:pointer" data-locate="${r.pairId}">
          <span>${r.pairId}${r.falseAlignment ? ' ★' : ''}</span>
          <b style="color:${r.falseAlignment ? '#b91c1c' : '#15803d'}">${r.phaseOffsetAtSeamMM.toFixed(2)} mm</b>
        </div>`).join('')}
    </div>`;
  $('btnLocateTrap').addEventListener('click', () => selectPair(f.pairId, { pose: 'edge' }));
  body.querySelectorAll('[data-locate]').forEach((el) =>
    el.addEventListener('click', () => selectPair(el.dataset.locate, { pose: 'edge' })));
}

function configureControlRanges(pair) {
  const seamX = pair.L.seam.a[0] - pair.R.seam.a[0];
  const edgeX = pair.L.width;
  const xMin = Math.floor(Math.min(seamX, edgeX) - 90);
  const xMax = Math.ceil(Math.max(seamX, edgeX) + 90);
  $('xRange').min = xMin;
  $('xRange').max = xMax;
  $('xNum').min = xMin;
  $('xNum').max = xMax;
}

function syncControls() {
  const deg = state.pose.theta / RAD;
  const xr = $('xRange');
  xr.value = Math.max(Number(xr.min), Math.min(Number(xr.max), state.pose.x));
  $('xNum').value = state.pose.x.toFixed(2);
  $('yRange').value = state.pose.y;
  $('yNum').value = state.pose.y.toFixed(2);
  $('tRange').value = Math.max(-12, Math.min(12, deg));
  $('tNum').value = deg.toFixed(2);
}

function setPose(pose, { fit = false } = {}) {
  state.pose = { x: pose.x, y: pose.y, theta: pose.theta || 0 };
  syncControls();
  if (fit) fitView();
  render();
  scheduleQuery();
}

function selectPair(id, opts = {}) {
  const pair = state.pairById.get(id);
  if (!pair) return;
  state.pairId = id;
  document.querySelectorAll('.pair-item').forEach((el) =>
    el.classList.toggle('active', el.dataset.id === id));
  configureControlRanges(pair);
  const initial = opts.pose === 'edge'
    ? { x: pair.L.width, y: 0, theta: 0 }
    : { x: pair.L.seam.a[0] - pair.R.seam.a[0], y: 0, theta: 0 };
  setPose(initial, { fit: true });
}

/* ---------------- 画布交互 ---------------- */

function canvasPoint(evt) {
  const rect = canvas.getBoundingClientRect();
  return { x: evt.clientX - rect.left, y: evt.clientY - rect.top };
}

function pointInPolygon(px, py, pts) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const xi = pts[i][0], yi = pts[i][1], xj = pts[j][0], yj = pts[j][1];
    const intersect = ((yi > py) !== (yj > py)) &&
      (px < (xj - xi) * (py - yi) / ((yj - yi) || 1e-12) + xi);
    if (intersect) inside = !inside;
  }
  return inside;
}

function hitRightPiece(sx, sy) {
  const pair = state.pairById.get(state.pairId);
  if (!pair) return false;
  const [wx, wy] = s2w(sx, sy);
  const corners = [[0, 0], [pair.R.width, 0], [pair.R.width, pair.R.height], [0, pair.R.height]]
    .map((p) => transformLocal(p, state.pose));
  if (pointInPolygon(wx, wy, corners)) return true;
  // 靠近 R 缝线也算抓住
  const s = state.last?.scene?.seamB;
  if (s) {
    const ax = w2sX(s.ax), ay = w2sY(s.ay), bx = w2sX(s.bx), by = w2sY(s.by);
    const dx = bx - ax, dy = by - ay;
    const t = Math.max(0, Math.min(1, ((sx - ax) * dx + (sy - ay) * dy) / (dx * dx + dy * dy || 1)));
    const cx = ax + t * dx, cy = ay + t * dy;
    if (Math.hypot(sx - cx, sy - cy) < 12) return true;
  }
  return false;
}

canvas.addEventListener('pointerdown', (evt) => {
  canvas.setPointerCapture(evt.pointerId);
  const p = canvasPoint(evt);
  if (hitRightPiece(p.x, p.y)) {
    state.drag = { mode: 'r', sx: p.x, sy: p.y, px: state.pose.x, py: state.pose.y };
    canvas.style.cursor = 'grabbing';
  } else {
    state.drag = { mode: 'pan', sx: p.x, sy: p.y, cx: state.view.cx, cy: state.view.cy };
    canvas.style.cursor = 'grabbing';
  }
  hideTip();
});

canvas.addEventListener('pointermove', (evt) => {
  const p = canvasPoint(evt);
  if (state.drag) {
    if (state.drag.mode === 'r') {
      const dxw = (p.x - state.drag.sx) / state.view.scale;
      const dyw = -(p.y - state.drag.sy) / state.view.scale;
      state.pose.x = state.drag.px + dxw;
      state.pose.y = state.drag.py + dyw;
      syncControls();
      render();
      scheduleQuery();
    } else {
      state.view.cx = state.drag.cx - (p.x - state.drag.sx) / state.view.scale;
      state.view.cy = state.drag.cy + (p.y - state.drag.sy) / state.view.scale;
      render();
    }
    return;
  }
  // 悬停交点
  let best = -1, bestD = 10;
  state.crossScreen.forEach((c, i) => {
    const d = Math.hypot(c.sx - p.x, c.sy - p.y);
    if (d < bestD) { bestD = d; best = i; }
  });
  state.hoverIndex = best;
  if (best >= 0) {
    const c = state.crossScreen[best];
    tip.hidden = false;
    tip.innerHTML = `<b>${c.rec.a}</b> × <b>${c.rec.b}</b><br/>交点 (x, y) = (${c.rec.x.toFixed(3)}, ${c.rec.y.toFixed(3)}) mm${c.rec.collinear ? '<br/>共线重叠（取中点）' : ''}`;
    const rect = wrap.getBoundingClientRect();
    tip.style.left = `${Math.min(p.x + 14, rect.width - 270)}px`;
    tip.style.top = `${Math.min(p.y + 14, rect.height - 70)}px`;
    canvas.style.cursor = 'pointer';
    render();
  } else {
    hideTip();
    canvas.style.cursor = hitRightPiece(p.x, p.y) ? 'move' : 'default';
    if (state.hoverIndex !== -1) render();
  }
});

function endDrag(evt) {
  if (state.drag) {
    state.drag = null;
    canvas.style.cursor = 'default';
    try { canvas.releasePointerCapture(evt.pointerId); } catch { /* noop */ }
  }
}
canvas.addEventListener('pointerup', endDrag);
canvas.addEventListener('pointercancel', endDrag);
canvas.addEventListener('pointerleave', () => { if (!state.drag) hideTip(); });

function hideTip() { tip.hidden = true; state.hoverIndex = -1; }

canvas.addEventListener('wheel', (evt) => {
  evt.preventDefault();
  const p = canvasPoint(evt);
  const [wx, wy] = s2w(p.x, p.y);
  const factor = Math.exp(-evt.deltaY * 0.0012);
  state.view.scale = Math.max(0.05, Math.min(10, state.view.scale * factor));
  state.view.cx = wx - (p.x - state.view.w / 2) / state.view.scale;
  state.view.cy = wy + (p.y - state.view.h / 2) / state.view.scale;
  $('zoomLabel').textContent = `${Math.round(state.view.scale * 100)}%`;
  render();
}, { passive: false });

canvas.addEventListener('dblclick', fitView);

/* ---------------- 控件绑定 ---------------- */

function bindPoseInput(rangeId, numId, key, isAngle) {
  const range = $(rangeId), num = $(numId);
  const apply = (raw, fromNum) => {
    let v = Number(raw);
    if (!Number.isFinite(v)) return;
    if (isAngle) state.pose.theta = v * RAD;
    else state.pose[key] = v;
    num.value = v.toFixed(2);
    if (fromNum) range.value = Math.max(Number(range.min), Math.min(Number(range.max), v));
    render();
    scheduleQuery();
  };
  range.addEventListener('input', () => apply(range.value, false));
  num.addEventListener('change', () => apply(num.value, true));
}
bindPoseInput('xRange', 'xNum', 'x', false);
bindPoseInput('yRange', 'yNum', 'y', false);
bindPoseInput('tRange', 'tNum', 'theta', true);

$('chkGrid').addEventListener('change', (e) => { state.showGrid = e.target.checked; render(); });
$('btnFit').addEventListener('click', fitView);
$('btnZoomIn').addEventListener('click', () => zoomBy(1.2));
$('btnZoomOut').addEventListener('click', () => zoomBy(1 / 1.2));
function zoomBy(f) {
  state.view.scale = Math.max(0.05, Math.min(10, state.view.scale * f));
  $('zoomLabel').textContent = `${Math.round(state.view.scale * 100)}%`;
  render();
}

$('btnEdgePose').addEventListener('click', () => {
  const p = state.pairById.get(state.pairId);
  setPose({ x: p.L.width, y: 0, theta: 0 }, { fit: true });
});
$('btnSeamPose').addEventListener('click', () => {
  const p = state.pairById.get(state.pairId);
  setPose({ x: p.L.seam.a[0] - p.R.seam.a[0], y: 0, theta: 0 }, { fit: true });
});
$('btnCompensate').addEventListener('click', () => {
  const p = state.pairById.get(state.pairId);
  setPose({ x: p.L.seam.a[0] - p.R.seam.a[0], y: -p.halfCell, theta: 0 }, { fit: true });
});
$('btnReset').addEventListener('click', () => {
  const p = state.pairById.get(state.pairId);
  setPose({ x: p.L.width, y: 0, theta: 0 }, { fit: true });
});

window.addEventListener('keydown', (evt) => {
  const tag = (evt.target.tagName || '').toLowerCase();
  if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
  if (evt.key === 'Escape') {
    if (patchState.open) { closePatchModal(); return; }
    if ($('reportModal').hidden === false) { closeModal(); return; }
  }
  if ($('reportModal').hidden === false || patchState.open) return;
  const step = evt.shiftKey ? 1 : 0.1;
  const rotStep = evt.shiftKey ? 0.5 : 0.05;
  let handled = true;
  if (evt.key === 'ArrowLeft') state.pose.x -= step;
  else if (evt.key === 'ArrowRight') state.pose.x += step;
  else if (evt.key === 'ArrowUp') state.pose.y += step;
  else if (evt.key === 'ArrowDown') state.pose.y -= step;
  else if (evt.key === 'q' || evt.key === 'Q') state.pose.theta -= rotStep * RAD;
  else if (evt.key === 'e' || evt.key === 'E') state.pose.theta += rotStep * RAD;
  else handled = false;
  if (handled) {
    evt.preventDefault();
    syncControls();
    render();
    scheduleQuery();
  }
});

/* ---------------- 验收报告弹窗 ---------------- */

const modal = $('reportModal');
function openModal(html) {
  $('reportBody').innerHTML = html;
  modal.hidden = false;
}
function closeModal() { modal.hidden = true; }
$('btnCloseModal').addEventListener('click', closeModal);
modal.addEventListener('click', (e) => { if (e.target === modal) closeModal(); });
$('reportChip').addEventListener('click', () => {
  if (state.lastReport) openReportHtml(state.lastReport);
  else openModal('<p class="muted">尚无报告，请点击右上角“运行 6 万次双引擎验收”（命令行也可运行 <code>npm test</code>，报告写入 data/report.json）。</p>');
});

function gateCell(label, value, pass) {
  return `<div class="gate-cell ${pass ? 'pass' : 'fail'}"><div class="g-label">${label}</div><div class="g-value">${value}</div></div>`;
}

function openReportHtml(r) {
  const t = r.timing;
  const p = r.parity;
  const ph = r.physical;
  const tr = r.trap;
  const html = `
    <p class="muted">生成时间 ${r.generatedAt} · ${r.environment.node} · 主机 ${r.environment.hostCores} 核 · 批查询 worker=${r.environment.batchWorkers} · 顺序种子 0x${r.spec.orderSeed.toString(16)}</p>
    <div class="gate-grid">
      ${gateCell('双引擎 60000 摆位一致', p.perfect ? '完全一致 ✓' : `${p.mismatches} 处不一致`, p.perfect)}
      ${gateCell('交点最大坐标差', `${p.maxCoordinateDiffMM.toExponential(2)} mm`, p.perfect)}
      ${gateCell('实物读数最大误差', `${ph.maxAbsErrorMM.toFixed(4)} / ${ph.gateMM} mm`, ph.pass)}
      ${gateCell('半格假对齐', tr.detectedIds.join(',') || '未命中', tr.pass)}
      ${gateCell('批查询耗时', `${(t.nativeBatchMs / 1000).toFixed(3)} s（&lt; 2 s）`, t.batchUnder2s)}
      ${gateCell('耗时占参照比', `${(t.batchVsReferenceRatio * 100).toFixed(1)}%（&lt; 33.3%）`, t.ratioUnderOneThird)}
    </div>
    <h3>性能（同一 60000 摆位序列，同序送入）</h3>
    <table class="report-table">
      <thead><tr><th>引擎</th><th>实现</th><th class="num">耗时</th><th class="num">相交条纹总数</th><th class="num">可缝合摆位</th></tr></thead>
      <tbody>
        <tr><td>原生批查询</td><td>y 区间扫描宽相 + 包围盒裁剪 + 4 worker 分片</td><td class="num">${t.nativeBatchMs.toFixed(1)} ms</td><td class="num">${p.crossingTotals.batch}</td><td class="num">${p.sewableCounts.batch}</td></tr>
        <tr><td>逐条缝线求交参照</td><td>朴素 O(nA·nB) 双重循环，单线程，无剪枝</td><td class="num">${t.referencePerStripeMs.toFixed(1)} ms</td><td class="num">${p.crossingTotals.reference}</td><td class="num">${p.sewableCounts.reference}</td></tr>
      </tbody>
    </table>
    <p>加速 <b>${t.speedupVsReference.toFixed(2)}×</b>；批查询耗时为参照版的 <b>${(t.batchVsReferenceRatio * 100).toFixed(1)}%</b>。</p>
    <h3>实物样片交点读数核对（${ph.readings} 点，门槛 ${ph.gateMM} mm）</h3>
    <p>最大误差 <b>${ph.maxAbsErrorMM.toFixed(4)} mm</b>，平均 ${ph.meanAbsErrorMM.toFixed(4)} mm。误差最大的 5 个读数：</p>
    <table class="report-table">
      <thead><tr><th>纸样</th><th>条纹编号</th><th class="num">实测 (x, y)</th><th class="num">计算 (x, y)</th><th class="num">误差 mm</th></tr></thead>
      <tbody>${ph.worst.slice(0, 5).map((w) => `<tr><td>${w.pairId}</td><td>${w.stripeId}</td><td class="num">${w.measured.map((v) => v.toFixed(2)).join(', ')}</td><td class="num">${w.computed.map((v) => v.toFixed(3)).join(', ')}</td><td class="num">${w.errorMM.toFixed(4)}</td></tr>`).join('')}</tbody>
    </table>
    <h3>埋坑纸样 ${tr.plantedPairId} 的几何读数</h3>
    <table class="report-table">
      <tbody>
        <tr><th>外边沿齐平误差</th><td class="num">${tr.row.edgeFlushMM.toExponential(2)} mm</td><th>缝线间隙（缝线对齐位）</th><td class="num">${tr.row.seamGapMM.toFixed(4)} mm</td></tr>
        <tr><th>缝线夹角</th><td class="num">${tr.row.seamAngleDeg.toFixed(5)}°</td><th>沿轴错位</th><td class="num">${tr.row.seamAlongMM.toFixed(4)} mm</td></tr>
        <tr><th>条纹相位偏移</th><td class="num">${tr.row.phaseOffsetAtSeamMM.toFixed(3)} mm</td><th>半格长度</th><td class="num">${tr.row.halfCellMM} mm</td></tr>
        <tr><th>检测器结论</th><td colspan="3">${tr.row.falseAlignment ? '★ 判定为假对齐（外边沿/缝线几何齐平，条纹错开半格），不可缝合' : '未命中'}</td></tr>
      </tbody>
    </table>
    <h3>全部 18 对扫描</h3>
    <table class="report-table">
      <thead><tr><th>纸样</th><th class="num">节距 mm</th><th class="num">外边沿误差</th><th class="num">缝线间隙</th><th class="num">相位偏移</th><th>结论</th></tr></thead>
      <tbody>${r.trap.allRows.map((row) => `<tr${row.falseAlignment ? ' style="background:#fef2f2"' : ''}><td>${row.pairId}${row.falseAlignment ? ' ★' : ''}</td><td class="num">${row.pitchMM}</td><td class="num">${row.edgeFlushMM.toExponential(1)}</td><td class="num">${row.seamGapMM.toFixed(3)}</td><td class="num">${row.phaseOffsetAtSeamMM.toFixed(3)}</td><td>${row.falseAlignment ? '假对齐·不可缝合' : (row.sewableAtSeamPose ? '可缝合' : row.reasonsAtSeamPose.join('+'))}</td></tr>`).join('')}</tbody>
    </table>
    <p style="margin-top:14px">总判定：${r.pass ? '<b style="color:#15803d">全部闸门通过</b>' : '<b style="color:#b91c1c">存在未通过闸门</b>'}。完整 JSON 见 <code>data/report.json</code>。</p>`;
  openModal(html);
}

function updateReportChip(r) {
  state.lastReport = r;
  const chip = $('reportChip');
  if (!r) { chip.textContent = '验收报告：未运行'; chip.className = 'report-chip'; return; }
  chip.className = 'report-chip ' + (r.pass ? 'ok' : 'bad');
  chip.textContent = `上次验收：${r.pass ? '全部通过' : '有闸门未过'} · 批 ${(r.timing.nativeBatchMs / 1000).toFixed(2)}s / 参照 ${(r.timing.referencePerStripeMs / 1000).toFixed(2)}s · 比值 ${(r.timing.batchVsReferenceRatio * 100).toFixed(0)}%（点击查看）`;
}

$('btnRunAcceptance').addEventListener('click', async (evt) => {
  const btn = evt.currentTarget;
  btn.disabled = true;
  btn.innerHTML = '<span class="run-spinner"></span>正在跑 60000 摆位双引擎核对…';
  openModal('<p><span class="run-spinner"></span>原生批查询（4 worker）与逐条参照正在同一序列上核对，参照版约需数秒，请稍候…</p>');
  try {
    const res = await fetch('/api/acceptance/run', { method: 'POST' });
    const report = await res.json();
    if (!res.ok) throw new Error(report.error || `HTTP ${res.status}`);
    updateReportChip(report);
    openReportHtml(report);
  } catch (err) {
    $('reportBody').innerHTML = `<p style="color:#b91c1c">验收运行失败：${err.message}</p>`;
  } finally {
    btn.disabled = false;
    btn.textContent = '运行 6 万次双引擎验收';
  }
});

/* ---------------- 单片补裁申请 ---------------- */

const patchState = {
  open: false,
  pairId: 'P01',
  brokenSide: 'R',
  seamstressId: 'tailor-A',
  search: null,       // /api/patch/search 返回
  selectedId: null,   // 当前核对的可签发段
  inspect: null,      // /api/patch/inspect 返回
  locks: [],
  stripLayout: null,
};

const patchModal = $('patchModal');
const patchCanvas = $('patchCanvas');
const patchCtx = patchCanvas.getContext('2d');

function openPatchModal() {
  patchState.open = true;
  patchModal.hidden = false;
  fillPatchPairs();
  syncPatchSideLabels();
  resizePatchCanvas();
  refreshLocks();
}

function closePatchModal() { patchState.open = false; patchModal.hidden = true; }

function fillPatchPairs() {
  const sel = $('patchPair');
  if (sel.options.length) { sel.value = patchState.pairId; return; }
  for (const p of state.pairs?.pairs || []) {
    const opt = document.createElement('option');
    opt.value = p.id;
    opt.textContent = `${p.id} · ${p.name}`;
    sel.appendChild(opt);
  }
  sel.value = patchState.pairId;
  sel.addEventListener('change', () => { patchState.pairId = sel.value; patchState.search = null; patchState.selectedId = null; });
}

function syncPatchSideLabels() {
  // 左右两颗单选项按当前纸样标注“左片 / 右片”，被选中的就是“裁坏的一边”。
  document.querySelectorAll('.side-opt').forEach((el) => {
    const input = el.querySelector('input');
    el.classList.toggle('broken', input.checked);
  });
}

function patchSideMeta() {
  const pair = state.pairById.get(patchState.pairId);
  const broken = patchState.brokenSide;
  const retained = broken === 'L' ? 'R' : 'L';
  return { pair, broken, retained };
}

function resizePatchCanvas() {
  if (!patchCanvas || patchModal.hidden) return;
  const rect = patchCanvas.getBoundingClientRect();
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  patchCanvas.width = Math.round(rect.width * dpr);
  patchCanvas.height = Math.round(rect.height * dpr);
  patchCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
  drawPatchRoll();
}

function drawPatchRoll() {
  const ctx = patchCtx;
  const w = patchCanvas.clientWidth || 600;
  const h = patchCanvas.clientHeight || 340;
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = '#0b1220';
  ctx.fillRect(0, 0, w, h);
  const s = patchState.search;
  const padX = 30, padY = 30, plotW = w - padX - 16, plotH = h - padY - 42;
  ctx.fillStyle = '#0f172a';
  ctx.fillRect(padX, padY, plotW, plotH);

  if (!s || !s.strip) {
    ctx.fillStyle = 'rgba(148,163,184,0.6)';
    ctx.font = '12px ui-monospace, monospace';
    ctx.fillText('搜索后在此显示整卷余布剖视（可滚动查看每段对花状态）', padX + 12, padY + plotH / 2);
  } else {
    patchState.stripLayout = drawStrip(s.strip, padX, padY, plotW, plotH);
  }

  ctx.fillStyle = '#94a3b8';
  ctx.font = '11px ui-monospace, monospace';
  const range = s?.strip ? `余布段 ${s.strip.start + 1}–${Math.min(s.segmentCount, s.strip.end)}（共 ${s.segmentCount.toLocaleString()} 段）` : '余布长度 →';
  ctx.fillText(range, padX, padY - 10);
  drawStripLegend(ctx, padX, padY + plotH + 15);
}

function drawStrip(strip, padX, padY, plotW, plotH) {
  const ctx = patchCtx;
  const itemW = Math.max(3, plotW / strip.codes.length);
  const layout = { padX, padY, plotW, plotH, itemW };
  for (let i = 0; i < strip.codes.length; i++) {
    const x = padX + i * itemW;
    const seg = strip.segments[i];
    const color = STRIP_COLORS[strip.codes[i]] || STRIP_COLORS.scrap;
    const barH = plotH * (0.28 + 0.62 * (seg.hFrac == null ? 1 : seg.hFrac));
    ctx.fillStyle = color;
    ctx.fillRect(x, padY + (plotH - barH), Math.max(2, itemW - 0.6), barH);
    if (seg.id === patchState.selectedId) {
      ctx.strokeStyle = '#fff';
      ctx.lineWidth = 2;
      ctx.strokeRect(x, padY + (plotH - barH), Math.max(2, itemW - 0.6), barH);
    }
  }
  return layout;
}

const STRIP_COLORS = {
  ok: '#22c55e', locked: '#2563eb', offbyone: '#ef4444', halfcell: '#f97316',
  flaw: '#a855f7', short: '#64748b', scrap: 'rgba(148,163,184,0.12)',
};
const STRIP_LABELS = [
  ['ok', '可签发'], ['locked', '已锁'], ['offbyone', '错开整条纹(拒)'],
  ['halfcell', '错开半格(拒)'], ['flaw', '接缝瑕疵(拒)'], ['short', '长度不足(拒)'], ['scrap', '其它相位不合'],
];

function drawStripLegend(ctx, x, y) {  ctx.font = '10.5px ui-monospace, monospace';
  ctx.textBaseline = 'middle';
  let cx = x;
  for (const [code, label] of STRIP_LABELS) {
    ctx.fillStyle = STRIP_COLORS[code];
    ctx.fillRect(cx, y - 4.5, 9, 9);
    ctx.fillStyle = '#cbd5e1';
    ctx.fillText(label, cx + 13, y);
    cx += 13 + ctx.measureText(label).width + 14;
  }
  ctx.textBaseline = 'alphabetic';
}

// 整卷最长 1 万段，画布最多绘 960 格；滚轮/拖动条形可在窗口内前后翻看。
function moveStrip(dirFraction) {
  const s = patchState.search;
  if (!s || !s.strip) return;
  const len = s.strip.step * s.strip.codes.length;
  const step = Math.max(1, Math.round(len * (dirFraction || 0.5)));
  const center = s.strip.start + len / 2 + step;
  fetchPatchStrip(Math.round(center));
}

async function fetchPatchStrip(centerIndex) {
  const s = patchState.search;
  if (!s) return;
  const res = await fetch('/api/patch/strip', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pairId: patchState.pairId, brokenSide: patchState.brokenSide, center: centerIndex }),
  });
  if (!res.ok) return;
  const data = await res.json();
  s.strip = data.strip;
  drawPatchRoll();
}

async function runPatchSearch() {
  patchState.pairId = $('patchPair').value;
  patchState.brokenSide = document.querySelector('input[name="patchSide"]:checked')?.value || 'R';
  patchState.seamstressId = ($('patchSeamstress').value || 'tailor-A').trim();
  syncPatchSideLabels();
  const btn = $('btnPatchSearch');
  btn.disabled = true;
  btn.textContent = '整卷搜索中…';
  $('patchSummary').textContent = '正在整卷余布内搜索可严丝合缝的补片位置…';
  try {
    const res = await fetch('/api/patch/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pairId: patchState.pairId, brokenSide: patchState.brokenSide }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    patchState.search = data;
    patchState.selectedId = data.candidates?.[0]?.id || null;
    patchState.inspect = null;
    renderPatchSummary();
    drawPatchRoll();
    if (patchState.selectedId) await inspectPatchSegment(patchState.selectedId);
    else $('patchDetail').innerHTML = '<div class="muted">整卷余布中没有可签发的补片位置（可能整卷相位都不合）。</div>';
    await refreshLocks();
  } catch (err) {
    $('patchSummary').textContent = `搜索失败：${err.message}`;
  } finally {
    btn.disabled = false;
    btn.textContent = '搜索余布对花位';
  }
}

function renderPatchSummary() {
  const s = patchState.search;
  const meta = patchSideMeta();
  if (!s) return;
  const rej = s.rejectionCounts || {};
  const reasonZh = {
    stripe_phase: '相位差超容差',
    stripe_index_shifted: '错开整条纹',
    stripe_mismatch: '交点残差超差',
    stripe_coverage: '条纹覆盖不足',
    patch_too_short: '余布段太短',
    seam_flaw: '接缝交点有瑕疵',
  };
  const rejHtml = Object.entries(rej)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([k, v]) => `<span class="patch-stat"><b>${v}</b> ${reasonZh[k] || k}</span>`)
    .join('');
  $('patchSummary').innerHTML = `
    <div><b>${s.pairId}</b> · 已选裁坏 <b>${meta.broken === 'L' ? '左片 L' : '右片 R'}</b>，
    用 <b>${meta.retained === 'L' ? '左片 L' : '右片 R'}</b> 作留存半片，在 <b>${s.segmentCount.toLocaleString()}</b> 段整卷余布中搜得
    <b style="color:#b45309">${s.issuableCount.toLocaleString()}</b> 处可严丝合缝的补片位（${s.elapsedMs} ms，${s.workers} 核）。</div>
    <div class="patch-stats">
      <span class="patch-stat ok"><b>${s.issuableCount.toLocaleString()}</b> 可签发</span>
      <span class="patch-stat ${s.offByOneIssued ? 'bad' : ''}"><b>${s.offByOneIssued}</b> 错开一条纹被误签发</span>
      ${rejHtml}
    </div>`;
}

async function inspectPatchSegment(id) {
  patchState.selectedId = id;
  const idx = Number(String(id).replace(/^S/, ''));
  $('patchDetail').innerHTML = '<div class="muted">核对接缝交点…</div>';
  const res = await fetch('/api/patch/inspect', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pairId: patchState.pairId, brokenSide: patchState.brokenSide, index: idx }),
  });
  const data = await res.json();
  if (!res.ok) { $('patchDetail').innerHTML = `<div class="muted">核对失败：${data.error || res.status}</div>`; return; }
  patchState.inspect = data;
  renderPatchDetail();
  drawPatchRoll();
}

function renderPatchDetail() {
  const d = patchState.inspect;
  if (!d) return;
  const v = d.native;
  const ok = v.issuable;
  const rows = (d.seamPairs || []).slice(0, 400).map((p) => {
    const bad = p.residual > TOL.stripe;
    return `<tr${bad ? ' style="color:#b91c1c;font-weight:700"' : ''}><td>#${p.k}</td><td>${p.retainedY.toFixed(3)}</td><td>${p.patchY.toFixed(3)}</td><td>${p.residual.toFixed(4)}</td></tr>`;
  }).join('');
  const reasons = (v.reasons || []).join(' / ') || '—';
  $('patchDetail').innerHTML = `
    <h3>补片 ${d.segment.id}（第 ${d.segment.index + 1} 段）</h3>
    <div class="patch-verdict ${ok ? 'ok' : 'bad'}">${ok ? '复核通过 · 可签发' : '复核不通过 · 严禁签发'}</div>
    <div class="patch-cs">
      相位误差 <b>${v.phaseErr.toFixed(3)} mm</b> · 条纹序号偏移 <b>${v.kShift}</b><br/>
      最大交点残差 <b>${v.maxResidualMM === null ? '∞' : v.maxResidualMM.toFixed(4)} mm</b> · 配对 <b>${v.matched}</b> 条<br/>
      判定原因 <b>${reasons}</b><br/>
      原生/参照一致 <b>${d.parity ? '是' : '否'}</b>
    </div>
    <h3>接缝条纹交点逐条核对</h3>
    <div class="patch-seamlist">
      <table>
        <thead><tr><th>条纹 k</th><th>留存 y</th><th>补片 y</th><th>残差 mm</th></tr></thead>
        <tbody>${rows || '<tr><td colspan="4">无交点</td></tr>'}</tbody>
      </table>
    </div>
    <button class="btn ${ok ? 'btn-primary' : 'btn-ghost'}" id="btnPatchLock" ${ok ? '' : 'disabled'}>
      ${d.locked ? '该段已被锁定' : ok ? '确认无误 · 锁定该段余布' : '未通过复核，不能锁料'}
    </button>
    <div class="lock-note">落锁前会再次原生复核；两人同时锁同一段只有一份成功。</div>`;
  $('btnPatchLock').addEventListener('click', lockSelectedPatch);
}

async function lockSelectedPatch() {
  const id = patchState.selectedId;
  if (!id) return;
  const btn = $('btnPatchLock');
  btn.disabled = true;
  try {
    const res = await fetch('/api/patch/lock', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        pairId: patchState.pairId,
        brokenSide: patchState.brokenSide,
        segmentId: id,
        seamstressId: patchState.seamstressId,
      }),
    });
    const data = await res.json();
    if (res.status === 409) {
      btn.textContent = `已被 ${data.conflict?.seamstressId || '他人'} 锁定`;
      btn.className = 'btn btn-danger';
    } else if (!res.ok) {
      btn.textContent = `落锁被拒：${(data.rejection?.reasons || []).join('/') || data.error}`;
      btn.className = 'btn btn-ghost';
    } else {
      btn.textContent = `已锁定 · ${patchState.seamstressId}`;
      btn.className = 'btn btn-primary';
      patchState.locks = data.locks || patchState.locks;
      renderLocks();
      await inspectPatchSegment(id);
      return;
    }
    patchState.locks = data.locks || patchState.locks;
    renderLocks();
  } catch (err) {
    btn.textContent = `落锁失败：${err.message}`;
  } finally {
    btn.disabled = true;
  }
}

async function refreshLocks() {
  try {
    const res = await fetch('/api/patch/locks');
    const data = await res.json();
    patchState.locks = data.locks || [];
    renderLocks();
  } catch { /* ignore */ }
}

function renderLocks() {
  const list = $('patchLockList');
  const locks = patchState.locks || [];
  $('patchLockCount').textContent = `${locks.length} 段`;
  $('patchLockCount').className = 'badge ' + (locks.length ? 'badge-warn' : 'badge-ok');
  if (!locks.length) { list.innerHTML = '<span class="muted">暂无锁料</span>'; return; }
  list.innerHTML = locks.map((l) => `
    <div class="lock-row">
      <span class="lock-k">${l.pairId} · ${l.brokenSide === 'L' ? '左片' : '右片'} · ${l.segmentId}</span>
      <span class="lock-owner">${l.seamstressId}</span>
      <button class="btn btn-ghost" data-unlock="${l.pairId}|${l.brokenSide}|${l.segmentId}">解锁</button>
    </div>`).join('');
  list.querySelectorAll('[data-unlock]').forEach((btn) =>
    btn.addEventListener('click', () => unlockPatch(btn.dataset.unlock)));
}

async function unlockPatch(key) {
  const res = await fetch('/api/patch/unlock', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ key, seamstressId: patchState.seamstressId }),
  });
  const data = await res.json();
  if (!res.ok) { alert(`解锁失败：${data.reason || data.error || res.status}（只有持锁裁缝可解锁）`); return; }
  patchState.locks = data.locks || [];
  renderLocks();
  if (patchState.selectedId) await inspectPatchSegment(patchState.selectedId);
}

// 余布剖视点击：命中哪一段就核对哪一段。
patchCanvas.addEventListener('click', (evt) => {
  const s = patchState.search;
  const layout = patchState.stripLayout;
  if (!s || !s.strip || !layout) return;
  const rect = patchCanvas.getBoundingClientRect();
  const x = evt.clientX - rect.left;
  const y = evt.clientY - rect.top;
  if (x < layout.padX || x > layout.padX + layout.plotW) return;
  if (y < layout.padY || y > layout.padY + layout.plotH) return;
  const i = Math.min(s.strip.segments.length - 1, Math.floor((x - layout.padX) / layout.itemW));
  const seg = s.strip.segments[i];
  if (seg) inspectPatchSegment(seg.id);
});

patchCanvas.addEventListener('mousemove', (evt) => {
  if (!patchState.search) return;
  const layout = patchState.stripLayout;
  if (!layout) return;
  const rect = patchCanvas.getBoundingClientRect();
  const x = evt.clientX - rect.left;
  const y = evt.clientY - rect.top;
  const inside = x >= layout.padX && x <= layout.padX + layout.plotW && y >= layout.padY && y <= layout.padY + layout.plotH;
  const seg = inside ? patchState.search.strip.segments[Math.floor((x - layout.padX) / layout.itemW)] : null;
  patchCanvas.title = seg ? `${seg.id} · ${seg.label} · 残差 ${seg.residual == null ? '∞' : seg.residual.toFixed(3)} mm` : '';
  patchCanvas.style.cursor = inside ? 'pointer' : 'default';
});

patchCanvas.addEventListener('mouseleave', () => { patchCanvas.title = ''; patchCanvas.style.cursor = 'default'; });

patchCanvas.addEventListener('wheel', (evt) => {
  if (!patchState.search?.strip) return;
  evt.preventDefault();
  // 向下滚看后段、向上滚看前段。
  moveStrip(evt.deltaY > 0 ? 0.4 : -0.4);
}, { passive: false });

$('btnPatchApply').addEventListener('click', openPatchModal);
$('btnClosePatchModal').addEventListener('click', closePatchModal);
patchModal.addEventListener('click', (e) => { if (e.target === patchModal) closePatchModal(); });
$('btnPatchSearch').addEventListener('click', runPatchSearch);
document.querySelectorAll('input[name="patchSide"]').forEach((el) =>
  el.addEventListener('change', () => { syncPatchSideLabels(); patchState.search = null; patchState.selectedId = null; drawPatchRoll(); }));
window.addEventListener('resize', () => resizePatchCanvas());

/* ---------------- 启动 ---------------- */

async function boot() {
  resizeCanvas();
  new ResizeObserver(resizeCanvas).observe(wrap);
  const [pairsRes, detectRes, reportRes] = await Promise.all([
    fetch('/api/pairs').then((r) => r.json()),
    fetch('/api/detect').then((r) => r.json()),
    fetch('/api/report').then((r) => r.json()).catch(() => ({ exists: false })),
  ]);
  state.pairs = pairsRes;
  state.pairById = new Map(pairsRes.pairs.map((p) => [p.id, p]));
  state.detect = detectRes;
  renderPairList();
  renderTrapPanel();
  if (reportRes && reportRes.generatedAt) updateReportChip(reportRes);
  selectPair('P01');
}

boot().catch((err) => {
  setStatus(`启动失败：${err.message}`, true);
  console.error(err);
});
