'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// Backup/restore data gateway: session.enc, policy.json, drafts.json,
// agent-keys.json bila ada, media opsional. Folder tujuan mode 700,
// manifest.json berisi checksum SHA-256 tiap file. Backup berisi
// kredensial sesi: simpan lokal saja, jangan kirim ke mana pun.
const CORE_FILES = ['session.enc', 'policy.json', 'drafts.json', 'agent-keys.json'];

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}
function listFiles(dir, base = dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full, base));
    else if (entry.isFile()) out.push(path.relative(base, full));
  }
  return out;
}

function createBackup({ dataDir, destDir, includeMedia = false, now = new Date() }) {
  if (!fs.existsSync(dataDir)) { const e = new Error(`dataDir tidak ada: ${dataDir}`); e.code = 'data_not_found'; throw e; }
  const stamp = now.toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const dest = destDir || path.join(path.dirname(path.resolve(dataDir)), `tg-gateway-backup-${stamp}`);
  if (fs.existsSync(dest) && fs.readdirSync(dest).length) {
    const e = new Error(`folder backup sudah ada dan tidak kosong: ${dest}`); e.code = 'backup_exists'; throw e;
  }
  fs.mkdirSync(dest, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(dest, 0o700); } catch { /* abaikan */ }
  const files = [];
  for (const name of CORE_FILES) {
    const src = path.join(dataDir, name);
    if (fs.existsSync(src)) files.push(name);
  }
  if (includeMedia) {
    for (const rel of listFiles(path.join(dataDir, 'media'), dataDir)) files.push(rel);
  }
  const manifest = { created_at: now.toISOString(), include_media: Boolean(includeMedia), files: {} };
  for (const rel of files) {
    const src = path.join(dataDir, rel);
    const dst = path.join(dest, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true, mode: 0o700 });
    fs.copyFileSync(src, dst);
    try { fs.chmodSync(dst, 0o600); } catch { /* abaikan */ }
    manifest.files[rel] = { sha256: sha256File(src), size: fs.statSync(src).size };
  }
  fs.writeFileSync(path.join(dest, 'manifest.json'), JSON.stringify(manifest, null, 2), { mode: 0o600 });
  return { dest, files: Object.keys(manifest.files), manifest };
}

function restoreBackup({ backupDir, dataDir, force = false }) {
  const manifestPath = path.join(backupDir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) { const e = new Error('manifest.json tidak ditemukan di folder backup'); e.code = 'manifest_not_found'; throw e; }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const names = Object.keys(manifest.files || {});
  // Verifikasi checksum dulu sebelum menyentuh data tujuan.
  for (const rel of names) {
    const src = path.join(backupDir, rel);
    if (!fs.existsSync(src)) { const e = new Error(`file backup hilang: ${rel}`); e.code = 'backup_corrupt'; throw e; }
    if (sha256File(src) !== manifest.files[rel].sha256) {
      const e = new Error(`checksum tidak cocok: ${rel}`); e.code = 'checksum_mismatch'; throw e;
    }
    // Tolak path traversal di manifest.
    const resolved = path.resolve(dataDir, rel);
    if (!resolved.startsWith(path.resolve(dataDir) + path.sep)) {
      const e = new Error(`path manifest tidak aman: ${rel}`); e.code = 'backup_corrupt'; throw e;
    }
  }
  const existing = names.filter(rel => fs.existsSync(path.join(dataDir, rel)));
  if (existing.length && !force) {
    const e = new Error(`restore akan menimpa ${existing.length} file (${existing.join(', ')}); pakai --force bila yakin`);
    e.code = 'restore_would_overwrite'; throw e;
  }
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  for (const rel of names) {
    const dst = path.join(dataDir, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true, mode: 0o700 });
    fs.copyFileSync(path.join(backupDir, rel), dst);
    try { fs.chmodSync(dst, 0o600); } catch { /* abaikan */ }
  }
  return { restored: names, dataDir };
}

module.exports = { createBackup, restoreBackup, CORE_FILES };
