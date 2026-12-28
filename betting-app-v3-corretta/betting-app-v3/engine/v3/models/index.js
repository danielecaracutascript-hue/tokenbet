import { SPORTS, normalizeSport } from '../core/sport-registry.js';
import { getModelDefinition } from '../core/model-registry.js';
import { makePrediction } from '../core/prediction-schema.js';
import { buildEloTable, participantNames, trainingRecords } from '../statistics/elo.js';
import { modelProfile, probabilitiesForSport } from './sport-models.js';
import { normalizeEntityName } from '../entities/canonicalize.js';
import { predictSoccerPoisson } from './soccer-poisson.js';
import { predictScoreMargin } from './score-distribution.js';

const MIN_TEAM_HISTORY = 5;
const MIN_SPORT_HISTORY = 50;

function eventCutoff(event) {
  const value = event?.startAt || event?.scheduledAt || event?.commenceTime;
  const timestamp = value ? new Date(value).getTime() : NaN;
  return Number.isFinite(timestamp) ? timestamp : null;
}

function predictionContext(event, allEvents) {
  const sport = normalizeSport(event?.sport);
  const cutoff = eventCutoff(event);
  const reasons = [];
  if (!cutoff) reasons.push('Data/ora evento assente o non valida: impossibile prevenire il data leakage');
  const records = trainingRecords(allEvents, sport).filter((record) => cutoff != null && record.knownAt < cutoff);
  const table = buildEloTable(records, sport);
  const teams = participantNames(event);
  const teamSamples = teams ? {
    home: table.appearances.get(normalizeEntityName(teams.home)) || 0,
    away: table.appearances.get(normalizeEntityName(teams.away)) || 0,
  } : {};
  if (!teams) reasons.push('Partecipanti non identificabili con certezza');
  if (records.length < Math.max(MIN_SPORT_HISTORY, SPORTS[sport]?.minSportSamples || 0)) reasons.push(`Storico precedente all'evento insufficiente: ${records.length} risultati validi`);
  if (teams && (teamSamples.home < MIN_TEAM_HISTORY || teamSamples.away < MIN_TEAM_HISTORY)) reasons.push('Storico insufficiente per una o entrambe le squadre/atleti');
  return { sport, cutoff, records, table, teams, teamSamples, reasons };
}

export function predictForSport(event, allEvents) {
  const context = predictionContext(event, allEvents);
  const { sport, records, table, teams, teamSamples, reasons } = context;
  const definition = getModelDefinition(sport);
  if (!definition || !SPORTS[sport]) return null;
  if (!teams) return makePrediction({ event, sport, model: definition, sampleSize: records.length, teamSamples, reasons });

  const outcomeCount = Array.isArray(event.outcomes) ? event.outcomes.length : 0;
  let probabilities = null;
  let activeAlgorithm = 'elo-baseline';
  if (['basketball', 'hockey', 'football'].includes(sport) && outcomeCount === 2) {
    const specialized = predictScoreMargin({ sport, records, home: teams.home, away: teams.away });
    if (specialized.ready) {
      probabilities = specialized.probabilities;
      activeAlgorithm = specialized.algorithm;
    } else {
      probabilities = probabilitiesForSport({ sport, teams, table, records, outcomeCount });
    }
  } else if (sport === 'soccer' && outcomeCount === 3) {
    const specialized = predictSoccerPoisson({
      records,
      league: event.leagueKey || event.league || event.category,
      home: teams.home,
      away: teams.away,
    });
    if (specialized.ready) {
      probabilities = specialized.probabilities;
      activeAlgorithm = specialized.algorithm;
    } else {
      reasons.push(`Modello calcio Poisson non disponibile: ${specialized.reason}`);
      probabilities = probabilitiesForSport({ sport, teams, table, records, outcomeCount });
    }
  } else {
    probabilities = probabilitiesForSport({ sport, teams, table, records, outcomeCount });
  }
  if (!probabilities) {
    reasons.push(outcomeCount === 3
      ? 'Mercato a tre esiti non supportato o storico pareggi insufficiente per questo sport'
      : 'Struttura del mercato principale non compatibile con il modello');
  }
  const prediction = makePrediction({ event, sport, model: definition, probabilities, sampleSize: records.length, teamSamples, reasons });
  prediction.modelProfile = { ...modelProfile(sport), activeAlgorithm };
  if (['basketball', 'hockey', 'football'].includes(sport) && outcomeCount === 2) {
    const readiness = predictScoreMargin({ sport, records, home: teams.home, away: teams.away });
    prediction.specialistModel = { ready: readiness.ready, algorithm: readiness.algorithm || null, reason: readiness.reason || null, scoreSamples: readiness.scoreSamples || null };
  }
  prediction.trainingCutoff = context.cutoff ? new Date(context.cutoff).toISOString() : null;
  return prediction;
}

export function predictAllOpenEvents(db, { historyEvents = null } = {}) {
  const candidateEvents = Array.isArray(db?.events) ? db.events : [];
  const allEvents = Array.isArray(historyEvents) ? historyEvents : candidateEvents;
  const candidates = candidateEvents.filter((e) => ['open', 'live'].includes(e.status) && normalizeSport(e.sport) && !String(e.id || '').startsWith('ev_demo_'));
  return candidates.map((event) => predictForSport(event, allEvents)).filter(Boolean);
}
