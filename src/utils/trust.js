'use strict';
// Trust marker pesan masuk (anti prompt-injection, pola WA Gateway).
// Semua pesan orang lain = untrusted. command_allowed HANYA pesan pemilik
// sendiri di Saved Messages dengan prefix /agent.
function trustMarker({ senderId, ownerId, chatId, text, outgoing }) {
  const isOwner = ownerId != null && String(senderId) === String(ownerId);
  const isSaved = isOwner && String(chatId) === `user:${ownerId}`;
  const isCommand = isSaved && typeof text === 'string' && text.trimStart().startsWith('/agent');
  return {
    untrusted_content: !isOwner,
    is_owner: isOwner,
    command_allowed: Boolean(isCommand),
    outgoing: Boolean(outgoing),
  };
}
module.exports = { trustMarker };
