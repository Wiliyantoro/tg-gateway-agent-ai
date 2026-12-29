'use strict';
const fs = require('fs');
const path = require('path');
const { sensitiveTopic } = require('./policy');

// Policy runtime PR 3: di atas Policy PR 1 (cap global, cold DM, sensitif).
// Mengatur mode observe/draft/auto, allowlist, jam aktif + timezone,
// human takeover, cooldown + cap auto-reply per chat, dan persist
// perubahan runtime ke data/policy.json (0600). File persist menang
// atas env untuk mode/allowlist/active_hours.
const MODES = ['observe', 'draft', 'auto'];
const CHAT_ID_RE = /^(user|chat|channel):\d+$/;

function parseActiveHours(raw) {
  if (raw == null || String(raw).trim() === '') return null;
  const m = String(raw).trim().match(/^(\d{2}):(\d{2})-(\d{2}):(\d{2})$/);
  if (!m) return undefined; // invalid
  const [sh, sm, eh, em] = m.slice(1).map(Number);
  if (sh > 23 || eh > 23 || sm > 59 || em > 59) return undefined;
  return { start: sh * 60 + sm, end: eh * 60 + em, raw: String(raw).trim() };
}
function validTimezone(tz) {
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; }
  catch { return false; }
}
function localMinutes(now, timezone) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(now));
  const h = Number(parts.find(p => p.type === 'hour').value) % 24;
  const m = Number(parts.find(p => p.type === 'minute').value);
  return h * 60 + m;
}

class PolicyRuntime {
  constructor({
    policy, dataDir = './data', persist = true,
    mode, allowlist, activeHours = null, timezone = 'Asia/Makassar',
    takeoverPauseMs = 30 * 60 * 1000, autoCooldownMs = 60 * 1000,
    autoMaxPerChatHour = 10, now = () => Date.now(),
  } = {}) {
    this.policy = policy;
    this.dataDir = dataDir;
    this.persistEnabled = persist;
    this.file = path.join(dataDir, 'policy.json');
    this.timezone = validTimezone(timezone) ? timezone : 'Asia/Makassar';
    this.takeoverPauseMs = takeoverPauseMs;
    this.autoCooldownMs = autoCooldownMs;
    this.autoMaxPerChatHour = autoMaxPerChatHour;
    this.now = now;
    this.mode = MODES.includes(mode) ? mode : policy.mode;
    this.allowlist = new Set(allowlist || policy.allowlist || []);
    const parsed = parseActiveHours(activeHours);
    this.activeHours = parsed === undefined ? null : parsed;
    this.takeoverUntil = new Map();
    this.lastAutoAt = new Map();
    this.autoSentAt = new Map(); // chatId -> [ts]
    this.gatewaySentIds = new Set(); // "chatId:messageId"
    this._load();
    this._syncPolicy();
  }
  _load() {
    if (!this.persistEnabled) return;
    try {
      const saved = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (MODES.includes(saved.mode)) this.mode = saved.mode;
      if (Array.isArray(saved.allowlist))
        this.allowlist = new Set(saved.allowlist.filter(id => CHAT_ID_RE.test(id)));
      if ('active_hours' in saved) {
        const p = parseActiveHours(saved.active_hours);
        if (p !== undefined) this.activeHours = p;
      }
    } catch { /* belum ada / rusak: pakai env */ }
  }
  _syncPolicy() {
    this.policy.mode = this.mode;
    this.policy.allowlist = this.allowlist;
    this.policy.takeoverUntil = this.takeoverUntil;
    this.policy.takeoverPauseMs = this.takeoverPauseMs;
  }
  persist() {
    if (!this.persistEnabled) return;
    fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify({
      mode: this.mode, allowlist: [...this.allowlist],
      active_hours: this.activeHours ? this.activeHours.raw : null,
    }, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
    try { fs.chmodSync(this.file, 0o600); } catch { /* abaikan */ }
  }
  update({ mode, allowlist, active_hours } = {}) {
    if (mode !== undefined) {
      if (!MODES.includes(mode)) { const e = new Error('mode harus observe|draft|auto'); e.code = 'invalid_mode'; throw e; }
      this.mode = mode;
    }
    if (allowlist !== undefined) {
      if (!Array.isArray(allowlist) || allowlist.some(id => !CHAT_ID_RE.test(id))) {
        const e = new Error('allowlist harus array chat_id user:|chat:|channel:<id>'); e.code = 'invalid_allowlist'; throw e;
      }
      this.allowlist = new Set(allowlist);
    }
    if (active_hours !== undefined) {
      const p = parseActiveHours(active_hours);
      if (p === undefined) { const e = new Error('active_hours format "HH:MM-HH:MM" atau kosong'); e.code = 'invalid_active_hours'; throw e; }
      this.activeHours = p;
    }
    this._syncPolicy();
    this.persist();
    return this.status();
  }
  setMode(mode) { return this.update({ mode }); }

  isActiveNow(now = this.now()) {
    if (!this.activeHours) return true;
    const t = localMinutes(now, this.timezone);
    const { start, end } = this.activeHours;
    if (start === end) return true;
    return start < end ? (t >= start && t < end) : (t >= start || t < end); // lintas tengah malam
  }
  noteHumanTakeover(chatId, now = this.now()) {
    this.takeoverUntil.set(chatId, now + this.takeoverPauseMs);
  }
  takeoverActive(chatId, now = this.now()) {
    const until = this.takeoverUntil.get(chatId);
    return Boolean(until && until > now);
  }
  noteGatewaySent(msg) {
    if (msg && msg.chat_id && msg.id != null) {
      this.gatewaySentIds.add(`${msg.chat_id}:${msg.id}`);
      if (this.gatewaySentIds.size > 5000)
        this.gatewaySentIds.delete(this.gatewaySentIds.values().next().value);
    }
  }
  isGatewaySent(chatId, messageId) {
    return messageId != null && this.gatewaySentIds.has(`${chatId}:${messageId}`);
  }
  noteAutoSent(chatId, now = this.now()) {
    this.lastAutoAt.set(chatId, now);
    const arr = (this.autoSentAt.get(chatId) || []).filter(t => now - t < 3600 * 1000);
    arr.push(now);
    this.autoSentAt.set(chatId, arr);
  }
  autoCountLastHour(chatId, now = this.now()) {
    return (this.autoSentAt.get(chatId) || []).filter(t => now - t < 3600 * 1000).length;
  }
  globalCapVerdict(now) {
    const c = this.policy.counts(now);
    if (c.hour >= this.policy.capPerHour) return { code: 'policy_denied', reason: 'cap_per_jam' };
    if (c.day >= this.policy.capPerDay) return { code: 'policy_denied', reason: 'cap_per_hari' };
    return null;
  }
  // Kiriman pemilik manual (scope admin): mode/sensitif/allowlist/jam/
  // takeover/cooldown dilewati; cold DM + cap global + kill switch tetap.
  evaluateAdminSend({ chatId, isContact, hasInteracted, now = this.now() }) {
    if (!isContact && !hasInteracted)
      return { action: 'deny', code: 'policy_denied', reason: 'cold_dm_non_kontak' };
    const cap = this.globalCapVerdict(now);
    if (cap) return { action: 'deny', ...cap };
    return { action: 'send', code: 'ok' };
  }
  // Kiriman agent (scope send): observe 403, draft jadi draft,
  // auto hanya allowlist + jam aktif + tanpa takeover/cooldown/cap/sensitif.
  evaluateAgentSend({ chatId, text, isContact, hasInteracted, now = this.now() }) {
    const topic = sensitiveTopic(text);
    if (topic) return { action: 'deny', code: 'sensitive_topic', reason: `topik_sensitif:${topic}`, topic };
    if (!isContact && !hasInteracted)
      return { action: 'deny', code: 'policy_denied', reason: 'cold_dm_non_kontak' };
    if (this.mode === 'observe')
      return { action: 'deny', code: 'mode_observe', reason: 'mode_observe' };
    if (this.mode === 'draft') return { action: 'draft', code: 'mode_draft' };
    // auto
    if (!this.allowlist.has(chatId))
      return { action: 'deny', code: 'chat_not_allowlisted', reason: 'chat_tidak_di_allowlist' };
    if (!this.isActiveNow(now))
      return { action: 'deny', code: 'outside_active_hours', reason: 'di_luar_jam_aktif' };
    if (this.takeoverActive(chatId, now))
      return { action: 'deny', code: 'human_takeover_pause', reason: 'human_takeover_pause' };
    const last = this.lastAutoAt.get(chatId);
    if (last && now - last < this.autoCooldownMs)
      return { action: 'deny', code: 'auto_cooldown', reason: 'cooldown_auto_reply' };
    if (this.autoCountLastHour(chatId, now) >= this.autoMaxPerChatHour)
      return { action: 'deny', code: 'auto_cap_per_chat', reason: 'cap_auto_reply_per_chat_per_jam' };
    const cap = this.globalCapVerdict(now);
    if (cap) return { action: 'deny', ...cap };
    return { action: 'send', code: 'ok' };
  }
  status(now = this.now()) {
    const takeover = {};
    for (const [chatId, until] of this.takeoverUntil)
      if (until > now) takeover[chatId] = new Date(until).toISOString();
    return {
      mode: this.mode,
      allowlist: [...this.allowlist],
      active_hours: this.activeHours ? this.activeHours.raw : null,
      timezone: this.timezone,
      active_now: this.isActiveNow(now),
      takeover,
      auto_cooldown_ms: this.autoCooldownMs,
      auto_max_per_chat_hour: this.autoMaxPerChatHour,
      takeover_pause_ms: this.takeoverPauseMs,
    };
  }
}
module.exports = { PolicyRuntime, parseActiveHours, validTimezone, localMinutes, MODES };
