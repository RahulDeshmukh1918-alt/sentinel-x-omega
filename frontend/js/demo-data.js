// Illustrative demo data for the Situation overview. Nothing here was measured or recorded: it is used only
// when the operator asks for it or the API cannot be reached, and every panel that shows it says so.
// Field names mirror the API (IncidentOut / CameraOut / locations) so one renderer serves both sources.

export const DEMO_LABEL = "ILLUSTRATIVE DEMO DATA";

const minutesAgo = (m) => new Date(Date.now() - m * 60000).toISOString();

export const DEMO_LOCATIONS = [
  { id: -1, name: "Pune Junction", latitude: 18.5289, longitude: 73.8744 },
  { id: -2, name: "Hinjewadi", latitude: 18.5912, longitude: 73.7389 },
  { id: -3, name: "Wakad", latitude: 18.5987, longitude: 73.7609 },
  { id: -4, name: "Baner", latitude: 18.5590, longitude: 73.7868 },
  { id: -5, name: "Kharadi", latitude: 18.5515, longitude: 73.9477 },
  { id: -6, name: "Hadapsar", latitude: 18.5089, longitude: 73.9260 },
];

// state: online | offline | monitoring (drives dot colour and the text label, which is always shown)
export const DEMO_CAMERAS = [
  { id: -1, name: "Pune Junction (demo feed)", status: "ONLINE", location_id: -1, location_name: "Pune Junction" },
  { id: -2, name: "Baner", status: "ONLINE", location_id: -4, location_name: "Baner" },
  { id: -3, name: "Hinjewadi", status: "ONLINE", location_id: -2, location_name: "Hinjewadi" },
  { id: -4, name: "Kharadi", status: "ONLINE", location_id: -5, location_name: "Kharadi" },
  { id: -5, name: "Wakad", status: "ONLINE", location_id: -3, location_name: "Wakad" },
  { id: -9, name: "Hadapsar", status: "OFFLINE", location_id: -6, location_name: "Hadapsar" },
];

export const DEMO_INCIDENTS = [
  { id: -1, incident_type: "FIRE", severity: "CRITICAL", status: "OPEN", risk_score: 92, location_id: -1, location_name: "Pune Junction", camera_id: -1, detection_timestamp: minutesAgo(3), last_detection_at: minutesAgo(1), recommended_department: "Fire Brigade" },
  { id: -2, incident_type: "FIRE", severity: "HIGH", status: "OPEN", risk_score: 71, location_id: -2, location_name: "Hinjewadi", camera_id: -3, detection_timestamp: minutesAgo(11), last_detection_at: minutesAgo(9), recommended_department: "Fire Brigade" },
  { id: -3, incident_type: "ELECTRICAL_SPARK", severity: "HIGH", status: "ACKNOWLEDGED", risk_score: 68, location_id: -5, location_name: "Kharadi", camera_id: -4, detection_timestamp: minutesAgo(26), last_detection_at: minutesAgo(24), recommended_department: "Electricity Board" },
  { id: -4, incident_type: "SMOKE", severity: "MEDIUM", status: "OPEN", risk_score: 49, location_id: -4, location_name: "Baner", camera_id: -2, detection_timestamp: minutesAgo(38), last_detection_at: minutesAgo(35), recommended_department: "Fire Brigade" },
  { id: -5, incident_type: "PERSON_FALL", severity: "MEDIUM", status: "ACKNOWLEDGED", risk_score: 41, location_id: -3, location_name: "Wakad", camera_id: -5, detection_timestamp: minutesAgo(52), last_detection_at: minutesAgo(50), recommended_department: "Ambulance / EMS" },
];

// Headline figures from the design brief, shown only in demo mode.
export const DEMO_KPI = { active: 7, plusLastHour: 2, critical: 2, camerasOnline: 11, camerasTotal: 12, ack: "1m 42s" };
export const DEMO_SIDEBAR_COUNTS = { incidents: 7, alerts: 5 };
export const DEMO_HAZARD_MIX = [["Fire", 12], ["Smoke", 8], ["Road accident", 5], ["Spark", 4], ["Person fall", 3]];
// 24 hourly bars, 00:00 to 23:00. There is no hourly endpoint, so this chart is always illustrative.
export const DEMO_BY_HOUR = [1, 0, 0, 1, 0, 1, 2, 3, 4, 3, 2, 3, 4, 3, 2, 3, 5, 7, 9, 10, 8, 6, 3, 2];

// Map positions (percent of the dark panel) are derived from the coordinates below in overview.js.
export const DEMO_PINS = [
  { code: "CAM-001", place: "Pune Junction", lat: 18.5289, lon: 73.8744, tone: "critical", state: "CRITICAL", ring: true },
  { code: "CAM-003", place: "Hinjewadi", lat: 18.5912, lon: 73.7389, tone: "high", state: "HIGH" },
  { code: "CAM-005", place: "Wakad", lat: 18.5987, lon: 73.7609, tone: "medium", state: "MEDIUM" },
  { code: "CAM-002", place: "Baner", lat: 18.5590, lon: 73.7868, tone: "medium", state: "MEDIUM" },
  { code: "CAM-004", place: "Kharadi", lat: 18.5515, lon: 73.9477, tone: "high", state: "HIGH" },
  { code: "CAM-009", place: "Hadapsar", lat: 18.5089, lon: 73.9260, tone: "offline", state: "OFFLINE" },
];
