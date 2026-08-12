#!/usr/bin/env python3
"""Static file server + reverse proxy to the MediaMTX API.

Avoids needing Node.js: uses only the Python stdlib.
- Serves static files from ./public
- Proxies /api/* -> http://MEDIAMTX_API_HOST:MEDIAMTX_API_PORT/v3/* (avoids CORS
  issues, since the MediaMTX API isn't designed to be accessed directly from a browser)
"""
import json
import os
import urllib.request
import urllib.error
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PUBLIC_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "public")
LISTEN_PORT = int(os.environ.get("PORT", "3000"))
MEDIAMTX_API_BASE = os.environ.get("MEDIAMTX_API_BASE", "http://127.0.0.1:9997")

MIME_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
}


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        pass  # keep stdout quiet; MediaMTX log is the noisy one

    def _send_json(self, status, payload):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _proxy_api(self, path):
        upstream_url = MEDIAMTX_API_BASE + path
        try:
            with urllib.request.urlopen(upstream_url, timeout=3) as resp:
                self._send_json(resp.status, json.loads(resp.read()))
        except urllib.error.URLError as exc:
            self._send_json(502, {"error": f"cannot reach MediaMTX API: {exc}"})

    def do_GET(self):
        if self.path.startswith("/api/"):
            self._proxy_api("/v3" + self.path[len("/api"):])
            return

        rel_path = self.path.lstrip("/") or "index.html"
        rel_path = rel_path.split("?", 1)[0]
        full_path = os.path.normpath(os.path.join(PUBLIC_DIR, rel_path))

        if not full_path.startswith(PUBLIC_DIR):
            self.send_error(403)
            return
        if not os.path.isfile(full_path):
            full_path = os.path.join(PUBLIC_DIR, "index.html")

        ext = os.path.splitext(full_path)[1]
        content_type = MIME_TYPES.get(ext, "application/octet-stream")
        try:
            with open(full_path, "rb") as f:
                body = f.read()
        except OSError:
            self.send_error(404)
            return

        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


if __name__ == "__main__":
    server = ThreadingHTTPServer(("0.0.0.0", LISTEN_PORT), Handler)
    print(f"Stream Monitor web server listening on http://0.0.0.0:{LISTEN_PORT}")
    print(f"Proxying MediaMTX API from {MEDIAMTX_API_BASE}")
    server.serve_forever()
