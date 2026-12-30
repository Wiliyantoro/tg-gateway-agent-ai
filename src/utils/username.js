'use strict';
// Username Telegram: 5-32 karakter, diawali huruf, lalu huruf/angka/underscore.
const USERNAME_RE = /^[a-z][a-z0-9_]{4,31}$/i;
// Terima '@hasanprog99' atau 'hasanprog99' -> 'hasanprog99' (lowercase).
// Format salah -> null.
function normalizeUsername(input) {
  if (typeof input !== 'string') return null;
  const bare = input.trim().replace(/^@/, '');
  return USERNAME_RE.test(bare) ? bare.toLowerCase() : null;
}
// Referensi chat berupa username wajib berawalan '@' supaya tidak tertukar
// dengan chat_id numerik / teks bebas.
function isUsernameRef(ref) {
  return typeof ref === 'string' && ref.startsWith('@') && normalizeUsername(ref) !== null;
}
function invalidUsernameError(input) {
  const e = new Error(`format username tidak valid: ${String(input)} (5-32 karakter, diawali huruf, huruf/angka/underscore)`);
  e.code = 'invalid_username';
  return e;
}
function chatNotFoundError(ref) {
  const e = new Error(`chat ${ref} tidak dikenal; resolve username dulu lewat POST /chats/resolve {"username":"@nama"} atau naikkan limit GET /chats`);
  e.code = 'chat_not_found';
  return e;
}
module.exports = { USERNAME_RE, normalizeUsername, isUsernameRef, invalidUsernameError, chatNotFoundError };
