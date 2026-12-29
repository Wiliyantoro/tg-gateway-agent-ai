'use strict';
const express = require('express');
const helmet = require('helmet');
const { sha256 } = require('./config');
const { Policy, sensitiveTopic } = require('./core/policy');
const { PolicyRuntime } = require('./core/policy-runtime');
const { SendQueue } = require('./core/send-queue');
const { WebhookDispatcher } = require('./core/webhook-dispatcher');
const { DraftStore } = require('./core/draft-store');
const { trustMarker } = require('./utils/trust');
const QRCode = require('qrcode');
const { MockAdapter } = require('./adapters/mock');
const { TeleprotoAdapter } = require('./adapters/teleproto');
const { SessionStore } = require('./core/session-store');

const CHAT_ID_RE = /^(user|chat|channel):\d+$/;
const VERSION = '0.4.0';

function buildAdapter(config, deps = {}) {
  if (deps.adapter) return deps.adapter;
  if (config.adapter === 'teleproto') {
    let sessionStore = deps.sessionStore || null;
    if (!sessionStore && config.telegram.sessionKey) {
      try { sessionStore = new SessionStore({ dataDir: config.dataDir, key: config.telegram.sessionKey }); }
      catch { sessionStore = null; } // kunci invalid -> status needs_config/error, server tetap naik
    }
    return new TeleprotoAdapter({
      config, sessionStore,
      clientFactory: deps.clientFactory || null,
      onMessage: deps.onMessage || null,
    });
  }
  return new MockAdapter({ loginDelayMs: config.mockLoginDelayMs, onMessage: deps.onMessage || null });
}

function createApp(config, deps = {}) {
  const policy = deps.policy || new Policy({
    mode: config.mode, allowlist: config.allowlist,
    capPerHour: config.sendCapPerHour, capPerDay: config.sendCapPerDay,
    takeoverPauseMs: config.takeoverPauseMs,
  });
  const runtime = deps.policyRuntime || new PolicyRuntime({
    policy, dataDir: config.dataDir,
    persist: deps.persistPolicy !== false,
    mode: config.mode, allowlist: config.allowlist,
    activeHours: config.activeHours, timezone: config.timezone,
    takeoverPauseMs: config.takeoverPauseMs,
    autoCooldownMs: config.autoCooldownMs,
    autoMaxPerChatHour: config.autoMaxPerChatHour,
  });
  const dispatcher = deps.webhookDispatcher || new WebhookDispatcher({
    ...(config.webhook || {}),
    fetchImpl: deps.webhookFetch || undefined,
    sleep: deps.webhookSleep || undefined,
  });
  const drafts = deps.draftStore || new DraftStore({
    dataDir: config.dataDir, persist: deps.persistDrafts !== false, ttlMs: config.draftTtlMs,
  });
  const emit = (event, data, eventId) => dispatcher.dispatch(event, data, eventId).catch(() => {});

  const queue = deps.queue || new SendQueue({
    delayMinMs: config.sendDelayMinMs, delayMaxMs: config.sendDelayMaxMs,
    onFlood: (c) => {
      if (c.type === 'peer_flood') emit('peer_flood.quarantine', { wait_seconds: c.waitSeconds });
      else emit('flood.wait', { type: c.type, wait_seconds: c.waitSeconds });
    },
  });

  let adapter = null;
  const ownerId = () => config.ownerId || (adapter && adapter.me && adapter.me.id) ||
    (config.adapter === 'mock' ? '999' : null);

  async function sendThroughQueue({ chat_id, text, reply_to, idempotency_key, source, auto = false }) {
    const msg = await queue.enqueue(idempotency_key || null, async () => {
      const m = await adapter.sendMessage(chat_id, text, reply_to);
      policy.noteSent();
      return m;
    });
    runtime.noteGatewaySent(msg);
    if (auto && !msg.deduplicated) runtime.noteAutoSent(chat_id);
    emit('message.sent', { message: msg, source });
    return msg;
  }

  const COMMANDS = ['status', 'pause', 'resume', 'mode observe|draft|auto'];
  async function handleOwnerCommand(msg) {
    const body = msg.text.trim().replace(/^\/agent\s*/, '').trim();
    const [cmd, arg] = body.split(/\s+/);
    const savedChat = msg.chat_id;
    const reply = (text) => sendThroughQueue({
      chat_id: savedChat, text, source: 'owner_command',
      idempotency_key: `cmd-reply:${msg.chat_id}:${msg.id}`,
    });
    try {
      if (cmd === 'status') {
        const s = await adapter.status();
        await reply(`status: state=${s.state} mode=${runtime.mode} queue=${queue.state} webhook=${dispatcher.getStatus().configured ? 'aktif' : 'nonaktif'}`);
      } else if (cmd === 'pause') {
        await reply('gateway di-pause (kill switch). Kirim /agent resume untuk lanjut.');
        queue.pause();
        emit('session.state', { queue: queue.state, via: 'owner_command' });
      } else if (cmd === 'resume') {
        queue.resume();
        emit('session.state', { queue: queue.state, via: 'owner_command' });
        await reply('gateway dilanjutkan.');
      } else if (cmd === 'mode' && ['observe', 'draft', 'auto'].includes(arg)) {
        runtime.setMode(arg);
        emit('session.state', { mode: runtime.mode, via: 'owner_command' });
        await reply(`mode diubah ke ${arg}.`);
      } else {
        await reply(`command tidak dikenal. Pilihan: /agent ${COMMANDS.join(', /agent ')}`);
      }
    } catch { /* balasan command gagal tidak boleh menjatuhkan handler */ }
  }

  // Wiring pesan masuk adapter: trust -> takeover/command/eskalasi -> webhook.
  async function handleIncoming(raw) {
    const msg = { ...raw };
    const owner = ownerId();
    msg.trust = trustMarker({
      senderId: msg.sender_id, ownerId: owner, chatId: msg.chat_id,
      text: msg.text, outgoing: msg.outgoing,
    });
    // Echo kiriman gateway sendiri: bukan takeover, bukan pesan masuk.
    if (msg.outgoing && runtime.isGatewaySent(msg.chat_id, msg.id)) return msg;
    const isSaved = owner && msg.chat_id === `user:${owner}`;
    if (msg.outgoing && !isSaved) runtime.noteHumanTakeover(msg.chat_id);
    await emit('message.received', { message: msg });
    if (!msg.outgoing && !msg.trust.is_owner) {
      const topic = sensitiveTopic(msg.text);
      if (topic) await emit('policy.escalation', { reason: `topik_sensitif:${topic}`, chat_id: msg.chat_id, message_id: msg.id, source: 'incoming' });
    }
    if (msg.trust.command_allowed) await handleOwnerCommand(msg);
    return msg;
  }

  adapter = buildAdapter(config, { ...deps, onMessage: handleIncoming });
  if (deps.adapter) adapter.onMessage = handleIncoming;

  const app = express();
  // Express 4 tidak menangkap error handler async; bungkus supaya jadi 500 rapi.
  const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
  for (const m of ['get', 'post', 'put']) {
    const orig = app[m].bind(app);
    app[m] = (path, ...handlers) => orig(path, ...handlers.map(h => (h.length >= 3 ? h : wrap(h))));
  }
  app.disable('x-powered-by');
  app.use(helmet());
  app.use(express.json({ limit: '256kb' }));

  // Rate limit sederhana per IP (cukup untuk localhost).
  const hits = new Map();
  app.use((req, res, next) => {
    const now = Date.now(), key = req.ip;
    const arr = (hits.get(key) || []).filter(t => now - t < 60000);
    arr.push(now); hits.set(key, arr);
    if (arr.length > 300) return fail(res, 429, 'rate_limited', 'terlalu banyak permintaan');
    next();
  });

  function fail(res, status, code, message) {
    return res.status(status).json({ error: { code, message } });
  }
  function auth(scope) {
    return (req, res, next) => {
      const key = req.get('X-API-Key');
      const scopes = key ? config.apiKeyHashes.get(sha256(key)) : null;
      if (!scopes) return fail(res, 401, 'unauthorized', 'API key tidak valid');
      if (scope && !scopes.has(scope) && !scopes.has('admin'))
        return fail(res, 403, 'forbidden', `butuh scope ${scope}`);
      req.scopes = scopes;
      next();
    };
  }
  function validChatId(req, res, next) {
    if (!CHAT_ID_RE.test(req.params.id || req.body?.chat_id || ''))
      return fail(res, 400, 'invalid_chat_id', 'format chat_id: user:<id>|chat:<id>|channel:<id>');
    next();
  }

  app.get('/health', async (req, res) => {
    const s = await adapter.status();
    res.json({
      ok: true, service: 'tg-gateway-agent-ai', version: VERSION,
      mode: runtime.mode, queue: queue.state,
      adapter: s.adapter, state: s.state, dummy: s.dummy,
      webhook: dispatcher.getStatus().configured,
    });
  });
  app.get('/session/status', auth('read'), async (req, res) => {
    res.json({ ...(await adapter.status()), queue: queue.state, mode: runtime.mode });
  });
  app.post('/session/login/qr', auth('admin'), async (req, res) => {
    try {
      const r = await adapter.loginQr({ timeoutMs: config.loginQrTimeoutMs });
      const qr_data_url = r.qr_url ? await QRCode.toDataURL(r.qr_url) : null;
      emit('session.state', { state: r.state, via: 'login_qr' });
      res.json({ state: r.state, qr_data_url, expires_at: r.expires_at });
    } catch (e) {
      const status = e.code === 'needs_config' ? 409 : 503;
      return fail(res, status, e.code || 'login_failed', e.message);
    }
  });
  app.get('/session/login/status', auth('read'), async (req, res) => {
    res.json(adapter.loginStatus ? adapter.loginStatus() : await adapter.status());
  });
  app.post('/session/login/cancel', auth('admin'), async (req, res) => {
    const r = await adapter.cancelLogin();
    emit('session.state', { state: r.state, via: 'login_cancel' });
    res.json(r);
  });
  app.post('/session/logout', auth('admin'), async (req, res) => {
    if (!req.body || req.body.confirm !== true)
      return fail(res, 400, 'confirm_required', 'logout wajib {confirm:true}');
    const r = await adapter.logout();
    emit('session.state', { state: r.state, via: 'logout' });
    res.json({ ok: true, ...r });
  });
  app.post('/session/pause', auth('admin'), (req, res) => {
    queue.pause();
    emit('session.state', { queue: queue.state, via: 'api' });
    res.json({ ok: true, queue: queue.state });
  });
  app.post('/session/resume', auth('admin'), (req, res) => {
    queue.resume();
    emit('session.state', { queue: queue.state, via: 'api' });
    res.json({ ok: true, queue: queue.state });
  });

  app.get('/policy', auth('read'), (req, res) => res.json(runtime.status()));
  app.put('/policy', auth('admin'), (req, res) => {
    try {
      const { mode, allowlist, active_hours } = req.body || {};
      const status = runtime.update({ mode, allowlist, active_hours });
      emit('session.state', { mode: runtime.mode, via: 'policy_api' });
      res.json(status);
    } catch (e) {
      return fail(res, 400, e.code || 'invalid_policy', e.message);
    }
  });
  app.get('/webhook/status', auth('read'), (req, res) => res.json(dispatcher.getStatus()));

  app.get('/chats', auth('read'), async (req, res) => {
    const limit = Math.min(parseInt(req.query.limit, 10) || 50, 100);
    res.json({ chats: await adapter.listChats(limit) });
  });
  app.get('/chats/:id/history', auth('read'), validChatId, async (req, res) => {
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 100); // cap 100
    res.json({ chat_id: req.params.id, messages: await adapter.history(req.params.id, limit) });
  });
  app.post('/chats/:id/read', auth('send'), validChatId, async (req, res) =>
    res.json(await adapter.markRead(req.params.id)));
  app.post('/chats/:id/typing', auth('send'), validChatId, async (req, res) =>
    res.json(await adapter.typing(req.params.id)));
  app.get('/contacts', auth('read'), async (req, res) =>
    res.json({ contacts: await adapter.listContacts(req.query.search || '') }));

  // Alur kirim PR 3: scope admin = pemilik manual (mode apa pun, tetap
  // cap/cold DM/kill switch). Scope send = agent mengikuti mode runtime.
  // Field approved dari body TIDAK dipercaya lagi (persetujuan = scope admin
  // atau approve draft).
  app.post('/messages', auth('send'), validChatId, async (req, res) => {
    const { chat_id, text, reply_to, idempotency_key } = req.body || {};
    if (!text || typeof text !== 'string') return fail(res, 400, 'invalid_text', 'text wajib string');
    const chat = await adapter.getChat(chat_id);
    if (!chat) return fail(res, 404, 'chat_not_found', 'chat tidak ditemukan');
    const isAdmin = req.scopes.has('admin');
    const ctx = { chatId: chat_id, text, isContact: chat.is_contact, hasInteracted: chat.has_interacted };
    const verdict = isAdmin ? runtime.evaluateAdminSend(ctx) : runtime.evaluateAgentSend(ctx);
    if (verdict.action === 'deny') {
      if (verdict.code === 'sensitive_topic')
        emit('policy.escalation', { reason: verdict.reason, chat_id, source: 'agent_send' });
      return res.status(403).json({ error: { code: verdict.code, message: verdict.reason } });
    }
    if (verdict.action === 'draft') {
      const { draft, deduplicated } = drafts.create({
        chat_id, text, reply_to: reply_to || null, idempotency_key: idempotency_key || null,
      });
      if (!deduplicated) emit('draft.created', { draft });
      return res.status(202).json({
        draft_id: draft.id, status: draft.status, expires_at: draft.expires_at,
        ...(deduplicated ? { deduplicated: true } : {}),
      });
    }
    try {
      const msg = await sendThroughQueue({
        chat_id, text, reply_to, idempotency_key: idempotency_key || null,
        source: isAdmin ? 'admin' : 'agent_auto', auto: !isAdmin,
      });
      res.status(201).json({ message: msg });
    } catch (err) {
      return fail(res, 503, err.code || 'send_failed', err.message);
    }
  });

  app.get('/drafts', auth('read'), (req, res) => {
    res.json({ drafts: drafts.list(req.query.status || null) });
  });
  app.post('/drafts/:id/approve', auth('admin'), async (req, res) => {
    const draft = drafts.get(req.params.id);
    if (!draft) return fail(res, 404, 'draft_not_found', 'draft tidak ditemukan');
    if (draft.status === 'expired') return fail(res, 409, 'draft_expired', 'draft kedaluwarsa');
    if (draft.status !== 'pending') return fail(res, 409, 'draft_not_pending', `draft berstatus ${draft.status}`);
    const chat = await adapter.getChat(draft.chat_id);
    if (!chat) return fail(res, 404, 'chat_not_found', 'chat tidak ditemukan');
    const verdict = runtime.evaluateAdminSend({
      chatId: draft.chat_id, isContact: chat.is_contact, hasInteracted: chat.has_interacted,
    });
    if (verdict.action === 'deny')
      return res.status(403).json({ error: { code: verdict.code, message: verdict.reason } });
    try {
      const msg = await sendThroughQueue({
        chat_id: draft.chat_id, text: draft.text, reply_to: draft.reply_to,
        idempotency_key: `draft:${draft.id}`, source: 'draft_approved',
      });
      drafts.mark(draft.id, 'sent', { message_id: msg.id });
      res.json({ ok: true, draft_id: draft.id, status: 'sent', message: msg });
    } catch (err) {
      return fail(res, 503, err.code || 'send_failed', err.message);
    }
  });
  app.post('/drafts/:id/reject', auth('admin'), (req, res) => {
    const draft = drafts.get(req.params.id);
    if (!draft) return fail(res, 404, 'draft_not_found', 'draft tidak ditemukan');
    if (draft.status === 'expired') return fail(res, 409, 'draft_expired', 'draft kedaluwarsa');
    if (draft.status !== 'pending') return fail(res, 409, 'draft_not_pending', `draft berstatus ${draft.status}`);
    drafts.mark(draft.id, 'rejected');
    res.json({ ok: true, draft_id: draft.id, status: 'rejected' });
  });

  // Suntik pesan masuk dummy untuk uji end-to-end. HANYA adapter mock.
  app.post('/dev/simulate-message', auth('admin'), async (req, res) => {
    if (config.adapter !== 'mock' || typeof adapter.simulateMessage !== 'function')
      return fail(res, 404, 'not_found', 'endpoint tidak ada');
    const { chat_id, sender_id, text, is_owner, outgoing, missed } = req.body || {};
    if (!text || typeof text !== 'string') return fail(res, 400, 'invalid_text', 'text wajib string');
    const owner = ownerId();
    const chatId = chat_id || (is_owner ? `user:${owner}` : 'user:111');
    if (!CHAT_ID_RE.test(chatId)) return fail(res, 400, 'invalid_chat_id', 'format chat_id salah');
    const senderId = is_owner ? owner : (sender_id != null ? String(sender_id) : chatId.split(':')[1]);
    const msg = await adapter.simulateMessage({
      chat_id: chatId, sender_id: senderId, text,
      outgoing: Boolean(outgoing || is_owner), missed: Boolean(missed),
    });
    res.status(202).json({ message: msg });
  });

  // Tidak ada endpoint broadcast di v1 (sengaja, anti-spam) -> 404 di bawah.
  app.use((req, res) => fail(res, 404, 'not_found', 'endpoint tidak ada'));
  app.use((err, req, res, next) => {
    if (err.type && err.type.startsWith('entity.')) return fail(res, 400, 'bad_request', err.message);
    return fail(res, 500, 'internal_error', 'kesalahan internal');
  });
  app.locals = { adapter, policy, runtime, queue, dispatcher, drafts, handleIncoming };
  return app;
}
module.exports = { createApp, buildAdapter, CHAT_ID_RE, VERSION };
