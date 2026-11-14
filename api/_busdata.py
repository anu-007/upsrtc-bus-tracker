"""Bus data for the Kanpur <-> Hardoi tracker: build(dir) -> JSON-ready dict.

Used by api/buses.py (Vercel) and server.py (local). Data comes from endpoints used by
UPSRTC's public Margdarshi portal (https://margdarshi.upsrtcvlt.com):

  * getBusBetweenStops.php - today's timetable for the direction; some trips name a bus
  * getStaticData.php      - Hardoi arrivals/departures board; names buses for more trips
  * getGpsLiveData.php     - live GPS for the whole fleet (~7 MB, so cached)

The timetable's bus numbers are often stale (the bus is on another trip, or parked),
so a bus is shown only when its own GPS says so: it is on one of the two
Kanpur-Hardoi roads (routes.json), the reading is recent, and it is heading the right
way. Buses found on the road that the timetable doesn't mention are shown without
timings. These are not official/documented endpoints and can change at any time.
"""

import json
import math
import re
import ssl
import threading
import time
import urllib.parse
import urllib.request
from collections import defaultdict, deque
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
BASE = "https://margdarshi.upsrtcvlt.com"
KANPUR = {"id": 7, "classification": "GROUP"}          # all Kanpur bus stations
HARDOI = {"id": 10803, "classification": "STOP_AREA"}
KANPUR_STATIONS = re.compile(r"JHAKARKATI|RAWATPUR|KANPUR|FAZALGANJ|CHUNNIGANJ|KIDWAI", re.I)

# sign: +1 = travelling along routes.json (Kanpur -> Hardoi), -1 = the other way
DIRECTIONS = {
    "to-hardoi": {"origin": KANPUR, "dest": HARDOI, "sign": 1, "from": "Kanpur", "to": "Hardoi"},
    "to-kanpur": {"origin": HARDOI, "dest": KANPUR, "sign": -1, "from": "Hardoi", "to": "Kanpur"},
}

GPS_TTL = 30          # seconds; the portal itself refreshes about this often
SCHEDULE_TTL = 600    # seconds
IST = timezone(timedelta(hours=5, minutes=30))

# Matching rules
CORRIDOR_KM = 2.5     # max distance from the road
MAX_AGE_MIN = 20      # ignore GPS older than this
KANPUR_ZONE_KM = 3    # this close to the Kanpur end = at the bus station
HARDOI_ZONE_KM = 4    # this close to the Hardoi end = at the bus station
MOVING_KMPH = 5
JUNCTION_BUFFER_KM = 6  # Unnao / Bilhaur towns: other highways run through, so extend the shared stretch
AVG_KMPH = 38         # for rough ETA (ordinary buses incl. stops)

HEADERS = {
    "User-Agent": "Mozilla/5.0 (bus-track personal app)",
    "Referer": f"{BASE}/travellerInformation.html",
    "X-Requested-With": "XMLHttpRequest",
}

try:
    import certifi  # optional: fixes SSL on some macOS Python installs
    SSL_CTX = ssl.create_default_context(cafile=certifi.where())
except ImportError:
    SSL_CTX = ssl.create_default_context()

ROUTES = json.loads((ROOT / "docs" / "routes.json").read_text())

_cache = {}
_lock = threading.Lock()
_history = defaultdict(lambda: deque(maxlen=6))   # reg -> [(timestamp, route, progress_km)]


# --- fetching ---------------------------------------------------------------

def _fetch(url, data=None, timeout=40):
    body = urllib.parse.urlencode(data).encode() if data is not None else None
    req = urllib.request.Request(url, data=body, headers=HEADERS, method="POST" if body is not None else "GET")
    with urllib.request.urlopen(req, timeout=timeout, context=SSL_CTX) as r:
        return json.loads(r.read().decode("utf-8"))


def _cached(key, ttl, loader):
    with _lock:
        hit = _cache.get(key)
        if hit and time.time() - hit[0] < ttl:
            return hit[1]
    value = loader()
    with _lock:
        _cache[key] = (time.time(), value)
    return value


def timetable(d, date_str):
    def load():
        rows = _fetch(f"{BASE}/php/getBusBetweenStops.php", {
            "origin_id": d["origin"]["id"], "origin_classification": d["origin"]["classification"],
            "destination_id": d["dest"]["id"], "destination_classification": d["dest"]["classification"],
            "req_date": date_str, "service_type": "All Bus Types",
        })
        return rows if isinstance(rows, list) else []
    return _cached(("timetable", d["to"], date_str), SCHEDULE_TTL, load)


def hardoi_board():
    def load():
        rows = _fetch(f"{BASE}/libis_upsrtc/php/getStaticData.php?stop_code={HARDOI['id']}&plate_code=&lang_id=eng")
        return rows if isinstance(rows, list) else []
    return _cached("board", SCHEDULE_TTL, load)


def gps():
    """Fleet GPS, or None when the portal's feed is down (it then replies with just "F")."""
    def load():
        try:
            rows = _fetch(f"{BASE}/php/getGpsLiveData.php", data={}, timeout=60)
        except (ValueError, OSError):
            return None
        if not isinstance(rows, list):
            return None
        return [r for r in rows if r.get("bus_id") and r.get("latitude") and r.get("longitude")]
    return _cached("gps", GPS_TTL, load)


# --- time helpers -----------------------------------------------------------

def now_ist():
    return datetime.now(IST)


def portal_time(s):
    """Portal timestamps are IST even though they end in 'Z'."""
    if not s:
        return None
    try:
        return datetime.fromisoformat(s.replace("Z", "")).replace(tzinfo=IST)
    except ValueError:
        return None


def clock_today(hms, day):
    """'25:10:00' style times (past midnight) -> datetime on/after `day`."""
    if not hms:
        return None
    h, m = (int(x) for x in hms.split(":")[:2])
    return datetime(day.year, day.month, day.day, tzinfo=IST) + timedelta(hours=h, minutes=m)


def hhmm(dt):
    return dt.strftime("%H:%M") if dt else ""


# --- geometry ---------------------------------------------------------------

def _xy(lat, lng, lat0):
    return (lng * 111.32 * math.cos(math.radians(lat0)), lat * 110.57)


def _prepare(route):
    line = route["line"]
    lat0 = line[0][0]
    pts = [_xy(a, b, lat0) for a, b in line]
    cum = [0.0]
    for i in range(1, len(pts)):
        cum.append(cum[-1] + math.dist(pts[i - 1], pts[i]))
    route.update(_pts=pts, _cum=cum, _lat0=lat0)


for _r in ROUTES.values():
    _prepare(_r)

LAT_MIN = min(p[0] for r in ROUTES.values() for p in r["line"]) - 0.05
LAT_MAX = max(p[0] for r in ROUTES.values() for p in r["line"]) + 0.05
LNG_MIN = min(p[1] for r in ROUTES.values() for p in r["line"]) - 0.05
LNG_MAX = max(p[1] for r in ROUTES.values() for p in r["line"]) + 0.05


def project_on(key, lat, lng):
    """Nearest point on one route -> (distance_km, progress_km_from_kanpur)."""
    r = ROUTES[key]
    p = _xy(lat, lng, r["_lat0"])
    pts, cum = r["_pts"], r["_cum"]
    best = None
    for i in range(len(pts) - 1):
        ax, ay = pts[i]
        bx, by = pts[i + 1]
        dx, dy = bx - ax, by - ay
        seg2 = dx * dx + dy * dy or 1e-9
        t = max(0.0, min(1.0, ((p[0] - ax) * dx + (p[1] - ay) * dy) / seg2))
        d = math.hypot(p[0] - (ax + t * dx), p[1] - (ay + t * dy))
        if best is None or d < best[0]:
            best = (d, cum[i] + t * math.sqrt(seg2))
    return best


def project(lat, lng):
    """Nearest point on any route -> (route_key, distance_km, progress_km_from_kanpur)."""
    return min(((key, *project_on(key, lat, lng)) for key in ROUTES), key=lambda x: x[1])


def route_bearing(route, progress):
    r = ROUTES[route]
    cum, pts = r["_cum"], r["_pts"]
    i = next((k for k in range(len(cum) - 1) if cum[k + 1] >= progress), len(cum) - 2)
    dx, dy = pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]
    return (math.degrees(math.atan2(dx, dy)) + 360) % 360


# Towns along each road, for "near X" / "between X and Y" (UPSRTC's own place names
# are sometimes wrong). Positions are measured along the road once at startup.
_TOWN_COORDS = {
    "कानपुर": (26.4499, 80.3319), "उन्नाव": (26.5393, 80.4878), "सफीपुर": (26.7330, 80.3426),
    "बांगरमऊ": (26.8890, 80.2110), "मल्लावां": (27.0595, 80.1490), "हरदोई": (27.3965, 80.1310),
    "चौबेपुर": (26.6260, 80.1990), "बिल्हौर": (26.8430, 80.0670), "बिलग्राम": (27.1750, 80.0330),
}
_ROUTE_TOWNS = {
    "unnao": ["कानपुर", "उन्नाव", "सफीपुर", "बांगरमऊ", "मल्लावां", "हरदोई"],
    "bilhaur": ["कानपुर", "चौबेपुर", "बिल्हौर", "बिलग्राम", "हरदोई"],
}
TOWNS_ALONG = {
    key: sorted((project_on(key, *_TOWN_COORDS[n])[1], n) for n in names)
    for key, names in _ROUTE_TOWNS.items() if key in ROUTES
}


def near_town(route, progress):
    towns = TOWNS_ALONG.get(route) or []
    for km, name in towns:
        if abs(km - progress) <= 4:
            return f"{name} के पास"
    before = [n for km, n in towns if km < progress]
    after = [n for km, n in towns if km > progress]
    if before and after:
        return f"{before[-1]} और {after[0]} के बीच"
    return f"{(before or after)[-1 if before else 0]} के पास"


def angle_diff(a, b):
    return abs((a - b + 180) % 360 - 180)


def heading_sign(reg, route, progress, heading, speed, ts):
    """+1 heading towards Hardoi, -1 towards Kanpur, 0 unknown."""
    hist = _history[reg]
    if not hist or hist[-1][0] != ts:
        hist.append((ts, route, progress))
    if speed >= MOVING_KMPH and heading is not None:
        diff = angle_diff(float(heading), route_bearing(route, progress))
        if diff <= 60:
            return 1
        if diff >= 120:
            return -1
    same = [h for h in hist if h[1] == route]
    if len(same) >= 2 and abs(same[-1][2] - same[0][2]) >= 0.5:
        return 1 if same[-1][2] > same[0][2] else -1
    return 0


# --- trips ------------------------------------------------------------------

def trips_for(d, day):
    """All of today's trips in this direction, one per trip, with the bus when named."""
    rows = timetable(d, day.strftime("%Y-%m-%d"))
    trips = {}
    for r in rows:
        tid = r.get("trip_id")
        dep = clock_today(r.get("from_arrival_time"), day)
        arr = clock_today(r.get("to_arrival_time"), day)
        t = trips.get(tid)
        if t is None:
            trips[tid] = t = {"number": r.get("reg_num"), "departure": dep, "arrival": arr,
                              "fromStop": (r.get("from_stop_name") or "").title(),
                              "toStop": (r.get("to_stop_name") or "").title(),
                              "type": (r.get("service_type_name") or "").title(),
                              "route": (r.get("route_desc") or "").title()}
        # Kanpur side has several stations: board at the first one, get off at the last one
        if d["sign"] > 0 and dep and (t["departure"] is None or dep < t["departure"]):
            t["departure"], t["fromStop"] = dep, (r.get("from_stop_name") or "").title()
        if d["sign"] < 0 and arr and (t["arrival"] is None or arr > t["arrival"]):
            t["arrival"], t["toStop"] = arr, (r.get("to_stop_name") or "").title()
        t["number"] = t["number"] or r.get("reg_num")
    trips = list(trips.values())

    # The Hardoi board names buses for trips the timetable leaves blank
    for r in hardoi_board():
        reg, desc = r.get("reg_num"), r.get("route_desc") or ""
        if not reg or not KANPUR_STATIONS.search(desc):
            continue
        if d["sign"] > 0 and r.get("route_destination") == "HDI":
            when, field = portal_time(r.get("sta")), "arrival"
        elif d["sign"] < 0 and r.get("route_origin") == "HDI":
            when, field = portal_time(r.get("std")), "departure"
        else:
            continue
        if not when:
            continue
        match = next((t for t in trips if t[field] and abs((t[field] - when).total_seconds()) < 600
                      and (t["number"] in (None, reg))), None)
        if match:
            match["number"] = reg
        else:
            trips.append({"number": reg, "departure": when if field == "departure" else None,
                          "arrival": when if field == "arrival" else None,
                          "fromStop": d["from"], "toStop": d["to"],
                          "type": (r.get("service_type_name") or "").title(), "route": desc.title()})
    trips.sort(key=lambda t: t["departure"] or (t["arrival"] - timedelta(hours=4)))
    return trips


def current_trip(trips, reg, now):
    """This bus's trip whose time window contains now, if any."""
    best, best_gap = None, None
    for t in trips:
        if t["number"] != reg:
            continue
        start = t["departure"] or t["arrival"] - timedelta(hours=4)
        end = (t["arrival"] or start + timedelta(hours=4)) + timedelta(minutes=90)
        if start - timedelta(minutes=30) <= now <= end:
            gap = abs((now - start).total_seconds())
            if best is None or gap < best_gap:
                best, best_gap = t, gap
    return best


def trip_json(t):
    return {"number": t["number"], "departure": hhmm(t["departure"]), "arrival": hhmm(t["arrival"]),
            "fromStop": t["fromStop"], "toStop": t["toStop"], "type": t["type"], "route": t["route"]}


# --- main -------------------------------------------------------------------

def build(dir_key):
    d = DIRECTIONS[dir_key]
    now = now_ist()
    trips = trips_for(d, now.date())
    named = {t["number"] for t in trips if t["number"]}
    fleet = gps()
    buses = []

    for g in fleet or []:
        lat, lng = float(g["latitude"]), float(g["longitude"])
        if not (LAT_MIN <= lat <= LAT_MAX and LNG_MIN <= lng <= LNG_MAX):
            continue
        reg = g["bus_id"]
        ts = portal_time(g.get("timestamp"))
        if not ts or (now - ts).total_seconds() / 60 > MAX_AGE_MIN:
            continue
        key, dist, progress = project(lat, lng)
        if dist > CORRIDOR_KM:
            continue

        route = ROUTES[key]
        speed = float(g.get("speed") or 0)
        sign = heading_sign(reg, key, progress, g.get("heading"), speed, g.get("timestamp"))
        to_hardoi_km = route["lengthKm"] - progress
        remaining = to_hardoi_km if d["sign"] > 0 else progress
        travelled = route["lengthKm"] - remaining
        linked = reg in named

        trip = current_trip(trips, reg, now) if linked else None
        if sign != d["sign"]:
            # wrong way, or direction unknown: keep only a bus stopped mid-route whose
            # scheduled trip in this direction is happening now
            if not (sign == 0 and trip):
                continue
        if progress <= KANPUR_ZONE_KM or to_hardoi_km <= HARDOI_ZONE_KM:
            # still at a bus station: show only if it's a listed bus pulling out
            if not (linked and sign == d["sign"] and speed >= MOVING_KMPH and travelled < remaining):
                continue
        if not linked and "expressway" in (g.get("zone_name") or "").lower():
            continue  # Agra–Lucknow Expressway runs close to the Bilhaur road; not our buses
        if progress < route["sharedUntilKm"] + JUNCTION_BUFFER_KM and not linked:
            continue  # this stretch is shared with other big routes; trust only listed buses

        buses.append({
            "number": reg,
            "lat": lat, "lng": lng,
            "place": near_town(key, progress),
            "speed": round(speed),
            "moving": speed >= MOVING_KMPH,
            "updatedAt": ts.isoformat(),
            "route": key,
            "via": route["name"],
            "fromKanpurKm": round(progress, 2),   # position along the road, for distance-to-user
            "remainingKm": round(remaining),
            "progress": round(travelled / route["lengthKm"], 3),
            "etaMin": round(remaining / AVG_KMPH * 60),
            "trip": trip_json(trip) if trip else None,
        })

    buses.sort(key=lambda b: b["remainingKm"])
    return {"dir": dir_key, "from": d["from"], "to": d["to"], "fetchedAt": now.isoformat(),
            "gpsAvailable": fleet is not None, "buses": buses,
            "timetable": [trip_json(t) for t in trips]}
