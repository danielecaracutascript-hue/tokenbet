export function brierScore(probabilities, actualIndex) {
  if (!Array.isArray(probabilities) || actualIndex < 0 || actualIndex >= probabilities.length) return null;
  return probabilities.reduce((sum, p, i) => sum + (p - (i === actualIndex ? 1 : 0)) ** 2, 0);
}

export function logLoss(probabilities, actualIndex) {
  if (!Array.isArray(probabilities) || actualIndex < 0 || actualIndex >= probabilities.length) return null;
  return -Math.log(Math.max(1e-15, probabilities[actualIndex]));
}

export function summarizeScores(rows) {
  const valid = (rows || []).filter((r) => Number.isFinite(r.brier) && Number.isFinite(r.logLoss));
  if (!valid.length) return { count: 0, brier: null, logLoss: null };
  return {
    count: valid.length,
    brier: valid.reduce((s, r) => s + r.brier, 0) / valid.length,
    logLoss: valid.reduce((s, r) => s + r.logLoss, 0) / valid.length,
  };
}
