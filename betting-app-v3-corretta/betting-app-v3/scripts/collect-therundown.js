import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectTheRundownSchedules } from '../engine/v3/data-intelligence/collectors/therundown-public.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const outputArg = process.argv.find((arg) => !arg.startsWith('--') && arg !== process.argv[0] && arg !== process.argv[1]);
const outputPath = path.resolve(outputArg ?? path.join(root, 'data', 'feeds', 'therundown-public.json'));
const report = await collectTheRundownSchedules({ apiKey: process.env.THERUNDOWN_API_KEY });
fs.mkdirSync(path.dirname(outputPath), { recursive: true });
fs.writeFileSync(outputPath, JSON.stringify(report, null, 2));
console.log(JSON.stringify({ outputPath, totals: report.totals, oddsIncluded: report.oddsIncluded, note: 'Separate internal-only feed archive; main db.json and public events are not modified.' }, null, 2));
