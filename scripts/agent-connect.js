#!/usr/bin/env node
'use strict';
// Helper satu perintah untuk AI agent menyambungkan gateway ke akun pemilik.
// Pola sama whatsapp-gateway-agent-ai: agent menjalankan, pemilik scan QR.
//
// Env:
//   TG_GATEWAY_URL   default http://127.0.0.1:3100
//   TG_ADMIN_KEY     API key scope admin. Bila kosong, dibaca dari file
//                    data/agent-keys.json {"admin_key":"..."} mode 0600
//                    (path bisa diganti TG_AGENT_KEYS_FILE). Gateway ini
//                    tidak punya endpoint bootstrap key: key dibuat pemilik
//                    lewat TG_API_KEYS di .env gateway.
// Argumen: --qr <path> (default qr.png) --timeout <detik> (default 180)
//
// Keluaran mesin: STATUS=connected|needs_config|needs_2fa|timeout|unreachable
// dan QR_SAVED=<path>. API key/secret/session tidak pernah dicetak.
const fs = require('fs');
const path = require('path');

function parseArgs(argv) {
  const args = { qr: 'qr.png', timeoutSec: 180, pollMs: 2000 };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--qr') args.qr = argv[++i];
    else if (argv[i] === '--timeout') args.timeoutSec = Number(argv[++i]);
    else if (argv[i] === '--poll-ms') args.pollMs = Number(argv[++i]);
  }
  if (!Number.isFinite(args.timeoutSec) || args.timeoutSec <= 0) args.timeoutSec = 180;
  if (!Number.isFinite(args.pollMs) || args.pollMs < 50) args.pollMs = 2000;
  return args;
}

function loadAdminKey(env = process.env) {
  if (env.TG_ADMIN_KEY) return env.TG_ADMIN_KEY;
  const file = env.TG_AGENT_KEYS_FILE || path.join(process.cwd(), 'data', 'agent-keys.json');
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed.admin_key || parsed.adminKey || null;
  } catch { return null; }
}

async function api(base, key, method, p) {
  const res = await fetch(base + p, {
    method,
    headers: key ? { 'X-API-Key': key } : {},
    signal: AbortSignal.timeout(10000),
  });
  let body = null;
  try { body = await res.json(); } catch { /* badan kosong */ }
  return { status: res.status, body };
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const base = (process.env.TG_GATEWAY_URL || 'http://127.0.0.1:3100').replace(/\/$/, '');
  const key = loadAdminKey();
  if (!key) {
    console.log('STATUS=no_admin_key');
    console.error('TG_ADMIN_KEY kosong dan data/agent-keys.json tidak ada/tidak valid. ' +
      'Isi key scope admin dari TG_API_KEYS gateway lewat env atau file mode 0600 itu; jangan kirim key lewat chat.');
    process.exit(2);
  }

  let health;
  try {
    health = await api(base, null, 'GET', '/health');
  } catch {
    console.log('STATUS=unreachable');
    console.error(`gateway tidak menjawab di ${base}. Pastikan service jalan (systemctl status tg-gateway).`);
    process.exit(2);
  }
  const state = health.body && health.body.state;
  if (state === 'connected') { console.log('STATUS=connected'); return; }
  if (state === 'needs_config') {
    console.log('STATUS=needs_config');
    console.error('Konfigurasi teleproto belum lengkap (TG_API_ID/TG_API_HASH/TG_SESSION_KEY). ' +
      'Lengkapi .env gateway mode 600 di mesin itu, restart, lalu jalankan lagi.');
    process.exit(3);
  }
  if (state === 'needs_2fa') {
    console.log('STATUS=needs_2fa');
    console.error('Akun memakai password 2FA. Password tidak lewat API/chat: matikan gateway, ' +
      'jalankan `npm run login:qr` lokal di mesin gateway, scan QR, ketik password di prompt tersembunyi.');
    process.exit(4);
  }

  const deadline = Date.now() + args.timeoutSec * 1000;
  let qrExpiresAt = 0;
  async function requestQr() {
    const r = await api(base, key, 'POST', '/session/login/qr');
    if (r.status !== 200) {
      const code = r.body && r.body.error && r.body.error.code;
      console.log(`STATUS=${code || 'login_failed'}`);
      console.error(`POST /session/login/qr gagal HTTP ${r.status}${code ? ` (${code})` : ''}.`);
      process.exit(3);
    }
    if (r.body.state === 'connected') return 'connected';
    if (r.body.qr_data_url) {
      const b64 = String(r.body.qr_data_url).replace(/^data:image\/png;base64,/, '');
      const out = path.resolve(args.qr);
      fs.writeFileSync(out, Buffer.from(b64, 'base64'), { mode: 0o600 });
      console.log(`QR_SAVED=${out}`);
      console.error('Minta pemilik scan QR itu dari aplikasi Telegram: Settings > Devices > Link Desktop Device.');
    }
    qrExpiresAt = r.body.expires_at || 0;
    return r.body.state;
  }

  if (await requestQr() === 'connected') { console.log('STATUS=connected'); return; }

  while (Date.now() < deadline) {
    await sleep(Math.min(args.pollMs, Math.max(50, deadline - Date.now())));
    let st;
    try { st = await api(base, key, 'GET', '/session/login/status'); }
    catch { continue; }
    const s = st.body && st.body.state;
    if (s === 'connected') { console.log('STATUS=connected'); return; }
    if (s === 'needs_2fa') {
      console.log('STATUS=needs_2fa');
      console.error('Akun memakai password 2FA. Password tidak lewat API/chat: matikan gateway, ' +
        'jalankan `npm run login:qr` lokal di mesin gateway, scan QR, ketik password di prompt tersembunyi.');
      process.exit(4);
    }
    if (s === 'error') { console.log('STATUS=error'); process.exit(3); }
    // QR kedaluwarsa tapi belum discan: minta QR baru, timpa file yang sama.
    if (s === 'qr_pending' && qrExpiresAt && Date.now() > qrExpiresAt && Date.now() < deadline) {
      if (await requestQr() === 'connected') { console.log('STATUS=connected'); return; }
    }
  }

  // Timeout rapi: batalkan login yang menggantung supaya tidak ada QR yatim.
  try { await api(base, key, 'POST', '/session/login/cancel'); } catch { /* abaikan */ }
  console.log('STATUS=timeout');
  console.error(`Belum connected dalam ${args.timeoutSec} detik. Jalankan lagi untuk QR baru.`);
  process.exit(5);
}

if (require.main === module) {
  main().catch((e) => { console.log('STATUS=error'); console.error(e.message); process.exit(3); });
}
module.exports = { parseArgs, loadAdminKey };
