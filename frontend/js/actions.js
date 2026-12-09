// Operator actions shared by Live monitoring, Incident detail, Alerts and Response.
// Every action is a backend call; the UI re-reads state from the API afterwards.
import { api } from "./api.js";
import { fmtTime, html, label, modalForm, statusBadge, toast } from "./dashboard.js";

// ---------------------------------------------------------------- evidence frames
const evidenceCache = new Map(); // incident id -> { url } | { missUntil }

/** Blob URL of the annotated frame that confirmed the incident, or null (manual reports have none). */
export async function evidenceFor(inc) {
  if (!inc || inc.source === "MANUAL") return null;
  const hit = evidenceCache.get(inc.id);
  if (hit && hit.url) return hit.url;
  if (hit && hit.missUntil > Date.now()) return null;
  try {
    const url = await api.evidenceUrl(inc.id);
    evidenceCache.set(inc.id, { url });
    return url;
  } catch {
    evidenceCache.set(inc.id, { missUntil: Date.now() + 15000 });
    return null;
  }
}

/** Incident -> ACKNOWLEDGED, acknowledging its open alerts in the same transaction. */
export async function acknowledgeIncident(inc) {
  await api.updateIncident(inc.id, { status: "ACKNOWLEDGED", acknowledge_alerts: true });
  toast(`Incident ${inc.id} acknowledged`, "success");
  return true;
}

/** Dismiss = false positive. A reason is required and stored in the audit trail. */
export async function dismissIncident(inc) {
  const data = await modalForm(`Dismiss incident ${inc.id} as a false alarm`, html`
    <p class="dim" style="margin:0">Dismissal is not the same as resolution: the incident is recorded as
      <b>false alarm</b> with your reason, and its alerts are acknowledged.</p>
    <div class="field"><label for="dismiss-reason">Reason (required)</label>
      <textarea id="dismiss-reason" name="note" required maxlength="500" placeholder="e.g. orange signboard reflection, verified on camera"></textarea></div>`,
  "Dismiss");
  if (!data) return false;
  await api.updateIncident(inc.id, { status: "FALSE_ALARM", note: data.note, acknowledge_alerts: true });
  toast(`Incident ${inc.id} dismissed`, "success");
  return true;
}

/** Resolve with an optional outcome note. */
export async function resolveIncident(inc) {
  const data = await modalForm(`Resolve incident ${inc.id}`, html`
    <div class="field"><label for="resolve-note">Outcome (optional)</label>
      <textarea id="resolve-note" name="note" maxlength="500" placeholder="e.g. on-site team confirmed, area cleared"></textarea></div>`,
  "Resolve");
  if (!data) return false;
  await api.updateIncident(inc.id, { status: "RESOLVED", note: data.note || null, acknowledge_alerts: true });
  toast(`Incident ${inc.id} resolved`, "success");
  return true;
}

export async function reopenIncident(inc) {
  await api.updateIncident(inc.id, { status: "OPEN" });
  toast(`Incident ${inc.id} re-opened`, "info");
  return true;
}

/** Buttons for the incident lifecycle (slide 12): acknowledge, dismiss, resolve, re-open. */
export function lifecycleButtons(inc, { review = false } = {}) {
  const s = inc.status;
  return html`<div class="btn-row">
    ${s === "OPEN" ? html`<button class="btn caps sm" data-life="review">Under review</button>` : ""}
    ${["OPEN", "UNDER_REVIEW"].includes(s) ? html`<button class="btn primary caps sm" data-life="ack">Acknowledge</button>` : ""}
    ${["ACKNOWLEDGED", "UNDER_REVIEW"].includes(s) ? html`<button class="btn caps sm" data-life="progress">Responding</button>` : ""}
    ${["OPEN", "UNDER_REVIEW", "ACKNOWLEDGED", "IN_PROGRESS"].includes(s) ? html`<button class="btn caps sm" data-life="dismiss">Dismiss</button>` : ""}
    ${["UNDER_REVIEW", "ACKNOWLEDGED", "IN_PROGRESS"].includes(s) ? html`<button class="btn ok caps sm" data-life="resolve">Resolve</button>` : ""}
    ${["RESOLVED", "FALSE_ALARM"].includes(s) ? html`<button class="btn caps sm" data-life="reopen">Re-open</button>` : ""}
    ${review ? html`<a class="btn caps sm" href="#/incident/${inc.id}">Review</a>` : ""}</div>`;
}

/** Handles a click on a [data-life] button. Returns true when an action was performed. */
export async function handleLifecycleClick(event, inc) {
  const b = event.target.closest("[data-life]");
  if (!b || !inc) return false;
  b.disabled = true;
  try {
    const kind = b.dataset.life;
    if (kind === "ack") return await acknowledgeIncident(inc);
    if (kind === "dismiss") return await dismissIncident(inc);
    if (kind === "resolve") return await resolveIncident(inc);
    if (kind === "reopen") return await reopenIncident(inc);
    if (kind === "progress") {
      await api.updateIncident(inc.id, { status: "IN_PROGRESS" });
      toast(`Incident ${inc.id} marked responding`, "success");
      return true;
    }
    if (kind === "review") {
      await api.updateIncident(inc.id, { status: "UNDER_REVIEW" });
      toast(`Incident ${inc.id} is under review`, "success");
      return true;
    }
    return false;
  } finally {
    b.disabled = false;
  }
}

// ---------------------------------------------------------------- response recommendations
const OPEN_REC = ["RECOMMENDED", "ACCEPTED"];

/** The newest recommendation per department is current; older ones predate a severity escalation. */
function currentBatch(actions) {
  const latest = new Map();
  for (const a of actions) {
    const prev = latest.get(a.recommended_department);
    if (!prev || a.id > prev.id) latest.set(a.recommended_department, a);
  }
  return new Set([...latest.values()].map((a) => a.id));
}

export function recommendationList(inc, canOperate) {
  const actions = inc.response_actions || [];
  if (!actions.length) return html`<div class="empty">No recommendations for this incident.</div>`;
  const current = currentBatch(actions);
  const escalated = new Set((inc.history || []).filter((h) => h.action === "RESPONSE_ESCALATED")
    .map((h) => Number((/recommendation (\d+)/.exec(h.message) || [])[1])));
  const sorted = actions.slice().sort((a, b) => (current.has(b.id) - current.has(a.id)) || a.priority.localeCompare(b.priority));
  return html`${sorted.map((a) => html`<div class="rec ${current.has(a.id) ? "" : "superseded"}">
    <span class="prio">${a.priority}</span>
    <div class="what"><div><b>${a.recommended_department}</b> ${statusBadge(a.status)}
      ${escalated.has(a.id) ? html`<span class="badge warn">Escalated for review</span>` : ""}
      ${current.has(a.id) ? "" : html`<span class="badge outline" title="Created before the incident's severity was escalated">Earlier</span>`}</div>
      <div class="dim small">${a.recommended_action}</div>
      <div class="muted small">Dispatch: ${a.dispatch_status.replace(/_/g, " ").toLowerCase()} · advisory only</div></div>
    ${canOperate && OPEN_REC.includes(a.status) ? html`<div class="btn-row" style="justify-content:flex-end;max-width:240px">
      ${a.status === "RECOMMENDED" ? html`<button class="btn sm ok" data-dec="ACCEPTED" data-rec="${a.id}">Accept</button>` : ""}
      <button class="btn sm" data-dec="COMPLETED" data-rec="${a.id}">Done</button>
      <button class="btn sm" data-dec="DISMISSED" data-rec="${a.id}">Reject</button>
      ${escalated.has(a.id) ? "" : html`<button class="btn sm danger" data-dec="ESCALATED" data-rec="${a.id}">Escalate</button>`}</div>` : ""}
  </div>`)}`;
}

const DECISION_TEXT = {
  ACCEPTED: "accepted", COMPLETED: "marked done", DISMISSED: "rejected", ESCALATED: "escalated for a second review",
};

/** Handles a click on a [data-dec] button. Returns true when a decision was stored. */
export async function handleDecisionClick(event, incidentId) {
  const b = event.target.closest("[data-dec]");
  if (!b) return false;
  const decision = b.dataset.dec;
  let note = null;
  if (decision === "ESCALATED" || decision === "DISMISSED") {
    const data = await modalForm(decision === "ESCALATED" ? "Escalate for second human review" : "Reject recommendation", html`
      <div class="field"><label for="dec-note">${decision === "ESCALATED" ? "Why does this need a second review?" : "Reason"} (optional)</label>
      <textarea id="dec-note" name="note" maxlength="500"></textarea></div>
      <p class="muted small" style="margin:0">Logged to the audit trail. Nothing is sent to emergency services.</p>`,
    decision === "ESCALATED" ? "Escalate" : "Reject");
    if (!data) return false;
    note = data.note;
  }
  b.disabled = true;
  try {
    await api.decideResponse(incidentId, Number(b.dataset.rec), decision, note);
    toast(`Recommendation ${DECISION_TEXT[decision]}`, "success");
    return true;
  } finally {
    b.disabled = false;
  }
}

/** Audit entries for one incident, newest last, as in the deck's "Audit history". */
export function auditList(history, { awaiting = false, limit = 8 } = {}) {
  const items = (history || []).slice(-limit);
  return html`<ul class="audit-list">${items.map((h) => html`<li class="${h.status}" title="${fmtTime(h.timestamp)} · ${h.message}">
      <span class="ts">${new Date(h.timestamp).toLocaleTimeString(undefined, { hour12: false })}</span>${label(h.action)} · <span class="dim">${h.user_name || "system"}</span></li>`)}
    ${awaiting ? html`<li class="wait"><span class="ts">--:--:--</span>Awaiting operator decision</li>` : ""}</ul>`;
}

