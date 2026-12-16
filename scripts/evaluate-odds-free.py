#!/usr/bin/env python3
"""
Measure the odds-free model against the closing line on one evaluation window.

Everything is rebuilt from data/features-all.csv and the saved artifact, so the
numbers do not depend on the corpus that is about to be overwritten:

  market      de-vigged closing 1X2 (the benchmark)
  old priced  the previous logistic model that used the closing line as input
  old players the previous price + player model
  new odds-free  the model now stored in data/predict-model.json

Reports accuracy, log loss and multiclass Brier on matches after the training
cutoff that carry a closing line and a final outcome.
"""
import json
import os
import sqlite3

import numpy as np
import pandas as pd
from sklearn.linear_model import LogisticRegression
from sklearn.preprocessing import StandardScaler

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FEATURES_CSV = os.path.join(HERE, "data", "features-all.csv")
DB = os.path.join(HERE, "data", "history.sqlite")
ARTIFACT = os.path.join(HERE, "data", "predict-model.json")
OUT = os.path.join(HERE, "data", "odds-free-eval.json")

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
TARGETS = {"1": 0, "X": 1, "2": 2}


def devig(odds):
    inv = 1 / odds
    return inv / inv.sum(axis=1, keepdims=True)


def softmax(z):
    z = z - z.max(axis=1, keepdims=True)
    e = np.exp(z)
    return e / e.sum(axis=1, keepdims=True)


def train(cols, frame, y):
    scaler = StandardScaler().fit(frame[cols])
    model = LogisticRegression(max_iter=4000, C=1.0, solver="lbfgs").fit(
        scaler.transform(frame[cols]), y
    )
    return scaler, model


def metrics(probs, truth):
    picks = probs.argmax(axis=1)
    accuracy = float((picks == truth).mean())
    log_loss = float(-np.log(np.clip(probs[np.arange(len(truth)), truth], 1e-12, 1)).mean())
    onehot = np.zeros_like(probs)
    onehot[np.arange(len(truth)), truth] = 1.0
    brier = float(((probs - onehot) ** 2).sum(axis=1).mean())
    return {"accuracy": round(accuracy, 5), "log_loss": round(log_loss, 5), "brier": round(brier, 5)}


def main():
    df = pd.read_csv(FEATURES_CSV, dtype={"key": str}).drop_duplicates("key")
    for c in PRICE:
        df[c] = pd.to_numeric(df[c], errors="coerce")

    con = sqlite3.connect(DB)
    lineup = pd.read_sql_query("SELECT * FROM match_lineup_features", con)
    con.close()
    df = df.merge(
        lineup[[
            "key", "home_continuity", "away_continuity", "home_changes", "away_changes",
            "home_absent", "away_absent", "home_unavailable", "away_unavailable",
            "home_starts14", "away_starts14", "home_strength", "away_strength",
        ]],
        on="key", how="left",
    )
    df["lineup_known"] = df["home_strength"].notna().astype(int)
    df["continuity_gap"] = df["home_continuity"] - df["away_continuity"]
    df["changes_gap"] = df["home_changes"] - df["away_changes"]
    df["starts14_gap"] = df["home_starts14"] - df["away_starts14"]
    df["strength_gap"] = df["home_strength"] - df["away_strength"]
    df = df[df["date"] >= "2017-07-01"].copy()

    with open(ARTIFACT) as fh:
        artifact = json.load(fh)
    model = artifact["models"]["A"]
    features = model["features"]
    medians = pd.Series(model["fill"], index=features)
    missing = [name for name in features if name not in medians.index]
    assert not missing, f"artifact is missing imputation for {missing}"

    cutoff = artifact["trained_until"]
    train_frame = df[df["date"] < cutoff]
    priced_train = train_frame[
        train_frame[PRICE].notna().all(axis=1) & train_frame["outcome"].isin([0, 1, 2])
    ]
    assert len(priced_train) > 10000

    # Rebuild the previous priced model so the "before" number is reproducible.
    old_cols = PRICE + STRUCTURE + RATINGS
    old_medians = priced_train[old_cols].median().fillna(0.0)
    old_scaler, old_model = train(old_cols, priced_train[old_cols].fillna(old_medians), priced_train["outcome"].to_numpy(int))

    old_player_cols = old_cols + LINEUP + ["lineup_known"]
    oldp_medians = priced_train[old_player_cols].median().fillna(0.0)
    oldp_scaler, oldp_model = train(
        old_player_cols,
        priced_train[old_player_cols].fillna(oldp_medians),
        priced_train["outcome"].to_numpy(int),
    )

    eval_rows = df[(df["date"] >= cutoff) & df[PRICE].notna().all(axis=1) & df["outcome"].isin([0, 1, 2])].copy()
    truth = eval_rows["outcome"].to_numpy(int)
    assert len(eval_rows) > 1000, "evaluation window too small"

    market = devig(eval_rows[PRICE].to_numpy(float))

    # Score the saved artifact exactly as the Node scorer does.
    X = ((eval_rows[features].fillna(medians).to_numpy(float) - np.array(model["mean"])) /
         np.array(model["scale"]))
    logits = X @ np.array(model["coef"]).T + np.array(model["intercept"])
    new_probs = softmax(logits)

    old_probs = old_model.predict_proba(old_scaler.transform(eval_rows[old_cols].fillna(old_medians)))
    oldp_probs = oldp_model.predict_proba(
        oldp_scaler.transform(eval_rows[old_player_cols].fillna(oldp_medians))
    )

    results = {
        "window": {"from": cutoff, "to": str(eval_rows["date"].max()), "rows": int(len(eval_rows))},
        "model_features": features,
        "market": metrics(market, truth),
        "old_priced": metrics(old_probs, truth),
        "old_priced_players": metrics(oldp_probs, truth),
        "new_odds_free": metrics(new_probs, truth),
    }

    lineup_mask = eval_rows["lineup_known"].to_numpy() == 1
    if lineup_mask.sum() > 500:
        results["with_player_data"] = {
            "rows": int(lineup_mask.sum()),
            "market": metrics(market[lineup_mask], truth[lineup_mask]),
            "old_priced_players": metrics(oldp_probs[lineup_mask], truth[lineup_mask]),
            "new_odds_free": metrics(new_probs[lineup_mask], truth[lineup_mask]),
        }

    with open(OUT, "w") as fh:
        json.dump(results, fh, indent=2)

    print(f"window {cutoff} .. {results['window']['to']}  rows {len(eval_rows):,}")
    print(f"{'model':<22}{'accuracy':>10}{'log loss':>10}{'brier':>10}")
    for name in ("market", "old_priced", "old_priced_players", "new_odds_free"):
        row = results[name]
        print(f"{name:<22}{row['accuracy']:>10.4f}{row['log_loss']:>10.4f}{row['brier']:>10.4f}")
    if "with_player_data" in results:
        subset = results["with_player_data"]
        print(f"\nwith player data ({subset['rows']:,} rows)")
        for name in ("market", "old_priced_players", "new_odds_free"):
            row = subset[name]
            print(f"{name:<22}{row['accuracy']:>10.4f}{row['log_loss']:>10.4f}{row['brier']:>10.4f}")
    print(f"\nwrote {OUT}")


if __name__ == "__main__":
    main()
