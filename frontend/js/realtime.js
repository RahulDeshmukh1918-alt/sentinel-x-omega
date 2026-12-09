// Real-time channel: a WebSocket to /api/v1/ws/events. The server pushes small events (incident.created,
// alert.updated, camera.status, detection, ...) and pages react by refetching from the REST API, so the database
// stays the source of truth. If the socket cannot connect the dashboard keeps working through its normal polling;
// the top bar says which of the two is in use ("Live updates" vs "Polling").
import { apiBase, session } from "./api.js";

let ws = null, timer = null, wantOpen = false, attempts = 0;
export const link = { state: "off" };   // off | connecting | live | polling

function setState(state) {
  if (link.state === state) return;
  link.state = state;
  window.dispatchEvent(new CustomEvent("sxlink", { detail: state }));
}

function connect() {
  if (!wantOpen || !session.token) return;
  const url = new URL(apiBase());
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname = "/api/v1/ws/events";
  url.search = `?token=${encodeURIComponent(session.token)}`;
  setState(attempts ? "polling" : "connecting");
  try { ws = new WebSocket(url); } catch { return retry(); }
  ws.onopen = () => { attempts = 0; setState("live"); };
  ws.onmessage = (e) => {
    let msg;
    try { msg = JSON.parse(e.data); } catch { return; }
    if (msg.type === "ping" || msg.type === "hello") return;
    window.dispatchEvent(new CustomEvent("sxevent", { detail: msg }));
  };
  ws.onclose = () => { ws = null; retry(); };
  ws.onerror = () => { try { ws && ws.close(); } catch { /* already closing */ } };
}

function retry() {
  if (!wantOpen) return;
  attempts += 1;
  setState("polling");
  clearTimeout(timer);
  timer = setTimeout(connect, Math.min(30000, 1000 * 2 ** Math.min(attempts, 5)));
}

export function startRealtime() { if (wantOpen) return; wantOpen = true; attempts = 0; connect(); }
export function stopRealtime() {
  wantOpen = false; clearTimeout(timer);
  if (ws) { ws.onclose = null; try { ws.close(); } catch { /* ignore */ } ws = null; }
  setState("off");
}

/** Calls ``fn`` (debounced) whenever an event whose type starts with one of ``prefixes`` arrives. Returns unsubscribe. */
export function onEvents(prefixes, fn, delay = 400) {
  let t = null;
  const handler = (e) => {
    if (prefixes.length && !prefixes.some((p) => e.detail.type.startsWith(p))) return;
    clearTimeout(t);
    t = setTimeout(() => fn(e.detail), delay);
  };
  window.addEventListener("sxevent", handler);
  return () => { window.removeEventListener("sxevent", handler); clearTimeout(t); };
}
