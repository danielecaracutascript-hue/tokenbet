import { normalizeSport } from '../core/sport-registry.js';
import { normalizeEntityName } from '../entities/canonicalize.js';
import { getSourceConfig, normalizeSource } from '../data-intelligence/source-registry.js';

export const SPORT_ELO_CONFIG = Object.freeze({
  soccer: { scale: 400, k: 24, homeAdvantage: 55 },
  basketball: { scale: 400, k: 28, homeAdvantage: 45 },
  hockey: { scale: 400, k: 24, homeAdvantage: 35 },
  volleyball: { scale: 400, k: 24, homeAdvantage: 30 },
  handball: { scale: 400, k: 24, homeAdvantage: 35 },
  tennis: { scale: 400, k: 32, homeAdvantage: 0 },
  football: { scale: 400, k: 24, homeAdvantage: 45 },
  baseball: { scale: 400, k: 18, homeAdvantage: 25 },
  cricket: { scale: 400, k: 20, homeAdvantage: 25 },
  rugby: { scale: 400, k: 24, homeAdvantage: 40 },
  combat: { scale: 400, k: 28, homeAdvantage: 0 },
  darts: { scale: 400, k: 28, homeAdvantage: 0 },
  snooker: { scale: 400, k: 24, homeAdvantage: 0 },
  table_tennis: { scale: 400, k: 28, homeAdvantage: 0 },
  esports: { scale: 400, k: 28, homeAdvantage: 0 },
});

export function participantNames(event) {
  const home = String(event?.meta?.home || '').trim();
  const away = String(event?.meta?.away || '').trim();
  if (home && away && home.toLowerCase() !== away.toLowerCase()) return { home, away };
  const title = String(event?.title || '');
  const parts = title.split(/\s+(?:vs\.?|v\.?|@)\s+/i);
  if (parts.length === 2 && parts.every((x) => x.trim())) return { home: parts[0].trim(), away: parts[1].trim() };
  return null;
}

export function resultFromEvent(event) {
  if (!event || event.status !== 'settled' || !event.winningOutcomeId || !Array.isArray(event.outcomes)) return null;
  const index = event.outcomes.findIndex((o) => o.id === event.winningOutcomeId);
  if (index < 0) return null;
  const outcome = event.outcomes[index];
  const label = String(outcome.label || '').toLowerCase();
  if (/pareggio|draw|^x$/.test(label)) return 0.5;
  const names = participantNames(event);
  if (!names) return null;
  const home = names.home.toLowerCase();
  const away = names.away.toLowerCase();
  if (label.includes(home) || /^1\b/.test(label) || index === 0 && event.outcomes.length === 2) return 1;
  if (label.includes(away) || /^2\b/.test(label) || index === event.outcomes.length - 1) return 0;
  if (event.outcomes.length === 3 && index === 1) return 0.5;
  return null;
}

function verifiedFinalScore(event, sport, result) {
  // Score-derived models only consume explicit final-score states from the
  // structured score settlement path. A merely settled market is not proof
  // that liveScore contains a final score.
  const licensedHistoricalScore = event?.dataProvenance?.kind === 'licensed-historical-final-score' &&
    normalizeSource(event?.source) === normalizeSource(event?.dataProvenance?.source) &&
    getSourceConfig(event?.source)?.permissions?.internalModeling === true;
  if (event?.settlement?.type !== 'auto-feed-score' && !licensedHistoricalScore) return null;
  const detail = String(event?.liveScore?.statusDetail || '').trim();
  const terminal = /^(?:FT|AET|PEN|FINAL|FINAL\/OT|FINAL\/SO|GAME OVER|MATCH FINISHED|FULL TIME|FINISHED|ENDED)$/i.test(detail)
    || /\b(?:full time|match finished|game over|final)\b/i.test(detail);
  if (!terminal) return null;
  const home = Number(event?.liveScore?.home);
  const away = Number(event?.liveScore?.away);
  const scoreLimit = ({ soccer: 15, basketball: 250, hockey: 20, football: 100, volleyball: 5, handball: 100, tennis: 5, baseball: 100, cricket: 1000, rugby: 150, darts: 100, snooker: 50, table_tennis: 7, esports: 1000 })[sport];
  if (!scoreLimit || !Number.isInteger(home) || !Number.isInteger(away) || home < 0 || away < 0 || home > scoreLimit || away > scoreLimit) return null;
  const scoreResult = home > away ? 1 : home < away ? 0 : 0.5;
  if (scoreResult !== result) return null;
  return { home, away };
}

export function trainingRecords(events, sport) {
  if (!sport || !SPORT_ELO_CONFIG[sport]) return [];
  return (events || []).filter((event) => {
    const sourcePolicy = getSourceConfig(event?.source)?.permissions;
    return normalizeSport(event.sport) === sport && event.status === 'settled' &&
      !String(event.id || '').startsWith('ev_demo_') && event.source !== 'custom' &&
      sourcePolicy?.internalModeling === true;
  })
    .map((event) => {
      const teams = participantNames(event);
      const result = resultFromEvent(event);
      // A result becomes knowable when settlement is recorded, not when the
      // match starts. Never substitute startAt/createdAt for settledAt.
      const date = Date.parse(event.settledAt || '');
      const startDate = Date.parse(event.startAt || event.scheduledAt || event.commenceTime || '');
      if (!teams || result == null || !Number.isFinite(date) || !Number.isFinite(startDate) || date < startDate) return null;
      return {
        eventId: event.id,
        home: teams.home,
        away: teams.away,
        homeKey: normalizeEntityName(teams.home),
        awayKey: normalizeEntityName(teams.away),
        result,
        date,
        startDate,
        knownAt: date,
        outcomeCount: Array.isArray(event.outcomes) ? event.outcomes.length : 0,
        league: String(event.leagueKey || event.league || event.category || 'unknown').trim().toLowerCase(),
        score: verifiedFinalScore(event, sport, result),
      };
    }).filter(Boolean).sort((a, b) => a.date - b.date);
}

export function buildEloTable(records, sport) {
  const config = SPORT_ELO_CONFIG[sport];
  const ratings = new Map();
  const appearances = new Map();
  const get = (name) => ratings.has(name) ? ratings.get(name) : 1500;
  for (const match of records) {
    const home = match.homeKey || normalizeEntityName(match.home);
    const away = match.awayKey || normalizeEntityName(match.away);
    const rh = get(home) + config.homeAdvantage;
    const ra = get(away);
    const expectedHome = 1 / (1 + 10 ** ((ra - rh) / config.scale));
    const score = match.result;
    const delta = config.k * (score - expectedHome);
    ratings.set(home, get(home) + delta);
    ratings.set(away, get(away) - delta);
    appearances.set(home, (appearances.get(home) || 0) + 1);
    appearances.set(away, (appearances.get(away) || 0) + 1);
  }
  return { ratings, appearances, matches: records.length };
}

export function eloProbabilities({ home, away, table, sport }) {
  const config = SPORT_ELO_CONFIG[sport];
  if (!config || !table) return null;
  const h = normalizeEntityName(home);
  const a = normalizeEntityName(away);
  const diff = (table.ratings.get(h) ?? 1500) + config.homeAdvantage - (table.ratings.get(a) ?? 1500);
  const pHome = 1 / (1 + 10 ** (-diff / config.scale));
  return [pHome, 1 - pHome];
}
