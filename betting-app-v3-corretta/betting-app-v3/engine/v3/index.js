import { SPORTS, normalizeSport } from './core/sport-registry.js';
import { MODEL_REGISTRY } from './core/model-registry.js';
import { predictAllOpenEvents } from './models/index.js';
import { walkForwardBacktest } from './backtesting/walk-forward.js';
import { auditSportsData } from './data-quality/audit.js';
import { reconcileEventCorpus } from './data-intelligence/index.js';
import { buildUniversalPricing } from './pricing/universal-pricing.js';

export const ENGINE_VERSION = '3.8.0';
export const ENGINE_MODE = 'shadow';

export function runShadowEngine(db, { includeBacktests = true, internalModelingEvents = [], candidateEvents = [] } = {}) {
  const events = Array.isArray(db?.events) ? db.events : [];
  const modelingEvents = [...events, ...(Array.isArray(internalModelingEvents) ? internalModelingEvents : [])];
  const externalCandidates = Array.isArray(candidateEvents) ? candidateEvents : [];
  const predictionDb = { ...db, events: [...events, ...externalCandidates] };
  const predictions = predictAllOpenEvents(predictionDb, { historyEvents: modelingEvents });
  const pricingEvents = [...events.filter((event) => ['open', 'live'].includes(event.status)), ...externalCandidates];
  const pricingEventById = new Map(pricingEvents.map((event) => [String(event.id), event]));
  const pricingPredictions = predictions
    .filter((prediction) => prediction.eligibleForShadow && prediction.probabilities)
    .map((prediction) => {
      const event = pricingEventById.get(String(prediction.eventId));
      return event?.marketId ? { ...prediction, marketId: event.marketId } : null;
    })
    .filter(Boolean);
  const pricing = buildUniversalPricing({ events: pricingEvents, predictions: pricingPredictions });
  const bySport = {};
  for (const [sport, config] of Object.entries(SPORTS)) {
    const sportEvents = events.filter((e) => normalizeSport(e.sport) === sport);
    const sportPredictions = predictions.filter((p) => p.sport === sport);
    bySport[sport] = {
      label: config.label,
      events: sportEvents.length,
      settled: sportEvents.filter((e) => e.status === 'settled').length,
      candidates: sportPredictions.length,
      eligibleForShadow: sportPredictions.filter((p) => p.eligibleForShadow).length,
      blocked: sportPredictions.filter((p) => !p.eligibleForShadow).length,
      model: MODEL_REGISTRY[sport],
    };
  }
  const backtests = {};
  if (includeBacktests) for (const sport of Object.keys(SPORTS)) backtests[sport] = walkForwardBacktest(modelingEvents, sport);
  return {
    schemaVersion: 1,
    engineVersion: ENGINE_VERSION,
    mode: ENGINE_MODE,
    updatedAt: new Date().toISOString(),
    policy: { providerOddsAllowed: false, productionPublishingEnabled: false, reason: 'Nessun modello V3 è ancora stato validato e promosso.' },
    summary: {
      supportedSports: Object.keys(SPORTS).length,
      totalEvents: events.length,
      internalModelingEvents: modelingEvents.length - events.length,
      modelHistoryEvents: modelingEvents.length,
      candidateEvents: predictions.length,
      shadowEligible: predictions.filter((p) => p.eligibleForShadow).length,
      blocked: predictions.filter((p) => !p.eligibleForShadow).length,
      pricingEvents: pricing.eventCount,
      pricingMarketRows: pricing.marketRows,
      indicativeQuoteRows: pricing.quotedRows,
      unavailableMarketRows: pricing.unavailableRows,
    },
    bySport,
    backtests,
    dataQuality: auditSportsData(db),
    dataIntelligence: { live: reconcileEventCorpus(modelingEvents), historical: reconcileEventCorpus(modelingEvents, { mode: 'historical' }) },
    predictions: predictions.slice(0, 5000),
    pricing,
  };
}
