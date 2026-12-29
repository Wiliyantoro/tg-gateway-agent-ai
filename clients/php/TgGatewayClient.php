<?php
declare(strict_types=1);
// Client PHP tg-gateway-agent-ai tanpa dependensi (ekstensi curl).
// API key hanya untuk server aplikasi, jangan taruh di browser/mobile.

final class TgGatewayException extends RuntimeException
{
    public function __construct(
        public readonly int $status,
        public readonly string $errorCode,
        string $message = '',
    ) {
        parent::__construct($message !== '' ? $message : $errorCode);
    }
}

final class TgGatewayClient
{
    private string $baseUrl;

    public function __construct(
        private readonly string $apiKey,
        string $baseUrl = 'http://127.0.0.1:3100',
        private readonly int $timeoutSec = 15,
    ) {
        if ($apiKey === '') {
            throw new InvalidArgumentException('apiKey wajib');
        }
        $this->baseUrl = rtrim($baseUrl, '/');
    }

    private function request(string $method, string $path, ?array $body = null): ?array
    {
        $ch = curl_init($this->baseUrl . $path);
        $headers = ['X-API-Key: ' . $this->apiKey];
        if ($body !== null) {
            $headers[] = 'Content-Type: application/json';
        }
        curl_setopt_array($ch, [
            CURLOPT_CUSTOMREQUEST => $method,
            CURLOPT_HTTPHEADER => $headers,
            CURLOPT_RETURNTRANSFER => true,
            CURLOPT_TIMEOUT => $this->timeoutSec,
            CURLOPT_POSTFIELDS => $body !== null ? json_encode($body) : null,
        ]);
        $raw = curl_exec($ch);
        if ($raw === false) {
            $err = curl_error($ch);
            curl_close($ch);
            throw new TgGatewayException(0, 'unreachable', 'gateway tidak terjangkau: ' . $err);
        }
        $status = (int) curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
        curl_close($ch);
        $data = $raw !== '' ? json_decode((string) $raw, true) : null;
        if ($status < 200 || $status >= 300) {
            $err = is_array($data) && isset($data['error']) && is_array($data['error']) ? $data['error'] : [];
            throw new TgGatewayException(
                $status,
                (string) ($err['code'] ?? 'http_error'),
                (string) ($err['message'] ?? ''),
            );
        }
        return is_array($data) ? $data : null;
    }

    public function health(): ?array
    {
        return $this->request('GET', '/health');
    }

    public function sessionStatus(): ?array
    {
        return $this->request('GET', '/session/status');
    }

    public function listChats(int $limit = 50): ?array
    {
        return $this->request('GET', '/chats?limit=' . $limit);
    }

    public function history(string $chatId, int $limit = 50): ?array
    {
        return $this->request('GET', '/chats/' . rawurlencode($chatId) . '/history?limit=' . $limit);
    }

    /** $idempotencyKey unik per kiriman supaya retry tidak dobel.
     *  Balasan berisi draft_id/status pending berarti jadi draft (mode draft). */
    public function sendMessage(string $chatId, string $text, ?int $replyTo = null, ?string $idempotencyKey = null): ?array
    {
        $body = ['chat_id' => $chatId, 'text' => $text];
        if ($replyTo !== null) {
            $body['reply_to'] = $replyTo;
        }
        if ($idempotencyKey !== null) {
            $body['idempotency_key'] = $idempotencyKey;
        }
        return $this->request('POST', '/messages', $body);
    }

    public function listDrafts(?string $status = null): ?array
    {
        return $this->request('GET', '/drafts' . ($status !== null ? '?status=' . rawurlencode($status) : ''));
    }

    public function approveDraft(string $draftId): ?array
    {
        return $this->request('POST', '/drafts/' . rawurlencode($draftId) . '/approve');
    }

    public function rejectDraft(string $draftId): ?array
    {
        return $this->request('POST', '/drafts/' . rawurlencode($draftId) . '/reject');
    }

    public function getPolicy(): ?array
    {
        return $this->request('GET', '/policy');
    }

    public function updatePolicy(?string $mode = null, ?array $allowlist = null, ?string $activeHours = null): ?array
    {
        $body = [];
        if ($mode !== null) {
            $body['mode'] = $mode;
        }
        if ($allowlist !== null) {
            $body['allowlist'] = $allowlist;
        }
        if ($activeHours !== null) {
            $body['active_hours'] = $activeHours;
        }
        return $this->request('PUT', '/policy', $body);
    }

    /** Verifikasi tanda tangan webhook: HMAC-SHA256 atas "timestamp.rawBody",
     *  header X-TG-Timestamp + X-TG-Signature (v1=<hex>). */
    public static function verifyWebhook(
        string $rawBody,
        string|int|null $timestamp,
        ?string $signature,
        string $secret,
        int $toleranceSec = 300,
    ): bool {
        if ($secret === '' || $timestamp === null || $timestamp === '' || !$signature) {
            return false;
        }
        $ts = (int) $timestamp;
        if (abs(time() - $ts) > $toleranceSec) {
            return false;
        }
        $expected = 'v1=' . hash_hmac('sha256', $ts . '.' . $rawBody, $secret);
        return hash_equals($expected, $signature);
    }
}
