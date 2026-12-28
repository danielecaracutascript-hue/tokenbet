export { DATA_SOURCES, normalizeSource, getSourceConfig, isSourceEligibleForLiveConsensus, isSourceEligibleForHistoricalCrossCheck } from './source-registry.js';
export { normalizeObservation } from './normalize-observation.js';
export { canMatchObservations, clusterObservations, canonicalMatchKey } from './match-events.js';
export { reconcileEventCorpus } from './reconcile.js';

export { collectTheRundownSchedules, normalizeTheRundownEvent } from './collectors/therundown-public.js';
export { collectOpenFootballHistory, normalizeOpenFootballMatch, OPENFOOTBALL_LEAGUES, DEFAULT_OPENFOOTBALL_SEASONS } from './collectors/openfootball.js';
export { collectLive2SportDataset, normalizeLive2SportDatasetRow, parseCsvLine, LIVE2SPORT_DATASET_URL, LIVE2SPORT_DATASET_PUBLISHED_AT } from './collectors/live2sport-dataset.js';
