/**
 * Provider registry for factual sports data only. This registry deliberately
 * excludes bookmaker prices and odds from the data-intelligence contract.
 */
export const DATA_SOURCES = Object.freeze({
  espn: { label: 'ESPN', role: 'sports-data', enabled: true, trust: 0.90 },
  sofascore: { label: 'Sofascore', role: 'sports-data', enabled: true, trust: 0.90 },
  flashscore: { label: 'Flashscore', role: 'sports-data', enabled: true, trust: 0.88 },
  therundown: { label: 'TheRundown', role: 'sports-data', enabled: true, trust: 0.82 },
  live2sport: { label: 'Live2Sport', role: 'sports-data', enabled: true, trust: 0.78 },
});

const ALIASES = new Map([
  ['espn', 'espn'], ['sofascore', 'sofascore'], ['flashscore', 'flashscore'],
  ['therundown', 'therundown'], ['the rundown', 'therundown'], ['real', 'therundown'], ['rundown', 'therundown'],
  ['live2sport', 'live2sport'], ['l2s', 'live2sport'],
]);

export function normalizeSource(value) {
  const key = String(value ?? '').trim().toLowerCase().replace(/[_-]+/g, ' ');
  return ALIASES.get(key) ?? null;
}

export function getSourceConfig(value) {
  const key = normalizeSource(value);
  return key ? DATA_SOURCES[key] : null;
}
