'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// Session StringSession = setara password akun. Disimpan terenkripsi
// AES-256-GCM, file mode 0600, direktori data 0700, tulis atomik.
// Plaintext tidak pernah di-log dan tidak pernah dikembalikan API.
function parseKey(raw) {
  if (!raw) return null;
  const s = String(raw).trim();
  let buf = null;
  if (/^[0-9a-fA-F]{64}$/.test(s)) buf = Buffer.from(s, 'hex');
  else {
    try { buf = Buffer.from(s, 'base64'); } catch { buf = null; }
  }
  if (!buf || buf.length !== 32) {
    const err = new Error('TG_SESSION_KEY harus tepat 32 byte (base64 dari `openssl rand -base64 32` atau hex 64 karakter)');
    err.code = 'invalid_session_key';
    throw err;
  }
  return buf;
}

class SessionStore {
  constructor({ dataDir, key }) {
    this.dataDir = dataDir;
    this.file = path.join(dataDir, 'session.enc');
    this.key = Buffer.isBuffer(key) ? key : parseKey(key);
  }
  exists() { return fs.existsSync(this.file); }
  ensureDir() { fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 }); }
  save(sessionString) {
    if (!this.key) { const e = new Error('TG_SESSION_KEY belum diisi'); e.code = 'needs_config'; throw e; }
    this.ensureDir();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.key, iv);
    const data = Buffer.concat([cipher.update(String(sessionString), 'utf8'), cipher.final()]);
    const payload = JSON.stringify({
      v: 1,
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      data: data.toString('base64'),
    });
    const tmp = `${this.file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, payload, { mode: 0o600 });
    fs.renameSync(tmp, this.file);
    fs.chmodSync(this.file, 0o600);
  }
  load() {
    if (!this.exists()) return null;
    if (!this.key) { const e = new Error('TG_SESSION_KEY belum diisi'); e.code = 'needs_config'; throw e; }
    let obj;
    try { obj = JSON.parse(fs.readFileSync(this.file, 'utf8')); }
    catch { const e = new Error('session.enc rusak (bukan JSON valid)'); e.code = 'session_corrupt'; throw e; }
    if (!obj || obj.v !== 1 || !obj.iv || !obj.tag || !obj.data) {
      const e = new Error('session.enc format tidak dikenal'); e.code = 'session_corrupt'; throw e;
    }
    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', this.key, Buffer.from(obj.iv, 'base64'));
      decipher.setAuthTag(Buffer.from(obj.tag, 'base64'));
      return Buffer.concat([decipher.update(Buffer.from(obj.data, 'base64')), decipher.final()]).toString('utf8');
    } catch {
      const e = new Error('session.enc tidak bisa didekripsi (kunci salah atau file diubah)');
      e.code = 'session_decrypt_failed';
      throw e;
    }
  }
  remove() {
    try { fs.unlinkSync(this.file); return true; }
    catch (e) { if (e.code === 'ENOENT') return false; throw e; }
  }
}
module.exports = { SessionStore, parseKey };
