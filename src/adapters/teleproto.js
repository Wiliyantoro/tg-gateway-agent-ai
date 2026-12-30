'use strict';
const { trustMarker } = require('../utils/trust');
const { normalizeUsername, isUsernameRef, invalidUsernameError, chatNotFoundError } = require('../utils/username');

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
// Metadata media dari Api.MessageMedia* (teleproto .d.ts):
// MessageMediaPhoto{photo}, MessageMediaDocument{voice,video,document{mimeType,size,attributes}}.
function mediaMetaOf(m) {
  const media = m && m.media;
  if (!media || !media.className) return null;
  const caption = m.message != null ? String(m.message) : '';
  if (media.className === 'MessageMediaPhoto') {
    const sizes = (media.photo && media.photo.sizes) || [];
    const size = sizes.reduce((mx, sz) => Math.max(mx, Number(sz.size) || 0), 0) || null;
    return { kind: 'photo', mime: 'image/jpeg', size, file_name: null, caption };
  }
  if (media.className === 'MessageMediaDocument') {
    const doc = media.document || {};
    const attrs = doc.attributes || [];
    const byClass = (name) => attrs.find(a => a.className === name);
    const fileName = (byClass('DocumentAttributeFilename') || {}).fileName || null;
    let kind = 'document';
    if (media.voice || (byClass('DocumentAttributeAudio') || {}).voice) kind = 'voice';
    else if (byClass('DocumentAttributeSticker')) kind = 'sticker';
    else if (media.video || byClass('DocumentAttributeVideo')) kind = 'video';
    return {
      kind, mime: doc.mimeType || null,
      size: doc.size != null ? Number(doc.size) : null,
      file_name: fileName, caption,
    };
  }
  if (media.className === 'MessageMediaGeo' && media.geo)
    return { kind: 'location', mime: null, size: null, file_name: null, caption,
      latitude: media.geo.lat, longitude: media.geo.long };
  if (media.className === 'MessageMediaPoll' && media.poll)
    return { kind: 'poll', mime: null, size: null, file_name: null, caption,
      poll: { question: media.poll.question && media.poll.question.text || '' } };
  return { kind: 'document', mime: null, size: null, file_name: null, caption };
}
function peerToChatId(peer) {
  if (!peer) return null;
  if (peer.className === 'PeerUser') return `user:${peer.userId}`;
  if (peer.className === 'PeerChat') return `chat:${peer.chatId}`;
  if (peer.className === 'PeerChannel') return `channel:${peer.channelId}`;
  return null;
}
// Rich message (layer 228, mis. jawaban final bot Hermes): teks ada di
// richMessage (pohon PageBlock), field message kosong. teleproto 1.237.1
// menyediakan getter richText/richMarkdown (undefined bila bukan rich) dan
// fetchRichMessage() bila richMessage.part (konten terpotong).
function richField(m, name) {
  try { const v = m && m[name]; return v != null ? String(v) : null; } catch { return null; }
}
function normalizeMessage(m, chatId, ownerId, extra) {
  const senderId = m.senderId != null ? String(m.senderId) : null;
  const richText = richField(m, 'richText');
  const richMarkdown = richField(m, 'richMarkdown');
  const isRich = Boolean(m.richMessage) || richText != null;
  const text = m.message ? String(m.message)
    : (richText || (m.text != null ? String(m.text) : ''));
  return {
    id: m.id, chat_id: chatId, sender_id: senderId, text,
    outgoing: Boolean(m.out), date: m.date || null,
    reply_to: (m.replyTo && m.replyTo.replyToMsgId) || null,
    ...(isRich ? { rich: true, ...(richMarkdown ? { rich_markdown: richMarkdown } : {}) } : {}),
    ...(mediaMetaOf(m) ? { media: mediaMetaOf(m) } : {}),
    ...((m.missed || (extra && extra.missed)) ? { missed: true } : {}),
    trust: trustMarker({ senderId, ownerId, chatId, text, outgoing: m.out }),
  };
}
// Varian async: bila rich message terpotong (richMessage.part), ambil konten
// penuh dulu via fetchRichMessage() (update in place). Gagal fetch tidak
// menggagalkan normalisasi: teks parsial richText tetap dipakai.
async function normalizeMessageFull(m, chatId, ownerId, extra) {
  if (m && m.richMessage && m.richMessage.part && typeof m.fetchRichMessage === 'function') {
    try { await m.fetchRichMessage(); } catch { /* pakai konten parsial */ }
  }
  return normalizeMessage(m, chatId, ownerId, extra);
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
  constructor({ config, sessionStore, clientFactory, onMessage, onEvent } = {}) {
    this.config = config; // { telegram:{apiId,apiHash,configured}, loginQrTimeoutMs }
    this.sessionStore = sessionStore || null;
    this.clientFactory = clientFactory || null;
    this.onMessage = onMessage || null;
    this.onEvent = onEvent || null;
    this.rawMessages = new Map(); // chatId:messageId -> Api.Message (untuk downloadMedia)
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
      appVersion: '0.6.0',
      langCode: 'id',
    };
    if (this.clientFactory) return this.clientFactory({ sessionString: sessionString || '', apiId, apiHash, params });
    const { TelegramClient } = await import('teleproto');
    const { StringSession } = await import('teleproto/sessions');
    return new TelegramClient(new StringSession(sessionString || ''), apiId, apiHash, params);
  }

  _rememberRaw(chatId, message) {
    if (chatId && message && message.id != null) {
      this.rawMessages.set(`${chatId}:${message.id}`, message);
      if (this.rawMessages.size > 1000)
        this.rawMessages.delete(this.rawMessages.keys().next().value);
    }
  }
  _attachUpdates() {
    if (!this.client || this._updatesAttached) return;
    if (!this.onMessage && !this.onEvent) return;
    this._updatesAttached = true;
    const emitEvent = (type, data) => {
      if (this.onEvent) { try { this.onEvent(type, data); } catch { /* abaikan */ } }
    };
    const attachAll = (events, Api) => {
      const { NewMessage, EditedMessage, DeletedMessage, MessageRead, Raw } = events;
      if (NewMessage && this.onMessage) {
        this.client.addEventHandler(async (event) => {
          try {
            const chatId = event.chatId != null ? this._chatIdFromRaw(event.chatId, event.isChannel, event.isGroup) : null;
            this._rememberRaw(chatId, event.message);
            // Jangan spread event.message: getter richText/richMarkdown hilang.
            this.onMessage(await normalizeMessageFull(event.message, chatId, this.me && this.me.id,
              { missed: event.missed || event.message.missed }));
          } catch { /* handler tidak boleh menjatuhkan client */ }
        }, new NewMessage({}));
      }
      if (EditedMessage) {
        this.client.addEventHandler(async (event) => {
          try {
            const chatId = event.chatId != null ? this._chatIdFromRaw(event.chatId, event.isChannel, event.isGroup) : null;
            this._rememberRaw(chatId, event.message);
            emitEvent('message.edited', {
              message: await normalizeMessageFull(event.message, chatId, this.me && this.me.id),
            });
          } catch { /* abaikan */ }
        }, new EditedMessage({}));
      }
      if (DeletedMessage) {
        this.client.addEventHandler((event) => {
          try {
            // Chat asal hanya diketahui untuk channel/supergroup (batasan Telegram).
            emitEvent('message.deleted', {
              chat_id: peerToChatId(event.peer),
              message_ids: event.deletedIds || [],
            });
          } catch { /* abaikan */ }
        }, new DeletedMessage({}));
      }
      if (MessageRead) {
        // Tanpa filter inbox: terima tanda dibaca dua arah.
        this.client.addEventHandler((event) => {
          try {
            const upd = event.originalUpdate || {};
            const chatId = peerToChatId(upd.peer) ||
              (upd.channelId != null ? `channel:${upd.channelId}` : null);
            emitEvent('chat.read', {
              chat_id: chatId, max_id: event.maxId,
              outbox: Boolean(event.outbox), inbox: Boolean(event.inbox),
              contents: Boolean(event.contents), message_ids: event.messageIds || [],
            });
          } catch { /* abaikan */ }
        }, new MessageRead({}));
      }
      if (Raw && Api && Api.UpdateMessageReactions) {
        this.client.addEventHandler((update) => {
          try {
            const results = (update.reactions && update.reactions.results) || [];
            emitEvent('message.reaction', {
              chat_id: peerToChatId(update.peer),
              message_id: update.msgId,
              reactions: results.map(r => ({
                emoji: r.reaction && r.reaction.emoticon || null,
                count: r.count,
                chosen: r.chosenOrder != null,
              })),
            });
          } catch { /* abaikan */ }
        }, new Raw({ types: [Api.UpdateMessageReactions] }));
      }
    };
    if (this.clientFactory) {
      // Fake client untuk test: kelas event + Api disediakan fake bila ada.
      const c = this.client;
      attachAll({
        NewMessage: c.NewMessage, EditedMessage: c.EditedMessage,
        DeletedMessage: c.DeletedMessage, MessageRead: c.MessageRead, Raw: c.Raw,
      }, c.Api || null);
    } else {
      Promise.all([import('teleproto/events'), import('teleproto')])
        .then(([events, { Api }]) => attachAll(events, Api))
        .catch(() => {});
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
  // Resolve @username -> entity + metadata chat, di-cache supaya
  // history/search/send bisa memakai chat_id hasil resolve. Ini jalur
  // membuka DM lama di luar dialog teratas tanpa kirim pesan dulu.
  async resolveUsername(username) {
    const name = normalizeUsername(username);
    if (!name) throw invalidUsernameError(username);
    this._requireConnected();
    let entity;
    try {
      entity = await this.client.getEntity(`@${name}`);
    } catch (err) {
      const msg = String((err && (err.errorMessage || err.message)) || '');
      if (/USERNAME_NOT_OCCUPIED|USERNAME_INVALID|No user has|Could not find the input entity/i.test(msg))
        throw chatNotFoundError(`@${name}`);
      throw err;
    }
    const id = peerIdOf(entity, null);
    if (!id) throw chatNotFoundError(`@${name}`);
    this.entityCache.set(id, entity);
    const prev = this.chatMeta.get(id);
    let hasInteracted = prev ? prev.has_interacted : false;
    if (!hasInteracted && typeof this.client.getMessages === 'function') {
      // DM lama yang pernah berinteraksi bukan cold DM; cek 1 pesan saja.
      try {
        const msgs = await this.client.getMessages(entity, { limit: 1 });
        hasInteracted = Boolean(msgs && msgs.length);
      } catch { /* abaikan: anggap belum berinteraksi */ }
    }
    const meta = {
      id, chat_id: id, type: id.split(':')[0], title: titleOf(entity, null),
      username: entity.username || name,
      is_contact: Boolean(entity.contact),
      has_interacted: hasInteracted,
      unread: prev ? prev.unread : 0,
    };
    this.chatMeta.set(id, meta);
    return meta;
  }
  async _entity(chatId) {
    this._requireConnected();
    if (isUsernameRef(chatId)) {
      const meta = await this.resolveUsername(chatId);
      return this.entityCache.get(meta.id);
    }
    if (this.entityCache.has(chatId)) return this.entityCache.get(chatId);
    await this.listChats(100);
    if (this.entityCache.has(chatId)) return this.entityCache.get(chatId);
    // ID numerik dikenal tapi di luar dialog teratas: session teleproto
    // mungkin masih menyimpan access hash-nya.
    const numeric = String(chatId).split(':')[1];
    if (numeric && typeof this.client.getEntity === 'function') {
      try {
        const entity = await this.client.getEntity(Number(numeric));
        if (entity) { this.entityCache.set(chatId, entity); return entity; }
      } catch { /* jatuh ke chat_not_found di bawah */ }
    }
    throw chatNotFoundError(chatId);
  }
  // chat_id kanonis untuk referensi @username maupun user:<id>.
  async canonicalChatId(ref) {
    if (isUsernameRef(ref)) return (await this.resolveUsername(ref)).id;
    return ref;
  }

  async listChats(limit = 50, { includeArchived = false } = {}) {
    this._requireConnected();
    // teleproto: archived:false = folder 0 saja, tanpa opsi = semua.
    const dialogs = await this.client.getDialogs({
      limit: Math.min(Math.max(limit, 1), 500),
      ...(includeArchived ? {} : { archived: false }),
    });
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
    if (isUsernameRef(chatId)) {
      try { return await this.resolveUsername(chatId); }
      catch (e) { if (e.code === 'chat_not_found') return null; throw e; }
    }
    if (this.chatMeta.has(chatId)) return this.chatMeta.get(chatId);
    if (this.state !== 'connected') return null;
    await this.listChats(100);
    return this.chatMeta.get(chatId) || null;
  }
  async history(chatId, limit = 50) {
    chatId = await this.canonicalChatId(chatId);
    const entity = await this._entity(chatId);
    const msgs = await this.client.getMessages(entity, { limit: Math.min(limit, 100) });
    return Promise.all([...msgs].reverse().map(m => normalizeMessageFull(m, chatId, this.me && this.me.id)));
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
    chatId = await this.canonicalChatId(chatId);
    const entity = await this._entity(chatId);
    const m = await this.client.sendMessage(entity, {
      message: text,
      ...(replyTo ? { replyTo: Number(replyTo) } : {}),
    });
    return normalizeMessageFull(m, chatId, this.me && this.me.id);
  }

  async downloadMedia(msg) {
    this._requireConnected();
    const raw = this.rawMessages.get(`${msg.chat_id}:${msg.id}`);
    if (!raw) { const e = new Error('pesan asli tidak tersimpan untuk unduh media'); e.code = 'media_not_found'; throw e; }
    const out = await this.client.downloadMedia(raw, {});
    return Buffer.isBuffer(out) ? out : Buffer.from(out || '');
  }
  async sendMedia(chatId, media) {
    const entity = await this._entity(chatId);
    let m;
    if (media.kind === 'location') {
      const { Api } = this.clientFactory && this.client.Api ? { Api: this.client.Api } : await import('teleproto');
      m = await this.client.sendFile(entity, {
        file: new Api.InputMediaGeoPoint({
          geoPoint: new Api.InputGeoPoint({ lat: media.latitude, long: media.longitude }),
        }),
        caption: media.caption || undefined,
      });
    } else if (media.kind === 'poll') {
      m = await this.client.sendPoll(entity, {
        question: media.poll.question, answers: media.poll.options,
      });
    } else {
      const file = media.buffer
        ? Object.assign(Buffer.from(media.buffer), { name: media.file_name || 'media.bin' })
        : media.file_path;
      m = await this.client.sendFile(entity, {
        file,
        caption: media.caption || undefined,
        forceDocument: media.kind === 'document',
        voiceNote: media.kind === 'voice',
      });
    }
    this._rememberRaw(chatId, m);
    return normalizeMessageFull(m, chatId, this.me && this.me.id);
  }
  async editMessage(chatId, messageId, text) {
    const entity = await this._entity(chatId);
    const m = await this.client.editMessage(entity, { message: Number(messageId), text });
    return normalizeMessageFull(m, chatId, this.me && this.me.id);
  }
  async deleteMessage(chatId, messageId, revoke = true) {
    const entity = await this._entity(chatId);
    await this.client.deleteMessages(entity, [Number(messageId)], { revoke: Boolean(revoke) });
    return { ok: true, chat_id: chatId, message_id: Number(messageId), revoke: Boolean(revoke) };
  }
  async forwardMessage(fromChatId, toChatId, messageId) {
    const entity = await this._entity(toChatId);
    const fromPeer = await this._entity(fromChatId);
    const msgs = await this.client.forwardMessages(entity, {
      messages: [Number(messageId)], fromPeer,
    });
    const m = Array.isArray(msgs) ? msgs[0] : msgs;
    return normalizeMessageFull(m, toChatId, this.me && this.me.id);
  }
  async reactMessage(chatId, messageId, emoji) {
    const entity = await this._entity(chatId);
    const { Api } = this.clientFactory && this.client.Api ? { Api: this.client.Api } : await import('teleproto');
    await this.client.sendReaction(entity, Number(messageId),
      emoji ? [new Api.ReactionEmoji({ emoticon: emoji })] : []);
    return { ok: true, chat_id: chatId, message_id: Number(messageId), emoji: emoji || null };
  }
  async pinChat(chatId, messageId = null) {
    const entity = await this._entity(chatId);
    if (messageId != null) await this.client.pinMessage(entity, Number(messageId));
    else {
      const { Api } = this.clientFactory && this.client.Api ? { Api: this.client.Api } : await import('teleproto');
      await this.client.invoke(new Api.messages.ToggleDialogPin({ pinned: true, peer: entity }));
    }
    return { ok: true, chat_id: chatId, pinned: true, ...(messageId != null ? { message_id: Number(messageId) } : {}) };
  }
  async unpinChat(chatId, messageId = null) {
    const entity = await this._entity(chatId);
    if (messageId != null) await this.client.unpinMessage(entity, Number(messageId));
    else {
      const { Api } = this.clientFactory && this.client.Api ? { Api: this.client.Api } : await import('teleproto');
      await this.client.invoke(new Api.messages.ToggleDialogPin({ pinned: false, peer: entity }));
    }
    return { ok: true, chat_id: chatId, pinned: false, ...(messageId != null ? { message_id: Number(messageId) } : {}) };
  }
  async archiveChat(chatId) {
    const entity = await this._entity(chatId);
    await this.client.editPeerFolders(entity, 1);
    return { ok: true, chat_id: chatId, archived: true };
  }
  async unarchiveChat(chatId) {
    const entity = await this._entity(chatId);
    await this.client.editPeerFolders(entity, 0);
    return { ok: true, chat_id: chatId, archived: false };
  }
  async _mute(chatId, muteUntil) {
    const entity = await this._entity(chatId);
    const { Api } = this.clientFactory && this.client.Api ? { Api: this.client.Api } : await import('teleproto');
    await this.client.invoke(new Api.account.UpdateNotifySettings({
      peer: new Api.InputNotifyPeer({ peer: entity }),
      settings: new Api.InputPeerNotifySettings({ muteUntil }),
    }));
    return { ok: true, chat_id: chatId, muted: muteUntil > 0 };
  }
  async muteChat(chatId) { return this._mute(chatId, Math.floor(Date.now() / 1000) + 365 * 24 * 3600); }
  async unmuteChat(chatId) { return this._mute(chatId, 0); }
  async searchMessages(chatId, query, limit = 50) {
    chatId = await this.canonicalChatId(chatId);
    const entity = await this._entity(chatId);
    const msgs = await this.client.getMessages(entity, {
      limit: Math.min(limit, 100), search: String(query || ''),
    });
    return Promise.all([...msgs].map(m => normalizeMessageFull(m, chatId, this.me && this.me.id)));
  }
  async scheduleMessage(chatId, text, sendAt) {
    const entity = await this._entity(chatId);
    const m = await this.client.sendMessage(entity, {
      message: text, schedule: new Date(sendAt),
    });
    return { ...(await normalizeMessageFull(m, chatId, this.me && this.me.id)),
      send_at: new Date(sendAt).toISOString(), scheduled: true };
  }
  async listScheduled(chatId) {
    const entity = await this._entity(chatId);
    const msgs = await this.client.getMessages(entity, { scheduled: true, limit: 100 });
    const out = await Promise.all([...msgs].map(m => normalizeMessageFull(m, chatId, this.me && this.me.id)));
    return out.map(m => ({ ...m, scheduled: true }));
  }
  async deleteScheduled(chatId, messageId) {
    const entity = await this._entity(chatId);
    await this.client.deleteScheduledMessages(entity, [Number(messageId)]);
    return { ok: true, chat_id: chatId, message_id: Number(messageId) };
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
module.exports = { TeleprotoAdapter, peerIdOf, peerToChatId, mediaMetaOf, normalizeMessage, normalizeMessageFull, meOf, DEVICE_MODEL };
