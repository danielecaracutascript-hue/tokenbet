import { DATA_SOURCES } from './source-registry.js';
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

function consensusFor(cluster) {
  const canonical = cluster[0];
  const sources = [...new Set(cluster.map((x) => x.source))];
  const weights = cluster.map((x) => ({ value: x.startAt, weight: DATA_SOURCES[x.source].trust }));
  const startAt = weightedMode(weights)?.value ?? cluster[0].startAt;
  const liveSources = cluster.filter((x) => x.isLive).map((x) => x.source);
  const resultGroups = new Map();
  for (const item of cluster) {
    const signature = resultSignature(item.result, item, canonical);
    if (!signature) continue;
    const group = resultGroups.get(signature) ?? { signature, result: item.result, sources: [], weight: 0 };
    group.sources.push(item.source);
    group.weight += DATA_SOURCES[item.source].trust;
    resultGroups.set(signature, group);
  }
  const resultCandidates = [...resultGroups.values()].sort((a, b) => b.weight - a.weight);
  const top = resultCandidates[0] ?? null;
  const second = resultCandidates[1] ?? null;
  const resultConflict = Boolean(top && second);
  const resultVerified = Boolean(top && top.sources.length >= 2 && !resultConflict);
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
  const verifiedScore = scoreCandidates[0]?.sources.length >= 2 && !scoreConflict ? scoreCandidates[0].score : null;
  const status = resultVerified ? 'final_verified' : resultConflict || scoreConflict ? 'quarantined_conflict' : sources.length >= 2 ? 'matched_unverified' : 'single_source';
  const sourceCoverage = Math.min(1, sources.length / 3);
  const consensusScore = Math.round(100 * (0.55 * sourceCoverage + 0.25 * (resultVerified ? 1 : 0) + 0.20 * (verifiedScore ? 1 : 0)));
  return {
    matchKey: canonicalMatchKey(cluster[0]), sport: cluster[0].sport,
    competition: cluster[0].competitionLabel, home: cluster[0].home, away: cluster[0].away,
    startAt, sources, sourceCount: sources.length, liveSources,
    status, consensusScore, verifiedResult: resultVerified ? top.result : null,
    verifiedScore, conflicts: { result: resultConflict, score: scoreConflict },
    observations: cluster.map((x) => ({ source: x.source, sourceEventId: x.sourceEventId, observedAt: x.observedAt, status: x.status, score: x.score, result: x.result })),
  };
}

/** Reconcile the existing event corpus without mutating it. */
export function reconcileEventCorpus(events = []) {
  const accepted = [];
  const rejected = [];
  for (const event of events) {
    const normalized = normalizeObservation(event);
    if (normalized.valid) accepted.push(normalized.observation);
    else rejected.push({ eventId: event?.id ?? null, reasons: normalized.reasons });
  }
  const clusters = clusterObservations(accepted);
  const matches = clusters.map(consensusFor).sort((a, b) => b.consensusScore - a.consensusScore);
  const bySource = Object.fromEntries(Object.keys(DATA_SOURCES).map((source) => [source, accepted.filter((x) => x.source === source).length]));
  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    policy: { providerOddsUsed: false, minimumIndependentSourcesForVerifiedResult: 2, conflictsAreQuarantined: true },
    totals: {
      inputEvents: events.length, validObservations: accepted.length, rejectedObservations: rejected.length,
      reconciledMatches: matches.length, multiSourceMatches: matches.filter((x) => x.sourceCount >= 2).length,
      singleSourceMatches: matches.filter((x) => x.sourceCount === 1).length,
      verifiedFinalResults: matches.filter((x) => x.status === 'final_verified').length,
      quarantinedConflicts: matches.filter((x) => x.status === 'quarantined_conflict').length,
    },
    bySource, matches, rejected: rejected.slice(0, 500),
  };
}
