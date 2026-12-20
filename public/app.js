// Skywatch front end. No build step: plain ES modules. All URLs are relative
// so the app works under any base path (e.g. /skywatch/).
import * as maplibregl from "./vendor/maplibre/maplibre-gl.mjs";
import { declination } from "./vendor/geomag.js";

const $ = (id) => document.getElementById(id);
const POLL_MS = 5000;
const DEFAULT_LOC = { lat: 42.6977, lon: 23.3219, name: "Sofia", src: "default" };
const RADII = [25, 50, 100]; // nautical miles
const DIRS = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];
const store = {
  get(k, d) { try { const v = localStorage.getItem("sky." + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem("sky." + k, JSON.stringify(v)); } catch { /* private mode */ } },
};

const state = {
  loc: store.get("loc", DEFAULT_LOC),
  radius: store.get("radius", 50),
  units: store.get("units", "aviation"), // "aviation" (ft, kt, nm) or "metric" (m, km/h, km)
  planes: [],      // last answer from the server, sorted by elevation
  fetchedAt: 0,
  selected: null,  // hex
  compass: false,
  heading: 0,      // degrees true, while the compass is on
  decl: 0,         // magnetic declination at the location
  ahead: new Set(),
};
if (!RADII.includes(state.radius)) state.radius = 50;

// ---------- helpers ----------
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const dirName = (b) => DIRS[Math.round((((b % 360) + 360) % 360) / 45) % 8];
const metric = () => state.units === "metric";
const fmt = {
  alt(a) {
    if (a.ground) return "On ground";
    if (a.alt == null) return "–";
    return metric() ? `${Math.round(a.alt * 0.3048).toLocaleString()} m` : `${a.alt.toLocaleString()} ft`;
  },
  speed(kt) { return kt == null ? "–" : metric() ? `${Math.round(kt * 1.852)} km/h` : `${kt} kt`; },
  dist(km) { return metric() ? `${km < 10 ? km.toFixed(1) : Math.round(km)} km` : `${Math.round(km / 1.852)} nm`; },
  vrate(v) {
    if (v == null || Math.abs(v) < 200) return "Level";
    const arrow = v > 0 ? "↑" : "↓";
    return metric() ? `${arrow} ${Math.abs(v * 0.00508).toFixed(1)} m/s` : `${arrow} ${Math.abs(v).toLocaleString()} ft/min`;
  },
  radius(nm) { return metric() ? `${Math.round(nm * 1.852)} km` : `${nm} nm`; },
};
const SQUAWKS = { "7500": "Hijack", "7600": "Radio failure", "7700": "Emergency" };

function toast(msg, ms = 4000) {
  const t = $("toast");
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (t.hidden = true), ms);
}

// Move a point distKm along a bearing (for smooth movement between polls).
function move(lat, lon, brg, distKm) {
  const R = 6371, d = distKm / R, b = (brg * Math.PI) / 180;
  const p1 = (lat * Math.PI) / 180, l1 = (lon * Math.PI) / 180;
  const p2 = Math.asin(Math.sin(p1) * Math.cos(d) + Math.cos(p1) * Math.sin(d) * Math.cos(b));
  const l2 = l1 + Math.atan2(Math.sin(b) * Math.sin(d) * Math.cos(p1), Math.cos(d) - Math.sin(p1) * Math.sin(p2));
  return [(l2 * 180) / Math.PI, (p2 * 180) / Math.PI];
}

function circle(lat, lon, km, steps = 96) {
  const pts = [];
  for (let i = 0; i <= steps; i++) pts.push(move(lat, lon, (i * 360) / steps, km));
  return pts;
}

// ---------- map ----------
const dark = matchMedia("(prefers-color-scheme: dark)");
const styleUrl = () => `https://tiles.openfreemap.org/styles/${dark.matches ? "dark" : "positron"}`;
const map = new maplibregl.Map({
  container: "map",
  style: styleUrl(),
  center: [state.loc.lon, state.loc.lat],
  zoom: 8,
  attributionControl: { compact: true },
  dragRotate: true,
});
map.addControl(new maplibregl.NavigationControl({ visualizePitch: false, showZoom: !matchMedia("(pointer: coarse)").matches }), "top-right");
dark.addEventListener("change", () => map.setStyle(styleUrl()));

// Top-down plane silhouette, drawn once as an SDF image so it can be recoloured.
function planeImage() {
  const size = 64, c = document.createElement("canvas");
  c.width = c.height = size;
  const g = c.getContext("2d");
  const pts = [[0, -10], [1.5, -8], [1.5, -3], [10, 2], [10, 4], [1.5, 1.5], [1.2, 7], [4, 9], [4, 10.5], [0, 9.5],
    [-4, 10.5], [-4, 9], [-1.2, 7], [-1.5, 1.5], [-10, 4], [-10, 2], [-1.5, -3], [-1.5, -8]];
  g.translate(size / 2, size / 2);
  g.scale(2.7, 2.7);
  g.beginPath();
  pts.forEach(([x, y], i) => (i ? g.lineTo(x, y) : g.moveTo(x, y)));
  g.closePath();
  g.fillStyle = "#000";
  g.fill();
  return g.getImageData(0, 0, size, size);
}

const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

function addLayers() {
  if (!map.hasImage("plane")) map.addImage("plane", planeImage(), { pixelRatio: 2, sdf: true });
  const empty = { type: "FeatureCollection", features: [] };
  for (const id of ["rings", "ring-labels", "me", "planes", "sel-route"]) {
    if (!map.getSource(id)) map.addSource(id, { type: "geojson", data: empty });
  }
  const text = css("--text"), text2 = css("--text-2"), bg = css("--bg"), accent = css("--accent"), danger = css("--danger");
  map.addLayer({ id: "rings", type: "line", source: "rings", paint: { "line-color": text2, "line-opacity": 0.45, "line-width": 1, "line-dasharray": [2, 3] } });
  map.addLayer({ id: "ring-labels", type: "symbol", source: "ring-labels",
    layout: { "text-field": ["get", "label"], "text-size": 11, "text-offset": [0, -0.6], "text-font": ["Noto Sans Regular"] },
    paint: { "text-color": text2, "text-halo-color": bg, "text-halo-width": 1.5 } });
  map.addLayer({ id: "sel-route", type: "line", source: "sel-route", paint: { "line-color": accent, "line-width": 2, "line-opacity": 0.7, "line-dasharray": [1.5, 2] } });
  map.addLayer({ id: "me-halo", type: "circle", source: "me", paint: { "circle-radius": 14, "circle-color": accent, "circle-opacity": 0.18 } });
  map.addLayer({ id: "me", type: "circle", source: "me", paint: { "circle-radius": 6, "circle-color": accent, "circle-stroke-color": "#fff", "circle-stroke-width": 2 } });
  map.addLayer({
    id: "planes", type: "symbol", source: "planes",
    layout: {
      "icon-image": "plane",
      // Higher planes are drawn smaller: big when low or landing, small at cruise.
      "icon-size": ["case", ["get", "ground"], 0.7,
        ["interpolate", ["linear"], ["get", "alt"], 0, 1.05, 10000, 0.82, 25000, 0.64, 40000, 0.5]],
      "icon-rotate": ["get", "track"],
      "icon-rotation-alignment": "map",
      "icon-allow-overlap": true,
      "icon-ignore-placement": true,
      "symbol-sort-key": ["get", "sort"],
      "text-field": ["get", "label"],
      "text-font": ["Noto Sans Regular"],
      "text-size": 11,
      "text-anchor": "left",
      "text-offset": [1.3, -0.5],
      "text-optional": true,
    },
    paint: {
      "icon-color": ["case", ["get", "sel"], accent, ["get", "emg"], danger, ["get", "ground"], text2, text],
      "icon-halo-color": bg,
      "icon-halo-width": 1.5,
      "text-color": ["case", ["get", "sel"], accent, text2],
      "text-halo-color": bg,
      "text-halo-width": 1.5,
    },
  });
  drawLocation();
  drawPlanes();
}
map.on("style.load", addLayers);

map.on("click", "planes", (e) => {
  const f = e.features?.[0];
  if (f) select(f.properties.hex, false);
  e.preventDefault();
});
map.on("click", (e) => { if (!e.defaultPrevented && state.selected) select(null); });
map.on("mouseenter", "planes", () => (map.getCanvas().style.cursor = "pointer"));
map.on("mouseleave", "planes", () => (map.getCanvas().style.cursor = ""));

// "Show planes here" after the user pans far from the current location.
map.on("moveend", (e) => {
  if (!e.originalEvent || state.compass) return;
  const c = map.getCenter();
  const km = haversine(c.lat, c.lng, state.loc.lat, state.loc.lon);
  $("here").hidden = km < state.radius * 1.852 * 0.35;
});
$("here").onclick = () => {
  const c = map.getCenter();
  setLocation({ lat: c.lat, lon: c.lng, name: "Map area", src: "map" }, { fit: false });
  nameLocation();
};

function haversine(lat1, lon1, lat2, lon2) {
  const r = Math.PI / 180, dLat = (lat2 - lat1) * r, dLon = (lon2 - lon1) * r;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin(dLon / 2) ** 2;
  return 12742 * Math.asin(Math.min(1, Math.sqrt(a)));
}

function ringSteps() {
  // Ring distances in the chosen unit, converted to km.
  const steps = metric()
    ? { 25: [10, 20, 30, 40], 50: [20, 40, 60, 80], 100: [50, 100, 150] }[state.radius].map((k) => [k, `${k} km`])
    : { 25: [5, 10, 15, 20, 25], 50: [10, 20, 30, 40, 50], 100: [25, 50, 75, 100] }[state.radius].map((n) => [n * 1.852, `${n} nm`]);
  return steps;
}

function drawLocation() {
  if (!map.getSource("rings")) return;
  const { lat, lon } = state.loc;
  const steps = ringSteps();
  map.getSource("rings").setData({ type: "FeatureCollection",
    features: steps.map(([km]) => ({ type: "Feature", geometry: { type: "LineString", coordinates: circle(lat, lon, km) }, properties: {} })) });
  map.getSource("ring-labels").setData({ type: "FeatureCollection",
    features: steps.map(([km, label]) => ({ type: "Feature", geometry: { type: "Point", coordinates: move(lat, lon, 0, km) }, properties: { label } })) });
  map.getSource("me").setData({ type: "Feature", geometry: { type: "Point", coordinates: [lon, lat] }, properties: {} });
}

function fitLocation() {
  const km = state.radius * 1.852;
  const ring = circle(state.loc.lat, state.loc.lon, km, 16);
  const lons = ring.map((p) => p[0]), lats = ring.map((p) => p[1]);
  const phone = matchMedia("(max-width: 760px)").matches;
  map.fitBounds([[Math.min(...lons), Math.min(...lats)], [Math.max(...lons), Math.max(...lats)]], {
    padding: phone ? { top: 20, bottom: window.innerHeight * 0.44 + 10, left: 10, right: 10 } : 40,
    bearing: state.compass ? state.heading : map.getBearing(), duration: 600,
  });
}

// Planes keep moving between polls along their track at their ground speed.
function predicted(a) {
  if (a.ground || a.speed == null || a.track == null) return [a.lon, a.lat];
  const secs = Math.min(30, (Date.now() - state.fetchedAt) / 1000 + (a.age || 0));
  return move(a.lat, a.lon, a.track, (a.speed * 1.852 * secs) / 3600);
}

function drawPlanes() {
  const src = map.getSource("planes");
  if (!src) return;
  src.setData({ type: "FeatureCollection", features: state.planes.map((a) => ({
    type: "Feature",
    geometry: { type: "Point", coordinates: predicted(a) },
    properties: {
      hex: a.hex, label: a.callsign || a.reg || "", track: a.track ?? 0, alt: a.alt ?? 0, ground: !!a.ground,
      sel: a.hex === state.selected, emg: !!(a.emergency || SQUAWKS[a.squawk]),
      sort: a.hex === state.selected ? 1e6 : -(a.alt ?? 0), // selected on top, then low planes above high ones
    },
  })) });
  const sel = state.planes.find((a) => a.hex === state.selected);
  const line = [];
  if (sel?.route) {
    const here = predicted(sel);
    line.push({ type: "Feature", geometry: { type: "LineString", coordinates: [[sel.route.from.lon, sel.route.from.lat], here, [sel.route.to.lon, sel.route.to.lat]] }, properties: {} });
  }
  map.getSource("sel-route").setData({ type: "FeatureCollection", features: line });
}
setInterval(() => { if (!document.hidden && state.planes.length) drawPlanes(); }, 1000);

// ---------- data ----------
let pollTimer, pollCtl;
async function poll() {
  clearTimeout(pollTimer);
  pollCtl?.abort();
  const ctl = (pollCtl = new AbortController());
  const { lat, lon } = state.loc;
  try {
    const res = await fetch(`api/aircraft?lat=${lat.toFixed(4)}&lon=${lon.toFixed(4)}&dist=${state.radius}`, { signal: ctl.signal });
    const body = await res.json();
    if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
    state.planes = body.aircraft;
    state.fetchedAt = Date.now();
    setStatus(body.stale ? "stale" : "live", body.stale ? "Delayed" : `Live · ${body.aircraft.filter((a) => !a.ground).length} in the air`);
    $("src").textContent = body.source;
    drawPlanes();
    renderList();
    renderDetail();
  } catch (err) {
    if (err.name === "AbortError") return;
    setStatus("error", "Offline, retrying");
    if (!state.planes.length) $("count").textContent = err.message || "Flight data is not available right now.";
  }
  if (!document.hidden) pollTimer = setTimeout(poll, POLL_MS);
}
document.addEventListener("visibilitychange", () => { if (!document.hidden) poll(); });

function setStatus(kind, text) {
  const s = $("status");
  s.className = "status " + kind;
  s.textContent = text;
}

// ---------- list and detail ----------
function logoHTML(a, big) {
  const code = a.airline?.iata;
  const fallback = esc((a.airline?.icao || a.callsign || a.type || "?").slice(0, 3));
  const cls = big ? "logo big" : "logo";
  if (!code) return `<span class="${cls}"><b>${fallback}</b></span>`;
  return `<span class="${cls}"><img src="api/logo/${esc(code)}" alt="${esc(a.airline.name)}" loading="lazy" data-fallback="${fallback}"></span>`;
}
// Missing logos fall back to the airline code (no inline handlers: CSP).
document.addEventListener("error", (e) => {
  const img = e.target;
  if (img.tagName === "IMG" && img.dataset.fallback != null) {
    const b = document.createElement("b");
    b.textContent = img.dataset.fallback;
    img.replaceWith(b);
  }
}, true);

function routeText(a) {
  if (a.route) return `${a.route.from.city || a.route.from.iata} → ${a.route.to.city || a.route.to.iata}`;
  if (a.airline) return a.airline.name;
  return a.desc || a.owner || "Route unknown";
}

function rowHTML(a) {
  const cls = ["row", a.hex === state.selected ? "sel" : "", state.ahead.has(a.hex) ? "ahead" : ""].join(" ");
  const side = a.ground
    ? `<div class="elev" style="font-size:12px;font-weight:500">Ground</div>`
    : `<div class="elev">${Math.max(0, Math.round(a.elev))}° <small style="font-weight:400;font-size:11px">${dirName(a.bearing)}</small></div>`;
  return `<li class="${cls}" data-hex="${esc(a.hex)}">${logoHTML(a)}
    <div class="main"><div class="cs">${esc(a.callsign || a.reg || a.hex)}<small>${esc(a.type || "")}</small></div>
    <div class="route">${esc(routeText(a))}</div></div>
    <div class="side">${side}<div class="dist">${fmt.dist(a.distKm)}</div></div></li>`;
}

function renderList() {
  const air = state.planes.filter((a) => !a.ground);
  const ground = state.planes.filter((a) => a.ground);
  let html = "";
  if (state.compass && state.ahead.size) {
    const ahead = air.filter((a) => state.ahead.has(a.hex));
    html += `<li class="group">In front of you</li>` + ahead.map(rowHTML).join("");
    html += `<li class="group">Everywhere else</li>` + air.filter((a) => !state.ahead.has(a.hex)).map(rowHTML).join("");
  } else {
    html += air.map(rowHTML).join("");
  }
  if (ground.length) html += `<li class="group">On the ground (${ground.length})</li>` + ground.map(rowHTML).join("");
  if (!state.planes.length) html = `<li class="empty">No planes within ${fmt.radius(state.radius)} right now.</li>`;
  $("list").innerHTML = html;
  $("count").textContent = air.length
    ? `${air.length} in the air within ${fmt.radius(state.radius)} · highest in the sky first`
    : `Nothing in the air within ${fmt.radius(state.radius)}`;
}

$("list").addEventListener("click", (e) => {
  const li = e.target.closest("li[data-hex]");
  if (li) select(li.dataset.hex, true);
});

function renderDetail() {
  const d = $("detail");
  const a = state.planes.find((p) => p.hex === state.selected);
  if (!a) { d.hidden = true; d.innerHTML = ""; return; }
  const squawk = SQUAWKS[a.squawk];
  let route;
  if (a.route) {
    const r = a.route;
    const badge = r.status === "flipped"
      ? `<span class="badge flip" title="The route database had this flight the other way round">Return leg</span>`
      : `<span class="badge ok" title="Matches where the plane is heading">Route checked</span>`;
    route = `<span>${esc(r.from.iata)} ${esc(r.from.city || r.from.name)}</span><span class="arrow">→</span><span>${esc(r.to.iata)} ${esc(r.to.city || r.to.name)}</span>${badge}`;
  } else {
    route = `<span class="unknown">Route unknown</span>`;
  }
  const emg = a.emergency || squawk ? `<span class="badge emg">${esc(squawk || a.emergency)}</span>` : "";
  const sub = [a.airline?.name || a.owner, a.desc || a.type].filter(Boolean).map(esc).join(" · ");
  const look = a.ground ? "–" : `${Math.max(0, Math.round(a.elev))}° ${dirName(a.bearing)}`;
  d.innerHTML = `
    <div class="d-head">${logoHTML(a, true)}
      <div><div class="cs">${esc(a.callsign || a.reg || a.hex)} ${emg}</div><div class="sub">${sub}</div></div>
      <button class="d-close" type="button" aria-label="Close">×</button></div>
    <div class="d-route">${route}</div>
    <div class="d-grid">
      <div><small>Altitude</small>${fmt.alt(a)}</div>
      <div><small>Speed</small>${fmt.speed(a.speed)}</div>
      <div><small>Vertical</small>${a.ground ? "–" : fmt.vrate(a.vrate)}</div>
      <div><small>Look up</small>${look}</div>
      <div><small>Distance</small>${fmt.dist(a.distKm)}</div>
      <div><small>Squawk</small>${esc(a.squawk || "–")}</div>
    </div>
    <div class="d-foot"><span>${esc([a.reg, a.year && `built ${a.year}`].filter(Boolean).join(" · "))}</span>
      <a href="https://globe.adsb.fi/?icao=${encodeURIComponent(a.hex)}" target="_blank" rel="noopener">Track history ↗</a></div>`;
  d.hidden = false;
  d.querySelector(".d-close").onclick = () => select(null);
}

function select(hex, fromList) {
  state.selected = hex;
  drawPlanes();
  renderList();
  renderDetail();
  const a = state.planes.find((p) => p.hex === hex);
  if (a && fromList && !state.compass) map.easeTo({ center: predicted(a), duration: 500 });
  if (a) $("panel").scrollTo({ top: 0, behavior: "smooth" });
}

// ---------- location ----------
function setLocation(loc, { fit = true } = {}) {
  state.loc = { lat: +loc.lat, lon: +loc.lon, name: loc.name || "", src: loc.src || "search" };
  store.set("loc", state.loc);
  try { state.decl = declination(state.loc.lat, state.loc.lon) || 0; } catch { state.decl = 0; }
  state.planes = [];
  state.selected = null;
  $("here").hidden = true;
  $("q").value = "";
  $("q").placeholder = state.loc.name ? `Showing: ${state.loc.name}` : "Search a place";
  drawLocation();
  drawPlanes();
  renderDetail();
  $("count").textContent = "Loading planes…";
  $("list").innerHTML = "";
  if (fit) fitLocation();
  poll();
}

async function nameLocation() {
  try {
    const res = await fetch(`api/reverse?lat=${state.loc.lat.toFixed(4)}&lon=${state.loc.lon.toFixed(4)}`);
    if (!res.ok) return;
    const p = await res.json();
    if (p.name) {
      state.loc.name = p.name;
      store.set("loc", state.loc);
      $("q").placeholder = `Showing: ${p.name}`;
    }
  } catch { /* the name is only a label */ }
}

function locate({ quiet = false } = {}) {
  if (!window.isSecureContext) {
    if (!quiet) toast("Your location only works on the secure (https) address of Skywatch. Search for a place instead.", 6000);
    return;
  }
  if (!navigator.geolocation) { if (!quiet) toast("This browser can't share your location."); return; }
  $("gps").classList.add("busy");
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      $("gps").classList.remove("busy");
      setLocation({ lat: pos.coords.latitude, lon: pos.coords.longitude, name: "Your location", src: "gps" });
      nameLocation();
    },
    (err) => {
      $("gps").classList.remove("busy");
      if (!quiet) toast(err.code === 1 ? "Location is blocked for this site. Allow it in your browser settings, or search for a place." : "Couldn't find your location. Try again, or search for a place.");
    },
    { enableHighAccuracy: false, timeout: 15000, maximumAge: 60000 },
  );
}
$("gps").onclick = () => locate();

// ---------- place search ----------
const q = $("q"), sug = $("sug");
let sugItems = [], sugActive = -1, sugTimer, sugCtl;
function showSug(html) { sug.innerHTML = html; sug.hidden = false; q.setAttribute("aria-expanded", "true"); }
function hideSug() { sug.hidden = true; q.setAttribute("aria-expanded", "false"); sugActive = -1; }
q.addEventListener("input", () => {
  clearTimeout(sugTimer);
  const v = q.value.trim();
  if (v.length < 2) { hideSug(); return; }
  sugTimer = setTimeout(async () => {
    sugCtl?.abort();
    sugCtl = new AbortController();
    try {
      const res = await fetch(`api/geocode?q=${encodeURIComponent(v)}`, { signal: sugCtl.signal });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error);
      sugItems = body;
      sugActive = -1;
      showSug(body.length
        ? body.map((p, i) => `<li role="option" data-i="${i}">${esc(p.name)}<small>${esc(p.label)}</small></li>`).join("")
        : `<li class="muted">No places found. Try a town or city name.</li>`);
    } catch (err) {
      if (err.name !== "AbortError") showSug(`<li class="muted">${esc(err.message || "Place search is not available right now")}</li>`);
    }
  }, 350);
});
function pick(i) {
  const p = sugItems[i];
  if (!p) return;
  hideSug();
  q.blur();
  setLocation({ lat: p.lat, lon: p.lon, name: p.name, src: "search" });
}
sug.addEventListener("mousedown", (e) => { const li = e.target.closest("li[data-i]"); if (li) { e.preventDefault(); pick(+li.dataset.i); } });
q.addEventListener("keydown", (e) => {
  const lis = [...sug.querySelectorAll("li[data-i]")];
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    if (!lis.length) return;
    e.preventDefault();
    sugActive = (sugActive + (e.key === "ArrowDown" ? 1 : -1) + lis.length) % lis.length;
    lis.forEach((li, i) => li.classList.toggle("active", i === sugActive));
  } else if (e.key === "Enter") {
    e.preventDefault();
    pick(sugActive >= 0 ? sugActive : 0);
  } else if (e.key === "Escape") {
    hideSug();
  }
});
q.addEventListener("blur", () => setTimeout(hideSug, 150));

// ---------- radius and units ----------
function renderControls() {
  $("radius").innerHTML = RADII.map((r) => `<option value="${r}" ${r === state.radius ? "selected" : ""}>${fmt.radius(r)}</option>`).join("");
  $("units").textContent = metric() ? "m · km/h" : "ft · kt";
}
$("radius").onchange = (e) => {
  state.radius = +e.target.value;
  store.set("radius", state.radius);
  drawLocation();
  fitLocation();
  poll();
};
$("units").onclick = () => {
  state.units = metric() ? "aviation" : "metric";
  store.set("units", state.units);
  renderControls();
  drawLocation();
  renderList();
  renderDetail();
};

// ---------- phone bottom sheet ----------
$("grab").onclick = () => {
  const p = $("panel");
  const next = p.classList.contains("short") ? "" : p.classList.contains("tall") ? "short" : "tall";
  p.classList.remove("short", "tall");
  document.body.classList.remove("sheet-short", "sheet-tall");
  if (next) { p.classList.add(next); document.body.classList.add("sheet-" + next); }
};

// ---------- compass: turn the map with the phone ----------
const hasCompass = "DeviceOrientationEvent" in window && matchMedia("(pointer: coarse)").matches;
const absEvent = "ondeviceorientationabsolute" in window ? "deviceorientationabsolute" : "deviceorientation";
let sx = 0, sy = 0, gotReading = false, lastAheadKey = "", rafPending = false, lastAccuracyHint = 0;

function onOrientation(e) {
  let h;
  if (typeof e.webkitCompassHeading === "number") {
    h = e.webkitCompassHeading; // iPhone: degrees from magnetic north
    if (e.webkitCompassAccuracy > 25 && Date.now() - lastAccuracyHint > 30000) {
      lastAccuracyHint = Date.now();
      toast("The compass is unsure. Move your phone in a figure 8 to calibrate it.", 5000);
    }
  } else if (e.alpha != null && (e.absolute || e.type === "deviceorientationabsolute")) {
    h = 360 - e.alpha; // Android: alpha counts the other way round
  } else {
    return;
  }
  const screenAngle = screen.orientation?.angle ?? window.orientation ?? 0;
  h = (h + screenAngle + state.decl + 360) % 360; // magnetic → true north
  gotReading = true;
  // Smooth the jitter by averaging direction vectors.
  const r = (h * Math.PI) / 180;
  sx = sx * 0.8 + Math.cos(r) * 0.2;
  sy = sy * 0.8 + Math.sin(r) * 0.2;
  if (!rafPending) {
    rafPending = true;
    requestAnimationFrame(applyHeading);
  }
}

function applyHeading() {
  rafPending = false;
  if (!state.compass) return;
  const h = ((Math.atan2(sy, sx) * 180) / Math.PI + 360) % 360;
  if (Math.abs(((h - state.heading + 540) % 360) - 180) < 0.4) return;
  state.heading = h;
  map.jumpTo({ bearing: h, center: [state.loc.lon, state.loc.lat] });
  $("facing").textContent = `Facing ${dirName(h)}`;
  // Planes within 30° either side of where the phone points.
  state.ahead = new Set(state.planes.filter((a) => !a.ground && Math.abs(((a.bearing - h + 540) % 360) - 180) <= 30).map((a) => a.hex));
  const key = [...state.ahead].sort().join();
  if (key !== lastAheadKey) { lastAheadKey = key; renderList(); }
}

async function setCompass(on) {
  if (on) {
    if (!window.isSecureContext) { toast("The compass only works on the secure (https) address of Skywatch.", 6000); return; }
    if (typeof DeviceOrientationEvent.requestPermission === "function") {
      try {
        if ((await DeviceOrientationEvent.requestPermission()) !== "granted") { toast("Motion access was not allowed, so the compass can't be used."); return; }
      } catch { toast("Motion access was not allowed, so the compass can't be used."); return; }
    }
    gotReading = false;
    window.addEventListener(absEvent, onOrientation);
    if (absEvent !== "deviceorientation") window.addEventListener("deviceorientation", onOrientation);
    setTimeout(() => { if (state.compass && !gotReading) { toast("This phone doesn't report a compass direction."); setCompass(false); } }, 3000);
    map.touchZoomRotate.disableRotation();
    map.dragRotate.disable();
    map.easeTo({ center: [state.loc.lon, state.loc.lat], duration: 300 });
  } else {
    window.removeEventListener(absEvent, onOrientation);
    window.removeEventListener("deviceorientation", onOrientation);
    map.touchZoomRotate.enableRotation();
    map.dragRotate.enable();
    map.easeTo({ bearing: 0, duration: 400 });
    $("facing").textContent = "";
    state.ahead = new Set();
    lastAheadKey = "";
  }
  state.compass = on;
  $("compass").setAttribute("aria-pressed", String(on));
  $("compass-label").textContent = on ? "Compass on" : "Compass";
  renderList();
}
if (hasCompass) {
  $("compass").hidden = false;
  $("compass").onclick = () => setCompass(!state.compass);
}

// ---------- start ----------
renderControls();
setLocation(state.loc, { fit: false });
map.once("load", fitLocation);
if (state.loc.src === "default") {
  // First visit: use the real location if the browser already allows it, else stay on Sofia.
  navigator.permissions?.query({ name: "geolocation" }).then((p) => { if (p.state === "granted") locate({ quiet: true }); }).catch(() => {});
  toast("Showing Sofia. Search for a place or tap the location button.", 5000);
}
