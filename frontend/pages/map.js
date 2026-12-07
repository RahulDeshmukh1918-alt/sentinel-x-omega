// Incident map: OpenStreetMap street map (Leaflet, vendored) with every location, its cameras (coloured by
// status) and incidents. Two views:
//   * Active    — each active incident as a pin at its camera's location (or the location chosen for a
//                 camera-less upload, drawn as "approximate").
//   * 7 / 30 days — hotspots: one circle per location sized by its incident count in the period and
//                 coloured by the worst severity seen there (all statuses, so resolved ones count too).
// Clicking a pin, camera or hotspot shows it in the side panel without leaving the map. Everything comes
// from the API and refreshes every 5 s. Street tiles need internet; markers are placed by stored coordinates.
import { addBaseLayers, addMapTools, createHeatLayer, loadLeaflet, PUNE, reportIncidentDialog } from "../js/mapkit.js";
import { locationDialog } from "../js/locpicker.js";
import { GoogleLiveMap } from "../js/gmap.js";
import { api, session } from "../js/api.js";
import {
  $, ACTIVE, FILTER_HAZARDS, bindHazardFilter, bySeverityThenTime, camCode, errorToast, escapeHtml, fmtPct, fmtTime,
  getHazardFilter, hazardFilterControl, hazardIcon, html, incId, label, modalForm, mount, raw, relTime,
  severityBadge, sourceName, statusBadge, toast,
} from "../js/dashboard.js";

const PIN = 30;      // incident marker size (px)
const CAM = 24;      // camera marker size (px)
const SPREAD = 32;   // distance of incidents / cameras from their location point (px)
const SEV_RANK = { CRITICAL: 4, HIGH: 3, MEDIUM: 2, LOW: 1 };
const SEV_HEX = { CRITICAL: "#ef4b52", HIGH: "#f08a2c", MEDIUM: "#e9b949", LOW: "#5cf0cb" };
const VIEWS = [["active", "Active"], ["7", "Last 7 days"], ["30", "Last 30 days"]];
const VIEW_KEY = "sentinel.mapView";
const CAM_KEY = "sentinel.mapCameras";
const OVERLAY_KEY = "sentinel.mapOverlays";
const MAX_PINS = 5;          // a location with more incidents shows the most severe few plus a "+N" bubble
const COVERAGE_M = 150;     // illustrative camera coverage radius (metres); real fields of view are not stored
const SEV_WEIGHT = { CRITICAL: 1, HIGH: 0.75, MEDIUM: 0.5, LOW: 0.3 };
const CAMERA_SVG = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 8a2 2 0 012-2h2.5l1.5-2h6l1.5 2H19a2 2 0 012 2v10a2 2 0 01-2 2H5a2 2 0 01-2-2z"/><circle cx="12" cy="13" r="3.5"/></svg>';

const sourceTag = (c) => (c.source_type === "FILE" ? "demo clip" : c.source_type === "WEBCAM" ? "webcam" : "RTSP stream");
/** Camera state shown on the map: monitoring (job running) > online > offline/error > unknown. */
function camState(c) {
  if (c.monitoring_job_id) return ["monitoring", "Monitoring"];
  if (c.status === "ONLINE") return ["online", "Online"];
  if (c.status === "OFFLINE" || c.status === "ERROR") return ["offline", label(c.status)];
  return ["unknown", "Not started"];
}
const worst = (items) => items.reduce((w, i) => (SEV_RANK[i.severity] > SEV_RANK[w] ? i.severity : w), "LOW");
const isApprox = (i) => !i.camera_id;

function incidentTip(i) {
  return String(html`<div class="map-pop"><b>${incId(i.id)} · ${label(i.incident_type)}</b>${i.is_demo ? " · demo" : ""}
    <div>${label(i.severity)} · ${label(i.status).toLowerCase()} · confidence ${i.peak_confidence === null || i.peak_confidence === undefined ? "n/a" : fmtPct(i.peak_confidence)}</div>
    <div>${i.camera_id ? camCode(i.camera_id) : "no camera"} · ${i.location_name || "unknown location"} · ${relTime(i.last_detection_at)}</div>
    ${isApprox(i) ? html`<div class="small" style="color:var(--medium)">Approximate position (location chosen at upload)</div>` : ""}
    ${ACTIVE.includes(i.status) ? "" : html`<div class="small muted">Resolved / closed</div>`}
    <div class="small muted">Click for details</div></div>`);
}

async function fetchIncidents(query, maxPages = 5) {
  const first = await api.incidents({ ...query, page: 1, page_size: 100 });
  const items = [...first.items];
  for (let p = 2; p <= Math.min(first.pages, maxPages); p += 1) items.push(...(await api.incidents({ ...query, page: p, page_size: 100 })).items);
  return { items, total: first.total, truncated: first.pages > maxPages };
}

export async function render(root, { param }) {
  const isAdmin = session.hasRole("ADMIN");
  const canOperate = session.hasRole("OPERATOR");
  const focusId = Number(param) || null;
  const st = {
    map: null, gm: null, incLayer: null, camLayer: null, locLayer: null, fitted: false, sig: null, tileErrors: 0, tileOk: 0,
    view: focusId ? "active" : (localStorage.getItem(VIEW_KEY) || "active"),
    showCams: localStorage.getItem(CAM_KEY) !== "off",
    sel: focusId ? { kind: "incident", id: focusId } : null, centred: false,
    data: { locations: [], cameras: [], incidents: [], total: 0, truncated: false },
    evidence: new Map(),   // incident id -> object URL (or null when none stored)
    panelSig: null,
    f: { severity: "", status: "ACTIVE", camera: "" }, trackCam: null,
  };

  mount(root, html`<section class="card map-card"><div class="card-head map-head"><div><h2>Incident map</h2>
        <div class="muted small" id="map-sub">Loading…</div></div><div class="spacer"></div>
        <div class="seg" role="group" aria-label="Map view" id="map-view">${VIEWS.map(([v, t]) => html`<button type="button" data-view="${v}" aria-pressed="${st.view === v}">${t}</button>`)}</div>
        ${session.hasRole("OPERATOR") ? html`<button type="button" class="btn primary sm" id="report-inc">+ Report incident</button>` : ""}
        <label class="check"><input type="checkbox" id="map-cams" ${st.showCams ? "checked" : ""}> Cameras</label>
        ${hazardFilterControl()}</div>
      <div class="mapfilters" role="group" aria-label="Map filters">
        <label>Severity<select id="mf-severity"><option value="">All severities</option>${["CRITICAL", "HIGH", "MEDIUM", "LOW"].map((x) => html`<option value="${x}">${label(x)}</option>`)}</select></label>
        <label>Status<select id="mf-status"><option value="ACTIVE">Active</option><option value="ALL">All (incl. resolved)</option><option value="OPEN">Needs review</option><option value="ACKNOWLEDGED">Acknowledged</option><option value="IN_PROGRESS">In progress</option><option value="RESOLVED">Resolved</option><option value="FALSE_ALARM">Dismissed</option></select></label>
        <label>Camera<select id="mf-camera"><option value="">All cameras</option></select></label>
        <span class="muted small" id="mf-note"></span>
      </div>
      <div class="map-layout">
        <div class="map-wrap"><div id="leaflet-map" class="leaflet-host" role="application" aria-label="Incident map"></div>
          <div id="map-note" class="map-note" hidden></div>
          <div class="map-legend-float" id="map-legend"></div></div>
        <aside class="map-panel" id="map-panel" aria-live="polite"><div class="loading">Loading…</div></aside>
      </div></section>
    <section class="card"><div class="card-head"><h2 id="loc-title">Locations</h2><div class="spacer"></div>
        ${isAdmin ? html`<button class="btn primary sm" id="add-loc">Add location</button>` : ""}</div>
      <div class="card-body flush table-wrap" id="loc-table"></div></section>`);

  // ------------------------------------------------------------ map
  // Same provider rules as the Overview map: Google (GOOGLE_MAPS_API_KEY) is used when configured; with MAP_PROVIDER=google
  // a missing/rejected key shows an error here instead of OpenStreetMap; MAP_PROVIDER=auto falls back to labelled OSM.
  const host = $("#leaflet-map", root), noteEl = $("#map-note", root);
  const mapFail = (msg) => { host.innerHTML = `<div class="map-fail" role="alert"><b>Google Maps is unavailable</b><span>${escapeHtml(msg)}</span></div>`; noteEl.hidden = true; };
  const setNote = (msg) => { noteEl.hidden = !msg; noteEl.textContent = msg || ""; };
  let cfg = { provider: "osm" };
  try { cfg = await api.mapConfig(); } catch { /* backend unreachable: the data load below reports it */ }
  let useOsm = true;
  if (cfg.provider === "google") {
    useOsm = false;
    const failed = (msg) => { if (cfg.strict) { mapFail(msg); } else { useOsm = true; setNote(`Google Maps could not be used: ${msg}. Showing OpenStreetMap instead.`); } };
    if (!cfg.google_maps_api_key) { mapFail("A Google Maps API key is required. Add GOOGLE_MAPS_API_KEY=<your key> to the server's .env and restart it (README → “Google Maps setup”). Set MAP_PROVIDER=osm to use OpenStreetMap instead."); }
    else {
      const gm = new GoogleLiveMap(host, { apiKey: cfg.google_maps_api_key, mapId: cfg.map_id, canAct: canOperate,
        onSelect: (id) => select({ kind: "incident", id }), onCamera: (id) => select({ kind: "camera", id }),
        onAction: async (kind, id) => {
          if (kind === "viewcam") { select({ kind: "camera", id }, { centre: true }); return; }
          try { await api.updateIncident(id, { status: kind === "ack" ? "ACKNOWLEDGED" : "RESOLVED", acknowledge_alerts: true }); toast(`${incId(id)} ${kind === "ack" ? "acknowledged" : "marked resolved"}`, "success"); reload(); }
          catch (err) { errorToast(err); }
        } });
      window.__sxOnGmAuthFail = (msg) => { if (st.gm) { try { st.gm.destroy(); } catch { /* gone */ } st.gm = null; } host.innerHTML = ""; failed(msg); if (useOsm) startLeaflet().then(() => draw()).catch(() => {}); };
      try { await gm.init(); st.gm = gm; setNote(""); } catch (e) { host.innerHTML = ""; failed(e.message); }
    }
  } else if (cfg.provider === "osm" && cfg.mode === "auto") {
    setNote("Showing OpenStreetMap: no Google Maps key is configured (GOOGLE_MAPS_API_KEY). See README → Google Maps setup.");
  }
  async function startLeaflet() {
  try {
    const L = await loadLeaflet();
    st.map = L.map($("#leaflet-map", root), { zoomControl: true, attributionControl: true, worldCopyJump: true })
      .setView([18.5, 73.85], 12);
    st.heat = createHeatLayer(L);
    st.covLayer = L.layerGroup();
    let ov = {};
    try { ov = JSON.parse(localStorage.getItem(OVERLAY_KEY) || "{}") || {}; } catch { ov = {}; }
    st.overlays = { heat: ov.heat !== false, cov: ov.cov !== false };
    const named = { "Incident heatmap": "heat", "Camera coverage (illustrative)": "cov" };
    addBaseLayers(L, st.map, { onOk: () => { st.tileOk += 1; showTileNote(); }, onErr: () => { st.tileErrors += 1; showTileNote(); },
      overlays: { "Incident heatmap": st.heat, "Camera coverage (illustrative)": st.covLayer } });
    if (st.overlays.heat) st.heat.addTo(st.map);
    if (st.overlays.cov) st.covLayer.addTo(st.map);
    const remember = (e, on) => { const k = named[e.name]; if (!k) return; st.overlays[k] = on; localStorage.setItem(OVERLAY_KEY, JSON.stringify(st.overlays)); renderLegend(); };
    st.map.on("overlayadd", (e) => remember(e, true)).on("overlayremove", (e) => remember(e, false));
    addMapTools(L, st.map, {
      fit: () => { const pts = located().map((l) => [l.latitude, l.longitude]); if (pts.length) st.map.fitBounds(L.latLngBounds(pts), { padding: [60, 60], maxZoom: 15, animate: false }); },
      reset: () => st.map.setView(PUNE.center, PUNE.zoom, { animate: false }),
      focus: () => { const ll = st.sel && selLatLng(st.sel); if (ll) st.map.setView(ll, Math.max(st.map.getZoom(), 15), { animate: false }); },
    });
    if (window.ResizeObserver) new ResizeObserver(() => st.map && st.map.invalidateSize()).observe($("#leaflet-map", root));
    st.locLayer = L.layerGroup().addTo(st.map);
    st.incLayer = L.layerGroup().addTo(st.map);
    st.camLayer = L.layerGroup();
    if (st.showCams) st.camLayer.addTo(st.map);
  } catch (err) {
    $("#map-note", root).hidden = false;
    $("#map-note", root).textContent = `Map library unavailable (${err.message}); details are listed beside the map.`;
  }
  }
  if (useOsm) await startLeaflet();

  function showTileNote() { /* tile loading/errors are shown by the shared map status bar (mapkit.addBaseLayers) */ }

  function renderLegend() {
    const hot = st.view !== "active";
    $("#map-legend", root).innerHTML = String(html`
      ${hot ? html`<span><i class="lg hot"></i>Hotspot · size = incidents</span>`
        : html`${FILTER_HAZARDS.map((h) => html`<span>${raw(hazardIcon(h, 13))} ${label(h)}</span>`)}<span><i class="lg approx"></i>Approximate</span><span><i class="lg resolved"></i>Resolved (faded)</span>`}
      <span><i class="lg sev-CRITICAL"></i>Critical</span><span><i class="lg sev-HIGH"></i>High</span>
      <span><i class="lg sev-MEDIUM"></i>Medium</span><span><i class="lg sev-LOW"></i>Low</span>
      ${st.showCams ? html`<span><i class="lg cam-monitoring"></i>Monitoring</span><span><i class="lg cam-online"></i>Online</span>
        <span><i class="lg cam-offline"></i>Offline</span><span><i class="lg cam-unknown"></i>Not started</span>` : ""}
      ${st.overlays && st.overlays.heat && st.map ? html`<span><i class="lg heat"></i>Heatmap · incident density × severity</span>` : ""}
      ${st.overlays && st.overlays.cov && st.showCams && st.map ? html`<span><i class="lg cov"></i>Coverage · illustrative ${COVERAGE_M} m</span>` : ""}`);
  }

  const located = () => st.data.locations.filter((l) => l.latitude !== null && l.longitude !== null);
  /** A camera's own stored coordinates, when it has them (else its pins sit around its location point). */
  const camAt = (c) => (c.latitude !== null && c.latitude !== undefined && c.longitude !== null && c.longitude !== undefined ? [c.latitude, c.longitude] : null);
  const locOf = (id) => st.data.locations.find((l) => l.id === id);

  // ------------------------------------------------------------ drawing
  function select(sel, { centre = false } = {}) {
    st.sel = sel;
    st.panelSig = null;
    draw();
    renderPanel();
    if (centre && st.gm && sel) focusSel(sel);
    if (centre && st.map && sel) {
      const ll = selLatLng(sel);
      if (ll) st.map.setView(ll, Math.max(st.map.getZoom(), 14), { animate: false });
    }
  }
  function selLatLng(sel) {
    let loc = null;
    if (sel.kind === "incident") loc = locOf((st.data.incidents.find((i) => i.id === sel.id) || {}).location_id);
    if (sel.kind === "camera") loc = locOf((st.data.cameras.find((c) => c.id === sel.id) || {}).location_id);
    if (sel.kind === "location") loc = locOf(sel.id);
    return loc && loc.latitude !== null ? [loc.latitude, loc.longitude] : null;
  }

  function draw() {
    if (st.gm) return drawGoogle();
    if (!st.map) return;
    const L = window.L;
    st.locLayer.clearLayers();
    st.incLayer.clearLayers();
    st.camLayer.clearLayers();
    st.covLayer.clearLayers();
    const { cameras, incidents } = st.data;
    st.heat.setPoints(incidents.map((i) => { const l = locOf(i.location_id); return l && l.latitude !== null && l.latitude !== undefined
      ? [l.latitude, l.longitude, (SEV_WEIGHT[i.severity] || 0.3) * (ACTIVE.includes(i.status) ? 1 : 0.45)] : null; }).filter(Boolean));
    const hot = st.view !== "active";
    for (const l of located()) {
      const at = [l.latitude, l.longitude];
      L.marker(at, {
        icon: L.divIcon({ className: "", iconSize: [12, 12], iconAnchor: [6, 6], html: `<div class="loc-pin" data-loc="${l.id}"></div>` }),
        keyboard: false, title: l.name, zIndexOffset: -200,
      }).bindTooltip(escapeHtml(l.name), { direction: "bottom", offset: [0, 8], className: "loc-label" })
        .on("click", () => select({ kind: "location", id: l.id }))
        .addTo(st.locLayer);

      // cameras on the left half of a ring around the location
      const cams = cameras.filter((c) => c.location_id === l.id);
      cams.forEach((c, k) => {
        const a = Math.PI / 2 + (Math.PI * (k + 1)) / (cams.length + 1);
        const dx = Math.cos(a) * SPREAD;
        const dy = Math.sin(a) * SPREAD;
        const [cls, text] = camState(c);
        const selected = st.sel && st.sel.kind === "camera" && st.sel.id === c.id;
        if (st.showCams) L.circle(camAt(c) || at, { radius: COVERAGE_M, className: `cov-ring cov-${cls}${selected ? " sel" : ""}`, interactive: false }).addTo(st.covLayer);
        L.marker(at, {
          icon: L.divIcon({ className: "", iconSize: [CAM, CAM], iconAnchor: [CAM / 2 - dx, CAM / 2 - dy],
            html: `<div class="cam-pin cam-${cls}${selected ? " sel" : ""}" data-cam="${c.id}">${CAMERA_SVG}</div>` }),
          keyboard: true, title: `${camCode(c.id)} ${c.name} · ${text}`, zIndexOffset: 50,
        }).bindTooltip(escapeHtml(`${camCode(c.id)} · ${c.name} — ${text}`), { direction: "top", offset: [dx, dy - CAM / 2] })
          .on("click", () => select({ kind: "camera", id: c.id }))
          .addTo(st.camLayer);
      });

      const incs = incidents.filter((i) => i.location_id === l.id);
      if (hot) {
        if (!incs.length) continue;
        const sev = worst(incs);
        const r = 16 + 9 * Math.sqrt(incs.length);
        const selected = st.sel && st.sel.kind === "location" && st.sel.id === l.id;
        L.circleMarker(at, { radius: r, color: SEV_HEX[sev], weight: selected ? 3 : 1.5, fillColor: SEV_HEX[sev], fillOpacity: 0.28, className: "hotspot" })
          .bindTooltip(escapeHtml(`${l.name}: ${incs.length} incident(s), worst ${label(sev).toLowerCase()}`), { direction: "top" })
          .on("click", () => select({ kind: "location", id: l.id }))
          .addTo(st.incLayer);
        L.marker(at, {
          icon: L.divIcon({ className: "", iconSize: [36, 18], iconAnchor: [18, 9], html: `<div class="hot-count" data-hot="${l.id}">${incs.length}</div>` }),
          keyboard: true, title: `${l.name}: ${incs.length} incident(s)`, zIndexOffset: 200,
        }).on("click", () => select({ kind: "location", id: l.id })).addTo(st.incLayer);
        continue;
      }
      // active view: incidents on the right half of the ring, most severe first. A crowded location keeps the
      // MAX_PINS - 1 most severe pins and folds the rest into a "+N" bubble (click it to list them all in the panel).
      incs.sort(bySeverityThenTime);
      const shown = incs.length > MAX_PINS ? incs.slice(0, MAX_PINS - 1) : incs;
      const slots = incs.length > MAX_PINS ? MAX_PINS : shown.length;
      if (incs.length > MAX_PINS) {
        const a = Math.PI / 2, dx = Math.cos(a) * SPREAD, dy = Math.sin(a) * SPREAD, more = incs.length - shown.length;
        const rest = incs.slice(shown.length), sev = worst(rest);
        const selected = st.sel && st.sel.kind === "location" && st.sel.id === l.id;
        L.marker(at, {
          icon: L.divIcon({ className: "", iconSize: [PIN, PIN], iconAnchor: [PIN / 2 - dx, PIN / 2 - dy],
            html: `<div class="inc-more sev-${sev}${selected ? " focus" : ""}" data-more="${l.id}">+${more}</div>` }),
          keyboard: true, title: `${l.name}: ${more} more incident(s)`, zIndexOffset: 120,
        }).bindTooltip(escapeHtml(`${l.name}: ${incs.length} incidents here — ${more} more not pinned (worst ${label(sev).toLowerCase()}). Click to list them.`), { direction: "top", offset: [dx, dy - PIN / 2] })
          .on("click", () => select({ kind: "location", id: l.id }))
          .addTo(st.incLayer);
      }
      shown.forEach((i, k) => {
        const a = slots === 1 ? 0 : -Math.PI / 2 + (Math.PI * k) / (slots - 1);
        const dx = Math.cos(a) * SPREAD;
        const dy = Math.sin(a) * SPREAD;
        const selected = st.sel && st.sel.kind === "incident" && st.sel.id === i.id;
        L.marker(at, {
          icon: L.divIcon({ className: "", iconSize: [PIN, PIN], iconAnchor: [PIN / 2 - dx, PIN / 2 - dy],
            html: `<div class="inc-pin sev-${i.severity}${isApprox(i) ? " approx" : ""}${ACTIVE.includes(i.status) ? "" : " resolved"}${selected ? " focus" : ""}" data-inc="${i.id}">${hazardIcon(i.incident_type, 16)}<span class="inc-tag">${incId(i.id)}</span></div>` }),
          keyboard: true, title: `${incId(i.id)} ${label(i.incident_type)} ${label(i.severity)}`, riseOnHover: true,
          zIndexOffset: 100 + (SEV_RANK[i.severity] || 0) * 10,
        }).bindTooltip(incidentTip(i), { direction: "top", offset: [dx, dy - PIN / 2 - 15] })
          .on("click", () => select({ kind: "incident", id: i.id }))
          .on("keypress", (e) => { if (e.originalEvent.key === "Enter") select({ kind: "incident", id: i.id }); })
          .addTo(st.incLayer);
      });
    }
    if (st.sel && !st.centred) {
      const ll = selLatLng(st.sel);
      if (ll) { st.centred = true; st.fitted = true; st.map.setView(ll, 15, { animate: false }); }
    }
    if (!st.fitted && located().length) {
      st.fitted = true;
      st.map.fitBounds(L.latLngBounds(located().map((l) => [l.latitude, l.longitude])), { padding: [70, 70], maxZoom: 15, animate: false });
    }
  }

  function focusSel(sel, zoom) {
    const { cameras, incidents, locations } = st.data;
    if (sel.kind === "incident") {
      const i = incidents.find((x) => x.id === sel.id), cam = i && i.camera_id && cameras.find((c) => c.id === i.camera_id);
      return i && (cam ? st.gm.focusCamera(cam, locations, i) : st.gm.focus(i, locations));
    }
    if (sel.kind === "camera") { const c = cameras.find((x) => x.id === sel.id); return c && st.gm.focusCamera(c, locations); }
    const l = locOf(sel.id); return l && l.latitude !== null && l.latitude !== undefined && st.gm.moveTo({ lat: l.latitude, lng: l.longitude });
  }
  /** Google Maps drawing: same data, one marker per camera and per incident (hotspot circles are an OpenStreetMap-view feature). */
  function drawGoogle() {
    const { cameras, incidents, locations } = st.data;
    st.gm.update({ incidents, cameras: st.showCams ? cameras : [], locations,
      selectedId: st.sel && st.sel.kind === "incident" ? st.sel.id : null, highlightCam: st.sel && st.sel.kind === "camera" ? st.sel.id : null, trackCam: st.trackCam });
    if (st.sel && !st.centred) { st.centred = true; focusSel(st.sel); }
  }

  // ------------------------------------------------------------ side panel
  async function evidence(i) {
    if (st.evidence.has(i.id)) return st.evidence.get(i.id);
    let url = null;
    try { url = await api.evidenceUrl(i.id); } catch { url = null; }
    st.evidence.set(i.id, url);
    return url;
  }

  function incidentRow(i) {
    return html`<li><button type="button" class="pl-row" data-pick-inc="${i.id}">
      <span class="inc-pin sm sev-${i.severity}${isApprox(i) ? " approx" : ""}">${raw(hazardIcon(i.incident_type, 13))}</span>
      <span class="pl-main"><span><b>${incId(i.id)}</b> · ${label(i.incident_type)}</span><span class="muted small">${i.location_name || "no location"} · ${relTime(i.last_detection_at)}</span></span>
      ${severityBadge(i.severity)}</button></li>`;
  }

  async function renderPanel() {
    const panel = $("#map-panel", root);
    if (!panel) return;
    const { incidents, cameras } = st.data;
    const hz = getHazardFilter();
    const back = html`<button type="button" class="btn ghost sm" data-clear>← ${st.view === "active" ? "All active incidents" : "All hotspots"}</button>`;
    const sel = st.sel;

    if (sel && sel.kind === "incident") {
      const i = incidents.find((x) => x.id === sel.id);
      if (!i) { st.sel = null; return renderPanel(); }
      const sig = JSON.stringify(["i", i.id, i.status, i.severity, i.last_detection_at, i.risk_score]);
      if (sig === st.panelSig) return;
      st.panelSig = sig;
      const camLink = i.camera_id ? html`<a class="btn sm" href="#/camera/${i.camera_id}">Camera</a>` : "";
      panel.innerHTML = String(html`${back}
        <div class="pl-title">${raw(hazardIcon(i.incident_type, 18))}<h3>${incId(i.id)} · ${label(i.incident_type)}</h3></div>
        <div class="btn-row">${severityBadge(i.severity)}${statusBadge(i.status)}${i.is_demo ? html`<span class="badge demo">Demo</span>` : ""}</div>
        <div class="pl-evidence" id="pl-ev"><span class="muted small">Loading evidence…</span></div>
        <dl class="kv pl-kv">
          <dt>Risk score</dt><dd>${i.risk_score === null ? "n/a (manual report)" : html`<span class="sev-text-${i.severity}">${Math.round(i.risk_score)} / 100</span>`}</dd>
          <dt>Confidence</dt><dd>${i.peak_confidence === null ? "—" : fmtPct(i.peak_confidence)}</dd>
          <dt>Camera</dt><dd>${i.camera_id ? camCode(i.camera_id) : "none"}</dd>
          <dt>Source</dt><dd>${sourceName(i)}</dd>
          <dt>Location</dt><dd>${i.location_name || "—"}${isApprox(i) && i.location_name ? html`<div class="small" style="color:var(--medium)">approximate — chosen at upload</div>` : ""}</dd>
          <dt>First detected</dt><dd title="${fmtTime(i.detection_timestamp)}">${relTime(i.detection_timestamp)}</dd>
          <dt>Last seen</dt><dd title="${fmtTime(i.last_detection_at)}">${relTime(i.last_detection_at)}</dd>
          <dt>Suggested</dt><dd>${i.recommended_department ? html`<b>${i.recommended_department}</b><div class="small muted">${i.recommended_action || ""}</div>` : "—"}</dd>
        </dl>
        <div class="btn-row pl-acts">
          ${canOperate && i.status === "OPEN" ? html`<button class="btn primary sm" data-ack="${i.id}">Acknowledge</button>` : ""}
          ${canOperate && ACTIVE.includes(i.status) ? html`<button class="btn sm" data-resolve="${i.id}">Mark resolved</button>` : ""}
          <a class="btn sm" href="#/incident/${i.id}" data-open-inc="${i.id}">Open incident</a>${camLink}</div>
        <p class="muted small pl-note">Recommendations only — nothing is dispatched.</p>`);
      const url = await evidence(i);
      const ev = $("#pl-ev", panel);
      if (ev && st.sel && st.sel.id === i.id) {
        ev.innerHTML = url ? String(html`<img alt="Evidence frame for ${incId(i.id)}" src="${url}"><span class="ov bl">confirming frame</span>`)
          : String(html`<span class="muted small">${i.source === "MANUAL" ? "Manual report — no camera frame." : "No evidence frame stored."}</span>`);
        ev.classList.toggle("has-img", !!url);
      }
      return;
    }

    if (sel && sel.kind === "camera") {
      const c = cameras.find((x) => x.id === sel.id);
      if (!c) { st.sel = null; return renderPanel(); }
      const [cls, text] = camState(c);
      const loc = locOf(c.location_id);
      const open = incidents.filter((i) => i.camera_id === c.id);
      const sig = JSON.stringify(["c", c.id, c.status, c.monitoring_job_id, c.detection_status, c.last_seen_at, st.trackCam === c.id, open.map((i) => [i.id, i.severity, i.status])]);
      if (sig === st.panelSig) return;
      st.panelSig = sig;
      panel.innerHTML = String(html`${back}
        <div class="pl-title"><span class="cam-pin cam-${cls}">${raw(CAMERA_SVG)}</span><h3>${camCode(c.id)} · ${c.name}</h3></div>
        <div class="btn-row"><span class="badge ${cls === "monitoring" || cls === "online" ? "ok" : cls === "offline" ? "bad" : "outline"}">${text}</span>
          <span class="badge outline">${sourceTag(c)}</span></div>
        ${c.video_url ? raw(`<video class="pl-video" controls muted loop playsinline autoplay aria-label="${escapeHtml(`Video of ${c.name}`)}"></video>`) : ""}
        ${c.video_label ? html`<div class="muted small">${c.video_label}</div>` : ""}
        <dl class="kv pl-kv">
          <dt>Location</dt><dd>${c.address || (loc ? loc.name : "not assigned")}</dd>
          <dt>Coordinates</dt><dd class="mono">${c.latitude !== null && c.latitude !== undefined ? `${c.latitude.toFixed(4)}, ${c.longitude.toFixed(4)}` : "not set"}${c.is_demo ? " · demo placement" : ""}</dd>
          ${c.scenario ? html`<dt>Demo scenario</dt><dd>${label(c.scenario)}</dd>` : ""}
          <dt>Detection</dt><dd>${label(c.detection_status || "IDLE")}${c.detection_method ? html`<div class="muted small">${c.detection_method}</div>` : ""}</dd>
          <dt>Last heartbeat</dt><dd>${c.last_seen_at ? relTime(c.last_seen_at) : "never"}</dd>
          <dt>${st.view === "active" ? "Active incidents" : "Incidents in period"}</dt><dd>${open.length}</dd>
        </dl>
        ${c.last_error ? html`<div class="banner danger small"><div>${c.last_error}</div></div>` : ""}
        ${open.length ? html`<ul class="pl-list">${open.sort(bySeverityThenTime).map(incidentRow)}</ul>` : ""}
        <div class="btn-row pl-acts">
          ${canOperate ? (c.monitoring_job_id ? html`<button class="btn danger sm" data-stop="${c.monitoring_job_id}">Stop monitoring</button>`
            : html`<button class="btn primary sm" data-start="${c.id}">Start monitoring</button>`) : ""}
          <button class="btn sm" data-track-cam="${c.id}" aria-pressed="${st.trackCam === c.id}">${st.trackCam === c.id ? "Stop tracking" : "Track camera"}</button>
          <a class="btn sm" href="#/camera/${c.id}">Camera details</a></div>`);
      const v = $("video.pl-video", panel), src = api.cameraVideoSrc(c);
      if (v && src) { v.src = src; v.play().catch(() => {}); }
      return;
    }

    if (sel && sel.kind === "location") {
      const l = locOf(sel.id);
      if (!l) { st.sel = null; return renderPanel(); }
      const incs = incidents.filter((i) => i.location_id === l.id).sort(bySeverityThenTime);
      const cams = cameras.filter((c) => c.location_id === l.id);
      const sig = JSON.stringify(["l", l.id, st.view, hz, incs.map((i) => [i.id, i.severity, i.status]), cams.map((c) => [c.id, c.status, c.monitoring_job_id])]);
      if (sig === st.panelSig) return;
      st.panelSig = sig;
      const byHz = FILTER_HAZARDS.map((h) => [h, incs.filter((i) => i.incident_type === h).length]).filter(([, n]) => n);
      const open = incs.filter((i) => ACTIVE.includes(i.status)).length;
      panel.innerHTML = String(html`${back}
        <div class="pl-title"><span class="loc-pin lg-inline"></span><h3>${l.name}</h3></div>
        <div class="muted small">${l.address || ""}${l.latitude !== null ? html` · <span class="mono">${l.latitude.toFixed(4)}, ${l.longitude.toFixed(4)}</span>` : ""}</div>
        <div class="pl-stats"><div><b>${incs.length}</b><span>${st.view === "active" ? "active" : `in ${st.view} days`}</span></div>
          <div><b>${open}</b><span>still open</span></div>
          ${byHz.map(([h, n]) => html`<div><b>${n}</b><span>${label(h).toLowerCase()}</span></div>`)}</div>
        ${cams.length ? html`<div class="pl-sub">Cameras</div><ul class="pl-list">${cams.map((c) => {
          const [cls, text] = camState(c);
          return html`<li><button type="button" class="pl-row" data-pick-cam="${c.id}"><span class="cam-pin cam-${cls}">${raw(CAMERA_SVG)}</span>
            <span class="pl-main"><span><b>${camCode(c.id)}</b> · ${c.name}</span><span class="muted small">${text}</span></span></button></li>`;
        })}</ul>` : ""}
        <div class="pl-sub">Incidents</div>
        ${incs.length ? html`<ul class="pl-list">${incs.map(incidentRow)}</ul>` : html`<div class="empty small">None${hz ? ` (${label(hz).toLowerCase()})` : ""}.</div>`}
        <div class="btn-row pl-acts">${isAdmin ? html`<button type="button" class="btn sm primary" data-edit-loc="${l.id}">Edit / move on map</button>` : ""}
          ${l.latitude !== null ? html`<a class="btn sm" target="_blank" rel="noopener noreferrer" href="https://www.openstreetmap.org/?mlat=${l.latitude}&mlon=${l.longitude}#map=17/${l.latitude}/${l.longitude}">OpenStreetMap ↗</a>` : ""}</div>`);
      return;
    }

    // nothing selected: overview list for the current view
    const notOnMap = incidents.filter((i) => !i.location_id || !located().some((l) => l.id === i.location_id)).length;
    const sig = JSON.stringify(["o", st.view, hz, incidents.map((i) => [i.id, i.severity, i.status, i.location_id]), notOnMap]);
    if (sig === st.panelSig) return;
    st.panelSig = sig;
    if (st.view === "active") {
      panel.innerHTML = String(html`<div class="pl-sub first">Active incidents${hz ? ` · ${label(hz).toLowerCase()}` : ""}<span class="muted"> · ${incidents.length}</span></div>
        ${incidents.length ? html`<ul class="pl-list">${incidents.slice().sort(bySeverityThenTime).map(incidentRow)}</ul>`
          : html`<div class="empty">${hz ? `No active ${label(hz).toLowerCase()} incidents.` : "No active incidents. Start a camera on Live Monitoring to run detection."}</div>`}
        ${notOnMap ? html`<p class="muted small pl-note">${notOnMap} incident(s) have no location and are not on the map.</p>` : ""}
        <p class="muted small pl-note">Click a pin, camera or location for details.</p>`);
    } else {
      const spots = located().map((l) => ({ l, incs: incidents.filter((i) => i.location_id === l.id) }))
        .filter((s) => s.incs.length).sort((a, b) => b.incs.length - a.incs.length || SEV_RANK[worst(b.incs)] - SEV_RANK[worst(a.incs)]);
      panel.innerHTML = String(html`<div class="pl-sub first">Hotspots · last ${st.view} days${hz ? ` · ${label(hz).toLowerCase()}` : ""}<span class="muted"> · ${incidents.length} incident(s)</span></div>
        ${spots.length ? html`<ul class="pl-list">${spots.map(({ l, incs }) => html`<li><button type="button" class="pl-row" data-pick-loc="${l.id}">
            <span class="hot-dot" style="background:${raw(SEV_HEX[worst(incs)])}"></span>
            <span class="pl-main"><b>${l.name}</b><span class="muted small">${incs.filter((i) => ACTIVE.includes(i.status)).length} open · worst ${label(worst(incs)).toLowerCase()}</span></span>
            <span class="hot-n">${incs.length}</span></button></li>`)}</ul>`
          : html`<div class="empty">No incidents in the last ${st.view} days${hz ? ` (${label(hz).toLowerCase()})` : ""}.</div>`}
        ${notOnMap ? html`<p class="muted small pl-note">${notOnMap} incident(s) in this period have no location and are not shown.</p>` : ""}
        ${st.data.truncated ? html`<p class="muted small pl-note">Only the latest 500 incidents are included.</p>` : ""}
        <p class="muted small pl-note">Circle size = number of incidents (all statuses); colour = worst severity.</p>`);
    }
  }

  function renderLocations() {
    const { locations, cameras } = st.data;
    $("#loc-title", root).textContent = `Locations (${locations.length})`;
    $("#loc-table", root).innerHTML = String(html`<table><thead><tr><th>Name</th><th>Cameras</th><th>Coordinates</th><th>Active incidents</th>${isAdmin ? html`<th></th>` : ""}</tr></thead><tbody>
      ${locations.length ? locations.map((l) => {
        const cams = cameras.filter((c) => c.location_id === l.id);
        return html`<tr><td><b>${l.name}</b><div class="muted small">${l.address || ""}</div></td>
          <td class="small">${cams.length ? cams.map((c) => html`<div><a href="#/camera/${c.id}">${camCode(c.id)} · ${c.name}</a> <span class="muted">(${sourceTag(c)} · ${camState(c)[1].toLowerCase()})</span></div>`) : html`<span class="muted">none</span>`}</td>
          <td class="mono small">${l.latitude !== null ? `${l.latitude.toFixed(4)}, ${l.longitude.toFixed(4)}` : "—"}</td>
          <td>${l.active_incidents ? html`<span class="badge bad">${l.active_incidents}</span>` : html`<span class="muted">0</span>`}</td>
          ${isAdmin ? html`<td><button type="button" class="btn sm" data-edit-loc="${l.id}">${l.latitude !== null ? "Edit" : "Set on map"}</button></td>` : ""}</tr>`;
      }) : html`<tr><td colspan="${isAdmin ? 5 : 4}" class="empty">No locations yet.</td></tr>`}</tbody></table>`);
  }

  // ------------------------------------------------------------ data loop
  async function refresh() {
    const hz = getHazardFilter();
    const query = st.view === "active" ? {} : { date_from: new Date(Date.now() - Number(st.view) * 86400000).toISOString() };
    if (st.view === "active") { if (st.f.status === "ACTIVE") query.active_only = true; else if (st.f.status !== "ALL") query.status = st.f.status; }
    if (st.f.severity) query.severity = st.f.severity;
    if (st.f.camera) query.camera_id = st.f.camera;
    if (hz) query.hazard_type = hz;
    const [locations, cameras, inc] = await Promise.all([api.locations(), api.cameras(), fetchIncidents(query)]);
    st.data = { locations, cameras, incidents: inc.items, total: inc.total, truncated: inc.truncated };
    const camSel = $("#mf-camera", root), camOpts = cameras.map((c) => `<option value="${c.id}">${escapeHtml(camCode(c.id))} · ${escapeHtml(c.name)}</option>`).join("");
    if (camSel.dataset.sig !== camOpts) { camSel.dataset.sig = camOpts; camSel.innerHTML = `<option value="">All cameras</option>${camOpts}`; camSel.value = st.f.camera; }
    $("#mf-status", root).disabled = st.view !== "active";
    $("#mf-note", root).textContent = st.view !== "active" ? "Status filter applies to the Active view; hotspots count every status." : "";
    const sig = JSON.stringify([st.view, hz, st.showCams, locations.map((l) => [l.id, l.latitude, l.longitude, l.name, l.active_incidents]),
      cameras.map((c) => [c.id, c.location_id, c.name, c.status, c.monitoring_job_id]),
      inc.items.map((i) => [i.id, i.severity, i.status, i.location_id, i.risk_score, i.last_detection_at]), st.f]);
    if (sig !== st.sig) {
      st.sig = sig;
      draw();
      renderLocations();
      renderLegend();
      const nCams = cameras.length;
      const monitoring = cameras.filter((c) => c.monitoring_job_id).length;
      $("#map-sub", root).textContent = (st.view === "active"
        ? `${inc.items.length} active incident(s)` : `${inc.items.length} incident(s) in the last ${st.view} days`)
        + `${hz ? ` · ${label(hz).toLowerCase()} only` : ""} · ${nCams} camera(s), ${monitoring} monitoring · ${locations.length} location(s) · refreshes every 5 s`;
    }
    await renderPanel();
    if (st.trackCam && st.gm) draw();
    if (st.trackCam && st.map) {                                   // follow the tracked camera
      const c = cameras.find((x) => x.id === st.trackCam), p = c && c.latitude !== null && c.latitude !== undefined ? [c.latitude, c.longitude] : null;
      if (p && st.map.distance(st.map.getCenter(), p) > 5) st.map.panTo(p, { animate: false });
    }
  }
  const reload = () => { st.sig = null; st.panelSig = null; return refresh().catch(errorToast); };

  root.addEventListener("click", async (e) => {
    const t = e.target;
    const v = t.closest("[data-view]");
    if (v) {
      st.view = v.dataset.view;
      localStorage.setItem(VIEW_KEY, st.view);
      root.querySelectorAll("[data-view]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.view === st.view)));
      if (st.sel && st.sel.kind === "incident") st.sel = null;
      return reload();
    }
    if (t.closest("[data-clear]")) return select(null);
    const pi = t.closest("[data-pick-inc]");
    if (pi) {
      const id = Number(pi.dataset.pickInc);
      if (st.view !== "active" && !st.data.incidents.some((i) => i.id === id && ACTIVE.includes(i.status))) { location.hash = `#/incident/${id}`; return; }
      return select({ kind: "incident", id }, { centre: true });
    }
    const tc = t.closest("[data-track-cam]");
    if (tc) { const id = Number(tc.dataset.trackCam); st.trackCam = st.trackCam === id ? null : id; st.panelSig = null; return refresh().catch(errorToast); }
    const pc = t.closest("[data-pick-cam]");
    if (pc) return select({ kind: "camera", id: Number(pc.dataset.pickCam) }, { centre: true });
    const pl = t.closest("[data-pick-loc]");
    if (pl) return select({ kind: "location", id: Number(pl.dataset.pickLoc) }, { centre: true });
    const b = t.closest("[data-ack],[data-resolve],[data-start],[data-stop]");
    if (b) {
      b.disabled = true;
      try {
        if (b.dataset.ack) { await api.updateIncident(Number(b.dataset.ack), { status: "ACKNOWLEDGED", acknowledge_alerts: true }); toast("Incident acknowledged", "success"); }
        if (b.dataset.resolve) { await api.updateIncident(Number(b.dataset.resolve), { status: "RESOLVED", acknowledge_alerts: true }); toast("Incident marked resolved", "success"); }
        if (b.dataset.start) toast(`Monitoring started (job ${(await api.startDetection(Number(b.dataset.start))).id})`, "success");
        if (b.dataset.stop) { await api.stopDetection(b.dataset.stop); toast("Stop requested", "info"); }
      } catch (err) { errorToast(err); }
      return reload();
    }
    if (t.closest("#report-inc")) {
      const inc = await reportIncidentDialog({ locationId: null });
      if (inc) { st.view = "active"; st.f.status = "ACTIVE"; st.sel = inc.id; await reload(); }
      return;
    }
    const el = t.closest("#add-loc,[data-edit-loc]");
    if (el) {
      const loc = el.dataset.editLoc ? locOf(Number(el.dataset.editLoc)) : null;
      const saved = await locationDialog({ loc, others: st.data.locations });
      if (!saved) return;
      await reload();
      if (saved.latitude !== null) select({ kind: "location", id: saved.id }, { centre: true });
    }
  });
  $("#map-cams", root).addEventListener("change", (e) => {
    st.showCams = e.target.checked;
    localStorage.setItem(CAM_KEY, st.showCams ? "on" : "off");
    if (st.map) { if (st.showCams) st.camLayer.addTo(st.map); else st.camLayer.remove(); }   // coverage rings follow (redrawn without cameras)
    reload();
  });

  root.addEventListener("change", (e) => {
    const k = { "mf-severity": "severity", "mf-status": "status", "mf-camera": "camera" }[e.target.id];
    if (k) { st.f[k] = e.target.value; st.sel = null; reload(); }
  });
  const unbindHz = bindHazardFilter(root, () => reload());
  await refresh();
  const timer = setInterval(() => refresh().catch(() => {}), 5000);
  return () => {
    clearInterval(timer); unbindHz();
    st.evidence.forEach((u) => { if (u) URL.revokeObjectURL(u); });
    // Leaflet 1.9 finishes a zoom animation in a timer that reads the map panes; removing the map
    // while a zoom is animating makes that timer fail ("_leaflet_pos" of undefined). The page is
    // already detached here, so let a running zoom finish (zoomend) and remove the map after it.
    window.__sxOnGmAuthFail = null;
    if (st.gm) { st.gm.destroy(); st.gm = null; }
    if (st.map) {
      const m = st.map;
      st.map = null;
      m.stop();
      if (m._animatingZoom) m.once("zoomend", () => m.remove()); else m.remove();
    }
  };
}
