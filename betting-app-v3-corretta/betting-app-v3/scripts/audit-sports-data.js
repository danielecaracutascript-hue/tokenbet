import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { auditSportsData } from '../engine/v3/data-quality/audit.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dbPath = path.join(root, 'db.json');
const db = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
const report = auditSportsData(db);
const out = path.join(root, 'sports-data-audit.json');
fs.writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify({ output: out, totals: report.totals, errorCounts: report.errorCounts }, null, 2));
