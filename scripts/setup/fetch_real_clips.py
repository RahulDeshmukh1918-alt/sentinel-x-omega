"""Install three real CCTV road-accident clips from the team's CCTVAccidentDetection repository and a
playlist that plays them back to back, for the "Highway Junction" demo camera (explicit setup step).

    python scripts/setup/fetch_real_clips.py                     # download (pinned commit, hash-checked)
    python scripts/setup/fetch_real_clips.py --from path/to/CCTVAccidentDetection/back_end   # local copy

Result: data/sample_videos/team_V4.mp4, team_V7.mp4, team_V10.mp4 and real_accidents.m3u (videos are
git-ignored). These are the three team clips the accident classifier confirmed in our measurement
(docs/testing); they are recorded footage played as a camera feed, not a live CCTV installation.
Then run scripts/setup/seed_demo.py (new databases) or point the camera at real_accidents.m3u.
"""
from __future__ import annotations

import argparse
import hashlib
import shutil
import sys
import tempfile
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

from backend.app.core.config import get_settings  # noqa: E402

REPO = "https://raw.githubusercontent.com/iamreubengm/CCTVAccidentDetection/87991eb2f9b87aee4287d14b44d2f498a945abd4/"
PLAYLIST = "real_accidents.m3u"
CLIPS = [  # (installed name, path in the team repository, sha256)
    ("team_V4.mp4", "back_end/working_vids/V4.mp4", "81b045dfdd40d5928adba855eeae4f47202955deebfd2250a15b458a59a4c1ba"),
    ("team_V7.mp4", "back_end/working_vids/V7.mp4", "9cab8e2194852d4f172e0bf52dbd61084151021ca335982db8140a95e32e7435"),
    ("team_V10.mp4", "back_end/not_working_vids/V10.mp4", "8fd9d093167551e01053452ce39fee9c8938b667ebda91d33f7b9c82e2f30b31"),
]


def _sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def installed(sample_dir: Path) -> bool:
    """True when the playlist and every clip are present with the expected hashes."""
    return (sample_dir / PLAYLIST).is_file() and all(
        (sample_dir / name).is_file() and _sha256(sample_dir / name) == digest for name, _, digest in CLIPS)


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--from", dest="source", type=Path,
                    help="local CCTVAccidentDetection back_end folder (contains working_vids/, not_working_vids/)")
    args = ap.parse_args(argv)
    dest_dir = get_settings().sample_video_path
    dest_dir.mkdir(parents=True, exist_ok=True)
    for name, repo_path, digest in CLIPS:
        dest = dest_dir / name
        if dest.is_file() and _sha256(dest) == digest:
            print(f"ok        {name} (already present, sha256 verified)")
            continue
        with tempfile.TemporaryDirectory() as tmp:
            tmp_file = Path(tmp) / name
            if args.source is not None:
                shutil.copyfile(args.source / Path(repo_path).relative_to("back_end"), tmp_file)
            else:
                print(f"download  {repo_path}")
                urllib.request.urlretrieve(REPO + repo_path, tmp_file)  # noqa: S310 - fixed https URL above
            got = _sha256(tmp_file)
            if got != digest:
                raise SystemExit(f"{name}: sha256 mismatch (expected {digest}, got {got}); not installed")
            shutil.move(str(tmp_file), dest)
        print(f"installed {name} (sha256 verified)")
    (dest_dir / PLAYLIST).write_text(
        "# Real CCTV road-accident clips from the team's CCTVAccidentDetection repository (@87991eb),\n"
        "# played back to back by the Highway Junction demo camera. Recorded footage, not a live feed.\n"
        + "".join(f"{name}\n" for name, _, _ in CLIPS), encoding="utf-8")
    print(f"wrote     {PLAYLIST}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
