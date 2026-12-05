// App shell: authentication, layout, hash router, status bar and periodic refresh.
import { api, session, setUnauthorizedHandler } from "./api.js";
import { $, $$, errorToast, html, mount, raw } from "./dashboard.js";

const ICON = {
  brand: '<path d="M4 8V5a1 1 0 011-1h3M16 4h3a1 1 0 011 1v3M20 16v3a1 1 0 01-1 1h-3M8 20H5a1 1 0 01-1-1v-3"/><path d="M2.5 12S6 7 12 7s9.5 5 9.5 5-3.5 5-9.5 5-9.5-5-9.5-5z"/><circle cx="12" cy="12" r="2.2"/>',
  overview: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>',
  monitoring: '<path d="M22 8l-6 4 6 4V8z"/><rect x="2" y="6" width="14" height="12" rx="2"/>',
  incidents: '<path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z"/><path d="M12 8v5M12 16h.01"/>',
  alerts: '<path d="M18 8A6 6 0 006 8c0 7-3 9-3 9h18s-3-2-3-9M13.7 21a2 2 0 01-3.4 0"/>',
  cameras: '<path d="M3 8a2 2 0 012-2h2.5l1.5-2h6l1.5 2H19a2 2 0 012 2v10a2 2 0 01-2 2H5a2 2 0 01-2-2z"/><circle cx="12" cy="13" r="3.5"/>',
  response: '<path d="M10 6h11M10 12h11M10 18h11"/><path d="M3 6l1.5 1.5L7 5M3 12l1.5 1.5L7 11M3 18l1.5 1.5L7 17"/>',
  analytics: '<path d="M3 3v18h18"/><path d="M7 15h4M7 10h8M7 5h11"/>',
  logs: '<path d="M8 3h11a2 2 0 012 2v14a2 2 0 01-2 2H8"/><path d="M8 3a2 2 0 00-2 2v14a2 2 0 01-2 2h4"/><path d="M11 8h7M11 12h7M11 16h4"/>',
  map: '<path d="M12 21s-7-6.2-7-11.5a7 7 0 0114 0C19 14.8 12 21 12 21z"/><circle cx="12" cy="9.5" r="2.5"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 00.3 1.8l.1.1a2 2 0 11-2.8 2.8l-.1-.1a1.7 1.7 0 00-1.8-.3 1.7 1.7 0 00-1 1.5V21a2 2 0 11-4 0v-.1a1.7 1.7 0 00-1.1-1.5 1.7 1.7 0 00-1.8.3l-.1.1a2 2 0 11-2.8-2.8l.1-.1a1.7 1.7 0 00.3-1.8 1.7 1.7 0 00-1.5-1H3a2 2 0 110-4h.1a1.7 1.7 0 001.5-1.1 1.7 1.7 0 00-.3-1.8l-.1-.1a2 2 0 112.8-2.8l.1.1a1.7 1.7 0 001.8.3H9a1.7 1.7 0 001-1.5V3a2 2 0 114 0v.1a1.7 1.7 0 001 1.5 1.7 1.7 0 001.8-.3l.1-.1a2 2 0 112.8 2.8l-.1.1a1.7 1.7 0 00-.3 1.8V9a1.7 1.7 0 001.5 1H21a2 2 0 110 4h-.1a1.7 1.7 0 00-1.5 1z"/>',
};

// Navigation order follows the design review (slide 15); the incident map and Settings sit under "System".
const ROUTES = [
  { path: "overview", title: "Overview", module: "../pages/overview.js" },
  { path: "monitoring", title: "Live Monitoring", module: "../pages/monitoring.js" },
  { path: "incidents", title: "Incidents", module: "../pages/incidents.js", count: "incidents" },
  { path: "alerts", title: "Alerts", module: "../pages/alerts.js", count: "alerts" },
  { path: "cameras", title: "Cameras", module: "../pages/cameras.js" },
  { path: "response", title: "Response", module: "../pages/response.js" },
  { path: "analytics", title: "Analytics", module: "../pages/analytics.js" },
  { path: "logs", title: "System Logs", module: "../pages/logs.js" },
  { path: "map", title: "Incident Map", module: "../pages/map.js", group: "System" },
  { path: "settings", title: "Settings", module: "../pages/settings.js" },
];
const DETAIL_ROUTE = { path: "incident", title: "Incident detail", module: "../pages/incident-detail.js" };
const CAMERA_ROUTE = { path: "camera", title: "Camera detail", module: "../pages/camera-detail.js" };

const state = { cleanup: null, timer: null, summaryTimer: null, summary: null, renderSeq: 0 };

const icon = (name) => raw(`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON[name]}</svg>`);

// ---------------------------------------------------------------- login
function renderLogin(message) {
  stopShell();
  mount($("#app"), html`<div class="login-wrap"><div class="login">
    <div class="brand-mark"><div class="sigil">${icon("brand")}</div><div><div class="brand-name">SENTINEL-X OMEGA</div>
    <div class="brand-sub">AI safety command</div></div></div>
    <form id="login-form">
      <div class="field"><label for="email">E-mail</label><input id="email" name="email" type="email" autocomplete="username" required></div>
      <div class="field"><label for="password">Password</label><input id="password" name="password" type="password" autocomplete="current-password" required minlength="8"></div>
      <button class="btn primary" type="submit">Sign in</button>
      <div id="login-msg" role="alert">${message || ""}</div>
    </form>
    <p class="note">No account yet? Create one with <span class="mono">python scripts/setup/create_admin.py</span>.</p>
  </div></div>`);
  $("#login-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    const btn = e.target.querySelector("button");
    btn.disabled = true;
    try {
      const res = await api.login(f.get("email"), f.get("password"));
      session.save(res.access_token, res.user);
      if (!location.hash) location.hash = "#/overview";
      renderShell();
    } catch (err) {
      $("#login-msg").textContent = err.message;
    } finally {
      btn.disabled = false;
    }
  });
}

// ---------------------------------------------------------------- shell
function renderShell() {
  const user = session.user;
  mount($("#app"), html`<div class="shell">
    <aside class="sidebar">
      <div class="brand"><div class="brand-mark"><div class="sigil">${icon("brand")}</div><div>
        <div class="brand-name">SENTINEL-X OMEGA</div><div class="brand-sub">AI safety command</div></div></div></div>
      <nav class="nav" aria-label="Main">${ROUTES.map((r) => html`${r.group ? html`<div class="nav-group">${r.group}</div>` : ""}<a href="#/${r.path}" data-route="${r.path}">${icon(r.path)}<span class="label">${r.title}</span>${r.count ? raw(`<span class="count hidden" id="count-${r.count}"></span>`) : ""}</a>`)}</nav>
      <div class="sidebar-foot">
        <div id="mode-box"></div>
        <div class="user-box"><div class="who"><div>${user ? user.name : ""}</div><div class="muted">${user ? user.role : ""}</div></div>
          <button class="btn ghost sm" id="logout">Sign out</button></div>
      </div>
    </aside>
    <div class="main">
      <header class="topbar"><div class="crumb">SENTINEL-X<span class="sep">/</span><b id="page-title">—</b></div><div class="spacer"></div>
        <span id="status-pills" class="btn-row"></span>
        <div class="clock" id="clock" aria-label="Local time"></div></header>
      <main class="content" id="view"></main>
    </div></div>`);
  $("#logout").addEventListener("click", () => { session.clear(); renderLogin("Signed out."); });
  tickClock();
  refreshSummary();
  state.timer = setInterval(tickClock, 1000);
  state.summaryTimer = setInterval(refreshSummary, 5000);
  route();
}

function stopShell() {
  clearInterval(state.timer);
  clearInterval(state.summaryTimer);
  if (state.cleanup) { try { state.cleanup(); } catch { /* ignore */ } state.cleanup = null; }
}

function tickClock() {
  const el = $("#clock");
  if (!el) return;
  const now = new Date();
  el.textContent = now.toLocaleTimeString(undefined, { hour12: false });
  el.title = `${now.toISOString().slice(11, 19)} UTC`;
}

function setCount(id, n, alerting = false) {
  const el = $(`#count-${id}`);
  if (!el) return;
  el.textContent = n > 99 ? "99+" : String(n).padStart(2, "0");
  el.classList.toggle("hidden", !n);
  el.classList.toggle("alerting", alerting && n > 0);
}

/** Status pills are derived from /health and /dashboard/summary; nothing is assumed. */
function renderStatus(health, summary) {
  const pills = $("#status-pills");
  if (!pills) return;
  const sys = !health ? html`<span class="pill bad" title="The API did not answer">System unreachable</span>`
    : health.status === "ok" ? html`<span class="pill ok" title="API and database reachable">System online</span>`
      : html`<span class="pill warn" title="Database: ${health.database}">System degraded</span>`;
  let ai = "";
  let mode = "";
  if (summary) {
    const m = summary.model;
    if (!m.detection_enabled) ai = html`<span class="pill bad" title="${m.message}">AI detection unavailable</span>`;
    else if (summary.active_jobs) ai = html`<span class="pill ok" title="${summary.active_jobs} detection job(s) running">AI detection active</span>`;
    else ai = html`<span class="pill idle" title="No detection job is running">AI detection idle</span>`;
    if (m.model_status === "DEMO_MODE") mode = html`<span class="pill demo" title="${m.message}">Demo mode</span>`;
    else if (m.model_status === "READY") mode = html`<span class="pill info" title="${m.message}">Model ready</span>`;
  }
  pills.innerHTML = String(html`${sys}${ai}${mode}`);
  const box = $("#mode-box");
  if (box && summary) {
    const st = summary.model.model_status;
    box.innerHTML = String(st === "DEMO_MODE"
      ? html`<div class="mode-box"><b>Demo mode</b>Demo detectors (fire colour, collision motion) on prerecorded clips. Recommendations only — no emergency dispatch.</div>`
      : st === "READY" ? html`<div class="mode-box ok"><b>Model ready</b>Trained model loaded. Recommendations only — no dispatch.</div>`
        : html`<div class="mode-box bad"><b>Detection off</b>No usable model is configured.</div>`);
  }
}

async function refreshSummary() {
  const [health, summary] = await Promise.all([
    api.health().catch(() => null),
    api.summary(14).catch((err) => { if (err.status !== 401) console.warn("summary refresh failed", err); return null; }),
  ]);
  if (summary) {
    state.summary = summary;
    setCount("alerts", summary.unacknowledged_alerts, true);
    setCount("incidents", summary.active_incidents);
  }
  renderStatus(health, summary || state.summary);
}

// ---------------------------------------------------------------- router
async function route() {
  if (!session.token) return renderLogin();
  const [, path = "overview", param] = (location.hash || "#/overview").split("/");
  const def = path === "incident" ? DETAIL_ROUTE : path === "camera" ? CAMERA_ROUTE
    : ROUTES.find((r) => r.path === path) || ROUTES[0];
  const activeRoute = path === "incident" ? "incidents" : path === "camera" ? "cameras" : def.path;
  $$(".nav a").forEach((a) => a.classList.toggle("active", a.dataset.route === activeRoute));
  const pageTitle = path === "incident" && param ? `Incident ${param}` : path === "camera" && param ? `Camera ${param}` : def.title;
  const title = $("#page-title");
  if (title) title.textContent = pageTitle;
  document.title = `${pageTitle} · SENTINEL-X OMEGA`;
  if (state.cleanup) { try { state.cleanup(); } catch { /* ignore */ } state.cleanup = null; }
  const old = $("#view");
  if (!old) return;
  const view = old.cloneNode(false); // fresh element: drops event listeners of the previous page
  old.replaceWith(view);
  const seq = ++state.renderSeq;
  view.innerHTML = '<div class="loading">Loading…</div>';
  try {
    const mod = await import(def.module);
    if (seq !== state.renderSeq) return;
    state.cleanup = (await mod.render(view, { param, refreshSummary, getSummary: () => state.summary })) || null;
  } catch (err) {
    if (seq !== state.renderSeq) return;
    view.innerHTML = String(html`<div class="banner danger"><div><strong>Could not load this page</strong>${err.message}</div></div>`);
    if (err.status !== 401) errorToast(err);
  }
}

setUnauthorizedHandler(() => { session.clear(); renderLogin("Your session has expired. Please sign in again."); });
window.addEventListener("hashchange", () => { if (session.token) route(); });
if (session.token) renderShell(); else renderLogin();
