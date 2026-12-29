'use strict';
const { trustMarker } = require('../utils/trust');

// Adapter MTProto asli (teleproto). teleproto hanya di-import dinamis saat
// benar-benar connect/login, supaya jalur mock/test tetap ringan.
// clientFactory bisa di-inject untuk test dummy tanpa jaringan.
const DEVICE_MODEL = 'tg-gateway-agent-ai';

function peerIdOf(entity, dialog) {
  const id = entity && entity.id != null ? String(entity.id) : (dialog && dialog.id != null ? String(dialog.id) : null);
  if (!id) return null;
  if (dialog && dialog.isChannel) return `channel:${id.replace('-', '')}`;
  if (dialog && dialog.isGroup) return `chat:${id.replace('-', '')}`;
  if (entity && entity.className === 'Channel') return `channel:${id}`;
  if (entity && entity.className === 'Chat') return `chat:${id}`;
  return `user:${id}`;
}
function titleOf(entity, dialog) {
  if (dialog && (dialog.title || dialog.name)) return dialog.title || dialog.name;
  if (!entity) return '';
  return entity.title || [entity.firstName, entity.lastName].filter(Boolean).join(' ') || entity.username || '';
}
function normalizeMessage(m, chatId, ownerId) {
  const senderId = m.senderId != null ? String(m.senderId) : null;
  const text = m.message != null ? String(m.message) : (m.text != null ? String(m.text) : '');
  return {
    id: m.id, chat_id: chatId, sender_id: senderId, text,
    outgoing: Boolean(m.out), date: m.date || null,
    reply_to: (m.replyTo && m.replyTo.replyToMsgId) || null,
    ...(m.missed ? { missed: true } : {}),
    trust: trustMarker({ senderId, ownerId, chatId, text, outgoing: m.out }),
  };
}
function meOf(user) {
  if (!user) return null;
  // Tanpa nomor telepon: status API tidak pernah mengekspos phone.
  return {
    id: user.id != null ? String(user.id) : null,
    username: user.username || null,
    name: [user.firstName, user.lastName].filter(Boolean).join(' ') || null,
  };
}

class TeleprotoAdapter {
  constructor({ config, sessionStore, clientFactory, onMessage } = {}) {
    this.config = config; // { telegram:{apiId,apiHash,configured}, loginQrTimeoutMs }
    this.sessionStore = sessionStore || null;
    this.clientFactory = clientFactory || null;
    this.onMessage = onMessage || null;
    this.client = null;
    this.me = null;
    this.entityCache = new Map();
    this.chatMeta = new Map();
    this.qr = null;
    this.loginError = null;
    this._loginController = null;
    this._loginPromise = null;
    this._updatesAttached = false;
    this.state = this.config && this.config.telegram && this.config.telegram.configured
      ? 'needs_login' : 'needs_config';
  }

  async _makeClient(sessionString) {
    const { apiId, apiHash } = this.config.telegram;
    const params = {
      connectionRetries: 5,
      deviceModel: DEVICE_MODEL,
      systemVersion: `Node ${process.version}`,
      appVersion: '0.3.0',
      langCode: 'id',
    };
    if (this.clientFactory) return this.clientFactory({ sessionString: sessionString || '', apiId, apiHash, params });
    const { TelegramClient } = await import('teleproto');
    const { StringSession } = await import('teleproto/sessions');
    return new TelegramClient(new StringSession(sessionString || ''), apiId, apiHash, params);
  }

  _attachUpdates() {
    if (!this.client || !this.onMessage || this._updatesAttached) return;
    this._updatesAttached = true;
    const attach = (NewMessage) => {
      this.client.addEventHandler((event) => {
        try {
          const chatId = event.chatId != null ? this._chatIdFromRaw(event.chatId, event.isChannel, event.isGroup) : null;
          this.onMessage(normalizeMessage({ ...event.message, missed: event.missed || event.message.missed }, chatId, this.me && this.me.id));
        } catch { /* handler tidak boleh menjatuhkan client */ }
      }, new NewMessage({}));
    };
    if (this.clientFactory) {
      if (this.client.NewMessage) attach(this.client.NewMessage);
    } else {
      import('teleproto/events').then(({ NewMessage }) => attach(NewMessage)).catch(() => {});
    }
  }
  _chatIdFromRaw(raw, isChannel, isGroup) {
    const s = String(raw).replace('-', '');
    if (isChannel) return `channel:${s.replace(/^100/, '')}`;
    if (isGroup) return `chat:${s}`;
    return `user:${s}`;
  }

  async status() {
    return {
      state: this.state, adapter: 'teleproto', dummy: false,
      me: this.state === 'connected' ? this.me : null,
      ...(this.state === 'needs_config'
        ? { detail: 'TG_API_ID, TG_API_HASH, dan TG_SESSION_KEY belum lengkap' } : {}),
      ...(this.loginError ? { login_error: this.loginError } : {}),
    };
  }
  loginStatus() {
    return {
      state: this.state,
      qr_expires_at: this.qr ? this.qr.expiresAt : null,
      ...(this.state === 'needs_2fa'
        ? { detail: 'akun butuh password 2FA; jalankan scripts/login-qr.js secara lokal (password tidak lewat API/chat)' } : {}),
      ...(this.loginError ? { login_error: this.loginError } : {}),
    };
  }

  // Startup: session tersimpan -> connect + checkAuthorization.
  // Tidak valid -> needs_login dan berhenti. TIDAK auto re-login,
  // TIDAK mengirim kode login sendiri.
  async startup() {
    if (this.state === 'needs_config') return this.status();
    if (!this.sessionStore || !this.sessionStore.exists()) { this.state = 'needs_login'; return this.status(); }
    let sessionString;
    try { sessionString = this.sessionStore.load(); }
    catch (e) { this.state = 'error'; this.loginError = e.code || 'session_error'; return this.status(); }
    try {
      await this.connectWithSession(sessionString);
    } catch (e) {
      this.state = e.code === 'session_invalid' ? 'needs_login' : 'error';
      this.loginError = e.code || 'connect_failed';
    }
    return this.status();
  }

  async connectWithSession(sessionString) {
    this.client = await this._makeClient(sessionString);
    await this.client.connect();
    const ok = await this.client.checkAuthorization();
    if (!ok) {
      await this._safeDisconnect();
      const e = new Error('session tersimpan tidak valid lagi; login QR ulang');
      e.code = 'session_invalid';
      throw e;
    }
    this.me = meOf(await this.client.getMe());
    this.state = 'connected';
    this.loginError = null;
    this._attachUpdates();
    return this.status();
  }

  // Mulai login QR. Mengembalikan QR pertama; proses jalan di background
  // sampai sukses/timeout/cancel/needs_2fa. passwordProvider hanya untuk
  // CLI lokal, tidak pernah dari API.
  async loginQr({ timeoutMs, passwordProvider } = {}) {
    if (this.state === 'needs_config') {
      const e = new Error('TG_API_ID, TG_API_HASH, dan TG_SESSION_KEY belum lengkap');
      e.code = 'needs_config'; throw e;
    }
    if (this.state === 'connected') return { state: 'connected', qr_url: null, expires_at: null };
    if (this._loginPromise) {
      return { state: this.state, qr_url: this.qr && this.qr.url, expires_at: this.qr && this.qr.expiresAt };
    }
    const { apiId, apiHash } = this.config.telegram;
    const limit = timeoutMs || this.config.loginQrTimeoutMs || 120000;
    this.client = await this._makeClient('');
    await this.client.connect();
    this.state = 'qr_pending';
    this.loginError = null;
    this.qr = null;
    const controller = new AbortController();
    this._loginController = controller;
    let firstQr;
    const firstQrPromise = new Promise((resolve) => { firstQr = resolve; });
    const timer = setTimeout(() => controller.abort(), limit);
    if (timer.unref) timer.unref();
    this._loginPromise = (async () => {
      try {
        const user = await this.client.signInUserWithQrCode(
          { apiId, apiHash },
          {
            qrCode: async (code) => {
              const token = Buffer.isBuffer(code.token)
                ? code.token.toString('base64url') : String(code.token);
              this.qr = { url: `tg://login?token=${token}`, expiresAt: code.expires ? code.expires * 1000 : Date.now() + limit };
              firstQr(this.qr);
            },
            password: async (hint) => {
              if (passwordProvider) return passwordProvider(hint);
              this.state = 'needs_2fa';
              const e = new Error('password 2FA dibutuhkan; gunakan CLI lokal scripts/login-qr.js');
              e.code = 'needs_2fa';
              throw e;
            },
            onError: async () => true,
            abortSignal: controller.signal,
          },
        );
        this.me = meOf(user);
        if (this.sessionStore && this.client.session && typeof this.client.session.save === 'function') {
          this.sessionStore.save(this.client.session.save());
        }
        this.state = 'connected';
        this.qr = null;
        this._attachUpdates();
      } catch (e) {
        if (this.state === 'needs_2fa' || e.code === 'needs_2fa') {
          this.state = 'needs_2fa';
        } else if (e.name === 'AbortError' || controller.signal.aborted) {
          this.state = 'needs_login';
          this.loginError = 'login_qr_timeout_or_cancelled';
        } else {
          this.state = 'error';
          this.loginError = e.code || e.errorMessage || 'login_failed';
        }
        this.qr = null;
        await this._safeDisconnect();
      } finally {
        clearTimeout(timer);
        this._loginPromise = null;
        this._loginController = null;
        firstQr(null);
      }
    })();
    const qr = await Promise.race([firstQrPromise, this._loginPromise.then(() => null)]);
    return {
      state: this.state,
      qr_url: qr ? qr.url : null,
      expires_at: qr ? qr.expiresAt : null,
    };
  }

  async cancelLogin() {
    if (this._loginController) this._loginController.abort();
    if (this._loginPromise) await this._loginPromise.catch(() => {});
    if (this.state === 'qr_pending') this.state = 'needs_login';
    this.qr = null;
    return this.loginStatus();
  }

  async logout() {
    await this.cancelLogin().catch(() => {});
    if (this.client) {
      try { if (typeof this.client.logOut === 'function') await this.client.logOut(); } catch { /* tetap hapus lokal */ }
      await this._safeDisconnect();
    }
    if (this.sessionStore) this.sessionStore.remove();
    this.me = null;
    this.entityCache.clear();
    this.chatMeta.clear();
    this.state = this.config.telegram.configured ? 'needs_login' : 'needs_config';
    return this.status();
  }
  async _safeDisconnect() {
    try { if (this.client) await this.client.disconnect(); } catch { /* abaikan */ }
    this.client = null;
    this._updatesAttached = false;
  }
  async disconnect() { await this._safeDisconnect(); if (this.state === 'connected') this.state = 'needs_login'; }

  _requireConnected() {
    if (this.state !== 'connected' || !this.client) {
      const e = new Error(`sesi belum terhubung (state=${this.state})`);
      e.code = 'not_connected'; throw e;
    }
  }
  async _entity(chatId) {
    this._requireConnected();
    if (this.entityCache.has(chatId)) return this.entityCache.get(chatId);
    await this.listChats(100);
    if (this.entityCache.has(chatId)) return this.entityCache.get(chatId);
    const e = new Error(`chat ${chatId} tidak dikenal; buka daftar chat dulu`);
    e.code = 'chat_not_found'; throw e;
  }

  async listChats(limit = 50) {
    this._requireConnected();
    const dialogs = await this.client.getDialogs({ limit: Math.min(limit, 100) });
    const out = [];
    for (const d of dialogs) {
      const entity = d.entity || null;
      const id = peerIdOf(entity, d);
      if (!id) continue;
      this.entityCache.set(id, d.inputEntity || entity);
      const meta = {
        id, type: id.split(':')[0], title: titleOf(entity, d),
        is_contact: Boolean(entity && entity.contact),
        has_interacted: true,
        unread: d.unreadCount || 0,
      };
      this.chatMeta.set(id, meta);
      out.push(meta);
    }
    return out;
  }
  async getChat(chatId) {
    if (this.chatMeta.has(chatId)) return this.chatMeta.get(chatId);
    if (this.state !== 'connected') return null;
    await this.listChats(100);
    return this.chatMeta.get(chatId) || null;
  }
  async history(chatId, limit = 50) {
    const entity = await this._entity(chatId);
    const msgs = await this.client.getMessages(entity, { limit: Math.min(limit, 100) });
    return [...msgs].reverse().map(m => normalizeMessage(m, chatId, this.me && this.me.id));
  }
  async listContacts(search = '') {
    this._requireConnected();
    const users = await this.client.getContacts();
    const q = String(search).toLowerCase();
    return users
      .map(u => ({
        id: `user:${u.id}`,
        name: [u.firstName, u.lastName].filter(Boolean).join(' '),
        username: u.username || null,
      }))
      .filter(c => !q || c.name.toLowerCase().includes(q) || (c.username || '').includes(q));
  }
  async sendMessage(chatId, text, replyTo) {
    const entity = await this._entity(chatId);
    const m = await this.client.sendMessage(entity, {
      message: text,
      ...(replyTo ? { replyTo: Number(replyTo) } : {}),
    });
    return normalizeMessage(m, chatId, this.me && this.me.id);
  }
  async markRead(chatId) {
    const entity = await this._entity(chatId);
    await this.client.markAsRead(entity);
    return { ok: true };
  }
  async typing(chatId) {
    const entity = await this._entity(chatId);
    if (this.clientFactory) {
      if (typeof this.client.sendTyping === 'function') await this.client.sendTyping(entity);
      return { ok: true };
    }
    const { Api } = await import('teleproto');
    await this.client.invoke(new Api.messages.SetTyping({
      peer: entity,
      action: new Api.SendMessageTypingAction(),
    }));
    return { ok: true };
  }
}
module.exports = { TeleprotoAdapter, peerIdOf, normalizeMessage, meOf, DEVICE_MODEL };
