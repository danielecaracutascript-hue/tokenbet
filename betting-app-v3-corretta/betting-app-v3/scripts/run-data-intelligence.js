import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { reconcileEventCorpus } from '../engine/v3/data-intelligence/index.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const db = JSON.parse(fs.readFileSync(path.join(root, 'db.json'), 'utf8').replace(/^\\uFEFF/, ''));
const report = reconcileEventCorpus(Array.isArray(db.events) ? db.events : []);
const output = path.join(root, 'data-intelligence-report.json');
fs.writeFileSync(output, JSON.stringify(report, null, 2));
console.log(JSON.stringify({ output, totals: report.totals, bySource: report.bySource }, null, 2));
