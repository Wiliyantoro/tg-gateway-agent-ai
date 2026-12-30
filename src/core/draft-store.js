'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// Draft balasan agent (mode draft): menunggu approve pemilik.
// Persist data/drafts.json mode 0600, kedaluwarsa setelah TTL.
class DraftStore {
  constructor({ dataDir = './data', persist = true, ttlMs = 24 * 3600 * 1000, now = () => Date.now() } = {}) {
    this.dataDir = dataDir;
    this.persistEnabled = persist;
    this.file = path.join(dataDir, 'drafts.json');
    this.ttlMs = ttlMs;
    this.now = now;
    this.drafts = new Map(); // id -> draft
    this.byIdempotency = new Map(); // key -> id
    this._load();
  }
  _load() {
    if (!this.persistEnabled) return;
    try {
      const saved = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      for (const d of Array.isArray(saved) ? saved : []) {
        this.drafts.set(d.id, d);
        if (d.idempotency_key) this.byIdempotency.set(d.idempotency_key, d.id);
      }
    } catch { /* belum ada / rusak: mulai kosong */ }
    this._expire();
  }
  persist() {
    if (!this.persistEnabled) return;
    fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify([...this.drafts.values()], null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
    try { fs.chmodSync(this.file, 0o600); } catch { /* abaikan */ }
  }
  _expire(now = this.now()) {
    let changed = false;
    for (const d of this.drafts.values()) {
      if (d.status === 'pending' && d.expires_at <= now) { d.status = 'expired'; changed = true; }
    }
    if (changed) this.persist();
  }
  create({ chat_id, text = '', reply_to = null, idempotency_key = null, kind = 'text', media = null, send_at = null }) {
    this._expire();
    if (idempotency_key && this.byIdempotency.has(idempotency_key)) {
      const existing = this.drafts.get(this.byIdempotency.get(idempotency_key));
      if (existing) return { draft: existing, deduplicated: true };
    }
    const now = this.now();
    const draft = {
      id: crypto.randomUUID(), chat_id, text, reply_to, kind, media, send_at,
      status: 'pending', idempotency_key,
      created_at: new Date(now).toISOString(),
      expires_at: now + this.ttlMs,
    };
    this.drafts.set(draft.id, draft);
    if (idempotency_key) this.byIdempotency.set(idempotency_key, draft.id);
    this.persist();
    return { draft, deduplicated: false };
  }
  get(id) {
    this._expire();
    return this.drafts.get(id) || null;
  }
  list(status = null) {
    this._expire();
    return [...this.drafts.values()]
      .filter(d => !status || d.status === status)
      .sort((a, b) => a.created_at.localeCompare(b.created_at));
  }
  mark(id, status, extra = {}) {
    const d = this.drafts.get(id);
    if (!d) return null;
    d.status = status;
    Object.assign(d, extra);
    this.persist();
    return d;
  }
}
module.exports = { DraftStore };
