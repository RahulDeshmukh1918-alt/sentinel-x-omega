// Camera network: one card per camera with its truthful stream status (LIVE / DEMO / PROCESSING / OFFLINE / ERROR),
// detection status, last analysed frame, current hazard and alert count, plus camera management (admin): add, edit,
// stream source, coordinates, detection on/off, hazard types, connection test and removal. Everything comes from the API.
// RTSP credentials are never returned by the API: use env:NAME to keep a stream URL out of the database entirely.
import { api, session } from "../js/api.js";
import { onEvents } from "../js/realtime.js";
import {
  $, bySeverityThenTime, camCode, confirmDialog, errorToast, escapeHtml, fmtTime, HAZARDS, html, label, modalForm, mount, raw,
  relTime, severityBadge, streamBadge, toast,
} from "../js/dashboard.js";

const KIND = { FILE: "Demo clip (prerecorded)", WEBCAM: "USB / local webcam", RTSP: "IP camera (RTSP / HTTP stream)" };
const DET = { ANALYSING: "Analysing", COMPLETED: "Analysis complete", STOPPED: "Stopped", FAILED: "Failed", IDLE: "Not started" };

function cameraForm(cam = {}, supported = HAZARDS) {
  const chosen = new Set(cam.hazard_types || []);
  const all = !cam.hazard_types;
  return html`<div class="field"><label>Name</label><input name="name" required maxlength="100" value="${cam.name || ""}"></div>
    <div class="field"><label>Stream source</label><select name="source_type">
      ${Object.entries(KIND).map(([t, n]) => html`<option value="${t}" ${cam.source_type === t ? "selected" : ""}>${n}</option>`)}</select></div>
    <div class="field"><label>Source</label><input name="source_uri" ${cam.id ? "" : "required"} maxlength="500" autocomplete="off"
      placeholder="${cam.id ? "leave empty to keep the current source" : "clip.mp4 · 0 · rtsp://host/stream · env:CAM1_URL"}"></div>
    <p class="muted small" style="margin:0">Demo clip: a file name in <span class="mono">data/sample_videos</span>. Webcam: device index (0, 1…).
      IP camera: a stream URL. To keep credentials out of the database, enter <span class="mono">env:CAM1_URL</span> and set that environment variable on the server.
      Credentials are never shown again.</p>
    <div class="field-row"><div class="field"><label>Latitude</label><input name="latitude" type="number" step="any" min="-90" max="90" value="${cam.latitude ?? ""}" placeholder="18.5204"></div>
      <div class="field"><label>Longitude</label><input name="longitude" type="number" step="any" min="-180" max="180" value="${cam.longitude ?? ""}" placeholder="73.8567"></div></div>
    <div class="field"><label>Address (optional)</label><input name="address" maxlength="255" value="${cam.address || ""}"></div>
    <label class="check"><input type="checkbox" name="detection_enabled" ${cam.detection_enabled === false ? "" : "checked"}> Hazard detection enabled</label>
    <fieldset class="hz-pick"><legend>Hazards to detect</legend>
      <label class="check"><input type="checkbox" name="hz_all" ${all ? "checked" : ""}> Everything the detector supports</label>
      ${HAZARDS.map((h) => html`<label class="check"><input type="checkbox" name="hz_${h}" ${chosen.has(h) ? "checked" : ""} ${supported.includes(h) ? "" : "disabled"}> ${label(h)}${supported.includes(h) ? "" : html` <span class="muted small">(not supported by the current detector)</span>`}</label>`)}</fieldset>
    <div class="btn-row"><button type="button" class="btn sm" data-testconn>Test connection</button><span class="small" id="test-result" role="status"></span></div>`;
}

/** Form values -> API body. A blank source keeps the saved one (edit). */
function formBody(data, cam) {
  const body = { name: data.name, detection_enabled: data.detection_enabled === "on" };
  const picked = HAZARDS.filter((h) => data[`hz_${h}`] === "on");
  body.hazard_types = data.hz_all === "on" || !picked.length ? null : picked;
  if (data.source_uri) { body.source_type = data.source_type; body.source_uri = data.source_uri.trim(); }
  const lat = data.latitude === "" ? null : Number(data.latitude), lon = data.longitude === "" ? null : Number(data.longitude);
  if (lat !== null && lon !== null) { body.latitude = lat; body.longitude = lon; if (data.address) body.address = data.address; }
  else if ((lat === null) !== (lon === null)) throw new Error("Enter both latitude and longitude, or neither.");
  else if (!cam && data.source_type !== "FILE") { /* no coordinates: the camera is listed but not placed on the map */ }
  if (!cam) { body.source_type = data.source_type; body.source_uri = data.source_uri.trim(); }
  return body;
}

export async function render(root) {
  const isAdmin = session.hasRole("ADMIN");
  const canOperate = session.hasRole("OPERATOR");
  const snaps = new Map();
  let cams = [], supported = HAZARDS, enabled = true, last = "";

  mount(root, html`<section class="card"><div class="card-head"><div><h2>Camera network</h2><div class="muted small" id="cam-sub">—</div></div>
      <div class="spacer"></div><span id="cam-health" class="btn-row"></span>
      ${isAdmin ? html`<button class="btn primary" id="add-cam">Add camera</button>` : html`<span class="muted small">Admin role required to add or edit cameras</span>`}</div></section>
    <div class="banner info"><div><strong>What the badges mean.</strong> <b>LIVE</b>: a real camera that is connected and delivering frames. <b>DEMO</b>: a prerecorded clip, never reported as live.
      <b>PROCESSING</b>: connecting, no frame yet. <b>OFFLINE</b>: connection unavailable or not monitored. <b>ERROR</b>: processing failed. Recommendation only. Nothing is sent to emergency services.</div></div>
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
    const [cameras, status, active] = await Promise.all([api.cameras(), api.detectionStatus(), api.incidents({ active_only: true, page_size: 100 })]);
    cams = cameras;
    supported = status.model.supported_hazards || HAZARDS;
    enabled = status.model.detection_enabled;
    const n = (s) => cams.filter((c) => c.stream_status === s).length;
    $("#cam-sub", root).textContent = `${cams.length} camera(s) · ${n("LIVE")} live · ${n("DEMO")} demo · ${n("OFFLINE")} offline · ${n("ERROR")} error`;
    $("#cam-health", root).innerHTML = String(html`<span class="pill ${n("LIVE") ? "ok" : "idle"}">${n("LIVE")} live</span><span class="pill demo">${n("DEMO")} demo</span>${n("OFFLINE") + n("ERROR") ? html`<span class="pill bad">${n("OFFLINE") + n("ERROR")} offline / error</span>` : ""}`);
    const cards = await Promise.all(cams.map(async (c) => {
      const job = status.jobs.find((j) => j.camera_id === c.id);
      return { c, job, top: active.items.filter((i) => i.camera_id === c.id).sort(bySeverityThenTime)[0], url: await snapshot(job) };
    }));
    const markup = String(cams.length ? html`${cards.map(({ c, job, top, url }) => {
      const analysing = c.detection_status === "ANALYSING";
      const hz = c.current_hazard;
      return html`<article class="cam-card cam-${c.stream_status}">
        <div class="feed-box ${top ? `sev-${top.severity}` : "clear"}">
          <div class="feed-head"><span>${camCode(c.id)} · ${c.location_name || "no location"}</span>${streamBadge(c)}</div>
          <div class="feed-frame">${url ? html`<img alt="Latest frame analysed for ${c.name}" src="${url}">`
            : c.video_url ? raw(`<video muted playsinline preload="metadata" src="${escapeHtml(api.cameraVideoSrc(c))}" aria-label="Preview of ${escapeHtml(c.name)}"></video>`)
              : html`<div class="no-signal">${c.stream_status === "OFFLINE" || c.stream_status === "ERROR" ? "NO SIGNAL" : "NO FRAME YET"}</div>`}
            ${c.stream_status === "DEMO" ? html`<span class="ov tl demo-ov">DEMO FOOTAGE · not live</span>` : ""}
            ${hz ? html`<span class="ov bl hazard-ov">${label(hz.hazard_type)} · ${Math.round(hz.confidence * 100)}%</span>` : ""}</div></div>
        <div class="body">
          <div class="btn-row" style="justify-content:space-between"><div><a href="#/camera/${c.id}"><b>${camCode(c.id)}</b> <span class="dim">${c.name}</span></a></div>${top ? severityBadge(top.severity) : html`<span class="badge clear">Clear</span>`}</div>
          <dl class="rows">
            <dt>Stream</dt><dd>${KIND[c.source_type]}<div class="small muted">${c.stream_label || ""}</div></dd>
            <dt>Detection</dt><dd>${c.detection_enabled ? DET[c.detection_status] || c.detection_status : html`<span class="badge outline">Disabled</span>`}${analysing && c.detector ? html`<div class="small muted">${c.detector}</div>` : ""}</dd>
            <dt>Hazard now</dt><dd>${hz ? html`<b>${label(hz.hazard_type)}</b> <span class="mono">${Math.round(hz.confidence * 100)}%</span> <span class="small muted">${relTime(hz.detected_at)}</span>` : html`<span class="muted">${analysing ? "none detected" : "—"}</span>`}</dd>
            <dt>Last frame</dt><dd title="${fmtTime(c.last_frame_at)}">${c.last_frame_at ? relTime(c.last_frame_at) : "never"}</dd>
            <dt>Alerts</dt><dd class="mono">${c.alerts_generated}${c.active_incidents ? html` <span class="badge bad">${c.active_incidents} active</span>` : ""}</dd>
            <dt>Position</dt><dd class="mono small">${c.latitude !== null && c.latitude !== undefined ? `${c.latitude.toFixed(4)}, ${c.longitude.toFixed(4)}` : html`<span class="noloc">Location unavailable</span>`}</dd>
          </dl>
          ${c.last_error && c.stream_status !== "DEMO" ? html`<div class="banner danger small"><div>${c.last_error}</div></div>` : ""}
          <div class="acts">
            <a class="btn sm primary" href="#/camera/${c.id}">View details</a>
            ${canOperate ? (c.monitoring_job_id ? html`<button class="btn sm danger" data-stop="${c.monitoring_job_id}">Stop</button>`
              : html`<button class="btn sm" data-start="${c.id}" ${enabled && c.detection_enabled ? "" : "disabled"} title="${c.detection_enabled ? "" : "Detection is disabled for this camera"}">Start monitoring</button>`) : ""}
            ${canOperate ? html`<button class="btn sm" data-test="${c.id}">Test</button>` : ""}
            ${isAdmin ? html`<button class="btn sm" data-edit="${c.id}">Edit</button><button class="btn sm danger" data-del="${c.id}">Remove</button>` : ""}
          </div></div></article>`;
    })}` : html`<div class="card"><div class="empty">No cameras yet. Press “Start Multi-Hazard Demo” on the Overview or add one.</div></div>`);
    if (markup !== last) { last = markup; $("#cam-grid", root).innerHTML = markup; }
  }

  // "Test connection" inside the (body-level) modal
  const onTestConn = async (e) => {
    const btn = e.target.closest("[data-testconn]");
    if (!btn) return;
    const form = btn.closest("form"), out = form.querySelector("#test-result"), d = Object.fromEntries(new FormData(form));
    out.textContent = "Testing…";
    btn.disabled = true;
    try {
      const editing = form.dataset.camera ? Number(form.dataset.camera) : null;
      const res = d.source_uri ? await api.testSource({ source_type: d.source_type, source_uri: d.source_uri.trim() })
        : editing ? await api.testCamera(editing) : null;
      if (!res) { out.textContent = "Enter a source first."; return; }
      out.className = `small ${res.ok ? "ok-text" : "bad-text"}`;
      out.textContent = `${res.ok ? "✓" : "✗"} ${res.status}: ${res.message}${res.width ? ` (${res.width}×${res.height})` : ""} · ${res.latency_ms} ms`;
    } catch (err) { out.className = "small bad-text"; out.textContent = err.message; } finally { btn.disabled = false; }
  };
  document.addEventListener("click", onTestConn);

  const openForm = async (title, cam, submit) => {
    const p = modalForm(title, cameraForm(cam, supported), submit);
    const f = document.querySelector(".modal-back form");
    if (f && cam && cam.id) f.dataset.camera = cam.id;
    return p;
  };

  root.addEventListener("click", async (e) => {
    const b = e.target.closest("[data-start],[data-stop],[data-edit],[data-del],[data-test],#add-cam");
    if (!b) return;
    try {
      if (b.id === "add-cam") {
        const data = await openForm("Add camera", {}, "Create");
        if (!data) return;
        await api.createCamera(formBody(data, null));
        toast("Camera created", "success");
      } else if (b.dataset.start) {
        b.disabled = true;
        toast(`Monitoring started (job ${(await api.startDetection(Number(b.dataset.start))).id})`, "success");
      } else if (b.dataset.stop) {
        b.disabled = true;
        await api.stopDetection(b.dataset.stop);
        toast("Stop requested", "info");
      } else if (b.dataset.test) {
        b.disabled = true;
        const r = await api.testCamera(Number(b.dataset.test));
        toast(`${r.ok ? "Connected" : "Not connected"}: ${r.message}`, r.ok ? "success" : "error", 6000);
        b.disabled = false;
        return;
      } else if (b.dataset.edit) {
        const cam = cams.find((c) => c.id === Number(b.dataset.edit));
        const data = await openForm(`Edit ${cam.name}`, cam, "Save");
        if (!data) return;
        await api.updateCamera(cam.id, formBody(data, cam));
        toast("Camera updated", "success");
      } else if (b.dataset.del) {
        const cam = cams.find((c) => c.id === Number(b.dataset.del));
        if (!(await confirmDialog(`Remove camera "${cam.name}"? Its incident history is kept.`))) return;
        await api.deleteCamera(cam.id);
        toast("Camera removed", "success");
      }
      await load();
    } catch (err) { errorToast(err); await load().catch(() => {}); }
  });

  await load();
  const reload = () => load().catch(() => {});
  const off = onEvents(["camera.", "detection", "incident."], reload, 700);
  const t = setInterval(() => { if (!document.hidden) reload(); }, 5000);
  return () => { off(); clearInterval(t); document.removeEventListener("click", onTestConn); snaps.forEach((s) => URL.revokeObjectURL(s.url)); };
}
