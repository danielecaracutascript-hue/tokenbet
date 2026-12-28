import { normalizeEntityName } from '../entities/canonicalize.js';

const MAX_GOALS = 10;
const MIN_LEAGUE_MATCHES = 40;
const MIN_TEAM_MATCHES = 3;
const PRIOR_MATCHES = 8;

function factorial(n) {
  let value = 1;
  for (let i = 2; i <= n; i += 1) value *= i;
  return value;
}

export function poissonPmf(lambda, goals) {
  if (!Number.isFinite(lambda) || lambda <= 0 || !Number.isInteger(goals) || goals < 0) return 0;
  return Math.exp(-lambda) * (lambda ** goals) / factorial(goals);
}

function leagueKey(value) {
  return String(value || 'unknown').trim().toLowerCase();
}

/**
 * Independent Poisson attack/defence model for association football.
 * Uses only verified final scores. Team rates are regularized toward league
 * averages to reduce small-sample overfit. This is deliberately not labelled
 * Dixon-Coles: low-score dependence is not fitted in this release.
 */
export function fitSoccerPoisson(records, targetLeague) {
  const league = leagueKey(targetLeague);
  const matches = (records || []).filter((row) => row?.score
    && leagueKey(row.league) === league
    && Number.isFinite(row.score.home) && Number.isFinite(row.score.away)
    && row.score.home >= 0 && row.score.away >= 0);
  if (matches.length < MIN_LEAGUE_MATCHES) return {
    ready: false,
    reason: `Campione Poisson insufficiente nella competizione: ${matches.length}/${MIN_LEAGUE_MATCHES}`,
    sampleSize: matches.length,
  };

  const totalHome = matches.reduce((sum, row) => sum + row.score.home, 0);
  const totalAway = matches.reduce((sum, row) => sum + row.score.away, 0);
  const homeMean = totalHome / matches.length;
  const awayMean = totalAway / matches.length;
  const overallMean = (totalHome + totalAway) / (2 * matches.length);
  const teams = new Map();
  const get = (name) => {
    const key = normalizeEntityName(name);
    if (!teams.has(key)) teams.set(key, { played: 0, scored: 0, conceded: 0 });
    return teams.get(key);
  };
  for (const row of matches) {
    const home = get(row.home);
    const away = get(row.away);
    home.played += 1; home.scored += row.score.home; home.conceded += row.score.away;
    away.played += 1; away.scored += row.score.away; away.conceded += row.score.home;
  }
  return {
    ready: true,
    league,
    sampleSize: matches.length,
    homeMean,
    awayMean,
    overallMean,
    teams,
    minTeamMatches: MIN_TEAM_MATCHES,
    priorMatches: PRIOR_MATCHES,
  };
}

function teamStrength(model, name) {
  const row = model.teams.get(normalizeEntityName(name));
  if (!row || row.played < MIN_TEAM_MATCHES) return null;
  const denominator = row.played + PRIOR_MATCHES;
  const attackRate = (row.scored + PRIOR_MATCHES * model.overallMean) / denominator;
  const concessionRate = (row.conceded + PRIOR_MATCHES * model.overallMean) / denominator;
  return {
    played: row.played,
    attack: attackRate / model.overallMean,
    defence: concessionRate / model.overallMean,
  };
}

function scoreMatrix(lambdaHome, lambdaAway) {
  const matrix = [];
  let total = 0;
  for (let h = 0; h <= MAX_GOALS; h += 1) {
    const row = [];
    for (let a = 0; a <= MAX_GOALS; a += 1) {
      const p = poissonPmf(lambdaHome, h) * poissonPmf(lambdaAway, a);
      row.push(p);
      total += p;
    }
    matrix.push(row);
  }
  if (!Number.isFinite(total) || total <= 0) return null;
  return matrix.map((row) => row.map((p) => p / total));
}

export function predictSoccerPoisson({ records, league, home, away }) {
  const model = fitSoccerPoisson(records, league);
  if (!model.ready) return { ready: false, reason: model.reason, sampleSize: model.sampleSize };
  const homeStrength = teamStrength(model, home);
  const awayStrength = teamStrength(model, away);
  if (!homeStrength || !awayStrength) return {
    ready: false,
    reason: 'Storico punteggi insufficiente per una o entrambe le squadre nella competizione',
    sampleSize: model.sampleSize,
    teamSamples: { home: homeStrength?.played || 0, away: awayStrength?.played || 0 },
  };
  const lambdaHome = Math.max(0.15, Math.min(4.5, model.homeMean * homeStrength.attack * awayStrength.defence));
  const lambdaAway = Math.max(0.15, Math.min(4.5, model.awayMean * awayStrength.attack * homeStrength.defence));
  const matrix = scoreMatrix(lambdaHome, lambdaAway);
  if (!matrix) return { ready: false, reason: 'Distribuzione Poisson non valida', sampleSize: model.sampleSize };
  let homeWin = 0; let draw = 0; let awayWin = 0;
  for (let h = 0; h < matrix.length; h += 1) for (let a = 0; a < matrix[h].length; a += 1) {
    if (h > a) homeWin += matrix[h][a];
    else if (h === a) draw += matrix[h][a];
    else awayWin += matrix[h][a];
  }
  const sum = homeWin + draw + awayWin;
  return {
    ready: true,
    algorithm: 'independent-poisson-attack-defence',
    modelVersion: 1,
    sampleSize: model.sampleSize,
    teamSamples: { home: homeStrength.played, away: awayStrength.played },
    expectedGoals: { home: lambdaHome, away: lambdaAway },
    probabilities: [homeWin / sum, draw / sum, awayWin / sum],
    scoreMatrix: matrix,
    caveats: ['Modello Poisson indipendente; non include ancora correzione Dixon-Coles.', 'Non usare mercati derivati finché la calibrazione non è validata.'],
  };
}
