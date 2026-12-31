# tg-gateway-agent-ai

Gateway MTProto userbot ringan agar AI agent (Hermes/Jarvis, Muse) bisa
menangani akun Telegram pemilik sendiri: membaca dan membalas pesan sebagai
akun pemilik, tanpa Bot API dan tanpa menjalankan aplikasi resmi/Telegram
Web yang berat di server kecil (Armbian). Pola mengikuti
whatsapp-gateway-agent-ai. Desain lengkap: `docs/DESAIN.md`.

> Judul aplikasi sengaja tidak memakai kata "Telegram" sesuai API Terms of
> Service Telegram. Aplikasi ini memakai Telegram API.

## Status: resolve username + dialog limit — versi 0.6.0

Login QR teleproto + session terenkripsi (PR 2), webhook dispatcher
HMAC + policy observe/draft/auto + draft approval + owner command
(PR 3), helper agent-connect + runbook + client PHP/Python/Node
(PR 4), kini ditambah port default **3200** (3000 WA Gateway, 3100
relay Kantor AI di Armbian pemilik), event webhook
edited/deleted/reaction/read, CI, media masuk/keluar
(foto/dokumen/voice/lokasi/polling), aksi edit/hapus/forward/reaksi/
pin/arsip/bisu/cari/terjadwal, dashboard + metrik, backup-restore
bermanifest checksum, skill agent, dan panduan pengguna (PR 5).
Versi 0.5.1 memperbaiki **rich message** (mis. jawaban final bot
Hermes): teks dibaca dari `richText`/`richMarkdown` teleproto dan
ditandai `rich: true` (+ `rich_markdown`), termasuk ambil konten
penuh via `fetchRichMessage()` bila terpotong.
Versi 0.6.0 menambah **resolve username**: `POST /chats/resolve`
`{"username":"@nama"}` membuka DM lama di luar dialog teratas
(termasuk yang bukan kontak) dan mengembalikan `chat_id` untuk
history/search/send; history/search/send juga menerima `@username`
langsung sebagai chat_id. `GET /chats` limit bisa dinaikkan sampai
500 dan menerima `include_archived=1` (default tanpa arsip).
Entity tak dikenal kini 404 `chat_not_found` dengan saran resolve,
bukan 500. Teruji dummy; verifikasi live menunggu deploy.
Store chat masih in-memory; sql.js ditunda.

Panduan: `docs/PANDUAN-PENGGUNA.md` (pemilik), `docs/AGENT-RUNBOOK.md`
(agent memasang di Armbian), `skills/telegram-gateway/SKILL.md`
(skill agent), `docs/INTEGRASI-APP.md` (aplikasi memakai gateway +
client `clients/php|python|node`), aturan resmi
`docs/KEAMANAN-PROMPT-INJECTION.md` dan `docs/ATURAN-ANTI-SPAM.md`,
contoh penerima webhook `examples/webhook-receiver.js`.

Default `TG_ADAPTER=mock` (dummy) demi aman. Aktifkan akun asli hanya
dengan `TG_ADAPTER=teleproto` plus konfigurasi lengkap di bawah.

Sudah ada sejak PR 1:
- REST API localhost + API key berscope (read/send/admin), key hanya
  disimpan sebagai hash SHA-256 di memori.
- Policy engine: mode observe/draft/auto, allowlist, topik sensitif
  (uang/OTP/data pribadi/janji) dieskalasi, human takeover pause,
  cold DM non-kontak ditolak, cap kirim 20/jam dan 100/hari.
- Send queue serial dengan jeda 3–7 detik, pause saat FLOOD_WAIT,
  quarantine PEER_FLOOD, stop AUTH_KEY_DUPLICATED, kill switch,
  idempotency key.
- Trust marker anti prompt-injection; webhook dispatcher HMAC-SHA256
  dengan retry backoff, dedupe event, dan anti-SSRF (loopback boleh
  untuk Hermes lokal, metadata/link-local selalu diblokir).
- **Tidak ada endpoint broadcast** (sengaja, anti-spam).

## Menjalankan

```bash
npm install
TG_API_KEYS="key-acak-panjang-milikmu:read+send+admin" npm start
# server di http://127.0.0.1:3200 (bind localhost saja)
```

Konfigurasi lewat env, lihat `.env.example`. Jangan commit `.env`.

## Login akun asli (teleproto)

1. Buat `api_id`/`api_hash` sendiri: buka https://my.telegram.org, login
   dengan nomor Telegram-mu, masuk **API development tools**, isi form
   aplikasi (judul tidak boleh mengandung kata "Telegram" kecuali diawali
   "Unofficial"). Satu nomor hanya bisa punya satu `api_id`.
   **`api_hash` adalah rahasia dan tidak bisa di-revoke** — simpan hanya
   di env file mode 600 di mesin gateway, jangan di repo/chat.
2. Generate kunci enkripsi session (tepat 32 byte):
   `openssl rand -base64 32` lalu isi `TG_SESSION_KEY`.
3. Isi env: `TG_ADAPTER=teleproto`, `TG_API_ID`, `TG_API_HASH`,
   `TG_SESSION_KEY`, `TG_DATA_DIR=./data`, lalu `npm start`.
   Bila konfigurasi belum lengkap server tetap naik dengan state
   `needs_config` (health tetap ok) dan tidak mencoba login sendiri.
4. Login QR lewat API (scope admin): `POST /session/login/qr` membalas
   `qr_data_url` + `expires_at`; scan dari aplikasi Telegram di HP
   (Settings > Devices > Link Desktop Device). Pantau
   `GET /session/login/status` sampai `connected`.
5. Bila akun memakai password 2FA, state menjadi `needs_2fa`. Password
   **tidak pernah** lewat API/chat: matikan gateway lalu jalankan CLI
   lokal `npm run login:qr` di mesin gateway, scan QR, ketik password
   2FA di prompt tersembunyi.
6. Session tersimpan terenkripsi di `data/session.enc` (mode 600,
   direktori 0700). Session setara password akun: jangan dibagikan,
   jangan di-commit. Startup berikutnya connect memakai session itu;
   bila tidak valid state `needs_login` dan berhenti, tidak auto
   re-login dan tidak mengirim kode login sendiri.
7. **Satu instance saja.** Lock file `data/gateway.lock` mencegah dua
   proses memakai session yang sama (memicu `AUTH_KEY_DUPLICATED`, sesi
   mati). Jangan jalankan session yang sama di Armbian dan Altare.
8. Logout: `POST /session/logout` dengan `{ "confirm": true }` —
   disconnect, logout dari sisi Telegram, dan hapus `session.enc`.

## Helper agent-connect

Agent menyambungkan gateway dalam satu perintah (pemilik tinggal scan):

```bash
TG_ADMIN_KEY=<key scope admin> npm run agent:connect -- --qr qr.png --timeout 180
# QR_SAVED=/path/qr.png lalu STATUS=connected
```

Key juga bisa dari `data/agent-keys.json` mode 600
(`{"admin_key":"..."}`); gateway tidak punya endpoint bootstrap key,
key dibuat lewat `TG_API_KEYS`. Helper tidak pernah mencetak key/secret.
Detail pemasangan systemd di Armbian: `docs/AGENT-RUNBOOK.md`.

## API ringkas

Semua endpoint kecuali `/health` butuh header `X-API-Key`.
Chat ID format `user:<id>` | `chat:<id>` | `channel:<id>`.

| Method | Endpoint | Scope | Keterangan |
|---|---|---|---|
| GET | `/health` | - | status layanan |
| GET | `/session/status` | read | state sesi + `me` (id/username/nama, tanpa nomor telepon) |
| POST | `/session/login/qr` | admin | mulai login QR, balas `{state, qr_data_url, expires_at}` |
| GET | `/session/login/status` | read | state login (needs_config/needs_login/qr_pending/needs_2fa/connected/error) |
| POST | `/session/login/cancel` | admin | batalkan login QR |
| POST | `/session/logout` | admin | wajib `{confirm:true}`, hapus session terenkripsi |
| POST | `/session/pause` / `/session/resume` | admin | kill switch queue |
| GET | `/chats?limit=&include_archived=1` | read | daftar chat, limit cap 500, default tanpa arsip |
| POST | `/chats/resolve` | read | `{username:"@nama"}` -> chat_id (DM lama di luar dialog) |
| GET | `/chats/:id/history?limit=` | read | riwayat, limit cap 100; `:id` boleh `@username` |
| POST | `/messages` | send | `{chat_id, text, reply_to?, idempotency_key}`; scope admin=manual, scope send=agent ikut mode |
| POST | `/chats/:id/read` | send | tandai dibaca |
| POST | `/chats/:id/typing` | send | indikator mengetik |
| GET | `/contacts?search=` | read | cari kontak |
| GET | `/policy` | read | mode, allowlist, jam aktif, takeover |
| PUT | `/policy` | admin | ubah mode/allowlist/active_hours (persist) |
| GET | `/webhook/status` | read | status dispatcher (tanpa secret) |
| GET | `/drafts?status=` | read | daftar draft balasan |
| POST | `/drafts/:id/approve` | admin | kirim draft lewat queue |
| POST | `/drafts/:id/reject` | admin | tolak draft |
| POST | `/dev/simulate-message` | admin | suntik pesan dummy, hanya adapter mock |

Error berbentuk `{ "error": { "code": "...", "message": "..." } }`.

## Webhook dan mode auto-reply

Isi `TG_WEBHOOK_URL` + `TG_WEBHOOK_SECRET` untuk meneruskan event ke
agent (mis. Hermes lokal `http://127.0.0.1:8642/hook`). Loopback
diizinkan; private LAN hanya bila `TG_WEBHOOK_ALLOW_PRIVATE=1`;
metadata/link-local selalu diblokir dan redirect tidak diikuti.
Event: `message.received`, `message.sent`, `session.state`,
`flood.wait`, `peer_flood.quarantine`, `policy.escalation`,
`draft.created`. Payload:

```json
{
  "event_id": "uuid",
  "event": "message.received",
  "timestamp": "2026-12-29T12:00:00.000Z",
  "data": { "message": { "chat_id": "user:111", "text": "halo",
    "trust": { "untrusted_content": true, "is_owner": false,
               "command_allowed": false, "outgoing": false } } }
}
```

Header `X-TG-Timestamp` + `X-TG-Signature: v1=<hmac-sha256>` atas
`timestamp.rawBody`. Verifikasi di penerima (Node):

```js
const crypto = require('crypto');
function valid(secret, rawBody, ts, sig) {
  if (Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false;
  const expected = 'v1=' + crypto.createHmac('sha256', secret)
    .update(`${ts}.${rawBody}`).digest('hex');
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(sig));
}
```

Mode runtime (`TG_MODE`, bisa diubah `PUT /policy` dan persist ke
`data/policy.json`):

- `observe`: agent (scope send) tidak bisa kirim, 403 `mode_observe`.
- `draft`: kiriman agent jadi draft, balas 202; pemilik approve/reject
  lewat `/drafts/:id/approve|reject`; draft kedaluwarsa 24 jam.
- `auto`: agent hanya kirim ke `TG_AUTO_ALLOWLIST` pada jam aktif
  (`TG_ACTIVE_HOURS`, `TG_TIMEZONE`), tanpa human takeover, cooldown
  60 detik dan maks 10 balasan/chat/jam. Topik sensitif selalu
  dieskalasi (`policy.escalation`), tidak auto-dibalas.
- Scope admin = pemilik manual: boleh kirim di mode apa pun, tetap
  kena cap global, cold DM, dan kill switch.

Owner command dari Saved Messages: `/agent status`, `/agent pause`,
`/agent resume`, `/agent mode observe|draft|auto`. Command dari chat
lain diabaikan.

## Aturan keamanan

- Bind hanya `127.0.0.1`; jangan ekspos ke publik.
- API key acak panjang, simpan di env file mode 600, jangan di repo/chat.
- Pesan orang lain selalu `untrusted_content`; perintah agent hanya sah
  dari Saved Messages pemilik dengan prefix `/agent`.
- Aksi sensitif wajib konfirmasi pemilik; rahasia tidak pernah lewat chat.
- Patuhi aturan Telegram: `api_id` sendiri, tanpa spam/flooding, tanpa
  ghost mode, data Telegram tidak untuk training AI.
- Session hasil login setara password akun: terenkripsi AES-256-GCM,
  file mode 600, satu instance saja (instance lock).
- Password 2FA hanya lewat CLI lokal `scripts/login-qr.js`, tidak pernah
  lewat API/chat.

## Test

```bash
npm test   # node:test, unit + integrasi HTTP dummy
```

Test seluruhnya dummy/fake client, bukan bukti terhubung ke Telegram asli.
Login live pertama tetap harus diverifikasi pemilik dengan akunnya sendiri.

## Lisensi

Copyright (C) 2026 Ketut Wiliyantoro

Proyek ini dilisensikan di bawah GNU Affero General Public License
versi 3 (AGPL-3.0). Teks lengkapnya ada di file [LICENSE](LICENSE).

Artinya: bebas dipakai, diubah, disebarkan, dan dijual, termasuk untuk
keperluan komersial, tetapi versi ubahan yang disebarkan atau
dijalankan sebagai layanan jaringan wajib membuka kode sumbernya
dengan lisensi yang sama. Salinan lama yang diperoleh di bawah lisensi
MIT tetap berlaku MIT untuk salinan itu.

## PR 5: media, aksi, operasional

- Event webhook: `message.received`, `message.edited`,
  `message.deleted` (chat asal hanya diketahui untuk channel),
  `message.reaction`, `chat.read`, `message.sent`, `draft.created`,
  `policy.escalation`, `flood.wait`, `peer_flood.quarantine`,
  `session.state`. Semua dengan trust marker.
- Media masuk: metadata `media{kind,mime,size,file_name,caption}` di
  pesan; unduh otomatis ke `data/media` mode 600 bila
  `TG_MEDIA_DOWNLOAD=1` dan ukuran <= `TG_MEDIA_MAX_BYTES` (default
  10 MB); webhook menyertakan `media.path` relatif, bukan isi file.
- Kirim media: `POST /messages/media` `{chat_id, kind:
  photo|document|voice|location|poll, caption, file_base64|file_path
  (hanya di bawah data/media), file_name, mime, latitude, longitude,
  question, options}`. Policy mode sama seperti teks; draft media
  disimpan di `data/media/outgoing` dan terkirim saat approve.
- Aksi: `POST /messages/:id/edit|delete` (admin),
  `POST /messages/:id/forward|react` (send + policy),
  `POST /chats/:id/pin|unpin|archive|unarchive|mute|unmute` (admin;
  pin menerima `message_id` opsional untuk pin pesan),
  `GET /chats/:id/search?q=`, pesan terjadwal Telegram
  `POST /messages/schedule`, `GET /messages/scheduled?chat_id=`,
  `DELETE /messages/scheduled/:id?chat_id=` (admin).
- Operasional: `GET /metrics` (read), `GET /dashboard` (admin;
  `?key=` hanya untuk localhost, jangan ekspos publik),
  `npm run backup [-- --media]`, `npm run restore -- <folder>
  [--force]`. Draft juga bisa dikelola dari Saved Messages:
  `/agent drafts`, `/agent approve <id>`, `/agent reject <id>`.
