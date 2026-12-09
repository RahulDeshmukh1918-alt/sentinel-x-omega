import { api, session } from "../js/api.js";
import {
  $, $$, ACTIVE, HAZARDS, SEVERITIES, SEV_COLOR, SEV_RANK, camCode, columnChart, confirmDialog, demoBadge, donut, errorToast, escapeHtml, fmtPct,
  fmtTime, hazardIcon, hbars, html, incId, label, mount, options, raw, relTime, severityBadge, sourceName, statusBadge, toast, riskMeter,
} from "../js/dashboard.js";
import { DEMO_CAMERAS, DEMO_HAZARD_MIX, DEMO_INCIDENTS, DEMO_LABEL, DEMO_LOCATIONS } from "../js/demo-data.js";
import { onEvents } from "../js/realtime.js";
import { GoogleLiveMap } from "../js/gmap.js";
import { LiveMap, camMarker, camState, isResolved, legendHtml, provenance, reportIncidentDialog } from "../js/mapkit.js";
import { bySeverity, icon, statusPill, statusText } from "../js/ui.js";
import { EXTRA_HTML, mountExtras } from "./overview-extra.js";
import { activityList } from "../js/activity.js";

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
    f: { hazard: "", severity: "", status: "ACTIVE", camera: "", camstate: "" }, show: { cams: true, incs: true }, seen: null, ev: new Map(), snap: new Map(), sigs: {}, busy: false,
    live: null, tilesOk: true, timer: null, selCam: null, trackCam: null, camSig: null, camMode: new Map(), detUrl: new Map(),
  };

  // ---------------------------------------------------------------- data
  async function loadLive() {
    const midnight = new Date(); midnight.setHours(0, 0, 0, 0);
    const [summary, inc, cams, locs, open, critical, today, det, demo, health, activity] = await Promise.all([
      api.summary(14), api.incidents({ page_size: 100 }), api.cameras(), api.locations(),
      api.alerts({ page_size: 8 }), api.alerts({ severity: "CRITICAL", lifecycle: "ACTIVE", page_size: 1 }),
      api.incidents({ date_from: midnight.toISOString(), page_size: 1 }),
      api.detectionStatus().catch(() => null), api.demoStatus().catch(() => null), api.health().catch(() => null),
      api.activity(25).catch(() => null),
    ]);
    return { source: "live", summary, incidents: inc.items, totalIncidents: inc.total, cams, locs, alerts: open.items, alertsTotal: summary.unacknowledged_alerts,
      criticalAlerts: critical.total, ackAvg: summary.average_response_seconds === null ? null : summary.average_response_seconds * 1000, today: today.total, det, demo, health, activity };
  }
  function loadDemo(reason) {
    const incidents = DEMO_INCIDENTS.map((i) => ({ ...i, is_demo: true, source: "DEMO_HEURISTIC", ...(st.local && st.local[i.id] || {}), peak_confidence: 0.91, description: "Illustrative demo incident, not a detection." }));
    return { source: "demo", reason, summary: null, incidents, totalIncidents: incidents.length, cams: DEMO_CAMERAS, locs: DEMO_LOCATIONS, alerts: [], alertsTotal: 0, criticalAlerts: incidents.filter((i) => ACTIVE.includes(i.status) && i.severity === "CRITICAL").length,
      ackAvg: 102000, today: incidents.length, det: null, demo: null, health: null, activity: null };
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
  const camTone = (c) => camMarker(c, camState(c)[0]);
  function mapCameras() { const f = st.f.camstate; return f ? st.d.cams.filter((c) => camTone(c) === f) : st.d.cams; }
  const codeOf = (c) => camCode(st.d.source === "demo" ? Math.abs(c.id) : c.id);

  // ---------------------------------------------------------------- skeleton
  mount(root, html`<div class="ov2" id="ov2">
    <div class="dateline"><span class="demo-tag" id="demo-tag">${DEMO_LABEL}</span><span class="when" id="when"></span><span class="spacer"></span><span id="srcnote"></span>
      <button type="button" class="abtn" id="toggle-demo" aria-pressed="false"></button></div>
    <div id="notice"></div>
    <nav class="ov-nav" aria-label="Jump to a section">${[["kpis", "Summary"], ["dmap", "Live map"], ["cams", "Cameras"], ["timeline", "Activity"], ["x-video", "Live video"], ["recent", "Incidents"], ["x-alerts", "Alert history"], ["x-analytics", "Analytics"]].map(([id, t]) => html`<button type="button" class="chip" data-jump="${id}">${t}</button>`)}</nav>
    <section class="glass panel demobar" id="demobar" aria-label="Demo controls"></section>
    <section class="kpis7" id="kpis" aria-label="Key figures"></section>
    <div class="row-main">
      <section class="glass panel mapcard" aria-label="Live incident map">
        <header class="panel-head"><div><h2>Live incident map</h2><div class="panel-sub" id="map-sub">Loading…</div></div><div class="spacer"></div>
          ${canOperate ? html`<button type="button" class="abtn go sm" id="report-inc">+ Report incident</button>` : ""}<a class="link-btn" href="#/map">Full-page map →</a></header>
        <div class="mapfilters" role="group" aria-label="Map filters">
          <label>Hazard<select id="f-hazard"><option value="">All hazards</option>${HAZARDS.map((h) => html`<option value="${h}">${label(h)}</option>`)}</select></label>
          <label>Severity<select id="f-severity"><option value="">All severities</option>${SEVERITIES.slice().reverse().map((x) => html`<option value="${x}">${label(x)}</option>`)}</select></label>
          <label>Status<select id="f-status"><option value="ACTIVE">Active</option><option value="ALL">All (incl. resolved)</option><option value="OPEN">Detected</option><option value="UNDER_REVIEW">Under review</option><option value="ACKNOWLEDGED">Acknowledged</option><option value="IN_PROGRESS">Responding</option><option value="RESOLVED">Resolved</option><option value="FALSE_ALARM">Dismissed</option></select></label>
          <label>Camera<select id="f-camera"><option value="">All cameras</option></select></label>
          <label>Camera status<select id="f-camstate"><option value="">All statuses</option><option value="online">Online, normal</option><option value="alert">Active incident</option><option value="warn">Warning</option><option value="offline">Offline</option></select></label>
        </div>
        <div class="maptools2" role="group" aria-label="Map tools">
          <label class="check"><input type="checkbox" id="t-cams" checked> Cameras</label>
          <label class="check"><input type="checkbox" id="t-incs" checked> Incidents</label>
          <span class="tool-sep" aria-hidden="true"></span>
          <button type="button" class="abtn sm" data-tool="fitcams">Fit all cameras</button>
          <button type="button" class="abtn sm" data-tool="fitincs">Fit all incidents</button>
          <button type="button" class="abtn sm" data-tool="active">Centre on active incident</button>
          <button type="button" class="abtn sm" data-tool="full" id="t-full" aria-pressed="false">Fullscreen</button>
        </div>
        <div class="mapbox"><div id="dmap" class="dmap-host" role="application" aria-label="Incident map"></div><div class="map-note" id="map-note" hidden></div></div>
        <div class="map-legend2" id="legend"></div>
      </section>
      <div class="side-stack">
        <section class="glass panel" id="sel-panel" aria-label="Selected camera or incident"><header class="panel-head"><div><h2>Selected</h2><div class="panel-sub">camera or incident</div></div></header>
          <div id="selmedia"></div><div id="seldetail" aria-live="polite"></div></section>
        <section class="glass panel" id="crit" aria-label="Critical incidents"></section>
        <section class="glass panel" id="alerts" aria-label="Active alerts"></section>
      </div>
    </div>
    <section class="glass panel" id="cams" aria-label="Live camera monitoring">
      <header class="panel-head"><div><h2>Live camera monitoring</h2><div class="panel-sub" id="cams-sub"></div></div><div class="spacer"></div>
        <a class="link-btn" href="#/monitoring">Detection console →</a></header>
      <ul class="camgrid2" id="camgrid"></ul><div id="cams-empty"></div>
    </section>
    <div class="row-cur">
      <section class="glass panel timeline-card" id="timeline" aria-label="Live activity timeline"></section>
      <section class="glass panel" id="current" aria-label="Current active incident"></section>
    </div>
    <div class="row-mon">
      <section class="glass panel" id="recent" aria-label="Recent incidents"></section>
      <section class="glass panel" id="health" aria-label="System health"></section>
    </div>
    <div class="row-an">
      <section class="glass panel" id="an-hazard"></section>
      <section class="glass panel" id="an-sev"></section>
    </div>
    <div class="row-an2">
      <section class="glass panel" id="an-trend"></section>
      <section class="glass panel" id="an-cam"></section>
    </div>
    ${EXTRA_HTML}</div>`);
  const slot = (id, sig, fn) => { const k = JSON.stringify(sig); if (st.sigs[id] === k) return; st.sigs[id] = k; mount($(`#${id}`, root), fn()); };
  const head = (title, sub, extra = "") => html`<header class="panel-head"><div><h2>${title}</h2>${sub ? html`<div class="panel-sub">${sub}</div>` : ""}</div><div class="spacer"></div>${extra}</header>`;

  // ---------------------------------------------------------------- map
  // Map provider: Google Maps when the backend has GOOGLE_MAPS_API_KEY, else OpenStreetMap (Leaflet). Whenever Google is
  // not used the reason is shown on the map, and the OpenStreetMap map is labelled as such: never a fake Google map.
  const handlers = { onSelect: (id) => select(id, false), onCamera: (id) => selectCamera(id, false) };
  const lm = {
    impl: null, kind: null,
    focusCamera: (...a) => (lm.impl ? lm.impl.focusCamera(...a) : false), focus: (...a) => (lm.impl ? lm.impl.focus(...a) : false),
    update: (a) => lm.impl && lm.impl.update(a), destroy: () => { window.__sxOnGmAuthFail = null; if (lm.impl) lm.impl.destroy(); },
  };
  let mapReady = false;
  const note = (msg) => { const n = $("#map-note", root); if (n) { n.hidden = !msg; n.textContent = msg || ""; } };
  let osmStart = null;
  const startOsm = (reason) => (osmStart = osmStart || startOsmNow(reason));       // single flight: auth failure and load failure can both fire
  async function startOsmNow(reason) {
    const host = $("#dmap", root); if (!host) return;
    if (lm.impl) { try { lm.impl.destroy(); } catch { /* already gone */ } lm.impl = null; mapReady = false; }
    host.innerHTML = ""; host.className = "dmap-host";
    const osm = new LiveMap(host, handlers);
    await osm.init();
    lm.impl = osm; lm.kind = "osm"; mapReady = true; host.__leaflet = osm.map; if (reason) note(reason);
    drawMap();
  }
  (async () => {
    let cfg = { provider: "osm" };
    try { cfg = await api.mapConfig(); } catch { /* backend unreachable: the dashboard shows that elsewhere; use OSM */ }
    const mapError = (msg) => { const h = $("#dmap", root); if (h) { h.innerHTML = `<div class="map-fail" role="alert"><b>Google Maps is unavailable</b><span>${escapeHtml(msg)}</span></div>`; } note(""); };
    const failed = (msg) => (cfg.strict ? mapError(msg) : startOsm(`Google Maps could not be used: ${msg}. Showing OpenStreetMap instead.`));
    if (cfg.provider === "google" && !cfg.google_maps_api_key) { mapError("A Google Maps API key is required. Add GOOGLE_MAPS_API_KEY=<your key> to the server's .env and restart it (README → “Google Maps setup”). Set MAP_PROVIDER=osm to use OpenStreetMap instead."); return; }
    if (cfg.provider === "google" && cfg.google_maps_api_key) {
      window.__sxOnGmAuthFail = (msg) => { Promise.resolve(failed(msg)).catch(() => {}); };
      try {
        const g = new GoogleLiveMap($("#dmap", root), { apiKey: cfg.google_maps_api_key, mapId: cfg.map_id, ...handlers, canAct: canOperate,
          onAction: (kind, id) => { if (kind === "viewcam") selectCamera(id, true); else act(kind, id); } });
        await g.init();
        lm.impl = g; lm.kind = "google"; mapReady = true; $("#dmap", root).__gmap = g.map; drawMap(); return;
      } catch (e) { await failed(e.message); return; }
    }
    await startOsm(cfg.mode === "osm" ? "" : "Showing OpenStreetMap: no Google Maps key is configured (GOOGLE_MAPS_API_KEY). See README → Google Maps setup.");
  })().catch((e) => note(`Map library unavailable (${e.message}).`));
  $("#legend", root).innerHTML = legendHtml();
  function drawMap() {
    if (!mapReady || !st.d) return;
    lm.update({ incidents: st.show.incs ? mapIncidents() : [], cameras: st.show.cams ? mapCameras() : [], locations: st.d.locs, selectedId: st.selected, highlightCam: st.hlCam || st.selCam, showResolved: true, trackCam: st.trackCam });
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
    const by = (k) => d.cams.filter((c) => c.stream_status === k).length;
    const risky = act.filter((i) => i.risk_score !== null && i.risk_score !== undefined);
    const risk = live ? sm.overall_risk_score : (risky.length ? risky.reduce((a, i) => a + i.risk_score, 0) / risky.length : null);
    const resolved = live ? sm.resolved_incidents : d.incidents.filter((i) => i.status === "RESOLVED").length;
    const sc = live && sm.stream_counts ? sm.stream_counts : { LIVE: by("LIVE"), DEMO: by("DEMO"), PROCESSING: by("PROCESSING"), OFFLINE: by("OFFLINE"), ERROR: by("ERROR") };
    const online = sc.LIVE + sc.DEMO, offline = sc.OFFLINE + sc.ERROR;
    const PEN = { CRITICAL: 25, HIGH: 15, MEDIUM: 8, LOW: 3 };
    const factors = live && sm.safety_factors ? sm.safety_factors
      : { ...Object.fromEntries(Object.entries(PEN).map(([k, p]) => [`active_${k.toLowerCase()}`, act.filter((i) => i.severity === k).length * p])), offline_cameras: Math.min(20, 4 * offline) };
    const safety = live && sm.city_safety_score !== undefined ? sm.city_safety_score : Math.max(0, Math.min(100, 100 - Object.values(factors).reduce((x, y) => x + y, 0)));
    const why = Object.entries(factors).filter(([, v]) => v > 0).map(([k, v]) => `${k.replace(/_/g, " ")} −${v}`).join(", ") || "no deductions";
    const kp = [
      ["cameras", "Total cameras", live ? sm.total_cameras : d.cams.length, live ? `${sc.LIVE} live · ${sc.DEMO} demo · ${sc.PROCESSING} connecting` : "simulated cameras", "info"],
      ["check", "Online cameras", online, `${sc.LIVE} live · ${sc.DEMO} demo clip${sc.DEMO === 1 ? "" : "s"}`, "ok"],
      ["cameras", "Offline cameras", offline, offline ? `${sc.ERROR} with errors` : "all reachable", offline ? "warn" : "info"],
      ["incidents", "Active incidents", live ? sm.active_incidents : act.length, `${act.filter((i) => i.is_demo).length} from the demo detector`, "warn"],
      ["alerts", "Critical alerts", d.criticalAlerts, d.criticalAlerts ? "unacknowledged, need review" : "none waiting", d.criticalAlerts ? "critical" : "info"],
      ["check", "Resolved incidents", resolved, live ? `${sm.by_status.FALSE_ALARM} dismissed as false alarms` : "illustrative", "ok"],
      ["gauge", "City safety score", Math.round(safety), html`heuristic index, not a prediction`, safety >= 80 ? "ok" : safety >= 50 ? "warn" : "critical", `100 minus penalties: ${why}`],
    ];
    slot("kpis", kp.map((k) => k.map(String)), () => html`${kp.map(([ic, name, val, sub, tone, tip]) => html`<article class="glass kpi tone-${tone}" title="${tip || ""}"><div class="tile">${icon(ic, 20)}</div>
      <div class="kpi-body"><div class="kpi-label">${name}</div><div class="kpi-value">${val}</div><div class="kpi-sub">${sub}</div></div></article>`)}`);
  }
  function renderDemoBar() {
    const d = st.d, dm = d.demo, live = d.source === "live";
    const mon = dm ? dm.monitoring : 0;
    slot("demobar", [d.source, dm, canOperate, st.busyDemo], () => html`
      <div class="demo-head"><div><h2>Multi-hazard demo</h2>
        <div class="panel-sub">${live ? html`Seven demonstration cameras at Pune locations play <b>prerecorded or synthetic clips</b> through the real detection pipeline. They are not live CCTV.`
          : "Unavailable while the API is unreachable."}</div></div><div class="spacer"></div>
        <div class="demo-stats">${dm ? html`<span class="badge outline">${dm.cameras}/7 cameras</span><span class="badge ${mon ? "info" : "outline"}">${mon} analysing</span><span class="badge outline">${dm.demo_incidents} demo incident(s)</span>${dm.real_accident_clips ? "" : html`<span class="badge warn" title="Accident cameras use the synthetic crash clip">team accident clips not installed</span>`}` : ""}</div>
        <div class="cur-actions" role="group" aria-label="Demo controls">
          <button type="button" class="abtn go" data-demo="start" ${raw(!live || !canOperate || st.busyDemo ? "disabled" : "")}>${icon("check", 16)}Start Multi-Hazard Demo</button>
          <button type="button" class="abtn" data-demo="stop" ${raw(!live || !canOperate || !mon ? "disabled" : "")}>Stop Demo</button>
          <button type="button" class="abtn" data-demo="reset" ${raw(!live || !canOperate || !dm || st.busyDemo ? "disabled" : "")}>Reset Demo</button></div></div>
      ${!canOperate && live ? html`<p class="muted small">Demo controls need the operator role.</p>` : ""}`);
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
      ${i.camera_id ? html`<button type="button" class="abtn" data-viewcam="${i.camera_id}">${icon("cameras", 16)}View Camera</button>` : ""}
      <a class="abtn" href="#/incident/${i.id}" ${st.d.source === "demo" ? raw('data-demo-detail="1"') : ""}>${icon("eye", 16)}View Details</a>
      <button type="button" class="abtn go" data-act="ack" data-id="${i.id}" ${raw(dis)} ${raw(tip)} ${!["OPEN", "UNDER_REVIEW"].includes(i.status) ? "disabled" : ""}>${icon("check", 16)}Acknowledge</button>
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
    const box = $("#seldetail", root), media = $("#selmedia", root);
    const cam = st.selCam !== null ? st.d.cams.find((x) => x.id === st.selCam) : null;
    if (st.mediaCam !== (cam ? cam.id : null)) {                      // the preview video is built once per selection
      st.mediaCam = cam ? cam.id : null;
      if (!cam) media.innerHTML = "";
      else {
        mount(media, html`<div class="selvideo"><div class="selvideo-head"><b>${codeOf(cam)} · ${cam.name}</b><span class="muted small">${cam.video_label || ""}</span></div>
          ${cam.video_url && st.d.source === "live" ? raw(`<video controls muted loop playsinline autoplay aria-label="${escapeHtml(`Video of ${cam.name}`)}"></video>`) : html`<div class="cctv-note"><b>No video</b>${st.d.source === "demo" ? "Simulated camera." : "This camera has no browser-playable clip."}</div>`}</div>`);
        const v = $("video", media); if (v) { v.src = api.cameraVideoSrc(cam); v.play().catch(() => {}); }
      }
    }
    const i = cam ? null : st.d.incidents.find((x) => x.id === st.selected);
    const sig = JSON.stringify(cam ? ["cam", cam.id, cam.status, cam.detection_status, cam.monitoring_job_id, cam.active_incidents, cam.last_seen_at, st.trackCam === cam.id, st.d.incidents.filter((x) => x.camera_id === cam.id && ACTIVE.includes(x.status)).map((x) => [x.id, x.status])]
      : i ? [i.id, i.status, i.severity, i.last_detection_at, i.risk_score] : null);
    if (st.sigs.sel === sig) return; st.sigs.sel = sig;
    if (cam) {
      const [cls, txt] = camState(cam), incs = st.d.incidents.filter((x) => x.camera_id === cam.id && ACTIVE.includes(x.status)).sort(bySeverity);
      mount(box, html`<div class="seldetail camdetail"><div class="sel-head"><span class="tile">${icon("cameras", 18)}</span><b>${codeOf(cam)} · ${cam.name}</b><span class="badge ${cls === "offline" ? "bad" : "ok"}">${txt}</span>
          ${cam.scenario ? html`<span class="badge info">${SCEN[cam.scenario] || label(cam.scenario)} scenario</span>` : ""}<span class="badge outline">${DET_TXT[cam.detection_status] || "Not started"}</span></div>
        <dl class="kv sel-kv"><dt>Location</dt><dd>${cam.address || cam.location_name || "—"}</dd>
          <dt>Coordinates</dt><dd class="mono">${cam.latitude !== null && cam.latitude !== undefined ? `${cam.latitude.toFixed(4)}, ${cam.longitude.toFixed(4)}` : "not set"}${cam.is_demo ? " · demo placement" : ""}</dd>
          <dt>Detection</dt><dd>${cam.detection_method || "n/a"}</dd><dt>Last activity</dt><dd>${cam.last_seen_at ? relTime(cam.last_seen_at) : "never"}</dd></dl>
        <div class="seclist"><b class="small">Active incidents (${incs.length})</b>${incs.length ? html`<ul class="alertlist">${incs.map((x) => html`<li>${severityBadge(x.severity)}<div class="am"><b>${incId(x.id)}</b> ${label(x.incident_type)} · ${statusBadge(x.status)}</div><button type="button" class="abtn sm" data-locate="${x.id}">View</button></li>`)}</ul>` : html`<p class="muted small">None for this camera.</p>`}</div>
        <div class="cur-actions sm"><button type="button" class="abtn" data-focus="${cam.id}">${icon("locations", 16)}Focus on map</button>
          <button type="button" class="abtn" data-track="${cam.id}" aria-pressed="${st.trackCam === cam.id}">${st.trackCam === cam.id ? "Stop tracking" : "Track camera"}</button>
          <a class="abtn" href="#/camera/${cam.id}">Camera page</a></div></div>`);
      return;
    }
    if (!i) { box.innerHTML = String(html`<p class="muted small seldesc">Click a marker or a camera tile, or use “View on Map” / “View Camera”, to see details here.</p>`); return; }
    mount(box, html`<div class="seldetail"><div class="sel-head"><span class="tile hz-${i.severity}">${raw(hazardIcon(i.incident_type, 18))}</span><b>${incId(i.id)} · ${label(i.incident_type)}</b>${severityBadge(i.severity)}${statusBadge(i.status)}${isResolved(i) ? html`<span class="badge outline">Resolved</span>` : html`<span class="badge info">Active</span>`}</div>
      <dl class="kv sel-kv"><dt>Camera</dt><dd>${i.camera_id ? codeOf({ id: i.camera_id }) : "none"}</dd><dt>Location</dt><dd>${i.location_name || "—"}</dd>
        <dt>Confidence</dt><dd>${i.peak_confidence === null || i.peak_confidence === undefined ? "n/a" : fmtPct(i.peak_confidence)}</dd><dt>Source</dt><dd>${provenance(i)}</dd>
        <dt>Time</dt><dd>${fmtTime(i.detection_timestamp)}</dd><dt>Position</dt><dd class="mono">${i.latitude !== null && i.latitude !== undefined ? `${i.latitude.toFixed(4)}, ${i.longitude.toFixed(4)}` : "n/a"}</dd></dl>
      ${actions(i, "sm")}</div>`);
  }
  // ---- camera grid: tiles are built once per camera set so the <video> elements keep playing across polls
  const SCEN = { FIRE: "Fire", SMOKE: "Smoke", ROAD_ACCIDENT: "Road accident", ELECTRICAL_SPARK: "Electrical hazard", PERSON_FALL: "Person fall" };
  const DET_TXT = { ANALYSING: "Analysing", COMPLETED: "Analysis complete", STOPPED: "Stopped", FAILED: "Failed", IDLE: "Not started" };
  function buildTiles() {
    const d = st.d, host = $("#camgrid", root);
    mount(host, html`${d.cams.map((c) => html`<li class="camtile2" data-cam="${c.id}">
      <div class="camvid" data-focus="${c.id}">
        ${c.video_url ? raw(`<video muted loop playsinline preload="metadata" autoplay aria-label="${escapeHtml(`Video preview of ${c.name}`)}"></video>`) : ""}
        <img class="detimg" alt="Latest analysed frame with detections" hidden>
        <div class="vidmsg">${c.video_url ? "" : d.source === "demo" ? "Simulated camera: no video" : (c.source_type === "FILE" ? "Video unavailable" : "Live source: no browser preview")}</div>
        <div class="camtags"><span class="badge outline mono">${codeOf(c)}</span>${c.scenario ? html`<span class="badge info">${SCEN[c.scenario] || label(c.scenario)}</span>` : ""}</div>
        <span class="camstate badge"></span></div>
      <div class="camcap2"><b>${c.name}</b><span class="muted small">${c.location_name || ""}</span></div>
      <div class="camlabel muted small">${c.video_label || ""}</div>
      <div class="camdet small"><span class="detbadge badge"></span><span class="incbadge"></span></div>
      <div class="cammeta small muted"></div>
      <div class="camact" role="group" aria-label="${c.name} controls">
        <button type="button" class="abtn sm" data-vid="toggle" aria-pressed="true">Pause</button>
        <button type="button" class="abtn sm" data-vid="det" aria-pressed="false" ${c.video_url ? "" : "disabled"} title="Show the latest frame the detector analysed, with boxes">Detections</button>
        <button type="button" class="abtn sm" data-vid="full" ${c.video_url ? "" : "disabled"}>Full screen</button>
        <button type="button" class="abtn sm" data-focus="${c.id}">Focus map</button>
        <button type="button" class="abtn sm" data-camrun="${c.id}" ${canOperate && d.source === "live" ? "" : "disabled"}></button></div></li>`)}`);
    if (d.source === "live") for (const c of d.cams) {
      const v = $(`.camtile2[data-cam="${c.id}"] video`, host), src = api.cameraVideoSrc(c);
      if (v && src) { v.src = src; v.play().catch(() => {}); v.addEventListener("error", () => { const m = v.closest(".camvid").querySelector(".vidmsg"); m.textContent = "Video failed to load"; v.hidden = true; }); }
    }
    st.camSig = d.cams.map((c) => c.id).join(",") + d.source;
  }
  function renderCams() {
    const d = st.d, act = active(), q = st.query.toLowerCase();
    if (st.camSig !== d.cams.map((c) => c.id).join(",") + d.source) buildTiles();
    const mon = d.cams.filter((c) => c.detection_status === "ANALYSING" || c.monitoring_job_id).length;
    $("#cams-sub", root).textContent = d.source === "demo" ? "Simulated cameras, no video" : `${d.cams.length} camera(s) · ${mon} analysing · prerecorded or synthetic footage, not live CCTV`;
    $("#cams-empty", root).innerHTML = String(d.cams.length ? "" : html`<div class="cctv-note"><b>No cameras</b>Press “Start Multi-Hazard Demo” to create the seven demo cameras, or add a camera on the Cameras page.</div>`);
    for (const c of d.cams) {
      const li = $(`.camtile2[data-cam="${c.id}"]`, root); if (!li) continue;
      const inc = act.filter((i) => i.camera_id === c.id).sort(bySeverity)[0], [cls, txt] = camState(c);
      li.hidden = !!q && ![c.name, codeOf(c), c.scenario || "", inc ? text(inc) : ""].join(" ").toLowerCase().includes(q);
      li.classList.toggle("hl", st.hlCam === c.id); li.classList.toggle("sel", st.selCam === c.id);
      li.classList.remove("has-inc", "sev-CRITICAL", "sev-HIGH", "sev-MEDIUM", "sev-LOW");
      if (inc) li.classList.add("has-inc", `sev-${inc.severity}`);
      const state = li.querySelector(".camstate"); state.textContent = txt; state.className = `camstate badge ${cls === "offline" ? "bad" : "ok"}`;
      const det = li.querySelector(".detbadge"), ds = c.detection_status || "IDLE"; det.textContent = DET_TXT[ds] || ds; det.className = `detbadge badge ${ds === "ANALYSING" ? "info" : ds === "FAILED" ? "bad" : "outline"}`;
      const n = c.active_incidents ?? (inc ? 1 : 0), ib = li.querySelector(".incbadge");
      ib.innerHTML = String(n ? html`<span class="badge ${inc && inc.severity === "CRITICAL" ? "bad" : "warn"}">${n} active incident${n > 1 ? "s" : ""}${inc ? " · " + label(inc.incident_type) : ""}</span>` : html`<span class="muted">no active incident</span>`);
      const last = d.incidents.filter((i) => i.camera_id === c.id).sort((a, b) => new Date(b.last_detection_at) - new Date(a.last_detection_at))[0];
      const at = c.latitude !== null && c.latitude !== undefined ? `${Number(c.latitude).toFixed(4)}, ${Number(c.longitude).toFixed(4)}` : "coordinates not stored";
      li.querySelector(".cammeta").textContent = `${at} · ${last ? `last detection ${relTime(last.last_detection_at)} · ${label(last.incident_type)}${last.peak_confidence === null || last.peak_confidence === undefined ? "" : ` · confidence ${fmtPct(last.peak_confidence)}`}` : "no detections yet"}`;
      const run = li.querySelector("[data-camrun]"), running = !!c.monitoring_job_id;
      run.textContent = running ? "Stop camera" : "Start camera"; run.dataset.running = running ? "1" : "";
      run.dataset.job = c.monitoring_job_id || "";
    }
  }
  async function refreshSnaps() {
    if (st.d.source !== "live") return;
    const jobs = (st.d.det && st.d.det.jobs) || [];
    await Promise.all(st.d.cams.map(async (c) => {
      if (st.camMode.get(c.id) !== "det") return;
      const job = jobs.filter((j) => j.camera_id === c.id && j.has_snapshot).sort((a, b) => new Date(b.created_at) - new Date(a.created_at))[0];
      if (!job) return;
      try { const u = await api.snapshotUrl(job.id), old = st.detUrl.get(c.id); st.detUrl.set(c.id, u); if (old) URL.revokeObjectURL(old);
        const img = $(`.camtile2[data-cam="${c.id}"] .detimg`, root); if (img) img.src = u; } catch { /* no frame yet */ }
    }));
  }
  function renderHealth() {
    const d = st.d, m = d.det && d.det.model, h = d.health, clf = m && m.accident_classifier;
    const row = (k, v, cls = "") => html`<div class="hrow"><span>${k}</span><b class="${cls}">${v}</b></div>`;
    slot("health", [d.source, m, h && [h.status, h.database, h.active_jobs]], () => d.source !== "live" ? html`${head("System health", "API unreachable")}<div class="cctv-note"><b>No health data</b>The backend could not be reached.</div>` :
      html`${head("System health", "backend and detection pipeline")}
        <div class="hlist">${row("API", h && h.status === "ok" ? "Online" : "Unknown", h && h.status === "ok" ? "ok" : "bad")}
          ${row("Database", h && h.database === "ok" ? "OK" : "Unknown", h && h.database === "ok" ? "ok" : "bad")}
          ${row("Detector", m ? `${m.detector}${m.is_demo ? " (demo heuristics)" : ""}` : "n/a")}
          ${row("Trained hazard model", h && h.model_weights_present ? "Loaded" : "Not installed", h && h.model_weights_present ? "ok" : "warn")}
          ${row("Accident classifier (DenseNet-201 + ANN)", clf ? clf.state : "n/a", clf && clf.state === "ACTIVE" ? "ok" : "warn")}
          ${row("YOLOv4 vehicle stage", "Not available (weights not published)", "warn")}
          ${row("Active detection jobs", h ? h.active_jobs : "n/a")}</div>
        <p class="muted small">${m && m.is_demo ? "Demo mode: detections come from labelled heuristics, not validated models. " : ""}${clf && clf.state === "ACTIVE" ? "Road-accident candidates are confirmed by the reference classifier." : clf ? html`Accident candidates are <b>not</b> confirmed: ${clf.message}` : ""}</p>`);
  }
  function renderRecent() {
    const d = st.d, q = st.query.toLowerCase();
    const rows = d.incidents.slice().sort((a, b) => new Date(b.detection_timestamp) - new Date(a.detection_timestamp)).filter((i) => !q || text(i).includes(q)).slice(0, 8);
    slot("recent", [d.source, st.selected, q, rows.map((i) => [i.id, i.status, i.severity, i.risk_score])], () =>
      html`${head("Recent incidents", `${d.totalIncidents} recorded · latest ${rows.length}`, html`<a class="link-btn" href="#/incidents">All incidents →</a>`)}
        ${rows.length ? html`<div class="table-wrap"><table class="rt"><thead><tr><th>Incident</th><th>Hazard</th><th>Severity</th><th>Camera</th><th>Status</th><th>Detected</th><th><span class="sr-only">Actions</span></th></tr></thead><tbody>
          ${rows.map((i) => html`<tr class="${st.selected === i.id ? "selected" : ""} ${isResolved(i) ? "is-resolved" : ""}"><td class="mono"><a href="#/incident/${i.id}" title="View details">${incId(i.id)}</a>${i.is_demo ? raw(' <span class="badge demo" title="Demo detector or seeded record">Demo</span>') : ""}</td>
            <td>${label(i.incident_type)}<div class="muted small">${i.location_name || ""}</div></td><td>${severityBadge(i.severity)}</td><td class="mono">${i.camera_id ? codeOf({ id: i.camera_id }) : "—"}</td>
            <td>${statusBadge(i.status)}</td><td title="${fmtTime(i.detection_timestamp)}">${relTime(i.detection_timestamp)}</td>
            <td class="nowrap"><button type="button" class="abtn sm" data-locate="${i.id}" aria-label="View ${incId(i.id)} on map">Locate</button></td></tr>`)}</tbody></table></div>`
          : html`<div class="cctv-note"><b>No incidents recorded</b>${q ? "Nothing matches the search." : "The backend has no incident records."}</div>`}`);
  }
  function renderCrit() {
    const list = active().sort((a, b) => SEV_RANK[b.severity] - SEV_RANK[a.severity] || (b.risk_score || 0) - (a.risk_score || 0)).slice(0, 6);
    const crit = list.filter((i) => i.severity === "CRITICAL" || i.severity === "HIGH");
    const shown = crit.length ? crit : list;
    slot("crit", [st.d.source, shown.map((i) => [i.id, i.status, i.severity, i.risk_score]), st.selected], () => html`${head("Critical incidents", crit.length ? `${crit.length} critical or high, most severe first` : "no critical or high incidents right now")}
      ${shown.length ? html`<ul class="critlist">${shown.map((i) => html`<li><button type="button" class="${st.selected === i.id ? "sel" : ""}" data-crit="${i.id}">
          <span class="tile hz-${i.severity}">${raw(hazardIcon(i.incident_type, 16))}</span>
          <span class="cm"><b>${label(i.incident_type)}</b> <span class="muted small mono">${incId(i.id)}</span><br><span class="muted small">${i.location_name || "Unknown location"} · ${relTime(i.detection_timestamp)}</span></span>
          <span class="ce">${severityBadge(i.severity)}${statusBadge(i.status)}<span class="mono small">${i.risk_score === null || i.risk_score === undefined ? "n/a" : Math.round(i.risk_score)}</span></span></button></li>`)}</ul>`
        : html`<div class="cctv-note"><b>No active incidents.</b></div>`}`);
  }
  function renderTimeline() {
    const d = st.d, items = d.activity || [];
    slot("timeline", [d.source, items.map((e) => e.id)], () => html`${head("Live activity timeline", d.source === "live" ? "detections, critical alerts, acknowledgements, resolutions and camera status changes" : "Demo: no recorded activity", html`<a class="link-btn" href="#/logs">System logs →</a>`)}
      ${d.source === "live" ? activityList(items, "No activity recorded yet. Start the demo or a camera and events will appear here.") : html`<div class="cctv-note"><b>Unavailable in demo mode</b>The timeline shows recorded events only.</div>`}`);
  }
  function renderAlerts() {
    const d = st.d;
    const LIFE = { ACTIVE: ["bad", "Active"], ACKNOWLEDGED: ["info", "Acknowledged"], RESOLVED: ["ok", "Resolved"] };
    slot("alerts", [d.source, d.alerts.map((a) => [a.id, a.lifecycle, a.severity, a.risk_score]), st.selAlert], () =>
      html`${head("Live alert feed", d.source === "demo" ? "Demo: no alert records" : `${d.alertsTotal} unacknowledged · latest ${d.alerts.length}`, html`<a class="link-btn" href="#/alerts">Alert history →</a>`)}
        ${d.alerts.length ? html`<ul class="alertlist feed">${d.alerts.map((a) => html`<li class="${st.selAlert === a.id ? "sel" : ""} ${a.lifecycle === "RESOLVED" ? "done" : ""}" data-alert-row="${a.id}" data-incident="${a.incident_id}" tabindex="0">
          <span class="tile hz-${a.severity}">${raw(hazardIcon(a.incident_type, 16))}</span>
          <div class="am"><div><b>${label(a.incident_type)}</b> ${severityBadge(a.severity)} <span class="badge ${LIFE[a.lifecycle][0]}">${LIFE[a.lifecycle][1]}</span> ${a.is_demo ? demoBadge() : ""}</div>
            <div class="muted small mono">ALT-${String(a.id).padStart(4, "0")} · ${incId(a.incident_id)} · ${relTime(a.created_at)} · risk ${a.risk_score === null ? "n/a" : Math.round(a.risk_score)}</div>
            <div class="small dim">${a.camera_name ? `${a.camera_code || ""} ${a.camera_name}` : "no camera"} · ${a.has_location ? (a.location_name || "located") : html`<span class="noloc">Location unavailable</span>`}</div></div>
          <div class="feed-acts">
            <button type="button" class="abtn sm" data-locate-alert="${a.incident_id}" ${a.has_location ? "" : "disabled"} title="${a.has_location ? "Focus the map" : "Location unavailable"}">Locate</button>
            ${canOperate && a.lifecycle === "ACTIVE" ? html`<button type="button" class="abtn sm" data-ack-alert="${a.id}">Acknowledge</button>` : ""}
            ${canOperate && a.lifecycle !== "RESOLVED" ? html`<button type="button" class="abtn sm go" data-resolve-alert="${a.id}">Resolve</button>` : ""}</div></li>`)}</ul>`
          : html`<div class="cctv-note"><b>No alerts yet.</b></div>`}
        <p class="muted small" style="margin:8px 4px 0">Recommendation only. Nothing is sent to emergency services.</p>`);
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
    renderDateline(); renderDemoBar(); renderKpis(); renderCurrent(); renderSel(); renderCams(); renderRecent(); renderHealth(); renderAlerts(); renderCrit(); renderTimeline(); renderAnalytics(); fillCameraFilter(); drawMap();
    const n = mapIncidents().length, act = active().length;
    $("#map-sub", root).textContent = `${n} incident(s) shown (${act} active) · ${st.d.cams.length} camera(s) · ${st.d.locs.filter((l) => l.latitude !== null).length} location(s)${st.d.source === "demo" ? " · demo locations" : " · stored coordinates; seeded locations are illustrative demo locations"}`;
    if (st.d.source === "demo") {
      document.body.dataset.demoCounts = "1";
      for (const [id, v] of [["incidents", act], ["alerts", 0]]) { const el = document.getElementById(`count-${id}`); if (el) { el.textContent = String(v); el.classList.toggle("hidden", !v); } }
    } else delete document.body.dataset.demoCounts;
  }

  // ---------------------------------------------------------------- behaviour
  const scrollToMap = () => $("#dmap", root).scrollIntoView({ block: "nearest", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  function select(id, centre) {
    st.selected = id; st.selCam = null; st.sigs.sel = null; renderSel(); renderCams(); renderRecent(); drawMap();
    const i = st.d.incidents.find((x) => x.id === id), cam = i && i.camera_id ? st.d.cams.find((c) => c.id === i.camera_id) : null;
    if (centre && i) {
      const ok = cam && cam.latitude !== null && cam.latitude !== undefined ? lm.focusCamera(cam, st.d.locs, i) : lm.focus(i, st.d.locs);   // an incident is shown at its camera
      if (!ok) toast(`${incId(id)} has no stored coordinates, so it is not on the map.`, "info");
      scrollToMap();
    }
  }
  function selectCamera(id, centre) {
    st.selCam = id; st.selected = null; st.sigs.sel = null; renderSel(); renderCams(); renderRecent(); drawMap();
    const cam = st.d.cams.find((c) => c.id === id);
    if (centre && cam) { if (!lm.focusCamera(cam, st.d.locs)) toast(`${codeOf(cam)} has no stored coordinates.`, "info"); scrollToMap(); }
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

  function videoControl(btn) {
    const li = btn.closest(".camtile2"), id = Number(li.dataset.cam), v = $("video", li), img = $(".detimg", li);
    if (btn.dataset.vid === "toggle") { if (!v) return; if (v.paused) { v.play().catch(() => {}); btn.textContent = "Pause"; btn.setAttribute("aria-pressed", "true"); } else { v.pause(); btn.textContent = "Play"; btn.setAttribute("aria-pressed", "false"); } }
    else if (btn.dataset.vid === "full") { const box = $(".camvid", li); (box.requestFullscreen || box.webkitRequestFullscreen || (() => toast("Full screen is not supported here.", "info"))).call(box); }
    else if (btn.dataset.vid === "det") {
      const on = st.camMode.get(id) !== "det"; st.camMode.set(id, on ? "det" : "video"); btn.setAttribute("aria-pressed", String(on));
      img.hidden = !on; if (v) v.style.visibility = on ? "hidden" : "visible";
      if (on) refreshSnaps().then(() => { if (!img.src) toast("No analysed frame yet: start the camera first.", "info"); });
    }
  }
  async function runCamera(btn) {
    const id = Number(btn.closest(".camtile2").dataset.cam); btn.disabled = true;
    try {
      if (btn.dataset.running) { await api.stopDetection(btn.dataset.job); toast("Camera stopped", "success"); } else { await api.startDetection(id); toast("Camera started: analysing its clip", "success"); }
      await refresh();
    } catch (err) { errorToast(err); } finally { btn.disabled = false; }
  }
  async function demoControl(kind) {
    if (st.d.source !== "live" || st.busyDemo) return;
    if (kind === "reset" && !(await confirmDialog("Reset the demo? This deletes demo-detector incidents recorded on the seven demo cameras. Manual reports and other cameras are not touched."))) return;
    st.busyDemo = true; renderDemoBar();
    try {
      if (kind === "start") { const r = await api.demoStart(); toast(`Demo started on ${r.started.length} camera(s)${r.skipped.length ? `, ${r.skipped.length} already running or skipped` : ""}`, "success"); }
      else if (kind === "stop") { const r = await api.demoStop(); toast(`Stopped ${r.stopped.length} camera(s)`, "success"); }
      else { const r = await api.demoReset(); st.selected = null; st.selCam = null; st.seen = null; toast(`Demo reset: ${r.incidents_removed} demo incident(s) removed`, "success"); }
      st.sigs = {}; await refresh(); if (ctx.refreshSummary) ctx.refreshSummary();
    } catch (err) { errorToast(err); } finally { st.busyDemo = false; st.sigs.demobar = null; if (st.d) renderDemoBar(); }
  }

  const onClick = async (e) => {
    const t = e.target;
    const loc = t.closest("[data-locate]"); if (loc) return select(Number(loc.dataset.locate), true);
    const vc = t.closest("[data-viewcam]"); if (vc) { selectCamera(Number(vc.dataset.viewcam), true); return; }
    const fc = t.closest("[data-focus]"); if (fc) return selectCamera(Number(fc.dataset.focus), true);
    const tr = t.closest("[data-track]"); if (tr) { const id = Number(tr.dataset.track); st.trackCam = st.trackCam === id ? null : id; st.sigs.sel = null; renderSel(); drawMap(); return; }
    const tl = t.closest("[data-tool]"); if (tl) return onTool(tl.dataset.tool);
    const ci = t.closest("[data-crit]"); if (ci) return select(Number(ci.dataset.crit), true);
    const jp = t.closest("[data-jump]"); if (jp) { const el = document.getElementById(jp.dataset.jump) || root.querySelector(`#${jp.dataset.jump}`); if (el) el.scrollIntoView({ block: "start", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" }); return; }
    const vb = t.closest("[data-vid]"); if (vb) return videoControl(vb);
    const cr = t.closest("[data-camrun]"); if (cr) return runCamera(cr);
    const dm = t.closest("[data-demo]"); if (dm) return demoControl(dm.dataset.demo);
    const a = t.closest("[data-act]"); if (a) return act(a.dataset.act, Number(a.dataset.id));
    const la = t.closest("[data-locate-alert]"); if (la) { st.selAlert = null; return select(Number(la.dataset.locateAlert), true); }
    const ra = t.closest("[data-resolve-alert]");
    if (ra) { ra.disabled = true; try { await api.resolveAlert(ra.dataset.resolveAlert); toast("Resolved: the alert and incident stay in the history", "success"); await refresh(); if (ctx.refreshSummary) ctx.refreshSummary(); } catch (err) { errorToast(err); ra.disabled = false; } return; }
    const fr = t.closest("[data-alert-row]");
    if (fr && !t.closest("button,a")) { st.selAlert = Number(fr.dataset.alertRow); st.sigs.alerts = null; renderAlerts(); return select(Number(fr.dataset.incident), true); }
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
  const onTool = (t) => {
    if (!lm.impl) return toast("The map is still loading.", "info");
    if (t === "fitcams") { if (!st.show.cams) return toast("Turn the Cameras layer on first.", "info"); if (!mapCameras().some((c) => lm.impl.camLatLng(c, st.d.locs))) return toast("No camera with stored coordinates matches.", "info"); return lm.impl.fitCameras(); }
    if (t === "fitincs") { if (!st.show.incs) return toast("Turn the Incidents layer on first.", "info"); return lm.impl.fitIncidents() || toast("No shown incident has stored coordinates.", "info"); }
    if (t === "active") { const i = current(); if (!i) return toast("There is no active incident.", "info"); st.show.incs = true; $("#t-incs", root).checked = true; select(i.id, true); return; }
    if (t === "full") {
      const card = $(".mapcard", root);
      if (document.fullscreenElement) document.exitFullscreen(); else if (card.requestFullscreen) card.requestFullscreen().catch(() => toast("Fullscreen is not available in this browser.", "info"));
    }
  };
  const onFullscreen = () => {
    const on = !!document.fullscreenElement && document.fullscreenElement.classList.contains("mapcard");
    const b = $("#t-full", root); if (b) { b.textContent = on ? "Exit fullscreen" : "Fullscreen"; b.setAttribute("aria-pressed", String(on)); }
    setTimeout(() => lm.impl && lm.impl.invalidate && lm.impl.invalidate(), 150);
  };
  document.addEventListener("fullscreenchange", onFullscreen);
  const onFilter = (e) => {
    if (e.target.id === "t-cams" || e.target.id === "t-incs") { st.show[e.target.id === "t-cams" ? "cams" : "incs"] = e.target.checked; drawMap(); return; }
    if (e.target.id === "f-camstate") { st.f.camstate = e.target.value; drawMap(); return; } const m = { "f-hazard": "hazard", "f-severity": "severity", "f-status": "status", "f-camera": "camera" }[e.target.id]; if (m) { st.f[m] = e.target.value; renderAll(); } };
  const onSearch = (e) => { st.query = e.detail || ""; st.sigs = {}; if (st.d) renderAll(); };
  root.addEventListener("click", onClick); root.addEventListener("change", onFilter); window.addEventListener("sxsearch", onSearch);

  await refresh();
  const offExtras = mountExtras(root, { refreshSummary: () => ctx.refreshSummary && ctx.refreshSummary() });
  const offEvents = onEvents(["incident.", "alert.", "camera."], () => { if (!st.forceDemo) refresh().catch(() => {}); }, 500);
  st.timer = setInterval(() => { if (!st.forceDemo && !document.hidden) refresh().catch(() => {}); }, POLL_MS);
  return () => {
    offEvents(); offExtras(); clearInterval(st.timer); clearTimeout(st.hlTimer); window.removeEventListener("sxsearch", onSearch); document.removeEventListener("fullscreenchange", onFullscreen);
    st.ev.forEach((u) => u && URL.revokeObjectURL(u)); st.snap.forEach((u) => u && URL.revokeObjectURL(u)); st.detUrl.forEach((u) => u && URL.revokeObjectURL(u));
    delete document.body.dataset.demoCounts; lm.destroy();
  };
}
