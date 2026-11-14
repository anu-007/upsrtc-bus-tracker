// कानपुर ⇄ हरदोई बस ट्रैकर. Data: `${API_BASE}/api/buses?dir=…` and routes.json.

const REFRESH_MS = 30000;
const API_BASE = window.API_BASE || "";
const PLACE = { Kanpur: "कानपुर", Hardoi: "हरदोई" };
const TERMINALS = [
  { name: "कानपुर", lat: 26.4499, lng: 80.3319 },
  { name: "हरदोई", lat: 27.3965, lng: 80.131 },
];

const listEl = document.getElementById("list");
const statusEl = document.getElementById("status");
const tabs = [...document.querySelectorAll(".tab")];

// --- state -------------------------------------------------------------------
let dir = "to-hardoi";
try { dir = localStorage.getItem("dir") || dir; } catch {}
if (location.hash === "#to-kanpur" || location.hash === "#to-hardoi") dir = location.hash.slice(1);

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

TERMINALS.forEach((s) =>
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

fetch("routes.json")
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

const fitAll = () => {
  map.invalidateSize();
  map.fitBounds(TERMINALS.map((s) => [s.lat, s.lng]), { padding: [50, 50], maxZoom: 10 });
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
let meLine = null;

function drawMe() {
  const b = (data?.buses || []).find((x) => x.number === selected);
  if (me) {
    if (!meMarker) meMarker = L.marker([me.lat, me.lng], { icon: meIcon, zIndexOffset: 2000 }).bindTooltip("आप यहाँ हैं").addTo(map);
    meMarker.setLatLng([me.lat, me.lng]);
  }
  if (me && b) {
    const pts = [[b.lat, b.lng], [me.lat, me.lng]];
    // Draw the actual road path when we have one, else a dashed straight line
    const road = roadInfo?.bus === b.number && roadInfo.result?.line?.length > 1 ? roadInfo.result.line : null;
    if (!meLine) meLine = L.polyline(pts, { color: "#2563eb", weight: 3, opacity: 0.8 }).addTo(map);
    meLine.setLatLngs(road || pts);
    meLine.setStyle({ dashArray: road ? null : "6 6", weight: road ? 4 : 2 });
  } else if (meLine) {
    map.removeLayer(meLine);
    meLine = null;
  }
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

function drawSelection() {
  const b = (data?.buses || []).find((x) => x.number === selected);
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
  const pts = aheadPath(b);
  if (me) pts.push([me.lat, me.lng]);
  if (pts.length < 2) return map.setView([b.lat, b.lng], 13, { animate: true });
  map.fitBounds(pts, { padding: [40, 40], maxZoom: 14, animate: true });
}

// --- render ------------------------------------------------------------------
function busRow(b) {
  const t = b.trip;
  const times = t
    ? `चली ${fmt12(t.departure)} · पहुँचेगी ${fmt12(t.arrival)}${t.type ? ` · ${esc(busType(t.type))}` : ""}`
    : "UPSRTC ने समय नहीं बताया";
  return `
    <div class="bus ${b.number === selected ? "on" : ""}" data-num="${esc(b.number)}">
      <div class="top"><span class="num">${esc(b.number)}</span><span class="left">${b.remainingKm} किमी · ~${eta(b.etaMin)}</span></div>
      <div class="where"><span class="dot" style="background:${b.moving ? "#15803d" : "#b45309"}"></span>${b.moving ? `${b.speed} किमी/घंटा` : "रुकी हुई"} · ${esc(b.place)}</div>
      <div class="times">${times}</div>
      <div class="times">GPS ${ago(b.updatedAt)} · ${esc(b.via)}</div>
      <div class="bar"><div style="width:${Math.round(b.progress * 100)}%"></div></div>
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
      return `<tr class="${past ? "past" : ""}"><td>${when}</td><td>${esc(t.number || busType(t.type))}</td></tr>`;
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
  const buses = data.buses || [];
  const from = PLACE[data.from] || data.from;
  const to = PLACE[data.to] || data.to;
  let html = `<div class="head">${to} जा रही बसें (${buses.length})</div>`;

  if (data.gpsAvailable === false) {
    html += `<div class="note warn">अभी बसों की लाइव लोकेशन उपलब्ध नहीं है।</div>`;
  } else if (!buses.length) {
    html += `<div class="note">अभी कोई बस ${to} की ओर नहीं जा रही है।</div>`;
  } else {
    html += buses.map(busRow).join("");
  }

  html += `<div class="head">आज की समय सारणी · ${from} → ${to}</div>`;
  html += timetableRows();
  listEl.innerHTML = html;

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
      .bindTooltip(`${b.number} · ${to} ${b.remainingKm} किमी`);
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
    const res = await fetch(`${API_BASE}/api/buses?dir=${dir}`, { cache: "no-store" });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || `Server error ${res.status}`);
    if (id !== requestId) return; // a newer request (e.g. tab switch) is in flight
    data = body;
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

function setDir(next) {
  dir = next;
  try { localStorage.setItem("dir", dir); } catch {}
  history.replaceState(null, "", `#${dir}`);
  tabs.forEach((t) => t.classList.toggle("on", t.dataset.dir === dir));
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
tabs.forEach((t) => t.addEventListener("click", () => t.dataset.dir !== dir && setDir(t.dataset.dir)));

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

setDir(dir);
setInterval(refresh, REFRESH_MS);
document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && refresh());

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
