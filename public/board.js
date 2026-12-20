// Skywatch board: the planes around the chosen place as an airport
// arrivals/departures screen, closest first, with facts about each flight.
// Shares the place, radius and units with the map (localStorage "sky.*").

const $ = (id) => document.getElementById(id);
const POLL_MS = 5000;
const PAGE_MS = 12000;
const store = { get(k, d) { try { const v = localStorage.getItem("sky." + k); return v == null ? d : JSON.parse(v); } catch { return d; } } };
const params = new URLSearchParams(location.search);
const num = (k) => (params.get(k) != null && params.get(k) !== "" && isFinite(+params.get(k)) ? +params.get(k) : null);

const loc = store.get("loc", { lat: 42.6977, lon: 23.3219, name: "Sofia" });
if (num("lat") != null && num("lon") != null) Object.assign(loc, { lat: num("lat"), lon: num("lon"), name: params.get("name") || "" });
const radius = [25, 50, 100].includes(num("dist")) ? num("dist") : store.get("radius", 50);
const metric = (params.get("units") || store.get("units", "aviation")) === "metric";
const radiusKm = radius * 1.852;

const state = { planes: [], tab: params.get("tab") || "all", open: new Set(), rows: new Map(), kiosk: params.has("kiosk") };
if (!["all", "arr", "dep", "over"].includes(state.tab)) state.tab = "all";

// ---------- helpers ----------
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const DIRS = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];
const DIR_WORDS = { N: "north", NE: "north-east", E: "east", SE: "south-east", S: "south", SW: "south-west", W: "west", NW: "north-west" };
const dirName = (b) => DIRS[Math.round((((b % 360) + 360) % 360) / 45) % 8];
const rad = (d) => (d * Math.PI) / 180;
function haversine(lat1, lon1, lat2, lon2) {
  const a = Math.sin(rad(lat2 - lat1) / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(rad(lon2 - lon1) / 2) ** 2;
  return 12742 * Math.asin(Math.min(1, Math.sqrt(a)));
}
const int = (n) => Math.round(n).toLocaleString("en-GB");
const fmtDist = (km) => (metric ? `${km < 10 ? km.toFixed(1) : int(km)} km` : `${km / 1.852 < 10 ? (km / 1.852).toFixed(1) : int(km / 1.852)} nm`);
const fmtAlt = (ft) => (metric ? `${int(ft * 0.3048)} m` : `${int(ft)} ft`);
const fmtSpeed = (kt) => (metric ? `${int(kt * 1.852)} km/h` : `${int(kt)} kt`);
const hhmm = (t) => new Date(t).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
const mins = (m) => (m < 1 ? "under a minute" : m < 60 ? `${Math.round(m)} min` : `${Math.floor(m / 60)} h ${String(Math.round(m % 60)).padStart(2, "0")} min`);
// adsbdb cities can be "District, City": the board shows the city.
const cityOf = (ap) => titleCase(String(ap.city || ap.name || "").split(",").pop().trim());
const titleCase = (s) => String(s || "").toLowerCase().replace(/(^|[\s(\-/])\S/g, (c) => c.toUpperCase());

// ---------- what each plane is doing ----------
const EMERGENCY = { 7500: "Hijack code 7500", 7600: "Radio failure (7600)", 7700: "General emergency (7700)" };
function isEmergency(a) { return EMERGENCY[a.squawk] || (a.emergency && a.emergency !== "none" ? a.emergency : ""); }

// Arrival: its checked route ends at an airport in the area. Departure: it
// starts there. With no checked route, a low plane coming down or going up
// still counts, as long as it is near.
function kindOf(a) {
  const r = a.route;
  if (r) {
    const toNear = haversine(loc.lat, loc.lon, r.to.lat, r.to.lon) <= radiusKm + 10;
    const fromNear = haversine(loc.lat, loc.lon, r.from.lat, r.from.lon) <= radiusKm + 10;
    if (toNear && !fromNear) return "arr";
    if (fromNear && !toNear) return "dep";
    if (toNear && fromNear) return (a.vrate ?? 0) < 0 ? "arr" : "dep";
    return "over";
  }
  if (a.ground) return "over";
  if (a.alt != null && a.alt < 10000 && (a.vrate ?? 0) < -300) return "arr";
  if (a.alt != null && a.alt < 10000 && (a.vrate ?? 0) > 300) return "dep";
  return "over";
}

function statusOf(a, kind) {
  if (isEmergency(a)) return ["EMERGENCY", "emergency"];
  if (a.ground && kind === "arr") return ["LANDED", "landing"];
  if (a.ground) return (a.speed ?? 0) > 40 ? ["TAKE-OFF", "climbing"] : (a.speed ?? 0) > 4 ? ["TAXIING", "taxiing"] : ["ON GROUND", "ground"];
  const v = a.vrate ?? 0, alt = a.alt ?? 0;
  if (v < -300 && alt < 5000) return ["LANDING", "landing"];
  if (v < -300) return ["DESCENDING", "descending"];
  if (v > 300) return ["CLIMBING", "climbing"];
  return alt >= 20000 ? ["CRUISING", "cruise"] : ["LEVEL", "cruise"];
}

// The time column: arrival time, rough departure time, or when an overflight
// is closest to the centre point.
function timeOf(a, kind) {
  const r = a.route, kmh = (a.speed ?? 0) * 1.852, now = Date.now();
  if (a.ground) return { big: hhmm(now), small: kind === "arr" ? "Landed" : kind === "dep" ? "Waiting to leave" : "On the ground" };
  if (kind === "arr" && r && kmh > 50) {
    const m = (haversine(a.lat, a.lon, r.to.lat, r.to.lon) / kmh) * 60 + 4; // + a few minutes for the approach
    return { big: hhmm(now + m * 60000), small: `ETA · ${mins(m)}` };
  }
  if (kind === "dep" && r && kmh > 50) {
    const m = (haversine(a.lat, a.lon, r.from.lat, r.from.lon) / kmh) * 60 + 3;
    return { big: hhmm(now - m * 60000), small: `Left ~${mins(m)} ago` };
  }
  if (a.track != null && kmh > 50) {
    // Flat-earth closest approach to the centre point (fine within 200 km).
    const kx = 111.32 * Math.cos(rad(loc.lat));
    const px = (a.lon - loc.lon) * kx, py = (a.lat - loc.lat) * 110.57;
    const vx = Math.sin(rad(a.track)) * kmh, vy = Math.cos(rad(a.track)) * kmh;
    const t = -(px * vx + py * vy) / (vx * vx + vy * vy); // hours
    if (t > 1 / 60 && t < 1.5) return { big: hhmm(now + t * 3600000), small: `Closest in ${mins(t * 60)}` };
    if (t > -1 / 60 && t <= 1 / 60) return { big: hhmm(now), small: "Closest now" };
  }
  return { big: hhmm(now), small: kind === "arr" ? "Arriving" : kind === "dep" ? "Departed" : "Moving away" };
}

// ---------- facts ----------
const TYPES = {
  A319: "Airbus A319: a shortened A320 with about 120–150 seats.",
  A320: "Airbus A320: first flew in 1987, the first airliner with digital fly-by-wire controls.",
  A321: "Airbus A321: the longest of the A320 family, usually 180–220 seats.",
  A20N: "A320neo: \"neo\" means New Engine Option; it burns roughly 15–20% less fuel than the original.",
  A21N: "A321neo: new engines burn roughly 15–20% less fuel than the older A321.",
  A332: "Airbus A330-200: a long-range widebody with two engines and about 250 seats.",
  A333: "Airbus A330-300: a widebody with two aisles and around 280–300 seats.",
  A339: "Airbus A330-900neo: the re-engined A330, with Rolls-Royce Trent 7000 engines.",
  A359: "Airbus A350-900: its fuselage and wings are mostly carbon-fibre composite.",
  A35K: "Airbus A350-1000: the largest twin-engine Airbus, about 350–410 seats.",
  A388: "Airbus A380: the largest passenger airliner ever built, with two full decks.",
  BCS1: "Airbus A220-100: designed in Canada as the Bombardier CSeries.",
  BCS3: "Airbus A220-300: designed in Canada as the Bombardier CSeries, about 130–160 seats.",
  B737: "Boeing 737-700: a smaller 737 Next Generation, about 130–140 seats.",
  B738: "Boeing 737-800: the most common 737 Next Generation, about 160–189 seats.",
  B739: "Boeing 737-900: the longest 737 Next Generation.",
  B38M: "Boeing 737 MAX 8: up to about 210 seats, with CFM LEAP-1B engines.",
  B39M: "Boeing 737 MAX 9: a stretched 737 MAX with up to about 220 seats.",
  B744: "Boeing 747-400: the original \"Jumbo Jet\" family first flew in 1969.",
  B748: "Boeing 747-8: the longest 747, about 76 m from nose to tail.",
  B752: "Boeing 757-200: a narrowbody known for its steep, powerful climbs.",
  B763: "Boeing 767-300: a twin-aisle jet, widely used for cargo today.",
  B772: "Boeing 777-200: one of the first airliners designed fully on computers.",
  B77W: "Boeing 777-300ER: a long-range twin with some of the most powerful jet engines in service.",
  B788: "Boeing 787-8 Dreamliner: about half of its structure is carbon-fibre composite.",
  B789: "Boeing 787-9 Dreamliner: about half of its structure is carbon-fibre composite.",
  B78X: "Boeing 787-10: the longest Dreamliner, about 68 m.",
  E190: "Embraer E190: a Brazilian regional jet with about 100 seats.",
  E195: "Embraer E195: the largest first-generation E-Jet, about 120 seats.",
  E295: "Embraer E195-E2: the newest E-Jet, with geared turbofan engines.",
  CRJ9: "Bombardier CRJ900: a Canadian regional jet with about 76–90 seats.",
  AT72: "ATR 72: a French-Italian turboprop for short hops.",
  AT75: "ATR 72-500: a French-Italian turboprop for short hops.",
  AT76: "ATR 72-600: a French-Italian turboprop for short hops, about 70 seats.",
  DH8D: "Dash 8-400: one of the fastest turboprop airliners, cruising at up to about 660 km/h.",
  C172: "Cessna 172: the most produced aircraft in history.",
};
const CATEGORY = { A1: "A light aircraft (under 7 tonnes).", A5: "A heavy aircraft: over 136 tonnes at take-off.", A7: "A helicopter." };
const REG = {
  TC: "Turkey", LZ: "Bulgaria", SX: "Greece", YR: "Romania", D: "Germany", G: "the United Kingdom", EI: "Ireland", "9H": "Malta",
  F: "France", EC: "Spain", I: "Italy", OE: "Austria", HB: "Switzerland", PH: "the Netherlands", OO: "Belgium", SP: "Poland",
  OK: "Czechia", OM: "Slovakia", HA: "Hungary", "9A": "Croatia", S5: "Slovenia", YU: "Serbia", Z3: "North Macedonia", ZA: "Albania",
  E7: "Bosnia and Herzegovina", "4O": "Montenegro", LX: "Luxembourg", CS: "Portugal", SE: "Sweden", LN: "Norway", OY: "Denmark",
  OH: "Finland", ES: "Estonia", YL: "Latvia", LY: "Lithuania", UR: "Ukraine", ER: "Moldova", "4X": "Israel", A6: "the UAE",
  A7: "Qatar", "9K": "Kuwait", HZ: "Saudi Arabia", A9C: "Bahrain", A4O: "Oman", SU: "Egypt", N: "the United States", C: "Canada",
  VH: "Australia", B: "China", JA: "Japan", HL: "South Korea", VT: "India", "4L": "Georgia", "4K": "Azerbaijan", EK: "Armenia",
  UP: "Kazakhstan", "5B": "Cyprus", TF: "Iceland", RA: "Russia", EW: "Belarus", VP: "a British Overseas Territory", VQ: "a British Overseas Territory",
  M: "the Isle of Man", "2": "Guernsey", "T7": "San Marino", AP: "Pakistan", EP: "Iran", YK: "Syria", JY: "Jordan", OD: "Lebanon",
  CN: "Morocco", TS: "Tunisia", "7T": "Algeria", "5A": "Libya", ET: "Ethiopia", "5Y": "Kenya", ZS: "South Africa", PR: "Brazil", PP: "Brazil", PT: "Brazil", XA: "Mexico",
};
function regCountry(reg) {
  if (!reg) return "";
  const head = reg.includes("-") ? reg.split("-")[0] : reg.startsWith("N") ? "N" : "";
  return REG[head] || "";
}

function facts(a) {
  const out = [];
  const add = (tag, text) => out.push({ tag, text });
  const kmh = (a.speed ?? 0) * 1.852;
  const altM = (a.alt ?? 0) * 0.3048;
  const emer = isEmergency(a);
  if (emer) add("Alert", `Squawking ${esc(a.squawk || "")}: ${esc(emer)}.`);
  if (a.military) add("Military", "A military aircraft.");

  const r = a.route;
  if (r && kmh > 50) {
    const total = haversine(r.from.lat, r.from.lon, r.to.lat, r.to.lon);
    const done = haversine(r.from.lat, r.from.lon, a.lat, a.lon), left = haversine(a.lat, a.lon, r.to.lat, r.to.lon);
    const pct = Math.max(0, Math.min(100, Math.round((done / (done + left)) * 100)));
    add("Journey", `${esc(cityOf(r.from))} to ${esc(cityOf(r.to))} is ${fmtDist(total)}. ${pct}% flown${(a.speed ?? 0) >= 200 ? `, about ${mins((left / kmh) * 60)} to go` : ""}.`);
  }

  // Sound: what you hear left the plane a while ago, from where it was then.
  if (!a.ground && a.alt != null) {
    const slantKm = Math.sqrt(a.distKm ** 2 + (altM / 1000) ** 2);
    if (slantKm < 40) {
      const s = (slantKm * 1000) / 340;
      add("Sound", `The engine noise you hear left it ${Math.round(s)} s ago. It has flown ${fmtDist((kmh * s) / 3600)} since.`);
    }
  }
  if (a.ground) { /* speed facts only in the air */ } else if (a.mach) add("Speed", `Mach ${a.mach.toFixed(2)}: ${Math.round(a.mach * 100)}% of the speed of sound at its height.`);
  else if (kmh > 100) add("Speed", `${fmtSpeed(a.speed)} over the ground: ${int(kmh / 3.6)} metres every second.`);

  if (a.oat != null && a.oat < 0) add("Outside", `${a.oat} °C outside the cabin windows.`);
  if (a.windKt != null && a.windDir != null && a.track != null && a.windKt >= 15) {
    const head = a.windKt * Math.cos(rad(a.windDir - a.track));
    if (Math.abs(head) >= 15) add("Wind", head < 0 ? `A ${fmtSpeed(-head)} tailwind is pushing it along.` : `Flying into a ${fmtSpeed(head)} headwind.`);
  }
  if (altM > 8849) add("Height", `${fmtAlt(a.alt)} up: higher than the top of Mount Everest (8,849 m).`);
  else if (altM > 1000) add("Height", `${fmtAlt(a.alt)} up: ${Math.round(altM / 330)} times the height of the Eiffel Tower.`);

  if (TYPES[a.type]) add("Aircraft", esc(TYPES[a.type]));
  else if (CATEGORY[a.category]) add("Aircraft", CATEGORY[a.category]);
  const year = parseInt(a.year, 10);
  const age = new Date().getFullYear() - year;
  if (year > 1950 && age >= 0) add("Age", age === 0 ? `Built this year (${year}).` : `Built in ${year}: ${age} year${age === 1 ? "" : "s"} old.`);
  const country = regCountry(a.reg);
  if (country) add("Registry", `Registered in ${esc(country)} as ${esc(a.reg)}.`);
  if (!a.ground) add("Look", `Look ${DIR_WORDS[dirName(a.bearing)]}, ${Math.max(0, Math.round(a.elev))}° above the horizon.`);
  return out;
}

// ---------- drawing ----------
function flapHTML(text, prev) {
  const end = text.trimEnd().length; // trailing spaces only pad the column
  return [...text].map((c, i) => (c === " " ? `<i class="sp${i >= end ? " pad" : ""}"> </i>` : `<i${prev && prev[i] !== c ? ' class="go"' : ""}>${esc(c)}</i>`)).join("");
}
// Airline badge: three letters on the main colour of the airline's logo. The
// logos are dark wordmarks that would vanish on the dark board.
const tints = new Map(); // IATA -> css colour, "" while loading or unknown
const savedTints = store.get("tints", {});
function badgeHTML(a) {
  const code = esc((a.airline?.icao || (a.callsign || "").replace(/[^A-Z]/g, "") || a.type || "?").slice(0, 3));
  const iata = a.airline?.iata;
  const tint = iata ? tintOf(iata) : "";
  const style = tint ? ` style="--tint:${tint.bg};--ink:${tint.ink}"` : "";
  return `<span class="badge${tint ? " tinted" : ""}"${style} data-iata="${esc(iata || "")}" title="${esc(a.airline?.name || "")}">${code}</span>`;
}
// Where the logo service has the wrong logo for a code.
const FIXED_TINTS = { PC: { bg: "#fdc300", ink: "#15171c" } }; // Pegasus (avs.io shows another airline)
function tintOf(iata) {
  if (FIXED_TINTS[iata]) return FIXED_TINTS[iata];
  if (savedTints[iata] !== undefined) return savedTints[iata];
  if (tints.has(iata)) return tints.get(iata);
  tints.set(iata, "");
  const img = new Image();
  img.onload = () => {
    const t = dominantColour(img);
    tints.set(iata, t);
    savedTints[iata] = t;
    try { localStorage.setItem("sky.tints", JSON.stringify(savedTints)); } catch { /* private mode */ }
    if (!t) return;
    for (const b of document.querySelectorAll(`.badge[data-iata="${CSS.escape(iata)}"]`)) {
      b.classList.add("tinted"); b.style.setProperty("--tint", t.bg); b.style.setProperty("--ink", t.ink);
    }
  };
  img.src = `api/logo/${encodeURIComponent(iata)}`; // same origin, so the canvas can read it
  return "";
}
// The most common strong colour in the logo (greys and white ignored; a dark
// logo gives a dark colour), with readable letters on top.
function dominantColour(img) {
  try {
    const c = document.createElement("canvas");
    c.width = img.naturalWidth; c.height = img.naturalHeight;
    const g = c.getContext("2d", { willReadFrequently: true });
    g.drawImage(img, 0, 0);
    const d = g.getImageData(0, 0, c.width, c.height).data;
    const bins = new Map(), dark = [0, 0, 0, 0];
    for (let i = 0; i < d.length; i += 4) {
      const [r, gr, b, al] = [d[i], d[i + 1], d[i + 2], d[i + 3]];
      if (al < 160) continue;
      const max = Math.max(r, gr, b), min = Math.min(r, gr, b);
      if (min > 225) continue; // white
      if (max - min < 40) { if (max < 110) { dark[0] += r; dark[1] += gr; dark[2] += b; dark[3]++; } continue; } // grey
      const k = (r >> 5) << 6 | (gr >> 5) << 3 | (b >> 5);
      const e = bins.get(k) || [0, 0, 0, 0];
      e[0] += r; e[1] += gr; e[2] += b; e[3]++;
      bins.set(k, e);
    }
    let best = null;
    for (const e of bins.values()) if (!best || e[3] > best[3]) best = e;
    if (!best || best[3] < 25) best = dark[3] >= 25 ? dark : null;
    if (!best) return "";
    const [r, gr, b] = best.slice(0, 3).map((v) => Math.round(v / best[3]));
    const lum = 0.2126 * r + 0.7152 * gr + 0.0722 * b;
    return { bg: `rgb(${r},${gr},${b})`, ink: lum > 150 ? "#15171c" : "#ffffff" };
  } catch { return ""; }
}
function place(ap, fallback) {
  if (!ap) return `<span class="city dim">${esc(fallback)}</span>`;
  return `<span class="city">${esc(cityOf(ap))}</span><span class="code">${esc(ap.iata || ap.icao || "")}</span>`;
}

function rowFor(a) {
  let row = state.rows.get(a.hex);
  if (!row) {
    row = document.createElement("article");
    row.className = "row";
    row.dataset.hex = a.hex;
    row.tabIndex = 0;
    row.innerHTML = `<div class="row-main">
        <div class="cell c-time"></div><div class="cell c-flight"></div><div class="cell c-from"></div><div class="cell c-to"></div>
        <div class="cell c-type"></div><div class="cell c-alt num"></div><div class="cell c-dist num"></div><div class="cell c-status"><span class="flap"></span></div>
      </div><dl class="stats"></dl>`;
    state.rows.set(a.hex, row);
  }
  return row;
}

function render() {
  const board = $("board");
  const counts = { all: 0, arr: 0, dep: 0, over: 0 };
  const seen = new Set();
  const planes = [...state.planes].sort((x, y) => x.distKm - y.distKm);
  let shown = 0;
  for (const a of planes) {
    const kind = kindOf(a);
    counts.all++; counts[kind]++;
    seen.add(a.hex);
    const row = rowFor(a);
    const r = a.route;
    const t = timeOf(a, kind);
    const [st, stCls] = statusOf(a, kind);
    const label = { arr: "Arrival", dep: "Departure", over: "Overflight" }[kind];
    row.querySelector(".c-time").innerHTML = `<span class="num">${esc(t.big)}</span><span class="small">${esc(t.small)}</span>`;
    row.querySelector(".c-flight").innerHTML = `<div class="flightc">${badgeHTML(a)}<div class="cell"><span class="flap">${flapHTML(a.callsign || a.reg || a.hex.toUpperCase())}</span><span class="small">${esc(a.airline?.name || a.owner || a.desc || label)}</span></div></div>`;
    row.querySelector(".c-from").innerHTML = place(r?.from, "Unknown") + (r ? `<span class="to-inline dim"> → ${esc(r.to.iata || r.to.icao || "")}</span>` : "");
    row.querySelector(".c-to").innerHTML = place(r?.to, r ? "" : "Not known");
    row.querySelector(".c-type").innerHTML = `<span class="type">${esc(a.type || "—")}</span><span class="small">${esc(a.reg || "")}</span>`;
    row.querySelector(".c-alt").innerHTML = a.ground ? "Ground" : a.alt != null ? `${esc(fmtAlt(a.alt))}<span class="small">${a.vrate > 300 ? "▲ climbing" : a.vrate < -300 ? "▼ descending" : "level"}</span>` : "—";
    row.querySelector(".c-dist").innerHTML = `${esc(fmtDist(a.distKm))}<span class="small">${dirName(a.bearing)}</span>`;
    const status = row.querySelector(".c-status");
    const text = st.padEnd(10, " ");
    if (status.dataset.text !== text) {
      status.className = `cell c-status st-${stCls}`;
      status.firstElementChild.innerHTML = flapHTML(text, status.dataset.text);
      status.dataset.text = text;
    }
    row.dataset.kind = kind;
    row.facts = facts(a);
    row.querySelector(".stats").innerHTML = statsHTML(a);
    row.hidden = !(state.tab === "all" || state.tab === kind);
    if (!row.hidden) shown++;
    drawFacts(row);
    board.appendChild(row); // appendChild moves rows into the new order
  }
  for (const [hex, row] of state.rows) if (!seen.has(hex)) { row.remove(); state.rows.delete(hex); state.open.delete(hex); }
  for (const k of Object.keys(counts)) $(`n-${k}`).textContent = counts[k];

  let empty = board.querySelector(".empty");
  if (!shown) {
    if (!empty) { empty = document.createElement("div"); empty.className = "empty"; board.appendChild(empty); }
    const where = `within ${metric ? `${int(radiusKm)} km` : `${radius} nm`}`;
    empty.textContent = !planes.length ? "No planes in the sky right now."
      : state.tab === "arr" ? `No planes are arriving at airports ${where} right now.`
      : state.tab === "dep" ? `No planes have just left airports ${where}.`
      : "Every plane here is arriving or departing.";
  } else if (empty) empty.remove();
}

// Under each flight: four fixed figures. A tap opens every fact about it.
function statsHTML(a) {
  const item = (k, v) => `<div><dt>${k}</dt><dd${v ? "" : ' class="dim"'}>${v || "—"}</dd></div>`;
  let speed = "";
  if (a.speed != null && !(a.ground && a.speed < 3)) speed = fmtSpeed(a.speed) + (a.mach && !a.ground ? ` · M${a.mach.toFixed(2)}` : "");
  let wind = "";
  if (a.windKt != null && a.windDir != null && !a.ground) {
    const head = a.track != null ? a.windKt * Math.cos(rad(a.windDir - a.track)) : 0;
    const what = a.windKt < 5 ? "calm" : head <= -a.windKt * 0.5 ? "tailwind" : head >= a.windKt * 0.5 ? "headwind" : `from ${dirName(a.windDir)}`;
    wind = a.windKt < 5 ? "Calm" : `${fmtSpeed(a.windKt)} ${what}`;
  }
  const typeName = (TYPES[a.type] || "").split(":")[0] || titleCase(a.desc) || a.type || "";
  return item("Outside", a.oat != null && !a.ground ? `${a.oat} °C` : "") + item("Speed", esc(speed)) + item("Wind", esc(wind)) + item("Aircraft", esc(typeName));
}

function drawFacts(row) {
  const open = state.open.has(row.dataset.hex);
  row.classList.toggle("open", open);
  let all = row.querySelector(".facts-all");
  if (!open) { if (all) all.remove(); return; }
  if (!all) { all = document.createElement("ul"); all.className = "facts-all"; row.appendChild(all); }
  all.innerHTML = (row.facts || []).map((f) => `<li>${f.text}</li>`).join("") + `<li><a href="./#${encodeURIComponent(row.dataset.hex)}">Show on the map</a></li>`;
}

// ---------- data ----------
let failures = 0;
async function poll() {
  try {
    const res = await fetch(`api/aircraft?lat=${loc.lat.toFixed(4)}&lon=${loc.lon.toFixed(4)}&dist=${radius}`);
    if (!res.ok) throw new Error(res.status);
    const data = await res.json();
    state.planes = data.aircraft || [];
    failures = 0;
    $("updated").textContent = `Updated ${hhmm(data.now || Date.now())}${data.stale ? " (feed delayed)" : ""}`;
    render();
  } catch {
    failures++;
    $("updated").textContent = failures > 2 ? "No connection to the flight feed. Retrying…" : "Retrying…";
  }
}

// ---------- page furniture ----------
$("place").textContent = `Skies over ${loc.name || "you"}`;
$("sub").textContent = `Flights within ${metric ? `${int(radiusKm)} km` : `${radius} nm`}, closest first`;
document.title = `Skywatch board · ${loc.name || "around you"}`;

function setTab(tab) {
  state.tab = tab;
  document.querySelectorAll(".tabs button").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.tab === tab)));
  const u = new URL(location.href);
  if (tab === "all") u.searchParams.delete("tab"); else u.searchParams.set("tab", tab);
  history.replaceState(null, "", u);
  $("board").scrollTop = 0;
  render();
}
document.querySelector(".tabs").onclick = (e) => { const b = e.target.closest("button[data-tab]"); if (b) setTab(b.dataset.tab); };
setTab(state.tab);

function toggleRow(row) {
  const hex = row.dataset.hex;
  if (state.open.has(hex)) state.open.delete(hex); else state.open.add(hex);
  drawFacts(row);
}
$("board").addEventListener("click", (e) => {
  if (e.target.closest("a")) return;
  const row = e.target.closest(".row");
  if (row) toggleRow(row);
});
$("board").addEventListener("keydown", (e) => {
  if ((e.key === "Enter" || e.key === " ") && e.target.classList.contains("row")) { e.preventDefault(); toggleRow(e.target); }
});

function tickClock() { $("clock").textContent = hhmm(Date.now()); }
tickClock();
setInterval(tickClock, 1000);


// Full screen (a TV, a tablet on the wall): bigger text, and the pages turn by
// themselves when the list is longer than the screen. ?kiosk also does this.
function setKiosk(on) {
  state.kiosk = on;
  document.body.classList.toggle("kiosk", on);
  $("page").textContent = "";
  $("board").scrollTop = 0;
}
$("fs").onclick = async () => {
  try { await document.documentElement.requestFullscreen?.(); } catch { /* not allowed: kiosk styling still applies */ }
  setKiosk(true);
};
document.addEventListener("fullscreenchange", () => { if (!document.fullscreenElement && !params.has("kiosk")) setKiosk(false); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && state.kiosk && !params.has("kiosk")) setKiosk(false); });
setKiosk(state.kiosk);
setInterval(() => {
  if (!state.kiosk) return;
  const board = $("board");
  const rows = [...board.querySelectorAll(".row:not([hidden])")];
  if (board.scrollHeight <= board.clientHeight + 4 || !rows.length) { $("page").textContent = ""; return; }
  const bottom = board.scrollTop + board.clientHeight;
  const next = rows.find((r) => r.offsetTop + r.offsetHeight > bottom + 2);
  board.scrollTop = next ? next.offsetTop : 0;
  state.page = next ? (state.page || 1) + 1 : 1;
  const pages = Math.max(state.page, Math.ceil(board.scrollHeight / board.clientHeight));
  $("page").textContent = `Page ${state.page} of ${pages}`;
}, PAGE_MS);

document.addEventListener("visibilitychange", () => { if (!document.hidden) poll(); });
poll();
setInterval(() => { if (!document.hidden) poll(); }, POLL_MS);
