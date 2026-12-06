import { api, session } from "../js/api.js";
import {
  $, $$, ACTIVE, HAZARDS, SEVERITIES, SEV_COLOR, camCode, columnChart, confirmDialog, demoBadge, donut, errorToast, escapeHtml, fmtPct,
  fmtTime, hazardIcon, hbars, html, incId, label, mount, options, raw, relTime, severityBadge, sourceName, statusBadge, toast, riskMeter,
} from "../js/dashboard.js";
import { DEMO_CAMERAS, DEMO_HAZARD_MIX, DEMO_INCIDENTS, DEMO_LABEL, DEMO_LOCATIONS } from "../js/demo-data.js";
import { LiveMap, camState, isResolved, legendHtml, provenance, reportIncidentDialog } from "../js/mapkit.js";
import { bySeverity, icon, statusPill, statusText } from "../js/ui.js";

export function incidentRows(items, { compact = false } = {}) {
  if (!items.length) return html`<tr><td colspan="${compact ? 7 : 8}" class="empty">No incidents match.</td></tr>`;
  return html`${items.map((i) => html`<tr class="clickable row-${i.severity}" data-href="#/incident/${i.id}">
    <td class="mono">${incId(i.id)}</td>
    <td class="nowrap">${label(i.incident_type)} ${i.is_demo ? demoBadge() : ""}</td>
    <td>${severityBadge(i.severity)}</td>
    <td class="nowrap">${compact ? (i.risk_score === null ? html`<span class="muted">n/a</span>` : html`<span class="mono sev-text-${i.severity}">${Math.round(i.risk_score)}</span>`) : riskMeter(i.risk_score, i.severity)}</td>
    <td>${sourceName(i)}<div class="muted" style="font-size:12px">${i.location_name || ""}${i.location_name && !i.camera_id ? " (approximate)" : ""}</div></td>
    <td><span title="${i.detection_timestamp}">${relTime(i.detection_timestamp)}</span></td>
    <td>${statusBadge(i.status)}</td>
    ${compact ? "" : html`<td class="truncate" title="${i.recommended_action || ""}">${i.recommended_department ? html`<b>${i.recommended_department}</b> · ` : ""}${i.recommended_action || "—"}</td>`}
  </tr>`)}`;
}
export const INCIDENT_HEAD = raw("<tr><th>Incident</th><th>Hazard</th><th>Severity</th><th>Risk</th><th>Source / location</th><th>Detected</th><th>Status</th><th>Recommended action</th></tr>");
export const INCIDENT_HEAD_COMPACT = raw("<tr><th>Incident</th><th>Hazard</th><th>Severity</th><th>Risk</th><th>Source / location</th><th>Detected</th><th>Status</th></tr>");

export function bindRowLinks(root) {
  root.addEventListener("click", (e) => {
    const tr = e.target.closest("tr[data-href]");
    if (tr && !e.target.closest("button,a")) location.hash = tr.dataset.href;
  });
}


// ================================================================= Situation overview
// One stable skeleton is rendered once; the map and each panel are then updated in place from the 5 s poll,
// so the page (and the Leaflet map) is never rebuilt. Data comes from the backend; the illustrative demo set is
// used only when the API cannot be reached or the operator asks for it, and is labelled as such.
const DEMO_KEY = "sx_overview_demo";
const POLL_MS = 5000;
const dateLine = () => new Date().toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric" });
const fmtDur = (ms) => { const s = Math.round(ms / 1000); return s >= 3600 ? `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`; };
const isOff = (c) => c.status === "OFFLINE" || c.status === "ERROR";

export async function render(root, ctx = {}) {
  const canOperate = session.hasRole("OPERATOR");
  const st = {
    forceDemo: localStorage.getItem(DEMO_KEY) === "1", d: null, selected: null, hlCam: null, hlTimer: null, query: "",
    f: { hazard: "", severity: "", status: "ACTIVE", camera: "" }, seen: null, ev: new Map(), snap: new Map(), sigs: {}, busy: false,
    live: null, tilesOk: true, timer: null,
  };

  // ---------------------------------------------------------------- data
  async function loadLive() {
    const midnight = new Date(); midnight.setHours(0, 0, 0, 0);
    const [summary, inc, cams, locs, open, acked, today] = await Promise.all([
      api.summary(14), api.incidents({ page_size: 100 }), api.cameras(), api.locations(),
      api.alerts({ status: "UNACKNOWLEDGED", page_size: 6 }), api.alerts({ status: "ACKNOWLEDGED", page_size: 100 }),
      api.incidents({ date_from: midnight.toISOString(), page_size: 1 }),
    ]);
    const waits = acked.items.filter((a) => a.acknowledged_at).map((a) => new Date(a.acknowledged_at) - new Date(a.created_at)).filter((w) => w >= 0);
    return { source: "live", summary, incidents: inc.items, totalIncidents: inc.total, cams, locs, alerts: open.items, alertsTotal: open.total,
      ackAvg: waits.length ? waits.reduce((a, b) => a + b, 0) / waits.length : null, ackN: waits.length, today: today.total };
  }
  function loadDemo(reason) {
    const incidents = DEMO_INCIDENTS.map((i) => ({ ...i, is_demo: true, source: "DEMO_HEURISTIC", ...(st.local && st.local[i.id] || {}), peak_confidence: 0.91, description: "Illustrative demo incident, not a detection." }));
    return { source: "demo", reason, summary: null, incidents, totalIncidents: incidents.length, cams: DEMO_CAMERAS, locs: DEMO_LOCATIONS, alerts: [], alertsTotal: 0,
      ackAvg: 102000, ackN: 0, today: incidents.length };
  }
  async function load() {
    if (st.forceDemo) { st.d = loadDemo("chosen"); return; }
    try { st.d = await loadLive(); } catch (err) {
      if (err.status === 401) return;   // the shell shows the sign-in screen
      st.d = loadDemo(err.status === 0 ? "unreachable" : "error");
    }
  }

  // ---------------------------------------------------------------- derived views
  const active = () => st.d.incidents.filter((i) => ACTIVE.includes(i.status));
  const current = () => active().sort((a, b) => new Date(b.detection_timestamp) - new Date(a.detection_timestamp))[0] || null;
  const text = (i) => [label(i.incident_type), i.location_name, camCode(Math.abs(i.camera_id || 0)), i.severity, incId(i.id)].join(" ").toLowerCase();
  /** Incidents shown on the map: filters (hazard, severity, status, camera) plus the top-bar search. */
  function mapIncidents() {
    const { hazard, severity, status, camera } = st.f, q = st.query.toLowerCase();
    return st.d.incidents.filter((i) => (!hazard || i.incident_type === hazard) && (!severity || i.severity === severity)
      && (status === "ALL" || (status === "ACTIVE" ? ACTIVE.includes(i.status) : i.status === status))
      && (!camera || String(i.camera_id) === camera) && (!q || text(i).includes(q)));
  }
  const codeOf = (c) => camCode(st.d.source === "demo" ? Math.abs(c.id) : c.id);

  // ---------------------------------------------------------------- skeleton
  mount(root, html`<div class="ov2" id="ov2">
    <div class="dateline"><span class="demo-tag" id="demo-tag">${DEMO_LABEL}</span><span class="when" id="when"></span><span class="spacer"></span><span id="srcnote"></span>
      <button type="button" class="abtn" id="toggle-demo" aria-pressed="false"></button></div>
    <div id="notice"></div>
    <section class="kpis6" id="kpis" aria-label="Key figures"></section>
    <div class="row-main">
      <section class="glass panel mapcard" aria-label="Live incident map">
        <header class="panel-head"><div><h2>Live incident map</h2><div class="panel-sub" id="map-sub">Loading…</div></div><div class="spacer"></div>
          ${canOperate ? html`<button type="button" class="abtn go sm" id="report-inc">+ Report incident</button>` : ""}<a class="link-btn" href="#/map">Full-page map →</a></header>
        <div class="mapfilters" role="group" aria-label="Map filters">
          <label>Hazard<select id="f-hazard"><option value="">All hazards</option>${HAZARDS.map((h) => html`<option value="${h}">${label(h)}</option>`)}</select></label>
          <label>Severity<select id="f-severity"><option value="">All severities</option>${SEVERITIES.slice().reverse().map((x) => html`<option value="${x}">${label(x)}</option>`)}</select></label>
          <label>Status<select id="f-status"><option value="ACTIVE">Active</option><option value="ALL">All (incl. resolved)</option><option value="OPEN">Needs review</option><option value="ACKNOWLEDGED">Acknowledged</option><option value="IN_PROGRESS">In progress</option><option value="RESOLVED">Resolved</option><option value="FALSE_ALARM">Dismissed</option></select></label>
          <label>Camera<select id="f-camera"><option value="">All cameras</option></select></label>
        </div>
        <div class="mapbox"><div id="dmap" class="dmap-host" role="application" aria-label="Incident map"></div><div class="map-note" id="map-note" hidden></div></div>
        <div class="map-legend2" id="legend"></div>
        <div id="seldetail" aria-live="polite"></div>
      </section>
      <section class="glass panel" id="current" aria-label="Current active incident"></section>
    </div>
    <div class="row-mon">
      <section class="glass panel" id="cams" aria-label="Live camera monitoring"></section>
      <section class="glass panel" id="recent" aria-label="Recent incidents"></section>
    </div>
    <div class="row-an">
      <section class="glass panel" id="alerts" aria-label="Alerts and notifications"></section>
      <section class="glass panel" id="an-hazard"></section>
      <section class="glass panel" id="an-sev"></section>
    </div>
    <div class="row-an2">
      <section class="glass panel" id="an-trend"></section>
      <section class="glass panel" id="an-cam"></section>
    </div></div>`);
  const slot = (id, sig, fn) => { const k = JSON.stringify(sig); if (st.sigs[id] === k) return; st.sigs[id] = k; mount($(`#${id}`, root), fn()); };
  const head = (title, sub, extra = "") => html`<header class="panel-head"><div><h2>${title}</h2>${sub ? html`<div class="panel-sub">${sub}</div>` : ""}</div><div class="spacer"></div>${extra}</header>`;

  // ---------------------------------------------------------------- map
  const lm = new LiveMap($("#dmap", root), { onSelect: (id) => select(id, false), onCamera: (id) => { location.hash = `#/camera/${id}`; } });
  let mapReady = false;
  lm.onTiles = (ok) => { if (ok !== st.tilesOk) { st.tilesOk = ok || st.tilesOk; } const n = $("#map-note", root); if (n) { n.hidden = !(lm.tileErr && !ok); n.textContent = "Street map tiles could not be loaded (no internet?). Markers are still placed by their stored coordinates."; } };
  lm.init().then(() => { mapReady = true; $("#dmap", root).__leaflet = lm.map; drawMap(); }).catch((e) => { const n = $("#map-note", root); n.hidden = false; n.textContent = `Map library unavailable (${e.message}).`; });
  $("#legend", root).innerHTML = legendHtml();
  function drawMap() {
    if (!mapReady || !st.d) return;
    lm.update({ incidents: mapIncidents(), cameras: st.d.cams, locations: st.d.locs, selectedId: st.selected, highlightCam: st.hlCam, showResolved: true });
  }

  // ---------------------------------------------------------------- panels
  function renderDateline() {
    const d = st.d, live = d.source === "live";
    $("#when", root).textContent = `${dateLine()} · Pune · ${live ? "refreshed every 5 s" : "demo data, not refreshing"}`;
    const why = { chosen: "You chose to show illustrative data.", unreachable: "The API could not be reached.", error: "The API returned an error." }[d.reason];
    $("#srcnote", root).innerHTML = String(live ? statusPill("Source: live API", "ok", "Everything below comes from the backend") : html`${statusPill("DEMO DATA · simulated live feed", "demo", why)} <span class="src-note">${why}</span>`);
    $("#demo-tag", root).hidden = live;     // the label belongs to illustrative data only; live mode shows the provenance banner instead
    const t = $("#toggle-demo", root); t.textContent = st.forceDemo ? "Use live API data" : "Show illustrative demo data"; t.setAttribute("aria-pressed", String(st.forceDemo));
    const prov = live ? d.summary : null;
    $("#notice", root).innerHTML = String(live && prov && (prov.demo_incidents || prov.total_incidents)
      ? html`<div class="banner info"><div><strong>Data provenance</strong>${prov.total_incidents} recorded incident(s): ${prov.demo_incidents} from the demo detector on synthetic or prerecorded clips, ${prov.total_incidents - prov.demo_incidents} manual or model-based. Figures describe this system's stored records, not real-world detection performance.</div></div>`
      : !live ? html`<div class="banner warn"><div><strong>Illustrative demo data</strong>The map, incident and camera records below are a fixed demo set, not backend data. Actions change this view only.</div></div>` : "");
  }
  function renderKpis() {
    const d = st.d, sm = d.summary, act = active(), live = d.source === "live";
    const online = live ? sm.online_cameras : d.cams.filter((c) => c.status === "ONLINE").length, total = live ? sm.total_cameras : d.cams.length;
    const offline = d.cams.filter(isOff);
    const kp = [
      ["incidents", "Active incidents", live ? sm.active_incidents : act.length, `${act.filter((i) => i.is_demo).length} from the demo detector`, "warn"],
      ["alerts", "Critical incidents", live ? sm.critical_incidents : act.filter((i) => i.severity === "CRITICAL").length, "Need operator review", "critical"],
      ["cameras", "Cameras online", `${online}`, `of ${total} · ${d.cams.filter((c) => c.monitoring_job_id).length} monitoring`, "ok"],
      ["cameras", "Cameras offline", offline.length, offline.length ? offline.slice(0, 3).map(codeOf).join(", ") : "None reported offline", offline.length ? "warn" : "info"],
      ["clock", "Incidents today", d.today, live ? "since 00:00 local time" : "illustrative", "info"],
      ["gauge", "Average response time", d.ackAvg === null ? "n/a" : fmtDur(d.ackAvg), live ? (d.ackN ? `alert → acknowledged · ${d.ackN} alert(s)` : "no acknowledged alerts yet") : "Demo figure, not measured", "info"],
    ];
    slot("kpis", kp, () => html`${kp.map(([ic, name, val, sub, tone]) => html`<article class="glass kpi tone-${tone}"><div class="tile">${icon(ic, 20)}</div>
      <div class="kpi-body"><div class="kpi-label">${name}</div><div class="kpi-value">${val}</div><div class="kpi-sub">${sub}</div></div></article>`)}`);
  }
  async function evidence(i) {
    if (st.ev.has(i.id) || st.d.source !== "live") return;
    st.ev.set(i.id, null);
    try { st.ev.set(i.id, await api.evidenceUrl(i.id)); st.sigs.current = null; renderCurrent(); } catch { /* none stored */ }
  }
  function actions(i, cls = "") {
    const dis = !canOperate && st.d.source === "live" ? "disabled" : "";
    const tip = dis ? 'title="Your role cannot change incidents"' : "";
    return html`<div class="cur-actions ${cls}" role="group" aria-label="Actions for ${incId(i.id)}">
      <button type="button" class="abtn" data-locate="${i.id}">${icon("locations", 16)}View on Map</button>
      <a class="abtn" href="#/incident/${i.id}" ${st.d.source === "demo" ? raw('data-demo-detail="1"') : ""}>${icon("eye", 16)}View Details</a>
      <button type="button" class="abtn go" data-act="ack" data-id="${i.id}" ${raw(dis)} ${raw(tip)} ${i.status !== "OPEN" ? "disabled" : ""}>${icon("check", 16)}Acknowledge</button>
      <button type="button" class="abtn" data-act="resolve" data-id="${i.id}" ${raw(dis)} ${raw(tip)} ${isResolved(i) ? "disabled" : ""}>${icon("shield", 16)}Mark Resolved</button></div>`;
  }
  function renderCurrent() {
    const i = current(), d = st.d;
    if (i) evidence(i);
    slot("current", [i && [i.id, i.status, i.severity, i.last_detection_at, i.risk_score, st.ev.get(i.id) ? 1 : 0, d.source], d.source], () => {
      if (!i) return html`${head("Current Active Incident", "Most recent active incident")}<div class="cctv-note"><b>No active incidents detected.</b>${d.source === "live" ? "The backend has no open, acknowledged or in-progress incident." : ""}</div>`;
      const cam = d.cams.find((c) => c.id === i.camera_id), img = st.ev.get(i.id);
      return html`${head("Current Active Incident", `${incId(i.id)} · ${provenance(i)}`, severityBadge(i.severity))}
        <div class="cur-title"><span class="tile hz-${i.severity}">${raw(hazardIcon(i.incident_type, 22))}</span><div><div class="cur-h">${label(i.incident_type)}</div><div class="muted">${i.location_name || "Unknown location"}</div></div><span class="spacer"></span>${statusBadge(i.status)}</div>
        <div class="cur-ev ${img ? "has" : ""}">${img ? html`<img src="${img}" alt="Evidence frame stored for ${incId(i.id)}">` : html`<span>${d.source === "demo" ? "Synthetic demo incident: no frame" : i.source === "MANUAL" ? "Manual report: no camera frame" : "No evidence frame stored yet"}</span>`}</div>
        <dl class="kv cur-kv"><dt>Incident ID</dt><dd class="mono">${incId(i.id)}</dd>
          <dt>Camera</dt><dd>${i.camera_id ? html`${cam ? cam.name : "—"} <span class="mono muted">${codeOf({ id: i.camera_id })}</span>` : "None (location chosen at upload)"}</dd>
          <dt>Confidence</dt><dd>${i.peak_confidence === null || i.peak_confidence === undefined ? "n/a" : fmtPct(i.peak_confidence)}</dd>
          <dt>Risk score</dt><dd>${i.risk_score === null || i.risk_score === undefined ? "n/a (manual report)" : html`<span class="sev-text-${i.severity}">${Math.round(i.risk_score)} / 100</span>`}</dd>
          <dt>Detected</dt><dd title="${fmtTime(i.detection_timestamp)}">${fmtTime(i.detection_timestamp)} <span class="muted">· ${relTime(i.detection_timestamp)}</span></dd></dl>
        <p class="cur-desc">${i.description || "No description recorded."}</p>
        ${actions(i)}<p class="resp-note">Recommendation only. Nothing is sent to emergency services.${d.source === "demo" ? " Buttons change this demo view only." : ""}</p>`;
    });
  }
  function renderSel() {
    const i = st.d.incidents.find((x) => x.id === st.selected), box = $("#seldetail", root);
    const sig = JSON.stringify(i ? [i.id, i.status, i.severity, i.last_detection_at, i.risk_score] : null);
    if (st.sigs.sel === sig) return; st.sigs.sel = sig;
    if (!i) { box.innerHTML = String(html`<p class="muted small seldesc">Click a marker, or use “View on Map” / “Locate”, to see an incident here.</p>`); return; }
    mount(box, html`<div class="seldetail"><div class="sel-head"><span class="tile hz-${i.severity}">${raw(hazardIcon(i.incident_type, 18))}</span><b>${incId(i.id)} · ${label(i.incident_type)}</b>${severityBadge(i.severity)}${statusBadge(i.status)}${isResolved(i) ? html`<span class="badge outline">Resolved</span>` : html`<span class="badge info">Active</span>`}</div>
      <dl class="kv sel-kv"><dt>Camera</dt><dd>${i.camera_id ? codeOf({ id: i.camera_id }) : "none"}</dd><dt>Location</dt><dd>${i.location_name || "—"}</dd>
        <dt>Confidence</dt><dd>${i.peak_confidence === null || i.peak_confidence === undefined ? "n/a" : fmtPct(i.peak_confidence)}</dd><dt>Source</dt><dd>${provenance(i)}</dd></dl>
      ${actions(i, "sm")}</div>`);
  }
  function renderCams() {
    const d = st.d, act = active();
    const list = d.cams.map((c) => ({ c, inc: act.filter((i) => i.camera_id === c.id).sort(bySeverity)[0] })).filter(({ c, inc }) => !st.query || [c.name, codeOf(c), inc ? text(inc) : ""].join(" ").toLowerCase().includes(st.query.toLowerCase()))
      .sort((a, b) => (b.inc ? 1 : 0) - (a.inc ? 1 : 0) || (b.c.monitoring_job_id ? 1 : 0) - (a.c.monitoring_job_id ? 1 : 0)).slice(0, 6);
    slot("cams", [d.source, st.hlCam, st.query, list.map(({ c, inc }) => [c.id, c.status, c.monitoring_job_id, inc && inc.id, st.snap.get(c.id) ? 1 : 0])], () =>
      html`${head("Live camera monitoring", d.source === "demo" ? "Simulated cameras: no video" : `${d.cams.filter((c) => c.monitoring_job_id).length} of ${d.cams.length} camera(s) monitoring · latest processed frame`, html`<a class="link-btn" href="#/monitoring">Open monitoring →</a>`)}
        ${list.length ? html`<ul class="camgrid">${list.map(({ c, inc }) => { const [cls, txt] = camState(c); const img = st.snap.get(c.id);
          return html`<li class="camtile ${st.hlCam === c.id ? "hl" : ""} ${inc ? `has-inc sev-${inc.severity}` : ""}"><a href="${d.source === "demo" ? "#/cameras" : `#/camera/${c.id}`}" aria-label="${codeOf(c)} ${c.name}, ${txt}${inc ? `, active ${label(inc.incident_type)} incident` : ""}">
            <div class="camimg">${img ? html`<img src="${img}" alt="Latest processed frame from ${c.name}">` : html`<span>${d.source === "demo" ? "Simulated camera" : c.monitoring_job_id ? "Waiting for first frame…" : cls === "offline" ? "Offline" : "Not monitoring"}</span>`}</div>
            <div class="camcap"><span><b class="mono">${codeOf(c)}</b> ${c.location_name || c.name}</span><span class="badge ${cls === "monitoring" || cls === "online" ? "ok" : cls === "offline" ? "bad" : "outline"}">${txt}</span></div>
            ${inc ? html`<div class="camalert">${severityBadge(inc.severity)} ${label(inc.incident_type)} · ${statusText(inc.status).toLowerCase()}</div>` : ""}</a></li>`; })}</ul>`
          : html`<div class="cctv-note"><b>No cameras</b>No camera matches${st.query ? " the search" : ""}.</div>`}`);
  }
  async function refreshSnaps() {
    if (st.d.source !== "live") return;
    await Promise.all(st.d.cams.filter((c) => c.monitoring_job_id).slice(0, 6).map(async (c) => {
      try { const u = await api.snapshotUrl(c.monitoring_job_id); const old = st.snap.get(c.id); st.snap.set(c.id, u); if (old) URL.revokeObjectURL(old); st.sigs.cams = null; } catch { /* no frame yet */ }
    }));
  }
  function renderRecent() {
    const d = st.d, q = st.query.toLowerCase();
    const rows = d.incidents.slice().sort((a, b) => new Date(b.detection_timestamp) - new Date(a.detection_timestamp)).filter((i) => !q || text(i).includes(q)).slice(0, 8);
    slot("recent", [d.source, st.selected, q, rows.map((i) => [i.id, i.status, i.severity, i.risk_score])], () =>
      html`${head("Recent incidents", `${d.totalIncidents} recorded · latest ${rows.length}`, html`<a class="link-btn" href="#/incidents">All incidents →</a>`)}
        ${rows.length ? html`<div class="table-wrap"><table class="rt"><thead><tr><th>Incident</th><th>Hazard</th><th>Severity</th><th>Camera</th><th>Status</th><th>Detected</th><th><span class="sr-only">Actions</span></th></tr></thead><tbody>
          ${rows.map((i) => html`<tr class="${st.selected === i.id ? "selected" : ""} ${isResolved(i) ? "is-resolved" : ""}"><td class="mono">${incId(i.id)}${i.is_demo ? raw(' <span class="badge demo" title="Demo detector or seeded record">Demo</span>') : ""}</td>
            <td>${label(i.incident_type)}<div class="muted small">${i.location_name || ""}</div></td><td>${severityBadge(i.severity)}</td><td class="mono">${i.camera_id ? codeOf({ id: i.camera_id }) : "—"}</td>
            <td>${statusBadge(i.status)}</td><td title="${fmtTime(i.detection_timestamp)}">${relTime(i.detection_timestamp)}</td>
            <td class="nowrap"><button type="button" class="abtn sm" data-locate="${i.id}" aria-label="View ${incId(i.id)} on map">Locate</button> <a class="abtn sm" href="#/incident/${i.id}">Details</a></td></tr>`)}</tbody></table></div>`
          : html`<div class="cctv-note"><b>No incidents recorded</b>${q ? "Nothing matches the search." : "The backend has no incident records."}</div>`}`);
  }
  function renderAlerts() {
    const d = st.d;
    slot("alerts", [d.source, d.alerts.map((a) => [a.id, a.status])], () =>
      html`${head("Alerts and notifications", d.source === "demo" ? "Demo: no alert records" : `${d.alertsTotal} unacknowledged`, html`<a class="link-btn" href="#/alerts">All alerts →</a>`)}
        ${d.alerts.length ? html`<ul class="alertlist">${d.alerts.map((a) => html`<li>${severityBadge(a.severity)}<div class="am"><div>${a.message}</div><div class="muted small"><a href="#/incident/${a.incident_id}">${incId(a.incident_id)}</a> · ${relTime(a.created_at)}</div></div>
          ${canOperate ? html`<button type="button" class="abtn sm" data-ack-alert="${a.id}">Acknowledge</button>` : ""}</li>`)}</ul>`
          : html`<div class="cctv-note"><b>No unacknowledged alerts.</b></div>`}`);
  }
  function renderAnalytics() {
    const d = st.d, sm = d.summary, live = d.source === "live";
    const mix = live ? Object.entries(sm.by_hazard).map(([k, n]) => [k, n]) : DEMO_HAZARD_MIX.map(([k, n]) => [k, n]);
    slot("an-hazard", [d.source, mix], () => html`${head(live ? "Incidents by hazard type" : "Incidents by hazard type (demo)", live ? "all recorded incidents" : "illustrative counts")}
      <div class="chart-body">${mix.some(([, n]) => n) ? hbars(mix.sort((a, b) => b[1] - a[1]), () => "var(--accent)") : html`<div class="cctv-note"><b>No incidents recorded yet</b></div>`}</div>
      ${live && sm.demo_incidents ? html`<p class="muted small">Includes ${sm.demo_incidents} demo-detector incident(s); not real-world performance.</p>` : ""}`);
    const sev = live ? sm.by_severity : { CRITICAL: active().filter((i) => i.severity === "CRITICAL").length, HIGH: active().filter((i) => i.severity === "HIGH").length, MEDIUM: active().filter((i) => i.severity === "MEDIUM").length, LOW: 0 };
    slot("an-sev", [d.source, sev], () => html`${head(live ? "Incidents by severity" : "Incidents by severity (demo)", "active incidents")}
      <div class="sevrow"><div class="donut">${donut(SEVERITIES.slice().reverse().map((k) => [label(k), sev[k] || 0, SEV_COLOR[k]]), "active")}</div><div class="sevlist">${SEVERITIES.slice().reverse().map((k) => html`<div><span class="sevdot" style="background:${raw(SEV_COLOR[k])}"></span>${label(k)}<b>${sev[k] || 0}</b></div>`)}</div></div>`);
    const daily = live ? sm.daily.map((x) => ({ label: x.date.slice(5), value: x.count })) : [];
    slot("an-trend", [d.source, daily], () => html`${head("Incident trend over time", live ? `${daily.reduce((a, b) => a + b.value, 0)} incident(s) in the last 14 days (recorded)` : "No trend in demo mode")}
      ${daily.length ? columnChart(daily, { height: 190 }) : html`<div class="cctv-note"><b>Trend unavailable</b>Connect to the backend to see recorded incidents per day.</div>`}`);
    const per = d.cams.map((c) => ({ c, n: d.incidents.filter((i) => i.camera_id === c.id).length, a: d.incidents.filter((i) => i.camera_id === c.id && ACTIVE.includes(i.status)).length }));
    slot("an-cam", [d.source, per.map(({ c, n, a }) => [c.id, c.status, c.monitoring_job_id, n, a])], () => html`${head("Camera activity summary", `incidents among the latest ${d.incidents.length} records`)}
      ${per.length ? html`<div class="table-wrap"><table class="rt"><thead><tr><th>Camera</th><th>State</th><th>Active</th><th>Total</th><th>Last seen</th></tr></thead><tbody>${per.map(({ c, n, a }) => { const [cls, txt] = camState(c);
        return html`<tr><td><b class="mono">${codeOf(c)}</b> ${c.location_name || c.name}</td><td><span class="badge ${cls === "monitoring" || cls === "online" ? "ok" : cls === "offline" ? "bad" : "outline"}">${txt}</span></td><td>${a || "0"}</td><td>${n}</td><td class="muted">${c.last_seen_at ? relTime(c.last_seen_at) : "never"}</td></tr>`; })}</tbody></table></div>`
        : html`<div class="cctv-note"><b>No cameras</b></div>`}`);
  }
  function fillCameraFilter() {
    const sel = $("#f-camera", root), keep = sel.value;
    const opts = st.d.cams.map((c) => `<option value="${c.id}">${escapeHtml(codeOf(c))} · ${escapeHtml(c.name)}</option>`).join("");
    if (sel.dataset.sig !== opts) { sel.dataset.sig = opts; sel.innerHTML = `<option value="">All cameras</option>${opts}`; sel.value = keep; }
  }
  function renderAll() {
    if (!st.d) return;
    renderDateline(); renderKpis(); renderCurrent(); renderSel(); renderCams(); renderRecent(); renderAlerts(); renderAnalytics(); fillCameraFilter(); drawMap();
    const n = mapIncidents().length, act = active().length;
    $("#map-sub", root).textContent = `${n} incident(s) shown (${act} active) · ${st.d.cams.length} camera(s) · ${st.d.locs.filter((l) => l.latitude !== null).length} location(s)${st.d.source === "demo" ? " · demo locations" : " · stored coordinates; seeded locations are illustrative demo locations"}`;
    if (st.d.source === "demo") {
      document.body.dataset.demoCounts = "1";
      for (const [id, v] of [["incidents", act], ["alerts", 0]]) { const el = document.getElementById(`count-${id}`); if (el) { el.textContent = String(v); el.classList.toggle("hidden", !v); } }
    } else delete document.body.dataset.demoCounts;
  }

  // ---------------------------------------------------------------- behaviour
  function select(id, centre) {
    st.selected = id; st.sigs.sel = null; renderSel(); renderRecent(); drawMap();
    const i = st.d.incidents.find((x) => x.id === id);
    if (centre && i && !lm.focus(i, st.d.locs)) toast(`${incId(id)} has no stored coordinates, so it is not on the map.`, "info");
    if (centre) $("#dmap", root).scrollIntoView({ block: "nearest", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  }
  async function act(kind, id) {
    const i = st.d.incidents.find((x) => x.id === id);
    if (!i || st.busy) return;
    const status = kind === "ack" ? "ACKNOWLEDGED" : "RESOLVED";
    if (st.d.source === "demo") { st.local = { ...(st.local || {}), [id]: { status } }; st.d = loadDemo(st.d.reason); st.sigs = {}; renderAll(); toast(`Local demo only: ${kind === "ack" ? "acknowledged" : "resolved"}. Nothing was sent anywhere.`, "info"); return; }
    st.busy = true;
    try {
      await api.updateIncident(id, { status, acknowledge_alerts: true });          // PATCH /api/v1/incidents/{id}; persisted by the backend
      toast(`${incId(id)} ${kind === "ack" ? "acknowledged" : "marked resolved"}`, "success");
      await refresh(); if (ctx.refreshSummary) ctx.refreshSummary();
    } catch (err) { errorToast(err); } finally { st.busy = false; }
  }
  /** New incident: update everything in place, notify, and highlight the affected camera. */
  function announce(prev) {
    const fresh = active().filter((i) => !prev.has(i.id));
    for (const i of fresh) {
      toast(`New ${label(i.severity).toLowerCase()} ${label(i.incident_type).toLowerCase()} at ${i.location_name || "unknown location"}${i.camera_id ? ` (${codeOf({ id: i.camera_id })})` : ""}`, i.severity === "CRITICAL" || i.severity === "HIGH" ? "error" : "info", 7000);
      if (i.camera_id) { st.hlCam = i.camera_id; clearTimeout(st.hlTimer); st.hlTimer = setTimeout(() => { st.hlCam = null; st.sigs.cams = null; if (st.d) { renderCams(); drawMap(); } }, 9000); }
    }
    if (fresh.length && ctx.refreshSummary) ctx.refreshSummary();
  }
  async function refresh() {
    const prevSeen = st.seen;
    await load();
    if (!st.d) return;
    if (prevSeen && st.d.source === "live") announce(prevSeen);
    st.seen = new Set(st.d.incidents.map((i) => i.id));
    st.seenSet = st.seen;
    if (st.selected !== null && !st.d.incidents.some((i) => i.id === st.selected)) st.selected = null;
    await refreshSnaps();
    renderAll();
  }

  const onClick = async (e) => {
    const t = e.target;
    const loc = t.closest("[data-locate]"); if (loc) return select(Number(loc.dataset.locate), true);
    const a = t.closest("[data-act]"); if (a) return act(a.dataset.act, Number(a.dataset.id));
    const al = t.closest("[data-ack-alert]");
    if (al) { al.disabled = true; try { await api.acknowledge(al.dataset.ackAlert); toast("Alert acknowledged", "success"); await refresh(); if (ctx.refreshSummary) ctx.refreshSummary(); } catch (err) { errorToast(err); al.disabled = false; } return; }
    const dd = t.closest("[data-demo-detail]"); if (dd) { e.preventDefault(); toast("Demo incident: there is no detail page. Use live data to open real incidents.", "info"); return; }
    if (t.closest("#report-inc")) {
      if (st.d.source !== "live") { toast("Reporting needs the live backend; it is unavailable in demo mode.", "info"); return; }
      const inc = await reportIncidentDialog({});
      if (inc) { st.f.status = "ACTIVE"; $("#f-status", root).value = "ACTIVE"; await refresh(); select(inc.id, true); if (ctx.refreshSummary) ctx.refreshSummary(); }
      return;
    }
    if (t.closest("#toggle-demo")) { st.forceDemo = !st.forceDemo; localStorage.setItem(DEMO_KEY, st.forceDemo ? "1" : "0"); st.sigs = {}; st.seen = null; st.selected = null; await refresh(); }
  };
  const onFilter = (e) => { const m = { "f-hazard": "hazard", "f-severity": "severity", "f-status": "status", "f-camera": "camera" }[e.target.id]; if (m) { st.f[m] = e.target.value; renderAll(); } };
  const onSearch = (e) => { st.query = e.detail || ""; st.sigs = {}; if (st.d) renderAll(); };
  root.addEventListener("click", onClick); root.addEventListener("change", onFilter); window.addEventListener("sxsearch", onSearch);

  await refresh();
  st.timer = setInterval(() => { if (!st.forceDemo && !document.hidden) refresh().catch(() => {}); }, POLL_MS);
  return () => {
    clearInterval(st.timer); clearTimeout(st.hlTimer); window.removeEventListener("sxsearch", onSearch);
    st.ev.forEach((u) => u && URL.revokeObjectURL(u)); st.snap.forEach((u) => u && URL.revokeObjectURL(u));
    delete document.body.dataset.demoCounts; lm.destroy();
  };
}
