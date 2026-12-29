'use strict';
// Policy engine: memutuskan boleh/tidaknya agent mengirim balasan.
// Mode observe: tidak membalas. draft: perlu approve pemilik.
// auto: hanya chat allowlist. Topik sensitif selalu eskalasi.
const SENSITIVE = [
  { kind: 'otp', re: /\b(otp|kode verifikasi|kode otp|verification code)\b/i },
  { kind: 'uang', re: /\b(transfer|kirim uang|pinjam uang|hutang|rekening|ovo|dana|gopay|qris)\b/i },
  { kind: 'data_pribadi', re: /\b(nik|ktp|kk|password|kata sandi|pin)\b/i },
  { kind: 'janji', re: /\b(saya janji|aku janji|pasti saya|dijamin)\b/i },
];
function sensitiveTopic(text) {
  for (const s of SENSITIVE) if (s.re.test(String(text || ''))) return s.kind;
  return null;
}

class Policy {
  constructor({ mode = 'observe', allowlist = new Set(), capPerHour = 20, capPerDay = 100, takeoverPauseMs = 30 * 60 * 1000 } = {}) {
    this.mode = mode; this.allowlist = allowlist;
    this.capPerHour = capPerHour; this.capPerDay = capPerDay;
    this.takeoverPauseMs = takeoverPauseMs;
    this.sentAt = []; // timestamp kirim (untuk cap)
    this.takeoverUntil = new Map(); // chatId -> ts
  }
  noteHumanTakeover(chatId, now = Date.now()) { this.takeoverUntil.set(chatId, now + this.takeoverPauseMs); }
  noteSent(now = Date.now()) { this.sentAt.push(now); }
  counts(now = Date.now()) {
    this.sentAt = this.sentAt.filter(t => now - t < 24 * 3600 * 1000);
    return { hour: this.sentAt.filter(t => now - t < 3600 * 1000).length, day: this.sentAt.length };
  }
  // ctx: {chatId, text, isContact, hasInteracted, approved, now}
  evaluate(ctx = {}) {
    const now = ctx.now || Date.now();
    // approved = pemilik menyetujui kiriman spesifik ini; cap tetap berlaku.
    if (!ctx.approved) {
      const topic = sensitiveTopic(ctx.text);
      if (topic) return { decision: 'escalate', reason: `topik_sensitif:${topic}` };
      if (this.mode === 'observe') return { decision: 'observe_only', reason: 'mode_observe' };
      if (this.mode === 'draft') return { decision: 'needs_approval', reason: 'mode_draft' };
      if (this.mode === 'auto' && !this.allowlist.has(ctx.chatId))
        return { decision: 'deny', reason: 'chat_tidak_di_allowlist' };
      const until = this.takeoverUntil.get(ctx.chatId);
      if (until && until > now) return { decision: 'deny', reason: 'human_takeover_pause' };
      if (!ctx.isContact && !ctx.hasInteracted)
        return { decision: 'deny', reason: 'cold_dm_non_kontak' };
    }
    const c = this.counts(now);
    if (c.hour >= this.capPerHour) return { decision: 'deny', reason: 'cap_per_jam' };
    if (c.day >= this.capPerDay) return { decision: 'deny', reason: 'cap_per_hari' };
    return { decision: 'allow', reason: 'ok' };
  }
}
module.exports = { Policy, sensitiveTopic };
