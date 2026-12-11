#!/usr/bin/env python3
"""Great Lakes surface water temperature from satellites (NOAA GLERL GLSEA), daily, for LightKeeper 2.2.

  python tools/build_glsea.py              # writes lightkeeper/data/glsea.json

GLSEA is NOAA's daily satellite analysis of Great Lakes surface temperature (~1.4 km grid). Its server doesn't let
web pages read it directly, so this job keeps a thinned copy (every STRIDE-th cell, about 8 km) for the app. The
app uses it on the open lakes where no gauge or buoy is close, labeled as a satellite estimate.

Output: {"time", "source", "lat0", "lon0", "dlat", "dlon", "rows", "cols", "t10": [deg C x 10 or null, row-major]}
"""

from __future__ import annotations

import json
import sys
import urllib.request
from pathlib import Path

DATA = Path(__file__).resolve().parent.parent / "lightkeeper" / "data"
UA = "LightKeeper data build (cerberusac.dev/lightkeeper)"
DATASET = "https://apps.glerl.noaa.gov/erddap/griddap/GLSEA_ACSPO_GCS"
STRIDE = 6


def main() -> int:
    url = f"{DATASET}.json?sst%5B(last)%5D%5B(38.87):{STRIDE}:(50.61)%5D%5B(-92.42):{STRIDE}:(-75.88)%5D"
    req = urllib.request.Request(url, headers={"User-Agent": UA})
    try:
        with urllib.request.urlopen(req, timeout=120) as resp:
            table = json.load(resp)["table"]
    except Exception as exc:  # noqa: BLE001
        print(f"GLSEA unavailable ({exc}); keeping the previous file")
        return 0
    rows = table["rows"]
    lats = sorted({r[1] for r in rows})
    lons = sorted({r[2] for r in rows})
    li = {v: i for i, v in enumerate(lats)}
    lo = {v: i for i, v in enumerate(lons)}
    grid: list = [None] * (len(lats) * len(lons))
    when = rows[0][0] if rows else ""
    for t, lat, lon, sst in rows:
        if sst is not None and -2 < sst < 35:
            grid[li[lat] * len(lons) + lo[lon]] = round(sst * 10)
    have = sum(v is not None for v in grid)
    if have < 500:
        print(f"GLSEA answered with only {have} lake cells; keeping the previous file")
        return 0
    out = {"time": when, "source": "NOAA GLERL GLSEA (satellite)", "lat0": lats[0], "lon0": lons[0],
           "dlat": (lats[-1] - lats[0]) / (len(lats) - 1), "dlon": (lons[-1] - lons[0]) / (len(lons) - 1),
           "rows": len(lats), "cols": len(lons), "t10": grid}
    (DATA / "glsea.json").write_text(json.dumps(out, separators=(",", ":")), "utf-8")
    print(f"glsea.json: {have:,} lake cells for {when}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
