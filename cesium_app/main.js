// main.js — Cesium + TLE constellation viewer with fast comms footprints
// Requires: CesiumJS (global `Cesium`) + satellite.js (global `satellite`)
// Data: ./data/*.tle served from same origin
//
// UI expects:
// - select#constellation
// - input#maxSats (number)
// - button#loadBtn
// - input#coverageToggle (checkbox)
// - span/div#status
//
// Features:
// ✅ Click a satellite to toggle-select it (multi-select supported)
// ✅ For each selected satellite, draw ONLY that satellite's orbit track (polyline)
// ✅ Coverage footprints remain subset-limited for performance
// ✅ Orbit polylines refresh on a SLOW interval (not tied to UPDATE_HZ)

// ===================== UI / Status =====================
const statusEl = document.getElementById("status");
function setStatus(msg) {
  if (statusEl) statusEl.textContent = msg;
  console.log(msg);
}
let lastMainStatus = "Starting…";
function setMainStatus(msg) {
  lastMainStatus = msg;
  setStatus(msg);
}

// ===================== Hard checks =====================
if (typeof Cesium === "undefined") throw new Error("Cesium is undefined (Cesium.js not loaded)");
if (typeof satellite === "undefined") throw new Error("satellite is undefined (satellite.min.js not loaded)");

// ===================== SETTINGS =====================
// NOTE: keep as you had it; if you serve under a subfolder, use "./data" instead.
const DATA_BASE_URL = "/data";

const CONSTELLATIONS = [
  { label: "Starlink", file: "starlink.tle" },
  { label: "OneWeb", file: "oneweb.tle" },
  { label: "Iridium NEXT", file: "iridium-next.tle" },
  { label: "Kuiper", file: "kuiper.tle" },
  { label: "Globalstar", file: "globalstar.tle" },
];

// Starlink-ish “service” elevation mask
const MIN_ELEV_DEG = 25;

// Footprints appearance
const FOOTPRINT_ALPHA = 0.05;

// Update rate (fixed)
const UPDATE_HZ = 3;

// Caps
const HARD_MAX_SATS = 20000;
const MAX_FOOTPRINTS = 1200;

// Orbit track settings
const ORBIT_POINTS = 180;
const ORBIT_SPAN_MINUTES = 90;
const ORBIT_SAMPLE_STEP_SEC = Math.max(10, Math.round((ORBIT_SPAN_MINUTES * 60) / ORBIT_POINTS));

// ✅ Orbit refresh interval (slow)
const ORBIT_REFRESH_MS = 5_000; // was "30 seconds" comment; actual is 5 seconds

// Dark map with labels
const DARK_LABELS_TILE_URL =
  "https://tiles.stadiamaps.com/tiles/alidade_smooth_dark/{z}/{x}/{y}.png";
const DARK_LABELS_CREDIT = "© OpenStreetMap contributors © Stadia Maps";

// ===================== UI Wiring =====================
const selectEl = document.getElementById("constellation");
const loadBtn = document.getElementById("loadBtn");
const maxSatsEl = document.getElementById("maxSats");
const coverageToggle = document.getElementById("coverageToggle");

if (!selectEl) throw new Error("Missing #constellation");
if (!loadBtn) throw new Error("Missing #loadBtn");
if (!maxSatsEl) throw new Error("Missing #maxSats");
if (!coverageToggle) throw new Error("Missing #coverageToggle");

for (const c of CONSTELLATIONS) {
  const opt = document.createElement("option");
  opt.value = c.file;
  opt.textContent = c.label;
  selectEl.appendChild(opt);
}

// ===================== Cesium Viewer =====================
setStatus("Libraries loaded. Initializing globe…");

const viewer = new Cesium.Viewer("cesiumContainer", {
  baseLayerPicker: false,
  geocoder: false,
  animation: true,
  timeline: true,
  baseLayer: Cesium.ImageryLayer.fromProviderAsync(
    new Cesium.UrlTemplateImageryProvider({
      url: DARK_LABELS_TILE_URL,
      credit: DARK_LABELS_CREDIT,
    })
  ),
});

viewer.scene.skyBox.show = false;
viewer.scene.backgroundColor = Cesium.Color.BLACK;
viewer.scene.globe.showGroundAtmosphere = false;
viewer.scene.globe.enableLighting = false;

// Time
viewer.clock.multiplier = 20;
viewer.clock.shouldAnimate = true;

// ===================== Helpers =====================
function degToRad(deg) {
  return (deg * Math.PI) / 180.0;
}
function clamp(n, lo, hi) {
  return Math.min(hi, Math.max(lo, n));
}

function parseTLEText(tleText) {
  const lines = tleText.split("\n").map((l) => l.trim()).filter(Boolean);
  const sats = [];
  for (let i = 0; i + 2 < lines.length; i += 3) {
    const name = lines[i];
    const line1 = lines[i + 1];
    const line2 = lines[i + 2];
    if (!line1.startsWith("1 ") || !line2.startsWith("2 ")) continue;
    sats.push({ name, satrec: satellite.twoline2satrec(line1, line2) });
  }
  return sats;
}

function ecfKmToCartesian3Meters(ecfKm) {
  return new Cesium.Cartesian3(ecfKm.x * 1000, ecfKm.y * 1000, ecfKm.z * 1000);
}

// ===================== Footprint geometry =====================
const Re = Cesium.Ellipsoid.WGS84.maximumRadius;
const elevMaskRad = degToRad(MIN_ELEV_DEG);

function footprintRadiusMetersFromAltitude(h_m) {
  const r = Re + Math.max(0, h_m);
  const arg = (Re / r) * Math.cos(elevMaskRad);
  const clamped = clamp(arg, -1.0, 1.0);
  const psi = Math.max(0, Math.acos(clamped) - elevMaskRad);
  return Re * psi;
}

function buildStatusLine(fileName, used, total) {
  const cov = coverageToggle.checked ? "ON" : "OFF";
  const extra = cov === "ON" ? ` (showing ${Math.min(used, MAX_FOOTPRINTS)} footprints)` : "";
  const sel = selectedSatIds.size;
  const selTxt = sel ? ` | selected ${sel}` : "";
  return `Loaded ${used}/${total} from ${fileName} | elev mask ${MIN_ELEV_DEG}° | updates ${UPDATE_HZ} Hz | coverage ${cov}${extra}${selTxt}`;
}

// ===================== Entities + State =====================
let currentSatEntities = [];
let currentFootprintEntities = [];
let objects = []; // {id, name, satrec, satEntity, fpEntity}
let updateTimerId = null;
let orbitTimerId = null;

let lastLoaded = { fileName: CONSTELLATIONS[0].file, used: 0, total: 0 };

// Selection + orbits
const selectedSatIds = new Set();
const orbitEntitiesById = new Map();

function stopUpdater() {
  if (updateTimerId) {
    clearInterval(updateTimerId);
    updateTimerId = null;
  }
}

function stopOrbitUpdater() {
  if (orbitTimerId) {
    clearInterval(orbitTimerId);
    orbitTimerId = null;
  }
}

function clearAll() {
  stopUpdater();
  stopOrbitUpdater();

  for (const e of currentSatEntities) viewer.entities.remove(e);
  for (const f of currentFootprintEntities) viewer.entities.remove(f);

  for (const ent of orbitEntitiesById.values()) viewer.entities.remove(ent);
  orbitEntitiesById.clear();
  selectedSatIds.clear();

  currentSatEntities = [];
  currentFootprintEntities = [];
  objects = [];
}

function createEntitiesForSats(satList) {
  const showCoverage = coverageToggle.checked;

  for (let i = 0; i < satList.length; i++) {
    const s = satList[i];
    const id = `${i}`;

    const satEntity = viewer.entities.add({
      id: `sat-${id}`,
      name: s.name,
      position: Cesium.Cartesian3.ZERO,
      point: {
        pixelSize: 4,
        color: Cesium.Color.CYAN,
        outlineColor: Cesium.Color.BLACK,
        outlineWidth: 1,
      },

      // ✅ Add your “click to toggle orbit” message to the InfoBox
      // Cesium uses `description` for the InfoBox contents.
      description: `
        <div style="font-family:system-ui; line-height:1.35">
          <b>${s.name}</b><br/>
          <span style="opacity:0.9">Click satellite to toggle orbit (multi-select supported).</span>
        </div>
      `,
    });
    currentSatEntities.push(satEntity);

    const fpEntity = viewer.entities.add({
      id: `fp-${id}`,
      name: `${s.name} footprint`,
      position: Cesium.Cartesian3.ZERO,
      show: showCoverage && i < MAX_FOOTPRINTS,
      ellipse: {
        semiMajorAxis: 0,
        semiMinorAxis: 0,
        material: Cesium.Color.CYAN.withAlpha(FOOTPRINT_ALPHA),
        outline: true,
        outlineColor: Cesium.Color.CYAN.withAlpha(0.45),
        height: 0,
      },
    });
    currentFootprintEntities.push(fpEntity);

    satEntity.properties = new Cesium.PropertyBag({
      _kind: "sat",
      _sid: id,
    });

    objects.push({ id, name: s.name, satrec: s.satrec, satEntity, fpEntity });
  }
}

// Orbit polyline positions around current time
function computeOrbitPolylinePositions(satrec, centerDate) {
  const positions = [];
  const halfSpanSec = Math.floor((ORBIT_SPAN_MINUTES * 60) / 2);

  for (let dt = -halfSpanSec; dt <= halfSpanSec; dt += ORBIT_SAMPLE_STEP_SEC) {
    const d = new Date(centerDate.getTime() + dt * 1000);
    const pv = satellite.propagate(satrec, d);
    if (!pv.position) continue;

    const gmst = satellite.gstime(d);
    const ecfKm = satellite.eciToEcf(pv.position, gmst);
    positions.push(ecfKmToCartesian3Meters(ecfKm));
  }
  return positions;
}

function addOrUpdateOrbitForSatellite(obj) {
  const id = obj.id;
  const now = Cesium.JulianDate.toDate(viewer.clock.currentTime);
  const positions = computeOrbitPolylinePositions(obj.satrec, now);

  if (orbitEntitiesById.has(id)) {
    const ent = orbitEntitiesById.get(id);
    ent.polyline.positions = positions;
    ent.show = true;
  } else {
    const orbitEnt = viewer.entities.add({
      id: `orbit-${id}`,
      name: `${obj.name} orbit`,
      polyline: {
        positions,
        width: 2,
        material: Cesium.Color.YELLOW.withAlpha(0.9),
        clampToGround: false,
      },
    });
    orbitEntitiesById.set(id, orbitEnt);
  }
}

function removeOrbitForSatellite(id) {
  const ent = orbitEntitiesById.get(id);
  if (ent) {
    viewer.entities.remove(ent);
    orbitEntitiesById.delete(id);
  }
}

function setSatelliteSelectedVisual(obj, selected) {
  obj.satEntity.point.color = selected ? Cesium.Color.YELLOW : Cesium.Color.CYAN;
  obj.satEntity.point.pixelSize = selected ? 6 : 4;
}

function toggleSelectSatellite(id) {
  const obj = objects.find((o) => o.id === id);
  if (!obj) return;

  // ✅ Force the InfoBox to always switch to the last clicked satellite
  viewer.selectedEntity = obj.satEntity;

  if (selectedSatIds.has(id)) {
    selectedSatIds.delete(id);
    setSatelliteSelectedVisual(obj, false);
    removeOrbitForSatellite(id);
  } else {
    selectedSatIds.add(id);
    setSatelliteSelectedVisual(obj, true);
    addOrUpdateOrbitForSatellite(obj); // immediate draw
  }

  setMainStatus(buildStatusLine(lastLoaded.fileName, lastLoaded.used, lastLoaded.total));
}

// ✅ Slow orbit updater
function startOrbitUpdater() {
  stopOrbitUpdater();
  orbitTimerId = setInterval(() => {
    if (selectedSatIds.size === 0) return;

    const now = Cesium.JulianDate.toDate(viewer.clock.currentTime);
    for (const id of selectedSatIds) {
      const obj = objects.find((o) => o.id === id);
      const ent = orbitEntitiesById.get(id);
      if (!obj || !ent) continue;
      ent.polyline.positions = computeOrbitPolylinePositions(obj.satrec, now);
    }
  }, ORBIT_REFRESH_MS);
}

// Main updater: satellites + footprints only
function startUpdater() {
  stopUpdater();
  const intervalMs = Math.max(100, Math.round(1000 / UPDATE_HZ));

  updateTimerId = setInterval(() => {
    const t = viewer.clock.currentTime;
    const date = Cesium.JulianDate.toDate(t);
    const doFootprints = coverageToggle.checked;

    const gmst = satellite.gstime(date);

    for (let i = 0; i < objects.length; i++) {
      const o = objects[i];

      const pv = satellite.propagate(o.satrec, date);
      if (!pv.position) continue;

      const ecfKm = satellite.eciToEcf(pv.position, gmst);
      o.satEntity.position = ecfKmToCartesian3Meters(ecfKm);

      if (doFootprints && i < MAX_FOOTPRINTS) {
        const gd = satellite.eciToGeodetic(pv.position, gmst);
        const center = Cesium.Cartesian3.fromRadians(gd.longitude, gd.latitude, 0.0);

        const h_m = gd.height * 1000.0;
        const r_m = footprintRadiusMetersFromAltitude(h_m);

        o.fpEntity.position = center;
        o.fpEntity.ellipse.semiMajorAxis = r_m;
        o.fpEntity.ellipse.semiMinorAxis = r_m;
      }
    }
  }, intervalMs);
}

// ===================== Load Constellation =====================
async function loadConstellation(fileName) {
  clearAll();

  const url = `${DATA_BASE_URL}/${fileName}`;
  setStatus(`Loading ${fileName}… (${url})`);

  const res = await fetch(url);
  if (!res.ok) {
    setStatus(`❌ Failed to fetch ${fileName} (${res.status}) at ${url}`);
    return;
  }

  const text = await res.text();
  const sats = parseTLEText(text);

  const requested = Number(maxSatsEl.value || 300);
  const maxCount = Math.max(10, Math.min(requested, HARD_MAX_SATS));
  const use = sats.slice(0, maxCount);

  createEntitiesForSats(use);
  startUpdater();
  startOrbitUpdater();

  lastLoaded = { fileName, used: use.length, total: sats.length };
  setMainStatus(buildStatusLine(fileName, use.length, sats.length));

  viewer.camera.flyHome(1.2);
}

// ===================== Picking / Selection =====================
const handler = new Cesium.ScreenSpaceEventHandler(viewer.scene.canvas);
handler.setInputAction((movement) => {
  const picked = viewer.scene.pick(movement.position);
  if (!Cesium.defined(picked) || !picked.id) return;

  const ent = picked.id;
  const props = ent.properties;
  if (!props || !props._kind) return;

  const kind = props._kind.getValue();
  if (kind !== "sat") return;

  const id = props._sid.getValue();
  toggleSelectSatellite(id);
}, Cesium.ScreenSpaceEventType.LEFT_CLICK);

// ===================== UI Events =====================
loadBtn.addEventListener("click", () => loadConstellation(selectEl.value));

coverageToggle.addEventListener("change", () => {
  const show = coverageToggle.checked;
  for (let i = 0; i < currentFootprintEntities.length; i++) {
    currentFootprintEntities[i].show = show && i < MAX_FOOTPRINTS;
  }
  setMainStatus(buildStatusLine(lastLoaded.fileName, lastLoaded.used, lastLoaded.total));
});

// Auto-load first option
loadConstellation(CONSTELLATIONS[0].file);
