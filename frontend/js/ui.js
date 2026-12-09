// Reusable glass-UI building blocks: one line-icon set (2 px stroke, rounded caps) and small components.
// Every component goes through the escaping html`` tag, so API-provided text is never injected as markup.
import { html, raw, label, relTime, SEV_RANK } from "./dashboard.js";

// ---------------------------------------------------------------- icons (Lucide-style, 24x24, stroke 2)
const PATHS = {
  shield: '<path d="M20 13c0 5-3.5 7.5-7.7 8.9a1 1 0 01-.6 0C7.5 20.5 4 18 4 13V6a1 1 0 011-1c2 0 4.5-1.2 6.2-2.7a1.2 1.2 0 011.6 0C14.5 3.8 17 5 19 5a1 1 0 011 1z"/><path d="M9 12l2 2 4-4"/>',
  overview: '<rect x="3" y="3" width="7" height="9" rx="1"/><rect x="14" y="3" width="7" height="5" rx="1"/><rect x="14" y="12" width="7" height="9" rx="1"/><rect x="3" y="16" width="7" height="5" rx="1"/>',
  monitoring: '<path d="M22 8l-6 4 6 4V8z"/><rect x="2" y="6" width="14" height="12" rx="2"/>',
  incidents: '<path d="M10.3 3.9L1.8 18a2 2 0 001.7 3h17a2 2 0 001.7-3L13.7 3.9a2 2 0 00-3.4 0z"/><path d="M12 9v4M12 17h.01"/>',
  alerts: '<path d="M6 8a6 6 0 0112 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.9 1.9 0 003.4 0"/>',
  cameras: '<path d="M14.5 4h-5L7 7H4a2 2 0 00-2 2v9a2 2 0 002 2h16a2 2 0 002-2V9a2 2 0 00-2-2h-3z"/><circle cx="12" cy="13" r="3"/>',
  locations: '<path d="M20 10c0 6-8 12-8 12S4 16 4 10a8 8 0 0116 0z"/><circle cx="12" cy="10" r="3"/>',
  response: '<path d="M8 6h13M8 12h13M8 18h13"/><path d="M3 6h.01M3 12h.01M3 18h.01"/>',
  analytics: '<path d="M3 3v18h18"/><path d="M18 17V9M13 17V5M8 17v-3"/>',
  logs: '<path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><path d="M14 2v6h6M8 13h8M8 17h5"/>',
  settings: '<path d="M12.2 2h-.4a2 2 0 00-2 2v.2a2 2 0 01-1 1.7l-.4.3a2 2 0 01-2 0l-.2-.1a2 2 0 00-2.7.7l-.2.4a2 2 0 00.7 2.7l.2.1a2 2 0 011 1.7v.5a2 2 0 01-1 1.8l-.2.1a2 2 0 00-.7 2.7l.2.4a2 2 0 002.7.7l.2-.1a2 2 0 012 0l.4.3a2 2 0 011 1.7v.2a2 2 0 002 2h.4a2 2 0 002-2v-.2a2 2 0 011-1.7l.4-.3a2 2 0 012 0l.2.1a2 2 0 002.7-.7l.2-.4a2 2 0 00-.7-2.7l-.2-.1a2 2 0 01-1-1.8v-.5a2 2 0 011-1.7l.2-.1a2 2 0 00.7-2.7l-.2-.4a2 2 0 00-2.7-.7l-.2.1a2 2 0 01-2 0l-.4-.3a2 2 0 01-1-1.7V4a2 2 0 00-2-2z"/><circle cx="12" cy="12" r="3"/>',
  search: '<circle cx="11" cy="11" r="8"/><path d="M21 21l-4.3-4.3"/>',
  check: '<path d="M20 6L9 17l-5-5"/>',
  x: '<path d="M18 6L6 18M6 6l12 12"/>',
  eye: '<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
  fire: '<path d="M8.5 14.5A2.5 2.5 0 0011 12c0-1.4-.5-2-1-3-1.1-2.2-.2-4.1 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 11-14 0c0-1.2.4-2.4 1-3a2.5 2.5 0 002.5 2.5z"/>',
  smoke: '<path d="M17.7 7.7a2.5 2.5 0 111.8 4.3H2M9.6 4.6A2 2 0 1111 8H2M12.6 19.4A2 2 0 1014 16H2"/>',
  spark: '<path d="M13 2L3 14h9l-1 8 10-12h-9z"/>',
  car: '<path d="M19 17h2c.6 0 1-.4 1-1v-3c0-.9-.7-1.7-1.5-1.9C18.7 10.6 16 10 16 10s-1.3-1.4-2.2-2.3c-.5-.4-1.1-.7-1.8-.7H5c-.6 0-1.1.4-1.4.9l-1.4 2.9A3.7 3.7 0 002 12v4c0 .6.4 1 1 1h2"/><circle cx="7" cy="17" r="2"/><path d="M9 17h6"/><circle cx="17" cy="17" r="2"/>',
  person: '<circle cx="12" cy="5" r="2"/><path d="M12 7v6M8 21l4-8 4 8M6 11l6-1 6 1"/>',
  activity: '<path d="M22 12h-4l-3 9L9 3l-3 9H2"/>',
  clock: '<circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/>',
  gauge: '<path d="M12 14l4-4"/><path d="M3.3 19a10 10 0 1117.4 0"/>',
  video: '<path d="M22 8l-6 4 6 4V8z"/><rect x="2" y="6" width="14" height="12" rx="2"/>',
  info: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4M12 8h.01"/>',
  navigation: '<path d="M3 11l19-9-9 19-2-8z"/>',
  crosshair: '<circle cx="12" cy="12" r="10"/><path d="M22 12h-4M6 12H2M12 6V2M12 22v-4"/>',
  refresh: '<path d="M3 12a9 9 0 019-9 9.8 9.8 0 016.7 2.7L21 8"/><path d="M21 3v5h-5M21 12a9 9 0 01-9 9 9.8 9.8 0 01-6.7-2.7L3 16"/><path d="M8 16H3v5"/>',
  logout: '<path d="M9 21H5a2 2 0 01-2-2V5a2 2 0 012-2h4M16 17l5-5-5-5M21 12H9"/>',
  user: '<path d="M19 21v-2a4 4 0 00-4-4H9a4 4 0 00-4 4v2"/><circle cx="12" cy="7" r="4"/>',
};
const HAZARD_ICON = { FIRE: "fire", SMOKE: "smoke", ELECTRICAL_SPARK: "spark", ROAD_ACCIDENT: "car", PERSON_FALL: "person" };

/** Inline SVG icon markup (a raw string for use inside html`` or innerHTML). */
export function iconSvg(name, size = 18) {
  return `<svg class="ico" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${PATHS[name] || PATHS.info}</svg>`;
}
export const icon = (name, size) => raw(iconSvg(name, size));
export const hazardGlyph = (hazard, size = 18) => icon(HAZARD_ICON[hazard] || "incidents", size);

// ---------------------------------------------------------------- components
/** Frosted-glass panel with an optional heading row. `body` and `actions` are html`` fragments. */
export function glassPanel({ title = "", subtitle = "", actions = "", body = "", cls = "", id = "", label: aria = "" }) {
  return html`<section class="glass panel ${cls}" ${id ? raw(`id="${id}"`) : ""} ${aria ? raw(`aria-label="${String(aria).replace(/"/g, "&quot;")}"`) : ""}>
    ${title ? html`<header class="panel-head"><div><h2>${title}</h2>${subtitle ? html`<div class="panel-sub">${subtitle}</div>` : ""}</div><div class="spacer"></div>${actions}</header>` : ""}
    ${body}</section>`;
}

/** Status pill: tone is ok | warn | bad | info | idle | demo. The text always carries the meaning. */
export const statusPill = (text, tone = "idle", title = "") => html`<span class="pill ${tone}" ${title ? raw(`title="${String(title).replace(/"/g, "&quot;")}"`) : ""}>${text}</span>`;

/** Severity badge: colour plus the severity word, never colour alone. */
export const sevBadge = (severity) => html`<span class="badge sev-${severity}">${severity}</span>`;

export function kpiCard({ iconName, label: name, value, sub, tone = "info", suffix = "", viz = "" }) {
  return html`<article class="glass kpi tone-${tone}"><div class="tile">${icon(iconName, 20)}</div>
    <div class="kpi-body"><div class="kpi-label">${name}</div>
    <div class="kpi-value">${value}${suffix ? html`<span class="kpi-suffix"> ${suffix}</span>` : ""}</div>
    <div class="kpi-sub">${sub}</div></div>${viz}</article>`;
}

/** Tiny area sparkline. `title` says what the numbers are (and whether they are demo values). */
export function sparkline(values, title) {
  const v = values.length > 1 ? values : [0, ...values, 0];
  const max = Math.max(...v, 1), w = 96, hgt = 38;
  const pts = v.map((n, i) => `${((i / (v.length - 1)) * w).toFixed(1)},${(hgt - 4 - (n / max) * (hgt - 10)).toFixed(1)}`);
  const id = `sp${Math.random().toString(36).slice(2, 7)}`;
  return raw(`<svg class="viz spark" viewBox="0 0 ${w} ${hgt}" role="img" aria-label="${String(title).replace(/"/g, "&quot;")}"><title>${String(title).replace(/[<>&]/g, "")}</title>
    <defs><linearGradient id="${id}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#38bdf8" stop-opacity=".5"/><stop offset="1" stop-color="#38bdf8" stop-opacity="0"/></linearGradient></defs>
    <polygon points="0,${hgt} ${pts.join(" ")} ${w},${hgt}" fill="url(#${id})"/><polyline points="${pts.join(" ")}" fill="none" stroke="#38bdf8" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
    <circle cx="${pts[pts.length - 1].split(",")[0]}" cy="${pts[pts.length - 1].split(",")[1]}" r="3" fill="#eaf0fa"/></svg>`);
}
/** Ring gauge for a 0..1 fraction. */
export function ringGauge(frac, color, title) {
  const r = 20, c = 2 * Math.PI * r, f = Math.max(0, Math.min(1, frac));
  return raw(`<svg class="viz ring" viewBox="0 0 52 52" role="img" aria-label="${String(title).replace(/"/g, "&quot;")}"><circle cx="26" cy="26" r="${r}" fill="none" stroke="rgba(255,255,255,.12)" stroke-width="5"/>
    <circle cx="26" cy="26" r="${r}" fill="none" stroke="${color}" stroke-width="5" stroke-linecap="round" stroke-dasharray="${(c * f).toFixed(1)} ${c.toFixed(1)}" transform="rotate(-90 26 26)"/>
    <text x="26" y="30" text-anchor="middle" font-size="11" font-weight="700" fill="#eaf0fa">${Math.round(f * 100)}%</text></svg>`);
}
/** Horizontal share bar (part of whole). */
export function shareBar(part, whole, color, title) {
  const f = whole ? Math.max(0, Math.min(1, part / whole)) : 0;
  return raw(`<div class="viz share" role="img" aria-label="${String(title).replace(/"/g, "&quot;")}"><div class="share-track"><i style="width:${(f * 100).toFixed(0)}%;background:${color}"></i></div><span>${part} of ${whole}</span></div>`);
}

export const filterChip = ({ key, text, count, on = false }) =>
  html`<button type="button" class="chip ${on ? "on" : ""}" data-filter="${key}" aria-pressed="${on ? "true" : "false"}">${text}<span class="chip-n">${count}</span></button>`;

/** One row of the incident queue. `inc` uses the API field names (demo data mirrors them). */
export function incidentRow(inc) {
  const risk = inc.risk_score === null || inc.risk_score === undefined ? "n/a" : Math.round(inc.risk_score);
  return html`<li><button type="button" class="inc-row sev-${inc.severity}" data-incident="${inc.id}" aria-label="${label(inc.incident_type)} at ${inc.location_name || "unknown location"}, ${inc.severity} severity, risk ${risk}. Open details.">
    <span class="tile hz-${inc.severity}">${hazardGlyph(inc.incident_type, 20)}</span>
    <span class="inc-main"><span class="inc-title">${label(inc.incident_type)} <span class="inc-sep">·</span> ${inc.location_name || "Unknown location"}</span>
      <span class="inc-meta">${inc.camera_code || "—"} · ${statusText(inc.status)} · ${inc.when || relTime(inc.detection_timestamp)}</span></span>
    <span class="inc-end">${sevBadge(inc.severity)}<span class="inc-risk" title="Risk score">${risk}</span></span></button></li>`;
}
export const statusText = (s) => ({ OPEN: "DETECTED", UNDER_REVIEW: "UNDER REVIEW", ACKNOWLEDGED: "ACKNOWLEDGED", IN_PROGRESS: "RESPONDING", RESOLVED: "RESOLVED", FALSE_ALARM: "DISMISSED" }[s] || String(s));

export function cameraCard(c) {
  return html`<li class="netcam"><span class="cam-dot ${c.state}" aria-hidden="true"></span>
    <span class="cam-main"><span class="cam-name">${c.code} <span class="muted">${c.name}</span></span>
    <span class="cam-coords mono">${c.coords}</span></span><span class="cam-state ${c.state}">${c.stateText}</span></li>`;
}

/** Audit timeline: steps = [{ text, done }]. */
export function auditTimeline(steps) {
  return html`<ol class="audit" aria-label="Audit timeline">${steps.map((s) =>
    html`<li class="${s.done ? "done" : "next"}"><span class="audit-dot" aria-hidden="true"></span>${s.text}</li>`)}</ol>`;
}

/** Labelled severity-ringed pin for the decorative dashboard map (positions are percentages). */
export function mapMarker({ x, y, tone, code, place, state, ring = false, low = false, up = false, flipLeft = false }) {
  return html`<div class="pin tone-${tone} ${Number(x) > 60 || flipLeft ? "flip" : ""} ${low ? "low" : ""} ${up ? "up" : ""}" style="left:${x}%;top:${y}%">${ring ? raw('<span class="pin-ring" aria-hidden="true"></span>') : ""}
    <span class="pin-hex" aria-hidden="true"><svg viewBox="0 0 40 40"><polygon class="h1" points="20,4 34,12 34,28 20,36 6,28 6,12"/><polygon class="h2" points="20,12 27,16 27,24 20,28 13,24 13,16"/><path class="br" d="M2 10V2h8M30 2h8v8M38 30v8h-8M10 38H2v-8"/></svg></span><span class="pin-label glass-lite"><b>${code}</b> ${place}<span class="pin-state">${state}</span></span></div>`;
}

/** Sort used everywhere: severity first (most severe on top), then most recent. */
export const bySeverity = (a, b) => (SEV_RANK[b.severity] - SEV_RANK[a.severity])
  || (new Date(b.last_detection_at || b.detection_timestamp || 0) - new Date(a.last_detection_at || a.detection_timestamp || 0));
