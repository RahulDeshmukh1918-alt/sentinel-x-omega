// "Add / edit location" dialog with a map: search an address, click the map or drag the pin to set the coordinates,
// or use the browser's own position. The latitude/longitude fields stay editable and move the pin when typed in.
//
// Address search and reverse lookup use OpenStreetMap's public Nominatim service, called from the browser only when the
// operator searches or places the pin (never per keystroke), which keeps within its usage policy
// (https://operations.osmfoundation.org/policies/nominatim/). Nothing is sent when the map is not used.
import { api } from "./api.js";
import { $, errorToast, escapeHtml, html, toast } from "./dashboard.js";
import { addBaseLayers, loadLeaflet, PUNE } from "./mapkit.js";

const NOMINATIM = "https://nominatim.openstreetmap.org";
const fix = (n) => Math.round(n * 1e6) / 1e6;
let lastGeo = 0;
/** Nominatim allows one request per second: wait out the gap instead of firing a second request inside it. */
async function geocode(path) {
  const wait = lastGeo + 1100 - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastGeo = Date.now();
  const res = await fetch(`${NOMINATIM}${path}`, { headers: { Accept: "application/json" } });
  if (!res.ok) throw new Error(`address lookup failed (HTTP ${res.status})`);
  return res.json();
}

/** Opens the dialog. ``loc`` (optional) is an existing location to edit. Resolves to the saved location, or null. */
export function locationDialog({ loc = null, others = [] } = {}) {
  return new Promise((resolve) => {
    const editing = Boolean(loc);
    const back = document.createElement("div");
    back.className = "modal-back";
    back.innerHTML = String(html`<div class="modal modal-wide" role="dialog" aria-modal="true" aria-label="${editing ? "Edit location" : "Add location"}">
      <div class="card-head"><h2>${editing ? `Edit location · ${loc.name}` : "Add location"}</h2></div>
      <form class="card-body lp-form" novalidate>
        <div class="form-grid"><div class="field"><label>Name</label><input name="name" required maxlength="120" value="${loc ? loc.name : ""}"></div>
          <div class="field"><label>Address</label><input name="address" maxlength="255" value="${loc && loc.address ? loc.address : ""}"></div></div>
        <div class="lp-search" role="search"><input type="search" id="lp-q" placeholder="Search a place or address, e.g. Shivajinagar, Pune" aria-label="Search address">
          <button type="button" class="btn sm" id="lp-go">Search</button>
          <button type="button" class="btn sm ghost" id="lp-me" title="Use this device's location">◎ My location</button></div>
        <ul class="lp-results" id="lp-results" hidden></ul>
        <div class="lp-map-wrap"><div id="lp-map" class="lp-map" role="application" aria-label="Pick the location on the map"></div>
          <div class="lp-hint" id="lp-hint">Click the map to place the pin, or drag it.</div></div>
        <div class="form-grid"><div class="field"><label>Latitude</label><input name="latitude" id="lp-lat" type="number" step="any" min="-90" max="90" value="${loc && loc.latitude !== null ? loc.latitude : ""}"></div>
          <div class="field"><label>Longitude</label><input name="longitude" id="lp-lng" type="number" step="any" min="-180" max="180" value="${loc && loc.longitude !== null ? loc.longitude : ""}"></div></div>
        <div class="muted small">Address search: © OpenStreetMap contributors (Nominatim). Coordinates are what the map pins use; the address is a label.</div>
        <div class="field-error" id="lp-err" role="alert" hidden></div>
        <div class="btn-row" style="justify-content:flex-end">
          ${editing && loc.latitude !== null ? html`<button type="button" class="btn ghost" id="lp-clear" title="Remove the coordinates; the location leaves the map">Clear position</button>` : ""}
          <span class="spacer"></span>
          <button type="button" class="btn ghost" data-cancel>Cancel</button>
          <button class="btn primary" type="submit">${editing ? "Save" : "Create"}</button></div>
      </form></div>`);
    document.body.append(back);
    const form = $("form", back), latEl = $("#lp-lat", back), lngEl = $("#lp-lng", back), addrEl = $('[name="address"]', back);
    const results = $("#lp-results", back), hint = $("#lp-hint", back), errEl = $("#lp-err", back);
    let map = null, pin = null, addrAuto = !addrEl.value, closed = false;

    const close = (val) => {
      if (closed) return; closed = true;
      document.removeEventListener("keydown", onKey);
      if (map) { map.stop(); map.remove(); map = null; }
      back.remove(); resolve(val);
    };
    const onKey = (e) => { if (e.key === "Escape") close(null); };
    document.addEventListener("keydown", onKey);
    back.addEventListener("click", (e) => { if (e.target === back || e.target.closest("[data-cancel]")) close(null); });
    addrEl.addEventListener("input", () => { addrAuto = !addrEl.value; });

    const showErr = (msg) => { errEl.hidden = !msg; errEl.textContent = msg || ""; };
    const coords = () => {
      const la = latEl.value.trim(), ln = lngEl.value.trim();
      if (!la && !ln) return null;
      const lat = Number(la), lng = Number(ln);
      return la && ln && Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 ? [lat, lng] : undefined;
    };

    async function fillAddress(lat, lng) {
      if (!addrAuto) return;                       // never overwrite an address the operator typed
      try {
        const r = await geocode(`/reverse?format=jsonv2&zoom=17&lat=${lat}&lon=${lng}`);
        if (addrAuto && r && r.display_name && !closed) addrEl.value = r.display_name.slice(0, 255);
      } catch { /* the address is optional; the coordinates are already set */ }
    }
    /** Put the pin at [lat, lng], update the fields, optionally look up the address and pan there. */
    function place(lat, lng, { lookup = true, pan = false, zoom = null } = {}) {
      lat = fix(lat); lng = fix(((lng + 540) % 360) - 180);   // wrap world copies back into -180..180
      latEl.value = lat; lngEl.value = lng; showErr("");
      hint.textContent = `Pin at ${lat.toFixed(5)}, ${lng.toFixed(5)} — drag it to adjust.`;
      if (map) {
        if (!pin) pin = window.L.marker([lat, lng], { draggable: true, autoPan: true, keyboard: true, title: "Location pin (drag to move)",
          icon: window.L.divIcon({ className: "", iconSize: [26, 36], iconAnchor: [13, 34], html: '<div class="lp-pin"></div>' }) })
          .on("dragend", (e) => { const p = e.target.getLatLng(); place(p.lat, p.lng); }).addTo(map);
        else pin.setLatLng([lat, lng]);
        if (pan) map.setView([lat, lng], zoom || Math.max(map.getZoom(), 16), { animate: true });
      }
      if (lookup) fillAddress(lat, lng);
    }

    // typed coordinates move the pin
    for (const el of [latEl, lngEl]) el.addEventListener("change", () => {
      const c = coords();
      if (c) place(c[0], c[1], { lookup: false, pan: true });
      else if (c === undefined) showErr("Latitude must be −90…90 and longitude −180…180, both filled in.");
    });

    async function search() {
      const q = $("#lp-q", back).value.trim();
      if (q.length < 3) { showErr("Type at least 3 characters to search."); return; }
      showErr(""); results.hidden = false; results.innerHTML = '<li class="muted small">Searching…</li>';
      try {
        let bias = "";
        if (map) { const b = map.getBounds(); bias = `&viewbox=${b.getWest()},${b.getNorth()},${b.getEast()},${b.getSouth()}`; }
        const hits = await geocode(`/search?format=jsonv2&limit=6&addressdetails=0${bias}&q=${encodeURIComponent(q)}`);
        if (closed) return;
        results.innerHTML = hits.length ? hits.map((h, k) => `<li><button type="button" data-hit="${k}">${escapeHtml(h.display_name)}</button></li>`).join("")
          : '<li class="muted small">No match. Try a nearby landmark or area name, or click the map.</li>';
        results.onclick = (e) => {
          const b = e.target.closest("[data-hit]"); if (!b) return;
          const h = hits[Number(b.dataset.hit)];
          addrEl.value = h.display_name.slice(0, 255); addrAuto = true;   // filled by lookup, so a later pin move may refresh it
          if (!$('[name="name"]', back).value.trim()) $('[name="name"]', back).value = h.display_name.split(",")[0].slice(0, 120);
          results.hidden = true;
          place(Number(h.lat), Number(h.lon), { lookup: false, pan: true, zoom: 17 });
        };
      } catch (err) { results.innerHTML = `<li class="muted small">${escapeHtml(err.message)}. You can still click the map.</li>`; }
    }
    $("#lp-go", back).addEventListener("click", search);
    $("#lp-q", back).addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); search(); } });
    $("#lp-me", back).addEventListener("click", () => {
      if (!navigator.geolocation) { showErr("This browser cannot share its location."); return; }
      hint.textContent = "Asking the browser for this device's location…";
      navigator.geolocation.getCurrentPosition((p) => place(p.coords.latitude, p.coords.longitude, { pan: true, zoom: 17 }),
        (e) => { showErr(`Location unavailable: ${e.message || "permission denied"}.`); hint.textContent = "Click the map to place the pin, or drag it."; },
        { enableHighAccuracy: true, timeout: 10000 });
    });
    const clr = $("#lp-clear", back);
    if (clr) clr.addEventListener("click", () => { latEl.value = ""; lngEl.value = ""; if (pin) { pin.remove(); pin = null; } hint.textContent = "Position cleared. Click the map to place the pin again."; });

    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const name = $('[name="name"]', back).value.trim();
      if (!name) { showErr("Name is required."); return; }
      const c = coords();
      if (c === undefined) { showErr("Latitude must be −90…90 and longitude −180…180, both filled in."); return; }
      const body = { name, address: addrEl.value.trim() || null, latitude: c ? c[0] : null, longitude: c ? c[1] : null };
      const btn = $('button[type="submit"]', back); btn.disabled = true;
      try {
        const saved = editing ? await api.updateLocation(loc.id, body) : await api.createLocation(body);
        toast(editing ? `${saved.name} updated` : `${saved.name} added to the map`, "success");
        close(saved);
      } catch (err) { btn.disabled = false; errorToast(err); }
    });

    // the map (if Leaflet cannot load, the dialog still works with typed coordinates)
    loadLeaflet().then((L) => {
      if (closed) return;
      const start = coords();
      map = L.map($("#lp-map", back), { zoomControl: true, attributionControl: true, worldCopyJump: true })
        .setView(start || PUNE.center, start ? 16 : PUNE.zoom);
      addBaseLayers(L, map);
      // other locations as faint reference dots, so a new one is placed relative to what exists
      for (const o of others) if (o.latitude !== null && o.latitude !== undefined && (!loc || o.id !== loc.id)) {
        L.circleMarker([o.latitude, o.longitude], { radius: 5, color: "#22c3e6", weight: 1.5, fillOpacity: 0.35, interactive: true })
          .bindTooltip(escapeHtml(o.name), { direction: "top" }).addTo(map);
      }
      map.on("click", (e) => place(e.latlng.lat, e.latlng.lng));
      if (start) place(start[0], start[1], { lookup: false });
      setTimeout(() => map && map.invalidateSize(), 50);
    }).catch((err) => { hint.textContent = `Map unavailable (${err.message}); type the coordinates instead.`; });
    $('[name="name"]', back).focus();
  });
}
