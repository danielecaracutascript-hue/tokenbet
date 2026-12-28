import { SPORTS, normalizeSport } from '../core/sport-registry.js';
import { validateSportEvent } from '../ingestion/validate-event.js';
import { trainingRecords } from '../statistics/elo.js';

export function auditSportsData(db) {
  const events = Array.isArray(db?.events) ? db.events : [];
  const bySport = {};
  for (const sport of Object.keys(SPORTS)) {
    const rows = events.filter((e) => normalizeSport(e?.sport) === sport);
    const settled = rows.filter((e) => e.status === 'settled');
    const validSettled = settled.filter((e) => validateSportEvent(e).valid);
    const records = trainingRecords(rows, sport);
    const participants = new Set(records.flatMap((r) => [r.homeKey, r.awayKey]).filter(Boolean));
    const scored = records.filter((r) => r.score);
    const scoreByLeague = {};
    for (const row of scored) scoreByLeague[row.league] = (scoreByLeague[row.league] || 0) + 1;
    bySport[sport] = {
      events: rows.length,
      settled: settled.length,
      validSettled: validSettled.length,
      usableHistoricalResults: records.length,
      uniqueParticipants: participants.size,
      verifiedFinalScores: scored.length,
      scoreCoverage: records.length ? Number((scored.length / records.length).toFixed(4)) : 0,
      scoreByLeague,
      rejectedSettled: settled.length - validSettled.length,
    };
  }
  const settled = events.filter((e) => e.status === 'settled');
  const validation = settled.map((event) => ({ id: event.id, result: validateSportEvent(event) }));
  const errorCounts = {};
  for (const row of validation) for (const error of row.result.errors) errorCounts[error] = (errorCounts[error] || 0) + 1;
  return {
    generatedAt: new Date().toISOString(),
    totals: {
      events: events.length,
      settled: settled.length,
      validSettled: validation.filter((x) => x.result.valid).length,
      invalidSettled: validation.filter((x) => !x.result.valid).length,
      supportedSports: Object.keys(SPORTS).length,
    },
    errorCounts,
    bySport,
    invalidExamples: validation.filter((x) => !x.result.valid).slice(0, 100),
  };
}
