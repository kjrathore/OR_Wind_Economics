// Simple view: pick a size, drop a wind farm (random or drawn), read plain-language impacts.
// Same static data and in-browser HexStore as the detailed view (app.js / research.html).
import { HexStore } from "./hexstore.js";
import { Tour } from "./tour.js";

const SIZES_SQMI = [1, 2, 5, 10, 15, 25, 40, 60, 80, 100, 125, 150];
const DEFAULT_SIZE = 5; // index into SIZES_SQMI → 25 sq mi
const KM2_PER_SQMI = 2.58999;
const MW_PER_KM2 = 3;   // typical floating-wind spacing; the detailed view has a slider
const BUILD_YEARS = 3;
const SUPPLY = "B";     // NREL scenario with the smaller in-state supply chain: realistic for early projects
const INITIAL_VIEW = { center: [-124.6, 43.0], zoom: 6.6 };
const TOUR_KEY = "orwind.simple.tourSeen";
const DARK = matchMedia("(prefers-color-scheme: dark)").matches;
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const fmt = {
  int: (v) => Math.round(v).toLocaleString(),
  pct: (v) => (v > 0 && v < 0.01 ? "<1" : Math.round(v * 100)) + "%",
  usd: (v) => (v >= 1e6 ? `$${(v / 1e6).toFixed(v >= 1e7 ? 0 : 1)} million` : `$${fmt.int(v / 1e3)} thousand`),
  // round to 2 significant figures so estimates don't look more precise than they are
  approx: (v) => { if (v < 10) return fmt.int(v); const p = 10 ** (Math.floor(Math.log10(v)) - 1); return fmt.int(Math.round(v / p) * p); },
};
// econ.json fishery keys in everyday words
const FISHERY_WORDS = {
  dungeness_crab: "Dungeness crab", pink_shrimp: "pink shrimp", hake_whiting: "hake (whiting)", albacore: "albacore tuna",
  salmon: "salmon", halibut: "halibut", groundfish: "groundfish (rockfish, sole, sablefish)", other: "other species",
};

// The farm is a polygon ring [[lon, lat], ...] (not closed): a drawn/random rectangle or a 2024 proposal outline.
const state = { ring: null, sizeIdx: DEFAULT_SIZE };
let store, econ, ctx, map, openHexes, coastFishShare;

// ------------------------------------------------------------------ boot

async function boot() {
  [store, econ, ctx] = await Promise.all([
    HexStore.load("data"),
    fetch("data/econ.json").then((r) => r.json()),
    fetch("data/context.geojson").then((r) => r.json()),
  ]);
  // centres for random farms: mapped cells outside military / shipping zones
  openHexes = [];
  for (let i = 0; i < store.n; i++) if (store.col.constraint[i] !== 0) openHexes.push(i);
  coastFishShare = store.fishingCoreTotal / store.n;

  const hash = new URLSearchParams(location.hash.slice(1));
  const ring = hash.get("farm")?.split(";").map((p) => p.split(",").map(Number));
  const b = hash.get("box")?.split(",").map(Number); // detailed-view links
  if (ring?.length >= 3 && ring.every((c) => c.length === 2 && c.every(Number.isFinite))) state.ring = ring;
  else if (b?.length === 4 && b.every(Number.isFinite)) state.ring = rectRing(b);

  initControls();
  initMap();
  window.__orwind = { store, econ, map, state };
}

// ------------------------------------------------------------------ controls

function initControls() {
  const rng = $("rng-size");
  rng.value = state.sizeIdx;
  rng.oninput = () => {
    state.sizeIdx = +rng.value;
    if (state.ring) setFarm(scaleRing(state.ring, Math.sqrt(sizeKm2() / ringKm2(state.ring))));
    renderSize();
  };
  renderSize();

  $("btn-random").onclick = randomFarm;
  $("btn-draw").onclick = () => setDrawMode(!draw.active);
  document.querySelectorAll("[data-preset]").forEach((btn) => (btn.onclick = () => {
    const wea = ctx.features.find((f) => f.properties.layer === "wea" && f.properties.name.startsWith(btn.dataset.preset === "coos" ? "Coos" : "Brookings"));
    const ring = wea.geometry.coordinates[0].slice(0, -1);
    setNote(null);
    setFarm(ring);
    fitFarm(ring);
    syncSlider();
  }));

  const ramp = store.meta.simple_layers.fishing;
  $("fish-ramp").innerHTML =
    `<div class="ramp-bar" role="img" aria-label="Darker orange means more fishing">${ramp.colors.map((c) => `<span style="background:${c}"></span>`).join("")}</div>` +
    `<div class="ramp-ends"><span>${esc(ramp.labels[0])}</span><span>${esc(ramp.labels.at(-1))}</span></div>`;
  $("key-off").style.setProperty("--c", store.meta.simple_layers.offlimits.color);
  $("chk-fishing").onchange = (e) => map.setLayoutProperty("fishing", "visibility", e.target.checked ? "visible" : "none");

  $("btn-tour").onclick = startTour;
}

const sizeKm2 = () => SIZES_SQMI[state.sizeIdx] * KM2_PER_SQMI;

function renderSize() {
  const km2 = state.ring ? ringKm2(state.ring) : sizeKm2();
  const sqmi = km2 / KM2_PER_SQMI;
  const side = +Math.sqrt(sqmi).toFixed(1);
  $("size-out").innerHTML =
    `<b>${fmt.int(sqmi)} square miles</b> <span class="muted">· ${fmt.approx(sqmi * 640)} acres · about the size of a ${side} × ${side} mile square</span>`;
}

// Move the slider to the stop closest to the current farm's area.
function syncSlider() {
  const sqmi = ringKm2(state.ring) / KM2_PER_SQMI;
  let k = 0;
  SIZES_SQMI.forEach((v, i) => { if (Math.abs(Math.log(v / sqmi)) < Math.abs(Math.log(SIZES_SQMI[k] / sqmi))) k = i; });
  state.sizeIdx = k;
  $("rng-size").value = k;
}

function setNote(text) {
  $("place-note").hidden = !text;
  $("place-note").textContent = text || "";
}

// ------------------------------------------------------------------ geometry

// Area of a ring in km² (shoelace on a local equirectangular projection).
function ringKm2(ring) {
  const kx = 111.32 * Math.cos((centerOf(ring)[1] * Math.PI) / 180), ky = 110.57;
  let a = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) a += ring[j][0] * ring[i][1] - ring[i][0] * ring[j][1];
  return Math.abs(a / 2) * kx * ky;
}

const rectRing = ([w, s, e, n]) => [[w, s], [e, s], [e, n], [w, n]];
const centerOf = (ring) => { const [w, s, e, n] = bboxOf(ring); return [(w + e) / 2, (s + n) / 2]; };
const translateRing = (ring, dx, dy) => ring.map(([x, y]) => [x + dx, y + dy]);
// Scaling degrees by the same factor on both axes keeps the shape at these small extents.
function scaleRing(ring, k) {
  const [cx, cy] = centerOf(ring);
  return ring.map(([x, y]) => [cx + (x - cx) * k, cy + (y - cy) * k]);
}

function inRing(ring, x, y) {
  let inside = false;
  for (let a = 0, b = ring.length - 1; a < ring.length; b = a++) {
    const [xa, ya] = ring[a], [xb, yb] = ring[b];
    if ((ya > y) !== (yb > y) && x < ((xb - xa) * (y - ya)) / (yb - ya) + xa) inside = !inside;
  }
  return inside;
}

// Box of the given area around a centre; aspect = width / height.
function boxAround(lon, lat, km2, aspect) {
  const hKm = Math.sqrt(km2 / aspect), wKm = km2 / hKm;
  const dLat = hKm / 110.57 / 2, dLon = wKm / (111.32 * Math.cos((lat * Math.PI) / 180)) / 2;
  return [lon - dLon, lat - dLat, lon + dLon, lat + dLat];
}

function bboxOf(ring) {
  const xs = ring.map((c) => c[0]), ys = ring.map((c) => c[1]);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

// ------------------------------------------------------------------ random farm

// Try random centres on open water until the whole farm is on mapped water and (almost) clear of
// military and shipping zones. Keeps the best attempt if none fits.
function randomFarm() {
  setDrawMode(false);
  const km2 = sizeKm2();
  let best = null, bestScore = -Infinity;
  for (let t = 0; t < 400; t++) {
    const i = openHexes[Math.floor(Math.random() * openHexes.length)];
    const box = boxAround(store.col.lon[i], store.col.lat[i], km2, 0.6 + Math.random());
    const r = store.summarize(box);
    const coverage = r.km2 / km2;
    const score = Math.min(coverage, 1) - r.share.constrained * (r.hexes ? 1 : 0);
    if (coverage >= 0.9 && r.share.constrained <= 0.1) { best = box; bestScore = 1; break; }
    if (score > bestScore) { best = box; bestScore = score; }
  }
  setNote(bestScore < 0.7
    ? "A farm this size doesn't fit in the mapped area without crossing military or shipping zones. Showing the closest fit; try a smaller size."
    : null);
  const ring = rectRing(best);
  setFarm(ring);
  fitFarm(ring);
}

// ------------------------------------------------------------------ map

function initMap() {
  const esri = (svc) => `https://server.arcgisonline.com/ArcGIS/rest/services/${svc}/MapServer/tile/{z}/{y}/{x}`;
  const [base, ref] = DARK
    ? ["Canvas/World_Dark_Gray_Base", "Canvas/World_Dark_Gray_Reference"]
    : ["Ocean/World_Ocean_Base", "Ocean/World_Ocean_Reference"];
  map = new maplibregl.Map({
    container: "map",
    style: {
      version: 8,
      sources: {
        base: { type: "raster", tiles: [esri(base)], tileSize: 256, maxzoom: 13, attribution: "Basemap: Esri, GEBCO, NOAA, National Geographic, Garmin, HERE and contributors" },
        ref: { type: "raster", tiles: [esri(ref)], tileSize: 256, maxzoom: 13 },
      },
      layers: [{ id: "base", type: "raster", source: "base" }, { id: "ref", type: "raster", source: "ref" }],
    },
    ...INITIAL_VIEW,
    attributionControl: { compact: true },
    dragRotate: false,
    pitchWithRotate: false,
  });
  map.on("error", (e) => { if (!e.tile) console.error("map:", e.error?.message || e); });
  map.touchZoomRotate.disableRotation();
  map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "bottom-right");

  map.on("load", () => {
    // start the credit collapsed on phones, where the expanded one covers the map
    if (innerWidth <= 860) document.querySelector(".maplibregl-ctrl-attrib")?.classList.remove("maplibregl-compact-show");
    const [[s, w], [n, e]] = store.meta.overlay_bounds;
    const coords = [[w, n], [e, n], [e, s], [w, s]];
    for (const id of ["fishing", "offlimits"]) {
      map.addSource(id, { type: "image", url: "data/" + store.meta.simple_layers[id].file, coordinates: coords });
      map.addLayer({ id, type: "raster", source: id, paint: {
        "raster-opacity": id === "fishing" ? 0.8 : 0.9, "raster-fade-duration": 0,
        // hatching is drawn dark; lift it to light grey on the dark basemap
        ...(id === "offlimits" && DARK && { "raster-brightness-min": 0.75 }),
      } }, "ref");
    }

    const ink = DARK ? "#f0efec" : "#0b0b0b";
    map.addSource("ctx", { type: "geojson", data: ctx });
    map.addLayer({ id: "wea", type: "line", source: "ctx", filter: ["==", ["get", "layer"], "wea"],
      paint: { "line-color": ink, "line-width": 2, "line-dasharray": [3, 2] } });
    for (const f of ctx.features) {
      const el = document.createElement("div");
      if (f.properties.layer === "wea") {
        const [bw, , be, bn] = bboxOf(f.geometry.coordinates[0]);
        el.className = "wealabel";
        el.textContent = `${f.properties.name} proposal (2024)`;
        new maplibregl.Marker({ element: el, anchor: "bottom" }).setLngLat([(bw + be) / 2, bn]).addTo(map);
      } else if (f.properties.layer === "port") {
        el.className = "portmarker";
        el.textContent = f.properties.name;
        new maplibregl.Marker({ element: el, anchor: "left", offset: [-4, 0] }).setLngLat(f.geometry.coordinates).addTo(map);
      }
    }

    const farm = DARK ? "#5fa8ff" : "#1c5cab";
    map.addSource("box", { type: "geojson", data: emptyFC() });
    map.addLayer({ id: "box-fill", type: "fill", source: "box", paint: { "fill-color": farm, "fill-opacity": 0.12 } });
    map.addLayer({ id: "box-line", type: "line", source: "box", paint: { "line-color": farm, "line-width": 3 } });

    initDrawing();
    if (state.ring) { setFarm(state.ring); fitFarm(state.ring, 0); syncSlider(); renderSize(); }
    if (!seenTour()) startTour();
  });
}

const emptyFC = () => ({ type: "FeatureCollection", features: [] });

// Zoom to the farm but keep the nearest coast in view, so people can tell where it is.
function fitFarm(ring, duration = 700) {
  const [w, s, e, n] = bboxOf(ring);
  const wide = innerWidth > 860;
  const pad = wide ? { top: 80, bottom: 80, left: 300, right: 80 } : { top: 40, bottom: 40, left: 40, right: 40 };
  map.fitBounds([[w, s], [Math.max(e, -124.2), n]], { padding: pad, duration, maxZoom: 8.5 });
}

function setFarm(ring) {
  state.ring = ring;
  const fc = emptyFC();
  if (ring) fc.features.push({ type: "Feature", geometry: { type: "Polygon", coordinates: [[...ring, ring[0]]] } });
  map.getSource("box")?.setData(fc);
  history.replaceState(null, "", ring ? "#farm=" + ring.map((c) => c.map((v) => v.toFixed(4)).join(",")).join(";") : location.pathname);
  // the detailed view takes a rectangle: hand it the farm's bounding box
  $("link-detail").href = $("link-detail2").href = "research.html" + (ring ? "#box=" + bboxOf(ring).map((v) => v.toFixed(4)).join(",") : "");
  renderSize();
  scheduleRender();
}

// ------------------------------------------------------------------ draw / move

const draw = { active: false, mode: null, start: null, grab: null };

function setDrawMode(on) {
  draw.active = on;
  $("btn-draw").setAttribute("aria-pressed", String(on));
  $("btn-draw").textContent = on ? "Cancel" : "Draw my own";
  $("hint").hidden = !on;
  if (map) map.getCanvas().style.cursor = on ? "crosshair" : "";
}

const inFarm = (ll) => state.ring && inRing(state.ring, ll.lng, ll.lat);

function initDrawing() {
  const begin = (e) => {
    if (e.originalEvent.touches?.length > 1) return;
    if (draw.active) { draw.mode = "draw"; draw.start = e.lngLat; }
    else if (inFarm(e.lngLat)) { draw.mode = "move"; draw.grab = { ll: e.lngLat, ring: state.ring }; }
    else return;
    e.preventDefault();
    map.dragPan.disable();
  };
  const move = (e) => {
    if (!draw.mode) {
      if (!draw.active) map.getCanvas().style.cursor = inFarm(e.lngLat) ? "move" : "";
      return;
    }
    if (draw.mode === "draw") {
      const a = draw.start, b = e.lngLat;
      setFarm(rectRing([Math.min(a.lng, b.lng), Math.min(a.lat, b.lat), Math.max(a.lng, b.lng), Math.max(a.lat, b.lat)]));
    } else {
      setFarm(translateRing(draw.grab.ring, e.lngLat.lng - draw.grab.ll.lng, e.lngLat.lat - draw.grab.ll.lat));
    }
  };
  const end = () => {
    if (!draw.mode) return;
    const drew = draw.mode === "draw";
    draw.mode = null;
    map.dragPan.enable();
    if (!drew) return;
    setDrawMode(false);
    setNote(null);
    const [w, s, e, n] = bboxOf(state.ring);
    if (e - w < 0.002 || n - s < 0.002) { setFarm(null); return; } // a click, not a drag
    syncSlider();
  };
  map.on("mousedown", begin);
  map.on("touchstart", begin);
  map.on("mousemove", move);
  map.on("touchmove", move);
  addEventListener("mouseup", end);
  map.on("touchend", end);
  addEventListener("keydown", (e) => { if (e.key === "Escape" && draw.active) setDrawMode(false); });
}

// ------------------------------------------------------------------ impacts

let queued = false;
function scheduleRender() {
  if (queued) return;
  queued = true;
  requestAnimationFrame(() => { queued = false; renderImpacts(); });
}

function renderImpacts() {
  const ring = state.ring;
  $("step-empty").hidden = !!ring;
  $("impact").hidden = !ring;
  if (!ring) return;
  const r = store.summarizePolygon(ring);
  const coverage = Math.min(1, r.km2 / ringKm2(ring));

  if (!r.hexes) {
    $("imp-fishing").innerHTML = `<h3>Outside our map</h3><p>We only have fishing data for the shaded waters off southern Oregon. Drag your farm into the shaded area.</p>`;
    for (const id of ["imp-ports", "imp-power", "imp-jobs"]) $(id).hidden = true;
    return;
  }
  for (const id of ["imp-ports", "imp-power", "imp-jobs"]) $(id).hidden = false;
  const partial = coverage < 0.9
    ? `<p class="note warn">Only ${fmt.pct(coverage)} of your farm is on waters we have data for. Numbers describe that part.</p>` : "";
  renderFishing(r, partial);
  renderPorts(r);
  const mw = renderPower(r);
  renderJobs(mw);
}

function renderFishing(r, partial) {
  // NCCOS fisheries categories: [Constrained, Low (= most fished), Mod. low, Moderate, Mod. high, High (= least)]
  const mix = r.categoryMix.fisheries;
  const levels = [mix[1], mix[2], mix[3], mix[4]];
  const rest = r.hexes - levels.reduce((a, b) => a + b, 0);
  const most = mix[1] / r.hexes;
  const ratio = most / coastFishShare;
  const [word, cls] = ratio > 1.2 ? ["Higher than average", "high"] : ratio < 0.8 ? ["Lower than average", "low"] : ["About average", "mid"];
  const { colors, labels } = store.meta.simple_layers.fishing;
  const seg = (n, color, label) => n ? `<div style="flex:${n};background:${color}" title="${label}: ${fmt.pct(n / r.hexes)}"></div>` : "";

  $("imp-fishing").innerHTML =
    `<h3>Fishing</h3>` +
    `<div class="verdict ${cls}">${word}</div>` +
    `<p><b>${fmt.pct(most)}</b> of your farm is on the most-fished waters. Across all the mapped water it is ${fmt.pct(coastFishShare)}.</p>` +
    `<div class="seg big" role="img" aria-label="Fishing activity inside your farm">` +
    levels.map((n, i) => seg(n, colors[i], labels[i])).join("") + seg(rest, "var(--track)", "Little or no fishing") + `</div>` +
    `<div class="seg-key">${levels.map((n, i) => n ? `<span><span class="swatch" style="background:${colors[i]}"></span>${labels[i]} ${fmt.pct(n / r.hexes)}</span>` : "").join("")}` +
    (rest ? `<span><span class="swatch" style="background:var(--track)"></span>Little or none ${fmt.pct(rest / r.hexes)}</span>` : "") + `</div>` +
    partial +
    `<p class="small muted">Based on where nine fisheries worked in the 2010s, including crab, shrimp, hake, groundfish and albacore. Fish-by-fish maps are coming.</p>`;
}

function renderPorts(r) {
  const groups = {};
  for (const [port, n] of Object.entries(r.nearestPorts)) {
    const g = store.meta.ports.find((p) => p.port === port).odfw_group;
    groups[g] = (groups[g] || 0) + n;
  }
  const top = Object.keys(groups).sort((a, b) => groups[b] - groups[a]).slice(0, 2);
  $("imp-ports").innerHTML =
    `<h3>Closest fishing ports</h3>` +
    top.map((k) => {
      const g = econ.port_groups[k];
      const [fk, fv] = Object.entries(g.by_fishery).sort((a, b) => b[1].usd - a[1].usd)[0];
      return `<div class="port"><b>${esc(g.ports.join(" & "))}</b>` +
        `<div>${fmt.usd(g.usd_2024)} of seafood landed in 2024, ${fmt.pct(fv.usd / g.usd_2024)} of it ${esc(FISHERY_WORDS[fk] || econ.fishery_labels[fk])}.</div></div>`;
    }).join("") +
    `<p class="small muted">These are the nearest harbors. Boats from other ports may fish here too.</p>`;
}

function renderPower(r) {
  const openKm2 = r.unconstrainedKm2;
  const mw = openKm2 * MW_PER_KM2;
  const homes = (mw * 8760 * 0.45) / 10.5;
  const blocked = r.share.constrained;
  $("imp-power").innerHTML =
    `<h3>Electricity</h3>` +
    (mw < 1
      ? `<p>None: all of this spot is in military or shipping zones, where turbines can't go.</p>`
      : `<div class="big-num">${fmt.approx(mw)} <span>megawatts</span></div>` +
        `<p>Enough for about <b>${fmt.approx(homes)} Oregon homes</b> on average.</p>`) +
    (blocked > 0.01 && mw >= 1 ? `<p class="small muted">${fmt.pct(blocked)} of your farm is in military or shipping zones, so we left that part out.</p>` : "");
  return mw;
}

function renderJobs(mw) {
  const s = econ.jobs.scenarios[SUPPLY];
  const range = ([lo, hi], k = 1) => {
    const a = fmt.approx(lo * mw * k), b = fmt.approx(hi * mw * k);
    return a === b ? a : `${a}–${b}`;
  };
  $("imp-jobs").hidden = mw < 1;
  $("imp-jobs").innerHTML =
    `<h3>Jobs in Oregon</h3>` +
    `<p><b>Building it:</b> about ${range(s.construction_job_years_per_mw, 1 / BUILD_YEARS)} jobs a year for ${BUILD_YEARS} years.</p>` +
    `<p><b>Running it:</b> about ${range(s.operations_jobs_per_mw)} long-term jobs.</p>` +
    `<p class="small muted">Statewide, counting suppliers and local spending. How many land on the coast depends on which port hosts the work.</p>`;
}

// ------------------------------------------------------------------ tour

function seenTour() {
  try { return localStorage.getItem(TOUR_KEY) === "1"; } catch { return true; }
}

function startTour() {
  setDrawMode(false);
  const narrow = innerWidth <= 860;
  new Tour([
    { title: "Welcome", body: "This map helps you picture an offshore wind farm off the southern Oregon coast, and what it could mean for fishing, local ports, electricity and jobs. It takes about a minute." },
    { target: "#legend-fishing", title: "Where fishing happens", body: "Orange shading shows how heavily fishing boats use each patch of ocean. Darker means more fishing." },
    { target: "#legend-wind", title: "Proposed wind areas", body: "Dashed outlines show the two areas the federal government proposed for wind farms in 2024. Both were cancelled in 2025. Striped areas are military or shipping zones where turbines can't go." },
    { target: "#step-size", title: "1. Choose a size", body: "Slide to set how big your wind farm is, from a small 1-square-mile test project to 150 square miles." },
    { target: "#step-place", title: "2. Place it", body: narrow
        ? "Tap Random spot for a quick example, or Draw my own and drag your finger on the map. Drag the farm to move it."
        : "Click Random spot for a quick example, or Draw my own and drag on the map. You can drag the farm to move it." },
    { target: "#results", title: "3. See what it could mean", body: "You'll get a simple read-out: how much fishing ground it covers, the nearest ports, how much power it could make, and jobs. These are rough estimates for discussion, not predictions." },
  ], { onEnd: () => { try { localStorage.setItem(TOUR_KEY, "1"); } catch { /* private mode: show again next time */ } } }).start();
}

boot().catch((err) => {
  console.error(err);
  $("step-empty").innerHTML = `<h2>Couldn't load the map data</h2><p class="small">Run <code>make build</code> and serve <code>web/</code> over HTTP (<code>make serve</code>).</p>`;
});
