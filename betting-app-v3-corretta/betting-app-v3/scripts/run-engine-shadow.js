import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runShadowEngine } from '../engine/v3/index.js';
import { writeEngineState } from '../engine/v3/storage/state-store.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const dbPath = path.join(root, 'db.json');
const db = JSON.parse(fs.readFileSync(dbPath, 'utf8').replace(/^\uFEFF/, ''));
const state = runShadowEngine(db);
writeEngineState(path.join(root, 'engine-v3-state.json'), state);
console.log(JSON.stringify({ engineVersion: state.engineVersion, mode: state.mode, summary: state.summary, updatedAt: state.updatedAt }, null, 2));
