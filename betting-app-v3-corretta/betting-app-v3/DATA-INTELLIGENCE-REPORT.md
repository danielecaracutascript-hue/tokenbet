# Data Intelligence V3.8 — source policy and reconciliation

## Source policy implemented

A zero-cost endpoint is not automatically licensed for a commercial bookmaker. The runtime registry now separates:
- internal model use;
- live factual consensus;
- public display;
- bet settlement;
- historical training-only data.

Only a source explicitly enabled for internal modeling and live consensus can enter the operational reconciliation clusters. Public display and bet settlement remain separate permissions and are not granted by this registry.

### Current source decisions

| Source | Free access / license evidence | Current runtime treatment |
|---|---|---|
| TheRundown | Free tier allows internal business/personal use; end-user display requires Pro. Public schedule endpoint returns a no-odds snapshot up to 30 minutes old, 7 days of finals and 6 days ahead | Enabled for internal factual modeling/consensus only; collector writes a separate archive; never public display or bet settlement |
| Live2Sport API | Public API described for personal analytics, academic work and prototyping | Disabled for commercial bookmaker use |
| Live2Sport 2026 dataset | Hugging Face dataset card: CC BY 4.0; 331,831 finished matches across 26 sports / 2,559 competitions | Enabled for historical model training and historical cross-check with attribution; importer strips odds, implied probabilities and TV channels |
| OpenFootball football.json | CC0 public-domain dedication; historical fixtures/results, latest season refreshed daily | Enabled for historical model training only; date-only timestamps handled conservatively |
| football.csv | CC0-1.0 repositories | Enabled for historical model training when imported; not a live consensus feed |
| Schochastics football results | Open Data Commons Attribution 1.0; 1.2M+ matches through 2023 | Enabled for historical model training with attribution; older records require quality checks |
| Wyscout open event dataset | CC BY 4.0; 1,941 matches across seven competitions | Enabled for historical model training with attribution; not a live results feed |
| football-data.org | Free tier: 12 competitions, delayed scores, fixtures/tables, 10 calls/min | Candidate only; commercial/model rights need confirmation |
| API-Football | Free tier: 100 requests/day | Candidate only; commercial rights not confirmed |
| TheSportsDB | Free API for development/testing; publishing app requires paid plan | Development/testing only |
| OpenLigaDB | ODbL 1.0 data, but service terms describe hobby/specialist use and ask larger projects to contact operator | Disabled pending written commercial scope confirmation |
| ESPN / Sofascore / Flashscore | Public web availability does not establish a licensed commercial feed; Sofascore expressly cautions against using it to verify bets | Retained for provenance only; excluded from consensus |
| Cricsheet | ODbL attribution or CC BY 4.0 for XML | Historical cricket training only |
| StatsBomb Open Data | Public research data with source-specific conditions | Research-only; excluded from commercial pipeline pending rights review |
| Jeff Sackmann ATP/WTA | CC BY-NC-SA | Non-commercial research only; excluded |
| The Odds API | Free tier is odds-oriented and narrowly limited | Explicitly excluded from factual results and probability inputs |

## Live collector

- Added a TheRundown public schedule collector for all supported sports returned by its sports directory.
- Added an OpenFootball CC0 collector for multi-season soccer results and fixtures.
- Added a Live2Sport 2026 CC BY 4.0 CSV/GZIP importer for the sports currently supported by TokenBet's sport registry. It imports only match identity, timestamps, final scores and outcome, discarding odds/probabilities/broadcast data; unsupported sport categories are rejected rather than mapped incorrectly.
- Registered football.csv (CC0), Schochastics results (ODC-BY) and Wyscout open events (CC BY 4.0) as historical training sources.
- It requests only the no-odds public schedule endpoint, never markets/prices.
- It requires `THERUNDOWN_API_KEY`, throttles calls conservatively and stores output in `data/feeds/therundown-public.json`.
- The feed archive is separate from `db.json`; it is not exposed to end users and is not used to settle customer bets.
- `npm run engine:collect:therundown` refreshes the live-window archive. `npm run engine:collect:openfootball` refreshes the historical soccer archive (season arguments are optional). `npm run engine:data-audit` includes both in the internal source reconciliation report. `npm run engine:shadow` loads both as internal training history only.

## Reconciliation changes

- Separate `live` and `historical` reconciliation modes. Historical datasets can be compared without being promoted to live sources.
- A result/score is marked verified only when at least two distinct source-independence groups agree; aliases or datasets in the same source family do not count twice.
- Date-only historical results match timestamped feeds only on the same calendar date and are considered knowable at the conservative end-of-day boundary, preventing same-day look-ahead leakage.

- Added source-level license and permission metadata.
- Enforced policy before observations enter live consensus.
- Added counts for valid, eligible, policy-excluded observations and per-source eligibility.
- Kept the odds-free normalizer: bookmaker prices are not copied into factual observations.
- Historical-only datasets cannot become live result-verification providers.
- Model training now applies the same source permission gate; unapproved sources cannot enter Elo, Poisson or specialist-model history.
- Tests can inject a test-only source registry to validate consensus mechanics without weakening production policy.

## Important limits

- This change is a policy gate and source inventory, not yet a set of new live API collectors.
- Only TheRundown is currently approved by the reviewed free-tier terms for internal business use; the other candidates remain disabled until their commercial rights are clear.
- No source in this registry is authorized to settle customer bets.
- The free TheRundown plan is delayed and quota-limited; it cannot be treated as a real-time feed.
- Provider trust weights are not statistically calibrated. The currently approved internal feed uses a neutral weight; no source is assigned a fabricated accuracy score.
- Do not promote model outputs to production until multi-source data coverage, historical backtests, calibration and source rights are independently validated.
