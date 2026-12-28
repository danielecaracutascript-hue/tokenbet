import fs from 'node:fs';
import path from 'node:path';

export function readEngineState(filePath) {
  try { return JSON.parse(fs.readFileSync(filePath, 'utf8')); }
  catch { return { schemaVersion: 1, updatedAt: null, predictions: [], summary: {} }; }
}

export function writeEngineState(filePath, state) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, filePath);
}
