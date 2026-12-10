// CCTV Vision: the computer-vision monitoring console. The video is the real analysed stream (MJPEG of annotated frames
// produced by the YOLO + ByteTrack engine); track ids, counts and fps come from the engine, incidents from the database.
// Nothing on this page is simulated. Webcam / uploaded video / RTSP / recorded sample footage are labelled as such.
import { api, session } from "../js/api.js";
import { $, errorToast, escapeHtml, fmtPct, html, incId, label, modalForm, mount, relTime, severityBadge, toast, camCode } from "../js/dashboard.js";
import { onEvents } from "../js/realtime.js";
import { loadLeaflet, addBaseLayers, SEV_HEX, PUNE } from "../js/mapkit.js";

const LIVE = (j) => j && (j.status === "RUNNING" || j.status === "QUEUED");

function sourceBadge(job, cam) {
  if (!job) return "";
  if (job.is_demo) return html`<span class="badge warn" title="heuristic demo detector">DEMO heuristic</span>`;
  if (job.source_type === "WEBCAM") return html`<span class="badge ok">Real webcam</span>`;
  if (job.source_type === "RTSP") return html`<span class="badge ok">Real RTSP stream</span>`;
  if (job.kind === "upload") return html`<span class="badge ok">Real uploaded video</span>`;
  return html`<span class="badge outline" title="A recorded clip played through the real detector; not a live feed">Recorded sample footage</span>`;
}

const locationFields = (locs) => html`
  <div class="field"><label>Location</label><select name="location_id"><option value="">— new location (fill the fields below) —</option>
    ${locs.map((l) => html`<option value="${l.id}">${l.name}${l.latitude !== null && l.latitude !== undefined ? "" : " (no coordinates)"}</option>`)}</select></div>
  <div class="field"><label>New location name</label><input name="loc_name" maxlength="120" placeholder="e.g. Shivajinagar junction"></div>
  <div class="grid cols-2"><div class="field"><label>Latitude</label><input name="lat" type="number" step="any" min="-90" max="90"></div>
  <div class="field"><label>Longitude</label><input name="lon" type="number" step="any" min="-180" max="180"></div></div>
  <p class="muted small">Incidents inherit the camera's location. Coordinates are what you enter here; they are never guessed.</p>`;

async function resolveLocation(data) {
  if (data.location_id) return { location_id: Number(data.location_id) };
  if (data.lat !== "" && data.lon !== "" && data.lat !== undefined) {
    if (!data.loc_name) throw new Error("Name the new location.");
    const loc = await api.createLocation({ name: data.loc_name, latitude: Number(data.lat), longitude: Number(data.lon) });
    return { location_id: loc.id };
  }
  return {};
}

export async function render(root, { refreshSummary }) {
  const canOperate = session.hasRole("OPERATOR"), isAdmin = session.hasRole("ADMIN");
  const st = { cams: [], jobs: [], job: null, camId: null, stats: null, vstatus: null, tracks: [], counts: null, fps: null,
    render: { show_trails: true, show_confidence: true }, details: false, highlight: null, map: null, L: null, layer: null, busy: false };

  mount(root, html`<div id="vx-banner"></div>
    <div class="vx-head"><span class="pill idle" id="vx-sys">System: checking…</span><span class="pill idle" id="vx-mon">Monitoring: idle</span>
      <div class="spacer" style="flex:1"></div><span class="muted small">AI observations only — every detection needs human verification. Nothing is sent to emergency services.</span></div>
    <section class="vx-cards" id="vx-cards"></section>
    <div class="vx-main">
      <section class="card"><div class="vx-bar" id="vx-bar"></div>
        <div class="vx-screen" id="vx-screen"><div class="vx-idle">Choose a camera and press <b>Start detection</b>, or connect a webcam / upload a video.</div></div>
        <div class="vx-details" id="vx-details" hidden></div></section>
      <aside class="grid" style="gap:14px">
        <section class="card"><div class="card-head"><h2>Tracked objects</h2><div class="spacer"></div><span class="muted small" id="vx-trk-n"></span></div>
          <div class="card-body flush vx-tracks table-wrap"><table><thead><tr><th>ID</th><th>Class</th><th>Position</th><th>Direction</th><th>Time</th><th>Status</th></tr></thead><tbody id="vx-tracks"></tbody></table></div>
          <div class="card-body muted small">Click a row to highlight that object in the video. Speed is image-space only (no calibration), so no km/h is shown.</div></section>
        <section class="card"><div class="card-head"><h2>Recent incidents</h2><div class="spacer"></div><a href="#/incidents">All incidents →</a></div>
          <div class="card-body flush" id="vx-incidents"></div></section>
      </aside>
    </div>
    <section class="card" style="margin-top:14px"><div class="card-head"><h2>Incident map</h2><div class="spacer"></div>
      <span class="muted small"><span class="legend-dot" style="background:${SEV_HEX.CRITICAL}"></span>critical <span class="legend-dot" style="background:${SEV_HEX.HIGH}"></span>high <span class="legend-dot" style="background:${SEV_HEX.MEDIUM}"></span>medium <span class="legend-dot" style="background:${SEV_HEX.LOW}"></span>low · square = camera · click a marker to open the incident</span></div>
      <div id="vx-map"></div></section>`);

  // ------------------------------------------------------------ rendering
  const cardData = () => {
    const s = st.stats || {};
    return [["Total cameras", s.total_cameras], ["Active cameras", s.active_cameras], ["Vehicles tracked", s.vehicles_tracked],
      ["Active accidents", s.active_accidents, s.active_accidents > 0], ["Fire detections", s.fire_detections, s.fire_detections > 0],
      ["Smoke detections", s.smoke_detections, s.smoke_detections > 0], ["Critical incidents", s.critical_incidents, s.critical_incidents > 0]];
  };
  function renderCards() {
    $("#vx-cards", root).innerHTML = String(html`${cardData().map(([n, v, alert]) => html`<div class="vx-card ${alert ? "alert" : ""}"><b>${v ?? "—"}</b><span>${n}</span></div>`)}`);
  }
  function renderBanner() {
    const m = st.vstatus && st.vstatus.model;
    let msg = "";
    if (!m) msg = "";
    else if (m.model_status !== "READY" || m.mode !== "vision") msg = m.mode !== "vision"
      ? html`<strong>Vision engine is off.</strong> The server runs DETECTOR_MODE=${m.mode}. Set <span class="mono">DETECTOR_MODE=vision</span> in .env and restart to enable YOLO vehicle tracking and fire/smoke models.`
      : html`<strong>Vision models unavailable.</strong> ${m.message}`;
    $("#vx-banner", root).innerHTML = msg ? String(html`<div class="banner warn"><div>${msg}</div></div>`) : "";
    const sys = st.vstatus && st.vstatus.system;
    const pill = $("#vx-sys", root);
    pill.className = "pill " + (m && m.model_status === "READY" && m.mode === "vision" ? "ok" : "idle");
    pill.textContent = m && m.mode === "vision" && m.model_status === "READY"
      ? `System ready · ${sys && sys.cuda_available ? "GPU " + sys.gpu : "CPU"}` : "System: vision engine not ready";
  }
  function renderBar() {
    const job = st.job, running = LIVE(job);
    $("#vx-bar", root).innerHTML = String(html`
      <select id="vx-cam" aria-label="Camera"><option value="">Select camera…</option>${st.cams.map((c) => html`<option value="${c.id}" ${String(c.id) === String(st.camId) ? "selected" : ""}>${camCode(c.id)} · ${c.name} (${c.source_type.toLowerCase()})</option>`)}</select>
      ${canOperate ? html`<button class="btn primary" id="vx-start" ${running || !st.camId || st.busy ? "disabled" : ""}>Start detection</button>
        <button class="btn danger" id="vx-stop" ${running ? "" : "disabled"}>Stop detection</button>` : ""}
      <span class="sep"></span>
      ${isAdmin ? html`<button class="btn" id="vx-webcam">Connect webcam</button>` : ""}
      ${canOperate ? html`<button class="btn" id="vx-upload">Upload video</button>` : ""}
      ${isAdmin ? html`<button class="btn" id="vx-rtsp">Add RTSP camera</button>` : ""}
      <span class="sep"></span>
      <button class="btn" id="vx-shot" ${job && job.has_snapshot ? "" : "disabled"}>Capture screenshot</button>
      <label class="check"><input type="checkbox" id="vx-trails" ${st.render.show_trails ? "checked" : ""}> Tracking trails</label>
      <label class="check"><input type="checkbox" id="vx-conf" ${st.render.show_confidence ? "checked" : ""}> Confidence</label>
      <label class="check"><input type="checkbox" id="vx-det" ${st.details ? "checked" : ""}> Detection details</label>`);
  }
  function renderScreen() {
    const job = st.job, box = $("#vx-screen", root);
    const cam = st.cams.find((c) => c.id === (job && job.camera_id));
    const want = job && job.has_snapshot ? job.id : null;
    let img = $("img", box);
    if (want && (!img || img.dataset.job !== want)) {
      box.innerHTML = "";
      img = document.createElement("img");
      img.dataset.job = want; img.alt = "Live annotated video";
      img.src = LIVE(job) ? api.visionStreamSrc(want) : "";
      if (!LIVE(job)) api.snapshotUrl(want).then((u) => { img.src = u; }).catch(() => {});
      box.append(img);
    } else if (!want && !img) {
      box.innerHTML = '<div class="vx-idle">Choose a camera and press <b>Start detection</b>, or connect a webcam / upload a video.</div>';
    } else if (want && img && !LIVE(job) && !img.dataset.final) {
      img.dataset.final = "1"; api.snapshotUrl(want).then((u) => { img.src = u; }).catch(() => {});
    }
    let ov = $(".vx-overlay", box);
    if (ov) ov.remove();
    if (job) {
      ov = document.createElement("div"); ov.className = "vx-overlay";
      ov.innerHTML = String(html`<span class="badge">${job.source}</span>${sourceBadge(job, cam)}
        <span class="badge ${job.status === "RUNNING" ? "ok" : "outline"}">${job.reconnecting ? "RECONNECTING" : job.status}</span>
        ${job.is_vision ? html`<span class="badge outline">${st.fps ? st.fps.toFixed(1) : "—"} analysis fps</span>` : html`<span class="badge warn">not the vision engine</span>`}
        ${job.progress !== null && job.kind === "upload" ? html`<span class="badge outline">${Math.round(job.progress * 100)}%</span>` : ""}`);
      box.append(ov);
    }
    const mon = $("#vx-mon", root);
    const active = st.jobs.filter(LIVE).length;
    mon.className = "pill " + (active ? "ok" : "idle");
    mon.textContent = active ? `Monitoring: ${active} stream${active === 1 ? "" : "s"} active` : "Monitoring: idle";
  }
  function renderDetails() {
    const d = $("#vx-details", root);
    d.hidden = !st.details;
    if (!st.details) return;
    const job = st.job;
    d.innerHTML = String(html`${job ? html`<div class="btn-row">
      <span>Job <span class="mono">${job.id}</span></span><span>frames read ${job.frames_read}</span><span>analysed ${job.frames_processed}</span>
      <span>vehicles in view ${st.counts ? st.counts.vehicles_in_view : "—"}</span><span>vehicles tracked ${st.counts ? st.counts.vehicles_tracked_total : "—"}</span>
      <span>fire regions ${st.counts ? st.counts.fire : "—"}</span><span>smoke regions ${st.counts ? st.counts.smoke : "—"}</span>
      <span>accident candidates ${st.counts ? st.counts.accident_candidates : "—"}</span></div>
      <div class="muted small" style="margin-top:6px">Recent detections: ${job.recent_detections.slice(-5).reverse().map((x) => `${label(x.hazard_type)} ${x.confidence}`).join(" · ") || "none"}</div>
      ${job.error_message ? html`<div class="banner danger"><div>${job.error_message}</div></div>` : ""}` : "No stream selected."}
      <div class="muted small" style="margin-top:6px">Colours: <span class="legend-dot" style="background:#3cc83c"></span>vehicle <span class="legend-dot" style="background:#eb2828"></span>possible accident <span class="legend-dot" style="background:#ff8c00"></span>fire <span class="legend-dot" style="background:#ffe100"></span>smoke</div>`);
  }
  function renderTracks() {
    const rows = [...st.tracks].sort((a, b) => a.track_id - b.track_id);
    $("#vx-trk-n", root).textContent = rows.length ? `${rows.length} in view` : "";
    $("#vx-tracks", root).innerHTML = String(rows.length ? html`${rows.map((t) => html`<tr data-track="${t.track_id}" class="${t.track_id === st.highlight ? "sel" : ""} ${t.in_accident_candidate ? "acc" : ""}">
      <td class="mono">#${String(t.track_id).padStart(3, "0")}</td><td>${t.class}${t.confidence ? html` <span class="muted">${t.confidence.toFixed(2)}</span>` : ""}</td>
      <td class="mono">${t.position.map(Math.round).join(", ")}</td><td>${t.direction || (t.trend ? t.trend : "—")}</td>
      <td class="mono">${t.duration_s}s</td><td>${t.in_accident_candidate ? "possible accident" : (t.flags && t.flags.length ? t.flags.join(", ").replace(/_/g, " ") : t.status)}</td></tr>`)}`
      : html`<tr><td colspan="6" class="empty">${LIVE(st.job) ? "No objects in view." : "Start detection to see tracked objects."}</td></tr>`);
  }
  async function renderIncidents() {
    const page = await api.incidents({ page_size: 6 }).catch(() => ({ items: [] }));
    const box = $("#vx-incidents", root);
    box.innerHTML = String(page.items.length ? html`${page.items.map((i) => html`<a class="vx-inc" href="#/incident/${i.id}">
      ${i.has_evidence ? html`<img alt="" loading="lazy" src="${api.evidenceFileSrc(i.id, "annotated")}">` : html`<div class="noimg">no image</div>`}
      <div><div><b class="mono">${incId(i.id)}</b> ${label(i.incident_type)} ${severityBadge(i.severity)}</div>
      <div class="muted small">${i.camera_name || i.source_label || "—"} · ${i.location_name || "no location"}</div>
      <div class="muted small">${relTime(i.detection_timestamp)} · confidence ${i.peak_confidence === null ? "—" : fmtPct(i.peak_confidence)} · ${i.verification_status.toLowerCase().replace("_", " ")}</div></div></a>`)}`
      : html`<div class="empty">No incidents yet.</div>`);
  }
  async function renderMap() {
    try {
      st.L = st.L || await loadLeaflet();
      const L = st.L;
      if (!st.map) {
        st.map = L.map("vx-map", { zoomControl: true }).setView(PUNE.center, PUNE.zoom);
        addBaseLayers(L, st.map);
        st.layer = L.layerGroup().addTo(st.map);
      }
      const data = await api.mapIncidents(false);
      st.layer.clearLayers();
      const pts = [];
      for (const c of data.cameras) {
        L.marker([c.latitude, c.longitude], { icon: L.divIcon({ className: "", html: `<div style="width:14px;height:14px;background:#22c3e6;border:2px solid #fff;border-radius:3px"></div>`, iconSize: [14, 14] }) })
          .bindTooltip(`${escapeHtml(c.name)} · ${c.status}`).addTo(st.layer);
        pts.push([c.latitude, c.longitude]);
      }
      for (const i of data.incidents) {
        const ring = i.hazard_type === "FIRE" ? "#ff8c00" : i.hazard_type === "SMOKE" ? "#ffe100" : "#fff";
        L.marker([i.latitude, i.longitude], { icon: L.divIcon({ className: "", html: `<div style="width:20px;height:20px;border-radius:50%;background:${SEV_HEX[i.severity]};border:3px solid ${ring};box-shadow:0 0 6px #000"></div>`, iconSize: [20, 20] }) })
          .bindTooltip(`${incId(i.id)} · ${label(i.hazard_type)} · ${i.severity}`).on("click", () => { location.hash = `#/incident/${i.id}`; }).addTo(st.layer);
        pts.push([i.latitude, i.longitude]);
      }
      if (pts.length && !st.fitted) { st.map.fitBounds(pts, { padding: [30, 30], maxZoom: 15 }); st.fitted = true; }
      setTimeout(() => st.map.invalidateSize(), 50);
    } catch (e) { $("#vx-map", root).innerHTML = `<div class="empty">Map unavailable: ${escapeHtml(e.message)}</div>`; }
  }

  // ------------------------------------------------------------ data
  async function refreshJobs() {
    const [cams, det] = await Promise.all([api.cameras().catch(() => st.cams), api.detectionStatus().catch(() => null)]);
    st.cams = cams;
    if (det) st.jobs = det.jobs;
    if (st.camId) {
      const cam = cams.find((c) => String(c.id) === String(st.camId));
      const jid = cam && cam.monitoring_job_id;
      const j = st.jobs.find((x) => x.id === jid) || st.jobs.filter((x) => String(x.camera_id) === String(st.camId))[0];
      if (j) st.job = j;
    } else if (st.job) {
      st.job = st.jobs.find((x) => x.id === st.job.id) || st.job;
    }
    if (st.job) { st.fps = st.job.fps; st.counts = st.job.counts; }
    renderBar(); renderScreen(); renderDetails();
  }
  async function refreshStats() { st.stats = await api.dashboardStats().catch(() => st.stats); renderCards(); }
  async function pollState() {
    if (!st.job || !LIVE(st.job)) return;
    const s = await api.visionState(st.job.id).catch(() => null);
    if (s) { st.tracks = s.tracks; st.counts = s.counts; st.fps = s.fps; renderTracks(); renderScreen(); renderDetails(); }
  }

  // ------------------------------------------------------------ actions
  async function selectJob(job) { st.job = job; st.camId = job.camera_id || null; st.tracks = []; await refreshJobs(); }
  async function start() {
    st.busy = true; renderBar();
    try {
      const job = await api.startDetection(Number(st.camId));
      toast("Detection started", "success");
      st.job = job; await refreshJobs();
    } catch (e) { errorToast(e); } finally { st.busy = false; renderBar(); }
  }
  async function stop() {
    try { await api.stopDetection(st.job.id); toast("Stopping detection…", "info"); setTimeout(refreshJobs, 800); } catch (e) { errorToast(e); }
  }
  async function connectWebcam() {
    let cams;
    try { cams = (await api.visionWebcams()).webcams; } catch (e) { return errorToast(e); }
    if (!cams.length) return toast("No local webcam could be opened by the server. Check that a camera is connected and not in use, and that the server user may access /dev/video*.", "error");
    const locs = await api.locations().catch(() => []);
    const d = await modalForm("Connect webcam", html`<div class="banner info"><div>The server opens the camera with OpenCV; the video you see is the annotated, analysed stream. The camera is released when detection stops.</div></div>
      <div class="field"><label>Camera device</label><select name="index">${cams.map((c) => html`<option value="${c.index}">/dev/video${c.index} · ${c.width}x${c.height}</option>`)}</select></div>
      <div class="field"><label>Camera name</label><input name="name" required maxlength="100" value="Webcam ${cams[0].index}"></div>${locationFields(locs)}`, "Connect & start");
    if (!d) return;
    try {
      const loc = await resolveLocation(d);
      const cam = await api.createCamera({ name: d.name, source_type: "WEBCAM", source_uri: String(d.index), ...loc });
      st.camId = cam.id; await refreshJobs();
      const job = await api.startDetection(cam.id);
      st.job = job; toast("Webcam monitoring started", "success"); await refreshJobs();
    } catch (e) { errorToast(e); }
  }
  async function uploadVideo() {
    const locs = await api.locations().catch(() => []);
    const d = await modalForm("Upload video for analysis", html`<div class="field"><label>Video (mp4, avi, mov, mkv, webm)</label><input type="file" name="file" accept="video/*,.mp4,.avi,.mov,.mkv,.webm" required></div>${locationFields(locs)}
      <p class="muted small">Analysed locally by the real pipeline; the file is deleted afterwards unless KEEP_UPLOADED_VIDEOS is set.</p>`, "Upload & analyse");
    if (!d || !d.file || !d.file.name) return;
    try {
      const loc = await resolveLocation(d);
      const job = await api.analyze(d.file, { locationId: loc.location_id });
      toast("Analysis started", "success"); st.camId = null; st.tracks = []; st.job = job; await refreshJobs();
    } catch (e) { errorToast(e); }
  }
  async function addRtsp() {
    const locs = await api.locations().catch(() => []);
    const d = await modalForm("Add RTSP camera", html`<div class="field"><label>Camera name</label><input name="name" required maxlength="100"></div>
      <div class="field"><label>RTSP URL</label><input name="uri" required maxlength="500" placeholder="rtsp://user:password@host:554/stream or env:CAMERA_URL_1"></div>
      <p class="muted small">Credentials in the URL are masked everywhere in the API. To keep them out of the database entirely, set an environment variable on the server and enter <span class="mono">env:NAME</span> here.</p>${locationFields(locs)}`, "Save camera");
    if (!d) return;
    try {
      const loc = await resolveLocation(d);
      const cam = await api.createCamera({ name: d.name, source_type: "RTSP", source_uri: d.uri, ...loc });
      toast(`Camera ${cam.name} saved`, "success"); st.camId = cam.id; st.job = null; await refreshJobs();
    } catch (e) { errorToast(e); }
  }
  async function screenshot() {
    if (!st.job) return;
    try {
      const res = await fetch(await api.snapshotUrl(st.job.id));
      const blob = await res.blob();
      const a = document.createElement("a"); a.href = URL.createObjectURL(blob);
      a.download = `sentinel-${st.job.id}-${new Date().toISOString().replace(/[:.]/g, "-")}.jpg`; a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    } catch (e) { errorToast(e); }
  }
  async function setRender(patch) {
    Object.assign(st.render, patch);
    if (st.job && LIVE(st.job)) await api.visionRender(st.job.id, patch).catch(errorToast);
  }

  // ------------------------------------------------------------ events
  root.addEventListener("change", (e) => {
    if (e.target.id === "vx-cam") { st.camId = e.target.value || null; st.job = null; st.tracks = []; refreshJobs().catch(errorToast); }
    if (e.target.id === "vx-trails") setRender({ show_trails: e.target.checked });
    if (e.target.id === "vx-conf") setRender({ show_confidence: e.target.checked });
    if (e.target.id === "vx-det") { st.details = e.target.checked; renderDetails(); }
  });
  root.addEventListener("click", async (e) => {
    const b = e.target.closest("button");
    if (b) {
      if (b.id === "vx-start") start(); else if (b.id === "vx-stop") stop(); else if (b.id === "vx-webcam") connectWebcam();
      else if (b.id === "vx-upload") uploadVideo(); else if (b.id === "vx-rtsp") addRtsp(); else if (b.id === "vx-shot") screenshot();
    }
    const tr = e.target.closest("tr[data-track]");
    if (tr) {
      const id = Number(tr.dataset.track);
      st.highlight = st.highlight === id ? null : id;
      renderTracks();
      if (st.job && LIVE(st.job)) api.visionRender(st.job.id, { highlight_id: st.highlight === null ? -1 : st.highlight }).catch(() => {});
    }
  });
  const offTracks = onEvents(["vision.tracks"], (m) => {
    if (!st.job || m.job_id !== st.job.id) return;
    st.tracks = m.tracks; st.counts = m.counts; st.fps = m.fps; renderTracks(); renderScreen();
    if (st.details) renderDetails();
  }, 150);
  const offInc = onEvents(["incident.", "camera."], () => { refreshStats(); renderIncidents(); renderMap(); refreshJobs().catch(() => {}); }, 800);

  // ------------------------------------------------------------ boot
  st.vstatus = await api.visionStatus().catch(() => null);
  renderBanner(); renderCards(); renderBar(); renderTracks();
  await Promise.all([refreshJobs(), refreshStats(), renderIncidents()]);
  const running = st.jobs.find((j) => LIVE(j) && j.is_vision);
  if (running && !st.job) await selectJob(running);
  renderMap();
  const t1 = setInterval(() => { refreshJobs().catch(() => {}); pollState(); }, 2500);
  const t2 = setInterval(refreshStats, 5000);
  return () => { clearInterval(t1); clearInterval(t2); offTracks(); offInc(); if (st.map) st.map.remove(); };
}
