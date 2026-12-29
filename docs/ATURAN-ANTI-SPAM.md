# Aturan Anti-Spam

Akun yang dipakai adalah akun Telegram asli pemilik. Pelanggaran spam
berisiko pembatasan bahkan ban permanen pada akun tersebut, bukan pada
token yang bisa diganti. Aturan ini ditegakkan di kode gateway.

## Yang tidak dibangun / tidak boleh dilakukan

- Tidak ada endpoint broadcast/blast. Kirim massal ke banyak penerima
  bukan fitur gateway ini.
- Cold DM ke non-kontak yang belum pernah berinteraksi ditolak policy
  (`cold_dm_non_kontak`), termasuk untuk scope admin.
- Tidak join grup massal, tidak scrape member, tidak invite massal,
  tidak menaikkan view/subscriber secara palsu.
- Tidak bypass flood limit: `FLOOD_WAIT` membuat queue pause selama
  yang diminta Telegram, `PEER_FLOOD` quarantine kirim 24 jam,
  `AUTH_KEY_DUPLICATED` menghentikan queue total.
- Tidak ghost mode: read receipt dan typing indicator berjalan normal.

## Batas kirim bawaan (konservatif)

- Jeda antar kirim global 3–7 detik (queue serial).
- Cap global 20 kirim/jam dan 100 kirim/hari (semua scope).
- Auto-reply: hanya chat allowlist, jam aktif, cooldown 60 detik per
  chat, maks 10 balasan per chat per jam.
- Human takeover: pemilik membalas manual di suatu chat, auto-reply
  chat itu pause 30 menit.
- Mode naik bertahap observe -> draft -> auto atas persetujuan pemilik;
  jangan langsung auto untuk semua chat.

Naikkan cap hanya bertahap dan atas persetujuan pemilik setelah pola
kirim terbukti wajar. Akun yang login lewat client tidak resmi masuk
pengawasan Telegram: pola kirim harus seperti manusia, membalas
percakapan yang masuk, bukan memulai percakapan ke orang asing.

## Kepatuhan Telegram

- `api_id`/`api_hash` sendiri dari my.telegram.org; judul aplikasi
  tanpa kata "Telegram" (kecuali diawali "Unofficial").
- Bertindak hanya dengan pengetahuan dan persetujuan pemilik akun.
- Data Telegram tidak untuk training/fine-tune AI.
- Satu instance saja memakai session yang sama.
