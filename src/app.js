'use strict';
const express = require('express');
const helmet = require('helmet');
const { sha256 } = require('./config');
const { Policy, sensitiveTopic } = require('./core/policy');
const { PolicyRuntime } = require('./core/policy-runtime');
const { SendQueue } = require('./core/send-queue');
const { WebhookDispatcher } = require('./core/webhook-dispatcher');
const { DraftStore } = require('./core/draft-store');
const { normalizeMediaPayload, saveMediaBuffer, resolveLocalMediaPath } = require('./core/media');
const fs = require('fs');
const path = require('path');
const { trustMarker } = require('./utils/trust');
const { normalizeUsername, isUsernameRef } = require('./utils/username');
const QRCode = require('qrcode');
const { MockAdapter } = require('./adapters/mock');
const { TeleprotoAdapter } = require('./adapters/teleproto');
const { SessionStore } = require('./core/session-store');

const CHAT_ID_RE = /^(user|chat|channel):\d+$/;
const VERSION = '0.6.0';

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
      onEvent: deps.onEvent || null,
    });
  }
  return new MockAdapter({ loginDelayMs: config.mockLoginDelayMs, onMessage: deps.onMessage || null, onEvent: deps.onEvent || null });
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

  const startedAt = Date.now();
  async function enqueueSend({ chat_id, idempotency_key, source, auto = false }, fn) {
    const msg = await queue.enqueue(idempotency_key || null, async () => {
      const m = await fn();
      policy.noteSent();
      return m;
    });
    runtime.noteGatewaySent(msg);
    if (auto && !msg.deduplicated) runtime.noteAutoSent(chat_id);
    emit('message.sent', { message: msg, source });
    return msg;
  }
  function sendThroughQueue({ chat_id, text, reply_to, idempotency_key, source, auto = false }) {
    return enqueueSend({ chat_id, idempotency_key, source, auto },
      () => adapter.sendMessage(chat_id, text, reply_to));
  }
  function sendMediaThroughQueue({ chat_id, media, idempotency_key, source, auto = false }) {
    return enqueueSend({ chat_id, idempotency_key, source, auto },
      () => adapter.sendMedia(chat_id, media));
  }

  // Approve draft teks/media/terjadwal: kirim lewat queue (cap/kill tetap).
  async function approveDraft(draft) {
    let msg;
    if (draft.kind === 'media' && draft.media) {
      const media = { ...draft.media };
      if (media.file_path && !media.buffer)
        media.buffer = fs.readFileSync(resolveLocalMediaPath(config.dataDir, media.file_path));
      msg = await sendMediaThroughQueue({
        chat_id: draft.chat_id, media,
        idempotency_key: `draft:${draft.id}`, source: 'draft_approved',
      });
    } else if (draft.kind === 'schedule') {
      msg = await enqueueSend({
        chat_id: draft.chat_id, idempotency_key: `draft:${draft.id}`, source: 'draft_approved',
      }, () => adapter.scheduleMessage(draft.chat_id, draft.text, draft.send_at));
    } else {
      msg = await sendThroughQueue({
        chat_id: draft.chat_id, text: draft.text, reply_to: draft.reply_to,
        idempotency_key: `draft:${draft.id}`, source: 'draft_approved',
      });
    }
    drafts.mark(draft.id, 'sent', { message_id: msg.id });
    return msg;
  }
  const COMMANDS = ['status', 'pause', 'resume', 'mode observe|draft|auto', 'drafts', 'approve <id>', 'reject <id>'];
  async function handleOwnerCommand(msg) {
    const body = msg.text.trim().replace(/^\/agent\s*/, '').trim();
    const [cmd, arg] = body.split(/\s+/);
    const argFull = body.slice(cmd.length).trim();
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
      } else if (cmd === 'drafts') {
        const pending = drafts.list('pending');
        await reply(pending.length
          ? 'draft pending:\n' + pending.map(d =>
              `- ${d.id} ke ${d.chat_id} (${d.kind || 'text'}): ${String(d.text || (d.media && d.media.caption) || '').slice(0, 80)}`).join('\n')
          : 'tidak ada draft pending.');
      } else if ((cmd === 'approve' || cmd === 'reject') && argFull) {
        const draft = drafts.get(argFull);
        if (!draft) await reply(`draft ${argFull} tidak ditemukan.`);
        else if (draft.status !== 'pending') await reply(`draft ${argFull} berstatus ${draft.status}.`);
        else if (cmd === 'reject') {
          drafts.mark(draft.id, 'rejected');
          await reply(`draft ${draft.id} ditolak.`);
        } else {
          const msg = await approveDraft(draft);
          await reply(`draft ${draft.id} terkirim (message_id=${msg.id}).`);
        }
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
    // Unduh media masuk terbatas ukuran; kegagalan tidak menggagalkan webhook.
    if (msg.media && config.mediaDownload && !msg.outgoing &&
        typeof adapter.downloadMedia === 'function') {
      const { content_base64, ...meta } = msg.media;
      msg.media = meta;
      if (meta.size != null && meta.size > config.mediaMaxBytes) {
        msg.media.download_skipped = 'too_large';
      } else {
        try {
          const buffer = await adapter.downloadMedia({ ...raw, media: raw.media });
          if (buffer && buffer.length <= config.mediaMaxBytes) {
            const ext = meta.kind === 'photo' ? 'jpg' : meta.kind === 'voice' ? 'ogg' : 'bin';
            msg.media.path = saveMediaBuffer(config.dataDir, buffer,
              meta.file_name || `${meta.kind}-${msg.id}.${ext}`);
            msg.media.size = buffer.length;
          } else if (buffer) msg.media.download_skipped = 'too_large';
        } catch { msg.media.download_error = 'download_failed'; }
      }
    } else if (msg.media && msg.media.content_base64) {
      const { content_base64, ...meta } = msg.media;
      msg.media = meta;
    }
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

  // Event non-pesan-baru: edited/deleted/reaction/read -> webhook + trust.
  async function handleEvent(type, data = {}) {
    const owner = ownerId();
    const payload = { ...data };
    if (payload.message) {
      payload.message = { ...payload.message };
      payload.message.trust = trustMarker({
        senderId: payload.message.sender_id, ownerId: owner,
        chatId: payload.message.chat_id, text: payload.message.text,
        outgoing: payload.message.outgoing,
      });
      if (payload.message.media && payload.message.media.content_base64) {
        const { content_base64, ...meta } = payload.message.media;
        payload.message.media = meta;
      }
    }
    payload.trust = trustMarker({
      senderId: payload.sender_id || null, ownerId: owner,
      chatId: payload.chat_id || (payload.message && payload.message.chat_id),
      text: '', outgoing: false,
    });
    await emit(type, payload);
    return payload;
  }

  adapter = buildAdapter(config, { ...deps, onMessage: handleIncoming, onEvent: handleEvent });
  if (deps.adapter) { adapter.onMessage = handleIncoming; adapter.onEvent = handleEvent; }

  const app = express();
  // Express 4 tidak menangkap error handler async; bungkus supaya jadi 500 rapi.
  const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
  for (const m of ['get', 'post', 'put', 'delete']) {
    const orig = app[m].bind(app);
    app[m] = (path, ...handlers) => orig(path, ...handlers.map(h => (h.length >= 3 ? h : wrap(h))));
  }
  app.disable('x-powered-by');
  app.use(helmet());
  // Limit JSON cukup untuk file_base64 sebesar mediaMaxBytes.
  app.use(express.json({ limit: `${Math.ceil((config.mediaMaxBytes || 10485760) * 4 / 3 / 1048576) + 2}mb` }));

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
    const ref = req.params.id || req.body?.chat_id || '';
    if (!CHAT_ID_RE.test(ref) && !isUsernameRef(ref))
      return fail(res, 400, 'invalid_chat_id', 'format chat_id: user:<id>|chat:<id>|channel:<id>|@username');
    next();
  }
  // Error adapter -> HTTP jujur: entity tak dikenal 404 (bukan 500),
  // username format salah 400, sesi belum connect 503.
  function adapterFail(res, err) {
    const status = err.code === 'chat_not_found' || err.code === 'message_not_found'
      || err.code === 'scheduled_not_found' ? 404
      : err.code === 'invalid_username' ? 400 : 503;
    return fail(res, status, err.code || 'adapter_failed', err.message);
  }
  // @username -> chat_id kanonis lewat resolve; selain itu apa adanya.
  async function canonicalRef(ref) {
    if (isUsernameRef(ref) && typeof adapter.canonicalChatId === 'function')
      return adapter.canonicalChatId(ref);
    return ref;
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
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 500);
    const includeArchived = ['1', 'true'].includes(String(req.query.include_archived || '').toLowerCase());
    try { res.json({ chats: await adapter.listChats(limit, { includeArchived }) }); }
    catch (err) { return adapterFail(res, err); }
  });
  // Resolve @username -> chat_id yang bisa dipakai history/search/send,
  // termasuk DM lama di luar daftar dialog teratas.
  app.post('/chats/resolve', auth('read'), async (req, res) => {
    const username = req.body && req.body.username;
    if (!normalizeUsername(username))
      return fail(res, 400, 'invalid_username', 'username wajib format @nama (5-32 karakter, diawali huruf)');
    try { res.json({ chat: await adapter.resolveUsername(username) }); }
    catch (err) { return adapterFail(res, err); }
  });
  app.get('/chats/:id/history', auth('read'), validChatId, async (req, res) => {
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 100); // cap 100
    try {
      const chatId = await canonicalRef(req.params.id);
      res.json({ chat_id: chatId, messages: await adapter.history(chatId, limit) });
    } catch (err) { return adapterFail(res, err); }
  });
  app.post('/chats/:id/read', auth('send'), validChatId, async (req, res) => {
    try { res.json(await adapter.markRead(await canonicalRef(req.params.id))); }
    catch (err) { return adapterFail(res, err); }
  });
  app.post('/chats/:id/typing', auth('send'), validChatId, async (req, res) => {
    try { res.json(await adapter.typing(await canonicalRef(req.params.id))); }
    catch (err) { return adapterFail(res, err); }
  });
  app.get('/contacts', auth('read'), async (req, res) =>
    res.json({ contacts: await adapter.listContacts(req.query.search || '') }));

  // Alur kirim PR 3: scope admin = pemilik manual (mode apa pun, tetap
  // cap/cold DM/kill switch). Scope send = agent mengikuti mode runtime.
  // Field approved dari body TIDAK dipercaya lagi (persetujuan = scope admin
  // atau approve draft).
  app.post('/messages', auth('send'), validChatId, async (req, res) => {
    const { text, reply_to, idempotency_key } = req.body || {};
    if (!text || typeof text !== 'string') return fail(res, 400, 'invalid_text', 'text wajib string');
    let chat_id;
    try { chat_id = await canonicalRef(req.body.chat_id); }
    catch (err) { return adapterFail(res, err); }
    const chat = await adapter.getChat(chat_id);
    if (!chat) return fail(res, 404, 'chat_not_found', 'chat tidak ditemukan; resolve username dulu lewat POST /chats/resolve');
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


  // ---- PR 5: media, aksi pesan/chat, terjadwal, dashboard, metrik ----
  // Policy kirim bersama teks/media/forward/terjadwal.
  async function evaluateSend(req, chatId, text) {
    try { chatId = await canonicalRef(chatId); }
    catch (err) {
      return { error: [err.code === 'invalid_username' ? 400 : 404,
        err.code || 'chat_not_found', err.message] };
    }
    const chat = await adapter.getChat(chatId);
    if (!chat) return { error: [404, 'chat_not_found', 'chat tidak ditemukan; resolve username dulu lewat POST /chats/resolve'] };
    const isAdmin = req.scopes.has('admin');
    const ctx = { chatId, text: text || '', isContact: chat.is_contact, hasInteracted: chat.has_interacted };
    const verdict = isAdmin ? runtime.evaluateAdminSend(ctx) : runtime.evaluateAgentSend(ctx);
    if (verdict.action === 'deny') {
      if (verdict.code === 'sensitive_topic')
        emit('policy.escalation', { reason: verdict.reason, chat_id: chatId, source: 'agent_send' });
      return { error: [403, verdict.code, verdict.reason] };
    }
    return { chat, chatId, isAdmin, verdict };
  }
  const denyReply = (res, error) => res.status(error[0]).json({ error: { code: error[1], message: error[2] } });
  const actionFail = adapterFail;

  app.post('/messages/media', auth('send'), validChatId, async (req, res) => {
    const { chat_id, idempotency_key } = req.body || {};
    let media;
    try {
      media = normalizeMediaPayload(req.body || {}, { dataDir: config.dataDir, maxBytes: config.mediaMaxBytes });
    } catch (e) {
      return fail(res, e.code === 'media_too_large' ? 413 : 400, e.code || 'invalid_media', e.message);
    }
    const ev = await evaluateSend(req, chat_id, media.caption);
    if (ev.error) return denyReply(res, ev.error);
    const targetId = ev.chatId;
    if (ev.verdict.action === 'draft') {
      // Buffer draft disimpan ke data/media/outgoing, draft hanya menyimpan path.
      const stored = { ...media };
      if (stored.buffer) {
        stored.file_path = saveMediaBuffer(config.dataDir, stored.buffer,
          stored.file_name || 'media.bin', 'outgoing');
        delete stored.buffer;
      }
      const { draft, deduplicated } = drafts.create({
        chat_id: targetId, text: media.caption, kind: 'media', media: stored,
        idempotency_key: idempotency_key || null,
      });
      if (!deduplicated) emit('draft.created', { draft });
      return res.status(202).json({
        draft_id: draft.id, status: draft.status, expires_at: draft.expires_at,
        ...(deduplicated ? { deduplicated: true } : {}),
      });
    }
    try {
      const msg = await sendMediaThroughQueue({
        chat_id: targetId, media, idempotency_key: idempotency_key || null,
        source: ev.isAdmin ? 'admin' : 'agent_auto', auto: !ev.isAdmin,
      });
      res.status(201).json({ message: msg });
    } catch (err) { return actionFail(res, err); }
  });

  app.post('/messages/schedule', auth('send'), validChatId, async (req, res) => {
    const { chat_id, text, send_at, idempotency_key } = req.body || {};
    if (!text || typeof text !== 'string') return fail(res, 400, 'invalid_text', 'text wajib string');
    const when = new Date(send_at);
    if (!send_at || Number.isNaN(when.getTime()) || when.getTime() <= Date.now())
      return fail(res, 400, 'invalid_send_at', 'send_at harus waktu masa depan (ISO)');
    const ev = await evaluateSend(req, chat_id, text);
    if (ev.error) return denyReply(res, ev.error);
    const targetId = ev.chatId;
    if (ev.verdict.action === 'draft') {
      const { draft, deduplicated } = drafts.create({
        chat_id: targetId, text, kind: 'schedule', send_at: when.toISOString(),
        idempotency_key: idempotency_key || null,
      });
      if (!deduplicated) emit('draft.created', { draft });
      return res.status(202).json({ draft_id: draft.id, status: draft.status,
        ...(deduplicated ? { deduplicated: true } : {}) });
    }
    try {
      const msg = await enqueueSend({
        chat_id: targetId, idempotency_key: idempotency_key || null,
        source: ev.isAdmin ? 'admin_schedule' : 'agent_schedule', auto: !ev.isAdmin,
      }, () => adapter.scheduleMessage(targetId, text, when));
      res.status(201).json({ message: msg });
    } catch (err) { return actionFail(res, err); }
  });
  app.get('/messages/scheduled', auth('read'), async (req, res) => {
    const chatId = req.query.chat_id;
    if (!CHAT_ID_RE.test(chatId || '')) return fail(res, 400, 'invalid_chat_id', 'chat_id wajib');
    try { res.json({ chat_id: chatId, scheduled: await adapter.listScheduled(chatId) }); }
    catch (err) { return actionFail(res, err); }
  });
  app.delete('/messages/scheduled/:id', auth('admin'), async (req, res) => {
    const chatId = req.query.chat_id || (req.body && req.body.chat_id);
    if (!CHAT_ID_RE.test(chatId || '')) return fail(res, 400, 'invalid_chat_id', 'chat_id wajib');
    try { res.json(await adapter.deleteScheduled(chatId, req.params.id)); }
    catch (err) { return actionFail(res, err); }
  });

  const validMsgChat = (req, res) => {
    const chatId = req.body && req.body.chat_id;
    if (!CHAT_ID_RE.test(chatId || '')) { fail(res, 400, 'invalid_chat_id', 'chat_id wajib'); return null; }
    if (!/^\d+$/.test(req.params.id)) { fail(res, 400, 'invalid_message_id', 'id pesan harus numerik'); return null; }
    return chatId;
  };
  app.post('/messages/:id/edit', auth('admin'), async (req, res) => {
    const chatId = validMsgChat(req, res); if (!chatId) return;
    if (!req.body.text || typeof req.body.text !== 'string')
      return fail(res, 400, 'invalid_text', 'text wajib string');
    try { res.json({ message: await adapter.editMessage(chatId, req.params.id, req.body.text) }); }
    catch (err) { return actionFail(res, err); }
  });
  app.post('/messages/:id/delete', auth('admin'), async (req, res) => {
    const chatId = validMsgChat(req, res); if (!chatId) return;
    try { res.json(await adapter.deleteMessage(chatId, req.params.id, req.body.revoke !== false)); }
    catch (err) { return actionFail(res, err); }
  });
  app.post('/messages/:id/forward', auth('send'), async (req, res) => {
    const { from_chat_id, to_chat_id, idempotency_key } = req.body || {};
    if ((!CHAT_ID_RE.test(from_chat_id || '') && !isUsernameRef(from_chat_id))
      || (!CHAT_ID_RE.test(to_chat_id || '') && !isUsernameRef(to_chat_id)))
      return fail(res, 400, 'invalid_chat_id', 'from_chat_id dan to_chat_id wajib valid');
    if (!/^\d+$/.test(req.params.id)) return fail(res, 400, 'invalid_message_id', 'id pesan harus numerik');
    const ev = await evaluateSend(req, to_chat_id, '');
    if (ev.error) return denyReply(res, ev.error);
    if (ev.verdict.action === 'draft')
      return fail(res, 403, 'mode_draft', 'forward tidak didukung mode draft; approve manual oleh admin');
    try {
      const fromId = await canonicalRef(from_chat_id);
      const msg = await enqueueSend({
        chat_id: ev.chatId, idempotency_key: idempotency_key || null,
        source: ev.isAdmin ? 'admin_forward' : 'agent_forward', auto: !ev.isAdmin,
      }, () => adapter.forwardMessage(fromId, ev.chatId, req.params.id));
      res.status(201).json({ message: msg });
    } catch (err) { return actionFail(res, err); }
  });
  app.post('/messages/:id/react', auth('send'), async (req, res) => {
    const chatId = validMsgChat(req, res); if (!chatId) return;
    if (queue.state !== 'running')
      return fail(res, 503, 'queue_paused', 'gateway di-pause (kill switch)');
    const emoji = req.body.emoji != null ? String(req.body.emoji) : null;
    if (emoji && emoji.length > 8) return fail(res, 400, 'invalid_emoji', 'emoji terlalu panjang');
    try { res.json(await adapter.reactMessage(chatId, req.params.id, emoji)); }
    catch (err) { return actionFail(res, err); }
  });

  for (const [action, method] of [
    ['pin', 'pinChat'], ['unpin', 'unpinChat'],
    ['archive', 'archiveChat'], ['unarchive', 'unarchiveChat'],
    ['mute', 'muteChat'], ['unmute', 'unmuteChat'],
  ]) {
    app.post(`/chats/:id/${action}`, auth('admin'), validChatId, async (req, res) => {
      try {
        const messageId = req.body && req.body.message_id != null ? req.body.message_id : null;
        res.json(await adapter[method](req.params.id, messageId));
      } catch (err) { return actionFail(res, err); }
    });
  }
  app.get('/chats/:id/search', auth('read'), validChatId, async (req, res) => {
    const q = String(req.query.q || '');
    if (!q) return fail(res, 400, 'invalid_query', 'q wajib');
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 100);
    try {
      const chatId = await canonicalRef(req.params.id);
      res.json({ chat_id: chatId, messages: await adapter.searchMessages(chatId, q, limit) });
    }
    catch (err) { return actionFail(res, err); }
  });

  app.get('/metrics', auth('read'), async (req, res) => {
    const s = await adapter.status();
    res.json({
      uptime_seconds: Math.floor((Date.now() - startedAt) / 1000),
      state: s.state, adapter: s.adapter, mode: runtime.mode, queue: queue.state,
      sends: { ...queue.stats },
      webhook: { ...dispatcher.stats, configured: dispatcher.getStatus().configured },
      drafts_pending: drafts.list('pending').length,
      rss_bytes: process.memoryUsage().rss,
      version: VERSION,
    });
  });

  // Dashboard HTML sederhana. Browser sulit mengirim header, jadi terima
  // ?key= HANYA di sini dan hanya scope admin. Gateway bind localhost;
  // jangan ekspos dashboard ke publik (key bisa bocor lewat log/history).
  app.get('/dashboard', async (req, res) => {
    const key = req.get('X-API-Key') || req.query.key;
    const scopes = key ? config.apiKeyHashes.get(sha256(key)) : null;
    if (!scopes || !scopes.has('admin'))
      return res.status(401).type('text').send('unauthorized: butuh API key admin (?key= hanya untuk localhost)');
    const s = await adapter.status();
    const wh = dispatcher.getStatus();
    const esc = (v) => String(v == null ? '-' : v).replace(/[&<>"']/g,
      c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const rows = [
      ['Versi', VERSION], ['State sesi', s.state], ['Adapter', s.adapter],
      ['Mode policy', runtime.mode], ['Queue', queue.state],
      ['Webhook', wh.configured ? `${wh.last_status} (event terakhir: ${wh.last_event || '-'})` : 'nonaktif'],
      ['Draft pending', drafts.list('pending').length],
      ['Kirim sukses/gagal', `${queue.stats.sent}/${queue.stats.failed}`],
      ['Webhook sukses/gagal', `${dispatcher.stats.delivered}/${dispatcher.stats.failed}`],
      ['Uptime (detik)', Math.floor((Date.now() - startedAt) / 1000)],
      ['RSS (MB)', Math.round(process.memoryUsage().rss / 1048576)],
    ].map(([k, v]) => `<tr><th>${esc(k)}</th><td>${esc(v)}</td></tr>`).join('');
    res.type('html').send(`<!doctype html><html lang="id"><head><meta charset="utf-8">
<title>tg-gateway-agent-ai</title></head><body>
<h1>tg-gateway-agent-ai ${esc(VERSION)}</h1>
<p>Dashboard lokal saja. Jangan ekspos ke publik.</p>
<table>${rows}</table></body></html>`);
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
      const msg = await approveDraft(draft);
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
    const { chat_id, sender_id, text, is_owner, outgoing, missed, media, event_type, event_data } = req.body || {};
    if (event_type) {
      const allowed = ['message.edited', 'message.deleted', 'message.reaction', 'chat.read'];
      if (!allowed.includes(event_type)) return fail(res, 400, 'invalid_event_type', `event_type harus ${allowed.join('|')}`);
      const payload = await handleEvent(event_type, event_data || {});
      return res.status(202).json({ event: event_type, data: payload });
    }
    if ((!text || typeof text !== 'string') && !media)
      return fail(res, 400, 'invalid_text', 'text wajib string (atau media)');
    const owner = ownerId();
    const chatId = chat_id || (is_owner ? `user:${owner}` : 'user:111');
    if (!CHAT_ID_RE.test(chatId)) return fail(res, 400, 'invalid_chat_id', 'format chat_id salah');
    const senderId = is_owner ? owner : (sender_id != null ? String(sender_id) : chatId.split(':')[1]);
    const msg = await adapter.simulateMessage({
      chat_id: chatId, sender_id: senderId, text: text || '',
      outgoing: Boolean(outgoing || is_owner), missed: Boolean(missed),
      media: media || null,
    });
    res.status(202).json({ message: msg });
  });

  // Tidak ada endpoint broadcast di v1 (sengaja, anti-spam) -> 404 di bawah.
  app.use((req, res) => fail(res, 404, 'not_found', 'endpoint tidak ada'));
  app.use((err, req, res, next) => {
    if (err.type && err.type.startsWith('entity.')) return fail(res, 400, 'bad_request', err.message);
    return fail(res, 500, 'internal_error', 'kesalahan internal');
  });
  app.locals = { adapter, policy, runtime, queue, dispatcher, drafts, handleIncoming, handleEvent };
  return app;
}
module.exports = { createApp, buildAdapter, CHAT_ID_RE, VERSION };
