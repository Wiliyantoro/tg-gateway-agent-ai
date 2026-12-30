'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// Validasi + penyimpanan media PR 5. File hanya di bawah data/media,
// nama dibersihkan dari traversal, mode 0600.
const KINDS = ['photo', 'document', 'voice', 'location', 'poll'];
const MIME_ALLOW = {
  photo: ['image/jpeg', 'image/png', 'image/webp', 'image/gif'],
  voice: ['audio/ogg', 'audio/mpeg', 'audio/mp4', 'audio/wav', 'audio/x-wav'],
  document: null, // dokumen: mime umum diterima, ekstensi berbahaya ditolak di bawah
};
const BLOCKED_EXT = new Set(['exe', 'bat', 'cmd', 'com', 'scr', 'ps1', 'sh', 'msi', 'dll', 'jar']);
const EXT_BY_MIME = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif',
  'audio/ogg': 'ogg', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/wav': 'wav',
  'application/pdf': 'pdf', 'text/plain': 'txt', 'application/zip': 'zip',
  'video/mp4': 'mp4', 'application/octet-stream': 'bin',
};

function fail(code, message) { const e = new Error(message); e.code = code; return e; }
function safeFileName(name, fallback = 'media.bin') {
  const base = path.basename(String(name || '')).replace(/[^\w.\- ]+/g, '_').replace(/^\.+/, '').trim();
  return base && base !== '.' && base !== '..' ? base.slice(0, 120) : fallback;
}
function mediaDir(dataDir) { return path.join(dataDir, 'media'); }

// Path lokal kiriman hanya boleh di bawah data/media (anti traversal/SSRF file).
function resolveLocalMediaPath(dataDir, filePath) {
  const root = path.resolve(mediaDir(dataDir));
  const resolved = path.resolve(root, String(filePath).replace(/^media\//, ''));
  if (resolved !== root && !resolved.startsWith(root + path.sep))
    throw fail('invalid_file_path', 'file_path harus di bawah data/media');
  return resolved;
}

// Normalisasi payload POST /messages/media -> descriptor siap kirim/draft.
// Mengembalikan buffer untuk file (dari base64 atau file_path), atau
// parameter location/poll. Melempar error berkode untuk input invalid.
function normalizeMediaPayload(body, { dataDir, maxBytes }) {
  const kind = body && body.kind;
  if (!KINDS.includes(kind)) throw fail('invalid_media_kind', `kind harus ${KINDS.join('|')}`);
  const caption = body.caption != null ? String(body.caption) : (body.text != null ? String(body.text) : '');
  if (caption.length > 4096) throw fail('invalid_caption', 'caption maksimal 4096 karakter');
  const out = { kind, caption };

  if (kind === 'location') {
    const lat = Number(body.latitude), lon = Number(body.longitude);
    if (!Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lon) || lon < -180 || lon > 180)
      throw fail('invalid_location', 'latitude -90..90 dan longitude -180..180 wajib valid');
    return { ...out, latitude: lat, longitude: lon };
  }
  if (kind === 'poll') {
    const question = String(body.question || caption || '').trim();
    const options = Array.isArray(body.options) ? body.options.map(o => String(o).trim()).filter(Boolean) : [];
    if (!question || question.length > 300) throw fail('invalid_poll', 'question polling wajib, maks 300 karakter');
    if (options.length < 2 || options.length > 10 || options.some(o => o.length > 100))
      throw fail('invalid_poll', 'options polling 2-10 pilihan, tiap maks 100 karakter');
    return { ...out, caption: question, poll: { question, options } };
  }

  // photo/document/voice: file_base64 ATAU file_path lokal.
  let buffer = null;
  if (body.file_base64) {
    if (typeof body.file_base64 !== 'string') throw fail('invalid_media', 'file_base64 harus string');
    buffer = Buffer.from(body.file_base64, 'base64');
    if (!buffer.length) throw fail('invalid_media', 'file_base64 kosong/tidak valid');
  } else if (body.file_path) {
    const resolved = resolveLocalMediaPath(dataDir, body.file_path);
    let stat;
    try { stat = fs.statSync(resolved); } catch { throw fail('media_not_found', 'file_path tidak ditemukan di data/media'); }
    if (!stat.isFile()) throw fail('media_not_found', 'file_path bukan file');
    if (stat.size > maxBytes) throw fail('media_too_large', `media melebihi batas ${maxBytes} byte`);
    buffer = fs.readFileSync(resolved);
    out.file_path = path.relative(path.resolve(dataDir), resolved);
  } else {
    throw fail('invalid_media', 'file_base64 atau file_path wajib untuk kind file');
  }
  if (buffer.length > maxBytes) throw fail('media_too_large', `media melebihi batas ${maxBytes} byte`);

  const mime = body.mime ? String(body.mime).toLowerCase().split(';')[0].trim() : null;
  const allow = MIME_ALLOW[kind];
  if (mime && allow && !allow.includes(mime))
    throw fail('invalid_media_mime', `mime ${mime} tidak diizinkan untuk ${kind}`);
  const ext = EXT_BY_MIME[mime] || 'bin';
  const fileName = safeFileName(body.file_name, `${kind}.${ext}`);
  if (BLOCKED_EXT.has(path.extname(fileName).slice(1).toLowerCase()))
    throw fail('invalid_media_mime', 'ekstensi file berbahaya ditolak');
  return { ...out, buffer, size: buffer.length, mime, file_name: fileName };
}

// Simpan buffer media (masuk/unduhan atau draft keluar) ke data/media[/subdir].
// Mengembalikan path relatif terhadap dataDir.
function saveMediaBuffer(dataDir, buffer, fileName, subdir = '') {
  const dir = subdir ? path.join(mediaDir(dataDir), subdir) : mediaDir(dataDir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const safe = safeFileName(fileName);
  const unique = `${Date.now()}-${crypto.randomUUID().slice(0, 8)}-${safe}`;
  const full = path.join(dir, unique);
  fs.writeFileSync(full, buffer, { mode: 0o600 });
  try { fs.chmodSync(full, 0o600); } catch { /* abaikan */ }
  return path.relative(path.resolve(dataDir), full);
}

module.exports = { KINDS, safeFileName, mediaDir, resolveLocalMediaPath, normalizeMediaPayload, saveMediaBuffer };
