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
  constructor({ baseUrl = 'http://127.0.0.1:3100', apiKey, fetchImpl } = {}) {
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
  listChats(limit = 50) { return this.request('GET', `/chats?limit=${limit}`); }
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
