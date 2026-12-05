"""Any UPSRTC stop -> any UPSRTC stop: which buses are coming, when, and where they are now.

Used by api/trip.py and api/stops.py. Sources (UPSRTC's Margdarshi portal, not official APIs):

  * getStopAreaAndGroup.php - stop search by name -> id + classification (STOP_AREA / GROUP)
  * getBusBetweenStops.php  - today's trips that run from one stop to the other
  * getDynamicData.php      - buses on their way to a stop, with UPSRTC's live ETA
  * getGpsLiveData.php      - where each bus is now (shared with _busdata)

A bus is shown when it is on its way to the boarding stop on a trip that goes on to the
destination, its ETA is in the next few hours, and (when its GPS is fresh) it is close
enough to actually make that ETA. UPSRTC also lists trips that the same bus will run
later (tomorrow morning, say) while it's still on another duty; those are left out.
"""

import math
import re
import urllib.parse
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta

import _busdata as bd
import place

ETA_AHEAD_H = 6        # only buses due within this many hours
ETA_BEHIND_MIN = 10    # ...or due a few minutes ago (still at the stop)
GPS_FRESH_MIN = 20
MAX_KMPH = 90          # a bus can't be further away than this x hours to its ETA (+ slack)
SLACK_KM = 25
STOPS_TTL = 3600
DYNAMIC_TTL = 30
COORD_TTL = 30 * 24 * 3600


# --- portal calls (cached) --------------------------------------------------

def search_stops(query):
    """UPSRTC stops whose name contains `query` -> [{id, name, classification}]"""
    q = query.strip().lower()

    def load():
        rows = bd._fetch(f"{bd.BASE}/php/getStopAreaAndGroup.php?" + urllib.parse.urlencode({"query": q}))
        rows = rows if isinstance(rows, list) else []
        return [
            {"id": r["id"], "name": r["name"], "classification": r["classification"]}
            for r in rows
            if r.get("name") and r["name"].upper() != "UNKNOWN" and r.get("classification") in ("STOP_AREA", "GROUP")
        ]
    return bd._cached(("stops", q), STOPS_TTL, load)


def stop_by_name(name):
    """Exact-name STOP_AREA (for a group's member stations, e.g. KAISERBAGH in LUCKNOW)."""
    for s in search_stops(name):
        if s["name"] == name and s["classification"] == "STOP_AREA":
            return s
    return None


def between(frm, to, date_str):
    def load():
        rows = bd._fetch(f"{bd.BASE}/php/getBusBetweenStops.php", {
            "origin_id": frm["id"], "origin_classification": frm["classification"],
            "destination_id": to["id"], "destination_classification": to["classification"],
            "req_date": date_str, "service_type": "All Bus Types",
        })
        return rows if isinstance(rows, list) else []
    return bd._cached(("between", frm["id"], to["id"], date_str), bd.SCHEDULE_TTL, load)


def coming_to(stop_id):
    def load():
        d = bd._fetch(f"{bd.BASE}/php/getDynamicData.php?stop_code={int(stop_id)}")
        return (d.get("running_trip") or []) if isinstance(d, dict) else []
    return bd._cached(("dynamic", stop_id), DYNAMIC_TTL, load)


def coords(stop):
    """Where to put a stop on the map: OpenStreetMap's position for its name (cached).
    (UPSRTC's stop list has coordinates for only some stops, and none for the big
    city bus stations, so it isn't worth its 6 MB download.)"""
    def load():
        name = re.sub(r"\b(BUS STATION|BUS STAND|BUS ADDA|DEPOT|MOD|CUT)\b", "", stop["name"], flags=re.I).strip() or stop["name"]
        try:
            hits = place.search(name.title(), place.UP_VIEWBOX)
        except Exception:  # noqa: BLE001
            return None
        # a city/town of that name beats a village or shop of the same name
        rank = {"city": 0, "town": 1, "village": 2, "administrative": 3}
        best = min(hits, key=lambda h: rank.get(h.get("kind"), 4), default=None)
        return (best["lat"], best["lng"]) if best else None
    return bd._cached(("coords", stop["id"]), COORD_TTL, load)


def route_stops(line, trip):
    """Every stop of one trip, in order: [{name, code, sta}] (UPSRTC route timetable)."""
    def load():
        rows = bd._fetch(f"{bd.BASE}/php/getRouteTimetable.php?" + urllib.parse.urlencode({"id": line}))
        for r in rows if isinstance(rows, list) else []:
            if r.get("vj_code") == trip:
                times = r.get("stop_times") or {}
                return [
                    {"name": nice((v.get("stop_area_name") or "").strip()), "code": v.get("stop_area_code"),
                     "sta": (v.get("sta") or "")[:5]}
                    for _, v in sorted(times.items(), key=lambda kv: int(kv[0]))
                ]
        return []
    return bd._cached(("route", line, trip), 24 * 3600, load)


# --- helpers ----------------------------------------------------------------

def km_between(a, b):
    (la1, lo1), (la2, lo2) = a, b
    h = math.sin(math.radians(la2 - la1) / 2) ** 2 + \
        math.cos(math.radians(la1)) * math.cos(math.radians(la2)) * math.sin(math.radians(lo2 - lo1) / 2) ** 2
    return 6371 * 2 * math.asin(math.sqrt(h))


def nice(name):
    """'KAISERBAGH TO HARIDWAR VIA MORADABAD BUS STATION' -> 'Kaiserbagh to Haridwar via Moradabad Bus Station'"""
    small = {"TO": "to", "VIA": "via"}
    return " ".join(small.get(w, w if w in ("AC", "ISBT") else w.capitalize()) for w in (name or "").split())


def _minutes(hms):
    h, m = (int(x) for x in hms.split(":")[:2])
    return h * 60 + m


def parse_stop(s):
    """'10803:STOP_AREA:HARDOI' -> {id, classification, name}"""
    parts = (s or "").split(":", 2)
    if len(parts) < 2 or not parts[0].isdigit() or parts[1] not in ("STOP_AREA", "GROUP"):
        raise ValueError("stop must look like id:STOP_AREA:NAME or id:GROUP:NAME")
    return {"id": int(parts[0]), "classification": parts[1], "name": (parts[2] if len(parts) > 2 else "").upper()}


# --- the answer -------------------------------------------------------------

def build(frm, to):
    now = bd.now_ist()
    day = now.date()
    pool = ThreadPoolExecutor(max_workers=8)
    fleet_job = pool.submit(bd.gps)                       # the slow one (~7 MB): start it first
    from_job, to_job = pool.submit(coords, frm), pool.submit(coords, to)
    rows = between(frm, to, day.strftime("%Y-%m-%d"))

    # One row per trip (a city group can list the same trip from several of its stations;
    # keep the row for the station where the bus calls first)
    trips = {}
    for r in rows:
        tid = r.get("trip_id")
        if tid and (tid not in trips or (r.get("from_arrival_time") or "") < (trips[tid].get("from_arrival_time") or "")):
            trips[tid] = r

    # Stations where people board: the stop itself, or each station of a city group
    from_names = sorted({r.get("from_stop_name") for r in trips.values() if r.get("from_stop_name")})
    if frm["classification"] == "STOP_AREA":
        boarding = [frm]
    else:
        boarding = [s for s in pool.map(stop_by_name, from_names[:8]) if s]
    coming = dict(zip((s["id"] for s in boarding), pool.map(lambda s: coming_to(s["id"]), boarding)))

    from_xy, to_xy = from_job.result(), to_job.result()
    fleet = fleet_job.result()
    pool.shutdown(wait=False)
    by_reg = {g["bus_id"]: g for g in fleet} if fleet else {}

    buses = {}
    for stop in boarding:
        for t in coming[stop["id"]]:
            row = trips.get(t.get("vehicle_journey_code"))
            reg = t.get("reg_num")
            if not row or not reg:
                continue
            if frm["classification"] == "GROUP" and row.get("from_stop_name") != stop["name"]:
                continue
            eta = bd.portal_time(t.get("eta"))
            if not eta or not (now - timedelta(minutes=ETA_BEHIND_MIN) <= eta <= now + timedelta(hours=ETA_AHEAD_H)):
                continue

            g = by_reg.get(reg)
            seen = bd.portal_time(g.get("timestamp")) if g else None
            fresh = bool(seen and now - seen <= timedelta(minutes=GPS_FRESH_MIN))
            lat = lng = dist = None
            if fresh:
                lat, lng = float(g["latitude"]), float(g["longitude"])
                if from_xy:  # (for a city, its centre: its bus stations are within a few km)
                    dist = km_between((lat, lng), from_xy)
                    hours = max(0.0, (eta - now).total_seconds() / 3600)
                    if dist > hours * MAX_KMPH + SLACK_KM:
                        continue  # the bus is busy elsewhere; this trip is for later

            # Arrival at the destination: UPSRTC's ETA here + the timetabled journey time
            arrive = None
            if row.get("from_arrival_time") and row.get("to_arrival_time"):
                mins = (_minutes(row["to_arrival_time"]) - _minutes(row["from_arrival_time"])) % (24 * 60)
                arrive = eta + timedelta(minutes=mins)

            speed = round(float((g or {}).get("speed") or 0))
            bus = {
                "number": reg,
                "lat": lat, "lng": lng,
                "speed": speed if fresh else None,
                "moving": fresh and speed >= bd.MOVING_KMPH,
                "updatedAt": seen.isoformat() if seen else None,
                "route": nice(t.get("route_desc") or row.get("route_desc")),
                "type": (t.get("service_type_name") or row.get("service_type_name") or "").title(),
                "boardAt": nice(stop["name"]),
                "boardCode": stop["id"],
                "alightAt": nice(row.get("to_stop_name")),
                "line": row.get("line_name"),
                "trip": t.get("vehicle_journey_code"),
                "eta": bd.hhmm(eta),
                "etaMin": max(0, round((eta - now).total_seconds() / 60)),
                "scheduled": (t.get("sta") or "")[:5],
                "late": t.get("STATUS") == "Delayed",
                "arrive": bd.hhmm(arrive),
                "distKm": round(dist, 1) if dist is not None else None,
            }
            if reg not in buses or bus["etaMin"] < buses[reg]["etaMin"]:
                buses[reg] = bus

    table = sorted(
        ({
            "departure": (r.get("from_arrival_time") or "")[:5],
            "arrival": (r.get("to_arrival_time") or "")[:5],
            "number": r.get("reg_num") or "",
            "type": (r.get("service_type_name") or "").title(),
            "route": nice(r.get("route_desc")),
            "boardAt": nice(r.get("from_stop_name")),
        } for r in trips.values()),
        key=lambda x: (x["departure"], x["arrival"]),
    )

    def point(s, xy):
        return {"name": nice(s["name"]), "lat": xy[0] if xy else None, "lng": xy[1] if xy else None}

    return {
        "mode": "network",
        "from": point(frm, from_xy),
        "to": point(to, to_xy),
        "fetchedAt": now.isoformat(),
        "gpsAvailable": fleet is not None,
        "buses": sorted(buses.values(), key=lambda b: b["etaMin"]),
        "timetable": table,
    }
