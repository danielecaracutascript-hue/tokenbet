export { DATA_SOURCES, normalizeSource, getSourceConfig } from './source-registry.js';
export { normalizeObservation } from './normalize-observation.js';
export { canMatchObservations, clusterObservations, canonicalMatchKey } from './match-events.js';
export { reconcileEventCorpus } from './reconcile.js';

export { collectTheRundownSchedules, normalizeTheRundownEvent, mergeTheRundownFeed } from './collectors/therundown-public.js';
