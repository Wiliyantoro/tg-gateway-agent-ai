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
    def __init__(self, api_key, base_url="http://127.0.0.1:3200", timeout=15):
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

    def list_chats(self, limit=50, include_archived=False):
        suffix = "&include_archived=1" if include_archived else ""
        return self._request("GET", f"/chats?limit={int(limit)}{suffix}")

    def resolve_chat(self, username):
        return self._request("POST", "/chats/resolve", {"username": username})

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

    def send_media(self, chat_id, media, idempotency_key=None):
        """media: dict kind/caption/file_base64|file_path/file_name/mime/
        latitude/longitude/question/options. Balasan draft = mode draft."""
        body = {"chat_id": chat_id, **media}
        if idempotency_key:
            body["idempotency_key"] = idempotency_key
        return self._request("POST", "/messages/media", body)

    def edit_message(self, chat_id, message_id, text):
        return self._request("POST", f"/messages/{int(message_id)}/edit",
                             {"chat_id": chat_id, "text": text})

    def delete_message(self, chat_id, message_id, revoke=True):
        return self._request("POST", f"/messages/{int(message_id)}/delete",
                             {"chat_id": chat_id, "revoke": revoke})

    def forward_message(self, from_chat_id, to_chat_id, message_id, idempotency_key=None):
        body = {"from_chat_id": from_chat_id, "to_chat_id": to_chat_id}
        if idempotency_key:
            body["idempotency_key"] = idempotency_key
        return self._request("POST", f"/messages/{int(message_id)}/forward", body)

    def react_message(self, chat_id, message_id, emoji):
        return self._request("POST", f"/messages/{int(message_id)}/react",
                             {"chat_id": chat_id, "emoji": emoji})

    def chat_action(self, chat_id, action, message_id=None):
        body = {"message_id": message_id} if message_id is not None else {}
        return self._request(
            "POST", f"/chats/{urllib.parse.quote(chat_id, safe='')}/{action}", body)

    def pin_chat(self, chat_id, message_id=None):
        return self.chat_action(chat_id, "pin", message_id)

    def unpin_chat(self, chat_id, message_id=None):
        return self.chat_action(chat_id, "unpin", message_id)

    def archive_chat(self, chat_id):
        return self.chat_action(chat_id, "archive")

    def unarchive_chat(self, chat_id):
        return self.chat_action(chat_id, "unarchive")

    def mute_chat(self, chat_id):
        return self.chat_action(chat_id, "mute")

    def unmute_chat(self, chat_id):
        return self.chat_action(chat_id, "unmute")

    def search_messages(self, chat_id, query, limit=50):
        q = urllib.parse.quote(str(query))
        return self._request(
            "GET", f"/chats/{urllib.parse.quote(chat_id, safe='')}/search?q={q}&limit={int(limit)}")

    def schedule_message(self, chat_id, text, send_at, idempotency_key=None):
        body = {"chat_id": chat_id, "text": text, "send_at": send_at}
        if idempotency_key:
            body["idempotency_key"] = idempotency_key
        return self._request("POST", "/messages/schedule", body)

    def list_scheduled(self, chat_id):
        return self._request(
            "GET", f"/messages/scheduled?chat_id={urllib.parse.quote(chat_id, safe='')}")

    def delete_scheduled(self, chat_id, message_id):
        return self._request(
            "DELETE",
            f"/messages/scheduled/{int(message_id)}?chat_id={urllib.parse.quote(chat_id, safe='')}")

    def metrics(self):
        return self._request("GET", "/metrics")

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
