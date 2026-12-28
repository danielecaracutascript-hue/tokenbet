# Betting App — Engine V3.7 (Independent)

## Stato della consegna

Questa versione introduce l'architettura proprietaria V3 e la integra nel server esistente in **modalità shadow**. Il bookmaker attuale, i suoi account e i flussi finanziari rimangono in servizio durante la validazione. V3 non pubblica ancora quote e non modifica le quote storiche delle scommesse già accettate.

**Politica dati:** i provider possono essere usati per eventi, partecipanti, calendari, risultati e dati live. Le quote correnti e di apertura dei provider vengono ignorate nel mapper TheRundown e Live2Sport. V3 non legge campi `odds` o quote provider per produrre probabilità.

## Architettura

- `engine/v3/core`: registro sport, registro modelli, contratto prediction.
- `engine/v3/statistics`: storico risultati e rating Elo con configurazioni per sport.
- `engine/v3/models`: adapter per tutti i 15 sport presenti nel progetto.
- `engine/v3/markets`: derivazione del mercato principale; mercati secondari non vengono generati senza distribuzioni congiunte calibrate.
- `engine/v3/pricing`: quote e margine separati dalle probabilità; rifiuta modelli non promossi in produzione.
- `engine/v3/backtesting`: metriche Brier/Log Loss e valutazione walk-forward cronologica.
- `engine/v3/storage`: persistenza atomica dello stato shadow in `engine-v3-state.json`.
- `server.js`: avvia il ciclo shadow dopo le sincronizzazioni ed espone `GET /api/engine/v3/status` e `GET /api/engine/v3/data-intelligence`.

## Sport supportati

Soccer, basketball, hockey, volleyball, handball, tennis, football americano, baseball, cricket, rugby, combat, darts, snooker, table tennis ed esports.

I 15 adapter sono registrati, ma questo non significa che tutti abbiano già un modello statisticamente validato. Il primo baseline comune è Elo con parametri per sport. Il modello calcio aggiunge una stima del pareggio ricavata dallo storico. I modelli specialistici (xG/Poisson Dixon-Coles, pace e distribuzioni punti, rating per superficie, pitching/run expectancy, set/frame/leg, mappe esports e modelli atleta) sono ancora da implementare e validare prima della promozione.

## Lifecycle e sicurezza del pricing

Tutti i modelli sono `development`; il ciclo genera solo previsioni `shadow`. `publishable` è sempre `false`. `pricePrediction()` rifiuta una previsione finché il modello non è `production` e la previsione non è marcata pubblicabile. Non esiste fallback uniforme per colmare dati mancanti: una previsione insufficiente resta bloccata.

Non attivare il pricing V3 in produzione finché ogni modello non abbia:
1. dataset storico pulito e verificato per sport/lega/formato;
2. test walk-forward senza leakage;
3. confronto con baseline e calibrazione;
4. soglie minime documentate per Brier, Log Loss e calibrazione;
5. revisione del rischio, dei mercati e delle regole di settlement;
6. approvazione esplicita e promozione versionata `validated` → `production`.

## Dati e compatibilità

- `db.json` è mantenuto integralmente dalla copia originale.
- Non vengono riscritti utenti, sessioni, depositi, prelievi, scommesse, schedine o quote di piazzamento.
- `engine-v3-state.json` è un artefatto separato e rigenerabile.
- `node_modules` e `.env` non sono inclusi nell'archivio di consegna. Installare con `npm ci` e creare `.env` da `.env.example`.
- Non committare mai `.env`. Se le credenziali presenti nell'archivio originale sono state condivise, revocarle/ruotarle presso i provider.

## Comandi

```bash
npm ci
npm test
npm run engine:shadow
npm run engine:data-audit
npm start
```

Il server espone lo stato sintetico V3 su `GET /api/engine/v3/status`.

## Limiti noti da risolvere prima della produzione

- Il DB attuale è un grande JSON file; non è adatto a concorrenza, atomicità finanziaria o audit robusto. La migrazione a PostgreSQL deve essere una fase separata con backup, verifica e cut-over reversibile.
- Lo storico esistente contiene eventi con metadati incoerenti (sport/lega, partecipanti e risultati) e spesso non conserva punteggi finali completi. Il numero di eventi nel database non equivale al numero di osservazioni affidabili.
- Il baseline Elo è un punto di partenza, non un modello professionale completo per tutte le discipline.
- Il motore v2 resta il pricing transitorio del bookmaker esistente. V3 è in shadow e non è collegato al piazzamento scommesse. La dismissione del v2 richiede la validazione dei modelli, l'integrazione dei mercati e i test di regressione del settlement.
- L'attuale server monolitico e i flussi di pagamento richiedono un audit di sicurezza separato prima di gestire fondi reali.

## API status

`GET /api/engine/v3/status` restituisce versione, modalità, policy e riepilogo per sport. `GET /api/engine/v3/data-intelligence` restituisce il report di riconciliazione multi-fonte. Gli endpoint sono diagnostici e non espongono dati personali né credenziali.

## Engine V3.2 — data integrity and temporal validation

This release adds deterministic participant identity keys, strict event validation and a sports-data audit. Historical outcomes are now considered available to the model only at `settledAt`; the engine no longer falls back to `startAt` or `createdAt` as the knowledge timestamp. A settled record whose settlement precedes its start is excluded from training.

Commands:

```bash
npm test
npm run engine:audit
npm run engine:shadow
```

`engine:audit` writes `sports-data-audit.json` and reports malformed settled records. The periodic server refresh omits expensive walk-forward backtests; run `npm run engine:shadow` manually to regenerate the complete evaluation snapshot. V3 remains shadow-only and cannot publish production prices.


## Engine V3.3 — first specialist football model

The soccer adapter now attempts a competition-specific independent Poisson attack/defence model using verified final scores only. It requires at least 40 verified scores in the same competition and at least 3 score observations for each participant. The model uses a regularized attack/defence estimate and derives 1X2 probabilities from a normalized score matrix. It is not Dixon-Coles and is not production validated.

On the bundled database, 63 soccer final scores pass the strict score validation, but they are spread across competitions; the largest group contains 19 observations and no team reaches the 3-match minimum. The specialist model therefore remains blocked on real data. The engine does not lower thresholds or publish fallback prices. See `MODEL-CARD-SOCCER.md` and `IMPLEMENTATION-REPORT.md`.

## Data Intelligence multi-source (V3.4)

Il modulo `engine/v3/data-intelligence/` riconcilia le osservazioni sportive già presenti nel database provenienti da ESPN, Sofascore, Flashscore, TheRundown e Live2Sport. La riconciliazione è separata dai modelli probabilistici e non legge né utilizza prezzi/quote.

Funzioni introdotte:
- normalizzazione del provider e del formato evento;
- validazione minima di sport, partecipanti e timestamp;
- matching cross-provider per sport, partecipanti, competizione e orario (tolleranza massima 6 ore);
- raggruppamento con una sola osservazione per provider per gruppo;
- verifica del risultato finale soltanto con almeno due fonti indipendenti concordi;
- quarantena in caso di risultati o punteggi discordanti;
- report per fonte, match, osservazioni rifiutate e copertura;
- endpoint diagnostico `GET /api/engine/v3/data-intelligence`.

Esecuzione audit:

```bash
npm run engine:data-audit
```

Il report viene scritto in `data-intelligence-report.json`. Il normale refresh V3 salva inoltre il report sintetico nello stato `engine-v3-state.json`.

### Limiti noti e comportamento prudenziale

Il modulo riconcilia i record attualmente presenti in `db.json`; non effettua scraping autonomo né introduce nuovi endpoint di provider. I collector esistenti continuano ad acquisire i dati secondo la loro implementazione attuale. Se il vecchio processo di sincronizzazione ha già fuso più fonti in un unico record, le fonti originali non sono ricostruibili retroattivamente: il sistema non inventa quindi conferme indipendenti. Le soglie e i pesi iniziali dei provider sono configurazione provvisoria, non una misurazione empirica della loro accuratezza. I punteggi vengono considerati verificabili solo quando i feed riportano esplicitamente uno stato finale e le condizioni temporali sono coerenti.

**Nessuna previsione o quota viene promossa in produzione da questo modulo.** Le condizioni d'uso e i permessi di riutilizzo commerciale di ciascun provider devono essere verificati separatamente prima dell'uso operativo.


## Engine V3.7 — verified score-margin specialist models

The V3.7 shadow engine adds an experimental score-margin probability model for basketball, hockey and American football. It consumes only strict final scores carried by the chronological training records. It estimates team-neutralized score margins, observed home advantage and empirical margin variance, then maps the expected margin to a two-way match-winner probability. Minimum requirements are 80 verified sport scores and 8 score observations for each participant.

The walk-forward evaluator now reports the score-margin specialist separately from the Elo baseline. Soccer continues to use its competition-specific Poisson model. Other sports remain on their existing result-rating baseline until score semantics and domain-specific samples are available. No totals, handicaps, period markets or player props are inferred from a match-winner model.

All models remain in development/shadow and publishable remains false. The score-margin model is experimental and not a validated betting edge. See ENGINE-V3.7-REPORT.md.
