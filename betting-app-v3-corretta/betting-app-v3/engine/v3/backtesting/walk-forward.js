import { SPORT_ELO_CONFIG, trainingRecords, buildEloTable } from '../statistics/elo.js';
import { SPORTS } from '../core/sport-registry.js';
import { probabilitiesForSport } from '../models/sport-models.js';
import { predictSoccerPoisson } from '../models/soccer-poisson.js';
import { predictScoreMargin } from '../models/score-distribution.js';
import { brierScore, logLoss, summarizeScores } from './metrics.js';

/**
 * Strict pre-event walk-forward evaluation. A historical result can enter the
 * training set only after its settlement timestamp and before the target start.
 */
export function walkForwardBacktest(events, sport) {
  const config = SPORT_ELO_CONFIG[sport];
  if (!SPORTS[sport] || !config) return { count: 0, metrics: summarizeScores([]), note: 'Sport non supportato' };
  const records = trainingRecords(events, sport).sort((a, b) => a.startDate - b.startDate);
  const scores = [];
  const specialistScores = [];
  let skipped = 0;
  let specialistSkipped = 0;
  for (const target of records) {
    const prior = records.filter((row) => row.eventId !== target.eventId && row.knownAt < target.startDate);
    if (!prior.length) { skipped += 1; continue; }
    const table = buildEloTable(prior, sport);
    const probabilities = probabilitiesForSport({
      sport,
      teams: { home: target.home, away: target.away },
      table,
      records: prior,
      outcomeCount: target.outcomeCount,
    });
    if (!probabilities) { skipped += 1; continue; }
    const actualIndex = target.outcomeCount === 3
      ? (target.result === 1 ? 0 : target.result === 0.5 ? 1 : 2)
      : (target.result === 1 ? 0 : target.result === 0 ? 1 : -1);
    if (actualIndex < 0 || actualIndex >= probabilities.length) { skipped += 1; continue; }
    scores.push({
      brier: brierScore(probabilities, actualIndex),
      logLoss: logLoss(probabilities, actualIndex),
      eventId: target.eventId,
      startDate: target.startDate,
      trainingCount: prior.length,
    });

    if (sport === 'soccer' && target.outcomeCount === 3 && target.score) {
      const specialized = predictSoccerPoisson({
        records: prior,
        league: target.league,
        home: target.home,
        away: target.away,
      });
      if (specialized.ready) {
        specialistScores.push({
          brier: brierScore(specialized.probabilities, actualIndex),
          logLoss: logLoss(specialized.probabilities, actualIndex),
          eventId: target.eventId,
          startDate: target.startDate,
          trainingCount: specialized.sampleSize,
        });
      } else specialistSkipped += 1;
    } else if (sport === 'soccer' && target.outcomeCount === 3) specialistSkipped += 1;
    else if (['basketball', 'hockey', 'football'].includes(sport) && target.outcomeCount === 2) {
      const specialized = predictScoreMargin({ sport, records: prior, home: target.home, away: target.away });
      if (specialized.ready && target.score) {
        specialistScores.push({
          brier: brierScore(specialized.probabilities, actualIndex),
          logLoss: logLoss(specialized.probabilities, actualIndex),
          eventId: target.eventId,
          startDate: target.startDate,
          trainingCount: specialized.sampleSize,
        });
      } else specialistSkipped += 1;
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
      metrics: summarizeScores(specialistScores),
      note: sport === 'soccer' ? 'Valutazione specialistica solo su eventi con punteggio finale verificato e storico sufficiente nella stessa competizione.' : 'Valutazione specialistica solo su punteggi verificati e campione minimo per sport e partecipante.',
    } : null,
    methodology: 'Per ogni evento, training limitato a risultati con settledAt precedente a startAt dell’evento target.',
    note: 'Valutazione cronologica pre-evento; nessuna quota provider utilizzata.',
  };
}
