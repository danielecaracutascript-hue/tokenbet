import test from 'node:test';
import assert from 'node:assert/strict';
import { collectTheRundownSchedules, normalizeTheRundownEvent } from '../engine/v3/data-intelligence/collectors/therundown-public.js';
import { trainingRecords } from '../engine/v3/statistics/elo.js';

const fixture = {
  event_id: 'event-123',
  sport_id: 4,
  event_date: '2026-12-27T01:00:00Z',
  score: { event_status: 'STATUS_FINAL', event_status_detail: 'Final', score_home: 118, score_away: 109 },
  teams_normalized: [
    { name: 'Portland', mascot: 'Trail Blazers', is_home: true, is_away: false },
    { name: 'Utah', mascot: 'Jazz', is_home: false, is_away: true },
  ],
  schedule: { event_headline: 'NBA' },
};

test('TheRundown final event normalizes canonical teams and result without odds', () => {
  const result = normalizeTheRundownEvent(fixture, { sportName: 'NBA', asOf: '2026-12-27T05:00:00Z' });
  assert.equal(result.valid, true);
  assert.equal(result.event.sport, 'basketball');
  assert.equal(result.event.meta.home, 'Portland Trail Blazers');
  assert.equal(result.event.meta.away, 'Utah Jazz');
  assert.equal(result.event.status, 'settled');
  assert.equal(result.event.winningOutcomeId, 'home');
  assert.deepEqual(result.event.liveScore, { home: 118, away: 109, statusDetail: 'Final' });
  assert.equal('odds' in result.event, false);
  assert.equal('markets' in result.event, false);
  assert.equal(trainingRecords([result.event], 'basketball').length, 1, 'normalized winner labels must be usable by internal model training');
});

test('TheRundown rejects events without explicit home/away identity', () => {
  const result = normalizeTheRundownEvent({ ...fixture, teams_normalized: [{ name: 'Portland' }] }, { sportName: 'NBA' });
  assert.equal(result.valid, false);
});

test('collector fetches only the public odds-free schedule and returns normalized records', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    if (url.endsWith('/sports')) return { ok: true, json: async () => ({ sports: [{ sport_id: 4, sport_name: 'NBA' }] }) };
    return { ok: true, json: async () => ({ meta: { as_of: '2026-12-27T05:00:00Z' }, upcoming: [], finals: [fixture] }) };
  };
  const report = await collectTheRundownSchedules({ apiKey: 'test-key', fetchImpl, minIntervalMs: 0, sportIds: [4] });
  assert.equal(report.oddsIncluded, false);
  assert.equal(report.totals.eventsAccepted, 1);
  assert.equal(report.events[0].source, 'therundown');
  assert.equal(calls.length, 2);
  assert.equal(calls[1].options.headers.key, 'test-key');
  assert.match(calls[1].url, /public\/schedule\/4$/);
});

test('collector requires an API key and does not silently run unauthenticated', async () => {
  await assert.rejects(() => collectTheRundownSchedules({ fetchImpl: async () => ({ ok: true, json: async () => ({}) }) }), /THERUNDOWN_API_KEY/);
});


test('TheRundown parser recovers the home team from event_name when only one team is normalized', () => {
  const partial = {
    ...fixture,
    teams_normalized: [{ name: 'Utah', mascot: 'Jazz', is_home: false, is_away: true }],
    schedule: { event_name: 'Utah at Portland - 2026-12-27T01:00:00Z' },
  };
  const result = normalizeTheRundownEvent(partial, { sportName: 'NBA', asOf: '2026-12-27T05:00:00Z', isFinalList: true });
  assert.equal(result.valid, true);
  assert.equal(result.event.meta.home, 'Portland');
  assert.equal(result.event.meta.away, 'Utah Jazz');
  assert.equal(result.event.status, 'settled');
});
