# Rapporto implementazione Betting App — Engine V3.3

Data: 28 dicembre 2026

## Interventi completati

- Versione engine `3.3.0`; package `2.3.0`.
- Introdotta estrazione rigorosa dei punteggi finali: settlement da feed, stato terminale, punteggi numerici e coerenza con l'esito vincente.
- Ogni record storico conserva `settledAt` come istante in cui il risultato diventa conoscibile; nessun risultato entra nel training prima di tale istante.
- Aggiunto il primo modello specialistico per il calcio: Poisson indipendente attacco/difesa, con regolarizzazione verso le medie della competizione.
- Il modello opera soltanto sulla stessa competizione e richiede almeno 40 punteggi verificati e almeno 3 partite per ciascuna squadra.
- Il modello genera distribuzione 1/X/2 da matrice punteggi; non crea mercati secondari.
- Il backtest walk-forward espone una valutazione separata del modello specialistico, senza confonderla con il baseline Elo.
- L'audit dati ora riporta copertura punteggi verificati e distribuzione per competizione.
- Aggiunta model card con metodo, requisiti, limiti e decisione lifecycle.
- `db.json` mantenuto integralmente; stato V3 e report sono artefatti separati.

## Risultati sui dati originali

- Eventi totali: 6.474.
- Eventi settled: 3.542.
- Eventi settled validi secondo il contratto V3: 3.282.
- Eventi settled esclusi dal training per errori: 260.
- Risultati storici utilizzabili per il baseline Elo nel calcio: 1.177.
- Punteggi finali verificati per il calcio: 63.
- Competizione con più punteggi verificati: 19 record.
- Nessuna squadra raggiunge il requisito minimo di 3 punteggi verificati nel campione corrente.

Per questo il modello Poisson è implementato ma non attivabile sul dataset reale attuale. Il sistema non abbassa automaticamente le soglie e non pubblica quote.

## Backtesting e shadow

- Il backtest specialistico del calcio ha 0 previsioni valutabili sul dataset corrente, per insufficienza dei punteggi storici nella stessa competizione.
- Il baseline Elo continua a essere misurato separatamente come riferimento sperimentale; non è promosso.
- Shadow sul database: 877 eventi candidati, 0 idonei, 877 bloccati.
- Produzione: disabilitata.

## Test eseguiti

- `npm test`: 16 superati, 0 falliti.
- `npm run engine:audit`: completato sul database originale.
- `npm run engine:shadow`: completato sul database originale.
- Controlli sintattici dei moduli modificati: superati.

## Limiti aperti

1. Il Poisson calcio è un primo modello specialistico, non ancora Dixon-Coles e non ancora validato empiricamente.
2. Basket, hockey e football americano dispongono di alcuni punteggi finali, ma i campioni sono ancora troppo piccoli e/o frammentati per modelli specifici.
3. Per gli altri sport mancano punteggi e statistiche strutturate sufficienti.
4. Mancano mapping verificati di alias, competizioni e stagioni tra provider.
5. Mancano dataset storici esterni con licenze adeguate e qualità/SLA documentati.
6. Risk Engine, ledger finanziario, migrazione PostgreSQL e audit di sicurezza end-to-end restano fasi separate.
7. Nessun modello è validato o autorizzato alla produzione.

## Sicurezza e compatibilità

- Nessuna quota provider è usata per generare probabilità.
- Nessun prezzo storico di scommesse accettate è ricalcolato.
- Nessun account, saldo, deposito, prelievo, scommessa o schedina è stato modificato.
- `.env` e credenziali non sono inclusi nell'archivio.
- Non usare denaro reale finché modelli, pricing, risk controls, pagamenti, settlement e conformità non siano stati verificati separatamente.
