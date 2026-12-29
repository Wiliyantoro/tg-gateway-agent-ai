'use strict';
// Adapter dummy in-memory. Semua data contoh, BUKAN data asli.
// State machine login ditiru supaya alur HTTP PR 2 teruji tanpa jaringan:
// needs_login -> qr_pending -> connected (setelah loginDelayMs).
class MockAdapter {
  constructor({ loginDelayMs = 1500, onMessage = null } = {}) {
    this.onMessage = onMessage;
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
    ];
    this.histories = {
      'user:111': Array.from({ length: 150 }, (_, i) => ({
        id: i + 1, chat_id: 'user:111', sender_id: '111',
        text: `pesan dummy ${i + 1}`, outgoing: i % 2 === 0, date: 1700000000 + i,
      })),
      'chat:333': [{ id: 1, chat_id: 'chat:333', sender_id: '444', text: 'halo grup dummy', outgoing: false, date: 1700000000 }],
    };
    this.contacts = [
      { id: 'user:111', name: 'Kontak Dummy A', username: 'dummy_a' },
      { id: 'user:555', name: 'Kontak Dummy B', username: 'dummy_b' },
    ];
    this.sent = [];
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
  async listChats(limit = 50) { return this.chats.slice(0, limit); }
  async getChat(chatId) { return this.chats.find(c => c.id === chatId) || null; }
  async history(chatId, limit = 50) { return (this.histories[chatId] || []).slice(-limit); }
  async listContacts(search = '') {
    const q = String(search).toLowerCase();
    return this.contacts.filter(c => !q || c.name.toLowerCase().includes(q) || c.username.includes(q));
  }
  async sendMessage(chatId, text, replyTo) {
    const msg = { id: this.nextId++, chat_id: chatId, text, reply_to: replyTo || null, outgoing: true, date: Math.floor(Date.now() / 1000), dummy: true };
    this.sent.push(msg);
    (this.histories[chatId] = this.histories[chatId] || []).push(msg);
    return msg;
  }
  // Suntik pesan masuk dummy (hanya mock, untuk uji alur webhook/policy).
  async simulateMessage({ chat_id, sender_id, text, outgoing = false, missed = false } = {}) {
    const msg = {
      id: this.nextId++, chat_id, sender_id: sender_id != null ? String(sender_id) : null,
      text: String(text || ''), outgoing: Boolean(outgoing),
      date: Math.floor(Date.now() / 1000), dummy: true,
      ...(missed ? { missed: true } : {}),
    };
    (this.histories[chat_id] = this.histories[chat_id] || []).push(msg);
    if (this.onMessage) await this.onMessage(msg);
    return msg;
  }
  async markRead() { return { ok: true, dummy: true }; }
  async typing() { return { ok: true, dummy: true }; }
}
module.exports = { MockAdapter };
