import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { reconcileEventCorpus } from '../engine/v3/data-intelligence/index.js';
import { createInterface } from 'node:readline';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const dbPath = path.join(root, 'db.json');
const hasPrimaryDatabase = fs.existsSync(dbPath);
const db = hasPrimaryDatabase ? JSON.parse(fs.readFileSync(dbPath, 'utf8').replace(/^\uFEFF/, '')) : { events: [] };
const primaryEvents = Array.isArray(db.events) ? db.events : [];
const feedPath = path.join(root, 'data', 'feeds', 'therundown-public.json');
const feed = fs.existsSync(feedPath) ? JSON.parse(fs.readFileSync(feedPath, 'utf8')) : null;
const rundownEvents = Array.isArray(feed?.events) ? feed.events : [];
const openFootballPath = path.join(root, 'data', 'feeds', 'openfootball-history.json');
const openFootballFeed = fs.existsSync(openFootballPath) ? JSON.parse(fs.readFileSync(openFootballPath, 'utf8')) : null;
const openFootballEvents = Array.isArray(openFootballFeed?.events) ? openFootballFeed.events : [];
const live2SportPath = path.join(root, 'data', 'feeds', 'live2sport-2026.jsonl');
const live2SportEvents = [];
if (fs.existsSync(live2SportPath)) {
  const reader = createInterface({ input: fs.createReadStream(live2SportPath), crlfDelay: Infinity });
  for await (const line of reader) if (line.trim()) live2SportEvents.push(JSON.parse(line));
}
const internalFeedEvents = [...rundownEvents, ...openFootballEvents, ...live2SportEvents];
const allEvents = [...primaryEvents, ...internalFeedEvents];
const report = {
  live: reconcileEventCorpus(allEvents, { mode: 'live' }),
  historical: reconcileEventCorpus(allEvents, { mode: 'historical' }),
};
report.inputSources = { primaryDatabaseEvents: primaryEvents.length, internalTheRundownEvents: rundownEvents.length, internalOpenFootballEvents: openFootballEvents.length, internalLive2SportDatasetEvents: live2SportEvents.length };
const output = path.join(root, 'data', 'feeds', 'data-intelligence-report.json');
fs.mkdirSync(path.dirname(output), { recursive: true });
fs.writeFileSync(output, JSON.stringify(report, null, 2));
console.log(JSON.stringify({ primaryDatabaseAvailable: hasPrimaryDatabase, output, inputSources: report.inputSources, live: report.live.totals, historical: report.historical.totals, historicalBySource: report.historical.eligibleBySource }, null, 2));
