import { api, session } from "../js/api.js";
import {
  $, $$, ACTIVE, camCode, confirmDialog, demoBadge, sourceName, errorToast, html, incId, label, mount, raw, relTime,
  riskMeter, severityBadge, statusBadge, toast,
} from "../js/dashboard.js";
import {
  DEMO_BY_HOUR, DEMO_CAMERAS, DEMO_HAZARD_MIX, DEMO_INCIDENTS, DEMO_KPI, DEMO_LABEL, DEMO_LOCATIONS, DEMO_PINS, DEMO_SIDEBAR_COUNTS,
} from "../js/demo-data.js";
import {
  auditTimeline, bySeverity, cameraCard, filterChip, glassPanel, icon, incidentRow, kpiCard, mapMarker, ringGauge, shareBar, sparkline, statusPill, statusText,
} from "../js/ui.js";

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


// ================================================================= Situation overview (glass command center)
const DEMO_KEY = "sx_overview_demo";
const POLL_MS = 5000;
const KM_PER_DEG_LAT = 111.2;
const dateLine = () => new Date().toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric" });

/** Add display fields (camera code, relative time) shared by live and demo incidents. */
function decorate(inc, cams) {
  const cam = cams.find((c) => c.id === inc.camera_id);
  return { ...inc, camera_code: inc.camera_id ? camCode(Math.abs(inc.camera_id)) : "—", location_name: inc.location_name || (cam && cam.location_name) || null, when: relTime(inc.detection_timestamp) };
}
const worstAt = (incidents, locId) => incidents.filter((i) => i.location_id === locId && ACTIVE.includes(i.status)).sort(bySeverity)[0];

/** Map lat/lon → percent inside a bounding box (north up). */
function projector(points) {
  const lats = points.map((p) => p.lat), lons = points.map((p) => p.lon);
  let [la0, la1, lo0, lo1] = [Math.min(...lats), Math.max(...lats), Math.min(...lons), Math.max(...lons)];
  const padLa = Math.max((la1 - la0) * 0.18, 0.02), padLo = Math.max((lo1 - lo0) * 0.18, 0.03);
  la0 -= padLa; la1 += padLa; lo0 -= padLo; lo1 += padLo;
  return { la0, la1, lo0, lo1, x: (lon) => ((lon - lo0) / (lo1 - lo0)) * 100, y: (lat) => (1 - (lat - la0) / (la1 - la0)) * 100 };
}

function sceneSvg() {
  // Synthetic CCTV-style frame drawn in code: silhouettes of an intersection and a fire-like glow. Not real footage.
  return `<svg class="scene" viewBox="0 0 800 370" preserveAspectRatio="xMidYMid slice" role="img" aria-label="Synthetic illustration of a street intersection with a fire-like glow and a red detection box">
  <defs><linearGradient id="sk" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#070c18"/><stop offset="1" stop-color="#16101a"/></linearGradient>
  <radialGradient id="gl" cx="50%" cy="55%" r="55%"><stop offset="0" stop-color="#fff2b0"/><stop offset="0.25" stop-color="#ffb23a"/><stop offset="0.6" stop-color="#ff5a1f" stop-opacity="0.65"/><stop offset="1" stop-color="#ff3b1f" stop-opacity="0"/></radialGradient>
  <radialGradient id="hz" cx="50%" cy="60%" r="60%"><stop offset="0" stop-color="#ff7a2a" stop-opacity="0.38"/><stop offset="1" stop-color="#ff7a2a" stop-opacity="0"/></radialGradient>
  <pattern id="sl" width="4" height="4" patternUnits="userSpaceOnUse"><rect width="4" height="1" fill="#fff" opacity="0.035"/></pattern></defs>
  <rect width="800" height="370" fill="url(#sk)"/>
  <g fill="#0b1220"><rect x="0" y="120" width="120" height="250"/><rect x="130" y="80" width="90" height="290"/><rect x="230" y="150" width="110" height="220"/><rect x="470" y="130" width="100" height="240"/><rect x="580" y="70" width="95" height="300"/><rect x="690" y="140" width="110" height="230"/></g>
  <g fill="#f6c445" opacity="0.5"><rect x="20" y="150" width="6" height="8"/><rect x="48" y="190" width="6" height="8"/><rect x="150" y="110" width="6" height="8"/><rect x="180" y="170" width="6" height="8"/><rect x="600" y="100" width="6" height="8"/><rect x="640" y="160" width="6" height="8"/><rect x="710" y="180" width="6" height="8"/></g>
  <polygon points="0,300 800,300 800,370 0,370" fill="#0a0f1a"/><polygon points="300,230 500,230 760,370 40,370" fill="#101727"/>
  <g stroke="#cfd8e8" stroke-opacity="0.45" stroke-width="3" stroke-dasharray="14 12"><line x1="400" y1="232" x2="400" y2="370"/></g>
  <rect x="0" y="250" width="800" height="14" fill="#0e1524"/>
  <ellipse cx="400" cy="205" rx="190" ry="120" fill="url(#hz)"/>
  <path d="M400 118 C 430 150 455 168 440 205 C 430 228 372 232 362 205 C 352 178 380 160 400 118 Z" fill="url(#gl)"/>
  <path d="M405 150 C 420 172 432 184 420 205 C 412 220 385 220 382 203 C 380 188 396 176 405 150 Z" fill="#ffe08a" opacity="0.85"/>
  <g fill="none" stroke="#ff5a66" stroke-width="3"><rect x="330" y="104" width="140" height="132" rx="3"/></g>
  <g stroke="#ff5a66" stroke-width="6" fill="none"><path d="M330 126V104h22M448 104h22v22M470 214v22h-22M352 236h-22v-22"/></g>
  <rect width="800" height="370" fill="url(#sl)"/></svg>`;
}

function mapSection(model) {
  const pts = model.pins;
  const pr = projector(pts);
  const kmLon = KM_PER_DEG_LAT * Math.cos(((pr.la0 + pr.la1) / 2) * Math.PI / 180);
  const scalePct = Math.min(40, (5 / ((pr.lo1 - pr.lo0) * kmLon)) * 100);
  const step = (pr.lo1 - pr.lo0) > 0.25 ? 0.1 : (pr.lo1 - pr.lo0) > 0.08 ? 0.05 : 0.02;
  // clamp into the visible area; a pin close to an earlier one gets its label underneath so labels do not collide
  const placedPins = [];
  pts.forEach((p) => {
    const x = Math.min(92, Math.max(8, pr.x(p.lon))), y = Math.min(78, Math.max(22, pr.y(p.lat)));
    const near = placedPins.find((q) => Math.abs(q.x - x) < 16 && Math.abs(q.y - y) < 9);
    if (near && x >= near.x) { if (near.x > 28) near.flipLeft = true; else near.up = true; }   // left pin's label moves away from its neighbour (above it when near the panel edge)
    placedPins.push({ x: +x.toFixed(1), y: +y.toFixed(1), tone: p.tone, code: p.code, place: p.place, state: p.state, ring: p.ring,
      low: !!near && y >= near.y, up: !!near && y < near.y });
  });
  const lines = [];
  for (let lo = Math.ceil(pr.lo0 / step) * step; lo < pr.lo1; lo += step) lines.push(`<i class="gl v" style="left:${pr.x(lo).toFixed(2)}%"></i><span class="gt lon" style="left:${pr.x(lo).toFixed(2)}%">${lo.toFixed(2)}°E</span>`);
  for (let la = Math.ceil(pr.la0 / step) * step; la < pr.la1; la += step) lines.push(`<i class="gl h" style="top:${pr.y(la).toFixed(2)}%"></i><span class="gt lat" style="top:${pr.y(la).toFixed(2)}%">${la.toFixed(2)}°N</span>`);
  return html`<div class="dmap" role="img" aria-label="Schematic map of camera locations; the list beside it gives the same information as text.">
    ${raw(lines.join(""))}
    <i class="sweep" aria-hidden="true"></i><svg class="river" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true"><path d="M0 62 C 18 52, 30 70, 46 60 S 76 48, 100 56" fill="none" stroke="#2a4a7a" stroke-width="1.6" stroke-linecap="round"/></svg>
    ${placedPins.map((p) => mapMarker(p))}
    <div class="north" aria-hidden="true">N${icon("navigation", 16)}</div>
    <div class="scale" style="width:${scalePct.toFixed(1)}%"><i></i>5 km</div>
    <div class="legend glass-lite" aria-label="Legend"><span><i class="critical"></i>Critical</span><span><i class="high"></i>High</span><span><i class="medium"></i>Medium</span><span><i class="offline"></i>Offline</span></div>
  </div>`;
}

export async function render(root) {
  const canOperate = session.hasRole("OPERATOR");
  const st = {
    forceDemo: localStorage.getItem(DEMO_KEY) === "1", mode: "live", filter: "ALL", tab: "live", selected: null, query: "",
    data: null, detail: null, localDemo: {}, authMsg: "", timer: null, busy: false, evidenceUrl: null,
  };

  // ---------------------------------------------------------------- data
  async function loadLive() {
    const [summary, inc, cams, locs] = await Promise.all([
      api.summary(14), api.incidents({ page_size: 100, active_only: true }), api.cameras(), api.locations(),
    ]);
    const incidents = inc.items.map((i) => decorate(i, cams));
    const hourAgo = Date.now() - 3600000;
    const recent = inc.items.filter((i) => new Date(i.detection_timestamp).getTime() > hourAgo).length;
    const offline = cams.filter((c) => c.status !== "ONLINE" && c.status !== "UNKNOWN");
    return {
      source: "live", summary, incidents, cams, locs,
      kpi: {
        active: summary.active_incidents, activeSub: `+${recent} in the last hour`,
        critical: summary.critical_incidents, criticalSub: "Need operator review",
        cams: `${summary.online_cameras}`, camsTotal: summary.total_cameras,
        camsSub: offline.length ? `${offline.slice(0, 2).map((c) => camCode(c.id)).join(", ")} shown as OFFLINE` : cams.some((c) => c.status === "UNKNOWN") ? `${cams.filter((c) => c.status === "UNKNOWN").length} not started yet` : "No camera reported offline",
        ack: "n/a", ackSub: "Not measured by the backend yet",
        trend: summary.daily.map((d) => d.count), trendTitle: "Incidents per day, last 14 days (recorded)",
        online: summary.online_cameras, total: summary.total_cameras,
      },
      mix: Object.entries(summary.by_hazard).filter(([, n]) => n > 0).map(([k, n]) => [label(k), n]).sort((a, b) => b[1] - a[1]),
      mixTitle: "Hazard mix (recorded counts)",
      counts: { incidents: summary.active_incidents, alerts: summary.unacknowledged_alerts },
    };
  }
  function loadDemo(reason) {
    const incidents = DEMO_INCIDENTS.map((i) => decorate({ ...i, ...(st.localDemo[i.id] || {}) }, DEMO_CAMERAS));
    return {
      source: "demo", reason, summary: null, incidents, cams: DEMO_CAMERAS, locs: DEMO_LOCATIONS,
      kpi: {
        active: DEMO_KPI.active, activeSub: `+${DEMO_KPI.plusLastHour} in the last hour`, critical: DEMO_KPI.critical, criticalSub: "Need operator review",
        cams: String(DEMO_KPI.camerasOnline), camsTotal: DEMO_KPI.camerasTotal, camsSub: "CAM-009 shown as OFFLINE",
        ack: DEMO_KPI.ack, ackSub: "Demo figure, not measured",
        trend: [3, 4, 2, 5, 6, 4, 7], trendTitle: "Incidents per day (illustrative demo values)",
        online: DEMO_KPI.camerasOnline, total: DEMO_KPI.camerasTotal,
      },
      mix: DEMO_HAZARD_MIX, mixTitle: "Hazard mix (demo counts)", counts: DEMO_SIDEBAR_COUNTS,
    };
  }
  async function load() {
    if (st.forceDemo) { st.data = loadDemo("chosen"); return; }
    try { st.data = await loadLive(); st.authMsg = ""; }
    catch (err) {
      if (err.status === 401) return;            // app.js shows the sign-in screen
      st.data = loadDemo(err.status === 0 ? "unreachable" : "error");
      st.authMsg = err.status === 403 ? "Your role is not allowed to read this data." : "";
    }
  }

  // ---------------------------------------------------------------- view model helpers
  const visible = () => {
    const q = st.query.toLowerCase();
    return st.data.incidents.filter((i) => ACTIVE.includes(i.status)).sort(bySeverity)
      .filter((i) => st.filter === "ALL" || i.severity === st.filter)
      .filter((i) => !q || [label(i.incident_type), i.location_name, i.camera_code, i.severity].join(" ").toLowerCase().includes(q));
  };
  const selectedIncident = () => {
    const all = st.data.incidents.filter((i) => ACTIVE.includes(i.status)).sort(bySeverity);
    return all.find((i) => i.id === st.selected) || all[0] || null;
  };
  const pinsFor = (d) => {
    if (d.source === "demo") return DEMO_PINS;
    const out = [];
    for (const loc of d.locs) {
      if (loc.latitude === null || loc.latitude === undefined) continue;
      const cam = d.cams.find((c) => c.location_id === loc.id);
      const w = worstAt(d.incidents, loc.id);
      const tone = w ? w.severity.toLowerCase() : cam && cam.status === "ONLINE" ? "low" : "offline";
      out.push({ code: cam ? camCode(cam.id) : "LOC", place: loc.name, lat: loc.latitude, lon: loc.longitude, tone: tone === "low" ? "medium" : tone,
        state: w ? w.severity : cam ? cam.status : "NO CAMERA", ring: !!w && w.severity === "CRITICAL" });
    }
    return out;
  };
  const camList = (d) => d.cams.map((c) => {
    const loc = d.locs.find((l) => l.id === c.location_id);
    const coords = loc && loc.latitude !== null && loc.latitude !== undefined ? `${loc.latitude.toFixed(4)}, ${loc.longitude.toFixed(4)}` : "no coordinates";
    const off = c.status !== "ONLINE" && c.status !== "UNKNOWN";
    const state = off ? "offline" : d.source === "demo" ? "simulated" : "online";
    return { code: d.source === "demo" ? camCode(Math.abs(c.id)) : camCode(c.id), name: c.location_name || c.name, coords, state, stateText: state.toUpperCase() };
  });

  // ---------------------------------------------------------------- render
  function sourceBanner(d) {
    if (d.source === "live") return html`<span class="src-note">${statusPill("Source: live API", "ok", "Figures below come from the backend")}</span>`;
    const why = { chosen: "You chose to show illustrative data.", unreachable: "The API could not be reached.", error: "The API returned an error." }[d.reason];
    return html`<span class="src-note">${statusPill("DEMO DATA · simulated live feed", "demo", why)} <span>${why}</span></span>`;
  }
  function panelLive(d) {
    const sel = selectedIncident();
    const tabs = [["live", "Live"], ["evidence", "Evidence"], ["timeline", "Timeline"]];
    let body;
    if (st.tab === "live") body = html`<div class="cctv">${raw(sceneSvg())}
        <span class="chip-ov glass-lite c-tl det-label">FIRE · 91% · DEMO</span><span class="chip-ov glass-lite c-tr"><i class="recdot" aria-hidden="true"></i>REC · FRAME 1240 · 00:06:12</span>
        <span class="chip-ov glass-lite c-bl">Synthetic clip, not real footage</span><span class="chip-ov glass-lite c-br">ILLUSTRATIVE DEMO DATA</span></div>
      <div class="stat-tiles"><div class="stile"><div class="k">Frames analysed</div><div class="v">1,240</div></div>
        <div class="stile"><div class="k">Hits in window</div><div class="v">6 of 8 <small>confirmed</small></div></div>
        <div class="stile"><div class="k">Incidents created</div><div class="v">1</div></div></div>`;
    else if (st.tab === "evidence") body = evidenceBody(d, sel);
    else body = timelineBody(d, sel);
    return glassPanel({
      title: "Live monitoring", subtitle: "CAM-001 Pune Junction (demo feed)", cls: "mon-panel",
      actions: html`<div class="tabs" role="tablist" aria-label="Monitoring view">${tabs.map(([k, t]) => html`<button type="button" role="tab" id="tab-${k}" data-tab="${k}" aria-selected="${st.tab === k ? "true" : "false"}">${t}</button>`)}</div>${statusPill("PROCESSING", "info", "Illustrative status of the demo feed")}`,
      body: html`<div role="tabpanel" aria-labelledby="tab-${st.tab}" class="tabbody" id="tabbody">${body}</div>`,
    });
  }
  const evidenceBody = (d, sel) => {
    if (d.source === "demo" || !sel) return html`<div class="cctv-note"><b>No stored evidence in demo mode</b>Evidence frames are saved by the backend when a detector confirms an incident. Switch to live data to view them.</div>`;
    return st.evidenceUrl
      ? html`<div class="cctv"><img src="${st.evidenceUrl}" alt="Evidence frame stored for ${incId(sel.id)}" style="width:100%;height:100%;object-fit:cover"><span class="chip-ov glass-lite c-bl">${incId(sel.id)} · stored evidence frame</span></div>`
      : html`<div class="cctv-note"><b>Evidence for ${incId(sel.id)}</b>${st.evidenceMsg || "Loading the stored frame…"}</div>`;
  };
  const timelineBody = (d, sel) => {
    if (d.source === "demo" || !sel) return html`<div class="cctv-note"><b>Timeline (illustrative)</b>Detected → needs review → awaiting operator decision. Live mode shows the incident's audit trail.</div>`;
    const hist = st.detail && st.detail.id === sel.id ? st.detail.history : null;
    if (!hist) return html`<div class="cctv-note"><b>Loading…</b>Fetching the audit trail for ${incId(sel.id)}.</div>`;
    return html`<ol class="audit" aria-label="Audit trail">${hist.slice(0, 8).map((h) => html`<li class="done"><span class="audit-dot" aria-hidden="true"></span><span><b>${h.action.replace(/_/g, " ").toLowerCase()}</b> · ${h.message} <span class="muted">· ${relTime(h.timestamp)}</span></span></li>`)}</ol>`;
  };

  function panelQueue(d) {
    const act = d.incidents.filter((i) => ACTIVE.includes(i.status));
    const n = (sev) => act.filter((i) => i.severity === sev).length;
    const chips = [["ALL", "All", act.length], ["CRITICAL", "Critical", n("CRITICAL")], ["HIGH", "High", n("HIGH")], ["MEDIUM", "Medium", n("MEDIUM")], ...(n("LOW") ? [["LOW", "Low", n("LOW")]] : [])];
    const rows = visible().slice(0, 5);
    const selId = (selectedIncident() || {}).id;
    return glassPanel({
      title: "Incident queue", subtitle: d.source === "demo" ? "Illustrative incidents, sorted by severity" : "Active incidents, most severe first", cls: "queue-panel",
      body: html`<div class="chips" role="group" aria-label="Filter by severity">${chips.map(([k, t, c]) => filterChip({ key: k, text: t, count: c, on: st.filter === k }))}</div>
        ${rows.length ? html`<ul class="inc-list" id="inc-list">${rows.map((r) => incidentRow(r))}</ul>` : html`<div class="cctv-note"><b>No incidents match</b>${act.length ? "Change the filter or clear the search." : "There are no active incidents."}</div>`}
        <a class="link-btn" href="#/incidents">Open all incidents →</a>`,
    }).toString().replace(new RegExp(`(data-incident="${selId}")`), '$1 data-sel="1"');
  }

  function panelResponse(d) {
    const sel = selectedIncident();
    if (!sel) return glassPanel({ title: "Recommended response", cls: "resp-panel", body: html`<div class="cctv-note"><b>Nothing to review</b>No active incident is selected.</div><p class="resp-note">Recommendation only. Nothing is sent to emergency services.</p>` });
    const demo = d.source === "demo";
    const detail = st.detail && st.detail.id === sel.id ? st.detail : null;
    const dept = (detail && detail.recommended_department) || sel.recommended_department || "Operator review";
    const decided = detail ? detail.response_actions.find((a) => a.status !== "RECOMMENDED") : null;
    const steps = [{ text: "Detected", done: true },
      { text: sel.status === "OPEN" ? "Needs review" : statusText(sel.status).toLowerCase().replace(/^./, (c) => c.toUpperCase()), done: sel.status !== "OPEN" },
      { text: decided ? `Operator decision: ${decided.status.toLowerCase()}` : "Awaiting operator decision", done: !!decided }];
    const disabled = !demo && !canOperate ? "disabled" : "";
    const tip = disabled ? "Your role cannot change incidents" : "";
    return glassPanel({
      title: "Recommended response", cls: `resp-panel ${sel.severity === "CRITICAL" ? "resp" : ""}`,
      subtitle: `${incId(sel.id).replace("INC-", demo ? "DEMO-" : "INC-")} · ${label(sel.incident_type)} · ${sel.location_name || "unknown location"}`,
      body: html`<div class="resp-top"><span class="resp-sev">${sel.severity} · ${sel.risk_score === null ? "n/a" : Math.round(sel.risk_score)}</span>${demo ? statusPill("DEMO", "demo") : ""}</div>
        <p class="resp-rec"><b>${dept}</b> · suggestion for operator review</p>
        <div class="resp-actions" role="group" aria-label="Operator actions for the selected incident" title="${tip}">
          <button type="button" class="abtn go" data-act="ack" ${disabled} ${sel.status !== "OPEN" ? "disabled" : ""}>${icon("check", 18)}Acknowledge</button>
          <button type="button" class="abtn" data-act="dismiss" ${disabled}>${icon("x", 18)}Dismiss</button>
          <button type="button" class="abtn" data-act="review">${icon("eye", 18)}Review</button></div>
        <p class="resp-note">Recommendation only. Nothing is sent to emergency services.${demo ? " Buttons change this demo view only (local demo)." : ""}</p>
        ${auditTimeline(steps)}`,
    });
  }

  function view() {
    const d = st.data;
    const k = d.kpi;
    const hourly = DEMO_BY_HOUR;
    const max = Math.max(...hourly, 1);
    const mixMax = Math.max(...d.mix.map((m) => m[1]), 1);
    const pins = pinsFor(d);
    const live = d.source === "live";
    return html`<div class="ov" id="ov">
      ${st.authMsg ? html`<div class="banner danger" role="alert"><div><strong>Not permitted</strong>${st.authMsg}</div></div>` : ""}
      <div class="dateline"><span class="demo-tag">${DEMO_LABEL}</span>
        <span class="when">${dateLine()} · Pune · ${live ? "refreshed every 5 s" : "demo data, not refreshing"}</span><span class="spacer"></span>
        ${sourceBanner(d)}
        <button type="button" class="abtn" id="toggle-demo" aria-pressed="${st.forceDemo ? "true" : "false"}">${icon("refresh", 16)}${st.forceDemo ? "Use live API data" : "Show illustrative demo data"}</button></div>
      <section class="kpis" aria-label="Key figures">
        ${kpiCard({ iconName: "incidents", label: "Active incidents", value: k.active, sub: k.activeSub, tone: "warn", viz: sparkline(k.trend, k.trendTitle) })}
        ${kpiCard({ iconName: "alerts", label: "Critical", value: k.critical, sub: k.criticalSub, tone: "critical", viz: shareBar(k.critical, k.active, "linear-gradient(90deg,#ff5a66,#ff9f1c)", `${k.critical} of ${k.active} active incidents are critical`) })}
        ${kpiCard({ iconName: "cameras", label: "Cameras online", value: k.cams, suffix: `/ ${k.camsTotal}`, sub: k.camsSub, tone: "ok", viz: ringGauge(k.total ? k.online / k.total : 0, "#4ade9b", `${k.online} of ${k.total} cameras online`) })}
        ${kpiCard({ iconName: "clock", label: "Time to acknowledge", value: k.ack, sub: k.ackSub, tone: "info" })}
      </section>
      <div class="row-mid">${panelLive(d)}${raw(panelQueue(d))}</div>
      <div class="row-bot">
        ${glassPanel({ title: "Incidents by hour (demo)", subtitle: "Illustrative: the backend has no hourly series", body: html`<div class="hourbars" role="img" aria-label="Bar chart of illustrative incidents per hour; the evening hours are highest">${hourly.map((v, h) => html`<div class="bar ${h >= 17 && h <= 21 ? "eve" : ""}" style="height:${Math.max(3, (v / max) * 100)}%" title="${String(h).padStart(2, "0")}:00 · ${v} (demo)"></div>`)}</div>
          <div class="hourlabels" aria-hidden="true">${hourly.map((_, h) => html`<span class="${h % 3 === 0 ? "show" : ""}">${String(h).padStart(2, "0")}</span>`)}</div>
          <div class="chart-key"><span><i></i>Other hours</span><span><i class="eve"></i>Evening peak (17:00–21:00)</span></div>` })}
        ${glassPanel({ title: d.mixTitle, subtitle: live ? "From /dashboard/summary" : "Illustrative counts", body: html`<div class="mix">${d.mix.length ? d.mix.map(([name, n]) => html`<div class="mix-row"><span>${name}</span><span class="mix-track"><i style="width:${(n / mixMax) * 100}%"></i></span><span class="mix-n">${n}</span></div>`) : html`<div class="cctv-note"><b>No incidents recorded yet</b></div>`}</div>` })}
        ${raw(panelResponse(d))}
      </div>
      <div class="row-map">
        ${glassPanel({ title: "Locations · Pune camera map", subtitle: live ? "Schematic, drawn from stored location coordinates" : "Illustrative demo locations, not verified deployed cameras",
          actions: html`<a class="link-btn" href="incident-map.html">Open incident map →</a>`, body: pins.length ? mapSection({ pins }) : html`<div class="cctv-note"><b>No locations with coordinates</b>Add coordinates on the Locations page to place cameras here.</div>` })}
        ${glassPanel({ title: "Camera network", subtitle: live ? `${d.cams.length} cameras from the API` : "Simulated camera states", body: html`<ul class="cam-list">${camList(d).length ? camList(d).map((c) => cameraCard(c)) : html`<li class="muted-note">No cameras registered.</li>`}</ul>` })}
      </div>
    </div>`;
  }

  function paint() {
    if (!st.data) return;
    const keepFocus = document.activeElement && document.activeElement.dataset ? { f: document.activeElement.dataset.filter, t: document.activeElement.dataset.tab, i: document.activeElement.dataset.incident, a: document.activeElement.dataset.act, d: document.activeElement.id } : null;
    mount(root, view());
    syncCounts();
    if (keepFocus) {
      const sel = keepFocus.f ? `[data-filter="${keepFocus.f}"]` : keepFocus.t ? `[data-tab="${keepFocus.t}"]` : keepFocus.i ? `[data-incident="${keepFocus.i}"]` : keepFocus.a ? `[data-act="${keepFocus.a}"]` : keepFocus.d === "toggle-demo" ? "#toggle-demo" : null;
      const el = sel && root.querySelector(sel);
      if (el) el.focus();
    }
    const row = root.querySelector('.inc-row[data-sel="1"]');
    if (row) row.classList.add("sel");
  }
  function syncCounts() {
    const c = st.data.counts;
    if (st.data.source === "demo") document.body.dataset.demoCounts = "1"; else delete document.body.dataset.demoCounts;
    const bell = document.getElementById("bell-n");
    if (bell && st.data.source === "demo") { bell.textContent = String(c.alerts); bell.classList.toggle("hidden", !c.alerts); }
    for (const [id, n] of [["incidents", c.incidents], ["alerts", c.alerts]]) {
      const el = document.getElementById(`count-${id}`);
      if (el) { el.textContent = String(n); el.classList.toggle("hidden", !n); }
    }
  }

  // ---------------------------------------------------------------- selected-incident detail (live only)
  async function loadDetail() {
    const sel = selectedIncident();
    st.detail = null;
    if (!sel || st.data.source !== "live") return;
    try { st.detail = await api.incident(sel.id); } catch { st.detail = null; }
    if (st.tab === "evidence") await loadEvidence();
  }
  async function loadEvidence() {
    const sel = selectedIncident();
    if (st.evidenceUrl) { URL.revokeObjectURL(st.evidenceUrl); st.evidenceUrl = null; }
    st.evidenceMsg = "";
    if (!sel || st.data.source !== "live") return;
    try { st.evidenceUrl = await api.evidenceUrl(sel.id); }
    catch (err) { st.evidenceMsg = err.code === "EVIDENCE_NOT_AVAILABLE" ? "No evidence frame was stored for this incident (manual reports have none)." : err.message; }
  }

  // ---------------------------------------------------------------- actions
  async function act(kind) {
    const sel = selectedIncident();
    if (!sel || st.busy) return;
    if (kind === "review") { if (st.data.source === "demo") { toast("Demo incident: there is no detail page. Switch to live data to open real incidents.", "info"); return; } location.hash = `#/incident/${sel.id}`; return; }
    const status = kind === "ack" ? "ACKNOWLEDGED" : "FALSE_ALARM";
    if (kind === "dismiss" && !(await confirmDialog(`Dismiss ${st.data.source === "demo" ? "this demo incident" : incId(sel.id)} as a false alarm? This is recorded in the audit trail.`))) return;
    if (st.data.source === "demo") {
      st.localDemo[sel.id] = { status }; st.data = loadDemo(st.data.reason); paint();
      toast(`Local demo only: ${kind === "ack" ? "acknowledged" : "dismissed"}. Nothing was sent to any service.`, "info");
      return;
    }
    st.busy = true;
    try {
      await api.updateIncident(sel.id, kind === "ack" ? { status } : { status, note: "Dismissed from the overview" });  // PATCH /incidents/{id}
      toast(kind === "ack" ? `${incId(sel.id)} acknowledged` : `${incId(sel.id)} dismissed`, "success");
      await refresh(true);
    } catch (err) { errorToast(err); }   // the view is only updated from the server's answer
    finally { st.busy = false; }
  }

  async function refresh(force = false) {
    const prevSel = st.selected;
    await load();
    if (!st.data) return;
    const sel = selectedIncident();
    if (force || (sel && sel.id !== prevSel) || !st.detail) { st.selected = sel ? sel.id : null; await loadDetail(); }
    paint();
  }

  // ---------------------------------------------------------------- events
  const onClick = async (e) => {
    const chip = e.target.closest("[data-filter]");
    if (chip) { st.filter = chip.dataset.filter; paint(); return; }
    const tab = e.target.closest("[data-tab]");
    if (tab) { st.tab = tab.dataset.tab; if (st.tab === "evidence") await loadEvidence(); paint(); return; }
    const row = e.target.closest("[data-incident]");
    if (row) { st.selected = Number(row.dataset.incident); await loadDetail(); paint(); return; }
    const a = e.target.closest("[data-act]");
    if (a) { act(a.dataset.act); return; }
    if (e.target.closest("#toggle-demo")) {
      st.forceDemo = !st.forceDemo; localStorage.setItem(DEMO_KEY, st.forceDemo ? "1" : "0"); st.selected = null; st.detail = null; await refresh(true);
    }
  };
  const onKey = (e) => {   // arrow keys move between queue rows
    const row = e.target.closest && e.target.closest(".inc-row");
    if (!row || (e.key !== "ArrowDown" && e.key !== "ArrowUp")) return;
    const rows = $$(".inc-row", root); const i = rows.indexOf(row);
    const next = rows[i + (e.key === "ArrowDown" ? 1 : -1)];
    if (next) { e.preventDefault(); next.focus(); }
  };
  const onSearch = (e) => { st.query = e.detail || ""; paint(); };
  root.addEventListener("click", onClick);
  root.addEventListener("keydown", onKey);
  window.addEventListener("sxsearch", onSearch);

  await refresh(true);
  st.timer = setInterval(() => { if (!st.forceDemo && !document.hidden) refresh().catch(() => {}); }, POLL_MS);
  return () => {
    clearInterval(st.timer);
    window.removeEventListener("sxsearch", onSearch);
    delete document.body.dataset.demoCounts;
    if (st.evidenceUrl) URL.revokeObjectURL(st.evidenceUrl);
  };
}
