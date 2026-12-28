# Data Intelligence V3.4 — report implementazione

## Implementato

- Registry normalizzato per ESPN, Sofascore, Flashscore, TheRundown e Live2Sport (alias `real`/`rundown` ricondotto a TheRundown).
- Normalizzazione in un contratto fattuale che esclude quote e prezzi.
- Matching eventi cross-provider basato su sport, partecipanti, competizione e kickoff entro 6 ore.
- Deduplicazione per provider all'interno di un cluster.
- Consenso multi-fonte: almeno due provider distinti concordi per verificare un risultato.
- Quarantena dei cluster con punteggi o risultati discordanti.
- Report diagnostico e endpoint API read-only.
- Integrazione nel report del motore shadow.

## Audit sul database incluso

- Eventi esaminati: 6.474
- Osservazioni normalizzate: 6.469
- Osservazioni rifiutate: 5
- Cluster riconciliati: 6.431
- Cluster multi-fonte: 38
- Cluster a fonte singola: 6.393
- Risultati finali verificati multi-fonte: 0
- Cluster in quarantena per conflitto: 0

### Osservazioni per provider (record esistenti)

- Live2Sport: 5.351
- TheRundown (in DB `source=real`): 596
- ESPN: 398
- Flashscore: 124
- Sofascore: 0

I 38 cluster multi-fonte sono abbinamenti tra record distinti, non 38 risultati verificati. Il database storico contiene pochissimi punteggi finali con timestamp coerenti e non offre conferme multi-fonte sufficienti per certificare risultati. Questo risultato non è stato aggirato abbassando la soglia.

## Test

- Suite complessiva: 24/24 superati.
- Sintassi `server.js`: superata.
- Sintassi entry point V3: superata.

## Limiti non risolti in questa fase

- Non è stata implementata una nuova chiamata di rete per provider: si riconciliano gli eventi che i collector già esistenti hanno scritto nel database.
- Le fonti confluite in un record singolo dai vecchi sincronizzatori non sono ricostruibili a posteriori.
- La reputazione iniziale dei provider è configurazione provvisoria; deve essere calibrata su dati adjudicati e non può essere trattata come statistica validata.
- Non sono stati verificati i diritti di riutilizzo commerciale dei feed.
- Nessun modello è promosso in produzione; il pricing rimane non pubblicabile.
