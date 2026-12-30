'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { loadConfig } = require('../src/config');
const { createApp } = require('../src/app');
const { createBackup, restoreBackup } = require('../src/core/backup');
const { normalizeMediaPayload, resolveLocalMediaPath } = require('../src/core/media');
const { TgGatewayClient } = require('../clients/node/tg-gateway-client');

const ADMIN = 'dummy-admin-key', AGENT = 'dummy-agent-key';
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'tg-pr5-'));

async function startApp(envExtra = {}) {
  const dataDir = tmp();
  const config = loadConfig({
    TG_SEND_DELAY_MIN_MS: '0', TG_SEND_DELAY_MAX_MS: '0', TG_MOCK_LOGIN_DELAY_MS: '10',
    TG_DATA_DIR: dataDir,
    TG_API_KEYS: `${ADMIN}:read+send+admin,${AGENT}:read+send`,
    ...envExtra,
  });
  const app = createApp(config);
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.on('listening', r));
  return { app, server, dataDir, base: `http://127.0.0.1:${server.address().port}` };
}
const close = (server) => { server.close(); if (server.closeAllConnections) server.closeAllConnections(); };
async function receiver() {
  const events = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => { events.push(JSON.parse(body)); res.writeHead(200); res.end('{}'); });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return { server, events, url: `http://127.0.0.1:${server.address().port}/hook` };
}
const api = (base, key, method, p, body) => fetch(base + p, {
  method, headers: { 'X-API-Key': key, 'Content-Type': 'application/json' },
  body: body ? JSON.stringify(body) : undefined,
});
const pngB64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]).toString('base64');

test('port default 3200 dan versi 0.6.0', async () => {
  assert.equal(loadConfig({}).port, 3200);
  const { server, base } = await startApp();
  const health = await (await fetch(base + '/health')).json();
  assert.equal(health.version, '0.6.0');
  close(server);
});

test('event simulate edited/deleted/reaction/read sampai webhook dengan trust', async () => {
  const wh = await receiver();
  const { server, base } = await startApp({ TG_WEBHOOK_URL: wh.url, TG_WEBHOOK_SECRET: 'dummy-secret' });
  for (const [type, data] of [
    ['message.edited', { message: { id: 5, chat_id: 'user:111', sender_id: '111', text: 'suntingan', outgoing: false } }],
    ['message.deleted', { chat_id: 'channel:777', message_ids: [9, 10] }],
    ['message.reaction', { chat_id: 'user:111', message_id: 5, reactions: [{ emoji: '👍', count: 2, chosen: false }] }],
    ['chat.read', { chat_id: 'user:111', max_id: 42, outbox: true, inbox: false }],
  ]) {
    const r = await api(base, ADMIN, 'POST', '/dev/simulate-message', { event_type: type, event_data: data });
    assert.equal(r.status, 202, type);
  }
  await new Promise(r => setTimeout(r, 100));
  assert.deepEqual(wh.events.map(e => e.event),
    ['message.edited', 'message.deleted', 'message.reaction', 'chat.read']);
  assert.equal(wh.events[0].data.message.trust.untrusted_content, true);
  assert.equal(wh.events[0].data.message.trust.command_allowed, false);
  assert.deepEqual(wh.events[1].data.message_ids, [9, 10]);
  assert.equal(wh.events[2].data.reactions[0].emoji, '👍');
  assert.equal(wh.events[3].data.max_id, 42);
  close(server); close(wh.server);
});

test('media masuk: metadata + unduh ke data/media 0600, webhook tanpa isi', async () => {
  const wh = await receiver();
  const { server, base, dataDir } = await startApp({ TG_WEBHOOK_URL: wh.url });
  const content = Buffer.from('isi-foto-dummy');
  const r = await api(base, ADMIN, 'POST', '/dev/simulate-message', {
    chat_id: 'user:111', sender_id: '111', text: 'lihat foto',
    media: { kind: 'photo', mime: 'image/jpeg', size: content.length,
      file_name: '../jahat.jpg', caption: 'lihat foto', content_base64: content.toString('base64') },
  });
  assert.equal(r.status, 202);
  await new Promise(r2 => setTimeout(r2, 100));
  const msg = wh.events.find(e => e.event === 'message.received').data.message;
  assert.equal(msg.media.kind, 'photo');
  assert.ok(msg.media.path.startsWith('media/'));
  assert.ok(!msg.media.path.includes('..'));
  assert.equal(msg.media.content_base64, undefined);
  const full = path.join(dataDir, msg.media.path);
  assert.equal(fs.readFileSync(full, 'utf8'), 'isi-foto-dummy');
  assert.equal(fs.statSync(full).mode & 0o777, 0o600);
  close(server); close(wh.server);
});

test('media masuk terlalu besar: unduh dilewati, webhook tetap jalan', async () => {
  const wh = await receiver();
  const { server, base } = await startApp({ TG_WEBHOOK_URL: wh.url, TG_MEDIA_MAX_BYTES: '10' });
  await api(base, ADMIN, 'POST', '/dev/simulate-message', {
    chat_id: 'user:111', sender_id: '111', text: 'besar',
    media: { kind: 'document', mime: 'application/pdf', size: 9999, file_name: 'a.pdf', caption: 'besar' },
  });
  await new Promise(r => setTimeout(r, 100));
  const msg = wh.events.find(e => e.event === 'message.received').data.message;
  assert.equal(msg.media.download_skipped, 'too_large');
  assert.equal(msg.media.path, undefined);
  close(server); close(wh.server);
});

test('kirim media: observe 403, draft approve terkirim, auto allowlist', async () => {
  const { server, base, dataDir } = await startApp();
  const payload = { chat_id: 'user:111', kind: 'photo', caption: 'foto dummy',
    file_base64: pngB64, file_name: 'a.png', mime: 'image/png' };
  let r = await api(base, AGENT, 'POST', '/messages/media', payload);
  assert.equal(r.status, 403);
  assert.equal((await r.json()).error.code, 'mode_observe');

  await api(base, ADMIN, 'PUT', '/policy', { mode: 'draft' });
  r = await api(base, AGENT, 'POST', '/messages/media', { ...payload, idempotency_key: 'm-1' });
  assert.equal(r.status, 202);
  const draft = await r.json();
  assert.equal(draft.status, 'pending');
  // File draft tersimpan di data/media/outgoing, bukan base64 di drafts.json.
  const saved = JSON.parse(fs.readFileSync(path.join(dataDir, 'drafts.json'), 'utf8'));
  assert.ok(saved[0].media.file_path.startsWith('media/outgoing/'));
  assert.ok(!JSON.stringify(saved).includes(pngB64));
  r = await api(base, ADMIN, 'POST', `/drafts/${draft.draft_id}/approve`);
  assert.equal(r.status, 200);
  assert.equal((await r.json()).message.media.kind, 'photo');

  await api(base, ADMIN, 'PUT', '/policy', { mode: 'auto', allowlist: ['user:111'] });
  r = await api(base, AGENT, 'POST', '/messages/media',
    { chat_id: 'user:111', kind: 'location', latitude: -8.65, longitude: 115.21 });
  assert.equal(r.status, 201);
  assert.equal((await r.json()).message.media.latitude, -8.65);
  r = await api(base, AGENT, 'POST', '/messages/media',
    { chat_id: 'chat:333', kind: 'poll', question: 'Setuju?', options: ['Ya', 'Tidak'] });
  assert.equal(r.status, 403); // grup tidak di allowlist
  close(server);
});

test('validasi media: mime salah, traversal file_path, polling invalid', async () => {
  const { server, base, dataDir } = await startApp({ TG_MODE: 'auto', TG_AUTO_ALLOWLIST: 'user:111' });
  let r = await api(base, AGENT, 'POST', '/messages/media',
    { chat_id: 'user:111', kind: 'photo', file_base64: pngB64, mime: 'application/pdf' });
  assert.equal(r.status, 400);
  r = await api(base, AGENT, 'POST', '/messages/media',
    { chat_id: 'user:111', kind: 'document', file_path: '../session.enc' });
  assert.equal(r.status, 400);
  r = await api(base, AGENT, 'POST', '/messages/media',
    { chat_id: 'user:111', kind: 'poll', question: 'Q?', options: ['satu'] });
  assert.equal(r.status, 400);
  assert.throws(() => resolveLocalMediaPath(dataDir, '../../etc/passwd'),
    e => e.code === 'invalid_file_path');
  assert.throws(() => normalizeMediaPayload(
    { kind: 'document', file_base64: pngB64, file_name: 'x.exe' },
    { dataDir, maxBytes: 1024 }), e => e.code === 'invalid_media_mime');
  close(server);
});

test('aksi pesan/chat dummy: edit/delete/forward/react/pin/archive/mute/search', async () => {
  const { server, base } = await startApp({ TG_MODE: 'auto', TG_AUTO_ALLOWLIST: 'user:111,chat:333' });
  let r = await api(base, ADMIN, 'POST', '/messages', { chat_id: 'user:111', text: 'halo cari aku' });
  const msg = (await r.json()).message;
  r = await api(base, ADMIN, 'POST', `/messages/${msg.id}/edit`, { chat_id: 'user:111', text: 'halo disunting' });
  assert.equal((await r.json()).message.text, 'halo disunting');
  // Agent tidak boleh edit (admin saja).
  r = await api(base, AGENT, 'POST', `/messages/${msg.id}/edit`, { chat_id: 'user:111', text: 'x' });
  assert.equal(r.status, 403);
  r = await api(base, AGENT, 'POST', `/messages/${msg.id}/react`, { chat_id: 'user:111', emoji: '👍' });
  assert.equal((await r.json()).emoji, '👍');
  r = await api(base, AGENT, 'POST', `/messages/${msg.id}/forward`,
    { from_chat_id: 'user:111', to_chat_id: 'chat:333' });
  assert.equal(r.status, 201);
  assert.equal((await r.json()).message.forwarded_from, 'user:111');
  for (const [action, flag] of [['pin', 'pinned'], ['archive', 'archived'], ['mute', 'muted']]) {
    r = await api(base, ADMIN, 'POST', `/chats/user:111/${action}`, {});
    assert.equal((await r.json())[flag], true, action);
  }
  for (const [action, flag] of [['unpin', 'pinned'], ['unarchive', 'archived'], ['unmute', 'muted']]) {
    r = await api(base, ADMIN, 'POST', `/chats/user:111/${action}`, {});
    assert.equal((await r.json())[flag], false, action);
  }
  r = await api(base, AGENT, 'GET', '/chats/user:111/search?q=disunting');
  assert.equal((await r.json()).messages.length, 1);
  r = await api(base, ADMIN, 'POST', `/messages/${msg.id}/delete`, { chat_id: 'user:111' });
  assert.equal((await r.json()).ok, true);
  r = await api(base, ADMIN, 'POST', `/messages/${msg.id}/delete`, { chat_id: 'user:111' });
  assert.equal(r.status, 404);
  close(server);
});

test('pesan terjadwal dummy: buat, daftar, hapus', async () => {
  const { server, base } = await startApp();
  const sendAt = new Date(Date.now() + 3600e3).toISOString();
  let r = await api(base, ADMIN, 'POST', '/messages/schedule',
    { chat_id: 'user:111', text: 'nanti ya', send_at: sendAt });
  assert.equal(r.status, 201);
  const item = (await r.json()).message;
  assert.equal(item.scheduled, true);
  r = await api(base, AGENT, 'GET', '/messages/scheduled?chat_id=user:111');
  assert.equal((await r.json()).scheduled.length, 1);
  r = await api(base, ADMIN, 'DELETE', `/messages/scheduled/${item.id}?chat_id=user:111`);
  assert.equal((await r.json()).ok, true);
  r = await api(base, ADMIN, 'POST', '/messages/schedule',
    { chat_id: 'user:111', text: 'lampau', send_at: new Date(Date.now() - 1000).toISOString() });
  assert.equal(r.status, 400);
  close(server);
});

test('dashboard admin tanpa secret + metrics', async () => {
  const { server, base } = await startApp();
  await api(base, ADMIN, 'POST', '/messages', { chat_id: 'user:111', text: 'uji metrik' });
  let r = await fetch(`${base}/dashboard?key=${ADMIN}`);
  assert.equal(r.status, 200);
  const html = await r.text();
  assert.match(html, /tg-gateway-agent-ai 0\.6\.0/);
  assert.ok(!html.includes(ADMIN) && !html.includes('uji metrik'));
  r = await fetch(`${base}/dashboard?key=${AGENT}`);
  assert.equal(r.status, 401);
  r = await api(base, AGENT, 'GET', '/metrics');
  const m = await r.json();
  assert.equal(m.mode, 'observe');
  assert.ok(m.sends.sent >= 1);
  assert.ok(m.rss_bytes > 0);
  assert.equal(m.drafts_pending, 0);
  close(server);
});

test('backup -> hapus -> restore dummy, checksum + tolak timpa', () => {
  const dataDir = tmp();
  fs.writeFileSync(path.join(dataDir, 'session.enc'), 'dummy-session', { mode: 0o600 });
  fs.writeFileSync(path.join(dataDir, 'policy.json'), '{"mode":"draft"}', { mode: 0o600 });
  fs.mkdirSync(path.join(dataDir, 'media'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'media', 'a.jpg'), 'foto', { mode: 0o600 });
  const dest = path.join(tmp(), 'backup');
  const r = createBackup({ dataDir, destDir: dest, includeMedia: true });
  assert.equal(fs.statSync(dest).mode & 0o777, 0o700);
  assert.ok(r.files.includes('session.enc') && r.files.includes('media/a.jpg'));
  // Restore menolak menimpa tanpa force.
  assert.throws(() => restoreBackup({ backupDir: dest, dataDir }),
    e => e.code === 'restore_would_overwrite');
  fs.rmSync(path.join(dataDir, 'session.enc'));
  fs.rmSync(path.join(dataDir, 'media'), { recursive: true });
  const restored = restoreBackup({ backupDir: dest, dataDir, force: true });
  assert.ok(restored.restored.includes('session.enc'));
  assert.equal(fs.readFileSync(path.join(dataDir, 'session.enc'), 'utf8'), 'dummy-session');
  assert.equal(fs.statSync(path.join(dataDir, 'session.enc')).mode & 0o777, 0o600);
  // Backup rusak terdeteksi checksum.
  fs.writeFileSync(path.join(dest, 'policy.json'), 'diubah');
  assert.throws(() => restoreBackup({ backupDir: dest, dataDir, force: true }),
    e => e.code === 'checksum_mismatch');
});

test('command Saved Messages: drafts, approve, reject', async () => {
  const { server, base } = await startApp({ TG_MODE: 'draft' });
  let r = await api(base, AGENT, 'POST', '/messages', { chat_id: 'user:111', text: 'draft satu' });
  const d1 = (await r.json()).draft_id;
  r = await api(base, AGENT, 'POST', '/messages', { chat_id: 'user:111', text: 'draft dua' });
  const d2 = (await r.json()).draft_id;
  const simulate = (text) => api(base, ADMIN, 'POST', '/dev/simulate-message', { is_owner: true, text });
  await simulate('/agent drafts');
  await simulate(`/agent approve ${d1}`);
  r = await api(base, ADMIN, 'GET', '/drafts');
  let drafts = (await r.json()).drafts;
  assert.equal(drafts.find(d => d.id === d1).status, 'sent');
  await simulate(`/agent reject ${d2}`);
  r = await api(base, ADMIN, 'GET', '/drafts');
  drafts = (await r.json()).drafts;
  assert.equal(drafts.find(d => d.id === d2).status, 'rejected');
  close(server);
});

test('client node metode PR5 lawan dummy', async () => {
  const { server, base } = await startApp({ TG_MODE: 'auto', TG_AUTO_ALLOWLIST: 'user:111' });
  const agent = new TgGatewayClient({ baseUrl: base, apiKey: AGENT });
  const admin = new TgGatewayClient({ baseUrl: base, apiKey: ADMIN });
  const media = await agent.sendMedia('user:111',
    { kind: 'photo', caption: 'dari client', file_base64: pngB64, file_name: 'a.png', mime: 'image/png' });
  assert.equal(media.message.media.kind, 'photo');
  const edited = await admin.editMessage('user:111', media.message.id, 'caption baru');
  assert.equal(edited.message.text, 'caption baru');
  assert.equal((await agent.reactMessage('user:111', media.message.id, '🔥')).emoji, '🔥');
  assert.equal((await admin.pinChat('user:111')).pinned, true);
  assert.equal((await admin.muteChat('user:111')).muted, true);
  assert.equal((await agent.searchMessages('user:111', 'caption baru')).messages.length, 1);
  const sched = await admin.scheduleMessage('user:111', 'nanti',
    new Date(Date.now() + 3600e3).toISOString());
  assert.equal((await agent.listScheduled('user:111')).scheduled.length, 1);
  assert.equal((await admin.deleteScheduled('user:111', sched.message.id)).ok, true);
  assert.ok((await agent.metrics()).sends.sent >= 1);
  assert.equal((await admin.deleteMessage('user:111', media.message.id)).ok, true);
  close(server);
});
