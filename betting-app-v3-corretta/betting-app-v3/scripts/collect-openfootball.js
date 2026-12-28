import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectOpenFootballHistory, DEFAULT_OPENFOOTBALL_SEASONS } from '../engine/v3/data-intelligence/collectors/openfootball.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const seasons = process.argv.slice(2).filter((arg) => !arg.startsWith('--'));
const report = await collectOpenFootballHistory({ seasons: seasons.length ? seasons : DEFAULT_OPENFOOTBALL_SEASONS });
const outputPath = path.join(root, 'data', 'feeds', 'openfootball-history.json');
fs.mkdirSync(path.dirname(outputPath), { recursive: true });
fs.writeFileSync(outputPath, JSON.stringify(report, null, 2));
console.log(JSON.stringify({ outputPath, totals: report.totals, oddsIncluded: report.oddsIncluded }, null, 2));
