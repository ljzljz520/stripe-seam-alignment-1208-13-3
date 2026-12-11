// 条纹布对花操作台 · 本地 HTTP 服务（零依赖）。
// 启动：npm start  →  http://127.0.0.1:4173
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, normalize, extname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildPairs } from './fixtures.mjs';
import { evaluateBatchOne } from './batch.mjs';
import { buildScene } from './eval.mjs';
import { segmentDistance } from './geom.mjs';
import { detectFalseAlignments } from './detect.mjs';
import { runAcceptance } from './acceptance.mjs';
import { buildPatchScenario, evaluatePatchNative, evaluatePatchReference } from './remnant.mjs';
import { PatchSearchPool } from './patch.mjs';
import { PatchLockStore, segmentLockKey } from './locks.mjs';
import { runPatchAcceptance } from './patch-acceptance.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const UI_DIR = join(ROOT, 'ui');
const REPORT_PATH = join(ROOT, 'data', 'report.json');
const PORT = Number(process.env.PORT || 4173);
const HOST = process.env.HOST || '127.0.0.1';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

const pairs = buildPairs();
const pairById = new Map(pairs.map((p) => [p.id, p]));
const detection = detectFalseAlignments(pairs);

// 余布补裁：常驻双核搜索池 + 进程内锁料台账。
const PATCH_COUNT = Number(process.env.PATCH_SEGMENTS || 10000);
const patchPool = new PatchSearchPool(Number(process.env.PATCH_WORKERS || 2));
const patchLockStore = new PatchLockStore();
const patchScenarios = new Map(); // `${pairId}|${side}` -> scenario（缓存整卷余料）
const patchResults = new Map();   // `${pairId}|${side}` -> 最近一次搜索结果

function getPatchScenario(pairId, brokenSide) {
  const key = `${pairId}|${brokenSide}`;
  let sc = patchScenarios.get(key);
  if (!sc) {
    const pair = pairById.get(pairId);
    if (!pair) return null;
    sc = buildPatchScenario(pair, brokenSide, { count: PATCH_COUNT, seed: SEARCH_SEED_FOR(pairId, brokenSide) });
    patchScenarios.set(key, sc);
  }
  return sc;
}

function SEARCH_SEED_FOR(pairId, brokenSide) {
  let h = brokenSide === 'L' ? 0x51de : 0x71de;
  for (let i = 0; i < pairId.length; i++) h = Math.imul(h ^ pairId.charCodeAt(i), 16777619) >>> 0;
  return h;
}

// 逐条列出接缝上的条纹交点配对：留存半片 y 与补片 y、残差。
function buildSeamPairs(scenario, segment) {
  const pitch = scenario.patch.pitch;
  const out = [];
  for (const rp of scenario.retainedPoints) {
    if (rp.y > segment.height + 1e-9) continue;
    const y = segment.phase + rp.k * pitch;
    out.push({ k: rp.k, retainedY: rp.y, patchY: y, residual: Math.abs(y - rp.y) });
  }
  return out;
}

// 汇总整卷可签发段：返回总量、按原因拒绝计数、可滚动余布剖视条带与前若干候选。
function summarizePatchSearch(scenario, ids) {
  const idSet = new Set(ids);
  const rejections = new Map();
  let offByOneIssued = 0;

  for (const segment of scenario.segments) {
    const verdict = evaluatePatchNative(scenario, segment);
    if (idSet.has(segment.id)) {
      if (verdict.kShift !== 0) offByOneIssued++;
      continue;
    }
    for (const code of verdict.reasons) rejections.set(code, (rejections.get(code) || 0) + 1);
  }

  const byId = new Map(scenario.segments.map((s) => [s.id, s]));
  const candidates = ids.slice(0, 60).map((id) => {
    const seg = byId.get(id);
    const verdict = evaluatePatchNative(scenario, seg);
    return {
      id,
      index: seg.index,
      phase: seg.phase,
      phaseErr: verdict.phaseErr,
      maxResidualMM: verdict.maxResidualMM,
      height: seg.height,
      x0: seg.x0,
      locked: patchLockStore.has(segmentLockKey(scenario.pairId, scenario.brokenSide, seg.id)),
    };
  });

  return {
    issuableCount: ids.length,
    rejectionCounts: Object.fromEntries(rejections),
    offByOneIssued,
    pitch: scenario.patch.pitch,
    strip: buildStrip(scenario, idSet, 960, 0),
    candidates,
    hasMore: ids.length > candidates.length,
  };
}

// 可滚动余布剖视：整卷等距抽样成最多 width 个格子，逐格给出状态码。
// centerIndex 指定视窗中心，缺省从 0 开始；滚动时在不重叠窗口间移动。
function buildStrip(scenario, idSet, width, centerIndex = 0) {
  const total = scenario.segments.length;
  const step = Math.max(1, Math.ceil(total / width));
  const half = Math.floor(width / 2);
  let start = Math.max(0, Math.min(total - 1, centerIndex) - half * step);
  start = Math.floor(start / step) * step;
  const segments = [];
  const codes = [];
  for (let i = start; i < total; i += step) {
    const seg = scenario.segments[i];
    const verdict = evaluatePatchNative(scenario, seg);
    let code;
    if (idSet.has(seg.id)) {
      code = patchLockStore.has(segmentLockKey(scenario.pairId, scenario.brokenSide, seg.id)) ? 'locked' : 'ok';
    } else if (verdict.reasons.includes('patch_too_short')) code = 'short';
    else if (verdict.reasons.includes('seam_flaw')) code = 'flaw';
    else if (verdict.reasons.includes('stripe_index_shifted')) code = 'offbyone';
    else if (seg.kind === 'half-cell') code = 'halfcell';
    else code = 'scrap';
    const label = {
      ok: '可签发', locked: '已锁', short: '长度不足', flaw: '接缝瑕疵',
      offbyone: '错开整条纹', halfcell: '错开半格', scrap: '其它相位不合',
    }[code];
    segments.push({
      id: seg.id,
      index: seg.index,
      code,
      label,
      hFrac: Math.min(1, seg.height / scenario.patch.height),
      residual: Number.isFinite(verdict.maxResidualMM) ? verdict.maxResidualMM : null,
    });
    codes.push(code);
  }
  return { start, end: Math.min(total, start + segments.length * step), step, segments, codes };
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

function readBody(req, limitBytes = 2_000_000) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limitBytes) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

async function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/') rel = '/index.html';
  const filePath = normalize(join(UI_DIR, rel));
  if (!filePath.startsWith(UI_DIR + '/') && filePath !== UI_DIR) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  if (!existsSync(filePath) || !filePath.startsWith(UI_DIR)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('404 Not Found');
    return;
  }
  const data = await readFile(filePath);
  res.writeHead(200, {
    'Content-Type': MIME[extname(filePath)] || 'application/octet-stream',
    'Cache-Control': 'no-cache',
  });
  res.end(data);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;

  try {
    if (pathname === '/api/health') {
      sendJson(res, 200, { ok: true, pairCount: pairs.length, flagged: detection.flagged.map((r) => r.pairId) });
      return;
    }

    if (pathname === '/api/pairs' && req.method === 'GET') {
      sendJson(res, 200, { pairs });
      return;
    }

    if (pathname === '/api/detect' && req.method === 'GET') {
      sendJson(res, 200, detection);
      return;
    }

    if (pathname === '/api/report' && req.method === 'GET') {
      if (existsSync(REPORT_PATH)) {
        sendJson(res, 200, JSON.parse(readFileSync(REPORT_PATH, 'utf8')));
      } else {
        sendJson(res, 200, { exists: false });
      }
      return;
    }

    if (pathname === '/api/query' && req.method === 'POST') {
      const body = await readBody(req);
      const pair = pairById.get(body.pairId);
      if (!pair) return sendJson(res, 400, { error: `未知纸样 ${body.pairId}` });
      const pose = {
        x: Number(body.pose?.x ?? 0),
        y: Number(body.pose?.y ?? 0),
        theta: Number(body.pose?.theta ?? 0),
      };
      if (![pose.x, pose.y, pose.theta].every(Number.isFinite)) {
        return sendJson(res, 400, { error: '摆位参数必须是有限数值' });
      }
      const pl = { i: 0, pair: pair.index, mode: 'ui', ...pose };
      const t0 = performance.now();
      const result = evaluateBatchOne(pair, pl, { includeReadings: true });
      const scene = buildScene(pair, pose);
      const outerGapMM = segmentDistance(scene.outerA, scene.outerB);
      sendJson(res, 200, {
        pairId: pair.id,
        pose,
        result,
        scene,
        outerGapMM,
        elapsedMs: Number((performance.now() - t0).toFixed(3)),
      });
      return;
    }

    if (pathname === '/api/acceptance/run' && req.method === 'POST') {
      // 完整 60000 双引擎验收（参照版为同步 CPU 段，本地单用户工具可接受）。
      const report = await runAcceptance({ silent: true });
      sendJson(res, 200, report);
      return;
    }

    if (pathname === '/api/patch/search' && req.method === 'POST') {
      const body = await readBody(req);
      const pair = pairById.get(body.pairId);
      if (!pair) return sendJson(res, 400, { error: `未知纸样 ${body.pairId}` });
      const side = body.brokenSide === 'L' ? 'L' : body.brokenSide === 'R' ? 'R' : null;
      if (!side) return sendJson(res, 400, { error: 'brokenSide 必须是 L 或 R' });

      const scenario = getPatchScenario(pair.id, side);
      const t0 = performance.now();
      const { ids, workers } = await patchPool.search(scenario);
      const elapsedMs = performance.now() - t0;
      const result = summarizePatchSearch(scenario, ids);
      patchResults.set(`${pair.id}|${side}`, { ids, result });
      sendJson(res, 200, {
        pairId: pair.id,
        brokenSide: side,
        retainedSide: scenario.retainedSide,
        segmentCount: scenario.segments.length,
        workers,
        elapsedMs: Number(elapsedMs.toFixed(2)),
        ...result,
      });
      return;
    }

    if (pathname === '/api/patch/inspect' && req.method === 'POST') {
      const body = await readBody(req);
      const pair = pairById.get(body.pairId);
      if (!pair) return sendJson(res, 400, { error: `未知纸样 ${body.pairId}` });
      const side = body.brokenSide === 'L' ? 'L' : body.brokenSide === 'R' ? 'R' : null;
      if (!side) return sendJson(res, 400, { error: 'brokenSide 必须是 L 或 R' });
      const scenario = getPatchScenario(pair.id, side);
      const index = Number(body.index);
      if (!Number.isInteger(index) || index < 0 || index >= scenario.segments.length) {
        return sendJson(res, 400, { error: '余布段下标越界' });
      }
      const segment = scenario.segments[index];
      const native = evaluatePatchNative(scenario, segment);
      const reference = evaluatePatchReference(scenario, segment);
      const lockKey = segmentLockKey(pair.id, side, segment.id);
      sendJson(res, 200, {
        pairId: pair.id,
        brokenSide: side,
        retainedSide: scenario.retainedSide,
        pitch: scenario.patch.pitch,
        retainedPhase: scenario.retainedPhase,
        segment,
        native,
        reference,
        parity: native.issuable === reference.issuable,
        retainedPoints: scenario.retainedPoints,
        seamPairs: buildSeamPairs(scenario, segment),
        locked: patchLockStore.has(lockKey),
      });
      return;
    }

    if (pathname === '/api/patch/strip' && req.method === 'POST') {
      const body = await readBody(req);
      const pair = pairById.get(body.pairId);
      if (!pair) return sendJson(res, 400, { error: `未知纸样 ${body.pairId}` });
      const side = body.brokenSide === 'L' ? 'L' : body.brokenSide === 'R' ? 'R' : null;
      if (!side) return sendJson(res, 400, { error: 'brokenSide 必须是 L 或 R' });
      const scenario = getPatchScenario(pair.id, side);
      const ids = patchResults.get(`${pair.id}|${side}`)?.ids;
      if (!ids) return sendJson(res, 409, { error: '请先搜索该卷余布' });
      const center = Number.isFinite(Number(body.center)) ? Number(body.center) : 0;
      sendJson(res, 200, {
        pairId: pair.id,
        brokenSide: side,
        strip: buildStrip(scenario, new Set(ids), 960, center),
      });
      return;
    }

    if (pathname === '/api/patch/lock' && req.method === 'POST') {
      const body = await readBody(req);
      const pair = pairById.get(body.pairId);
      if (!pair) return sendJson(res, 400, { error: `未知纸样 ${body.pairId}` });
      const side = body.brokenSide === 'L' ? 'L' : body.brokenSide === 'R' ? 'R' : null;
      if (!side) return sendJson(res, 400, { error: 'brokenSide 必须是 L 或 R' });
      const seamstressId = String(body.seamstressId || '').trim();
      if (!seamstressId) return sendJson(res, 400, { error: '缺少裁缝标识 seamstressId' });
      const scenario = getPatchScenario(pair.id, side);
      const segmentId = String(body.segmentId || '');
      const outcome = patchLockStore.claim(scenario, segmentId, seamstressId);
      const status = outcome.ok ? 200 : outcome.conflict ? 409 : 422;
      sendJson(res, status, {
        ok: outcome.ok,
        pairId: pair.id,
        brokenSide: side,
        segmentId,
        ...outcome,
        locks: patchLockStore.snapshot(),
      });
      return;
    }

    if (pathname === '/api/patch/unlock' && req.method === 'POST') {
      const body = await readBody(req);
      const seamstressId = String(body.seamstressId || '').trim();
      if (!seamstressId) return sendJson(res, 400, { error: '缺少裁缝标识 seamstressId' });
      const key = String(body.key || '');
      const outcome = patchLockStore.release(key, seamstressId);
      sendJson(res, outcome.ok ? 200 : 409, { ...outcome, key, locks: patchLockStore.snapshot() });
      return;
    }

    if (pathname === '/api/patch/locks' && req.method === 'GET') {
      sendJson(res, 200, { locks: patchLockStore.snapshot() });
      return;
    }

    if (pathname === '/api/patch/acceptance/run' && req.method === 'POST') {
      const report = await runPatchAcceptance({ workers: Number(process.env.PATCH_WORKERS || 2) });
      sendJson(res, 200, report);
      return;
    }

    if (pathname.startsWith('/api/')) {
      sendJson(res, 404, { error: '未知 API' });
      return;
    }

    await serveStatic(req, res, pathname);
  } catch (err) {
    console.error('[server]', err);
    if (!res.headersSent) sendJson(res, 500, { error: String(err?.message || err) });
    else res.end();
  }
});

server.listen(PORT, HOST, async () => {
  await patchPool.start();
  console.log(`条纹布对花操作台已启动: http://${HOST}:${PORT}`);
  console.log(`纸样 ${pairs.length} 对；假对齐命中: ${detection.flagged.map((r) => r.pairId).join(', ') || '无'}`);
  console.log(`余布补裁：每卷 ${PATCH_COUNT} 段；搜索池 ${patchPool.workerCount} 核`);
});

const shutdown = async () => {
  await patchPool.close();
  server.close(() => process.exit(0));
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
