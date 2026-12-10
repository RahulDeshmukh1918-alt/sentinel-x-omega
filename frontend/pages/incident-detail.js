// Incident detail: evidence (sampled detections), confidence and risk, recommendations with operator
// decisions, alerts, lifecycle actions and the audit trail. All actions are persisted by the API.
import { api, session } from "../js/api.js";
import { evidenceFor, handleDecisionClick, handleLifecycleClick, lifecycleButtons, recommendationList } from "../js/actions.js";
import {
  camCode, demoBadge, modalForm, sourceName, errorToast, fmtPct, fmtTime, html, incId, label, mount, relTime, riskMeter, severityBadge,
  statusBadge, toast,
} from "../js/dashboard.js";

const VERIFY_LABEL = { UNVERIFIED: "Unverified (AI observation)", VERIFIED: "Verified by operator", FALSE_POSITIVE: "Marked false positive" };

/** AI evidence and explanation of a vision-engine incident: original/annotated frames, clip, risk reasons, involved
 *  objects and the operator's verification workflow. Shown only when the incident has any of it. */
function visionSection(i, canOperate) {
  const ev = (i.evidence && i.evidence[0]) || null;
  if (!ev && !i.risk_reasons && !(i.tracked_objects || []).length) return "";
  const objs = (i.tracked_objects || []);
  return html`<section class="card"><div class="card-head"><h2>AI evidence &amp; explanation</h2><div class="spacer"></div>
      <span class="badge ${i.verification_status === "VERIFIED" ? "ok" : i.verification_status === "FALSE_POSITIVE" ? "warn" : "outline"}">${VERIFY_LABEL[i.verification_status] || i.verification_status}</span></div>
    <div class="card-body">
      <div class="banner info"><div>AI-generated observation. It is not confirmed fact; a human must verify it. No emergency service has been contacted.${i.detection_method ? html` <b>Method:</b> ${i.detection_method}.` : ""}</div></div>
      ${ev ? html`<div class="ev-grid" style="margin-top:12px">
        ${ev.original_url ? html`<figure><img alt="Original frame" src="${api.evidenceFileSrc(i.id, "original")}"><figcaption>Original frame at confirmation</figcaption></figure>` : ""}
        ${ev.annotated_url ? html`<figure><img alt="Annotated frame" src="${api.evidenceFileSrc(i.id, "annotated")}"><figcaption>Annotated frame (boxes, ids, trails)</figcaption></figure>` : ""}
        ${ev.clip_url ? html`<figure><video controls preload="metadata" src="${api.evidenceFileSrc(i.id, "clip")}"></video><figcaption>Clip around the event (pre/post buffer)</figcaption></figure>`
          : html`<figure><div class="muted small">Video clip is still being written, or clips are disabled.</div></figure>`}</div>
        <p class="small muted">Files: <a href="${api.evidenceFileSrc(i.id, "metadata")}" target="_blank" rel="noopener">metadata.json</a> · stored under data/incidents/ on the server</p>` : ""}
      <div class="grid cols-2" style="margin-top:12px">
        <div><h3 style="margin-bottom:6px">Why this score</h3>${i.risk_reasons ? html`<ul class="reasons">${i.risk_reasons.map((r) => html`<li>${r}</li>`)}</ul>` : html`<p class="muted small">No stored reasons.</p>`}
          <p class="muted small">Prototype operational categories (LOW 0–34, MEDIUM 35–64, HIGH 65–84, CRITICAL 85–100), not a validated measure of danger.</p></div>
        <div><h3 style="margin-bottom:6px">Involved objects (tracker ids)</h3>${objs.length ? html`<table><thead><tr><th>ID</th><th>Class</th><th>Direction</th><th>Seen</th></tr></thead><tbody>
          ${objs.map((t) => html`<tr><td class="mono">#${String(t.tracker_id).padStart(3, "0")}</td><td>${t.object_class}</td><td>${(t.tracking_metadata && (t.tracking_metadata.direction || t.tracking_metadata.trend)) || "—"}</td>
            <td class="mono">${t.tracking_metadata && t.tracking_metadata.duration_s !== undefined ? t.tracking_metadata.duration_s + "s" : "—"}</td></tr>`)}</tbody></table>` : html`<p class="muted small">None recorded.</p>`}</div>
      </div>
      <div style="margin-top:12px"><h3 style="margin-bottom:6px">Operator verification</h3>
        ${canOperate ? html`<div class="btn-row"><button class="btn ok sm" data-op="VERIFY">Verify incident</button><button class="btn danger sm" data-op="FALSE_POSITIVE">Mark false positive</button>
          <button class="btn sm" data-op="RESOLVE">Mark resolved</button><button class="btn sm" data-op="NOTE">Add notes</button></div>` : html`<p class="muted small">Operator role required.</p>`}
        ${(i.operator_actions || []).length ? html`<ul class="timeline" style="margin-top:10px">${i.operator_actions.map((a) => html`<li><div class="t-head"><b>${label(a.action)}</b><span class="muted small">${a.operator || "—"} · ${fmtTime(a.created_at)}</span></div>${a.operator_notes ? html`<div class="dim small">${a.operator_notes}</div>` : ""}</li>`)}</ul>` : ""}
      </div></div></section>`;
}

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
      ${visionSection(i, canOperate)}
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
    const op = e.target.closest("[data-op]");
    try {
      if (op) {
        const action = op.dataset.op;
        let notes = null;
        if (action === "NOTE" || action === "FALSE_POSITIVE" || action === "RESOLVE") {
          const d = await modalForm(action === "NOTE" ? "Add note" : action === "FALSE_POSITIVE" ? "Mark as false positive" : "Mark resolved",
            html`<div class="field"><label>Notes${action === "NOTE" ? "" : " (optional)"}</label><textarea name="notes" maxlength="1000" ${action === "NOTE" ? "required" : ""}></textarea></div>`, "Save");
          if (!d) return;
          notes = d.notes || null;
        }
        op.disabled = true;
        await api.operatorAction(id, action, notes);
        toast("Recorded", "success");
      } else if (a) {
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
