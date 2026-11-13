"""Local dev server: serves the site in docs/ and the API at /api/buses.

Run:  python3 server.py   then open http://localhost:8765
Online, docs/ is served by GitHub Pages and api/ runs on Vercel.
"""

import sys
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT / "api"))
from buses import respond  # noqa: E402

PORT = 8765


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=str(ROOT / "docs"), **kw)

    def do_GET(self):
        if self.path.split("?")[0] == "/api/buses":
            status, headers, body = respond(self.path)
            self.send_response(status)
            for k, v in headers.items():
                self.send_header(k, v)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        super().do_GET()

    def end_headers(self):
        # don't let the browser cache app files while developing
        if not self.path.startswith("/api/"):
            self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def log_message(self, fmt, *args):
        # args[0] is the request line for access logs, but an HTTPStatus for errors
        first = str(args[0]) if args else ""
        if "/api/" in first or fmt.startswith("code"):
            super().log_message(fmt, *args)


if __name__ == "__main__":
    print(f"Bus tracker on http://localhost:{PORT}")
    ThreadingHTTPServer(("", PORT), Handler).serve_forever()
