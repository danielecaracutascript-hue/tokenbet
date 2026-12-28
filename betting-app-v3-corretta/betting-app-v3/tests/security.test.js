import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));

test('abusi su liquidazione, depositi e prelievi', { timeout: 60000 }, async (t) => {
  let payMode = 'ok';
  let release;
  const wallet = http.createServer((req, res) => {
    const send = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.method === 'GET') return send(200, { paid: true });
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      if (!JSON.parse(raw).out) return send(200, { payment_hash: 'hash1', payment_request: 'lnbc-test' });
      if (payMode === 'fail') return send(500, { detail: 'timeout' });
      if (payMode === 'slow') { release = () => send(200, { payment_hash: 'p' }); return; }
      send(200, { payment_hash: 'p' });
    });
  });
  await new Promise((r) => wallet.listen(0, r));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bet-'));
  const DB_PATH = path.join(dir, 'db.json');
  const future = new Date(Date.now() + 864e5).toISOString();
  const read = () => JSON.parse(fs.readFileSync(DB_PATH, 'utf8'));
  fs.writeFileSync(DB_PATH, JSON.stringify({ users: [], sessions: [], bets: [], deposits: [], withdrawals: [], slips: [], events: [
    { id: 'sys', title: 'A vs B', sport: 'soccer', createdBy: 'system', status: 'open', startAt: future, closesAt: future, meta: { home: 'A', away: 'B' }, outcomes: [{ id: 'h', label: 'A', odds: 2 }, { id: 'd', label: 'Pareggio', odds: 3 }, { id: 'a', label: 'B', odds: 4 }] },
    { id: 'usr', title: 'mio', createdBy: 'u_qualcuno', status: 'open', closesAt: future, outcomes: [{ id: 'x', label: 'x', odds: 2 }, { id: 'y', label: 'y', odds: 2 }] },
  ] }));
  const port = 3900 + Math.floor(Math.random() * 90);
  const server = spawn('node', ['server.js'], { cwd: root, stdio: 'ignore', env: { ...process.env, PORT: String(port), DB_PATH, DISABLE_AUTOSYNC: '1', ADMIN_USER_IDS: '', LIGHTNING_PROVIDER: 'lnbits', LNBITS_URL: `http://127.0.0.1:${wallet.address().port}`, LNBITS_ADMIN_KEY: 'k', COINOS_TOKEN: '', BLINK_API_KEY: '' } });
  t.after(() => { server.kill(); wallet.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const call = async (url, body, token) => {
    const r = await fetch(`http://127.0.0.1:${port}${url}`, { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) }, body: body && JSON.stringify(body) });
    return { status: r.status, ...(await r.json()) };
  };
  for (let i = 0; i < 50; i++) { try { await call('/api/config'); break; } catch { await new Promise((r) => setTimeout(r, 100)); } }
  const { token } = await call('/api/auth/register', { username: 'mario', password: 'password1' });
  const balance = async () => (await call('/api/me', null, token)).user.balance;

  await t.test('un utente normale non liquida, annulla, crea eventi o forza il sync', async () => {
    for (const url of ['/api/events/sys/settle', '/api/events/sys/cancel', '/api/events', '/api/events/sync-real']) {
      assert.equal((await call(url, { outcomeId: 'a' }, token)).status, 403, url);
    }
  });
  await t.test('il deposito confermato viene accreditato una volta sola', async () => {
    await call('/api/wallet/deposit/create', { amountSats: 200000 }, token);
    assert.equal((await call('/api/wallet/deposit/check', { paymentHash: 'hash1' }, token)).credited, true);
    const after = await balance();
    await call('/api/wallet/deposit/check', { paymentHash: 'hash1' }, token);
    assert.equal(await balance(), after);
    assert.ok(after >= 200000);
  });
  // Il bonus bloccherebbe il prelievo: qui si prova solo la parte pagamenti.
  const db = read(); Object.assign(db.users[0].bonus, { lockedSats: 0, wagerRequiredSats: 0, wageredSats: 0, status: 'unlocked' });
  fs.writeFileSync(DB_PATH, JSON.stringify(db));

  await t.test('niente scommesse su eventi di altri utenti', async () => {
    assert.equal((await call('/api/events/usr/bets', { outcomeId: 'x', stake: 10 }, token)).status, 403);
  });
  await t.test('l’importo del prelievo è quello della invoice', async () => {
    const before = await balance();
    assert.equal((await call('/api/wallet/withdraw', { bolt11: 'lnbc1m1qqqq', amountSats: 1 }, token)).status, 400);
    assert.equal((await call('/api/wallet/withdraw', { bolt11: 'lnbc1pqqqq' }, token)).status, 400);
    assert.equal(await balance(), before);
    assert.equal((await call('/api/wallet/withdraw', { bolt11: 'lnbc10u1qqqq' }, token)).status, 200);
    assert.equal(await balance(), before - 1000);
  });
  await t.test('una puntata fatta durante un prelievo non va persa', async () => {
    payMode = 'slow';
    const before = await balance();
    const pending = call('/api/wallet/withdraw', { bolt11: 'lnbc10u1qqqq' }, token);
    while (!release) await new Promise((r) => setTimeout(r, 20));
    assert.equal((await call('/api/events/sys/bets', { outcomeId: 'a', stake: 500 }, token)).status, 200);
    release();
    assert.equal((await pending).status, 200);
    assert.equal(await balance(), before - 1500);
    assert.equal(read().bets.length, 1);
  });
  await t.test('un errore di pagamento non rimborsa in automatico', async () => {
    payMode = 'fail';
    const before = await balance();
    assert.equal((await call('/api/wallet/withdraw', { bolt11: 'lnbc10u1qqqq' }, token)).status, 502);
    assert.equal(await balance(), before - 1000);
    assert.equal(read().withdrawals.at(-1).status, 'review');
  });
});
