import test from 'node:test';
import assert from 'node:assert/strict';
import { buildUniversalPricing, calculateDecimalOdds, PRICING_MARKET_CATALOG } from '../../engine/v3/pricing/universal-pricing.js';
import { normalizeTheRundownEvent } from '../../engine/v3/data-intelligence/collectors/therundown-public.js';

test('catalog includes all 15 registered sports', () => {
  assert.equal(Object.keys(PRICING_MARKET_CATALOG).length, 15);
});

test('decimal odds apply the configured margin without changing probabilities', () => {
  const probabilities = [0.6, 0.4];
  const odds = calculateDecimalOdds(probabilities, 0.05);
  assert.deepEqual(odds, [1.587, 2.381]);
  assert.deepEqual(probabilities, [0.6, 0.4]);
});

test('rejects invalid probability vectors and margins', () => {
  assert.equal(calculateDecimalOdds([0.6, 0.5], 0.05), null);
  assert.equal(calculateDecimalOdds([0.6, 0.4], -0.1), null);
});

test('keeps every event and reports unsupported markets instead of inventing prices', () => {
  const events = [
    { id: 'basket-1', sport: 'basketball', status: 'open', outcomes: [{ id: 'home' }, { id: 'away' }] },
    { id: 'soccer-1', sport: 'soccer', status: 'open', outcomes: [{ id: 'home' }, { id: 'draw' }, { id: 'away' }] },
  ];
  const predictions = [
    { eventId: 'basket-1', marketId: 'match_winner_2way', probabilities: [0.55, 0.45] },
    { eventId: 'soccer-1', marketId: 'match_winner_1x2', probabilities: [0.5, 0.25, 0.25] },
  ];
  const result = buildUniversalPricing({ events, predictions, now: Date.parse('2026-12-28T12:00:00Z') });
  assert.equal(result.eventCount, 2);
  assert.equal(result.rows.find((row) => row.eventId === 'basket-1' && row.marketId === 'match_winner_2way').status, 'indicative');
  assert.equal(result.rows.find((row) => row.eventId === 'soccer-1' && row.marketId === 'match_winner_1x2').status, 'indicative');
  assert.ok(result.rows.some((row) => row.reason === 'Modello specifico del mercato non ancora disponibile'));
  assert.equal(result.publishable, false);
});

test('does not quote live events when the live state is stale or incomplete', () => {
  const events = [{
    id: 'live-1', sport: 'basketball', status: 'live', updatedAt: '2026-12-28T11:00:00Z',
    liveScore: { home: 40, away: 38, period: 'Q2', updatedAt: '2026-12-28T11:00:00Z' },
    outcomes: [{ id: 'home' }, { id: 'away' }],
  }];
  const predictions = [{ eventId: 'live-1', marketId: 'match_winner_2way', probabilities: [0.6, 0.4] }];
  const result = buildUniversalPricing({ events, predictions, now: Date.parse('2026-12-28T12:00:00Z') });
  assert.equal(result.rows[0].status, 'unavailable');
  assert.match(result.rows[0].reason, /Dati live/);
});

test('does not expose a 3-way hockey market as the 2-way moneyline', () => {
  const events = [{ id: 'hockey-1', sport: 'hockey', status: 'open',
    outcomes: [{ id: 'home' }, { id: 'draw' }, { id: 'away' }] }];
  const predictions = [{ eventId: 'hockey-1', marketId: 'match_winner_2way', probabilities: [0.6, 0.4] }];
  const result = buildUniversalPricing({ events, predictions });
  assert.equal(result.rows.find((row) => row.marketId === 'match_winner_2way').status, 'unavailable');
  assert.match(result.rows.find((row) => row.marketId === 'match_winner_2way').reason, /non compatibili/);
});

test('TheRundown normalizer emits two-way outcomes for basketball and football', () => {
  const raw = {
    event_id: 123,
    event_date: '2027-01-02T20:00:00Z',
    teams_normalized: [
      { name: 'Home', mascot: 'Team', is_home: true },
      { name: 'Away', mascot: 'Team', is_away: true },
    ],
  };
  const basketball = normalizeTheRundownEvent(raw, { sportName: 'NBA' });
  const football = normalizeTheRundownEvent({ ...raw, event_id: 124 }, { sportName: 'NFL' });
  assert.equal(basketball.event.marketId, 'match_winner_2way');
  assert.deepEqual(basketball.event.outcomes.map((item) => item.id), ['home', 'away']);
  assert.equal(football.event.marketId, 'match_winner_2way');
  assert.deepEqual(football.event.outcomes.map((item) => item.id), ['home', 'away']);
});

test('TheRundown normalizer preserves 1X2 only for sports with regulation draws', () => {
  const raw = {
    event_id: 125,
    event_date: '2027-01-02T20:00:00Z',
    teams_normalized: [
      { name: 'Home', mascot: 'FC', is_home: true },
      { name: 'Away', mascot: 'FC', is_away: true },
    ],
  };
  const soccer = normalizeTheRundownEvent(raw, { sportName: 'Soccer' });
  const hockey = normalizeTheRundownEvent({ ...raw, event_id: 126 }, { sportName: 'NHL' });
  assert.equal(soccer.event.marketId, 'match_winner_1x2');
  assert.deepEqual(soccer.event.outcomes.map((item) => item.id), ['home', 'draw', 'away']);
  assert.equal(hockey.event.marketId, 'match_winner_2way');
  assert.deepEqual(hockey.event.outcomes.map((item) => item.id), ['home', 'away']);
});
