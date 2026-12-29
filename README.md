# tg-gateway-agent-ai

Gateway MTProto userbot ringan agar AI agent (Hermes/Jarvis, Muse) bisa
menangani akun Telegram pemilik sendiri: membaca dan membalas pesan sebagai
akun pemilik, tanpa Bot API dan tanpa menjalankan aplikasi resmi/Telegram
Web yang berat di server kecil (Armbian). Pola mengikuti
whatsapp-gateway-agent-ai. Desain lengkap: `docs/DESAIN.md`.

> Judul aplikasi sengaja tidak memakai kata "Telegram" sesuai API Terms of
> Service Telegram. Aplikasi ini memakai Telegram API.

## Status: PR 1 (scaffold + core + API dummy)

**Belum login Telegram asli.** Adapter yang aktif adalah mock in-memory
dengan data contoh dummy. Login QR + enkripsi session dikerjakan PR 2,
webhook dispatcher + auto-reply PR 3, docs integrasi + client PR 4.
Store masih in-memory (interface adapter jelas); sql.js ditunda ke PR
berikutnya agar PR 1 sederhana dan teruji.

Sudah ada di PR 1:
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

## API ringkas

Semua endpoint kecuali `/health` butuh header `X-API-Key`.
Chat ID format `user:<id>` | `chat:<id>` | `channel:<id>`.

| Method | Endpoint | Scope | Keterangan |
|---|---|---|---|
| GET | `/health` | - | status layanan |
| GET | `/session/status` | read | status sesi (dummy di PR 1) |
| POST | `/session/login/qr` | admin | 501, login asli PR 2 |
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
- Session hasil login (PR 2) setara password akun: terenkripsi, mode 600,
  satu instance saja.

## Test

```bash
npm test   # node:test, unit + integrasi HTTP dummy
```

Test PR 1 seluruhnya dummy/mock, bukan bukti terhubung ke Telegram asli.

## Lisensi

MIT, lihat `LICENSE`.
