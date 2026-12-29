'use strict';
const fs = require('fs');
const path = require('path');

// Satu instance saja: session yang sama jalan di dua proses memicu
// AUTH_KEY_DUPLICATED dan sesi mati. Lock file berisi pid; lock basi
// (pid sudah mati) diambil alih.
function pidAlive(pid) {
  if (!pid || pid === process.pid) return pid === process.pid;
  try { process.kill(pid, 0); return true; }
  catch (e) { return e.code === 'EPERM'; }
}

class InstanceLock {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.file = path.join(dataDir, 'gateway.lock');
    this.held = false;
  }
  acquire() {
    fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const fd = fs.openSync(this.file, 'wx', 0o600);
        fs.writeSync(fd, String(process.pid));
        fs.closeSync(fd);
        this.held = true;
        return true;
      } catch (e) {
        if (e.code !== 'EEXIST') throw e;
        let pid = NaN;
        try { pid = parseInt(fs.readFileSync(this.file, 'utf8').trim(), 10); } catch { /* abaikan */ }
        if (pidAlive(pid)) {
          const err = new Error(`gateway lain sudah jalan (pid ${pid}); satu session hanya boleh satu instance`);
          err.code = 'instance_locked';
          err.pid = pid;
          throw err;
        }
        // Lock basi: pid mati / isi rusak -> hapus, coba lagi.
        try { fs.unlinkSync(this.file); } catch { /* balapan, loop akan menilai ulang */ }
      }
    }
    const err = new Error('gagal mengambil instance lock');
    err.code = 'instance_locked';
    throw err;
  }
  release() {
    if (!this.held) return;
    this.held = false;
    try {
      const pid = parseInt(fs.readFileSync(this.file, 'utf8').trim(), 10);
      if (pid === process.pid) fs.unlinkSync(this.file);
    } catch { /* sudah hilang */ }
  }
}
module.exports = { InstanceLock, pidAlive };
