import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { reconcileEventCorpus } from '../engine/v3/data-intelligence/index.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const db = JSON.parse(fs.readFileSync(path.join(root, 'db.json'), 'utf8').replace(/^\\uFEFF/, ''));
const primaryEvents = Array.isArray(db.events) ? db.events : [];
const feedPath = path.join(root, 'data', 'feeds', 'therundown-public.json');
const feed = fs.existsSync(feedPath) ? JSON.parse(fs.readFileSync(feedPath, 'utf8')) : null;
const rundownEvents = Array.isArray(feed?.events) ? feed.events : [];
const openFootballPath = path.join(root, 'data', 'feeds', 'openfootball-history.json');
const openFootballFeed = fs.existsSync(openFootballPath) ? JSON.parse(fs.readFileSync(openFootballPath, 'utf8')) : null;
const openFootballEvents = Array.isArray(openFootballFeed?.events) ? openFootballFeed.events : [];
const internalFeedEvents = [...rundownEvents, ...openFootballEvents];
const allEvents = [...primaryEvents, ...internalFeedEvents];
const report = {
  live: reconcileEventCorpus(allEvents, { mode: 'live' }),
  historical: reconcileEventCorpus(allEvents, { mode: 'historical' }),
};
report.inputSources = { primaryDatabaseEvents: primaryEvents.length, internalTheRundownEvents: rundownEvents.length, internalOpenFootballEvents: openFootballEvents.length };
const output = path.join(root, 'data-intelligence-report.json');
fs.writeFileSync(output, JSON.stringify(report, null, 2));
console.log(JSON.stringify({ output, inputSources: report.inputSources, live: report.live.totals, historical: report.historical.totals, historicalBySource: report.historical.eligibleBySource }, null, 2));
