#!/usr/bin/env python3
"""
The sharp test at the largest resolution football-data.co.uk allows.

Benchmark: Pinnacle closing, de-vigged. Split: train < 2024-07-01, test after.
New information classes on top of the previous pass: cross-book disagreement
(spread across books, deviation from Pinnacle) and referee history.

Every model is scored against the labels of its own rows, and the harness
asserts row alignment and a plausible baseline before any number is trusted.
"""
import json, os, time
import numpy as np
import pandas as pd
import lightgbm as lgb
from sklearn.linear_model import LogisticRegression
from sklearn.preprocessing import StandardScaler

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CSV = os.path.join(HERE, "data", "training.csv")
OUT = os.path.join(HERE, "data", "sharp-ladder.json")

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
BOOKS = ["book_n", "book_sd_home", "book_sd_draw", "book_sd_away", "book_dev_pinnacle"]
REF = ["ref_matches", "ref_home_rate", "ref_goals"]
MOVE = ["mv1", "mvX", "mv2", "mv_home_abs", "mv_known"]
PRICE = ["ps_close_home", "ps_close_draw", "ps_close_away"]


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


PARAMS = {"objective": "multiclass", "num_class": 3, "metric": "multi_logloss",
          "learning_rate": 0.04, "num_leaves": 31, "min_data_in_leaf": 150,
          "feature_fraction": 0.8, "bagging_fraction": 0.8, "bagging_freq": 1,
          "verbosity": -1, "seed": 42, "num_threads": 4}


def fit_predict(engine, Xtr, ytr, Xte):
    if engine == "logistic":
        sc = StandardScaler().fit(Xtr)
        model = LogisticRegression(max_iter=3000, C=1.0, solver="lbfgs").fit(sc.transform(Xtr), ytr)
        return model.predict_proba(sc.transform(Xte))
    val_n = max(800, int(len(Xtr) * 0.10))
    dtr = lgb.Dataset(Xtr.iloc[:-val_n], label=ytr[:-val_n])
    dva = lgb.Dataset(Xtr.iloc[-val_n:], label=ytr[-val_n:], reference=dtr)
    model = lgb.train(PARAMS, dtr, num_boost_round=2000, valid_sets=[dva],
                      callbacks=[lgb.early_stopping(80, verbose=False)])
    return model.predict(Xte, num_iteration=model.best_iteration)


def main():
    df = pd.read_csv(CSV)
    for c in PRICE + ["ps_open_home", "ps_open_draw", "ps_open_away"]:
        df[c] = pd.to_numeric(df[c], errors="coerce")
    df = df[df[PRICE].notna().all(axis=1) & (df["ps_close_home"] > 1)].copy()
    df = df.sort_values("date").reset_index(drop=True)
    assert len(df), "no sharp rows"

    close = df[PRICE].to_numpy(float)
    assert np.allclose(devig(close).sum(axis=1), 1.0, atol=1e-9), "market probabilities must sum to 1"
    pclose = devig(close)

    openp = df[["ps_open_home", "ps_open_draw", "ps_open_away"]].to_numpy(float)
    valid_open = np.isfinite(openp).all(axis=1)
    popen = np.full_like(pclose, np.nan)
    popen[valid_open] = devig(openp[valid_open])
    df["mv1"], df["mvX"], df["mv2"] = (pclose - popen).T
    df["mv_home_abs"] = np.abs(df["mv1"])
    df["mv_known"] = valid_open.astype(float)
    # No opening price means no movement to measure: zero, flagged by mv_known.
    for c in ["mv1", "mvX", "mv2", "mv_home_abs"]:
        df[c] = df[c].fillna(0.0)

    df["ref_known"] = df["ref_matches"].notna().astype(float)
    for c in REF:
        df[c] = pd.to_numeric(df[c], errors="coerce").fillna(0.0)
    for c in BOOKS:
        df[c] = pd.to_numeric(df[c], errors="coerce")
    df = df[df[BOOKS].notna().all(axis=1)]

    margin = (1 / close).sum(axis=1) - 1
    print(f"sharp sample: {len(df):,} · Pinnacle margin {margin.mean()*100:.2f}% · "
          f"{df['date'].min()} → {df['date'].max()}")
    print(f"rows with opening price {valid_open.sum():,} · with books {len(df):,} · "
          f"with referee {int(df['ref_known'].sum()):,}")

    cutoff = "2024-07-01"
    tr_mask = (df["date"] < cutoff).to_numpy()
    te_mask = ~tr_mask
    train, test = df[tr_mask], df[te_mask]
    y = df["outcome"].to_numpy()
    ytr, yte = y[tr_mask], y[te_mask]
    mkt = pclose[te_mask]
    assert len(test) == len(yte) == len(mkt)
    assert (test["date"] >= cutoff).all()
    print(f"train {len(train):,} · test {len(test):,} · test outcomes "
          f"{np.bincount(yte, minlength=3).tolist()}")

    base = ll(mkt, yte)
    assert 0.85 < base < 1.05, f"baseline log loss {base:.4f} is implausible — alignment bug"
    print(f"PINNACLE CLOSING benchmark: log loss {base:.5f} · accuracy {acc(mkt, yte)*100:.2f}%")

    results = {}

    def run(name, base_features, engine="gbm", extra=None):
        cols = base_features + (extra or [])
        Xtr, Xte = train[cols], test[cols]
        assert Xtr.notna().all().all() and Xte.notna().all().all(), f"NaN feature in {name}"
        t0 = time.time()
        probs = fit_predict(engine, Xtr, ytr, Xte)
        assert len(probs) == len(yte), f"row misalignment in {name}"
        r = {"engine": engine, "log_loss": ll(probs, yte), "accuracy": acc(probs, yte),
             "seconds": round(time.time() - t0, 1), "features": len(cols)}
        results[name] = {"meta": r, "probs": probs}
        print(f"  {name:<64} log loss {r['log_loss']:.5f} · acc {r['accuracy']*100:.2f}% · {r['seconds']}s")
        return probs

    print("\nLADDER ON PINNACLE PRICES")
    price_lr = run("logistic · Pinnacle close only", PRICE, "logistic")
    price_gbm = run("gbm · Pinnacle close only", PRICE)
    ps = run("gbm · close + structure", PRICE, extra=STRUCTURE)
    psr = run("gbm · close + structure + ratings", PRICE, extra=STRUCTURE + RATINGS)
    psrb = run("gbm · close + structure + ratings + books", PRICE, extra=STRUCTURE + RATINGS + BOOKS)
    psrbr = run("gbm · close + structure + ratings + books + referee", PRICE, extra=STRUCTURE + RATINGS + BOOKS + REF + ["ref_known"])
    move = run("gbm · close + movement", PRICE, extra=MOVE)
    full = run("gbm · close + everything", PRICE, extra=STRUCTURE + RATINGS + BOOKS + REF + ["ref_known"] + MOVE)

    best_price = price_lr if ll(price_lr, yte) <= ll(price_gbm, yte) else price_gbm
    best_name = "logistic Pinnacle-only" if ll(price_lr, yte) <= ll(price_gbm, yte) else "gbm Pinnacle-only"
    print(f"\nBest price-only: {best_name} ({ll(best_price, yte):.5f})")

    rows = []
    for name, payload in results.items():
        p = payload["probs"]
        b = boot(p, best_price, yte)
        rows.append({"model": name, **payload["meta"], "vs_best_price": b})
        print(f"| {name} | {payload['meta']['log_loss']:.5f} | {payload['meta']['accuracy']*100:.2f}% | "
              f"{b['mean']:+.5f} [{b['lo']:+.5f}, {b['hi']:+.5f}] |")

    decisive = boot(full, best_price, yte)
    print(f"\nDECISIVE: full vs best Pinnacle-only: {decisive['mean']:+.5f} "
          f"[{decisive['lo']:+.5f}, {decisive['hi']:+.5f}] (width {decisive['width']:.4f}) → "
          f"{'structure beats Pinnacle' if decisive['excludes_zero'] and decisive['mean'] < 0 else 'no edge'}")

    print("\nPer-season (full vs best price-only):")
    seasons = {}
    dates = test["date"].to_numpy()
    for season in sorted(set(d[:4] for d in dates)):
        m = np.array([d[:4] == season for d in dates])
        if m.sum() < 300:
            continue
        b = boot(full[m], best_price[m], yte[m])
        seasons[season] = {"n": int(m.sum()), **b}
        print(f"  {season}: n={m.sum():>5} · Δ {b['mean']:+.5f} [{b['lo']:+.5f}, {b['hi']:+.5f}]")

    # Second, earlier fold: train before 2023-07, test the following season.
    # Pooled with the primary fold this is standard walk-forward evaluation and
    # is what gives the width needed to resolve ~0.002.
    def fold_diffs(train_end, test_start, test_end):
        tr = df[df["date"] < train_end]
        te = df[(df["date"] >= test_start) & (df["date"] < test_end)]
        if len(te) < 500:
            return None
        y2tr, y2te = tr["outcome"].to_numpy(), te["outcome"].to_numpy()
        p_price = fit_predict("logistic", tr[PRICE], y2tr, te[PRICE])
        cols = PRICE + STRUCTURE + RATINGS + BOOKS + REF + ["ref_known"] + MOVE
        p_full = fit_predict("gbm", tr[cols], y2tr, te[cols])
        assert len(p_price) == len(y2te) == len(p_full)
        d = -np.log(np.clip(p_full[np.arange(len(y2te)), y2te], 1e-12, 1)) + \
            np.log(np.clip(p_price[np.arange(len(y2te)), y2te], 1e-12, 1))
        print(f"  fold train<{train_end} test {test_start}→{test_end}: n={len(y2te):,} · "
              f"Δ {d.mean():+.5f} · full {ll(p_full, y2te):.5f} · price {ll(p_price, y2te):.5f}")
        return d

    print("\nWALK-FORWARD (earlier fold)")
    d2 = fold_diffs("2023-07-01", "2023-07-01", "2024-07-01")
    d1 = -np.log(np.clip(full[np.arange(len(yte)), yte], 1e-12, 1)) + \
         np.log(np.clip(best_price[np.arange(len(yte)), yte], 1e-12, 1))
    pooled = np.concatenate([d1, d2]) if d2 is not None else d1
    rng = np.random.default_rng(9)
    idx = rng.integers(0, len(pooled), (800, len(pooled)))
    means = pooled[idx].mean(axis=1)
    plo, phi = np.percentile(means, [2.5, 97.5])
    print(f"  pooled walk-forward: n={len(pooled):,} · Δ {pooled.mean():+.5f} "
          f"[{plo:+.5f}, {phi:+.5f}] · width {phi - plo:.4f}")

    json.dump({
        "sample": len(df), "train": len(train), "test": len(test),
        "market_log_loss": base, "market_accuracy": acc(mkt, yte),
        "mean_margin": float(margin.mean()),
        "books_coverage": int(df["book_n"].notna().sum()),
        "referee_coverage": int(df["ref_known"].sum()),
        "ladder": rows, "decisive": {"vs": best_name, **decisive},
        "seasons": seasons,
        "ci_width": decisive["width"],
        "walk_forward": {"pooled_n": int(len(pooled)), "mean": float(pooled.mean()),
                         "lo": float(plo), "hi": float(phi), "width": float(phi - plo),
                         "fold2_n": int(len(d2)) if d2 is not None else 0},
    }, open(OUT, "w"), indent=2)
    print(f"\nwrote {OUT}")


if __name__ == "__main__":
    main()
