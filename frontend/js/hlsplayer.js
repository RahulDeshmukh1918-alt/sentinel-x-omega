// HLS live video for RTSP cameras: asks the backend to start ffmpeg, waits until segments exist, then plays the
// playlist with the vendored hls.js. Shared by the camera page and the Overview.
import { api, apiBase, session } from "./api.js";

let loader = null;
/** Loads the vendored hls.js once (Media Source Extensions players only). */
export function loadHls() {
  if (window.Hls) return Promise.resolve(window.Hls);
  loader = loader || new Promise((resolve, reject) => {
    const el = document.createElement("script");
    el.src = "vendor/hls/hls.min.js";
    el.onload = () => resolve(window.Hls);
    el.onerror = () => { loader = null; reject(new Error("could not load the video player")); };
    document.head.appendChild(el);
  });
  return loader;
}

const esc = (s) => String(s).replace(/[<>"&]/g, "");

/**
 * Plays camera `id` inside `feed`. Returns { start(), stop(), active }.
 * onFail(message) is called when video cannot be shown (the caller falls back to the analysed frame).
 */
export function createHlsPlayer(feed, { id, name, onFail }) {
  let hls = null, running = false;
  const stop = () => {
    const was = running;
    running = false;
    if (hls) { hls.destroy(); hls = null; }
    if (was) api.stopStream(id).catch(() => {});
  };
  const fail = (msg) => { stop(); onFail && onFail(msg); };
  async function start() {
    stop();
    running = true;
    feed.innerHTML = `<div class="feed-frame"><div class="no-signal">STARTING VIDEO…<span class="muted small" style="letter-spacing:0">ffmpeg is connecting to the camera</span></div></div>`;
    try {
      const [Hls, started] = await Promise.all([loadHls(), api.startStream(id)]);
      let info = started;
      // the playlist only exists once ffmpeg has produced a segment: wait for it instead of letting the player 404
      for (let i = 0; i < 45 && !info.ready && !info.error; i++) {
        await new Promise((r) => setTimeout(r, 700));
        if (!running) return;   // the user left or switched view
        info = await api.streamState(id);
      }
      if (!running) return;
      if (info.error || !info.ready) return fail(info.error ? `Camera video unavailable: ${info.error}` : "The camera did not deliver video in time; showing the latest analysed frame.");
      if (!Hls.isSupported()) return fail("This browser cannot play HLS video here; showing the latest analysed frame instead.");
      const token = session.token || "";
      const player = new Hls({ lowLatencyMode: false, liveSyncDurationCount: 3, xhrSetup: (xhr) => xhr.setRequestHeader("Authorization", `Bearer ${token}`) });
      hls = player;
      feed.innerHTML = `<div class="feed-frame"><video muted playsinline autoplay aria-label="Live video of ${esc(name)}"></video><span class="ov tl live-ov" hidden>LIVE VIDEO · HLS · a few seconds behind</span></div>`;
      const video = feed.querySelector("video");
      player.on(Hls.Events.FRAG_LOADED, () => { const o = feed.querySelector(".live-ov"); if (o) o.hidden = false; });
      player.on(Hls.Events.ERROR, (_e, data) => { if (data.fatal) fail("The camera video stopped. Check the camera connection; showing the latest analysed frame."); });
      player.attachMedia(video);
      player.on(Hls.Events.MEDIA_ATTACHED, () => player.loadSource(`${apiBase()}${info.url}`));
      video.play().catch(() => {});
    } catch (err) { fail(err.message || "Could not start the camera video"); }
  }
  return { start, stop, get active() { return running; } };
}
