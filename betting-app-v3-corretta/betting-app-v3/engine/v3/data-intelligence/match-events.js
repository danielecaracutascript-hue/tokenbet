import { normalizeEntityName } from '../entities/canonicalize.js';

const SIX_HOURS = 6 * 60 * 60 * 1000;

function competitionCompatible(a, b) {
  if (!a.competition || !b.competition) return true;
  return a.competition === b.competition || a.competitionLabel.toLowerCase() === b.competitionLabel.toLowerCase();
}

function participantsCompatible(a, b) {
  const direct = a.homeKey === b.homeKey && a.awayKey === b.awayKey;
  const reversed = a.homeKey === b.awayKey && a.awayKey === b.homeKey;
  return direct || reversed;
}

export function canMatchObservations(a, b) {
  if (!a || !b || a.sport !== b.sport || !participantsCompatible(a, b) || !competitionCompatible(a, b)) return false;
  if (a.startAtPrecision === 'date' || b.startAtPrecision === 'date') {
    return a.startAt.slice(0, 10) === b.startAt.slice(0, 10);
  }
  return Math.abs(Date.parse(a.startAt) - Date.parse(b.startAt)) <= SIX_HOURS;
}

/**
 * Greedy deterministic clustering. Indexing by sport and the unordered pair
 * of participant keys avoids scanning unrelated matches (quadratic on large
 * historical corpora). Matching rules and provider-per-cluster constraint stay
 * unchanged.
 */
export function clusterObservations(observations) {
  const sorted = [...observations].sort((a, b) => Date.parse(a.startAt) - Date.parse(b.startAt) || a.source.localeCompare(b.source));
  const clusters = [];
  const candidateClustersByParticipants = new Map();

  for (const observation of sorted) {
    const participants = [observation.homeKey, observation.awayKey].sort();
    const groupKey = JSON.stringify([observation.sport, ...participants]);
    const candidates = candidateClustersByParticipants.get(groupKey) ?? [];

    let target = candidates.find((cluster) =>
      cluster.every((item) => item.source !== observation.source) &&
      cluster.some((item) => canMatchObservations(item, observation))
    );

    if (!target) {
      target = [];
      clusters.push(target);
      candidates.push(target);
      candidateClustersByParticipants.set(groupKey, candidates);
    }
    target.push(observation);
  }

  return clusters;
}

export function canonicalMatchKey(observation) {
  const names = [normalizeEntityName(observation.home), normalizeEntityName(observation.away)].sort();
  const day = observation.startAt.slice(0, 10);
  return [observation.sport, observation.competition || 'unknown-competition', ...names, day].join('|');
}
