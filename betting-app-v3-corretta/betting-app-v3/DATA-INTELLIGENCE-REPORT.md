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
| TheRundown | Free tier allows internal business/personal use; delayed schedules, scores and results; end-user display requires Pro | Enabled for internal factual modeling/consensus only; never public display or bet settlement |
| Live2Sport API | Public API described for personal analytics, academic work and prototyping | Disabled for commercial bookmaker use |
| Live2Sport 2026 dataset | Publisher states CC BY 4.0 | Historical model training only, attribution required; not live consensus |
| football-data.org | Free tier: 12 competitions, delayed scores, fixtures/tables, 10 calls/min | Candidate only; commercial/model rights need confirmation |
| API-Football | Free tier: 100 requests/day | Candidate only; commercial rights not confirmed |
| TheSportsDB | Free API for development/testing; publishing app requires paid plan | Development/testing only |
| OpenLigaDB | ODbL 1.0 data, but service terms describe hobby/specialist use and ask larger projects to contact operator | Disabled pending written commercial scope confirmation |
| ESPN / Sofascore / Flashscore | Public web availability does not establish a licensed commercial feed; Sofascore expressly cautions against using it to verify bets | Retained for provenance only; excluded from consensus |
| Cricsheet | ODbL attribution or CC BY 4.0 for XML | Historical cricket training only |
| StatsBomb Open Data | Public research data with source-specific conditions | Research-only; excluded from commercial pipeline pending rights review |
| Jeff Sackmann ATP/WTA | CC BY-NC-SA | Non-commercial research only; excluded |
| The Odds API | Free tier is odds-oriented and narrowly limited | Explicitly excluded from factual results and probability inputs |

## Reconciliation changes

- Added source-level license and permission metadata.
- Enforced policy before observations enter live consensus.
- Added counts for valid, eligible, policy-excluded observations and per-source eligibility.
- Kept the odds-free normalizer: bookmaker prices are not copied into factual observations.
- Historical-only datasets cannot become live result-verification providers.
- Tests can inject a test-only source registry to validate consensus mechanics without weakening production policy.

## Important limits

- This change is a policy gate and source inventory, not yet a set of new live API collectors.
- Only TheRundown is currently approved by the reviewed free-tier terms for internal business use; the other candidates remain disabled until their commercial rights are clear.
- No source in this registry is authorized to settle customer bets.
- The free TheRundown plan is delayed and quota-limited; it cannot be treated as a real-time feed.
- Provider trust weights are not statistically calibrated. The currently approved internal feed uses a neutral weight; no source is assigned a fabricated accuracy score.
- Do not promote model outputs to production until multi-source data coverage, historical backtests, calibration and source rights are independently validated.
