'use strict';
const { normalizeUsername, isUsernameRef, invalidUsernameError, chatNotFoundError } = require('../utils/username');
// Adapter dummy in-memory. Semua data contoh, BUKAN data asli.
// State machine login ditiru supaya alur HTTP PR 2 teruji tanpa jaringan:
// needs_login -> qr_pending -> connected (setelah loginDelayMs).
class MockAdapter {
  constructor({ loginDelayMs = 1500, onMessage = null, onEvent = null } = {}) {
    this.onMessage = onMessage;
    this.onEvent = onEvent;
    this.state = 'needs_login';
    this.loginDelayMs = loginDelayMs;
    this.me = null;
    this._loginTimer = null;
    this.qr = null;
    this.nextId = 1000;
    this.chats = [
      { id: 'user:111', type: 'user', title: 'Kontak Dummy A', is_contact: true, has_interacted: true, unread: 1 },
      { id: 'user:222', type: 'user', title: 'Orang Asing Dummy', is_contact: false, has_interacted: false, unread: 0 },
      { id: 'chat:333', type: 'chat', title: 'Grup Dummy', is_contact: false, has_interacted: true, unread: 2 },
      { id: 'user:999', type: 'user', title: 'Pesan Tersimpan Dummy', is_contact: true, has_interacted: true, unread: 0 },
      { id: 'user:666', type: 'user', title: 'Chat Arsip Dummy', is_contact: true, has_interacted: true, unread: 0, archived: true },
    ];
    // User dummy yang TIDAK ada di daftar dialog (DM lama), hanya bisa
    // dibuka lewat resolve username. Meniru kasus DM di luar 100 teratas.
    this.resolvable = {
      dummy_lama: { id: 'user:777', type: 'user', title: 'DM Lama Dummy', username: 'dummy_lama', is_contact: false, has_interacted: true, unread: 0 },
      grup_lama: { id: 'chat:888', type: 'chat', title: 'Grup Lama Dummy', username: 'grup_lama', is_contact: false, has_interacted: true, unread: 0 },
    };
    this.histories = {
      'user:111': Array.from({ length: 150 }, (_, i) => ({
        id: i + 1, chat_id: 'user:111', sender_id: '111',
        text: `pesan dummy ${i + 1}`, outgoing: i % 2 === 0, date: 1700000000 + i,
      })),
      'chat:333': [{ id: 1, chat_id: 'chat:333', sender_id: '444', text: 'halo grup dummy', outgoing: false, date: 1700000000 }],
      'user:777': [{ id: 1, chat_id: 'user:777', sender_id: '777', text: 'halo dari DM lama dummy', outgoing: false, date: 1700000000 }],
      'chat:888': [{ id: 1, chat_id: 'chat:888', sender_id: '444', text: 'halo grup lama dummy', outgoing: false, date: 1700000000 }],
    };
    this.contacts = [
      { id: 'user:111', name: 'Kontak Dummy A', username: 'dummy_a' },
      { id: 'user:555', name: 'Kontak Dummy B', username: 'dummy_b' },
    ];
    this.sent = [];
    this.scheduled = [];
    this.chatFlags = {}; // chatId -> {pinned, archived, muted}
    this.reactions = {};
  }
  async status() {
    return { state: this.state, adapter: 'mock', dummy: true, me: this.state === 'connected' ? this.me : null };
  }
  loginStatus() {
    return { state: this.state, qr_expires_at: this.qr ? this.qr.expiresAt : null, dummy: true };
  }
  async startup() { return this.status(); }
  async loginQr() {
    if (this.state === 'connected') return { state: 'connected', qr_url: null, expires_at: null };
    this.state = 'qr_pending';
    this.qr = { url: 'tg://login?token=dummy-token-bukan-asli', expiresAt: Date.now() + 120000 };
    clearTimeout(this._loginTimer);
    this._loginTimer = setTimeout(() => {
      this.state = 'connected';
      this.me = { id: '999', username: 'dummy_owner', name: 'Pemilik Dummy' };
      this.qr = null;
    }, this.loginDelayMs);
    if (this._loginTimer.unref) this._loginTimer.unref();
    return { state: this.state, qr_url: this.qr.url, expires_at: this.qr.expiresAt };
  }
  async cancelLogin() {
    clearTimeout(this._loginTimer);
    if (this.state === 'qr_pending') this.state = 'needs_login';
    this.qr = null;
    return this.loginStatus();
  }
  async logout() {
    clearTimeout(this._loginTimer);
    this.state = 'needs_login';
    this.me = null;
    this.qr = null;
    return this.status();
  }
  async disconnect() { clearTimeout(this._loginTimer); }
  async listChats(limit = 50, { includeArchived = false } = {}) {
    const all = includeArchived ? this.chats : this.chats.filter(c => !c.archived);
    return all.slice(0, Math.min(Math.max(limit, 1), 500));
  }
  async resolveUsername(username) {
    const name = normalizeUsername(username);
    if (!name) throw invalidUsernameError(username);
    const found = this.resolvable[name]
      || this.chats.find(c => c.username === name)
      || (() => { const ct = this.contacts.find(c => c.username === name);
        return ct ? { id: ct.id, type: 'user', title: ct.name, username: ct.username, is_contact: true, has_interacted: false, unread: 0 } : null; })();
    if (!found) throw chatNotFoundError(`@${name}`);
    const meta = { ...found, chat_id: found.id };
    if (!this.chats.some(c => c.id === meta.id)) this.chats.push({ ...meta });
    return meta;
  }
  async canonicalChatId(ref) {
    if (isUsernameRef(ref)) return (await this.resolveUsername(ref)).id;
    return ref;
  }
  async getChat(chatId) {
    if (isUsernameRef(chatId)) {
      try { return await this.resolveUsername(chatId); }
      catch (e) { if (e.code === 'chat_not_found') return null; throw e; }
    }
    return this.chats.find(c => c.id === chatId) || null;
  }
  async history(chatId, limit = 50) {
    chatId = await this.canonicalChatId(chatId);
    if (!this.chats.some(c => c.id === chatId) && !this.histories[chatId])
      throw chatNotFoundError(chatId);
    return (this.histories[chatId] || []).slice(-limit);
  }
  async listContacts(search = '') {
    const q = String(search).toLowerCase();
    return this.contacts.filter(c => !q || c.name.toLowerCase().includes(q) || c.username.includes(q));
  }
  async sendMessage(chatId, text, replyTo) {
    chatId = await this.canonicalChatId(chatId);
    const msg = { id: this.nextId++, chat_id: chatId, text, reply_to: replyTo || null, outgoing: true, date: Math.floor(Date.now() / 1000), dummy: true };
    this.sent.push(msg);
    (this.histories[chatId] = this.histories[chatId] || []).push(msg);
    return msg;
  }
  // Suntik pesan masuk dummy (hanya mock, untuk uji alur webhook/policy).
  async simulateMessage({ chat_id, sender_id, text, outgoing = false, missed = false, media = null } = {}) {
    const msg = {
      id: this.nextId++, chat_id, sender_id: sender_id != null ? String(sender_id) : null,
      text: String(text || ''), outgoing: Boolean(outgoing),
      date: Math.floor(Date.now() / 1000), dummy: true,
      ...(missed ? { missed: true } : {}),
      ...(media ? { media } : {}),
    };
    (this.histories[chat_id] = this.histories[chat_id] || []).push(msg);
    if (this.onMessage) await this.onMessage(msg);
    return msg;
  }

  async downloadMedia(msg) {
    // Dummy: isi media dari content_base64 simulasi, atau byte contoh.
    if (msg && msg.media && msg.media.content_base64)
      return Buffer.from(msg.media.content_base64, 'base64');
    return Buffer.from('dummy-media-bytes');
  }
  async sendMedia(chatId, media) {
    const msg = {
      id: this.nextId++, chat_id: chatId, text: media.caption || '',
      outgoing: true, date: Math.floor(Date.now() / 1000), dummy: true,
      media: {
        kind: media.kind, mime: media.mime || null, size: media.size || null,
        file_name: media.file_name || null, caption: media.caption || '',
        ...(media.latitude != null ? { latitude: media.latitude, longitude: media.longitude } : {}),
        ...(media.poll ? { poll: media.poll } : {}),
      },
    };
    this.sent.push(msg);
    (this.histories[chatId] = this.histories[chatId] || []).push(msg);
    return msg;
  }
  _find(chatId, messageId) {
    return (this.histories[chatId] || []).find(m => m.id === Number(messageId)) || null;
  }
  async editMessage(chatId, messageId, text) {
    const m = this._find(chatId, messageId);
    if (!m) { const e = new Error('pesan tidak ditemukan'); e.code = 'message_not_found'; throw e; }
    m.text = text; m.edited = true;
    return { ...m };
  }
  async deleteMessage(chatId, messageId, revoke = true) {
    const arr = this.histories[chatId] || [];
    const i = arr.findIndex(m => m.id === Number(messageId));
    if (i < 0) { const e = new Error('pesan tidak ditemukan'); e.code = 'message_not_found'; throw e; }
    arr.splice(i, 1);
    return { ok: true, chat_id: chatId, message_id: Number(messageId), revoke: Boolean(revoke), dummy: true };
  }
  async forwardMessage(fromChatId, toChatId, messageId) {
    const src = this._find(fromChatId, messageId);
    if (!src) { const e = new Error('pesan tidak ditemukan'); e.code = 'message_not_found'; throw e; }
    const msg = { id: this.nextId++, chat_id: toChatId, text: src.text, outgoing: true,
      forwarded_from: fromChatId, date: Math.floor(Date.now() / 1000), dummy: true };
    this.sent.push(msg);
    (this.histories[toChatId] = this.histories[toChatId] || []).push(msg);
    return msg;
  }
  async reactMessage(chatId, messageId, emoji) {
    const key = `${chatId}:${messageId}`;
    this.reactions[key] = emoji;
    return { ok: true, chat_id: chatId, message_id: Number(messageId), emoji, dummy: true };
  }
  async _chatFlag(chatId, flag, value, messageId = null) {
    const chat = await this.getChat(chatId);
    if (!chat) { const e = new Error('chat tidak ditemukan'); e.code = 'chat_not_found'; throw e; }
    this.chatFlags[chatId] = { ...(this.chatFlags[chatId] || {}), [flag]: value };
    return { ok: true, chat_id: chatId, [flag]: value,
      ...(messageId != null ? { message_id: Number(messageId) } : {}), dummy: true };
  }
  async pinChat(chatId, messageId = null) { return this._chatFlag(chatId, 'pinned', true, messageId); }
  async unpinChat(chatId, messageId = null) { return this._chatFlag(chatId, 'pinned', false, messageId); }
  async archiveChat(chatId) { return this._chatFlag(chatId, 'archived', true); }
  async unarchiveChat(chatId) { return this._chatFlag(chatId, 'archived', false); }
  async muteChat(chatId) { return this._chatFlag(chatId, 'muted', true); }
  async unmuteChat(chatId) { return this._chatFlag(chatId, 'muted', false); }
  async searchMessages(chatId, query, limit = 50) {
    chatId = await this.canonicalChatId(chatId);
    if (!this.chats.some(c => c.id === chatId) && !this.histories[chatId])
      throw chatNotFoundError(chatId);
    const q = String(query || '').toLowerCase();
    return (this.histories[chatId] || [])
      .filter(m => String(m.text || '').toLowerCase().includes(q)).slice(-limit);
  }
  async scheduleMessage(chatId, text, sendAt) {
    const item = { id: this.nextId++, chat_id: chatId, text,
      send_at: new Date(sendAt).toISOString(), scheduled: true, dummy: true };
    this.scheduled.push(item);
    return item;
  }
  async listScheduled(chatId) {
    return this.scheduled.filter(s => !chatId || s.chat_id === chatId);
  }
  async deleteScheduled(chatId, messageId) {
    const i = this.scheduled.findIndex(s => s.id === Number(messageId) && (!chatId || s.chat_id === chatId));
    if (i < 0) { const e = new Error('pesan terjadwal tidak ditemukan'); e.code = 'scheduled_not_found'; throw e; }
    this.scheduled.splice(i, 1);
    return { ok: true, chat_id: chatId, message_id: Number(messageId), dummy: true };
  }
  // Suntik event dummy (edited/deleted/reaction/read) untuk uji webhook.
  async simulateEvent(type, data = {}) {
    if (this.onEvent) await this.onEvent(type, data);
    return { ok: true, type, dummy: true };
  }
  async markRead() { return { ok: true, dummy: true }; }
  async typing() { return { ok: true, dummy: true }; }
}
module.exports = { MockAdapter };
