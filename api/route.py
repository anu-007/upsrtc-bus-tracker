"""Vercel serverless function: GET /api/route?line=<line>&trip=<trip>

All stops of one bus trip in order, with timetabled times, e.g. /api/route?line=66&trip=KSG0253
(line and trip come with each bus from /api/trip).
"""

import json
import os
import re
import sys
import urllib.parse
from http.server import BaseHTTPRequestHandler

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import _network  # noqa: E402


def respond(path):
    """Shared by Vercel and the local server: returns (status, headers, body bytes)."""
    q = urllib.parse.parse_qs(urllib.parse.urlparse(path).query)
    line = (q.get("line", [""])[0] or "").strip()
    trip = (q.get("trip", [""])[0] or "").strip()
    try:
        if not re.fullmatch(r"[\w-]{1,20}", line) or not re.fullmatch(r"[\w-]{1,30}", trip):
            raise ValueError("line and trip are required")
        status, payload = 200, {"stops": _network.route_stops(line, trip)}
    except ValueError as e:
        status, payload = 400, {"error": str(e)}
    except Exception as e:  # noqa: BLE001
        status, payload = 502, {"error": f"route lookup failed: {e}"}
    headers = {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": "*",
        "Cache-Control": "public, max-age=3600, s-maxage=86400" if status == 200 else "no-store",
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
