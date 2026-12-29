#!/usr/bin/env node
'use strict';
// CLI login QR lokal untuk pemilik/agent di mesin gateway (Armbian).
// Password 2FA hanya diminta di sini, tersembunyi, tidak lewat API/chat.
// Pakai: TG_ADAPTER=teleproto TG_API_ID=... TG_API_HASH=... TG_SESSION_KEY=... node scripts/login-qr.js
const readline = require('readline');
const { loadConfig } = require('../src/config');
const { SessionStore } = require('../src/core/session-store');
const { InstanceLock } = require('../src/core/instance-lock');
const { TeleprotoAdapter } = require('../src/adapters/teleproto');

function promptHidden(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const onData = (char) => {
      if (char === '\n' || char === '\r' || char === '\u0004') {
        process.stdin.removeListener('data', onData);
      } else {
        process.stdout.clearLine(0);
        process.stdout.cursorTo(0);
        process.stdout.write(question);
      }
    };
    process.stdin.on('data', onData);
    rl.question(question, (answer) => { rl.close(); process.stdout.write('\n'); resolve(answer); });
  });
}

async function main() {
  const config = loadConfig();
  config.adapter = 'teleproto';
  if (!config.telegram.configured) {
    console.error('TG_API_ID, TG_API_HASH, dan TG_SESSION_KEY wajib lengkap (lihat README).');
    process.exit(1);
  }
  const lock = new InstanceLock(config.dataDir);
  try { lock.acquire(); }
  catch (e) {
    console.error(`${e.message}\nMatikan gateway dulu sebelum login CLI, supaya tidak dua instance.`);
    process.exit(1);
  }
  try {
    const sessionStore = new SessionStore({ dataDir: config.dataDir, key: config.telegram.sessionKey });
    const adapter = new TeleprotoAdapter({ config, sessionStore });
    const r = await adapter.loginQr({
      passwordProvider: async (hint) => promptHidden(`Password 2FA${hint ? ` (hint: ${hint})` : ''}: `),
    });
    if (r.qr_url) {
      console.log('Scan QR ini dari aplikasi Telegram di HP (Settings > Devices > Link Desktop Device):');
      console.log(r.qr_url);
      try {
        const QRCode = require('qrcode');
        console.log(await QRCode.toString(r.qr_url, { type: 'terminal', small: true }));
      } catch { /* teks tg:// di atas cukup */ }
      console.log('Menunggu scan...');
    }
    // Tunggu proses background selesai.
    while (adapter.state === 'qr_pending') {
      await new Promise(res => setTimeout(res, 500));
    }
    const s = await adapter.status();
    console.log(`state=${s.state}${s.me ? ` me=@${s.me.username || s.me.id}` : ''}`);
    if (s.state !== 'connected') process.exitCode = 1;
    await adapter.disconnect();
  } finally {
    lock.release();
  }
}
main().catch((e) => { console.error(e.message); process.exit(1); });
