"""Vercel serverless function: GET /api/road?from=lat,lng&to=lat,lng[&via=lat,lng]

Driving distance/time between two points (the selected bus and the user) from
OpenRouteService (OpenStreetMap data). Needs the ORS_API_KEY environment variable.
Points are not stored; answers are cached briefly so repeat requests don't use up the
free quota (about 2,000 a day).
"""

import json
import os
import ssl
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler

ORS_URL = "https://api.heigit.org/openrouteservice/v2/directions/driving-car"  # api.openrouteservice.org closed 2026-11-24
CACHE_TTL = 120   # seconds
# Only answer for points in/around Uttar Pradesh, so this can't be used as a general proxy
LAT_RANGE = (23.0, 31.5)
LNG_RANGE = (76.5, 85.0)

try:
    import certifi
    SSL_CTX = ssl.create_default_context(cafile=certifi.where())
except ImportError:
    SSL_CTX = ssl.create_default_context()

_cache = {}
_lock = threading.Lock()


class BadRequest(ValueError):
    pass


def _point(s):
    try:
        lat, lng = (round(float(x), 3) for x in (s or "").split(","))
    except ValueError:
        raise BadRequest("expected lat,lng") from None
    if not (LAT_RANGE[0] <= lat <= LAT_RANGE[1] and LNG_RANGE[0] <= lng <= LNG_RANGE[1]):
        raise BadRequest("point outside the supported area")
    return lat, lng


def _decode_polyline(s, precision=5):
    """Google-style encoded polyline (what ORS returns) -> [[lat, lng], ...]"""
    coords, index, lat, lng, factor = [], 0, 0, 0, 10 ** precision
    while index < len(s):
        vals = []
        for _ in range(2):
            shift = result = 0
            while True:
                b = ord(s[index]) - 63
                index += 1
                result |= (b & 0x1F) << shift
                shift += 5
                if b < 0x20:
                    break
            vals.append(~(result >> 1) if result & 1 else result >> 1)
        lat += vals[0]
        lng += vals[1]
        coords.append([round(lat / factor, 5), round(lng / factor, 5)])
    return coords


def road(frm, to, via=None):
    key = os.environ.get("ORS_API_KEY")
    if not key:
        raise RuntimeError("ORS_API_KEY is not set")
    cache_key = (frm, via, to)
    points = [frm, via, to] if via else [frm, to]
    with _lock:
        hit = _cache.get(cache_key)
        if hit and time.time() - hit[0] < CACHE_TTL:
            return hit[1]
    body = json.dumps({
        "coordinates": [[p[1], p[0]] for p in points],
        "radiuses": [5000] * len(points),  # snap to the nearest road even if a few km away
        "instructions": False,
        "geometry_simplify": True,
    }).encode()
    req = urllib.request.Request(ORS_URL, data=body, method="POST", headers={
        "Authorization": key,
        "Content-Type": "application/json",
        "Accept": "application/json",
    })
    with urllib.request.urlopen(req, timeout=20, context=SSL_CTX) as r:
        data = json.loads(r.read().decode("utf-8"))
    route = data["routes"][0]
    result = {
        "distanceKm": round(route["summary"].get("distance", 0) / 1000, 1),
        "durationMin": round(route["summary"].get("duration", 0) / 60),
        "line": _decode_polyline(route["geometry"]),
    }
    with _lock:
        _cache[cache_key] = (time.time(), result)
        if len(_cache) > 500:
            _cache.clear()
    return result


def respond(path):
    """Shared by Vercel and the local server: returns (status, headers, body bytes)."""
    q = urllib.parse.parse_qs(urllib.parse.urlparse(path).query)
    try:
        via = _point(q["via"][0]) if q.get("via") else None
        status, payload = 200, road(_point(q.get("from", [""])[0]), _point(q.get("to", [""])[0]), via)
    except BadRequest as e:
        status, payload = 400, {"error": str(e)}
    except RuntimeError as e:
        status, payload = 503, {"error": str(e)}
    except urllib.error.HTTPError as e:
        status, payload = (429 if e.code == 429 else 502), {"error": f"routing service error {e.code}"}
    except Exception as e:  # noqa: BLE001
        status, payload = 502, {"error": f"routing failed: {e}"}
    headers = {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": "*",
        "Cache-Control": "public, max-age=60, s-maxage=120" if status == 200 else "no-store",
    }
    return status, headers, json.dumps(payload).encode()


class handler(BaseHTTPRequestHandler):  # Vercel looks for a class named `handler`
    def do_GET(self):
        status, headers, body = respond(self.path)
        self.send_response(status)
        for k, v in headers.items():
            self.send_header(k, v)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, fmt, *args):
        pass  # don't log request URLs (they contain the user's rounded location)
