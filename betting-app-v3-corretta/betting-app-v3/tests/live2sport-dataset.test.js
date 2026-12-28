import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeLive2SportDatasetRow, parseCsvLine, LIVE2SPORT_DATASET_PUBLISHED_AT } from '../engine/v3/data-intelligence/collectors/live2sport-dataset.js';
import { trainingRecords, resultFromEvent } from '../engine/v3/statistics/elo.js';
import { getSourceConfig } from '../engine/v3/data-intelligence/source-registry.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { gzipSync } from 'node:zlib';
import { collectLive2SportDataset } from '../engine/v3/data-intelligence/collectors/live2sport-dataset.js';

const row = {
  match_id: '3598111',
  kickoff_utc: '2026-01-01T05:00:00Z',
  sport: 'basketball',
  league: 'KBL',
  country: 'South Korea',
  home_team: 'Goyang Sono Skygunners',
  away_team: 'Daegu KOGAS',
  final_score: '70:69',
  home_score: '70',
  away_score: '69',
  outcome: 'H',
  odds_home: '1.7',
  odds_draw: '',
  odds_away: '2.08',
  implied_prob_home_pct: '55',
  tv_channels: 'Some Channel',
};

test('CSV parser preserves quoted commas and escaped quotes', () => {
  assert.deepEqual(parseCsvLine('1,"Team, City","The ""Reds""",2'), ['1', 'Team, City', 'The "Reds"', '2']);
});

test('Live2Sport CC BY dataset importer strips all odds and broadcast fields', () => {
  const result = normalizeLive2SportDatasetRow(row);
  assert.equal(result.valid, true);
  assert.equal(result.event.source, 'live2sport_dataset');
  assert.equal(result.event.sport, 'basketball');
  assert.equal(result.event.winningOutcomeId, 'home');
  assert.equal(result.event.liveScore.home, 70);
  assert.equal(result.event.settledAt, LIVE2SPORT_DATASET_PUBLISHED_AT);
  assert.equal(result.event.dataProvenance.license, 'CC BY 4.0');
  assert.equal('odds_home' in result.event, false);
  assert.equal('market_odds' in result.event, false);
  assert.equal('tv_channels' in result.event, false);
  assert.equal(trainingRecords([result.event], 'basketball').length, 1);
});

test('dataset rows after the publication date and unsupported sports are rejected', () => {
  assert.equal(normalizeLive2SportDatasetRow({ ...row, kickoff_utc: '2026-12-20T12:00:00Z' }).valid, false);
  assert.equal(normalizeLive2SportDatasetRow({ ...row, sport: 'badminton' }).valid, false);
});

test('licensed historical dataset scores can feed score models without being bet settlements', () => {
  const result = normalizeLive2SportDatasetRow(row).event;
  assert.equal(getSourceConfig(result.source).permissions.internalModeling, true);
  assert.equal(result.dataProvenance.source, result.source);
  assert.equal(resultFromEvent(result), 1);
  const [record] = trainingRecords([result], 'basketball');
  assert.deepEqual(record.score, { home: 70, away: 69 });
  assert.equal(result.settlement, undefined);
});


test('dataset importer rejects outcome and score contradictions', () => {
  const result = normalizeLive2SportDatasetRow({ ...row, outcome: 'A' });
  assert.equal(result.valid, false);
  assert.equal(result.reason, 'outcome_score_conflict');
});


test('streaming dataset collector writes only compact odds-free JSONL events', async () => {
  const csv = [
    'match_id,kickoff_utc,sport,league,country,home_team,away_team,final_score,home_score,away_score,outcome,odds_home,odds_draw,odds_away,tv_channels',
    '3598111,2026-01-01T05:00:00Z,basketball,KBL,South Korea,Goyang Sono Skygunners,Daegu KOGAS,70:69,70,69,H,1.7,,2.08,Some Channel',
  ].join('\\n') + '\\n';
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'l2s-import-'));
  const outputPath = path.join(directory, 'feed.jsonl');
  try {
    const body = Readable.toWeb(Readable.from([gzipSync(Buffer.from(csv))]));
    const report = await collectLive2SportDataset({
      outputPath,
      fetchImpl: async () => ({ ok: true, status: 200, body }),
    });
    const [event] = fs.readFileSync(outputPath, 'utf8').trim().split('\\n').map((line) => JSON.parse(line));
    assert.equal(report.totals.rowsAccepted, 1);
    assert.equal(event.source, 'live2sport_dataset');
    assert.equal('odds_home' in event, false);
    assert.equal('tv_channels' in event, false);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
