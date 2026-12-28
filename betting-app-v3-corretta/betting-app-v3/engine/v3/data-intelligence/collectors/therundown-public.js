import { normalizeSport } from '../../core/sport-registry.js';


const BASE_URL = 'https://therundown.io/api/v2';
const COMPETITION_LABELS = Object.freeze({
  'ncaaf': 'NCAA Football', 'nfl': 'NFL', 'mlb': 'MLB', 'nba': 'NBA',
  'ncaab': 'NCAA Basketball', 'nhl': 'NHL', 'ufc': 'UFC', 'wnba': 'WNBA',
  'mls': 'MLS', 'epl': 'Premier League', 'fra1': 'Ligue 1', 'ger1': 'Bundesliga',
  'esp1': 'La Liga', 'ita1': 'Serie A', 'ita2': 'Serie B',
  'uefa champions league': 'UEFA Champions League', 'europa league': 'Europa League',
});

function competitionLabel(raw, sportName) {
  const name = String(sportName ?? '').trim();
  return COMPETITION_LABELS[name.toLowerCase()] ?? String(raw?.schedule?.event_headline ?? name);
}

function canonicalSport(name) {
  const value = String(name ?? '').toLowerCase();
  if (/football|nfl|ncaaf/.test(value)) return 'football';
  if (/basketball|nba|wnba|ncaab/.test(value)) return 'basketball';
  if (/baseball|mlb/.test(value)) return 'baseball';
  if (/hockey|nhl/.test(value)) return 'hockey';
  if (/tennis|atp|wta/.test(value)) return 'tennis';
  if (/soccer|epl|fra1|ger1|esp1|ita1|mls|uefa|liga mx|copa del rey|coupe de france/.test(value)) return 'soccer';
  if (/mma|ufc|boxing/.test(value)) return 'combat';
  if (/cricket/.test(value)) return 'cricket';
  if (/rugby/.test(value)) return 'rugby';
  if (/volleyball/.test(value)) return 'volleyball';
  if (/handball/.test(value)) return 'handball';
  if (/darts/.test(value)) return 'darts';
  if (/snooker/.test(value)) return 'snooker';
  if (/table tennis/.test(value)) return 'table_tennis';
  if (/esports|e-sports/.test(value)) return 'esports';
  return normalizeSport(value);
}

function eventNameParticipants(value) {
  const cleaned = String(value ?? '').replace(/\s+-\s+\d{4}-\d{2}-\d{2}T.*$/i, '').trim();
  const matchup = cleaned.split(/\s+-\s+/).at(-1) ?? '';
  const at = matchup.match(/^(.+?)\s+at\s+(.+)$/i);
  if (at) return { away: at[1].trim(), home: at[2].trim() };
  const vs = matchup.match(/^(.+?)\s+(?:vs\.?|v)\s+(.+)$/i);
  if (vs) return { home: vs[1].trim(), away: vs[2].trim() };
  return { home: '', away: '' };
}

function teamLabel(team) {
  const name = String(team?.name ?? '').trim();
  const mascot = String(team?.mascot ?? '').trim();
  return [name, mascot].filter(Boolean).join(' ').trim();
}

function eventStatus(rawStatus, isFinalList) {
  const value = String(rawStatus ?? '').toUpperCase();
  if (isFinalList || /FINAL|FINISHED|COMPLETE/.test(value)) return 'settled';
  if (/CANCEL/.test(value)) return 'cancelled';
  if (/POSTPON/.test(value)) return 'closed';
  if (/IN_PROGRESS|HALFTIME|LIVE|IN_PLAY/.test(value)) return 'live';
  return 'scheduled';
}

/**
 * Convert a TheRundown public schedule record into TokenBet's factual event
 * schema. The endpoint contains no bookmaker markets or prices.
 */
export function normalizeTheRundownEvent(raw, { sportName, asOf, isFinalList = false } = {}) {
  const sport = canonicalSport(sportName);
  const teams = Array.isArray(raw?.teams_normalized) ? raw.teams_normalized : [];
  const homeTeam = teams.find((team) => team?.is_home === true);
  const awayTeam = teams.find((team) => team?.is_away === true);
  const parsedParticipants = eventNameParticipants(raw?.schedule?.event_name);
  const home = teamLabel(homeTeam) || parsedParticipants.home;
  const away = teamLabel(awayTeam) || parsedParticipants.away;
  const startAt = raw?.event_date && Number.isFinite(Date.parse(raw.event_date))
    ? new Date(raw.event_date).toISOString()
    : null;
  if (!raw?.event_id || !sport || !home || !away || !startAt || home === away) {
    return { valid: false, reason: 'missing_or_ambiguous_event_identity' };
  }

  const scoreHome = Number(raw?.score?.score_home);
  const scoreAway = Number(raw?.score?.score_away);
  const hasScore = Number.isInteger(scoreHome) && Number.isInteger(scoreAway) && scoreHome >= 0 && scoreAway >= 0;
  const status = eventStatus(raw?.score?.event_status, isFinalList);
  const settledAt = status === 'settled' && asOf && Number.isFinite(Date.parse(asOf))
    ? new Date(asOf).toISOString()
    : null;
  const threeWay = ['soccer', 'handball', 'rugby'].includes(sport);
  const marketId = threeWay ? 'match_winner_1x2' : 'match_winner_2way';
  let winningOutcomeId = null;
  if (status === 'settled' && hasScore && scoreHome !== scoreAway) {
    winningOutcomeId = scoreHome > scoreAway ? 'home' : 'away';
  } else if (status === 'settled' && hasScore && threeWay) {
    winningOutcomeId = 'draw';
  }
  const score = hasScore
    ? { home: scoreHome, away: scoreAway, statusDetail: raw?.score?.event_status_detail ?? raw?.score?.event_status ?? '' }
    : null;

  const leagueLabel = competitionLabel(raw, sportName).trim();
  const leagueKey = leagueLabel.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

  return {
    valid: true,
    event: {
      id: `trd_${raw.event_id}`,
      externalId: String(raw.event_id),
      source: 'therundown',
      sport,
      league: leagueLabel,
      leagueKey,
      status,
      startAt,
      settledAt,
      settlementTimestampSource: settledAt ? 'first_observed_final_snapshot' : null,
      winningOutcomeId,
      marketId,
      marketPeriod: sport === 'hockey' ? 'including_overtime_shootout' : (threeWay ? 'regulation' : 'match'),
      outcomes: threeWay
        ? [
            { id: 'home', label: `1 - ${home}` },
            { id: 'draw', label: 'X - Draw' },
            { id: 'away', label: `2 - ${away}` },
          ]
        : [
            { id: 'home', label: `1 - ${home}` },
            { id: 'away', label: `2 - ${away}` },
          ],
      meta: { home, away, sourceSportId: raw.sport_id ?? null },
      liveScore: score ? { ...score, updatedAt: asOf && Number.isFinite(Date.parse(asOf)) ? new Date(asOf).toISOString() : null } : null,
      isLive: status === 'live',
      updatedAt: asOf && Number.isFinite(Date.parse(asOf)) ? new Date(asOf).toISOString() : null,
    },
  };
}

async function requestJson(fetchImpl, url, options = {}) {
  const response = await fetchImpl(url, options);
  if (!response?.ok) { const error = new Error(`TheRundown request failed: HTTP ${response?.status ?? 'unknown'}`); error.status = response?.status; throw error; }
  return response.json();
}

/**
 * Fetch the sports directory, then one odds-free public schedule per supported
 * sport. Calls are sequential and throttled conservatively. Requires a free
 * TheRundown API key in THERUNDOWN_API_KEY.
 */
export async function collectTheRundownSchedules({
  apiKey,
  fetchImpl = globalThis.fetch,
  minIntervalMs = 1100,
  waitImpl = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  sportIds = null,
} = {}) {
  if (!apiKey) throw new Error('THERUNDOWN_API_KEY is required');
  if (typeof fetchImpl !== 'function') throw new Error('A fetch implementation is required');

  const directory = await requestJson(fetchImpl, `${BASE_URL}/sports`, {
    headers: { accept: 'application/json', key: apiKey },
  });
  const sports = Array.isArray(directory?.sports) ? directory.sports : [];
  const selected = sports
    .map((item) => ({ id: Number(item.sport_id), name: String(item.sport_name ?? '') }))
    .filter((item) => Number.isInteger(item.id) && canonicalSport(item.name))
    .filter((item) => !sportIds || sportIds.includes(item.id));

  const events = [];
  const rejected = [];
  const sources = [];
  for (let index = 0; index < selected.length; index += 1) {
    if (index > 0 && minIntervalMs > 0) await waitImpl(minIntervalMs);
    const sport = selected[index];
    let payload;
    try {
      payload = await requestJson(fetchImpl, `${BASE_URL}/public/schedule/${sport.id}`, {
        headers: { accept: 'application/json', key: apiKey },
      });
    } catch (error) {
      sources.push({ source: 'therundown', sportId: sport.id, sportName: sport.name, received: 0, accepted: 0, unavailable: error.status === 404, error: error.message });
      continue;
    }
    const asOf = payload?.meta?.as_of ?? null;
    const groups = [
      { rows: Array.isArray(payload?.upcoming) ? payload.upcoming : [], isFinalList: false },
      { rows: Array.isArray(payload?.finals) ? payload.finals : [], isFinalList: true },
    ];
    const rows = groups.flatMap((group) => group.rows);
    let accepted = 0;
    for (const group of groups) for (const row of group.rows) {
      const normalized = normalizeTheRundownEvent(row, { sportName: sport.name, asOf, isFinalList: group.isFinalList });
      if (normalized.valid) {
        events.push(normalized.event);
        accepted += 1;
      } else {
        rejected.push({ eventId: row?.event_id ?? null, sportId: sport.id, reason: normalized.reason });
      }
    }
    sources.push({ source: 'therundown', sportId: sport.id, sportName: sport.name, asOf, received: rows.length, accepted });
  }

  return {
    source: 'therundown',
    generatedAt: new Date().toISOString(),
    oddsIncluded: false,
    publicScheduleDelayMinutes: 30,
    events,
    rejected,
    sources,
    totals: { sportsRequested: selected.length, eventsReceived: sources.reduce((sum, item) => sum + item.received, 0), eventsAccepted: events.length, eventsRejected: rejected.length },
  };
}
