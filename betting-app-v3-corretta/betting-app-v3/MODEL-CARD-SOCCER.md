# Model card — Calcio: Poisson attacco/difesa

## Stato

- Modello: `independent-poisson-attack-defence-v1`
- Engine: `3.3.0`
- Lifecycle: `development`
- Pubblicazione: disabilitata
- Input quote provider: vietato

## Dati ammessi

Il modello usa esclusivamente risultati con `status=settled`, timestamp `settledAt` valido e successivo all'inizio dell'evento, `settlement.type=auto-feed-score`, stato punteggio terminale esplicito (ad esempio `FT` o `Final`), punteggi interi non negativi e coerenza tra vincitore del punteggio e `winningOutcomeId`. I risultati sono utilizzabili soltanto dopo `settledAt` e prima dell'orario di inizio dell'evento da prevedere.

Le partite vengono isolate per competizione (`leagueKey`, in assenza `league`/`category`). Il modello rifiuta il calcolo se la competizione non ha almeno 40 punteggi verificati o se una delle due squadre non ha almeno 3 osservazioni. Le forze offensive e difensive sono regolarizzate verso la media della competizione con prior equivalente a 8 partite.

## Metodo

Stima la media reti casa/trasferta e le forze offensive/difensive per squadra; calcola i gol attesi delle due squadre e costruisce una matrice di punteggi tramite due distribuzioni Poisson indipendenti. La somma della matrice viene normalizzata e aggregata in probabilità 1/X/2.

Questa versione **non** implementa Dixon-Coles, xG, formazioni, infortuni, calendario, correzione per promozioni/retrocessioni o calibrazione post-modello. Non vengono creati mercati secondari.

## Risultato sul dataset incluso

L'audit del dataset trova 63 punteggi finali verificabili per il calcio, distribuiti su numerose competizioni. La competizione più rappresentata ha 19 record; nessuna squadra raggiunge le 3 presenze richieste. Di conseguenza il modello non è attivabile su eventi reali del dataset attuale e il motore mantiene le previsioni bloccate.

## Validazione

I test automatici verificano normalizzazione delle probabilità, gestione di campioni insufficienti, coerenza punteggio/vincitore e uso esclusivo di punteggi finali. I test sintetici dimostrano il funzionamento matematico, ma non costituiscono validazione empirica. Il backtest specialistico sul dataset reale non ha campioni sufficienti (`0` previsioni valutabili).

## Decisione

Rimane `development`. Non promuovere a `shadow` o `production` fino a quando un dataset storico affidabile, con punteggi e competizioni normalizzate, non consenta una valutazione walk-forward fuori campione e una calibrazione documentata.
