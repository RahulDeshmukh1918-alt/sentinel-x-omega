// Alert desk (design review slide 16): severity-first alert queue with lifecycle controls and a
// breakdown of alert states. Acknowledge and Dismiss are stored by the backend and written to the audit trail.
import { api, session } from "../js/api.js";
import { dismissIncident } from "../js/actions.js";
import {
  $, ACTIVE, SEVERITIES, bindHazardFilter, donut, errorToast, fmtTime, getHazardFilter, hazardFilterControl, hazardIcon,
  html, incId, label, mount, options, raw, relTime, severityBadge, toast,
} from "../js/dashboard.js";

const BELL = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 8A6 6 0 006 8c0 7-3 9-3 9h18s-3-2-3-9M13.7 21a2 2 0 01-3.4 0"/></svg>';
const VIEWS = {
  active: { label: "Active", query: { status: "UNACKNOWLEDGED" } },
  acknowledged: { label: "Acknowledged", query: { status: "ACKNOWLEDGED" } },
  dismissed: { label: "Dismissed", query: { status: "ACKNOWLEDGED", incident_status: "FALSE_ALARM" } },
  all: { label: "All alerts", query: {} },
};

function alertState(a) {
  if (a.status === "UNACKNOWLEDGED") return html`<span class="badge bad"><span class="dot pulse"></span>Active</span>`;
  if (a.incident_status === "FALSE_ALARM") return html`<span class="badge outline">Dismissed</span>`;
  return html`<span class="badge ok">Acknowledged</span>`;
}

export async function render(root, { refreshSummary }) {
  const state = { view: "active", severity: "", page: 1 };
  const canOperate = session.hasRole("OPERATOR");
  let items = [];

  mount(root, html`<div class="desk">
    <section class="card"><div class="card-head"><div><h2>Alert queue</h2><div class="muted small" id="a-count">—</div></div><div class="spacer"></div>
        <div class="field"><label>Hazard</label>${hazardFilterControl()}</div>
        <div class="field" style="min-width:150px"><label for="a-view">Show</label><select id="a-view">${Object.entries(VIEWS).map(([k, v]) => html`<option value="${k}" ${k === state.view ? "selected" : ""}>${v.label}</option>`)}</select></div>
        <div class="field" style="min-width:150px"><label for="a-sev">Severity</label><select id="a-sev">${options(SEVERITIES, "", { blank: "All" })}</select></div></div>
      <div class="card-body flush" id="alert-list"><div class="loading">Loading alerts…</div></div><div class="pager" id="a-pager"></div></section>
    <aside class="grid">
      <section class="card"><div class="card-head"><div><h2>Alert handling</h2><div class="muted small">Live counts from the database · all hazards</div></div></div>
        <div class="card-body" id="a-states"><div class="loading">Loading…</div></div></section>
      <div class="banner info"><div>Alerts appear on this dashboard only. Acknowledging or dismissing updates the queue and the audit trail; no SMS, e-mail, siren or emergency dispatch is triggered.</div></div>
    </aside></div>`);

  async function loadStates() {
    const s = await api.summary(1);
    const a = s.alert_states;
    $("#a-states", root).innerHTML = String(html`<div class="donut-wrap">${donut([
      ["Active", a.active, "var(--critical)"], ["Acknowledged", a.acknowledged, "var(--ok)"], ["Dismissed", a.dismissed, "var(--medium)"]], "alerts")}</div>
      <dl class="kv right"><dt>Active</dt><dd class="sev-text-CRITICAL">${a.active}</dd><dt>Acknowledged</dt><dd>${a.acknowledged}</dd><dt>Dismissed</dt><dd>${a.dismissed}</dd></dl>
      <p class="muted small" style="margin:10px 0 0">Dismissed = acknowledged and the incident was recorded as a false alarm.</p>`);
  }

  async function load() {
    const hz = getHazardFilter();
    const page = await api.alerts({ ...VIEWS[state.view].query, severity: state.severity, hazard_type: hz, page: state.page, page_size: 20 });
    items = page.items;
    $("#a-count", root).textContent = `${page.total} ${VIEWS[state.view].label.toLowerCase()}${hz ? ` · ${label(hz).toLowerCase()}` : ""}${state.severity ? ` · ${state.severity}` : ""}`;
    $("#alert-list", root).innerHTML = String(items.length ? html`${items.map((a) => html`<div class="alert-row">
      <span class="bell ${a.status === "UNACKNOWLEDGED" ? "" : "done"}">${raw(BELL)}</span>
      <div class="main-col">
        <div class="title">${raw(hazardIcon(a.incident_type, 15))} ${label(a.incident_type)} · ${a.location_name || a.camera_name || "unknown location"}</div>
        <div class="muted small mono">ALT-${String(a.id).padStart(4, "0")} · ${incId(a.incident_id)} · ${a.alert_type.replace(/_/g, " ").toLowerCase()} · <span title="${fmtTime(a.created_at)}">${relTime(a.created_at)}</span>${a.acknowledged_at ? ` · acknowledged ${relTime(a.acknowledged_at)}` : ""}</div>
        <div class="dim small">${a.message}</div>
        <div class="btn-row" style="margin-top:4px"><a class="btn sm" href="#/incident/${a.incident_id}">View incident</a>
          ${canOperate && a.status === "UNACKNOWLEDGED" ? html`<button class="btn sm ok" data-ack="${a.id}">Acknowledge</button>` : ""}
          ${canOperate && ACTIVE.includes(a.incident_status) ? html`<button class="btn sm" data-dismiss="${a.incident_id}">Dismiss</button>` : ""}</div>
      </div>
      <div class="side-col">${severityBadge(a.severity)}${alertState(a)}</div></div>`)}`
      : html`<div class="empty">${getHazardFilter() ? `No ${VIEWS[state.view].label.toLowerCase()} for ${label(getHazardFilter()).toLowerCase()}.`
        : state.view === "active" ? "No active alerts — every alert has been handled." : "No alerts match."}</div>`);
    $("#a-pager", root).innerHTML = String(html`<span class="muted">page ${page.page} of ${page.pages}</span>
      <button class="btn sm" data-page="${page.page - 1}" ${page.page <= 1 ? "disabled" : ""}>Previous</button>
      <button class="btn sm" data-page="${page.page + 1}" ${page.page >= page.pages ? "disabled" : ""}>Next</button>`);
  }

  const reload = () => Promise.all([load(), loadStates()]);
  $("#a-view", root).addEventListener("change", (e) => { state.view = e.target.value; state.page = 1; load().catch(errorToast); });
  $("#a-sev", root).addEventListener("change", (e) => { state.severity = e.target.value; state.page = 1; load().catch(errorToast); });
  root.addEventListener("click", async (e) => {
    const pg = e.target.closest("[data-page]");
    const ack = e.target.closest("[data-ack]");
    const dis = e.target.closest("[data-dismiss]");
    if (pg && !pg.disabled) { state.page = Number(pg.dataset.page); return load().catch(errorToast); }
    try {
      if (ack) {
        ack.disabled = true;
        await api.acknowledge(ack.dataset.ack);
        toast("Alert acknowledged", "success");
      } else if (dis) {
        const alert = items.find((a) => a.incident_id === Number(dis.dataset.dismiss));
        if (!(await dismissIncident({ id: alert.incident_id }))) return;
      } else return;
      await reload();
      refreshSummary();
    } catch (err) { errorToast(err); if (ack) ack.disabled = false; }
  });

  const unbindHz = bindHazardFilter(root, () => { state.page = 1; load().catch(errorToast); });
  await reload();
  const t = setInterval(() => reload().catch(() => {}), 8000);
  return () => { clearInterval(t); unbindHz(); };
}
