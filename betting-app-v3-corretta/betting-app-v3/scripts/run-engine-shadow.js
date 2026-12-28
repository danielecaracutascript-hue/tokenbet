import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runShadowEngine } from '../engine/v3/index.js';
import { writeEngineState } from '../engine/v3/storage/state-store.js';
import { createInterface } from 'node:readline';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const dbPath = path.join(root, 'db.json');
const hasPrimaryDatabase = fs.existsSync(dbPath);
const db = hasPrimaryDatabase ? JSON.parse(fs.readFileSync(dbPath, 'utf8').replace(/^\uFEFF/, '')) : { events: [] };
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
const internalModelingEvents = [...rundownEvents, ...openFootballEvents, ...live2SportEvents];
const state = runShadowEngine(db, { internalModelingEvents });
writeEngineState(path.join(root, 'engine-v3-state.json'), state);
console.log(JSON.stringify({ primaryDatabaseAvailable: hasPrimaryDatabase, engineVersion: state.engineVersion, mode: state.mode, summary: state.summary, internalModelingEvents: internalModelingEvents.length, rundownEvents: rundownEvents.length, openFootballEvents: openFootballEvents.length, live2SportEvents: live2SportEvents.length, updatedAt: state.updatedAt }, null, 2));
