"""RepoHub 테스트용 Google Apps Script 모크 서버.

실제 Apps Script 웹 앱과 같은 방식(JSON 응답, CORS 허용, text/plain POST)으로
ping/list/upsert/upsertMany/delete 를 처리한다. 테스트 프로세스 안에서 스레드로 뜬다.
"""
from __future__ import annotations

import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

STORE: dict[str, dict] = {}
LOCK = threading.Lock()


class Handler(BaseHTTPRequestHandler):
    server_version = "RepoHubMockSheet/1.0"

    def log_message(self, *args):  # 조용히
        pass

    def _cors(self) -> None:
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "content-type, authorization")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")

    def _json(self, payload: dict, status: int = 200) -> None:
        body = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self._cors()
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self) -> None:  # noqa: N802
        self.send_response(204)
        self._cors()
        self.end_headers()

    def do_GET(self) -> None:  # noqa: N802
        parsed = urlparse(self.path)
        if parsed.path != "/sheet":
            self._json({"ok": False, "error": "not found"}, 404)
            return
        action = parse_qs(parsed.query).get("action", ["list"])[0]
        with LOCK:
            items = list(STORE.values())
        if action == "ping":
            self._json({
                "ok": True,
                "app": "RepoHub-mock",
                "version": "1.0.0",
                "sheet": "notes",
                "count": len(items),
            })
        elif action == "list":
            self._json({"ok": True, "items": items, "count": len(items)})
        else:
            self._json({"ok": False, "error": f"unknown action {action}"})

    def do_POST(self) -> None:  # noqa: N802
        parsed = urlparse(self.path)
        if parsed.path != "/sheet":
            self._json({"ok": False, "error": "not found"}, 404)
            return
        length = int(self.headers.get("Content-Length", "0"))
        raw = self.rfile.read(length).decode("utf-8") if length else ""
        try:
            body = json.loads(raw or "{}")
        except json.JSONDecodeError:
            self._json({"ok": False, "error": "body is not JSON"})
            return

        op = body.get("op", "upsert")
        with LOCK:
            if op in ("upsert", "upsertMany"):
                items = body.get("items")
                if items is None:
                    items = [body.get("item") or {}]
                saved = 0
                for item in items:
                    key = str(item.get("repoKey") or "").strip()
                    if not key:
                        continue
                    STORE[key] = {
                        "repoKey": key,
                        "status": item.get("status") or "",
                        "pinned": bool(item.get("pinned")),
                        "note": item.get("note") or "",
                        "updatedAt": item.get("updatedAt"),
                    }
                    saved += 1
                self._json({"ok": True, "count": saved})
            elif op == "delete":
                key = str(body.get("repoKey") or "").strip()
                removed = 1 if STORE.pop(key, None) else 0
                self._json({"ok": True, "deleted": removed})
            else:
                self._json({"ok": False, "error": f"unknown op {op}"})


def start() -> tuple[ThreadingHTTPServer, str]:
    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    port = server.server_address[1]
    return server, f"http://127.0.0.1:{port}/sheet"
