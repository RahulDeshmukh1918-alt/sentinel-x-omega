"""Show the README of a project folder.

    python scripts/readme.py              # list folders that have a README
    python scripts/readme.py backend      # print backend/README.md
    python scripts/readme.py all          # print every folder README
"""
from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SKIP = {".git", ".venv", ".pytest_cache", ".idea", ".claude", "node_modules", "__pycache__"}


def folder_readmes() -> dict[str, Path]:
    found = {}
    for path in sorted(ROOT.rglob("README.md")):
        rel = path.relative_to(ROOT)
        if len(rel.parts) < 2 or any(part in SKIP for part in rel.parts):
            continue
        found[rel.parent.as_posix()] = path
    return found


def main(argv: list[str]) -> int:
    readmes = folder_readmes()
    if not argv:
        print("Folders with a README (python scripts/readme.py <folder>):\n")
        for name, path in readmes.items():
            first = next((ln.strip() for ln in path.read_text(encoding="utf-8").splitlines()
                          if ln.strip() and not ln.startswith(("#", "|"))), "")
            print(f"  {name:<14} {first[:80]}")
        print(f"\n  {'root':<14} the main README.md")
        return 0

    target = argv[0].rstrip("/")
    if target not in readmes and f"{target}." in readmes:  # "assets" -> "assets."
        target += "."
    if target == "root":
        print((ROOT / "README.md").read_text(encoding="utf-8"))
        return 0
    if target == "all":
        for name, path in readmes.items():
            print(f"\n{'=' * 80}\n{name}/README.md\n{'=' * 80}\n")
            print(path.read_text(encoding="utf-8"))
        return 0
    if target not in readmes:
        print(f"No README for '{argv[0]}'. Available: {', '.join(readmes)}, root, all", file=sys.stderr)
        return 1
    print(readmes[target].read_text(encoding="utf-8"))
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
