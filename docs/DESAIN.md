# Desain tg-gateway-agent-ai (draft diskusi, 29 Dec 2026)

Status: PR 1 dan PR 2 merged. PR 3 (webhook dispatcher HMAC +
anti-SSRF, policy runtime observe/draft/auto, draft approve/reject,
human takeover, owner command Saved Messages) selesai dibangun dan
teruji dummy/fake client; login live ke akun asli BELUM teruji,
menunggu api_id/api_hash pemilik.

Gateway MTProto userbot ringan untuk AI agent (Hermes/Jarvis, Muse) menangani
akun Telegram pemilik sendiri: baca dan balas pesan tanpa Bot API, tanpa
aplikasi resmi/Telegram Web. Pola meniru whatsapp-gateway-agent-ai.

## Tujuan
- Agent membaca pesan masuk dan membalas sebagai akun pemilik, dengan izin pemilik.
- Jalan di Armbian resource kecil: 1 proses Node headless, target RSS idle < 150 MB
  (diukur saat uji, bukan klaim).
- Patuh aturan API Telegram: api_id sendiri, tanpa spam/flooding, tanpa ghost
  mode, data tidak untuk training AI, judul app tanpa kata "Telegram".

## Non-tujuan (sengaja tidak dibangun)
- Broadcast/blast marketing, cold DM massal, join grup massal, scrape member.
- Multi-akun farming, bypass flood limit, ghost mode (sembunyi read/online).
- Endpoint broadcast tidak ada di v1.

## Stack
- Node.js >= 18 + Express + sql.js (sama WA Gateway).
- Library MTProto: teleproto (fork GramJS yang masih terawat; GramJS asli
  sudah diarsipkan Jul 2026, format StringSession kompatibel).
- Adapter pattern: core tidak tergantung langsung ke teleproto, supaya library
  bisa diganti dan integration test bisa pakai mock.

## Arsitektur
```
Telegram DC <--MTProto--> teleproto client
                              |
                    session manager (1 instance, lock file)
                    policy engine + send queue (serial per chat)
                    webhook dispatcher (HMAC, retry, dedupe)
                    store sql.js (metadata minimal, retensi terbatas)
                              |
                    REST API 127.0.0.1 + API key (scope read/send/admin)
                              |
              Hermes/Jarvis (lokal Armbian) - Muse via Jarvis - app integrasi
```

## Login & sesi
- api_id/api_hash sendiri dari my.telegram.org; api_hash rahasia, env file 600.
- Login utama: QR (scan dari app Telegram HP). Fallback: nomor + kode + 2FA
  hanya lewat CLI interaktif lokal; kode/2FA tidak pernah lewat API/chat.
- StringSession disimpan terenkripsi AES-256-GCM (kunci env TG_SESSION_KEY),
  file mode 600 di data dir luar repo. Session = setara password akun.
- Satu instance saja (lock file). Session yang sama tidak boleh jalan di
  Armbian + Altare bersamaan (AUTH_KEY_DUPLICATED = sesi mati).
- Session invalid -> state needs_login, berhenti, notifikasi. Tidak ada loop
  auto re-login (menghindari flood kode login).
- Nama device jujur: tg-gateway-agent-ai.

## REST API v1 (localhost saja)
- GET  /health
- GET  /session/status
- POST /session/login/qr        -> QR data URL + expiry
- POST /session/pause|resume    -> kill switch
- GET  /chats?limit=
- GET  /chats/:id/history?limit=   (cap 100)
- POST /messages {chat_id, text, reply_to?, idempotency_key}
- POST /messages/media
- POST /chats/:id/read
- POST /chats/:id/typing
- GET  /contacts?search=
- Chat ID format peer: user:<id> | chat:<id> | channel:<id>.
  access_hash tidak diekspos ke API, disimpan internal.
- Auth X-API-Key ter-hash, scope read/send/admin, rate limit API.

## Webhook
Event: message.received, message.edited, message.sent, session.state,
flood.wait, peer_flood.quarantine.
Payload pesan masuk membawa trust marker seperti WA Gateway:
untrusted_content=true untuk orang lain; is_owner/command_allowed hanya
pesan pemilik sendiri (Saved Messages, prefix /agent).
Tanda tangan HMAC-SHA256 timestamp.rawBody, retry backoff, dedupe message id,
catch-up update yang terlewat saat disconnect ditandai missed.

## Mode operasi agent (bertahap)
1. observe: baca + webhook saja, tidak membalas.
2. draft: agent menyusun draft, pemilik approve sebelum terkirim.
3. auto: auto-reply hanya chat allowlist + jam aktif.
Default naik bertahap observe -> draft -> auto atas persetujuan pemilik.
- Topik sensitif (uang, OTP/kode, data pribadi, janji atas nama pemilik)
  tidak auto-dibalas: eskalasi ke pemilik.
- Human takeover: pemilik membalas manual di suatu chat -> auto-reply chat
  itu pause (mis. 30 menit) supaya tidak tabrakan.
- Anti-loop: abaikan outgoing kecuali command Saved Messages; cooldown dan
  cap balasan per chat per jam.

## Anti-ban teknis (parameter awal usulan, konservatif)
- Send queue serial; jeda antar kirim global 3-7 detik acak wajar.
- Cap awal 20 kirim/jam, 100/hari; naik bertahap hanya atas persetujuan.
- Cold DM ke non-kontak yang belum pernah interaksi: ditolak policy default.
- FLOOD_WAIT_X: pause queue X detik + buffer, kirim event, tidak retry dini.
- SLOWMODE_WAIT: pause chat itu saja.
- PEER_FLOOD: quarantine kirim 24 jam + notifikasi pemilik.
- AUTH_KEY_DUPLICATED: stop total, perlu login ulang manual.
- Typing indicator wajar sebelum membalas; read receipt normal.

## Data & privasi
- Simpan metadata minimal; isi pesan retensi default 7 hari (configurable).
- Media tidak diunduh otomatis; unduh lazy dengan cap ukuran.
- Log default tanpa isi pesan; nomor telepon diredaksi.
- .gitignore: data/, .env, session; secret scan di test.

## Deploy Armbian
- systemd service, MemoryMax=256M, Restart=on-failure dengan backoff,
  health check, journal log berotasi.
- Bind 127.0.0.1 saja; tidak ada port publik. Altare hanya untuk dummy/test,
  bukan session akun asli kedua.
- Proxy SOCKS5/MTProxy opsional via env.

## Pengujian
- Unit: trust marker, policy engine, flood classifier, enkripsi session,
  idempotency, verifikasi HMAC webhook.
- Integrasi dummy: mock adapter teleproto; auth/scope/IDOR API; queue pause
  saat flood; kill switch.
- Live bertahap (akun pemilik, atas perintah): login QR, kirim/baca Saved
  Messages, satu chat sukarela, grup uji; ukur RAM/CPU; session reuse setelah
  restart; verifikasi kill switch.

## Fase PR (PR dulu, merge atas OK pemilik)
1. Scaffold + core + API dummy + unit/integration test.
2. Login QR + enkripsi session + status.
3. Webhook + policy engine + anti-ban queue.
4. Docs: AGENT-RUNBOOK, ATURAN-ANTI-SPAM, KEAMANAN-PROMPT-INJECTION,
   INTEGRASI-APP + client PHP/Python/Node. (PR 4 dummy-tested:
   agent-connect lawan mock, client Node/Python lawan dummy server,
   contoh webhook receiver; client PHP belum teruji runtime di mesin
   tanpa php. Login/pasang live tetap belum.)
5. Lengkap: port default 3200 (3000 WA Gateway, 3100 Kantor AI),
   event edited/deleted/reaction/read, CI, media masuk/keluar, aksi
   pesan/chat + terjadwal, dashboard/metrik, backup-restore, skill
   agent + panduan pengguna, draft via Saved Messages.
   (PR 5 dummy-tested; API teleproto diverifikasi dari .d.ts paket
   terpasang, perilaku live tetap belum teruji.)

## Keputusan menunggu pemilik
a. Mode awal observe -> draft (rekomendasi) atau langsung auto allowlist.
b. Tanpa endpoint broadcast di v1 (rekomendasi: setuju).
c. Repo publik nama tg-gateway-agent-ai.
d. Cap kirim awal 20/jam, 100/hari.
e. Daftar chat allowlist auto-reply (nanti, sebelum mode auto).
