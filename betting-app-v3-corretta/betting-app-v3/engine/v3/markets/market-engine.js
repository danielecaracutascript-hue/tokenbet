/** V3 initially exposes only the main result market. Secondary markets require calibrated joint distributions. */
export function deriveMainMarket(event, prediction) {
  if (!prediction?.probabilities || !Array.isArray(event?.outcomes) || event.outcomes.length !== prediction.probabilities.length) return null;
  return {
    key: event.outcomes.length === 3 ? '1x2' : 'ml',
    outcomes: event.outcomes.map((outcome, i) => ({
      id: outcome.id,
      label: outcome.label,
      probability: prediction.probabilities[i],
    })),
  };
}
