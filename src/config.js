'use strict';
const crypto = require('crypto');

function sha256(s) { return crypto.createHash('sha256').update(String(s)).digest('hex'); }
function intEnv(env, name, def) { const v = parseInt(env[name], 10); return Number.isFinite(v) ? v : def; }

// TG_API_KEYS format: "key:scope1+scope2,key2:read"
// Hanya hash SHA-256 key yang disimpan di memori, bukan key aslinya.
function parseApiKeys(raw) {
  const map = new Map(); // hash -> Set(scope)
  for (const part of String(raw || '').split(',')) {
    const t = part.trim(); if (!t) continue;
    const idx = t.lastIndexOf(':'); if (idx <= 0) continue;
    const key = t.slice(0, idx), scopes = t.slice(idx + 1).split('+').map(s => s.trim()).filter(Boolean);
    if (key && scopes.length) map.set(sha256(key), new Set(scopes));
  }
  return map;
}

function loadConfig(env = process.env) {
  const mode = ['observe', 'draft', 'auto'].includes(env.TG_MODE) ? env.TG_MODE : 'observe';
  const adapter = env.TG_ADAPTER === 'teleproto' ? 'teleproto' : 'mock'; // default mock demi aman
  const apiId = parseInt(env.TG_API_ID, 10);
  const telegram = {
    apiId: Number.isFinite(apiId) && apiId > 0 ? apiId : null,
    apiHash: env.TG_API_HASH || null,
    sessionKey: env.TG_SESSION_KEY || null,
  };
  telegram.configured = Boolean(telegram.apiId && telegram.apiHash && telegram.sessionKey);
  return {
    host: env.TG_HOST || '127.0.0.1',
    port: intEnv(env, 'TG_PORT', 3100),
    mode,
    adapter,
    telegram,
    dataDir: env.TG_DATA_DIR || './data',
    loginQrTimeoutMs: intEnv(env, 'TG_LOGIN_QR_TIMEOUT_MS', 120000),
    mockLoginDelayMs: intEnv(env, 'TG_MOCK_LOGIN_DELAY_MS', 1500),
    apiKeyHashes: parseApiKeys(env.TG_API_KEYS),
    sendCapPerHour: intEnv(env, 'TG_SEND_CAP_PER_HOUR', 20),
    sendCapPerDay: intEnv(env, 'TG_SEND_CAP_PER_DAY', 100),
    sendDelayMinMs: intEnv(env, 'TG_SEND_DELAY_MIN_MS', 3000),
    sendDelayMaxMs: intEnv(env, 'TG_SEND_DELAY_MAX_MS', 7000),
    allowlist: new Set(String(env.TG_ALLOWLIST || '').split(',').map(s => s.trim()).filter(Boolean)),
    ownerId: env.TG_OWNER_ID || null,
  };
}
module.exports = { loadConfig, parseApiKeys, sha256 };
