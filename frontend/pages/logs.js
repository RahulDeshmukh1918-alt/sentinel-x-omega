// System logs: the audit trail (system_logs table) with module/status filters. Operator role or higher.
import { api, session } from "../js/api.js";
import { $, MODULE_LABEL, errorToast, fmtTime, html, incId, label, mount } from "../js/dashboard.js";

const MODULES = ["auth", "incident_agent", "alert_agent", "response_agent", "detection_service", "incident_workflow", "cameras"];
const STATUS = ["SUCCESS", "INFO", "WARNING", "FAILURE"];
const STATUS_CLS = { SUCCESS: "ok", INFO: "info", WARNING: "warn", FAILURE: "bad" };

export async function render(root) {
  if (!session.hasRole("OPERATOR")) {
    mount(root, html`<div class="banner info"><div><strong>Operator role required</strong>The audit trail is visible to operators and administrators.</div></div>`);
    return null;
  }
  const f = { module: "", status: "", page: 1 };
  mount(root, html`<section class="card"><div class="card-head"><div><h2>Audit trail</h2>
      <div class="muted small">Every detection, incident, alert, response decision and sign-in is recorded with its actor and time.</div></div><div class="spacer"></div>
      <div class="field"><label for="l-mod">Module</label><select id="l-mod"><option value="">All modules</option>${MODULES.map((m) => html`<option value="${m}">${MODULE_LABEL[m] || m}${m === "incident_workflow" ? " (workflow)" : ""}</option>`)}</select></div>
      <div class="field"><label for="l-st">Status</label><select id="l-st"><option value="">All</option>${STATUS.map((s) => html`<option value="${s}">${s}</option>`)}</select></div></div>
    <div class="card-body flush table-wrap"><table><thead><tr><th>Time</th><th>Module</th><th>Action</th><th>Status</th><th>Actor</th><th>Entity</th><th>Message</th></tr></thead>
      <tbody id="logs"><tr><td colspan="7" class="loading">Loading…</td></tr></tbody></table></div>
    <div class="pager" id="log-pager"></div></section>`);

  async function load() {
    const res = await api.logs({ module: f.module, status: f.status, page: f.page, page_size: 30 });
    $("#logs", root).innerHTML = String(res.items.length ? html`${res.items.map((l) => html`<tr>
      <td class="mono">${fmtTime(l.timestamp)}</td><td>${MODULE_LABEL[l.module] || l.module}</td><td>${label(l.action)}</td>
      <td><span class="badge ${STATUS_CLS[l.status] || "outline"}">${l.status}</span></td>
      <td>${l.user_name || html`<span class="muted">system</span>`}</td>
      <td class="mono">${l.entity_type === "incident" ? html`<a href="#/incident/${l.entity_id}">${incId(l.entity_id)}</a>` : l.entity_type ? `${l.entity_type} ${l.entity_id}` : "—"}</td>
      <td class="dim">${l.message}</td></tr>`)}` : html`<tr><td colspan="7" class="empty">No log entries match.</td></tr>`);
    $("#log-pager", root).innerHTML = String(html`<span class="muted">${res.total} entries · page ${res.page} of ${res.pages}</span>
      <button class="btn sm" data-p="${f.page - 1}" ${f.page <= 1 ? "disabled" : ""}>Previous</button><button class="btn sm" data-p="${f.page + 1}" ${f.page >= res.pages ? "disabled" : ""}>Next</button>`);
  }
  $("#l-mod", root).addEventListener("change", (e) => { f.module = e.target.value; f.page = 1; load().catch(errorToast); });
  $("#l-st", root).addEventListener("change", (e) => { f.status = e.target.value; f.page = 1; load().catch(errorToast); });
  $("#log-pager", root).addEventListener("click", (e) => {
    const b = e.target.closest("[data-p]");
    if (b && !b.disabled) { f.page = Number(b.dataset.p); load().catch(errorToast); }
  });
  await load();
  const t = setInterval(() => { if (f.page === 1) load().catch(() => {}); }, 10000);
  return () => clearInterval(t);
}
