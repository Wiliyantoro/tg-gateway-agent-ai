'use strict';
const express = require('express');
const helmet = require('helmet');
const { sha256 } = require('./config');
const { Policy } = require('./core/policy');
const { SendQueue } = require('./core/send-queue');
const QRCode = require('qrcode');
const { MockAdapter } = require('./adapters/mock');
const { TeleprotoAdapter } = require('./adapters/teleproto');
const { SessionStore } = require('./core/session-store');

const CHAT_ID_RE = /^(user|chat|channel):\d+$/;
const VERSION = '0.2.0';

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
  return new MockAdapter({ loginDelayMs: config.mockLoginDelayMs });
}

function createApp(config, deps = {}) {
  const adapter = buildAdapter(config, deps);
  const policy = deps.policy || new Policy({
    mode: config.mode, allowlist: config.allowlist,
    capPerHour: config.sendCapPerHour, capPerDay: config.sendCapPerDay,
  });
  const queue = deps.queue || new SendQueue({ delayMinMs: config.sendDelayMinMs, delayMaxMs: config.sendDelayMaxMs });
  const app = express();
  // Express 4 tidak menangkap error handler async; bungkus supaya jadi 500 rapi.
  const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
  for (const m of ['get', 'post']) {
    const orig = app[m].bind(app);
    app[m] = (path, ...handlers) => orig(path, ...handlers.map(h => (h.length >= 3 ? h : wrap(h))));
  }
  app.disable('x-powered-by');
  app.use(helmet());
  app.use(express.json({ limit: '256kb' }));

  // Rate limit sederhana per IP (cukup untuk localhost PR 1).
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
      mode: policy.mode, queue: queue.state,
      adapter: s.adapter, state: s.state, dummy: s.dummy,
    });
  });
  app.get('/session/status', auth('read'), async (req, res) => {
    res.json({ ...(await adapter.status()), queue: queue.state, mode: policy.mode });
  });
  app.post('/session/login/qr', auth('admin'), async (req, res) => {
    try {
      const r = await adapter.loginQr({ timeoutMs: config.loginQrTimeoutMs });
      const qr_data_url = r.qr_url ? await QRCode.toDataURL(r.qr_url) : null;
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
    res.json(await adapter.cancelLogin());
  });
  app.post('/session/logout', auth('admin'), async (req, res) => {
    if (!req.body || req.body.confirm !== true)
      return fail(res, 400, 'confirm_required', 'logout wajib {confirm:true}');
    res.json({ ok: true, ...(await adapter.logout()) });
  });
  app.post('/session/pause', auth('admin'), (req, res) => { queue.pause(); res.json({ ok: true, queue: queue.state }); });
  app.post('/session/resume', auth('admin'), (req, res) => { queue.resume(); res.json({ ok: true, queue: queue.state }); });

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

  app.post('/messages', auth('send'), validChatId, async (req, res) => {
    const { chat_id, text, reply_to, idempotency_key, approved } = req.body || {};
    if (!text || typeof text !== 'string') return fail(res, 400, 'invalid_text', 'text wajib string');
    const chat = await adapter.getChat(chat_id);
    if (!chat) return fail(res, 404, 'chat_not_found', 'chat tidak ditemukan');
    const verdict = policy.evaluate({
      chatId: chat_id, text, approved: approved === true,
      isContact: chat.is_contact, hasInteracted: chat.has_interacted,
    });
    if (verdict.decision !== 'allow')
      return res.status(403).json({ error: { code: 'policy_denied', message: verdict.reason, decision: verdict.decision } });
    try {
      const msg = await queue.enqueue(idempotency_key || null, async () => {
        const m = await adapter.sendMessage(chat_id, text, reply_to);
        policy.noteSent();
        return m;
      });
      res.status(201).json({ message: msg });
    } catch (err) {
      return fail(res, 503, err.code || 'send_failed', err.message);
    }
  });

  // Tidak ada endpoint broadcast di v1 (sengaja, anti-spam) -> 404 di bawah.
  app.use((req, res) => fail(res, 404, 'not_found', 'endpoint tidak ada'));
  app.use((err, req, res, next) => {
    if (err.type && err.type.startsWith('entity.')) return fail(res, 400, 'bad_request', err.message);
    return fail(res, 500, 'internal_error', 'kesalahan internal');
  });
  app.locals = { adapter, policy, queue };
  return app;
}
module.exports = { createApp, buildAdapter, CHAT_ID_RE, VERSION };
