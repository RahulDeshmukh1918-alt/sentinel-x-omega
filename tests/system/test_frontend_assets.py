"""The glass dashboard skin and the standalone incident map ship in frontend/ (the backend serves them) and carry the
honesty labels the demo must show. (Behaviour in a browser is checked separately; these are static checks.)"""
from __future__ import annotations

from pathlib import Path

FRONTEND = Path(__file__).resolve().parents[2] / "frontend"   # test settings run with SERVE_FRONTEND=false, so read from disk

REQUIRED_LABELS = [
    "ILLUSTRATIVE DEMO DATA", "DEMO MODE", "Detector: demo heuristic",
    "Synthetic clip, not real footage", "Recommendation only. Nothing is sent to emergency services.",
]


def _get(_client, path):
    f = FRONTEND / ("index.html" if path == "/" else path.lstrip("/"))
    assert f.is_file(), path
    return f.read_text(encoding="utf-8")


def test_dashboard_loads_glass_stylesheet_and_orbs():
    page = _get(None, "/")
    assert "css/glass.css" in page and 'class="orbs"' in page
    assert "backdrop-filter: blur(22px) saturate(150%)" in _get(None, "/css/glass.css")


def test_incident_map_page_is_standalone_leaflet_with_osm_tiles():
    page = _get(None, "/incident-map.html")
    assert "vendor/leaflet/leaflet.js" in page and "tile.openstreetmap.org" in page
    assert "OpenStreetMap</a> contributors" in page
    assert "[18.5204, 73.8567]" in page and "zoom: 12" in page
    assert "prefers-reduced-motion" in page
    assert 'json: { status: "ACKNOWLEDGED" }' in page      # the verified PATCH /incidents/{id} contract
    for label in REQUIRED_LABELS:
        assert label in page, label
    assert _get(None, "/vendor/leaflet/leaflet.js")        # vendored, no CDN dependency


def test_overview_modules_carry_labels_and_no_token_leak():
    overview = _get(None, "/pages/overview.js") + _get(None, "/js/demo-data.js") + _get(None, "/js/mapkit.js")
    for label in ("ILLUSTRATIVE DEMO DATA", "Demo detector (synthetic clip)",
                  "Recommendation only. Nothing is sent to emergency services.", "DEMO DATA · simulated live feed"):
        assert label in overview, label
    assert "console.log" not in overview
