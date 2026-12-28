import express from 'express';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { runShadowEngine } from './engine/v3/index.js';
import { readEngineState, writeEngineState } from './engine/v3/storage/state-store.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Minimal .env loader (no dependency)
const envPath = path.join(__dirname, '.env');
if (fs.existsSync(envPath)) {
  const lines = fs.readFileSync(envPath, 'utf-8').split(/\r?\n/);
  for (const line of lines) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    const key = m[1];
    let val = m[2];
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
    if (!process.env[key]) process.env[key] = val;
  }
}

const app = express();
app.disable('x-powered-by');
const PORT = process.env.PORT || 3000;
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'db.json');
const ENGINE_V3_STATE_PATH = path.join(__dirname, 'engine-v3-state.json');
// Modalità fondi reali: nessun saldo regalato. Impostabile via .env solo per test locali.
const STARTING_BALANCE_SATS = Math.max(0, Number(process.env.STARTING_BALANCE_SATS) || 0);
const CURRENCY = 'sats';
const SESSION_TTL_HOURS = 24 * 30; // 30 giorni
const MIN_BET_SATS = 1;
const MIN_DEPOSIT_SATS = 1;
const HOUSE_MARGIN = 0.07; // margine quote interne pre-match
const LIVE_HOUSE_MARGIN = 0.09; // margine quote interne live
const CASHOUT_SPREAD = 0.06; // spread sul valore equo corrente del cash-out
const MAX_EVENT_EXPOSURE_SATS = Math.max(1, Number(process.env.MAX_EVENT_EXPOSURE_SATS) || 500000);
const MAX_GLOBAL_EXPOSURE_SATS = Math.max(1, Number(process.env.MAX_GLOBAL_EXPOSURE_SATS) || 5000000);
const MAX_EVENTS_PER_SPORT_SYNC = 300;
const FLASHSCORE_FEED_BASE = 'https://500.flashscore.ninja/700/x/feed/';
const FLASHSCORE_FEED_SIGN = 'SW9D1eZo';

const LNBITS_URL = (process.env.LNBITS_URL || '').replace(/\/+$/, '');
const LNBITS_ADMIN_KEY = process.env.LNBITS_ADMIN_KEY || '';
const LNBITS_ENABLED = !!(LNBITS_URL && LNBITS_ADMIN_KEY);

const BLINK_API_KEY = process.env.BLINK_API_KEY || process.env.BLINK_TOKEN || '';
const BLINK_API_URL = (process.env.BLINK_API_URL || 'https://api.blink.sv/graphql').trim();
const BLINK_WALLET_ID_ENV = (process.env.BLINK_WALLET_ID || '').trim();
const BLINK_ENABLED = !!BLINK_API_KEY;

const COINOS_URL = (process.env.COINOS_URL || 'https://coinos.io').replace(/\/+$/, '');
const COINOS_TOKEN = process.env.COINOS_TOKEN || '';
const COINOS_ENABLED = !!COINOS_TOKEN;

const LIGHTNING_PROVIDER = (process.env.LIGHTNING_PROVIDER || '').trim().toLowerCase()
  || (COINOS_ENABLED ? 'coinos' : (BLINK_ENABLED ? 'blink' : (LNBITS_ENABLED ? 'lnbits' : '')));
const LIGHTNING_ENABLED = (LIGHTNING_PROVIDER === 'coinos' && COINOS_ENABLED)
  || (LIGHTNING_PROVIDER === 'blink' && BLINK_ENABLED)
  || (LIGHTNING_PROVIDER === 'lnbits' && LNBITS_ENABLED);

app.use(express.json({ limit: '200kb' }));
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  next();
});
app.use(express.static(path.join(__dirname, 'public')));

// ---------- tiny JSON "db" ----------
function loadDb() {
  if (!fs.existsSync(DB_PATH)) {
    const initial = { users: [], sessions: [], events: [], bets: [], deposits: [], withdrawals: [], slips: [] };
    fs.writeFileSync(DB_PATH, JSON.stringify(initial, null, 2));
    return initial;
  }
  const raw = fs.readFileSync(DB_PATH, 'utf-8').replace(/^\uFEFF/, '');
  const db = JSON.parse(raw);
  db.deposits ||= [];
  db.withdrawals ||= [];
  db.slips ||= [];
  return db;
}

function saveDb(db) {
  const tmp = `${DB_PATH}.${process.pid}.tmp`;
  const fd = fs.openSync(tmp, 'w', 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(db));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, DB_PATH);
}
// Rilegge, modifica e salva senza await in mezzo: da usare dopo ogni chiamata di rete.
function mutateDb(fn) {
  const db = loadDb();
  const result = fn(db);
  saveDb(db);
  return result;
}

// Amministratori: ID utente (non username) separati da virgola in ADMIN_USER_IDS.
const ADMIN_IDS = new Set(String(process.env.ADMIN_USER_IDS || '').split(',').map((x) => x.trim()).filter(Boolean));
function adminOnly(req, res, next) {
  if (!ADMIN_IDS.has(req.user.id)) return res.status(403).json({ error: 'Operazione riservata all\'amministratore' });
  next();
}
// Si scommette solo su eventi di sistema o creati da un amministratore.
function isHouseEvent(event) {
  return event.createdBy === 'system' || ADMIN_IDS.has(event.createdBy);
}
// Il sync automatico è lento (più fetch): non deve sovrascrivere registrazioni,
// puntate o wallet creati nel frattempo dalle richieste degli utenti.
function saveSyncDb(db) {
  const latest = loadDb();
  // Il file è la fonte di verità per saldi e wallet: depositi/prelievi arrivati
  // durante il sync non devono essere sovrascritti. Gli stati delle giocate
  // liquidate dal sync vengono conservati; il relativo credito è applicato dopo.
  const memBets = new Map((db.bets || []).map((b) => [b.id, b]));
  db.bets = (latest.bets || []).map((b) => {
    const m = memBets.get(b.id);
    if (m && b.status === 'pending' && m.status !== 'pending') {
      return { ...b, status: m.status, settledAt: m.settledAt, settlement: m.settlement };
    }
    return b;
  });
  const memEvents = new Map((db.events || []).map((e) => [e.id, e]));
  for (const ev of latest.events || []) {
    const mem = memEvents.get(ev.id);
    if (!mem) {
      if (ev.createdBy !== 'system') memEvents.set(ev.id, ev);
    } else if ((ev.status === 'settled' || ev.status === 'cancelled') && mem.status !== ev.status) {
      memEvents.set(ev.id, ev);
    }
  }
  db.events = [...memEvents.values()];
  db.users = latest.users || [];
  db.sessions = latest.sessions || [];
  db.deposits = latest.deposits || [];
  db.withdrawals = latest.withdrawals || [];
  db.slips = latest.slips || [];
  saveDb(db);
}

function uid(prefix = '') {
  return prefix + crypto.randomUUID();
}

function nowIso() {
  return new Date().toISOString();
}

function round2(n) {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

function sats(n) {
  return Math.max(0, Math.round(Number(n) || 0));
}

async function lnbits(pathname, options = {}) {
  if (!LNBITS_ENABLED) throw new Error('LNbits non configurato');
  const res = await fetch(`${LNBITS_URL}${pathname}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      'X-Api-Key': LNBITS_ADMIN_KEY,
      ...(options.headers || {}),
    },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.detail || data.message || `LNbits errore ${res.status}`);
  return data;
}

// ---------- Blink (real Lightning) ----------
let blinkBtcWalletIdCache = BLINK_WALLET_ID_ENV || null;

async function blinkGraphQL(query, variables = {}) {
  if (!BLINK_ENABLED) throw new Error('Blink non configurato');
  const res = await fetch(BLINK_API_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-API-KEY': BLINK_API_KEY,
    },
    body: JSON.stringify({ query, variables }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.errors?.[0]?.message || `Blink errore ${res.status}`);
  if (Array.isArray(data.errors) && data.errors.length) {
    throw new Error(data.errors[0].message || 'Errore Blink');
  }
  return data.data;
}

async function getBlinkBtcWalletId() {
  if (blinkBtcWalletIdCache) return blinkBtcWalletIdCache;
  const data = await blinkGraphQL(`query Me { me { defaultAccount { wallets { id walletCurrency balance } } } }`);
  const wallets = data?.me?.defaultAccount?.wallets || [];
  const btc = wallets.find((w) => w.walletCurrency === 'BTC') || wallets[0];
  if (!btc?.id) throw new Error('Wallet BTC Blink non trovato');
  blinkBtcWalletIdCache = btc.id;
  return blinkBtcWalletIdCache;
}

// ---------- Coinos (real Lightning, web) ----------
async function coinos(pathname, options = {}) {
  if (!COINOS_ENABLED) throw new Error('Coinos non configurato');
  const res = await fetch(`${COINOS_URL}/api${pathname}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      'Accept': 'application/json',
      'Authorization': `Bearer ${COINOS_TOKEN}`,
      'User-Agent': 'tokenbet/1.0',
      ...(options.headers || {}),
    },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `Coinos errore ${res.status}`);
  return data;
}

async function createLightningInvoice(amountSats, memo) {
  if (LIGHTNING_PROVIDER === 'coinos') {
    const data = await coinos('/invoice', {
      method: 'POST',
      body: JSON.stringify({ invoice: { amount: Number(amountSats), type: 'lightning', memo: String(memo || 'Deposito').slice(0, 200) } }),
    });
    const inv = data?.hash ? data : (data?.invoice || data);
    if (!inv?.text) throw new Error('Invoice Coinos non creata');
    return { paymentHash: inv.hash || inv.text, paymentRequest: inv.text, provider: 'coinos' };
  }
  if (LIGHTNING_PROVIDER === 'blink') {
    const walletId = await getBlinkBtcWalletId();
    const data = await blinkGraphQL(
      `mutation LnInvoiceCreate($input: LnInvoiceCreateInput!) {
        lnInvoiceCreate(input: $input) {
          invoice { paymentRequest paymentHash paymentSecret satoshis }
          errors { message }
        }
      }`,
      { input: { walletId, amount: Number(amountSats), memo: String(memo || 'Deposito').slice(0, 200) } }
    );
    const err = data?.lnInvoiceCreate?.errors?.[0]?.message;
    if (err) throw new Error(err);
    const inv = data?.lnInvoiceCreate?.invoice;
    if (!inv?.paymentRequest) throw new Error('Invoice Blink non creata');
    return { paymentHash: inv.paymentHash, paymentRequest: inv.paymentRequest, provider: 'blink' };
  }
  // lnbits
  const data = await lnbits('/api/v1/payments', {
    method: 'POST',
    body: JSON.stringify({ out: false, amount: Number(amountSats), memo: String(memo || 'Deposito').slice(0, 200) }),
  });
  return { paymentHash: data.payment_hash || data.checking_id, paymentRequest: data.payment_request || data.bolt11, provider: 'lnbits' };
}

async function checkLightningInvoice(paymentHash, deposit = null) {
  if (LIGHTNING_PROVIDER === 'coinos') {
    const data = await coinos(`/invoice/${encodeURIComponent(paymentHash)}`, { method: 'GET' });
    const inv = data?.hash ? data : (data?.invoice || data);
    const received = Number(inv?.received || 0);
    const amount = Number(inv?.amount || 0);
    const isOnchain = (deposit?.type === 'bitcoin') || inv?.type === 'bitcoin';
    if (isOnchain) {
      const alreadyCredited = sats(deposit?.creditedSats || 0);
      const delta = Math.max(0, Math.floor(received - alreadyCredited));
      return { paid: delta > 0, status: received > 0 ? 'RECEIVED' : 'PENDING', receivedSats: Math.floor(received), creditAmount: delta, raw: inv };
    }
    const paid = received > 0 && (amount <= 0 || received >= amount);
    return { paid, status: paid ? 'PAID' : 'PENDING', receivedSats: Math.floor(received), creditAmount: paid ? (amount || received) : 0, raw: inv };
  }
  if (LIGHTNING_PROVIDER === 'blink') {
    const data = await blinkGraphQL(
      `query LnInvoicePaymentStatusByHash($input: LnInvoicePaymentStatusByHashInput!) {
        lnInvoicePaymentStatusByHash(input: $input) { status }
      }`,
      { input: { paymentHash } }
    );
    const status = data?.lnInvoicePaymentStatusByHash?.status;
    return { paid: status === 'PAID', status: status || 'UNKNOWN' };
  }
  const data = await lnbits(`/api/v1/payments/${encodeURIComponent(paymentHash)}`, { method: 'GET' });
  const paid = !!(data.paid ?? data.preimage ?? (data.status === 'success'));
  return { paid, status: paid ? 'PAID' : 'PENDING', raw: data };
}

async function payLightningInvoice(bolt11) {
  if (LIGHTNING_PROVIDER === 'coinos') {
    const data = await coinos('/payments', { method: 'POST', body: JSON.stringify({ payreq: String(bolt11).trim() }) });
    // coinos returns payment object; treat as success if no error thrown
    return { status: 'SUCCESS', provider: 'coinos', raw: data };
  }
  if (LIGHTNING_PROVIDER === 'blink') {
    const walletId = await getBlinkBtcWalletId();
    const data = await blinkGraphQL(
      `mutation LnInvoicePaymentSend($input: LnInvoicePaymentInput!) {
        lnInvoicePaymentSend(input: $input) { status errors { message code path } }
      }`,
      { input: { walletId, paymentRequest: String(bolt11).trim() } }
    );
    const err = data?.lnInvoicePaymentSend?.errors?.[0]?.message;
    if (err) throw new Error(err);
    const status = data?.lnInvoicePaymentSend?.status;
    if (status !== 'SUCCESS' && status !== 'PENDING') throw new Error(`Pagamento Blink stato: ${status || 'sconosciuto'}`);
    return { status, provider: 'blink' };
  }
  const data = await lnbits('/api/v1/payments', {
    method: 'POST',
    body: JSON.stringify({ out: true, bolt11: String(bolt11).trim() }),
  });
  return { status: data?.payment_hash ? 'SUCCESS' : 'OK', provider: 'lnbits', raw: data };
}

// ---------- real events (TheRundown public odds, no key) ----------
// IDs verificati dalla lista ufficiale TheRundown: https://therundown.io/api/v2/sports
const LEAGUES = [
  { key: 'foot-ncaa',   sport: 'football',   rundownSportId: 1,  label: 'NCAA Football', country: 'USA' },
  { key: 'foot-nfl',    sport: 'football',   rundownSportId: 2,  label: 'NFL', country: 'USA' },
  { key: 'base-mlb',    sport: 'baseball',   rundownSportId: 3,  label: 'MLB', country: 'USA' },
  { key: 'basket-nba',  sport: 'basketball', rundownSportId: 4,  label: 'NBA', country: 'USA' },
  { key: 'basket-ncaa', sport: 'basketball', rundownSportId: 5,  label: 'NCAA Basketball', country: 'USA' },
  { key: 'hockey-nhl',  sport: 'hockey',     rundownSportId: 6,  label: 'NHL', country: 'USA/Canada' },
  { key: 'combat-ufc',  sport: 'combat',     rundownSportId: 7,  label: 'UFC/MMA', country: 'Mondo' },
  { key: 'basket-wnba', sport: 'basketball', rundownSportId: 8,  label: 'WNBA', country: 'USA' },
  { key: 'soccer-mls',  sport: 'soccer',     rundownSportId: 10, label: 'MLS', country: 'USA' },
  { key: 'soccer-eng1', sport: 'soccer',     rundownSportId: 11, label: 'Premier League', country: 'Inghilterra' },
  { key: 'soccer-fra1', sport: 'soccer',     rundownSportId: 12, label: 'Ligue 1', country: 'Francia' },
  { key: 'soccer-ger1', sport: 'soccer',     rundownSportId: 13, label: 'Bundesliga', country: 'Germania' },
  { key: 'soccer-esp1', sport: 'soccer',     rundownSportId: 14, label: 'La Liga', country: 'Spagna' },
  { key: 'soccer-ita1', sport: 'soccer',     rundownSportId: 15, label: 'Serie A', country: 'Italia' },
  { key: 'soccer-ucl',  sport: 'soccer',     rundownSportId: 16, label: 'Champions League', country: 'Europa' },
  { key: 'soccer-uropa',sport: 'soccer',     rundownSportId: 17, label: 'Europa League', country: 'Europa' },
  { key: 'soccer-fifa', sport: 'soccer',     rundownSportId: 18, label: 'FIFA / Nazionali', country: 'Mondo' },
  { key: 'soccer-jpn1', sport: 'soccer',     rundownSportId: 19, label: 'J1 League', country: 'Giappone' },
  { key: 'cricket-ipl', sport: 'cricket',    rundownSportId: 20, label: 'IPL', country: 'India' },
  { key: 'cricket-t20', sport: 'cricket',    rundownSportId: 21, label: 'T20 Cricket', country: 'Mondo' },
  { key: 'soccer-uelf', sport: 'soccer',     rundownSportId: 33, label: 'UEFA Europa Conference', country: 'Europa' },
  { key: 'soccer-lmx',  sport: 'soccer',     rundownSportId: 34, label: 'Liga MX', country: 'Messico' },
  { key: 'tennis-atp',  sport: 'tennis',     rundownSportId: 38, label: 'ATP Tennis', country: 'Mondo' },
  { key: 'tennis-wta',  sport: 'tennis',     rundownSportId: 39, label: 'WTA Tennis', country: 'Mondo' },
  { key: 'soccer-copr', sport: 'soccer',     rundownSportId: 44, label: 'Copa del Rey', country: 'Spagna' },
  { key: 'soccer-coupe',sport: 'soccer',     rundownSportId: 45, label: 'Coupe de France', country: 'Francia' },
];

﻿// ---------- free live scores (ESPN public scoreboard) ----------
const ESPN_LEAGUES = [
  { key: 'eng1', path: 'soccer/eng.1', label: 'Premier League', sport: 'soccer', country: 'Inghilterra' },
  { key: 'eng2', path: 'soccer/eng.2', label: 'Championship', sport: 'soccer', country: 'Inghilterra' },
  { key: 'eng3', path: 'soccer/eng.3', label: 'League One', sport: 'soccer', country: 'Inghilterra' },
  { key: 'ita1', path: 'soccer/ita.1', label: 'Serie A', sport: 'soccer', country: 'Italia' },
  { key: 'ita2', path: 'soccer/ita.2', label: 'Serie B', sport: 'soccer', country: 'Italia' },
  { key: 'esp1', path: 'soccer/esp.1', label: 'La Liga', sport: 'soccer', country: 'Spagna' },
  { key: 'esp2', path: 'soccer/esp.2', label: 'Segunda Division', sport: 'soccer', country: 'Spagna' },
  { key: 'ger1', path: 'soccer/ger.1', label: 'Bundesliga', sport: 'soccer', country: 'Germania' },
  { key: 'ger2', path: 'soccer/ger.2', label: '2. Bundesliga', sport: 'soccer', country: 'Germania' },
  { key: 'fra1', path: 'soccer/fra.1', label: 'Ligue 1', sport: 'soccer', country: 'Francia' },
  { key: 'fra2', path: 'soccer/fra.2', label: 'Ligue 2', sport: 'soccer', country: 'Francia' },
  { key: 'ned1', path: 'soccer/ned.1', label: 'Eredivisie', sport: 'soccer', country: 'Olanda' },
  { key: 'por1', path: 'soccer/por.1', label: 'Primeira Liga', sport: 'soccer', country: 'Portogallo' },
  { key: 'bel1', path: 'soccer/bel.1', label: 'Pro League', sport: 'soccer', country: 'Belgio' },
  { key: 'tur1', path: 'soccer/tur.1', label: 'Super Lig', sport: 'soccer', country: 'Turchia' },
  { key: 'gre1', path: 'soccer/gre.1', label: 'Super League Greece', sport: 'soccer', country: 'Grecia' },
  { key: 'sco1', path: 'soccer/sco.1', label: 'Scottish Premiership', sport: 'soccer', country: 'Scozia' },
  { key: 'den1', path: 'soccer/den.1', label: 'Superliga', sport: 'soccer', country: 'Danimarca' },
  { key: 'swe1', path: 'soccer/swe.1', label: 'Allsvenskan', sport: 'soccer', country: 'Svezia' },
  { key: 'nor1', path: 'soccer/nor.1', label: 'Eliteserien', sport: 'soccer', country: 'Norvegia' },
  { key: 'aut1', path: 'soccer/Aut.1', label: 'Bundesliga Austria', sport: 'soccer', country: 'Austria' },
  { key: 'bra1', path: 'soccer/bra.1', label: 'Brasileirao', sport: 'soccer', country: 'Brasile' },
  { key: 'arg1', path: 'soccer/arg.1', label: 'Liga Argentina', sport: 'soccer', country: 'Argentina' },
  { key: 'mex1', path: 'soccer/mex.1', label: 'Liga MX', sport: 'soccer', country: 'Messico' },
  { key: 'usa1', path: 'soccer/usa.1', label: 'MLS', sport: 'soccer', country: 'USA' },
  { key: 'jpn1', path: 'soccer/jpn.1', label: 'J1 League', sport: 'soccer', country: 'Giappone' },
  { key: 'aus1', path: 'soccer/aus.1', label: 'A-League', sport: 'soccer', country: 'Australia' },
  { key: 'ucl', path: 'soccer/uefa.champions', label: 'Champions League', sport: 'soccer', country: 'Europa' },
  { key: 'uel', path: 'soccer/uefa.europa', label: 'Europa League', sport: 'soccer', country: 'Europa' },
  { key: 'uecl', path: 'soccer/uefa.europa.conf', label: 'Conference League', sport: 'soccer', country: 'Europa' },
  { key: 'fifaworld', path: 'soccer/fifa.world', label: 'FIFA / Nazionali', sport: 'soccer', country: 'Mondo' },
  { key: 'fifafriendly', path: 'soccer/fifa.friendly', label: 'Amichevoli FIFA', sport: 'soccer', country: 'Mondo' },
  { key: 'engcup', path: 'soccer/eng.league_cup', label: 'EFL Cup', sport: 'soccer', country: 'Inghilterra' },
  { key: 'espcop', path: 'soccer/esp.copa_del_rey', label: 'Copa del Rey', sport: 'soccer', country: 'Spagna' },
  { key: 'itacop', path: 'soccer/ita.coppa_italia', label: 'Coppa Italia', sport: 'soccer', country: 'Italia' },
  { key: 'nba', path: 'basketball/nba', label: 'NBA', sport: 'basketball', country: 'USA' },
  { key: 'wnba', path: 'basketball/wnba', label: 'WNBA', sport: 'basketball', country: 'USA' },
  { key: 'ncaab', path: 'basketball/mens-college-basketball', label: 'NCAA Basketball', sport: 'basketball', country: 'USA' },
  { key: 'nfl', path: 'football/nfl', label: 'NFL', sport: 'football', country: 'USA' },
  { key: 'ncaaf', path: 'football/college-football', label: 'NCAA Football', sport: 'football', country: 'USA' },
  { key: 'nhl', path: 'hockey/nhl', label: 'NHL', sport: 'hockey', country: 'USA/Canada' },
  { key: 'mlb', path: 'baseball/mlb', label: 'MLB', sport: 'baseball', country: 'USA' },
];

function normTeamName(name) {
  return String(name || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\b(fc|afc|sc|ac|cd|ss|ssc|us|calc|calcio|united|city|club|de|la|the)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
function makeMatchKey(home, away, date) {
  const d = date ? String(date).slice(0, 10) : 'nodate';
  const a = normTeamName(home);
  const b = normTeamName(away);
  if (!a || !b) return null;
  return [a, b].sort().join('|') + '@' + d;
}

function makeInternalOdds(labels) {
  // No synthetic/uniform fallback prices: the pricing engine must calculate them.
  return labels.map((label) => ({ label, odds: null }));
}
function ensureInternalOdds(_event) {
  // Deliberately disabled. Missing odds must remain unavailable until a model prices them.
  return false;
}

// ---------- Internal pricing engine (sportsbook proprietario) ----------
// I feed esterni forniscono solo dati (eventi, punteggi, minuto). Le quote
// mostrate e pagate sono sempre generhere da qui.
const PRICING_VERSION = 2;
const HOME_ADVANTAGE = 0.18;

function round4(n) {
  return Math.round((n + Number.EPSILON) * 10000) / 10000;
}
function isDrawLabel(label) {
  return /pareggio|\bdraw\b|^x$/i.test(String(label || '').trim());
}
function computeEventStatusSafe(event) {
  return computeEventStatus(event);
}
function isLiveEvent(event) {
  return !!(event && (event.isLive || computeEventStatusSafe(event) === 'live'));
}
function parseClockNumber(v) {
  const m = String(v || '').match(/(\d{1,3})/);
  return m ? Number(m[1]) : null;
}
function progressOf(event) {
  const ls = event.liveScore || {};
  const sport = event.sport || '';
  const period = Number(ls.period) || 0;
  const clock = parseClockNumber(ls.clock);
  if (period > 0) {
    if (sport === 'basketball') {
      return Math.min(0.98, Math.max(0.1, ((period - 1) + (clock != null ? Math.min(1, clock / 12) : 0.5)) / 4));
    }
    if (sport === 'football' || sport === 'american_football') {
      return Math.min(0.98, Math.max(0.1, ((period - 1) + (clock != null ? Math.min(1, clock / 15) : 0.5)) / 4));
    }
    if (sport === 'hockey') return Math.min(0.98, Math.max(0.1, ((period - 1) + 0.5) / 3));
  }
  if (clock != null) {
    if (sport === 'basketball') return Math.min(0.98, Math.max(0.05, clock / 48));
    if (sport === 'football' || sport === 'american_football' || sport === 'hockey') return Math.min(0.98, Math.max(0.05, clock / 60));
    if (sport === 'tennis' || sport === 'table_tennis') return Math.min(0.98, Math.max(0.15, clock / 5));
    if (sport === 'darts') return Math.min(0.98, Math.max(0.15, clock / 10));
    return Math.min(0.98, Math.max(0.05, clock / 90));
  }
  const h = Number(ls.home), a = Number(ls.away);
  if (Number.isFinite(h) && Number.isFinite(a)) {
    const played = h + a;
    if (sport === 'basketball') return Math.min(0.9, played / 140);
    if (sport === 'tennis' || sport === 'table_tennis') return Math.min(0.9, played / 7);
    if (sport === 'darts') return Math.min(0.9, played / 12);
    return Math.min(0.9, played / 4);
  }
  return 0;
}
function scoreEdge(event) {
  const ls = event.liveScore || {};
  let h = Number(ls.home), a = Number(ls.away);
  if (!Number.isFinite(h) || !Number.isFinite(a)) {
    const m = String(ls.raw || '').match(/(\d+)\s*[-:]\s*(\d+)/);
    if (m) { h = Number(m[1]); a = Number(m[2]); }
  }
  if (!Number.isFinite(h) || !Number.isFinite(a)) return 0;
  const sport = event.sport || '';
  let k = 0.75; // gol / set / leg
  if (sport === 'basketball') k = 0.045;
  else if (sport === 'football' || sport === 'american_football' || sport === 'rugby') k = 0.09;
  else if (sport === 'hockey') k = 0.4;
  else if (sport === 'darts') k = 0.55;
  else if (sport === 'tennis' || sport === 'table_tennis') k = 0.95;
  return Math.max(-3, Math.min(3, (h - a) * k));
}
function logistic(z) {
  return 1 / (1 + Math.exp(-Math.max(-12, Math.min(12, z))));
}
function buildStrengthTable(db) {
  const table = new Map();
  const bump = (sport, name, kind) => {
    const key = normTeamName(name);
    if (!key) return;
    const id = (sport || '') + '|' + key;
    const rec = table.get(id) || { w: 0, l: 0, d: 0 };
    rec[kind]++;
    table.set(id, rec);
  };
  for (const ev of (db?.events || [])) {
    const outs = ev.outcomes || [];
    if (outs.length < 2) continue;
    let idx = outs.findIndex((o) => o.id === ev.winningOutcomeId);
    // I feed sportivi chiudono gli eventi senza passare dal nostro settlement:
    // usiamo il risultato finale come segnale storico di forza.
    if (idx < 0 && (ev.status === 'closed' || ev.status === 'settled' || ev.settledAt)) {
      const ls = ev.liveScore || {};
      let h = Number(ls.home), a = Number(ls.away);
      if (!Number.isFinite(h) || !Number.isFinite(a)) {
        const m = String(ls.raw || '').match(/(\d+)\s*[-:]\s*(\d+)/);
        if (m) { h = Number(m[1]); a = Number(m[2]); }
      }
      if (Number.isFinite(h) && Number.isFinite(a)) {
        if (h > a) idx = 0;
        else if (a > h) idx = outs.length - 1;
        else idx = outs.findIndex((o) => isDrawLabel(o.label));
      }
    }
    if (idx < 0) continue;
    const home = ev.meta?.home || outs[0]?.label;
    const away = ev.meta?.away || outs[outs.length - 1]?.label;
    if (!home || !away) continue;
    if (idx === 0) { bump(ev.sport, home, 'w'); bump(ev.sport, away, 'l'); }
    else if (idx === outs.length - 1) { bump(ev.sport, away, 'w'); bump(ev.sport, home, 'l'); }
    else { bump(ev.sport, home, 'd'); bump(ev.sport, away, 'd'); }
  }
  return table;
}
// Prior determinativo usato finché non abbiamo abbastanza storico reale sulla squadra.
// Non usa quote di mercato: è solo un'identità stabile del modello.
function priorRating(name, sport) {
  const key = normTeamName(name);
  if (!key) return 0;
  const hash = crypto.createHash('sha1').update((sport || '') + '|' + key).digest();
  return ((hash.readUInt32BE(0) / 0xffffffff) - 0.5) * 0.5;
}
function strengthOf(table, name, sport) {
  const key = normTeamName(name);
  if (!key) return 0;
  const rec = table.get((sport || '') + '|' + key);
  const n = rec ? rec.w + rec.l + rec.d : 0;
  if (n < 2) return priorRating(name, sport); // shrinkage: poche partite non muovono il modello
  const rate = (rec.w + 0.5 * rec.d) / n;
  const historical = (rate - 0.5) * 2.2;
  const prior = priorRating(name, sport);
  const weight = Math.min(0.85, n / 12);
  return Math.max(-0.55, Math.min(0.55, historical * weight + prior * (1 - weight)));
}
function fairProbabilities(event, db, table) {
  const outs = Array.isArray(event?.outcomes) ? event.outcomes : [];
  const n = outs.length;
  if (n < 2) return [];
  table = table || buildStrengthTable(db || { events: [] });
  const home = event.meta?.home || outs[0]?.label;
  const away = event.meta?.away || outs[n - 1]?.label;
  const live = isLiveEvent(event);
  const progress = live ? progressOf(event) : 0;
  const edge = live ? scoreEdge(event) : 0;
  const strengthDiff = strengthOf(table, home, event.sport) - strengthOf(table, away, event.sport);
  const diff = strengthDiff + HOME_ADVANTAGE + edge * (0.45 + 0.55 * progress);
  const homeWin = logistic(diff * 1.45);
  const drawIdx = outs.findIndex((o) => isDrawLabel(o.label));

  if (n === 3 && drawIdx >= 0) {
    let draw = 0.25 * (1 - Math.min(0.85, Math.abs(strengthDiff) * 0.5)) * (1 - (live ? 0.65 * progress : 0));
    if (Math.abs(edge) > 0) draw *= Math.max(0.08, 1 - Math.abs(edge) * 0.6);
    draw = Math.max(0.04, Math.min(0.42, draw));
    const scale = 1 - draw;
    const p = [0, 0, 0];
    const others = [0, 1, 2].filter((i) => i !== drawIdx);
    p[drawIdx] = draw;
    p[others[0]] = homeWin * scale;
    p[others[1]] = (1 - homeWin) * scale;
    return p;
  }
  if (n === 2) return [homeWin, 1 - homeWin];

  // Esiti multipli generici: prior decrescente + segnale di forza
  const weights = outs.map((_, i) => Math.exp(-0.15 * i));
  const shift = Math.max(-0.5, Math.min(0.5, diff * 0.3));
  weights[0] *= Math.exp(shift);
  weights[n - 1] *= Math.exp(-shift);
  const total = weights.reduce((a, b) => a + b, 0) || 1;
  return weights.map((w) => w / total);
}
// ---------- Mercati scommettibili (tutti prezzati dal motore interno) ----------
function poissonCdf(k, lambda) {
  let sum = Math.exp(-Math.max(0.01, lambda));
  let term = sum;
  for (let i = 1; i <= k; i++) { term *= lambda / i; sum += term; }
  return Math.min(1, Math.max(0, sum));
}
// Base e dispersione calibrate sui risultati finali reali dei feed per sport.
// Linee e scale non rispettano la scala dei punteggi => code Poisson saturate
// (probabilita' 0.0005 / 0.9995, quote 1.01 / 100) e prezzi sfruttabili.
function marketLines(event) {
  switch (event.sport) {
    case 'basketball': {
      const nba = /^nba$/i.test(String(event.category || '').trim());
      return nba
        ? { ou: [190.5, 205.5, 220.5, 235.5, 250.5], ah: [4.5, 8.5, 12.5, 16.5], total: 220, std: 20, diffScale: 0.13 }
        : { ou: [128.5, 143.5, 158.5, 173.5, 188.5], ah: [4.5, 8.5, 12.5, 16.5], total: 158, std: 18, diffScale: 0.14 };
    }
    case 'football': case 'american_football':
      return { ou: [31.5, 37.5, 43.5, 49.5, 55.5], ah: [3.5, 7.5, 10.5, 14.5], total: 44, std: 13, diffScale: 0.11 };
    case 'hockey':
      return { ou: [3.5, 4.5, 5.5, 6.5, 7.5], ah: [1.5, 2.5, 3.5], total: 5.9, std: 2.8, diffScale: 0.42 };
    case 'tennis': case 'table_tennis':
      return { ou: [1.5, 2.5, 3.5, 4.5], ah: [1.5, 2.5], total: 3.1, std: 1.3, diffScale: 0.7 };
    case 'darts': case 'snooker':
      return { ou: [2.5, 3.5, 4.5, 5.5, 6.5], ah: [1.5, 2.5], total: 4.3, std: 2.3, diffScale: 0.6 };
    case 'volleyball':
      return { ou: [0.5, 1.5, 2.5, 3.5, 4.5], ah: [0.5, 1.5, 2.5], total: 2.6, std: 0.9, diffScale: 0.85 };
    case 'rugby':
      return { ou: [35.5, 43.5, 51.5, 59.5, 67.5], ah: [6.5, 10.5, 14.5, 18.5], total: 51, std: 17, diffScale: 0.09 };
    case 'handball':
      return { ou: [46.5, 52.5, 58.5, 64.5, 70.5], ah: [2.5, 4.5, 6.5, 8.5], total: 58, std: 8, diffScale: 0.25 };
    case 'baseball':
      return { ou: [7.5, 8.5, 9.5, 10.5, 11.5, 12.5], ah: [1.5, 2.5, 3.5], total: 10.5, std: 4.5, diffScale: 0.24 };
    case 'cricket':
      return { ou: [210.5, 240.5, 270.5, 300.5, 330.5], ah: [20.5, 40.5, 60.5, 80.5], total: 270, std: 85, diffScale: 0.02 };
    case 'soccer': default:
      return { ou: [0.5, 1.5, 2.5, 3.5, 4.5], ah: [0.5, 1.5, 2.5], total: 2.9, std: 2.0, diffScale: 1.2 };
  }
}
// Coda logistica con overdispersione: evita probabilita' estreme da Poisson
// su distribuzioni di punteggi che hanno varianza maggiore della media.
function overUnderProb(line, total, std) {
  const s = Math.max(0.6, Number(std) || Math.sqrt(Math.max(0.5, total)) * 1.3);
  const z = (Number(total) - Number(line)) / s * 1.7;
  return Math.max(0.05, Math.min(0.95, 1 / (1 + Math.exp(-z))));
}
function expectedTotal(event, base, progress) {
  const ls = event?.liveScore || {};
  if (ls.home == null || ls.away == null || ls.home === '' || ls.away === '') return base;
  const h = Number(ls.home), a = Number(ls.away);
  if (!Number.isFinite(h) || !Number.isFinite(a)) return base;
  const current = h + a;
  if (current <= 0 || progress <= 0) return base;
  return Math.max(current, Math.min(base * 1.8, current / Math.max(0.15, progress)));
}
function priceMarketOutcomes(event, key, name, defs, margin) {
  // Ogni linea (es. Over/Under 2.5) ha probabilità che sommano a 1:
  // normalizziamo SOLO dentro il gruppo/linea, poi applichiamo il margine sul book.
  const groupSums = new Map();
  for (const d of defs) {
    const g = d.group || 'all';
    groupSums.set(g, (groupSums.get(g) || 0) + Math.max(0.0001, Number(d.p) || 0));
  }
  const probs = defs.map((d) => {
    const g = d.group || 'all';
    return Math.max(0.0005, (Math.max(0.0001, Number(d.p) || 0) / (groupSums.get(g) || 1)));
  });
  const groupSums2 = new Map();
  probs.forEach((p, i) => { const g = defs[i].group || 'all'; groupSums2.set(g, (groupSums2.get(g) || 0) + p); });
  const normProbs = probs.map((p, i) => p / (groupSums2.get(defs[i].group || 'all') || 1));

  // pricing per gruppo con target overround = 1+margin
  const target = 1 + margin;
  const q = normProbs.map((p) => p * target);
  const byGroup = new Map();
  q.forEach((_, i) => { const g = defs[i].group || 'all'; if (!byGroup.has(g)) byGroup.set(g, []); byGroup.get(g).push(i); });

  for (const idxs of byGroup.values()) {
    const minQ = 0.01;            // max odds 100
    const maxQ = 1 / 1.01;        // min odds 1.01
    let qs = idxs.map((i) => q[i]);
    for (let iter = 0; iter < 8; iter++) {
      const sum = qs.reduce((a, b) => a + b, 0) || 1;
      qs = qs.map((v) => v * (target / sum));
      let excess = 0;
      qs = qs.map((v) => {
        if (v > maxQ) { excess += v - maxQ; return maxQ; }
        if (v < minQ) { excess += v - minQ; return minQ; }
        return v;
      });
      const capped = qs.map((v) => v >= maxQ - 1e-9 || v <= minQ + 1e-9);
      const freeIdx = qs.map((_, j) => j).filter((j) => !capped[j]);
      if (Math.abs(excess) < 1e-9 || freeIdx.length === 0) break;
      const freeSum = freeIdx.reduce((a, j) => a + qs[j], 0) || freeIdx.length;
      for (const j of freeIdx) qs[j] += excess * (qs[j] / freeSum);
    }
    const sum = qs.reduce((a, b) => a + b, 0) || 1;
    qs = qs.map((v) => v * (target / sum));
    idxs.forEach((i, j) => { q[i] = qs[j]; });
  }

  const base = 'mo_' + (event.id || event.externalId) + '_' + key;
  return {
    id: 'mk_' + (event.id || event.externalId) + '_' + key,
    key,
    name,
    outcomes: defs.map((d, i) => {
      const p = normProbs[i];
      const qi = Math.min(1 / 1.01, Math.max(0.01, q[i]));
      const odds = round2(Math.max(1.01, 1 / qi));
      return {
        id: base + '_' + (d.slug || ('o' + (i + 1))),
        label: d.label,
        odds,
        probability: round4(p),
        fairOdds: round2(1 / p),
        meta: d.meta || null,
      };
    }),
  };
}
function buildMarkets(event, mainProbs, margin, model) {
  const outs = event.outcomes || [];
  const home = event.meta?.home || outs[0]?.label || 'Casa';
  const away = event.meta?.away || outs[outs.length - 1]?.label || 'Ospite';
  const hasDraw = outs.length === 3 && outs.some((o) => isDrawLabel(o.label));
  const drawIdx = outs.findIndex((o) => isDrawLabel(o.label));
  const others = [0, 1, 2].filter((i) => i !== drawIdx);
  const pHome = hasDraw ? mainProbs[others[0]] : mainProbs[0];
  const pAway = hasDraw ? mainProbs[others[1]] : mainProbs[1];
  const pDraw = hasDraw ? mainProbs[drawIdx] : 0;

  const markets = [priceMarketOutcomes(event,
    hasDraw ? '1x2' : 'ml',
    hasDraw ? 'Esito finale (1X2)' : 'Vincente',
    outs.map((o, i) => ({ label: hasDraw ? (i === drawIdx ? 'X' : (i === others[0] ? '1' : '2')) : o.label, p: mainProbs[i], slug: 'o' + (i + 1) })),
    margin)];

  if (hasDraw) {
    markets.push(priceMarketOutcomes(event, 'dc', 'Doppia chance', [
      { label: '1X', slug: '1x', p: pHome + pDraw, meta: { tag: '1X' } },
      { label: 'X2', slug: 'x2', p: pDraw + pAway, meta: { tag: 'X2' } },
      { label: '12', slug: '12', p: pHome + pAway, meta: { tag: '12' } },
    ], margin));

    const denom = Math.max(0.001, pHome + pAway);
    markets.push(priceMarketOutcomes(event, 'dnb', 'Pareggio quota annullata (DNB)', [
      { label: home, slug: 'h', p: pHome / denom, meta: { side: 'home' } },
      { label: away, slug: 'a', p: pAway / denom, meta: { side: 'away' } },
    ], margin));
  }

  const lines = marketLines(event);
  const lambda = expectedTotal(event, lines.total, model.progress);
  const spread = (lines.std || Math.sqrt(Math.max(0.5, lines.total)) * 1.3) * (1 + 0.15 * model.progress);
  const ouDefs = [];
  lines.ou.forEach((line, i) => {
    const pOver = overUnderProb(line, lambda, spread);
    ouDefs.push({ label: `Over ${String(line).replace('.', ',')}`, slug: 'o' + (i + 1), p: pOver, group: 'line' + i, meta: { line, side: 'over' } });
    ouDefs.push({ label: `Under ${String(line).replace('.', ',')}`, slug: 'u' + (i + 1), p: 1 - pOver, group: 'line' + i, meta: { line, side: 'under' } });
  });
  markets.push(priceMarketOutcomes(event, 'ou', 'Over/Under', ouDefs, margin));

  const ahDefs = [];
  const ahScale = lines.diffScale || 0.2;
  lines.ah.forEach((hcap, i) => {
    const pH = logistic((model.diff + hcap) * ahScale);
    ahDefs.push({ label: `${home} ${hcap < 0 ? '' : '+'}${String(hcap).replace('.', ',')}`, slug: 'h' + (i + 1), p: pH, group: 'hcap' + i, meta: { hcap, side: 'home' } });
    ahDefs.push({ label: `${away} ${hcap > 0 ? '-' : '+'}${String(Math.abs(hcap)).replace('.', ',')}`, slug: 'a' + (i + 1), p: 1 - pH, group: 'hcap' + i, meta: { hcap: -hcap, side: 'away' } });
  });
  markets.push(priceMarketOutcomes(event, 'ah', 'Handicap', ahDefs, margin));

  // Pari/Dispari (settle su punteggio finale)
  if (['soccer', 'basketball', 'football', 'american_football', 'hockey', 'handball', 'rugby', 'baseball'].includes(event.sport)) {
    markets.push(priceMarketOutcomes(event, 'oe', 'Pari/Dispari (totale)', [
      { label: 'Dispari', slug: 'odd', p: 0.5, meta: { side: 'odd' } },
      { label: 'Pari', slug: 'even', p: 0.5, meta: { side: 'even' } },
    ], margin));
  }

  // Gol/Entrambe segnano (calcio)
  if (event.sport === 'soccer') {
    const lh = Math.max(0.2, lambda * (0.5 + model.diff * 0.12));
    const la = Math.max(0.2, lambda - lh);
    const pGG = (1 - Math.exp(-lh)) * (1 - Math.exp(-la));
    markets.push(priceMarketOutcomes(event, 'btts', 'Entrambe segnano (GG/NG)', [
      { label: 'Gol (GG)', slug: 'yes', p: pGG, meta: { side: 'yes' } },
      { label: 'No Gol (NG)', slug: 'no', p: 1 - pGG, meta: { side: 'no' } },
    ], margin));

    // Risultato esatto (griglia comune): gamma < 1 modella l'overdispersione
    // dei gol reali rispetto a due Poisson indipendenti.
    const CS_GAMMA = 0.85;
    const scoreMass = (h, a) => {
      const ph = Math.exp(-lh) * Math.pow(lh, h) / factorial(h);
      const pa = Math.exp(-la) * Math.pow(la, a) / factorial(a);
      return Math.pow(ph * pa, CS_GAMMA);
    };
    let gridMass = 0;
    for (let h = 0; h <= 10; h++) for (let a = 0; a <= 10; a++) gridMass += scoreMass(h, a);
    const scores = [[1,0],[2,0],[2,1],[3,0],[3,1],[0,0],[1,1],[2,2],[0,1],[0,2],[1,2],[0,3],[1,3]];
    const csDefs = scores.map(([h,a], i) => ({
      label: `${h}-${a}`, slug: 's' + i, p: scoreMass(h, a) / (gridMass || 1), group: 'cs', meta: { home: h, away: a },
    }));
    // Altro risultato
    const covered = csDefs.reduce((s, d) => s + d.p, 0);
    csDefs.push({ label: 'Altro risultato', slug: 'other', p: Math.max(0.03, 1 - covered), group: 'cs', meta: { other: true } });
    markets.push(priceMarketOutcomes(event, 'cs', 'Risultato esatto', csDefs, margin));
  }

  // Margine di vittoria (sport a punteggio)
  if (['basketball', 'football', 'american_football', 'handball', 'rugby'].includes(event.sport)) {
    const ranges = event.sport === 'basketball'
      ? [[1,5],[6,10],[11,15],[16,99]]
      : event.sport === 'handball'
        ? [[1,3],[4,6],[7,9],[10,99]]
        : [[1,6],[7,12],[13,18],[19,99]];
    const mgDefs = [];
    const scale = event.sport === 'basketball' ? 8 : (event.sport === 'handball' ? 3 : 5);
    for (const side of ['home','away']) {
      for (let i = 0; i < ranges.length; i++) {
        const [lo, hi] = ranges[i];
        const mid = (lo + Math.min(hi, lo + 12)) / 2;
        const pSide = side === 'home' ? pHome : pAway;
        const p = pSide * Math.exp(-Math.abs(mid - scale) / (scale * 1.2)) / ranges.length;
        const label = `${side === 'home' ? home : away} ${lo}${hi > 90 ? '+' : '-' + hi}`;
        mgDefs.push({ label, slug: side[0] + i, p: Math.max(0.01, p), group: 'mg', meta: { side, min: lo, max: hi } });
      }
    }
    if (hasDraw) mgDefs.push({ label: 'Pareggio', slug: 'd', p: pDraw, group: 'mg', meta: { side: 'draw' } });
    markets.push(priceMarketOutcomes(event, 'mg', 'Margine di vittoria', mgDefs, margin));
  }

  // Mercati extra calcio (settle da punteggio finale)
  if (event.sport === 'soccer') {
    const lh = Math.max(0.2, lambda * (0.5 + model.diff * 0.12));
    const la = Math.max(0.2, lambda - lh);
    const pGG = (1 - Math.exp(-lh)) * (1 - Math.exp(-la));
    const pExactTotal = (i) => { let pi=0; for(let h=0; h<=i; h++){ const a=i-h; pi += (Math.exp(-lh)*Math.pow(lh,h)/factorial(h))*(Math.exp(-la)*Math.pow(la,a)/factorial(a)); } return pi; };
    const pRange = (lo,hi) => { let s=0; const top = hi>50 ? 12 : hi; for(let i=lo;i<=top;i++) s+=pExactTotal(i); return s; };

    const mgol = [
      { label:'1-2', lo:1, hi:2 }, { label:'1-3', lo:1, hi:3 }, { label:'1-4', lo:1, hi:4 },
      { label:'2-3', lo:2, hi:3 }, { label:'2-4', lo:2, hi:4 }, { label:'3-5', lo:3, hi:5 }, { label:'4+', lo:4, hi:99 },
    ];
    markets.push(priceMarketOutcomes(event, 'mgol', 'Multigol', mgol.map((r,i)=>({ label:r.label, slug:'m'+i, p:Math.max(0.02,pRange(r.lo,r.hi)), group:'mgol', meta:{min:r.lo,max:r.hi} })), margin));

    const pTeamOver = (lam, line) => 1 - poissonCdf(Math.floor(line), lam);
    const tt = [];
    [0.5,1.5,2.5].forEach((line,i)=>{
      tt.push({ label:`${home} Over ${String(line).replace('.',',')}`, slug:'ho'+i, p:pTeamOver(lh,line), group:'ht'+i, meta:{side:'home',line,dir:'over'} });
      tt.push({ label:`${home} Under ${String(line).replace('.',',')}`, slug:'hu'+i, p:1-pTeamOver(lh,line), group:'ht'+i, meta:{side:'home',line,dir:'under'} });
    });
    [0.5,1.5,2.5].forEach((line,i)=>{
      tt.push({ label:`${away} Over ${String(line).replace('.',',')}`, slug:'ao'+i, p:pTeamOver(la,line), group:'at'+i, meta:{side:'away',line,dir:'over'} });
      tt.push({ label:`${away} Under ${String(line).replace('.',',')}`, slug:'au'+i, p:1-pTeamOver(la,line), group:'at'+i, meta:{side:'away',line,dir:'under'} });
    });
    markets.push(priceMarketOutcomes(event, 'tt', 'Totale squadra (Over/Under)', tt, margin));

    const pHomeScores = 1 - Math.exp(-lh);
    const pAwayScores = 1 - Math.exp(-la);
    markets.push(priceMarketOutcomes(event, 'tg', 'Squadra segna', [
      { label:`${home} segna: Sì`, slug:'hs1', p:pHomeScores, group:'hs', meta:{side:'home',yes:true} },
      { label:`${home} segna: No`, slug:'hs0', p:1-pHomeScores, group:'hs', meta:{side:'home',yes:false} },
      { label:`${away} segna: Sì`, slug:'as1', p:pAwayScores, group:'as', meta:{side:'away',yes:true} },
      { label:`${away} segna: No`, slug:'as0', p:1-pAwayScores, group:'as', meta:{side:'away',yes:false} },
    ], margin));

    const pHomeWinToNil = Math.exp(-la) * (1 - Math.exp(-lh));
    const pAwayWinToNil = Math.exp(-lh) * (1 - Math.exp(-la));
    markets.push(priceMarketOutcomes(event, 'wtn', 'Vittoria a zero', [
      { label:`${home} vince a zero`, slug:'h', p:pHomeWinToNil, group:'wtn', meta:{side:'home'} },
      { label:`${away} vince a zero`, slug:'a', p:pAwayWinToNil, group:'wtn', meta:{side:'away'} },
      { label:'Nessuna vittoria a zero', slug:'n', p:Math.max(0.05,1-pHomeWinToNil-pAwayWinToNil), group:'wtn', meta:{side:'none'} },
    ], margin));

    let gridAll = 0, gridOver25 = 0;
    for (let h = 0; h <= 10; h++) for (let a = 0; a <= 10; a++) {
      const ph = Math.exp(-lh) * Math.pow(lh, h) / factorial(h);
      const pa = Math.exp(-la) * Math.pow(la, a) / factorial(a);
      const mass = Math.pow(ph * pa, 0.85);
      gridAll += mass;
      if (h + a >= 3) gridOver25 += mass;
    }
    const pOver25 = gridOver25 / (gridAll || 1);
    const pUnder25 = 1 - pOver25;
    const comboOU = [];
    const addCombo = (label, slug, p, meta) => comboOU.push({label,slug,p:Math.max(0.005,p),group:'c25',meta});
    addCombo('1 & Over 2,5','1o',pHome*pOver25,{res:'1',ou:'over',line:2.5});
    addCombo('X & Over 2,5','xo',pDraw*pOver25,{res:'X',ou:'over',line:2.5});
    addCombo('2 & Over 2,5','2o',pAway*pOver25,{res:'2',ou:'over',line:2.5});
    addCombo('1 & Under 2,5','1u',pHome*pUnder25,{res:'1',ou:'under',line:2.5});
    addCombo('X & Under 2,5','xu',pDraw*pUnder25,{res:'X',ou:'under',line:2.5});
    addCombo('2 & Under 2,5','2u',pAway*pUnder25,{res:'2',ou:'under',line:2.5});
    markets.push(priceMarketOutcomes(event, 'combo_ou25', 'Combo Esito + Over/Under 2,5', comboOU, margin));

    const comboGG = [];
    const addGG = (label,slug,p,meta)=>comboGG.push({label,slug,p:Math.max(0.005,p),group:'cgg',meta});
    addGG('1 & GG','1g',pHome*pGG,{res:'1',btts:'yes'});
    addGG('X & GG','xg',pDraw*pGG,{res:'X',btts:'yes'});
    addGG('2 & GG','2g',pAway*pGG,{res:'2',btts:'yes'});
    addGG('1 & NG','1n',pHome*(1-pGG),{res:'1',btts:'no'});
    addGG('X & NG','xn',pDraw*(1-pGG),{res:'X',btts:'no'});
    addGG('2 & NG','2n',pAway*(1-pGG),{res:'2',btts:'no'});
    markets.push(priceMarketOutcomes(event, 'combo_gg', 'Combo Esito + GG/NG', comboGG, margin));

    const dcgg = [];
    const addDCGG = (label,slug,p,meta)=>dcgg.push({label,slug,p:Math.max(0.005,p),group:'dcgg',meta});
    addDCGG('1X & GG','1xg',(pHome+pDraw)*pGG,{dc:'1X',btts:'yes'});
    addDCGG('X2 & GG','x2g',(pDraw+pAway)*pGG,{dc:'X2',btts:'yes'});
    addDCGG('12 & GG','12g',(pHome+pAway)*pGG,{dc:'12',btts:'yes'});
    addDCGG('1X & NG','1xn',(pHome+pDraw)*(1-pGG),{dc:'1X',btts:'no'});
    addDCGG('X2 & NG','x2n',(pDraw+pAway)*(1-pGG),{dc:'X2',btts:'no'});
    addDCGG('12 & NG','12n',(pHome+pAway)*(1-pGG),{dc:'12',btts:'no'});
    markets.push(priceMarketOutcomes(event, 'combo_dcgg', 'Combo Doppia Chance + GG/NG', dcgg, margin));
  }

  return markets;
}
function factorial(n) { let r = 1; for (let i = 2; i <= n; i++) r *= i; return r; }

function marketWinners(event, finalScore, mainWinnerId) {
  const winners = {};
  for (const m of (event.markets || [])) {
    const wins = new Set();
    const pushes = new Set();
    let settled = false;

    if (m.key === '1x2' || m.key === 'ml') {
      if (mainWinnerId) { wins.add(mainWinnerId); settled = true; }
    } else if (m.key === 'dc') {
      if (mainWinnerId) {
        const main = (event.markets || []).find((x) => x.key === '1x2' || x.key === 'ml');
        const idx = main?.outcomes.findIndex((o) => o.id === mainWinnerId) ?? -1;
        const outs = event.outcomes || [];
        const drawIdx = outs.findIndex((o) => isDrawLabel(o.label));
        const tag = idx === drawIdx ? 'X' : (idx === 0 ? '1' : (idx === outs.length - 1 ? '2' : null));
        if (tag) {
          for (const o of (m.outcomes || [])) {
            const t = String(o.meta?.tag || '');
            if (t.includes(tag)) wins.add(o.id);
          }
          settled = true;
        }
      }
    } else if (m.key === 'dnb') {
      if (mainWinnerId) {
        const outs = event.outcomes || [];
        const drawIdx = outs.findIndex((o) => isDrawLabel(o.label));
        const main = (event.markets || []).find((x) => x.key === '1x2' || x.key === 'ml');
        const idx = main?.outcomes.findIndex((o) => o.id === mainWinnerId) ?? -1;
        const isDraw = idx === drawIdx;
        for (const o of (m.outcomes || [])) {
          if (isDraw) pushes.add(o.id);
          else if ((idx === 0 && o.meta?.side === 'home') || (idx === outs.length - 1 && o.meta?.side === 'away')) wins.add(o.id);
        }
        settled = true;
      }
    } else if (m.key === 'ou') {
      if (finalScore) {
        const total = Number(finalScore.home) + Number(finalScore.away);
        for (const o of (m.outcomes || [])) {
          const line = Number(o.meta?.line);
          if (!Number.isFinite(line)) continue;
          if (total === line) pushes.add(o.id);
          else if ((total > line) === (o.meta?.side === 'over')) wins.add(o.id);
        }
        settled = true;
      }
    } else if (m.key === 'ah') {
      if (finalScore) {
        const marginHome = Number(finalScore.home) - Number(finalScore.away);
        for (const o of (m.outcomes || [])) {
          const hcap = Number(o.meta?.hcap);
          if (!Number.isFinite(hcap)) continue;
          const adjusted = marginHome + hcap;
          if (adjusted === 0) pushes.add(o.id);
          else if ((adjusted > 0) === (o.meta?.side === 'home')) wins.add(o.id);
        }
        settled = true;
      }
    } else if (m.key === 'oe') {
      if (finalScore) {
        const total = Number(finalScore.home) + Number(finalScore.away);
        const isEven = Math.abs(total % 2) === 0;
        for (const o of (m.outcomes || [])) {
          if ((isEven && o.meta?.side === 'even') || (!isEven && o.meta?.side === 'odd')) wins.add(o.id);
        }
        settled = true;
      }
    } else if (m.key === 'btts') {
      if (finalScore) {
        const yes = Number(finalScore.home) > 0 && Number(finalScore.away) > 0;
        for (const o of (m.outcomes || [])) {
          if ((yes && o.meta?.side === 'yes') || (!yes && o.meta?.side === 'no')) wins.add(o.id);
        }
        settled = true;
      }
    } else if (m.key === 'cs') {
      if (finalScore) {
        const h = Number(finalScore.home), a = Number(finalScore.away);
        let matched = false;
        for (const o of (m.outcomes || [])) {
          if (o.meta?.other) continue;
          if (Number(o.meta?.home) === h && Number(o.meta?.away) === a) { wins.add(o.id); matched = true; }
        }
        if (!matched) {
          const other = (m.outcomes || []).find((o) => o.meta?.other);
          if (other) wins.add(other.id);
        }
        settled = true;
      }
    } else if (m.key === 'mg') {
      if (finalScore) {
        const h = Number(finalScore.home), a = Number(finalScore.away);
        const diff = Math.abs(h - a);
        const side = h === a ? 'draw' : (h > a ? 'home' : 'away');
        for (const o of (m.outcomes || [])) {
          if (o.meta?.side === 'draw') { if (side === 'draw') wins.add(o.id); continue; }
          if (o.meta?.side === side && diff >= Number(o.meta.min) && diff <= Number(o.meta.max)) wins.add(o.id);
        }
        settled = true;
      }
    } else if (m.key === 'mgol') {
      if (finalScore) {
        const total = Number(finalScore.home) + Number(finalScore.away);
        for (const o of (m.outcomes || [])) {
          const min = Number(o.meta?.min), max = Number(o.meta?.max);
          if (total >= min && total <= max) wins.add(o.id);
        }
        settled = true;
      }
    } else if (m.key === 'tt') {
      if (finalScore) {
        for (const o of (m.outcomes || [])) {
          const val = o.meta?.side === 'home' ? Number(finalScore.home) : Number(finalScore.away);
          const line = Number(o.meta?.line);
          if (val === line) pushes.add(o.id);
          else if ((val > line) === (o.meta?.dir === 'over')) wins.add(o.id);
        }
        settled = true;
      }
    } else if (m.key === 'tg') {
      if (finalScore) {
        for (const o of (m.outcomes || [])) {
          const scored = (o.meta?.side === 'home' ? Number(finalScore.home) : Number(finalScore.away)) > 0;
          if (scored === !!o.meta?.yes) wins.add(o.id);
        }
        settled = true;
      }
    } else if (m.key === 'wtn') {
      if (finalScore) {
        const h = Number(finalScore.home), a = Number(finalScore.away);
        const homeNil = h > 0 && a === 0;
        const awayNil = a > 0 && h === 0;
        for (const o of (m.outcomes || [])) {
          if (o.meta?.side === 'home' && homeNil) wins.add(o.id);
          else if (o.meta?.side === 'away' && awayNil) wins.add(o.id);
          else if (o.meta?.side === 'none' && !homeNil && !awayNil) wins.add(o.id);
        }
        settled = true;
      }
    } else if (m.key === 'combo_ou25' || m.key === 'combo_gg' || m.key === 'combo_dcgg') {
      if (finalScore && mainWinnerId) {
        const h = Number(finalScore.home), a = Number(finalScore.away);
        const total = h + a;
        const isGG = h > 0 && a > 0;
        const main = (event.markets || []).find((x) => x.key === '1x2' || x.key === 'ml');
        const idx = main?.outcomes.findIndex((o) => o.id === mainWinnerId) ?? -1;
        const outs = event.outcomes || [];
        const drawIdx = outs.findIndex((o) => isDrawLabel(o.label));
        const resTag = idx === drawIdx ? 'X' : (idx === 0 ? '1' : (idx === outs.length - 1 ? '2' : null));
        for (const o of (m.outcomes || [])) {
          let okRes = false;
          if (o.meta?.res) okRes = o.meta.res === resTag;
          if (o.meta?.dc) okRes = String(o.meta.dc).includes(resTag || '');
          let ok2 = true;
          if (o.meta?.ou) ok2 = (total > Number(o.meta.line)) === (o.meta.ou === 'over');
          if (o.meta?.btts) ok2 = (o.meta.btts === 'yes') === isGG;
          if (okRes && ok2) wins.add(o.id);
        }
        settled = true;
      }
    }

    winners[m.id] = { wins, pushes, settled };
  }
  return winners;
}
function settleBetsByMarkets(db, event, winners, reason) {
  const byOutcome = new Map();
  for (const m of (event.markets || [])) {
    for (const o of m.outcomes) byOutcome.set(o.id, { market: m, outcome: o });
  }
  for (const o of (event.outcomes || [])) byOutcome.set(o.id, { market: null, outcome: o });
  let won = 0, lost = 0, refunded = 0, paid = 0;
  for (const b of (db.bets || [])) {
    if (b.eventId !== event.id || b.status !== 'pending') continue;
    const info = byOutcome.get(b.outcomeId);
    const result = info?.market ? winners[info.market.id] : null;
    b.settledAt = nowIso();
    b.settlement = { type: reason, at: b.settledAt };

    let outcomeWin = false;
    let canSettle = false;
    let push = false;
    if (!info?.market) {
      canSettle = !!(event.winningOutcomeId);
      outcomeWin = canSettle && b.outcomeId === event.winningOutcomeId;
    } else {
      canSettle = !!(result && result.settled);
      outcomeWin = canSettle && result.wins.has(b.outcomeId);
      push = canSettle && result.pushes.has(b.outcomeId);
    }

    if (!canSettle || push) {
      b.status = 'refunded';
      const user = db.users.find((u) => u.id === b.userId);
      if (user) user.balance = sats(user.balance) + sats(b.stake);
      refunded++;
    } else if (outcomeWin) {
      b.status = 'won';
      const payout = sats(Number(b.stake) * Number(b.oddsAtPlacement));
      const user = db.users.find((u) => u.id === b.userId);
      if (user) user.balance = sats(user.balance) + payout;
      won++; paid += payout;
    } else {
      b.status = 'lost';
      lost++;
    }
  }
  return { won, lost, refunded, paid };
}
function parseScorePair(value) {
  if (value == null) return null;
  if (typeof value === 'object') {
    const h = value.home, a = value.away;
    if (h == null || a == null || h === '' || a === '') return null;
    const hn = Number(h), an = Number(a);
    if (!Number.isFinite(hn) || !Number.isFinite(an) || hn < 0 || an < 0) return null;
    return { home: hn, away: an };
  }
  const m = String(value).trim().match(/^(\d+)\s*[-:]\s*(\d+)$/);
  return m ? { home: Number(m[1]), away: Number(m[2]) } : null;
}
function finalScoreOf(event) {
  const ls = event?.liveScore || event?.score || {};
  const detail = String(ls.statusDetail || '');
  // 0-0 di placeholder pre-partita (es. "Scheduled"): non è un risultato finale.
  if (/(schedul|pre-?match|not started|starts at)/i.test(detail) && !/final|full ?time|\bft\b/i.test(detail)) return null;
  // Number(null) === 0: controllare esplicitamente che home/away siano presenti.
  return parseScorePair(ls) || parseScorePair(ls.raw) || null;
}

// ---------- risultati live / statistiche reali ----------
function periodStatsOf(event) {
  if (!event?.stats || !Array.isArray(event.stats.items) || !event.stats.items.length) return null;
  return event.stats;
}

const ESPN_STAT_LABELS = [
  ['possessionPct', 'Possesso %'], ['totalShots', 'Tiri'], ['shotsOnTarget', 'Tiri in porta'],
  ['wonCorners', 'Corner'], ['foulsCommitted', 'Falli'], ['yellowCards', 'Gialli'],
  ['redCards', 'Rossi'], ['offsides', 'Fuorigioco'], ['saves', 'Parate'],
];
function normalizeEspnStats(data) {
  const teams = data?.boxscore?.teams || [];
  if (teams.length < 2) return null;
  const items = [];
  for (const [key, label] of ESPN_STAT_LABELS) {
    const a = (teams[0].statistics || []).find((x) => x.name === key)?.displayValue;
    const b = (teams[1].statistics || []).find((x) => x.name === key)?.displayValue;
    if (a == null && b == null) continue;
    items.push({ label, home: a ?? '-', away: b ?? '-' });
  }
  return items.length ? { source: 'ESPN', items } : null;
}
async function statsForEvent(db, event) {
  const stored = periodStatsOf(event);
  if (stored) return stored;
  const externalId = String(event?.externalId || '');
  if (!externalId.startsWith('espn_')) return null;
  const conf = ESPN_LEAGUES.find((l) => 'espn-' + l.key === event.leagueKey)
    || ESPN_LEAGUES.find((l) => l.label === event.league);
  if (!conf) return null;
  const url = 'https://site.api.espn.com/apis/site/v2/sports/' + conf.path + '/summary?event=' + encodeURIComponent(externalId.slice(5));
  const res = await fetch(url, { headers: { accept: 'application/json' } });
  if (!res.ok) return null;
  return normalizeEspnStats(await res.json());
}

// ---------- analisi automatica (solo dati reali/modello interno) ----------
const MAIN_LEAGUE_PRIORITY = [
  ['UEFA Champions League', 100], ['Champions League', 100], ['Europa League', 90], ['Conference League', 85],
  ['Premier League', 98], ['La Liga', 96], ['Serie A', 95], ['Bundesliga', 94], ['Ligue 1', 92],
  ['Serie A (ITA)', 95], ['Eredivisie', 80], ['Primeira Liga', 78], ['MLS', 72],
  ['NBA', 97], ['Euroleague', 88], ['NFL', 96], ['MLB', 85], ['NHL', 85],
  ['ATP', 84], ['WTA', 82], ['Grand Slam', 92], ['Coppa Italia', 80], ['FA Cup', 80],
  ['MMA', 75], ['UFC', 82],
];
function leaguePriority(event) {
  const name = String(event?.category || event?.league || '').toLowerCase();
  let p = 0;
  for (const [k, v] of MAIN_LEAGUE_PRIORITY) { if (name.includes(k.toLowerCase())) p = Math.max(p, v); }
  if (event?.isLive) p += 8;
  if (event?.status === 'open') p += 3;
  // boost big football 1x2 events with real source
  if (event?.sport === 'soccer') p += 4;
  return p;
}
function isMainEvent(event) {
  const p = leaguePriority(event);
  return p >= 80 || (event?.isLive && p >= 40);
}
function analysisForEvent(event, stats) {
  const markets = Array.isArray(event?.markets) ? event.markets : [];
  const oneX2 = markets.find((m) => m.key === '1x2') || { outcomes: event?.outcomes || [] };
  const outs = (oneX2.outcomes || []).map((o) => ({ label: o.label, odds: Number(o.odds), prob: Number(o.probability) || 0 }));
  const sorted = [...outs].sort((a, b) => b.prob - a.prob);
  const favorite = sorted[0] || null;
  const home = oneX2.outcomes?.[0] || event?.outcomes?.[0];
  const draw = oneX2.outcomes?.find((o) => String(o.id).includes('draw') || /^x$/i.test(String(o.label)));
  const away = oneX2.outcomes?.find((o) => o !== home && o !== draw) || oneX2.outcomes?.[2] || event?.outcomes?.[event?.outcomes?.length - 1];
  const probs = {
    home: home ? (Number(home.probability) || 0) : null,
    draw: draw ? (Number(draw.probability) || 0) : null,
    away: away ? (Number(away.probability) || 0) : null,
  };
  // over/under lean from model
  const ou = markets.find((m) => m.key === 'ou');
  let ouLean = null;
  if (ou) {
    const o25 = (ou.outcomes || []).find((o) => o?.meta?.line === 2.5 && o?.meta?.side === 'over') || (ou.outcomes || []).find((o) => /Over 2[.,]5/i.test(String(o.label)));
    const u25 = (ou.outcomes || []).find((o) => o?.meta?.line === 2.5 && o?.meta?.side === 'under') || (ou.outcomes || []).find((o) => /Under 2[.,]5/i.test(String(o.label)));
    if (o25 && u25) {
      const po = Number(o25.probability) || 0, pu = Number(u25.probability) || 0;
      ouLean = { line: 2.5, overProb: po, underProb: pu, lean: po >= pu ? 'over' : 'under' };
    }
  }
  // form / record from real stats when present
  const items = Array.isArray(stats?.items) ? stats.items : [];
  const form = items.find((i) => /forma/i.test(String(i.label)));
  const record = items.find((i) => /record/i.test(String(i.label)));
  const notes = [];
  if (favorite && favorite.prob > 0) {
    notes.push(`Favorito modello: ${favorite.label} (${Math.round(favorite.prob * 100)}%).`);
  }
  if (probs.draw != null && probs.draw > 0.28) notes.push(`Pareggio non trascurabile (${Math.round(probs.draw * 100)}%).`);
  if (ouLean) notes.push(`Modello gol O/U 2.5: Over ${Math.round(ouLean.overProb * 100)}% · Under ${Math.round(ouLean.underProb * 100)}%.`);
  if (form) notes.push(`Forma recente: ${form.home} (casa) · ${form.away} (ospite).`);
  if (record) notes.push(`Record: ${record.home} (casa) · ${record.away} (ospite).`);
  if (event?.isLive && event?.liveScore && (event.liveScore.home != null || event.liveScore.away != null)) {
    const bits = [event.liveScore.clock, event.liveScore.statusDetail].filter(Boolean);
    const uniq = bits.filter((v,i) => bits.indexOf(v) === i);
    notes.push(`Live: ${event.liveScore.home ?? '-'}-${event.liveScore.away ?? '-'} ${uniq.join(' · ')}`.trim());
  }
  const confidence = favorite ? Math.max(0, Math.min(100, Math.round((favorite.prob - (sorted[1]?.prob || 0)) * 180))) : 0;
  return {
    available: notes.length > 0,
    source: 'Analisi automatica (modello interno' + (stats?.items?.length ? ' + dati feed' : '') + ')',
    main: isMainEvent(event),
    favorite: favorite ? { label: favorite.label, probability: favorite.prob, odds: favorite.odds } : null,
    confidence,
    probs,
    ouLean,
    form: form ? { home: form.home, away: form.away } : null,
    record: record ? { home: record.home, away: record.away } : null,
    notes,
  };
}

// ---------- schedine multiple (accumulator) ----------
function slipLegResult(db, leg) {
  const event = (db.events || []).find((e) => e.id === leg.eventId);
  if (!event) return { done: true, win: false, push: false, voided: true };
  const status = computeEventStatus(event);
  if (status === 'cancelled') return { done: true, win: false, push: true, voided: true };
  if (status !== 'settled' && status !== 'closed') return { done: false };
  const score = finalScoreOf(event);
  const mainWinnerId = event.winningOutcomeId || mainOutcomeFromScore(event, score);
  const winners = marketWinners(event, score, mainWinnerId);
  const info = findOutcomeInfo(event, leg.outcomeId);
  if (info?.market && winners[info.market.id]?.settled) {
    const w = winners[info.market.id];
    if (w.wins.has(leg.outcomeId)) return { done: true, win: true, push: false };
    if (w.pushes.has(leg.outcomeId)) return { done: true, win: false, push: true };
    return { done: true, win: false, push: false };
  }
  if (!info?.market && mainWinnerId) {
    return { done: true, win: mainWinnerId === leg.outcomeId, push: false };
  }
  if (mainWinnerId) return { done: true, win: mainWinnerId === leg.outcomeId, push: false };
  return { done: false };
}

function settleSlips(db) {
  let settled = 0, paid = 0;
  for (const slip of (db.slips || [])) {
    if (slip.status !== 'pending') continue;
    let done = true, anyLose = false, effectiveOdds = 1;
    const legResults = [];
    for (const leg of (slip.legs || [])) {
      const r = slipLegResult(db, leg);
      legResults.push({ eventId: leg.eventId, outcomeId: leg.outcomeId, win: !!r.win, push: !!r.push, voided: !!r.voided });
      if (!r.done) { done = false; continue; }
      if (r.win) effectiveOdds *= Number(leg.oddsAtPlacement) || 1;
      else if (!r.push) anyLose = true;
    }
    if (!done) continue;
    slip.legResults = legResults;
    slip.settledAt = nowIso();
    slip.effectiveOdds = round2(effectiveOdds);
    if (anyLose) {
      slip.status = 'lost';
      slip.payout = 0;
    } else {
      slip.status = 'won';
      slip.payout = sats(Math.round((Number(slip.stake) || 0) * effectiveOdds));
      const user = (db.users || []).find((u) => u.id === slip.userId);
      if (user) user.balance = sats(user.balance) + slip.payout;
      paid += slip.payout;
    }
    settled++;
  }
  return { settled, paid };
}

function settleClosedFeedEvents(db) {
  let settled = 0;
  for (const ev of (db.events || [])) {
    if (ev.status !== 'closed' || ev.settledAt) continue;
    if (!finalScoreOf(ev)) continue;
    if (autoSettleEvent(db, ev, null, 'auto-feed-score')) settled++;
  }
  return settled;
}

function finalizeSync(db, pendingAtStart = new Set()) {
  cleanupStaleEvents(db);
  saveSyncDb(db);
  const fresh = loadDb();
  let credited = 0;
  // Le giocate chiuse dal sync hanno lo stato aggiornato ma il saldo letto dal
  // file: accredita Una sola volta vincite e rimborsi senza toccare i depositi.
  for (const b of (fresh.bets || [])) {
    if (!pendingAtStart.has(b.id) || b.syncCredited) continue;
    if (b.status !== 'won' && b.status !== 'refunded') continue;
    const user = (fresh.users || []).find((u) => u.id === b.userId);
    if (user) {
      const amount = b.status === 'won'
        ? sats(Number(b.stake) * Number(b.oddsAtPlacement))
        : sats(b.stake);
      user.balance = sats(user.balance) + amount;
      credited++;
    }
    b.syncCredited = true;
  }
  cleanupStaleEvents(fresh);
  const closed = settleClosedFeedEvents(fresh);
  const slips = settleSlips(fresh);
  if (credited || closed || slips.settled) saveDb(fresh);
  return { closed, slips, credited };
}

function findOutcomeInfo(event, outcomeId) {
  if (!event || !outcomeId) return null;
  for (const m of (event.markets || [])) {
    const o = (m.outcomes || []).find((x) => x.id === outcomeId);
    if (o) return { outcome: o, market: m };
  }
  const o = (event.outcomes || []).find((x) => x.id === outcomeId);
  return o ? { outcome: o, market: null } : null;
}

function outcomeProbability(event, outcomeId) {
  for (const m of (event.markets || [])) {
    const idx = (m.outcomes || []).findIndex((o) => o.id === outcomeId);
    if (idx >= 0 && Number(m.outcomes[idx].probability) > 0) return Number(m.outcomes[idx].probability);
  }
  const idx = (event.outcomes || []).findIndex((o) => o.id === outcomeId);
  const probs = event.internalModel?.probabilities || [];
  return idx >= 0 && Number(probs[idx]) > 0 ? Number(probs[idx]) : 0;
}

function mainOutcomeFromScore(event, score) {
  const outs = event?.outcomes || [];
  if (!score || outs.length < 2) return null;
  const h = Number(score.home), a = Number(score.away);
  if (!Number.isFinite(h) || !Number.isFinite(a)) return null;
  if (h > a) return outs[0].id;
  if (a > h) return outs[outs.length - 1].id;
  return outs.find((o) => isDrawLabel(o.label))?.id || null;
}

function mainOutcomeFromSelection(event, info, score) {
  if (!info) return mainOutcomeFromScore(event, score);
  const key = info.market?.key;
  if (!key || key === '1x2' || key === 'ml') return info.outcome.id;
  if (key === 'dc') {
    const tag = info.outcome.meta?.tag;
    if (tag === '1') return event.outcomes?.[0]?.id || null;
    if (tag === '2') return event.outcomes?.[event.outcomes.length - 1]?.id || null;
    if (tag === 'X') return (event.outcomes || []).find((o) => isDrawLabel(o.label))?.id || null;
  }
  return mainOutcomeFromScore(event, score);
}

function applyInternalPricing(event, db, table) {
  if (!event || !Array.isArray(event.outcomes) || event.outcomes.length < 2) return false;
  if (event.status === 'settled' || event.status === 'cancelled') return false;
  const live = isLiveEvent(event);
  const margin = live ? LIVE_HOUSE_MARGIN : HOUSE_MARGIN;
  const probs = fairProbabilities(event, db || { events: [] }, table);
  if (probs.length !== event.outcomes.length) return false;
  const rawSum = probs.reduce((a, b) => a + b, 0) || 1;
  const norm = probs.map((p) => Math.max(0.02, p / rawSum));
  const sum = norm.reduce((a, b) => a + b, 0);
  const fairOdds = norm.map((p) => round2(1 / p));
  event.outcomes = event.outcomes.map((o, i) => ({
    ...o,
    odds: round2(Math.max(1.01, (sum / norm[i]) / (1 + margin))),
    probability: round4(norm[i]),
    fairOdds: fairOdds[i],
  }));
  const progress = live ? progressOf(event) : 0;
  const home = event.meta?.home || event.outcomes[0]?.label;
  const away = event.meta?.away || event.outcomes[event.outcomes.length - 1]?.label;
  const modelTable = table || buildStrengthTable(db || { events: [] });
  const diff = strengthOf(modelTable, home, event.sport) - strengthOf(modelTable, away, event.sport)
    + HOME_ADVANTAGE + (live ? scoreEdge(event) * (0.45 + 0.55 * progress) : 0);
  const model = { version: PRICING_VERSION, margin, live, progress, diff };
  event.markets = buildMarkets(event, norm, margin, model);
  // Il mercato principale riutilizza gli ID originali: le puntate esistenti restano valide.
  const main = event.markets[0];
  for (let i = 0; i < event.outcomes.length; i++) {
    main.outcomes[i].id = event.outcomes[i].id;
    if (event.outcomes[i].probability != null) main.outcomes[i].probability = event.outcomes[i].probability;
  }
  event.oddsKind = 'internal';
  event.pricingEngine = 'legacy-v2-transition';
  event.oddsSource = `Quote interne · ${live ? 'live' : 'pre-match'} · margine ${Math.round(margin * 100)}% · modello v${PRICING_VERSION}`;
  event.oddsAvailable = true;
  event.internalModel = {
    version: PRICING_VERSION,
    probabilities: norm.map(round4),
    fairOdds,
    margin,
    live,
    progress: round2(progress),
    markets: event.markets.map((m) => ({ key: m.key, name: m.name, outcomes: m.outcomes.length })),
    pricedAt: nowIso(),
  };
  return true;
}
function repriceAllEvents(db) {
  const table = buildStrengthTable(db);
  let repriced = 0;
  for (const ev of (db.events || [])) {
    // Gli eventi storici restano audit trail: non riscrivere le loro quote.
    if (['settled', 'cancelled', 'closed'].includes(ev.status)) continue;
    if (applyInternalPricing(ev, db, table)) repriced++;
  }
  return { repriced, total: (db.events || []).length };
}
function exposureOf(db, eventId) {
  let liability = 0, staked = 0, count = 0;
  for (const b of (db?.bets || [])) {
    if (b.status !== 'pending') continue;
    if (eventId && b.eventId !== eventId) continue;
    liability += Math.max(0, Number(b.potentialPayout) - Number(b.stake));
    staked += Number(b.stake);
    count++;
  }
  return { liability: sats(liability), staked: sats(staked), count };
}
function riskState(db, eventId) {
  const ev = exposureOf(db, eventId);
  const all = exposureOf(db);
  const eventSuspended = ev.liability >= MAX_EVENT_EXPOSURE_SATS;
  const globalSuspended = all.liability >= MAX_GLOBAL_EXPOSURE_SATS;
  return {
    eventExposure: ev.liability,
    globalExposure: all.liability,
    eventLimit: MAX_EVENT_EXPOSURE_SATS,
    globalLimit: MAX_GLOBAL_EXPOSURE_SATS,
    eventSuspended,
    globalSuspended,
    suspended: eventSuspended || globalSuspended,
  };
}
function cashoutQuote(db, bet, event, table) {
  if (!bet || !event || bet.status !== 'pending' || !isLiveEvent(event)
    || ['settled', 'cancelled'].includes(computeEventStatusSafe(event))) {
    return { available: false };
  }
  applyInternalPricing(event, db, table || buildStrengthTable(db));
  // La probabilità va letta dal mercato della giocata: per Over/Under e handicap
  // l'indice in event.outcomes non corrisponde più all'esito scelto.
  const p = outcomeProbability(event, bet.outcomeId);
  if (!(p > 0)) return { available: false, reason: 'Quota non disponibile' };
  const fairOdds = 1 / p;
  // Valore equo del biglietto = vincita potenziale × probabilità corrente.
  // Lo spread è trattenuto dal banco; il pagamento non supera mai la vincita potenziale.
  const equity = Number(bet.potentialPayout) * p;
  const amount = Math.min(sats(equity * (1 - CASHOUT_SPREAD)), sats(bet.potentialPayout));
  const odds = round2(amount / Math.max(1, Number(bet.stake)));
  return {
    available: amount > 0,
    amount,
    odds,
    fairOdds: round2(fairOdds),
    probability: round4(p),
    spread: CASHOUT_SPREAD,
    estimated: true,
  };
}

function espnScoreboardStats(competitors) {
  const home = competitors.find((x) => x.homeAway === 'home');
  const away = competitors.find((x) => x.homeAway === 'away');
  if (!home || !away) return null;
  const items = [];
  if (home.form || away.form) items.push({ label: 'Forma (ultime 5)', home: home.form || '-', away: away.form || '-' });
  const rh = (home.records || []).find((r) => r.type === 'total')?.summary;
  const ra = (away.records || []).find((r) => r.type === 'total')?.summary;
  if (rh || ra) items.push({ label: 'Record', home: rh || '-', away: ra || '-' });
  return items.length ? { source: 'ESPN', items } : null;
}

function mapEspnEvent(ev, conf) {
  const comp = ev.competitions && ev.competitions[0];
  if (!comp) return null;
  const competitors = Array.isArray(comp.competitors) ? comp.competitors : [];
  const home = competitors.find((x) => x.homeAway === 'home');
  const away = competitors.find((x) => x.homeAway === 'away');
  if (!home || !away) return null;
  const homeName = home.team?.displayName || home.team?.shortDisplayName || 'Casa';
  const awayName = away.team?.displayName || away.team?.shortDisplayName || 'Ospite';
  const state = ev.status?.type?.state;
  const isPost = state === 'post';
  const isLive = state === 'in';
  const status = isPost ? 'closed' : (isLive ? 'live' : 'open');
  const startAt = ev.date ? new Date(ev.date).toISOString() : null;
  const detail = ev.status?.type?.shortDetail || ev.status?.type?.description || null;
  return {
    id: uid('ev_'),
    externalId: 'espn_' + ev.id,
    source: 'espn',
    oddsSource: 'Quote interne (margine 7%)',
    oddsKind: 'internal',
    oddsAvailable: true,
    bettingEnabled: !isPost,
    sport: conf.sport,
    league: conf.label,
    leagueKey: 'espn-' + conf.key,
    category: conf.label,
    title: homeName + ' vs ' + awayName,
    description: conf.label + ' - risultati live (ESPN). Quote non disponibili.',
    status,
    isLive,
    createdBy: 'system',
    createdAt: nowIso(),
    closesAt: startAt,
    startAt,
    outcomes: makeInternalOdds([homeName, awayName], HOUSE_MARGIN).map((o, i) => ({ id: 'out_espn_' + ev.id + '_' + (i+1), label: o.label, odds: o.odds })),
    liveScore: {
      home: home.score != null ? Number(home.score) : null,
      away: away.score != null ? Number(away.score) : null,
      clock: ev.status?.displayClock || null,
      period: ev.status?.period || null,
      statusDetail: detail,
    },
    stats: espnScoreboardStats(competitors),
    matchKey: makeMatchKey(homeName, awayName, ev.date),
    meta: { home: homeName, away: awayName, espnStatus: state },
  };
}

async function fetchEspnLeague(conf) {
  const now = new Date();
  const ymd = (d) => String(d.getUTCFullYear()) + String(d.getUTCMonth()+1).padStart(2,'0') + String(d.getUTCDate()).padStart(2,'0');
  const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 2));
  const to = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 10));
  const urls = [
    'https://site.api.espn.com/apis/site/v2/sports/' + conf.path + '/scoreboard?limit=200&dates=' + ymd(from) + '-' + ymd(to),
    'https://site.api.espn.com/apis/site/v2/sports/' + conf.path + '/scoreboard?limit=200',
  ];
  // some ESPN leagues reject ranges; try a few single days ahead for upcoming fixtures
  for (let i = 0; i <= 10; i += 2) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + i));
    urls.push('https://site.api.espn.com/apis/site/v2/sports/' + conf.path + '/scoreboard?limit=100&dates=' + ymd(d));
  }
  let events = [];
  for (const url of urls) {
    try {
      const res = await fetch(url, { headers: { accept: 'application/json' } });
      if (!res.ok) continue;
      const data = await res.json();
      const got = (Array.isArray(data.events) ? data.events : []).map((ev) => mapEspnEvent(ev, conf)).filter(Boolean);
      if (got.length) { events = events.concat(got); }
    } catch {}
  }
  const seen = new Set();
  return events.filter((e) => { if (seen.has(e.externalId)) return false; seen.add(e.externalId); return true; });
}

// ---------- Live2Sport (API pubblica: eventi+live+quote mercato, no key) ----------
const L2S_SPORTS = [
  { slug:'soccer', sport:'soccer' }, { slug:'basketball', sport:'basketball' }, { slug:'tennis', sport:'tennis' },
  { slug:'hockey', sport:'hockey' }, { slug:'volleyball', sport:'volleyball' }, { slug:'handball', sport:'handball' },
  { slug:'american-football', sport:'football' }, { slug:'baseball', sport:'baseball' }, { slug:'cricket', sport:'cricket' },
  { slug:'rugby-union', sport:'rugby' }, { slug:'rugby-league', sport:'rugby' }, { slug:'futsal', sport:'soccer' },
  { slug:'mma', sport:'combat' }, { slug:'boxing', sport:'combat' }, { slug:'snooker', sport:'snooker' },
  { slug:'darts', sport:'darts' }, { slug:'badminton', sport:'badminton' }, { slug:'table-tennis', sport:'table_tennis' },
  { slug:'esports', sport:'esports' }, { slug:'australian-football', sport:'football' },
];
function l2sOutcomes(ev, sport) {
  // Policy independent: Live2Sport is an event/score source, never a quote source.
  const labels = sport === 'soccer'
    ? [ev.home_team, 'Pareggio', ev.away_team]
    : [ev.home_team, ev.away_team];
  const ids = sport === 'soccer'
    ? ['1', 'x', '2']
    : ['1', '2'];
  return {
    outcomes: labels.map((label, i) => ({ id: `out_l2s_${ev.id}_${ids[i]}`, label, odds: null })),
    oddsKind: 'internal',
    oddsSource: 'Quote proprietarie · modello interno',
  };
}

function mapL2SEvent(ev, conf) {
  if (!ev || !ev.id || !ev.home_team || !ev.away_team) return null;
  const status = String(ev.status || 'prematch');
  if (status === 'postponed' || status === 'canceled' || status === 'cancelled') return null;
  const isLive = status === 'live';
  const isFinal = status === 'finished';
  const startAt = ev.kickoff_utc ? new Date(ev.kickoff_utc).toISOString() : null;
  const sport = conf.sport;
  const { outcomes, oddsKind, oddsSource } = l2sOutcomes(ev, sport);
  const score = ev.score || {};
  return {
    id: uid('ev_'),
    externalId: 'l2s_' + ev.id,
    source: 'live2sport',
    oddsSource,
    oddsKind,
    oddsAvailable: true,
    bettingEnabled: !isFinal,
    sport,
    league: ev.league || conf.slug,
    leagueKey: 'l2s-' + conf.slug,
    category: ev.league || conf.slug,
    title: ev.home_team + ' vs ' + ev.away_team,
    description: (ev.league || conf.slug) + ' · ' + (oddsKind === 'market' ? 'quote di mercato' : 'quote interne'),
    status: isFinal ? 'closed' : (isLive ? 'live' : 'open'),
    isLive,
    createdBy: 'system',
    createdAt: nowIso(),
    closesAt: startAt,
    startAt,
    outcomes,
    winningOutcomeId: null,
    settledAt: null,
    meta: { home: ev.home_team, away: ev.away_team, l2sStatus: status, country: ev.country || null },
    liveScore: (score.live || score.final || score.live_detail) ? {
      home: null, away: null,
      clock: score.live_period || null,
      period: null,
      statusDetail: score.live_detail || score.live || score.final || null,
      raw: score.live || score.final || null,
    } : null,
    matchKey: makeMatchKey(ev.home_team, ev.away_team, startAt),
  };
}
async function fetchL2S(sportSlug, status) {
  const url = 'https://live2sport.com/api/v1/matches?sport=' + encodeURIComponent(sportSlug) + (status ? '&status='+encodeURIComponent(status) : '') + '&limit=250';
  const res = await fetch(url, { headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error('L2S '+sportSlug+': '+res.status);
  const data = await res.json();
  return Array.isArray(data.matches) ? data.matches : [];
}
async function syncLive2Sport(db) {
  const result = { added:0, updated:0, live:0, errors:0 };
  const betEventIds = new Set((db.bets || []).map((b) => b.eventId));
  for (const conf of L2S_SPORTS) {
    try {
      const incomingRaw = [
        ...await fetchL2S(conf.slug, 'live'),
        ...await fetchL2S(conf.slug, 'prematch'),
      ];
      const seen = new Set();
      const incoming = [];
      for (const ev of incomingRaw) {
        if (!ev || seen.has(ev.id)) continue; seen.add(ev.id);
        const m = mapL2SEvent(ev, conf); if (m) incoming.push(m);
      }
      for (const ev of incoming) {
        if (ev.isLive) result.live++;
        const existing = ev.matchKey ? db.events.find((x) => x.matchKey === ev.matchKey) : db.events.find((x) => x.externalId === ev.externalId);
        if (existing) {
          if (existing.status === 'settled' || existing.status === 'cancelled') continue;
          existing.isLive = !!ev.isLive;
          existing.liveScore = ev.liveScore || existing.liveScore;
          // never overwrite real rundown odds
          if (existing.source === 'real' || (existing.oddsKind === 'current' && existing.oddsAvailable)) {
            if (!existing.matchKey) existing.matchKey = ev.matchKey;
          } else {
            // update odds only if missing or also non-real
            const hasReal = existing.oddsKind === 'current' || existing.oddsKind === 'opening';
            if (!hasReal) {
              existing.status = ev.status;
              existing.startAt = ev.startAt || existing.startAt;
              existing.closesAt = ev.closesAt || existing.closesAt;
              existing.league = ev.league;
              existing.category = ev.category;
              existing.meta = { ...(existing.meta||{}), ...(ev.meta||{}) };
              existing.title = ev.title;
              existing.description = ev.description;
              // update odds if market available or missing
              if (ev.oddsKind === 'market' || existing.outcomes.some(o=>!Number.isFinite(Number(o.odds)))) {
                existing.outcomes = ev.outcomes;
                existing.oddsKind = ev.oddsKind;
                existing.oddsSource = ev.oddsSource;
                existing.oddsAvailable = true;
                existing.bettingEnabled = ev.bettingEnabled;
              }
              existing.source = existing.source === 'espn' || existing.source === 'sofascore' ? 'live2sport' : existing.source;
            }
          }
          result.updated++;
        } else {
          db.events.push(ev);
          result.added++;
        }
      }
    } catch (err) {
      result.errors++;
    }
  }
  return result;
}

// ---------- Flashscore feed (eventi/risultati live; protocollo feed del sito) ----------
const FLASHSCORE_SPORTS = [
  { id: 25, sport: 'table_tennis', label: 'Tennis tavolo' },
  { id: 14, sport: 'darts', label: 'Freccette' },
];
const FLASHSCORE_DAYS = [-1, 0, 1];
function fsNum(v) {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
function playerSig(name) {
  const parts = String(name || '').toLowerCase().replace(/[^a-z0-9 ./-]/g, ' ').split(/[\s/]+/).filter(Boolean);
  if (!parts.length) return '';
  const last = parts[parts.length - 1].replace(/\./g, '');
  if (last.length <= 2 && parts.length >= 2) {
    return parts[parts.length - 2].replace(/\./g, '') + '|' + (last[0] || '');
  }
  return last + '|' + (parts[0].replace(/\./g, '')[0] || '');
}
function fuzzyEventMatch(db, ev) {
  const date = (ev.startAt || '').slice(0, 10);
  const a = playerSig(ev.meta?.home);
  const b = playerSig(ev.meta?.away);
  if (!a || !b || !date) return null;
  const sig = [a, b].sort().join('|');
  return db.events.find((x) => x.sport === ev.sport &&
    (x.startAt || '').slice(0, 10) === date &&
    [playerSig(x.meta?.home), playerSig(x.meta?.away)].sort().join('|') === sig) || null;
}
function parseFlashFeed(text) {
  const out = [];
  let league = '';
  for (const rec of String(text || '').split('~')) {
    if (!rec) continue;
    const kv = {};
    for (const part of rec.split('¬')) {
      const i = part.indexOf('÷');
      if (i > 0) kv[part.slice(0, i)] = part.slice(i + 1);
    }
    if (kv.ZA) { league = kv.ZA; continue; }
    if (kv.AA) out.push({ ...kv, league });
  }
  return out;
}
function mapFlashEvent(row, conf) {
  const home = row.AE || row.CX || '';
  const away = row.AF || '';
  if (!home || !away) return null;
  const ab = String(row.AB || '1');
  const isLive = ab === '2';
  const isFinal = ab === '3';
  const startAt = row.AD ? new Date(fsNum(row.AD) * 1000).toISOString() : null;
  const league = row.league || conf.label;
  const outcomes = makeInternalOdds([home, away], HOUSE_MARGIN).map((o, i) => ({
    id: `out_fs_${conf.id}_${row.AA}_${i + 1}`,
    label: o.label,
    odds: o.odds,
  }));
  const hScore = fsNum(row.AG);
  const aScore = fsNum(row.AT);
  const detail = isFinal ? 'Finale' : (isLive && row.AC ? `Live ${row.AC}` : null);
  return {
    id: uid('ev_'),
    externalId: 'fs_' + row.AA,
    source: 'flashscore',
    oddsSource: 'Quote interne (margine 7%) - feed Flashscore',
    oddsKind: 'internal',
    oddsAvailable: true,
    bettingEnabled: !isFinal,
    sport: conf.sport,
    league,
    leagueKey: 'fs-' + conf.id,
    category: conf.label,
    title: home + ' vs ' + away,
    description: league + ' · eventi/risultati live (Flashscore). Quote interne.',
    status: isFinal ? 'closed' : (isLive ? 'live' : 'open'),
    isLive,
    createdBy: 'system',
    createdAt: nowIso(),
    closesAt: startAt,
    startAt,
    outcomes,
    winningOutcomeId: null,
    settledAt: null,
    meta: { home, away, fsId: row.AA, fsStatus: ab },
    liveScore: (hScore != null || aScore != null || detail) ? {
      home: hScore,
      away: aScore,
      clock: row.AC || null,
      period: null,
      statusDetail: detail,
      raw: { home: row.AG || null, away: row.AT || null },
    } : null,
    matchKey: makeMatchKey(home, away, startAt),
  };
}
async function fetchFlashFeed(sportId, day) {
  const url = `${FLASHSCORE_FEED_BASE}f_${sportId}_${day}_1_en_1`;
  const res = await fetch(url, {
    headers: {
      'x-fsign': FLASHSCORE_FEED_SIGN,
      'user-agent': 'Mozilla/5.0',
      'accept': '*/*',
      'referer': 'https://www.flashscore.com/',
    },
  });
  if (!res.ok) throw new Error(`Flashscore ${sportId}/${day}: ${res.status}`);
  return parseFlashFeed(await res.text());
}
async function syncFlashscore(db) {
  const result = { added: 0, updated: 0, live: 0, errors: 0 };
  for (const conf of FLASHSCORE_SPORTS) {
    for (const day of FLASHSCORE_DAYS) {
      try {
        const rows = await fetchFlashFeed(conf.id, day);
        for (const row of rows) {
          const ev = mapFlashEvent(row, conf);
          if (!ev) continue;
          if (ev.isLive) result.live++;
          let existing = ev.matchKey
            ? db.events.find((x) => x.matchKey === ev.matchKey)
            : db.events.find((x) => x.externalId === ev.externalId);
          if (!existing) existing = fuzzyEventMatch(db, ev);
          if (existing) {
            if (existing.status === 'settled' || existing.status === 'cancelled') continue;
            // Arricchisci sempre live/risultato, senza toccare quote reali/di mercato
            existing.isLive = !!ev.isLive;
            if (ev.liveScore) existing.liveScore = ev.liveScore;
            if (ev.isLive && existing.status !== 'settled') existing.status = 'live';
            const keepOdds = existing.source === 'real' ||
              existing.oddsKind === 'market' ||
              existing.oddsKind === 'current' ||
              existing.oddsKind === 'opening';
            if (!keepOdds) {
              existing.startAt = ev.startAt || existing.startAt;
              existing.closesAt = ev.closesAt || existing.closesAt;
              existing.league = ev.league;
              existing.category = ev.category;
              existing.title = ev.title;
              existing.description = ev.description;
              existing.meta = { ...(existing.meta || {}), ...(ev.meta || {}) };
              existing.outcomes = ev.outcomes;
              existing.oddsKind = ev.oddsKind;
              existing.oddsSource = ev.oddsSource;
              existing.oddsAvailable = true;
              existing.bettingEnabled = ev.bettingEnabled;
              if (!ev.isLive && !ev.bettingEnabled) existing.status = 'closed';
              if (existing.source === 'espn' || existing.source === 'sofascore') existing.source = 'flashscore';
            }
            result.updated++;
          } else {
            db.events.push(ev);
            result.added++;
          }
        }
      } catch (err) {
        result.errors++;
      }
    }
  }
  return result;
}

// ---------- Sofascore live (fonte completa; puo essere bloccata su alcune reti) ----------
const SOFASCORE_SPORTS = [
  { slug: 'football', sport: 'soccer', label: 'Calcio' },
  { slug: 'basketball', sport: 'basketball', label: 'Basket' },
  { slug: 'tennis', sport: 'tennis', label: 'Tennis' },
  { slug: 'table-tennis', sport: 'table_tennis', label: 'Tennis tavolo' },
  { slug: 'darts', sport: 'darts', label: 'Freccette' },
  { slug: 'ice-hockey', sport: 'hockey', label: 'Hockey' },
  { slug: 'volleyball', sport: 'volleyball', label: 'Volley' },
  { slug: 'handball', sport: 'handball', label: 'Pallamano' },
  { slug: 'baseball', sport: 'baseball', label: 'Baseball' },
  { slug: 'american-football', sport: 'football', label: 'Football USA' },
  { slug: 'cricket', sport: 'cricket', label: 'Cricket' },
  { slug: 'mma', sport: 'combat', label: 'MMA' },
  { slug: 'esports', sport: 'esports', label: 'eSports' },
  { slug: 'badminton', sport: 'badminton', label: 'Badminton' },
  { slug: 'snooker', sport: 'snooker', label: 'Snooker' },
];
function mapSofaEvent(ev, conf) {
  if (!ev || !ev.id) return null;
  const homeName = ev.homeTeam?.name || ev.homeTeam?.shortName || 'Casa';
  const awayName = ev.awayTeam?.name || ev.awayTeam?.shortName || 'Ospite';
  const statusType = ev.status?.type || '';
  if (statusType === 'finished' || statusType === 'ended' || statusType === 'canceled' || statusType === 'postponed') return null;
  const isLive = statusType === 'inprogress';
  const startAt = ev.startTimestamp ? new Date(ev.startTimestamp * 1000).toISOString() : null;
  const league = ev.tournament?.name || ev.tournament?.uniqueTournament?.name || conf.label;
  const outcomes = makeInternalOdds([homeName, awayName], HOUSE_MARGIN).map((o, i) => ({ id: 'out_sofa_' + ev.id + '_' + (i+1), label: o.label, odds: o.odds }));
  return {
    id: uid('ev_'),
    externalId: 'sofa_' + ev.id,
    source: 'sofascore',
    oddsSource: 'Quote interne (margine 7%) - eventi Sofascore',
    oddsKind: 'internal',
    oddsAvailable: true,
    bettingEnabled: true,
    sport: conf.sport,
    league,
    leagueKey: 'sofa-' + conf.slug,
    category: league,
    title: homeName + ' vs ' + awayName,
    description: league + ' - live/risultati (Sofascore). Quote interne.',
    status: isLive ? 'live' : 'open',
    isLive,
    createdBy: 'system',
    createdAt: nowIso(),
    closesAt: startAt,
    startAt,
    outcomes,
    liveScore: {
      home: ev.homeScore?.current ?? ev.homeScore?.display ?? null,
      away: ev.awayScore?.current ?? ev.awayScore?.display ?? null,
      clock: ev.status?.description || null,
      period: ev.lastPeriod || null,
      statusDetail: ev.status?.description || null,
    },
    matchKey: makeMatchKey(homeName, awayName, startAt),
    meta: { home: homeName, away: awayName, sofaStatus: statusType },
  };
}
async function fetchSofaSport(conf) {
  const url = 'https://www.sofascore.com/api/v1/sport/' + conf.slug + '/events/live';
  const res = await fetch(url, { headers: { accept: 'application/json', 'User-Agent': 'Mozilla/5.0', 'Accept-Language': 'en-US,en;q=0.9' } });
  if (!res.ok) throw new Error('Sofascore ' + conf.slug + ': ' + res.status);
  const data = await res.json();
  return (Array.isArray(data.events) ? data.events : []).map((ev) => mapSofaEvent(ev, conf)).filter(Boolean);
}
async function syncSofascore(db) {
  const result = { added: 0, updated: 0, live: 0, errors: 0, blocked: false };
  const betEventIds = new Set((db.bets || []).map((b) => b.eventId));
  for (const conf of SOFASCORE_SPORTS) {
    try {
      const incoming = await fetchSofaSport(conf);
      for (const ev of incoming) {
        if (ev.isLive) result.live++;
        const existing = ev.matchKey ? db.events.find((x) => x.matchKey === ev.matchKey) : db.events.find((x) => x.externalId === ev.externalId);
        if (existing) {
          if (existing.status === 'settled' || existing.status === 'cancelled') continue;
          existing.isLive = !!ev.isLive;
          existing.liveScore = ev.liveScore || existing.liveScore;
          if (existing.source === 'sofascore') {
            existing.status = ev.status;
            existing.startAt = ev.startAt || existing.startAt;
            existing.closesAt = ev.closesAt || existing.closesAt;
            existing.league = ev.league;
            existing.category = ev.category;
            existing.meta = ev.meta;
            if (existing.outcomes && existing.outcomes.some((o) => !Number.isFinite(Number(o.odds)))) ensureInternalOdds(existing);
          }
          result.updated++;
        } else {
          db.events.push(ev);
          result.added++;
        }
      }
    } catch (err) {
      result.errors++;
      if (String(err.message || '').includes('403')) result.blocked = true;
    }
  }
  const sofaEvents = (db.events || []).filter((e) => e.source === 'sofascore' && !betEventIds.has(e.id) && !e.isLive);
  if (sofaEvents.length > 800) {
    sofaEvents.sort((a, b) => new Date(a.startAt || a.createdAt) - new Date(b.startAt || b.createdAt));
    const remove = new Set(sofaEvents.slice(0, sofaEvents.length - 800).map((e) => e.id));
    db.events = db.events.filter((e) => !remove.has(e.id));
  }
  return result;
}


async function syncEspnScores(db) {
  const result = { added: 0, updated: 0, live: 0, errors: 0 };
  const betEventIds = new Set((db.bets || []).map((b) => b.eventId));
  for (const conf of ESPN_LEAGUES) {
    try {
      const incoming = await fetchEspnLeague(conf);
      for (const ev of incoming) {
        if (ev.isLive) result.live++;
        const existing = ev.matchKey ? db.events.find((x) => x.matchKey === ev.matchKey) : null;
        if (existing) {
          if (existing.status === 'settled' || existing.status === 'cancelled') continue;
          existing.isLive = !!ev.isLive;
          existing.liveScore = ev.liveScore || null;
          if (ev.stats) existing.stats = ev.stats;
          existing.espnUpdatedAt = nowIso();
          if (existing.source === 'espn') {
            existing.status = ev.status;
            existing.startAt = ev.startAt || existing.startAt;
            existing.closesAt = ev.closesAt || existing.closesAt;
            existing.league = ev.league;
            existing.category = ev.category;
            existing.meta = ev.meta;
            if (existing.outcomes && existing.outcomes.some((o) => !Number.isFinite(Number(o.odds)))) ensureInternalOdds(existing);
          } else {
            // existing real-odds event: keep real odds, but enrich live/meta
            if (!existing.matchKey) existing.matchKey = ev.matchKey;
            if (ev.isLive) {
              existing.isLive = true;
              existing.liveScore = ev.liveScore || existing.liveScore;
            } else if (ev.status === 'closed' || ev.meta?.espnStatus === 'post') {
              // ESPN says finished: clear stale live and close if not already settled
              existing.isLive = false;
              if (existing.status !== 'settled' && existing.status !== 'cancelled') existing.status = 'closed';
              if (ev.liveScore) existing.liveScore = ev.liveScore;
            }
          }
          result.updated++;
        } else {
          db.events.push(ev);
          result.added++;
        }
      }
    } catch {
      result.errors++;
    }
  }
  const espnEvents = (db.events || []).filter((e) => e.source === 'espn' && !betEventIds.has(e.id) && !e.isLive);
  if (espnEvents.length > 400) {
    espnEvents.sort((a, b) => new Date(a.startAt || a.createdAt) - new Date(b.startAt || b.createdAt));
    const remove = new Set(espnEvents.slice(0, espnEvents.length - 400).map((e) => e.id));
    db.events = db.events.filter((e) => !remove.has(e.id));
  }
  return result;
}

function averageMainPrice(pricesObj) {
  if (!pricesObj || typeof pricesObj !== 'object') return null;
  const vals = Object.values(pricesObj)
    .filter((p) => p && typeof p === 'object' && p.is_main_line && Number.isFinite(Number(p.price)) && Number(p.price) > 1)
    .map((p) => Number(p.price));
  if (!vals.length) {
    // fallback: any price
    const any = Object.values(pricesObj)
      .filter((p) => p && typeof p === 'object' && Number.isFinite(Number(p.price)) && Number(p.price) > 1)
      .map((p) => Number(p.price));
    if (!any.length) return null;
    return round2(any.reduce((a, b) => a + b, 0) / any.length);
  }
  return round2(vals.reduce((a, b) => a + b, 0) / vals.length);
}

function pickMainLine(participant) {
  const lines = Array.isArray(participant?.lines) ? participant.lines : [];
  if (!lines.length) return null;
  // prefer line whose prices include is_main_line
  const withMain = lines.find((l) => l.prices && Object.values(l.prices).some((p) => p && p.is_main_line));
  return withMain || lines[0];
}

function extractMoneyline(market) {
  if (!market || !Array.isArray(market.participants)) return null;
  const out = [];
  for (const p of market.participants) {
    const line = pickMainLine(p);
    const price = averageMainPrice(line?.prices);
    if (!price) return null;
    out.push({
      name: p.name,
      type: p.type, // TYPE_TEAM or TYPE_RESULT
      price,
    });
  }
  return out.length >= 2 ? out : null;
}

function teamDisplay(team) {
  if (!team) return null;
  const name = [team.name, team.mascot].filter(Boolean).join(' ').trim();
  return name || team.abbreviation || null;
}

function mapRundownEvent(ev, leagueConf) {
  const status = ev.score?.event_status || 'STATUS_SCHEDULED';
  const isFinal = status === 'STATUS_FINAL' || status === 'STATUS_FULL_TIME' || status === 'STATUS_PLAYED';
  const isCancelled = status === 'STATUS_CANCELED' || status === 'STATUS_CANCELLED' || status === 'STATUS_POSTPONED';
  const isLive = status === 'STATUS_IN_PROGRESS' || status === 'STATUS_HALFTIME' || status === 'STATUS_LIVE';
  const isOpen = status === 'STATUS_SCHEDULED' || status === 'STATUS_PRE';
  if (isCancelled) return null;

  // Provider odds and opening odds are intentionally ignored. Team metadata is used only to identify participants.
  const teams = Array.isArray(ev.teams_normalized) && ev.teams_normalized.length ? ev.teams_normalized : (ev.teams || []);
  const homeTeam = teams.find((t) => t.is_home) || teams[0] || null;
  const awayTeam = teams.find((t) => t.is_away) || teams.find((t) => t !== homeTeam) || null;
  const marketParticipants = (Array.isArray(ev.markets) ? ev.markets : [])
    .flatMap((market) => Array.isArray(market.participants) ? market.participants : []);
  const homeName = teamDisplay(homeTeam) || String(marketParticipants[0]?.name || '').trim();
  const awayName = teamDisplay(awayTeam) || String(marketParticipants.find((p) => p.name && p.name !== homeName)?.name || '').trim();
  if (!homeName || !awayName) return null;
  const eventDate = ev.event_date || null;
  const labels = leagueConf.sport === 'soccer'
    ? [`1 - ${homeName}`, 'X - Pareggio', `2 - ${awayName}`]
    : [homeName, awayName];
  const outcomes = labels.map((label, i) => ({
    id: `out_${ev.event_id}_${leagueConf.sport === 'soccer' ? ['1', 'x', '2'][i] : i + 1}`,
    label,
    odds: null,
  }));

  const score = ev.score ? {
    home: ev.score.score_home ?? null,
    away: ev.score.score_away ?? null,
    clock: ev.score.display_clock || null,
    period: ev.score.game_period || null,
    statusDetail: ev.score.event_status_detail || null,
  } : null;

  let suggestedWinningOutcomeId = null;
  if (isFinal && score && Number.isFinite(Number(score.home)) && Number.isFinite(Number(score.away))) {
    const hs = Number(score.home);
    const as = Number(score.away);
    if (leagueConf.sport === 'soccer') {
      if (hs > as) suggestedWinningOutcomeId = `out_${ev.event_id}_1`;
      else if (hs < as) suggestedWinningOutcomeId = `out_${ev.event_id}_2`;
      else suggestedWinningOutcomeId = `out_${ev.event_id}_x`;
    } else {
      if (hs > as) suggestedWinningOutcomeId = `out_${ev.event_id}_1`;
      else if (hs < as) suggestedWinningOutcomeId = `out_${ev.event_id}_2`;
    }
  }

  return {
    externalId: `rundown_${ev.event_id}`,
    source: 'real',
    oddsSource: 'Dati evento TheRundown · quote proprietarie',
    oddsKind: 'internal',
    sport: leagueConf.sport,
    league: leagueConf.label,
    leagueKey: leagueConf.key,
    title: `${homeName} vs ${awayName}`,
    description: `${leagueConf.label} · dati evento (pricing proprietario)`,
    category: leagueConf.label,
    status: isFinal ? 'closed' : (isLive ? 'open' : (isOpen ? 'open' : 'closed')),
    isLive,
    createdBy: 'system',
    createdAt: nowIso(),
    closesAt: eventDate ? new Date(eventDate).toISOString() : null,
    startAt: eventDate ? new Date(eventDate).toISOString() : null,
    outcomes,
    winningOutcomeId: null,
    settledAt: null,
    suggestedWinningOutcomeId,
    meta: { home: homeName, away: awayName, rundownStatus: status, venue: ev.score?.venue_name || null },
    liveScore: score,
    stats: (Array.isArray(ev.score?.score_home_by_period) && Array.isArray(ev.score?.score_away_by_period) && ev.score.score_home_by_period.length)
      ? { source: 'TheRundown', items: ev.score.score_home_by_period.map((h, i) => ({ label: 'Periodo ' + (i + 1), home: h, away: ev.score.score_away_by_period[i] ?? '-' })) }
      : null,
    matchKey: makeMatchKey(homeName, awayName, eventDate),
  };
}

async function fetchLeagueEvents(leagueConf) {
  const url = `https://therundown.io/api/v2/public/odds/${leagueConf.rundownSportId}?odds_format=decimal`;
  const res = await fetch(url, { headers: { 'accept': 'application/json' } });
  if (!res.ok) throw new Error(`Rundown ${leagueConf.label}: ${res.status}`);
  const data = await res.json();
  const events = Array.isArray(data.events) ? data.events : [];
  return events.map((ev) => mapRundownEvent(ev, leagueConf)).filter(Boolean);
}

function autoSettleEvent(db, event, winningOutcomeId, reason = 'auto') {
  if (!event || event.status === 'settled' || event.status === 'cancelled') return false;
  const score = finalScoreOf(event);
  const info = findOutcomeInfo(event, winningOutcomeId);
  const mainWinnerId = mainOutcomeFromSelection(event, info, score) || mainOutcomeFromScore(event, score);
  if (!mainWinnerId) return false;
  event.status = 'settled';
  event.winningOutcomeId = mainWinnerId;
  event.settledAt = nowIso();
  event.settlement = { type: reason, at: event.settledAt };
  settleBetsByMarkets(db, event, marketWinners(event, score, mainWinnerId), reason);
  return true;
}

async function syncRealEvents(db) {
  const results = { added: 0, updated: 0, settled: 0, leagues: [], errors: [] };
  for (const league of LEAGUES) {
    try {
      const incoming = await fetchLeagueEvents(league);
      let added = 0;
      for (const ev of incoming) {
        const existing = db.events.find((x) => x.externalId === ev.externalId);
        if (existing) {
          const hasBets = db.bets.some((b) => b.eventId === existing.id);
          const settled = existing.status === 'settled' || existing.status === 'cancelled';
          if (!settled) {
            existing.title = ev.title;
            existing.description = ev.description;
            existing.closesAt = ev.closesAt;
            existing.startAt = ev.startAt;
            existing.meta = ev.meta;
            existing.oddsSource = ev.oddsSource;
            existing.isLive = !!ev.isLive;
            existing.liveScore = ev.liveScore || null;
            if (ev.stats) existing.stats = ev.stats;
            existing.status = ev.status;
            if (!hasBets && existing.outcomes.length === ev.outcomes.length) {
              existing.outcomes = existing.outcomes.map((o, i) => ({
                ...o,
                label: ev.outcomes[i].label,
                odds: ev.outcomes[i].odds,
              }));
            } else if (!hasBets) {
              existing.outcomes = ev.outcomes;
            }
            if (ev.suggestedWinningOutcomeId) {
              const did = autoSettleEvent(db, existing, ev.suggestedWinningOutcomeId, 'auto-feed');
              if (did) results.settled++;
            }
            results.updated++;
          }
        } else {
          const newEvent = { id: uid('ev_'), ...ev };
          // never store transient field in a confusing way; keep it
          delete newEvent.suggestedWinningOutcomeId;
          db.events.push(newEvent);
          // if it came in already final (rare) try settle
          if (ev.suggestedWinningOutcomeId) {
            // need to use the stored event
            const stored = db.events[db.events.length - 1];
            // but outcomes ids match ev.outcomes ids
            const did = autoSettleEvent(db, stored, ev.suggestedWinningOutcomeId, 'auto-feed');
            if (did) results.settled++;
          }
          added++;
          results.added++;
        }
      }
      results.leagues.push({ league: league.label, count: incoming.length, added });
    } catch (err) {
      results.errors.push({ league: league.label, error: err.message });
    }
  }
  return results;
}

// ---------- auth ----------
function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  const [salt, hash] = stored.split(':');
  const test = crypto.scryptSync(password, salt, 64).toString('hex');
  try {
    return crypto.timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(test, 'hex'));
  } catch {
    return false;
  }
}

function pruneSessions(db) {
  const cutoff = Date.now() - (SESSION_TTL_HOURS * 3600 * 1000);
  const before = db.sessions.length;
  db.sessions = db.sessions.filter((s) => {
    const t = new Date(s.createdAt || 0).getTime();
    return Number.isFinite(t) && t >= cutoff;
  });
  return before !== db.sessions.length;
}

function auth(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Non autenticato' });
  const db = loadDb();
  const changed = pruneSessions(db);
  const session = db.sessions.find((s) => s.token === token);
  if (!session) { if (changed) saveDb(db); return res.status(401).json({ error: 'Sessione non valida o scaduta' }); }
  const user = db.users.find((u) => u.id === session.userId);
  if (!user) { if (changed) saveDb(db); return res.status(401).json({ error: 'Utente non trovato' }); }
  req.db = db;
  req.user = user;
  req.session = session;
  if (changed) saveDb(db);
  next();
}

function optionalAuth(req, _res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  req.db = loadDb();
  pruneSessions(req.db);
  req.user = null;
  if (token) {
    const session = req.db.sessions.find((s) => s.token === token);
    if (session) req.user = req.db.users.find((u) => u.id === session.userId) || null;
  }
  next();
}

const REGISTRATION_BONUS_SATS = 50;
const BONUS_WAGER_MULTIPLIER = 20;
const FIRST_DEPOSIT_BONUS_PCT = 1.0; // 100%
const FIRST_DEPOSIT_BONUS_CAP_SATS = 50_000;
const WEEKLY_VOLUME_TARGET_SATS = 10_000; // volume puntato in una settimana (lunedì UTC)
const WEEKLY_REWARD_SATS = 100;           // 1 premio a settimana, 20x sul bonus
const REFERRAL_REWARD_SATS = 200;         // dopo 20x + prima ricarica dell'invitato

function currentBonusWeek(now = new Date()) {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((d - yearStart) / 86400000 + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

function ensureUserBonus(u) {
  if (!u) return u;
  if (!u.bonus || typeof u.bonus !== 'object') {
    u.bonus = {
      registrationGranted: 0,
      lockedSats: 0,
      wageredSats: 0,
      wagerRequiredSats: 0,
      firstDepositBonusGranted: false,
      referralCode: String(u.id || '').replace(/[^a-zA-Z0-9]/g, '').slice(-8).toUpperCase() || null,
      referredBy: null,
      referralRewardGranted: false,
      weekly: null,
      status: 'none',
      history: [],
    };
  }
  const b = u.bonus;
  b.registrationGranted = sats(b.registrationGranted || 0);
  b.lockedSats = Math.max(0, sats(b.lockedSats || 0));
  b.wageredSats = Math.max(0, sats(b.wageredSats || 0));
  b.wagerRequiredSats = Math.max(0, sats(b.wagerRequiredSats || 0));
  b.firstDepositBonusGranted = !!b.firstDepositBonusGranted;
  b.referredBy = b.referredBy || null;
  b.referralRewardGranted = !!b.referralRewardGranted;
  if (!b.referralCode) b.referralCode = String(u.id || '').replace(/[^a-zA-Z0-9]/g, '').slice(-8).toUpperCase() || null;
  const week = currentBonusWeek();
  if (!b.weekly || b.weekly.week !== week) b.weekly = { week, wageredSats: 0, rewarded: false };
  b.weekly.wageredSats = Math.max(0, sats(b.weekly.wageredSats || 0));
  b.weekly.rewarded = !!b.weekly.rewarded;
  if (!Array.isArray(b.history)) b.history = [];
  if (b.lockedSats <= 0 && b.wagerRequiredSats > 0 && b.wageredSats >= b.wagerRequiredSats) b.status = 'unlocked';
  if (b.lockedSats <= 0 && b.wagerRequiredSats === 0) b.status = b.status || 'none';
  if (b.lockedSats > 0) b.status = 'locked';
  return u;
}
function bonusLockedAmount(u) {
  ensureUserBonus(u);
  return Math.max(0, sats(u.bonus.lockedSats || 0));
}
function withdrawableBalance(u) {
  ensureUserBonus(u);
  return Math.max(0, sats(u.balance) - bonusLockedAmount(u));
}
function grantRegistrationBonus(u) {
  ensureUserBonus(u);
  const b = u.bonus;
  if (b.registrationGranted > 0) return false;
  b.registrationGranted = REGISTRATION_BONUS_SATS;
  b.lockedSats = sats(b.lockedSats + REGISTRATION_BONUS_SATS);
  b.wagerRequiredSats = Math.max(b.wagerRequiredSats, REGISTRATION_BONUS_SATS * BONUS_WAGER_MULTIPLIER);
  b.status = 'locked';
  b.history.push({ type: 'registration_bonus', amountSats: REGISTRATION_BONUS_SATS, wagerRequiredSats: b.wagerRequiredSats, at: nowIso() });
  u.balance = sats(u.balance) + REGISTRATION_BONUS_SATS;
  return true;
}
function applyBonusWagerProgress(u, amountSats, db) {
  ensureUserBonus(u);
  const b = u.bonus;
  const amt = Math.max(0, sats(amountSats || 0));
  if (amt <= 0) return { unlocked: false, wagered: b.wageredSats };
  b.wageredSats = sats(b.wageredSats + amt);
  let unlocked = false;
  if (b.lockedSats > 0 && b.wagerRequiredSats > 0 && b.wageredSats >= b.wagerRequiredSats) {
    b.lockedSats = 0;
    b.status = 'unlocked';
    b.unlockedAt = nowIso();
    b.history.push({ type: 'bonus_unlocked', at: b.unlockedAt, wageredSats: b.wageredSats });
    unlocked = true;
    // Referral: premio una sola volta, solo se l'invitato ha completato 20x e fatto una prima ricarica.
    if (db && b.referredBy && !b.referralRewardGranted) {
      const referrer = (db.users || []).find((x) => x.id === b.referredBy);
      const deposited = (db.deposits || []).some((d) => d.userId === u.id && d.status === 'credited' && sats(d.amountSats) > 0);
      if (referrer && referrer.id !== u.id && deposited) {
        ensureUserBonus(referrer);
        referrer.balance = sats(referrer.balance + REFERRAL_REWARD_SATS);
        referrer.bonus.lockedSats = sats(referrer.bonus.lockedSats + REFERRAL_REWARD_SATS);
        referrer.bonus.wagerRequiredSats = sats(referrer.bonus.wagerRequiredSats + REFERRAL_REWARD_SATS * BONUS_WAGER_MULTIPLIER);
        referrer.bonus.status = 'locked';
        referrer.bonus.history.push({ type: 'referral_bonus', amountSats: REFERRAL_REWARD_SATS, referredUserId: u.id, at: nowIso() });
        b.referralRewardGranted = true;
        b.history.push({ type: 'referral_rewarded', referrerId: referrer.id, amountSats: REFERRAL_REWARD_SATS, at: nowIso() });
      }
    }
  }
  // Premio attività settimanale: volume puntato nella settimana corrente, max 1 volta a settimana.
  let weeklyReward = 0;
  b.weekly.wageredSats = sats(b.weekly.wageredSats + amt);
  if (!b.weekly.rewarded && b.weekly.wageredSats >= WEEKLY_VOLUME_TARGET_SATS) {
    weeklyReward = WEEKLY_REWARD_SATS;
    b.weekly.rewarded = true;
    b.lockedSats = sats(b.lockedSats + weeklyReward);
    b.wagerRequiredSats = sats(b.wagerRequiredSats + weeklyReward * BONUS_WAGER_MULTIPLIER);
    b.status = 'locked';
    b.history.push({ type: 'weekly_volume_bonus', amountSats: weeklyReward, week: b.weekly.week, wageredSats: b.weekly.wageredSats, at: nowIso() });
  }
  return { unlocked, wagered: b.wageredSats, remaining: Math.max(0, b.wagerRequiredSats - b.wageredSats), weeklyReward, referralRewardGranted: !!b.referralRewardGranted };
}
function bonusPublic(u) {
  ensureUserBonus(u);
  const b = u.bonus;
  const remaining = Math.max(0, b.wagerRequiredSats - b.wageredSats);
  return {
    registrationGranted: b.registrationGranted,
    lockedSats: b.lockedSats,
    wageredSats: b.wageredSats,
    wagerRequiredSats: b.wagerRequiredSats,
    remainingWagerSats: remaining,
    progressPct: b.wagerRequiredSats > 0 ? Math.min(100, Math.round((b.wageredSats / b.wagerRequiredSats) * 100)) : 100,
    status: b.status,
    withdrawableSats: withdrawableBalance(u),
    firstDepositBonusGranted: !!b.firstDepositBonusGranted,
    referralCode: b.referralCode || null,
    referralRewardSats: REFERRAL_REWARD_SATS,
    referralRewardGranted: !!b.referralRewardGranted,
    weekly: {
      week: b.weekly.week,
      wageredSats: b.weekly.wageredSats,
      targetSats: WEEKLY_VOLUME_TARGET_SATS,
      remainingSats: Math.max(0, WEEKLY_VOLUME_TARGET_SATS - b.weekly.wageredSats),
      rewardSats: WEEKLY_REWARD_SATS,
      rewarded: !!b.weekly.rewarded,
    },
  };
}

function publicUser(u) {
  ensureUserBonus(u);
  return { id: u.id, username: u.username, balance: sats(u.balance), createdAt: u.createdAt, currency: CURRENCY, bonus: bonusPublic(u) };
}

// ---------- auth routes ----------
const authAttempts = new Map(); // ip -> {count, resetAt}
function rateLimitAuth(req, res, next) {
  const ip = String((process.env.TRUST_PROXY === '1' && req.headers['x-forwarded-for']) || req.socket?.remoteAddress || 'local').split(',')[0].trim().slice(0, 80);
  const now = Date.now();
  const entry = authAttempts.get(ip);
  if (!entry || entry.resetAt < now) {
    authAttempts.set(ip, { count: 1, resetAt: now + 10 * 60 * 1000 });
    return next();
  }
  entry.count += 1;
  if (entry.count > 60) return res.status(429).json({ error: 'Troppi tentativi. Riprova piu tardi.' });
  return next();
}

function cleanUsername(name) {
  return String(name || '').trim();
}
function isValidUsername(name) {
  return /^[a-zA-Z0-9_]{3,24}$/.test(name);
}

app.post('/api/auth/register', rateLimitAuth, (req, res) => {
  const username = cleanUsername(req.body?.username);
  const password = String(req.body?.password || '');
  const refCode = String(req.body?.referralCode || '').replace(/[^a-zA-Z0-9]/g, '').toUpperCase().slice(0, 12);
  if (!isValidUsername(username)) {
    return res.status(400).json({ error: 'Username 3-24 caratteri (solo lettere, numeri, underscore)' });
  }
  if (password.length < 6 || password.length > 128) {
    return res.status(400).json({ error: 'Password 6-128 caratteri' });
  }
  const db = loadDb();
  const normalized = username.toLowerCase();
  if (db.users.some((u) => u.username.toLowerCase() === normalized)) {
    return res.status(409).json({ error: 'Username gia in uso' });
  }
  const user = {
    id: uid('u_'),
    username,
    passwordHash: hashPassword(password),
    balance: STARTING_BALANCE_SATS,
    createdAt: nowIso(),
  };
  grantRegistrationBonus(user);
  if (refCode) {
    const referrer = (db.users || []).find((u) => String(u.bonus?.referralCode || '').toUpperCase() === refCode);
    if (referrer && referrer.id !== user.id) {
      ensureUserBonus(referrer);
      user.bonus.referredBy = referrer.id;
    }
  }
  db.users.push(user);
  const token = uid('sess_');
  db.sessions.push({ token, userId: user.id, createdAt: nowIso() });
  saveDb(db);
  res.json({ token, user: publicUser(user) });
});

app.post('/api/auth/login', rateLimitAuth, (req, res) => {
  const username = cleanUsername(req.body?.username);
  const password = String(req.body?.password || '');
  if (!username || !password) return res.status(400).json({ error: 'Username e password richiesti' });
  const db = loadDb();
  const user = db.users.find((u) => u.username.toLowerCase() === username.toLowerCase());
  if (!user || !verifyPassword(password, user.passwordHash)) {
    return res.status(401).json({ error: 'Credenziali non valide' });
  }
  const token = uid('sess_');
  db.sessions.push({ token, userId: user.id, createdAt: nowIso() });
  saveDb(db);
  res.json({ token, user: publicUser(user) });
});

app.post('/api/auth/logout', auth, (req, res) => {
  req.db.sessions = req.db.sessions.filter((s) => s.token !== req.session.token);
  saveDb(req.db);
  res.json({ ok: true });
});

app.get('/api/me', auth, (req, res) => {
  res.json({ user: publicUser(req.user) });
});

app.get('/api/config', (_req, res) => {
  res.json({
    currency: CURRENCY,
    unit: 'sat',
    startingBalance: STARTING_BALANCE_SATS,
    bonus: {
      registrationSats: REGISTRATION_BONUS_SATS,
      wagerMultiplier: BONUS_WAGER_MULTIPLIER,
      wagerRequiredSats: REGISTRATION_BONUS_SATS * BONUS_WAGER_MULTIPLIER,
      firstDepositBonusPct: FIRST_DEPOSIT_BONUS_PCT,
      firstDepositBonusCapSats: FIRST_DEPOSIT_BONUS_CAP_SATS,
      weeklyVolumeTargetSats: WEEKLY_VOLUME_TARGET_SATS,
      weeklyRewardSats: WEEKLY_REWARD_SATS,
      referralRewardSats: REFERRAL_REWARD_SATS,
    },
    pricing: {
      mode: 'internal',
      preMatchMargin: HOUSE_MARGIN,
      liveMargin: LIVE_HOUSE_MARGIN,
      cashoutSpread: CASHOUT_SPREAD,
      modelVersion: PRICING_VERSION,
    },
    risk: {
      maxEventExposureSats: MAX_EVENT_EXPOSURE_SATS,
      maxGlobalExposureSats: MAX_GLOBAL_EXPOSURE_SATS,
    },
    lightning: {
      enabled: LIGHTNING_ENABLED,
      provider: LIGHTNING_ENABLED ? LIGHTNING_PROVIDER : null,
      deposits: LIGHTNING_ENABLED,
      withdrawals: LIGHTNING_ENABLED,
    },
  });
});

// ---------- wallet / lightning ----------
app.get('/api/wallet', auth, (req, res) => {
  const deposits = (req.db.deposits || []).filter((d) => d.userId === req.user.id).sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)).slice(0, 20);
  const withdrawals = (req.db.withdrawals || []).filter((w) => w.userId === req.user.id).sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)).slice(0, 20);
  ensureUserBonus(req.user);
  res.json({ balance: sats(req.user.balance), withdrawable: withdrawableBalance(req.user), bonus: bonusPublic(req.user), currency: CURRENCY, lightningEnabled: LIGHTNING_ENABLED, provider: LIGHTNING_PROVIDER || null, deposits, withdrawals });
});

app.post('/api/wallet/deposit/create', auth, async (req, res) => {
  try {
    const amount = sats(req.body?.amountSats);
    if (amount < MIN_DEPOSIT_SATS) return res.status(400).json({ error: `Deposito minimo ${MIN_DEPOSIT_SATS} sat` });
    if (amount > 5_000_000) return res.status(400).json({ error: 'Deposito massimo 5.000.000 sats per singola richiesta' });
    if (!LIGHTNING_ENABLED) return res.status(400).json({ error: 'Lightning non configurato sul server (imposta COINOS_TOKEN / BLINK_API_KEY / LNbits nel file .env)' });

    const payment = await createLightningInvoice(amount, `TokenBet deposito ${amount} sats - ${req.user.username}`);
    const deposit = {
      id: uid('dep_'),
      userId: req.user.id,
      type: 'lightning',
      amountSats: amount,
      status: 'pending',
      provider: LIGHTNING_PROVIDER,
      paymentHash: payment.paymentHash,
      paymentRequest: payment.paymentRequest,
      address: null,
      createdAt: nowIso(),
      paidAt: null,
      creditedAt: null,
      receivedSats: 0,
      creditedSats: 0,
    };
    mutateDb((db) => db.deposits.push(deposit));
    res.json({ deposit });
  } catch (err) {
    res.status(500).json({ error: err.message || 'Errore creazione deposito' });
  }
});

app.post('/api/wallet/deposit/create-onchain', auth, async (req, res) => {
  try {
    if (!LIGHTNING_ENABLED) return res.status(400).json({ error: 'Provider pagamenti non configurato' });
    if (LIGHTNING_PROVIDER !== 'coinos') return res.status(400).json({ error: 'Deposito on-chain automatico disponibile solo con provider Coinos (configurato).' });

    const data = await coinos('/invoice', { method: 'POST', body: JSON.stringify({ invoice: { type: 'bitcoin' } }) });
    const inv = data?.hash ? data : (data?.invoice || data);
    const address = inv?.address || inv?.text || inv?.hash;
    if (!address) return res.status(500).json({ error: 'Impossibile generare indirizzo Bitcoin' });

    const deposit = {
      id: uid('dep_'),
      userId: req.user.id,
      type: 'bitcoin',
      amountSats: 0,
      status: 'pending',
      provider: 'coinos',
      paymentHash: inv?.hash || address,
      paymentRequest: null,
      address,
      createdAt: nowIso(),
      paidAt: null,
      creditedAt: null,
      receivedSats: 0,
      creditedSats: 0,
    };
    mutateDb((db) => db.deposits.push(deposit));
    res.json({ deposit });
  } catch (err) {
    res.status(500).json({ error: err.message || 'Errore creazione indirizzo Bitcoin' });
  }
});

function applyDepositPayment(depositId, payment) {
  return mutateDb((db) => {
    const dep = db.deposits.find((d) => d.id === depositId);
    const user = db.users.find((u) => u.id === dep?.userId);
    if (!dep || !user) throw new Error('Deposito non trovato');
    if (payment.receivedSats != null) dep.receivedSats = sats(payment.receivedSats);
    const onchain = dep.type === 'bitcoin';
    let amount = 0;
    if (payment.paid && onchain) {
      amount = sats(sats(payment.receivedSats) - sats(dep.creditedSats));
    } else if (payment.paid && dep.status !== 'credited') {
      // Blink e LNbits confermano il pagamento senza importo: vale quello della invoice.
      amount = sats(payment.creditAmount ?? dep.amountSats);
    }
    if (amount <= 0) return { deposit: dep, balance: sats(user.balance), credited: false, status: payment.status };
    dep.creditedSats = sats(dep.creditedSats) + amount;
    dep.amountSats = dep.creditedSats;
    dep.status = 'credited';
    dep.paidAt ||= nowIso();
    dep.creditedAt = nowIso();
    user.balance = sats(user.balance) + amount;
    ensureUserBonus(user);
    let firstDepositBonus = 0;
    if (!user.bonus.firstDepositBonusGranted) {
      firstDepositBonus = Math.min(FIRST_DEPOSIT_BONUS_CAP_SATS, sats(amount * FIRST_DEPOSIT_BONUS_PCT));
      if (firstDepositBonus > 0) {
        user.balance = sats(user.balance + firstDepositBonus);
        user.bonus.firstDepositBonusGranted = true;
        user.bonus.lockedSats = sats(user.bonus.lockedSats + firstDepositBonus);
        user.bonus.wagerRequiredSats = sats(user.bonus.wagerRequiredSats + firstDepositBonus * BONUS_WAGER_MULTIPLIER);
        user.bonus.status = 'locked';
        user.bonus.history.push({ type: 'first_deposit_bonus', amountSats: firstDepositBonus, depositId: dep.id, at: nowIso() });
      }
    }
    return { deposit: dep, balance: sats(user.balance), credited: true, creditedAmount: amount, firstDepositBonus, bonus: bonusPublic(user) };
  });
}

app.post('/api/wallet/deposit/check', auth, async (req, res) => {
  try {
    const paymentHash = String(req.body?.paymentHash || '');
    const deposit = (req.db.deposits || []).find((d) => d.paymentHash === paymentHash && d.userId === req.user.id);
    if (!deposit) return res.status(404).json({ error: 'Deposito non trovato' });
    if (deposit.status === 'credited' && deposit.type !== 'bitcoin') return res.json({ deposit, balance: sats(req.user.balance), alreadyCredited: true });

    if (!LIGHTNING_ENABLED) return res.status(400).json({ error: 'Provider pagamenti non configurato' });
    const payment = await checkLightningInvoice(paymentHash, deposit);
    res.json(applyDepositPayment(deposit.id, payment));
  } catch (err) {
    res.status(500).json({ error: err.message || 'Errore verifica deposito' });
  }
});

app.post('/api/wallet/deposit/demo', auth, (req, res) => {
  if (LIGHTNING_ENABLED) return res.status(400).json({ error: 'Deposito demo disabilitato quando Lightning è configurato' });
  const amount = sats(req.body?.amountSats);
  if (amount < 10 || amount > 500000) return res.status(400).json({ error: 'Importo demo non valido (10 - 500000 sats)' });
  const deposit = {
    id: uid('dep_'),
    userId: req.user.id,
    amountSats: amount,
    status: 'credited',
    provider: 'demo',
    paymentHash: null,
    paymentRequest: null,
    createdAt: nowIso(),
    paidAt: nowIso(),
    creditedAt: nowIso(),
  };
  req.db.deposits.push(deposit);
  req.user.balance = sats(req.user.balance) + amount;
  saveDb(req.db);
  res.json({ deposit, balance: sats(req.user.balance), demo: true });
});

function invoiceSats(invoice) {
  const text = String(invoice).toLowerCase();
  const m = text.slice(0, text.lastIndexOf('1')).match(/^lnbc(\d+)([munp])?$/);
  if (!m) return 0;
  const perUnit = { m: 100000, u: 100, n: 0.1, p: 0.0001 };
  return Math.ceil(Number(m[1]) * (m[2] ? perUnit[m[2]] : 100000000));
}

app.post('/api/wallet/withdraw', auth, async (req, res) => {
  try {
    if (!LIGHTNING_ENABLED) return res.status(400).json({ error: 'Prelievi non configurati sul server' });
    const dest = String(req.body?.bolt11 || req.body?.address || '').trim();
    if (!dest) return res.status(400).json({ error: 'Inserisci una invoice Lightning (BOLT11) o un indirizzo Bitcoin' });

    const isOnchain = /^(bc1|[13])[a-zA-HJ-NP-Z0-9]{20,}$/i.test(dest) && !dest.toLowerCase().startsWith('ln');
    if (isOnchain && LIGHTNING_PROVIDER !== 'coinos') {
      return res.status(400).json({ error: 'Prelievo on-chain disponibile solo con provider Coinos.' });
    }

    // L'importo di una invoice Lightning è quello scritto nella invoice, mai quello dichiarato dal client.
    const declared = sats(req.body?.amountSats);
    const amountSat = isOnchain ? declared : invoiceSats(dest);
    if (!amountSat) return res.status(400).json({ error: isOnchain ? 'Specifica un importo valido in sats per il prelievo on-chain.' : 'Invoice non valida o senza importo fisso.' });
    if (declared && declared !== amountSat) return res.status(400).json({ error: `L'importo indicato non coincide con la invoice (${amountSat} sats)` });
    ensureUserBonus(req.user);
    const locked = bonusLockedAmount(req.user);
    if (locked > 0) {
      const remaining = Math.max(0, sats(req.user.bonus.wagerRequiredSats - req.user.bonus.wageredSats));
      return res.status(403).json({ error: `Prelievo bloccato fino al completamento del requisito di puntata: restano ${remaining} sats di volume da giocare.`, bonus: bonusPublic(req.user) });
    }
    if (sats(req.user.balance) < amountSat) return res.status(400).json({ error: 'Saldo insufficiente' });

    // reserve funds
    req.user.balance = sats(req.user.balance) - amountSat;
    const withdrawal = {
      id: uid('wd_'),
      userId: req.user.id,
      type: isOnchain ? 'bitcoin' : 'lightning',
      amountSats: amountSat,
      status: 'pending',
      provider: LIGHTNING_PROVIDER,
      bolt11: isOnchain ? null : dest,
      address: isOnchain ? dest : null,
      paymentHash: null,
      createdAt: nowIso(),
      paidAt: null,
    };
    req.db.withdrawals.push(withdrawal);
    saveDb(req.db);

    const update = (patch) => mutateDb((db) => {
      const w = db.withdrawals.find((x) => x.id === withdrawal.id);
      Object.assign(w, patch);
      return { withdrawal: w, balance: sats(db.users.find((u) => u.id === w.userId).balance) };
    });
    try {
      let paid;
      let paymentHash;
      if (isOnchain) {
        paid = await coinos('/bitcoin/send', { method: 'POST', body: JSON.stringify({ address: dest, amount: amountSat }) });
        paymentHash = paid?.txid || paid?.hash || null;
      } else {
        paid = await payLightningInvoice(dest);
        paymentHash = paid?.raw?.payment_hash || null;
      }
      const pending = paid?.status === 'PENDING';
      res.json(update({ paymentHash, status: pending ? 'pending' : 'paid', paidAt: pending ? null : nowIso() }));
    } catch (payErr) {
      // Un errore (es. timeout) non prova che il pagamento non sia partito:
      // niente rimborso automatico, decide l'amministratore dopo verifica.
      const state = update({ status: 'review', error: payErr.message });
      res.status(502).json({ error: 'Esito del pagamento incerto: il prelievo è in verifica.', balance: state.balance });
    }
  } catch (err) {
    res.status(500).json({ error: err.message || 'Errore prelievo' });
  }
});

app.post('/api/admin/withdrawals/:id/resolve', auth, adminOnly, (req, res) => {
  const outcome = req.body?.outcome;
  const w = req.db.withdrawals.find((x) => x.id === req.params.id);
  if (!w || (w.status !== 'review' && w.status !== 'pending')) return res.status(404).json({ error: 'Nessun prelievo da risolvere' });
  if (outcome !== 'paid' && outcome !== 'refund') return res.status(400).json({ error: 'outcome deve essere paid o refund' });
  if (outcome === 'refund') {
    const user = req.db.users.find((u) => u.id === w.userId);
    user.balance = sats(user.balance) + w.amountSats;
    w.status = 'failed';
  } else {
    w.status = 'paid';
    w.paidAt = nowIso();
  }
  saveDb(req.db);
  res.json({ withdrawal: w });
});

// ---------- events ----------
function normalizeOutcomes(outcomes) {
  if (!Array.isArray(outcomes) || outcomes.length < 2) {
    throw new Error('Servono almeno 2 esiti');
  }
  const seen = new Set();
  return outcomes.map((o, idx) => {
    const label = String(o.label || '').trim();
    const odds = Number(o.odds);
    if (!label) throw new Error(`Esito ${idx + 1}: etichetta mancante`);
    const key = label.toLowerCase();
    if (seen.has(key)) throw new Error(`Esito duplicato: "${label}"`);
    seen.add(key);
    if (!Number.isFinite(odds) || odds < 1.01) throw new Error(`Esito "${label}": quota minima 1.01`);
    return { id: uid('out_'), label, odds: round2(odds) };
  });
}

function eventMaxLiveHours(sport) {
  switch (sport) {
    case 'basketball': return 3.5;
    case 'football': case 'american_football': return 4.5;
    case 'baseball': return 5;
    case 'hockey': return 3.5;
    case 'tennis': case 'table_tennis': return 6;
    case 'volleyball': return 4;
    case 'handball': return 3;
    case 'rugby': return 3.5;
    case 'cricket': return 10;
    case 'darts': case 'snooker': return 6;
    case 'combat': return 6;
    case 'esports': return 5;
    case 'soccer':
    default: return 3.5;
  }
}
function isStaleLiveEvent(event, now = Date.now()) {
  if (!event || !event.isLive) return false;
  const start = new Date(event.startAt || event.closesAt || 0).getTime();
  if (!Number.isFinite(start) || start <= 0) {
    const created = new Date(event.createdAt || 0).getTime();
    return Number.isFinite(created) && created > 0 && (now - created) > 12 * 3600000;
  }
  const maxMs = eventMaxLiveHours(event.sport) * 3600 * 1000;
  return (now - start) > maxMs;
}
function hasKnownFinalScore(event) {
  if (!finalScoreOf(event)) return false;
  const sc = event?.liveScore || event?.score || {};
  const detail = String(sc?.statusDetail || '').toLowerCase();
  const raw = typeof sc?.raw === 'string' ? sc.raw.toLowerCase() : '';
  if (/(^|\b)(final|finale|full ?time|ft|finished|aet|aot|ended|after )/.test(detail)) return true;
  if (/^\(?\d+\s*[-:]\s*\d+(,\s*\d+\s*[-:]\s*\d+)*\)?$/.test(detail)) return true;
  if (/\d+\s*[-:]\s*\d+/.test(raw)) return true;
  return false;
}
function cleanupStaleEvents(db, now = Date.now()) {
  let changed = 0;
  for (const ev of (db.events || [])) {
    if (!ev || ev.status === 'settled' || ev.status === 'cancelled') continue;
    const start = new Date(ev.startAt || ev.closesAt || 0).getTime();
    const ageH = Number.isFinite(start) && start > 0 ? (now - start) / 3600000 : null;
    const maxH = eventMaxLiveHours(ev.sport);

    if (ev.isLive && ageH != null && ageH > maxH) {
      ev.isLive = false;
      ev.status = 'closed';
      ev.bettingEnabled = false;
      changed++;
      continue;
    }
    if (ev.isLive && (ageH == null || !Number.isFinite(start) || start <= 0)) {
      const created = new Date(ev.createdAt || 0).getTime();
      if (Number.isFinite(created) && created > 0 && (now - created) > 12 * 3600000) {
        ev.isLive = false; ev.status = 'closed'; ev.bettingEnabled = false; changed++;
      }
      continue;
    }
    if ((ev.status === 'open' || ev.status === 'live') && !ev.isLive && ageH != null && ageH > maxH + 1) {
      ev.status = 'closed';
      ev.bettingEnabled = false;
      changed++;
      continue;
    }
  }
  return changed;
}
function computeEventStatus(event) {
  if (event.status === 'settled' || event.status === 'cancelled') return event.status;
  if (event.isLive && !isStaleLiveEvent(event)) return 'live';
  if (event.isLive && isStaleLiveEvent(event)) return 'closed';
  if (event.closesAt && new Date(event.closesAt).getTime() <= Date.now()) return 'closed';
  return 'open';
}

function decorateEvent(event, db, userId) {
  const status = computeEventStatus(event);
  const bets = db.bets.filter((b) => b.eventId === event.id);
  const pools = {};
  let totalPool = 0;
  const track = (o) => { if (o?.id) pools[o.id] = 0; };
  for (const o of event.outcomes) track(o);
  for (const m of (event.markets || [])) for (const o of (m.outcomes || [])) track(o);
  for (const b of bets) {
    if (b.status === 'refunded' || b.status === 'cashed_out') continue;
    pools[b.outcomeId] = round2((pools[b.outcomeId] || 0) + b.stake);
    totalPool = round2(totalPool + b.stake);
  }
  const inactive = status === 'settled' || status === 'cancelled' || status === 'closed';
  return {
    ...event,
    status,
    pools,
    totalPool,
    betsCount: bets.length,
    isOwner: userId ? event.createdBy === userId : false,
    canManage: ADMIN_IDS.has(userId),
    oddsAvailable: inactive ? false : event.oddsAvailable,
    bettingEnabled: inactive ? false : event.bettingEnabled,
    ...riskState(db, event.id),
  };
}

app.get('/api/featured', optionalAuth, (req, res) => {
  const now = Date.now();
  let events = req.db.events.map((e) => decorateEvent(e, req.db, req.user?.id));
  events = events.filter((e) => ['open', 'live', 'closed'].includes(e.status) && e.bettingEnabled !== false && e.oddsAvailable !== false);
  // score events: main leagues + live + soon
  const scored = events.map((e) => {
    const p = leaguePriority(e);
    const start = new Date(e.startAt || e.closesAt || e.createdAt || 0).getTime() || 0;
    const soon = start > now ? Math.max(0, 24 - (start - now) / 3600000) : 0;
    const live = e.isLive ? 30 : 0;
    return { e, score: p + soon + live };
  }).filter((x) => x.score >= 40).sort((a, b) => b.score - a.score || new Date(a.e.startAt || a.e.createdAt) - new Date(b.e.startAt || b.e.createdAt));

  // pick top per league (diversity)
  const picked = [];
  const perLeague = new Map();
  for (const x of scored) {
    const key = String(x.e.category || x.e.sport || 'other');
    const n = perLeague.get(key) || 0;
    if (n >= 2) continue;
    perLeague.set(key, n + 1);
    picked.push(x.e);
    if (picked.length >= 12) break;
  }

  // group by league label
  const groupsMap = new Map();
  for (const e of picked) {
    const k = e.category || e.sport || 'Eventi principali';
    if (!groupsMap.has(k)) groupsMap.set(k, []);
    groupsMap.get(k).push({
      id: e.id, title: e.title, sport: e.sport, category: e.category,
      status: e.status, isLive: !!e.isLive, startAt: e.startAt, closesAt: e.closesAt,
      liveScore: e.liveScore || null,
      main: isMainEvent(e),
      favorite: (() => { const a = analysisForEvent(e, null); return a.favorite; })(),
    });
  }
  const groups = Array.from(groupsMap.entries()).map(([name, items]) => ({ name, items }));
  res.json({ groups, count: picked.length });
});

app.get('/api/events', optionalAuth, (req, res) => {
  const { status, q, category, sport, bettable, sort, when } = req.query;
  let events = req.db.events.map((e) => decorateEvent(e, req.db, req.user?.id));
  if (status === 'open') events = events.filter((e) => e.status === 'open' || e.status === 'live');
  else if (status && status !== 'all') events = events.filter((e) => e.status === status);
  if (category && category !== 'all') events = events.filter((e) => (e.category || '') === category);
  if (sport && sport !== 'all') events = events.filter((e) => (e.sport || 'custom') === sport);
  if (bettable === '1' || bettable === 'true') events = events.filter((e) => e.oddsAvailable !== false && e.bettingEnabled !== false);
  if (q) {
    const needle = String(q).toLowerCase();
    events = events.filter((e) =>
      e.title.toLowerCase().includes(needle) ||
      (e.description || '').toLowerCase().includes(needle) ||
      (e.category || '').toLowerCase().includes(needle) ||
      (e.league || '').toLowerCase().includes(needle)
    );
  }
  if (when === 'today' || when === 'tomorrow') {
    const now = new Date();
    const base = new Date(now.getFullYear(), now.getMonth(), now.getDate() + (when === 'tomorrow' ? 1 : 0));
    const start = base.getTime();
    const end = start + 24 * 3600 * 1000;
    events = events.filter((e) => {
      const t = new Date(e.startAt || e.closesAt || 0).getTime();
      return t >= start && t < end;
    });
  }
  const sortMode = String(sort || 'priority');
  events.sort((a, b) => {
    const sa = a.status === 'live' ? 0 : a.status === 'open' ? 1 : a.status === 'closed' ? 2 : 3;
    const sb = b.status === 'live' ? 0 : b.status === 'open' ? 1 : b.status === 'closed' ? 2 : 3;
    if (sa !== sb) return sa - sb;
    if (sortMode === 'time') {
      const da = new Date(a.startAt || a.closesAt || a.createdAt).getTime();
      const dbt = new Date(b.startAt || b.closesAt || b.createdAt).getTime();
      return da - dbt;
    }
    // priority: main championships/events first, then start time
    const pa = leaguePriority(a);
    const pb = leaguePriority(b);
    if (pa !== pb) return pb - pa;
    const da = new Date(a.startAt || a.closesAt || a.createdAt).getTime();
    const dbt = new Date(b.startAt || b.closesAt || b.createdAt).getTime();
    return da - dbt;
  });
  res.json({ events, sort: sortMode });
});

app.get('/api/leagues', (_req, res) => {
  const leagues = [
    ...LEAGUES.map((l) => ({ ...l, source: 'rundown' })),
    ...ESPN_LEAGUES.filter((l) => !LEAGUES.some((x) => x.label === l.label)).map((l) => ({ ...l, key: 'espn-' + l.key, source: 'espn' })),
  ];
  res.json({ leagues });
});

app.post('/api/events/sync-real', auth, adminOnly, async (req, res) => {
  try {
    const db = loadDb();
    const pendingAtStart = new Set((db.bets || []).filter((b) => b.status === 'pending').map((b) => b.id));
    const result = await syncRealEvents(db);
    const espn = await syncEspnScores(db);
    let live2sport = { added:0, updated:0, live:0, errors:0 };
    try { live2sport = await syncLive2Sport(db); } catch (err) { live2sport.errors++; live2sport.message = err.message; }
    let flashscore = { added:0, updated:0, live:0, errors:0 };
    try { flashscore = await syncFlashscore(db); } catch (err) { flashscore.errors++; flashscore.message = err.message; }
    let sofascore = { added:0, updated:0, live:0, errors:0, blocked:false };
    try { sofascore = await syncSofascore(db); } catch (err) { sofascore.errors++; sofascore.message = err.message; }
    const pricing = repriceAllEvents(db);
    const engineV3 = refreshEngineV3Shadow(db);
    const finalized = finalizeSync(db, pendingAtStart);
    res.json({ ok: true, ...result, espn, live2sport, flashscore, sofascore, pricing, engineV3, finalized });
  } catch (err) {
    res.status(500).json({ error: err.message || 'Errore sincronizzazione' });
  }
});

app.get('/api/events/:id', optionalAuth, async (req, res) => {
  const event = req.db.events.find((e) => e.id === req.params.id);
  if (!event) return res.status(404).json({ error: 'Evento non trovato' });
  const decorated = decorateEvent(event, req.db, req.user?.id);
  let stats = null;
  try { stats = await statsForEvent(req.db, event); } catch { stats = null; }
  const analysis = analysisForEvent(decorated, stats);
  const bets = req.db.bets
    .filter((b) => b.eventId === event.id)
    .map((b) => {
      const u = req.db.users.find((x) => x.id === b.userId);
      const info = findOutcomeInfo(event, b.outcomeId);
      return {
        id: b.id,
        username: u ? u.username : 'utente',
        outcomeId: b.outcomeId,
        outcomeLabel: info?.outcome.label || b.outcomeLabel || '(esito)',
        marketName: b.marketName || info?.market?.name || 'Esito finale',
        stake: b.stake,
        oddsAtPlacement: b.oddsAtPlacement,
        status: b.status,
        createdAt: b.createdAt,
        mine: req.user ? b.userId === req.user.id : false,
      };
    })
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  res.json({ event: decorated, bets, analysis, stats: stats || null });
});

app.get('/api/events/:id/stats', optionalAuth, async (req, res) => {
  const event = req.db.events.find((e) => e.id === req.params.id);
  if (!event) return res.status(404).json({ error: 'Evento non trovato' });
  try {
    const stats = await statsForEvent(req.db, event);
    res.json({ available: !!(stats && Array.isArray(stats.items) && stats.items.length), stats: stats || null });
  } catch {
    res.json({ available: false, stats: null });
  }
});

app.post('/api/events', auth, adminOnly, (req, res) => {
  const { title, description, category, closesAt, outcomes } = req.body || {};
  if (!title || typeof title !== 'string' || title.trim().length < 3) {
    return res.status(400).json({ error: 'Titolo minimo 3 caratteri' });
  }
  let normalizedOutcomes;
  try {
    normalizedOutcomes = normalizeOutcomes(outcomes);
  } catch (e) {
    return res.status(400).json({ error: e.message });
  }
  let closes = null;
  if (closesAt) {
    const d = new Date(closesAt);
    if (Number.isNaN(d.getTime())) return res.status(400).json({ error: 'Data chiusura non valida' });
    if (d.getTime() <= Date.now()) return res.status(400).json({ error: 'La chiusura deve essere nel futuro' });
    closes = d.toISOString();
  }
  const event = {
    id: uid('ev_'),
    title: title.trim(),
    description: String(description || '').trim(),
    category: String(category || 'Generale').trim() || 'Generale',
    status: 'open',
    createdBy: req.user.id,
    createdAt: nowIso(),
    closesAt: closes,
    outcomes: normalizedOutcomes,
    winningOutcomeId: null,
    settledAt: null,
  };
  req.db.events.push(event);
  saveDb(req.db);
  res.json({ event: decorateEvent(event, req.db, req.user.id) });
});

// ---------- betting (solo quote interne) ----------
app.post('/api/events/:id/bets', auth, (req, res) => {
  const { outcomeId, stake } = req.body || {};
  const amount = sats(stake);
  if (!Number.isFinite(amount) || amount <= 0) {
    return res.status(400).json({ error: 'Importo non valido (minimo 1 sat)' });
  }
  const event = req.db.events.find((e) => e.id === req.params.id);
  if (!event) return res.status(404).json({ error: 'Evento non trovato' });

  // Ricalcola sempre la quota interna al momento della puntata: nessuna quota esterna viene mai pagata.
  applyInternalPricing(event, req.db);
  saveDb(req.db);

  if (!isHouseEvent(event)) return res.status(403).json({ error: 'Scommesse non ammesse su questo evento' });

  const status = computeEventStatus(event);
  if (status !== 'open' && status !== 'live') return res.status(400).json({ error: 'L\'evento non è aperto alle scommesse' });
  if (event.bettingEnabled === false || event.oddsAvailable === false) return res.status(400).json({ error: 'Quote non disponibili per questo evento' });
  const risk = riskState(req.db, event.id);
  if (risk.suspended) {
    return res.status(403).json({
      error: risk.eventSuspended
        ? 'Nuove puntate sospese: limite di esposizione dell\'evento raggiunto'
        : 'Nuove puntate sospese: limite di esposizione globale raggiunto',
      risk,
    });
  }
  const info = findOutcomeInfo(event, outcomeId);
  const outcome = info?.outcome;
  if (!outcome) return res.status(400).json({ error: 'Esito non valido' });
  if (sats(req.user.balance) < amount) return res.status(400).json({ error: 'Saldo sats insufficiente' });

  req.user.balance = sats(req.user.balance) - amount;
  const bet = {
    id: uid('bet_'),
    userId: req.user.id,
    eventId: event.id,
    outcomeId: outcome.id,
    marketId: info.market?.id || null,
    marketKey: info.market?.key || null,
    marketName: info.market?.name || 'Esito finale',
    outcomeLabel: outcome.label,
    stake: amount,
    oddsAtPlacement: outcome.odds,
    potentialPayout: Math.round(amount * outcome.odds),
    status: 'pending',
    createdAt: nowIso(),
    settledAt: null,
    isLiveBet: status === 'live',
    oddsKindAtPlacement: 'internal',
    internalModelAtPlacement: event.internalModel || null,
  };
  req.db.bets.push(bet);
  const bonusProgress = applyBonusWagerProgress(req.user, amount, req.db);
  saveDb(req.db);
  res.json({ bet, balance: req.user.balance, bonus: bonusPublic(req.user), bonusProgress, event: decorateEvent(event, req.db, req.user.id) });
});

// ---------- schedine multiple ----------
app.post('/api/slips', auth, (req, res) => {
  const { legs, stake } = req.body || {};
  const amount = sats(stake);
  if (!Number.isFinite(amount) || amount <= 0) {
    return res.status(400).json({ error: 'Importo non valido (minimo 1 sat)' });
  }
  if (!Array.isArray(legs) || legs.length < 2) {
    return res.status(400).json({ error: 'La schedina richiede almeno due selezioni' });
  }
  if (legs.length > 20) return res.status(400).json({ error: 'Massimo 20 selezioni per schedina' });

  const rows = [];
  const seen = new Set();
  let combined = 1;
  for (const leg of legs) {
    const event = req.db.events.find((e) => e.id === leg?.eventId);
    if (!event) return res.status(404).json({ error: 'Evento della schedina non trovato' });
    if (!isHouseEvent(event)) return res.status(403).json({ error: 'Scommesse non ammesse su un evento della schedina' });
    applyInternalPricing(event, req.db);
    const status = computeEventStatus(event);
    if (status !== 'open' && status !== 'live') return res.status(400).json({ error: 'Un evento della schedina non è più aperto' });
    if (event.bettingEnabled === false || event.oddsAvailable === false) return res.status(400).json({ error: 'Quote non disponibili per un evento della schedina' });
    const risk = riskState(req.db, event.id);
    if (risk.suspended) return res.status(403).json({ error: 'Nuove puntate sospese per limiti di esposizione', risk });
    const info = findOutcomeInfo(event, leg.outcomeId);
    if (!info) return res.status(400).json({ error: 'Esito non valido nella schedina' });
    const key = event.id + '|' + info.outcome.id;
    if (seen.has(key)) return res.status(400).json({ error: 'Selezioni duplicate nella schedina' });
    seen.add(key);
    const odds = round2(Number(info.outcome.odds));
    if (!Number.isFinite(odds) || odds <= 1) return res.status(400).json({ error: 'Quota non disponibile per un evento della schedina' });
    combined *= odds;
    rows.push({
      eventId: event.id, outcomeId: info.outcome.id,
      marketId: info.market?.id || null, marketKey: info.market?.key || null,
      marketName: info.market?.name || 'Esito finale',
      outcomeLabel: info.outcome.label, eventTitle: event.title,
      oddsAtPlacement: odds,
    });
  }
  if (sats(req.user.balance) < amount) return res.status(400).json({ error: 'Saldo sats insufficiente' });

  const combinedOdds = round2(combined);
  req.user.balance = sats(req.user.balance) - amount;
  const slip = {
    id: uid('slip_'),
    userId: req.user.id,
    legs: rows,
    stake: amount,
    combinedOdds,
    potentialPayout: sats(Math.round(amount * combinedOdds)),
    status: 'pending',
    payout: 0,
    createdAt: nowIso(),
    settledAt: null,
  };
  req.db.slips.push(slip);
  const bonusProgress = applyBonusWagerProgress(req.user, amount, req.db);
  saveDb(req.db);
  res.json({ slip, balance: req.user.balance, bonus: bonusPublic(req.user), bonusProgress });
});

app.get('/api/my/slips', auth, (req, res) => {
  const slips = (req.db.slips || [])
    .filter((slip) => slip.userId === req.user.id)
    .map((slip) => ({
      ...slip,
      legs: (slip.legs || []).map((leg) => {
        const event = req.db.events.find((e) => e.id === leg.eventId);
        const lr = (slip.legResults || []).find((r) => r.eventId === leg.eventId && r.outcomeId === leg.outcomeId);
        return {
          ...leg,
          eventTitle: event?.title || leg.eventTitle || '(evento rimosso)',
          eventStatus: event ? computeEventStatus(event) : 'unknown',
          result: lr ? (lr.win ? 'won' : (lr.push ? 'void' : 'lost')) : null,
        };
      }),
    }))
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  res.json({ slips, balance: req.user.balance });
});

// ---------- cash-out ----------
app.get('/api/bets/:id/cashout', auth, (req, res) => {
  const bet = req.db.bets.find((b) => b.id === req.params.id && b.userId === req.user.id);
  if (!bet) return res.status(404).json({ error: 'Giocata non trovata' });
  const event = req.db.events.find((e) => e.id === bet.eventId);
  const quote = cashoutQuote(req.db, bet, event);
  if (quote.available) saveDb(req.db);
  res.json(quote);
});

app.post('/api/bets/:id/cashout', auth, (req, res) => {
  const bet = req.db.bets.find((b) => b.id === req.params.id && b.userId === req.user.id);
  if (!bet) return res.status(404).json({ error: 'Giocata non trovata' });
  if (bet.status !== 'pending') return res.status(400).json({ error: 'Questa giocata non può essere chiusa' });
  const event = req.db.events.find((e) => e.id === bet.eventId);
  if (!event) return res.status(400).json({ error: 'Evento non trovato' });
  if (!isHouseEvent(event)) return res.status(403).json({ error: 'Cash-out non ammesso su questo evento' });
  if (computeEventStatus(event) !== 'live') return res.status(400).json({ error: 'Cash-out disponibile solo mentre la partita è in corso' });
  const quote = cashoutQuote(req.db, bet, event);
  if (!quote.available) return res.status(400).json({ error: quote.reason || 'Cash-out non disponibile in questo momento' });

  bet.status = 'cashed_out';
  bet.cashoutAmount = quote.amount;
  bet.cashoutOdds = quote.odds;
  bet.cashoutFairOdds = quote.fairOdds;
  bet.cashoutAt = nowIso();
  bet.settledAt = bet.cashoutAt;
  bet.cashoutModel = { probability: quote.probability, probabilities: event.internalModel?.probabilities || [], spread: CASHOUT_SPREAD };
  req.user.balance = sats(req.user.balance) + quote.amount;
  saveDb(req.db);
  res.json({ bet, balance: req.user.balance, event: decorateEvent(event, req.db, req.user.id) });
});

// ---------- settle / cancel ----------
app.post('/api/events/:id/settle', auth, adminOnly, (req, res) => {
  const { outcomeId, winningOutcomeId, homeScore, awayScore } = req.body || {};
  const selectedId = outcomeId || winningOutcomeId;
  const event = req.db.events.find((e) => e.id === req.params.id);
  if (!event) return res.status(404).json({ error: 'Evento non trovato' });
  if (event.status === 'settled' || event.status === 'cancelled') {
    return res.status(400).json({ error: 'Evento già chiuso' });
  }
  const hasHome = homeScore !== undefined && homeScore !== '';
  const hasAway = awayScore !== undefined && awayScore !== '';
  if (hasHome !== hasAway) return res.status(400).json({ error: 'Inserisci entrambi i punteggi' });
  if (hasHome) {
    const h = Number(homeScore), a = Number(awayScore);
    if (!Number.isFinite(h) || !Number.isFinite(a) || h < 0 || a < 0) {
      return res.status(400).json({ error: 'Punteggi non validi' });
    }
    event.liveScore = { ...(event.liveScore || {}), home: h, away: a };
  }
  if (!Array.isArray(event.markets) || !event.markets.length || hasHome) applyInternalPricing(event, req.db);

  const info = findOutcomeInfo(event, selectedId);
  if (!info) return res.status(400).json({ error: 'Esito vincente non valido' });
  const score = finalScoreOf(event);
  const mainWinnerId = mainOutcomeFromSelection(event, info, score);
  if (!mainWinnerId) {
    return res.status(400).json({ error: 'Per questo mercato inserisci il risultato finale per liquidare' });
  }
  event.status = 'settled';
  event.winningOutcomeId = mainWinnerId;
  event.settledAt = nowIso();
  event.settlement = { type: 'manual', at: event.settledAt };

  const eventBets = req.db.bets.filter((b) => b.eventId === event.id && b.status === 'pending');
  const summary = settleBetsByMarkets(req.db, event, marketWinners(event, score, mainWinnerId), 'manual');
  summary.settledBets = eventBets.length;
  const slipSummary = settleSlips(req.db);

  saveDb(req.db);
  const freshUser = req.db.users.find((u) => u.id === req.user.id);
  res.json({
    event: decorateEvent(event, req.db, req.user.id),
    summary,
    slips: slipSummary,
    balance: freshUser?.balance ?? req.user.balance,
  });
});

app.post('/api/events/:id/cancel', auth, adminOnly, (req, res) => {
  const event = req.db.events.find((e) => e.id === req.params.id);
  if (!event) return res.status(404).json({ error: 'Evento non trovato' });
  if (event.status === 'settled' || event.status === 'cancelled') {
    return res.status(400).json({ error: 'Evento già chiuso' });
  }
  event.status = 'cancelled';
  event.settledAt = nowIso();
  const eventBets = req.db.bets.filter((b) => b.eventId === event.id && b.status === 'pending');
  for (const b of eventBets) {
    b.status = 'refunded';
    b.settledAt = event.settledAt;
    const u = req.db.users.find((x) => x.id === b.userId);
    if (u) u.balance = sats(u.balance) + sats(b.stake);
  }
  const slipSummary = settleSlips(req.db);
  saveDb(req.db);
  const freshUser = req.db.users.find((u) => u.id === req.user.id);
  res.json({ event: decorateEvent(event, req.db, req.user.id), refunded: eventBets.length, slips: slipSummary, balance: freshUser.balance });
});

// ---------- bets / leaderboard ----------
app.get('/api/my/bets', auth, (req, res) => {
  const table = buildStrengthTable(req.db);
  const bets = req.db.bets
    .filter((b) => b.userId === req.user.id)
    .map((b) => {
      const event = req.db.events.find((e) => e.id === b.eventId);
      const info = findOutcomeInfo(event, b.outcomeId);
      const cashout = (b.status === 'pending' && event && computeEventStatus(event) === 'live')
        ? cashoutQuote(req.db, b, event, table)
        : null;
      return {
        ...b,
        eventTitle: event?.title || '(evento rimosso)',
        outcomeLabel: info?.outcome.label || b.outcomeLabel || '(esito)',
        marketName: b.marketName || info?.market?.name || 'Esito finale',
        eventStatus: event ? computeEventStatus(event) : 'unknown',
        winningOutcomeId: event?.winningOutcomeId || null,
        currentOdds: info?.outcome.odds ?? null,
        cashout,
      };
    })
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  saveDb(req.db);
  res.json({ bets, balance: req.user.balance });
});

app.get('/api/leaderboard', (_req, res) => {
  const db = loadDb();
  const users = db.users
    .map((u) => {
      const bets = db.bets.filter((b) => b.userId === u.id);
      const won = bets.filter((b) => b.status === 'won').length;
      const lost = bets.filter((b) => b.status === 'lost').length;
      return { username: u.username, balance: u.balance, bets: bets.length, won, lost };
    })
    .sort((a, b) => b.balance - a.balance)
    .slice(0, 20);
  res.json({ users });
});

app.get('/api/engine/v3/status', (_req, res) => {
  const state = readEngineState(ENGINE_V3_STATE_PATH);
  res.json({
    engineVersion: state.engineVersion || '3.2.0',
    mode: state.mode || 'shadow',
    updatedAt: state.updatedAt,
    policy: state.policy || { providerOddsAllowed: false, productionPublishingEnabled: false },
    summary: state.summary || { supportedSports: 15, candidateEvents: 0, shadowEligible: 0, blocked: 0 },
    bySport: state.bySport || {},
    dataQuality: state.dataQuality?.totals || null,
  });
});

app.get('/api/engine/v3/data-intelligence', (_req, res) => {
  const state = readEngineState(ENGINE_V3_STATE_PATH);
  const report = state.dataIntelligence;
  if (!report) return res.status(503).json({ ok: false, error: 'Data Intelligence report non ancora generato' });
  res.json({
    ok: true,
    generatedAt: report.generatedAt,
    policy: report.policy,
    totals: report.totals,
    bySource: report.bySource,
    matches: (report.matches || []).slice(0, 100),
    rejected: (report.rejected || []).slice(0, 100),
  });
});

// ---------- fallback ----------
app.get('*', (req, res) => {
  if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'Not found' });
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Auto-sync real events + auto-check pending deposits (privacy-first logging)
function refreshEngineV3Shadow(db) {
  try {
    const state = runShadowEngine(db, { includeBacktests: false });
    writeEngineState(ENGINE_V3_STATE_PATH, state);
    return { ok: true, summary: state.summary, updatedAt: state.updatedAt };
  } catch (error) {
    console.error('[engine-v3] shadow error:', error?.message || error);
    return { ok: false, error: 'Shadow engine non disponibile' };
  }
}

const AUTO_SYNC_MS = 30 * 1000;
let syncInFlight = false;

async function autoCheckPendingDeposits(db) {
  let creditedCount = 0;
  const pending = (db.deposits || []).filter((d) => d.status === 'pending' && d.paymentHash && d.userId);
  for (const dep of pending.slice(0, 30)) {
    try {
      const payment = await checkLightningInvoice(dep.paymentHash, dep);
      if (applyDepositPayment(dep.id, payment).credited) creditedCount++;
    } catch {
      // silent (privacy-first / no sensitive logs)
    }
  }
  return { checked: pending.length, credited: creditedCount };
}

async function autoSync() {
  if (syncInFlight) return;
  syncInFlight = true;
  try {
    const db = loadDb();
    const pendingAtStart = new Set((db.bets || []).filter((b) => b.status === 'pending').map((b) => b.id));
    const r = await syncRealEvents(db);
    const e = await syncEspnScores(db);
    let l2s = { added:0, updated:0, live:0, errors:0 };
    try { l2s = await syncLive2Sport(db); } catch { l2s.errors++; }
    let fs = { added:0, updated:0, live:0, errors:0 };
    try { fs = await syncFlashscore(db); } catch { fs.errors++; }
    let s = { added:0, updated:0, live:0, errors:0, blocked:false };
    try { s = await syncSofascore(db); } catch { s.errors++; }
    let dep = { checked: 0, credited: 0 };
    const pricing = repriceAllEvents(db);
    const engineV3 = refreshEngineV3Shadow(db);
    pruneSessions(db);
    const finalized = finalizeSync(db, pendingAtStart);
    if (LIGHTNING_ENABLED) dep = await autoCheckPendingDeposits(loadDb());
    console.log(`[sync] ok rundown +${r.added}/~${r.updated} espn +${e.added}/~${e.updated} l2s +${l2s.added}/~${l2s.updated} flash +${fs.added}/~${fs.updated} live=${(e.live||0)+(l2s.live||0)+(fs.live||0)+(s.live||0)}${s.blocked?' sofa=BLOCKED':''} priced=${pricing.repriced} v3shadow=${engineV3.ok ? engineV3.summary.shadowEligible : 'error'} deposits=${dep.credited}/${dep.checked} slips=${finalized.slips.settled}`);
  } catch {
    console.error('[sync] error');
  } finally {
    syncInFlight = false;
  }
}

app.listen(PORT, () => {
  console.log(`Betting app in esecuzione su http://localhost:${PORT}`);
  // initial sync in background
  if (process.env.DISABLE_AUTOSYNC === '1') return;
  autoSync();
  setInterval(autoSync, AUTO_SYNC_MS);
});
