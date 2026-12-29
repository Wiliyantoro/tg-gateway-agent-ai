'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { SessionStore, parseKey } = require('../src/core/session-store');
const { InstanceLock } = require('../src/core/instance-lock');
const { TeleprotoAdapter } = require('../src/adapters/teleproto');
const { loadConfig } = require('../src/config');
const { createApp } = require('../src/app');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'tg-gw-'));
const KEY = crypto.randomBytes(32).toString('base64');

test('session-store roundtrip, file 0600, plaintext tidak ada di file', () => {
  const dir = tmp();
  const store = new SessionStore({ dataDir: dir, key: KEY });
  store.save('SESSION-RAHASIA-DUMMY');
  const raw = fs.readFileSync(path.join(dir, 'session.enc'), 'utf8');
  assert.equal(raw.includes('SESSION-RAHASIA-DUMMY'), false);
  assert.equal(fs.statSync(path.join(dir, 'session.enc')).mode & 0o777, 0o600);
  assert.equal(store.load(), 'SESSION-RAHASIA-DUMMY');
  assert.equal(store.remove(), true);
  assert.equal(store.load(), null);
});
test('session-store kunci salah dan file tamper ditolak berkode', () => {
  const dir = tmp();
  new SessionStore({ dataDir: dir, key: KEY }).save('abc');
  const wrong = new SessionStore({ dataDir: dir, key: crypto.randomBytes(32).toString('base64') });
  assert.throws(() => wrong.load(), e => e.code === 'session_decrypt_failed');
  const obj = JSON.parse(fs.readFileSync(path.join(dir, 'session.enc'), 'utf8'));
  obj.data = Buffer.from('diubah').toString('base64');
  fs.writeFileSync(path.join(dir, 'session.enc'), JSON.stringify(obj));
  assert.throws(() => new SessionStore({ dataDir: dir, key: KEY }).load(),
    e => e.code === 'session_decrypt_failed');
  fs.writeFileSync(path.join(dir, 'session.enc'), 'bukan json');
  assert.throws(() => new SessionStore({ dataDir: dir, key: KEY }).load(),
    e => e.code === 'session_corrupt');
});
test('parseKey menerima base64/hex 32 byte, menolak yang lain', () => {
  assert.equal(parseKey(KEY).length, 32);
  assert.equal(parseKey(crypto.randomBytes(32).toString('hex')).length, 32);
  assert.throws(() => parseKey('pendek'), e => e.code === 'invalid_session_key');
});
test('instance-lock: lock hidup ditolak, lock basi diambil alih, release bersih', () => {
  const dir = tmp();
  const a = new InstanceLock(dir);
  a.acquire();
  const b = new InstanceLock(dir);
  assert.throws(() => b.acquire(), e => e.code === 'instance_locked');
  a.release();
  assert.equal(fs.existsSync(path.join(dir, 'gateway.lock')), false);
  fs.writeFileSync(path.join(dir, 'gateway.lock'), '999999'); // pid hampir pasti mati
  const c = new InstanceLock(dir);
  c.acquire();
  c.release();
});
test('config needs_config bila teleproto tanpa api_id/hash/key; default adapter mock', () => {
  const c1 = loadConfig({});
  assert.equal(c1.adapter, 'mock');
  const c2 = loadConfig({ TG_ADAPTER: 'teleproto' });
  assert.equal(c2.telegram.configured, false);
  const a = new TeleprotoAdapter({ config: c2 });
  assert.equal(a.state, 'needs_config');
});

function fakeConfig() {
  return loadConfig({
    TG_ADAPTER: 'teleproto', TG_API_ID: '12345', TG_API_HASH: 'hash-dummy',
    TG_SESSION_KEY: KEY, TG_LOGIN_QR_TIMEOUT_MS: '5000',
  });
}
// Fake client meniru permukaan teleproto yang dipakai adapter.
function fakeClientFactory(behavior) {
  return ({ sessionString, params }) => {
    assert.equal(params.deviceModel, 'tg-gateway-agent-ai');
    const client = {
      session: { save: () => 'FAKE-SESSION-STRING' },
      async connect() {},
      async disconnect() { client.disconnected = true; },
      async checkAuthorization() { return behavior.authorized !== false && Boolean(sessionString); },
      async getMe() { return { id: 999n, username: 'dummy_owner', firstName: 'Pemilik', phone: '628000000000' }; },
      async signInUserWithQrCode(creds, auth) {
        assert.equal(creds.apiId, 12345);
        await auth.qrCode({ token: Buffer.from('token-dummy'), expires: Math.floor(Date.now() / 1000) + 60 });
        if (behavior.needs2fa) await auth.password('hint-dummy');
        if (behavior.hang) {
          await new Promise((_, reject) => {
            auth.abortSignal.addEventListener('abort', () => {
              const e = new Error('aborted'); e.name = 'AbortError'; reject(e);
            });
          });
        }
        return { id: 999n, username: 'dummy_owner', firstName: 'Pemilik', phone: '628000000000' };
      },
      async getDialogs() {
        return [
          { isUser: true, isGroup: false, isChannel: false, title: 'Kontak Dummy A', unreadCount: 1,
            entity: { id: 111n, className: 'User', firstName: 'Kontak', contact: true }, inputEntity: { peer: 'user111' } },
          { isUser: false, isGroup: true, isChannel: false, title: 'Grup Dummy', unreadCount: 0,
            entity: { id: 333n, className: 'Chat', title: 'Grup Dummy' }, inputEntity: { peer: 'chat333' } },
          { isUser: false, isGroup: false, isChannel: true, title: 'Channel Dummy', unreadCount: 5,
            entity: { id: 444n, className: 'Channel', title: 'Channel Dummy' }, inputEntity: { peer: 'channel444' } },
        ];
      },
      async getMessages(entity, { limit }) {
        return Array.from({ length: Math.min(limit, 3) }, (_, i) => ({
          id: 3 - i, message: `pesan ${3 - i}`, senderId: 111n, out: false, date: 1700000000 + i,
        }));
      },
      async sendMessage(entity, { message, replyTo }) {
        return { id: 42, message, senderId: 999n, out: true, date: 1700000100, replyTo: replyTo ? { replyToMsgId: replyTo } : null };
      },
      async markAsRead() { return true; },
      async sendTyping() {},
      async getContacts() { return [{ id: 111n, firstName: 'Kontak', username: 'dummy_a' }]; },
      async logOut() { return true; },
    };
    return client;
  };
}

test('login QR fake: qr callback -> connected -> session tersimpan terenkripsi', async () => {
  const dir = tmp();
  const store = new SessionStore({ dataDir: dir, key: KEY });
  const a = new TeleprotoAdapter({ config: fakeConfig(), sessionStore: store, clientFactory: fakeClientFactory({}) });
  assert.equal(a.state, 'needs_login');
  const r = await a.loginQr();
  // Fake menyelesaikan login seketika; state boleh sudah connected.
  assert.ok(['qr_pending', 'connected'].includes(r.state));
  assert.ok(r.qr_url.startsWith('tg://login?token='));
  await new Promise(res => setTimeout(res, 30));
  const s = await a.status();
  assert.equal(s.state, 'connected');
  assert.equal(s.me.username, 'dummy_owner');
  assert.equal('phone' in s.me, false);
  assert.equal(store.load(), 'FAKE-SESSION-STRING');
  assert.equal(fs.readFileSync(path.join(dir, 'session.enc'), 'utf8').includes('FAKE-SESSION'), false);
});
test('login QR fake butuh 2FA tanpa passwordProvider -> needs_2fa', async () => {
  const a = new TeleprotoAdapter({
    config: fakeConfig(), sessionStore: new SessionStore({ dataDir: tmp(), key: KEY }),
    clientFactory: fakeClientFactory({ needs2fa: true }),
  });
  await a.loginQr();
  await new Promise(res => setTimeout(res, 30));
  assert.equal(a.state, 'needs_2fa');
  assert.match(a.loginStatus().detail, /login-qr\.js/);
});
test('login QR fake timeout dan cancel -> needs_login', async () => {
  const a = new TeleprotoAdapter({
    config: fakeConfig(), sessionStore: new SessionStore({ dataDir: tmp(), key: KEY }),
    clientFactory: fakeClientFactory({ hang: true }),
  });
  const r = await a.loginQr({ timeoutMs: 60 });
  assert.equal(r.state, 'qr_pending');
  await new Promise(res => setTimeout(res, 120));
  assert.equal(a.state, 'needs_login');
  assert.equal(a.loginError, 'login_qr_timeout_or_cancelled');

  const b = new TeleprotoAdapter({
    config: fakeConfig(), sessionStore: new SessionStore({ dataDir: tmp(), key: KEY }),
    clientFactory: fakeClientFactory({ hang: true }),
  });
  await b.loginQr({ timeoutMs: 60000 });
  const cancelled = await b.cancelLogin();
  assert.equal(cancelled.state, 'needs_login');
});
test('startup fake: session valid connected, tidak valid needs_login tanpa re-login', async () => {
  const dir = tmp();
  const store = new SessionStore({ dataDir: dir, key: KEY });
  store.save('FAKE-SESSION-STRING');
  const ok = new TeleprotoAdapter({ config: fakeConfig(), sessionStore: store, clientFactory: fakeClientFactory({}) });
  assert.equal((await ok.startup()).state, 'connected');

  const bad = new TeleprotoAdapter({
    config: fakeConfig(), sessionStore: store,
    clientFactory: fakeClientFactory({ authorized: false }),
  });
  assert.equal((await bad.startup()).state, 'needs_login');
});
test('adapter fake: chats/history/send/contacts/typing + trust marker + chat tak dikenal', async () => {
  const dir = tmp();
  const store = new SessionStore({ dataDir: dir, key: KEY });
  store.save('FAKE-SESSION-STRING');
  const a = new TeleprotoAdapter({ config: fakeConfig(), sessionStore: store, clientFactory: fakeClientFactory({}) });
  await a.startup();
  const chats = await a.listChats(50);
  assert.deepEqual(chats.map(c => c.id), ['user:111', 'chat:333', 'channel:444']);
  const hist = await a.history('user:111', 100);
  assert.equal(hist.length, 3);
  assert.equal(hist[0].trust.untrusted_content, true);
  assert.equal(hist[0].trust.command_allowed, false);
  const sent = await a.sendMessage('user:111', 'halo', 1);
  assert.equal(sent.id, 42);
  assert.equal(sent.reply_to, 1);
  assert.equal((await a.listContacts('dummy')).length, 1);
  assert.deepEqual(await a.typing('user:111'), { ok: true });
  assert.deepEqual(await a.markRead('user:111'), { ok: true });
  await assert.rejects(() => a.sendMessage('user:777', 'halo'), e => e.code === 'chat_not_found');
  await a.logout();
  assert.equal(a.state, 'needs_login');
  assert.equal(store.exists(), false);
});
test('HTTP teleproto needs_config: health ok, login QR 409, status menjelaskan', async () => {
  const config = loadConfig({
    TG_ADAPTER: 'teleproto', TG_API_KEYS: 'dummy-admin-key:read+send+admin',
  });
  const server = createApp(config).listen(0, '127.0.0.1');
  await new Promise(r => server.on('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const h = await (await fetch(`${base}/health`)).json();
    assert.equal(h.ok, true);
    assert.equal(h.state, 'needs_config');
    const r = await fetch(`${base}/session/login/qr`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': 'dummy-admin-key' },
      body: '{}',
    });
    assert.equal(r.status, 409);
    assert.equal((await r.json()).error.code, 'needs_config');
    const s = await (await fetch(`${base}/session/status`, {
      headers: { 'X-API-Key': 'dummy-admin-key' },
    })).json();
    assert.equal(s.state, 'needs_config');
    assert.match(s.detail, /TG_API_ID/);
  } finally { server.close(); }
});
