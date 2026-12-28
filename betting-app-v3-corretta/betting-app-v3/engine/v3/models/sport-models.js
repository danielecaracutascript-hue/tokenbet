import { SPORTS } from '../core/sport-registry.js';
import { SPORT_ELO_CONFIG, eloProbabilities } from '../statistics/elo.js';
import { normalizeEntityName } from '../entities/canonicalize.js';

/**
 * Sport-specific baseline adapters. They intentionally use only verified match
 * results and sport-level rating parameters. Missing sport statistics (xG,
 * pace, serve/return, pitching, maps, etc.) are not fabricated.
 */
export const SPORT_MODEL_PROFILES = Object.freeze({
  soccer: { family: 'score-distribution-1x2', version: 2, description: 'Poisson attacco/difesa su punteggi finali verificati; Elo solo come baseline bloccata se il campione non basta' },
  basketball: { family: 'verified-score-margin-normal', version: 2, description: 'Distribuzione del margine da punteggi finali verificati; Elo baseline se il campione specialistico non basta' },
  hockey: { family: 'verified-score-margin-normal', version: 2, description: 'Distribuzione del margine da punteggi finali verificati; overtime incluso se il feed lo codifica nel punteggio finale' },
  volleyball: { family: 'team-rating-match-winner', version: 1, description: 'Elo squadre; modello set non ancora disponibile' },
  handball: { family: 'team-rating-1x2', version: 1, description: 'Elo squadre + frequenza pareggi osservata' },
  tennis: { family: 'player-rating-match-winner', version: 1, description: 'Elo partecipanti; rating per superficie non disponibile' },
  football: { family: 'verified-score-margin-normal', version: 2, description: 'Distribuzione del margine da punteggi finali verificati; non modella drive o spread alternativi' },
  baseball: { family: 'team-rating-moneyline', version: 1, description: 'Elo squadre; pitching/run expectancy non disponibile' },
  cricket: { family: 'team-rating-match-winner', version: 1, description: 'Elo squadre; formato innings non disponibile' },
  rugby: { family: 'team-rating-1x2', version: 1, description: 'Elo squadre + frequenza pareggi osservata' },
  combat: { family: 'competitor-rating-match-winner', version: 1, description: 'Elo partecipanti; record atleta dettagliato non disponibile' },
  darts: { family: 'player-rating-match-winner', version: 1, description: 'Elo partecipanti; modello leg/set non disponibile' },
  snooker: { family: 'player-rating-match-winner', version: 1, description: 'Elo partecipanti; modello frame non disponibile' },
  table_tennis: { family: 'player-rating-match-winner', version: 1, description: 'Elo partecipanti; modello set non disponibile' },
  esports: { family: 'team-rating-match-winner', version: 1, description: 'Elo squadre; rating specifico per gioco non disponibile' },
});

function observedDrawRate(records) {
  const draws = records.filter((r) => r.result === 0.5).length;
  return records.length ? draws / records.length : null;
}

export function probabilitiesForSport({ sport, teams, table, records, outcomeCount, drawRate: suppliedDrawRate = null }) {
  if (!SPORTS[sport] || !teams || !table || !Array.isArray(records)) return null;
  const [homeWin, awayWin] = eloProbabilities({ ...teams, table, sport }) || [];
  if (!Number.isFinite(homeWin) || !Number.isFinite(awayWin)) return null;
  if (outcomeCount === 2) return [homeWin, awayWin];
  if (outcomeCount !== 3 || !['soccer', 'handball', 'rugby', 'hockey'].includes(sport)) return null;

  // Draw probability is estimated from historical outcomes only, never odds.
  const rate = Number.isFinite(suppliedDrawRate) ? suppliedDrawRate : observedDrawRate(records);
  if (rate == null || records.length < 20) return null;
  const ratingDiff = Math.abs((table.ratings.get(normalizeEntityName(teams.home)) ?? 1500) - (table.ratings.get(normalizeEntityName(teams.away)) ?? 1500));
  const draw = Math.max(0.03, Math.min(0.35, rate * (0.7 + 0.3 * Math.exp(-ratingDiff / 700))));
  return [homeWin * (1 - draw), draw, awayWin * (1 - draw)];
}

export function modelProfile(sport) {
  return SPORT_MODEL_PROFILES[sport] || null;
}

export function sportRatingConfig(sport) {
  return SPORT_ELO_CONFIG[sport] || null;
}
