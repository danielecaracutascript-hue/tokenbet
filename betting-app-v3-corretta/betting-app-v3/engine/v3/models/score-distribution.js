import { normalizeEntityName } from '../entities/canonicalize.js';

const SCORE_MODELED_SPORTS = new Set(['basketball', 'hockey', 'football']);
const MIN_SPORT_SCORE_SAMPLES = 80;
const MIN_TEAM_SCORE_SAMPLES = 8;

function normalCdf(x) {
  // Abramowitz-Stegun approximation; max absolute error is below 8e-8.
  const sign = x < 0 ? -1 : 1;
  const z = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * z);
  const erf = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-z * z);
  return 0.5 * (1 + sign * erf);
}

function scoreHistory(records) {
  return (records || []).filter((row) =>
    row && row.score &&
    Number.isFinite(row.score.home) && Number.isFinite(row.score.away) &&
    row.score.home >= 0 && row.score.away >= 0 &&
    row.home && row.away
  );
}

/**
 * Estimates a two-way match-winner probability from verified final-score
 * margins. Ratings are neutralized for the observed home advantage; the
 * residual margin distribution supplies uncertainty. It never reads odds.
 */
export function predictScoreMargin({ sport, records, home, away }) {
  if (!SCORE_MODELED_SPORTS.has(sport)) {
    return { ready: false, reason: 'Sport non ancora supportato dal modello score-margin' };
  }
  const scored = scoreHistory(records);
  if (scored.length < MIN_SPORT_SCORE_SAMPLES) {
    return { ready: false, reason: `Punteggi verificati insufficienti: ${scored.length}/${MIN_SPORT_SCORE_SAMPLES}` };
  }

  const homeKey = normalizeEntityName(home);
  const awayKey = normalizeEntityName(away);
  if (!homeKey || !awayKey || homeKey === awayKey) {
    return { ready: false, reason: 'Partecipanti non validi per il modello score-margin' };
  }

  const rawMargins = scored.map((row) => row.score.home - row.score.away);
  const homeAdvantage = rawMargins.reduce((sum, value) => sum + value, 0) / rawMargins.length;
  const teamMargins = new Map();
  const add = (key, value) => {
    const current = teamMargins.get(key) || { sum: 0, count: 0 };
    current.sum += value;
    current.count += 1;
    teamMargins.set(key, current);
  };

  for (const row of scored) {
    const margin = row.score.home - row.score.away;
    const neutralMargin = margin - homeAdvantage;
    add(normalizeEntityName(row.home), neutralMargin);
    add(normalizeEntityName(row.away), -neutralMargin);
  }

  const homeStats = teamMargins.get(homeKey);
  const awayStats = teamMargins.get(awayKey);
  if (!homeStats || !awayStats || homeStats.count < MIN_TEAM_SCORE_SAMPLES || awayStats.count < MIN_TEAM_SCORE_SAMPLES) {
    return {
      ready: false,
      reason: 'Campione di punteggi insufficiente per una o entrambe le squadre',
      scoreSamples: { home: homeStats?.count || 0, away: awayStats?.count || 0 },
    };
  }

  const expectedMargin = (homeStats.sum / homeStats.count - awayStats.sum / awayStats.count) / 2 + homeAdvantage;
  const variance = rawMargins.reduce((sum, margin) => sum + (margin - homeAdvantage) ** 2, 0) / Math.max(1, rawMargins.length - 1);
  const standardDeviation = Math.max(1.5, Math.sqrt(variance));
  const rawHomeProbability = normalCdf(expectedMargin / standardDeviation);
  const homeProbability = Math.min(0.98, Math.max(0.02, rawHomeProbability));

  return {
    ready: true,
    algorithm: 'verified-score-margin-normal-v1',
    probabilities: [homeProbability, 1 - homeProbability],
    expectedMargin,
    standardDeviation,
    homeAdvantage,
    sampleSize: scored.length,
    scoreSamples: { home: homeStats.count, away: awayStats.count },
  };
}

export const SCORE_MARGIN_MODEL_POLICY = Object.freeze({
  sports: [...SCORE_MODELED_SPORTS],
  minimumSportScoreSamples: MIN_SPORT_SCORE_SAMPLES,
  minimumTeamScoreSamples: MIN_TEAM_SCORE_SAMPLES,
  inputs: ['verified-final-scores', 'event-participants', 'chronological-history'],
  forbiddenInputs: ['provider-odds', 'opening-prices', 'closing-prices'],
  lifecycle: 'development',
  publishable: false,
});
