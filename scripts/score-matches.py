#!/usr/bin/env python3
"""Score stored matches with Model 1 — no retraining.

    .venv/bin/python scripts/score-matches.py --dates 2026-11-23,2026-11-24
    .venv/bin/python scripts/score-matches.py --from 2026-11-24 --to 2026-11-24
    .venv/bin/python scripts/score-matches.py --keys-file /tmp/new-keys.txt

This is the scoring half of `predict-all.py`, split out so the Process job can
give newly stored matches a prediction without refitting. It reads the same
exported matrix and lineup store, and applies Model 1's stored coefficients.

Odds are written only as the benchmark columns (market1/X/2). No model reads
them. The stored lambdas let Model 4 run the simulation for a stored match
without re-deriving the feature block.
"""
import argparse
import json
import os
import sqlite3

import numpy as np
import pandas as pd
from scipy.special import gammaln

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FULL_CSV = os.path.join(HERE, "data", "features-all.csv")
DB = os.path.join(HERE, "data", "history.sqlite")
ARTIFACT = os.path.join(HERE, "data", "predict-model.json")

STRUCTURE = [
    "pos_gap", "has_table", "home_form_pts", "away_form_pts", "form_gap",
    "home_rest", "away_rest", "rest_gap", "home_ppg", "away_ppg", "ppg_gap",
    "home_gd", "away_gd", "home_venue_ppg", "away_venue_ppg",
    "h2h_mp", "h2h_diff", "home_mp", "away_mp",
]
RATINGS = [
    "elo_diff", "elo_exp_home", "home_pts5", "away_pts5", "home_pts10", "away_pts10",
    "home_gf5", "home_ga5", "away_gf5", "away_ga5", "home_gf10", "home_ga10",
    "away_gf10", "away_ga10", "home_venue_pts5", "away_venue_pts5",
    "home_m7", "home_m14", "home_m28", "away_m7", "away_m14", "away_m28",
]
LINEUP_COLUMNS = [
    "home_continuity", "away_continuity", "home_changes", "away_changes",
    "home_absent", "away_absent", "home_unavailable", "away_unavailable",
    "home_starts14", "away_starts14", "home_strength", "away_strength",
]
PRICE = ["ps_close_home", "ps_close_draw", "ps_close_away"]
MODEL1 = "Model 1 — Pre-match"


def softmax(logits):
    shifted = logits - logits.max(axis=1, keepdims=True)
    exp = np.exp(shifted)
    return exp / exp.sum(axis=1, keepdims=True)


def sigmoid(values):
    return 1.0 / (1.0 + np.exp(-values))


def top_scores(lambdas_home, lambdas_away, grid, classes):
    positions = np.arange(grid)
    size = len(lambdas_home)
    log_fact = gammaln(positions + 1)
    out = []
    for start in range(0, size, 20000):
        lh = lambdas_home[start:start + 20000][:, None]
        la = lambdas_away[start:start + 20000][:, None]
        home_pmf = np.exp(-lh + positions[None, :] * np.log(lh) - log_fact[None, :])
        away_pmf = np.exp(-la + positions[None, :] * np.log(la) - log_fact[None, :])
        joint = (home_pmf[:, :, None] * away_pmf[:, None, :]).reshape(len(lh), grid * grid)
        other = np.clip(1.0 - joint.sum(axis=1), 0.0, 1.0)
        dist = np.concatenate([joint, other[:, None]], axis=1)
        best = np.argsort(-dist, axis=1)[:, :3]
        rows = dist[np.arange(len(dist))[:, None], best]
        for index in range(len(dist)):
            out.append(json.dumps([
                [classes[int(best[index, 0])], round(float(rows[index, 0]), 4)],
                [classes[int(best[index, 1])], round(float(rows[index, 1]), 4)],
                [classes[int(best[index, 2])], round(float(rows[index, 2]), 4)],
            ]))
    return out


def parse_args():
    parser = argparse.ArgumentParser()
    parser.add_argument("--dates", default="", help="comma separated YYYY-MM-DD list")
    parser.add_argument("--from", dest="date_from", default="", help="first date of a window (inclusive)")
    parser.add_argument("--to", dest="date_to", default="", help="last date of a window (inclusive)")
    parser.add_argument("--keys-file", default="", help="file with one match key per line")
    return parser.parse_args()


def score_matrix(frame, model):
    columns = model["features"]
    fill = pd.Series(model["fill"], index=columns)
    X = frame[columns].fillna(fill)
    z = (X.to_numpy(float) - np.asarray(model["mean"])) / np.asarray(model["scale"])
    probs = softmax(z @ np.asarray(model["coef"]).T + np.asarray(model["intercept"]))
    return z, probs


def main():
    args = parse_args()
    dates = {d.strip() for d in args.dates.split(",") if d.strip()}
    date_from = args.date_from.strip()
    date_to = args.date_to.strip()
    if bool(date_from) != bool(date_to):
        raise SystemExit("--from and --to must be given together")
    keys = set()
    if args.keys_file:
        with open(args.keys_file) as fh:
            keys = {line.strip() for line in fh if line.strip()}
    if not dates and not keys and not date_from:
        raise SystemExit("nothing to score: pass --dates, --from/--to or --keys-file")
    label = (
        f"{date_from} → {date_to}" if date_from and date_from != date_to
        else date_from or ", ".join(sorted(dates)) or "the given keys"
    )

    with open(ARTIFACT) as fh:
        artifact = json.load(fh)
    model1 = artifact["models"]["m1"]
    heads = artifact["heads"]
    version = artifact["version"]
    run = artifact["created_at"]
    trained_until = artifact["trained_until"]

    df = pd.read_csv(FULL_CSV, dtype={"key": str}).drop_duplicates("key")
    for column in PRICE:
        df[column] = pd.to_numeric(df[column], errors="coerce")

    con = sqlite3.connect(DB)
    lineup = pd.read_sql_query("SELECT * FROM match_lineup_features", con)
    df = df.merge(lineup[["key"] + LINEUP_COLUMNS], on="key", how="left")
    df["lineup_known"] = df["home_strength"].notna().astype(int)
    df["continuity_gap"] = df["home_continuity"] - df["away_continuity"]
    df["changes_gap"] = df["home_changes"] - df["away_changes"]
    df["starts14_gap"] = df["home_starts14"] - df["away_starts14"]
    df["strength_gap"] = df["home_strength"] - df["away_strength"]
    df["price_known"] = df[PRICE].notna().all(axis=1).astype(int)
    market = np.full((len(df), 3), np.nan)
    priced_rows = df["price_known"] == 1
    raw = df.loc[priced_rows, PRICE].to_numpy(float)
    if len(raw):
        inv = 1.0 / raw
        market[priced_rows.to_numpy()] = np.log(inv / inv.sum(axis=1, keepdims=True))
    df["market_log_p1"] = market[:, 0]
    df["market_log_pX"] = market[:, 1]
    df["market_log_p2"] = market[:, 2]
    df = df[df["date"] >= "2017-07-01"].copy()

    wanted = df["date"].isin(dates) if dates else pd.Series(False, index=df.index)
    if date_from:
        wanted = wanted | ((df["date"] >= date_from) & (df["date"] <= date_to))
    if keys:
        wanted = wanted | df["key"].isin(keys)
    scored = df[wanted].copy()
    if scored.empty:
        print(f"scored 0 rows (no stored matches for {label})")
        con.close()
        return

    base_z, probs = score_matrix(scored, model1)
    p_over = sigmoid(base_z @ np.asarray(heads["over25"]["coef"], dtype=float).ravel()
                     + float(heads["over25"]["intercept"][0]))
    p_btts = sigmoid(base_z @ np.asarray(heads["btts"]["coef"], dtype=float).ravel()
                     + float(heads["btts"]["intercept"][0]))
    lam_home = np.exp(base_z @ np.asarray(heads["score"]["home"]["coef"], dtype=float).ravel()
                      + float(heads["score"]["home"]["intercept"]))
    lam_away = np.exp(base_z @ np.asarray(heads["score"]["away"]["coef"], dtype=float).ravel()
                      + float(heads["score"]["away"]["intercept"]))
    tops = top_scores(lam_home, lam_away, int(heads["score"]["grid"]), heads["score"]["classes"])

    priced = scored["price_known"] == 1
    market = np.full((len(scored), 3), np.nan)
    raw = scored.loc[priced, PRICE].to_numpy(float)
    if len(raw):
        inv = 1.0 / raw
        market[priced.to_numpy()] = inv / inv.sum(axis=1, keepdims=True)

    inputs_known = scored[STRUCTURE + RATINGS].notna().mean(axis=1).to_numpy()
    keys_out = scored["key"].to_numpy()
    lineup_flags = scored["lineup_known"].to_numpy()
    rows = []
    for index in range(len(scored)):
        benchmark = market[index]
        rows.append((
            keys_out[index], MODEL1, version, int(model1["trained_rows"]), trained_until, run,
            float(probs[index, 0]), float(probs[index, 1]), float(probs[index, 2]),
            None if np.isnan(benchmark[0]) else float(benchmark[0]),
            None if np.isnan(benchmark[1]) else float(benchmark[1]),
            None if np.isnan(benchmark[2]) else float(benchmark[2]),
            int(lineup_flags[index]), float(inputs_known[index]),
            float(p_over[index]), float(p_btts[index]), tops[index],
            float(lam_home[index]), float(lam_away[index]),
        ))

    with con:
        con.executemany(
            "INSERT OR REPLACE INTO match_predictions VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            rows,
        )
    balance = con.execute(
        "SELECT COUNT(*), COUNT(DISTINCT model), COUNT(DISTINCT model_version) FROM match_predictions"
    ).fetchone()
    con.close()

    print(
        f"scored {len(rows):,} row(s) for {label} · Model 1 only · version {version} · "
        f"corpus {balance[0]:,} rows, {balance[1]} model(s), {balance[2]} version(s)"
    )


if __name__ == "__main__":
    main()
