import { normalizeSport } from '../core/sport-registry.js';
import { canonicalizeEventParticipants } from '../entities/canonicalize.js';

const VALID_STATUSES = new Set(['scheduled', 'open', 'live', 'closed', 'settled', 'cancelled']);

/** Strictly validate factual event data before it enters the model dataset. */
export function validateSportEvent(event) {
  const errors = [];
  const warnings = [];
  const sport = normalizeSport(event?.sport);
  if (!event?.id) errors.push('missing_event_id');
  if (!sport) errors.push('unsupported_sport');
  if (!VALID_STATUSES.has(String(event?.status ?? '').toLowerCase())) errors.push('invalid_status');
  const start = Date.parse(event?.startAt ?? event?.scheduledAt ?? event?.commenceTime ?? '');
  if (!Number.isFinite(start)) errors.push('invalid_start_time');
  const participants = canonicalizeEventParticipants({ ...event, sport });
  if (!participants) errors.push('participants_not_resolvable');
  if (event?.status === 'settled') {
    const knownAt = Date.parse(event?.settledAt ?? '');
    if (!Number.isFinite(knownAt)) errors.push('settlement_timestamp_missing');
    else if (Number.isFinite(start) && knownAt < start) errors.push('settlement_precedes_start');
    if (!event?.winningOutcomeId) errors.push('winning_outcome_missing');
    if (!Array.isArray(event?.outcomes) || !event.outcomes.some((o) => o?.id === event.winningOutcomeId)) errors.push('winning_outcome_unmatched');
  }
  if (!event?.league && !event?.leagueKey && !event?.category) warnings.push('competition_missing');
  if (!event?.source) warnings.push('source_missing');
  return { valid: errors.length === 0, errors, warnings, sport, participants };
}
