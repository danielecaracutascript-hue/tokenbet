# Betting App — Engine V3.7 implementation note

## Scope

This increment adds an experimental verified-score margin model for basketball, ice hockey and American football. Soccer remains on its separate competition-specific Poisson model. Other sports retain their existing result-rating baseline until their own score semantics and datasets are available.

## Model

- Uses only final scores already accepted by the strict historical training pipeline.
- Uses the pre-event chronological record set supplied by the predictor.
- Estimates a neutralized team margin from historical score differentials and an observed home-advantage term.
- Estimates uncertainty from the empirical variance of historical margins and maps the expected margin to a two-way win probability with a normal CDF approximation.
- Requires at least 80 verified score records for the sport and at least 8 score observations for each participant.
- Does not generate totals, handicaps, period markets, player props or other markets; those require separate validated joint distributions.
- Does not read provider odds, bookmaker prices or market prices.
- Remains development/shadow only and cannot publish prices.

## Safety and limitations

This is an experimental baseline, not a validated professional model. The score records are still single-feed unless the upstream data pipeline independently corroborates them. Home/away and team identity quality remain material risks. A sufficiently large sample is a necessary condition, not proof of predictive edge. Production pricing remains disabled.

## Repository baseline discrepancy

The GitHub repository supplied for this work contains package version 2.4.0 and engine version 3.4.0, not the previously described V3.6 artifacts. This branch is therefore based on the actual repository contents, not an assumed or reconstructed V3.6 archive.

## Validation

Automated tests cover normalized probabilities, insufficient-sample blocking, unsupported sports, non-mutation of input history, integration into the live prediction pipeline, and specialist walk-forward evaluation using synthetic final-score fixtures. A GitHub Actions run on the current branch head completed successfully: dependency installation (`npm ci`) and the full Node test command (`npm test`) both passed. The pull-request-triggered duplicate run is still queued; the successful push run validates the exact same head commit. This is a software test result, not evidence of predictive performance or production readiness.
