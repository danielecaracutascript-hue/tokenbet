import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { reconcileEventCorpus } from '../engine/v3/data-intelligence/index.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const db = JSON.parse(fs.readFileSync(path.join(root, 'db.json'), 'utf8').replace(/^\\uFEFF/, ''));
const primaryEvents = Array.isArray(db.events) ? db.events : [];
const feedPath = path.join(root, 'data', 'feeds', 'therundown-public.json');
const feed = fs.existsSync(feedPath) ? JSON.parse(fs.readFileSync(feedPath, 'utf8')) : null;
const internalFeedEvents = Array.isArray(feed?.events) ? feed.events : [];
const report = reconcileEventCorpus([...primaryEvents, ...internalFeedEvents]);
report.inputSources = { primaryDatabaseEvents: primaryEvents.length, internalOnlyTheRundownEvents: internalFeedEvents.length };
const output = path.join(root, 'data-intelligence-report.json');
fs.writeFileSync(output, JSON.stringify(report, null, 2));
console.log(JSON.stringify({ output, inputSources: report.inputSources, totals: report.totals, bySource: report.bySource, eligibleBySource: report.eligibleBySource }, null, 2));
