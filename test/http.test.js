'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadConfig } = require('../src/config');
const { createApp } = require('../src/app');

let server, base;
const ADMIN = 'dummy-admin-key', READER = 'dummy-read-key';
test.before(async () => {
  const config = loadConfig({
    TG_MODE: 'auto', TG_ALLOWLIST: 'user:111',
    TG_SEND_DELAY_MIN_MS: '0', TG_SEND_DELAY_MAX_MS: '0', TG_MOCK_LOGIN_DELAY_MS: '250',
    TG_API_KEYS: `${ADMIN}:read+send+admin,${READER}:read`,
  });
  server = createApp(config).listen(0, '127.0.0.1');
  await new Promise(r => server.on('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => server.close());

const req = (path, { method = 'GET', key, body } = {}) => fetch(base + path, {
  method,
  headers: { 'Content-Type': 'application/json', ...(key ? { 'X-API-Key': key } : {}) },
  body: body ? JSON.stringify(body) : undefined,
});

test('health tanpa auth', async () => {
  const r = await req('/health');
  assert.equal(r.status, 200);
  assert.equal((await r.json()).ok, true);
});
test('tanpa API key 401, scope kurang 403', async () => {
  assert.equal((await req('/chats')).status, 401);
  const r = await req('/messages', { method: 'POST', key: READER, body: { chat_id: 'user:111', text: 'halo' } });
  assert.equal(r.status, 403);
});
test('kirim dummy sukses lewat policy+queue, idempotency tidak dobel', async () => {
  const body = { chat_id: 'user:111', text: 'halo dummy', idempotency_key: 'test-1' };
  const r1 = await req('/messages', { method: 'POST', key: ADMIN, body });
  assert.equal(r1.status, 201);
  const m1 = (await r1.json()).message;
  const r2 = await req('/messages', { method: 'POST', key: ADMIN, body });
  const m2 = (await r2.json()).message;
  assert.equal(m2.id, m1.id);
  assert.equal(m2.deduplicated, true);
});
test('cold DM ditolak policy 403', async () => {
  const r = await req('/messages', { method: 'POST', key: ADMIN, body: { chat_id: 'user:222', text: 'halo' } });
  assert.equal(r.status, 403);
  assert.equal((await r.json()).error.code, 'policy_denied');
});
test('chat_id format salah 400', async () => {
  const r = await req('/messages', { method: 'POST', key: ADMIN, body: { chat_id: '111', text: 'halo' } });
  assert.equal(r.status, 400);
});
test('broadcast tidak ada: 404', async () => {
  const r = await req('/messages/broadcast', { method: 'POST', key: ADMIN, body: { text: 'blast' } });
  assert.equal(r.status, 404);
});
test('history limit di-cap 100', async () => {
  const r = await req('/chats/user:111/history?limit=500', { key: READER });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).messages.length, 100);
});
test('login QR dummy: qr_pending lalu connected, status tanpa nomor telepon', async () => {
  assert.equal((await req('/session/login/qr', { method: 'POST', key: READER, body: {} })).status, 403);
  const r = await req('/session/login/qr', { method: 'POST', key: ADMIN, body: {} });
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.equal(body.state, 'qr_pending');
  assert.ok(body.qr_data_url.startsWith('data:image/png;base64,'));
  assert.ok(body.expires_at > Date.now());
  await new Promise(res => setTimeout(res, 400));
  const ls = await (await req('/session/login/status', { key: READER })).json();
  assert.equal(ls.state, 'connected');
  const s = await (await req('/session/status', { key: READER })).json();
  assert.equal(s.me.username, 'dummy_owner');
  assert.equal('phone' in s.me, false);
});
test('logout wajib confirm, lalu needs_login', async () => {
  const no = await req('/session/logout', { method: 'POST', key: ADMIN, body: {} });
  assert.equal(no.status, 400);
  assert.equal((await no.json()).error.code, 'confirm_required');
  const yes = await req('/session/logout', { method: 'POST', key: ADMIN, body: { confirm: true } });
  assert.equal(yes.status, 200);
  assert.equal((await yes.json()).state, 'needs_login');
});
test('login cancel mengembalikan needs_login', async () => {
  await req('/session/login/qr', { method: 'POST', key: ADMIN, body: {} });
  const r = await req('/session/login/cancel', { method: 'POST', key: ADMIN, body: {} });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).state, 'needs_login');
});
test('pause/resume admin dan status sesi dummy', async () => {
  assert.equal((await req('/session/pause', { method: 'POST', key: READER, body: {} })).status, 403);
  assert.equal((await req('/session/pause', { method: 'POST', key: ADMIN, body: {} })).status, 200);
  assert.equal((await req('/session/resume', { method: 'POST', key: ADMIN, body: {} })).status, 200);
  const s = await (await req('/session/status', { key: READER })).json();
  assert.equal(s.state, 'needs_login');
  assert.equal(s.dummy, true);
});
test('contacts search', async () => {
  const r = await req('/contacts?search=dummy_b', { key: READER });
  const { contacts } = await r.json();
  assert.equal(contacts.length, 1);
  assert.equal(contacts[0].username, 'dummy_b');
});
