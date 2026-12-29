'use strict';
const crypto = require('crypto');
// Tanda tangan webhook HMAC-SHA256 atas "timestamp.rawBody" (pola WA Gateway).
function signWebhook(secret, rawBody, timestamp = Math.floor(Date.now() / 1000)) {
  const sig = crypto.createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
  return { timestamp, signature: `v1=${sig}` };
}
function verifyWebhook(secret, rawBody, timestamp, signature, toleranceSec = 300) {
  if (!secret || !timestamp || !signature) return false;
  const now = Math.floor(Date.now() / 1000);
  if (Math.abs(now - Number(timestamp)) > toleranceSec) return false;
  const expected = signWebhook(secret, rawBody, Number(timestamp)).signature;
  const a = Buffer.from(expected), b = Buffer.from(String(signature));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
module.exports = { signWebhook, verifyWebhook };
