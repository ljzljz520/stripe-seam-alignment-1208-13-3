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

server.listen(PORT, HOST, () => {
  console.log(`条纹布对花操作台已启动: http://${HOST}:${PORT}`);
  console.log(`纸样 ${pairs.length} 对；假对齐命中: ${detection.flagged.map((r) => r.pairId).join(', ') || '无'}`);
});
