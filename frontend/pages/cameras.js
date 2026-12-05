// Camera network (design review slide 16): one card per configured camera with its state as text,
// last heartbeat, monitoring job figures and the latest analysed frame. Figures come from the API;
// nothing is estimated (no "node health" score exists, so none is shown).
import { api, session } from "../js/api.js";
import {
  $, bySeverityThenTime, camCode, confirmDialog, errorToast, fmtTime, html, label, modalForm, mount, relTime,
  severityBadge, statusBadge, toast,
} from "../js/dashboard.js";

function cameraForm(locations, cam = {}) {
  return html`<div class="field"><label>Name</label><input name="name" required maxlength="100" value="${cam.name || ""}"></div>
    <div class="field"><label>Source type</label><select name="source_type">
      ${["FILE", "WEBCAM", "RTSP"].map((t) => html`<option value="${t}" ${cam.source_type === t ? "selected" : ""}>${t}</option>`)}</select></div>
    <div class="field"><label>Source</label><input name="source_uri" ${cam.id ? "" : "required"} maxlength="500"
      placeholder="${cam.id ? "leave empty to keep current source" : "synthetic_fire_demo.mp4 · 0 · rtsp://host/stream"}"></div>
    <p class="muted small" style="margin:0">FILE: a file name inside <span class="mono">data/sample_videos</span>. WEBCAM: device index (0, 1…).
      RTSP: full stream URL — credentials are stored server-side and never shown again.</p>
    <div class="field"><label>Location</label><select name="location_id"><option value="">— none —</option>
      ${locations.map((l) => html`<option value="${l.id}" ${cam.location_id === l.id ? "selected" : ""}>${l.name}</option>`)}</select></div>`;
}

function rate(job) {
  if (!job || !job.started_at || !job.frames_processed) return "—";
  const end = job.finished_at ? new Date(job.finished_at) : new Date();
  const secs = Math.max(0.001, (end - new Date(job.started_at)) / 1000);
  return `${(job.frames_processed / secs).toFixed(1)} frames/s`;
}

export async function render(root) {
  const isAdmin = session.hasRole("ADMIN");
  const canOperate = session.hasRole("OPERATOR");
  const snaps = new Map();
  let cams = [];
  let locations = [];

  mount(root, html`<section class="card"><div class="card-head"><div><h2>Camera network</h2><div class="muted small" id="cam-sub">—</div></div>
      <div class="spacer"></div><span id="cam-health"></span>
      ${isAdmin ? html`<button class="btn primary" id="add-cam">Add camera</button>` : html`<span class="muted small">Admin role required to add or edit cameras</span>`}</div></section>
    <div class="cam-grid" id="cam-grid"><div class="loading">Loading cameras…</div></div>`);

  async function snapshot(job) {
    if (!job || !job.has_snapshot) return null;
    const key = `${job.id}:${job.frames_processed}`;
    const c = snaps.get(job.camera_id);
    if (c && c.key === key) return c.url;
    try {
      const url = await api.snapshotUrl(job.id);
      if (c) URL.revokeObjectURL(c.url);
      snaps.set(job.camera_id, { key, url });
      return url;
    } catch { return c ? c.url : null; }
  }

  async function load() {
    const [cameras, locs, status, active] = await Promise.all([
      api.cameras(), api.locations(), api.detectionStatus(), api.incidents({ active_only: true, page_size: 100 })]);
    cams = cameras;
    locations = locs;
    const online = cams.filter((c) => c.status === "ONLINE").length;
    $("#cam-sub", root).textContent = `${online} of ${cams.length} cameras online · status is set when a source is opened or fails`;
    $("#cam-health", root).innerHTML = String(html`<span class="pill ${online ? "ok" : "idle"}">${online} / ${cams.length} online</span>`);
    const enabled = status.model.detection_enabled;
    const cards = await Promise.all(cams.map(async (c) => {
      const job = status.jobs.find((j) => j.camera_id === c.id);
      const top = active.items.filter((i) => i.camera_id === c.id).sort(bySeverityThenTime)[0];
      return { c, job, top, url: await snapshot(job) };
    }));
    $("#cam-grid", root).innerHTML = String(cams.length ? html`${cards.map(({ c, job, top, url }) => {
      const offline = c.status === "OFFLINE" || c.status === "ERROR";
      const live = job && (job.status === "RUNNING" || job.status === "QUEUED");
      return html`<article class="cam-card">
        <div class="feed-box ${top ? `sev-${top.severity}` : "clear"}">
          <div class="feed-head"><span>${camCode(c.id)} · ${c.location_name || "no location"}</span><span class="tag ${c.status === "ONLINE" ? "live" : ""}">${c.status}</span></div>
          <div class="feed-frame">${url ? html`<img alt="Latest frame analysed for ${c.name}" src="${url}">`
            : html`<div class="no-signal">${offline ? "NO SIGNAL" : "NO FRAME YET"}</div>`}
            <span class="ov bl">${offline ? "no signal" : live ? "signal nominal" : "idle"}</span>
            <span class="ov br">${c.source_type === "FILE" ? "Demo clip" : c.source_type === "WEBCAM" ? "Webcam" : "RTSP stream"}</span></div>
        </div>
        <div class="body">
          <div class="btn-row" style="justify-content:space-between"><div><a href="#/camera/${c.id}"><b>${camCode(c.id)}</b> <span class="dim">${c.name}</span></a></div>${statusBadge(c.status)}</div>
          <dl class="rows">
            <dt>Source</dt><dd title="${c.source_display}">${c.source_type === "FILE" ? "Demo clip" : c.source_type === "WEBCAM" ? "Webcam" : "RTSP stream"}<div class="mono small muted">${c.source_display.length > 30 ? c.source_display.slice(0, 29) + "…" : c.source_display}</div></dd>
            <dt>Last heartbeat</dt><dd title="${fmtTime(c.last_seen_at)}">${c.last_seen_at ? relTime(c.last_seen_at) : "never"}</dd>
            <dt>Monitoring</dt><dd>${live ? html`<span class="mono">job ${job.id}</span>` : job ? `last job ${job.status.toLowerCase()}` : "idle"}</dd>
            <dt>Frames analysed</dt><dd class="mono">${job ? job.frames_processed : "—"}</dd>
            <dt>Analysis rate</dt><dd class="mono">${rate(job)}</dd>
            <dt>Detection state</dt><dd>${top ? html`${label(top.incident_type)} ${severityBadge(top.severity)}` : html`<span class="badge clear">Clear</span>`}</dd>
          </dl>
          ${c.last_error ? html`<div class="banner danger small"><div>${c.last_error}</div></div>` : ""}
          <div class="acts">
            <a class="btn sm" href="#/camera/${c.id}">Details</a>
            <a class="btn sm" href="#/monitoring">View in monitoring</a>
            ${canOperate ? (c.monitoring_job_id ? html`<button class="btn sm danger" data-stop="${c.monitoring_job_id}">Stop</button>`
              : html`<button class="btn sm" data-start="${c.id}" ${enabled ? "" : "disabled"}>Start monitoring</button>`) : ""}
            ${isAdmin ? html`<button class="btn sm" data-edit="${c.id}">Edit</button><button class="btn sm danger" data-del="${c.id}">Delete</button>` : ""}
          </div>
        </div></article>`;
    })}` : html`<div class="card"><div class="empty">No cameras yet. Run <span class="mono">python scripts/setup/seed_demo.py</span> or add one.</div></div>`);
  }

  root.addEventListener("click", async (e) => {
    const b = e.target.closest("[data-start],[data-stop],[data-edit],[data-del],#add-cam");
    if (!b) return;
    try {
      if (b.id === "add-cam") {
        const data = await modalForm("Add camera", cameraForm(locations), "Create");
        if (!data) return;
        await api.createCamera({ ...data, location_id: data.location_id ? Number(data.location_id) : null });
        toast("Camera created", "success");
      } else if (b.dataset.start) {
        b.disabled = true;
        const job = await api.startDetection(Number(b.dataset.start));
        toast(`Monitoring started (job ${job.id})`, "success");
      } else if (b.dataset.stop) {
        b.disabled = true;
        await api.stopDetection(b.dataset.stop);
        toast("Stop requested", "info");
      } else if (b.dataset.edit) {
        const cam = cams.find((c) => c.id === Number(b.dataset.edit));
        const data = await modalForm(`Edit ${cam.name}`, cameraForm(locations, cam), "Save");
        if (!data) return;
        const body = { name: data.name, location_id: data.location_id ? Number(data.location_id) : null };
        if (data.source_uri) { body.source_type = data.source_type; body.source_uri = data.source_uri; }
        await api.updateCamera(cam.id, body);
        toast("Camera updated", "success");
      } else if (b.dataset.del) {
        const cam = cams.find((c) => c.id === Number(b.dataset.del));
        if (!(await confirmDialog(`Delete camera "${cam.name}"? Incident history is kept.`))) return;
        await api.deleteCamera(cam.id);
        toast("Camera deleted", "success");
      }
      await load();
    } catch (err) { errorToast(err); await load().catch(() => {}); }
  });

  await load();
  const t = setInterval(() => load().catch(() => {}), 4000);
  return () => { clearInterval(t); snaps.forEach((s) => URL.revokeObjectURL(s.url)); };
}

