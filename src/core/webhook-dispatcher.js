'use strict';
const crypto = require('crypto');
const net = require('net');
const dns = require('dns').promises;
const { signWebhook } = require('../utils/webhook');

// Dispatcher webhook: queue serial, HMAC, retry backoff+jitter, dedupe,
// anti-SSRF. Loopback DIIZINKAN (Hermes lokal di mesin yang sama);
// private LAN hanya bila allowPrivate; metadata/link-local selalu diblokir.
const METADATA_HOSTS = new Set([
  'metadata.google.internal', 'metadata', 'instance-data',
  'instance-data-compute', 'metadata.azure.internal',
]);

function ipv4Class(ip) {
  const p = ip.split('.').map(Number);
  if (p.length !== 4 || p.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return 'invalid';
  const [a, b] = p;
  if (a === 127) return 'loopback';
  if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) return 'private';
  if (a === 100 && b >= 64 && b <= 127) return 'private'; // CGNAT
  if (a === 169 && b === 254) return 'link_local'; // termasuk 169.254.169.254 metadata
  if (a === 0 || a >= 224) return 'reserved';
  return 'public';
}
function ipClass(ip) {
  const v = net.isIP(ip);
  if (v === 4) return ipv4Class(ip);
  if (v === 6) {
    const s = ip.toLowerCase();
    if (s === '::1') return 'loopback';
    if (s === '::') return 'reserved';
    if (s.startsWith('::ffff:')) {
      const mapped = s.slice(7);
      if (net.isIP(mapped) === 4) return ipv4Class(mapped);
    }
    if (/^fe[89ab]/.test(s)) return 'link_local';
    if (/^f[cd]/.test(s)) return 'private';
    if (s.startsWith('ff')) return 'reserved';
    return 'public';
  }
  return 'invalid';
}
function classAllowed(cls, allowPrivate) {
  if (cls === 'loopback' || cls === 'public') return true;
  if (cls === 'private') return Boolean(allowPrivate);
  return false; // link_local, reserved, invalid selalu blokir
}
// Validasi sinkron (skema + host literal). Hostname non-literal dicek
// hasil DNS-nya saat dispatch (validateResolved).
function validateWebhookUrl(raw, { allowPrivate = false } = {}) {
  if (!raw) return { ok: false, code: 'webhook_not_configured', message: 'TG_WEBHOOK_URL kosong' };
  let url;
  try { url = new URL(raw); } catch { return { ok: false, code: 'webhook_url_invalid', message: 'TG_WEBHOOK_URL tidak valid' }; }
  if (!['http:', 'https:'].includes(url.protocol))
    return { ok: false, code: 'webhook_url_blocked', message: 'webhook hanya http/https' };
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (METADATA_HOSTS.has(host))
    return { ok: false, code: 'webhook_url_blocked', message: 'hostname metadata diblokir' };
  if (host === 'localhost' || host.endsWith('.localhost')) return { ok: true, url };
  if (net.isIP(host)) {
    if (!classAllowed(ipClass(host), allowPrivate))
      return { ok: false, code: 'webhook_url_blocked', message: `IP webhook ${ipClass(host)} diblokir` };
    return { ok: true, url };
  }
  return { ok: true, url, needsDnsCheck: true };
}

class WebhookDispatcher {
  constructor({
    url = null, secret = null, timeoutMs = 5000, maxAttempts = 5,
    allowPrivate = false, retryBaseMs = 1000,
    fetchImpl = globalThis.fetch, sleep = ms => new Promise(r => setTimeout(r, ms)),
    random = Math.random, lookup = (host) => dns.lookup(host, { all: true }),
  } = {}) {
    this.url = url || null;
    this.secret = secret || null;
    this.timeoutMs = timeoutMs;
    this.maxAttempts = Math.max(1, maxAttempts);
    this.allowPrivate = Boolean(allowPrivate);
    this.retryBaseMs = retryBaseMs;
    this.fetchImpl = fetchImpl;
    this.sleep = sleep;
    this.random = random;
    this.lookup = lookup;
    this.chain = Promise.resolve();
    this.seen = new Set();
    this.stats = { delivered: 0, failed: 0, pending: 0 };
    this.validation = this.url ? validateWebhookUrl(this.url, { allowPrivate: this.allowPrivate }) : null;
    this.status = {
      configured: Boolean(this.url),
      disabled: !this.url,
      valid: this.url ? this.validation.ok : false,
      last_event: null, last_status: this.url ? 'idle' : 'disabled',
      attempts: 0, last_error: this.url && !this.validation.ok ? this.validation.code : null,
      last_at: null,
    };
  }
  getStatus() { return { ...this.status }; }

  async _validateResolved(url) {
    const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (host === 'localhost' || host.endsWith('.localhost') || net.isIP(host)) return { ok: true };
    let records;
    try { records = await this.lookup(host); }
    catch { return { ok: false, code: 'webhook_dns_failed' }; }
    for (const r of records || []) {
      if (!classAllowed(ipClass(r.address), this.allowPrivate))
        return { ok: false, code: 'webhook_url_blocked' };
    }
    return { ok: true };
  }

  // dispatch(event, data, eventId?) -> Promise<{delivered, attempts, ...}>
  // Serial lewat chain; pemanggil boleh tidak menunggu (fire-and-forget).
  dispatch(event, data = {}, eventId = null) {
    const id = eventId || crypto.randomUUID();
    if (this.seen.has(id)) return Promise.resolve({ delivered: false, deduplicated: true, event_id: id });
    this.seen.add(id);
    if (this.seen.size > 1000) this.seen.delete(this.seen.values().next().value);
    const payload = { event_id: id, event, timestamp: new Date().toISOString(), data };
    this.stats.pending++;
    const run = () => this._deliver(payload).finally(() => { this.stats.pending--; });
    const p = this.chain.then(run, run);
    this.chain = p.catch(() => {});
    return p;
  }

  async _deliver(payload) {
    const done = (patch) => {
      if (patch.delivered) this.stats.delivered++;
      else if (patch.last_status === 'failed') this.stats.failed++;
      this.status = { ...this.status, last_event: payload.event, last_at: new Date().toISOString(), ...patch };
      return { event_id: payload.event_id, ...patch };
    };
    if (!this.url) return done({ last_status: 'disabled', attempts: 0, last_error: null, delivered: false });
    if (!this.validation.ok)
      return done({ last_status: 'failed', attempts: 0, last_error: this.validation.code, delivered: false });
    const dnsCheck = await this._validateResolved(this.validation.url);
    if (!dnsCheck.ok)
      return done({ last_status: 'failed', attempts: 0, last_error: dnsCheck.code, delivered: false });

    const rawBody = JSON.stringify(payload);
    let lastError = null;
    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      try {
        const headers = { 'Content-Type': 'application/json', 'X-TG-Event': payload.event };
        if (this.secret) {
          const { timestamp, signature } = signWebhook(this.secret, rawBody);
          headers['X-TG-Timestamp'] = String(timestamp);
          headers['X-TG-Signature'] = signature;
        }
        const res = await this.fetchImpl(this.url, {
          method: 'POST', headers, body: rawBody,
          redirect: 'manual', // 3xx = gagal, tidak diikuti (anti-SSRF)
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        if (res.status >= 200 && res.status < 300)
          return done({ last_status: 'delivered', attempts: attempt, last_error: null, delivered: true });
        lastError = `http_${res.status}`;
        if (res.status >= 300 && res.status < 400)
          return done({ last_status: 'failed', attempts: attempt, last_error: 'redirect_blocked', delivered: false });
        if (res.status >= 400 && res.status < 500 && res.status !== 429)
          return done({ last_status: 'failed', attempts: attempt, last_error: lastError, delivered: false });
      } catch (e) {
        lastError = e.name === 'TimeoutError' || e.name === 'AbortError' ? 'timeout' : 'network_error';
      }
      if (attempt < this.maxAttempts) {
        const backoff = this.retryBaseMs * 2 ** (attempt - 1);
        await this.sleep(backoff + this.random() * this.retryBaseMs);
      }
    }
    return done({ last_status: 'failed', attempts: this.maxAttempts, last_error: lastError, delivered: false });
  }
}
module.exports = { WebhookDispatcher, validateWebhookUrl, ipClass };
