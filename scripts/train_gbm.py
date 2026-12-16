#!/usr/bin/env python3
"""
Capability ladder + permutation placebo under one honest harness.

    .venv/bin/python scripts/train_gbm.py [--cutoff 2024-07-01]

Split is time-based and identical to the earlier passes (train < cutoff,
test >= cutoff). Benchmark is the de-vigged closing line. Every comparison is a
paired bootstrap over the test set. The shuffled-label control must lose.

The placebo answers the question the ladder cannot: the structural and rating
columns are permuted across rows *inside the training window only* (each column
independently, keeping its distribution), the model is refit with identical
capacity, and evaluated on the untouched test set. If the challenger keeps its
edge, the edge was capacity; if the edge collapses, the columns carry signal.
"""
import argparse
import json
import os
import sys
import time

import numpy as np
import pandas as pd

import lightgbm as lgb
from sklearn.linear_model import LogisticRegression
from sklearn.preprocessing import StandardScaler

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CSV = os.environ.get("TRAINING_CSV", os.path.join(HERE, "data", "training.csv"))
OUT = os.path.join(HERE, "data", "model-ladder.json")

PRICE = ["p1", "pX", "p2"]
STRUCTURE = [
    "pos_gap", "has_table", "home_form_pts", "away_form_pts", "form_gap",
    "home_rest", "away_rest", "rest_gap", "home_ppg", "away_ppg", "ppg_gap",
    "home_gd", "away_gd", "home_venue_ppg", "away_venue_ppg",
    "h2h_mp", "h2h_diff", "home_mp", "away_mp",
]
RATINGS = [
    "elo_diff", "elo_exp_home",
    "home_pts5", "away_pts5", "home_pts10", "away_pts10",
    "home_gf5", "home_ga5", "away_gf5", "away_ga5",
    "home_gf10", "home_ga10", "away_gf10", "away_ga10",
    "home_venue_pts5", "away_venue_pts5",
    "home_m7", "home_m14", "home_m28", "away_m7", "away_m14", "away_m28",
]


def log_loss(probs, y):
    return float(-np.mean(np.log(np.clip(probs[np.arange(len(y)), y], 1e-12, 1.0))))


def accuracy(probs, y):
    return float(np.mean(np.argmax(probs, axis=1) == y))


def paired_bootstrap(probs_a, probs_b, y, iterations=400, seed=7):
    rng = np.random.default_rng(seed)
    la = -np.log(np.clip(probs_a[np.arange(len(y)), y], 1e-12, 1.0))
    lb = -np.log(np.clip(probs_b[np.arange(len(y)), y], 1e-12, 1.0))
    diff = la - lb
    n = len(diff)
    means = np.empty(iterations)
    for i in range(iterations):
        idx = rng.integers(0, n, n)
        means[i] = diff[idx].mean()
    lo, hi = np.percentile(means, [2.5, 97.5])
    return {"mean": float(diff.mean()), "lo": float(lo), "hi": float(hi),
            "excludes_zero": bool(lo > 0 or hi < 0)}


def build_features(df, base, interactions=False):
    X = df[base].copy()
    if interactions:
        X["p1_x_elo"] = df["p1"] * df["elo_diff"] / 100.0
        X["p2_x_elo"] = df["p2"] * df["elo_diff"] / 100.0
        X["p1_x_pos"] = df["p1"] * df["pos_gap"] / 10.0
        X["p2_x_pos"] = df["p2"] * df["pos_gap"] / 10.0
        X["pX_x_form"] = df["pX"] * df["form_gap"] / 9.0
        X["elo_x_form"] = df["elo_diff"] / 100.0 * df["form_gap"] / 9.0
    return X


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--cutoff", default="2024-07-01")
    parser.add_argument("--placebo-seeds", type=int, default=3)
    args = parser.parse_args()

    df = pd.read_csv(CSV).sort_values("date").reset_index(drop=True)
    train = df[df["date"] < args.cutoff].reset_index(drop=True)
    test = df[df["date"] >= args.cutoff].reset_index(drop=True)
    y_train = train["outcome"].to_numpy()
    y_test = test["outcome"].to_numpy()
    print(f"rows {len(df):,} · train (< {args.cutoff}) {len(train):,} · test {len(test):,}")

    market_test = test[PRICE].to_numpy()
    market_metrics = {"log_loss": log_loss(market_test, y_test), "accuracy": accuracy(market_test, y_test)}
    print(f"MARKET  log loss {market_metrics['log_loss']:.5f} · accuracy {market_metrics['accuracy']*100:.2f}%")

    val_size = max(2000, int(len(train) * 0.10))
    fit_df, val_df = train.iloc[:-val_size].copy(), train.iloc[-val_size:].copy()
    y_fit, y_val = y_train[:-val_size], y_train[-val_size:]

    gbm_tuned = {
        "objective": "multiclass", "num_class": 3, "metric": "multi_logloss",
        "learning_rate": 0.05, "num_leaves": 63, "min_data_in_leaf": 200,
        "feature_fraction": 0.8, "bagging_fraction": 0.8, "bagging_freq": 1,
        "verbosity": -1, "seed": 42, "num_threads": 4,
    }
    gbm_default = {"objective": "multiclass", "num_class": 3, "metric": "multi_logloss",
                   "verbosity": -1, "seed": 42, "num_threads": 4}

    def fit_gbm(features, params, interactions, frames=None, rounds=3000, label_fit=None, return_model=False):
        fr = frames or (fit_df, val_df)
        X_fit = build_features(fr[0], features, interactions)
        X_val = build_features(fr[1], features, interactions)
        X_test = build_features(test, features, interactions)
        yf = y_fit if label_fit is None else label_fit
        t0 = time.time()
        model = lgb.train(params, lgb.Dataset(X_fit, label=yf), num_boost_round=rounds,
                          valid_sets=[lgb.Dataset(X_val, label=y_val, reference=lgb.Dataset(X_fit, label=yf))],
                          callbacks=[lgb.early_stopping(100, verbose=False)])
        probs = model.predict(X_test, num_iteration=model.best_iteration)
        meta = {"engine": "lightgbm", "seconds": round(time.time() - t0, 1),
                "best_iteration": int(model.best_iteration or rounds),
                "log_loss": log_loss(probs, y_test), "accuracy": accuracy(probs, y_test)}
        return (probs, meta, model) if return_model else (probs, meta)

    def fit_logistic(features, interactions, C):
        X_fit = build_features(fit_df, features, interactions)
        X_test = build_features(test, features, interactions)
        scaler = StandardScaler().fit(X_fit)
        t0 = time.time()
        model = LogisticRegression(max_iter=3000, C=C, solver="lbfgs").fit(scaler.transform(X_fit), y_fit)
        probs = model.predict_proba(scaler.transform(X_test))
        meta = {"engine": "logistic", "C": C, "seconds": round(time.time() - t0, 1),
                "log_loss": log_loss(probs, y_test), "accuracy": accuracy(probs, y_test)}
        return probs, meta

    def tune_logistic(features, interactions):
        """Pick C on the chronological validation tail, per feature set. Never the test set."""
        X_fit_t = build_features(fit_df, features, interactions)
        X_val_t = build_features(val_df, features, interactions)
        scaler = StandardScaler().fit(X_fit_t)
        best_c, best_val = 1.0, float("inf")
        for C in [0.003, 0.01, 0.03, 0.1, 0.3, 1.0]:
            m = LogisticRegression(max_iter=2000, C=C, solver="lbfgs").fit(scaler.transform(X_fit_t), y_fit)
            v = log_loss(m.predict_proba(scaler.transform(X_val_t)), y_val)
            if v < best_val:
                best_c, best_val = C, v
        return best_c, best_val

    rungs = [
        ("price only", PRICE, False),
        ("structure only", STRUCTURE, False),
        ("price + structure", PRICE + STRUCTURE, False),
        ("price + structure + ratings", PRICE + STRUCTURE + RATINGS, False),
        ("price + structure + ratings + interactions", PRICE + STRUCTURE + RATINGS, True),
    ]

    print("\nLADDER (both engines, default and tuned)")
    rows, probs_by_name = [], {}
    for label, features, inter in rungs:
        for engine in ["logistic", "gbm"]:
            if engine == "logistic":
                tuned_c, tuned_val = tune_logistic(features, inter)
                print(f"  tuning {label}: C={tuned_c} (validation {tuned_val:.5f})")
                variants = [("default", 1.0, None, None), ("tuned", tuned_c, None, None)]
            else:
                variants = [("default", 1.0, gbm_default, None), ("tuned", 1.0, gbm_tuned, "tuned")]
            for vname, C, params, _ in variants:
                name = f"{engine} · {vname} · {label}"
                if engine == "logistic":
                    probs, meta = fit_logistic(features, inter, C)
                else:
                    probs, meta = fit_gbm(features, params, inter)
                probs_by_name[name] = probs
                rows.append({**meta, "rung": label, "engine": engine, "params": vname,
                             "interactions": inter})
                print(f"  {name:<62} {meta['log_loss']:.5f} · {meta['accuracy']*100:.2f}% · {meta['seconds']}s")

    best_price_name = min([r for r in rows if r["rung"] == "price only"],
                          key=lambda r: r["log_loss"])
    best_price_key = f"{best_price_name['engine']} · {best_price_name['params']} · price only"
    best_price_probs = probs_by_name[best_price_key]
    print(f"\nbest price-only: {best_price_key} ({best_price_name['log_loss']:.5f})")

    for row in rows:
        name = f"{row['engine']} · {row['params']} · {row['rung']}"
        row["vs_market"] = paired_bootstrap(probs_by_name[name], market_test, y_test)
        row["vs_best_price"] = paired_bootstrap(probs_by_name[name], best_price_probs, y_test)

    # Placebo: permute the structural/rating columns within the training window only.
    cols = STRUCTURE + RATINGS
    placebo_results = []
    for seed in range(args.placebo_seeds):
        rng = np.random.default_rng(100 + seed)
        fit_p, val_p = fit_df.copy(), val_df.copy()
        for c in cols:
            fit_p[c] = rng.permutation(fit_p[c].to_numpy())
            val_p[c] = rng.permutation(val_p[c].to_numpy())
        probs, meta = fit_gbm(PRICE + STRUCTURE + RATINGS, gbm_tuned, False, frames=(fit_p, val_p))
        stat = paired_bootstrap(probs, best_price_probs, y_test)
        placebo_results.append({"seed": seed, "log_loss": meta["log_loss"],
                                "accuracy": meta["accuracy"], "vs_best_price": stat})
        print(f"  PLACEBO seed {seed}: log loss {meta['log_loss']:.5f} · Δ vs best price-only "
              f"{stat['mean']:+.5f} [{stat['lo']:+.5f}, {stat['hi']:+.5f}]")

    real_name = "gbm · tuned · price + structure + ratings + interactions"
    real_probs = probs_by_name[real_name]
    real_stat = paired_bootstrap(real_probs, best_price_probs, y_test)
    placebo_mean = float(np.mean([p["vs_best_price"]["mean"] for p in placebo_results]))
    placebo_lo = float(np.min([p["vs_best_price"]["lo"] for p in placebo_results]))
    placebo_hi = float(np.max([p["vs_best_price"]["hi"] for p in placebo_results]))
    print(f"\nREAL challenger: Δ {real_stat['mean']:+.5f} [{real_stat['lo']:+.5f}, {real_stat['hi']:+.5f}]")
    print(f"PLACEBO (3 refits): mean Δ {placebo_mean:+.5f} · range of intervals [{placebo_lo:+.5f}, {placebo_hi:+.5f}]")
    kille = placebo_mean < -0.0005 and placebo_mean < real_stat["mean"] * 0.6
    print("VERDICT:", "the gain is capacity/regularisation, not information" if kille
          else "the features carry information beyond price")

    # Second, disjoint split.
    def second_split(train_end, test_start, test_end):
        tr = df[df["date"] < train_end].reset_index(drop=True)
        te = df[(df["date"] >= test_start) & (df["date"] < test_end)].reset_index(drop=True)
        ytr, yte = tr["outcome"].to_numpy(), te["outcome"].to_numpy()
        val_n = max(1500, int(len(tr) * 0.10))
        fit2, val2 = tr.iloc[:-val_n], tr.iloc[-val_n:]
        yf2, yv2 = ytr[:-val_n], ytr[-val_n:]
        X_fit = build_features(fit2, PRICE + STRUCTURE + RATINGS, True)
        X_val = build_features(val2, PRICE + STRUCTURE + RATINGS, True)
        X_te = build_features(te, PRICE + STRUCTURE + RATINGS, True)
        model = lgb.train(gbm_tuned, lgb.Dataset(X_fit, label=yf2), num_boost_round=3000,
                          valid_sets=[lgb.Dataset(X_val, label=yv2, reference=lgb.Dataset(X_fit, label=yf2))],
                          callbacks=[lgb.early_stopping(100, verbose=False)])
        probs_full = model.predict(X_te, num_iteration=model.best_iteration)
        scaler2 = StandardScaler().fit(fit2[PRICE])
        lr2 = LogisticRegression(max_iter=2000, C=1.0, solver="lbfgs").fit(scaler2.transform(fit2[PRICE]), yf2)
        probs_price = lr2.predict_proba(scaler2.transform(te[PRICE]))
        mkt = te[PRICE].to_numpy()
        stat = paired_bootstrap(probs_full, probs_price, yte)
        print(f"SECOND SPLIT train < {train_end} · test {test_start}→{test_end} · n={len(te):,} · "
              f"full {log_loss(probs_full, yte):.5f} · price {log_loss(probs_price, yte):.5f} · Δ {stat['mean']:+.5f} [{stat['lo']:+.5f}, {stat['hi']:+.5f}]")
        return {"train_end": train_end, "test": [test_start, test_end], "n": int(len(te)),
                "log_loss_full": log_loss(probs_full, yte), "log_loss_price": log_loss(probs_price, yte),
                "delta": stat}

    split2 = second_split("2022-07-01", "2022-07-01", "2023-07-01")

    # Shuffled-label control on the strongest configuration.
    rng = np.random.default_rng(11)
    shuffled = y_fit.copy()
    rng.shuffle(shuffled)
    ctrl_probs, ctrl_meta = fit_gbm(PRICE + STRUCTURE + RATINGS, gbm_tuned, False, rounds=600, label_fit=shuffled)
    control = {"log_loss": ctrl_meta["log_loss"], "accuracy": ctrl_meta["accuracy"]}
    print(f"CONTROL shuffled labels: {control['log_loss']:.5f} → "
          f"{'worse than market (correct)' if control['log_loss'] > market_metrics['log_loss'] else 'SUSPICIOUS'}")

    np.savez_compressed(os.path.join(HERE, "data", "test-probs.npz"),
                        strongest=real_probs, best_price=best_price_probs, market=market_test,
                        y=y_test, p1=test["p1"].to_numpy(), overround=test["overround"].to_numpy(),
                        league=test["league"].to_numpy().astype(str), date=test["date"].to_numpy().astype(str))

    payload = {
        "generatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "cutoff": args.cutoff, "rows": len(df), "train": len(train), "test": len(test),
        "market": market_metrics, "bestPriceOnly": best_price_key, "control_shuffled": control,
        "ladder": rows, "placebo": {"results": placebo_results, "mean": placebo_mean,
                                     "range": [placebo_lo, placebo_hi]},
        "realChallenger": {"name": real_name, **real_stat},
        "verdict": "capacity" if kille else "information",
        "secondSplit": split2,
        "reproduce": "npm run data:export && .venv/bin/python scripts/train_gbm.py",
    }
    with open(OUT, "w") as fh:
        json.dump(payload, fh, indent=2, default=float)
    print(f"\nwrote {OUT}")


if __name__ == "__main__":
    sys.exit(main())
