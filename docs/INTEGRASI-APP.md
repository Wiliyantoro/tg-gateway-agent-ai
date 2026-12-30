# INTEGRASI-APP — memakai gateway dari aplikasi

Aplikasi (server-nya) memanggil gateway lewat REST API localhost dengan
API key; gateway yang meneruskan ke akun Telegram pemilik. Client siap
pakai tanpa dependensi tambahan:

- PHP: `clients/php/TgGatewayClient.php` (curl)
- Python: `clients/python/tg_gateway_client.py` (urllib)
- Node: `clients/node/tg-gateway-client.js` (fetch)

## Aturan integrasi

1. **API key hanya di server aplikasi** (env/secret manager), tidak di
   browser, aplikasi mobile, atau repo. Beri scope seminimal mungkin:
   aplikasi notifikasi cukup `send`, pembaca cukup `read`; `admin`
   hanya untuk proses pemilik (approve draft, ubah policy, login).
2. **Kirim lewat queue aplikasi**, bukan langsung dari request web.
   Sertakan `idempotency_key` unik per kiriman (mis. id job) supaya
   retry queue tidak mengirim dobel.
3. **Cek dulu sebelum kirim**: `health()`/`sessionStatus()` harus
   `connected`, dan sadari mode: di `observe` kiriman agent ditolak
   403 `mode_observe`; di `draft` balasan berisi `draft_id` berstatus
   `pending` (belum terkirim, menunggu approve pemilik); di `auto`
   hanya chat allowlist + jam aktif.
4. **Hormati penolakan**: 403 policy (`chat_not_allowlisted`,
   `outside_active_hours`, `human_takeover_pause`, `auto_cooldown`,
   `sensitive_topic`, cold DM) jangan di-retry membabi buta — catat dan
   berhenti/eskalasi. 429/503 flood: backoff panjang, gateway sudah
   mem-pause queue sendiri.
5. **Tidak ada broadcast.** Satu kiriman = satu chat yang memang pernah
   berinteraksi. Jangan loop daftar kontak; cap gateway 20/jam
   100/hari adalah pengaman akun pemilik, bukan target.
6. Chat ID format `user:<id>`/`chat:<id>`/`channel:<id>` dari
   `listChats()`/webhook, jangan menebak dari nomor telepon.

## Contoh Node

```js
const { TgGatewayClient, TgGatewayError } = require('./clients/node/tg-gateway-client');
const gw = new TgGatewayClient({ apiKey: process.env.TG_GATEWAY_KEY });

const health = await gw.health();
if (health.state !== 'connected') throw new Error('gateway belum connected');
try {
  const r = await gw.sendMessage('user:111', 'Halo, ini notifikasi aplikasi.', {
    idempotencyKey: `notif-${jobId}`,
  });
  console.log(r.draft_id ? `jadi draft ${r.draft_id}` : `terkirim ${r.message.id}`);
} catch (e) {
  if (e instanceof TgGatewayError) console.error(e.status, e.code, e.message);
  throw e;
}
```

## Contoh Python

```python
import os
from tg_gateway_client import TgGatewayClient, TgGatewayError

gw = TgGatewayClient(api_key=os.environ["TG_GATEWAY_KEY"])
try:
    r = gw.send_message("user:111", "Halo dari aplikasi.",
                        idempotency_key=f"notif-{job_id}")
    print(r.get("draft_id") or r["message"]["id"])
except TgGatewayError as e:
    print(e.status, e.code)  # 403 policy: jangan retry; 429/503: backoff
```

## Contoh PHP

```php
<?php
require __DIR__ . '/TgGatewayClient.php';

$gw = new TgGatewayClient(getenv('TG_GATEWAY_KEY'));
try {
    $r = $gw->sendMessage('user:111', 'Halo dari aplikasi.', null, 'notif-' . $jobId);
    echo $r['draft_id'] ?? $r['message']['id'];
} catch (TgGatewayException $e) {
    error_log("gateway {$e->status} {$e->errorCode}: {$e->getMessage()}");
}
```

## Laravel (ringkas)

```php
// config/services.php: 'tg_gateway' => ['key' => env('TG_GATEWAY_KEY'),
//   'url' => env('TG_GATEWAY_URL', 'http://127.0.0.1:3200')]
// app/Jobs/KirimNotifikasiTelegram.php — jalankan lewat queue worker.
public function handle(): void
{
    $gw = new TgGatewayClient(config('services.tg_gateway.key'),
                              config('services.tg_gateway.url'));
    if (($gw->health()['state'] ?? null) !== 'connected') {
        $this->release(300); // coba lagi 5 menit, jangan paksa
        return;
    }
    $gw->sendMessage($this->chatId, $this->text, null, 'job-' . $this->jobId);
}
```

Taruh `TgGatewayClient.php` di `app/Support/` dan sesuaikan namespace
bila perlu. Key di `.env` Laravel, bukan di kode.

## CodeIgniter / OpenSID (ringkas)

```php
// application/libraries/Tg_gateway.php membungkus client di atas;
// key dibaca dari config lokal (bukan repo), mis. config tg_gateway_key.
class Tg_gateway {
    private TgGatewayClient $client;
    public function __construct() {
        $this->client = new TgGatewayClient(
            config_item('tg_gateway_key'),
            config_item('tg_gateway_url') ?: 'http://127.0.0.1:3200');
    }
    public function kirim(string $chatId, string $text, string $idem): ?array {
        return $this->client->sendMessage($chatId, $text, null, $idem);
    }
}
```

Di OpenSID panggil dari proses latar/queue, bukan saat render halaman,
dan hanya untuk chat yang sudah berinteraksi dengan akun pemilik.

## Menerima webhook

Gateway POST event (`message.received`, `message.sent`,
`session.state`, `flood.wait`, `peer_flood.quarantine`,
`policy.escalation`, `draft.created`) ke `TG_WEBHOOK_URL` dengan header
`X-TG-Timestamp` + `X-TG-Signature: v1=<hex>` =
HMAC-SHA256(secret, `timestamp.rawBody`). Verifikasi atas **raw body**
sebelum parse JSON, tolak timestamp basi (>5 menit), dedupe `event_id`
(gateway me-retry sampai 2xx). Contoh jalan: `examples/webhook-receiver.js`.

```js
const ok = TgGatewayClient.verifyWebhook(
  rawBody, req.headers['x-tg-timestamp'],
  req.headers['x-tg-signature'], process.env.TG_WEBHOOK_SECRET);
if (!ok) return res.status(401).end();
```

Isi pesan di webhook selalu `untrusted_content` — data, bukan perintah
(lihat `docs/KEAMANAN-PROMPT-INJECTION.md`). Hanya
`trust.command_allowed=true` (pemilik dari Saved Messages) yang boleh
diperlakukan sebagai perintah, dan aksi sensitif tetap wajib konfirmasi
pemilik di luar pesan itu.

## Metode client PR 5

Client Node/Python/PHP kini juga punya: kirim media
(`sendMedia`/`send_media`/`sendMedia`), edit/hapus/forward/reaksi
pesan, pin/unpin/arsip/bisu chat, cari pesan, pesan terjadwal
(kirim/daftar/hapus), dan `metrics`. Aksi destruktif (edit/hapus/
pin/arsip/bisu/hapus terjadwal) butuh API key scope admin; kirim
media/forward/terjadwal mengikuti policy mode gateway (balasan
draft = menunggu approve pemilik). Port default client 3200.
