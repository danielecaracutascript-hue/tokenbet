import fs from 'node:fs';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import { createGunzip } from 'node:zlib';
import { createInterface } from 'node:readline';
import { normalizeSport } from '../../core/sport-registry.js';

export const LIVE2SPORT_DATASET_URL = 'https://huggingface.co/datasets/live2sport/global_sports_matches_2026/resolve/main/tvevents_global_sports_matches_2026.csv.gz';
export const LIVE2SPORT_DATASET_PUBLISHED_AT = '2026-12-11T00:00:00.000Z';

function datasetSport(value) {
  const name = String(value ?? '').trim().toLowerCase();
  const aliases = {
    'ice hockey': 'hockey',
    'american football': 'football',
    'rugby union': 'rugby',
    'table tennis': 'table_tennis',
    'mixed martial arts': 'combat',
    mma: 'combat',
    boxing: 'combat',
    futsal: 'soccer',
  };
  return normalizeSport(aliases[name] ?? name);
}

/** Minimal RFC-4180 line parser; quoted commas and escaped quotes are supported. */
export function parseCsvLine(line) {
  const values = [];
  let value = '';
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const char = line[i];
    if (char === '"') {
      if (quoted && line[i + 1] === '"') { value += '"'; i += 1; }
      else quoted = !quoted;
    } else if (char === ',' && !quoted) {
      values.push(value); value = '';
    } else {
      value += char;
    }
  }
  values.push(value);
  return values;
}

function integer(value) {
  if (value == null || String(value).trim() === '') return null;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
}

function parseFinalScore(value) {
  const match = String(value ?? '').match(/^\s*(\d+)\s*:\s*(\d+)/);
  return match ? { home: Number(match[1]), away: Number(match[2]) } : null;
}

/**
 * Converts one row to a compact internal-only event. Odds, implied
 * probabilities, forecasts and TV channels are intentionally never copied.
 */
export function normalizeLive2SportDatasetRow(row, { publishedAt = LIVE2SPORT_DATASET_PUBLISHED_AT } = {}) {
  const sport = datasetSport(row?.sport);
  const matchId = String(row?.match_id ?? '').trim();
  const home = String(row?.home_team ?? '').trim();
  const away = String(row?.away_team ?? '').trim();
  const kickoff = row?.kickoff_utc && Number.isFinite(Date.parse(row.kickoff_utc))
    ? new Date(row.kickoff_utc).toISOString()
    : null;
  if (!matchId || !sport || !home || !away || home.toLowerCase() === away.toLowerCase() || !kickoff) {
    return { valid: false, reason: 'unsupported_sport_or_invalid_match_identity' };
  }

  const releaseTime = Date.parse(publishedAt);
  const kickoffTime = Date.parse(kickoff);
  if (!Number.isFinite(releaseTime) || kickoffTime >= releaseTime) {
    return { valid: false, reason: 'match_not_known_in_published_dataset_snapshot' };
  }

  let homeScore = integer(row.home_score);
  let awayScore = integer(row.away_score);
  if (homeScore == null || awayScore == null) {
    const parsed = parseFinalScore(row.final_score);
    if (parsed) { homeScore = parsed.home; awayScore = parsed.away; }
  }
  const outcome = String(row.outcome ?? '').trim().toUpperCase();
  const scoreOutcome = homeScore != null && awayScore != null
    ? homeScore > awayScore ? 'H' : homeScore < awayScore ? 'A' : 'D'
    : null;
  if (['H', 'D', 'A'].includes(outcome) && scoreOutcome && outcome !== scoreOutcome) {
    return { valid: false, reason: 'outcome_score_conflict' };
  }
  const resolvedOutcome = ['H', 'D', 'A'].includes(outcome) ? outcome : scoreOutcome;
  if (!resolvedOutcome) return { valid: false, reason: 'missing_final_outcome' };

  const winningOutcomeId = resolvedOutcome === 'H' ? 'home' : resolvedOutcome === 'A' ? 'away' : 'draw';
  const outcomes = resolvedOutcome === 'D'
    ? [{ id: 'home', label: `1 - ${home}` }, { id: 'draw', label: 'X - Draw' }, { id: 'away', label: `2 - ${away}` }]
    : [{ id: 'home', label: `1 - ${home}` }, { id: 'away', label: `2 - ${away}` }];

  return {
    valid: true,
    event: {
      id: `l2s26_${matchId}`,
      externalId: matchId,
      source: 'live2sport_dataset',
      sport,
      league: String(row.league ?? '').trim(),
      leagueKey: String(row.league ?? '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-'),
      status: 'settled',
      startAt: kickoff,
      settledAt: new Date(releaseTime).toISOString(),
      settlementTimestampSource: 'dataset-publication-time',
      winningOutcomeId,
      outcomes,
      meta: { home, away, country: String(row.country ?? '').trim() },
      liveScore: homeScore != null && awayScore != null
        ? { home: homeScore, away: awayScore, statusDetail: 'Final' }
        : null,
      dataProvenance: {
        kind: 'licensed-historical-final-score',
        source: 'live2sport_dataset',
        license: 'CC BY 4.0',
        publishedAt: new Date(releaseTime).toISOString(),
      },
      isLive: false,
    },
  };
}

export async function collectLive2SportDataset({
  outputPath,
  fetchImpl = globalThis.fetch,
  url = LIVE2SPORT_DATASET_URL,
  publishedAt = LIVE2SPORT_DATASET_PUBLISHED_AT,
} = {}) {
  if (!outputPath) throw new Error('outputPath is required');
  if (typeof fetchImpl !== 'function') throw new Error('A fetch implementation is required');
  const response = await fetchImpl(url, { headers: { accept: 'application/gzip' } });
  if (!response?.ok || !response.body) throw new Error(`Live2Sport dataset download failed: HTTP ${response?.status ?? 'unknown'}`);

  const reader = createInterface({
    input: Readable.fromWeb(response.body).pipe(createGunzip()),
    crlfDelay: Infinity,
  });
  const writer = fs.createWriteStream(outputPath, { encoding: 'utf8' });
  let headers = null;
  let received = 0;
  let accepted = 0;
  const rejected = {};
  try {
    for await (const line of reader) {
      if (!headers) {
        headers = parseCsvLine(line.replace(/^\uFEFF/, ''));
        continue;
      }
      if (!line.trim()) continue;
      received += 1;
      const columns = parseCsvLine(line);
      const row = Object.fromEntries(headers.map((header, index) => [header, columns[index] ?? '']));
      const normalized = normalizeLive2SportDatasetRow(row, { publishedAt });
      if (!normalized.valid) {
        rejected[normalized.reason] = (rejected[normalized.reason] ?? 0) + 1;
        continue;
      }
      if (!writer.write(`${JSON.stringify(normalized.event)}\n`)) await once(writer, 'drain');
      accepted += 1;
    }
    writer.end();
    await once(writer, 'finish');
  } catch (error) {
    writer.destroy();
    throw error;
  }

  return {
    source: 'live2sport_dataset',
    license: 'CC BY 4.0',
    attribution: 'TVEvents.org / Live2Sport LLC — https://tvevents.org/sports-api.php',
    publishedAt,
    historicalTrainingOnly: true,
    oddsImported: false,
    tvChannelsImported: false,
    outputPath,
    totals: { rowsReceived: received, rowsAccepted: accepted, rowsRejected: received - accepted },
    rejectedReasons: rejected,
  };
}
