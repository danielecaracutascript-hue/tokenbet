const TWO_WAY = Object.freeze([
  { id: 'home', label: 'Casa' },
  { id: 'away', label: 'Trasferta' },
]);
const THREE_WAY = Object.freeze([
  { id: 'home', label: 'Casa' },
  { id: 'draw', label: 'Pareggio' },
  { id: 'away', label: 'Trasferta' },
]);

// Catalog describes markets TokenBet intends to support. A catalog entry is
// not a claim that a model or a live data feed is already available.
export const PRICING_MARKET_CATALOG = Object.freeze({
  soccer: [
    { id: 'match_winner_1x2', label: 'Esito finale 1X2', period: 'regulation', selections: THREE_WAY },
    { id: 'total_goals', label: 'Totale gol', period: 'regulation', selections: null },
    { id: 'handicap_goals', label: 'Handicap gol', period: 'regulation', selections: null },
  ],
  basketball: [
    { id: 'match_winner_2way', label: 'Vincente', period: 'including_overtime', selections: TWO_WAY },
    { id: 'total_points', label: 'Totale punti', period: 'including_overtime', selections: null },
    { id: 'handicap_points', label: 'Handicap punti', period: 'including_overtime', selections: null },
  ],
  hockey: [
    { id: 'match_winner_2way', label: 'Vincente', period: 'including_overtime_shootout', selections: TWO_WAY },
    { id: 'regulation_1x2', label: 'Esito dopo i tempi regolamentari', period: 'regulation', selections: THREE_WAY },
    { id: 'total_goals', label: 'Totale gol', period: 'including_overtime', selections: null },
    { id: 'handicap_goals', label: 'Handicap gol', period: 'including_overtime', selections: null },
  ],
  football: [
    { id: 'match_winner_2way', label: 'Vincente', period: 'including_overtime', selections: TWO_WAY },
    { id: 'total_points', label: 'Totale punti', period: 'including_overtime', selections: null },
    { id: 'handicap_points', label: 'Handicap punti', period: 'including_overtime', selections: null },
  ],
  tennis: [
    { id: 'match_winner_2way', label: 'Vincente', period: 'match', selections: TWO_WAY },
    { id: 'total_games', label: 'Totale game', period: 'match', selections: null },
    { id: 'handicap_games', label: 'Handicap game', period: 'match', selections: null },
    { id: 'handicap_sets', label: 'Handicap set', period: 'match', selections: null },
  ],
  baseball: [
    { id: 'match_winner_2way', label: 'Vincente', period: 'including_extras', selections: TWO_WAY },
    { id: 'total_runs', label: 'Totale punti', period: 'including_extras', selections: null },
    { id: 'run_line', label: 'Run line', period: 'including_extras', selections: null },
  ],
  volleyball: [
    { id: 'match_winner_2way', label: 'Vincente', period: 'match', selections: TWO_WAY },
    { id: 'total_sets', label: 'Totale set', period: 'match', selections: null },
    { id: 'handicap_sets', label: 'Handicap set', period: 'match', selections: null },
  ],
  handball: [
    { id: 'match_winner_1x2', label: 'Esito finale 1X2', period: 'regulation', selections: THREE_WAY },
    { id: 'total_goals', label: 'Totale gol', period: 'regulation', selections: null },
    { id: 'handicap_goals', label: 'Handicap gol', period: 'regulation', selections: null },
  ],
  rugby: [
    { id: 'match_winner_1x2', label: 'Esito finale 1X2', period: 'regulation', selections: THREE_WAY },
    { id: 'total_points', label: 'Totale punti', period: 'regulation', selections: null },
    { id: 'handicap_points', label: 'Handicap punti', period: 'regulation', selections: null },
  ],
  combat: [{ id: 'match_winner_2way', label: 'Vincente', period: 'match', selections: TWO_WAY }],
  darts: [{ id: 'match_winner_2way', label: 'Vincente', period: 'match', selections: TWO_WAY }],
  snooker: [{ id: 'match_winner_2way', label: 'Vincente', period: 'match', selections: TWO_WAY }],
  table_tennis: [{ id: 'match_winner_2way', label: 'Vincente', period: 'match', selections: TWO_WAY }],
  cricket: [
    { id: 'match_winner_2way', label: 'Vincente', period: 'match', selections: TWO_WAY },
    { id: 'total_runs', label: 'Totale runs', period: 'match', selections: null },
  ],
  esports: [{ id: 'match_winner_2way', label: 'Vincente', period: 'match', selections: TWO_WAY }],
});

function validProbabilityVector(probabilities, expectedLength) {
  return Array.isArray(probabilities) &&
    probabilities.length === expectedLength &&
    probabilities.every((value) => Number.isFinite(value) && value > 0 && value < 1) &&
    Math.abs(probabilities.reduce((sum, value) => sum + value, 0) - 1) < 1e-6;
}

export function calculateDecimalOdds(probabilities, margin = 0.05) {
  if (!Array.isArray(probabilities) || probabilities.length < 2 ||
      !probabilities.every((p) => Number.isFinite(p) && p > 0 && p < 1) ||
      Math.abs(probabilities.reduce((a, b) => a + b, 0) - 1) >= 1e-6 ||
      !Number.isFinite(margin) || margin < 0 || margin >= 0.5) return null;
  return probabilities.map((probability) => Number((1 / (probability * (1 + margin))).toFixed(3)));
}

function liveStateIsFresh(event, now, maxAgeMs) {
  if (event?.status !== 'live' && event?.pricingPhase !== 'live') return true;
  const timestamp = Date.parse(event?.liveScore?.updatedAt || event?.updatedAt || '');
  return Number.isFinite(timestamp) && now - timestamp >= 0 && now - timestamp <= maxAgeMs &&
    event?.liveScore && Number.isFinite(Number(event.liveScore.home)) &&
    Number.isFinite(Number(event.liveScore.away)) &&
    Boolean(String(event.liveScore.period || event.liveScore.statusDetail || '').trim());
}

/**
 * Builds a quote coverage row for every event/market pair. Probabilities must
 * come from an explicitly matching market model; no outcomes are fabricated.
 */
export function buildUniversalPricing({ events = [], predictions = [], margin = 0.05, now = Date.now(), liveMaxAgeMs = 60_000 } = {}) {
  const predictionByEvent = new Map(predictions.map((item) => [String(item.eventId), item]));
  const rows = [];
  for (const event of events) {
    const sport = String(event?.sport || '').toLowerCase();
    const markets = PRICING_MARKET_CATALOG[sport] || [];
    const prediction = predictionByEvent.get(String(event?.id));
    const phase = event?.pricingPhase === 'live' || event?.status === 'live' || event?.isLive ? 'live' : 'prematch';
    const freshLive = phase !== 'live' || liveStateIsFresh(event, now, liveMaxAgeMs);
    for (const market of markets) {
      const explicitMarket = (prediction?.marketPredictions || []).find((item) => item.marketId === market.id);
      const isPrimaryMatch = prediction && prediction.marketId === market.id;
      const probabilities = explicitMarket?.probabilities || (isPrimaryMatch ? prediction.probabilities : null);
      const expected = market.selections?.length;
      const sourceSelections = explicitMarket?.selections || (isPrimaryMatch ? event.outcomes : null);
      let reason = null;
      let odds = null;
      if (phase === 'live' && !freshLive) reason = 'Dati live assenti, non aggiornati o incompleti';
      else if (!market.selections) reason = 'Modello specifico del mercato non ancora disponibile';
      else if (!probabilities) reason = 'Probabilità del mercato non disponibili';
      else if (!validProbabilityVector(probabilities, expected)) reason = 'Probabilità mancanti, non valide o non normalizzate';
      else if (!Array.isArray(sourceSelections) || sourceSelections.length !== expected ||
        sourceSelections.some((selection, index) => selection?.id !== market.selections[index].id)) {
        reason = 'Esiti dell’evento non compatibili con il mercato';
      } else {
        odds = calculateDecimalOdds(probabilities, margin);
        if (!odds) reason = 'Impossibile calcolare quote coerenti';
      }
      rows.push({
        eventId: String(event.id),
        sport,
        phase,
        marketId: market.id,
        marketLabel: market.label,
        period: market.period,
        status: reason ? 'unavailable' : 'indicative',
        publishable: false,
        probabilities: reason ? null : probabilities,
        odds: reason ? null : odds,
        margin: reason ? null : margin,
        reason,
        updatedAt: new Date(now).toISOString(),
      });
    }
  }
  return {
    generatedAt: new Date(now).toISOString(),
    mode: 'shadow',
    publishable: false,
    eventCount: events.length,
    marketRows: rows.length,
    quotedRows: rows.filter((row) => row.status === 'indicative').length,
    unavailableRows: rows.filter((row) => row.status === 'unavailable').length,
    rows,
  };
}
