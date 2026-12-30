'use strict';
// Client Node tg-gateway-agent-ai tanpa dependensi (fetch bawaan Node >=18).
// API key hanya untuk server aplikasi/agent, jangan taruh di browser/mobile.
const crypto = require('crypto');

class TgGatewayError extends Error {
  constructor(status, code, message) {
    super(message || code || `HTTP ${status}`);
    this.name = 'TgGatewayError';
    this.status = status;
    this.code = code || 'http_error';
  }
}

class TgGatewayClient {
  constructor({ baseUrl = 'http://127.0.0.1:3200', apiKey, fetchImpl } = {}) {
    if (!apiKey) throw new Error('apiKey wajib');
    this.baseUrl = String(baseUrl).replace(/\/$/, '');
    this.apiKey = apiKey;
    this.fetch = fetchImpl || fetch;
  }

  async request(method, path, body) {
    let res;
    try {
      res = await this.fetch(this.baseUrl + path, {
        method,
        headers: { 'X-API-Key': this.apiKey, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch (e) {
      throw new TgGatewayError(0, 'unreachable', `gateway tidak terjangkau: ${e.message}`);
    }
    let data = null;
    try { data = await res.json(); } catch { /* badan kosong */ }
    if (!res.ok) {
      const err = (data && data.error) || {};
      throw new TgGatewayError(res.status, err.code, err.message);
    }
    return data;
  }

  health() { return this.request('GET', '/health'); }
  sessionStatus() { return this.request('GET', '/session/status'); }
  listChats(limit = 50, includeArchived = false) {
    return this.request('GET', `/chats?limit=${limit}${includeArchived ? '&include_archived=1' : ''}`);
  }
  // Resolve @username -> chat_id (DM lama di luar dialog teratas).
  resolveChat(username) { return this.request('POST', '/chats/resolve', { username }); }
  history(chatId, limit = 50) {
    return this.request('GET', `/chats/${encodeURIComponent(chatId)}/history?limit=${limit}`);
  }
  // idempotencyKey: kunci unik per kiriman dari aplikasi (mis. id job queue)
  // supaya retry tidak mengirim pesan dobel. Balasan 202 = jadi draft.
  sendMessage(chatId, text, { replyTo = null, idempotencyKey = null } = {}) {
    return this.request('POST', '/messages', {
      chat_id: chatId, text,
      ...(replyTo ? { reply_to: replyTo } : {}),
      ...(idempotencyKey ? { idempotency_key: idempotencyKey } : {}),
    });
  }
  listDrafts(status = null) {
    return this.request('GET', `/drafts${status ? `?status=${encodeURIComponent(status)}` : ''}`);
  }
  approveDraft(draftId) { return this.request('POST', `/drafts/${encodeURIComponent(draftId)}/approve`); }
  rejectDraft(draftId) { return this.request('POST', `/drafts/${encodeURIComponent(draftId)}/reject`); }
  // media: {kind, caption, file_base64|file_path, file_name, mime,
  // latitude, longitude, question, options}. Balasan 202 = draft.
  sendMedia(chatId, media, { idempotencyKey = null } = {}) {
    return this.request('POST', '/messages/media', {
      chat_id: chatId, ...media,
      ...(idempotencyKey ? { idempotency_key: idempotencyKey } : {}),
    });
  }
  editMessage(chatId, messageId, text) {
    return this.request('POST', `/messages/${messageId}/edit`, { chat_id: chatId, text });
  }
  deleteMessage(chatId, messageId, revoke = true) {
    return this.request('POST', `/messages/${messageId}/delete`, { chat_id: chatId, revoke });
  }
  forwardMessage(fromChatId, toChatId, messageId, { idempotencyKey = null } = {}) {
    return this.request('POST', `/messages/${messageId}/forward`, {
      from_chat_id: fromChatId, to_chat_id: toChatId,
      ...(idempotencyKey ? { idempotency_key: idempotencyKey } : {}),
    });
  }
  reactMessage(chatId, messageId, emoji) {
    return this.request('POST', `/messages/${messageId}/react`, { chat_id: chatId, emoji });
  }
  chatAction(chatId, action, messageId = null) {
    return this.request('POST', `/chats/${encodeURIComponent(chatId)}/${action}`,
      messageId != null ? { message_id: messageId } : {});
  }
  pinChat(chatId, messageId = null) { return this.chatAction(chatId, 'pin', messageId); }
  unpinChat(chatId, messageId = null) { return this.chatAction(chatId, 'unpin', messageId); }
  archiveChat(chatId) { return this.chatAction(chatId, 'archive'); }
  unarchiveChat(chatId) { return this.chatAction(chatId, 'unarchive'); }
  muteChat(chatId) { return this.chatAction(chatId, 'mute'); }
  unmuteChat(chatId) { return this.chatAction(chatId, 'unmute'); }
  searchMessages(chatId, query, limit = 50) {
    return this.request('GET',
      `/chats/${encodeURIComponent(chatId)}/search?q=${encodeURIComponent(query)}&limit=${limit}`);
  }
  scheduleMessage(chatId, text, sendAt, { idempotencyKey = null } = {}) {
    return this.request('POST', '/messages/schedule', {
      chat_id: chatId, text, send_at: sendAt,
      ...(idempotencyKey ? { idempotency_key: idempotencyKey } : {}),
    });
  }
  listScheduled(chatId) {
    return this.request('GET', `/messages/scheduled?chat_id=${encodeURIComponent(chatId)}`);
  }
  deleteScheduled(chatId, messageId) {
    return this.request('DELETE',
      `/messages/scheduled/${messageId}?chat_id=${encodeURIComponent(chatId)}`);
  }
  metrics() { return this.request('GET', '/metrics'); }
  getPolicy() { return this.request('GET', '/policy'); }
  updatePolicy({ mode, allowlist, activeHours } = {}) {
    return this.request('PUT', '/policy', {
      ...(mode ? { mode } : {}),
      ...(allowlist ? { allowlist } : {}),
      ...(activeHours !== undefined ? { active_hours: activeHours } : {}),
    });
  }

  // Verifikasi tanda tangan webhook gateway: HMAC-SHA256 atas
  // "timestamp.rawBody", header X-TG-Timestamp + X-TG-Signature (v1=<hex>).
  static verifyWebhook(rawBody, timestamp, signature, secret, toleranceSec = 300) {
    if (!secret || !timestamp || !signature) return false;
    if (Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp)) > toleranceSec) return false;
    const expected = 'v1=' + crypto.createHmac('sha256', secret)
      .update(`${Number(timestamp)}.${rawBody}`).digest('hex');
    const a = Buffer.from(expected), b = Buffer.from(String(signature));
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }
}

module.exports = { TgGatewayClient, TgGatewayError };
