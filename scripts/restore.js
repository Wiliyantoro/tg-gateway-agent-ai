'use strict';
// Restore backup gateway. Verifikasi checksum manifest dulu; menolak
// menimpa file yang ada tanpa --force. Matikan gateway sebelum restore.
// Pakai: node scripts/restore.js <folder-backup> [--data-dir ./data] [--force]
const { restoreBackup } = require('../src/core/backup');

function arg(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : null;
}
const backupDir = process.argv[2];
if (!backupDir || backupDir.startsWith('--')) {
  console.error('pakai: node scripts/restore.js <folder-backup> [--data-dir ./data] [--force]');
  process.exit(2);
}
try {
  const dataDir = arg('--data-dir') || process.env.TG_DATA_DIR || './data';
  const r = restoreBackup({ backupDir, dataDir, force: process.argv.includes('--force') });
  console.log(`RESTORE_OK files=${r.restored.length} data=${r.dataDir}`);
} catch (e) {
  console.error(`RESTORE_GAGAL ${e.code || 'error'}: ${e.message}`);
  process.exit(1);
}
