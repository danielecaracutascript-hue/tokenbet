import { DATA_SOURCES, isSourceEligibleForLiveConsensus, isSourceEligibleForHistoricalCrossCheck } from './source-registry.js';
import { normalizeObservation } from './normalize-observation.js';
import { clusterObservations, canonicalMatchKey } from './match-events.js';

function weightedMode(values) {
  const buckets = new Map();
  for (const { value, weight } of values) {
    if (value == null) continue;
    const key = JSON.stringify(value);
    const bucket = buckets.get(key) ?? { value, weight: 0, sources: [] };
    bucket.weight += weight;
    buckets.set(key, bucket);
  }
  return [...buckets.values()].sort((a, b) => b.weight - a.weight)[0] ?? null;
}

function resultSignature(result, item, canonical) {
  if (!result) return null;
  if (result.score) {
    const score = scoreInCanonicalOrientation(item, canonical);
    return score ? `score:${score.home}-${score.away}` : null;
  }
  return result.winnerKey ? `winner:${result.winnerKey}` : null;
}

function scoreInCanonicalOrientation(item, canonical) {
  if (!item.score?.final) return null;
  if (item.homeKey === canonical.homeKey && item.awayKey === canonical.awayKey) {
    return { home: item.score.home, away: item.score.away };
  }
  if (item.homeKey === canonical.awayKey && item.awayKey === canonical.homeKey) {
    return { home: item.score.away, away: item.score.home };
  }
  return null;
}

function consensusFor(cluster, sourceRegistry) {
  const canonical = cluster[0];
  const sources = [...new Set(cluster.map((x) => x.source))];
  const independentGroups = [...new Set(cluster.map((x) => sourceRegistry[x.source]?.independenceGroup ?? x.source))];
  const weights = cluster.map((x) => ({ value: x.startAt, weight: sourceRegistry[x.source]?.trust ?? 1 }));
  const startAt = weightedMode(weights)?.value ?? cluster[0].startAt;
  const liveSources = cluster.filter((x) => x.isLive).map((x) => x.source);
  const resultGroups = new Map();
  for (const item of cluster) {
    const signature = resultSignature(item.result, item, canonical);
    if (!signature) continue;
    const group = resultGroups.get(signature) ?? { signature, result: item.result, sources: [], weight: 0 };
    group.sources.push(item.source);
    group.weight += sourceRegistry[item.source]?.trust ?? 1;
    resultGroups.set(signature, group);
  }
  const resultCandidates = [...resultGroups.values()].sort((a, b) => b.weight - a.weight);
  const top = resultCandidates[0] ?? null;
  const second = resultCandidates[1] ?? null;
  const resultConflict = Boolean(top && second);
  const resultIndependentGroups = top ? [...new Set(top.sources.map((source) => sourceRegistry[source]?.independenceGroup ?? source))] : [];
  const resultVerified = Boolean(top && resultIndependentGroups.length >= 2 && !resultConflict);
  const scoreGroups = new Map();
  for (const item of cluster) {
    const normalizedScore = scoreInCanonicalOrientation(item, canonical);
    if (!normalizedScore) continue;
    const key = `${normalizedScore.home}-${normalizedScore.away}`;
    const group = scoreGroups.get(key) ?? { score: normalizedScore, sources: [] };
    group.sources.push(item.source); scoreGroups.set(key, group);
  }
  const scoreCandidates = [...scoreGroups.values()].sort((a, b) => b.sources.length - a.sources.length);
  const scoreConflict = scoreCandidates.length > 1;
  const scoreIndependentGroups = scoreCandidates[0]
    ? [...new Set(scoreCandidates[0].sources.map((source) => sourceRegistry[source]?.independenceGroup ?? source))]
    : [];
  const verifiedScore = scoreIndependentGroups.length >= 2 && !scoreConflict ? scoreCandidates[0].score : null;
  const status = resultVerified ? 'final_verified' : resultConflict || scoreConflict ? 'quarantined_conflict' : sources.length >= 2 ? 'matched_unverified' : 'single_source';
  const sourceCoverage = Math.min(1, independentGroups.length / 3);
  const consensusScore = Math.round(100 * (0.55 * sourceCoverage + 0.25 * (resultVerified ? 1 : 0) + 0.20 * (verifiedScore ? 1 : 0)));
  return {
    matchKey: canonicalMatchKey(cluster[0]), sport: cluster[0].sport,
    competition: cluster[0].competitionLabel, home: cluster[0].home, away: cluster[0].away,
    startAt, sources, sourceCount: sources.length, independentSourceCount: independentGroups.length, liveSources,
    status, consensusScore, verifiedResult: resultVerified ? top.result : null,
    verifiedScore, conflicts: { result: resultConflict, score: scoreConflict },
    observations: cluster.map((x) => ({ source: x.source, sourceEventId: x.sourceEventId, observedAt: x.observedAt, status: x.status, score: x.score, result: x.result })),
  };
}

/**
 * Reconcile factual events without mutating the source corpus.
 * The production registry is licence-gated. Tests may inject an isolated
 * source registry; historical-only datasets never enter live consensus.
 */
export function reconcileEventCorpus(events = [], { sourceRegistry = DATA_SOURCES, mode = 'live' } = {}) {
  if (!['live', 'historical'].includes(mode)) throw new TypeError('mode must be live or historical');
  const accepted = [];
  const eligible = [];
  const rejected = [];
  const excludedByPolicy = [];
  for (const event of events) {
    const normalized = normalizeObservation(event);
    if (!normalized.valid) {
      rejected.push({ eventId: event?.id ?? null, reasons: normalized.reasons });
      continue;
    }
    accepted.push(normalized.observation);
    const eligibleForMode = mode === 'live'
      ? isSourceEligibleForLiveConsensus(normalized.observation.source, sourceRegistry)
      : isSourceEligibleForHistoricalCrossCheck(normalized.observation.source, sourceRegistry);
    if (eligibleForMode) {
      eligible.push(normalized.observation);
    } else {
      excludedByPolicy.push({ eventId: event?.id ?? null, source: normalized.observation.source, reason: mode === 'live' ? 'source_not_licensed_for_live_consensus' : 'source_not_licensed_for_historical_cross_check' });
    }
  }
  const clusters = clusterObservations(eligible);
  const matches = clusters.map((cluster) => consensusFor(cluster, sourceRegistry)).sort((a, b) => b.consensusScore - a.consensusScore);
  const bySource = Object.fromEntries(Object.keys(sourceRegistry).map((source) => [source, accepted.filter((x) => x.source === source).length]));
  const eligibleBySource = Object.fromEntries(Object.keys(sourceRegistry).map((source) => [source, eligible.filter((x) => x.source === source).length]));
  return {
    schemaVersion: 2,
    generatedAt: new Date().toISOString(),
    policy: {
      providerOddsUsed: false,
      sourcePolicyEnforced: true,
      mode,
      minimumIndependentSourcesForVerifiedResult: 2,
      conflictsAreQuarantined: true,
      liveConsensusRequiresInternalModelingAndLiveConsensusPermission: mode === 'live',
      historicalCrossCheckRequiresExplicitSourcePermission: mode === 'historical',
      verificationRequiresTwoIndependentSourceGroups: true,
      publicDisplayAndBetSettlementRequireSeparatePermissions: true,
    },
    totals: {
      inputEvents: events.length, validObservations: accepted.length, eligibleObservations: eligible.length,
      excludedBySourcePolicy: excludedByPolicy.length, rejectedObservations: rejected.length,
      reconciledMatches: matches.length, multiSourceMatches: matches.filter((x) => x.sourceCount >= 2).length,
      singleSourceMatches: matches.filter((x) => x.sourceCount === 1).length,
      verifiedFinalResults: matches.filter((x) => x.status === 'final_verified').length,
      quarantinedConflicts: matches.filter((x) => x.status === 'quarantined_conflict').length,
    },
    bySource, eligibleBySource, matches, rejected: rejected.slice(0, 500),
    excludedByPolicy: excludedByPolicy.slice(0, 1000),
  };
}
