"""Vercel serverless function: GET /api/buses?dir=to-hardoi|to-kanpur"""

import json
import os
import sys
import urllib.parse
from http.server import BaseHTTPRequestHandler

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import _busdata  # noqa: E402


def respond(path):
    """Shared by Vercel and the local server: returns (status, headers, body bytes)."""
    query = urllib.parse.parse_qs(urllib.parse.urlparse(path).query)
    dir_key = query.get("dir", ["to-hardoi"])[0]
    try:
        if dir_key not in _busdata.DIRECTIONS:
            raise ValueError(f"unknown dir {dir_key!r}")
        status, payload = 200, _busdata.build(dir_key)
    except Exception as e:  # noqa: BLE001
        status, payload = 502, {"error": str(e)}
    body = json.dumps(payload).encode()
    headers = {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": "*",
        # Let Vercel's CDN answer repeat requests, so UPSRTC is hit at most ~every 30 s
        "Cache-Control": "public, max-age=0, s-maxage=30, stale-while-revalidate=30" if status == 200 else "no-store",
    }
    return status, headers, body


class handler(BaseHTTPRequestHandler):  # Vercel looks for a class named `handler`
    def do_GET(self):
        status, headers, body = respond(self.path)
        self.send_response(status)
        for k, v in headers.items():
            self.send_header(k, v)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
