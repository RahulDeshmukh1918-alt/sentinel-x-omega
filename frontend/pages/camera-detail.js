// Camera detail (#/camera/<id>): source, location, monitoring state, latest analysed frame and the
// camera's incident history. Everything comes from the API (camera, locations, detection status,
// incidents filtered by camera_id); nothing is estimated.
import { api, session } from "../js/api.js";
import {
  $, ACTIVE, camCode, errorToast, fmtPct, fmtTime, hazardIcon, html, incId, label, mount, raw, relTime,
  severityBadge, statusBadge, toast,
} from "../js/dashboard.js";

const SOURCE_KIND = { FILE: "Demo clip (prerecorded)", WEBCAM: "Webcam", RTSP: "RTSP stream" };

function rate(job) {
  if (!job || !job.started_at || !job.frames_processed) return "—";
  const end = job.finished_at ? new Date(job.finished_at) : new Date();
  return `${(job.frames_processed / Math.max(0.001, (end - new Date(job.started_at)) / 1000)).toFixed(1)} frames/s`;
}

function detectorText(job, model) {
  if (!job) return "—";
  if (!job.is_demo) return model.model_name || "trained model";
  return job.accident_classifier_used
    ? "Demo detectors; collisions confirmed by the team accident classifier"
    : "Demo detectors (fire colour, collision motion), no classifier";
}

export async function render(root, { param }) {
  const id = Number(param);
  if (!Number.isInteger(id) || id <= 0) {
    mount(root, html`<div class="card"><div class="empty">Unknown camera. <a href="#/cameras">Back to cameras</a></div></div>`);
    return null;
  }
  const canOperate = session.hasRole("OPERATOR");
  let snap = null;

  mount(root, html`<div class="btn-row" style="margin-bottom:12px"><a class="btn sm" href="#/cameras">← Cameras</a>
      <a class="btn sm" href="#/monitoring">Live monitoring</a><div class="spacer"></div><span id="cam-actions"></span></div>
    <div class="grid split">
      <section class="card"><div class="card-head"><h2 id="cam-title">Camera</h2><div class="spacer"></div><span id="cam-status"></span></div>
        <div class="feed-box clear" id="cam-feed"><div class="feed-frame"><div class="no-signal">Loading…</div></div></div></section>
      <section class="card"><div class="card-head"><h2>Details</h2></div><dl class="kv" id="cam-kv"></dl></section>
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

  async function load() {
    const [cam, locations, status, incs] = await Promise.all([
      api.camera(id), api.locations(), api.detectionStatus(), api.incidents({ camera_id: id, page_size: 25 })]);
    const loc = locations.find((l) => l.id === cam.location_id);
    const job = status.jobs.find((j) => j.camera_id === id);  // newest first
    const live = job && (job.status === "RUNNING" || job.status === "QUEUED");
    const url = await snapshot(job);
    const active = incs.items.filter((i) => ACTIVE.includes(i.status));
    const top = active[0];

    $("#cam-title", root).textContent = `${camCode(cam.id)} · ${cam.name}`;
    $("#cam-status", root).innerHTML = String(statusBadge(cam.status));
    const feed = $("#cam-feed", root);
    feed.className = `feed-box ${top ? `sev-${top.severity}` : "clear"}`;
    feed.innerHTML = String(html`<div class="feed-head"><span>${loc ? loc.name : "no location"}</span>
        <span class="tag ${live && cam.source_type !== "FILE" ? "live" : ""}">${cam.source_type === "FILE" ? "Demo clip" : live ? "Live" : label(cam.status)}</span></div>
      <div class="feed-frame">${url ? html`<img alt="Latest frame analysed for ${cam.name}" src="${url}">`
        : html`<div class="no-signal">${live ? "WAITING FOR FIRST FRAME" : "NOT MONITORED"}<span class="muted small" style="letter-spacing:0">${cam.last_error || "Start monitoring to analyse this source"}</span></div>`}
        ${job ? html`<span class="ov bl">${live ? "analysing" : job.status.toLowerCase()} · frame ${job.frames_read}${job.total_frames ? ` / ${job.total_frames}` : ""}${job.current_clip && job.source_label !== job.current_clip ? ` · ${job.current_clip}` : ""}</span>` : ""}
        ${job && job.is_demo ? html`<span class="ov br">${job.accident_classifier_used ? "demo detector + classifier" : "demo detector"}</span>` : ""}</div>`);

    $("#cam-kv", root).innerHTML = String(html`
      <dt>Source</dt><dd>${cam.source_type === "FILE" && cam.source_display.toLowerCase().endsWith(".m3u") ? "Recorded clips, played in turn" : SOURCE_KIND[cam.source_type] || cam.source_type} <span class="mono small muted">${cam.source_display}</span></dd>
      <dt>Location</dt><dd>${loc ? html`${loc.name}${loc.address ? html`<div class="muted small">${loc.address}</div>` : ""}
          ${loc.latitude !== null ? html`<div class="mono small">${loc.latitude.toFixed(5)}, ${loc.longitude.toFixed(5)}</div>` : html`<div class="muted small">no coordinates</div>`}`
        : html`<span class="muted">not assigned</span>`}</dd>
      <dt>Last heartbeat</dt><dd title="${fmtTime(cam.last_seen_at)}">${cam.last_seen_at ? relTime(cam.last_seen_at) : "never"}</dd>
      <dt>Monitoring</dt><dd>${live ? html`<span class="mono">job ${job.id}</span> running` : job ? `last job ${job.status.toLowerCase()} ${relTime(job.finished_at || job.created_at)}` : "idle"}</dd>
      <dt>Hazards checked</dt><dd>${job ? (job.hazards ? job.hazards.map(label).join(", ") : "all the detector supports") : "—"}</dd>
      <dt>Detector</dt><dd class="small">${detectorText(job, status.model)}</dd>
      <dt>Frames analysed</dt><dd class="mono">${job ? `${job.frames_processed} (${rate(job)})` : "—"}</dd>
      <dt>Active incidents</dt><dd>${active.length ? html`<span class="badge bad">${active.length}</span>` : html`<span class="badge clear">Clear</span>`}</dd>
      ${cam.source_type === "FILE" ? html`<dt>Note</dt><dd class="muted small">Prerecorded clip played as a camera feed for the demonstration; not a deployed CCTV installation.</dd>` : ""}`);

    const enabled = status.model.detection_enabled;
    $("#cam-actions", root).innerHTML = String(canOperate ? (cam.monitoring_job_id
      ? html`<button class="btn sm danger" data-stop="${cam.monitoring_job_id}">Stop monitoring</button>`
      : html`<button class="btn sm primary" data-start="${cam.id}" ${enabled ? "" : "disabled"}>Start monitoring</button>`) : "");

    $("#hist-title", root).innerHTML = String(html`Incidents from this camera<span class="muted small" style="font-weight:400"> · ${incs.total} total, ${active.length} active</span>`);
    $("#cam-incidents", root).innerHTML = String(incs.items.length ? html`<table><thead><tr><th>Incident</th><th>Hazard</th><th>Severity</th><th>Status</th><th>Confidence</th><th>First detected</th><th></th></tr></thead><tbody>
      ${incs.items.map((i) => html`<tr><td><a href="#/incident/${i.id}">${incId(i.id)}</a></td>
        <td><span class="hz-inline">${raw(hazardIcon(i.incident_type, 14))}</span> ${label(i.incident_type)}</td>
        <td>${severityBadge(i.severity)}</td><td>${statusBadge(i.status)}</td>
        <td class="mono">${i.peak_confidence !== null && i.peak_confidence !== undefined ? fmtPct(i.peak_confidence) : "—"}</td>
        <td title="${fmtTime(i.detection_timestamp)}">${relTime(i.detection_timestamp)}</td>
        <td>${loc && loc.latitude !== null ? html`<a class="small" href="#/map/${i.id}">show on map</a>` : ""}</td></tr>`)}</tbody></table>`
      : html`<div class="empty">No incidents from this camera yet.</div>`);
  }

  root.addEventListener("click", async (e) => {
    const b = e.target.closest("[data-start],[data-stop]");
    if (!b) return;
    b.disabled = true;
    try {
      if (b.dataset.start) toast(`Monitoring started (job ${(await api.startDetection(id)).id})`, "success");
      else { await api.stopDetection(b.dataset.stop); toast("Stop requested", "info"); }
      await load();
    } catch (err) { errorToast(err); b.disabled = false; }
  });

  try {
    await load();
  } catch (err) {
    if (err.status !== 404) throw err;
    mount(root, html`<div class="card"><div class="empty">Camera ${id} does not exist (it may have been deleted).
      <a href="#/cameras">Back to cameras</a></div></div>`);
    return null;
  }
  const t = setInterval(() => load().catch(() => {}), 3000);
  return () => { clearInterval(t); if (snap) URL.revokeObjectURL(snap.url); };
}
