"""Vercel serverless function: GET /api/place?q=<place name>

Finds a place (village, town, landmark) by name around the Kanpur-Hardoi roads, using
OpenStreetMap's Nominatim search (no key needed; its usage policy allows light use with
caching and an identifying User-Agent). The app checks whether each result is actually on
a bus road. Searches aren't logged.
"""

import json
import ssl
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler

SEARCH_URL = "https://nominatim.openstreetmap.org/search"
USER_AGENT = "upsrtc-bus-tracker/1.0 (+https://upsrtc-bus-tracker.vercel.app)"
CACHE_TTL = 24 * 3600   # place locations don't change
# Only search the area around the two roads
VIEWBOX = "79.8,27.6,80.7,26.2"   # left,top,right,bottom (Kanpur-Hardoi roads)
UP_VIEWBOX = "77.0,30.5,84.7,23.8"  # all of Uttar Pradesh
# Keep places people would travel from/to; drop shops, cafes and the like
KEEP = {
    "place": None,                                   # city, town, village, hamlet, suburb...
    "boundary": {"administrative"},
    "railway": {"station", "halt"},
    "highway": {"bus_stop"},
    "amenity": {"bus_station"},
}

try:
    import certifi
    SSL_CTX = ssl.create_default_context(cafile=certifi.where())
except ImportError:
    SSL_CTX = ssl.create_default_context()

_cache = {}
_lock = threading.Lock()
_last_call = [0.0]   # Nominatim allows at most 1 request a second


class BadRequest(ValueError):
    pass


def search(text, viewbox=VIEWBOX):
    ck = (viewbox, text.lower())
    with _lock:
        hit = _cache.get(ck)
        if hit and time.time() - hit[0] < CACHE_TTL:
            return hit[1]
    params = {
        "q": text,
        "format": "jsonv2",
        "limit": 25,
        "countrycodes": "in",
        "viewbox": viewbox,
        "bounded": 1,
        "accept-language": "hi,en",
    }
    req = urllib.request.Request(f"{SEARCH_URL}?{urllib.parse.urlencode(params)}", headers={
        "User-Agent": USER_AGENT,
        "Accept": "application/json",
    })
    with _lock:
        wait = 1.0 - (time.time() - _last_call[0])
        if wait > 0:
            time.sleep(wait)
        _last_call[0] = time.time()
    with urllib.request.urlopen(req, timeout=15, context=SSL_CTX) as r:
        data = json.loads(r.read().decode("utf-8"))
    places = [{
        "name": p.get("name") or text,
        "label": p.get("display_name") or p.get("name") or text,
        "lat": round(float(p["lat"]), 5),
        "lng": round(float(p["lon"]), 5),
        "kind": p.get("type") or "",
    } for p in data
        if p.get("category") in KEEP and (KEEP[p["category"]] is None or p.get("type") in KEEP[p["category"]])
    ][:8]
    with _lock:
        _cache[ck] = (time.time(), places)
        if len(_cache) > 1000:
            _cache.clear()
    return places


def respond(path):
    """Shared by Vercel and the local server: returns (status, headers, body bytes)."""
    q = urllib.parse.parse_qs(urllib.parse.urlparse(path).query)
    text = (q.get("q", [""])[0] or "").strip()
    try:
        if not (2 <= len(text) <= 60):
            raise BadRequest("q must be 2-60 characters")
        status, payload = 200, {"places": search(text)}
    except BadRequest as e:
        status, payload = 400, {"error": str(e)}
    except urllib.error.HTTPError as e:
        status, payload = (429 if e.code == 429 else 502), {"error": f"place search error {e.code}"}
    except Exception as e:  # noqa: BLE001
        status, payload = 502, {"error": f"place search failed: {e}"}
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

    def log_message(self, fmt, *args):
        pass  # don't log searched place names
