# Panduan Pengguna — tg-gateway-agent-ai

Gateway ini membuat AI agent (mis. Jarvis/Hermes) bisa menangani akun
Telegram-mu sendiri: membaca pesan masuk dan membalas atas namamu,
tanpa Bot API dan tanpa aplikasi Telegram Web yang berat di Armbian.
Kamu hanya melakukan tiga hal: membuat api_id/api_hash, mengisi
rahasia di mesin gateway, dan scan QR sekali.

## Yang perlu kamu siapkan

1. **api_id/api_hash sendiri** dari https://my.telegram.org → API
   development tools. Judul aplikasi tidak boleh mengandung kata
   "Telegram" kecuali diawali "Unofficial". `api_hash` rahasia dan
   tidak bisa di-revoke: jangan kirim lewat chat, isi langsung di
   file `.env` (mode 600) di Armbian.
2. **Scan QR** saat agent mengirimkannya ke chat pribadimu
   (Telegram HP → Settings → Devices → Link Desktop Device).
3. Bila akunmu memakai password 2FA, login diselesaikan lewat CLI
   lokal di mesin gateway; password tidak pernah lewat chat/API.

## Mode kerja (naik bertahap, kamu yang menentukan)

- **observe** (awal): agent hanya membaca dan menerima webhook,
  tidak membalas apa pun.
- **draft**: agent menyusun balasan, kamu approve dulu. Draft bisa
  dilihat dan disetujui dari Saved Messages:
  `/agent drafts`, `/agent approve <id>`, `/agent reject <id>`.
- **auto**: agent membalas otomatis hanya di chat allowlist dan jam
  aktif yang kamu tentukan. Topik sensitif (uang, OTP, data pribadi,
  janji atas namamu) selalu dieskalasi ke kamu, tidak auto-dibalas.
  Kalau kamu membalas manual di suatu chat, auto-reply chat itu
  berhenti sementara (±30 menit) supaya tidak tabrakan.

Perintah dari Saved Messages: `/agent status`, `/agent pause`
(kill switch), `/agent resume`, `/agent mode observe|draft|auto`,
`/agent drafts|approve <id>|reject <id>`. Perintah dari chat/orang
lain tidak pernah dianggap perintah.

## Kemampuan

- Baca chat/riwayat/kontak, cari pesan, tanda dibaca, typing.
- Kirim teks, foto, dokumen, voice, lokasi, polling; edit/hapus
  pesan sendiri, forward, reaksi, pin, arsip, bisu, pesan
  terjadwal.
- Media masuk diunduh otomatis ke folder data gateway (batas
  default 10 MB) dan agent menerima path file-nya.
- Dashboard status lokal dan metrik untuk agent memantau kesehatan.

## Keamanan dan batas

- Gateway hanya berjalan di localhost port **3200** (3000 WA
  Gateway, 3100 Kantor AI), satu instance saja. Session tersimpan
  terenkripsi dan setara password akun: jangan dibagikan.
- Anti-spam: cap awal 20 kirim/jam dan 100/hari, jeda antar kirim,
  cold DM ke non-kontak ditolak, tidak ada broadcast. Ini menekan
  risiko pembatasan akun, tapi risiko memakai client tidak resmi
  tidak nol; pola kirim yang dianggap spam bisa dibatasi Telegram.
- Backup berkala dibuat agent (`npm run backup`); file backup berisi
  kredensial sesi, simpan lokal saja.
- Berhenti kapan saja: `/agent pause` untuk jeda, atau minta agent
  mematikan service dan logout sesi.

Detail teknis untuk agent: `docs/AGENT-RUNBOOK.md`. Untuk aplikasi
yang ingin memakai gateway: `docs/INTEGRASI-APP.md`.
