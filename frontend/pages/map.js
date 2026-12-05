// Incident map: OpenStreetMap street map (Leaflet, vendored) with every location, its cameras and the
// active incidents placed at their camera's location (or the location chosen for a camera-less upload).
// All markers come from the API and refresh every few seconds. Street tiles need internet; without it the
// markers are still placed by their stored coordinates. Clicking an incident marker opens the incident.
import { api, session } from "../js/api.js";
import {
  $, FILTER_HAZARDS, bindHazardFilter, bySeverityThenTime, camCode, errorToast, escapeHtml, getHazardFilter,
  hazardFilterControl, hazardIcon, html, incId, label, modalForm, mount, raw, relTime, severityBadge, statusBadge, toast,
} from "../js/dashboard.js";

const TILE_URL = "https://tile.openstreetmap.org/{z}/{x}/{y}.png";
const TILE_ATTRIBUTION = '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">OpenStreetMap</a> contributors';
const PIN = 30;      // incident marker size (px)
const SPREAD = 30;   // distance between incidents that share a location (px)

let leafletLoading = null;
/** Load the vendored Leaflet once (script + stylesheet). Resolves to window.L. */
function loadLeaflet() {
  if (window.L) return Promise.resolve(window.L);
  if (!leafletLoading) {
    leafletLoading = new Promise((resolve, reject) => {
      const css = document.createElement("link");
      css.rel = "stylesheet";
      css.href = "/vendor/leaflet/leaflet.css";
      document.head.append(css);
      const js = document.createElement("script");
      js.src = "/vendor/leaflet/leaflet.js";
      js.onload = () => (window.L ? resolve(window.L) : reject(new Error("Leaflet did not initialise")));
      js.onerror = () => { leafletLoading = null; reject(new Error("could not load /vendor/leaflet/leaflet.js")); };
      document.head.append(js);
    });
  }
  return leafletLoading;
}

const sourceTag = (c) => (c.source_type === "FILE" ? "demo sample clip" : c.source_type === "WEBCAM" ? "webcam" : "RTSP stream");

function locationPopup(l, cams, incs) {
  return String(html`<div class="map-pop">
    <b>${l.name}</b><div class="muted small">${l.address || ""}</div>
    <div class="mono small" style="margin:4px 0">${l.latitude.toFixed(5)}, ${l.longitude.toFixed(5)}</div>
    ${cams.length ? html`<div class="small">${cams.map((c) => html`<div><a href="#/camera/${c.id}">${camCode(c.id)} · ${c.name}</a> <span class="badge outline">${sourceTag(c)}</span></div>`)}</div>`
      : html`<div class="muted small">No cameras at this location.</div>`}
    <div class="small" style="margin-top:4px">${incs.length ? `${incs.length} active incident(s) shown` : "No active incidents"}</div>
    <a class="small" target="_blank" rel="noopener noreferrer" href="https://www.openstreetmap.org/?mlat=${l.latitude}&mlon=${l.longitude}#map=17/${l.latitude}/${l.longitude}">Open in OpenStreetMap ↗</a>
  </div>`);
}

function incidentTip(i, approx) {
  return String(html`<div class="map-pop"><b>${incId(i.id)} · ${label(i.incident_type)}</b>${i.is_demo ? " · demo" : ""}
    <div>${i.severity} · ${i.status.replace(/_/g, " ").toLowerCase()} · risk ${i.risk_score === null ? "n/a" : Math.round(i.risk_score)}</div>
    <div class="muted small">${i.camera_id ? `${camCode(i.camera_id)} · ${i.camera_name}` : i.source_label || "manual report"} · ${relTime(i.last_detection_at)}</div>
    ${approx ? html`<div class="small" style="color:var(--medium)">Approximate position: location chosen at upload</div>` : ""}
    <div class="small">Click to open the incident</div></div>`);
}

export async function render(root, { param }) {
  const isAdmin = session.hasRole("ADMIN");
  const focusId = Number(param) || null;
  const st = { map: null, layer: null, fitted: false, sig: null, tileErrors: 0, tileOk: 0, focused: false };

  mount(root, html`<section class="card"><div class="card-head"><div><h2>Incident map</h2>
        <div class="muted small" id="map-sub">Active incidents at their camera's location · refreshes every 5 s</div></div><div class="spacer"></div>
        ${hazardFilterControl()}</div>
      <div class="map-legend">
        ${FILTER_HAZARDS.map((h) => html`<span>${raw(hazardIcon(h, 14))} ${label(h)}</span>`)}
        <span><i class="lg sev-CRITICAL"></i>Critical</span><span><i class="lg sev-HIGH"></i>High</span>
        <span><i class="lg sev-MEDIUM"></i>Medium</span><span><i class="lg sev-LOW"></i>Low</span>
        <span><i class="lg approx"></i>Approximate (upload)</span><span><i class="lg loc"></i>Location / cameras</span>
      </div>
      <div class="map-wrap"><div id="leaflet-map" class="leaflet-host" role="application" aria-label="Incident map"></div>
        <div id="map-note" class="map-note" hidden></div></div></section>
    <div class="grid cols-2">
      <section class="card"><div class="card-head"><h2 id="list-title">Active incidents</h2></div><div class="card-body flush" id="inc-list"><div class="loading">Loading…</div></div></section>
      <section class="card"><div class="card-head"><h2 id="loc-title">Locations</h2><div class="spacer"></div>
        ${isAdmin ? html`<button class="btn primary sm" id="add-loc">Add location</button>` : ""}</div>
        <div class="card-body flush table-wrap" id="loc-table"></div></section>
    </div>`);

  // ------------------------------------------------------------ map
  try {
    const L = await loadLeaflet();
    st.map = L.map($("#leaflet-map", root), { zoomControl: true, attributionControl: true, worldCopyJump: true })
      .setView([18.5, 73.85], 12);
    L.tileLayer(TILE_URL, { maxZoom: 19, attribution: TILE_ATTRIBUTION, className: "tiles-dark" })
      .on("tileerror", () => { st.tileErrors += 1; showTileNote(); })
      .on("tileload", () => { st.tileOk += 1; showTileNote(); })
      .addTo(st.map);
    st.layer = L.layerGroup().addTo(st.map);
  } catch (err) {
    $("#map-note", root).hidden = false;
    $("#map-note", root).textContent = `Map library unavailable (${err.message}); incidents are listed below.`;
  }

  function showTileNote() {
    const note = $("#map-note", root);
    if (!note) return;
    const offline = st.tileErrors > 0 && st.tileOk === 0;
    note.hidden = !offline;
    if (offline) note.textContent = "Street map tiles could not be loaded (no internet?). Markers are still placed by their stored coordinates.";
  }

  function draw(locations, cameras, incidents) {
    if (!st.map) return;
    const L = window.L;
    st.layer.clearLayers();
    const located = locations.filter((l) => l.latitude !== null && l.longitude !== null);
    for (const l of located) {
      const cams = cameras.filter((c) => c.location_id === l.id);
      const incs = incidents.filter((i) => i.location_id === l.id);
      L.marker([l.latitude, l.longitude], {
        icon: L.divIcon({ className: "", iconSize: [22, 22], iconAnchor: [11, 11],
          html: `<div class="loc-pin" title="${escapeHtml(l.name)}">${cams.length}</div>` }),
        keyboard: true, title: l.name, zIndexOffset: -100,
      }).bindPopup(locationPopup(l, cams, incs)).bindTooltip(escapeHtml(l.name), { direction: "bottom", offset: [0, 10], className: "loc-label", permanent: true })
        .addTo(st.layer);
      // incidents sharing this location are spread on a small ring around it
      incs.sort(bySeverityThenTime).forEach((i, k) => {
        const n = incs.length;
        const a = (2 * Math.PI * k) / n;  // first incident to the right of its location, others around it
        const dx = Math.cos(a) * SPREAD;
        const dy = Math.sin(a) * SPREAD;
        const approx = !i.camera_id;
        const m = L.marker([l.latitude, l.longitude], {
          icon: L.divIcon({ className: "", iconSize: [PIN, PIN], iconAnchor: [PIN / 2 - dx, PIN / 2 - dy],
            html: `<div class="inc-pin sev-${i.severity}${approx ? " approx" : ""}${i.id === focusId ? " focus" : ""}" data-inc="${i.id}">${hazardIcon(i.incident_type, 16)}<span class="inc-tag">${incId(i.id)}</span></div>` }),
          keyboard: true, title: `${incId(i.id)} ${label(i.incident_type)} ${i.severity}`, riseOnHover: true,
          zIndexOffset: 100 + ({ CRITICAL: 4, HIGH: 3, MEDIUM: 2, LOW: 1 }[i.severity] || 0) * 10,
        }).bindTooltip(incidentTip(i, approx), { direction: "top", offset: [dx, dy - PIN / 2 - 15] })  // above the id tag
          .on("click", () => { location.hash = `#/incident/${i.id}`; })
          .on("keypress", (e) => { if (e.originalEvent.key === "Enter") location.hash = `#/incident/${i.id}`; })
          .addTo(st.layer);
        if (i.id === focusId && !st.focused) {
          st.focused = true;
          st.fitted = true;
          st.map.setView([l.latitude, l.longitude], 15, { animate: false });
          st.tipTimer = setTimeout(() => { if (st.map) m.openTooltip(); }, 300);
        }
      });
    }
    if (!st.fitted && located.length) {
      st.fitted = true;
      st.map.fitBounds(L.latLngBounds(located.map((l) => [l.latitude, l.longitude])), { padding: [60, 60], maxZoom: 15, animate: false });
    }
  }

  function renderList(locations, incidents, total) {
    const hz = getHazardFilter();
    const onMap = (i) => i.location_id && locations.some((l) => l.id === i.location_id && l.latitude !== null);
    $("#list-title", root).innerHTML = String(html`Active incidents<span class="muted small" style="font-weight:400"> · ${incidents.length}${hz ? ` ${label(hz).toLowerCase()}` : ""}${total !== incidents.length ? ` of ${total}` : ""}</span>`);
    $("#inc-list", root).innerHTML = String(incidents.length ? html`<ul class="map-list">${incidents.slice().sort(bySeverityThenTime).map((i) => html`<li>
        <span class="inc-pin sm sev-${i.severity}${i.camera_id ? "" : " approx"}">${raw(hazardIcon(i.incident_type, 13))}</span>
        <a href="#/incident/${i.id}">${incId(i.id)}</a><span>${label(i.incident_type)}</span>${severityBadge(i.severity)}${statusBadge(i.status)}
        <span class="muted small">${i.location_name || "no location"}${i.location_name && !i.camera_id ? " (approximate)" : ""}</span>
        ${onMap(i) ? html`<a class="small" href="#/map/${i.id}" data-focus="${i.id}">locate</a>` : html`<span class="muted small">not on map</span>`}</li>`)}</ul>`
      : html`<div class="empty">${hz ? `No active ${label(hz).toLowerCase()} incidents.` : "No active incidents. Start a camera on Live Monitoring to run detection."}</div>`);
  }

  function renderLocations(locations, cameras) {
    $("#loc-title", root).textContent = `Locations (${locations.length})`;
    $("#loc-table", root).innerHTML = String(html`<table><thead><tr><th>Name</th><th>Cameras</th><th>Coordinates</th><th>Active</th></tr></thead><tbody>
      ${locations.length ? locations.map((l) => {
        const cams = cameras.filter((c) => c.location_id === l.id);
        return html`<tr><td><b>${l.name}</b><div class="muted small">${l.address || ""}</div></td>
          <td class="small">${cams.length ? cams.map((c) => html`<div>${camCode(c.id)} · ${c.name} <span class="muted">(${sourceTag(c)})</span></div>`) : html`<span class="muted">none</span>`}</td>
          <td class="mono small">${l.latitude !== null ? `${l.latitude.toFixed(4)}, ${l.longitude.toFixed(4)}` : "—"}</td>
          <td>${l.active_incidents ? html`<span class="badge bad">${l.active_incidents}</span>` : html`<span class="muted">0</span>`}</td></tr>`;
      }) : html`<tr><td colspan="4" class="empty">No locations yet.</td></tr>`}</tbody></table>`);
  }

  // ------------------------------------------------------------ data loop
  async function refresh() {
    const hz = getHazardFilter();
    const [locations, cameras, active] = await Promise.all([
      api.locations(), api.cameras(), api.incidents({ active_only: true, page_size: 100 }),
    ]);
    const incidents = active.items.filter((i) => !hz || i.incident_type === hz);
    const sig = JSON.stringify([hz, locations.map((l) => [l.id, l.latitude, l.longitude, l.name]),
      cameras.map((c) => [c.id, c.location_id, c.name]),
      incidents.map((i) => [i.id, i.severity, i.status, i.location_id, i.risk_score, i.last_detection_at])]);
    if (sig === st.sig) return;
    st.sig = sig;
    draw(locations, cameras, incidents);
    renderList(locations, incidents, active.items.length);
    renderLocations(locations, cameras);
    $("#map-sub", root).textContent = `${incidents.length} active incident(s)${hz ? ` · ${label(hz).toLowerCase()} only` : ""} · ${locations.length} location(s) · refreshes every 5 s`;
  }

  root.addEventListener("click", async (e) => {
    if (e.target.closest("#add-loc")) {
      const d = await modalForm("Add location", html`
        <div class="field"><label>Name</label><input name="name" required maxlength="120"></div>
        <div class="field"><label>Address</label><input name="address" maxlength="255"></div>
        <div class="form-grid"><div class="field"><label>Latitude</label><input name="latitude" type="number" step="any" min="-90" max="90"></div>
        <div class="field"><label>Longitude</label><input name="longitude" type="number" step="any" min="-180" max="180"></div></div>`, "Create");
      if (!d) return;
      try {
        await api.createLocation({ name: d.name, address: d.address || null,
          latitude: d.latitude === "" ? null : Number(d.latitude), longitude: d.longitude === "" ? null : Number(d.longitude) });
        toast("Location created", "success");
        st.fitted = false;
        st.sig = null;
        await refresh();
      } catch (err) { errorToast(err); }
    }
  });

  const unbindHz = bindHazardFilter(root, () => { st.sig = null; refresh().catch(errorToast); });
  await refresh();
  const t = setInterval(() => refresh().catch(() => {}), 5000);
  return () => {
    clearInterval(t); clearTimeout(st.tipTimer); unbindHz();
    // Leaflet 1.9 finishes a zoom animation in a timer that reads the map panes; removing the map
    // while a zoom is animating makes that timer fail ("_leaflet_pos" of undefined). The page is
    // already detached here, so let a running zoom finish (zoomend) and remove the map after it.
    if (st.map) {
      const m = st.map;
      st.map = null;
      m.stop();
      if (m._animatingZoom) m.once("zoomend", () => m.remove()); else m.remove();
    }
  };
}
