// Incident detail: evidence (sampled detections), confidence and risk, recommendations with operator
// decisions, alerts, lifecycle actions and the audit trail. All actions are persisted by the API.
import { api, session } from "../js/api.js";
import { evidenceFor, handleDecisionClick, handleLifecycleClick, lifecycleButtons, recommendationList } from "../js/actions.js";
import {
  camCode, demoBadge, sourceName, errorToast, fmtPct, fmtTime, html, incId, label, mount, relTime, riskMeter, severityBadge,
  statusBadge, toast,
} from "../js/dashboard.js";

export async function render(root, { param, refreshSummary }) {
  const id = Number(param);
  if (!id) { location.hash = "#/incidents"; return null; }
  const canOperate = session.hasRole("OPERATOR");
  let inc = null;

  async function load() {
    const i = await api.incident(id);
    inc = i;
    const ev = await evidenceFor(i);
    mount(root, html`<div class="btn-row"><a href="#/incidents">← Incidents</a><span class="muted">·</span><a href="#/monitoring">Live monitoring</a><span class="muted">·</span><a href="#/response/${i.id}">Response guide</a></div>
      ${i.is_demo ? html`<div class="banner warn"><div><strong>Demo detection</strong>Found by a demo detector (fire colour or collision motion), not a trained model. Treat it as a pipeline demonstration.</div></div>` : ""}
      <section class="card"><div class="card-head">
        <h2 class="mono">${incId(i.id)}</h2><span>${label(i.incident_type)}</span>${severityBadge(i.severity)}${statusBadge(i.status)}${i.is_demo ? demoBadge() : ""}
        <span class="badge outline">${label(i.source)}</span><div class="spacer"></div>
        ${canOperate ? lifecycleButtons(i) : ""}</div>
        <div class="card-body grid cols-2">
          <dl class="kv">
            <dt>Hazard</dt><dd><b>${label(i.incident_type)}</b></dd>
            <dt>Risk score</dt><dd>${riskMeter(i.risk_score, i.severity)} ${i.risk_score === null ? "" : html`<span class="muted">/ 100 (prototype scoring model)</span>`}</dd>
            <dt>Peak confidence</dt><dd class="mono">${i.peak_confidence === null ? "—" : `${i.peak_confidence.toFixed(2)} (${fmtPct(i.peak_confidence)})`}</dd>
            <dt>Frames observed</dt><dd class="mono">${i.frames_observed}</dd>
            <dt>Recommended</dt><dd>${i.recommended_department || "—"}</dd>
          </dl>
          <dl class="kv">
            <dt>Camera</dt><dd>${i.camera_id ? html`<a href="#/camera/${i.camera_id}">${camCode(i.camera_id)} · ${i.camera_name}</a>` : "— (not from a camera)"}</dd>
            <dt>Location</dt><dd>${i.location_name || "—"}</dd>
            <dt>Source</dt><dd>${sourceName(i)}</dd>
            <dt>First detected</dt><dd>${fmtTime(i.detection_timestamp)}</dd>
            <dt>Last detected</dt><dd>${fmtTime(i.last_detection_at)} <span class="muted">(${relTime(i.last_detection_at)})</span></dd>
          </dl>
        </div>
        <div class="card-body" style="border-top:1px solid var(--border)"><h3 style="margin-bottom:6px">Description</h3><p style="margin:0">${i.description || "—"}</p></div>
      </section>
      <div class="grid cols-2">
        <section class="card"><div class="card-head"><h2>Recommended response</h2><div class="spacer"></div><span class="badge outline">Advisory only · not dispatched</span></div>
          <div class="card-body flush" id="recs">${recommendationList(i, canOperate)}</div></section>
        <section class="card"><div class="card-head"><h2>Alerts</h2></div><div class="card-body flush">
          ${i.alerts.length ? i.alerts.map((a) => html`<div class="alert-item">${severityBadge(a.severity)}<div class="msg"><div>${a.message}</div>
            <div class="muted small">${a.alert_type.replace(/_/g, " ").toLowerCase()} · ${fmtTime(a.created_at)}${a.acknowledged_at ? ` · acknowledged ${relTime(a.acknowledged_at)}` : ""}</div></div>
            ${a.status === "UNACKNOWLEDGED" && canOperate ? html`<button class="btn sm ok" data-ack="${a.id}">Acknowledge</button>` : statusBadge(a.status)}</div>`) : html`<div class="empty">No alerts</div>`}</div></section>
      </div>
      <div class="grid cols-2">
        <section class="card"><div class="card-head"><h2>Evidence</h2><div class="spacer"></div><span class="muted small">${i.detections.length} sampled detections</span></div>
          <div class="card-body">${ev ? html`<div class="evidence"><img alt="Frame on which ${incId(i.id)} was confirmed" src="${ev}"><span>confirming frame · detector boxes drawn</span></div>`
            : html`<p class="muted small" style="margin:0 0 4px">${i.source === "MANUAL" ? "Manual report — no camera evidence frame." : "No evidence frame stored for this incident."}</p>`}</div>
          <div class="card-body flush table-wrap" style="max-height:300px;overflow:auto"><table><thead><tr><th>Frame</th><th>Video time</th><th>Confidence</th><th>Label</th><th>Box [x1,y1,x2,y2]</th></tr></thead><tbody>
          ${i.detections.length ? i.detections.map((d) => html`<tr><td class="mono">${d.frame_number}</td><td class="mono">${d.video_time_s === null ? "—" : d.video_time_s.toFixed(1) + "s"}</td>
            <td class="mono">${d.confidence.toFixed(3)}</td><td class="mono">${d.raw_label || d.object_class}</td><td class="mono">${d.bbox.map((v) => Math.round(v)).join(", ")}</td></tr>`) : html`<tr><td colspan="5" class="empty">No model detections (manual report).</td></tr>`}
          </tbody></table></div></section>
        <section class="card"><div class="card-head"><h2>History (audit trail)</h2></div><div class="card-body">
          <ul class="timeline">${i.history.map((h) => html`<li class="${h.status}"><div class="t-head"><b>${label(h.action)}</b><span class="muted small">${h.user_name || "system"} · ${fmtTime(h.timestamp)}</span></div>
            <div class="dim small">${h.message}</div></li>`)}</ul></div></section>
      </div>`);
  }

  root.addEventListener("click", async (e) => {
    const a = e.target.closest("[data-ack]");
    try {
      if (a) {
        a.disabled = true;
        await api.acknowledge(a.dataset.ack);
        toast("Alert acknowledged", "success");
      } else if (!(await handleLifecycleClick(e, inc)) && !(await handleDecisionClick(e, id))) return;
      await load();
      refreshSummary();
    } catch (err) { errorToast(err); await load().catch(() => {}); }
  });

  await load();
  return null;
}
