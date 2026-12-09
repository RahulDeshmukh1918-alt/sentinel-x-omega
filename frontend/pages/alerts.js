// Alert history / live alert feed: every alert with its hazard, severity, camera, location, time, risk and
// lifecycle (Active -> Acknowledged -> Resolved). Selecting an alert focuses the map on its location and
// highlights its marker. Resolved alerts stay in the history and on the map (faded). Alerts without stored
// coordinates are listed with "Location unavailable" and are never placed on the map.
import { api, session } from "../js/api.js";
import { dismissIncident } from "../js/actions.js";
import { LiveMap, legendHtml } from "../js/mapkit.js";
import { onEvents } from "../js/realtime.js";
import {
  $, ACTIVE, SEVERITIES, HAZARDS, demoBadge, errorToast, fmtTime, hazardIcon, html, incId, label, mount, options, raw,
  relTime, severityBadge, toast,
} from "../js/dashboard.js";

const TABS = [["", "All alerts"], ["ACTIVE", "Active"], ["ACKNOWLEDGED", "Acknowledged"], ["RESOLVED", "Resolved"]];
const LIFECYCLE = {
  ACTIVE: html`<span class="badge bad"><span class="dot pulse"></span>Active</span>`,
  ACKNOWLEDGED: html`<span class="badge info">Acknowledged</span>`,
  RESOLVED: html`<span class="badge ok">Resolved</span>`,
};
const altId = (id) => `ALT-${String(id).padStart(4, "0")}`;

export async function render(root, { refreshSummary, param }) {
  const st = { lifecycle: "ACTIVE", hazard: "", severity: "", q: "", page: 1, selected: Number(param) || null, items: [], incidents: [], cams: [], locs: [], busy: false };
  const canOperate = session.hasRole("OPERATOR");
  let lm = null;

  mount(root, html`<div class="alerts2">
    <section class="card feedcard">
      <div class="card-head"><div><h2>Live alert feed</h2><div class="muted small" id="a-count">—</div></div><div class="spacer"></div>
        <div class="seg" role="tablist" aria-label="Alert state" id="a-tabs">${TABS.map(([v, t]) => html`<button type="button" role="tab" data-tab="${v}" class="${v === st.lifecycle ? "on" : ""}" aria-selected="${v === st.lifecycle}">${t}</button>`)}</div></div>
      <div class="feed-filters">
        <label class="field grow"><span>Search</span><input id="a-q" type="search" placeholder="Incident ID (INC-00012) or camera" autocomplete="off"></label>
        <label class="field"><span>Hazard</span><select id="a-hz">${options(HAZARDS, "", { blank: "All hazards" })}</select></label>
        <label class="field"><span>Severity</span><select id="a-sev">${options(SEVERITIES.slice().reverse(), "", { blank: "All severities" })}</select></label>
      </div>
      <div class="card-body flush" id="alert-list"><div class="loading">Loading alerts…</div></div>
      <div class="pager" id="a-pager"></div>
    </section>
    <aside class="mapside">
      <section class="card"><div class="card-head"><div><h2>Alert map</h2><div class="muted small" id="m-sub">—</div></div></div>
        <div class="mapbox"><div id="amap" class="dmap-host" role="application" aria-label="Alert map"></div></div>
        <div class="map-legend2">${raw(legendHtml())}</div></section>
      <section class="card" id="a-detail"><div class="card-body"><p class="muted small">Select an alert to focus the map on it.</p></div></section>
      <div class="banner info"><div><strong>Recommendation only.</strong> Nothing is sent to emergency services. Alerts appear on this dashboard only; acknowledging or resolving updates the queue, the map and the audit trail.</div></div>
    </aside></div>`);

  const query = () => ({ lifecycle: st.lifecycle, hazard_type: st.hazard, severity: st.severity, q: st.q.trim(), page: st.page, page_size: 15 });
  const incidentOf = (a) => st.incidents.find((i) => i.id === a.incident_id);

  function drawMap() {
    if (!lm || !lm.map) return;
    const inc = st.incidents.filter((i) => i.latitude !== null && i.latitude !== undefined);
    lm.update({ incidents: st.incidents, cameras: st.cams, locations: st.locs, selectedId: st.selected ? (st.items.find((a) => a.id === st.selected) || {}).incident_id ?? null : null, showResolved: true });
    $("#m-sub", root).textContent = `${inc.length} located incident${inc.length === 1 ? "" : "s"} · ${st.cams.length} camera${st.cams.length === 1 ? "" : "s"} · resolved ones stay, faded`;
  }

  function row(a) {
    const where = a.has_location ? (a.location_name || `${a.latitude.toFixed(4)}, ${a.longitude.toFixed(4)}`) : null;
    const cam = a.camera_name ? `${a.camera_code ? a.camera_code + " · " : ""}${a.camera_name}` : "no camera";
    return html`<article class="alert-row2 sev-${a.severity} ${a.id === st.selected ? "sel" : ""} ${a.lifecycle === "RESOLVED" ? "done" : ""}" data-alert="${a.id}" tabindex="0" aria-label="${altId(a.id)} ${label(a.incident_type)}">
      <span class="tile hz-${a.severity}">${raw(hazardIcon(a.incident_type, 18))}</span>
      <div class="main-col">
        <div class="title"><b>${label(a.incident_type)}</b> ${severityBadge(a.severity)} ${LIFECYCLE[a.lifecycle]} ${a.is_demo ? demoBadge() : ""}</div>
        <div class="muted small mono">${altId(a.id)} · ${incId(a.incident_id)} · <span title="${fmtTime(a.created_at)}">${relTime(a.created_at)}</span> · risk ${a.risk_score === null ? "n/a" : Math.round(a.risk_score)}</div>
        <div class="dim small">${cam} · ${where ? where : html`<span class="noloc" title="This alert has no stored coordinates, so it is not shown on the map">Location unavailable</span>`}</div>
        <div class="btn-row" style="margin-top:6px">
          <button type="button" class="btn sm" data-locate="${a.id}" ${a.has_location ? "" : "disabled"} title="${a.has_location ? "Focus the map on this alert" : "Location unavailable"}">Locate</button>
          <a class="btn sm" href="#/incident/${a.incident_id}">Details</a>
          ${a.camera_id ? html`<a class="btn sm" href="#/camera/${a.camera_id}">Camera</a>` : ""}
          ${canOperate && a.lifecycle === "ACTIVE" ? html`<button type="button" class="btn sm ok" data-ack="${a.id}">Acknowledge</button>` : ""}
          ${canOperate && a.lifecycle !== "RESOLVED" ? html`<button type="button" class="btn sm primary" data-resolve="${a.id}">Resolve</button>` : ""}
          ${canOperate && a.lifecycle !== "RESOLVED" ? html`<button type="button" class="btn sm" data-dismiss="${a.incident_id}">Dismiss</button>` : ""}</div>
      </div></article>`;
  }

  function renderDetail() {
    const a = st.items.find((x) => x.id === st.selected);
    const box = $("#a-detail", root);
    if (!a) return mount(box, html`<div class="card-body"><p class="muted small">Select an alert to focus the map on it.</p></div>`);
    const i = incidentOf(a);
    mount(box, html`<div class="card-head"><h2>${altId(a.id)} · ${label(a.incident_type)}</h2><div class="spacer"></div>${severityBadge(a.severity)}</div>
      <dl class="kv sel-kv card-body"><dt>Incident</dt><dd><a href="#/incident/${a.incident_id}">${incId(a.incident_id)}</a> · ${label(a.incident_status || "")}</dd>
        <dt>Camera</dt><dd>${a.camera_id ? html`<a href="#/camera/${a.camera_id}">${a.camera_code || ""} ${a.camera_name}</a>` : "none"}</dd>
        <dt>Location</dt><dd>${a.has_location ? html`${a.location_name || ""} <span class="mono small">${a.latitude.toFixed(5)}, ${a.longitude.toFixed(5)}</span>` : html`<span class="noloc">Location unavailable</span>`}</dd>
        <dt>Risk score</dt><dd>${a.risk_score === null ? "n/a (manual report)" : a.risk_score.toFixed(1)}</dd>
        <dt>Raised</dt><dd>${fmtTime(a.created_at)}</dd>
        <dt>Acknowledged</dt><dd>${a.acknowledged_at ? fmtTime(a.acknowledged_at) : "not yet"}</dd>
        <dt>Message</dt><dd class="small">${a.message}</dd>
        <dt>Source</dt><dd class="small">${a.is_demo ? "Demo detector on prerecorded or synthetic footage, not a validated detection" : i && i.source === "MANUAL" ? "Manual report" : "Model detection"}</dd></dl>`);
  }

  async function load() {
    const [page, inc, cams, locs] = await Promise.all([
      api.alerts(query()), api.incidents({ page_size: 100 }), api.cameras(), api.locations()]);
    st.items = page.items; st.incidents = inc.items; st.cams = cams; st.locs = locs;
    if (st.selected && !st.items.some((a) => a.id === st.selected)) st.selected = null;
    const tab = TABS.find(([v]) => v === st.lifecycle)[1].toLowerCase();
    $("#a-count", root).textContent = `${page.total} ${tab}${st.hazard ? ` · ${label(st.hazard).toLowerCase()}` : ""}${st.severity ? ` · ${st.severity.toLowerCase()}` : ""}${st.q ? ` · “${st.q}”` : ""}`;
    $("#alert-list", root).innerHTML = String(st.items.length ? html`${st.items.map(row)}`
      : html`<div class="empty">${st.lifecycle === "ACTIVE" && !st.q && !st.hazard && !st.severity ? "No active alerts: every alert has been handled." : "No alerts match these filters."}</div>`);
    $("#a-pager", root).innerHTML = String(html`<span class="muted">page ${page.page} of ${page.pages}</span>
      <button class="btn sm" data-page="${page.page - 1}" ${page.page <= 1 ? "disabled" : ""}>Previous</button>
      <button class="btn sm" data-page="${page.page + 1}" ${page.page >= page.pages ? "disabled" : ""}>Next</button>`);
    renderDetail();
    drawMap();
  }

  function select(id, focusMap = true) {
    st.selected = id;
    const a = st.items.find((x) => x.id === id);
    root.querySelectorAll("[data-alert]").forEach((el) => el.classList.toggle("sel", Number(el.dataset.alert) === id));
    renderDetail();
    drawMap();
    if (!a || !focusMap) return;
    if (!a.has_location) { toast(`${altId(a.id)}: location unavailable, so it cannot be shown on the map.`, "info"); return; }
    const i = incidentOf(a), cam = a.camera_id ? st.cams.find((c) => c.id === a.camera_id) : null;
    if (lm) (cam && cam.latitude !== null && cam.latitude !== undefined && i ? lm.focusCamera(cam, st.locs, i) : i ? lm.focus(i, st.locs) : false);
    $("#amap", root).scrollIntoView({ block: "nearest", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  }

  const reload = () => load().catch((err) => { if (err.status !== 401) errorToast(err); });
  let searchT = null;
  $("#a-q", root).addEventListener("input", (e) => { clearTimeout(searchT); searchT = setTimeout(() => { st.q = e.target.value; st.page = 1; reload(); }, 300); });
  $("#a-hz", root).addEventListener("change", (e) => { st.hazard = e.target.value; st.page = 1; reload(); });
  $("#a-sev", root).addEventListener("change", (e) => { st.severity = e.target.value; st.page = 1; reload(); });
  root.addEventListener("click", async (e) => {
    const tab = e.target.closest("[data-tab]");
    if (tab) {
      st.lifecycle = tab.dataset.tab; st.page = 1;
      root.querySelectorAll("[data-tab]").forEach((b) => { const on = b === tab; b.classList.toggle("on", on); b.setAttribute("aria-selected", String(on)); });
      return reload();
    }
    const pg = e.target.closest("[data-page]");
    if (pg) { if (!pg.disabled) { st.page = Number(pg.dataset.page); reload(); } return; }
    const ack = e.target.closest("[data-ack]"), res = e.target.closest("[data-resolve]"), dis = e.target.closest("[data-dismiss]");
    const loc = e.target.closest("[data-locate]");
    if (loc) return select(Number(loc.dataset.locate), true);
    if (ack || res || dis) {
      if (st.busy) return;
      st.busy = true;
      try {
        if (ack) { await api.acknowledge(ack.dataset.ack); toast("Alert acknowledged", "success"); }
        else if (res) { await api.resolveAlert(res.dataset.resolve); toast("Resolved: the alert and incident stay in the history", "success"); }
        else if (!(await dismissIncident({ id: Number(dis.dataset.dismiss) }))) return;
        await load();
        refreshSummary();
      } catch (err) { errorToast(err); } finally { st.busy = false; }
      return;
    }
    const rowEl = e.target.closest("[data-alert]");
    if (rowEl && !e.target.closest("a,button")) select(Number(rowEl.dataset.alert), true);
  });
  root.addEventListener("keydown", (e) => {
    const rowEl = e.target.closest && e.target.closest("[data-alert]");
    if (rowEl && e.target === rowEl && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); select(Number(rowEl.dataset.alert), true); }
  });

  lm = new LiveMap($("#amap", root), {
    onSelect: (incidentId) => { const a = st.items.find((x) => x.incident_id === incidentId); if (a) select(a.id, false); else toast(`${incId(incidentId)} is not in the current list; change the filters to see its alert.`, "info"); },
    onCamera: (id) => { st.q = (st.cams.find((c) => c.id === id) || {}).name || ""; $("#a-q", root).value = st.q; st.page = 1; reload(); },
  });
  await lm.init();
  await load();
  if (st.selected) select(st.selected, true);
  const off = onEvents(["alert.", "incident."], reload);
  const t = setInterval(() => { if (!document.hidden) reload(); }, 15000);   // safety net if the socket is down
  return () => { off(); clearInterval(t); clearTimeout(searchT); lm.destroy(); };
}
