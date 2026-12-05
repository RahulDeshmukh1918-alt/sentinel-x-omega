// Response guide (design review slide 17): select an incident candidate, review the rule-based
// recommendations, log a decision. Decisions are stored and audited; nothing is ever dispatched.
import { api, session } from "../js/api.js";
import { handleDecisionClick, recommendationList } from "../js/actions.js";
import {
  $, bySeverityThenTime, camCode, demoBadge, errorToast, fmtPct, fmtTime, html, incId, label, mount, place, relTime,
  severityBadge, statusBadge,
} from "../js/dashboard.js";

export async function render(root, { param, refreshSummary }) {
  const canOperate = session.hasRole("OPERATOR");
  let selected = Number(param) || null;
  let detail = null;
  let showAll = false;

  mount(root, html`<div class="banner danger"><div><strong>Demo only · no dispatch</strong>Recommendations are prompts for a qualified person.
      Nothing is sent to emergency services or units; dispatch status is always <span class="mono">NOT DISPATCHED</span>.</div></div>
    <div class="flow"><span class="step">Select candidate</span><span class="arrow">→</span><span class="step">Review suggestion</span>
      <span class="arrow">→</span><span class="step go">Log decision</span><span class="stop">no service contacted</span></div>
    <div class="grid split" style="grid-template-columns:minmax(0,1fr) minmax(0,1.35fr)">
      <section class="card"><div class="card-head"><div><h2>Select incident candidate</h2><div class="muted small">Ordered by severity, most severe first</div></div>
          <div class="spacer"></div><label class="check"><input type="checkbox" id="r-all"> include closed</label></div>
        <div class="card-body"><div class="queue" id="r-cands"><div class="loading">Loading…</div></div></div></section>
      <div class="grid">
        <section class="card" id="r-sel"><div class="empty">Select an incident to review its recommendations.</div></section>
        <section class="card"><div class="card-head"><h2>Recommendations</h2><div class="spacer"></div><span class="badge outline">Advisory only</span></div>
          <div class="card-body flush" id="r-recs"><div class="empty">—</div></div></section>
        <section class="card"><div class="card-head"><h2>Decision log</h2><div class="spacer"></div><a href="#/logs" class="small">All system logs</a></div>
          <div class="card-body" id="r-log"><div class="empty">—</div></div></section>
      </div></div>`);

  async function load() {
    const page = await api.incidents(showAll ? { page_size: 50 } : { active_only: true, page_size: 100 });
    const cands = page.items.slice().sort(bySeverityThenTime);
    if (!selected || (!cands.find((c) => c.id === selected) && !Number(param))) selected = cands.length ? cands[0].id : null;
    $("#r-cands", root).innerHTML = String(cands.length ? html`${cands.map((i) => html`<button class="q-item ${i.id === selected ? "selected" : ""}" data-pick="${i.id}">
        ${severityBadge(i.severity)}<span class="t">${incId(i.id)} · ${label(i.incident_type)} · ${place(i)}</span>
        <span class="muted small" style="margin-left:auto;white-space:nowrap">${relTime(i.detection_timestamp)}</span></button>`)}`
      : html`<div class="empty">No ${showAll ? "" : "active "}incidents. Recommendations are created when the pipeline confirms an incident or an operator reports one.</div>`);
    detail = selected ? await api.incident(selected) : null;
    renderDetail();
  }

  function renderDetail() {
    if (!detail) {
      $("#r-sel", root).innerHTML = String(html`<div class="empty">Select an incident to review its recommendations.</div>`);
      $("#r-recs", root).innerHTML = String(html`<div class="empty">—</div>`);
      $("#r-log", root).innerHTML = String(html`<div class="empty">—</div>`);
      return;
    }
    const i = detail;
    const depts = [...new Set(i.response_actions.map((a) => a.recommended_department))];
    $("#r-sel", root).innerHTML = String(html`<div class="card-head"><h2>${label(i.incident_type)} · ${i.severity.toLowerCase().replace(/^\w/, (c) => c.toUpperCase())}</h2>
        ${i.is_demo ? demoBadge() : ""}${statusBadge(i.status)}<div class="spacer"></div><a class="btn sm" href="#/incident/${i.id}">Open incident</a></div>
      <div class="card-body"><dl class="kv right">
        <dt>Candidate</dt><dd class="mono">${incId(i.id)}</dd>
        <dt>Risk score</dt><dd>${i.risk_score === null ? "n/a (manual report)" : html`<span class="sev-text-${i.severity}">${Math.round(i.risk_score)} / 100</span>`}</dd>
        <dt>Peak confidence</dt><dd>${fmtPct(i.peak_confidence)}</dd>
        <dt>Camera</dt><dd>${i.camera_id ? `${camCode(i.camera_id)} · ${i.camera_name}` : "—"}</dd>
        <dt>Location</dt><dd>${i.location_name || "—"}</dd>
        <dt>Suggested context</dt><dd>${depts.join(" + ") || "—"}</dd></dl>
        <p class="muted small" style="margin:10px 0 0">Recommendations come from a rule-based playbook (hazard × severity). Risk scores use prototype design parameters and are not validated predictions.</p></div>`);
    $("#r-recs", root).innerHTML = String(recommendationList(i, canOperate));
    const log = i.history.filter((h) => h.action.startsWith("RESPONSE_"));
    $("#r-log", root).innerHTML = String(log.length ? html`<ul class="timeline">${log.slice().reverse().map((h) => html`<li class="${h.status}">
        <div class="t-head"><b>${label(h.action.replace("RESPONSE_", ""))}</b><span class="muted small">by ${h.user_name || "system"} · ${fmtTime(h.timestamp)}</span></div>
        <div class="dim small">${h.message}</div></li>`)}</ul>`
      : html`<div class="muted small">No decisions logged for this incident yet.${canOperate ? " Use Accept, Done, Reject or Escalate on a recommendation." : ""}</div>`);
  }

  $("#r-all", root).addEventListener("change", (e) => { showAll = e.target.checked; load().catch(errorToast); });
  root.addEventListener("click", async (e) => {
    const pick = e.target.closest("[data-pick]");
    try {
      if (pick) {
        selected = Number(pick.dataset.pick);
        param = null;
      } else if (!(await handleDecisionClick(e, selected))) return;
      else refreshSummary();
      await load();
    } catch (err) { errorToast(err); await load().catch(() => {}); }
  });

  await load();
  const t = setInterval(() => load().catch(() => {}), 10000);
  return () => clearInterval(t);
}
