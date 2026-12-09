// Camera detail (#/camera/<id>): larger monitoring view with the camera's video or latest analysed frame, the current
// detection, alert history and map location. Everything comes from the API; nothing is estimated.
// Honesty rules: a prerecorded clip is labelled DEMO and never LIVE; a real camera is shown as its latest analysed
// frame (the backend does not re-stream it to the browser); boxes appear only when the detector produced them.
import { api, apiBase, session } from "../js/api.js";
import { LiveMap } from "../js/mapkit.js";
import { onEvents } from "../js/realtime.js";
import {
  $, ACTIVE, camCode, errorToast, fmtPct, fmtTime, hazardIcon, html, incId, label, mount, raw, relTime,
  severityBadge, statusBadge, streamBadge, toast,
} from "../js/dashboard.js";

const SOURCE_KIND = { FILE: "Demo clip (prerecorded)", WEBCAM: "USB / local webcam", RTSP: "IP camera stream" };
const rate = (job) => {
  if (!job || !job.started_at || !job.frames_processed) return "—";
  const end = job.finished_at ? new Date(job.finished_at) : new Date();
  return `${(job.frames_processed / Math.max(0.001, (end - new Date(job.started_at)) / 1000)).toFixed(1)} frames/s`;
};

let hlsLoader = null;
/** Loads the vendored hls.js once (Media Source Extensions players only). */
function loadHls() {
  if (window.Hls) return Promise.resolve(window.Hls);
  hlsLoader = hlsLoader || new Promise((resolve, reject) => {
    const el = document.createElement("script");
    el.src = "vendor/hls/hls.min.js";
    el.onload = () => resolve(window.Hls);
    el.onerror = () => reject(new Error("could not load the video player"));
    document.head.appendChild(el);
  });
  return hlsLoader;
}

export async function render(root, { param, refreshSummary }) {
  const id = Number(param);
  if (!Number.isInteger(id) || id <= 0) {
    mount(root, html`<div class="card"><div class="empty">Unknown camera. <a href="#/cameras">Back to cameras</a></div></div>`);
    return null;
  }
  const canOperate = session.hasRole("OPERATOR");
  let snap = null, view = "auto", lm = null, mapSig = "", videoSrc = "", feedMode = "", hls = null, hlsNote = "", hlsFailed = false;

  mount(root, html`<div class="btn-row" style="margin-bottom:12px"><a class="btn sm" href="#/cameras">← Camera network</a>
      <a class="btn sm" href="#/monitoring">Live monitoring</a><div class="spacer"></div><span id="cam-actions" class="btn-row"></span></div>
    <div class="cam-detail">
      <section class="card"><div class="card-head"><h2 id="cam-title">Camera</h2><div class="spacer"></div><span id="cam-status"></span>
          <div class="seg small" id="view-seg" role="group" aria-label="Preview"><button type="button" data-view="video">Video</button><button type="button" data-view="frame">Analysed frame</button><button type="button" data-view="hls" hidden>Live video</button></div></div>
        <div class="feed-box clear" id="cam-feed"><div class="feed-frame"><div class="no-signal">Loading…</div></div></div>
        <div class="card-body" id="cam-now"></div></section>
      <section class="card"><div class="card-head"><h2>Details</h2></div><dl class="kv" id="cam-kv"></dl></section>
    </div>
    <div class="grid split" style="margin-top:14px">
      <section class="card"><div class="card-head"><h2>Location</h2><div class="spacer"></div><span class="muted small" id="loc-sub"></span></div><div class="mapbox"><div id="cmap" class="dmap-host minimap" role="application" aria-label="Camera location map"></div></div></section>
      <section class="card"><div class="card-head"><h2>Alert history</h2><div class="spacer"></div><span class="muted small" id="alert-sub"></span></div><div id="cam-alerts"><div class="loading">Loading…</div></div></section>
    </div>
    <section class="card" style="margin-top:14px"><div class="card-head"><h2 id="hist-title">Incidents from this camera</h2></div>
      <div id="cam-incidents"><div class="loading">Loading…</div></div></section>`);

  async function snapshot(job) {
    if (!job || !job.has_snapshot) return null;
    const key = `${job.id}:${job.frames_processed}`;
    if (snap && snap.key === key) return snap.url;
    try {
      const url = await api.snapshotUrl(job.id);
      if (snap) URL.revokeObjectURL(snap.url);
      snap = { key, url };
      return url;
    } catch { return snap ? snap.url : null; }
  }

  function stopHls() {
    if (hls) { hls.destroy(); hls = null; }
    feedMode = "";
    api.stopStream(id).catch(() => {});
  }

  /** Ask the backend to start ffmpeg (RTSP -> HLS) and play the playlist with hls.js. Falls back to the analysed frame. */
  async function startHls(feed, cam) {
    feedMode = "hls";
    feed.innerHTML = `<div class="feed-frame"><div class="no-signal">STARTING VIDEO…<span class="muted small" style="letter-spacing:0">ffmpeg is connecting to the camera</span></div></div>`;
    const fail = (msg) => { hlsFailed = true; feedMode = ""; hlsNote = msg; toast(msg, "error", 7000); load().catch(() => {}); };
    try {
      const [Hls, started] = await Promise.all([loadHls(), api.startStream(id)]);
      let info = started;
      // the playlist only exists once ffmpeg has produced a segment: wait for it instead of letting the player 404
      for (let i = 0; i < 45 && !info.ready && !info.error; i++) {
        await new Promise((r) => setTimeout(r, 700));
        if (feedMode !== "hls") return;   // the user left or switched view
        info = await api.streamState(id);
      }
      if (info.error || !info.ready) return fail(info.error ? `Camera video unavailable: ${info.error}` : "The camera did not deliver video in time; showing the latest analysed frame.");
      if (!Hls.isSupported()) return fail("This browser cannot play HLS video here; showing the latest analysed frame instead.");
      const token = session.token || "";
      const player = new Hls({ lowLatencyMode: false, liveSyncDurationCount: 3, xhrSetup: (xhr) => xhr.setRequestHeader("Authorization", `Bearer ${token}`) });
      hls = player;
      feed.innerHTML = `<div class="feed-frame"><video muted playsinline autoplay aria-label="Live video of ${cam.name.replace(/[<>"&]/g, "")}"></video><span class="ov tl live-ov" hidden>LIVE VIDEO · HLS · a few seconds behind</span></div>`;
      const video = feed.querySelector("video");
      player.on(Hls.Events.FRAG_LOADED, () => { const o = feed.querySelector(".live-ov"); if (o) o.hidden = false; });
      player.on(Hls.Events.ERROR, (_e, data) => { if (data.fatal) { stopHls(); fail("The camera video stopped. Check the camera connection; showing the latest analysed frame."); } });
      player.attachMedia(video);
      player.on(Hls.Events.MEDIA_ATTACHED, () => player.loadSource(`${apiBase()}${info.url}`));
      video.play().catch(() => {});
    } catch (err) { fail(err.message || "Could not start the camera video"); }
  }

  async function load() {
    const [cam, status, incs, alerts, locs] = await Promise.all([
      api.camera(id), api.detectionStatus(), api.incidents({ camera_id: id, page_size: 25 }),
      api.alerts({ camera_id: id, page_size: 8 }), api.locations()]);
    const job = status.jobs.find((j) => j.camera_id === id);  // newest first
    const live = job && (job.status === "RUNNING" || job.status === "QUEUED");
    const url = await snapshot(job);
    const active = incs.items.filter((i) => ACTIVE.includes(i.status));
    const top = active[0], hz = cam.current_hazard;
    const hasCoords = cam.latitude !== null && cam.latitude !== undefined;
    const canVideo = !!cam.video_url;
    const canHls = cam.hls_available && !hlsFailed && session.hasRole("OPERATOR");
    const mode = view !== "auto" ? (view === "hls" && !canHls ? "frame" : view)
      : canHls ? "hls" : (url && live ? "frame" : canVideo ? "video" : "frame");

    $("#cam-title", root).textContent = `${camCode(cam.id)} · ${cam.name}`;
    $("#cam-status", root).innerHTML = String(streamBadge(cam));
    root.querySelectorAll("[data-view]").forEach((b) => {
      b.classList.toggle("on", b.dataset.view === mode);
      b.disabled = b.dataset.view === "video" && !canVideo;
      if (b.dataset.view === "hls") b.hidden = !cam.hls_available || !session.hasRole("OPERATOR");
      if (b.dataset.view === "video") b.hidden = !canVideo && cam.hls_available;
    });
    const feed = $("#cam-feed", root);
    feed.className = `feed-box ${top ? `sev-${top.severity}` : "clear"}`;
    const wantVideo = mode === "video" && canVideo;
    if (feedMode === "hls" && mode !== "hls") stopHls();
    if (mode === "hls") {
      if (feedMode !== "hls") await startHls(feed, cam);
    } else if (wantVideo) {
      feedMode = "video";
      const src = api.cameraVideoSrc(cam);
      if (!feed.querySelector("video") || videoSrc !== src) {
        videoSrc = src;
        feed.innerHTML = `<div class="feed-frame"><video controls muted loop playsinline autoplay src="${src.replace(/"/g, "&quot;")}" aria-label="Demo footage of ${cam.name.replace(/[<>"&]/g, "")}"></video><span class="ov tl demo-ov">DEMO FOOTAGE · not live</span></div>`;
      }
    } else {
      videoSrc = ""; feedMode = "frame";
      feed.innerHTML = String(html`<div class="feed-frame">${url ? html`<img alt="Latest frame analysed for ${cam.name}" src="${url}">`
        : html`<div class="no-signal">${cam.stream_status === "OFFLINE" || cam.stream_status === "ERROR" ? "NO SIGNAL" : live ? "WAITING FOR FIRST FRAME" : "NOT MONITORED"}<span class="muted small" style="letter-spacing:0">${cam.stream_label || ""}</span></div>`}
        ${cam.stream_status === "DEMO" ? html`<span class="ov tl demo-ov">DEMO FOOTAGE · not live</span>` : ""}
        ${job ? html`<span class="ov bl">${cam.reconnecting ? "connection lost · retrying" : live ? "analysing" : job.status.toLowerCase()} · frame ${job.frames_read}${job.total_frames ? ` / ${job.total_frames}` : ""}</span>` : ""}
        ${job && job.is_demo ? html`<span class="ov br">${cam.detector || "demo detector"}</span>` : ""}</div>`);
    }
    $("#cam-now", root).innerHTML = String(hz
      ? html`<div class="now-hazard"><span class="tile hz-HIGH">${raw(hazardIcon(hz.hazard_type, 20))}</span><div><b>${label(hz.hazard_type)} detected</b>
          <div class="muted small">confidence ${fmtPct(hz.confidence)} · ${fmtTime(hz.detected_at)} · ${cam.detector || ""}${hz.is_demo ? " · demo detection, not validated" : ""}</div></div></div>`
      : html`<p class="muted small" style="margin:0">${live ? "No hazard in the most recent frames." : "Not analysing: start monitoring to detect hazards."} Boxes on the analysed frame are drawn from the detector's real output only. ${hlsNote || (cam.source_type !== "FILE" ? (cam.hls_available ? "Choose Live video to watch this camera; detection boxes appear on the Analysed frame view." : "This camera is shown as its latest analysed frame; live video needs an RTSP camera and ffmpeg on the server.") : "")}</p>`);

    $("#cam-kv", root).innerHTML = String(html`
      <dt>Stream</dt><dd>${SOURCE_KIND[cam.source_type]}<div class="muted small">${cam.stream_label || ""}</div><span class="mono small muted">${cam.source_display}</span></dd>
      <dt>Location</dt><dd>${cam.location_name ? html`${cam.location_name}${cam.address ? html`<div class="muted small">${cam.address}</div>` : ""}` : html`<span class="muted">not assigned</span>`}
        ${hasCoords ? html`<div class="mono small">${cam.latitude.toFixed(5)}, ${cam.longitude.toFixed(5)}</div>` : html`<div class="noloc">Location unavailable</div>`}</dd>
      <dt>Detection</dt><dd>${cam.detection_enabled ? (live ? "Analysing" : job ? `Last job ${job.status.toLowerCase()}` : "Not started") : html`<span class="badge outline">Disabled</span>`}
        <div class="muted small">${cam.detector || ""}</div></dd>
      <dt>Hazards checked</dt><dd>${cam.hazard_types ? cam.hazard_types.map(label).join(", ") : "everything the detector supports"}</dd>
      <dt>Last frame</dt><dd title="${fmtTime(cam.last_frame_at)}">${cam.last_frame_at ? relTime(cam.last_frame_at) : "never"}${cam.reconnecting ? html` <span class="badge warn">reconnecting…</span>` : ""}</dd>
      <dt>Frames analysed</dt><dd class="mono">${job ? `${job.frames_processed} (${rate(job)})` : "—"}</dd>
      <dt>Alerts generated</dt><dd class="mono">${cam.alerts_generated}${active.length ? html` <span class="badge bad">${active.length} active incident${active.length > 1 ? "s" : ""}</span>` : ""}</dd>
      <dt>Detection status</dt><dd>${active.length ? html`${label(active[0].incident_type)} ${severityBadge(active[0].severity)}` : html`<span class="badge clear">Clear</span>`}</dd>
      ${cam.last_error && cam.stream_status !== "DEMO" ? html`<dt>Last error</dt><dd class="bad-text small">${cam.last_error}</dd>` : ""}
      ${cam.source_type === "FILE" ? html`<dt>Note</dt><dd class="muted small">${cam.video_label || "Prerecorded clip played as a camera feed for the demonstration; not a live camera."}</dd>` : ""}`);

    const enabled = status.model.detection_enabled;
    $("#cam-actions", root).innerHTML = String(canOperate ? html`<button class="btn sm" data-test>Test connection</button>${cam.monitoring_job_id
      ? html`<button class="btn sm danger" data-stop="${cam.monitoring_job_id}">Stop monitoring</button>`
      : html`<button class="btn sm primary" data-start="${cam.id}" ${enabled && cam.detection_enabled ? "" : "disabled"}>Start monitoring</button>`}` : "");

    // map: this camera and its incidents
    const sig = JSON.stringify([cam.id, cam.latitude, cam.longitude, cam.stream_status, incs.items.map((i) => [i.id, i.status, i.severity])]);
    $("#loc-sub", root).textContent = hasCoords ? `${cam.latitude.toFixed(4)}, ${cam.longitude.toFixed(4)}` : "no coordinates stored";
    if (lm && lm.map && sig !== mapSig) {
      mapSig = sig;
      lm.update({ incidents: incs.items, cameras: [cam], locations: locs, selectedId: top ? top.id : null, showResolved: true });
      if (hasCoords) lm.focusCamera(cam, locs, top || null);
    }

    $("#alert-sub", root).textContent = `${alerts.total} total`;
    $("#cam-alerts", root).innerHTML = String(alerts.items.length ? html`<ul class="alertlist">${alerts.items.map((a) => html`<li>${severityBadge(a.severity)}<div class="am"><div>${a.message}</div>
        <div class="muted small"><a href="#/incident/${a.incident_id}">${incId(a.incident_id)}</a> · ${relTime(a.created_at)} · ${a.lifecycle.toLowerCase()}</div></div>
        <a class="abtn sm" href="#/alerts/${a.id}">Open</a></li>`)}</ul>` : html`<div class="empty">No alerts from this camera yet.</div>`);

    $("#hist-title", root).innerHTML = String(html`Incidents from this camera<span class="muted small" style="font-weight:400"> · ${incs.total} total, ${active.length} active</span>`);
    $("#cam-incidents", root).innerHTML = String(incs.items.length ? html`<table><thead><tr><th>Incident</th><th>Hazard</th><th>Severity</th><th>Status</th><th>Confidence</th><th>First detected</th><th></th></tr></thead><tbody>
      ${incs.items.map((i) => html`<tr><td><a href="#/incident/${i.id}">${incId(i.id)}</a></td>
        <td><span class="hz-inline">${raw(hazardIcon(i.incident_type, 14))}</span> ${label(i.incident_type)}</td>
        <td>${severityBadge(i.severity)}</td><td>${statusBadge(i.status)}</td>
        <td class="mono">${i.peak_confidence !== null && i.peak_confidence !== undefined ? fmtPct(i.peak_confidence) : "—"}</td>
        <td title="${fmtTime(i.detection_timestamp)}">${relTime(i.detection_timestamp)}</td>
        <td>${hasCoords ? html`<a class="small" href="#/map/${i.id}">show on map</a>` : ""}</td></tr>`)}</tbody></table>`
      : html`<div class="empty">No incidents from this camera yet.</div>`);
  }

  root.addEventListener("click", async (e) => {
    const v = e.target.closest("[data-view]");
    if (v) { if (!v.disabled) { view = v.dataset.view; load().catch(errorToast); } return; }
    const b = e.target.closest("[data-start],[data-stop],[data-test]");
    if (!b) return;
    b.disabled = true;
    try {
      if (b.dataset.start) toast(`Monitoring started (job ${(await api.startDetection(id)).id})`, "success");
      else if (b.hasAttribute("data-test")) { const r = await api.testCamera(id); toast(`${r.ok ? "Connected" : "Not connected"}: ${r.message}`, r.ok ? "success" : "error", 6000); }
      else { await api.stopDetection(b.dataset.stop); toast("Stop requested", "info"); }
      await load();
      refreshSummary();
    } catch (err) { errorToast(err); } finally { b.disabled = false; }
  });

  lm = new LiveMap($("#cmap", root), {});
  await lm.init();
  try {
    await load();
  } catch (err) {
    if (err.status !== 404) throw err;
    lm.destroy();
    mount(root, html`<div class="card"><div class="empty">Camera ${id} does not exist (it may have been removed).
      <a href="#/cameras">Back to the camera network</a></div></div>`);
    return null;
  }
  const reload = () => load().catch(() => {});
  const off = onEvents(["camera.", "detection", "incident.", "alert."], reload, 500);
  const t = setInterval(() => { if (!document.hidden) reload(); }, 2500);
  return () => { off(); clearInterval(t); lm.destroy(); if (feedMode === "hls") stopHls(); if (snap) URL.revokeObjectURL(snap.url); };
}
