// Analytics: every figure comes from GET /api/v1/analytics for the chosen date range and filters (incidents,
// cameras, risk, response). Nothing is random or estimated; empty ranges show empty states. No detection
// accuracy is shown because no model has been evaluated against ground truth.
import { api } from "../js/api.js";
import { onEvents } from "../js/realtime.js";
import {
  $, HAZARDS, SEVERITIES, SEV_COLOR, STATUSES, columnChart, donut, errorToast, fmtSeconds, fmtTime, hazardIcon, hbars, html,
  incId, label, lineChart, mount, options, raw, severityBadge, valueColumns,
} from "../js/dashboard.js";

const STATUS_COLOR = { OPEN: "var(--critical)", UNDER_REVIEW: "var(--medium, #f5b942)", ACKNOWLEDGED: "var(--accent)", IN_PROGRESS: "var(--high)", RESOLVED: "var(--ok)", FALSE_ALARM: "var(--low)" };
const STREAM_COLOR = { LIVE: "var(--ok)", DEMO: "var(--demo)", PROCESSING: "var(--accent)", OFFLINE: "var(--muted)", ERROR: "var(--critical)" };
const HAZARD_COLOR = { FIRE: "#ff4d5e", SMOKE: "#8796ad", ROAD_ACCIDENT: "#1e90ff", ELECTRICAL_SPARK: "#f2d230", PERSON_FALL: "#7c5cff" };
const LINE_COLORS = ["#1e90ff", "#16d9b0", "#ff4d5e", "#f2d230", "#7c5cff", "#ff9f1c"];
const empty = (msg) => html`<div class="cctv-note"><b>${msg}</b></div>`;
const kpi = (name, value, sub, tone = "info") => html`<article class="glass kpi tone-${tone}"><div class="kpi-body"><div class="kpi-label">${name}</div><div class="kpi-value">${value}</div><div class="kpi-sub">${sub}</div></div></article>`;

/** The whole analytics report (KPIs and every chart) for an /analytics response; also used by the Overview. */
export function analyticsBody(a) {
    const inc = a.incidents, cm = a.cameras, rk = a.risk, rs = a.response;
    const day = (r) => r.date.slice(5);
    const none = a.totals.incidents === 0;
    return html`
      <section class="kpis6">
        ${kpi("Incidents", a.totals.incidents, `${a.totals.alerts} alert(s) raised`)}
        ${kpi("Active", a.totals.active, `${inc.by_severity.CRITICAL} critical in range`, a.totals.active ? "warn" : "info")}
        ${kpi("Resolved", a.totals.resolved, `${a.totals.false_alarm} dismissed as false alarm`, "ok")}
        ${kpi("Average risk", rk.average ?? "—", rk.scored_incidents ? `max ${rk.max} · ${rk.scored_incidents} scored` : "no scored incidents", rk.average >= 75 ? "critical" : "info")}
        ${kpi("Acknowledge time", fmtSeconds(rs.acknowledgement.average_seconds), rs.acknowledgement.count ? `average of ${rs.acknowledgement.count} alert(s)` : "nothing acknowledged yet")}
        ${kpi("Resolution time", fmtSeconds(rs.resolution.average_seconds), rs.resolution.count ? `average of ${rs.resolution.count} incident(s)` : "nothing resolved yet")}
      </section>

      <h3 class="section-h">Incident analytics</h3>
      <div class="grid split">
        <section class="card"><div class="card-head"><h2>Incidents by hazard type</h2></div><div class="card-body">${none ? empty("No incidents in this range") : html`<div class="donut-wrap">${donut(HAZARDS.map((h) => [label(h), inc.by_hazard[h], HAZARD_COLOR[h]]), "incidents")}</div><dl class="kv right">${HAZARDS.map((h) => html`<dt>${label(h)}</dt><dd>${inc.by_hazard[h]}</dd>`)}</dl>`}</div></section>
        <section class="card"><div class="card-head"><h2>Incidents by severity</h2></div><div class="card-body">${none ? empty("No incidents in this range") : hbars(SEVERITIES.slice().reverse().map((k) => [k, inc.by_severity[k]]), (k) => SEV_COLOR[k])}</div></section>
      </div>
      <div class="grid split">
        <section class="card"><div class="card-head"><h2>Incidents over time</h2></div><div class="card-body">${none ? empty("No incidents in this range") : lineChart([
          { name: "All incidents", color: "var(--accent)", points: inc.over_time.map((r) => ({ label: day(r), value: r.total })) },
          { name: "Critical", color: "var(--critical)", points: inc.over_time.map((r) => ({ label: day(r), value: r.critical })) },
          { name: "Resolved", color: "var(--ok)", points: inc.over_time.map((r) => ({ label: day(r), value: r.resolved })) }])}</div></section>
        <section class="card"><div class="card-head"><h2>Active versus resolved</h2></div><div class="card-body"><div class="donut-wrap">${donut([
          ["Active", inc.active_vs_resolved.active, "var(--critical)"], ["Resolved", inc.active_vs_resolved.resolved, "var(--ok)"], ["False alarm", inc.active_vs_resolved.false_alarm, "var(--low)"]], "incidents")}</div>
          <dl class="kv right"><dt>Active</dt><dd>${inc.active_vs_resolved.active}</dd><dt>Resolved</dt><dd>${inc.active_vs_resolved.resolved}</dd><dt>False alarm</dt><dd>${inc.active_vs_resolved.false_alarm}</dd></dl></div></section>
      </div>

      <h3 class="section-h">Camera analytics</h3>
      <div class="grid split">
        <section class="card"><div class="card-head"><h2>Camera network</h2><div class="spacer"></div><span class="muted small">current state</span></div><div class="card-body">
          <section class="kpis4">${kpi("Total", cm.total, "configured")}${kpi("Online", cm.online, "opened successfully", "ok")}${kpi("Offline", cm.offline + cm.error, `${cm.error} with errors`, cm.offline + cm.error ? "warn" : "info")}${kpi("Detecting hazards", cm.detecting_hazards, "with an active incident in range", cm.detecting_hazards ? "critical" : "info")}</section>
          <h4 class="sub-h">Stream status</h4>
          ${cm.total ? html`<div class="donut-wrap">${donut(["LIVE", "DEMO", "PROCESSING", "OFFLINE", "ERROR"].map((k) => [k, cm.stream_status[k] || 0, STREAM_COLOR[k]]), "cameras")}</div>${hbars(["LIVE", "DEMO", "PROCESSING", "OFFLINE", "ERROR"].map((k) => [k, cm.stream_status[k] || 0]), (k) => STREAM_COLOR[k])}` : empty("No cameras configured")}
          <p class="muted small" style="margin:8px 0 0">DEMO = prerecorded clip; only a connected RTSP or webcam source counts as LIVE.</p></div></section>
        <section class="card"><div class="card-head"><h2>Incidents per camera</h2></div><div class="card-body">${cm.incidents_per_camera.length ? hbars(cm.incidents_per_camera.map((r) => [r.camera, r.count]), () => "var(--violet, #7c5cff)") : empty("No camera incidents in this range")}</div></section>
      </div>

      <section class="card"><div class="card-head"><h2>Camera detection activity</h2><div class="spacer"></div><span class="muted small">incidents per day, busiest cameras</span></div><div class="card-body">${cm.activity_timeline && cm.activity_timeline.length ? lineChart(cm.activity_timeline.map((s, k) => ({ name: s.camera, color: LINE_COLORS[k % LINE_COLORS.length], points: s.points.map((p) => ({ label: p.date.slice(5), value: p.count })) }))) : empty("No camera detections in this range")}</div></section>

      <h3 class="section-h">Risk analytics</h3>
      <div class="grid split">
        <section class="card"><div class="card-head"><h2>Risk score distribution</h2></div><div class="card-body">${rk.scored_incidents ? valueColumns(rk.distribution.map((r) => [r.range, r.count]), { height: 220, color: "var(--high)" }) : empty("No scored incidents in this range")}
          <p class="muted small" style="margin:6px 0 0">Detector incidents only; manual reports have no risk score.</p></div></section>
        <section class="card"><div class="card-head"><h2>Critical incident trend</h2></div><div class="card-body">${none ? empty("No incidents in this range") : columnChart(rk.critical_trend.map((r) => ({ label: day(r), value: r.count })), { color: "var(--critical)" })}</div></section>
      </div>
      <div class="grid split">
        <section class="card"><div class="card-head"><h2>Highest-risk incidents</h2></div><div class="card-body flush">${rk.highest.length ? html`<table><thead><tr><th>Incident</th><th>Hazard</th><th>Severity</th><th>Risk</th><th>Camera</th></tr></thead><tbody>
          ${rk.highest.map((r) => html`<tr><td><a href="#/incident/${r.id}">${incId(r.id)}</a></td><td>${raw(hazardIcon(r.hazard_type, 14))} ${label(r.hazard_type)}</td><td>${severityBadge(r.severity)}</td><td class="mono">${r.risk_score}</td><td>${r.camera || r.location || "—"}</td></tr>`)}</tbody></table>` : empty("No scored incidents in this range")}</div></section>
        <section class="card"><div class="card-head"><h2>Average risk by hazard</h2></div><div class="card-body">${Object.keys(rk.average_by_hazard).length ? hbars(HAZARDS.filter((h) => rk.average_by_hazard[h] !== undefined).map((h) => [h, rk.average_by_hazard[h]]), () => "var(--high)", (v) => v.toFixed(1)) : empty("No scored incidents in this range")}</div></section>
      </div>

      <h3 class="section-h">Response analytics</h3>
      <div class="grid cols-3">
        <section class="card"><div class="card-head"><h2>Alert acknowledgement time</h2></div><div class="card-body">${rs.acknowledgement.count ? html`<dl class="kv right"><dt>Average</dt><dd>${fmtSeconds(rs.acknowledgement.average_seconds)}</dd><dt>Median</dt><dd>${fmtSeconds(rs.acknowledgement.median_seconds)}</dd><dt>Slowest</dt><dd>${fmtSeconds(rs.acknowledgement.max_seconds)}</dd><dt>Alerts acknowledged</dt><dd>${rs.acknowledgement.count}</dd></dl>` : empty("No acknowledged alerts in this range")}</div></section>
        <section class="card"><div class="card-head"><h2>Incident resolution time</h2></div><div class="card-body">${rs.resolution.count ? html`<dl class="kv right"><dt>Average</dt><dd>${fmtSeconds(rs.resolution.average_seconds)}</dd><dt>Median</dt><dd>${fmtSeconds(rs.resolution.median_seconds)}</dd><dt>Slowest</dt><dd>${fmtSeconds(rs.resolution.max_seconds)}</dd><dt>Incidents closed</dt><dd>${rs.resolution.count}</dd></dl>` : empty("No closed incidents in this range")}</div></section>
        <section class="card"><div class="card-head"><h2>Response status</h2></div><div class="card-body">
          ${hbars(STATUSES.map((k) => [k, rs.incident_status[k]]), (k) => STATUS_COLOR[k])}
          <h4 class="sub-h">Alerts</h4>${hbars([["Active", rs.alert_lifecycle.ACTIVE], ["Acknowledged", rs.alert_lifecycle.ACKNOWLEDGED], ["Resolved", rs.alert_lifecycle.RESOLVED]], (k) => ({ Active: "var(--critical)", Acknowledged: "var(--accent)", Resolved: "var(--ok)" }[k]))}</div></section>
      </div>`;
}

export async function render(root) {
  const f = { days: "14", from: "", to: "", hazard: "", severity: "", camera: "" };
  const cams = await api.cameras().catch(() => []);
  mount(root, html`<div class="toolbar analytics-bar" role="group" aria-label="Analytics filters">
      <label class="field"><span>Period</span><select id="f-days"><option value="1">Last 24 hours</option><option value="7">Last 7 days</option><option value="14" selected>Last 14 days</option><option value="30">Last 30 days</option><option value="90">Last 90 days</option><option value="custom">Custom range…</option></select></label>
      <label class="field custom" hidden><span>From</span><input type="date" id="f-from"></label>
      <label class="field custom" hidden><span>To</span><input type="date" id="f-to"></label>
      <label class="field"><span>Hazard</span><select id="f-hazard">${options(HAZARDS, "", { blank: "All hazards" })}</select></label>
      <label class="field"><span>Severity</span><select id="f-severity">${options(SEVERITIES.slice().reverse(), "", { blank: "All severities" })}</select></label>
      <label class="field"><span>Camera</span><select id="f-camera"><option value="">All cameras</option>${cams.map((c) => html`<option value="${c.id}">${c.code || ""} ${c.name}</option>`)}</select></label>
      <div class="spacer"></div><span class="muted small" id="range-note"></span></div>
    <p class="muted small" style="margin:0 0 10px">Computed from stored records for the selected range and filters. Camera figures show the current state. Demo-detector incidents are included and are not real-world detections.</p>
    <div id="charts" class="grid"><div class="loading">Loading analytics…</div></div>`);

  const params = () => {
    const q = { hazard_type: f.hazard, severity: f.severity, camera_id: f.camera };
    if (f.days === "custom" && f.from) {
      q.date_from = new Date(`${f.from}T00:00:00`).toISOString();
      if (f.to) q.date_to = new Date(`${f.to}T23:59:59`).toISOString();
    } else q.days = f.days === "custom" ? 14 : f.days;
    return q;
  };

  async function load() {
    const a = await api.analytics(params());
    $("#range-note", root).textContent = `${fmtTime(a.range.from).split(",")[0]} → ${fmtTime(a.range.to).split(",")[0]} · ${a.range.days} day(s), daily buckets in UTC`;
    $("#charts", root).innerHTML = String(analyticsBody(a));
  }

  const reload = () => load().catch((err) => { if (err.status !== 401) errorToast(err); });
  root.addEventListener("change", (e) => {
    const key = { "f-days": "days", "f-from": "from", "f-to": "to", "f-hazard": "hazard", "f-severity": "severity", "f-camera": "camera" }[e.target.id];
    if (!key) return;
    f[key] = e.target.value;
    if (key === "days") root.querySelectorAll(".custom").forEach((el) => { el.hidden = f.days !== "custom"; });
    if (f.days === "custom" && !f.from) return;   // wait for a start date
    reload();
  });
  await load();
  const off = onEvents(["incident.", "alert.", "camera."], reload, 1500);
  const t = setInterval(() => { if (!document.hidden) reload(); }, 20000);
  return () => { off(); clearInterval(t); };
}
