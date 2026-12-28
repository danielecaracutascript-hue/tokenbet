import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectTheRundownSchedules, mergeTheRundownFeed } from '../engine/v3/data-intelligence/collectors/therundown-public.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const mergeDb = process.argv.includes('--merge-db');
const outputArg = process.argv.find((arg) => !arg.startsWith('--') && arg !== process.argv[0] && arg !== process.argv[1]);
const outputPath = path.resolve(outputArg ?? path.join(root, 'data', 'feeds', 'therundown-public.json'));
const report = await collectTheRundownSchedules({ apiKey: process.env.THERUNDOWN_API_KEY });
fs.mkdirSync(path.dirname(outputPath), { recursive: true });
fs.writeFileSync(outputPath, JSON.stringify(report, null, 2));

let mergeSummary = null;
if (mergeDb) {
  const dbPath = path.join(root, 'db.json');
  if (!fs.existsSync(dbPath)) throw new Error('db.json not found; refusing to create or replace a database');
  const database = JSON.parse(fs.readFileSync(dbPath, 'utf8').replace(/^\\uFEFF/, ''));
  const merged = mergeTheRundownFeed(database, report);
  const backupPath = `${dbPath}.backup-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  const temporaryPath = `${dbPath}.tmp`;
  fs.copyFileSync(dbPath, backupPath);
  fs.writeFileSync(temporaryPath, JSON.stringify(merged.database, null, 2));
  fs.renameSync(temporaryPath, dbPath);
  mergeSummary = { ...merged, database: undefined, backupPath };
}

console.log(JSON.stringify({ outputPath, totals: report.totals, oddsIncluded: report.oddsIncluded, mergeSummary }, null, 2));
