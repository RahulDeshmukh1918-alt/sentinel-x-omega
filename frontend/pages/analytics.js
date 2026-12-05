// Analytics (design review slide 17): every figure is computed by the API from stored incidents and alerts.
// No model accuracy is shown because none has been measured.
import { api } from "../js/api.js";
import {
  $, HAZARDS, SEVERITIES, SEV_COLOR, STATUSES, columnChart, errorToast, fmtPct, hbars, html, mount, valueColumns,
} from "../js/dashboard.js";

const STATUS_COLOR = { OPEN: "var(--critical)", ACKNOWLEDGED: "var(--accent)", IN_PROGRESS: "var(--high)", RESOLVED: "var(--ok)", FALSE_ALARM: "var(--low)" };

export async function render(root) {
  let days = 14;
  mount(root, html`<div class="toolbar"><div class="field"><label for="days">Period (daily chart)</label>
    <select id="days"><option value="7">Last 7 days</option><option value="14" selected>Last 14 days</option><option value="30">Last 30 days</option><option value="90">Last 90 days</option></select></div>
    <p class="muted small" style="margin:0 0 8px">Computed live from stored records. Not detection performance — no accuracy figures exist until a trained model is evaluated.</p></div>
    <div id="charts" class="grid"><div class="loading">Loading analytics…</div></div>`);

  async function load() {
    const s = await api.summary(days);
    const daily = s.daily.map((d) => ({ label: d.date.slice(5), value: d.count }));
    $("#charts", root).innerHTML = String(html`
      ${s.demo_incidents ? html`<div class="banner warn"><div><strong>Includes demo records</strong>${s.demo_incidents} of ${s.total_incidents} incidents were produced by the demo detector and are counted below.</div></div>` : ""}
      <section class="stats">
        <div class="stat accent"><div class="stat-value">${s.total_incidents}</div><div class="stat-label">Total incidents</div><div class="stat-sub">${s.demo_incidents ? `${s.demo_incidents} from the demo detector` : "all sources"}</div></div>
        <div class="stat"><div class="stat-value">${fmtPct(s.average_peak_confidence)}</div><div class="stat-label">Average confidence</div><div class="stat-sub">mean peak detector confidence · not accuracy</div></div>
        <div class="stat ok"><div class="stat-value">${s.online_cameras} / ${s.total_cameras}</div><div class="stat-label">Online cameras</div><div class="stat-sub">opened successfully by a job</div></div>
        <div class="stat high"><div class="stat-value">${s.active_incidents}</div><div class="stat-label">Active incidents</div><div class="stat-sub">${s.critical_incidents} critical</div></div>
        <div class="stat"><div class="stat-value">${s.resolved_incidents}</div><div class="stat-label">Resolved</div><div class="stat-sub">${s.by_status.FALSE_ALARM} dismissed as false alarms</div></div>
      </section>
      <div class="grid split">
        <section class="card"><div class="card-head"><h2>Incidents by hazard type</h2><div class="spacer"></div><span class="muted small">all time</span></div>
          <div class="card-body">${valueColumns(HAZARDS.map((h) => [h, s.by_hazard[h]]))}</div></section>
        <section class="card"><div class="card-head"><h2>Incidents by status</h2></div><div class="card-body">${hbars(STATUSES.map((k) => [k, s.by_status[k]]), (k) => STATUS_COLOR[k])}</div></section>
      </div>
      <section class="card"><div class="card-head"><h2>Incidents per day</h2><div class="spacer"></div><span class="muted mono">${daily.reduce((a, b) => a + b.value, 0)} in period</span></div>
        <div class="card-body">${columnChart(daily)}</div></section>
      <div class="grid cols-3">
        <section class="card"><div class="card-head"><h2>Active incidents by severity</h2></div><div class="card-body">${hbars(SEVERITIES.slice().reverse().map((k) => [k, s.by_severity[k]]), (k) => SEV_COLOR[k])}</div></section>
        <section class="card"><div class="card-head"><h2>Average risk score by hazard</h2></div><div class="card-body">
          ${hbars(HAZARDS.map((h) => [h, s.average_risk_by_hazard[h]]), () => "var(--high)", (v) => v.toFixed(1))}
          <p class="muted small" style="margin:8px 0 0">Detector-derived incidents only; manual reports have no risk score.</p></div></section>
        <section class="card"><div class="card-head"><h2>Alert handling</h2></div><div class="card-body">
          ${hbars([["Active", s.alert_states.active], ["Acknowledged", s.alert_states.acknowledged], ["Dismissed", s.alert_states.dismissed]],
    (k) => ({ Active: "var(--critical)", Acknowledged: "var(--ok)", Dismissed: "var(--medium)" }[k]))}</div></section>
      </div>`);
  }
  $("#days", root).addEventListener("change", (e) => { days = Number(e.target.value); load().catch(errorToast); });
  await load();
  const t = setInterval(() => load().catch(() => {}), 15000);
  return () => clearInterval(t);
}
