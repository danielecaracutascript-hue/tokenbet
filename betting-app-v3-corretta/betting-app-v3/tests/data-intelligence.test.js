import test from 'node:test';
import assert from 'node:assert/strict';
import { DATA_SOURCES, normalizeSource, normalizeObservation, canMatchObservations, reconcileEventCorpus } from '../engine/v3/data-intelligence/index.js';

const TEST_SOURCE_REGISTRY = Object.fromEntries(['espn', 'sofascore', 'flashscore'].map((source) => [source, { enabled: true, trust: 1, independenceGroup: source, permissions: { internalModeling: true, liveConsensus: true, historicalCrossCheck: true } }]));

function reconcileForTest(events) { return reconcileEventCorpus(events, { sourceRegistry: TEST_SOURCE_REGISTRY }); }

function event({ id, source, home = 'AC Milan', away = 'Inter', startAt = '2026-12-20T19:45:00Z', status = 'settled', score = { home: 2, away: 1 }, winner = 'home-win', league = 'Serie A' }) {
  return {
    id, externalId: `${source}-${id}`, source, sport: 'soccer', league, leagueKey: 'serie-a',
    status, startAt, settledAt: status === 'settled' ? '2026-12-20T22:00:00Z' : null,
    winningOutcomeId: status === 'settled' ? winner : null,
    outcomes: [{ id: 'home-win' }, { id: 'away-win' }, { id: 'draw' }],
    meta: { home, away }, liveScore: score ? { ...score, statusDetail: 'FT' } : null,
  };
}

test('provider aliases normalize to canonical source IDs', () => {
  assert.equal(normalizeSource('TheRundown'), 'therundown');
  assert.equal(normalizeSource('real'), 'therundown');
  assert.equal(normalizeSource('live2sport'), 'live2sport');
  assert.equal(normalizeSource('unknown-feed'), null);
});

test('observation normalization strips all bookmaker prices and validates required facts', () => {
  const input = event({ id: 'a', source: 'espn' });
  input.outcomes[0].odds = 1.01;
  const result = normalizeObservation(input);
  assert.equal(result.valid, true);
  assert.equal('odds' in result.observation, false);
  assert.equal(result.observation.result.score.home, 2);
  assert.equal(normalizeObservation({ ...input, startAt: 'bad-date' }).valid, false);
});

test('matching tolerates provider kickoff differences but rejects unrelated participants', () => {
  const a = normalizeObservation(event({ id: 'a', source: 'espn' })).observation;
  const b = normalizeObservation(event({ id: 'b', source: 'sofascore', startAt: '2026-12-20T20:30:00Z' })).observation;
  const c = normalizeObservation(event({ id: 'c', source: 'flashscore', home: 'Juventus', away: 'Roma' })).observation;
  assert.equal(canMatchObservations(a, b), true);
  assert.equal(canMatchObservations(a, c), false);
});

test('two independent agreeing sources verify final score and result', () => {
  const report = reconcileForTest([
    event({ id: '1', source: 'espn' }),
    event({ id: '2', source: 'sofascore', startAt: '2026-12-20T20:05:00Z' }),
  ]);
  assert.equal(report.totals.reconciledMatches, 1);
  assert.equal(report.totals.multiSourceMatches, 1);
  assert.equal(report.totals.verifiedFinalResults, 1);
  assert.deepEqual(report.matches[0].verifiedScore, { home: 2, away: 1 });
});

test('disagreeing final scores are quarantined instead of silently selected', () => {
  const report = reconcileForTest([
    event({ id: '1', source: 'espn', score: { home: 2, away: 1 } }),
    event({ id: '2', source: 'sofascore', score: { home: 1, away: 1 } }),
  ]);
  assert.equal(report.totals.quarantinedConflicts, 1);
  assert.equal(report.matches[0].verifiedScore, null);
  assert.equal(report.matches[0].status, 'quarantined_conflict');
});

test('a single provider cannot independently verify a final result', () => {
  const report = reconcileForTest([event({ id: '1', source: 'espn' })]);
  assert.equal(report.totals.verifiedFinalResults, 0);
  assert.equal(report.matches[0].status, 'single_source');
});

test('reconciliation is deterministic and does not mutate source events', () => {
  const events = [event({ id: '1', source: 'espn' }), event({ id: '2', source: 'flashscore' })];
  const before = JSON.stringify(events);
  const first = reconcileEventCorpus(events);
  const second = reconcileEventCorpus(events);
  assert.equal(JSON.stringify(events), before);
  assert.deepEqual(first.matches.map((x) => x.matchKey), second.matches.map((x) => x.matchKey));
});

test('settlement before kickoff is not accepted as a verified result', () => {
  const bad = event({ id: '1', source: 'espn' });
  bad.settledAt = '2026-12-20T18:00:00Z';
  const report = reconcileForTest([bad]);
  assert.equal(report.totals.verifiedFinalResults, 0);
});

test('reversed provider home-away orientation is normalized before score consensus', () => {
  const report = reconcileForTest([
    event({ id: '1', source: 'espn', home: 'AC Milan', away: 'Inter', score: { home: 2, away: 1 }, winner: 'home-win' }),
    event({ id: '2', source: 'sofascore', home: 'Inter', away: 'AC Milan', score: { home: 1, away: 2 }, winner: 'away-win', startAt: '2026-12-20T20:05:00Z' }),
  ]);
  assert.equal(report.totals.reconciledMatches, 1);
  assert.equal(report.totals.quarantinedConflicts, 0);
  assert.equal(report.totals.verifiedFinalResults, 1);
  assert.deepEqual(report.matches[0].verifiedScore, { home: 2, away: 1 });
});


test('production policy only allows TheRundown internal modeling, not display or bet settlement', () => {
  assert.equal(DATA_SOURCES.therundown.permissions.internalModeling, true);
  assert.equal(DATA_SOURCES.therundown.permissions.publicDisplay, false);
  assert.equal(DATA_SOURCES.therundown.permissions.betSettlement, false);
  assert.equal(DATA_SOURCES.sofascore.permissions.liveConsensus, false);
  assert.equal(DATA_SOURCES.football_data_org.permissions.liveConsensus, false);
});

test('unapproved free/reference sources are excluded from live consensus', () => {
  const report = reconcileEventCorpus([
    event({ id: '1', source: 'espn' }),
    event({ id: '2', source: 'sofascore', startAt: '2026-12-20T20:05:00Z' }),
  ]);
  assert.equal(report.totals.validObservations, 2);
  assert.equal(report.totals.eligibleObservations, 0);
  assert.equal(report.totals.excludedBySourcePolicy, 2);
  assert.equal(report.totals.reconciledMatches, 0);
  assert.equal(report.totals.verifiedFinalResults, 0);
});

test('TheRundown facts can enter internal live consensus but are never bet settlement authority', () => {
  const report = reconcileEventCorpus([event({ id: '1', source: 'therundown' })]);
  assert.equal(report.totals.eligibleObservations, 1);
  assert.equal(report.totals.singleSourceMatches, 1);
  assert.equal(report.totals.verifiedFinalResults, 0);
});


test('date-only historical fixtures match exact same-day provider timestamps', () => {
  const dated = event({ id: 'historical', source: 'espn', startAt: '2026-12-20T00:00:00Z' });
  dated.startAtPrecision = 'date';
  const timed = event({ id: 'live', source: 'sofascore', startAt: '2026-12-20T20:00:00Z' });
  const a = normalizeObservation(dated).observation;
  const b = normalizeObservation(timed).observation;
  assert.equal(canMatchObservations(a, b), true);
  assert.equal(canMatchObservations(a, { ...b, startAt: '2026-12-21T00:30:00Z' }), false);
});

test('historical verification requires two independent source groups', () => {
  const sourceRegistry = {
    openfootball: { enabled: true, trust: 1, independenceGroup: 'openfootball', permissions: { internalModeling: true, historicalCrossCheck: true } },
    therundown: { enabled: true, trust: 1, independenceGroup: 'therundown', permissions: { internalModeling: true, historicalCrossCheck: true } },
    footballcsv: { enabled: true, trust: 1, independenceGroup: 'openfootball', permissions: { internalModeling: true, historicalCrossCheck: true } },
  };
  const make = (source, id) => ({
    ...event({ id, source }),
    startAtPrecision: 'date',
  });
  const report = reconcileEventCorpus([
    make('openfootball', '1'),
    make('therundown', '2'),
  ], { sourceRegistry, mode: 'historical' });
  assert.equal(report.totals.reconciledMatches, 1);
  assert.equal(report.totals.verifiedFinalResults, 1);
  const sameGroup = reconcileEventCorpus([
    make('openfootball', '3'),
    make('footballcsv', '4'),
  ], { sourceRegistry, mode: 'historical' });
  assert.equal(sameGroup.totals.verifiedFinalResults, 0);
  assert.equal(sameGroup.matches[0].independentSourceCount, 1);
});
