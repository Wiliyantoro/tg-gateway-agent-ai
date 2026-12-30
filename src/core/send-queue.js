'use strict';
const { classifyFloodError } = require('../utils/flood');
// Send queue serial global dengan jeda antar kirim, pause flood,
// kill switch, dan idempotency key.
class SendQueue {
  constructor({ delayMinMs = 3000, delayMaxMs = 7000, sleep = ms => new Promise(r => setTimeout(r, ms)), random = Math.random, onFlood = null } = {}) {
    this.delayMinMs = delayMinMs; this.delayMaxMs = delayMaxMs;
    this.sleep = sleep; this.random = random; this.onFlood = onFlood;
    this.chain = Promise.resolve();
    this.paused = false; this.pauseUntil = 0; this.stopped = false;
    this.done = new Map(); // idempotencyKey -> hasil
    this.stats = { sent: 0, failed: 0, pending: 0 };
    this.lastSentAt = 0;
  }
  pause() { this.paused = true; }
  resume() { this.paused = false; }
  get state() { return this.stopped ? 'stopped' : this.paused ? 'paused' : 'running'; }
  delay() {
    if (this.delayMaxMs <= 0) return 0;
    return this.delayMinMs + this.random() * Math.max(0, this.delayMaxMs - this.delayMinMs);
  }
  // fn: async () => hasil kirim. Mengembalikan Promise hasil.
  enqueue(idempotencyKey, fn) {
    if (idempotencyKey && this.done.has(idempotencyKey))
      return Promise.resolve({ ...this.done.get(idempotencyKey), deduplicated: true });
    const run = async () => {
      if (idempotencyKey && this.done.has(idempotencyKey))
        return { ...this.done.get(idempotencyKey), deduplicated: true };
      if (this.stopped) { const e = new Error('queue stopped (AUTH_KEY_DUPLICATED)'); e.code = 'queue_stopped'; throw e; }
      while (this.paused) await this.sleep(10);
      const waitFlood = this.pauseUntil - Date.now();
      if (waitFlood > 0) await this.sleep(waitFlood);
      const sinceLast = Date.now() - this.lastSentAt;
      const d = this.delay();
      if (this.lastSentAt && sinceLast < d) await this.sleep(d - sinceLast);
      try {
        const result = await fn();
        this.lastSentAt = Date.now();
        if (idempotencyKey) this.done.set(idempotencyKey, result);
        return result;
      } catch (err) {
        const c = classifyFloodError(err);
        if (c.action === 'pause_queue' || c.action === 'quarantine')
          this.pauseUntil = Date.now() + c.waitSeconds * 1000;
        if (c.action === 'stop') this.stopped = true;
        err.flood = c;
        if (this.onFlood && ['flood_wait','slowmode_wait','peer_flood','auth_key_duplicated'].includes(c.type)) { try { this.onFlood(c); } catch { /* abaikan */ } }
        throw err;
      }
    };
    this.stats.pending++;
    const p = this.chain.then(run, run);
    this.chain = p.catch(() => {});
    return p.then(
      (r) => { this.stats.pending--; if (!r.deduplicated) this.stats.sent++; return r; },
      (e) => { this.stats.pending--; this.stats.failed++; throw e; },
    );
  }
}
module.exports = { SendQueue };
