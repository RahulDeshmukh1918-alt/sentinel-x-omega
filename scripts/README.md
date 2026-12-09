# scripts/

Command-line tools. Run every script from the **repository root**.

## Setup (`setup/`)

| Command | What it does |
|---|---|
| `python scripts/setup/init_db.py` | Create all database tables (safe to re-run) |
| `python scripts/setup/create_admin.py --email admin@example.com --name "Admin"` | Create a user or reset its password (`--role OPERATOR` / `VIEWER`) |
| `python scripts/setup/seed_demo.py` | Seed the seven demo cameras CAM-001…007 and their clips |
| `python scripts/setup/fetch_accident_classifier.py` | Download the team's accident classifier + DenseNet-201 weights into `ml/models/` |
| `python scripts/setup/fetch_real_clips.py` | Download three real CCTV accident clips into `data/sample_videos/` |
| `python scripts/setup/generate_sample_video.py` | Synthetic fire clip |
| `python scripts/setup/generate_accident_video.py` | Synthetic junction collision clip |
| `python scripts/setup/generate_hazard_videos.py` | Synthetic clips for the demo cameras (`--force` to regenerate) |

## Running

| Command | What it does |
|---|---|
| `python scripts/run_demo.py --no-db` | Run the full pipeline on the synthetic clip, in memory |
| `python scripts/run_demo.py --video clip.mp4` | Run it on your own footage and store results |
| `python scripts/run_demo.py --webcam 0 --max-frames 600` | Run it on a local webcam |
| `python scripts/eval_videos.py [files or folders]` | Run the pipeline offline over videos, one JSON line per video |
| `python scripts/readme.py [folder]` | List the folder READMEs or print one (see below) |

For HLS camera video the server needs ffmpeg: install it, set `FFMPEG_PATH`, or `pip install -r requirements-hls.txt`.

## Reading the folder READMEs

```bash
python scripts/readme.py            # list folders that have a README
python scripts/readme.py backend    # print backend/README.md
python scripts/readme.py all        # print every folder README
```
