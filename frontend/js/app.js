// App shell: authentication, layout, hash router, status bar and periodic refresh.
import { api, session, setUnauthorizedHandler } from "./api.js";
import { $, $$, errorToast, html, mount, raw } from "./dashboard.js";
import { icon } from "./ui.js";
import { activityList } from "./activity.js";
import { link, onEvents, startRealtime, stopRealtime } from "./realtime.js";

// Sidebar: MONITOR / MANAGE / SYSTEM groups. `nav` is the sidebar label, `title` the page heading.
const ROUTES = [
  { path: "overview", title: "Overview", heading: "Situation overview", module: "../pages/overview.js", group: "Monitor", icon: "overview" },
  { path: "vision", title: "CCTV Vision", nav: "CCTV vision (AI)", heading: "Computer Vision CCTV Monitoring", module: "../pages/vision.js", icon: "monitoring" },
  { path: "monitoring", title: "Live Monitoring", nav: "Live monitoring", module: "../pages/monitoring.js", icon: "monitoring" },
  { path: "incidents", title: "Incidents", nav: "Incident management", module: "../pages/incidents.js", count: "incidents", icon: "incidents" },
  { path: "alerts", title: "Alerts", nav: "Alert history", module: "../pages/alerts.js", count: "alerts", icon: "alerts" },
  { path: "cameras", title: "Cameras", nav: "Camera network", module: "../pages/cameras.js", group: "Manage", icon: "cameras" },
  { path: "map", title: "Incident Map", nav: "Locations", module: "../pages/map.js", icon: "locations" },
  { path: "analytics", title: "Analytics", module: "../pages/analytics.js", icon: "analytics" },
  { path: "settings", title: "Settings", module: "../pages/settings.js", icon: "settings" },
  { path: "response", title: "Response", module: "../pages/response.js", group: "System", icon: "response" },
  { path: "logs", title: "System Logs", module: "../pages/logs.js", icon: "logs" },
];
const DETAIL_ROUTE = { path: "incident", title: "Incident detail", module: "../pages/incident-detail.js" };
const CAMERA_ROUTE = { path: "camera", title: "Camera detail", module: "../pages/camera-detail.js" };

const state = { cleanup: null, timer: null, summaryTimer: null, summary: null, renderSeq: 0 };

// ---------------------------------------------------------------- login
function renderLogin(message) {
  stopShell();
  mount($("#app"), html`<div class="login-wrap"><div class="login">
    <div class="brand-mark"><div class="sigil">${icon("shield", 22)}</div><div><div class="brand-name">SENTINEL-X OMEGA</div>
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
    <header class="topnav">
      <a class="brand-mark" href="#/overview" aria-label="SENTINEL-X OMEGA home"><span class="sigil">${icon("shield", 22)}</span>
        <span class="brand-name">SENTINEL-X OMEGA<small>Smart City AI Surveillance Control Room</small></span></a>
      <span id="status-pills" class="btn-row"></span><div class="spacer"></div>
      <a class="pill idle" id="alerts-pill" href="#/alerts" title="Unacknowledged alerts">0 active alerts</a>
      <span class="pill demo" id="demo-pill" title="Illustrative demo data and demo detectors; nothing is sent to emergency services">DEMO MODE</span>
      <span class="pill idle" id="link-pill" title="How this page receives updates">Connecting…</span>
      <div class="clockbox" aria-label="Current date and time"><b id="clock">--:--:--</b><small id="datebox"></small></div>
      <form class="searchbox" role="search" id="search-form">${icon("search", 18)}<label class="sr-only" for="global-search">Search incidents and cameras</label>
        <input id="global-search" type="search" placeholder="Search incidents, cameras…" autocomplete="off"><kbd aria-hidden="true">Ctrl K</kbd></form>
      <span class="notif-wrap"><button type="button" class="icon-btn" id="bell" aria-label="Notification centre" aria-haspopup="true" aria-expanded="false">${icon("alerts", 20)}<span class="badge-n hidden" id="bell-n">0</span></button>
        <div class="notif" id="notif" role="dialog" aria-label="Notification centre" hidden></div></span>
      <div class="profile"><span class="avatar" aria-hidden="true">${initials(user && user.name)}</span><span class="who"><span class="nm">${user ? user.name : ""}</span><span class="role">Role: ${user ? user.role : ""}</span></span>
        <button type="button" class="icon-btn" id="logout" aria-label="Sign out" title="Sign out">${icon("logout", 18)}</button></div>
    </header>
    <aside class="sidebar">
      <nav class="nav" aria-label="Main">${ROUTES.map((r) => html`${r.group ? html`<div class="nav-group">${r.group}</div>` : ""}<a href="#/${r.path}" data-route="${r.path}"><span class="nav-tile">${icon(r.icon, 18)}</span><span class="label">${r.nav || r.title}</span>${r.count ? raw(`<span class="count hidden" id="count-${r.count}"></span>`) : ""}</a>`)}</nav>
      <div class="sidebar-foot"><div id="mode-box"></div></div>
    </aside>
    <div class="main">
      <div class="pagehead"><div class="crumb"><span>Control room <span aria-hidden="true">&gt;</span> <span id="crumb-page">Overview</span></span><h1 id="page-title">—</h1></div></div>
      <main class="content" id="view"></main>
    </div></div>`);
  $("#logout").addEventListener("click", () => { session.clear(); renderLogin("Signed out."); });
  bindSearch();
  bindNotifications();
  startRealtime();
  renderLink();
  state.offLink = () => window.removeEventListener("sxlink", renderLink);
  window.addEventListener("sxlink", renderLink);
  state.offEvents = onEvents(["incident.", "alert.", "camera."], () => refreshSummary(), 600);
  tickClock();
  refreshSummary();
  state.timer = setInterval(tickClock, 1000);
  state.summaryTimer = setInterval(refreshSummary, 5000);
  route();
}

/** Notification centre: the latest real events (detections, critical alerts, acknowledgements, camera changes). */
function bindNotifications() {
  const bell = $("#bell"), box = $("#notif");
  const close = () => { box.hidden = true; bell.setAttribute("aria-expanded", "false"); };
  async function open() {
    box.hidden = false; bell.setAttribute("aria-expanded", "true");
    box.innerHTML = '<div class="loading">Loading…</div>';
    try {
      const items = await api.activity(10);
      mount(box, html`<div class="notif-head"><b>Notifications</b><a href="#/alerts">Alert history →</a></div>${activityList(items, "Nothing has happened yet.")}
        <div class="notif-foot muted small">Recommendation only. Nothing is sent to emergency services.</div>`);
    } catch { box.innerHTML = '<div class="empty">Could not load notifications.</div>'; }
  }
  bell.addEventListener("click", (e) => { e.stopPropagation(); box.hidden ? open() : close(); });
  box.addEventListener("click", (e) => { if (e.target.closest("a")) close(); });
  document.addEventListener("click", (e) => { if (!box.hidden && !e.target.closest(".notif-wrap")) close(); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !box.hidden) { close(); bell.focus(); } });
}

const initials = (name) => String(name || "?").split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join("") || "?";

/** Top-bar search: typing filters the overview queue (the page listens for "sxsearch"); Enter opens a page
 *  whose name matches, otherwise the overview. Ctrl/Cmd+K focuses the field. */
function bindSearch() {
  const form = $("#search-form");
  const input = $("#global-search");
  if (!form || !input) return;
  input.addEventListener("input", () => window.dispatchEvent(new CustomEvent("sxsearch", { detail: input.value.trim() })));
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const q = input.value.trim().toLowerCase();
    const hit = q && ROUTES.find((r) => (r.nav || r.title).toLowerCase().includes(q));
    location.hash = `#/${hit ? hit.path : "overview"}`;
  });
  if (!window.__sxKeys) {
    window.__sxKeys = true;
    window.addEventListener("keydown", (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") { e.preventDefault(); const f = $("#global-search"); if (f) f.focus(); }
    });
  }
}

function renderLink() {
  const el = $("#link-pill");
  if (!el) return;
  const [cls, text, tip] = {
    live: ["ok", "Live updates", "Connected: new incidents, alerts and camera status arrive instantly"],
    connecting: ["idle", "Connecting…", "Opening the real-time channel"],
    polling: ["warn", "Polling", "The real-time channel is not connected; this page refreshes every few seconds instead"],
    off: ["idle", "Offline", "Not signed in"],
  }[link.state] || ["idle", link.state, ""];
  el.className = `pill ${cls}`;
  el.textContent = text;
  el.title = tip;
}

function stopShell() {
  stopRealtime();
  if (state.offLink) state.offLink();
  if (state.offEvents) state.offEvents();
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
  const d = $("#datebox");
  if (d) d.textContent = now.toLocaleDateString(undefined, { weekday: "short", day: "2-digit", month: "short", year: "numeric" });
}

function setCount(id, n, alerting = false) {
  const el = $(`#count-${id}`);
  if (!el) return;
  el.textContent = n > 99 ? "99+" : String(n);
  el.classList.toggle("hidden", !n);
  el.classList.toggle("alerting", alerting && n > 0);
}

/** Status pills are derived from /health and /dashboard/summary; nothing is assumed. When the API cannot be
 *  reached the pills say so and the page falls back to labelled demo data (that status is simulated). */
function renderStatus(health, summary) {
  const pills = $("#status-pills");
  if (!pills) return;
  const demoPill = $("#demo-pill");
  if (demoPill) {
    const real = !!summary && summary.model.model_status === "READY";
    demoPill.hidden = false;
    demoPill.textContent = real ? "REAL MODE" : "DEMO MODE";
    demoPill.classList.toggle("demo", !real);
    demoPill.classList.toggle("ok", real);
    demoPill.title = real ? "A trained model is loaded. Recommendation only; nothing is sent to emergency services"
      : "Illustrative data and demo detectors; nothing is sent to emergency services";
  }
  const sys = !health ? html`<span class="pill bad" title="The API did not answer; any figures shown are demo data">System unreachable</span>`
    : health.status === "ok" ? html`<span class="pill ok" title="API and database reachable">System online</span>`
      : html`<span class="pill warn" title="Database: ${health.database}">System degraded</span>`;
  let det = "";
  if (summary) {
    const m = summary.model;
    if (!m.detection_enabled) det = html`<span class="pill bad" title="${m.message}">AI detection unavailable</span>`;
    else if (m.model_status === "DEMO_MODE") det = html`<span class="pill demo" title="${m.message}">Detector: demo heuristic</span>`;
    else if (m.model_status === "READY" && m.mode === "vision") det = html`<span class="pill info" title="${m.message}">Detector: YOLO + tracking (accidents rule-based)</span>`;
    else if (m.model_status === "READY") det = html`<span class="pill info" title="${m.message}">Detector: trained model</span>`;
  } else if (!health) det = html`<span class="pill demo" title="Simulated: the backend could not be asked">DEMO DATA · simulated live feed</span>`;
  pills.innerHTML = String(html`${sys}${det}`);
  const box = $("#mode-box");
  if (box) {
    const st = summary ? summary.model.model_status : "DEMO_MODE";
    box.innerHTML = String(st === "READY"
      ? html`<div class="mode-box ok"><b>Model ready</b>${summary && summary.model.mode === "vision" ? "YOLO vehicle / fire / smoke models loaded; accident detection is a rule-based candidate engine." : "Trained model loaded."} Recommendation only. Nothing is sent to emergency services.</div>`
      : st === "DEMO_MODE"
        ? html`<div class="mode-box"><b>DEMO MODE</b>Illustrative data and demo detectors on synthetic clips. Recommendation only. Nothing is sent to emergency services.</div>`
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
    // while the overview shows illustrative demo data it owns the badges; do not overwrite them with live counts
    const demoCounts = document.body.dataset.demoCounts === "1";
    if (!demoCounts) { setCount("alerts", summary.unacknowledged_alerts, true); setCount("incidents", summary.active_incidents); }
    const pill = $("#alerts-pill");
    if (pill && !demoCounts) {
      const n = summary.unacknowledged_alerts;
      pill.textContent = `${n} active alert${n === 1 ? "" : "s"}`;
      pill.className = `pill ${n ? "bad" : "idle"}`;
    }
    const bell = demoCounts ? null : $("#bell-n");
    if (bell) { bell.textContent = String(summary.unacknowledged_alerts); bell.classList.toggle("hidden", !summary.unacknowledged_alerts); }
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
  if (title) title.textContent = def.heading || pageTitle;
  const crumb = $("#crumb-page");
  if (crumb) crumb.textContent = pageTitle;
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
