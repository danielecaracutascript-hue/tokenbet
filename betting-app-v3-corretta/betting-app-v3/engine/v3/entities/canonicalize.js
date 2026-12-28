import { createHash } from 'node:crypto';

/** Deterministic identity key. Display names are preserved separately. */
export function normalizeEntityName(value) {
  return String(value ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLocaleLowerCase('it-IT')
    .replace(/&/g, ' and ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

export function canonicalEntityId({ sport, competition = '', name, entityType = 'participant' }) {
  const normalized = normalizeEntityName(name);
  if (!sport || !normalized) return null;
  const key = [String(sport).toLowerCase(), String(entityType).toLowerCase(), normalizeEntityName(competition), normalized].join('|');
  return `ent_${createHash('sha256').update(key).digest('hex').slice(0, 24)}`;
}

export function canonicalizeEventParticipants(event) {
  const home = String(event?.meta?.home ?? '').trim();
  const away = String(event?.meta?.away ?? '').trim();
  if (!home || !away || normalizeEntityName(home) === normalizeEntityName(away)) return null;
  const sport = String(event?.sport ?? '').trim().toLowerCase();
  const competition = String(event?.leagueKey ?? event?.league ?? event?.category ?? '').trim();
  return {
    home: { id: canonicalEntityId({ sport, competition, name: home }), name: home },
    away: { id: canonicalEntityId({ sport, competition, name: away }), name: away },
  };
}
