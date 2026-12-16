#!/usr/bin/env python3
"""
Evaluate the goal heads (Over/Under 2.5, BTTS, correct score) on the held-out
window, against their base rates and — where the stored match page has prices —
against the bookmaker line.

Reads only the saved artifact and the historical data. The same matrix and the
same date split as training are rebuilt here, so the numbers describe the
artifact that is actually being served.
"""
import json
import os
import sqlite3

import numpy as np
import pandas as pd
from scipy.special import gammaln
from sklearn.metrics import roc_auc_score

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FEATURES_CSV = os.path.join(HERE, "data", "features-all.csv")
DB = os.path.join(HERE, "data", "history.sqlite")
ARTIFACT = os.path.join(HERE, "data", "predict-model.json")
OUT = os.path.join(HERE, "data", "goal-heads-eval.json")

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
LINEUP = [
    "home_continuity", "away_continuity", "home_changes", "away_changes",
    "home_absent", "away_absent", "home_unavailable", "away_unavailable",
    "home_starts14", "away_starts14", "home_strength", "away_strength",
    "strength_gap", "continuity_gap", "changes_gap", "starts14_gap",
]
PRICE = ["ps_close_home", "ps_close_draw", "ps_close_away"]


def sigmoid(z):
    return 1.0 / (1.0 + np.exp(-z))


def devig_pair(a, b):
    ia, ib = 1.0 / a, 1.0 / b
    return np.array([ia / (ia + ib), ib / (ia + ib)])


def binary_metrics(p, y):
    p = np.clip(np.asarray(p, dtype=float), 1e-12, 1 - 1e-12)
    y = np.asarray(y, dtype=int)
    out = {
        "n": int(len(y)),
        "base_rate": round(float(y.mean()), 5),
        "log_loss": round(float(-(y * np.log(p) + (1 - y) * np.log(1 - p)).mean()), 5),
        "brier": round(float(((p - y) ** 2).mean()), 5),
        "accuracy": round(float(((p >= 0.5) == y).mean()), 5),
    }
    if 0 < y.mean() < 1:
        out["auc"] = round(float(roc_auc_score(y, p)), 5)
    return out


def base_metrics(rate, y):
    p = np.full(len(y), rate)
    y = np.asarray(y, dtype=int)
    return {
        "log_loss": round(float(-(y * np.log(rate) + (1 - y) * np.log(1 - rate)).mean()), 5),
        "brier": round(float(((p - y) ** 2).mean()), 5),
        "accuracy": round(float(((p >= 0.5) == y).mean()), 5),
    }


def score_metrics(dist, true_index, base_probs):
    dist = np.clip(dist, 1e-12, 1)
    dist = dist / dist.sum(axis=1, keepdims=True)
    n = len(true_index)
    onehot = np.zeros_like(dist)
    onehot[np.arange(n), true_index] = 1.0
    top = np.argsort(-dist, axis=1)[:, :3]
    base = np.tile(base_probs, (n, 1))
    return {
        "n": int(n),
        "log_loss": round(float(-np.log(dist[np.arange(n), true_index]).mean()), 5),
        "brier": round(float(((dist - onehot) ** 2).sum(axis=1).mean()), 5),
        "top1": round(float((dist.argmax(axis=1) == true_index).mean()), 5),
        "top3": round(float((top == true_index[:, None]).any(axis=1).mean()), 5),
        "base_log_loss": round(float(-np.log(base[np.arange(n), true_index]).mean()), 5),
        "base_brier": round(float(((base - onehot) ** 2).sum(axis=1).mean()), 5),
        "base_top1": round(float((base.argmax(axis=1) == true_index).mean()), 5),
    }


def calibration(p, y, bins=10):
    p = np.asarray(p, dtype=float)
    y = np.asarray(y, dtype=int)
    edges = np.linspace(0, 1, bins + 1)
    rows = []
    for index in range(bins):
        low, high = edges[index], edges[index + 1]
        mask = (p >= low) & (p < high if index < bins - 1 else p <= high)
        if mask.sum() == 0:
            continue
        rows.append({
            "bin": f"{low:.1f}-{high:.1f}",
            "n": int(mask.sum()),
            "predicted": round(float(p[mask].mean()), 4),
            "observed": round(float(y[mask].mean()), 4),
        })
    return rows


def poisson_grid(lh, la, grid, classes):
    positions = np.arange(grid)
    log_fact = gammaln(positions + 1)
    lh = np.asarray(lh)[:, None]
    la = np.asarray(la)[:, None]
    home = np.exp(-lh + positions[None, :] * np.log(lh) - log_fact[None, :])
    away = np.exp(-la + positions[None, :] * np.log(la) - log_fact[None, :])
    joint = (home[:, :, None] * away[:, None, :]).reshape(len(lh), grid * grid)
    other = np.clip(1.0 - joint.sum(axis=1), 0.0, 1.0)
    dist = np.concatenate([joint, other[:, None]], axis=1)
    return dist


def main():
    df = pd.read_csv(FEATURES_CSV, dtype={"key": str}).drop_duplicates("key")
    con = sqlite3.connect(DB)
    lineup = pd.read_sql_query("SELECT * FROM match_lineup_features", con)
    scores = pd.read_sql_query("SELECT key, home_score, away_score FROM matches", con)
    df = df.merge(
        lineup[[
            "key", "home_continuity", "away_continuity", "home_changes", "away_changes",
            "home_absent", "away_absent", "home_unavailable", "away_unavailable",
            "home_starts14", "away_starts14", "home_strength", "away_strength",
        ]],
        on="key", how="left",
    ).merge(scores, on="key", how="left")
    df["lineup_known"] = df["home_strength"].notna().astype(int)
    df["continuity_gap"] = df["home_continuity"] - df["away_continuity"]
    df["changes_gap"] = df["home_changes"] - df["away_changes"]
    df["starts14_gap"] = df["home_starts14"] - df["away_starts14"]
    df["strength_gap"] = df["home_strength"] - df["away_strength"]
    df = df[df["date"] >= "2017-07-01"].copy()

    with open(ARTIFACT) as fh:
        artifact = json.load(fh)
    base = artifact["models"]["A"]
    heads = artifact["heads"]
    features = base["features"]
    medians = pd.Series(base["fill"], index=features)
    cutoff = artifact["trained_until"]

    train = df[df["date"] < cutoff].copy()
    train["over25"] = (train["home_score"] + train["away_score"] > 2.5).astype(int)
    train["btts"] = ((train["home_score"] > 0) & (train["away_score"] > 0)).astype(int)
    test = df[(df["date"] >= cutoff) & df["home_score"].notna() & df["away_score"].notna()].copy()
    test["over25"] = (test["home_score"] + test["away_score"] > 2.5).astype(int)
    test["btts"] = ((test["home_score"] > 0) & (test["away_score"] > 0)).astype(int)

    def matrix(frame):
        X = frame[features].fillna(medians).to_numpy(float)
        return (X - np.array(base["mean"])) / np.array(base["scale"])

    Z = matrix(test)
    over_p = sigmoid(Z @ np.array(heads["over25"]["coef"][0]) + heads["over25"]["intercept"][0])
    btts_p = sigmoid(Z @ np.array(heads["btts"]["coef"][0]) + heads["btts"]["intercept"][0])
    lh = np.exp(Z @ np.array(heads["score"]["home"]["coef"]) + heads["score"]["home"]["intercept"])
    la = np.exp(Z @ np.array(heads["score"]["away"]["coef"]) + heads["score"]["away"]["intercept"])
    grid = heads["score"]["grid"]
    classes = heads["score"]["classes"]
    dist = poisson_grid(lh, la, grid, classes)

    def class_index(row):
        home, away = int(row["home_score"]), int(row["away_score"])
        if home < grid and away < grid:
            return home * grid + away
        return len(classes) - 1

    true_index = test.apply(class_index, axis=1).to_numpy()
    train_counts = np.bincount(
        train.apply(class_index, axis=1).to_numpy(), minlength=len(classes)
    ).astype(float)
    base_probs = train_counts / train_counts.sum()

    results = {
        "window": {"from": cutoff, "to": str(test["date"].max()), "rows": int(len(test))},
        "artifact_version": artifact.get("version"),
        "over25": {
            "model": binary_metrics(over_p, test["over25"]),
            "base": base_metrics(train["over25"].mean(), test["over25"]),
            "calibration": calibration(over_p, test["over25"]),
        },
        "btts": {
            "model": binary_metrics(btts_p, test["btts"]),
            "base": base_metrics(train["btts"].mean(), test["btts"]),
            "calibration": calibration(btts_p, test["btts"]),
        },
        "score": {
            "model": score_metrics(dist, true_index, base_probs),
            "classes": len(classes),
        },
    }

    # Market comparison on test fixtures whose stored page still carries a book board.
    market_rows = []
    cursor = con.cursor()
    for key, body in cursor.execute(
        """SELECT key, body FROM match_payloads
           WHERE key >= ?
             AND json_array_length(json_extract(body, '$.markets.ou.lines')) > 0
             AND json_array_length(json_extract(body, '$.markets.bts.lines')) > 0""",
        (cutoff,),
    ):
        try:
            payload = json.loads(body)
        except ValueError:
            continue
        markets = payload.get("markets") or {}
        ou = markets.get("ou") or {}
        line = next((l for l in ou.get("lines", []) if str(l.get("line")) == "2.5"), None)
        bts = (markets.get("bts") or {}).get("lines") or []
        bts_line = bts[0] if bts else None
        over_prices = (line or {}).get("average")
        bts_prices = (bts_line or {}).get("average")
        if not over_prices or not bts_prices or len(over_prices) < 2 or len(bts_prices) < 2:
            continue
        market_rows.append((key, over_prices[0], over_prices[1], bts_prices[0], bts_prices[1]))
    con.close()

    if market_rows:
        market = pd.DataFrame(market_rows, columns=["key", "over_o", "over_u", "bts_y", "bts_n"])
        joined = test.merge(market, on="key", how="inner")
        idx = joined.index.to_numpy()
        # Row positions in test for the matched keys.
        position = {key: i for i, key in enumerate(test["key"])}
        pos = np.array([position[key] for key in joined["key"]])
        over_market = np.array([devig_pair(o, u)[0] for o, u in zip(joined["over_o"], joined["over_u"])])
        btts_market = np.array([devig_pair(y, n)[0] for y, n in zip(joined["bts_y"], joined["bts_n"])])
        results["market"] = {
            "rows": int(len(joined)),
            "over25": {
                "model": binary_metrics(over_p[pos], joined["over25"]),
                "market": binary_metrics(over_market, joined["over25"]),
            },
            "btts": {
                "model": binary_metrics(btts_p[pos], joined["btts"]),
                "market": binary_metrics(btts_market, joined["btts"]),
            },
        }
        del idx

    with open(OUT, "w") as fh:
        json.dump(results, fh, indent=2)

    def line(name, model, base_row):
        return (f"{name:<10}{model['n']:>8}{model['base_rate']:>9.4f}{model['log_loss']:>11.4f}"
                f"{model['brier']:>9.4f}{model['accuracy']:>9.4f}{model.get('auc', float('nan')):>8.4f}"
                f"{base_row['log_loss']:>11.4f}{base_row['brier']:>9.4f}")

    print(f"window {cutoff} .. {results['window']['to']}  rows {len(test):,}  artifact {artifact.get('version')}")
    print(f"{'target':<10}{'n':>8}{'base rate':>9}{'log loss':>11}{'brier':>9}{'accuracy':>9}{'auc':>8}"
          f"{'base ll':>11}{'base brier':>9}")
    print(line("over25", results["over25"]["model"], results["over25"]["base"]))
    print(line("btts", results["btts"]["model"], results["btts"]["base"]))

    score = results["score"]["model"]
    print(f"\ncorrect score ({results['score']['classes']} classes)  n {score['n']:,}")
    print(f"  log loss {score['log_loss']:.4f}  brier {score['brier']:.4f}  top-1 {score['top1']:.4f}  top-3 {score['top3']:.4f}")
    print(f"  base rate distribution: log loss {score['base_log_loss']:.4f}  brier {score['base_brier']:.4f}  top-1 {score['base_top1']:.4f}")

    for target in ("over25", "btts"):
        print(f"\ncalibration · {target}")
        for row in results[target]["calibration"]:
            print(f"  {row['bin']:<8}{row['n']:>7}  predicted {row['predicted']:.3f}  observed {row['observed']:.3f}")

    if "market" in results:
        market_result = results["market"]
        print(f"\nmarket comparison on {market_result['rows']:,} matched fixtures")
        print(f"  over 2.5   model ll {market_result['over25']['model']['log_loss']:.4f} brier {market_result['over25']['model']['brier']:.4f} acc {market_result['over25']['model']['accuracy']:.4f}"
              f"  |  book ll {market_result['over25']['market']['log_loss']:.4f} brier {market_result['over25']['market']['brier']:.4f} acc {market_result['over25']['market']['accuracy']:.4f}")
        print(f"  btts       model ll {market_result['btts']['model']['log_loss']:.4f} brier {market_result['btts']['model']['brier']:.4f} acc {market_result['btts']['model']['accuracy']:.4f}"
              f"  |  book ll {market_result['btts']['market']['log_loss']:.4f} brier {market_result['btts']['market']['brier']:.4f} acc {market_result['btts']['market']['accuracy']:.4f}")
    else:
        print("\nno stored O/U or BTTS prices on the evaluation rows")
    print(f"\nwrote {OUT}")


if __name__ == "__main__":
    main()
