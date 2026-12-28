import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectLive2SportDataset } from '../engine/v3/data-intelligence/collectors/live2sport-dataset.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const outputPath = path.join(root, 'data', 'feeds', 'live2sport-2026.jsonl');
fs.mkdirSync(path.dirname(outputPath), { recursive: true });
const temporaryPath = `${outputPath}.tmp`;
const report = await collectLive2SportDataset({ outputPath: temporaryPath });
fs.copyFileSync(temporaryPath, outputPath);
fs.unlinkSync(temporaryPath);
const manifestPath = path.join(root, 'data', 'feeds', 'live2sport-2026-manifest.json');
fs.writeFileSync(manifestPath, JSON.stringify(report, null, 2));
console.log(JSON.stringify({ manifestPath, totals: report.totals, oddsImported: report.oddsImported, outputPath }, null, 2));
