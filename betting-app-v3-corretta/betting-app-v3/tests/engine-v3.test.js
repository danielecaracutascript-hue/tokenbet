import test from 'node:test';
import assert from 'node:assert/strict';
import { SPORTS, normalizeSport } from '../engine/v3/core/sport-registry.js';
import { MODEL_REGISTRY } from '../engine/v3/core/model-registry.js';
import { trainingRecords, buildEloTable } from '../engine/v3/statistics/elo.js';
import { predictForSport, predictAllOpenEvents } from '../engine/v3/models/index.js';
import { SPORT_MODEL_PROFILES, probabilitiesForSport } from '../engine/v3/models/sport-models.js';
import { applyMargin, pricePrediction } from '../engine/v3/pricing/pricing-engine.js';
import { walkForwardBacktest } from '../engine/v3/backtesting/walk-forward.js';
import { runShadowEngine } from '../engine/v3/index.js';

function settled(id, home, away, winner, date, sport = 'soccer') {
  const outcomes = sport === 'soccer'
    ? [{ id: `${id}-h`, label: `1 - ${home}` }, { id: `${id}-x`, label: 'X - Pareggio' }, { id: `${id}-a`, label: `2 - ${away}` }]
    : [{ id: `${id}-h`, label: home }, { id: `${id}-a`, label: away }];
  const winningOutcomeId = winner === 'draw' ? `${id}-x` : winner === 'home' ? `${id}-h` : `${id}-a`;
  return { id, sport, status: 'settled', source: 'therundown', title: `${home} vs ${away}`, meta: { home, away }, outcomes, winningOutcomeId, startAt: date, settledAt: new Date(Date.parse(date) + 2 * 60 * 60 * 1000).toISOString() };
}

function openEvent(id = 'next') {
  return { id, sport: 'soccer', status: 'open', title: 'Alpha FC vs Beta FC', meta: { home: 'Alpha FC', away: 'Beta FC' }, outcomes: [
    { id: `${id}-h`, label: '1 - Alpha FC', odds: 99 }, { id: `${id}-x`, label: 'X - Pareggio', odds: 1.01 }, { id: `${id}-a`, label: '2 - Beta FC', odds: 88 },
  ] };
}

test('registry covers 15 supported sports and aliases', () => {
  assert.equal(Object.keys(SPORTS).length, 15);
  assert.equal(Object.keys(MODEL_REGISTRY).length, 15);
  assert.equal(Object.keys(SPORT_MODEL_PROFILES).length, 15);
  assert.equal(normalizeSport('american_football'), 'football');
  assert.equal(normalizeSport('table-tennis'), 'table_tennis');
  assert.equal(normalizeSport('badminton'), null);
});

test('training uses settled results, not odds', () => {
  const events = [settled('a', 'Alpha FC', 'Beta FC', 'home', '2026-01-01'), openEvent('b')];
  events[0].outcomes[0].odds = 100000;
  const records = trainingRecords(events, 'soccer');
  assert.equal(records.length, 1);
  assert.equal(records[0].result, 1);
  assert.equal(buildEloTable(records, 'soccer').matches, 1);
});

test('prediction is invariant to provider prices and never production-publishable', () => {
  const events = [];
  for (let i = 0; i < 120; i++) {
    events.push(settled(`m${i}`, 'Alpha FC', 'Beta FC', i % 3 === 0 ? 'away' : i % 3 === 1 ? 'draw' : 'home', `2025-${String(Math.floor(i / 28) + 1).padStart(2, '0')}-${String((i % 28) + 1).padStart(2, '0')}T00:00:00Z`));
  }
  const event = { ...openEvent(), startAt: '2026-06-01T12:00:00Z' };
  const first = predictForSport(event, [...events, event]);
  event.outcomes.forEach((o, i) => { o.odds = i * 7 + 1.5; });
  const second = predictForSport(event, [...events, event]);
  assert.deepEqual(first.probabilities, second.probabilities);
  assert.ok(first.probabilities, 'synthetic historical data should produce a shadow probability');
  assert.equal(first.publishable, false);
  assert.equal(first.sourcePolicy, 'sports-data-only');
});

test('pricing rejects unvalidated predictions and validates margin inputs', () => {
  assert.deepEqual(applyMargin([0.5, 0.5], 0.1), [1.82, 1.82]);
  assert.equal(applyMargin([0.5, 0.6], 0.1), null);
  assert.equal(pricePrediction({ probabilities: [0.5, 0.5], publishable: false, lifecycle: 'shadow' }), null);
});

test('walk-forward backtest returns finite metrics on synthetic data', () => {
  const events = [];
  for (let i = 0; i < 30; i++) events.push(settled(`b${i}`, 'Alpha FC', 'Beta FC', i % 2 ? 'home' : 'away', `2025-${String(Math.floor(i / 28) + 1).padStart(2, '0')}-${String((i % 28) + 1).padStart(2, '0')}T00:00:00Z`, 'basketball'));
  const result = walkForwardBacktest(events, 'basketball');
  assert.equal(result.count, 29);
  assert.equal(result.skipped, 1);
  assert.ok(Number.isFinite(result.metrics.brier));
  assert.ok(Number.isFinite(result.metrics.logLoss));
});

test('shadow engine reports all sports and keeps production publishing disabled', () => {
  const state = runShadowEngine({ events: [openEvent()] }, { includeBacktests: false });
  assert.equal(state.summary.supportedSports, 15);
  assert.equal(state.mode, 'shadow');
  assert.equal(state.policy.productionPublishingEnabled, false);
  assert.equal(state.engineVersion, '3.7.0');
  assert.equal(state.dataQuality.totals.supportedSports, 15);
  assert.equal(state.predictions[0].publishable, false);
});

test('prediction excludes results dated after the event (no temporal leakage)', async () => {
  const history = [];
  for (let i = 0; i < 120; i++) {
    history.push(settled(`past-${i}`, 'Alpha FC', 'Beta FC', i % 4 === 0 ? 'away' : 'home', `2025-${String(Math.floor(i / 28) + 1).padStart(2, '0')}-${String((i % 28) + 1).padStart(2, '0')}T00:00:00Z`));
  }
  const event = { ...openEvent('temporal'), startAt: '2026-06-01T12:00:00Z' };
  const baseline = predictForSport(event, [...history, event]);
  const future = settled('future', 'Alpha FC', 'Beta FC', 'away', '2027-01-01T12:00:00Z');
  const withFutureLeakTrap = predictForSport(event, [...history, future, event]);
  assert.deepEqual(withFutureLeakTrap.probabilities, baseline.probabilities);
  assert.equal(withFutureLeakTrap.trainingCutoff, '2026-06-01T12:00:00.000Z');
  assert.equal(withFutureLeakTrap.modelVersion, 4);
});

test('prediction is blocked when event timestamp is missing', () => {
  const history = [];
  for (let i = 0; i < 120; i++) history.push(settled(`missing-date-${i}`, 'Alpha FC', 'Beta FC', i % 2 ? 'home' : 'away', `2025-${String(Math.floor(i / 28) + 1).padStart(2, '0')}-${String((i % 28) + 1).padStart(2, '0')}T00:00:00Z`));
  const prediction = predictForSport(openEvent('no-date'), history);
  assert.equal(prediction.probabilities, null);
  assert.ok(prediction.reasons.some((reason) => reason.toLowerCase().includes('data/ora')));
});


test('three-way draw model uses historical outcomes and returns normalized probabilities', () => {
  const records = Array.from({ length: 60 }, (_, i) => ({ result: i % 5 === 0 ? 0.5 : i % 2 ? 1 : 0 }));
  const table = { ratings: new Map([['alpha fc', 1510], ['beta fc', 1490]]) };
  const probabilities = probabilitiesForSport({ sport: 'soccer', teams: { home: 'Alpha FC', away: 'Beta FC' }, table, records, outcomeCount: 3 });
  assert.equal(probabilities.length, 3);
  assert.ok(Math.abs(probabilities.reduce((sum, p) => sum + p, 0) - 1) < 1e-10);
  assert.ok(probabilities[1] > 0);
});

import { normalizeEntityName, canonicalEntityId } from '../engine/v3/entities/canonicalize.js';
import { validateSportEvent } from '../engine/v3/ingestion/validate-event.js';
import { auditSportsData } from '../engine/v3/data-quality/audit.js';

test('canonical entity identity is stable across accents and punctuation', () => {
  assert.equal(normalizeEntityName(' Atlético-Madrid '), 'atletico madrid');
  assert.equal(canonicalEntityId({ sport: 'soccer', name: 'Atlético-Madrid' }), canonicalEntityId({ sport: 'soccer', name: 'Atletico Madrid' }));
});

test('settled results are unavailable to training before settlement time', () => {
  const match = settled('knowledge-time', 'Alpha FC', 'Beta FC', 'home', '2026-01-01T12:00:00Z');
  match.settledAt = '2026-01-01T11:59:59Z';
  assert.equal(trainingRecords([match], 'soccer').length, 0);
});

test('event ingestion rejects settlement before event start', () => {
  const match = settled('bad-settlement', 'Alpha FC', 'Beta FC', 'home', '2026-01-01T12:00:00Z');
  match.settledAt = '2026-01-01T11:59:59Z';
  const result = validateSportEvent(match);
  assert.equal(result.valid, false);
  assert.ok(result.errors.includes('settlement_precedes_start'));
});

test('sports data audit covers all sports without mutating source records', () => {
  const event = settled('audit-1', 'Alpha FC', 'Beta FC', 'home', '2026-01-01T12:00:00Z');
  const before = JSON.stringify(event);
  const report = auditSportsData({ events: [event] });
  assert.equal(report.totals.supportedSports, 15);
  assert.equal(report.totals.events, 1);
  assert.equal(JSON.stringify(event), before);
});

import { fitSoccerPoisson, poissonPmf, predictSoccerPoisson } from '../engine/v3/models/soccer-poisson.js';

test('verified final scores require explicit terminal settlement and winner consistency', () => {
  const match = settled('score-valid', 'Alpha FC', 'Beta FC', 'home', '2026-01-01T12:00:00Z');
  match.leagueKey = 'league-a';
  match.settlement = { type: 'auto-feed-score' };
  match.liveScore = { home: 2, away: 1, statusDetail: 'FT' };
  const [record] = trainingRecords([match], 'soccer');
  assert.deepEqual(record.score, { home: 2, away: 1 });
  match.liveScore.statusDetail = 'In Progress';
  assert.equal(trainingRecords([match], 'soccer')[0].score, null);
  match.liveScore.statusDetail = 'FT';
  match.liveScore.home = 0;
  match.liveScore.away = 2;
  assert.equal(trainingRecords([match], 'soccer')[0].score, null);
});

test('soccer Poisson model estimates normalized 1X2 probabilities from verified scores', () => {
  const records = [];
  for (let i = 0; i < 80; i += 1) {
    records.push({
      home: i % 2 ? 'Alpha FC' : 'Beta FC',
      away: i % 2 ? 'Beta FC' : 'Alpha FC',
      league: 'league-a',
      score: i % 2 ? { home: 2, away: 0 } : { home: 0, away: 1 },
    });
  }
  const fitted = fitSoccerPoisson(records, 'league-a');
  assert.equal(fitted.ready, true);
  const prediction = predictSoccerPoisson({ records, league: 'league-a', home: 'Alpha FC', away: 'Beta FC' });
  assert.equal(prediction.ready, true);
  assert.equal(prediction.probabilities.length, 3);
  assert.ok(Math.abs(prediction.probabilities.reduce((a, b) => a + b, 0) - 1) < 1e-10);
  assert.ok(prediction.expectedGoals.home > 0);
  assert.ok(prediction.expectedGoals.away > 0);
});

test('soccer Poisson model refuses insufficient league history or team samples', () => {
  const tooFew = Array.from({ length: 20 }, () => ({ league: 'league-a', home: 'Alpha FC', away: 'Beta FC', score: { home: 1, away: 0 } }));
  assert.equal(fitSoccerPoisson(tooFew, 'league-a').ready, false);
  const enoughLeagueButFewTeam = Array.from({ length: 50 }, (_, i) => ({ league: 'league-a', home: `Home ${i}`, away: `Away ${i}`, score: { home: 1, away: 0 } }));
  const result = predictSoccerPoisson({ records: enoughLeagueButFewTeam, league: 'league-a', home: 'Alpha FC', away: 'Beta FC' });
  assert.equal(result.ready, false);
  assert.equal(poissonPmf(1.5, 0) > 0, true);
  assert.equal(poissonPmf(-1, 0), 0);
});


function scoredBasketballHistory(count = 120) {
  return Array.from({ length: count }, (_, i) => {
    const alphaHome = i % 2 === 0;
    const home = alphaHome ? 'Alpha' : 'Beta';
    const away = alphaHome ? 'Beta' : 'Alpha';
    const event = settled(
      `score-${i}`,
      home,
      away,
      alphaHome ? 'home' : 'away',
      new Date(Date.UTC(2025, 0, 1 + i)).toISOString(),
      'basketball',
    );
    event.settlement = { type: 'auto-feed-score' };
    event.liveScore = {
      home: alphaHome ? 110 : 90,
      away: alphaHome ? 90 : 110,
      statusDetail: 'FINAL',
    };
    return event;
  });
}

test('score-margin specialist is wired into the live prediction pipeline using final scores only', () => {
  const history = scoredBasketballHistory();
  const target = {
    ...settled('target-basket', 'Alpha', 'Beta', 'home', '2026-01-01T12:00:00.000Z', 'basketball'),
    status: 'open',
    winningOutcomeId: undefined,
    settledAt: undefined,
    settlement: undefined,
    liveScore: undefined,
  };
  const prediction = predictForSport(target, [...history, target]);
  assert.equal(prediction.specialistModel.ready, true);
  assert.equal(prediction.specialistModel.algorithm, 'verified-score-margin-normal-v1');
  assert.equal(prediction.modelProfile.activeAlgorithm, 'verified-score-margin-normal-v1');
  assert.ok(prediction.probabilities[0] > prediction.probabilities[1]);
  assert.equal(prediction.publishable, false);
});

test('score-margin specialist receives only pre-event settled scores in walk-forward evaluation', () => {
  const result = walkForwardBacktest(scoredBasketballHistory(), 'basketball');
  assert.ok(result.specialist.count > 0);
  assert.equal(result.specialist.model, 'verified-score-margin-normal-v1');
  assert.ok(Number.isFinite(result.specialist.metrics.brier));
  assert.ok(Number.isFinite(result.specialist.metrics.logLoss));
});


test('model training excludes feeds without internal commercial-use permission', () => {
  const match = settled('source-policy', 'Alpha FC', 'Beta FC', 'home', '2026-01-01T12:00:00Z');
  for (const source of ['espn', 'sofascore', 'flashscore', 'live2sport', 'thesportsdb', 'unknown-source']) {
    match.source = source;
    assert.equal(trainingRecords([match], 'soccer').length, 0, `${source} must not enter commercial model training`);
  }
  match.source = 'therundown';
  assert.equal(trainingRecords([match], 'soccer').length, 1);
  match.source = 'real';
  assert.equal(trainingRecords([match], 'soccer').length, 1, 'legacy TheRundown alias remains supported');
  match.source = 'live2sport_dataset';
  assert.equal(trainingRecords([match], 'soccer').length, 1, 'CC BY 4.0 historical dataset is permitted for internal training');
});


test('separate internal provider archive feeds model history without publishing its events', () => {
  const history = [];
  for (let i = 0; i < 120; i++) {
    history.push(settled(`internal-${i}`, 'Alpha FC', 'Beta FC', i % 2 ? 'home' : 'away', `2025-${String(Math.floor(i / 28) + 1).padStart(2, '0')}-${String((i % 28) + 1).padStart(2, '0')}T00:00:00Z`));
  }
  const candidate = { ...openEvent('public-candidate'), startAt: '2026-06-01T12:00:00Z' };
  const predictions = predictAllOpenEvents({ events: [candidate] }, { historyEvents: [...history, candidate] });
  assert.equal(predictions.length, 1);
  assert.equal(predictions[0].sampleSize, 120);
  assert.equal(predictions[0].publishable, false);
});
