"""Vercel serverless function: GET /api/trip?from=<stop>&to=<stop>

Stops are written id:CLASSIFICATION:NAME, as /api/stops returns them, e.g.
/api/trip?from=8:GROUP:LUCKNOW&to=10611:STOP_AREA:SITAPUR
Returns the buses on their way to the boarding stop that go on to the destination.
"""

import json
import os
import sys
import urllib.parse
from http.server import BaseHTTPRequestHandler

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import _network  # noqa: E402


def respond(path):
    """Shared by Vercel and the local server: returns (status, headers, body bytes)."""
    q = urllib.parse.parse_qs(urllib.parse.urlparse(path).query)
    try:
        frm = _network.parse_stop(q.get("from", [""])[0])
        to = _network.parse_stop(q.get("to", [""])[0])
        if frm["id"] == to["id"]:
            raise ValueError("from and to are the same stop")
    except ValueError as e:
        status, payload = 400, {"error": str(e)}
    else:
        try:
            status, payload = 200, _network.build(frm, to)
        except Exception as e:  # noqa: BLE001
            status, payload = 502, {"error": str(e)}
    headers = {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": "*",
        "Cache-Control": "public, max-age=0, s-maxage=30, stale-while-revalidate=30" if status == 200 else "no-store",
    }
    return status, headers, json.dumps(payload, ensure_ascii=False).encode()


class handler(BaseHTTPRequestHandler):  # Vercel looks for a class named `handler`
    def do_GET(self):
        status, headers, body = respond(self.path)
        self.send_response(status)
        for k, v in headers.items():
            self.send_header(k, v)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
