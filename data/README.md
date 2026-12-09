# data/

Runtime data. **Everything here except this README and the `.gitkeep` files is git-ignored** —
footage and databases must never be committed.

| Path | Contents |
|---|---|
| `sentinel.db` | SQLite database (default `DATABASE_URL`); created by `scripts/setup/init_db.py` |
| `sample_videos/` | Demo clips: synthetic ones from `scripts/setup/generate_*.py`, real CCTV clips from `fetch_real_clips.py` |
| `uploads/` | Videos uploaded through the dashboard for analysis |
| `evidence/` | Annotated frames saved when an incident is confirmed (`incident_<id>.jpg`) |
| `hls/` | Rolling HLS segments for live camera video (one folder per camera, deleted when the stream stops) |
| `test_data/` | Local test footage |

To start from a clean database, stop the server, delete `sentinel.db` (and its `-wal` / `-shm` files), then run
`python scripts/setup/init_db.py` and `python scripts/setup/seed_demo.py`.
