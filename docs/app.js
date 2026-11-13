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

fetch("routes.json")
  .then((r) => (r.ok ? r.json() : {}))
  .then((routes) => {
    for (const route of Object.values(routes)) {
      L.polyline(route.line, { color: "#6b7280", weight: 4, opacity: 0.35 }).addTo(map);
    }
  })
  .catch(() => {});

const fitAll = () => {
  map.invalidateSize();
  map.fitBounds(TERMINALS.map((s) => [s.lat, s.lng]), { padding: [50, 50], maxZoom: 10 });
};
map.setView([26.92, 80.23], 9);
fitAll();
new ResizeObserver(() => (selected ? map.invalidateSize() : fitAll())).observe(document.getElementById("map"));

const icon = (b, on) => {
  const size = on ? 34 : 26;
  const bg = on ? "#c2410c" : b.moving ? "#15803d" : "#b45309";
  return L.divIcon({
    className: "",
    html: `<div style="background:${bg};color:#fff;border:2px solid #fff;border-radius:50%;width:${size}px;height:${size}px;display:flex;align-items:center;justify-content:center;font-size:${on ? 17 : 13}px;box-shadow:0 1px 4px rgba(0,0,0,.4)">🚌</div>`,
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

// --- render ------------------------------------------------------------------
function busRow(b) {
  const t = b.trip;
  const times = t
    ? `चली ${fmt12(t.departure)} · पहुँचेगी ${fmt12(t.arrival)}${t.type ? ` · ${esc(busType(t.type))}` : ""}`
    : "UPSRTC ने समय नहीं बताया";
  return `
    <div class="bus ${b.number === selected ? "on" : ""}" data-num="${esc(b.number)}">
      <div class="top"><span class="num">${esc(b.number)}</span><span class="left">${b.remainingKm} किमी · ~${eta(b.etaMin)}</span></div>
      <div class="where"><span class="dot" style="background:${b.moving ? "#15803d" : "#b45309"}"></span>${b.moving ? `${b.speed} किमी/घंटा` : "रुकी हुई"} · ${esc(b.place)} के पास</div>
      <div class="times">${times}</div>
      <div class="times">GPS ${ago(b.updatedAt)} · ${esc(b.via)}</div>
      <div class="bar"><div style="width:${Math.round(b.progress * 100)}%"></div></div>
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
  for (const b of buses) {
    seen.add(b.number);
    const on = b.number === selected;
    if (!markers[b.number]) markers[b.number] = L.marker([b.lat, b.lng]).addTo(map).on("click", () => select(b.number));
    markers[b.number]
      .setLatLng([b.lat, b.lng])
      .setIcon(icon(b, on))
      .setZIndexOffset(on ? 1000 : 0)
      .bindTooltip(`${b.number} · ${to} ${b.remainingKm} किमी`);
  }
  for (const id of Object.keys(markers)) {
    if (!seen.has(id)) {
      map.removeLayer(markers[id]);
      delete markers[id];
    }
  }
}

function select(num) {
  selected = num;
  render();
  const b = (data?.buses || []).find((x) => x.number === num);
  if (b) map.setView([b.lat, b.lng], 13, { animate: true });
}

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
    render();
    const b = (data.buses || []).find((x) => x.number === selected);
    if (b) map.panTo([b.lat, b.lng], { animate: true });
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
  listEl.innerHTML = `<div class="note">लोड हो रहा है…</div>`;
  fitAll();
  refresh();
}

// --- events ------------------------------------------------------------------
tabs.forEach((t) => t.addEventListener("click", () => t.dataset.dir !== dir && setDir(t.dataset.dir)));

listEl.addEventListener("click", (e) => {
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
