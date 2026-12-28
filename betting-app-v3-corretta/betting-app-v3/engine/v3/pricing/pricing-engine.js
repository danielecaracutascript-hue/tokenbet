/** Pure pricing helpers. Never consumes provider odds. Not enabled for production until governance approves the model. */
export function fairOdds(probability) {
  if (!Number.isFinite(probability) || probability <= 0 || probability >= 1) return null;
  return Math.round((1 / probability) * 100) / 100;
}

export function applyMargin(probabilities, margin = 0.07) {
  if (!Array.isArray(probabilities) || probabilities.length < 2 || !Number.isFinite(margin) || margin < 0 || margin > 0.25) return null;
  const sum = probabilities.reduce((a, b) => a + b, 0);
  if (Math.abs(sum - 1) > 1e-6 || probabilities.some((p) => !Number.isFinite(p) || p <= 0 || p >= 1)) return null;
  return probabilities.map((p) => Math.round((1 / (p * (1 + margin))) * 100) / 100);
}

export function pricePrediction(prediction, margin = 0.07) {
  if (!prediction?.probabilities || prediction.publishable !== true || prediction.lifecycle !== 'production') return null;
  const odds = applyMargin(prediction.probabilities, margin);
  return odds ? { fairOdds: prediction.probabilities.map(fairOdds), odds, margin } : null;
}
