# Correzioni di sicurezza

## Installazione
1. Fai un backup del tuo `db.json`, poi copia i nuovi file sopra il progetto (l'archivio non contiene `db.json`).
2. Registra il tuo account, leggi `user.id` da `GET /api/me`, mettilo in `.env` come `ADMIN_USER_IDS=u_...` e riavvia.
3. Svuota l'array `sessions` di `db.json` a server fermo (il vecchio archivio conteneva i token).

## Cambiamenti
- Liquidazione, annullo, creazione eventi e sync manuale: solo amministratori.
- Scommesse e cash-out: solo su eventi di sistema o di un amministratore.
- Prelievi: importo letto dalla invoice; in caso di errore stato `review`, senza rimborso automatico.
  Si risolve con `POST /api/admin/withdrawals/:id/resolve` e `{"outcome":"paid"}` oppure `{"outcome":"refund"}`, dopo verifica sul wallet.
- Depositi: accredito su dati riletti, anche da sync; con Blink/LNbits ora vale l'importo della invoice.
- Database: scrittura atomica.
- `X-Forwarded-For` usato solo con `TRUST_PROXY=1`.

## Ancora aperto
- Database su file JSON, un solo processo server: migrare a SQLite o PostgreSQL.
- Prelievi `pending` non ricontrollati in automatico; prelievi on-chain senza conferma.
- Nessun audit completo (quote, liquidazione automatica dai feed, bonus, XSS).
- Verifica legale della concessione ADM.
