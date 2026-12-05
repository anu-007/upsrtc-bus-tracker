// UPSRTC bus tracker. Data: /api/buses (Kanpur-Hardoi roads, with routes.json) and /api/trip (any two UPSRTC stops).

const REFRESH_MS = 30000;
const API_BASE = window.API_BASE || "";
const PLACE = { Kanpur: "कानपुर", Hardoi: "हरदोई" };
const TERMINALS = [
  { name: "कानपुर", lat: 26.4499, lng: 80.3319 },
  { name: "हरदोई", lat: 27.3965, lng: 80.131 },
];

const listEl = document.getElementById("list");
const statusEl = document.getElementById("status");

// --- state -------------------------------------------------------------------
// Direction comes from कहाँ से / कहाँ तक (default कानपुर → हरदोई)
let dir = null;

let data = null;
let selected = null;
let showAllTimes = false;
let requestId = 0;
const markers = {};

// My location (only kept in this browser, never sent anywhere)
let me = null;            // { lat, lng, acc }
let locState = "off";     // off | asking | on | denied | error | unsupported
let locWatch = null;
let fitBusAndMe = false;  // zoom to show bus + me once, after a fresh location

// --- map ---------------------------------------------------------------------
const map = L.map("map", { zoomControl: false });
L.control.zoom({ position: "topright", zoomInTitle: "ज़ूम इन", zoomOutTitle: "ज़ूम आउट" }).addTo(map);
L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
  maxZoom: 18,
  attribution: "&copy; OpenStreetMap",
}).addTo(map);

const terminalMarkers = TERMINALS.map((s) =>
  L.circleMarker([s.lat, s.lng], { radius: 6, color: "#374151", fillColor: "#fff", fillOpacity: 1, weight: 2 })
    .bindTooltip(s.name, { permanent: true, direction: "right", offset: [8, 0] })
    .addTo(map)
);

// Road shapes. Also kept (with distances along each road) to measure bus-to-me distance.
let routes = {};
const routeLayers = {};
const ROUTE_STYLE = {
  normal: { color: "#6b7280", weight: 4, opacity: 0.35 },
  selected: { color: "#c2410c", weight: 4, opacity: 0.3 },  // the selected bus's road
  faded: { color: "#6b7280", weight: 3, opacity: 0.12 },    // the other road
};
let aheadLine = null; // bold line: selected bus -> its destination
const toXY = (lat, lng, lat0) => [lng * 111.32 * Math.cos((lat0 * Math.PI) / 180), lat * 110.57];

const routesReady = fetch("routes.json")
  .then((r) => (r.ok ? r.json() : {}))
  .then((data) => {
    for (const [key, route] of Object.entries(data)) {
      routeLayers[key] = L.polyline(route.line, ROUTE_STYLE.normal).addTo(map);
      const lat0 = route.line[0][0];
      const pts = route.line.map(([a, b]) => toXY(a, b, lat0));
      const cum = [0];
      for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
      routes[key] = { ...route, lat0, pts, cum };
    }
    render();
  })
  .catch(() => {});

// Nearest point on a road -> { distKm from the road, alongKm from Kanpur }
function projectOn(routeKey, lat, lng) {
  const r = routes[routeKey];
  if (!r) return null;
  const [px, py] = toXY(lat, lng, r.lat0);
  let best = null;
  for (let i = 0; i < r.pts.length - 1; i++) {
    const [ax, ay] = r.pts[i];
    const [bx, by] = r.pts[i + 1];
    const dx = bx - ax, dy = by - ay;
    const len2 = dx * dx + dy * dy || 1e-9;
    const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2));
    const d = Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
    if (!best || d < best.distKm) best = { distKm: d, alongKm: r.cum[i] + t * Math.sqrt(len2) };
  }
  return best;
}

function straightKm(a, b) {
  const R = 6371, rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad, dLng = (b.lng - a.lng) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

// --- कहाँ से / कहाँ तक (search by place) ------------------------------------
// Two ways to track:
//  * "corridor": both places on the Kanpur-Hardoi roads -> GPS matching along those roads
//    (/api/buses; finds every bus on the road, even ones UPSRTC hasn't put on a trip)
//  * "network": any two UPSRTC stops -> UPSRTC's own list of buses heading to the stop
//    (/api/trip), with their live GPS
// Towns on the two roads (with their UPSRTC stop); other places are UPSRTC stops
// (/api/stops) or, along the two roads, any village (/api/place).
const stopOf = (id, classification, name) => ({ id, classification, name });
const TOWNS = [
  { name: "कानपुर", en: "kanpur", lat: 26.4499, lng: 80.3319, stop: stopOf(7, "GROUP", "KANPUR") },
  { name: "उन्नाव", en: "unnao", lat: 26.5393, lng: 80.4878, stop: stopOf(11931, "STOP_AREA", "UNNAO") },
  { name: "सफीपुर", en: "safipur", lat: 26.733, lng: 80.3426, stop: stopOf(11706, "STOP_AREA", "SAFIPUR") },
  { name: "बांगरमऊ", en: "bangarmau", lat: 26.889, lng: 80.211, stop: stopOf(11482, "STOP_AREA", "BANGARMAU") },
  { name: "मल्लावां", en: "mallawan", lat: 27.0595, lng: 80.149, stop: stopOf(13320, "STOP_AREA", "MALLAWAN") },
  { name: "चौबेपुर", en: "chaubepur", lat: 26.626, lng: 80.199, stop: stopOf(24497, "STOP_AREA", "CHAUBEPUR KANPUR") },
  { name: "बिल्हौर", en: "bilhaur", lat: 26.843, lng: 80.067, stop: stopOf(11543, "STOP_AREA", "BILHAUR") },
  { name: "बिलग्राम", en: "bilgram", lat: 27.175, lng: 80.033, stop: stopOf(11064, "STOP_AREA", "BILGRAM") },
  { name: "हरदोई", en: "hardoi", lat: 27.3965, lng: 80.131, stop: stopOf(10803, "STOP_AREA", "HARDOI") },
];
// Bigger cities by Hindi name -> UPSRTC stop name (looked up when chosen)
const CITIES = [
  ["लखनऊ", "lucknow", "LUCKNOW"], ["सीतापुर", "sitapur", "SITAPUR"], ["लखीमपुर", "lakhimpur", "LAKHIMPUR"],
  ["शाहजहांपुर", "shahjahanpur", "SHAHJAHANPUR"], ["बरेली", "bareilly", "BAREILLY"], ["पीलीभीत", "pilibhit", "PILIBHIT"],
  ["फर्रुखाबाद", "farrukhabad", "FARRUKHABAD"], ["कन्नौज", "kannauj", "KANNAUJ"], ["इटावा", "etawah", "ETAWAH"],
  ["मैनपुरी", "mainpuri", "MAINPURI"], ["एटा", "etah", "ETAH BUS STATION"], ["फिरोजाबाद", "firozabad", "FIROZABAD"],
  ["आगरा", "agra", "AGRA"], ["मथुरा", "mathura", "MATHURA"], ["अलीगढ़", "aligarh", "ALIGARH"],
  ["बदायूं", "badaun", "BADAUN"], ["मुरादाबाद", "moradabad", "MORADABAD"], ["रामपुर", "rampur", "RAMPUR BUS STATION"],
  ["मेरठ", "meerut", "MEERUT"], ["गाजियाबाद", "ghaziabad", "GHAZIABAD"], ["दिल्ली", "delhi", "DELHI"],
  ["नोएडा", "noida", "NOIDA SECTOR 37"], ["हापुड़", "hapur", "HAPUR"], ["बुलंदशहर", "bulandshahr", "BULANDSHAHR"],
  ["मुजफ्फरनगर", "muzaffarnagar", "MUZAFFAR NAGAR"], ["सहारनपुर", "saharanpur", "SAHARANPUR"], ["हरिद्वार", "haridwar", "HARIDWAR"],
  ["झांसी", "jhansi", "JHANSI"], ["उरई", "orai", "ORAI"], ["बांदा", "banda", "BANDA"], ["फतेहपुर", "fatehpur", "FATEHPUR"],
  ["प्रयागराज", "prayagraj", "PRAYAGRAJ"], ["वाराणसी", "varanasi", "VARANASI"], ["मिर्जापुर", "mirzapur", "MIRZAPUR"],
  ["जौनपुर", "jaunpur", "JAUNPUR"], ["आजमगढ़", "azamgarh", "AZAMGARH BUS STATION"], ["प्रतापगढ़", "pratapgarh", "PRATAPGARH BUS STATION"],
  ["रायबरेली", "raebareli", "RAEBARELI"], ["सुल्तानपुर", "sultanpur", "SULTANPUR"], ["बाराबंकी", "barabanki", "BARABANKI"],
  ["अयोध्या", "ayodhya", "AYODHYA"], ["गोंडा", "gonda", "GONDA"], ["बहराइच", "bahraich", "BAHRAICH"],
  ["बस्ती", "basti", "BASTI BUS STATION"], ["गोरखपुर", "gorakhpur", "GORAKHPUR"], ["शाहाबाद", "shahabad", "SHAHABAD"],
  ["संडीला", "sandila", "SANDILA"],
].map(([name, en, upsrtc]) => ({ name, en, upsrtc }));
const PLACE_ROAD_KM = 4; // a town centre can be a little off the highway
let trip = null;         // corridor: { mode, key, from, to, routes: [{ key, fromKm, toKm }], dir, full } | network: { mode, key, from, to }
const DEFAULT_TRIP = ["कानपुर", "हरदोई"];
let tripMarkers = [];

const norm = (t) => t.normalize("NFC").trim().toLowerCase();

// Which roads pass by this place, and how far along each road (km from Kanpur)
function onRoads(p) {
  return Object.keys(routes)
    .map((key) => ({ key, hit: projectOn(key, p.lat, p.lng) }))
    .filter((x) => x.hit && x.hit.distKm <= PLACE_ROAD_KM)
    .map((x) => ({ key: x.key, km: x.hit.alongKm }));
}

// Places chosen from the suggestions (exact spot), by name
const picked = new Map();

// UPSRTC stops whose name contains q (cached)
const stopCache = new Map();
async function fetchStops(q) {
  const k = norm(q);
  if (!stopCache.has(k)) {
    stopCache.set(k, fetch(`${API_BASE}/api/stops?q=${encodeURIComponent(k)}`)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(r.status))))
      .then((b) => b.stops || [])
      .catch((e) => { stopCache.delete(k); throw e; }));
  }
  return stopCache.get(k);
}

// "KAISERBAGH BUS STATION" -> "Kaiserbagh Bus Station"
const niceStop = (n) => n.toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase());

async function cityPlace(c) {
  const stops = await fetchStops(c.upsrtc.toLowerCase());
  const s = stops.find((x) => x.name === c.upsrtc) || stops[0];
  return s ? { name: c.name, stop: s } : { notFound: c.name };
}

async function resolvePlace(text) {
  const t = norm(text || "");
  if (!t) return null;
  if (picked.has(t)) return picked.get(t);
  const town = TOWNS.find((x) => norm(x.name) === t || x.en === t) ||
    TOWNS.find((x) => norm(x.name).startsWith(t) || x.en.startsWith(t));
  if (town) return { name: town.name, lat: town.lat, lng: town.lng, stop: town.stop };
  const city = CITIES.find((x) => norm(x.name) === t || x.en === t) ||
    CITIES.find((x) => norm(x.name).startsWith(t) || x.en.startsWith(t));
  if (city) return cityPlace(city);
  // a UPSRTC stop of exactly that name
  const stop = (await fetchStops(t).catch(() => [])).find((x) => norm(x.name) === t);
  if (stop) return { name: niceStop(stop.name), stop };
  // a village next to the Kanpur-Hardoi roads
  const res = await fetch(`${API_BASE}/api/place?q=${encodeURIComponent(text.trim())}`);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || res.status);
  const hit = (body.places || []).find((p) => onRoads(p).length);
  return hit ? { name: hit.name, lat: hit.lat, lng: hit.lng } : { notFound: text.trim() };
}

// Corridor tracking when both places are on the Kanpur-Hardoi roads, else UPSRTC's network
function buildTrip(from, to) {
  const onCorridor = (p) => !p || (p.lat != null && onRoads(p).length > 0);
  if (onCorridor(from) && onCorridor(to)) {
    const t = buildCorridorTrip(from, to);
    if (!t.error || !(from?.stop && to?.stop)) return t;
  }
  if (!from || !to) return { error: "दोनों जगहें लिखें: कहाँ से और कहाँ तक।" };
  const missing = [from, to].find((p) => !p.stop);
  if (missing) return { error: `“${missing.name}” पर UPSRTC का बस स्टॉप नहीं मिला। सुझावों में से पास का बस स्टेशन चुनें।` };
  if (from.stop.id === to.stop.id) return { error: "कहाँ से और कहाँ तक, दोनों एक ही जगह हैं।" };
  return { mode: "network", key: `net:${from.stop.id}:${to.stop.id}`, from, to };
}

function buildCorridorTrip(from, to) {
  const fr = from && onRoads(from);
  const tr = to && onRoads(to);
  const keys = Object.keys(routes).filter((k) => (!fr || fr.some((x) => x.key === k)) && (!tr || tr.some((x) => x.key === k)));
  if (!keys.length) return { error: `${from.name} और ${to.name} अलग-अलग रास्तों पर हैं, इनके बीच सीधी बस नहीं है।` };
  const rs = keys.map((key) => ({
    key,
    fromKm: fr ? fr.find((x) => x.key === key).km : null,
    toKm: tr ? tr.find((x) => x.key === key).km : null,
  }));
  const atKanpur = (p) => p && straightKm(p, TERMINALS[0]) < 3;
  const atHardoi = (p) => p && straightKm(p, TERMINALS[1]) < 3;
  let d = dir || "to-hardoi";
  if (from && to) {
    const diff = rs[0].toKm - rs[0].fromKm;
    if (Math.abs(diff) < 1) return { error: "कहाँ से और कहाँ तक, दोनों एक ही जगह हैं।" };
    d = diff > 0 ? "to-hardoi" : "to-kanpur";
  } else if (atKanpur(from) || atHardoi(to)) d = "to-hardoi";
  else if (atHardoi(from) || atKanpur(to)) d = "to-kanpur";
  // Starting at a terminal / going to the end: no need to filter on that stop
  const [start, end] = d === "to-hardoi" ? [atKanpur, atHardoi] : [atHardoi, atKanpur];
  for (const r of rs) {
    if (start(from)) r.fromKm = null;
    if (end(to)) r.toKm = null;
  }
  const full = rs.every((r) => r.fromKm == null && r.toKm == null); // whole Kanpur-Hardoi route
  return { mode: "corridor", key: d, from, to, routes: rs, dir: d, full };
}

// Is this bus still coming to my stop (and not yet past where I'm going)?
function tripMatch(b) {
  if (!trip || trip.mode !== "corridor") return {};
  const sign = data.dir === "to-kanpur" ? -1 : 1;
  for (const r of trip.routes) {
    const p = projectOn(r.key, b.lat, b.lng);
    if (!p || p.distKm > ON_ROAD_KM) continue;
    const toFrom = r.fromKm == null ? null : (r.fromKm - p.alongKm) * sign;
    const toTo = r.toKm == null ? null : (r.toKm - p.alongKm) * sign;
    if (toFrom != null && toFrom < -1) continue; // already gone past my stop
    if (toTo != null && toTo < 0.5) continue;    // already past where I'm going
    return { toFrom, toTo };
  }
  return null;
}

// The Kanpur-Hardoi roads and terminals only matter in corridor mode
const corridorLayers = () => [...Object.values(routeLayers), ...terminalMarkers];
function showCorridor(on) {
  for (const l of corridorLayers()) {
    if (on && !map.hasLayer(l)) l.addTo(map);
    if (!on && map.hasLayer(l)) map.removeLayer(l);
  }
}

// Network mode: the road between the two stops (OpenStreetMap routing), else a straight line
let netLine = null;
let netLineKey = null;
async function drawNetLine() {
  const a = trip?.mode === "network" && trip.from, z = a && trip.to;
  if (!a || a.lat == null || z.lat == null) {
    if (netLine) { map.removeLayer(netLine); netLine = null; netLineKey = null; }
    return;
  }
  const key = trip.key;
  if (netLineKey === key) return;
  netLineKey = key;
  if (netLine) map.removeLayer(netLine);
  netLine = L.polyline([[a.lat, a.lng], [z.lat, z.lng]], { ...ROUTE_STYLE.normal, dashArray: "6 8" }).addTo(map);
  try {
    const p = (x) => `${x.lat.toFixed(3)},${x.lng.toFixed(3)}`;
    const res = await fetch(`${API_BASE}/api/road?from=${p(a)}&to=${p(z)}`);
    const body = await res.json();
    if (res.ok && body.line?.length > 1 && netLineKey === key && netLine) {
      netLine.setLatLngs(body.line);
      netLine.setStyle({ dashArray: null });
    }
  } catch {}
}

function drawTripStops() {
  tripMarkers.forEach((m) => map.removeLayer(m));
  tripMarkers = [];
  showCorridor(trip?.mode !== "network");
  drawNetLine();
  // a searched stop at Kanpur/Hardoi gets its own label, so hide the plain one
  TERMINALS.forEach((t, i) => {
    const dup = [trip?.from, trip?.to].some((p) => p && straightKm(p, t) < 3);
    terminalMarkers[i].getTooltip()?.setOpacity(dup ? 0 : 0.9);
  });
  for (const [p, color, label] of [[trip?.from, "#15803d", "से"], [trip?.to, "#b91c1c", "तक"]]) {
    if (!p || p.lat == null) continue;
    tripMarkers.push(
      L.circleMarker([p.lat, p.lng], { radius: 8, color: "#fff", weight: 3, fillColor: color, fillOpacity: 1 })
        .bindTooltip(`${p.name} (${label})`, { permanent: true, direction: "left", offset: [-8, 0] })
        .addTo(map)
    );
  }
}

// Whole corridor, or just the searched stretch (कहाँ से → कहाँ तक)
const fitAll = () => {
  map.invalidateSize();
  const ends = [trip?.from, trip?.to].filter((p) => p && p.lat != null);
  const pts = ends.length === 2 ? ends : trip?.mode === "network" ? [] : TERMINALS;
  if (pts.length) map.fitBounds(pts.map((s) => [s.lat, s.lng]), { padding: [50, 50], maxZoom: ends.length === 2 ? 12 : 10 });
};
map.setView([26.92, 80.23], 9);
fitAll();
new ResizeObserver(() => (selected ? map.invalidateSize() : fitAll())).observe(document.getElementById("map"));

// on: the selected bus; dim: another bus while one is selected
const icon = (b, on, dim) => {
  const size = on ? 34 : dim ? 20 : 26;
  const bg = on ? "#c2410c" : dim ? "#9ca3af" : b.moving ? "#15803d" : "#b45309";
  return L.divIcon({
    className: "",
    html: `<div style="background:${bg};color:#fff;border:2px solid #fff;border-radius:50%;width:${size}px;height:${size}px;display:flex;align-items:center;justify-content:center;font-size:${on ? 17 : dim ? 10 : 13}px;box-shadow:0 1px 4px rgba(0,0,0,${dim ? 0.15 : 0.4});opacity:${dim ? 0.55 : 1};filter:${dim ? "grayscale(1)" : "none"}">🚌</div>`,
    iconSize: [size, size],
    iconAnchor: [size / 2, size / 2],
  });
};

// --- helpers -----------------------------------------------------------------
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

// "22:59" -> "10:59 PM"
function fmt12(hhmm) {
  if (!hhmm) return "—";
  const [h, m] = hhmm.split(":").map(Number);
  return `${h % 12 || 12}:${String(m).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
}
const clock12 = (d) => fmt12(d.toTimeString().slice(0, 5));
const eta = (mins) => clock12(new Date(Date.now() + mins * 60000));
const nowHHMM = () => new Date().toTimeString().slice(0, 5);

function ago(iso) {
  const mins = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  return mins < 1 ? "अभी" : `${mins} मिनट पहले`;
}

const TYPES = [
  [/ordinary/i, "साधारण"],
  [/express/i, "एक्सप्रेस"],
  [/janrath/i, "जनरथ"],
  [/shatabdi/i, "शताब्दी"],
  [/volvo/i, "वोल्वो"],
  [/\bac\b/i, "एसी"],
];
function busType(t) {
  if (!t) return "";
  const hit = TYPES.find(([re]) => re.test(t));
  return hit ? t.replace(hit[0], hit[1]) : t;
}

// --- distance from me --------------------------------------------------------
const AVG_KMPH = 38;
const ON_ROAD_KM = 2.5;

function distanceText(b) {
  if (locState === "unsupported") return "यह फ़ोन/ब्राउज़र लोकेशन नहीं देता।";
  if (locState === "denied") return "लोकेशन की अनुमति नहीं मिली। ब्राउज़र की सेटिंग में इस साइट को लोकेशन की अनुमति दें।";
  if (locState === "error") return `आपकी लोकेशन नहीं मिल पाई। <button class="mine-btn" data-locate>फिर कोशिश करें</button>`;
  if (locState === "asking" || !me) return "आपकी लोकेशन ली जा रही है…";
  if (b.lat == null) return "इस बस की लाइव लोकेशन अभी नहीं मिल रही, इसलिए दूरी नहीं बता सकते।";

  const straight = straightKm(me, b);
  const onRoad = b.fromKanpurKm != null && projectOn(b.route, me.lat, me.lng);
  if (onRoad && onRoad.distKm <= ON_ROAD_KM) {
    // I'm on the bus's road: measure along the road, in the bus's direction of travel
    const sign = data.dir === "to-kanpur" ? -1 : 1;
    const ahead = (onRoad.alongKm - b.fromKanpurKm) * sign; // >0: bus still coming to me
    if (Math.abs(ahead) < 0.5) return "<b>बस आपके पास ही है</b>";
    if (ahead > 0) {
      const mins = Math.round((ahead / AVG_KMPH) * 60);
      return `<b>आपसे ${fmtKm(ahead)} दूर</b> (सड़क के रास्ते) · लगभग ${eta(mins)} तक आपके पास (${mins < 60 ? `${mins} मिनट` : `${Math.floor(mins / 60)} घंटा ${mins % 60} मिनट`})`;
    }
    return `बस आपसे आगे निकल चुकी है · अब आपसे ${fmtKm(-ahead)} आगे`;
  }
  // Off the bus's road: ask the server for the driving distance (OpenStreetMap routing)
  const rd = roadFor(b);
  if (rd?.result) {
    const m = rd.result.durationMin;
    return `<b>आपसे ${fmtKm(rd.result.distanceKm)} दूर</b> (सड़क के रास्ते) · गाड़ी से लगभग ${m < 60 ? `${m} मिनट` : `${Math.floor(m / 60)} घंटा ${m % 60} मिनट`}`;
  }
  if (rd?.pending) return `<b>आपसे ${fmtKm(straight)} दूर</b> (सीधी दूरी) · सड़क की दूरी निकाली जा रही है…`;
  return `<b>आपसे ${fmtKm(straight)} दूर</b> (सीधी दूरी)`;
}

// Road distance cache for the selected bus. Refetch only when it's old or someone moved,
// to stay well inside the routing service's free quota.
const ROAD_MAX_AGE_MS = 120000;
const ROAD_MOVE_KM = 0.5;
let roadInfo = null; // { bus, from, to, at, pending, result, failed }

function roadFor(b) {
  const from = { lat: b.lat, lng: b.lng };
  const to = { lat: me.lat, lng: me.lng };
  const r = roadInfo;
  const fresh = r && r.bus === b.number && Date.now() - r.at < ROAD_MAX_AGE_MS &&
    straightKm(r.from, from) < ROAD_MOVE_KM && straightKm(r.to, to) < ROAD_MOVE_KM;
  if (fresh || (r?.pending && r.bus === b.number)) return r;
  if (r?.failed && r.bus === b.number && Date.now() - r.at < ROAD_MAX_AGE_MS) return r; // back off after errors
  fetchRoad(b.number, from, to);
  return roadInfo;
}

async function fetchRoad(bus, from, to) {
  const keep = roadInfo?.bus === bus ? roadInfo.result : null; // keep showing the old answer while refreshing
  roadInfo = { bus, from, to, at: Date.now(), pending: !keep, result: keep };
  const p = (x) => `${x.lat.toFixed(3)},${x.lng.toFixed(3)}`; // ~100 m, so nearby requests share the cache
  try {
    const res = await fetch(`${API_BASE}/api/road?from=${p(from)}&to=${p(to)}`);
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || res.status);
    if (roadInfo.bus !== bus) return;
    roadInfo = { bus, from, to, at: Date.now(), pending: false, result: body };
  } catch (e) {
    console.warn("Road distance failed:", e);
    if (roadInfo.bus !== bus) return;
    roadInfo = { bus, from, to, at: Date.now(), pending: false, result: null, failed: true };
  }
  render();
}

const fmtKm = (km) => (km < 1 ? `${Math.round(km * 1000)} मीटर` : `${km < 10 ? km.toFixed(1) : Math.round(km)} किमी`);

function startLocating() {
  if (!("geolocation" in navigator)) {
    locState = "unsupported";
    return render();
  }
  if (locWatch != null) return;
  locState = "asking";
  render();
  locWatch = navigator.geolocation.watchPosition(
    (pos) => {
      const first = !me;
      me = { lat: pos.coords.latitude, lng: pos.coords.longitude, acc: pos.coords.accuracy };
      locState = "on";
      try { localStorage.setItem("locOn", "1"); } catch {}
      if (first) fitBusAndMe = true;
      render();
    },
    (err) => {
      navigator.geolocation.clearWatch(locWatch);
      locWatch = null;
      locState = err.code === err.PERMISSION_DENIED ? "denied" : "error";
      if (locState === "denied") try { localStorage.removeItem("locOn"); } catch {}
      render();
    },
    { enableHighAccuracy: true, maximumAge: 30000, timeout: 20000 }
  );
}

// If location was allowed before, start quietly (no prompt is shown when already granted)
(async () => {
  try {
    if (localStorage.getItem("locOn") !== "1") return;
    const p = await navigator.permissions?.query({ name: "geolocation" });
    if (!p || p.state === "granted") startLocating();
  } catch {}
})();

const meIcon = L.divIcon({
  className: "",
  html: '<div style="width:16px;height:16px;border-radius:50%;background:#2563eb;border:3px solid #fff;box-shadow:0 0 0 2px rgba(37,99,235,.35),0 1px 4px rgba(0,0,0,.4)"></div>',
  iconSize: [16, 16],
  iconAnchor: [8, 8],
});
let meMarker = null;

function drawMe() {
  const b = (data?.buses || []).find((x) => x.number === selected);
  if (me) {
    if (!meMarker) meMarker = L.marker([me.lat, me.lng], { icon: meIcon, zIndexOffset: 2000 }).bindTooltip("आप यहाँ हैं").addTo(map);
    meMarker.setLatLng([me.lat, me.lng]);
  }
  // (the map shows the selected bus's route; how far it is from me is in its card)
  if (fitBusAndMe && b) {
    fitBusAndMe = false;
    fitSelected(b);
  }
}

// --- selected bus: its road, the stretch still ahead, and zoom ---------------
// Points from the bus along its road to where it's going (Hardoi or Kanpur)
function aheadPath(b) {
  const r = routes[b.route];
  if (!r) return [[b.lat, b.lng]];
  const along = b.fromKanpurKm ?? projectOn(b.route, b.lat, b.lng)?.alongKm ?? 0;
  const toHardoi = data?.dir !== "to-kanpur";
  const rest = r.line.filter((_, i) => (toHardoi ? r.cum[i] > along : r.cum[i] < along));
  return [[b.lat, b.lng], ...(toHardoi ? rest : rest.reverse())];
}

// Network mode: bus -> my stop -> where I'm going, along the roads (OpenStreetMap routing)
const netRoads = new Map(); // bus number -> { at: {lat,lng}, line, pending }
function netPath(b) {
  const r = netRoads.get(b.number);
  if (r?.line) return r.line.slice();
  return [[b.lat, b.lng], trip?.from, trip?.to].filter((p) => p && (Array.isArray(p) || p.lat != null))
    .map((p) => (Array.isArray(p) ? p : [p.lat, p.lng]));
}
async function fetchNetRoad(b) {
  const a = trip?.from, z = trip?.to;
  if (b.lat == null || !a || a.lat == null || !z || z.lat == null) return;
  const old = netRoads.get(b.number);
  if (old && (old.pending || straightKm(old.at, b) < 3)) return; // refetch only after the bus moves a bit
  netRoads.set(b.number, { at: { lat: b.lat, lng: b.lng }, line: old?.line, pending: true });
  const p = (x) => `${x.lat.toFixed(3)},${x.lng.toFixed(3)}`;
  const via = b.distKm != null && b.distKm > 1 ? `&via=${p(a)}` : ""; // not yet at my stop: go via it
  try {
    const res = await fetch(`${API_BASE}/api/road?from=${p(b)}${via}&to=${p(z)}`);
    const body = await res.json();
    if (!res.ok || !(body.line?.length > 1)) throw new Error(body.error || res.status);
    netRoads.set(b.number, { at: { lat: b.lat, lng: b.lng }, line: body.line });
  } catch (e) {
    console.warn("Bus route line failed:", e);
    netRoads.set(b.number, { at: { lat: b.lat, lng: b.lng }, line: null });
  }
  if (selected === b.number) {
    drawSelection();
    if (fitAfterRoad === b.number) { fitAfterRoad = null; fitSelected(b); }
  }
}
let fitAfterRoad = null;

function drawSelection() {
  const b = (data?.buses || []).find((x) => x.number === selected);
  if (data?.mode === "network") {
    if (b && b.lat != null) {
      fetchNetRoad(b);
      const path = netPath(b);
      if (!aheadLine) aheadLine = L.polyline(path, { color: "#c2410c", weight: 6, opacity: 0.85, lineCap: "round" }).addTo(map);
      aheadLine.setLatLngs(path);
      aheadLine.setStyle({ dashArray: netRoads.get(b.number)?.line ? null : "8 8" });
    } else if (aheadLine) {
      map.removeLayer(aheadLine);
      aheadLine = null;
    }
    if (netLine) netLine.setStyle(b ? { opacity: 0.12 } : ROUTE_STYLE.normal);
    return;
  }
  for (const [key, layer] of Object.entries(routeLayers)) {
    layer.setStyle(!b ? ROUTE_STYLE.normal : key === b.route ? ROUTE_STYLE.selected : ROUTE_STYLE.faded);
  }
  if (b && routes[b.route]) {
    const path = aheadPath(b);
    if (!aheadLine) aheadLine = L.polyline(path, { color: "#c2410c", weight: 6, opacity: 0.85, lineCap: "round" }).addTo(map);
    aheadLine.setLatLngs(path);
  } else if (aheadLine) {
    map.removeLayer(aheadLine);
    aheadLine = null;
  }
}

// Zoom to the selected bus's remaining route (and to me, if my location is known)
function fitSelected(b) {
  if (b.lat == null) return;
  if (data?.mode === "network") {
    // the bus's way to my stop and on to where I'm going
    const pts = netPath(b);
    if (pts.length < 2) return map.setView([b.lat, b.lng], 13, { animate: true });
    return map.fitBounds(pts, { padding: [40, 40], maxZoom: 14, animate: true });
  }
  const pts = aheadPath(b);
  if (pts.length < 2) return map.setView([b.lat, b.lng], 13, { animate: true });
  map.fitBounds(pts, { padding: [40, 40], maxZoom: 14, animate: true });
}

// --- render ------------------------------------------------------------------
const minsFor = (km) => Math.round((km / AVG_KMPH) * 60);
function stopEta(m) {
  if (!m || !trip) return "";
  const parts = [];
  if (m.toFrom != null) {
    parts.push(m.toFrom <= 1 ? `<b>${esc(trip.from.name)}</b> पर/पास है`
      : `<b>${esc(trip.from.name)}</b> ~${eta(minsFor(m.toFrom))} (${fmtKm(m.toFrom)})`);
  }
  if (m.toTo != null) parts.push(`<b>${esc(trip.to.name)}</b> ~${eta(minsFor(m.toTo))}`);
  return parts.length ? `<div class="stop-eta">📍 ${parts.join(" → ")}</div>` : "";
}

function busRow(b, m) {
  const t = b.trip;
  const times = t
    ? `चली ${fmt12(t.departure)} · पहुँचेगी ${fmt12(t.arrival)}${t.type ? ` · ${esc(busType(t.type))}` : ""}`
    : "UPSRTC ने समय नहीं बताया";
  return `
    <div class="bus ${b.number === selected ? "on" : ""}" data-num="${esc(b.number)}">
      <div class="top"><span class="num">${esc(b.number)}</span><span class="left">${b.remainingKm} किमी · ~${eta(b.etaMin)}</span></div>
      ${stopEta(m)}
      <div class="where"><span class="dot" style="background:${b.moving ? "#15803d" : "#b45309"}"></span>${b.moving ? `${b.speed} किमी/घंटा` : "रुकी हुई"} · ${esc(b.place)}</div>
      <div class="times">${times}</div>
      <div class="times">GPS ${ago(b.updatedAt)} · ${esc(b.via)}</div>
      <div class="bar"><div style="width:${Math.round(b.progress * 100)}%"></div></div>
      ${b.number === selected ? `<div class="mine">📍 ${locState === "off" ? `<button class="mine-btn" data-locate>यह बस आपसे कितनी दूर है?</button>` : distanceText(b)}</div>` : ""}
    </div>`;
}

// All stops of the selected bus's trip (UPSRTC route timetable), cached per trip
const routeStops = new Map(); // "line|trip" -> stops | "loading" | "error"
function stopsFor(b) {
  if (!b.line || !b.trip) return "error";
  const k = `${b.line}|${b.trip}`;
  if (!routeStops.has(k)) {
    routeStops.set(k, "loading");
    fetch(`${API_BASE}/api/route?line=${encodeURIComponent(b.line)}&trip=${encodeURIComponent(b.trip)}`)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(r.status))))
      .then((body) => routeStops.set(k, body.stops?.length ? body.stops : "error"))
      .catch(() => routeStops.set(k, "error"))
      .finally(() => selected === b.number && render());
  }
  return routeStops.get(k);
}

// The bus's route as a list of stops with expected times: UPSRTC's live ETA at my stop,
// and the timetable's gaps between stops for the rest
function routeList(b) {
  const stops = stopsFor(b);
  if (stops === "loading") return `<div class="route-box"><div class="route-note">बस का रास्ता लोड हो रहा है…</div></div>`;
  if (stops === "error") return "";
  const mins = [];
  for (const st of stops) {
    let m = st.sta ? Number(st.sta.slice(0, 2)) * 60 + Number(st.sta.slice(3, 5)) : null;
    const prev = mins.filter((x) => x != null).at(-1);
    if (m != null && prev != null) while (m < prev) m += 1440; // past midnight
    mins.push(m);
  }
  const lc = (x) => x.toLowerCase();
  let board = stops.findIndex((st) => st.code === b.boardCode);
  if (board < 0) board = stops.findIndex((st) => lc(st.name) === lc(b.boardAt));
  const alight = lc(b.alightAt || "");
  const toName = lc(data.to?.name || "");
  const dest = stops.findIndex((st, i) => i > board &&
    (st.code === trip?.to?.stop?.id || (alight && lc(st.name) === alight) || (toName && lc(st.name).includes(toName))));
  const etaAt = Date.now() + b.etaMin * 60000;
  const when = (i) => (board >= 0 && mins[i] != null && mins[board] != null ? new Date(etaAt + (mins[i] - mins[board]) * 60000) : null);
  const now = Date.now();
  let next = stops.findIndex((_, i) => (when(i)?.getTime() ?? Infinity) >= now - 60000);
  if (next < 0) next = stops.length - 1;
  const items = stops.map((st, i) => {
    const t = when(i);
    const cls = [i < next ? "passed" : "", i === board ? "board" : "", i === dest ? "dest" : "", i === next ? "next" : ""].join(" ").trim();
    const tag = i === board ? " <em>आप यहाँ से चढ़ें</em>" : i === dest ? " <em>यहाँ उतरें</em>" : "";
    return `<li class="${cls}"><span>${esc(st.name)}${tag}</span><time>${t ? clock12(t) : fmt12(st.sta)}</time></li>`;
  }).join("");
  const now2 = next > 0 ? `अभी <b>${esc(stops[next - 1].name)}</b> और <b>${esc(stops[next].name)}</b> के बीच (अनुमान)` : `अभी <b>${esc(stops[0].name)}</b> से चलने वाली है`;
  return `<div class="route-box"><div class="route-note">🛣️ बस का रास्ता · ${stops.length} स्टॉप · ${now2}</div><ol class="route" data-next="${next}">${items}</ol></div>`;
}

// Network mode: a bus on its way to "कहाँ से" (UPSRTC's live ETA there)
const inMins = (m) => (m < 1 ? "पहुँच रही है" : m < 60 ? `${m} मिनट में` : `${Math.floor(m / 60)} घंटा ${m % 60} मिनट में`);
function netBusRow(b) {
  const from = esc(trip?.from?.name || data.from.name);
  const to = esc(trip?.to?.name || data.to.name);
  const board = esc(b.boardAt);
  const where = b.lat == null
    ? `<span class="dot" style="background:#9ca3af"></span>लाइव लोकेशन नहीं मिल रही`
    : `<span class="dot" style="background:${b.moving ? "#15803d" : "#b45309"}"></span>${b.moving ? `${b.speed} किमी/घंटा` : "रुकी हुई"}${b.distKm != null ? ` · ${from} से ${fmtKm(b.distKm)} दूर` : ""}`;
  return `
    <div class="bus ${b.number === selected ? "on" : ""}" data-num="${esc(b.number)}">
      <div class="top"><span class="num">${esc(b.number)}</span><span class="left">~${fmt12(b.eta)} · ${inMins(b.etaMin)}</span></div>
      <div class="stop-eta">📍 <b>${board}</b> ~${fmt12(b.eta)}${b.arrive ? ` → <b>${to}</b> ~${fmt12(b.arrive)}` : ""}</div>
      <div class="where">${where}</div>
      <div class="times">${esc(b.route)}${b.type ? ` · ${esc(busType(b.type))}` : ""}</div>
      <div class="times">${b.late ? "देर से चल रही" : "समय पर"} (समय सारणी: ${fmt12(b.scheduled)})${b.updatedAt ? ` · GPS ${ago(b.updatedAt)}` : ""}</div>
      ${b.number === selected ? routeList(b) : ""}
      ${b.number === selected ? `<div class="mine">📍 ${locState === "off" ? `<button class="mine-btn" data-locate>यह बस आपसे कितनी दूर है?</button>` : distanceText(b)}</div>` : ""}
    </div>`;
}

function timetableRows() {
  const now = nowHHMM();
  const rows = data.timetable || [];
  // Show trips still to come; toggle to see the full day
  const upcoming = rows.filter((t) => (t.arrival || t.departure) >= now || t.departure >= now);
  const list = showAllTimes ? rows : upcoming;
  const body = list
    .map((t) => {
      const past = t.arrival && t.arrival < now && t.departure && t.departure < now;
      const when = t.departure && t.arrival ? `${fmt12(t.departure)} → ${fmt12(t.arrival)}`
        : t.departure ? `चलेगी ${fmt12(t.departure)}` : `पहुँचेगी ${fmt12(t.arrival)}`;
      const via = t.route ? `<small class="via">${esc(t.boardAt && data.mode === "network" ? `${t.boardAt} · ` : "")}${esc(t.route)}</small>` : "";
      return `<tr class="${past ? "past" : ""}"><td>${when}${via}</td><td>${esc(t.number || busType(t.type))}</td></tr>`;
    })
    .join("");
  const empty = list.length ? "" : `<div class="note">आज अब कोई बस नहीं है।</div>`;
  const toggle =
    rows.length > upcoming.length
      ? `<div class="note link" data-toggle="times">${showAllTimes ? "पहले की बसें छिपाएँ" : `आज की सभी ${rows.length} बसें देखें`}</div>`
      : "";
  return `<table class="tt">${body}</table>${empty}${toggle}`;
}

function render() {
  if (!data) return;
  if (data.mode === "network") return renderNetwork();
  const from = PLACE[data.from] || data.from;
  const to = PLACE[data.to] || data.to;
  // With a search, keep only buses still coming to "कहाँ से", nearest first
  const matched = (data.buses || []).map((b) => [b, tripMatch(b)]).filter(([, m]) => m);
  if (trip?.from) matched.sort((a, b) => a[1].toFrom - b[1].toFrom);
  const buses = matched.map(([b]) => b);
  const a = esc(trip?.from?.name || from);
  const z = esc(trip?.to?.name || to);
  let html = trip && !trip.full
    ? `<div class="head">${a} → ${z} वाली बसें (${buses.length})</div>`
    : `<div class="head">${to} जा रही बसें (${buses.length})</div>`;

  if (data.gpsAvailable === false) {
    html += `<div class="note warn">अभी बसों की लाइव लोकेशन उपलब्ध नहीं है।</div>`;
  } else if (!buses.length) {
    html += trip && !trip.full
      ? `<div class="note">अभी कोई बस ${a} से ${z} की ओर आती नहीं दिख रही। नीचे समय सारणी देखें।</div>`
      : `<div class="note">अभी कोई बस ${to} की ओर नहीं जा रही है।</div>`;
  } else {
    html += matched.map(([b, m]) => busRow(b, m)).join("");
  }

  html += `<div class="head">आज की समय सारणी · ${from} → ${to}</div>`;
  html += timetableRows();
  listEl.innerHTML = html;
  drawBuses(buses, (b) => `${b.number} · ${to} ${b.remainingKm} किमी`);
}

function renderNetwork() {
  const from = esc(trip?.from?.name || data.from.name);
  const to = esc(trip?.to?.name || data.to.name);
  const buses = data.buses || [];
  let html = `<div class="head">${from} → ${to} वाली बसें (${buses.length})</div>`;
  if (data.gpsAvailable === false) html += `<div class="note warn">अभी बसों की लाइव लोकेशन उपलब्ध नहीं है।</div>`;
  if (!buses.length) {
    html += `<div class="note">अगले 6 घंटे में ${from} आने वाली कोई बस UPSRTC पर नहीं दिख रही। नीचे समय सारणी देखें।</div>`;
  } else {
    html += buses.map(netBusRow).join("");
  }
  html += `<div class="head">आज की समय सारणी · ${from} → ${to} (${(data.timetable || []).length})</div>`;
  html += timetableRows();
  listEl.innerHTML = html;
  const ol = listEl.querySelector("ol.route");
  const nx = ol?.children[Math.max(0, Number(ol.dataset.next) - 1)];
  if (nx) ol.scrollTop = nx.offsetTop - 4; // (the list is the offset parent of its items)
  drawBuses(buses.filter((b) => b.lat != null), (b) => `${b.number} · ${from} ~${fmt12(b.eta)}`);
}

// Bus markers (dimmed when another bus is selected)
function drawBuses(buses, tip) {
  const seen = new Set();
  const anySelected = buses.some((x) => x.number === selected);
  for (const b of buses) {
    seen.add(b.number);
    const on = b.number === selected;
    const dim = anySelected && !on;
    if (!markers[b.number]) markers[b.number] = L.marker([b.lat, b.lng]).addTo(map).on("click", () => select(b.number));
    markers[b.number]
      .setLatLng([b.lat, b.lng])
      .setIcon(icon(b, on, dim))
      .setZIndexOffset(on ? 1000 : dim ? -1000 : 0)
      .bindTooltip(tip(b));
  }
  for (const id of Object.keys(markers)) {
    if (!seen.has(id)) {
      map.removeLayer(markers[id]);
      delete markers[id];
    }
  }
  drawSelection();
  drawMe();
}

// Tap a bus to focus on it; tap it again (or empty map) to see all buses
function select(num) {
  if (num === selected) return deselect();
  selected = num;
  fitAfterRoad = num; // zoom again once the road route arrives
  fitBusAndMe = true; // drawMe() zooms to the bus's route (and me) after rendering
  render();
  listEl.querySelector(".bus.on")?.scrollIntoView({ block: "nearest", behavior: "smooth" });
}

function deselect() {
  if (!selected) return;
  selected = null;
  render();
  fitAll();
}

map.on("click", deselect);

// --- data --------------------------------------------------------------------
async function refresh() {
  const id = ++requestId;
  try {
    const url = trip?.mode === "network"
      ? `${API_BASE}/api/trip?from=${encodeURIComponent(stopParam(trip.from.stop))}&to=${encodeURIComponent(stopParam(trip.to.stop))}`
      : `${API_BASE}/api/buses?dir=${dir}`;
    const res = await fetch(url, { cache: "no-store" });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || `Server error ${res.status}`);
    if (id !== requestId) return; // a newer request (e.g. a new search) is in flight
    data = body;
    if (data.mode === "network") {
      // the server knows where the stops are; put them on the map
      let moved = false;
      for (const [p, q] of [[trip.from, data.from], [trip.to, data.to]]) {
        if (p && p.lat == null && q?.lat != null) { p.lat = q.lat; p.lng = q.lng; moved = true; }
      }
      if (moved) { drawTripStops(); if (!selected) fitAll(); }
    }
    const live = data.gpsAvailable !== false;
    statusEl.innerHTML = `${live ? "<b>● लाइव</b>" : '<b class="down">● लाइव लोकेशन बंद</b>'} · अपडेट ${clock12(new Date())}`;
    render(); // keeps the current view; the selected bus moves along its highlighted route
  } catch (err) {
    if (id !== requestId) return;
    console.warn("Bus data failed:", err);
    statusEl.innerHTML = `<b class="down">● कनेक्शन नहीं हो पाया</b>`;
    if (!data) listEl.innerHTML = `<div class="note warn">अभी जानकारी नहीं मिल पा रही है। थोड़ी देर में फिर कोशिश होगी।</div>`;
  }
}

const stopParam = (s) => `${s.id}:${s.classification}:${s.name}`;

// Load buses for a trip: key is the corridor direction or "net:<from>:<to>"
let loadedKey = null;
function load(key) {
  loadedKey = key;
  dir = trip?.mode === "corridor" ? trip.dir : null;
  data = null;
  selected = null;
  showAllTimes = false;
  for (const id of Object.keys(markers)) {
    map.removeLayer(markers[id]);
    delete markers[id];
  }
  drawSelection(); // clear the old highlight
  drawMe();
  listEl.innerHTML = `<div class="note">लोड हो रहा है…</div>`;
  fitAll();
  refresh();
}

// --- events ------------------------------------------------------------------
// --- search form ---------------------------------------------------------------
const tripForm = document.getElementById("trip");
const fromIn = document.getElementById("trip-from");
const toIn = document.getElementById("trip-to");
const tripMsg = document.getElementById("trip-msg");
const clearBtn = document.getElementById("trip-clear");

async function applyTrip(fText, tText) {
  tripMsg.textContent = "";
  if (!fText.trim() && !tText.trim()) return resetTrip();
  await routesReady;
  tripMsg.textContent = "जगह ढूँढी जा रही है…";
  let from, to;
  try {
    [from, to] = await Promise.all([resolvePlace(fText), resolvePlace(tText)]);
  } catch (e) {
    console.warn("Place search failed:", e);
    tripMsg.textContent = "जगह नहीं ढूँढ पाए। इंटरनेट देखें, या सुझावों में से बस स्टेशन चुनें।";
    return false;
  }
  const bad = [from, to].find((p) => p?.notFound);
  if (bad) {
    tripMsg.textContent = `“${bad.notFound}” नहीं मिला। सुझावों में से बस स्टेशन या शहर चुनें (जैसे लखनऊ, सीतापुर, बरेली)।`;
    return false;
  }
  const t = buildTrip(from, to);
  if (t.error) {
    tripMsg.textContent = t.error;
    return false;
  }
  tripMsg.textContent = "";
  trip = t;
  for (const pl of [from, to]) if (pl) picked.set(norm(pl.name), pl); // remember exact spots for suggestions
  fromIn.value = from?.name || "";
  toIn.value = to?.name || "";
  clearBtn.hidden = fromIn.value === DEFAULT_TRIP[0] && toIn.value === DEFAULT_TRIP[1];
  try { localStorage.setItem("trip", JSON.stringify([fromIn.value, toIn.value])); } catch {}
  document.activeElement?.blur?.(); // hide the phone keyboard
  drawTripStops();
  selected = null;
  if (trip.key !== loadedKey) load(trip.key);
  else { render(); fitAll(); }
  return true;
}

// × : back to the whole route, कानपुर → हरदोई
const resetTrip = () => applyTrip(...DEFAULT_TRIP);

function swapTrip() {
  [fromIn.value, toIn.value] = [toIn.value, fromIn.value];
  applyTrip(fromIn.value, toIn.value);
}

tripForm.addEventListener("submit", (e) => {
  e.preventDefault();
  applyTrip(fromIn.value, toIn.value);
});

// --- suggestions while typing ---------------------------------------------------
// Kanpur-Hardoi towns and big cities (Hindi) show at once; as you type, UPSRTC bus
// stops (/api/stops) and villages along the Kanpur-Hardoi roads (/api/place) join in.
const suggestEl = document.getElementById("suggest");
const headerEl = document.querySelector("header");
const ROAD_HINT = { unnao: "उन्नाव वाला रास्ता", bilhaur: "बिल्हौर वाला रास्ता" };
const villageCache = new Map(); // query -> [place] | "loading" | "error"
const stopSuggest = new Map();  // query -> [UPSRTC stop] | "loading"
let sugInput = null;  // the box the list belongs to
let sugItems = [];    // places shown, in order
let sugActive = -1;
let sugTimer = null;

const cap = (s) => s[0].toUpperCase() + s.slice(1);

// Place already chosen in the other box (if we know exactly where it is)
function otherPlace(input) {
  const other = input === fromIn ? toIn : fromIn;
  const t = norm(other.value || "");
  if (!t) return null;
  if (picked.has(t)) return picked.get(t);
  const town = TOWNS.find((x) => norm(x.name) === t || x.en === t);
  return town || CITIES.find((x) => norm(x.name) === t || x.en === t) || null;
}

const hasStop = (p) => !!(p && (p.stop || p.upsrtc));

// "कानपुर से 45 किमी · उन्नाव वाला रास्ता", and whether a direct bus goes there from the other box
function placeHint(p, other) {
  const roads = p.lat != null ? onRoads(p) : [];
  if (!roads.length) {
    if (hasStop(p)) return { text: p.stop?.classification === "GROUP" ? "शहर के सभी बस स्टेशन" : "UPSRTC बस स्टेशन / स्टॉप", ok: true };
    if (Object.keys(routes).length) return null; // a village off the Kanpur-Hardoi roads
  }
  const km = roads.length ? Math.round(Math.min(...roads.map((r) => r.km))) : null;
  const parts = [];
  if (km != null && km >= 3) parts.push(`कानपुर से ${km} किमी`);
  if (roads.length) parts.push(roads.length > 1 ? "दोनों रास्ते" : ROAD_HINT[roads[0].key]);
  let ok = true;
  if (other && roads.length && other.lat != null && straightKm(other, p) > 1 && !(hasStop(p) && hasStop(other))) {
    const o = onRoads(other);
    ok = roads.some((r) => o.some((x) => x.key === r.key));
    if (!ok) parts.push(`${other.name} से सीधी बस नहीं`);
  }
  return { text: parts.join(" · "), ok };
}

// Short area name from OpenStreetMap's long label, e.g. "सफीपुर, उन्नाव"
function areaOf(v) {
  const skip = /^(भारत|india|उत्तर प्रदेश|uttar pradesh|\d+)$/i;
  return (v.label || "").split(",").map((x) => x.trim()).slice(1).filter((x) => x && !skip.test(x) && x !== v.name).slice(-2).join(", ");
}

function showSuggest(input) {
  sugInput = input;
  const q = norm(input.value || "");
  const exact = [...TOWNS, ...CITIES].some((t) => norm(t.name) === q || t.en === q);
  if (q.length >= 2 && !exact && !villageCache.has(q)) fetchMore(q);
  const other = otherPlace(input);
  const reachable = (p) => (placeHint(p, other)?.ok ? 1 : 0);
  const matches = (t) => !q || exact || norm(t.name).includes(q) || t.en.includes(q);
  const towns = TOWNS.filter(matches).sort((x, y) => reachable(y) - reachable(x)); // no direct bus: last
  const cities = q && !exact ? CITIES.filter(matches).slice(0, 6) : [];
  const known = new Set([...TOWNS.map((t) => t.stop.name), ...CITIES.map((c) => c.upsrtc)]);
  const st = q.length >= 2 && !exact ? stopSuggest.get(q) : null;
  const stops = Array.isArray(st) ? st.filter((x) => !known.has(x.name)).slice(0, 8) : [];
  const vill = q.length >= 3 && !exact ? villageCache.get(q) : null;
  const villages = Array.isArray(vill)
    ? vill.filter((v) => !TOWNS.some((t) => t.name === v.name) && onRoads(v).length)
        .filter((v, i, a) => a.findIndex((x) => x.name === v.name) === i)
        .slice(0, 5)
    : [];

  sugItems = [];
  let html = "";
  const row = (p, title, sub) => {
    const h = placeHint(p, other);
    if (!h) return "";
    sugItems.push(p);
    const i = sugItems.length - 1;
    return `<li role="option" id="sug-${i}" data-i="${i}" class="${h.ok ? "" : "off"}"><span class="nm">${title}</span>${sub ? `<small>${esc(sub)}</small>` : ""}${h.text ? `<small>${esc(h.text)}</small>` : ""}</li>`;
  };
  const named = (t) => `${esc(t.name)}<span class="en">${cap(t.en)}</span>`;
  if (towns.length) {
    if (!q) html += `<li class="group">कानपुर – हरदोई रास्ता</li>`;
    html += towns.map((t) => row(t, named(t), "")).join("");
  }
  if (cities.length) html += cities.map((c) => row(c, named(c), "")).join("");
  if (stops.length) {
    html += `<li class="group">UPSRTC बस स्टॉप</li>`;
    html += stops.map((x) => row({ name: niceStop(x.name), stop: x }, esc(niceStop(x.name)), "")).join("");
  }
  if (villages.length) {
    html += `<li class="group">कानपुर – हरदोई रास्ते के गाँव</li>`;
    html += villages.map((v) => row(v, esc(v.name), areaOf(v))).join("");
  }
  if (!q) html += `<li class="info">कोई भी शहर या बस स्टेशन लिखें, जैसे लखनऊ, Sitapur, Bareilly</li>`;
  const loading = vill === "loading" || st === "loading";
  if (loading) html += `<li class="info">ढूँढ रहे हैं…</li>`;
  else if (q.length >= 2 && !exact && !sugItems.length) {
    html += `<li class="info">इस नाम का बस स्टॉप नहीं मिला। अंग्रेज़ी में लिखकर देखें (जैसे Lucknow) या पास के शहर का नाम लिखें।</li>`;
  }

  sugActive = sugItems.length && q && !exact ? 0 : -1;
  suggestEl.innerHTML = html;
  if (!html) return hideSuggest();
  // place the list right under the search boxes
  const form = tripForm.getBoundingClientRect();
  const head = headerEl.getBoundingClientRect();
  Object.assign(suggestEl.style, { left: `${form.left - head.left}px`, top: `${form.bottom - head.top + 4}px`, width: `${form.width}px` });
  suggestEl.hidden = false;
  input.setAttribute("aria-expanded", "true");
  markActive();
}

function hideSuggest() {
  suggestEl.hidden = true;
  fromIn.setAttribute("aria-expanded", "false");
  toIn.setAttribute("aria-expanded", "false");
  sugActive = -1;
}

function markActive() {
  suggestEl.querySelectorAll("li[data-i]").forEach((li) => li.classList.toggle("on", Number(li.dataset.i) === sugActive));
  const on = suggestEl.querySelector("li.on");
  sugInput?.setAttribute("aria-activedescendant", on ? on.id : "");
  on?.scrollIntoView({ block: "nearest" });
}

// Look up UPSRTC stops (2+ letters) and villages (3+ letters) once typing pauses
let sugPending = null;
function fetchMore(q) {
  clearTimeout(sugTimer);
  if (sugPending && stopSuggest.get(sugPending) === "loading") { // superseded
    villageCache.delete(sugPending);
    stopSuggest.delete(sugPending);
  }
  sugPending = q;
  villageCache.set(q, q.length >= 3 ? "loading" : []); // shows "ढूँढ रहे हैं…" straight away
  stopSuggest.set(q, "loading");
  sugTimer = setTimeout(async () => {
    const stopsJob = fetchStops(q).then((x) => stopSuggest.set(q, x)).catch(() => stopSuggest.set(q, []));
    const villJob = q.length < 3 ? null : fetch(`${API_BASE}/api/place?q=${encodeURIComponent(q)}`)
      .then(async (res) => {
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(body.error || res.status);
        villageCache.set(q, body.places || []);
      })
      .catch((e) => { console.warn("Place suggestions failed:", e); villageCache.set(q, "error"); });
    await stopsJob; // stops are quick: show them without waiting for villages
    refreshSuggest(q);
    if (villJob) await villJob;
    refreshSuggest(q);
    if (villageCache.get(q) === "error") villageCache.delete(q); // try again next time
  }, 300); // wait until typing pauses
}

// Redraw if the box still shows the text these results are for
function refreshSuggest(q) {
  if (sugInput && document.activeElement === sugInput && norm(sugInput.value) === q) showSuggest(sugInput);
}

function choose(i) {
  const p = sugItems[i];
  const input = sugInput;
  if (!p || !input) return;
  if (!p.upsrtc) { // (a big city is looked up by name when the search runs)
    const place = { name: p.name, lat: p.lat, lng: p.lng, stop: p.stop };
    picked.set(norm(place.name), place);
  }
  input.value = p.name;
  hideSuggest();
  const other = input === fromIn ? toIn : fromIn;
  if (!other.value.trim()) other.focus();  // fill the other box next
  else applyTrip(fromIn.value, toIn.value);
}

for (const input of [fromIn, toIn]) {
  input.addEventListener("focus", () => {
    input.select(); // typing replaces the old place
    showSuggest(input);
  });
  input.addEventListener("input", () => showSuggest(input));
  input.addEventListener("blur", () => setTimeout(() => {
    if (document.activeElement !== fromIn && document.activeElement !== toIn) hideSuggest();
  }, 0));
  input.addEventListener("keydown", (e) => {
    const open = !suggestEl.hidden && sugInput === input;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      if (!open) return showSuggest(input);
      e.preventDefault();
      const n = sugItems.length;
      const down = e.key === "ArrowDown";
      if (n) sugActive = sugActive < 0 ? (down ? 0 : n - 1) : (sugActive + (down ? 1 : n - 1)) % n;
      markActive();
    } else if (e.key === "Enter") {
      if (open && sugActive >= 0) {
        e.preventDefault();
        choose(sugActive);
      } else if (input === fromIn && !toIn.value.trim()) {
        e.preventDefault();
        toIn.focus();
      } else hideSuggest();
    } else if (e.key === "Escape") hideSuggest();
  });
}
// pointerdown (not click) so the box doesn't lose focus first
suggestEl.addEventListener("pointerdown", (e) => {
  const li = e.target.closest("li[data-i]");
  e.preventDefault();
  if (li) choose(Number(li.dataset.i));
});
tripForm.addEventListener("submit", hideSuggest);
document.getElementById("trip-swap").addEventListener("click", swapTrip);
clearBtn.addEventListener("click", resetTrip);

listEl.addEventListener("click", (e) => {
  if (e.target.closest("[data-locate]")) {
    e.stopPropagation();
    locState = "off";
    fitBusAndMe = true;
    startLocating();
    return;
  }
  if (e.target.closest("[data-toggle='times']")) {
    showAllTimes = !showAllTimes;
    render();
    return;
  }
  const row = e.target.closest(".bus[data-num]");
  if (row) select(row.dataset.num);
});

setInterval(() => loadedKey && refresh(), REFRESH_MS);

// Start with: a shared link (?from=&to=), else the last search, else कानपुर → हरदोई.
// Old links ending in #to-kanpur open हरदोई → कानपुर.
(async function restoreTrip() {
  const q = new URLSearchParams(location.search);
  let saved = location.hash === "#to-kanpur" ? [...DEFAULT_TRIP].reverse() : DEFAULT_TRIP;
  if (q.has("from") || q.has("to")) saved = [q.get("from") || "", q.get("to") || ""];
  else try { saved = JSON.parse(localStorage.getItem("trip")) || saved; } catch {}
  history.replaceState(null, "", location.pathname);
  [fromIn.value, toIn.value] = saved;
  if (!(await applyTrip(saved[0], saved[1]))) {
    const msg = tripMsg.textContent;
    await resetTrip();
    tripMsg.textContent = msg; // say why the saved search didn't work
  }
})();

// --- share: QR code + link -------------------------------------------------------
const PUBLIC_URL = "https://upsrtc-bus-tracker.vercel.app/";
const QR_SRC = "https://cdnjs.cloudflare.com/ajax/libs/qrcode-generator/1.4.4/qrcode.min.js";
const QR_SRI = "sha384-mZT2gIty7ZDdOGkxfP6joZcYdMW1Jvj9dRlfpTmaJAKKXTqzygtB22k7FLe+KZC1";
let qrLib = null;
const loadQr = () => (qrLib ||= new Promise((ok, fail) => {
  const el = document.createElement("script");
  el.src = QR_SRC;
  el.integrity = QR_SRI;
  el.crossOrigin = "anonymous";
  el.onload = () => ok(window.qrcode);
  el.onerror = () => { qrLib = null; fail(new Error("QR library failed to load")); };
  document.head.append(el);
}));

(function share() {
  const sheet = document.getElementById("share");
  const qrEl = document.getElementById("qr");
  const urlEl = document.getElementById("share-url");
  const tripWrap = document.getElementById("share-trip-wrap");
  const tripBox = document.getElementById("share-trip");
  const sendBtn = document.getElementById("share-send");
  const copyBtn = document.getElementById("share-copy");

  const url = () => {
    if (!trip || !tripBox.checked) return PUBLIC_URL;
    const q = new URLSearchParams();
    if (trip.from) q.set("from", trip.from.name);
    if (trip.to) q.set("to", trip.to.name);
    return `${PUBLIC_URL}?${q}`;
  };

  async function draw() {
    const u = url();
    urlEl.textContent = decodeURIComponent(u);
    copyBtn.textContent = "लिंक कॉपी करें";
    try {
      const qrcode = await loadQr();
      const qr = qrcode(0, "M");
      qr.addData(u);
      qr.make();
      qrEl.innerHTML = qr.createSvgTag({ cellSize: 4, margin: 2, scalable: true, alt: "QR कोड" });
    } catch (e) {
      console.warn(e);
      qrEl.textContent = "QR कोड नहीं बन पाया (इंटरनेट चाहिए)। नीचे दिया लिंक शेयर करें।";
    }
  }

  function open() {
    tripWrap.hidden = !trip;
    if (trip) {
      document.getElementById("share-trip-text").textContent =
        `मेरा रास्ता भी भेजें (${trip.from?.name || "…"} → ${trip.to?.name || "…"})`;
    }
    sendBtn.hidden = !navigator.share;
    sheet.classList.add("show");
    draw();
  }
  const close = () => sheet.classList.remove("show");

  document.getElementById("share-btn").addEventListener("click", open);
  document.getElementById("share-close").addEventListener("click", close);
  sheet.addEventListener("click", (e) => e.target === sheet && close());
  document.addEventListener("keydown", (e) => e.key === "Escape" && close());
  tripBox.addEventListener("change", draw);
  copyBtn.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(url());
      copyBtn.textContent = "कॉपी हो गया ✓";
    } catch {
      copyBtn.textContent = "कॉपी नहीं हुआ";
    }
  });
  sendBtn.addEventListener("click", () =>
    navigator.share({ title: "UPSRTC बस ट्रैकर", text: "UPSRTC बसों की लाइव लोकेशन", url: url() }).catch(() => {})
  );
})();
document.addEventListener("visibilitychange", () => loadedKey && document.visibilityState === "visible" && refresh());

// --- PWA: offline shell + "add to home screen" prompt -------------------------
if ("serviceWorker" in navigator && location.protocol === "https:") {
  navigator.serviceWorker.register("sw.js").catch((e) => console.warn("SW failed:", e));
}

(function installPrompt() {
  const box = document.getElementById("install");
  const addBtn = document.getElementById("install-add");
  const hint = document.getElementById("install-hint");
  const KEY = "installDismissedAt";
  const WAIT_DAYS = 7;

  const standalone = matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
  if (standalone) return;
  try {
    const at = Number(localStorage.getItem(KEY) || 0);
    if (Date.now() - at < WAIT_DAYS * 864e5) return;
  } catch {}

  const show = () => setTimeout(() => box.classList.add("show"), 2500);
  const hide = () => box.classList.remove("show");
  document.getElementById("install-close").addEventListener("click", () => {
    hide();
    try { localStorage.setItem(KEY, String(Date.now())); } catch {}
  });

  // Android / Chrome / Edge: the browser gives us an install prompt we can trigger
  let deferred = null;
  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    deferred = e;
    show();
  });
  addBtn.addEventListener("click", async () => {
    if (!deferred) return;
    deferred.prompt();
    await deferred.userChoice.catch(() => {});
    deferred = null;
    hide();
  });
  window.addEventListener("appinstalled", hide);

  // iPhone / iPad Safari: no install prompt API, so explain the steps
  const ios = /iphone|ipad|ipod/i.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  if (ios) {
    hint.textContent = "Safari में शेयर बटन (⬆️) दबाएँ, फिर “Add to Home Screen” चुनें";
    addBtn.style.display = "none";
    show();
  }
})();
