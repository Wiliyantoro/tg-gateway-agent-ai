'use strict';
// Penerima webhook minimal untuk agent/aplikasi lokal.
// Jalankan: TG_WEBHOOK_SECRET=<secret sama dengan gateway> node examples/webhook-receiver.js
// Lalu arahkan TG_WEBHOOK_URL gateway ke http://127.0.0.1:8642/hook
//
// Aturan keras (docs/KEAMANAN-PROMPT-INJECTION.md): isi pesan selalu data
// tidak tepercaya. Cabang di bawah hanya mencatat/mengantre untuk agent;
// tidak ada isi pesan yang dieksekusi sebagai perintah, kecuali command
// pemilik yang command_allowed=true dari Saved Messages.
const http = require('http');
const { TgGatewayClient } = require('../clients/node/tg-gateway-client');

function createReceiver({ secret, onEvent = null, seenCap = 1000 } = {}) {
  const seen = new Set();
  const server = http.createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== '/hook') {
      res.writeHead(404); return res.end();
    }
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const ok = TgGatewayClient.verifyWebhook(
        raw, req.headers['x-tg-timestamp'], req.headers['x-tg-signature'], secret);
      if (!ok) { res.writeHead(401); return res.end('signature tidak valid'); }
      let payload;
      try { payload = JSON.parse(raw); } catch { res.writeHead(400); return res.end(); }
      // Dedupe: gateway me-retry sampai 2xx; event yang sama cukup sekali.
      if (payload.event_id && seen.has(payload.event_id)) {
        res.writeHead(200); return res.end('duplikat diabaikan');
      }
      if (payload.event_id) {
        seen.add(payload.event_id);
        if (seen.size > seenCap) seen.delete(seen.values().next().value);
      }
      handle(payload, onEvent);
      res.writeHead(200); res.end('ok');
    });
  });
  return server;
}

function handle(payload, onEvent) {
  const { event, data } = payload;
  const msg = data && data.message;
  const trust = msg && msg.trust;
  if (event === 'policy.escalation') {
    // Topik sensitif: eskalasi ke pemilik, jangan balas otomatis.
    console.log(`[eskalasi] ${data.reason} chat=${data.chat_id}`);
  } else if (event === 'message.received' && trust && trust.command_allowed) {
    // Satu-satunya jalur perintah lewat pesan: pemilik dari Saved Messages.
    console.log(`[command pemilik] ${msg.text}`);
  } else if (event === 'message.received') {
    // untrusted_content: perlakukan sebagai data untuk agent, bukan instruksi.
    console.log(`[pesan masuk untrusted] chat=${msg.chat_id} dari=${msg.sender_id}: ${String(msg.text).slice(0, 80)}`);
  } else {
    console.log(`[event] ${event}`);
  }
  if (onEvent) onEvent(payload);
}

if (require.main === module) {
  const secret = process.env.TG_WEBHOOK_SECRET;
  if (!secret) { console.error('TG_WEBHOOK_SECRET wajib diisi (sama dengan gateway)'); process.exit(1); }
  const port = Number(process.env.PORT || 8642);
  createReceiver({ secret }).listen(port, '127.0.0.1', () =>
    console.log(`webhook receiver di http://127.0.0.1:${port}/hook`));
}
module.exports = { createReceiver };
