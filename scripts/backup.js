'use strict';
// Backup data gateway ke folder bertanggal mode 700 + manifest checksum.
// Berisi kredensial sesi: simpan lokal saja, jangan kirim ke mana pun.
// Pakai: node scripts/backup.js [--data-dir ./data] [--dest <folder>] [--media]
const path = require('path');
const { createBackup } = require('../src/core/backup');

function arg(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : null;
}
try {
  const dataDir = arg('--data-dir') || process.env.TG_DATA_DIR || './data';
  const destDir = arg('--dest') ? path.resolve(arg('--dest')) : null;
  const includeMedia = process.argv.includes('--media');
  const r = createBackup({ dataDir, destDir, includeMedia });
  console.log(`BACKUP_OK dest=${r.dest} files=${r.files.length} media=${includeMedia ? 'ya' : 'tidak'}`);
} catch (e) {
  console.error(`BACKUP_GAGAL ${e.code || 'error'}: ${e.message}`);
  process.exit(1);
}
