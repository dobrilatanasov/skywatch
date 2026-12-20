// Skywatch front end. No build step: plain ES modules. All URLs are relative
// so the app works under any base path (e.g. /skywatch/).
import * as maplibregl from "./vendor/maplibre/maplibre-gl.mjs";
import { declination } from "./vendor/geomag.js";

const $ = (id) => document.getElementById(id);
const POLL_MS = 5000;
const DEFAULT_LOC = { lat: 42.6977, lon: 23.3219, name: "Sofia", src: "default" };
const RADII = [25, 50, 100]; // nautical miles
const DIRS = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];
const DIR_WORDS = { N: "north", NE: "north-east", E: "east", SE: "south-east", S: "south", SW: "south-west", W: "west", NW: "north-west" };
const store = {
  get(k, d) { try { const v = localStorage.getItem("sky." + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem("sky." + k, JSON.stringify(v)); } catch { /* private mode */ } },
};
const isPhone = () => matchMedia("(max-width: 760px)").matches;
const touch = matchMedia("(pointer: coarse)").matches;

const state = {
  loc: store.get("loc", DEFAULT_LOC),
  radius: store.get("radius", 50),
  units: store.get("units", "aviation"), // "aviation" (ft, kt, nm) or "metric" (m, km/h, km)
  planes: [],      // last answer from the server, sorted by elevation
  fetchedAt: 0,
  selected: null,  // hex
  compass: false,  // map follows the phone's compass
  heading: 0,      // degrees true, while following
  decl: 0,         // magnetic declination at the location
  ahead: new Set(),
  secureUrl: "",
  sheet: "half",   // phone bottom sheet: peek | half | full
};
if (!RADII.includes(state.radius)) state.radius = 50;

// ---------- helpers ----------
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const norm = (b) => ((b % 360) + 360) % 360;
const dirName = (b) => DIRS[Math.round(norm(b) / 45) % 8];
const angDiff = (a, b) => Math.abs(((a - b + 540) % 360) - 180);
const metric = () => state.units === "metric";
const fmt = {
  alt(a) {
    if (a.ground) return "On ground";
    if (a.alt == null) return "–";
    return metric() ? `${Math.round(a.alt * 0.3048).toLocaleString()} m` : `${a.alt.toLocaleString()} ft`;
  },
  speed(kt) { return kt == null ? "–" : metric() ? `${Math.round(kt * 1.852)} km/h` : `${kt} kt`; },
  dist(km) { return metric() ? `${km < 10 ? km.toFixed(1) : Math.round(km)} km` : `${Math.max(1, Math.round(km / 1.852))} nm`; },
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

// A notice stays until closed (used for things the user must act on).
function notice(title, text, actions) {
  $("notice-title").textContent = title;
  $("notice-text").textContent = text;
  const box = $("notice-actions");
  box.innerHTML = "";
  for (const a of actions) {
    const el = document.createElement(a.href ? "a" : "button");
    el.className = "btn" + (a.primary ? " primary" : "");
    el.textContent = a.label;
    if (a.href) el.href = a.href; else { el.type = "button"; el.onclick = () => { $("notice").hidden = true; a.onClick?.(); }; }
    box.appendChild(el);
  }
  $("notice").hidden = false;
}

function needSecure(what) {
  const text = `Your browser only allows ${what} on the secure (https) address of Skywatch. You opened the plain http address.`;
  const actions = [];
  if (state.secureUrl) actions.push({ label: "Open the secure address", href: state.secureUrl, primary: true });
  actions.push({ label: "Not now" });
  notice(`${what[0].toUpperCase() + what.slice(1)} needs the secure address`, text, actions);
}

// Move a point distKm along a bearing.
function move(lat, lon, brg, distKm) {
  const R = 6371, d = distKm / R, b = (brg * Math.PI) / 180;
  const p1 = (lat * Math.PI) / 180, l1 = (lon * Math.PI) / 180;
  const p2 = Math.asin(Math.sin(p1) * Math.cos(d) + Math.cos(p1) * Math.sin(d) * Math.cos(b));
  const l2 = l1 + Math.atan2(Math.sin(b) * Math.sin(d) * Math.cos(p1), Math.cos(d) - Math.sin(p1) * Math.sin(p2));
  return [(l2 * 180) / Math.PI, (p2 * 180) / Math.PI];
}
const circle = (lat, lon, km, steps = 96) => Array.from({ length: steps + 1 }, (_, i) => move(lat, lon, (i * 360) / steps, km));
function haversine(lat1, lon1, lat2, lon2) {
  const r = Math.PI / 180, dLat = (lat2 - lat1) * r, dLon = (lon2 - lon1) * r;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin(dLon / 2) ** 2;
  return 12742 * Math.asin(Math.min(1, Math.sqrt(a)));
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
  pitchWithRotate: false,
});
map.touchPitch.disable();
dark.addEventListener("change", () => map.setStyle(styleUrl()));
$("zoom-in").onclick = () => map.zoomIn();
$("zoom-out").onclick = () => map.zoomOut();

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
const EMPTY = { type: "FeatureCollection", features: [] };

function addLayers() {
  if (!map.hasImage("plane")) map.addImage("plane", planeImage(), { pixelRatio: 2, sdf: true });
  for (const id of ["cone", "rings", "ring-labels", "me", "planes", "sel-route"]) {
    if (!map.getSource(id)) map.addSource(id, { type: "geojson", data: EMPTY });
  }
  const text = css("--text"), text2 = css("--text-2"), bg = css("--bg"), accent = css("--accent"), danger = css("--danger");
  map.addLayer({ id: "cone", type: "fill", source: "cone", paint: { "fill-color": accent, "fill-opacity": 0.12 } });
  map.addLayer({ id: "rings", type: "line", source: "rings", paint: { "line-color": text2, "line-opacity": 0.45, "line-width": 1, "line-dasharray": [2, 3] } });
  map.addLayer({ id: "ring-labels", type: "symbol", source: "ring-labels",
    layout: { "text-field": ["get", "label"], "text-size": 11, "text-offset": [0, -0.6], "text-font": ["Noto Sans Regular"], "text-rotation-alignment": "viewport" },
    paint: { "text-color": text2, "text-halo-color": bg, "text-halo-width": 1.5 } });
  map.addLayer({ id: "sel-route", type: "line", source: "sel-route", paint: { "line-color": accent, "line-width": 2, "line-opacity": 0.75, "line-dasharray": [1.5, 2] } });
  map.addLayer({ id: "me-halo", type: "circle", source: "me", paint: { "circle-radius": 15, "circle-color": accent, "circle-opacity": 0.18 } });
  map.addLayer({ id: "me", type: "circle", source: "me", paint: { "circle-radius": 6.5, "circle-color": accent, "circle-stroke-color": "#fff", "circle-stroke-width": 2.5 } });
  map.addLayer({
    id: "planes", type: "symbol", source: "planes",
    layout: {
      "icon-image": "plane",
      // Higher planes are drawn smaller: big when low or landing, small at cruise.
      "icon-size": ["case", ["get", "ground"], 0.7,
        ["interpolate", ["linear"], ["get", "alt"], 0, 1.1, 10000, 0.85, 25000, 0.66, 40000, 0.52]],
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
      "text-rotation-alignment": "viewport",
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
  drawCone();
}
map.on("style.load", addLayers);

// Tapping a plane selects it; tapping empty map clears the selection.
// A generous hit box makes small high-altitude planes easy to tap with a finger.
map.on("click", (e) => {
  const pad = touch ? 18 : 8;
  const box = [[e.point.x - pad, e.point.y - pad], [e.point.x + pad, e.point.y + pad]];
  const hits = map.getLayer("planes") ? map.queryRenderedFeatures(box, { layers: ["planes"] }) : [];
  if (hits.length) {
    hits.sort((a, b) => dist2(a, e.point) - dist2(b, e.point));
    select(hits[0].properties.hex, "map");
  } else if (state.selected) {
    select(null);
  }
});
const dist2 = (f, p) => { const q = map.project(f.geometry.coordinates); return (q.x - p.x) ** 2 + (q.y - p.y) ** 2; };
map.on("mousemove", (e) => {
  const hit = map.getLayer("planes") && map.queryRenderedFeatures([[e.point.x - 8, e.point.y - 8], [e.point.x + 8, e.point.y + 8]], { layers: ["planes"] }).length;
  map.getCanvas().style.cursor = hit ? "pointer" : "";
});

// "Show planes here" after the user pans far from the current location.
map.on("moveend", (e) => {
  if (!e.originalEvent || state.compass) return;
  const c = map.getCenter();
  $("here").hidden = haversine(c.lat, c.lng, state.loc.lat, state.loc.lon) < state.radius * 1.852 * 0.35;
});
$("here").onclick = () => {
  const c = map.getCenter();
  setLocation({ lat: c.lat, lon: c.lng, name: "Map area", src: "map" }, { fit: false });
  nameLocation();
};

function ringSteps() {
  return metric()
    ? { 25: [10, 20, 30, 40], 50: [20, 40, 60, 80], 100: [50, 100, 150] }[state.radius].map((k) => [k, `${k} km`])
    : { 25: [5, 10, 15, 20, 25], 50: [10, 20, 30, 40, 50], 100: [25, 50, 75, 100] }[state.radius].map((n) => [n * 1.852, `${n} nm`]);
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

// While following the compass: a wedge showing what is in front of you.
function drawCone() {
  const src = map.getSource("cone");
  if (!src) return;
  if (!state.compass) { src.setData(EMPTY); return; }
  const { lat, lon } = state.loc, km = state.radius * 1.852;
  const pts = [[lon, lat]];
  for (let a = -30; a <= 30; a += 3) pts.push(move(lat, lon, state.heading + a, km));
  pts.push([lon, lat]);
  src.setData({ type: "Feature", geometry: { type: "Polygon", coordinates: [pts] }, properties: {} });
}

function mapPadding() {
  if (!isPhone()) return { top: 40, bottom: 40, left: 40, right: 40 };
  return { top: 80, bottom: Math.min(sheetHeights().half, sheetHeight()) + 16, left: 16, right: 16 };
}

function fitLocation(animate = true) {
  const ring = circle(state.loc.lat, state.loc.lon, state.radius * 1.852, 16);
  const lons = ring.map((p) => p[0]), lats = ring.map((p) => p[1]);
  map.fitBounds([[Math.min(...lons), Math.min(...lats)], [Math.max(...lons), Math.max(...lats)]], {
    padding: mapPadding(), bearing: state.compass ? state.heading : map.getBearing(), duration: animate ? 600 : 0,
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
      sort: a.hex === state.selected ? 1e6 : -(a.alt ?? 0),
    },
  })) });
  const sel = state.planes.find((a) => a.hex === state.selected);
  const line = [];
  if (sel?.route) {
    line.push({ type: "Feature", properties: {}, geometry: { type: "LineString",
      coordinates: [[sel.route.from.lon, sel.route.from.lat], predicted(sel), [sel.route.to.lon, sel.route.to.lat]] } });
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
    setStatus(body.stale ? "stale" : "live", body.stale ? "Delayed" : "Live");
    $("src").textContent = body.source;
    if (state.compass) updateAhead(true);
    // board.html links here as #<hex> to show one plane.
    const want = decodeURIComponent(location.hash.slice(1));
    if (want && state.planes.some((p) => p.hex === want)) {
      history.replaceState(null, "", location.pathname + location.search);
      select(want, "list");
    }
    drawPlanes();
    renderList();
    renderDetail();
  } catch (err) {
    if (err.name === "AbortError") return;
    setStatus("error", "Offline, retrying");
    if (!state.planes.length) {
      $("count").textContent = "No flight data";
      $("count-sub").textContent = err.message || "Trying again shortly";
    }
  }
  if (!document.hidden) pollTimer = setTimeout(poll, POLL_MS);
}
document.addEventListener("visibilitychange", () => { if (!document.hidden) poll(); });
function setStatus(kind, text) { const s = $("status"); s.className = "status " + kind; s.textContent = text; }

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
    ? `<div class="elev" style="font-size:12px;font-weight:600">Ground</div>`
    : `<div class="elev">${Math.max(0, Math.round(a.elev))}°<small>${dirName(a.bearing)}</small></div>`;
  return `<li class="${cls}" data-hex="${esc(a.hex)}">${logoHTML(a)}
    <div class="main"><div class="cs">${esc(a.callsign || a.reg || a.hex)}<small>${esc(a.type || "")}</small></div>
    <div class="route">${esc(routeText(a))}</div></div>
    <div class="side">${side}<div class="dist">${fmt.dist(a.distKm)}</div></div></li>`;
}

function renderList() {
  const air = state.planes.filter((a) => !a.ground);
  const ground = state.planes.filter((a) => a.ground);
  let html = "";
  if (state.compass) {
    const ahead = air.filter((a) => state.ahead.has(a.hex));
    html += `<li class="group">In front of you</li>` + (ahead.length ? ahead.map(rowHTML).join("") : `<li class="empty">No planes in front of you. Turn slowly.</li>`);
    html += `<li class="group">Everywhere else</li>` + air.filter((a) => !state.ahead.has(a.hex)).map(rowHTML).join("");
  } else {
    html += air.map(rowHTML).join("");
  }
  if (ground.length) html += `<li class="group">On the ground · ${ground.length}</li>` + ground.map(rowHTML).join("");
  if (!state.planes.length) html = `<li class="empty">No planes within ${fmt.radius(state.radius)} right now.</li>`;
  $("list").innerHTML = html;
  $("count").textContent = air.length ? `${air.length} plane${air.length === 1 ? "" : "s"} in the sky` : "No planes in the sky";
  $("count-sub").textContent = `${state.loc.name || "Around you"} · ${fmt.radius(state.radius)} · highest first`;
}

$("list").addEventListener("click", (e) => {
  const li = e.target.closest("li[data-hex]");
  if (li) select(li.dataset.hex, "list");
});

const PLANE_SVG = `<svg viewBox="-11 -11 22 22" aria-hidden="true"><polygon points="0,-10 1.5,-8 1.5,-3 10,2 10,4 1.5,1.5 1.2,7 4,9 4,10.5 0,9.5 -4,10.5 -4,9 -1.2,7 -1.5,1.5 -10,4 -10,2 -1.5,-3 -1.5,-8"/></svg>`;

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
    route = `<div class="d-route">
      <div class="ap"><div class="code">${esc(r.from.iata || r.from.icao)}</div><div class="city">${esc(r.from.city || r.from.name)}</div></div>
      <div class="mid">${PLANE_SVG}</div>
      <div class="ap"><div class="code">${esc(r.to.iata || r.to.icao)}</div><div class="city">${esc(r.to.city || r.to.name)}</div></div>
    </div><div class="d-route-note">${badge}</div>`;
  } else {
    route = `<p class="d-unknown">Route unknown${a.airline ? ` · ${esc(a.airline.name)}` : ""}</p>`;
  }
  const emg = a.emergency || squawk ? `<span class="badge emg">${esc(squawk || a.emergency)}</span>` : "";
  const sub = [a.airline?.name || a.owner, a.desc || a.type].filter(Boolean).map(esc).join(" · ");
  const dir = DIR_WORDS[dirName(a.bearing)];
  const look = a.ground
    ? `<div class="d-look"><span class="big">${fmt.dist(a.distKm)}</span><span class="txt">On the ground, to the ${dir}</span></div>`
    : `<div class="d-look"><span class="big">${Math.max(0, Math.round(a.elev))}° ${dirName(a.bearing)}</span>
        <span class="txt">Look ${dir}, ${a.elev < 5 ? "low on the horizon" : a.elev > 60 ? "almost straight up" : `about ${Math.round(a.elev)}° above the horizon`}</span></div>`;
  d.innerHTML = `
    <div class="d-head">${logoHTML(a, true)}
      <div style="min-width:0"><div class="cs">${esc(a.callsign || a.reg || a.hex)} ${emg}</div><div class="sub">${sub}</div></div>
      <button class="d-close" type="button" aria-label="Close">×</button></div>
    ${route}
    ${look}
    <div class="d-grid">
      <div><small>Altitude</small>${fmt.alt(a)}</div>
      <div><small>Speed</small>${fmt.speed(a.speed)}</div>
      <div><small>Vertical</small>${a.ground ? "–" : fmt.vrate(a.vrate)}</div>
      <div><small>Distance</small>${fmt.dist(a.distKm)}</div>
      <div><small>Aircraft</small>${esc(a.type || "–")}</div>
      <div><small>Squawk</small>${esc(a.squawk || "–")}</div>
    </div>
    <div class="d-foot"><span>${esc([a.reg, a.year && `built ${a.year}`].filter(Boolean).join(" · "))}</span>
      <a href="https://globe.adsb.fi/?icao=${encodeURIComponent(a.hex)}" target="_blank" rel="noopener">Track history ↗</a></div>`;
  d.hidden = false;
  d.querySelector(".d-close").onclick = () => select(null);
}

function select(hex, from) {
  state.selected = hex;
  drawPlanes();
  renderList();
  renderDetail();
  const a = state.planes.find((p) => p.hex === hex);
  if (!a) return;
  $("sheet-body").scrollTo({ top: 0, behavior: "smooth" });
  if (isPhone() && state.sheet !== "half") setSheet("half");
  if (from === "list" && !state.compass) map.easeTo({ center: predicted(a), padding: mapPadding(), duration: 500 });
}

// ---------- location ----------
function setLocation(loc, { fit = true } = {}) {
  state.loc = { lat: +loc.lat, lon: +loc.lon, name: loc.name || "", src: loc.src || "search", at: Date.now() };
  store.set("loc", state.loc);
  try { state.decl = declination(state.loc.lat, state.loc.lon) || 0; } catch { state.decl = 0; }
  state.planes = [];
  state.selected = null;
  $("here").hidden = true;
  $("q").value = "";
  showPlace();
  drawLocation();
  drawPlanes();
  drawCone();
  renderDetail();
  $("count").textContent = "Loading planes…";
  $("count-sub").textContent = "";
  $("list").innerHTML = "";
  if (fit) fitLocation();
  poll();
}
function showPlace() {
  $("q").placeholder = state.loc.name ? state.loc.name : "Search a place";
  $("set-place").textContent = `Showing planes around ${state.loc.name || "the chosen point"}.`;
}

async function nameLocation() {
  try {
    const res = await fetch(`api/reverse?lat=${state.loc.lat.toFixed(4)}&lon=${state.loc.lon.toFixed(4)}`);
    if (!res.ok) return;
    const p = await res.json();
    if (p.name) {
      state.loc.name = p.name;
      store.set("loc", state.loc);
      showPlace();
      renderList();
    }
  } catch { /* the name is only a label */ }
}

function locate({ quiet = false } = {}) {
  if (!window.isSecureContext) { if (!quiet) needSecure("your location"); return; }
  if (!navigator.geolocation) { if (!quiet) toast("This browser can't share your location."); return; }
  $("locate-btn").classList.add("busy");
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      $("locate-btn").classList.remove("busy");
      setLocation({ lat: pos.coords.latitude, lon: pos.coords.longitude, name: "Your location", src: "gps" });
      nameLocation();
    },
    (err) => {
      $("locate-btn").classList.remove("busy");
      if (quiet) return;
      if (err.code === 1) notice("Location is blocked", "Allow location for this site in your browser settings, or search for a place instead.", [{ label: "OK", primary: true }]);
      else toast("Couldn't find your location. Try again, or search for a place.");
    },
    { enableHighAccuracy: false, timeout: 15000, maximumAge: 60000 },
  );
}
$("locate-btn").onclick = () => {
  // Already showing a fresh GPS position: just bring the map back to it.
  if (state.loc.src === "gps" && Date.now() - (state.loc.at || 0) < 120000) { $("here").hidden = true; fitLocation(); return; }
  locate();
};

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
sug.addEventListener("pointerdown", (e) => { const li = e.target.closest("li[data-i]"); if (li) { e.preventDefault(); pick(+li.dataset.i); } });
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
    q.blur();
  }
});
q.addEventListener("blur", () => setTimeout(hideSug, 150));

// ---------- settings ----------
function renderSettings() {
  $("seg-radius").innerHTML = RADII.map((r) => `<button type="button" role="radio" data-radius="${r}" aria-checked="${r === state.radius}">${fmt.radius(r)}</button>`).join("");
  document.querySelectorAll("#seg-units button").forEach((b) => b.setAttribute("aria-checked", String(b.dataset.units === state.units)));
}
$("settings-btn").onclick = (e) => {
  e.stopPropagation();
  const open = $("settings").hidden;
  $("settings").hidden = !open;
  $("settings-btn").setAttribute("aria-expanded", String(open));
};
document.addEventListener("pointerdown", (e) => {
  if (!$("settings").hidden && !e.target.closest("#settings, #settings-btn")) {
    $("settings").hidden = true;
    $("settings-btn").setAttribute("aria-expanded", "false");
  }
});
$("seg-radius").onclick = (e) => {
  const b = e.target.closest("[data-radius]");
  if (!b) return;
  state.radius = +b.dataset.radius;
  store.set("radius", state.radius);
  renderSettings();
  drawLocation();
  drawCone();
  fitLocation();
  poll();
};
$("seg-units").onclick = (e) => {
  const b = e.target.closest("[data-units]");
  if (!b) return;
  state.units = b.dataset.units;
  store.set("units", state.units);
  renderSettings();
  drawLocation();
  renderList();
  renderDetail();
};
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") { $("settings").hidden = true; $("notice").hidden = true; }
});

// ---------- phone bottom sheet: drag it, or tap its header or arrow ----------
const panel = $("panel"), head = $("sheet-head"), body = $("sheet-body");
function sheetHeights() {
  const vh = window.innerHeight;
  const headH = head.offsetHeight || 64;
  return { peek: headH + 72, half: Math.round(vh * 0.46), full: vh - 72 };
}
const sheetHeight = () => (isPhone() ? sheetHeights()[state.sheet] : 0);
function applySheetHeight(h) {
  document.documentElement.style.setProperty("--sheet-h", `${Math.round(h)}px`);
}
function setSheet(name, { refit = false } = {}) {
  state.sheet = name;
  if (!isPhone()) { applySheetHeight(0); return; }
  applySheetHeight(sheetHeights()[name]);
  panel.classList.toggle("full", name === "full");
  $("sheet-toggle").setAttribute("aria-label", name === "full" ? "Make the list smaller" : "Show more of the list");
  if (name === "peek") body.scrollTop = 0;
  // Keep the planes centred in the part of the map that is still visible.
  if (map.loaded()) map.easeTo({ padding: mapPadding(), center: state.compass ? [state.loc.lon, state.loc.lat] : undefined, duration: 250 });
  if (refit) setTimeout(() => fitLocation(), 260);
}
$("sheet-toggle").onclick = (e) => {
  e.stopPropagation();
  setSheet(state.sheet === "full" ? "half" : state.sheet === "half" ? "full" : "half");
};

let drag = null;
function dragStart(y) {
  drag = { y0: y, h0: panel.getBoundingClientRect().height, t0: performance.now(), lastY: y, lastT: performance.now(), v: 0, moved: false };
}
function dragMove(y) {
  if (!drag) return;
  const dy = y - drag.y0;
  if (!drag.moved && Math.abs(dy) < 6) return;
  if (!drag.moved) { drag.moved = true; document.body.classList.add("dragging"); }
  const { peek, full } = sheetHeights();
  const h = Math.max(peek * 0.75, Math.min(full, drag.h0 - dy));
  applySheetHeight(h);
  const now = performance.now();
  drag.v = (y - drag.lastY) / Math.max(1, now - drag.lastT); // px per ms, + = down
  drag.lastY = y;
  drag.lastT = now;
}
function dragEnd() {
  if (!drag) return false;
  const d = drag;
  drag = null;
  document.body.classList.remove("dragging");
  if (!d.moved) return false;
  const hs = sheetHeights();
  const h = panel.getBoundingClientRect().height;
  const order = ["peek", "half", "full"];
  let target;
  if (Math.abs(d.v) > 0.45) {
    // A flick moves one step in its direction from where the drag started.
    const nearestStart = order.reduce((a, b) => (Math.abs(hs[b] - d.h0) < Math.abs(hs[a] - d.h0) ? b : a));
    const i = order.indexOf(nearestStart) + (d.v > 0 ? -1 : 1);
    target = order[Math.max(0, Math.min(2, i))];
  } else {
    target = order.reduce((a, b) => (Math.abs(hs[b] - h) < Math.abs(hs[a] - h) ? b : a));
  }
  setSheet(target);
  return true;
}
head.addEventListener("pointerdown", (e) => {
  if (!isPhone() || e.target.closest("button")) return;
  head.setPointerCapture(e.pointerId);
  dragStart(e.clientY);
});
head.addEventListener("pointermove", (e) => dragMove(e.clientY));
head.addEventListener("pointerup", () => {
  if (!dragEnd() && isPhone()) setSheet(state.sheet === "peek" ? "half" : state.sheet === "half" ? "peek" : "half"); // a tap
});
head.addEventListener("pointercancel", dragEnd);
// Pulling the list down when it is scrolled to the top moves the sheet instead.
body.addEventListener("touchstart", (e) => { if (isPhone()) body._y = e.touches[0].clientY; }, { passive: true });
body.addEventListener("touchmove", (e) => {
  if (!isPhone()) return;
  const y = e.touches[0].clientY;
  if (!drag && body.scrollTop <= 0 && y - body._y > 8 && state.sheet !== "peek") dragStart(body._y);
  if (drag) { e.preventDefault(); dragMove(y); }
}, { passive: false });
body.addEventListener("touchend", () => { if (drag) dragEnd(); });
window.addEventListener("resize", () => setSheet(state.sheet));

// ---------- compass: one button for north-up and "turn the map with me" ----------
// Browsers hide DeviceOrientationEvent on plain http, so on a phone over http
// we still offer the compass and explain that it needs the https address.
const canFollow = touch && (!window.isSecureContext || "DeviceOrientationEvent" in window);
const absEvent = "ondeviceorientationabsolute" in window ? "deviceorientationabsolute" : "deviceorientation";
let sx = 0, sy = 0, gotReading = false, rafPending = false, lastAccuracyHint = 0, lastAheadKey = "";

function updateCompassButton() {
  const btn = $("compass-btn");
  const bearing = map.getBearing();
  $("needle").style.transform = `rotate(${-bearing}deg)`;
  btn.classList.toggle("following", state.compass);
  $("compass-heading").textContent = state.compass ? `${dirName(state.heading)} ${Math.round(state.heading)}°` : "";
  $("compass-dot").hidden = !(canFollow && !window.isSecureContext);
  const label = state.compass ? "Stop turning the map"
    : Math.abs(bearing) > 0.5 ? "Turn the map north up"
    : canFollow ? "Turn the map with your phone" : "North is up";
  btn.setAttribute("aria-label", label);
  btn.title = label;
}
map.on("rotate", updateCompassButton);

$("compass-btn").onclick = () => {
  if (state.compass) { setCompass(false); return; }
  if (Math.abs(map.getBearing()) > 0.5) { map.easeTo({ bearing: 0, duration: 400 }); return; }
  if (!canFollow) { toast("North is up. Turning the map with the compass works on phones."); return; }
  if (!window.isSecureContext) { needSecure("the compass"); return; }
  setCompass(true);
};

function onOrientation(e) {
  let h;
  if (typeof e.webkitCompassHeading === "number" && !Number.isNaN(e.webkitCompassHeading)) {
    h = e.webkitCompassHeading; // iPhone: degrees from magnetic north, already for the top of the phone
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
  h = norm(h + screenAngle + state.decl); // magnetic → true north
  gotReading = true;
  // Smooth the jitter by averaging direction vectors.
  const r = (h * Math.PI) / 180;
  sx = sx * 0.75 + Math.cos(r) * 0.25;
  sy = sy * 0.75 + Math.sin(r) * 0.25;
  if (!rafPending) { rafPending = true; requestAnimationFrame(applyHeading); }
}

function applyHeading() {
  rafPending = false;
  if (!state.compass) return;
  const h = norm((Math.atan2(sy, sx) * 180) / Math.PI);
  if (angDiff(h, state.heading) < 0.4 && map.getBearing() !== 0) return;
  state.heading = h;
  map.jumpTo({ bearing: h, center: [state.loc.lon, state.loc.lat], padding: mapPadding() });
  drawCone();
  updateCompassButton();
  updateAhead();
}

// Planes within 30° either side of where the phone points.
function updateAhead(force) {
  const h = state.heading;
  state.ahead = new Set(state.planes.filter((a) => !a.ground && angDiff(a.bearing, h) <= 30).map((a) => a.hex));
  $("facing").textContent = `Facing ${dirName(h)}`;
  const key = [...state.ahead].sort().join();
  if (force || key !== lastAheadKey) { lastAheadKey = key; if (!force) renderList(); }
}

async function setCompass(on) {
  if (on) {
    // iPhone asks for permission; this must run straight from the tap.
    if (typeof DeviceOrientationEvent.requestPermission === "function") {
      let answer = "denied";
      try { answer = await DeviceOrientationEvent.requestPermission(); } catch { /* treated as denied */ }
      if (answer !== "granted") {
        notice("Motion access is off", "Skywatch needs motion and orientation access to follow your phone. On iPhone: close Skywatch, open it again and allow it when asked, or allow it in Settings → Apps → Safari → Advanced → Website Data.", [{ label: "OK", primary: true }]);
        return;
      }
    }
    gotReading = false;
    sx = 0; sy = 0;
    window.addEventListener(absEvent, onOrientation);
    if (absEvent !== "deviceorientation") window.addEventListener("deviceorientation", onOrientation);
    state.compass = true;
    map.touchZoomRotate.disableRotation();
    map.dragRotate.disable();
    map.dragPan.disable(); // the map stays centred on you while it turns
    $("here").hidden = true;
    $("facing").hidden = false;
    $("facing").textContent = "Finding north…";
    toast("Hold your phone flat. The map turns as you turn.", 3500);
    setTimeout(() => {
      if (state.compass && !gotReading) {
        setCompass(false);
        notice("No compass reading", "This phone or browser isn't sharing a compass direction. Try Safari on iPhone or Chrome on Android.", [{ label: "OK", primary: true }]);
      }
    }, 3000);
  } else {
    window.removeEventListener(absEvent, onOrientation);
    window.removeEventListener("deviceorientation", onOrientation);
    state.compass = false;
    map.touchZoomRotate.enableRotation();
    map.dragRotate.enable();
    map.dragPan.enable();
    map.easeTo({ bearing: 0, duration: 400 });
    $("facing").hidden = true;
    state.ahead = new Set();
    lastAheadKey = "";
  }
  drawCone();
  updateCompassButton();
  renderList();
}

// ---------- start ----------
renderSettings();
setSheet(isPhone() ? "half" : "half");
setLocation(state.loc, { fit: false });
updateCompassButton();
map.once("load", () => fitLocation(false));
fetch("api/config").then((r) => r.json()).then((c) => { state.secureUrl = c.secureUrl || ""; }).catch(() => {});
if (state.loc.src === "default") {
  // First visit: use the real location if the browser already allows it, else stay on Sofia.
  navigator.permissions?.query({ name: "geolocation" }).then((p) => { if (p.state === "granted") locate({ quiet: true }); }).catch(() => {});
}
