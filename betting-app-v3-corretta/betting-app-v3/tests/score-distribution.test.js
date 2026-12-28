import test from 'node:test';
import assert from 'node:assert/strict';
import { predictScoreMargin } from '../engine/v3/models/score-distribution.js';

function rows(count = 120) {
  return Array.from({ length: count }, (_, i) => {
    const home = i % 2 ? 'Alpha' : 'Beta';
    const away = i % 2 ? 'Beta' : 'Alpha';
    const margin = i % 4 < 2 ? 8 : -4;
    return {
      home,
      away,
      score: home === 'Alpha'
        ? { home: Math.max(0, 100 + margin), away: 100 }
        : { home: 100 + margin, away: 100 },
    };
  });
}

test('score-margin model returns normalized two-way probabilities from verified scores', () => {
  const result = predictScoreMargin({ sport: 'basketball', records: rows(), home: 'Alpha', away: 'Beta' });
  assert.equal(result.ready, true);
  assert.equal(result.algorithm, 'verified-score-margin-normal-v1');
  assert.equal(result.probabilities.length, 2);
  assert.ok(Math.abs(result.probabilities.reduce((a, b) => a + b, 0) - 1) < 1e-12);
  assert.ok(result.probabilities.every((p) => p > 0 && p < 1));
  assert.ok(result.scoreSamples.home >= 8 && result.scoreSamples.away >= 8);
});

test('score-margin model refuses insufficient samples and unsupported sports', () => {
  assert.equal(predictScoreMargin({ sport: 'hockey', records: rows(20), home: 'Alpha', away: 'Beta' }).ready, false);
  assert.equal(predictScoreMargin({ sport: 'tennis', records: rows(), home: 'Alpha', away: 'Beta' }).ready, false);
});

test('score-margin model does not mutate historical records', () => {
  const history = rows();
  const before = JSON.stringify(history);
  predictScoreMargin({ sport: 'basketball', records: history, home: 'Alpha', away: 'Beta' });
  assert.equal(JSON.stringify(history), before);
});
