// Shared UI building blocks: safe HTML templating, badges, formatters, charts, modal, toasts.
import { CAM_CODES } from "./api.js";

const ESC = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const escapeHtml = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ESC[c]);

class Raw { constructor(s) { this.s = s; } toString() { return this.s; } }
export const raw = (s) => new Raw(s);

/** Tagged template that escapes every interpolation unless wrapped in raw(). Arrays are joined. */
export function html(strings, ...values) {
  let out = strings[0];
  values.forEach((v, i) => {
    if (Array.isArray(v)) out += v.map((x) => (x instanceof Raw ? x.s : escapeHtml(x))).join("");
    else if (v instanceof Raw) out += v.s;
    else if (v === false || v === null || v === undefined) out += "";
    else out += escapeHtml(v);
    out += strings[i + 1];
  });
  return raw(out);
}

export const HAZARDS = ["FIRE", "SMOKE", "ROAD_ACCIDENT", "ELECTRICAL_SPARK", "PERSON_FALL"];
export const SEVERITIES = ["LOW", "MEDIUM", "HIGH", "CRITICAL"];
export const STATUSES = ["OPEN", "UNDER_REVIEW", "ACKNOWLEDGED", "IN_PROGRESS", "RESOLVED", "FALSE_ALARM"];
export const SEV_COLOR = { CRITICAL: "var(--critical)", HIGH: "var(--high)", MEDIUM: "var(--medium)", LOW: "var(--low)" };
export const HAZARD_LABEL = {
  FIRE: "Fire", SMOKE: "Smoke", ROAD_ACCIDENT: "Road accident", ELECTRICAL_SPARK: "Electrical spark",
  PERSON_FALL: "Person fall",
};
// ---------- shared hazard filter (monitoring queue, alerts, incident map) ----------
// Every hazard type can be filtered (the demo detectors only produce fire and road accidents). Filtering only changes what is shown.
export const FILTER_HAZARDS = HAZARDS;
const HAZARD_KEY = "sentinel.hazardFilter";
/** Selected hazard ("" = all hazards). Kept in localStorage so the three views stay in step. */
export function getHazardFilter() {
  const v = localStorage.getItem(HAZARD_KEY) || "";
  return FILTER_HAZARDS.includes(v) ? v : "";
}
export function setHazardFilter(v) {
  localStorage.setItem(HAZARD_KEY, FILTER_HAZARDS.includes(v) ? v : "");
  window.dispatchEvent(new CustomEvent("hazardfilter", { detail: getHazardFilter() }));
}
/** Segmented All / Fire / Road accident control. Pair it with ``bindHazardFilter``. */
export function hazardFilterControl() {
  const cur = getHazardFilter();
  return html`<div class="seg" role="group" aria-label="Hazard filter">${[["", "All hazards"], ...FILTER_HAZARDS.map((h) => [h, HAZARD_LABEL[h]])].map(([v, t]) =>
    html`<button type="button" class="${v === cur ? "on" : ""}" data-hz="${v}" aria-pressed="${v === cur ? "true" : "false"}">${v ? raw(hazardIcon(v, 13)) : ""}${t}</button>`)}</div>`;
}
/** Wire every hazard control inside ``root``; ``onChange`` runs after the shared value changes. Returns an unbind function. */
export function bindHazardFilter(root, onChange) {
  const click = (e) => {
    const b = e.target.closest("[data-hz]");
    if (b && root.contains(b)) setHazardFilter(b.dataset.hz);
  };
  const changed = () => {
    root.querySelectorAll("[data-hz]").forEach((b) => {
      const on = b.dataset.hz === getHazardFilter();
      b.classList.toggle("on", on);
      b.setAttribute("aria-pressed", on ? "true" : "false");
    });
    onChange(getHazardFilter());
  };
  root.addEventListener("click", click);
  window.addEventListener("hazardfilter", changed);
  return () => { root.removeEventListener("click", click); window.removeEventListener("hazardfilter", changed); };
}
const HAZARD_PATHS = {
  FIRE: '<path d="M12 2c1 3.5 5 5.5 5 10a5 5 0 01-10 0c0-2 1-3.4 2-4.4.3 1.6 1.2 2.6 2.3 2.9C10.6 8 11 5 12 2z"/>',
  SMOKE: '<path d="M17.7 7.7a2.5 2.5 0 111.8 4.3H2M9.6 4.6A2 2 0 1111 8H2M12.6 19.4A2 2 0 1014 16H2"/>',
  ELECTRICAL_SPARK: '<path d="M13 2L3 14h9l-1 8 10-12h-9z"/>',
  PERSON_FALL: '<circle cx="12" cy="5" r="2"/><path d="M12 7v6M8 21l4-8 4 8M6 11l6-1 6 1"/>',
  ROAD_ACCIDENT: '<path d="M5 13l1.6-4.2A2 2 0 018.5 7.5h7a2 2 0 011.9 1.3L19 13"/><rect x="3.5" y="13" width="17" height="5" rx="1.5"/><circle cx="7.5" cy="18" r="1.6"/><circle cx="16.5" cy="18" r="1.6"/><path d="M12 2v2.5M7.5 3.5l1.2 2M16.5 3.5l-1.2 2"/>',
};
/** Inline SVG icon for a hazard (generic warning triangle for others). */
export function hazardIcon(h, size = 16) {
  const path = HAZARD_PATHS[h] || '<path d="M12 3l10 18H2z"/><path d="M12 10v5M12 18v.5"/>';
  return `<svg class="hz-icon" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>`;
}

/** Same special cases as backend/app/core/labels.py. */
const TERM = { DEMO_HEURISTIC: "Demo detector", MANUAL_REPORT: "Manual report", INCIDENT_CREATED: "New incident", FALSE_ALARM: "False alarm", IN_PROGRESS: "Responding", OPEN: "Detected", UNDER_REVIEW: "Under review" };
export const label = (s) => HAZARD_LABEL[s] || TERM[s] || String(s ?? "").replace(/_/g, " ").toLowerCase().replace(/^\w/, (c) => c.toUpperCase());

// ---------- formatters ----------
export function fmtTime(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  return d.toLocaleString(undefined, { year: "numeric", month: "short", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
}
export function relTime(iso) {
  if (!iso) return "";
  const s = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return `${Math.max(s, 0)}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}
export const fmtPct = (x) => (x === null || x === undefined ? "—" : `${Math.round(x * 100)}%`);
export const incId = (id) => `INC-${String(id).padStart(5, "0")}`;

// ---------- badges ----------
export const severityBadge = (s) => html`<span class="badge sev-${s}">${s}</span>`;
export const demoBadge = () => html`<span class="badge demo" title="Produced by a demo detector (fire colour or collision motion), not a trained model">Demo</span>`;
export function statusBadge(s) {
  const cls = { OPEN: "bad", UNDER_REVIEW: "warn", ACKNOWLEDGED: "info", IN_PROGRESS: "warn", RESOLVED: "ok", FALSE_ALARM: "outline",
    ONLINE: "ok", OFFLINE: "outline", ERROR: "bad", UNKNOWN: "outline", RUNNING: "ok", QUEUED: "warn",
    COMPLETED: "outline", STOPPED: "outline", FAILED: "bad", UNACKNOWLEDGED: "bad",
    RECOMMENDED: "info", ACCEPTED: "ok", DISMISSED: "outline" }[s] || "outline";
  const live = s === "RUNNING" || s === "OPEN" || s === "UNACKNOWLEDGED";
  const text = { FALSE_ALARM: "Dismissed", UNACKNOWLEDGED: "Active", OPEN: "Detected", IN_PROGRESS: "Responding", UNDER_REVIEW: "Under review" }[s] || String(s).replace(/_/g, " ");
  return html`<span class="badge ${cls}">${live ? raw('<span class="dot pulse"></span>') : ""}${text}</span>`;
}
/** Stream badge: the backend derives LIVE / DEMO / PROCESSING / OFFLINE / ERROR from the real connection state
 *  (a prerecorded clip is never LIVE, an unreachable camera is never LIVE). */
export function streamBadge(c) {
  const st = c.stream_status || (c.source_type === "FILE" ? "DEMO" : c.status === "ONLINE" ? "LIVE" : "OFFLINE");
  const cls = { LIVE: "ok", DEMO: "demo", PROCESSING: "info", OFFLINE: "outline", ERROR: "bad" }[st] || "outline";
  return html`<span class="badge stream-${st} ${cls}" title="${c.stream_label || ""}">${st === "LIVE" ? raw('<span class="dot pulse"></span>') : ""}${st}</span>`;
}
export function riskMeter(score, severity) {
  if (score === null || score === undefined) return html`<span class="muted mono">n/a</span>`;
  return html`<span class="risk"><span class="risk-bar"><i style="width:${Math.min(100, score)}%;background:${raw(SEV_COLOR[severity] || "var(--low)")}"></i></span>${score.toFixed(1)}</span>`;
}
export function modelBadge(model) {
  if (!model) return "";
  const st = model.model_status;
  if (st === "READY") return html`<span class="badge ok" title="${model.message}">Model ready</span>`;
  if (st === "DEMO_MODE") return html`<span class="badge demo" title="${model.message}">Demo mode</span>`;
  return html`<span class="badge bad" title="${model.message}">Model not available</span>`;
}
export function modelBanner(model) {
  if (!model || model.model_status === "READY") return "";
  if (model.model_status === "DEMO_MODE") {
    const clf = model.accident_classifier;
    const confirm = clf && clf.state === "ACTIVE"
      ? html` Possible collisions must also be confirmed by the team accident classifier (score ≥ ${clf.threshold}).`
      : "";
    return html`<div class="banner warn"><div><strong>Demo mode</strong>
      Hazards are found by two demo detectors — fire colour and collision motion — not a trained hazard model.${confirm}
      Camera feeds are prerecorded demo clips; incidents they create are tagged <b>Demo</b>. No emergency service is contacted.</div></div>`;
  }
  return html`<div class="banner danger"><div><strong>Detection model not available</strong>${model.message}</div></div>`;
}

// ---------- small domain helpers ----------
export const SEV_RANK = { CRITICAL: 4, HIGH: 3, MEDIUM: 2, LOW: 1 };
export const ACTIVE = ["OPEN", "UNDER_REVIEW", "ACKNOWLEDGED", "IN_PROGRESS"];
export const camCode = (id) => (id ? CAM_CODES.get(id) || `CAM-${String(id).padStart(3, "0")}` : "—");
export const bySeverityThenTime = (a, b) => (SEV_RANK[b.severity] - SEV_RANK[a.severity])
  || (new Date(b.detection_timestamp) - new Date(a.detection_timestamp));
export function timeHMS(iso) {
  if (!iso) return "--:--:--";
  return new Date(iso).toLocaleTimeString(undefined, { hour12: false });
}
export const actor = (entry) => entry.user_name || "system";
export const place = (i) => i.location_name || i.camera_name || i.source_label || "unknown location";
/** Where an incident came from: its camera, an uploaded file, or a manual report. */
export function sourceName(i) {
  if (i.camera_id) return `${camCode(i.camera_id)} · ${i.camera_name}`;
  if (i.source === "MANUAL" || i.source_label === "manual report") return "Manual report";
  return i.source_label ? `Upload · ${i.source_label}` : "—";
}
/** Audit-trail module ids -> names shown in the dashboard. */
export const MODULE_LABEL = {
  auth: "Sign-in", incident_agent: "Incidents", alert_agent: "Alerts", response_agent: "Response",
  detection_service: "Detection", incident_workflow: "Detection", cameras: "Cameras",
};

// ---------- charts (pure SVG, driven by API data) ----------
export function columnChart(points, { height = 170, color = "var(--accent)" } = {}) {
  if (!points.length) return html`<div class="empty">No data</div>`;
  const w = 1000, pad = { l: 34, r: 8, t: 10, b: 24 };
  const max = Math.max(1, ...points.map((p) => p.value));
  const bw = (w - pad.l - pad.r) / points.length;
  const ih = height - pad.t - pad.b;
  const ticks = [0, Math.ceil(max / 2), max];
  const every = Math.ceil(points.length / 10);
  const bars = points.map((p, i) => {
    const h = (p.value / max) * ih;
    const x = pad.l + i * bw + bw * 0.15;
    const lbl = i % every === 0 ? `<text x="${x + bw * 0.35}" y="${height - 6}" text-anchor="middle">${escapeHtml(p.label)}</text>` : "";
    return `<rect x="${x}" y="${pad.t + ih - h}" width="${bw * 0.7}" height="${Math.max(h, p.value ? 1 : 0)}" rx="2" fill="${color}"><title>${escapeHtml(p.label)}: ${p.value}</title></rect>${lbl}`;
  }).join("");
  const grid = ticks.map((t) => {
    const y = pad.t + ih - (t / max) * ih;
    return `<line x1="${pad.l}" x2="${w - pad.r}" y1="${y}" y2="${y}" stroke="var(--border)"/><text x="${pad.l - 6}" y="${y + 3}" text-anchor="end">${t}</text>`;
  }).join("");
  return raw(`<div class="chart"><svg viewBox="0 0 ${w} ${height}" role="img" aria-label="column chart">${grid}${bars}</svg></div>`);
}
/** Vertical columns with the value printed above each bar (category charts). */
export function valueColumns(entries, { height = 300, color = "var(--accent)" } = {}) {
  if (!entries.length) return html`<div class="empty">No data</div>`;
  const w = 1000, pad = { l: 20, r: 20, t: 34, b: 38 };
  const max = Math.max(1, ...entries.map(([, v]) => v || 0));
  const bw = (w - pad.l - pad.r) / entries.length;
  const ih = height - pad.t - pad.b;
  const grid = [0.25, 0.5, 0.75, 1].map((f) => `<line x1="${pad.l}" x2="${w - pad.r}" y1="${pad.t + ih - f * ih}" y2="${pad.t + ih - f * ih}" stroke="var(--border)"/>`).join("");
  const bars = entries.map(([k, v], i) => {
    const h = ((v || 0) / max) * ih;
    const x = pad.l + i * bw + bw * 0.2;
    return `<rect x="${x}" y="${pad.t + ih - h}" width="${bw * 0.6}" height="${Math.max(h, v ? 1 : 0)}" fill="${color}"><title>${escapeHtml(label(k))}: ${v}</title></rect>
      <text class="val" x="${x + bw * 0.3}" y="${pad.t + ih - h - 9}" text-anchor="middle">${v ?? 0}</text>
      <text class="cat" x="${x + bw * 0.3}" y="${height - 10}" text-anchor="middle">${escapeHtml(label(k))}</text>`;
  }).join("");
  return raw(`<div class="chart"><svg viewBox="0 0 ${w} ${height}" role="img" aria-label="column chart">${grid}<line x1="${pad.l}" x2="${w - pad.r}" y1="${pad.t + ih}" y2="${pad.t + ih}" stroke="var(--border-strong)"/>${bars}</svg></div>`);
}

/** Line chart for one or more series that share x labels: series = [{ name, color, points: [{label, value}] }]. */
export function lineChart(series, { height = 200 } = {}) {
  const pts = series[0] ? series[0].points : [];
  if (!pts.length) return html`<div class="empty">No data</div>`;
  const w = 1000, pad = { l: 34, r: 12, t: 12, b: 26 };
  const max = Math.max(1, ...series.flatMap((s) => s.points.map((p) => p.value)));
  const ih = height - pad.t - pad.b, iw = w - pad.l - pad.r;
  const x = (i) => pad.l + (pts.length === 1 ? iw / 2 : (i / (pts.length - 1)) * iw);
  const y = (v) => pad.t + ih - (v / max) * ih;
  const every = Math.ceil(pts.length / 10);
  const grid = [0, Math.ceil(max / 2), max].map((t) => `<line x1="${pad.l}" x2="${w - pad.r}" y1="${y(t)}" y2="${y(t)}" stroke="var(--border)"/><text x="${pad.l - 6}" y="${y(t) + 3}" text-anchor="end">${t}</text>`).join("");
  const xl = pts.map((p, i) => (i % every === 0 ? `<text x="${x(i)}" y="${height - 6}" text-anchor="middle">${escapeHtml(p.label)}</text>` : "")).join("");
  const lines = series.map((s) => {
    const d = s.points.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)} ${y(p.value).toFixed(1)}`).join(" ");
    const dots = s.points.map((p, i) => `<circle cx="${x(i).toFixed(1)}" cy="${y(p.value).toFixed(1)}" r="3.2" fill="${s.color}"><title>${escapeHtml(s.name)} · ${escapeHtml(p.label)}: ${p.value}</title></circle>`).join("");
    return `<path d="${d}" fill="none" stroke="${s.color}" stroke-width="2.2" stroke-linejoin="round"/>${dots}`;
  }).join("");
  const legend = series.map((s) => `<span><i class="lg-dot" style="background:${s.color}"></i>${escapeHtml(s.name)}</span>`).join("");
  return raw(`<div class="chart"><svg viewBox="0 0 ${w} ${height}" role="img" aria-label="line chart">${grid}${xl}${lines}</svg><div class="chart-legend">${legend}</div></div>`);
}

/** "3m 05s" / "1h 12m" / "—" for a number of seconds. */
export function fmtSeconds(s) {
  if (s === null || s === undefined) return "—";
  const n = Math.round(s);
  if (n < 60) return `${n}s`;
  if (n < 3600) return `${Math.floor(n / 60)}m ${String(n % 60).padStart(2, "0")}s`;
  return `${Math.floor(n / 3600)}h ${String(Math.floor((n % 3600) / 60)).padStart(2, "0")}m`;
}

/** Ring chart: segments = [[label, value, colour], ...]; centre shows the total. */
export function donut(segments, centreLabel = "total") {
  const total = segments.reduce((a, [, v]) => a + (v || 0), 0);
  const r = 52, c = 2 * Math.PI * r;
  let offset = 0;
  const arcs = total ? segments.filter(([, v]) => v).map(([k, v, col]) => {
    const len = (v / total) * c;
    const arc = `<circle r="${r}" cx="70" cy="70" fill="none" stroke="${col}" stroke-width="11" stroke-dasharray="${len} ${c - len}" stroke-dashoffset="${-offset}" transform="rotate(-90 70 70)"><title>${escapeHtml(k)}: ${v}</title></circle>`;
    offset += len;
    return arc;
  }).join("") : "";
  return raw(`<svg viewBox="0 0 140 140" role="img" aria-label="${escapeHtml(centreLabel)}: ${total}">
    <circle r="${r}" cx="70" cy="70" fill="none" stroke="var(--panel-3)" stroke-width="11"/>${arcs}
    <text x="70" y="72" text-anchor="middle" fill="var(--text)" font-size="26" font-weight="700">${total}</text>
    <text x="70" y="90" text-anchor="middle" fill="var(--muted)" font-size="9" letter-spacing="2">${escapeHtml(centreLabel.toUpperCase())}</text></svg>`);
}

export function hbars(entries, colorFor = () => "var(--accent)", fmt = (v) => v) {
  const max = Math.max(1, ...entries.map(([, v]) => v || 0));
  return raw(entries.map(([k, v]) => `<div class="hbar"><span>${escapeHtml(label(k))}</span>
    <span class="track"><i style="width:${((v || 0) / max) * 100}%;background:${colorFor(k)}"></i></span>
    <span class="n">${v === null || v === undefined ? "—" : escapeHtml(fmt(v))}</span></div>`).join(""));
}

// ---------- DOM helpers ----------
export function mount(root, content) { root.innerHTML = String(content); return root; }
export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

export function toast(message, kind = "info", ms = 4200) {
  const box = document.getElementById("toasts");
  const el = document.createElement("div");
  el.className = `toast ${kind}`;
  el.textContent = message;
  box.appendChild(el);
  setTimeout(() => el.remove(), ms);
}
export function errorToast(err) { toast(err && err.message ? `${err.code ? err.code + ": " : ""}${err.message}` : String(err), "error", 6500); }

/** Opens a modal with a form body; resolves with FormData object on submit, or null on cancel. */
export function modalForm(title, bodyHtml, submitLabel = "Save") {
  return new Promise((resolve) => {
    const back = document.createElement("div");
    back.className = "modal-back";
    back.innerHTML = String(html`<div class="modal" role="dialog" aria-modal="true" aria-label="${title}">
      <div class="card-head"><h2>${title}</h2></div>
      <form class="card-body">${bodyHtml}
        <div class="btn-row" style="justify-content:flex-end"><button type="button" class="btn ghost" data-cancel>Cancel</button>
        <button class="btn primary" type="submit">${submitLabel}</button></div></form></div>`);
    const close = (val) => { back.remove(); document.removeEventListener("keydown", onKey); resolve(val); };
    const onKey = (e) => { if (e.key === "Escape") close(null); };
    document.addEventListener("keydown", onKey);
    back.addEventListener("click", (e) => { if (e.target === back || e.target.hasAttribute("data-cancel")) close(null); });
    back.querySelector("form").addEventListener("submit", (e) => { e.preventDefault(); close(Object.fromEntries(new FormData(e.target))); });
    document.body.appendChild(back);
    const first = back.querySelector("input,select,textarea");
    if (first) first.focus();
  });
}
export function confirmDialog(message) {
  return modalForm("Please confirm", html`<p>${message}</p>`, "Confirm").then((v) => v !== null);
}

export const options = (values, selected, { blank } = {}) =>
  html`${blank !== undefined ? html`<option value="">${blank}</option>` : ""}${values.map((v) =>
    html`<option value="${v}" ${v === selected ? raw("selected") : ""}>${label(v)}</option>`)}`;
