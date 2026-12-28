/**
 * Sports data source and licensing registry.
 *
 * A free endpoint is not automatically licensed for a commercial bookmaker.
 * Only sources explicitly approved for internal modeling and live consensus
 * may influence the operational factual consensus. Public display and bet
 * settlement are separate permissions and remain disabled by default.
 */
const policy = (values) => Object.freeze({
  internalModeling: false,
  liveConsensus: false,
  historicalCrossCheck: false,
  publicDisplay: false,
  betSettlement: false,
  ...values,
});

export const DATA_SOURCES = Object.freeze({
  // Existing feeds: retained for provenance/audit, but not trusted for use
  // until the relevant API/data licence is confirmed in writing.
  espn: { label: 'ESPN', role: 'candidate-reference', enabled: false, trust: null, licenseStatus: 'unverified', permissions: policy({}) },
  sofascore: { label: 'Sofascore', role: 'reference-only', enabled: false, trust: null, licenseStatus: 'not-approved-for-betting-verification', permissions: policy({}) },
  flashscore: { label: 'Flashscore', role: 'candidate-reference', enabled: false, trust: null, licenseStatus: 'unverified-no-api-license-confirmed', permissions: policy({}) },

  // TheRundown Free terms allow internal business/personal use, but not
  // display to end users. This is not permission to settle customer bets.
  therundown: {
    label: 'TheRundown', role: 'sports-data', enabled: true, trust: 1, independenceGroup: 'therundown',
    licenseStatus: 'free-internal-use-only',
    limits: { dataPointsPerDay: 20000, dataPointsPerMonth: 200000, delayMinutes: 5 },
    publicSchedule: { maximumDelayMinutes: 30, lookbackDays: 7, upcomingDays: 6, includesOdds: false },
    permissions: policy({ internalModeling: true, liveConsensus: true, historicalCrossCheck: true }),
  },

  // Public API is described for personal analytics, academic projects and
  // prototyping; its API is not enabled for a commercial bookmaker.
  live2sport: { label: 'Live2Sport API', role: 'candidate-reference', enabled: false, trust: null, licenseStatus: 'noncommercial-api-use', permissions: policy({}) },
  // Separate 2026 snapshot is stated to be CC BY 4.0; historical training
  // only, with attribution. Never treated as a live result-verification feed.
  live2sport_dataset: {
    label: 'Live2Sport 2026 Dataset', role: 'historical-training', enabled: true, trust: null, independenceGroup: 'live2sport-dataset',
    licenseStatus: 'cc-by-4.0-attribution-required',
    permissions: policy({ internalModeling: true, historicalCrossCheck: true }),
    historicalTrainingOnly: true,
  },

  // Free tiers exist, but the reviewed public material does not clearly
  // grant commercial bookmaker/model rights. Keep disabled pending approval.
  football_data_org: { label: 'football-data.org', role: 'candidate-reference', enabled: false, trust: null, licenseStatus: 'commercial-rights-unconfirmed', permissions: policy({}) },
  api_football: { label: 'API-Football', role: 'candidate-reference', enabled: false, trust: null, licenseStatus: 'commercial-rights-unconfirmed', permissions: policy({}) },
  thesportsdb: { label: 'TheSportsDB', role: 'development-testing-only', enabled: false, trust: null, licenseStatus: 'free-plan-development-testing-only', permissions: policy({}) },
  openligadb: { label: 'OpenLigaDB', role: 'candidate-reference', enabled: false, trust: null, licenseStatus: 'odbl-1.0-commercial-scope-confirmation-required', permissions: policy({}) },

  // Public-domain / openly licensed historical football results and match data.
  openfootball: {
    label: 'OpenFootball football.json', role: 'historical-training', enabled: true, trust: null, independenceGroup: 'openfootball-community',
    licenseStatus: 'cc0-1.0-public-domain', permissions: policy({ internalModeling: true, historicalCrossCheck: true }),
    historicalTrainingOnly: true, attributionRequired: false,
  },
  footballcsv: {
    label: 'football.csv', role: 'historical-training', enabled: true, trust: null, independenceGroup: 'openfootball-community',
    licenseStatus: 'cc0-1.0-public-domain', permissions: policy({ internalModeling: true, historicalCrossCheck: true }),
    historicalTrainingOnly: true, attributionRequired: false,
  },
  schochastics_football: {
    label: 'Schochastics football results', role: 'historical-training', enabled: true, trust: null, independenceGroup: 'schochastics-aggregate',
    licenseStatus: 'odc-by-1.0-attribution-required', permissions: policy({ internalModeling: true, historicalCrossCheck: true }),
    historicalTrainingOnly: true, attributionRequired: true,
  },
  wyscout_open: {
    label: 'Wyscout open match events', role: 'historical-training', enabled: true, trust: null, independenceGroup: 'wyscout-original',
    licenseStatus: 'cc-by-4.0-attribution-required', permissions: policy({ internalModeling: true, historicalCrossCheck: true }),
    historicalTrainingOnly: true, attributionRequired: true,
  },

  // Open datasets suitable for offline model research/training only.
  cricsheet: {
    label: 'Cricsheet', role: 'historical-training', enabled: true, trust: null, independenceGroup: 'cricsheet-original',
    licenseStatus: 'odbl-attribution-or-cc-by-4.0-xml',
    permissions: policy({ internalModeling: true, historicalCrossCheck: true }),
    historicalTrainingOnly: true,
  },
  statsbomb_open_data: { label: 'StatsBomb Open Data', role: 'research-only', enabled: false, trust: null, licenseStatus: 'research-use-terms-review-required', permissions: policy({}) },
  tennis_sackmann: { label: 'Jeff Sackmann ATP/WTA', role: 'research-only', enabled: false, trust: null, licenseStatus: 'cc-by-nc-sa-noncommercial', permissions: policy({}) },

  // Odds are categorically excluded from the factual data and prediction
  // input pipeline, regardless of the free quota.
  the_odds_api: { label: 'The Odds API', role: 'odds-only-excluded', enabled: false, trust: null, licenseStatus: 'not-a-factual-results-source', permissions: policy({}) },
});

const ALIASES = new Map([
  ['espn', 'espn'], ['sofascore', 'sofascore'], ['flashscore', 'flashscore'],
  ['therundown', 'therundown'], ['the rundown', 'therundown'], ['real', 'therundown'], ['rundown', 'therundown'],
  ['live2sport', 'live2sport'], ['l2s', 'live2sport'],
  ['football data.org', 'football_data_org'], ['football-data.org', 'football_data_org'],
  ['api football', 'api_football'], ['api-football', 'api_football'],
  ['thesportsdb', 'thesportsdb'], ['the sports db', 'thesportsdb'],
  ['openligadb', 'openligadb'], ['open liga db', 'openligadb'],
  ['openfootball', 'openfootball'], ['football.json', 'openfootball'],
  ['footballcsv', 'footballcsv'], ['football.csv', 'footballcsv'],
  ['schochastics', 'schochastics_football'], ['schochastics football', 'schochastics_football'],
  ['wyscout', 'wyscout_open'], ['wyscout open data', 'wyscout_open'],
  ['cricsheet', 'cricsheet'], ['statsbomb', 'statsbomb_open_data'],
  ['statsbomb open data', 'statsbomb_open_data'],
  ['jeff sackmann', 'tennis_sackmann'], ['sackmann', 'tennis_sackmann'],
  ['live2sport dataset', 'live2sport_dataset'],
  ['the odds api', 'the_odds_api'], ['theoddsapi', 'the_odds_api'],
]);

export function normalizeSource(value) {
  const key = String(value ?? '').trim().toLowerCase().replace(/[_-]+/g, ' ');
  return ALIASES.get(key) ?? null;
}

export function getSourceConfig(value) {
  const key = normalizeSource(value);
  return key ? DATA_SOURCES[key] : null;
}

export function isSourceEligibleForLiveConsensus(value, sourceRegistry = DATA_SOURCES) {
  const key = normalizeSource(value);
  const config = key ? sourceRegistry[key] : null;
  return Boolean(config?.enabled && config?.permissions?.internalModeling && config?.permissions?.liveConsensus);
}

export function isSourceEligibleForHistoricalCrossCheck(value, sourceRegistry = DATA_SOURCES) {
  const key = normalizeSource(value);
  const config = key ? sourceRegistry[key] : null;
  return Boolean(config?.enabled && config?.permissions?.internalModeling && config?.permissions?.historicalCrossCheck);
}
