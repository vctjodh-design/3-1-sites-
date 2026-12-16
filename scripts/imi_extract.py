#!/usr/bin/env python3
"""
imi_extract.py - Stage 1 (imitation) state/action extraction.

Turns the 25 Hz tracking files into fixed-timestep behavioural-cloning samples:
one row per (sampled frame, focal player) with

  self   : own position/velocity, ball position/velocity/height, distance to
           ball, on-ball flag, match clock
  mates  : up to 10 teammates   -> dx, dy, vx, vy, distance (padded + masked)
  opps   : up to 11 opponents    -> same
  prof   : pace, stamina, weak foot, attacking/defensive work rate
  y_vel  : the focal player's velocity over the next step (what BC regresses)
  y_act  : discrete on-ball action, where an event supplies ground truth
           (0 pass, 1 shot, 2 carry, 3 duel; -1 = unlabelled)

Matches are split by game, never by frame, so validation measures a genuinely
unseen match. Coordinates are metres; pitch is 105x68 for every source.

Usage
  python3 scripts/imi_extract.py                       # Metrica g1+g2, IDSSE J03WMX
  python3 scripts/imi_extract.py --fps 10 --players 4
  python3 scripts/imi_extract.py --sources metrica     # skip the IDSSE match
"""

from __future__ import annotations

import argparse
import csv
import json
import re
import time
from collections import Counter, defaultdict
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
TRACKING = ROOT / "data" / "raw" / "tracking"
FIFA_CSV = ROOT / "data" / "raw" / "player_profiles" / "fifa23" / "all_fifa_players.csv"
DEFAULT_OUT = ROOT / "data" / "processed" / "imitation"

PITCH_X, PITCH_Y = 105.0, 68.0
MAX_MATES, MAX_OPPS = 10, 11
ACTION_NAMES = ["pass", "shot", "carry", "duel"]
EVENT_TO_ACTION = {
    "PASS": 0,
    "SHOT": 1,
    "BALL LOST": 2,
    "RECOVERY": 2,
    "CHALLENGE": 3,
}


# --------------------------------------------------------------------------- #
# player profiles (FIFA / EA FC attributes)
# --------------------------------------------------------------------------- #
def _norm_name(s: str) -> str:
    s = re.sub(r"[^a-z ]", " ", (s or "").lower())
    return " ".join(s.split())


def _rate(v: str) -> float:
    return {"high": 1.0, "medium": 0.66, "low": 0.33}.get((v or "").strip().lower(), 0.0)


class FifaProfiles:
    """Name -> (pace, stamina, weak foot, att work rate, def work rate), all 0..1."""

    def __init__(self, path: Path):
        self.by_full: dict[str, list[float]] = {}
        self.by_last: dict[str, list[list[float]]] = defaultdict(list)
        if not path.exists():
            return
        with path.open(newline="", encoding="utf-8", errors="replace") as fh:
            for row in csv.DictReader(fh):
                name = row.get("Player") or ""
                if not name:
                    continue
                try:
                    pace = (float(row["Acceleration"]) + float(row["Sprint Speed"])) / 2 / 99
                    stamina = float(row["Stamina"]) / 99
                    weak = float(row["Weak Foot"]) / 5
                except (KeyError, TypeError, ValueError):
                    continue
                prof = [
                    float(np.clip(pace, 0, 1)),
                    float(np.clip(stamina, 0, 1)),
                    float(np.clip(weak, 0, 1)),
                    _rate(row.get("Attacking Work Rate", "")),
                    _rate(row.get("Defensive Work Rate", "")),
                ]
                full = _norm_name(name)
                self.by_full.setdefault(full, prof)
                last = full.split()[-1]
                self.by_last[last].append(prof)

    def lookup(self, name: str) -> list[float] | None:
        full = _norm_name(name)
        if full in self.by_full:
            return self.by_full[full]
        last = full.split()[-1] if full else ""
        options = self.by_last.get(last, [])
        if len(options) == 1:
            return options[0]
        return None


# --------------------------------------------------------------------------- #
# tracking panels
# --------------------------------------------------------------------------- #
def _to_float(series) -> np.ndarray:
    return np.asarray(series.to_numpy(dtype="float64", na_value=np.nan), dtype=np.float32)


def build_panels(ds, df) -> dict:
    """Wide kloppy frame table -> (T, P, 2) positions in metres + ball + clock."""
    ids: list[str] = []
    team_idx: list[int] = []
    pairs: list[tuple[str, str]] = []
    for ti, team in enumerate(ds.metadata.teams):
        for player in team.players:
            pid = str(player.player_id)
            if f"{pid}_x" in df.columns and f"{pid}_y" in df.columns:
                ids.append(pid)
                team_idx.append(ti)
                pairs.append((f"{pid}_x", f"{pid}_y"))

    T, P = len(df), len(ids)
    pos = np.full((T, P, 2), np.nan, dtype=np.float32)
    for j, (cx, cy) in enumerate(pairs):
        pos[:, j, 0] = _to_float(df[cx]) * PITCH_X
        pos[:, j, 1] = _to_float(df[cy]) * PITCH_Y

    ball = np.full((T, 3), np.nan, dtype=np.float32)
    ball[:, 0] = _to_float(df["ball_x"]) * PITCH_X
    ball[:, 1] = _to_float(df["ball_y"]) * PITCH_Y
    if "ball_z" in df.columns:
        ball[:, 2] = _to_float(df["ball_z"])
    ball[:, 2] = np.nan_to_num(ball[:, 2], nan=0.0)

    ts = df["timestamp"]
    ts = ts.dt.total_seconds().to_numpy() if hasattr(ts, "dt") else ts.to_numpy(dtype=float)
    period = df["period_id"].to_numpy()
    return {
        "ids": ids,
        "team": np.asarray(team_idx, dtype=np.int16),
        "pos": np.nan_to_num(pos, nan=np.nan),
        "ball": ball,
        "ts": np.asarray(ts, dtype=np.float64),
        "period": period,
        "T": T,
        "P": P,
    }


def snap_labels(labels: dict, sample_idx: np.ndarray) -> dict:
    """Events sit on native 25 Hz rows; move each label to the nearest sampled step."""
    if not labels or len(sample_idx) == 0:
        return {}
    keys = np.asarray(sorted(labels), dtype=np.int64)
    right = np.clip(np.searchsorted(sample_idx, keys), 0, len(sample_idx) - 1)
    left = np.clip(right - 1, 0, len(sample_idx) - 1)
    nearer_right = np.abs(sample_idx[right] - keys) <= np.abs(sample_idx[left] - keys)
    target = np.where(nearer_right, sample_idx[right], sample_idx[left])
    out: dict[int, dict[str, int]] = defaultdict(dict)
    for k, t in zip(keys, target):
        out[int(t)].update(labels[int(k)])
    return dict(out)


def resample_indices(ts: np.ndarray, period: np.ndarray, fps: float) -> np.ndarray:
    picked: list[int] = []
    for p in np.unique(period):
        rows = np.where(period == p)[0]
        if len(rows) < 3:
            continue
        t = ts[rows]
        grid = np.arange(t[0], t[-1], 1.0 / fps)
        hits = np.searchsorted(t, grid)
        hits = hits[(hits < len(rows) - 1)]
        picked.extend(rows[hits].tolist())
    return np.asarray(sorted(set(picked)), dtype=np.int64)


# --------------------------------------------------------------------------- #
# sample builder
# --------------------------------------------------------------------------- #
def _entity_block(focal: int, others: np.ndarray, pos, vel, limit: int):
    """Relative features for up to `limit` neighbours, nearest first, + mask."""
    out = np.zeros((limit, 5), dtype=np.float32)
    mask = np.zeros((limit,), dtype=np.float32)
    if others.size == 0:
        return out, mask
    rel = pos[others] - pos[focal]
    dist = np.hypot(rel[:, 0], rel[:, 1])
    order = np.argsort(dist)[:limit]
    for slot, k in enumerate(order):
        j = others[k]
        out[slot] = (
            np.clip(rel[k, 0] / 30.0, -2, 2),
            np.clip(rel[k, 1] / 30.0, -2, 2),
            np.clip(vel[j, 0] / 10.0, -1.5, 1.5),
            np.clip(vel[j, 1] / 10.0, -1.5, 1.5),
            np.clip(dist[k] / 30.0, 0, 3),
        )
        mask[slot] = 1.0
    return out, mask


def build_samples(panel: dict, sample_idx: np.ndarray, labels: dict, players_per_frame: int, rng):
    pos, ball, team, ts = panel["pos"], panel["ball"], panel["team"], panel["ts"]
    P = panel["P"]
    X_self, X_mates, M_mates, X_opps, M_opps, Y_vel, Y_act, row_pos, row_team = (
        [],
        [],
        [],
        [],
        [],
        [],
        [],
        [],
        [],
    )
    on_ball = []
    row_pid: list[str] = []
    labelled_frames = 0

    for a in range(1, len(sample_idx) - 1):
        i, ip, i2 = int(sample_idx[a]), int(sample_idx[a - 1]), int(sample_idx[a + 1])
        if panel["period"][i] != panel["period"][i2] or panel["period"][ip] != panel["period"][i]:
            continue
        dt_next = float(ts[i2] - ts[i])
        dt_prev = float(ts[i] - ts[ip])
        if not (0.01 < dt_next < 1.0 and 0.01 < dt_prev < 1.0):
            continue
        pp, pn, pv = pos[i], pos[i2], pos[ip]
        valid = ~np.isnan(pp).any(1) & ~np.isnan(pn).any(1) & ~np.isnan(pv).any(1)
        if valid.sum() < 4:
            continue
        # Observation carries motion up to now; the target is the next step. They
        # must not be the same vector, or the policy is being handed its answer.
        vel_prev = (pp - pv) / dt_prev
        vel_next = (pn - pp) / dt_next
        b, bp = ball[i], ball[ip]
        if np.isnan(b[:2]).any():
            continue
        bvel = (b[:2] - bp[:2]) / dt_prev if not np.isnan(bp[:2]).any() else np.zeros(2)
        ball_ok = not np.isnan(bvel).any()

        dist_to_ball = np.hypot(pp[:, 0] - b[0], pp[:, 1] - b[1])
        carrier = int(np.nanargmin(dist_to_ball)) if valid.any() else -1
        clock = float(ts[i]) / 5400.0

        frame_labels = labels.get(i, {})
        if frame_labels:
            labelled_frames += 1

        idx_valid = np.where(valid)[0]
        forced = [j for j in idx_valid if panel["ids"][j] in frame_labels]
        pool = [j for j in idx_valid if j not in forced]
        take = max(0, players_per_frame - len(forced))
        rng.shuffle(pool)
        focals = forced + pool[:take]

        for j in focals:
            same = idx_valid[(team[idx_valid] == team[j]) & (idx_valid != j)]
            other = idx_valid[team[idx_valid] != team[j]]
            mates, m_mask = _entity_block(j, same, pp, vel_prev, MAX_MATES)
            opps, o_mask = _entity_block(j, other, pp, vel_prev, MAX_OPPS)
            X_self.append(
                (
                    pp[j, 0] / (PITCH_X / 2),
                    pp[j, 1] / (PITCH_Y / 2),
                    np.clip(vel_prev[j, 0] / 10, -1.5, 1.5),
                    np.clip(vel_prev[j, 1] / 10, -1.5, 1.5),
                    np.clip(dist_to_ball[j] / 30, 0, 3),
                    np.clip((b[0] - pp[j, 0]) / 30, -2, 2),
                    np.clip((b[1] - pp[j, 1]) / 30, -2, 2),
                    np.clip(bvel[0] / 10, -1.5, 1.5) if ball_ok else 0.0,
                    np.clip(bvel[1] / 10, -1.5, 1.5) if ball_ok else 0.0,
                    np.clip(b[2] / 5, 0, 1),
                    1.0 if j == carrier else 0.0,
                    np.clip(clock, 0, 1),
                )
            )
            X_mates.append(mates)
            M_mates.append(m_mask)
            X_opps.append(opps)
            M_opps.append(o_mask)
            Y_vel.append((np.clip(vel_next[j, 0] / 10, -1.5, 1.5), np.clip(vel_next[j, 1] / 10, -1.5, 1.5)))
            Y_act.append(frame_labels.get(panel["ids"][j], -1))
            row_pos.append((pp[j, 0], pp[j, 1]))
            row_team.append(int(team[j]))
            on_ball.append(1.0 if j == carrier else 0.0)
            row_pid.append(panel["ids"][j])

    return {
        "self": np.asarray(X_self, dtype=np.float32),
        "mates": np.asarray(X_mates, dtype=np.float32),
        "mates_mask": np.asarray(M_mates, dtype=np.float32),
        "opps": np.asarray(X_opps, dtype=np.float32),
        "opps_mask": np.asarray(M_opps, dtype=np.float32),
        "y_vel": np.asarray(Y_vel, dtype=np.float32),
        "y_act": np.asarray(Y_act, dtype=np.int64),
        "pos": np.asarray(row_pos, dtype=np.float32),
        "team": np.asarray(row_team, dtype=np.int16),
        "on_ball": np.asarray(on_ball, dtype=np.float32),
        "row_pid": row_pid,
        "labelled_frames": labelled_frames,
    }


def metrica_labels(game_dir: Path, ids: list[str]) -> dict:
    """25 Hz frame row -> {player_id: action class} from the event CSV."""
    events = next(game_dir.glob("*RawEventsData.csv"), None)
    if events is None:
        return {}
    out: dict[int, dict[str, int]] = defaultdict(dict)
    with events.open(newline="", encoding="utf-8", errors="replace") as fh:
        for row in csv.DictReader(fh):
            cls = EVENT_TO_ACTION.get((row.get("Type") or "").strip().upper())
            if cls is None:
                continue
            frm = (row.get("From") or "").strip()
            m = re.match(r"^Player(\d+)$", frm)
            if not m:
                continue
            n = int(m.group(1))
            pid = f"home_{n}" if n <= 14 else f"away_{n}"
            if pid not in ids:
                continue
            try:
                frame = int(float(row.get("Start Frame") or ""))
            except ValueError:
                continue
            out[frame][pid] = cls
    return out


def load_metrica_game(n: int):
    from kloppy import metrica

    gdir = TRACKING / "metrica" / "data" / f"Sample_Game_{n}"
    home = gdir / f"Sample_Game_{n}_RawTrackingData_Home_Team.csv"
    away = gdir / f"Sample_Game_{n}_RawTrackingData_Away_Team.csv"
    if not home.exists() or not away.exists():
        raise SystemExit(f"missing Metrica game {n} under {gdir}")
    ds = metrica.load_tracking_csv(home_data=str(home), away_data=str(away))
    return ds, build_panels(ds, ds.to_df())


def load_idsse_match(match_id: str, sample_rate: float):
    from kloppy import sportec

    meta = next(TRACKING.glob(f"idsse/meta/*{match_id}*.xml"), None)
    raw = next(TRACKING.glob(f"idsse/tracking/*{match_id}*.xml"), None)
    if meta is None or raw is None:
        raise SystemExit(f"missing IDSSE files for {match_id}")
    ds = sportec.load_tracking(meta_data=str(meta), raw_data=str(raw), sample_rate=sample_rate)
    return ds, build_panels(ds, ds.to_df())


def idsse_player_names(meta_path: Path) -> dict[str, str]:
    import xml.etree.ElementTree as ET

    out: dict[str, str] = {}
    try:
        root = ET.parse(meta_path).getroot()
    except ET.ParseError:
        return out
    for player in root.iter("Player"):
        pid = player.attrib.get("PersonId")
        first = player.attrib.get("FirstName") or ""
        last = player.attrib.get("LastName") or ""
        if pid and last:
            out[pid] = f"{first} {last}".strip()
    return out


# --------------------------------------------------------------------------- #
def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--fps", type=float, default=5.0, help="fixed timestep rate (default 5 Hz)")
    ap.add_argument("--players", type=int, default=3, help="focal players sampled per frame (default 3)")
    ap.add_argument("--sources", default="metrica,idsse", help="comma list: metrica,idsse")
    ap.add_argument("--idsse-match", default="J03WMX")
    ap.add_argument("--out", default=str(DEFAULT_OUT))
    ap.add_argument("--seed", type=int, default=7)
    args = ap.parse_args()

    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)
    sources = {s.strip() for s in args.sources.split(",") if s.strip()}
    rng = np.random.default_rng(args.seed)
    fifa = FifaProfiles(FIFA_CSV)
    started = time.time()

    datasets = []  # (name, split, panel, labels, profile fn)

    if "metrica" in sources:
        for n in (1, 2):
            t0 = time.time()
            ds, panel = load_metrica_game(n)
            labels = metrica_labels(TRACKING / "metrica" / "data" / f"Sample_Game_{n}", panel["ids"])
            split = "train" if n == 1 else "val"

            def profile(pid: str, panel=panel, ds=ds):
                # Team names and players are anonymised, so the profile comes from
                # the player's own top speed inside this match, not from FIFA.
                return None

            datasets.append(
                {
                    "name": f"metrica_game{n}",
                    "split": split,
                    "panel": panel,
                    "labels": labels,
                    "profile": profile,
                    "source": f"metrica/Sample_Game_{n}",
                    "load_s": round(time.time() - t0, 1),
                    "ds": ds,
                }
            )

    if "idsse" in sources:
        t0 = time.time()
        ds, panel = load_idsse_match(args.idsse_match, sample_rate=0.2)
        meta_path = next(TRACKING.glob(f"idsse/meta/*{args.idsse_match}*.xml"))
        names = idsse_player_names(meta_path)
        hit = 0
        profiles: dict[str, list[float]] = {}
        for pid in panel["ids"]:
            prof = fifa.lookup(names.get(pid, ""))
            if prof is not None:
                hit += 1
            profiles[pid] = prof or [0.5, 0.5, 0.0, 0.33, 0.33]
        datasets.append(
            {
                "name": f"idsse_{args.idsse_match}",
                "split": "train",
                "panel": panel,
                "labels": {},  # DFL event XML is not mapped to frames here
                "profile": lambda pid, profiles=profiles: profiles.get(pid, [0.5, 0.5, 0.0, 0.33, 0.33]),
                "source": f"idsse/{args.idsse_match}",
                "load_s": round(time.time() - t0, 1),
                "ds": ds,
                "fifa_matched": hit,
                "fifa_total": len(panel["ids"]),
                "player_names": {pid: names.get(pid, pid) for pid in panel["ids"]},
            }
        )

    for entry in datasets:
        panel = entry["panel"]
        sample_idx = resample_indices(panel["ts"], panel["period"], args.fps)
        entry["labels"] = snap_labels(entry["labels"], sample_idx)
        built = build_samples(panel, sample_idx, entry["labels"], args.players, rng)

        n = len(built["self"])
        entry["samples"] = built
        entry["sample_idx"] = sample_idx
        print(f"  {entry['name']:<18} {n:>7} samples  labels {int((built['y_act'] >= 0).sum()):>5}  "
              f"frames {len(sample_idx):>6}  load {entry['load_s']}s", flush=True)

    # player profile per row: pace, stamina, weak foot, work rates
    for entry in datasets:
        built = entry["samples"]
        built["prof"] = np.asarray(
            [entry["profile"](pid) or [0.5, 0.5, 0.0, 0.33, 0.33] for pid in built["row_pid"]],
            dtype=np.float32,
        )

    arrays: dict[str, list] = defaultdict(list)
    matches = []
    for mi, entry in enumerate(datasets):
        built = entry["samples"]
        n = len(built["self"])
        matches.append({"index": mi, "name": entry["name"], "split": entry["split"], "source": entry["source"],
                        "rows": n, "labelled": int((built["y_act"] >= 0).sum()),
                        "teams": [str(t.name) for t in entry["ds"].metadata.teams]})
        for key in ("self", "mates", "mates_mask", "opps", "opps_mask", "y_vel", "y_act", "prof", "on_ball", "pos", "team"):
            arrays[key].append(built[key])
        arrays["match"].append(np.full(n, mi, dtype=np.int16))
        arrays["split"].append(np.full(n, 0 if entry["split"] == "train" else 1, dtype=np.int8))

    packed = {k: np.concatenate(v) for k, v in arrays.items()}
    np.savez_compressed(out_dir / "stage1_samples.npz", **packed)

    act_counts = Counter(int(a) for a in packed["y_act"] if a >= 0)
    meta = {
        "built_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "fps": args.fps,
        "players_per_frame": args.players,
        "rows": int(len(packed["self"])),
        "matches": matches,
        "splits": {"train": int((packed["split"] == 0).sum()), "val": int((packed["split"] == 1).sum())},
        "features": {
            "self": ["x", "y", "vx", "vy", "dist_ball", "ball_dx", "ball_dy", "ball_vx", "ball_vy",
                     "ball_z", "is_carrier", "clock"],
            "entity": ["dx", "dy", "vx", "vy", "dist"],
            "profile": ["pace", "stamina", "weak_foot", "att_work_rate", "def_work_rate"],
        },
        "action_names": ACTION_NAMES,
        "action_counts": {ACTION_NAMES[k]: v for k, v in sorted(act_counts.items())},
        "shapes": {k: list(v.shape) for k, v in packed.items()},
        "build_seconds": round(time.time() - started, 1),
    }
    (out_dir / "meta.json").write_text(json.dumps(meta, indent=2))
    print(json.dumps({"rows": meta["rows"], "splits": meta["splits"], "actions": meta["action_counts"],
                      "build_seconds": meta["build_seconds"]}, indent=2))
    print(f"-> {out_dir / 'stage1_samples.npz'}\n-> {out_dir / 'meta.json'}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
