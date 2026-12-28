import { SPORT_ELO_CONFIG, trainingRecords } from '../statistics/elo.js';
import { SPORTS } from '../core/sport-registry.js';
import { probabilitiesForSport } from '../models/sport-models.js';
import { predictSoccerPoisson } from '../models/soccer-poisson.js';
import { predictScoreMargin } from '../models/score-distribution.js';
import { brierScore, logLoss, summarizeScores } from './metrics.js';
import { normalizeEntityName } from '../entities/canonicalize.js';

const SPECIALIST_HISTORY_LIMIT = 5000;
const SPECIALIST_TARGET_LIMIT = 500;

function updateElo(table, match, sport) {
  const config = SPORT_ELO_CONFIG[sport];
  const home = match.homeKey || normalizeEntityName(match.home);
  const away = match.awayKey || normalizeEntityName(match.away);
  const homeRating = table.ratings.get(home) ?? 1500;
  const awayRating = table.ratings.get(away) ?? 1500;
  const expectedHome = 1 / (1 + 10 ** ((awayRating - (homeRating + config.homeAdvantage)) / config.scale));
  const delta = config.k * (match.result - expectedHome);
  table.ratings.set(home, homeRating + delta);
  table.ratings.set(away, awayRating - delta);
  table.appearances.set(home, (table.appearances.get(home) || 0) + 1);
  table.appearances.set(away, (table.appearances.get(away) || 0) + 1);
  table.matches += 1;
}

function targetActualIndex(target) {
  return target.outcomeCount === 3
    ? (target.result === 1 ? 0 : target.result === 0.5 ? 1 : 2)
    : (target.result === 1 ? 0 : target.result === 0 ? 1 : -1);
}

/**
 * Incremental chronological walk-forward.
 * Ratings are updated once as each result becomes knowable, rather than
 * rebuilding the entire historical Elo table for every target event.
 * Specialist fits use a bounded recent history and a deterministic target
 * sample to keep large datasets computationally tractable.
 */
export function walkForwardBacktest(events, sport) {
  const config = SPORT_ELO_CONFIG[sport];
  if (!SPORTS[sport] || !config) return { count: 0, metrics: summarizeScores([]), note: 'Sport non supportato' };

  const records = trainingRecords(events, sport).sort((a, b) => a.startDate - b.startDate);
  const knownRecords = [...records].sort((a, b) => a.knownAt - b.knownAt || a.startDate - b.startDate);
  const table = { ratings: new Map(), appearances: new Map(), matches: 0 };
  const prior = [];
  const scores = [];
  const specialistScores = [];
  let knownIndex = 0;
  let skipped = 0;
  let specialistSkipped = 0;
  let specialistEvaluated = 0;
  let drawCount = 0;
  let specialistHistoryTruncated = false;

  for (let targetIndex = 0; targetIndex < records.length; targetIndex += 1) {
    const target = records[targetIndex];
    while (knownIndex < knownRecords.length && knownRecords[knownIndex].knownAt < target.startDate) {
      const known = knownRecords[knownIndex++];
      if (known.eventId === target.eventId) continue;
      updateElo(table, known, sport);
      prior.push(known);
      if (known.outcomeCount === 3 && known.result === 0.5) drawCount += 1;
    }

    if (!prior.length) { skipped += 1; continue; }
    const teams = { home: target.home, away: target.away };
    const probabilities = probabilitiesForSport({
      sport, teams, table, records: prior, outcomeCount: target.outcomeCount,
      drawRate: drawCount / prior.length,
    });
    if (!probabilities) { skipped += 1; continue; }
    const actualIndex = targetActualIndex(target);
    if (actualIndex < 0 || actualIndex >= probabilities.length) { skipped += 1; continue; }
    scores.push({
      brier: brierScore(probabilities, actualIndex),
      logLoss: logLoss(probabilities, actualIndex),
      eventId: target.eventId,
      startDate: target.startDate,
      trainingCount: prior.length,
    });

    const isSpecialistTarget = targetIndex % Math.max(1, Math.ceil(records.length / SPECIALIST_TARGET_LIMIT)) === 0;
    if (!isSpecialistTarget || specialistEvaluated >= SPECIALIST_TARGET_LIMIT) continue;
    specialistEvaluated += 1;
    const specialistHistory = prior.length > SPECIALIST_HISTORY_LIMIT ? prior.slice(-SPECIALIST_HISTORY_LIMIT) : prior;
    if (specialistHistory !== prior) specialistHistoryTruncated = true;

    if (sport === 'soccer' && target.outcomeCount === 3 && target.score) {
      const specialized = predictSoccerPoisson({ records: specialistHistory, league: target.league, home: target.home, away: target.away });
      if (specialized.ready) specialistScores.push({
        brier: brierScore(specialized.probabilities, actualIndex),
        logLoss: logLoss(specialized.probabilities, actualIndex),
        eventId: target.eventId, startDate: target.startDate, trainingCount: specialized.sampleSize,
      });
      else specialistSkipped += 1;
    } else if (sport === 'soccer' && target.outcomeCount === 3) {
      specialistSkipped += 1;
    } else if (['basketball', 'hockey', 'football'].includes(sport) && target.outcomeCount === 2) {
      const specialized = predictScoreMargin({ sport, records: specialistHistory, home: target.home, away: target.away });
      if (specialized.ready && target.score) specialistScores.push({
        brier: brierScore(specialized.probabilities, actualIndex),
        logLoss: logLoss(specialized.probabilities, actualIndex),
        eventId: target.eventId, startDate: target.startDate, trainingCount: specialized.sampleSize,
      });
      else specialistSkipped += 1;
    }
  }

  return {
    count: scores.length,
    skipped,
    metrics: summarizeScores(scores),
    specialist: sport === 'soccer' || ['basketball', 'hockey', 'football'].includes(sport) ? {
      model: sport === 'soccer' ? 'independent-poisson-attack-defence-v1' : 'verified-score-margin-normal-v1',
      count: specialistScores.length,
      skipped: specialistSkipped,
      evaluatedTargets: specialistEvaluated,
      targetSampling: records.length > SPECIALIST_TARGET_LIMIT ? 'deterministic-spaced-sample' : 'all-eligible-targets',
      historyWindow: SPECIALIST_HISTORY_LIMIT,
      historyTruncated: specialistHistoryTruncated,
      metrics: summarizeScores(specialistScores),
      note: sport === 'soccer'
        ? 'Valutazione specialistica su campione cronologico di target; fit limitato agli ultimi 5.000 risultati noti.'
        : 'Valutazione specialistica su campione cronologico di target e ultimi 5.000 risultati noti.',
    } : null,
    methodology: 'Walk-forward incrementale: ogni risultato entra nel rating solo quando knownAt < startDate del target. Le metriche Elo baseline coprono tutti i target validi; i modelli specialistici usano campionamento deterministico e finestra storica limitata.',
    note: 'Valutazione cronologica pre-evento; nessuna quota provider utilizzata. Metriche specialistiche campionate quando il dataset è grande.',
  };
}
