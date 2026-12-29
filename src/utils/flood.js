'use strict';
// Classifier error MTProto -> keputusan operasional.
// FLOOD_WAIT_X: pause queue X detik. SLOWMODE_WAIT_X: pause chat itu saja.
// PEER_FLOOD: quarantine kirim 24 jam. AUTH_KEY_DUPLICATED: stop total.
function classifyFloodError(err) {
  const msg = String((err && (err.errorMessage || err.message)) || err || '');
  let m = msg.match(/FLOOD_(?:PREMIUM_)?WAIT_(\d+)/);
  if (m) return { type: 'flood_wait', action: 'pause_queue', waitSeconds: parseInt(m[1], 10) };
  m = msg.match(/SLOWMODE_WAIT_(\d+)/);
  if (m) return { type: 'slowmode_wait', action: 'pause_chat', waitSeconds: parseInt(m[1], 10) };
  if (/PEER_FLOOD/.test(msg)) return { type: 'peer_flood', action: 'quarantine', waitSeconds: 24 * 3600 };
  if (/AUTH_KEY_DUPLICATED/.test(msg)) return { type: 'auth_key_duplicated', action: 'stop', waitSeconds: null };
  if (err && Number.isFinite(err.seconds)) return { type: 'flood_wait', action: 'pause_queue', waitSeconds: err.seconds };
  return { type: 'unknown', action: 'fail', waitSeconds: null };
}
module.exports = { classifyFloodError };
