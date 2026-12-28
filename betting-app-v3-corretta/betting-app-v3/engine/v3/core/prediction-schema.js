export function makePrediction({ event, sport, model, probabilities = null, sampleSize = 0, teamSamples = {}, reasons = [], generatedAt = new Date().toISOString() }) {
  const valid = Array.isArray(probabilities) && probabilities.length >= 2 &&
    probabilities.every((p) => Number.isFinite(p) && p > 0 && p < 1) &&
    Math.abs(probabilities.reduce((a, b) => a + b, 0) - 1) < 1e-6;
  return {
    schemaVersion: 1,
    eventId: String(event?.id || ''),
    sport,
    modelId: model.id,
    modelVersion: model.version,
    lifecycle: model.lifecycle,
    mode: 'shadow',
    probabilities: valid ? probabilities : null,
    sampleSize,
    teamSamples,
    confidence: confidenceBand(sampleSize, teamSamples),
    publishable: false,
    eligibleForShadow: valid && reasons.length === 0,
    reasons: [...new Set(reasons)],
    generatedAt,
    sourcePolicy: 'sports-data-only',
  };
}

function confidenceBand(n, teamSamples) {
  const samples = Object.values(teamSamples).filter(Number.isFinite);
  const teamMin = samples.length ? Math.min(...samples) : 0;
  if (n >= 1000 && teamMin >= 30) return 'high';
  if (n >= 200 && teamMin >= 10) return 'medium';
  if (n >= 50 && teamMin >= 5) return 'low';
  return 'insufficient';
}
