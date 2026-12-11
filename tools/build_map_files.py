#!/usr/bin/env python3
"""Small, fast-loading map files made from the published district files (LightKeeper 2.2).

  python tools/build_map_files.py          # after build_aids.py and/or the places build

Writes into lightkeeper/data/:
  tiles/index.json            which half-degree tiles have places / dams, and how many
  tiles/p<row>_<col>.json     ramps, marinas, hotels and parks in one tile (0.5 x 0.5 degrees)
  tiles/d<row>_<col>.json     dams in one tile
  aids-map-D<id>.json         the 10 Light List fields the map and list use (the card loads the full file on tap)

The app loads only the tiles around the map view instead of a whole district file (up to 5 MB) on every pan.
Places that appear in two overlapping districts are written once. The district files stay as they are: offline
saves and older app versions still read them.
"""

from __future__ import annotations

import hashlib
import json
import math
from datetime import datetime, timezone
from pathlib import Path

DATA = Path(__file__).resolve().parent.parent / "lightkeeper" / "data"
TILES = DATA / "tiles"
TILE_DEG = 0.5
SLIM = ["objectid", "lightlistnumber", "aidname", "latitude", "longitude", "aid_type", "characteristics", "waterway",
        "district_id", "color"]


def write_json(path: Path, payload) -> bool:
    data = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    if path.exists() and hashlib.sha256(path.read_bytes()).digest() == hashlib.sha256(data).digest():
        return False
    path.write_bytes(data)
    return True


def tile_key(lat: float, lon: float) -> str:
    return f"{math.floor(lat / TILE_DEG)}_{math.floor(lon / TILE_DEG)}"


def build_tiles(manifest: dict, kind: str, prefix: str) -> tuple[dict[str, int], int]:
    tiles: dict[str, dict[str, dict]] = {}
    for entry in (manifest.get(kind) or {}).values():
        path = DATA / str(entry.get("file") or "")
        if not path.is_file():
            continue
        for rec in json.loads(path.read_text("utf-8")):
            try:
                lat, lon = float(rec["lat"]), float(rec["lon"])
            except (KeyError, TypeError, ValueError):
                continue
            tiles.setdefault(tile_key(lat, lon), {}).setdefault(str(rec.get("id")), rec)   # first copy wins
    changed = 0
    for key, recs in tiles.items():
        changed += write_json(TILES / f"{prefix}{key}.json", list(recs.values()))
    for old in TILES.glob(f"{prefix}*.json"):                       # a tile that emptied out
        if old.stem[len(prefix):] not in tiles:
            old.unlink()
            changed += 1
    return {k: len(v) for k, v in sorted(tiles.items())}, changed


def build_slim_aids(manifest: dict) -> int:
    changed = 0
    for path in sorted(DATA.glob("aids-D*.json")):
        table = json.loads(path.read_text("utf-8"))
        idx = [table["fields"].index(k) for k in SLIM]
        rows = [[row[i] for i in idx] for row in table["rows"]]
        did = table.get("district_id") or int(path.stem.split("-D")[1])
        out = {"district_id": did, "built_at": manifest.get("built_at", ""), "fields": SLIM, "count": len(rows), "rows": rows}
        changed += write_json(DATA / f"aids-map-D{did}.json", out)
    return changed


def main() -> int:
    manifest = json.loads((DATA / "manifest.json").read_text("utf-8"))
    TILES.mkdir(exist_ok=True)
    places, pc = build_tiles(manifest, "places", "p")
    dams, dc = build_tiles(manifest, "dams", "d")
    old = {}
    try:
        old = json.loads((TILES / "index.json").read_text("utf-8"))
    except (OSError, ValueError):
        pass
    # The version token changes only when a tile changed, so browsers keep their copies between identical builds.
    built = old.get("built_at") if not (pc or dc) and old.get("places") == places and old.get("dams") == dams else None
    built = built or datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")
    write_json(TILES / "index.json", {"built_at": built, "deg": TILE_DEG, "places": places, "dams": dams})
    ac = build_slim_aids(manifest)
    print(f"tiles: {len(places)} place tiles ({sum(places.values()):,} places), {len(dams)} dam tiles "
          f"({sum(dams.values()):,} dams), {pc + dc} files changed; slim aid files changed: {ac}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
