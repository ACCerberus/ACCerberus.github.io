#!/usr/bin/env python3
"""Water-temperature station list for LightKeeper (weekly, 2.2).

  python tools/build_wt_stations.py        # writes lightkeeper/data/wt-stations.json

Every USGS site that is active and reports water temperature (parameter 00010) in real time, with its river basin
(HUC8) and the water body named in the site name ("COLUMBIA RIVER AT ..." -> "columbia river"). The app picks a
reading from this list instead of searching USGS by area on every tap (7-40 s), and prefers a gauge on the same
river or lake, then the same basin, before plain distance. Sites that stopped reporting drop off the list weekly.

Output: {"built_at", "fields": [...], "rows": [[site, name, lat, lon, huc8, water, live], ...], "skipped_states": [...]}
(live: 1 if the site sent a reading in the last 12 hours when the list was built; the app tries those first.)
Also "noaa": [[id, name, lat, lon], ...], the NOAA tide stations that have a water-temperature sensor.
"""

from __future__ import annotations

import json
import re
import sys
import time
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

DATA = Path(__file__).resolve().parent.parent / "lightkeeper" / "data"
UA = "LightKeeper data build (cerberusac.dev/lightkeeper)"
SITE_URL = "https://waterservices.usgs.gov/nwis/site/"
IV_URL = "https://waterservices.usgs.gov/nwis/iv/"
REPORT_WINDOW = "PT12H"
STATES = ("al ak az ar ca co ct de dc fl ga hi id il in ia ks ky la me md ma mi mn ms mo mt ne nv nh nj nm ny nc nd "
          "oh ok or pa ri sc sd tn tx ut vt va wa wv wi wy pr vi gu mp").split()
# Where a site name says which water it is on: text before these words is the water body.
SPLIT = re.compile(r"\s(?:AT|NEAR|NR|ABOVE|ABV|AB|BELOW|BLW|BL|@|BTWN|BETWEEN|IN|ON|OFF|TO)\s|,")
ABBREV = {"R": "RIVER", "RV": "RIVER", "CR": "CREEK", "C": "CREEK", "CK": "CREEK", "RES": "RESERVOIR",
          "L": "LAKE", "LK": "LAKE", "TRIB": "TRIBUTARY", "N": "NORTH", "S": "SOUTH", "E": "EAST", "W": "WEST",
          "NF": "NORTH FORK", "SF": "SOUTH FORK", "MF": "MIDDLE FORK", "EF": "EAST FORK", "WF": "WEST FORK",
          "FK": "FORK", "BR": "BRANCH", "CHAN": "CHANNEL", "HBR": "HARBOR", "BY": "BAYOU"}
WATER_WORDS = re.compile(r"\b(RIVER|CREEK|LAKE|RESERVOIR|BAY|SOUND|CHANNEL|HARBOR|BAYOU|CANAL|SLOUGH|INLET|STRAIT|"
                         r"ESTUARY|POND|FORK|BRANCH|RUN|BROOK|KILL|WATERWAY|PASS|LAGOON|COVE|SPRINGS?)\b")


def water_name(station: str) -> str:
    head = SPLIT.split(station.upper(), maxsplit=1)[0]
    words = [ABBREV.get(w.strip("."), w.strip(".")) for w in head.split()]
    text = " ".join(words).strip()
    return text.lower() if WATER_WORDS.search(text) else ""


def get_text(url: str, params: dict) -> str | None:
    req = urllib.request.Request(f"{url}?{urllib.parse.urlencode(params)}", headers={"User-Agent": UA})
    for attempt in range(3):
        try:
            with urllib.request.urlopen(req, timeout=90) as resp:
                return resp.read().decode("utf-8", "replace")
        except urllib.error.HTTPError as exc:
            if exc.code == 404:          # nothing for this state
                return ""
            if attempt == 2:
                raise
        except Exception:                # noqa: BLE001 - retried, then reported by the caller
            if attempt == 2:
                raise
        time.sleep(5)
    return None


def reporting_sites(state: str) -> set[str]:
    """Sites that sent a water temperature in the last REPORT_WINDOW (listed sites can be down for months)."""
    text = get_text(IV_URL, {"format": "rdb", "stateCd": state, "parameterCd": "00010", "period": REPORT_WINDOW,
                             "siteStatus": "active"}) or ""
    return {ln.split("\t")[1] for ln in text.splitlines() if ln.startswith("USGS\t")}


def fetch_state(state: str) -> list[list]:
    q = urllib.parse.urlencode({"format": "rdb", "stateCd": state, "parameterCd": "00010", "siteStatus": "active",
                                "hasDataTypeCd": "iv"})
    req = urllib.request.Request(f"{SITE_URL}?{q}", headers={"User-Agent": UA})
    for attempt in range(3):
        try:
            with urllib.request.urlopen(req, timeout=60) as resp:
                text = resp.read().decode("utf-8", "replace")
            break
        except urllib.error.HTTPError as exc:
            if exc.code == 404:          # no such sites in this state
                return []
            if attempt == 2:
                raise
        except Exception:                # noqa: BLE001 - retried, then reported by the caller
            if attempt == 2:
                raise
        time.sleep(5)
    lines = [ln for ln in text.splitlines() if ln and not ln.startswith("#")]
    if len(lines) < 3:
        return []
    cols = lines[0].split("\t")
    rows = []
    for ln in lines[2:]:
        r = dict(zip(cols, ln.split("\t")))
        try:
            lat, lon = round(float(r["dec_lat_va"]), 5), round(float(r["dec_long_va"]), 5)
        except (KeyError, ValueError):
            continue
        name = r.get("station_nm", "").strip()
        rows.append([r["site_no"], name, lat, lon, (r.get("huc_cd") or "")[:8], water_name(name)])
    return rows


NOAA_MDAPI = "https://api.tidesandcurrents.noaa.gov/mdapi/prod/webapi/stations.json"


def noaa_temp_stations() -> list[list]:
    """NOAA CO-OPS stations with a water-temperature sensor (~240): [id, name, lat, lon]. Most tide stations only
    have predictions, so asking the nearest tide stations often finds no thermometer at all."""
    data = json.loads(get_text(NOAA_MDAPI, {"type": "watertemp"}) or "{}")
    out = []
    for st in data.get("stations") or []:
        try:
            out.append([str(st["id"]), st.get("name", ""), round(float(st["lat"]), 5), round(float(st["lng"]), 5)])
        except (KeyError, TypeError, ValueError):
            continue
    return sorted(out)


def add_noaa(payload: dict, previous: dict) -> None:
    try:
        payload["noaa"] = noaa_temp_stations()
    except Exception as exc:  # noqa: BLE001
        print(f"  NOAA water-temperature stations unavailable ({exc}); keeping the previous list")
        payload["noaa"] = previous.get("noaa") or []


def main() -> int:
    if sys.argv[1:] == ["--noaa-only"]:          # refresh just the NOAA list in the existing file
        out = DATA / "wt-stations.json"
        payload = json.loads(out.read_text("utf-8"))
        add_noaa(payload, payload)
        out.write_text(json.dumps(payload, ensure_ascii=False, separators=(",", ":")), "utf-8")
        print(f"wt-stations.json: {len(payload['noaa'])} NOAA water-temperature stations")
        return 0
    rows: dict[str, list] = {}
    skipped = []
    for st in STATES:
        try:
            listed = fetch_state(st)
            live = reporting_sites(st) if listed else set()
            for row in listed:
                rows.setdefault(row[0], row + [1 if row[0] in live else 0])
        except Exception as exc:  # noqa: BLE001
            print(f"  {st}: {exc}")
            skipped.append(st)
    out = DATA / "wt-stations.json"
    if len(rows) < 500:
        print(f"Only {len(rows)} sites: USGS looks unavailable; keeping the previous file.")
        return 1 if not out.exists() else 0
    payload = {"built_at": datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z"),
               "fields": ["site", "name", "lat", "lon", "huc8", "water", "live"], "rows": sorted(rows.values()),
               "skipped_states": skipped}
    previous = {}
    try:
        previous = json.loads(out.read_text("utf-8"))
    except (OSError, ValueError):
        pass
    add_noaa(payload, previous)
    out.write_text(json.dumps(payload, ensure_ascii=False, separators=(",", ":")), "utf-8")
    named = sum(1 for r in rows.values() if r[5])
    live = sum(1 for r in rows.values() if r[6])
    print(f"wt-stations.json: {len(rows):,} USGS water-temperature sites, {live:,} reporting in the last 12 h "
          f"({named:,} with a water body name)"
          + (f"; skipped {', '.join(skipped)}" if skipped else ""))
    return 0


if __name__ == "__main__":
    sys.exit(main())
