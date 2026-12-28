import { normalizeSport } from '../core/sport-registry.js';
import { normalizeEntityName } from '../entities/canonicalize.js';
import { normalizeSource } from './source-registry.js';

function iso(value) {
  const time = Date.parse(value ?? '');
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

function readScore(event) {
  const score = event?.liveScore ?? event?.score ?? null;
  if (!score) return null;
  const home = Number(score.home ?? score.homeScore);
  const away = Number(score.away ?? score.awayScore);
  if (!Number.isInteger(home) || !Number.isInteger(away) || home < 0 || away < 0) return null;
  const detail = String(score.statusDetail ?? score.status ?? score.state ?? '').toLowerCase();
  const final = ['ft', 'final', 'finished', 'full time', 'ended', 'after extra time', 'aet'].some((x) => detail.includes(x));
  return { home, away, final };
}

/** Converts a stored provider event into a factual, odds-free observation. */
export function normalizeObservation(event) {
  const source = normalizeSource(event?.source);
  const sport = normalizeSport(event?.sport);
  const home = String(event?.meta?.home ?? '').trim();
  const away = String(event?.meta?.away ?? '').trim();
  const startAt = iso(event?.startAt ?? event?.scheduledAt ?? event?.commenceTime);
  if (!source || !sport || !home || !away || !startAt) return { valid: false, reasons: ['missing_source_sport_participants_or_start'] };
  if (normalizeEntityName(home) === normalizeEntityName(away)) return { valid: false, reasons: ['same_participant_both_sides'] };
  const competition = normalizeEntityName(event?.leagueKey ?? event?.league ?? event?.category ?? '');
  const status = String(event?.status ?? '').toLowerCase();
  const score = readScore(event);
  const settledAt = iso(event?.settledAt);
  const winningOutcomeIndex = Array.isArray(event?.outcomes)
    ? event.outcomes.findIndex((outcome) => outcome?.id === event?.winningOutcomeId)
    : -1;
  const winningLabel = String(event?.outcomes?.[winningOutcomeIndex]?.label ?? '').toLowerCase();
  const homeLabel = normalizeEntityName(home);
  const awayLabel = normalizeEntityName(away);
  const winnerKey = winningLabel.includes(homeLabel) || /^(home|home win|1)$/.test(winningLabel)
    ? homeLabel
    : winningLabel.includes(awayLabel) || /^(away|away win|2)$/.test(winningLabel)
      ? awayLabel
      : /^(draw|tie|x|pareggio)$/.test(winningLabel)
        ? null
        : winningOutcomeIndex === 0
          ? homeLabel
          : winningOutcomeIndex === 1 && event?.outcomes?.length >= 2
            ? awayLabel
            : null;
  const result = status === 'settled' && settledAt && Date.parse(settledAt) >= Date.parse(startAt)
    ? { winnerKey, score: score?.final ? { home: score.home, away: score.away } : null, settledAt }
    : null;
  return {
    valid: true,
    observation: {
      source, sourceEventId: String(event.externalId ?? event.id), eventId: String(event.id), sport,
      competition, competitionLabel: String(event.league ?? event.category ?? ''),
      home, away, homeKey: normalizeEntityName(home), awayKey: normalizeEntityName(away),
      startAt, startAtPrecision: event?.startAtPrecision === 'date' ? 'date' : 'timestamp', status, isLive: status === 'live' || Boolean(event.isLive), score,
      result, observedAt: iso(event.updatedAt ?? event.syncedAt ?? event.createdAt) ?? new Date(0).toISOString(),
    },
  };
}
