// REST client for the SENTINEL-X backend (/api/v1). All dashboard data comes from here.

const TOKEN_KEY = "sx_token";
const USER_KEY = "sx_user";
const BASE_KEY = "sx_api_base";

function storageGet(store, key) {
  try { return store.getItem(key); } catch { return null; }
}
function storageSet(store, key, value) {
  try { value === null ? store.removeItem(key) : store.setItem(key, value); } catch { /* storage unavailable */ }
}

export class ApiError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function apiBase() {
  const override = storageGet(localStorage, BASE_KEY);
  if (override) return override.replace(/\/$/, "");
  return location.protocol.startsWith("http") ? location.origin : "http://localhost:8000";
}
export function setApiBase(value) { storageSet(localStorage, BASE_KEY, value ? value.trim() : null); }

export const session = {
  get token() { return storageGet(sessionStorage, TOKEN_KEY); },
  get user() {
    const raw = storageGet(sessionStorage, USER_KEY);
    try { return raw ? JSON.parse(raw) : null; } catch { return null; }
  },
  save(token, user) {
    storageSet(sessionStorage, TOKEN_KEY, token);
    storageSet(sessionStorage, USER_KEY, JSON.stringify(user));
  },
  clear() {
    storageSet(sessionStorage, TOKEN_KEY, null);
    storageSet(sessionStorage, USER_KEY, null);
  },
  hasRole(min) {
    const order = { VIEWER: 1, OPERATOR: 2, ADMIN: 3 };
    const u = this.user;
    return !!u && order[u.role] >= order[min];
  },
};

let onUnauthorized = () => {};
export function setUnauthorizedHandler(fn) { onUnauthorized = fn; }

async function request(method, path, { body, form, query, raw } = {}) {
  const url = new URL(apiBase() + "/api/v1" + path);
  if (query) {
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, v);
    }
  }
  const headers = {};
  const token = session.token;
  if (token) headers.Authorization = `Bearer ${token}`;
  let payload;
  if (form) payload = form;  // FormData / URLSearchParams: browser sets Content-Type
  else if (body !== undefined) { headers["Content-Type"] = "application/json"; payload = JSON.stringify(body); }

  let res;
  try {
    res = await fetch(url, { method, headers, body: payload });
  } catch {
    throw new ApiError(0, "NETWORK_ERROR", `Cannot reach the API at ${apiBase()}. Is the backend running?`);
  }
  if (res.status === 401 && path !== "/auth/login") onUnauthorized();
  if (!res.ok) {
    let err = { code: `HTTP_${res.status}`, message: res.statusText || "Request failed" };
    try { const data = await res.json(); if (data && data.error) err = data.error; } catch { /* non-JSON */ }
    throw new ApiError(res.status, err.code, err.message, err.details);
  }
  if (raw) return res;
  if (res.status === 204) return null;
  return res.json();
}

/** Display codes of the seeded demo cameras (id -> "CAM-001"), learned from API responses; see camCode(). */
export const CAM_CODES = new Map();
const learnCodes = (cams) => { for (const c of cams || []) if (c.id && c.code) CAM_CODES.set(c.id, c.code); return cams; };
const learnIncidentCodes = (page) => { for (const i of (page && page.items) || []) if (i.camera_id && i.camera_code) CAM_CODES.set(i.camera_id, i.camera_code); return page; };

export const api = {
  login: (email, password) => request("POST", "/auth/login", { form: new URLSearchParams({ username: email, password }) }),
  me: () => request("GET", "/auth/me"),
  health: () => request("GET", "/health"),
  mapConfig: () => request("GET", "/map-config"),
  summary: (days = 14) => request("GET", "/dashboard/summary", { query: { days } }),
  config: () => request("GET", "/system/config"),
  logs: (query) => request("GET", "/system/logs", { query }),

  cameras: () => request("GET", "/cameras").then(learnCodes),
  camera: (id) => request("GET", `/cameras/${id}`).then((c) => { learnCodes([c]); return c; }),
  createCamera: (data) => request("POST", "/cameras", { body: data }),
  updateCamera: (id, data) => request("PUT", `/cameras/${id}`, { body: data }),
  deleteCamera: (id) => request("DELETE", `/cameras/${id}`),
  locations: () => request("GET", "/locations"),
  createLocation: (data) => request("POST", "/locations", { body: data }),
  updateLocation: (id, data) => request("PUT", `/locations/${id}`, { body: data }),

  incidents: (query) => request("GET", "/incidents", { query }).then(learnIncidentCodes),
  incident: (id) => request("GET", `/incidents/${id}`),
  reportIncident: (data) => request("POST", "/incidents", { body: data }),
  updateIncident: (id, data) => request("PATCH", `/incidents/${id}`, { body: data }),
  decideResponse: (incidentId, actionId, decision, note) =>
    request("PATCH", `/incidents/${incidentId}/response-actions/${actionId}`, { body: { decision, note: note || null } }),

  alerts: (query) => request("GET", "/alerts", { query }),
  acknowledge: (id) => request("PATCH", `/alerts/${id}/acknowledge`),
  resolveAlert: (id) => request("PATCH", `/alerts/${id}/resolve`),
  activity: (limit = 30) => request("GET", "/activity", { query: { limit } }),
  analytics: (query) => request("GET", "/analytics", { query }),
  streamState: (id) => request("GET", `/cameras/${id}/stream`),
  startStream: (id) => request("POST", `/cameras/${id}/stream`),
  stopStream: (id) => request("DELETE", `/cameras/${id}/stream`),
  testCamera: (id) => request("POST", `/cameras/${id}/test`),
  testSource: (data) => request("POST", "/cameras/test", { body: data }),

  detectionStatus: () => request("GET", "/detection/status"),
  demoStatus: () => request("GET", "/demo/status"),
  demoStart: () => request("POST", "/demo/start"),
  demoStop: () => request("POST", "/demo/stop"),
  demoReset: () => request("POST", "/demo/reset"),
  /** URL for a <video> tag (which cannot send headers): the bearer token travels as ?access_token=. */
  cameraVideoSrc: (cam) => (cam.video_url ? `${apiBase()}${cam.video_url}?access_token=${encodeURIComponent(session.token || "")}` : null),
  startDetection: (cameraId) => request("POST", "/detection/start", { body: { camera_id: cameraId } }),
  stopDetection: (jobId) => request("POST", "/detection/stop", { body: { job_id: jobId } }),
  job: (id) => request("GET", `/detection/jobs/${id}`),
  analyze: (file, { cameraId, hazardType, locationId } = {}) => {
    const fd = new FormData();
    fd.append("file", file);
    if (cameraId) fd.append("camera_id", cameraId);
    if (hazardType) fd.append("hazard_type", hazardType);
    if (locationId) fd.append("location_id", locationId);
    return request("POST", "/detection/analyze", { form: fd });
  },
  // --- computer-vision engine
  visionStatus: () => request("GET", "/vision/status"),
  visionWebcams: () => request("GET", "/vision/webcams"),
  visionState: (jobId) => request("GET", `/vision/jobs/${jobId}/state`),
  visionRender: (jobId, data) => request("PATCH", `/vision/jobs/${jobId}/render`, { body: data }),
  /** MJPEG of annotated frames for an <img> tag (headers cannot be sent, so the token is a query parameter). */
  visionStreamSrc: (jobId, maxFps = 10) => `${apiBase()}/api/v1/vision/jobs/${jobId}/stream?max_fps=${maxFps}&access_token=${encodeURIComponent(session.token || "")}`,
  dashboardStats: () => request("GET", "/dashboard/stats"),
  trackedObjects: (query) => request("GET", "/objects/tracked", { query }),
  mapIncidents: (includeClosed = false) => request("GET", "/map/incidents", { query: { include_closed: includeClosed ? "true" : "" } }),
  evidenceFiles: (id) => request("GET", `/incidents/${id}/evidence/files`),
  /** URL of one evidence file (<img>/<video> src): kind = original | annotated | clip | metadata. */
  evidenceFileSrc: (id, kind) => `${apiBase()}/api/v1/incidents/${id}/evidence/${kind}?access_token=${encodeURIComponent(session.token || "")}`,
  operatorAction: (id, action, notes) => request("POST", `/incidents/${id}/operator-actions`, { body: { action, notes: notes || null } }),
  operatorActions: (id) => request("GET", `/incidents/${id}/operator-actions`),
  evidenceUrl: async (incidentId) => {
    const res = await request("GET", `/incidents/${incidentId}/evidence`, { raw: true });
    return URL.createObjectURL(await res.blob());
  },
  snapshotUrl: async (jobId) => {
    const res = await request("GET", `/detection/jobs/${jobId}/snapshot`, { raw: true });
    return URL.createObjectURL(await res.blob());
  },
};
