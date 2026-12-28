import { SPORTS } from './sport-registry.js';

// A model is not production-ready merely because it can return a probability.
export const MODEL_LIFECYCLE = Object.freeze(['development', 'shadow', 'validated', 'production', 'retired']);
export const MODEL_REGISTRY = Object.freeze(Object.fromEntries(
  Object.entries(SPORTS).map(([sport, config]) => [sport, Object.freeze({
    sport,
    id: config.model,
    version: 3,
    lifecycle: 'development',
    publishable: false,
    requiresWalkForwardValidation: true,
    description: `Modello proprietario versionato per ${config.label}; input esclusivamente sportivi, nessuna quota provider.`,
  })]),
));

export function getModelDefinition(sport) {
  return MODEL_REGISTRY[sport] || null;
}
