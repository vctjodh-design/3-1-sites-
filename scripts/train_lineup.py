#!/usr/bin/env python3
"""
Does player-level information beat the closing price?

Same benchmark and split as the sharp ladder: Pinnacle closing, de-vigged;
train before 2024-07-01, test after. The only change is the feature set:
lineups, XI continuity, rotation load, absences and actual-XI strength, all
rebuilt as of kickoff.

The evaluation runs only on the overlap of matches that have BOTH a closing
price and ingested lineup features, and prints that overlap explicitly.
"""
import json
import os
import sqlite3
import time

import numpy as np
import pandas as pd
import lightgbm as lgb
from sklearn.linear_model import LogisticRegression
from sklearn.preprocessing import StandardScaler

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CSV = os.path.join(HERE, "data", "training.csv")
DB = os.path.join(HERE, "data", "history.sqlite")
OUT_JSON = os.path.join(HERE, "data", "lineup-eval.json")
OUT_MD = os.path.join(HERE, "data", "lineup-eval.md")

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
PRICE = ["ps_close_home", "ps_close_draw", "ps_close_away"]

LINEUP = [
    "home_continuity", "away_continuity", "home_changes", "away_changes",
    "home_absent", "away_absent", "home_unavailable", "away_unavailable",
    "home_starts14", "away_starts14", "home_strength", "away_strength",
    "strength_gap", "continuity_gap", "changes_gap", "starts14_gap",
]

PARAMS = {
    "objective": "multiclass", "num_class": 3, "metric": "multi_logloss",
    "learning_rate": 0.04, "num_leaves": 31, "min_data_in_leaf": 120,
    "feature_fraction": 0.85, "bagging_fraction": 0.8, "bagging_freq": 1,
    "verbosity": -1, "seed": 42, "num_threads": 4,
}


def ll(p, y):
    return float(-np.mean(np.log(np.clip(p[np.arange(len(y)), y], 1e-12, 1.0))))


def acc(p, y):
    return float(np.mean(np.argmax(p, axis=1) == y))


def boot(a, b, y, iters=800, seed=5):
    rng = np.random.default_rng(seed)
    la = -np.log(np.clip(a[np.arange(len(y)), y], 1e-12, 1))
    lb = -np.log(np.clip(b[np.arange(len(y)), y], 1e-12, 1))
    d = la - lb
    idx = rng.integers(0, len(d), (iters, len(d)))
    means = d[idx].mean(axis=1)
    lo, hi = np.percentile(means, [2.5, 97.5])
    return {"mean": float(d.mean()), "lo": float(lo), "hi": float(hi),
            "width": float(hi - lo), "excludes_zero": bool(lo > 0 or hi < 0)}


def devig(o):
    inv = 1 / o
    return inv / inv.sum(axis=1, keepdims=True)


def fit_predict(engine, Xtr, ytr, Xte):
    if engine == "logistic":
        sc = StandardScaler().fit(Xtr)
        model = LogisticRegression(max_iter=4000, C=1.0, solver="lbfgs").fit(sc.transform(Xtr), ytr)
        return model.predict_proba(sc.transform(Xte))
    val_n = max(600, int(len(Xtr) * 0.10))
    dtr = lgb.Dataset(Xtr.iloc[:-val_n], label=ytr[:-val_n])
    dva = lgb.Dataset(Xtr.iloc[-val_n:], label=ytr[-val_n:], reference=dtr)
    model = lgb.train(PARAMS, dtr, num_boost_round=1500, valid_sets=[dva],
                      callbacks=[lgb.early_stopping(60, verbose=False)])
    return model.predict(Xte, num_iteration=model.best_iteration)


def main():
    df = pd.read_csv(CSV, dtype={"key": str})
    for c in PRICE + ["ps_open_home", "ps_open_draw", "ps_open_away"]:
        df[c] = pd.to_numeric(df[c], errors="coerce")

    con = sqlite3.connect(DB)
    lineup = pd.read_sql_query("SELECT * FROM match_lineup_features", con)
    con.close()

    df = df.merge(
        lineup[[
            "key", "home_continuity", "away_continuity", "home_changes", "away_changes",
            "home_absent", "away_absent", "home_unavailable", "away_unavailable",
            "home_starts14", "away_starts14", "home_strength", "away_strength", "strength_gap",
        ]],
        on="key", how="left",
    )
    df["lineup_known"] = df["home_strength"].notna().astype(float)

    priced = df[df[PRICE].notna().all(axis=1) & (df["ps_close_home"] > 1)].copy()
    overlap = priced[priced["lineup_known"] == 1].copy()
    overlap = overlap.sort_values("date").reset_index(drop=True)

    overlap["continuity_gap"] = overlap["home_continuity"] - overlap["away_continuity"]
    overlap["changes_gap"] = overlap["home_changes"] - overlap["away_changes"]
    overlap["starts14_gap"] = overlap["home_starts14"] - overlap["away_starts14"]
    overlap[LINEUP] = overlap[LINEUP].fillna(0.0)

    print(f"priced matches: {len(priced):,} of {len(df):,}")
    print(f"overlap with lineup features: {len(overlap):,} "
          f"({len(overlap) / len(priced) * 100:.1f}% of priced)")

    overlap["price"] = overlap[PRICE].apply(tuple, axis=1)
    close = overlap[PRICE].to_numpy(float)
    pclose = devig(close)
    y = overlap["outcome"].to_numpy()

    cutoff = "2024-07-01"
    tr = (overlap["date"] < cutoff).to_numpy()
    te = ~tr
    train, test = overlap[tr], overlap[te]
    ytr, yte = y[tr], y[te]
    mkt = pclose[te]

    print(f"train {len(train):,} · test {len(test):,} · "
          f"test window {test['date'].min()} → {test['date'].max()}")
    assert len(test) == len(yte) == len(mkt)
    assert (test["date"] >= cutoff).all()

    base_ll = ll(mkt, yte)
    assert 0.85 < base_ll < 1.05, f"implausible baseline {base_ll:.4f}"
    print(f"Pinnacle closing on the overlap: log loss {base_ll:.5f} · "
          f"accuracy {acc(mkt, yte) * 100:.2f}%")

    runs = {}

    def run(name, cols, engine):
        assert not train[cols].isna().any().any(), f"NaN in {name}"
        assert not test[cols].isna().any().any(), f"NaN in {name}"
        t0 = time.time()
        probs = fit_predict(engine, train[cols], ytr, test[cols])
        assert len(probs) == len(yte)
        runs[name] = {
            "engine": engine, "features": len(cols), "log_loss": ll(probs, yte),
            "accuracy": acc(probs, yte), "seconds": round(time.time() - t0, 1), "probs": probs,
        }
        print(f"  {name:<58} log loss {runs[name]['log_loss']:.5f} · "
              f"acc {runs[name]['accuracy'] * 100:.2f}%")

    print("\nMODELS ON THE OVERLAP")
    run("logistic · price only", PRICE, "logistic")
    run("gbm · price only", PRICE, "gbm")
    run("logistic · price + structure + ratings", PRICE + STRUCTURE + RATINGS, "logistic")
    run("gbm · price + structure + ratings", PRICE + STRUCTURE + RATINGS, "gbm")
    run("logistic · price + player features", PRICE + LINEUP, "logistic")
    run("gbm · price + player features", PRICE + LINEUP, "gbm")
    run("logistic · price + structure + ratings + players",
        PRICE + STRUCTURE + RATINGS + LINEUP, "logistic")
    run("gbm · price + structure + ratings + players",
        PRICE + STRUCTURE + RATINGS + LINEUP, "gbm")

    best_price_name = min(
        ["logistic · price only", "gbm · price only"],
        key=lambda name: runs[name]["log_loss"],
    )
    best_price = runs[best_price_name]["probs"]
    # Pre-specified comparison: the same logistic engine with and without the
    # player block. Picking the better engine after seeing test losses would
    # flatter whichever model happened to win, so the decisive pair is fixed.
    no_player_name = "logistic · price + structure + ratings"
    no_player = runs[no_player_name]["probs"]
    player_name = "logistic · price + structure + ratings + players"
    player = runs[player_name]["probs"]

    vs_market = boot(player, best_price, yte)
    vs_noplayer = boot(player, no_player, yte)
    print(f"\nDECISIVE: {player_name}")
    print(f"  vs market:    {vs_market['mean']:+.5f} "
          f"[{vs_market['lo']:+.5f}, {vs_market['hi']:+.5f}]")
    print(f"  vs no-player: {vs_noplayer['mean']:+.5f} "
          f"[{vs_noplayer['lo']:+.5f}, {vs_noplayer['hi']:+.5f}]")

    per_season = {}
    dates = test["date"].to_numpy()
    for season in sorted({d[:4] for d in dates}):
        mask = np.array([d[:4] == season for d in dates])
        if mask.sum() < 300:
            continue
        per_season[season] = {
            "n": int(mask.sum()),
            "vs_market": boot(player[mask], best_price[mask], yte[mask]),
            "vs_no_player": boot(player[mask], no_player[mask], yte[mask]),
        }

    train_full = (overlap["date"] < "2023-07-01").sum()
    result = {
        "overlap": {
            "priced_matches": int(len(priced)),
            "with_lineups": int(len(overlap)),
            "share": float(len(overlap) / len(priced)),
            "train": int(len(train)),
            "test": int(len(test)),
            "test_window": [str(test["date"].min()), str(test["date"].max())],
            "lineup_rows_before_2023_07": int(train_full),
            "lineup_types": {},
        },
        "benchmark": {
            "market_log_loss": base_ll,
            "market_accuracy": acc(mkt, yte),
        },
        "models": {name: {k: v for k, v in payload.items() if k != "probs"}
                   for name, payload in runs.items()},
        "decisive": {
            "model": player_name,
            "vs_market": vs_market,
            "vs_no_player": vs_noplayer,
        },
        "per_season": per_season,
    }

    con = sqlite3.connect(DB)
    types = con.execute("SELECT lineup_type, COUNT(*) FROM match_lineups GROUP BY lineup_type").fetchall()
    con.close()
    result["overlap"]["lineup_types"] = {str(t): int(c) for t, c in types}

    with open(OUT_JSON, "w") as fh:
        json.dump(result, fh, indent=2)

    lines = [
        "# Player-level features vs the closing price",
        "",
        f"Overlap: **{len(overlap):,}** matches with both a Pinnacle closing price and ingested lineups "
        f"({len(overlap) / len(priced) * 100:.1f}% of {len(priced):,} priced matches).",
        f"Train {len(train):,} (< {cutoff}) · test {len(test):,} "
        f"({test['date'].min()} → {test['date'].max()}).",
        "",
        "| Model | Log loss | Accuracy |",
        "| --- | --- | --- |",
        f"| Pinnacle closing (de-vigged) | {base_ll:.5f} | {acc(mkt, yte) * 100:.2f}% |",
    ]
    for name, payload in runs.items():
        lines.append(f"| {name} | {payload['log_loss']:.5f} | {payload['accuracy'] * 100:.2f}% |")
    lines += [
        "",
        f"Decisive model: **{player_name}**",
        f"- vs market: **{vs_market['mean']:+.5f}** "
        f"[{vs_market['lo']:+.5f}, {vs_market['hi']:+.5f}]",
        f"- vs same features without players: **{vs_noplayer['mean']:+.5f}** "
        f"[{vs_noplayer['lo']:+.5f}, {vs_noplayer['hi']:+.5f}]",
        "",
    ]
    for season, payload in per_season.items():
        lines.append(
            f"- {season}: n={payload['n']:,} · vs market {payload['vs_market']['mean']:+.5f} "
            f"[{payload['vs_market']['lo']:+.5f}, {payload['vs_market']['hi']:+.5f}]"
        )
    with open(OUT_MD, "w") as fh:
        fh.write("\n".join(lines) + "\n")

    print(f"\nwrote {OUT_JSON} and {OUT_MD}")


if __name__ == "__main__":
    main()
