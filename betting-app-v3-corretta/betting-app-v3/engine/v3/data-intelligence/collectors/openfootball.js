const BASE_URL = 'https://raw.githubusercontent.com/openfootball/football.json/master';

export const OPENFOOTBALL_LEAGUES = Object.freeze({
  'en.1': 'Premier League',
  'en.2': 'Championship',
  'it.1': 'Serie A',
  'it.2': 'Serie B',
  'de.1': 'Bundesliga',
  'de.2': '2. Bundesliga',
  'es.1': 'La Liga',
  'es.2': 'Segunda Division',
  'fr.1': 'Ligue 1',
  'fr.2': 'Ligue 2',
  'nl.1': 'Eredivisie',
  'pt.1': 'Primeira Liga',
});

export const DEFAULT_OPENFOOTBALL_SEASONS = Object.freeze([
  '2020-21', '2021-22', '2022-23', '2023-24', '2024-25', '2025-26', '2026-27',
]);

function validDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const timestamp = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === value;
}

export function normalizeOpenFootballMatch(match, { season, leagueCode, leagueName } = {}) {
  const home = String(match?.team1 ?? '').trim();
  const away = String(match?.team2 ?? '').trim();
  const date = match?.date;
  if (!home || !away || home.toLowerCase() === away.toLowerCase() || !validDate(date)) {
    return { valid: false, reason: 'invalid_participants_or_date' };
  }

  const fullTime = match?.score?.ft;
  const hasFinalScore = Array.isArray(fullTime) && fullTime.length === 2 &&
    fullTime.every((value) => value != null && String(value).trim() !== '' && Number.isInteger(Number(value)) && Number(value) >= 0);
  const homeScore = hasFinalScore ? Number(fullTime[0]) : null;
  const awayScore = hasFinalScore ? Number(fullTime[1]) : null;
  const winningOutcomeId = !hasFinalScore ? null
    : homeScore > awayScore ? 'home'
      : awayScore > homeScore ? 'away' : 'draw';
  const startAt = `${date}T00:00:00.000Z`;
  // Source contains dates but no kickoff/settlement time. End-of-day is a
  // conservative availability bound: same-day matches cannot train each other.
  const settledAt = hasFinalScore ? `${date}T23:59:59.999Z` : null;
  const externalId = [season, leagueCode, date, home, away].join('|');

  return {
    valid: true,
    event: {
      id: `of_${externalId.toLowerCase().replace(/[^a-z0-9]+/g, '_')}`,
      externalId,
      source: 'openfootball',
      sport: 'soccer',
      league: leagueName,
      leagueKey: leagueName.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
      status: hasFinalScore ? 'settled' : 'scheduled',
      startAt,
      startAtPrecision: 'date',
      settledAt,
      settlementTimestampSource: settledAt ? 'date-only-end-of-day' : null,
      settlementTimestampPrecision: settledAt ? 'date' : null,
      winningOutcomeId,
      outcomes: [
        { id: 'home', label: `1 - ${home}` },
        { id: 'draw', label: 'X - Draw' },
        { id: 'away', label: `2 - ${away}` },
      ],
      meta: { home, away, sourceLeagueCode: leagueCode, season },
      liveScore: hasFinalScore ? { home: homeScore, away: awayScore, statusDetail: 'FT' } : null,
      isLive: false,
    },
  };
}

async function requestJson(fetchImpl, url) {
  const response = await fetchImpl(url, { headers: { accept: 'application/json' } });
  if (!response?.ok) {
    const error = new Error(`OpenFootball request failed: HTTP ${response?.status ?? 'unknown'}`);
    error.status = response?.status;
    throw error;
  }
  return response.json();
}

/** Download CC0 historical fixtures/results; never imports bookmaker odds. */
export async function collectOpenFootballHistory({
  seasons = DEFAULT_OPENFOOTBALL_SEASONS,
  leagues = Object.keys(OPENFOOTBALL_LEAGUES),
  fetchImpl = globalThis.fetch,
  minIntervalMs = 150,
  waitImpl = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  if (typeof fetchImpl !== 'function') throw new Error('A fetch implementation is required');
  const events = [];
  const rejected = [];
  const sources = [];
  const missing = [];

  let requestIndex = 0;
  for (const season of seasons) {
    if (!/^\d{4}-\d{2}$/.test(season)) throw new TypeError(`Invalid season: ${season}`);
    for (const leagueCode of leagues) {
      const leagueName = OPENFOOTBALL_LEAGUES[leagueCode];
      if (!leagueName) {
        rejected.push({ season, leagueCode, reason: 'unsupported_league_code' });
        continue;
      }
      if (requestIndex > 0 && minIntervalMs > 0) await waitImpl(minIntervalMs);
      requestIndex += 1;
      const url = `${BASE_URL}/${season}/${leagueCode}.json`;
      try {
        const payload = await requestJson(fetchImpl, url);
        const rows = Array.isArray(payload?.matches) ? payload.matches : [];
        let accepted = 0;
        for (const row of rows) {
          const normalized = normalizeOpenFootballMatch(row, { season, leagueCode, leagueName: leagueName });
          if (normalized.valid) {
            events.push(normalized.event);
            accepted += 1;
          } else {
            rejected.push({ season, leagueCode, date: row?.date ?? null, reason: normalized.reason });
          }
        }
        sources.push({ source: 'openfootball', season, leagueCode, leagueName, received: rows.length, accepted });
      } catch (error) {
        if (error.status === 404) missing.push({ season, leagueCode });
        else rejected.push({ season, leagueCode, reason: error.message });
      }
    }
  }

  return {
    source: 'openfootball',
    generatedAt: new Date().toISOString(),
    license: 'CC0-1.0',
    historicalTrainingOnly: true,
    oddsIncluded: false,
    datePrecision: 'date-only; settledAt conservatively set to end of match date',
    events,
    rejected,
    missing,
    sources,
    totals: {
      requests: requestIndex,
      leaguesFound: sources.length,
      eventsReceived: sources.reduce((sum, item) => sum + item.received, 0),
      eventsAccepted: events.length,
      eventsRejected: rejected.length,
      missingLeagueSeasons: missing.length,
    },
  };
}
