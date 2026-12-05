// Live monitoring (design review slide 15): camera tiles with the latest analysed frame, camera
// network, severity-ordered incident queue, selected-incident panel with operator actions and audit history.
// Everything is read from the API; tiles show real processed frames, not a simulated feed.
import { api, session } from "../js/api.js";
import { auditList, evidenceFor, handleLifecycleClick, lifecycleButtons } from "../js/actions.js";
import {
  $, FILTER_HAZARDS, bindHazardFilter, bySeverityThenTime, camCode, demoBadge, sourceName, errorToast, fmtPct, getHazardFilter,
  hazardFilterControl, html, incId, label, modelBanner, mount, place, relTime, severityBadge, statusBadge, toast,
} from "../js/dashboard.js";

const LIVE_JOB = (j) => j && (j.status === "RUNNING" || j.status === "QUEUED");

export async function render(root, { refreshSummary }) {
  const canOperate = session.hasRole("OPERATOR");
  const st = { selected: null, selectedJob: null, sig: {}, snaps: new Map(), detail: null, data: null, busy: false,
    uploadJob: null, upIncidents: new Map() };

  mount(root, html`<div id="mon-banner"></div>
    <div class="mon">
      <div class="grid" style="gap:16px">
        <div class="feeds" id="feeds"><div class="loading">Loading camera feeds…</div></div>
        <section><div class="section-title"><h3 id="net-title">Camera network</h3></div><div class="netstrip" id="net"></div></section>
      </div>
      <aside class="grid" style="gap:14px">
        <section><div class="section-title"><h3 id="queue-title">Incident queue</h3></div>
          <div class="queue-filter">${hazardFilterControl()}</div><div class="queue" id="queue"></div></section>
        <section id="sel"></section>
        <section><div class="section-title"><h3>Audit history</h3></div><div id="audit" class="muted small">Select an incident.</div></section>
      </aside>
    </div>
    <div class="grid cols-2">
      <section class="card"><div class="card-head"><h2>Analyse a video file</h2></div>
        <div class="card-body">${canOperate ? html`<form id="upload-form" class="upload-form">
          <div class="field" style="grid-column:1 / -1"><label for="vid">Video (mp4, avi, mov, mkv, webm)</label><input id="vid" name="file" type="file" accept="video/*,.mp4,.avi,.mov,.mkv,.webm" required></div>
          <div class="field"><label for="uphz">Detect</label><select id="uphz" name="hazard_type"><option value="">All supported hazards</option>
            ${FILTER_HAZARDS.map((h) => html`<option value="${h}">${label(h)} only</option>`)}</select></div>
          <div class="field"><label for="upcam">Camera (optional)</label><select id="upcam" name="camera_id"><option value="">— none —</option></select></div>
          <div class="field" id="uploc-field"><label for="uploc">Location (when no camera)</label><select id="uploc" name="location_id"><option value="">Unknown — not shown on map</option></select></div>
          <div class="field" style="align-self:end"><button class="btn primary" type="submit">Upload &amp; analyse</button></div></form>
          <p class="muted small" id="uploc-note" style="margin:10px 0 0">Footage runs through the same pipeline in the background and is deleted after analysis (configurable).
            With no camera, incidents are placed at the chosen location, which is <b>approximate</b> — it is what you selected, not where the footage was verified to come from.</p>
          <div id="up-result" class="up-result" hidden></div>`
          : html`<p class="muted">Operator role required to run detection.</p>`}</div></section>
      <section class="card"><div class="card-head"><h2>Processed frame</h2><div class="spacer"></div><span id="snap-label" class="muted mono"></span></div>
        <div class="card-body"><div class="snapshot" id="snap">Select a job below to view its latest analysed frame.</div>
          <div id="snap-dets" class="table-wrap" style="margin-top:10px"></div></div></section>
    </div>
    <section class="card"><div class="card-head"><h2>Detection jobs</h2><div class="spacer"></div><span class="muted small">Job state is held in memory; incidents are stored in the database.</span></div>
      <div class="card-body flush table-wrap"><table><thead><tr><th>Job</th><th>Source</th><th>Status</th><th>Progress</th><th>Frames</th><th>Incidents</th><th></th></tr></thead><tbody id="mon-jobs"></tbody></table></div></section>`);

  // ------------------------------------------------------------ snapshots (blob URLs, auth header required)
  async function snapshotFor(job) {
    if (!job || !job.has_snapshot) return null;
    const key = `${job.id}:${job.frames_processed}`;
    const cached = st.snaps.get(job.id);
    if (cached && (cached.key === key || !LIVE_JOB(job))) return cached.url;
    try {
      const url = await api.snapshotUrl(job.id);
      if (cached) URL.revokeObjectURL(cached.url);
      st.snaps.set(job.id, { key, url });
      return url;
    } catch { return cached ? cached.url : null; }
  }

  function setHtml(id, sig, content) {
    if (st.sig[id] === sig) return;
    st.sig[id] = sig;
    $(`#${id}`, root).innerHTML = String(content);
  }

  // ------------------------------------------------------------ rendering
  async function renderFeeds(cameras, jobs, incidents, enabled) {
    const tiles = await Promise.all(cameras.map(async (c) => {
      const job = jobs.find((j) => j.camera_id === c.id);
      const top = incidents.filter((i) => i.camera_id === c.id).sort(bySeverityThenTime)[0];
      // live job: latest analysed frame; otherwise the evidence frame of the camera's top active incident
      const evidence = !LIVE_JOB(job) && top ? await evidenceFor(top) : null;
      const url = evidence || await snapshotFor(job);
      return { c, job, url, top, evidence: !!evidence };
    }));
    const sig = JSON.stringify(tiles.map(({ c, job, url, top }) => [c.id, c.status, c.monitoring_job_id, url, job && [job.status, job.frames_read, job.current_clip],
      top && [top.id, top.severity, top.peak_confidence, top.last_detection_at], enabled]));
    if (!cameras.length) return setHtml("feeds", "none", html`<div class="card"><div class="empty">No cameras configured. Add one on the Cameras page or run <span class="mono">python scripts/setup/seed_demo.py</span>.</div></div>`);
    setHtml("feeds", sig, html`${tiles.map(({ c, job, url, top, evidence }) => {
      const live = LIVE_JOB(job);
      const tag = c.source_type === "FILE" ? "Demo clip" : live ? "Live" : "Idle";
      const offline = c.status === "OFFLINE" || c.status === "ERROR";
      return html`<div class="feed">
        <div class="feed-box ${top ? `sev-${top.severity}` : "clear"}">
          <div class="feed-head"><a href="#/camera/${c.id}" title="Camera details">${camCode(c.id)} · ${c.name}${c.location_name ? ` — ${c.location_name}` : ""}</a><span class="tag ${live && c.source_type !== "FILE" ? "live" : ""}">${tag}</span></div>
          <div class="feed-frame">
          ${url ? html`<img alt="Latest frame analysed for ${c.name}" src="${url}">`
            : html`<div class="no-signal">${offline ? "NO SIGNAL" : "NOT MONITORED"}<span class="muted small" style="letter-spacing:0">${c.last_error || "Start monitoring to analyse this source"}</span></div>`}
          ${evidence ? html`<span class="ov bl">evidence frame · ${incId(top.id)}</span>`
            : job ? html`<span class="ov bl">${job.status === "RUNNING" ? "analysing" : job.status.toLowerCase()} · frame ${job.frames_read}${job.total_frames ? ` / ${job.total_frames}` : ""}${job.current_clip && job.source_label !== job.current_clip ? ` · ${job.current_clip}` : ""}</span>` : ""}
          ${job && job.is_demo ? (job.accident_classifier_used
            ? html`<span class="ov br" title="Possible collisions are confirmed by the team accident classifier">demo detector + classifier</span>`
            : html`<span class="ov br" title="Collision motion detector only; the accident classifier is not used for this feed">demo detector</span>`) : ""}
        </div></div>
        <div class="feed-meta">
          ${top ? html`<span class="what sev-text-${top.severity}">${label(top.incident_type)} · ${fmtPct(top.peak_confidence)}</span>
              <span class="when">${relTime(top.last_detection_at)}</span>${severityBadge(top.severity)}`
            : html`<span class="what">No detection</span><span class="when">${live ? "signal nominal" : offline ? "offline" : "idle"}</span>
              ${offline ? statusBadge(c.status) : html`<span class="badge clear">Clear</span>`}`}
          ${canOperate ? (c.monitoring_job_id
            ? html`<button class="btn danger sm" data-stop="${c.monitoring_job_id}">Stop</button>`
            : html`<button class="btn sm" data-start="${c.id}" ${enabled ? "" : "disabled"} title="${enabled ? "Run the detection pipeline on this source" : "No detector available"}">Start</button>`) : ""}
        </div></div>`;
    })}`);
  }

  function renderNetwork(cameras) {
    const online = cameras.filter((c) => c.status === "ONLINE").length;
    $("#net-title", root).innerHTML = String(html`Camera network<span class="sep">·</span>${online} / ${cameras.length} online`);
    setHtml("net", JSON.stringify(cameras.map((c) => [c.id, c.status, c.monitoring_job_id, c.last_seen_at])), html`${cameras.map((c) => {
      const cls = c.status === "ONLINE" ? "" : c.status === "ERROR" ? "err off" : "off";
      return html`<a class="node ${cls}" href="#/cameras" title="${c.name} · ${c.source_type} ${c.source_display}${c.last_error ? ` · ${c.last_error}` : ""}">
        <div class="nm"><span class="dot"></span>${camCode(c.id)}</div>
        <div class="sub">${c.location_name || c.name} · ${c.monitoring_job_id ? "monitoring" : c.status.toLowerCase()}</div></a>`;
    })}`);
  }

  function renderQueue(incidents) {
    const hz = getHazardFilter();
    const queue = incidents.filter((i) => !hz || i.incident_type === hz).sort(bySeverityThenTime);
    const hidden = incidents.length - queue.length;
    $("#queue-title", root).innerHTML = String(html`Incident queue<span class="sep">·</span>${queue.length} active${hidden ? html`<span class="muted" style="text-transform:none;letter-spacing:0;font-weight:400"> · ${hidden} hidden by filter</span>` : ""}`);
    if (!queue.find((i) => i.id === st.selected)) st.selected = queue.length ? queue[0].id : null;
    setHtml("queue", JSON.stringify([st.selected, queue.map((i) => [i.id, i.severity, i.status])]), queue.length
      ? html`${queue.map((i) => html`<button class="q-item ${i.id === st.selected ? "selected" : ""}" data-sel="${i.id}">
          ${severityBadge(i.severity)}<span class="t">${label(i.incident_type)} · ${place(i)}</span>
          ${i.status !== "OPEN" ? html`<span class="badge outline" style="min-width:0;margin-left:auto">${i.status === "ACKNOWLEDGED" ? "ack" : "in progress"}</span>` : ""}</button>`)}`
      : html`<div class="card"><div class="empty">${hidden ? `No active ${label(hz).toLowerCase()} incidents (${hidden} of other hazards hidden by the filter).`
        : `No active incidents.${canOperate ? " Start monitoring a camera to run the detection pipeline." : ""}`}</div></div>`);
    return queue;
  }

  async function renderSelected() {
    const i = st.detail;
    const ev = i ? await evidenceFor(i) : null;
    if (!i) { setHtml("sel", "none", ""); setHtml("audit", "none", html`<span class="muted small">Select an incident.</span>`); return; }
    const sig = JSON.stringify([i.id, i.status, i.severity, i.risk_score, i.peak_confidence, i.updated_at, i.history.length, ev]);
    setHtml("sel", sig, html`<div class="detail-card">
      <h2>${incId(i.id)} · ${label(i.incident_type)} ${i.is_demo ? demoBadge() : ""}</h2>
      ${ev ? html`<div class="evidence"><img alt="Frame on which ${incId(i.id)} was confirmed" src="${ev}"><span>evidence · confirming frame</span></div>` : ""}
      <dl class="kv right">
        <dt>Severity</dt><dd class="sev-text-${i.severity}">${i.severity}</dd>
        <dt>Risk score</dt><dd>${i.risk_score === null ? "n/a (manual)" : `${Math.round(i.risk_score)} / 100`}</dd>
        <dt>Confidence</dt><dd>${fmtPct(i.peak_confidence)}</dd>
        <dt>Source</dt><dd>${sourceName(i)}</dd>
        <dt>Location</dt><dd>${i.location_name || "—"}</dd>
        <dt>Status</dt><dd>${statusBadge(i.status)}</dd>
        <dt>Suggested</dt><dd>${i.recommended_department || "—"}</dd>
      </dl>
      <p class="muted small" style="margin:10px 0">Detected ${relTime(i.detection_timestamp)} · ${i.frames_observed} confirming frames · risk score is a prototype design parameter, not a validated prediction.</p>
      ${canOperate ? lifecycleButtons(i, { review: true }) : html`<a class="btn caps sm" href="#/incident/${i.id}">Review</a>`}
    </div>`);
    setHtml("audit", sig, auditList(i.history, { awaiting: i.status === "OPEN" }));
  }

  function renderJobs(jobs) {
    const job = jobs.find((j) => j.id === st.selectedJob) || jobs[0];
    if (job) st.selectedJob = job.id;
    setHtml("mon-jobs", JSON.stringify([st.selectedJob, jobs.map((j) => [j.id, j.status, j.frames_read, j.incident_ids])]), jobs.length
      ? html`${jobs.map((j) => html`<tr class="clickable ${j.id === st.selectedJob ? "selected" : ""}" data-job="${j.id}">
        <td class="mono">${j.id}${j.is_demo ? html` ${demoBadge()}` : ""}</td>
        <td>${j.source}<div class="muted small">${j.kind}</div></td>
        <td>${statusBadge(j.status)}${j.error_code ? html`<div class="muted small">${j.error_code}: ${j.error_message}</div>` : ""}</td>
        <td style="min-width:110px">${j.progress !== null ? html`<div class="progress"><i style="width:${Math.round(j.progress * 100)}%"></i></div><span class="muted small">${fmtPct(j.progress)}</span>` : html`<span class="muted">live · ${j.video_time_s.toFixed(0)}s</span>`}</td>
        <td class="mono">${j.frames_processed}</td>
        <td>${j.incident_ids.length ? j.incident_ids.map((id) => html`<a href="#/incident/${id}">${incId(id)}</a> `) : html`<span class="muted">none</span>`}</td>
        <td style="text-align:right">${canOperate && LIVE_JOB(j) ? html`<button class="btn danger sm" data-stop="${j.id}">Stop</button>` : ""}</td></tr>`)}`
      : html`<tr><td colspan="7" class="empty">No detection jobs yet.</td></tr>`);
    return job;
  }

  async function renderJobPanel(job) {
    if (!job) return;
    $("#snap-label", root).textContent = `${job.id} · ${job.source}`;
    setHtml("snap-dets", JSON.stringify([job.id, job.recent_detections.length, job.recent_detections.at(-1)]), job.recent_detections.length
      ? html`<table><thead><tr><th>Hazard</th><th>Confidence</th><th>Frame</th><th>Video time</th><th>Detected</th></tr></thead><tbody>
        ${job.recent_detections.slice(-6).reverse().map((d) => html`<tr><td>${label(d.hazard_type)} ${d.is_demo ? demoBadge() : ""}</td>
        <td class="mono">${d.confidence.toFixed(2)}</td><td class="mono">${d.frame}</td><td class="mono">${d.video_time_s.toFixed(1)}s</td><td>${relTime(d.detected_at)}</td></tr>`)}</tbody></table>`
      : html`<p class="muted small" style="margin:0">No detections above the confidence threshold in this job yet.</p>`);
    const url = await snapshotFor(job);
    setHtml("snap", url || "none", url ? html`<img alt="Latest analysed frame for job ${job.id}" src="${url}">` : html`No frame processed yet.`);
  }

  async function renderUpload(jobs, locations) {
    const box = $("#up-result", root);
    const job = st.uploadJob && jobs.find((j) => j.id === st.uploadJob);
    if (!box || !job) return;
    box.hidden = false;
    for (const id of job.incident_ids) {
      if (!st.upIncidents.has(id)) st.upIncidents.set(id, await api.incident(id).catch(() => null));
    }
    const loc = job.location_id && locations.find((l) => l.id === job.location_id);
    const kept = job.recent_detections.length;
    const done = !LIVE_JOB(job);
    const where = job.camera_id ? "at its camera's location"
      : loc ? html`at <b>${loc.name}</b> <span class="badge outline" title="Chosen at upload; not verified">approximate</span>` : null;
    const outcome = job.status === "FAILED" ? html`<p class="bad-text">Analysis failed: ${job.error_code} — ${job.error_message}</p>`
      : job.incident_ids.length ? html`<ul class="up-incs">${job.incident_ids.map((id) => {
        const inc = st.upIncidents.get(id);
        return html`<li>${inc ? severityBadge(inc.severity) : ""}<a href="#/incident/${id}">${incId(id)}</a> ${inc ? html`${label(inc.incident_type)} · peak confidence ${fmtPct(inc.peak_confidence)}` : ""}
          ${where ? html` · <a href="#/map/${id}">show on map</a>` : html` · <span class="muted">no location, not on map</span>`}</li>`;
      })}</ul>${where ? html`<p class="muted small" style="margin:6px 0 0">Placed ${where}.</p>` : ""}`
      : done ? html`<p><b>No incident confirmed.</b> ${kept ? `${kept} detection(s) passed the confidence threshold but did not persist long enough to be confirmed.` : "No detection passed the confidence threshold."}</p>`
      : html`<p class="muted">Analysing… incidents appear here only once the pipeline confirms them.</p>`;
    setHtml("up-result", JSON.stringify([job.id, job.status, job.frames_processed, job.incident_ids, kept, [...st.upIncidents.keys()]]), html`
      <div class="up-head">${statusBadge(job.status)}<span class="mono">${job.id}</span><span>${job.source}</span>
        <span class="muted small">${job.hazards ? job.hazards.map(label).join(", ") : "all supported hazards"}</span><div class="spacer"></div>
        <span class="muted small mono">${job.frames_processed} frames analysed${job.progress !== null ? ` · ${fmtPct(job.progress)}` : ""}</span></div>
      ${job.progress !== null ? html`<div class="progress"><i style="width:${Math.round(job.progress * 100)}%"></i></div>` : ""}
      ${outcome}`);
  }

  // ------------------------------------------------------------ data loop
  async function refresh() {
    if (st.busy) return;
    st.busy = true;
    try {
      const [status, cameras, active, locations] = await Promise.all([
        api.detectionStatus(), api.cameras(), api.incidents({ active_only: true, page_size: 100 }),
        canOperate ? api.locations() : Promise.resolve([]),
      ]);
      $("#mon-banner", root).innerHTML = String(modelBanner(status.model));
      const enabled = status.model.detection_enabled;
      renderQueue(active.items);
      st.detail = st.selected ? await api.incident(st.selected).catch(() => null) : null;
      await renderSelected();
      renderNetwork(cameras);
      await renderFeeds(cameras, status.jobs, active.items, enabled);
      const sel = $("#upcam", root);
      if (sel && sel.options.length !== cameras.length + 1) {
        sel.innerHTML = String(html`<option value="">— none —</option>${cameras.map((c) => html`<option value="${c.id}">${c.name}</option>`)}`);
      }
      const locSel = $("#uploc", root);
      if (locSel && locSel.options.length !== locations.length + 1) {
        locSel.innerHTML = String(html`<option value="">Unknown — not shown on map</option>${locations.filter((l) => l.latitude !== null)
          .map((l) => html`<option value="${l.id}">${l.name}</option>`)}`);
      }
      await renderUpload(status.jobs, locations);
      const upBtn = $("#upload-form button", root);
      if (upBtn && upBtn.textContent.startsWith("Upload")) upBtn.disabled = !enabled;
      await renderJobPanel(renderJobs(status.jobs));
    } finally {
      st.busy = false;
    }
  }

  root.addEventListener("click", async (e) => {
    const start = e.target.closest("[data-start]");
    const stop = e.target.closest("[data-stop]");
    const pick = e.target.closest("[data-sel]");
    const row = e.target.closest("tr[data-job]");
    try {
      if (start) {
        start.disabled = true;
        const job = await api.startDetection(Number(start.dataset.start));
        st.selectedJob = job.id;
        toast(`Monitoring started (job ${job.id})`, "success");
      } else if (stop) {
        stop.disabled = true;
        await api.stopDetection(stop.dataset.stop);
        toast("Stop requested", "info");
      } else if (pick) {
        st.selected = Number(pick.dataset.sel);
      } else if (row && !e.target.closest("a,button")) {
        st.selectedJob = row.dataset.job;
      } else if (e.target.closest("[data-life]")) {
        if (!(await handleLifecycleClick(e, st.detail))) return;
        refreshSummary();
      } else return;
      await refresh();
    } catch (err) { errorToast(err); await refresh().catch(() => {}); }
  });

  const form = $("#upload-form", root);
  if (form) form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const fd = new FormData(form);
    const btn = form.querySelector("button");
    btn.disabled = true;
    btn.textContent = "Uploading…";
    try {
      const job = await api.analyze(fd.get("file"), {
        cameraId: fd.get("camera_id"), hazardType: fd.get("hazard_type"),
        locationId: fd.get("camera_id") ? null : fd.get("location_id"),
      });
      st.selectedJob = job.id;
      st.uploadJob = job.id;
      toast(`Analysis started (job ${job.id})`, "success");
      form.reset();
    } catch (err) { errorToast(err); }
    finally { btn.disabled = false; btn.textContent = "Upload & analyse"; }
    await refresh().catch(errorToast);
  });

  // camera chosen -> its own location is used, so the location picker does not apply
  const camSel = $("#upcam", root);
  if (camSel) camSel.addEventListener("change", () => { $("#uploc", root).disabled = !!camSel.value; });

  const unbindHz = bindHazardFilter(root, () => { st.sig.queue = null; refresh().catch(errorToast); });
  await refresh();
  const t = setInterval(() => refresh().catch(() => {}), 2500);
  return () => { clearInterval(t); unbindHz(); st.snaps.forEach((s) => URL.revokeObjectURL(s.url)); };
}
