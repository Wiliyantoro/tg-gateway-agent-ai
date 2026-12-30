'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadConfig } = require('../src/config');
const { createApp } = require('../src/app');
const { TeleprotoAdapter } = require('../src/adapters/teleproto');
const { normalizeUsername } = require('../src/utils/username');

// Kasus nyata 30 Des 2026: DM lama di luar dialog teratas tidak terbaca
// (history 500, search 404, @username ditolak 400). Mock meniru user
// dummy_lama (user:777) yang tidak ada di daftar dialog.
let server, base;
const ADMIN = 'dummy-admin-key', READER = 'dummy-read-key';
test.before(async () => {
  const config = loadConfig({
    TG_MODE: 'observe',
    TG_SEND_DELAY_MIN_MS: '0', TG_SEND_DELAY_MAX_MS: '0', TG_MOCK_LOGIN_DELAY_MS: '50',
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

test('normalizeUsername: @ dan polos diterima, format salah null', () => {
  assert.equal(normalizeUsername('@hasanprog99'), 'hasanprog99');
  assert.equal(normalizeUsername('HasanProg99'), 'hasanprog99');
  assert.equal(normalizeUsername('@ab'), null);
  assert.equal(normalizeUsername('@1abcde'), null);
  assert.equal(normalizeUsername('@nama saya'), null);
  assert.equal(normalizeUsername(123), null);
});

test('resolve username di luar dialog -> chat_id, lalu history terbaca', async () => {
  const chats = await (await req('/chats?limit=500', { key: READER })).json();
  assert.equal(chats.chats.some(c => c.id === 'user:777'), false);
  const r = await req('/chats/resolve', { method: 'POST', key: READER, body: { username: '@dummy_lama' } });
  assert.equal(r.status, 200);
  const { chat } = await r.json();
  assert.equal(chat.chat_id, 'user:777');
  assert.equal(chat.username, 'dummy_lama');
  assert.equal(chat.type, 'user');
  const h = await req(`/chats/${chat.chat_id}/history`, { key: READER });
  assert.equal(h.status, 200);
  const body = await h.json();
  assert.equal(body.messages.length, 1);
  assert.match(body.messages[0].text, /DM lama/);
});

test('history dan search pakai @username langsung', async () => {
  const h = await req('/chats/@dummy_lama/history', { key: READER });
  assert.equal(h.status, 200);
  const hb = await h.json();
  assert.equal(hb.chat_id, 'user:777');
  assert.equal(hb.messages.length, 1);
  const s = await req('/chats/@dummy_lama/search?q=lama', { key: READER });
  assert.equal(s.status, 200);
  assert.equal((await s.json()).messages.length, 1);
});

test('resolve username polos tanpa @ juga bisa; grup lama ter-resolve', async () => {
  const r = await req('/chats/resolve', { method: 'POST', key: READER, body: { username: 'grup_lama' } });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).chat.chat_id, 'chat:888');
});

test('username tidak ada 404 chat_not_found, format salah 400', async () => {
  const r = await req('/chats/resolve', { method: 'POST', key: READER, body: { username: '@tidak_ada_dummy' } });
  assert.equal(r.status, 404);
  assert.equal((await r.json()).error.code, 'chat_not_found');
  const bad = await req('/chats/resolve', { method: 'POST', key: READER, body: { username: '@ab' } });
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).error.code, 'invalid_username');
  const kosong = await req('/chats/resolve', { method: 'POST', key: READER, body: {} });
  assert.equal(kosong.status, 400);
});

test('entity tak dikenal: history/search 404 bukan 500', async () => {
  const h = await req('/chats/user:424242/history', { key: READER });
  assert.equal(h.status, 404);
  const hb = await h.json();
  assert.equal(hb.error.code, 'chat_not_found');
  assert.match(hb.error.message, /resolve/);
  const s = await req('/chats/user:424242/search?q=halo', { key: READER });
  assert.equal(s.status, 404);
  const u = await req('/chats/@tidak_ada_dummy/history', { key: READER });
  assert.equal(u.status, 404);
});

test('GET /chats limit parameter + include_archived', async () => {
  const dua = await (await req('/chats?limit=2', { key: READER })).json();
  assert.equal(dua.chats.length, 2);
  const tanpaArsip = await (await req('/chats?limit=500', { key: READER })).json();
  assert.equal(tanpaArsip.chats.some(c => c.id === 'user:666'), false);
  const denganArsip = await (await req('/chats?limit=500&include_archived=1', { key: READER })).json();
  assert.equal(denganArsip.chats.some(c => c.id === 'user:666'), true);
  assert.ok(denganArsip.chats.length > tanpaArsip.chats.length);
});

test('kirim admin ke @username hasil resolve (sudah berinteraksi, bukan cold DM)', async () => {
  const r = await req('/messages', {
    method: 'POST', key: ADMIN,
    body: { chat_id: '@dummy_lama', text: 'halo dummy', idempotency_key: 'resolve-1' },
  });
  assert.equal(r.status, 201);
  assert.equal((await r.json()).message.chat_id, 'user:777');
});

test('teleproto adapter: resolve getEntity + cache, username tak ada chat_not_found', async () => {
  const entity = {
    id: 329367719, className: 'User', firstName: 'Hasan', lastName: 'Dummy',
    username: 'hasanprog99', contact: false,
  };
  const calls = [];
  const fakeClient = {
    async connect() {}, async checkAuthorization() { return true; },
    async getMe() { return { id: 999, username: 'dummy_owner', firstName: 'Pemilik' }; },
    async getEntity(ref) {
      calls.push(ref);
      if (ref === '@hasanprog99') return entity;
      throw new Error('No user has "tidak_ada" as username');
    },
    async getMessages(ent, { limit }) {
      return [{ id: 1, senderId: 329367719, message: 'halo DM lama', out: false, date: 1700000000 }].slice(0, limit);
    },
    async getDialogs() { return []; },
    addEventHandler() {},
  };
  const a = new TeleprotoAdapter({
    config: { telegram: { apiId: 1, apiHash: 'dummy', configured: true } },
    clientFactory: () => fakeClient,
  });
  await a.connectWithSession('dummy-session');
  const meta = await a.resolveUsername('@hasanprog99');
  assert.equal(meta.chat_id, 'user:329367719');
  assert.equal(meta.username, 'hasanprog99');
  assert.equal(meta.has_interacted, true); // ada riwayat -> bukan cold DM
  const hist = await a.history('@hasanprog99', 10);
  assert.equal(hist[0].text, 'halo DM lama');
  assert.equal(hist[0].chat_id, 'user:329367719');
  await assert.rejects(() => a.resolveUsername('@tidak_ada'),
    (e) => e.code === 'chat_not_found');
  await assert.rejects(() => a.resolveUsername('@ab'),
    (e) => e.code === 'invalid_username');
  // ID numerik tak dikenal + getEntity gagal -> chat_not_found, bukan error mentah
  await assert.rejects(() => a.history('user:424242', 10),
    (e) => e.code === 'chat_not_found' && /resolve/.test(e.message));
});
