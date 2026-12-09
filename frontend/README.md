# frontend/

The operator dashboard: a single-page app in plain HTML, CSS and ES modules. **No build step.**
The backend serves it, so start the server and open http://localhost:8000/.

To host it separately:

```bash
cd frontend && python -m http.server 5500
```

then add `http://localhost:5500` to `CORS_ORIGINS` in `.env` and set the API URL on the Settings page.

## Layout

| Path | Purpose |
|---|---|
| `index.html` | Dashboard entry point |
| `incident-map.html` | Standalone incident map |
| `css/styles.css`, `css/glass.css` | Base styles and the dark glass theme |
| `js/app.js` | App shell: login, layout, hash router, status bar, periodic refresh |
| `js/api.js` | REST client for `/api/v1` (token handling) |
| `js/realtime.js` | WebSocket event client with polling fallback |
| `js/hlsplayer.js` | HLS live video player (starts the backend stream, plays it with hls.js) shared by the camera page and Overview |
| `js/dashboard.js`, `js/ui.js` | Shared building blocks: escaped HTML templating, badges, charts, modals, toasts, icons |
| `js/actions.js` | Operator actions (acknowledge, resolve, dismiss …) shared by several pages |
| `js/mapkit.js` | Leaflet / OpenStreetMap map; `js/gmap.js` is the optional Google Maps variant |
| `js/locpicker.js` | Map-based "add / edit location" dialog |
| `js/demo-data.js` | Illustrative data, used only on request or when the API is unreachable |
| `pages/` | One module per page: overview, monitoring, incidents, incident-detail, alerts, response, cameras, camera-detail, map, analytics, logs, settings (`overview-extra.js` holds the Overview's live video, alert history and analytics sections) |
| `vendor/leaflet/` | Vendored Leaflet library |
| `vendor/hls/` | Vendored hls.js 1.5.20 (Apache-2.0), loaded only when live video is played |
