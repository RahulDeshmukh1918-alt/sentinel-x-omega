// Activity timeline items (GET /activity): shared by the Overview timeline and the notification centre.
import { escapeHtml, html, raw, relTime } from "./dashboard.js";

const KIND = {
  detection: ["bad", "New detection"], critical_alert: ["critical", "Critical alert"], escalated: ["warn", "Escalated"],
  acknowledged: ["info", "Acknowledged"], resolved: ["ok", "Resolved"], dismissed: ["muted", "Dismissed"],
  responding: ["warn", "Responding"], review: ["warn", "Under review"], reopened: ["warn", "Re-opened"],
  reported: ["info", "Reported"], camera_online: ["ok", "Camera online"], camera_offline: ["bad", "Camera offline"], updated: ["muted", "Updated"],
};
export const kindInfo = (k) => KIND[k] || KIND.updated;

/** Where clicking an entry should go. */
export function activityHref(e) {
  if (e.entity_type === "incident" && e.entity_id) return `#/incident/${e.entity_id}`;
  if (e.camera_id) return `#/camera/${e.camera_id}`;
  return "#/alerts";
}

export function activityItem(e) {
  const [tone, name] = kindInfo(e.kind);
  return html`<li class="act act-${tone}"><a href="${activityHref(e)}"><span class="act-dot" aria-hidden="true"></span>
    <span class="act-main"><span class="act-title">${e.title}</span>
      <span class="act-meta"><b>${name}</b>${e.camera_name && !e.title.includes(e.camera_name) ? ` · ${e.camera_name}` : ""} · ${e.actor || "system"}</span></span>
    <time class="act-time" datetime="${e.timestamp}" title="${new Date(e.timestamp).toLocaleString()}">${relTime(e.timestamp)}</time></a></li>`;
}

export const activityList = (items, empty = "No activity yet.") =>
  items.length ? html`<ul class="act-list">${items.map(activityItem)}</ul>` : html`<div class="empty">${empty}</div>`;
