// Google Maps JavaScript API implementation of the dashboard map. It exposes the same interface as mapkit.LiveMap
// (init, update, focusCamera, focus, fitCameras, resetView, focusSelected, invalidate, destroy) so the dashboard can use
// either. Everything drawn comes from backend data passed to update(); marker coordinates are the cameras' stored ones.
// The API key comes from the backend (GET /map-config <- GOOGLE_MAPS_API_KEY); nothing is hardcoded here.
import { api } from "./api.js";
import { camCode, escapeHtml, hazardIcon, incId, label, relTime, fmtPct, SEV_RANK } from "./dashboard.js";
import { camState, isResolved, provenance, SEV_HEX, PUNE } from "./mapkit.js";

const CAM_HEX = { monitoring: "#4cc3ff", online: "#5cf0cb", offline: "#ff5a66", unknown: "#8a96ad" };

const AUTH_MSG = "Google rejected the API key (invalid key, Maps JavaScript API not enabled, billing not set up, or this site's URL is not an allowed HTTP referrer)";
let loading = null;
/** Load the Google Maps JS API once. Rejects with a readable Error on network failure, bad key or timeout. */
export function loadGoogleMaps(key) {
  if (window.google && window.google.maps && window.google.maps.Map && window.google.maps.marker) return Promise.resolve(window.google.maps);
  if (!loading) {
    loading = new Promise((resolve, reject) => {
      const fail = (msg) => { loading = null; reject(new Error(msg)); };
      const timer = setTimeout(() => fail("Google Maps did not load within 15 s (network blocked, or the key is not allowed for this site)"), 15000);
      // Google calls gm_authFailure after the script has loaded, so tell the page too (it falls back and explains).
      window.gm_authFailure = () => { clearTimeout(timer); window.__gmAuthFailed = true; const msg = AUTH_MSG; if (window.__sxOnGmAuthFail) window.__sxOnGmAuthFail(msg); fail(msg); };
      window.__sxGmapsReady = async () => {
        try { await Promise.all(["core", "maps", "marker"].map((l) => window.google.maps.importLibrary(l))); clearTimeout(timer); resolve(window.google.maps); }
        catch (e) { clearTimeout(timer); fail(`Google Maps libraries failed to load: ${e.message}`); }
      };
      const s = document.createElement("script");
      s.src = `https://maps.googleapis.com/maps/api/js?key=${encodeURIComponent(key)}&callback=__sxGmapsReady&loading=async&v=weekly`;
      s.async = true;
      s.onerror = () => { clearTimeout(timer); fail("could not reach maps.googleapis.com"); };
      document.head.append(s);
    });
  }
  return loading;
}

/** Marker content for AdvancedMarkerElement. It anchors the content's bottom-centre on the coordinate, so shift the SVG:
 *  (cx, cy) is the pixel of the SVG that should sit at the coordinate, (ox, oy) an extra offset in px. */
const markerEl = (svg, h, cx, cy, ox = 0, oy = 0, w = 72) => {
  const d = document.createElement("div");
  d.className = "gm-marker"; d.innerHTML = svg;
  d.style.cssText = `width:${w}px;height:${h}px;transform:translate(${ox + (w / 2 - cx)}px,${oy + (h - cy)}px);cursor:pointer`;
  return d;
};
const glyph = (hazard, x, y, size) => {                      // the dashboard's hazard icon paths, white, placed inside our own SVG
  const inner = hazardIcon(hazard, 24).replace(/^.*?aria-hidden="true">/, "").replace(/<\/svg>$/, "");
  const k = size / 24;
  return `<g transform="translate(${x} ${y}) scale(${k})" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${inner}</g>`;
};
const pill = (cx, y, text) => `<rect x="${cx - 32}" y="${y}" width="64" height="14" rx="7" fill="#0b1020" fill-opacity="0.85" stroke="#2a3552"/><text x="${cx}" y="${y + 10.5}" text-anchor="middle" font-family="Arial,sans-serif" font-size="9.5" font-weight="700" fill="#e6edf7">${escapeHtml(text)}</text>`;

/** Camera marker: dark disc, ring colour = camera state, the camera's hazard scenario icon, active-incident badge, ID pill. */
export function cameraIconSvg(cam, state, active, sevColor, selected) {
  const ring = CAM_HEX[state] || CAM_HEX.unknown;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="72" height="62" viewBox="0 0 72 62">
    ${selected ? `<circle cx="36" cy="24" r="23" fill="none" stroke="#fff" stroke-width="2" stroke-dasharray="4 3"/>` : ""}
    <circle cx="36" cy="24" r="19" fill="#0b1020" stroke="${ring}" stroke-width="3"/>
    ${glyph(cam.scenario || "", 26, 14, 20)}
    ${active > 0 ? `<circle cx="53" cy="9" r="8" fill="${sevColor}" stroke="#0b1020" stroke-width="2"/><text x="53" y="12.5" text-anchor="middle" font-family="Arial,sans-serif" font-size="10" font-weight="800" fill="#0b1020">${active}</text>` : ""}
    ${pill(36, 46, camCode(cam.id))}</svg>`;
}
/** Incident marker: severity-coloured disc with the hazard icon and the incident ID. Faded when resolved. */
export function incidentIconSvg(inc, selected) {
  const col = SEV_HEX[inc.severity] || "#8a96ad", res = isResolved(inc);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="72" height="58" viewBox="0 0 72 58" opacity="${res ? 0.5 : 1}">
    ${selected ? `<circle cx="36" cy="22" r="21" fill="none" stroke="#fff" stroke-width="2.5"/>` : ""}
    <circle cx="36" cy="22" r="17" fill="${col}" stroke="#0b1020" stroke-width="2.5"/>
    ${glyph(inc.incident_type, 27, 13, 18).replace('stroke="#fff"', 'stroke="#0b1020"')}
    ${pill(36, 42, incId(inc.id))}</svg>`;
}

export class GoogleLiveMap {
  /** onSelect(incidentId), onCamera(cameraId), onAction(kind, id) with kind "viewcam" | "ack" | "resolve". */
  constructor(el, { apiKey, mapId = "", onSelect = () => {}, onCamera = () => {}, onAction = () => {}, canAct = false } = {}) {
    Object.assign(this, { el, apiKey, mapId, onSelect, onCamera, onAction, canAct });
    this.map = null; this.fitted = false; this.last = null; this.sel = null; this.markers = new Map();
    this.show = { cams: true, incs: true }; this.camFilter = "ALL"; this.openKey = null;
  }

  async init() {
    const g = await loadGoogleMaps(this.apiKey);
    this.g = g;
    this.map = new g.Map(this.el, {
      mapId: this.mapId || "DEMO_MAP_ID", colorScheme: g.ColorScheme ? g.ColorScheme.DARK : undefined,
      center: { lat: PUNE.center[0], lng: PUNE.center[1] }, zoom: PUNE.zoom, mapTypeId: "roadmap",
      mapTypeControl: false, streetViewControl: true, fullscreenControl: false, zoomControl: true, clickableIcons: false, gestureHandling: "greedy",
    });
    this.info = new g.InfoWindow({ maxWidth: 320 });
    this.info.addListener("closeclick", () => { this.openKey = null; });
    this.buildToolbar();
    return this;
  }

  buildToolbar() {
    const bar = document.createElement("div");
    bar.className = "gm-toolbar"; bar.setAttribute("role", "toolbar"); bar.setAttribute("aria-label", "Map tools");
    bar.innerHTML = `<button type="button" data-t="roadmap" class="on" title="Roadmap view">Roadmap</button><button type="button" data-t="satellite" title="Satellite view">Satellite</button><button type="button" data-t="hybrid" title="Hybrid: satellite with street names">Hybrid</button><span class="sep"></span>
      <button type="button" data-t="fit" title="Fit all cameras">Fit cameras</button><button type="button" data-t="active" title="Zoom to active incidents">Active incidents</button>
      <button type="button" data-t="pune" title="Reset to Pune">Pune</button><button type="button" data-t="sel" title="Focus selected camera or incident">Focus selected</button><span class="sep"></span>
      <button type="button" data-t="cams" class="on" aria-pressed="true" title="Show/hide camera markers">Cameras</button><button type="button" data-t="incs" class="on" aria-pressed="true" title="Show/hide incident markers">Incidents</button>
      <select data-t="camstatus" aria-label="Camera status filter"><option value="ALL">All cameras</option><option value="online">Online</option><option value="monitoring">Monitoring</option><option value="offline">Offline</option><option value="unknown">Not started</option></select>`;
    this.el.parentElement.append(bar); this.bar = bar;
    bar.addEventListener("click", (e) => {
      const b = e.target.closest("button[data-t]"); if (!b) return;
      const t = b.dataset.t;
      if (t === "roadmap" || t === "satellite" || t === "hybrid") {
        this.map.setMapTypeId(t);
        bar.querySelectorAll('[data-t="roadmap"],[data-t="satellite"],[data-t="hybrid"]').forEach((x) => x.classList.toggle("on", x === b));
      } else if (t === "fit") this.fitCameras();
      else if (t === "active") this.fitActive();
      else if (t === "pune") this.resetView();
      else if (t === "sel") this.focusSelected();
      else if (t === "cams" || t === "incs") {
        this.show[t] = !this.show[t]; b.classList.toggle("on", this.show[t]); b.setAttribute("aria-pressed", String(this.show[t]));
        this.redraw();
      }
    });
    bar.querySelector('[data-t="camstatus"]').addEventListener("change", (e) => { this.camFilter = e.target.value; this.redraw(); });
  }

  /** Stored coordinates of a camera: its own, else its location's. null when neither has any. */
  camLatLng(cam, locations) {
    if (cam.latitude !== null && cam.latitude !== undefined && cam.longitude !== null && cam.longitude !== undefined) return { lat: cam.latitude, lng: cam.longitude };
    const loc = locations.find((l) => l.id === cam.location_id);
    return loc && loc.latitude !== null && loc.latitude !== undefined ? { lat: loc.latitude, lng: loc.longitude } : null;
  }

  update({ incidents, cameras, locations, selectedId = null, highlightCam = null, trackCam = null }) {
    if (!this.map) return;
    this.last = { incidents, cameras, locations, selectedId, highlightCam, trackCam };
    this.sel = { selectedId, highlightCam: highlightCam || trackCam };
    this.redraw();
    if (trackCam !== null && trackCam !== undefined) {
      const c = cameras.find((x) => x.id === trackCam), at = c && this.camLatLng(c, locations);
      if (at) { const m = this.map.getCenter(); if (Math.abs(m.lat() - at.lat) + Math.abs(m.lng() - at.lng) > 1e-5) this.map.panTo(at); }
    }
    if (!this.fitted) { const pts = this.allPoints(); if (pts.length) { this.fitted = true; this.fitPoints(pts, 14); } }
  }

  /** Diff the markers: create new ones, restyle changed ones, drop stale ones. Cheap enough for every poll. */
  redraw() {
    if (!this.last) return;
    const g = this.g, { incidents, cameras, locations, selectedId, highlightCam } = this.last;
    const want = new Map();
    const perCam = new Map();
    for (const i of incidents) { if (i.camera_id) perCam.set(i.camera_id, [...(perCam.get(i.camera_id) || []), i]); }
    if (this.show.cams) {
      for (const c of cameras) {
        const at = this.camLatLng(c, locations); if (!at) continue;
        const [state, text] = camState(c);
        if (this.camFilter !== "ALL" && state !== this.camFilter) continue;
        const act = incidents.filter((i) => i.camera_id === c.id && !isResolved(i)).sort((a, b) => SEV_RANK[b.severity] - SEV_RANK[a.severity]);
        const hl = highlightCam === c.id;
        const sig = [state, act.length, act[0] && act[0].severity, hl, c.scenario, c.latitude, c.longitude].join("|");
        want.set(`cam${c.id}`, { sig, kind: "cam", id: c.id, pos: at, title: `${camCode(c.id)} ${c.name} · ${text} (demo camera)`, z: 50,
          el: () => markerEl(cameraIconSvg(c, state, act.length, SEV_HEX[act[0] && act[0].severity] || "#8a96ad", hl), 62, 36, 24) });
      }
    }
    if (this.show.incs) {
      for (const i of incidents) {
        const cam = i.camera_id && cameras.find((c) => c.id === i.camera_id);
        const at = (cam && this.camLatLng(cam, locations)) || (() => { const l = locations.find((x) => x.id === i.location_id); return l && l.latitude !== null && l.latitude !== undefined ? { lat: l.latitude, lng: l.longitude } : null; })();
        if (!at) continue;
        const sibs = (perCam.get(i.camera_id) || [i]), k = Math.max(0, sibs.indexOf(i));
        const dx = 34 + k * 30, dy = 30;                       // sits up-right of its camera; further incidents of the same camera step right
        const sel = selectedId === i.id;
        const sig = [i.severity, i.status, i.incident_type, sel, k].join("|");
        want.set(`inc${i.id}`, { sig, kind: "inc", id: i.id, pos: at, title: `${incId(i.id)} ${label(i.incident_type)} ${label(i.severity)}${isResolved(i) ? " (resolved)" : ""}`, z: 100 + (isResolved(i) ? 0 : 50) + (SEV_RANK[i.severity] || 0) * 10 + (sel ? 500 : 0),
          el: () => markerEl(incidentIconSvg(i, sel), 58, 36, 22, dx, -dy) });
      }
    }
    for (const [key, m] of [...this.markers]) if (!want.has(key)) { m.marker.map = null; this.markers.delete(key); }
    for (const [key, w] of want) {
      const cur = this.markers.get(key);
      if (cur) {
        if (cur.sig !== w.sig) { cur.marker.content = w.el(); cur.marker.zIndex = w.z; cur.sig = w.sig; }
        cur.marker.position = w.pos; cur.marker.title = w.title;
        continue;
      }
      const marker = new g.marker.AdvancedMarkerElement({ map: this.map, position: w.pos, content: w.el(), title: w.title, zIndex: w.z, gmpClickable: true });
      marker.addListener("gmp-click", () => { if (w.kind === "inc") { this.onSelect(w.id); this.openIncident(w.id); } else { this.onCamera(w.id); this.openCamera(w.id); } });
      this.markers.set(key, { marker, sig: w.sig, kind: w.kind, id: w.id });
    }
    this.refreshInfo();
  }

  // ---- information panels (InfoWindow). Content is built from escaped backend values only.
  cameraHtml(c) {
    const { incidents, locations } = this.last, [, text] = camState(c);
    const loc = locations.find((l) => l.id === c.location_id), act = incidents.filter((i) => i.camera_id === c.id && !isResolved(i));
    const src = api.cameraVideoSrc(c), at = this.camLatLng(c, locations);
    return `<div class="gm-pop"><div class="gm-h"><b>${escapeHtml(camCode(c.id))} · ${escapeHtml(c.name)}</b><span class="gm-tag">Demo camera</span></div>
      ${src ? `<video class="gm-vid" src="${escapeHtml(src)}" muted loop playsinline autoplay preload="metadata"></video>` : `<div class="gm-novid">No video source</div>`}
      <dl><dt>Location</dt><dd>${escapeHtml(loc ? loc.name : c.address || "unknown")}</dd>
      <dt>Coordinates</dt><dd>${at ? `${at.lat.toFixed(5)}, ${at.lng.toFixed(5)}` : "not stored"}</dd>
      <dt>Status</dt><dd>${escapeHtml(text)}</dd><dt>Detection</dt><dd>${escapeHtml(c.detection_status || "n/a")}</dd>
      <dt>Hazard</dt><dd>${escapeHtml(label(c.scenario || "n/a"))}</dd><dt>Active incidents</dt><dd>${act.length}</dd></dl>
      <div class="small muted">Illustrative demo placement, not a claim that CCTV exists here. Prerecorded clip, not live.</div>
      <div class="gm-actions"><button type="button" data-a="viewcam" data-id="${c.id}">View Camera</button></div></div>`;
  }
  incidentHtml(i) {
    const cam = i.camera_id && this.last.cameras.find((c) => c.id === i.camera_id);
    const open = !isResolved(i);
    return `<div class="gm-pop"><div class="gm-h"><b>${escapeHtml(incId(i.id))} · ${escapeHtml(label(i.incident_type))}</b><span class="gm-sev sev-${escapeHtml(i.severity)}">${escapeHtml(label(i.severity))}</span></div>
      <dl><dt>Status</dt><dd>${escapeHtml(label(i.status))}</dd><dt>Confidence</dt><dd>${i.peak_confidence === null || i.peak_confidence === undefined ? "n/a" : fmtPct(i.peak_confidence)}</dd>
      <dt>Camera</dt><dd>${escapeHtml(i.camera_id ? camCode(i.camera_id) : "none")}${cam ? ` · ${escapeHtml(cam.name)}` : ""}</dd><dt>Location</dt><dd>${escapeHtml(i.location_name || "unknown")}</dd>
      <dt>Last detection</dt><dd>${escapeHtml(relTime(i.last_detection_at))}</dd><dt>Source</dt><dd>${escapeHtml(provenance(i))}</dd></dl>
      <div class="gm-actions">${i.camera_id ? `<button type="button" data-a="viewcam" data-id="${i.camera_id}">View Camera</button>` : ""}
      ${this.canAct ? `<button type="button" data-a="ack" data-id="${i.id}" ${!["OPEN", "UNDER_REVIEW"].includes(i.status) ? "disabled" : ""}>Acknowledge</button><button type="button" data-a="resolve" data-id="${i.id}" ${open ? "" : "disabled"}>Resolve</button>` : ""}</div></div>`;
  }
  openAt(key, pos, content, offsetY) {
    const el = document.createElement("div"); el.innerHTML = content;
    el.addEventListener("click", (e) => { const b = e.target.closest("button[data-a]"); if (b && !b.disabled) this.onAction(b.dataset.a, Number(b.dataset.id)); });
    this.openKey = key; this.openSig = content;
    this.info.setContent(el); this.info.setPosition(pos); this.info.setOptions({ pixelOffset: new this.g.Size(0, offsetY) }); this.info.open({ map: this.map, shouldFocus: false });
  }
  openCamera(id) {
    const c = this.last && this.last.cameras.find((x) => x.id === id), at = c && this.camLatLng(c, this.last.locations);
    if (c && at) this.openAt(`cam${id}`, at, this.cameraHtml(c), -34);
  }
  openIncident(id) {
    const i = this.last && this.last.incidents.find((x) => x.id === id); if (!i) return;
    const cam = i.camera_id && this.last.cameras.find((c) => c.id === i.camera_id);
    const at = (cam && this.camLatLng(cam, this.last.locations)) || (() => { const l = this.last.locations.find((x) => x.id === i.location_id); return l && l.latitude !== null && l.latitude !== undefined ? { lat: l.latitude, lng: l.longitude } : null; })();
    if (at) this.openAt(`inc${id}`, at, this.incidentHtml(i), -62);
  }
  /** Re-render an open panel when its data changed (e.g. acknowledged), without restarting an unchanged camera video. */
  refreshInfo() {
    if (!this.openKey) return;
    const id = Number(this.openKey.slice(3)), isCam = this.openKey.startsWith("cam");
    const item = isCam ? this.last.cameras.find((c) => c.id === id) : this.last.incidents.find((i) => i.id === id);
    if (!item) { this.info.close(); this.openKey = null; return; }
    const html = isCam ? this.cameraHtml(item) : this.incidentHtml(item);
    if (html !== this.openSig) { isCam ? this.openCamera(id) : this.openIncident(id); }
  }

  // ---- camera movement
  allPoints() { return this.last ? this.last.cameras.map((c) => this.camLatLng(c, this.last.locations)).filter(Boolean) : []; }
  fitPoints(pts, maxZoom) {
    const b = new this.g.LatLngBounds(); pts.forEach((p) => b.extend(p));
    this.map.fitBounds(b, 70);
    this.g.event.addListenerOnce(this.map, "idle", () => { if (this.map.getZoom() > maxZoom) this.map.setZoom(maxZoom); });
  }
  fitCameras() { const pts = this.allPoints(); if (pts.length) this.fitPoints(pts, 15); }
  fitIncidents() {
    if (!this.last) return false;
    const pts = this.last.incidents.map((i) => { const l = this.last.locations.find((x) => x.id === i.location_id); return l && l.latitude !== null && l.latitude !== undefined ? { lat: l.latitude, lng: l.longitude } : null; }).filter(Boolean);
    if (!pts.length) return false;
    this.fitPoints(pts, 15); return true;
  }
  /** Zoom to the cameras that have an active incident. */
  fitActive() {
    if (!this.last) return false;
    const { incidents, cameras, locations } = this.last;
    const pts = incidents.filter((i) => !isResolved(i)).map((i) => { const c = cameras.find((x) => x.id === i.camera_id); return c && this.camLatLng(c, locations); }).filter(Boolean);
    if (!pts.length) return false;
    this.fitPoints(pts, 15); return true;
  }
  resetView() { if (this.map) { this.map.panTo({ lat: PUNE.center[0], lng: PUNE.center[1] }); this.map.setZoom(PUNE.zoom); } }
  moveTo(at) { this.map.panTo(at); if (this.map.getZoom() < 15) this.map.setZoom(15); }
  focusCamera(cam, locations, incident = null) {
    const at = this.map && this.camLatLng(cam, locations);
    if (!at) return false;
    this.moveTo(at);
    if (incident) this.openIncident(incident.id); else this.openCamera(cam.id);
    return true;
  }
  focus(incident, locations) {
    const loc = locations.find((l) => l.id === incident.location_id);
    if (!this.map || !loc || loc.latitude === null || loc.latitude === undefined) return false;
    this.moveTo({ lat: loc.latitude, lng: loc.longitude }); this.openIncident(incident.id);
    return true;
  }
  focusSelected() {
    if (!this.map || !this.last || !this.sel) return false;
    const { incidents, cameras, locations } = this.last;
    const inc = this.sel.selectedId !== null && this.sel.selectedId !== undefined && incidents.find((i) => i.id === this.sel.selectedId);
    if (inc) { const cam = inc.camera_id && cameras.find((c) => c.id === inc.camera_id); return cam ? this.focusCamera(cam, locations, inc) : this.focus(inc, locations); }
    const cam = this.sel.highlightCam !== null && this.sel.highlightCam !== undefined && cameras.find((c) => c.id === this.sel.highlightCam);
    return cam ? this.focusCamera(cam, locations) : false;
  }
  invalidate() { if (this.map) this.g.event.trigger(this.map, "resize"); }
  destroy() {
    if (!this.map) return;
    for (const m of this.markers.values()) m.marker.map = null;
    this.markers.clear(); this.info.close(); this.g.event.clearInstanceListeners(this.map);
    if (this.bar) this.bar.remove();
    this.map = null; this.el.innerHTML = "";
  }
}
