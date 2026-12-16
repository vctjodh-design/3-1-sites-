#!/usr/bin/env python3
"""
setup_data.py - download, organise and validate open football (soccer) data
for training a multi-agent football simulation model.

Sources (licence verified at time of writing, see LICENSES below):
  * SkillCorner Open Data      MIT          -> data/raw/tracking/skillcorner/
  * Metrica Sports Sample Data (see note)   -> data/raw/tracking/metrica/
  * IDSSE (TRACAB + DFL)       CC BY 4.0    -> data/raw/tracking/idsse/
  * StatsBomb Open Data        custom, non-commercial research, attribution
                                            -> data/raw/events/statsbomb/
  * FIFA 23 / EA FC attributes MIT (HF)     -> data/raw/player_profiles/fifa23/
  * openfootball football.json CC0          -> data/raw/player_profiles/results/openfootball/
  * football-data.co.uk        free w/ attribution, no commercial redistribution
                                            -> data/raw/player_profiles/results/football-data-co-uk/

Usage
  python3 scripts/setup_data.py all          # download + validate + manifest
  python3 scripts/setup_data.py download
  python3 scripts/setup_data.py validate
  python3 scripts/setup_data.py manifest

Env overrides (keep the download small):
  SKC_TRACKING_MATCHES   how many SkillCorner tracking .jsonl files (default 1, ~90 MB each)
  IDSSE_TRACKING_MATCHES how many IDSSE TRACAB position .xml files (default 1, ~400 MB each)
  STATSBOMB_MATCHES      how many StatsBomb matches to pull events/lineups/360 for (default 24)
"""

from __future__ import annotations

import argparse
import csv
import hashlib
import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parents[1]
DATA = ROOT / "data"
RAW = DATA / "raw"
TRACKING = RAW / "tracking"
EVENTS = RAW / "events"
PROFILES = RAW / "player_profiles"
PROCESSED = DATA / "processed"

SKC_DIR = TRACKING / "skillcorner"
METRICA_DIR = TRACKING / "metrica"
IDSSE_DIR = TRACKING / "idsse"
SB_DIR = EVENTS / "statsbomb"
FIFA_DIR = PROFILES / "fifa23"
RESULTS_DIR = PROFILES / "results"

SKC_TRACKING_MATCHES = int(os.environ.get("SKC_TRACKING_MATCHES", "1"))
IDSSE_TRACKING_MATCHES = int(os.environ.get("IDSSE_TRACKING_MATCHES", "1"))
STATSBOMB_MATCHES = int(os.environ.get("STATSBOMB_MATCHES", "24"))

# StatsBomb competitions pulled in full for match metadata; events only for the
# first STATSBOMB_MATCHES matches overall (the repo is ~7.6 GB, we take a slice).
STATSBOMB_COMPS = [
    (43, 106, "FIFA World Cup 2022"),
    (55, 43, "UEFA Euro 2020"),
]

LICENSES = {
    "skillcorner": {
        "license": "MIT",
        "attribution": "SkillCorner / PySport Open Data (github.com/SkillCorner/opendata)",
        "terms": "Free for commercial and research use with copyright notice retained.",
    },
    "metrica": {
        "license": "No formal licence file; published for the analytics community",
        "attribution": "Metrica Sports sample data (github.com/metrica-sports/sample-data)",
        "terms": "Use responsibly; acknowledge the source in public work. Not an OSI licence - treat as research-only.",
    },
    "idsse": {
        "license": "CC BY 4.0",
        "attribution": "Bassek, Rein, Weber & Memmert (2025), Scientific Data 12:195, doi:10.1038/s41597-025-04505-y; data (c) DFL / Sportec Solutions, distributed by German Sport University Cologne",
        "terms": "Free to share and adapt with attribution.",
    },
    "statsbomb": {
        "license": "StatsBomb Public Data User Agreement (research, no redistribution/resale)",
        "attribution": "StatsBomb (statsbomb.com), github.com/hudl/open-data",
        "terms": "Research/analysis only. Do not redistribute the data, do not commercially exploit it, credit StatsBomb and use their logo in published work.",
    },
    "sofifa": {
        "license": "GPL-3.0 (SoFIFA 2024 card) / MIT (cyrus-spc card)",
        "attribution": "SoFIFA-style EA FC player attribute tables: huggingface.co/datasets/jmacd867/SoFifa-Dataset-2024 and huggingface.co/datasets/cyrus-spc/Fifa_Players",
        "terms": "Open licences on the dataset cards. Attribute values are EA Sports game data scraped from SoFIFA; used here as a player-attribute proxy, not as official EA data.",
    },
    "openfootball": {
        "license": "CC0 1.0 (public domain)",
        "attribution": "openfootball/football.json (github.com/openfootball)",
        "terms": "No restrictions.",
    },
    "footballdata": {
        "license": "Free to use; attribution to football-data.co.uk required",
        "attribution": "football-data.co.uk",
        "terms": "Free for personal and research use. Do not redistribute the data commercially; link back to the site.",
    },
}

MANIFEST_PATH = PROCESSED / "manifest.json"
INVENTORY_PATH = PROCESSED / "inventory.csv"


# --------------------------------------------------------------------------- #
# helpers
# --------------------------------------------------------------------------- #
def log(msg: str = "") -> None:
    print(msg, flush=True)


def ensure_dirs() -> None:
    for d in (TRACKING, EVENTS, PROFILES, PROCESSED, SKC_DIR, METRICA_DIR, IDSSE_DIR, SB_DIR, FIFA_DIR, RESULTS_DIR):
        d.mkdir(parents=True, exist_ok=True)


def human(n: float) -> str:
    for unit in ("B", "KB", "MB", "GB"):
        if n < 1024 or unit == "GB":
            return f"{n:.1f} {unit}" if unit != "B" else f"{int(n)} B"
        n /= 1024.0
    return f"{n:.1f} GB"


def http_download(url: str, dest: Path, max_bytes: int | None = None, retries: int = 3) -> Path | None:
    """Stream a URL to dest. Skips if dest already has the advertised size."""
    dest.parent.mkdir(parents=True, exist_ok=True)
    req = Request(url, headers={"User-Agent": "football-open-data-setup/1.0"})
    for attempt in range(1, retries + 1):
        try:
            with urlopen(req, timeout=60) as resp:
                total = int(resp.headers.get("Content-Length") or 0)
                if max_bytes and total and total > max_bytes:
                    log(f"    skip (too large: {human(total)} > cap {human(max_bytes)}): {dest.name}")
                    return None
                if dest.exists() and total and dest.stat().st_size == total:
                    log(f"    ok   (cached {human(total)}): {dest.name}")
                    return dest
                tmp = dest.with_suffix(dest.suffix + ".part")
                got = 0
                with open(tmp, "wb") as fh:
                    while True:
                        chunk = resp.read(1 << 20)
                        if not chunk:
                            break
                        fh.write(chunk)
                        got += len(chunk)
                        if max_bytes and got > max_bytes:
                            raise ValueError(f"exceeds cap {human(max_bytes)}")
                tmp.replace(dest)
                log(f"    get  {human(got):>10}  {dest.name}")
                return dest
        except (HTTPError, URLError, ValueError, TimeoutError) as exc:
            log(f"    warn {dest.name}: {type(exc).__name__} {exc} (attempt {attempt}/{retries})")
            if dest.with_suffix(dest.suffix + ".part").exists():
                dest.with_suffix(dest.suffix + ".part").unlink()
            if attempt == retries:
                return None
            time.sleep(2 * attempt)
    return None


def git_clone(url: str, dest: Path, sparse: list[str] | None = None, lfs_skip: bool = True) -> bool:
    if dest.exists() and any(dest.iterdir()):
        log(f"    ok   (cached clone): {dest.name}")
        return True
    dest.parent.mkdir(parents=True, exist_ok=True)
    env = dict(os.environ)
    if lfs_skip:
        env["GIT_LFS_SKIP_SMUDGE"] = "1"
    cmd = ["git", "clone", "--depth", "1"]
    if sparse:
        cmd += ["--filter=blob:none", "--sparse"]
    cmd += [url, str(dest)]
    log(f"    git {' '.join(cmd[1:4])} -> {dest.name}")
    if subprocess.call(cmd, env=env) != 0:
        return False
    if sparse:
        subprocess.check_call(["git", "-C", str(dest), "sparse-checkout", "set", *sparse], env=env)
    return True


def tree_of(path: Path, pattern: str = "**/*") -> list[Path]:
    return sorted(p for p in path.glob(pattern) if p.is_file())


def du(path: Path) -> int:
    return sum(p.stat().st_size for p in path.rglob("*") if p.is_file())


# --------------------------------------------------------------------------- #
# 1. SkillCorner - A-League broadcast tracking (MIT)
# --------------------------------------------------------------------------- #
def download_skillcorner() -> None:
    log("\n[1/6] SkillCorner Open Data (MIT)")
    repo = "https://raw.githubusercontent.com/SkillCorner/opendata/master"
    base = SKC_DIR / "data"
    base.mkdir(parents=True, exist_ok=True)

    for rel in ("README.md", "LICENSE", "data/matches.json"):
        http_download(f"{repo}/{rel}", SKC_DIR / rel)

    for name in (
        "aus1league_obraggregates_20242025.csv",
        "aus1league_passingaggregates_20242025.csv",
        "aus1league_physicalaggregates_20242025.csv",
    ):
        http_download(f"{repo}/data/aggregates/{name}", base / "aggregates" / name)

    matches_file = base / "matches.json"
    if not matches_file.exists():
        log("    warn no matches.json, cannot enumerate matches")
        return
    matches = json.loads(matches_file.read_text())
    ids = [str(m["id"]) for m in matches] if isinstance(matches, list) else []
    log(f"    matches listed: {len(ids)}")

    for i, mid in enumerate(ids):
        mdir = base / "matches" / mid
        for suffix in ("match.json", "dynamic_events.csv", "phases_of_play.csv"):
            http_download(f"{repo}/data/matches/{mid}/{mid}_{suffix}", mdir / f"{mid}_{suffix}")
        if i < SKC_TRACKING_MATCHES:
            # tracking data lives in Git LFS -> served from media.githubusercontent.com
            http_download(
                f"https://media.githubusercontent.com/media/SkillCorner/opendata/master"
                f"/data/matches/{mid}/{mid}_tracking_extrapolated.jsonl",
                mdir / f"{mid}_tracking_extrapolated.jsonl",
            )
        else:
            log(f"    skip tracking for {mid} (SKC_TRACKING_MATCHES={SKC_TRACKING_MATCHES})")

    http_download(f"{repo}/data/bodypose/README.md", base / "bodypose" / "README.md")


# --------------------------------------------------------------------------- #
# 2. Metrica Sports - 3 anonymised matches, 25 Hz tracking + events
# --------------------------------------------------------------------------- #
def download_metrica() -> None:
    log("\n[2/6] Metrica Sports sample data")
    if git_clone("https://github.com/metrica-sports/sample-data.git", METRICA_DIR):
        log(f"    repo size {human(du(METRICA_DIR))}")


# --------------------------------------------------------------------------- #
# 3. IDSSE - TRACAB optical tracking + DFL events (CC BY 4.0)
# --------------------------------------------------------------------------- #
IDSSE_MATCHES = ["J03WMX", "J03WN1", "J03WOH", "J03WOY", "J03WPY", "J03WQQ", "J03WR9"]
IDSSE_COMP = {
    "J03WMX": "DFL-COM-000001",
    "J03WN1": "DFL-COM-000001",
}


def download_idsse() -> None:
    log("\n[3/6] IDSSE Bundesliga (CC BY 4.0)")
    hf = "https://huggingface.co/datasets/pysport/idsse-data/resolve/main"
    http_download(f"{hf}/README.md", IDSSE_DIR / "README.md")
    for i, mid in enumerate(IDSSE_MATCHES):
        comp = IDSSE_COMP.get(mid, "DFL-COM-000002")
        for kind, template in (
            ("meta", "DFL_02_01_matchinformation_{comp}_DFL-MAT-{mid}.xml"),
            ("events", "DFL_03_02_events_raw_{comp}_DFL-MAT-{mid}.xml"),
        ):
            name = template.format(comp=comp, mid=mid)
            http_download(f"{hf}/{name}", IDSSE_DIR / kind / name)
        if i < IDSSE_TRACKING_MATCHES:
            name = f"DFL_04_03_positions_raw_observed_{comp}_DFL-MAT-{mid}.xml"
            http_download(f"{hf}/{name}", IDSSE_DIR / "tracking" / name)
        else:
            log(f"    skip tracking for {mid} (IDSSE_TRACKING_MATCHES={IDSSE_TRACKING_MATCHES})")


# --------------------------------------------------------------------------- #
# 4. StatsBomb - events + lineups + 360 freeze frames
# --------------------------------------------------------------------------- #
def statsbomb_base() -> str | None:
    for org in ("hudl/open-data", "statsbomb/open-data"):
        url = f"https://raw.githubusercontent.com/{org}/master/data/competitions.json"
        if http_download(url, SB_DIR / "data" / "competitions.json"):
            return f"https://raw.githubusercontent.com/{org}/master/data"
    return None


def download_statsbomb() -> None:
    log("\n[4/6] StatsBomb Open Data (research licence)")
    http_download("https://raw.githubusercontent.com/hudl/open-data/master/LICENSE.pdf", SB_DIR / "LICENSE.pdf")
    base = statsbomb_base()
    if not base:
        log("    warn could not resolve StatsBomb raw base URL")
        return

    todo: list[str] = []
    for comp_id, season_id, label in STATSBOMB_COMPS:
        rel = f"matches/{comp_id}/{season_id}.json"
        dest = SB_DIR / "data" / rel
        if not http_download(f"{base}/{rel}", dest):
            continue
        try:
            matches = json.loads(dest.read_text())
        except json.JSONDecodeError:
            log(f"    warn malformed {rel}")
            continue
        log(f"    {label}: {len(matches)} matches")
        todo.extend(str(m["match_id"]) for m in matches)

    for mid in todo[:STATSBOMB_MATCHES]:
        for kind in ("events", "lineups", "three-sixty"):
            got = http_download(f"{base}/{kind}/{mid}.json", SB_DIR / "data" / kind / f"{mid}.json")
            if got is None and kind == "three-sixty":
                pass  # 360 coverage is partial by design
    log(f"    events downloaded for {min(len(todo), STATSBOMB_MATCHES)} of {len(todo)} listed matches")


# --------------------------------------------------------------------------- #
# 5. Player attributes + historical results
# --------------------------------------------------------------------------- #
def download_player_profiles() -> None:
    log("\n[5/6] Player attributes + historical results")
    # NOTE: jsulz/FIFA23 male_players.csv is a 5.6 GB / 20 M-row dump (all
    # editions concatenated), so it is deliberately not used. These two are
    # compact SoFIFA exports with pace, stamina, weak foot and work rates.
    http_download(
        "https://huggingface.co/datasets/jmacd867/SoFifa-Dataset-2024/resolve/main/all_fifa_players.csv",
        FIFA_DIR / "all_fifa_players.csv",
    )
    http_download(
        "https://huggingface.co/datasets/cyrus-spc/Fifa_Players/resolve/main/fifa_data.csv",
        FIFA_DIR / "fifa_data.csv",
    )

    of = "https://raw.githubusercontent.com/openfootball/football.json/master"
    http_download(f"{of}/LICENSE.md", RESULTS_DIR / "openfootball" / "LICENSE.md")
    leagues = ["en.1", "de.1", "es.1", "it.1", "fr.1"]
    seasons = ["2021-22", "2022-23", "2023-24", "2024-25", "2025-26", "2026-27"]
    for season in seasons:
        for lg in leagues:
            http_download(f"{of}/{season}/{lg}.json", RESULTS_DIR / "openfootball" / season / f"{lg}.json")

    fd = RESULTS_DIR / "football-data-co-uk"
    for season in ("2122", "2223", "2324", "2425", "2526"):
        for div in ("E0", "D1", "SP1", "I1", "F1"):
            http_download(f"https://www.football-data.co.uk/mmz4281/{season}/{div}.csv", fd / season / f"{div}.csv")


# --------------------------------------------------------------------------- #
# 6. Validation with kloppy
# --------------------------------------------------------------------------- #
def validate() -> dict:
    log("\n[6/6] kloppy validation")
    try:
        from kloppy import metrica, skillcorner, sportec, statsbomb
    except ImportError as exc:  # pragma: no cover
        log(f"    kloppy not installed ({exc}); run: pip install kloppy")
        return {"ok": False, "error": "kloppy missing"}

    report: dict = {"kloppy": __import__("kloppy").__version__, "checks": []}

    def cs_desc(ds) -> str:
        cs = ds.metadata.coordinate_system
        bits = [type(cs).__name__]
        for attr in ("pitch_length", "pitch_width", "unit"):
            val = getattr(cs, attr, None)
            if val is not None:
                bits.append(f"{attr}={val}")
        return " ".join(bits)

    def record(name: str, ok: bool, detail: dict) -> None:
        report["checks"].append({"check": name, "ok": ok, **detail})
        log(f"    {'PASS' if ok else 'FAIL'} {name}: {json.dumps(detail)[:300]}")

    # --- Metrica: 25 Hz tracking + matching event file --------------------- #
    g1 = METRICA_DIR / "data" / "Sample_Game_1"
    home, away = g1 / "Sample_Game_1_RawTrackingData_Home_Team.csv", g1 / "Sample_Game_1_RawTrackingData_Away_Team.csv"
    if home.exists() and away.exists():
        try:
            ds = metrica.load_tracking_csv(home_data=str(home), away_data=str(away))
            df = ds.to_df()  # one row per frame, wide: <team>_<shirt>_x/_y/_d/_s + ball_x/_y
            with home.open(encoding="utf-8", errors="replace") as fh:
                raw_lines = max(sum(1 for _ in fh) - 3, 0)  # 3 header rows
            player_cols = [c for c in df.columns if c.endswith("_x") and c != "ball_x"]
            xy_cols = player_cols + ["ball_x", "ball_y"]
            na_share = float(df[xy_cols].isna().to_numpy().mean()) if xy_cols else 1.0
            ts_series = df["timestamp"]
            ts = (
                ts_series.dt.total_seconds().to_numpy()
                if hasattr(ts_series, "dt")
                else ts_series.to_numpy().astype(float)
            )
            step = sorted({round(float(ts[i + 1] - ts[i]), 5) for i in range(min(2000, len(ts) - 1))})
            fps = round(1.0 / step[0], 2) if step and step[0] > 0 else None
            periods = int(getattr(ds.metadata, "periods", []).__len__() or 0)
            record(
                "metrica/tracking game1",
                len(df) > 1000 and na_share < 0.4 and bool(fps),
                {
                    "provider": str(ds.metadata.provider),
                    "pitch_units": [ds.metadata.pitch_dimensions.x_dim.max, ds.metadata.pitch_dimensions.y_dim.max],
                    "coordinate_system": cs_desc(ds),
                    "frames": len(df),
                    "raw_home_tracking_frames": raw_lines,
                    "fps": fps,
                    "periods": periods,
                    "players": len(ds.metadata.teams[0].players) + len(ds.metadata.teams[1].players),
                    "player_columns": len(player_cols),
                    "share_missing_xy": round(na_share, 4),
                    "missing_xy_note": "raw broadcast/venue frames leave off-camera players blank; ~20% empty cells is normal for Metrica game 1",
                    "time_first_last_s": [round(float(ts[0]), 2), round(float(ts[-1]), 2)] if len(ts) else None,
                    "player_id_sample": [str(p.player_id) for p in ds.metadata.teams[0].players[:3]],
                    "ball_xy_first": [round(float(df["ball_x"].iloc[0]), 3), round(float(df["ball_y"].iloc[0]), 3)],
                },
            )
        except Exception as exc:
            record("metrica/tracking game1", False, {"error": f"{type(exc).__name__}: {exc}"})
    else:
        record("metrica/tracking game1", False, {"error": "files missing"})

    ev_csv = g1 / "Sample_Game_1_RawEventsData.csv"
    if ev_csv.exists():
        try:
            with ev_csv.open(newline="", encoding="utf-8", errors="replace") as fh:
                reader = csv.DictReader(fh)
                cols = reader.fieldnames or []
                n_ev = sum(1 for _ in reader)
            record(
                "metrica/events game1 (header check)",
                n_ev > 100 and {"Team", "Type", "Start X", "Start Y"} <= set(cols),
                {"events": n_ev, "columns": cols[:8], "note": "kloppy needs a metadata xml for Metrica CSV events; game 3 ships one"},
            )
        except Exception as exc:
            record("metrica/events game1", False, {"error": f"{type(exc).__name__}: {exc}"})

    g3_meta = METRICA_DIR / "data" / "Sample_Game_3" / "Sample_Game_3_metadata.xml"
    g3_ev = METRICA_DIR / "data" / "Sample_Game_3" / "Sample_Game_3_events.json"
    if g3_meta.exists() and g3_ev.exists():
        try:
            ed = metrica.load_event(event_data=str(g3_ev), meta_data=str(g3_meta))
            record(
                "metrica/events game3 (kloppy)",
                len(ed.events) > 100,
                {"events": len(ed.events), "coordinate_system": cs_desc(ed),
                 "first_type": str(ed.events[0].event_type)},
            )
        except Exception as exc:
            record("metrica/events game3 (kloppy)", False, {"error": f"{type(exc).__name__}: {exc}"})

    # --- StatsBomb: events + 360 freeze frames ----------------------------- #
    ev_dir = SB_DIR / "data" / "events"
    ev_files = sorted(ev_dir.glob("*.json")) if ev_dir.exists() else []
    if ev_files:
        mid = ev_files[0].stem
        lineup = SB_DIR / "data" / "lineups" / f"{mid}.json"
        three = SB_DIR / "data" / "three-sixty" / f"{mid}.json"
        try:
            ds = statsbomb.load(
                event_data=str(ev_files[0]),
                lineup_data=str(lineup),
                three_sixty_data=str(three) if three.exists() else None,
            )
            with360 = sum(1 for e in ds.events if getattr(e, "raw_event", {}).get("shot") or getattr(e, "raw_event", {}).get("pass"))
            record(
                "statsbomb/events",
                len(ds.events) > 500,
                {
                    "match_id": mid,
                    "events": len(ds.events),
                    "pitch": [ds.metadata.pitch_dimensions.x_dim.max, ds.metadata.pitch_dimensions.y_dim.max],
                    "coordinate_system": cs_desc(ds),
                    "players": len(ds.metadata.teams[0].players) + len(ds.metadata.teams[1].players),
                    "has_360_frames": three.exists(),
                    "sample_event_types": sorted({str(e.event_type) for e in ds.events})[:6],
                    "pass_or_shot_events": with360,
                },
            )
        except Exception as exc:
            record("statsbomb/events", False, {"error": f"{type(exc).__name__}: {exc}"})

    # --- IDSSE: DFL events (+ TRACAB positions if fetched) ----------------- #
    meta_dir, id_ev = IDSSE_DIR / "meta", IDSSE_DIR / "events"
    trk_dir = IDSSE_DIR / "tracking"
    if meta_dir.exists() and id_ev.exists():
        evs = sorted(id_ev.glob("*.xml"))
        metas = {p.name.split("DFL-MAT-")[-1].split(".")[0]: p for p in meta_dir.glob("*.xml")}
        for ev in evs[:1]:
            mid = ev.name.split("DFL-MAT-")[-1].split(".")[0]
            meta = metas.get(mid)
            try:
                ds = sportec.load_event(event_data=str(ev), meta_data=str(meta))
                record(
                    "idsse/events",
                    len(ds.events) > 500,
                    {
                        "match_id": mid,
                        "events": len(ds.events),
                        "pitch": [ds.metadata.pitch_dimensions.x_dim.max, ds.metadata.pitch_dimensions.y_dim.max],
                        "coordinate_system": cs_desc(ds),
                        "players": len(ds.metadata.teams[0].players) + len(ds.metadata.teams[1].players),
                    },
                )
            except Exception as exc:
                record("idsse/events", False, {"error": f"{type(exc).__name__}: {exc}"})
        trk = sorted(trk_dir.glob("*.xml")) if trk_dir.exists() else []
        if trk:
            mid = trk[0].name.split("DFL-MAT-")[-1].split(".")[0]
            try:
                ds = sportec.load_tracking(meta_data=str(metas[mid]), raw_data=str(trk[0]), sample_rate=0.05)
                record(
                    "idsse/tracking (sampled 1.25 Hz)",
                    len(ds.frames) > 100,
                    {
                        "match_id": mid,
                        "sampled_frames": len(ds.frames),
                        "coordinate_system": cs_desc(ds),
                        "pitch": [ds.metadata.pitch_dimensions.x_dim.max, ds.metadata.pitch_dimensions.y_dim.max],
                        "players": len(ds.metadata.teams[0].players) + len(ds.metadata.teams[1].players),
                    },
                )
            except Exception as exc:
                record("idsse/tracking", False, {"error": f"{type(exc).__name__}: {exc}"})

    # --- SkillCorner: broadcast tracking jsonl (structural, streamed) ------ #
    skc_trk = sorted((SKC_DIR / "data" / "matches").glob("*/*_tracking_extrapolated.jsonl"))
    if skc_trk:
        trk = skc_trk[0]
        meta = trk.with_name(trk.name.replace("_tracking_extrapolated.jsonl", "_match.json"))
        try:
            parsed = 0
            sample = None
            last = None
            with trk.open(encoding="utf-8", errors="replace") as fh:
                for line in fh:
                    if not line.strip():
                        continue
                    obj = json.loads(line)
                    parsed += 1
                    last = obj
                    if sample is None and obj.get("player_data"):
                        sample = obj
                        break
            if sample is None:
                raise RuntimeError("no frame with tracked players")
            meta_json = json.loads(meta.read_text()) if meta.exists() else {}
            players = sample.get("player_data") or []
            rec = players[0]
            ball = sample.get("ball_data") or {}
            record(
                "skillcorner/tracking (streamed jsonl)",
                bool(players) and rec.get("x") is not None and ball.get("x") is not None,
                {
                    "match_id": trk.name.split("_")[0],
                    "frames_scanned_until_first_tracked": parsed,
                    "first_tracked_frame": sample.get("frame"),
                    "first_tracked_timestamp": sample.get("timestamp"),
                    "period": sample.get("period"),
                    "players_in_frame": len(players),
                    "player_id_sample": rec.get("player_id"),
                    "player_xy_m": [rec.get("x"), rec.get("y")],
                    "ball_xyz_m": [ball.get("x"), ball.get("y"), ball.get("z")],
                    "pitch_m": [meta_json.get("pitch_length"), meta_json.get("pitch_width")],
                    "note": "coordinates are metres, origin at pitch centre; kloppy.skillcorner.load consumes the same meta+jsonl pair",
                },
            )
        except Exception as exc:
            record("skillcorner/tracking", False, {"error": f"{type(exc).__name__}: {exc}"})

    report["ok"] = all(c["ok"] for c in report["checks"]) if report["checks"] else False
    (PROCESSED / "validation.json").write_text(json.dumps(report, indent=2))
    log(f"    -> {PROCESSED / 'validation.json'}")
    return report


# --------------------------------------------------------------------------- #
# manifest
# --------------------------------------------------------------------------- #
def count_json_matches(path: Path) -> int:
    try:
        data = json.loads(path.read_text())
    except Exception:
        return 0
    return len(data.get("matches", [])) if isinstance(data, dict) else 0


def build_manifest() -> dict:
    log("\n[manifest]")
    entries: list[dict] = []

    def add(name, category, path, source, lic, fmt, matches, notes=""):
        if not path.exists():
            return
        entries.append(
            {
                "name": name,
                "category": category,
                "local_path": str(path.relative_to(ROOT)),
                "source": source,
                "format": fmt,
                "matches": matches,
                "files": len(tree_of(path)),
                "size_bytes": du(path),
                "size_human": human(du(path)),
                "license": LICENSES[lic]["license"],
                "attribution": LICENSES[lic]["attribution"],
                "terms": LICENSES[lic]["terms"],
                "notes": notes,
            }
        )

    skc_matches = sorted((SKC_DIR / "data" / "matches").glob("*")) if (SKC_DIR / "data" / "matches").exists() else []
    skc_trk = len(list((SKC_DIR / "data" / "matches").glob("*/*_tracking_extrapolated.jsonl")))
    add(
        "SkillCorner Open Data (A-League 2024/25)",
        "tracking",
        SKC_DIR / "data",
        "https://github.com/SkillCorner/opendata",
        "skillcorner",
        "JSONL (10 fps broadcast tracking) + CSV (dynamic events, phases of play) + JSON",
        len(skc_matches),
        f"{len(skc_matches)} matches of dynamic events/phases; {skc_trk} with full tracking jsonl (rest skipped as LFS-heavy)",
    )

    add("Metrica Sports Sample Data", "tracking", METRICA_DIR / "data",
        "https://github.com/metrica-sports/sample-data", "metrica",
        "CSV (25 Hz x/y), EPTS TXT+XML (game 3), CSV/JSON events", 3,
        "Anonymised teams/players. Pitch 105x68 m, normalised 0-1 coordinates.")

    idsse_ev = len(list((IDSSE_DIR / "events").glob("*.xml"))) if (IDSSE_DIR / "events").exists() else 0
    idsse_trk = len(list((IDSSE_DIR / "tracking").glob("*.xml"))) if (IDSSE_DIR / "tracking").exists() else 0
    add("IDSSE Bundesliga (TRACAB + DFL)", "tracking", IDSSE_DIR,
        "https://github.com/spoho-datascience/idsse-data (data: huggingface.co/datasets/pysport/idsse-data)",
        "idsse", "XML (DFL catalogue: match info, raw events, 25 Hz positions)",
        idsse_ev, f"{idsse_ev} matches with events+meta; {idsse_trk} with raw 25 Hz position stream (others skipped, ~400 MB each)")

    sb_events = len(list((SB_DIR / "data" / "events").glob("*.json"))) if (SB_DIR / "data").exists() else 0
    sb_360 = len(list((SB_DIR / "data" / "three-sixty").glob("*.json"))) if (SB_DIR / "data").exists() else 0
    add("StatsBomb Open Data", "events", SB_DIR / "data",
        "https://github.com/hudl/open-data", "statsbomb",
        "JSON (events, lineups, 360 freeze frames)", sb_events,
        f"{sb_events} matches with events/lineups, {sb_360} with 360 freeze frames; competitions: "
        + ", ".join(label for _, _, label in STATSBOMB_COMPS))

    fifa_rows = 0
    fifa_files = []
    for p in (FIFA_DIR / "all_fifa_players.csv", FIFA_DIR / "fifa_data.csv"):
        if p.exists():
            fifa_files.append(p.name)
            with p.open(newline="", encoding="utf-8", errors="replace") as fh:
                fifa_rows += max(sum(1 for _ in fh) - 1, 0)
    add("EA FC / FIFA player attributes", "player_profiles", FIFA_DIR,
        "https://huggingface.co/datasets/jmacd867/SoFifa-Dataset-2024 + /cyrus-spc/Fifa_Players", "sofifa",
        "CSV (pace, stamina, weak foot, work rates, positions)", fifa_rows,
        f"One row per player-version ({', '.join(fifa_files) or 'none'}); pin an edition via the version column.")

    of_dir = RESULTS_DIR / "openfootball"
    of_matches = sum(count_json_matches(p) for p in of_dir.rglob("*.json")) if of_dir.exists() else 0
    add("openfootball football.json results", "player_profiles", of_dir,
        "https://github.com/openfootball/football.json", "openfootball",
        "JSON fixtures/results (5 leagues x 6 seasons)", of_matches,
        "Public domain scores + fixtures, useful as simulation ground truth.")

    fd_dir = RESULTS_DIR / "football-data-co-uk"
    fd_rows = 0
    if fd_dir.exists():
        for p in fd_dir.rglob("*.csv"):
            with p.open(newline="", encoding="utf-8", errors="replace") as fh:
                fd_rows += max(sum(1 for _ in fh) - 1, 0)
    add("football-data.co.uk results + odds", "player_profiles", fd_dir,
        "https://www.football-data.co.uk/englandm.php", "footballdata",
        "CSV (results, shots, corners, cards, closing odds)", fd_rows,
        "~5 leagues x 5 seasons. Odds columns let you de-vig to fair probabilities.")

    total = sum(e["size_bytes"] for e in entries)
    manifest = {
        "generated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "root": str(ROOT),
        "data_root": str(DATA.relative_to(ROOT)),
        "layout": {
            "tracking": "data/raw/tracking/",
            "events": "data/raw/events/",
            "player_profiles": "data/raw/player_profiles/",
            "processed": "data/processed/",
        },
        "datasets": entries,
        "totals": {"datasets": len(entries), "size_bytes": total, "size_human": human(total)},
    }
    MANIFEST_PATH.write_text(json.dumps(manifest, indent=2))

    with INVENTORY_PATH.open("w", newline="") as fh:
        w = csv.writer(fh)
        w.writerow(["dataset", "category", "local_path", "format", "matches", "files", "size_mb", "license", "attribution"])
        for e in entries:
            w.writerow([e["name"], e["category"], e["local_path"], e["format"], e["matches"], e["files"],
                        round(e["size_bytes"] / 1e6, 2), e["license"], e["attribution"]])

    md = ["# Football open-data manifest", "", f"Generated {manifest['generated_at']} · total **{human(total)}**", "",
          "| Dataset | Local path | Matches / records | Format | Size | Licence |", "| --- | --- | --- | --- | --- | --- |"]
    for e in entries:
        md.append(f"| {e['name']} | `{e['local_path']}` | {e['matches']} | {e['format']} | {e['size_human']} | {e['license']} |")
    md += ["", "## Attribution requirements", ""]
    for e in entries:
        md += [f"**{e['name']}** — {e['attribution']}", "", f"- {e['terms']}", ""]
    (PROCESSED / "MANIFEST.md").write_text("\n".join(md))

    for e in entries:
        log(f"  {e['name']:<44} {e['matches']:>7} recs   {e['size_human']:>10}  {e['license']}")
    log(f"  {'TOTAL':<44} {'':>7}          {human(total):>10}")
    log(f"  -> {MANIFEST_PATH}\n  -> {INVENTORY_PATH}\n  -> {PROCESSED / 'MANIFEST.md'}")
    return manifest


# --------------------------------------------------------------------------- #
def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("command", choices=["all", "download", "validate", "manifest"], nargs="?", default="all")
    args = ap.parse_args()

    ensure_dirs()
    if args.command in ("all", "download"):
        download_skillcorner()
        download_metrica()
        download_idsse()
        download_statsbomb()
        download_player_profiles()
    if args.command in ("all", "validate"):
        rep = validate()
        if not rep.get("ok"):
            log("  validation reported failures - see data/processed/validation.json")
    if args.command in ("all", "manifest"):
        build_manifest()
    return 0


if __name__ == "__main__":
    sys.exit(main())
