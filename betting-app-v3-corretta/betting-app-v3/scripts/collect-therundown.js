import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectTheRundownSchedules } from '../engine/v3/data-intelligence/collectors/therundown-public.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const outputPath = path.resolve(process.argv[2] ?? path.join(root, 'data', 'feeds', 'therundown-public.json'));
const report = await collectTheRundownSchedules({ apiKey: process.env.THERUNDOWN_API_KEY });
fs.mkdirSync(path.dirname(outputPath), { recursive: true });
fs.writeFileSync(outputPath, JSON.stringify(report, null, 2));
console.log(JSON.stringify({ outputPath, totals: report.totals, oddsIncluded: report.oddsIncluded }, null, 2));
