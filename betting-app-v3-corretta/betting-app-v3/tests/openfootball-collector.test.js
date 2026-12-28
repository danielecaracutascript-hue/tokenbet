import test from 'node:test';
import assert from 'node:assert/strict';
import { collectOpenFootballHistory, normalizeOpenFootballMatch } from '../engine/v3/data-intelligence/collectors/openfootball.js';
import { trainingRecords } from '../engine/v3/statistics/elo.js';
import { predictForSport } from '../engine/v3/models/index.js';

const finalMatch = {
  date: '2025-05-25',
  team1: 'Napoli',
  team2: 'Cagliari',
  score: { ft: [2, 0], ht: [1, 0] },
};

test('OpenFootball CC0 result normalizes with conservative date-only knowledge time', () => {
  const result = normalizeOpenFootballMatch(finalMatch, { season: '2024-25', leagueCode: 'it.1', leagueName: 'Serie A' });
  assert.equal(result.valid, true);
  assert.equal(result.event.source, 'openfootball');
  assert.equal(result.event.sport, 'soccer');
  assert.equal(result.event.status, 'settled');
  assert.equal(result.event.winningOutcomeId, 'home');
  assert.equal(result.event.startAt, '2025-05-25T00:00:00.000Z');
  assert.equal(result.event.settledAt, '2025-05-25T23:59:59.999Z');
  assert.equal(result.event.settlementTimestampPrecision, 'date');
  assert.equal('odds' in result.event, false);
  assert.equal(trainingRecords([result.event], 'soccer').length, 1);
});

test('date-only historical results cannot leak into same-day predictions', () => {
  const result = normalizeOpenFootballMatch(finalMatch, { season: '2024-25', leagueCode: 'it.1', leagueName: 'Serie A' }).event;
  const sameDayCandidate = {
    id: 'same-day-fixture', sport: 'soccer', status: 'open', startAt: '2025-05-25T18:00:00Z',
    meta: { home: 'Lazio', away: 'Juventus' },
    outcomes: [{ id: 'h', label: '1 - Lazio' }, { id: 'x', label: 'X - Draw' }, { id: 'a', label: '2 - Juventus' }],
  };
  const prediction = predictForSport(sameDayCandidate, [result, sameDayCandidate]);
  assert.equal(prediction.sampleSize, 0, 'same-day date-only result must not be used before its conservative end-of-day availability bound');
});

test('collector downloads JSON seasons without odds and records missing league-season files', async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url.endsWith('/it.1.json')) return { ok: true, json: async () => ({ name: 'Serie A 2024/25', matches: [finalMatch] }) };
    return { ok: false, status: 404 };
  };
  const report = await collectOpenFootballHistory({
    seasons: ['2024-25'],
    leagues: ['it.1', 'it.2'],
    fetchImpl,
    minIntervalMs: 0,
  });
  assert.equal(report.license, 'CC0-1.0');
  assert.equal(report.oddsIncluded, false);
  assert.equal(report.totals.eventsAccepted, 1);
  assert.equal(report.missing.length, 1);
  assert.equal(calls.length, 2);
});

test('collector rejects invalid season input', async () => {
  await assert.rejects(() => collectOpenFootballHistory({ seasons: ['bad'], fetchImpl: async () => ({ ok: true, json: async () => ({}) }) }), /Invalid season/);
});


test('OpenFootball rejects impossible calendar dates and null score cells', () => {
  assert.equal(normalizeOpenFootballMatch({ ...finalMatch, date: '2025-02-31' }, { season: '2024-25', leagueCode: 'it.1', leagueName: 'Serie A' }).valid, false);
  assert.equal(normalizeOpenFootballMatch({ ...finalMatch, score: { ft: [null, 1] } }, { season: '2024-25', leagueCode: 'it.1', leagueName: 'Serie A' }).event.status, 'scheduled');
});
