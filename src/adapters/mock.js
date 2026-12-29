'use strict';
// Adapter dummy in-memory untuk PR 1. Semua data contoh, BUKAN data asli.
class MockAdapter {
  constructor() {
    this.state = 'connected_dummy';
    this.nextId = 1000;
    this.chats = [
      { id: 'user:111', type: 'user', title: 'Kontak Dummy A', is_contact: true, has_interacted: true, unread: 1 },
      { id: 'user:222', type: 'user', title: 'Orang Asing Dummy', is_contact: false, has_interacted: false, unread: 0 },
      { id: 'chat:333', type: 'chat', title: 'Grup Dummy', is_contact: false, has_interacted: true, unread: 2 },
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
  async status() { return { state: this.state, adapter: 'mock', dummy: true }; }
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
  async markRead() { return { ok: true, dummy: true }; }
  async typing() { return { ok: true, dummy: true }; }
}
module.exports = { MockAdapter };
