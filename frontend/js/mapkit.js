// Shared Leaflet map for the dashboard: OpenStreetMap tiles, hazard-specific incident pins (colour = severity),
// camera pins, a legend, and in-place updates so the map never has to be rebuilt when data changes.
// Everything drawn comes from the API data passed to update(); nothing is hardcoded here.
import { api } from "./api.js";
import { camCode, escapeHtml, hazardIcon, html, incId, label, relTime, fmtPct, SEV_RANK, ACTIVE, HAZARDS, SEVERITIES, modalForm, options, toast, errorToast } from "./dashboard.js";

// Tile provider is configurable: define window.SENTINEL_MAP = { tileUrl, attribution, maxZoom } before the app loads
// (e.g. in a small script tag in index.html) to use a hosted or self-hosted provider. Default: the public
// OpenStreetMap standard tiles, which are fine for a demo but not for production traffic (see README).
const CFG = window.SENTINEL_MAP || {};
const TILE_URL = CFG.tileUrl || "https://tile.openstreetmap.org/{z}/{x}/{y}.png";
const TILE_ATTRIBUTION = CFG.attribution || '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">OpenStreetMap</a> contributors';
const SAT_URL = "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}";
const SAT_ATTRIBUTION = "Imagery &copy; Esri, Maxar, Earthstar Geographics";
const BASE_KEY = "sx_basemap";
export const PUNE = { center: [18.5204, 73.8567], zoom: 11 };

/** Adds Dark street / Street / Satellite base layers, a switcher (choice remembered), a "loading tiles" indicator and
 *  an error banner with Retry. Returns the layers; ``layers.control`` is the Leaflet layers control. */
export function addBaseLayers(L, map, { onOk, onErr, overlays = null } = {}) {
  const host = map.getContainer();
  const bar = document.createElement("div");
  bar.className = "map-status"; bar.hidden = true; bar.setAttribute("role", "status");
  host.append(bar);
  let errors = 0, ok = 0, loading = 0;
  const paint = () => {
    if (errors > 0 && ok === 0) { bar.hidden = false; bar.className = "map-status err"; bar.innerHTML = 'Map tiles could not be loaded — the map service may be unavailable or you are offline. Markers still use their stored coordinates. <button type="button" class="btn sm">Retry</button>'; }
    else if (loading > 0) { bar.hidden = false; bar.className = "map-status"; bar.textContent = "Loading map tiles…"; }
    else bar.hidden = true;
  };
  bar.addEventListener("click", (e) => { if (e.target.closest("button")) { errors = 0; ok = 0; map.eachLayer((l) => { if (l instanceof L.TileLayer) l.redraw(); }); paint(); } });
  const mk = (url, attribution, className) => L.tileLayer(url, { maxZoom: CFG.maxZoom || 19, attribution, className })
    .on("loading", () => { loading = 1; paint(); }).on("load", () => { loading = 0; paint(); })
    .on("tileerror", () => { errors += 1; paint(); onErr && onErr(); })
    .on("tileload", () => { ok += 1; errors = 0; paint(); onOk && onOk(); });
  const layers = { "Dark street": mk(TILE_URL, TILE_ATTRIBUTION, "tiles-dark"), "Street": mk(TILE_URL, TILE_ATTRIBUTION, ""), "Satellite": mk(SAT_URL, SAT_ATTRIBUTION, "") };
  const saved = localStorage.getItem(BASE_KEY);
  layers[layers[saved] ? saved : "Street"].addTo(map);
  layers.control = L.control.layers(layers, overlays, { position: "topright", collapsed: true }).addTo(map);
  map.on("baselayerchange", (e) => localStorage.setItem(BASE_KEY, e.name));
  return layers;
}

/** Map buttons under the zoom control: fit all cameras, reset to Pune, focus the selected camera/incident.
 *  Handlers are supplied by the page, which knows what is selected and where the cameras are. */
export function addMapTools(L, map, { fit, reset, focus }) {
  const C = L.Control.extend({
    options: { position: "topleft" },
    onAdd() {
      const box = L.DomUtil.create("div", "leaflet-bar map-tools");
      for (const [cls, text, title, fn] of [["fit", "⤢", "Fit all cameras", fit], ["pune", "⌂", "Reset to Pune", reset], ["sel", "◎", "Focus selected camera or incident", focus]]) {
        const b = L.DomUtil.create("a", `map-tool ${cls}`, box);
        b.href = "#"; b.textContent = text; b.title = title; b.setAttribute("role", "button"); b.setAttribute("aria-label", title);
        L.DomEvent.on(b, "click", (e) => { L.DomEvent.stop(e); fn(); });
      }
      L.DomEvent.disableClickPropagation(box);
      return box;
    },
  });
  return new C().addTo(map);
}
const PIN = 30, CAM = 24, SPREAD = 34;
export const SEV_HEX = { CRITICAL: "#ff5a66", HIGH: "#ff9f1c", MEDIUM: "#f2d230", LOW: "#5cf0cb" };
export const HAZARD_ORDER = ["FIRE", "SMOKE", "ROAD_ACCIDENT", "ELECTRICAL_SPARK", "PERSON_FALL"];
export const OVERLAY_KEY = "sentinel.mapOverlays";   // heatmap / coverage on-off, shared by the Overview and Locations maps
export const MAX_PINS = 5;                            // more incidents than this at one location: top 4 pins + a "+N" bubble
export const COVERAGE_M = 150;                        // illustrative camera coverage radius (m); real fields of view are not stored
export const SEV_WEIGHT = { CRITICAL: 1, HIGH: 0.75, MEDIUM: 0.5, LOW: 0.3 };
/** Saved overlay choice ({heat, cov}); both default to on. */
export function overlayPrefs() {
  let ov = {};
  try { ov = JSON.parse(localStorage.getItem(OVERLAY_KEY) || "{}") || {}; } catch { ov = {}; }
  return { heat: ov.heat !== false, cov: ov.cov !== false };
}
const CAMERA_SVG = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 8a2 2 0 012-2h2.5l1.5-2h6l1.5 2H19a2 2 0 012 2v10a2 2 0 01-2 2H5a2 2 0 01-2-2z"/><circle cx="12" cy="13" r="3.5"/></svg>';

let leafletLoading = null;
/** Load the vendored Leaflet once (script + stylesheet). Resolves to window.L. */
export function loadLeaflet() {
  if (window.L) return Promise.resolve(window.L);
  if (!leafletLoading) {
    leafletLoading = new Promise((resolve, reject) => {
      const css = document.createElement("link");
      css.rel = "stylesheet"; css.href = "/vendor/leaflet/leaflet.css"; document.head.append(css);
      const js = document.createElement("script");
      js.src = "/vendor/leaflet/leaflet.js";
      js.onload = () => (window.L ? resolve(patchLeaflet(window.L)) : reject(new Error("Leaflet did not initialise")));
      js.onerror = () => { leafletLoading = null; reject(new Error("could not load /vendor/leaflet/leaflet.js")); };
      document.head.append(js);
    });
  }
  return leafletLoading;
}

/** Leaflet focuses the map on the first mousedown (for keyboard panning) and then restores only the *window* scroll.
 *  This dashboard scrolls <body>, so focusing a map that extends below the fold scrolled the page mid-click: the
 *  mouseup landed elsewhere and the first click on any marker was lost. Focus without scrolling instead. */
function patchLeaflet(L) {
  const kb = L.Map.Keyboard && L.Map.Keyboard.prototype;
  if (kb && !kb.__sxNoScroll) {
    kb._onMouseDown = function onMouseDown() { if (!this._focused) this._map._container.focus({ preventScroll: true }); };
    kb.__sxNoScroll = true;
  }
  return L;
}

export const camState = (c) => {
  switch (c.stream_status) {   // derived by the backend; falls back to the older fields for the offline demo set
    case "LIVE": return ["online", "Live"];
    case "DEMO": return c.monitoring_job_id ? ["monitoring", "Demo · analysing"] : ["unknown", "Demo clip"];
    case "PROCESSING": return ["monitoring", "Connecting"];
    case "OFFLINE": return ["offline", "Offline"];
    case "ERROR": return ["offline", "Error"];
    default: return c.monitoring_job_id ? ["monitoring", "Monitoring"] : c.status === "ONLINE" ? ["online", "Online"]
      : c.status === "OFFLINE" || c.status === "ERROR" ? ["offline", label(c.status)] : ["unknown", "Not started"];
  }
};
/** Marker colour class for a camera: green online and normal, red active incident, yellow warning, grey offline. */
export function camMarker(c, state = camState(c)[0]) {
  if (state === "offline") return "offline";
  if (c.active_incidents > 0) return "alert";
  if (c.stream_status === "PROCESSING" || c.reconnecting) return "warn";
  return "online";
}
export const isResolved = (i) => !ACTIVE.includes(i.status);
/** Where the incident came from, so seeded/demo results are never mistaken for model detections. */
export const provenance = (i) => i.source === "MANUAL" ? "Manual report" : i.is_demo ? "Demo detector (synthetic clip)" : "Model detection";

/** Popup / tooltip body: camera ID, incident ID, hazard, severity, confidence, status. Escaped. */
export function incidentTip(i) {
  return `<div class="map-pop"><b>${escapeHtml(incId(i.id))} · ${escapeHtml(label(i.incident_type))}</b>
    <div>${escapeHtml(label(i.severity))} · ${escapeHtml(label(i.status))} · confidence ${i.peak_confidence === null || i.peak_confidence === undefined ? "n/a" : fmtPct(i.peak_confidence)}</div>
    <div>${i.camera_id ? escapeHtml(camCode(i.camera_id)) : "no camera"} · ${escapeHtml(i.location_name || "unknown location")}</div>
    <div class="small muted">${escapeHtml(provenance(i))} · ${escapeHtml(relTime(i.last_detection_at))}</div></div>`;
}

export function legendHtml() {
  return `<div class="map-legend-row">${HAZARD_ORDER.map((h) => `<span>${hazardIcon(h, 13)} ${escapeHtml(label(h))}</span>`).join("")}</div>
    <div class="map-legend-row"><span><i class="lg sev-CRITICAL"></i>Critical</span><span><i class="lg sev-HIGH"></i>High</span><span><i class="lg sev-MEDIUM"></i>Medium</span><span><i class="lg sev-LOW"></i>Low</span>
    <span><i class="lg resolved"></i>Resolved (faded)</span><span><i class="lg cam-online"></i>Camera online, normal</span><span><i class="lg cam-alert"></i>Active incident</span><span><i class="lg cam-warn"></i>Warning (connecting)</span><span><i class="lg cam-offline"></i>Offline</span></div>
    <div class="map-legend-row"><span><i class="lg heat"></i>Heatmap · incident density × severity</span><span><i class="lg cov"></i>Coverage · illustrative ${COVERAGE_M} m</span>
      <span><b class="lg-more">+N</b>More incidents here (click to list)</span><span class="muted small">Toggle layers in the map's layer menu.</span></div>
    <div class="map-legend-row muted small">Cameras are <b>illustrative demo placements</b> (stored coordinates), not real CCTV installations.</div>`;
}

export class LiveMap {
  /** el: container; onSelect(incidentId), onCamera(cameraId) are called on marker clicks. */
  constructor(el, { onSelect = () => {}, onCamera = () => {} } = {}) { this.el = el; this.onSelect = onSelect; this.onCamera = onCamera; this.map = null; this.fitted = false; this.last = null; this.markers = new Map(); }

  async init() {
    const L = await loadLeaflet();
    this.map = L.map(this.el, { zoomControl: true, attributionControl: true, worldCopyJump: true }).setView(PUNE.center, PUNE.zoom);
    this.camLayer = L.layerGroup().addTo(this.map);
    this.locLayer = L.layerGroup().addTo(this.map);
    this.incLayer = L.layerGroup().addTo(this.map);
    this.resLayer = L.layerGroup().addTo(this.map);
    this.heat = createHeatLayer(L);
    this.covLayer = L.layerGroup();
    this.overlays = overlayPrefs();
    if (this.overlays.heat) this.heat.addTo(this.map);
    if (this.overlays.cov) this.covLayer.addTo(this.map);
    const named = { "Incident heatmap": "heat", "Camera coverage (illustrative)": "cov" };
    const remember = (e, on) => { const k = named[e.name]; if (k) { this.overlays[k] = on; localStorage.setItem(OVERLAY_KEY, JSON.stringify(this.overlays)); } };
    this.map.on("overlayadd", (e) => remember(e, true)).on("overlayremove", (e) => remember(e, false));
    addBaseLayers(L, this.map, { onOk: () => this.onTiles && this.onTiles(true), onErr: () => { this.tileErr = (this.tileErr || 0) + 1; if (this.onTiles) this.onTiles(false); },
      overlays: { "Demo cameras": this.camLayer, "Active incidents": this.incLayer, "Resolved incidents": this.resLayer,
        "Incident heatmap": this.heat, "Camera coverage (illustrative)": this.covLayer } });
    addMapTools(L, this.map, { fit: () => this.fitCameras(), reset: () => this.resetView(), focus: () => this.focusSelected() });
    if (window.ResizeObserver) { this.ro = new ResizeObserver(() => this.invalidate()); this.ro.observe(this.el); }
    return this;
  }

  /** Redraw markers from the data. Cheap enough to call on every poll; the map view (zoom/pan) is left alone. */
  update({ incidents, cameras, locations, selectedId = null, highlightCam = null, showResolved = false, trackCam = null }) {
    if (!this.map) return;
    const L = window.L;
    this.last = { incidents, cameras, locations };
    this.sel = { selectedId, highlightCam: highlightCam || trackCam };
    this.camLayer.clearLayers(); this.locLayer.clearLayers(); this.incLayer.clearLayers(); this.resLayer.clearLayers(); this.covLayer.clearLayers(); this.markers.clear();
    const located = locations.filter((l) => l.latitude !== null && l.latitude !== undefined && l.longitude !== null);
    const locById = new Map(located.map((l) => [l.id, l]));
    this.heat.setPoints(incidents.filter((i) => showResolved || !isResolved(i)).map((i) => { const l = locById.get(i.location_id);
      return l ? [l.latitude, l.longitude, (SEV_WEIGHT[i.severity] || 0.3) * (isResolved(i) ? 0.45 : 1)] : null; }).filter(Boolean));
    for (const l of located) {
      const at = [l.latitude, l.longitude];
      L.marker(at, { icon: L.divIcon({ className: "", iconSize: [12, 12], iconAnchor: [6, 6], html: '<div class="loc-pin"></div>' }), keyboard: false, title: l.name, zIndexOffset: -200 })
        .bindTooltip(escapeHtml(l.name), { direction: "bottom", offset: [0, 8], className: "loc-label" }).addTo(this.locLayer);
      const cams = cameras.filter((c) => c.location_id === l.id);
      cams.forEach((c, k) => {
        const a = Math.PI / 2 + (Math.PI * (k + 1)) / (cams.length + 1);
        const dx = Math.cos(a) * SPREAD, dy = Math.sin(a) * SPREAD;
        const [state, text0] = camState(c);
        const cls = camMarker(c, state), text = c.active_incidents > 0 && state !== "offline" ? `${text0} · active incident` : text0;
        const hl = highlightCam === c.id;
        L.circle(this.camLatLng(c, locations) || at, { radius: COVERAGE_M, className: `cov-ring cov-${cls}${hl ? " sel" : ""}`, interactive: false }).addTo(this.covLayer);
        const m = L.marker(at, {
          icon: L.divIcon({ className: "", iconSize: [CAM, CAM], iconAnchor: [CAM / 2 - dx, CAM / 2 - dy], html: `<div class="cam-pin cam-${cls}${hl ? " sel" : ""}" data-cam="${c.id}">${CAMERA_SVG}</div>` }),
          keyboard: true, title: `${camCode(c.id)} ${c.name} · ${text}`, zIndexOffset: 50,
        }).bindTooltip(escapeHtml(`${camCode(c.id)} · ${c.name} — ${text}`), { direction: "top", offset: [dx, dy - CAM / 2] }).on("click", () => this.onCamera(c.id)).addTo(this.camLayer);
        this.markers.set(`cam${c.id}`, m);
      });
      const incs = incidents.filter((i) => i.location_id === l.id && (showResolved || !isResolved(i)))
        .sort((a, b) => SEV_RANK[b.severity] - SEV_RANK[a.severity] || new Date(b.last_detection_at) - new Date(a.last_detection_at));
      // Crowded location: the MAX_PINS - 1 most severe pins (the selected incident always among them) plus a "+N" bubble
      // whose popup lists the rest; picking one there selects it like a pin click.
      let shown = incs, rest = [];
      if (incs.length > MAX_PINS) {
        const sel = incs.find((i) => i.id === selectedId);
        shown = incs.filter((i) => i !== sel).slice(0, sel ? MAX_PINS - 2 : MAX_PINS - 1);
        if (sel) shown.unshift(sel);
        rest = incs.filter((i) => !shown.includes(i));
        const a = Math.PI / 2, dx = Math.cos(a) * SPREAD, dy = Math.sin(a) * SPREAD;
        const sev = rest.reduce((w, i) => (SEV_RANK[i.severity] > SEV_RANK[w] ? i.severity : w), "LOW");
        const list = `<div class="map-pop more-pop"><b>${escapeHtml(l.name)}</b><div class="muted small">${incs.length} incidents here · ${rest.length} not pinned</div>
          <ul>${rest.map((i) => `<li><button type="button" data-more-inc="${i.id}"><span class="inc-dot sev-${i.severity}${isResolved(i) ? " resolved" : ""}"></span>${escapeHtml(incId(i.id))} · ${escapeHtml(label(i.incident_type))} · ${escapeHtml(label(i.severity))}${isResolved(i) ? " (resolved)" : ""}</button></li>`).join("")}</ul></div>`;
        L.marker(at, {
          icon: L.divIcon({ className: "", iconSize: [PIN, PIN], iconAnchor: [PIN / 2 - dx, PIN / 2 - dy], html: `<div class="inc-more sev-${sev}" data-more="${l.id}">+${rest.length}</div>` }),
          keyboard: true, title: `${l.name}: ${rest.length} more incident(s) — click to list`, zIndexOffset: 120,
        }).bindPopup(list, { offset: [dx, dy - PIN / 2], maxWidth: 300, className: "more-popup" })
          .on("popupopen", (e) => {
            const el = e.popup.getElement();
            if (el) el.onclick = (ev) => { const b = ev.target.closest("[data-more-inc]"); if (b) { this.map.closePopup(); this.onSelect(Number(b.dataset.moreInc)); } };
          }).addTo(this.incLayer);
      }
      const slots = rest.length ? MAX_PINS : shown.length;
      shown.forEach((i, k) => {
        const a = slots === 1 ? 0 : -Math.PI / 2 + (Math.PI * k) / (slots - 1);
        const dx = Math.cos(a) * SPREAD, dy = Math.sin(a) * SPREAD;
        const sel = selectedId === i.id;
        const m = L.marker(at, {
          icon: L.divIcon({ className: "", iconSize: [PIN, PIN], iconAnchor: [PIN / 2 - dx, PIN / 2 - dy],
            html: `<div class="inc-pin sev-${i.severity}${isResolved(i) ? " resolved" : ""}${sel ? " focus" : ""}" data-inc="${i.id}">${hazardIcon(i.incident_type, 16)}<span class="inc-tag">${escapeHtml(incId(i.id))}</span></div>` }),
          keyboard: true, title: `${incId(i.id)} ${label(i.incident_type)} ${label(i.severity)}${isResolved(i) ? " (resolved)" : ""}`, riseOnHover: true,
          zIndexOffset: 100 + (isResolved(i) ? 0 : 50) + (SEV_RANK[i.severity] || 0) * 10,
        }).bindTooltip(incidentTip(i), { direction: "top", offset: [dx, dy - PIN / 2 - 15] })
          .on("click", () => this.onSelect(i.id))
          .on("keypress", (e) => { if (e.originalEvent.key === "Enter") this.onSelect(i.id); }).addTo(isResolved(i) ? this.resLayer : this.incLayer);
        this.markers.set(`inc${i.id}`, m);
      });
    }
    if (trackCam !== null && trackCam !== undefined) {              // follow a tracked camera: keep it centred, zoom untouched
      const c = cameras.find((x) => x.id === trackCam), at = c && this.camLatLng(c, locations);
      if (at && this.map.distance(this.map.getCenter(), at) > 5) this.map.panTo(at, { animate: false });
    }
    if (!this.fitted && located.length) {
      this.fitted = true;
      this.map.fitBounds(L.latLngBounds(located.map((l) => [l.latitude, l.longitude])), { padding: [60, 60], maxZoom: 14, animate: false });
    }
  }

  /** Stored coordinates of a camera: its own, else its location's. null when neither has any. */
  camLatLng(cam, locations) {
    if (cam.latitude !== null && cam.latitude !== undefined && cam.longitude !== null) return [cam.latitude, cam.longitude];
    const loc = locations.find((l) => l.id === cam.location_id);
    return loc && loc.latitude !== null && loc.latitude !== undefined ? [loc.latitude, loc.longitude] : null;
  }

  /** Fly to a camera's stored coordinates and open its tooltip (or the tooltip of ``incident`` if given). */
  focusCamera(cam, locations, incident = null) {
    const at = this.map && this.camLatLng(cam, locations);
    if (!at) return false;
    this.map.setView(at, Math.max(this.map.getZoom(), 15), { animate: false });
    const m = (incident && this.markers.get(`inc${incident.id}`)) || this.markers.get(`cam${cam.id}`);
    if (m) m.openTooltip();
    return true;
  }

  /** Centre on an incident's stored location and open its tooltip. Returns false when it has no coordinates. */
  focus(incident, locations) {
    const loc = locations.find((l) => l.id === incident.location_id);
    if (!this.map || !loc || loc.latitude === null || loc.latitude === undefined) return false;
    this.map.setView([loc.latitude, loc.longitude], Math.max(this.map.getZoom(), 15), { animate: false });
    const m = this.markers.get(`inc${incident.id}`);
    if (m) m.openTooltip();
    return true;
  }
  /** Zoom so every camera (own coordinates, else its location's) is visible. */
  fitCameras() {
    if (!this.map || !this.last) return;
    const pts = this.last.cameras.map((c) => this.camLatLng(c, this.last.locations)).filter(Boolean);
    if (pts.length) this.map.fitBounds(window.L.latLngBounds(pts), { padding: [60, 60], maxZoom: 15, animate: false });
  }
  /** Zoom so every incident that has stored coordinates is visible; returns false when none has. */
  fitIncidents() {
    if (!this.map || !this.last) return false;
    const pts = this.last.incidents.map((i) => { const l = this.last.locations.find((x) => x.id === i.location_id); return l && l.latitude !== null && l.latitude !== undefined ? [l.latitude, l.longitude] : null; }).filter(Boolean);
    if (!pts.length) return false;
    this.map.fitBounds(window.L.latLngBounds(pts), { padding: [60, 60], maxZoom: 15, animate: false });
    return true;
  }
  resetView() { if (this.map) this.map.setView(PUNE.center, PUNE.zoom, { animate: false }); }
  /** Focus whatever is selected: an incident, else a camera. Does nothing (returns false) when nothing is selected. */
  focusSelected() {
    if (!this.map || !this.last || !this.sel) return false;
    const { incidents, cameras, locations } = this.last;
    const inc = this.sel.selectedId !== null && this.sel.selectedId !== undefined && incidents.find((i) => i.id === this.sel.selectedId);
    if (inc) { const cam = inc.camera_id && cameras.find((c) => c.id === inc.camera_id); return cam ? this.focusCamera(cam, locations, inc) : this.focus(inc, locations); }
    const cam = this.sel.highlightCam !== null && this.sel.highlightCam !== undefined && cameras.find((c) => c.id === this.sel.highlightCam);
    return cam ? this.focusCamera(cam, locations) : false;
  }
  invalidate() { if (this.map) this.map.invalidateSize(); }
  destroy() {
    if (!this.map) return;
    if (this.ro) { this.ro.disconnect(); this.ro = null; }
    const m = this.map; this.map = null; m.stop();
    if (m._animatingZoom) m.once("zoomend", () => m.remove()); else m.remove();
  }
}

/** "Report incident" dialog for the map pages. Creates a manual incident (POST /incidents, source MANUAL) and returns it, or null. */
export async function reportIncidentDialog({ locationId = null, cameraId = null } = {}) {
  const [locs, cams] = await Promise.all([api.locations().catch(() => []), api.cameras().catch(() => [])]);
  const data = await modalForm("Report incident", html`
    <div class="banner info"><div>Manual report, stored with source <b>MANUAL</b>. It is placed on the map at the chosen location or at the camera's location.</div></div>
    <div class="field"><label>Hazard</label><select name="incident_type">${options(HAZARDS, "FIRE")}</select></div>
    <div class="field"><label>Severity</label><select name="severity">${options(SEVERITIES.slice().reverse(), "HIGH")}</select></div>
    <div class="field"><label>Location</label><select name="location_id" required><option value="">Choose location…</option>${locs.map((l) => html`<option value="${l.id}" ${l.id === locationId ? "selected" : ""}>${l.name}${l.latitude === null ? " (no coordinates)" : ""}</option>`)}</select></div>
    <div class="field"><label>Camera (optional)</label><select name="camera_id"><option value="">— none —</option>${cams.map((c) => html`<option value="${c.id}" ${c.id === cameraId ? "selected" : ""}>${camCode(c.id)} · ${c.name}</option>`)}</select></div>
    <div class="field"><label>Description</label><textarea name="description" maxlength="2000"></textarea></div>`, "Create incident");
  if (!data) return null;
  try {
    const inc = await api.reportIncident({ incident_type: data.incident_type, severity: data.severity, location_id: Number(data.location_id),
      camera_id: data.camera_id ? Number(data.camera_id) : null, description: data.description || null });
    toast(`${incId(inc.id)} reported and placed on the map`, "success");
    return inc;
  } catch (err) { errorToast(err); return null; }
}

/** Incident heatmap as a Leaflet layer (no extra library): each point is a soft radial blob weighted 0..1; the summed
 *  intensity is coloured from cool cyan through yellow to red. Redrawn after every pan/zoom. ``setPoints`` replaces
 *  the data; points are [lat, lng, weight]. */
export function createHeatLayer(L, { radius = 46, minOpacity = 0.06 } = {}) {
  const ramp = (() => {                       // 256-entry RGB lookup for intensity -> colour
    const c = document.createElement("canvas"); c.width = 256; c.height = 1;
    const g = c.getContext("2d"), grad = g.createLinearGradient(0, 0, 256, 0);
    for (const [at, col] of [[0, "#0b3a5a"], [0.25, "#22c3e6"], [0.5, "#5cf0cb"], [0.68, "#f2d230"], [0.84, "#ff9f1c"], [1, "#ff3b47"]]) grad.addColorStop(at, col);
    g.fillStyle = grad; g.fillRect(0, 0, 256, 1);
    return g.getImageData(0, 0, 256, 1).data;
  })();
  const Heat = L.Layer.extend({
    initialize(points) { this._pts = points || []; },
    setPoints(points) { this._pts = points || []; if (this._map) this._draw(); return this; },
    onAdd(map) {
      this._canvas = L.DomUtil.create("canvas", "sx-heat leaflet-zoom-hide");
      map.getPanes().overlayPane.append(this._canvas);
      map.on("moveend zoomend resize viewreset", this._draw, this);
      this._draw();
    },
    onRemove(map) { map.off("moveend zoomend resize viewreset", this._draw, this); L.DomUtil.remove(this._canvas); this._canvas = null; },
    _draw() {
      const map = this._map, cv = this._canvas;
      if (!map || !cv) return;
      const size = map.getSize();
      L.DomUtil.setPosition(cv, map.containerPointToLayerPoint([0, 0]));
      cv.width = size.x; cv.height = size.y;
      const g = cv.getContext("2d", { willReadFrequently: true });
      if (!this._pts.length || !size.x || !size.y) return;
      const r = Math.round(radius * Math.min(1.6, Math.max(0.6, (map.getZoom() - 9) / 4)));   // bigger blobs when zoomed in
      for (const [lat, lng, w] of this._pts) {
        const p = map.latLngToContainerPoint([lat, lng]);
        if (p.x < -r || p.y < -r || p.x > size.x + r || p.y > size.y + r) continue;
        const grad = g.createRadialGradient(p.x, p.y, 0, p.x, p.y, r);
        grad.addColorStop(0, `rgba(0,0,0,${Math.min(1, Math.max(minOpacity, w) * 0.55)})`);
        grad.addColorStop(1, "rgba(0,0,0,0)");
        g.fillStyle = grad; g.fillRect(p.x - r, p.y - r, r * 2, r * 2);
      }
      const img = g.getImageData(0, 0, size.x, size.y), d = img.data;
      for (let i = 3; i < d.length; i += 4) {
        const a = d[i]; if (!a) continue;
        const j = a * 4; d[i - 3] = ramp[j]; d[i - 2] = ramp[j + 1]; d[i - 1] = ramp[j + 2]; d[i] = Math.min(235, 60 + a);
      }
      g.putImageData(img, 0, 0);
    },
  });
  return new Heat([]);
}
