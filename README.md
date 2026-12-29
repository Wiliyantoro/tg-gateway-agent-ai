# tg-gateway-agent-ai

Gateway MTProto userbot ringan agar AI agent (Hermes/Jarvis, Muse) bisa
menangani akun Telegram pemilik sendiri: membaca dan membalas pesan sebagai
akun pemilik, tanpa Bot API dan tanpa menjalankan aplikasi resmi/Telegram
Web yang berat di server kecil (Armbian). Pola mengikuti
whatsapp-gateway-agent-ai. Desain lengkap: `docs/DESAIN.md`.

> Judul aplikasi sengaja tidak memakai kata "Telegram" sesuai API Terms of
> Service Telegram. Aplikasi ini memakai Telegram API.

## Status: PR 2 (login QR + session terenkripsi)

Adapter teleproto asli sudah ada: login QR, session StringSession
terenkripsi AES-256-GCM, state machine sesi, instance lock, dan CLI login
lokal untuk 2FA. **Namun login ke akun asli belum teruji live** — semua
test PR 2 memakai fake client/mock tanpa jaringan dan tanpa kredensial
asli. Uji live pertama dilakukan pemilik dengan api_id/api_hash sendiri.
Webhook dispatcher + auto-reply PR 3, docs integrasi + client PR 4.
Store chat masih in-memory; sql.js ditunda.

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
- Trust marker anti prompt-injection dan util tanda tangan webhook
  HMAC-SHA256 (dispatcher penuh PR 3).
- **Tidak ada endpoint broadcast** (sengaja, anti-spam).

## Menjalankan

```bash
npm install
TG_API_KEYS="key-acak-panjang-milikmu:read+send+admin" npm start
# server di http://127.0.0.1:3100 (bind localhost saja)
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
| GET | `/chats?limit=` | read | daftar chat |
| GET | `/chats/:id/history?limit=` | read | riwayat, limit cap 100 |
| POST | `/messages` | send | `{chat_id, text, reply_to?, idempotency_key, approved?}` lewat policy + queue |
| POST | `/chats/:id/read` | send | tandai dibaca |
| POST | `/chats/:id/typing` | send | indikator mengetik |
| GET | `/contacts?search=` | read | cari kontak |

Error berbentuk `{ "error": { "code": "...", "message": "..." } }`.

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

MIT, lihat `LICENSE`.
