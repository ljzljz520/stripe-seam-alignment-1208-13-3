#!/usr/bin/env node
// 生成随仓库留存的确定性数据 artifacts：18 对纸样、实物读数、60000 摆位序列。
// 运行：npm run gen
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildPairs, generatePlacements, N_PLACEMENTS } from '../src/fixtures.mjs';
import { buildPhysicalSamples } from '../src/eval.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = join(root, 'data');
mkdirSync(dataDir, { recursive: true });

const pairs = buildPairs();
const samples = buildPhysicalSamples(pairs);
const placements = generatePlacements(pairs, N_PLACEMENTS);

writeFileSync(join(dataDir, 'pairs.json'), JSON.stringify(pairs, null, 2));
writeFileSync(join(dataDir, 'physical_samples.json'), JSON.stringify(samples, null, 2));
writeFileSync(
  join(dataDir, 'placements.json'),
  JSON.stringify({ seed: 0x517a7e11, count: placements.length, placements }),
);

console.log(`写入 data/pairs.json (${pairs.length} 对)`);
console.log(`写入 data/physical_samples.json (${samples.meta.readingCount} 条读数)`);
console.log(`写入 data/placements.json (${placements.length} 个摆位)`);
