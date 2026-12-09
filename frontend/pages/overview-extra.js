// Overview sections that bring the other pages' content onto the control room: live camera video (HLS, RTSP cameras),
// the alert history with its Active / Acknowledged / Resolved tabs, and the full analytics report. All data comes
// from the API; each block fails on its own with a plain message.
import { api, session } from "../js/api.js";
import { createHlsPlayer } from "../js/hlsplayer.js";
import { onEvents } from "../js/realtime.js";
import {
  $, HAZARDS, SEVERITIES, demoBadge, errorToast, fmtTime, hazardIcon, html, incId, label, mount, options, raw,
  relTime, severityBadge, streamBadge, toast,
} from "../js/dashboard.js";
import { analyticsBody } from "./analytics.js";

const TABS = [["", "All"], ["ACTIVE", "Active"], ["ACKNOWLEDGED", "Acknowledged"], ["RESOLVED", "Resolved"]];
const LIFE = { ACTIVE: ["bad", "Active"], ACKNOWLEDGED: ["info", "Acknowledged"], RESOLVED: ["ok", "Resolved"] };
const altId = (id) => `ALT-${String(id).padStart(4, "0")}`;

export const EXTRA_HTML = html`
  <section class="glass panel" id="x-video" aria-label="Live camera video"></section>
  <section class="glass panel" id="x-alerts" aria-label="Alert history"></section>
  <section id="x-analytics" aria-label="Analytics"><header class="x-title"><h2>Analytics</h2><span class="muted small">last 14 days · computed from stored records · demo-detector incidents are included</span><span class="spacer"></span><a class="link-btn" href="#/analytics">Filters and date range →</a></header><div id="x-an-body" class="x-an"><div class="loading">Loading analytics…</div></div></section>`;

/** Wire the sections inside `root`. Returns a cleanup function. */
export function mountExtras(root, { refreshSummary } = {}) {
  const canOperate = session.hasRole("OPERATOR");
  const st = { cams: [], rtsp: [], playable: [], ctlSig: "", chipSig: "", camId: null, tab: "ACTIVE", q: "", page: 1, busy: false };
  let player = null, videoNote = "";
  const stopPlayer = () => { if (player) { player.stop(); player = null; } };

  // ------------------------------------------------------------ live video
  // The panel skeleton is built once; #x-feed is only touched by the player (or to show a placeholder), so a playing
  // video survives the periodic refreshes of the header and camera chips.
  function placeholder(playable, rtsp) {
    if (!playable.length) return html`<div class="cctv-note"><b>No live video available</b>${!rtsp.length ? "No RTSP/IP cameras are configured: add one in the camera network (credentials can stay out of the database with an env:NAME source)."
      : "RTSP cameras are configured, but the server needs ffmpeg for browser video (README → HLS live video). The analysed frame is still shown on the camera page."}</div>`;
    if (!canOperate) return html`<div class="cctv-note"><b>Operator role needed</b>Starting a video stream needs the operator or admin role.</div>`;
    return html`<div class="cctv-note"><b>Pick a camera to watch</b>Streams start when you press Play and stop when you leave this page or after 30 seconds without viewers.</div>`;
  }
  const setNote = (msg) => { videoNote = msg || ""; const n = $("#x-vnote", root); if (n) n.innerHTML = String(videoNote ? html`<div class="banner warn"><div>${videoNote}</div></div>` : ""); };
  function showPlaceholder() { const f = $("#x-feed", root); if (f && !player) mount(f, placeholder(st.playable, st.rtsp)); }
  async function loadVideo() {
    const box = $("#x-video", root);
    if (!box.dataset.built) {
      box.dataset.built = "1";
      mount(box, html`<header class="panel-head"><div><h2>Live camera video</h2><div class="panel-sub">Real IP cameras play as video through the server (HLS, a few seconds behind). Prerecorded demo clips are on each camera's page and stay labelled DEMO.</div></div><div class="spacer"></div><div class="x-vctl" id="x-vctl"></div></header>
        <div id="x-feed" class="x-feed"></div><div id="x-vnote" style="margin-top:8px"></div><div class="x-cams" id="x-vcams"></div>`);
    }
    st.cams = await api.cameras();
    st.rtsp = st.cams.filter((c) => c.source_type === "RTSP");
    st.playable = st.rtsp.filter((c) => c.hls_available);
    if (st.camId && !st.playable.some((c) => c.id === st.camId)) { stopPlayer(); st.camId = null; }
    const ctl = JSON.stringify([canOperate, st.playable.map((c) => [c.id, c.name]), st.camId, !!player]);
    if (ctl !== st.ctlSig) {
      st.ctlSig = ctl;
      mount($("#x-vctl", root), st.playable.length && canOperate ? html`<label class="field inline"><span>Camera</span><select id="x-cam"><option value="">Choose a camera…</option>${st.playable.map((c) => html`<option value="${c.id}" ${c.id === st.camId ? "selected" : ""}>${c.code || ""} · ${c.name}</option>`)}</select></label>
        <button type="button" class="abtn go sm" id="x-play" ${st.camId ? "" : "disabled"}>${player ? "Restart" : "Play"}</button>${player ? html`<button type="button" class="abtn sm" id="x-stop">Stop</button>` : ""}` : html``);
    }
    const chips = JSON.stringify(st.rtsp.map((c) => [c.id, c.name, c.stream_status]));
    if (chips !== st.chipSig) { st.chipSig = chips; mount($("#x-vcams", root), html`${st.rtsp.map((c) => html`<a class="chip" href="#/camera/${c.id}">${raw(streamBadge(c))} ${c.name}</a>`)}`); }
    showPlaceholder();
  }
  function onVideoFail(msg) { player = null; toast(msg, "error", 7000); st.ctlSig = ""; showPlaceholder(); setNote(msg); loadVideo().catch(() => {}); }
  async function play() {
    const cam = st.cams.find((c) => c.id === st.camId); if (!cam) return;
    stopPlayer(); setNote("");
    player = createHlsPlayer($("#x-feed", root), { id: cam.id, name: cam.name, onFail: onVideoFail });
    st.ctlSig = ""; await loadVideo().catch(() => {});   // header now shows Restart / Stop
    await player.start();
  }

  // ------------------------------------------------------------ alert history
  async function loadAlerts() {
    const box = $("#x-alerts", root);
    if (!box.dataset.built) {
      box.dataset.built = "1";
      mount(box, html`<header class="panel-head"><div><h2>Alert history</h2><div class="panel-sub" id="x-a-count">—</div></div><div class="spacer"></div>
          <div class="seg" role="tablist" aria-label="Alert state" id="x-tabs">${TABS.map(([v, t]) => html`<button type="button" role="tab" data-xtab="${v}" class="${v === st.tab ? "on" : ""}" aria-selected="${v === st.tab}">${t}</button>`)}</div>
          <a class="link-btn" href="#/alerts">Open full alert page →</a></header>
        <div class="feed-filters"><label class="field grow"><span>Search</span><input id="x-q" type="search" placeholder="Incident ID (INC-00012) or camera" autocomplete="off"></label></div>
        <div id="x-a-list"></div><div class="pager" id="x-a-pager"></div>`);
    }
    const page = await api.alerts({ lifecycle: st.tab, q: st.q.trim(), page: st.page, page_size: 8 });
    $("#x-a-count", root).textContent = `${page.total} ${(TABS.find(([v]) => v === st.tab) || [, "all"])[1].toLowerCase()} alert${page.total === 1 ? "" : "s"}${st.q ? ` matching “${st.q}”` : ""}`;
    $("#x-a-list", root).innerHTML = String(page.items.length ? html`<div class="table-wrap"><table class="rt"><thead><tr><th>Alert</th><th>Hazard</th><th>Severity</th><th>State</th><th>Camera / location</th><th>Raised</th><th></th></tr></thead><tbody>${page.items.map((a) => {
      const [cls, txt] = LIFE[a.lifecycle] || ["outline", a.lifecycle];
      const where = a.has_location ? (a.location_name || `${a.latitude.toFixed(4)}, ${a.longitude.toFixed(4)}`) : "Location unavailable";
      return html`<tr class="row-${a.severity}"><td class="mono"><a href="#/incident/${a.incident_id}">${altId(a.id)}</a><div class="muted small">${incId(a.incident_id)}</div></td>
        <td class="nowrap">${raw(hazardIcon(a.incident_type, 14))} ${label(a.incident_type)} ${a.is_demo ? demoBadge() : ""}</td><td>${severityBadge(a.severity)}</td>
        <td><span class="badge ${cls}">${txt}</span></td><td>${a.camera_name ? `${a.camera_code ? a.camera_code + " · " : ""}${a.camera_name}` : "no camera"}<div class="muted small">${where}</div></td>
        <td><span title="${fmtTime(a.created_at)}">${relTime(a.created_at)}</span></td>
        <td class="nowrap">${canOperate && a.lifecycle === "ACTIVE" ? html`<button type="button" class="btn sm ok" data-xack="${a.id}">Acknowledge</button> ` : ""}${canOperate && a.lifecycle !== "RESOLVED" ? html`<button type="button" class="btn sm primary" data-xres="${a.id}">Resolve</button>` : ""}</td></tr>`;
    })}</tbody></table></div>` : html`<div class="empty">${st.tab === "ACTIVE" && !st.q ? "No active alerts: every alert has been handled." : "No alerts match."}</div>`);
    $("#x-a-pager", root).innerHTML = String(html`<span class="muted">page ${page.page} of ${page.pages}</span>
      <button class="btn sm" data-xpage="${page.page - 1}" ${page.page <= 1 ? "disabled" : ""}>Previous</button><button class="btn sm" data-xpage="${page.page + 1}" ${page.page >= page.pages ? "disabled" : ""}>Next</button>`);
  }

  // ------------------------------------------------------------ analytics
  async function loadAnalytics() {
    const a = await api.analytics({ days: 14 });
    const body = $("#x-an-body", root);
    const sig = JSON.stringify([a.totals, a.incidents.over_time.length, a.cameras.total]) + JSON.stringify(a.risk.distribution) + JSON.stringify(a.response.incident_status);
    if (body.dataset.sig === sig) return;
    body.dataset.sig = sig;
    body.innerHTML = String(analyticsBody(a));
  }

  const guard = (fn) => () => fn().catch((err) => { if (err.status === 401) return; const b = fn === loadVideo ? "#x-video" : fn === loadAlerts ? "#x-alerts" : "#x-an-body"; const el = $(b, root); if (el && !el.dataset.sig && !el.dataset.built) el.innerHTML = `<div class="cctv-note"><b>Could not load this section</b>${String(err.message || err).replace(/[<>&]/g, "")}</div>`; });
  const all = () => Promise.all([guard(loadVideo)(), guard(loadAlerts)(), guard(loadAnalytics)()]);

  // ------------------------------------------------------------ events
  const onClick = async (e) => {
    const t = e.target;
    const tab = t.closest("[data-xtab]");
    if (tab) { st.tab = tab.dataset.xtab; st.page = 1; root.querySelectorAll("[data-xtab]").forEach((b) => { const on = b === tab; b.classList.toggle("on", on); b.setAttribute("aria-selected", String(on)); }); return guard(loadAlerts)(); }
    const pg = t.closest("[data-xpage]"); if (pg) { if (!pg.disabled) { st.page = Number(pg.dataset.xpage); guard(loadAlerts)(); } return; }
    const ack = t.closest("[data-xack]"), res = t.closest("[data-xres]");
    if (ack || res) {
      if (st.busy) return; st.busy = true;
      try {
        if (ack) { await api.acknowledge(ack.dataset.xack); toast("Alert acknowledged", "success"); }
        else { await api.resolveAlert(res.dataset.xres); toast("Resolved: the alert and incident stay in the history", "success"); }
        await loadAlerts(); if (refreshSummary) refreshSummary();
      } catch (err) { errorToast(err); } finally { st.busy = false; }
      return;
    }
    if (t.closest("#x-play")) return play();
    if (t.closest("#x-stop")) { stopPlayer(); setNote(""); st.ctlSig = ""; return loadVideo(); }
  };
  const onChange = (e) => {
    if (e.target.id === "x-cam") { st.camId = Number(e.target.value) || null; stopPlayer(); setNote(""); st.ctlSig = ""; loadVideo(); }
  };
  let searchT = null;
  const onInput = (e) => { if (e.target.id === "x-q") { clearTimeout(searchT); searchT = setTimeout(() => { st.q = e.target.value; st.page = 1; guard(loadAlerts)(); }, 300); } };
  root.addEventListener("click", onClick); root.addEventListener("change", onChange); root.addEventListener("input", onInput);

  all();
  const off = onEvents(["alert.", "incident.", "camera."], () => { guard(loadAlerts)(); guard(loadAnalytics)(); guard(loadVideo)(); }, 1500);
  const timer = setInterval(() => { if (!document.hidden) { guard(loadAlerts)(); guard(loadAnalytics)(); guard(loadVideo)(); } }, 20000);
  return () => { off(); clearInterval(timer); clearTimeout(searchT); stopPlayer(); root.removeEventListener("click", onClick); root.removeEventListener("change", onChange); root.removeEventListener("input", onInput); };
}
