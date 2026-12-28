/** Canonical sports supported by the V3 engine. Providers only supply event facts. */
export const SPORTS = Object.freeze({
  soccer: { label: 'Calcio', model: 'soccer-poisson-attack-defence-v3', draws: true, minSportSamples: 100 },
  basketball: { label: 'Basket', model: 'basketball-rating-v2', minSportSamples: 100 },
  hockey: { label: 'Hockey', model: 'hockey-rating-v2', minSportSamples: 80 },
  volleyball: { label: 'Pallavolo', model: 'volleyball-rating-v2', minSportSamples: 60 },
  handball: { label: 'Pallamano', model: 'handball-rating-v2', minSportSamples: 60 },
  tennis: { label: 'Tennis', model: 'tennis-rating-v2', minSportSamples: 100 },
  football: { label: 'Football americano', model: 'american-football-rating-v2', minSportSamples: 50 },
  baseball: { label: 'Baseball', model: 'baseball-rating-v2', minSportSamples: 60 },
  cricket: { label: 'Cricket', model: 'cricket-rating-v2', minSportSamples: 60 },
  rugby: { label: 'Rugby', model: 'rugby-rating-v2', minSportSamples: 40 },
  combat: { label: 'Sport da combattimento', model: 'combat-rating-v2', minSportSamples: 40 },
  darts: { label: 'Freccette', model: 'darts-rating-v2', minSportSamples: 40 },
  snooker: { label: 'Snooker', model: 'snooker-rating-v2', minSportSamples: 40 },
  table_tennis: { label: 'Tennis tavolo', model: 'table-tennis-rating-v2', minSportSamples: 60 },
  esports: { label: 'Esports', model: 'esports-rating-v2', minSportSamples: 60 },
});

export const SPORT_ALIASES = Object.freeze({
  'american_football': 'football', 'american-football': 'football',
  'table-tennis': 'table_tennis', 'table tennis': 'table_tennis',
  'mma': 'combat', 'boxing': 'combat', 'futsal': 'soccer',
});

export function normalizeSport(value) {
  const key = String(value || '').trim().toLowerCase();
  const canonical = SPORT_ALIASES[key] || key;
  return Object.hasOwn(SPORTS, canonical) ? canonical : null;
}
