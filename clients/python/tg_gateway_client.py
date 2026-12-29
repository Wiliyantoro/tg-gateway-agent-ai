"""Client Python tg-gateway-agent-ai tanpa dependensi (urllib bawaan).

API key hanya untuk server aplikasi/agent, jangan taruh di browser/mobile.
"""
import hashlib
import hmac
import json
import time
import urllib.error
import urllib.parse
import urllib.request


class TgGatewayError(Exception):
    def __init__(self, status, code, message=None):
        super().__init__(message or code or f"HTTP {status}")
        self.status = status
        self.code = code or "http_error"


class TgGatewayClient:
    def __init__(self, api_key, base_url="http://127.0.0.1:3100", timeout=15):
        if not api_key:
            raise ValueError("api_key wajib")
        self.base_url = base_url.rstrip("/")
        self.api_key = api_key
        self.timeout = timeout

    def _request(self, method, path, body=None):
        req = urllib.request.Request(
            self.base_url + path,
            method=method,
            headers={"X-API-Key": self.api_key,
                     **({"Content-Type": "application/json"} if body is not None else {})},
            data=json.dumps(body).encode() if body is not None else None,
        )
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as res:
                raw = res.read()
                return json.loads(raw) if raw else None
        except urllib.error.HTTPError as e:
            data = None
            try:
                data = json.loads(e.read())
            except Exception:
                pass
            err = (data or {}).get("error") or {}
            raise TgGatewayError(e.code, err.get("code"), err.get("message")) from None
        except urllib.error.URLError as e:
            raise TgGatewayError(0, "unreachable", f"gateway tidak terjangkau: {e.reason}") from None

    def health(self):
        return self._request("GET", "/health")

    def session_status(self):
        return self._request("GET", "/session/status")

    def list_chats(self, limit=50):
        return self._request("GET", f"/chats?limit={int(limit)}")

    def history(self, chat_id, limit=50):
        return self._request(
            "GET", f"/chats/{urllib.parse.quote(chat_id, safe='')}/history?limit={int(limit)}")

    def send_message(self, chat_id, text, reply_to=None, idempotency_key=None):
        """idempotency_key unik per kiriman supaya retry tidak dobel.
        Balasan berisi draft_id/status pending berarti jadi draft (mode draft)."""
        body = {"chat_id": chat_id, "text": text}
        if reply_to:
            body["reply_to"] = reply_to
        if idempotency_key:
            body["idempotency_key"] = idempotency_key
        return self._request("POST", "/messages", body)

    def list_drafts(self, status=None):
        q = f"?status={urllib.parse.quote(status)}" if status else ""
        return self._request("GET", f"/drafts{q}")

    def approve_draft(self, draft_id):
        return self._request("POST", f"/drafts/{urllib.parse.quote(str(draft_id), safe='')}/approve")

    def reject_draft(self, draft_id):
        return self._request("POST", f"/drafts/{urllib.parse.quote(str(draft_id), safe='')}/reject")

    def get_policy(self):
        return self._request("GET", "/policy")

    def update_policy(self, mode=None, allowlist=None, active_hours=None):
        body = {}
        if mode:
            body["mode"] = mode
        if allowlist is not None:
            body["allowlist"] = allowlist
        if active_hours is not None:
            body["active_hours"] = active_hours
        return self._request("PUT", "/policy", body)

    @staticmethod
    def verify_webhook(raw_body, timestamp, signature, secret, tolerance_sec=300):
        """HMAC-SHA256 atas "timestamp.rawBody", signature format v1=<hex>."""
        if not secret or not timestamp or not signature:
            return False
        try:
            ts = int(timestamp)
        except (TypeError, ValueError):
            return False
        if abs(int(time.time()) - ts) > tolerance_sec:
            return False
        if isinstance(raw_body, str):
            raw_body = raw_body.encode()
        expected = "v1=" + hmac.new(
            secret.encode(), f"{ts}.".encode() + raw_body, hashlib.sha256).hexdigest()
        return hmac.compare_digest(expected, str(signature))
