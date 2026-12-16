#!/usr/bin/env python3
"""
Fit the contracted prediction stack and rewrite the stored corpus.

This is not a ladder of four feature sets for one 1X2 classifier. It is the
four-model contract in `crack football — Master Data Architecture`:

  Model 1 — Pre-match
      Reads structure, ratings, player/lineup state and the de-vigged closing
      market. Emits 1X2, expected goals per side, expected points, goal heads.

  Model 2 — Match type
      Learned formation/tempo v1. Reads the two formations and the pre-match
      strength block. Emits balanced/open/tight/mismatch probabilities. It is
      silent when either formation is missing; the tactical classes need the
      PPDA/counter/line-height backfill.

  Model 3 — In-game incidents
      Per-minute goal, red-card and penalty hazards. Only the empirical
      hazard shape can be estimated from the 202 event-covered matches; the
      per-minute covariate model needs the 2017→2026 event backfill.

  Model 4 — Real-world simulation
      The served prediction. Scored by the canonical lib/pipeline.js +
      lib/simulation.js path, including the Model 2 modifier only when both
      formations exist. Python never runs a second simulator for evaluation.

Model 1 reads the closing market; Models 2–3 never read a price. Odds are
written beside each prediction as benchmark columns (market1/X/2) as well.
"""
import hashlib
import json
import os
import sqlite3
import subprocess
from datetime import datetime, timezone

import numpy as np
import pandas as pd
from scipy.special import gammaln
from sklearn.linear_model import LogisticRegression, PoissonRegressor
from sklearn.preprocessing import StandardScaler

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FULL_CSV = os.path.join(HERE, "data", "features-all.csv")
TRAINING_CSV = os.path.join(HERE, "data", "training.csv")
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
LINEUP = [
    "home_continuity", "away_continuity", "home_changes", "away_changes",
    "home_absent", "away_absent", "home_unavailable", "away_unavailable",
    "home_starts14", "away_starts14", "home_strength", "away_strength",
    "strength_gap", "continuity_gap", "changes_gap", "starts14_gap",
]
PRICE = ["ps_close_home", "ps_close_draw", "ps_close_away"]
MARKET = ["market_log_p1", "market_log_pX", "market_log_p2"]
# Model 1 reads the closing market when it exists; price_known lets the same
# model cover unpriced matches without inventing a line.
FEATURES = STRUCTURE + RATINGS + LINEUP + ["lineup_known"] + MARKET + ["price_known"]
BASE_FEATURES = STRUCTURE + RATINGS + LINEUP + ["lineup_known"]

# Model 2 v1 reads the two formations and the pre-match strength block. It does
# not read a price, an event or a result.
M2_FEATURES = [
    "home_back", "home_mid", "home_fwd", "away_back", "away_mid", "away_fwd",
    "back_gap", "mid_gap", "fwd_gap",
    "elo_diff", "home_ppg", "away_ppg", "ppg_gap", "home_gd", "away_gd", "pos_gap",
    "home_form_pts", "away_form_pts", "home_rest", "away_rest",
    "strength_gap", "lineup_known",
]

GRID = 6
CLASSES = [f"{home}-{away}" for home in range(GRID) for away in range(GRID)] + ["other"]
HEAD_LABEL = "logistic · same pre-match features"
SCORE_LABEL = "Poisson goals · same pre-match features"

BUCKETS = 18
BUCKET_ALPHA = 5.0
SIMS = 3000
EVAL_SIMS = 2000
RED_OWN = 0.85
RED_OPP = 1.08

MODEL1 = "Model 1 — Pre-match"
MODEL2 = "Model 2 — Match type"
MODEL3 = "Model 3 — In-game incidents"
MODEL4 = "Model 4 — Simulation"

TASKS = {
    "m1": "Expected goals, 1X2, expected points and goal markets from the pre-match block and closing market.",
    "m2": "Match-type class from the two formations and the pre-match strength block (v1).",
    "m3": "Per-minute goal, red-card and penalty hazards conditioned on the match state.",
    "m4": "Minute-by-minute state-machine simulation; the served 1X2 distribution.",
}


def formation_shape(value):
    """Turn a formation string into back / midfield / forward line sizes."""
    try:
        parts = [int(part) for part in str(value or "").split("-") if part.strip().isdigit()]
    except ValueError:
        parts = []
    if len(parts) < 3:
        return None, None, None
    return parts[0], sum(parts[1:-1]), parts[-1]


def match_type_label(home, away):
    total = int(home) + int(away)
    diff = abs(int(home) - int(away))
    if diff >= 3:
        return "mismatch"
    if total >= 3:
        return "open"
    if total <= 1:
        return "tight"
    return "balanced"


def softmax(logits):
    shifted = logits - logits.max(axis=1, keepdims=True)
    exp = np.exp(shifted)
    return exp / exp.sum(axis=1, keepdims=True)


def sigmoid(values):
    return 1.0 / (1.0 + np.exp(-values))


def top_scores(lambdas_home, lambdas_away):
    positions = np.arange(GRID)
    size = len(lambdas_home)
    log_fact = gammaln(positions + 1)
    out = []
    for start in range(0, size, 20000):
        lh = lambdas_home[start:start + 20000][:, None]
        la = lambdas_away[start:start + 20000][:, None]
        home_pmf = np.exp(-lh + positions[None, :] * np.log(lh) - log_fact[None, :])
        away_pmf = np.exp(-la + positions[None, :] * np.log(la) - log_fact[None, :])
        joint = (home_pmf[:, :, None] * away_pmf[:, None, :]).reshape(len(lh), GRID * GRID)
        other = np.clip(1.0 - joint.sum(axis=1), 0.0, 1.0)
        dist = np.concatenate([joint, other[:, None]], axis=1)
        best = np.argsort(-dist, axis=1)[:, :3]
        rows = dist[np.arange(len(dist))[:, None], best]
        for index in range(len(dist)):
            out.append(json.dumps([
                [CLASSES[int(best[index, 0])], round(float(rows[index, 0]), 4)],
                [CLASSES[int(best[index, 1])], round(float(rows[index, 1]), 4)],
                [CLASSES[int(best[index, 2])], round(float(rows[index, 2]), 4)],
            ]))
    return out


def fit_model(frame, columns, y):
    fill = frame[columns].median().fillna(0.0)
    X = frame[columns].fillna(fill)
    scaler = StandardScaler().fit(X)
    model = LogisticRegression(max_iter=4000, C=1.0, solver="lbfgs").fit(
        scaler.transform(X), y
    )
    artifact = {
        "features": list(columns),
        "mean": scaler.mean_.tolist(),
        "scale": scaler.scale_.tolist(),
        "fill": fill.reindex(columns).tolist(),
        "coef": model.coef_.tolist(),
        "intercept": model.intercept_.tolist(),
    }
    return artifact


def score_matrix(frame, model, columns):
    fill = pd.Series(model["fill"], index=columns)
    X = frame[columns].fillna(fill)
    z = (X.to_numpy(float) - np.asarray(model["mean"])) / np.asarray(model["scale"])
    probs = softmax(z @ np.asarray(model["coef"]).T + np.asarray(model["intercept"]))
    return z, probs


def show(value, digits=5):
    """Metrics are None when a window has no rows — a thin corpus can lack a
    priced holdout entirely. Print that honestly instead of crashing."""
    return "n/a" if value is None else f"{value:.{digits}f}"


def test_metrics(probs, labels):
    if not len(labels):
        return {"n": 0, "log_loss": None, "accuracy": None}
    picked = probs.argmax(axis=1)
    loss = -np.log(np.maximum(probs[np.arange(len(labels)), labels], 1e-12)).mean()
    return {"n": int(len(labels)), "log_loss": float(loss), "accuracy": float((picked == labels).mean())}


def binary_metrics(preds, actual):
    """Calibration of a binary market: mean prediction, mean actual, bias,
    Brier and log loss. This is how a single-match miss is separated from a
    systematically miscalibrated probability."""
    preds = np.asarray(preds, dtype=float)
    actual = np.asarray(actual, dtype=float)
    if not len(actual):
        return {"n": 0}
    p = np.clip(preds, 1e-6, 1 - 1e-6)
    return {
        "n": int(len(actual)),
        "predicted": float(preds.mean()),
        "actual": float(actual.mean()),
        "bias": float((preds - actual).mean()),
        "brier": float(((preds - actual) ** 2).mean()),
        "log_loss": float(-(actual * np.log(p) + (1 - actual) * np.log(1 - p)).mean()),
    }


def incident_parameters(con):
    """Empirical minute hazards from every match with an event timeline."""
    matches = con.execute("SELECT COUNT(DISTINCT match_key) FROM match_events").fetchone()[0]
    goals = con.execute(
        "SELECT minute, side FROM match_events WHERE type = 'goal' AND minute IS NOT NULL"
    ).fetchall()
    reds = con.execute(
        "SELECT COUNT(*) FROM match_events WHERE type = 'red'"
    ).fetchone()[0]
    penalties = con.execute(
        "SELECT COUNT(*) FROM match_events WHERE type = 'goal' AND LOWER(COALESCE(body,'')) LIKE '%penalty%'"
    ).fetchone()[0]
    yellows = con.execute(
        "SELECT COUNT(*) FROM match_events WHERE type = 'yellow'"
    ).fetchone()[0]

    counts = np.zeros(BUCKETS)
    home_goals = 0
    for minute, side in goals:
        minute = max(1, min(120, int(minute)))
        counts[min(17, (minute - 1) // 5)] += 1
        if side == "home":
            home_goals += 1
    total_goals = int(counts.sum())
    # Dirichlet-style smoothing keeps an empty bucket from zeroing a minute.
    share = (counts + BUCKET_ALPHA) / (total_goals + BUCKET_ALPHA * BUCKETS)
    shape = (share * BUCKETS).round(6).tolist()

    return {
        "trained_matches": int(matches),
        "goals": total_goals,
        "reds": int(reds),
        "penalties": int(penalties),
        "yellows": int(yellows),
        "home_goal_share": float(home_goals / total_goals) if total_goals else 0.5,
        "goal_shape": shape,
        "red_per_min": float(reds / (matches * 2 * 90)) if matches else 0.0,
        "penalty_share": float(penalties / total_goals) if total_goals else 0.0,
        "yellow_per_match": float(yellows / matches) if matches else 0.0,
        "red_effect": {"own": RED_OWN, "opp": RED_OPP},
        "bucket_minutes": 5,
    }


def read_optional_table(con, name, sql, columns):
    """Derived stores are created by the script that fills them, so a freshly
    reset database may not have one yet. An empty frame with the expected
    columns is the correct answer: those matches simply have no lineup state."""
    found = con.execute(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", (name,)
    ).fetchone()
    if not found:
        return pd.DataFrame(columns=columns)
    return pd.read_sql_query(sql, con)


def main():
    source = FULL_CSV if os.path.exists(FULL_CSV) else TRAINING_CSV
    df = pd.read_csv(source, dtype={"key": str}).drop_duplicates("key")
    for column in PRICE:
        df[column] = pd.to_numeric(df[column], errors="coerce")

    con = sqlite3.connect(DB)
    lineup = read_optional_table(
        con,
        "match_lineup_features",
        "SELECT * FROM match_lineup_features",
        [
            "key", "home_continuity", "away_continuity", "home_changes", "away_changes",
            "home_absent", "away_absent", "home_unavailable", "away_unavailable",
            "home_starts14", "away_starts14", "home_strength", "away_strength",
        ],
    )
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
    df["price_known"] = df[PRICE].notna().all(axis=1).astype(int)
    # De-vigged closing probabilities, logged exactly like the live scorer.
    market = np.full((len(df), 3), np.nan)
    priced_rows = df["price_known"] == 1
    raw = df.loc[priced_rows, PRICE].to_numpy(float)
    if len(raw):
        inv = 1.0 / raw
        market[priced_rows.to_numpy()] = np.log(inv / inv.sum(axis=1, keepdims=True))
    for index, name in enumerate(MARKET):
        df[name] = market[:, index]

    formations = read_optional_table(
        con,
        "match_lineups",
        "SELECT match_key, home_formation, away_formation FROM match_lineups",
        ["match_key", "home_formation", "away_formation"],
    )
    df = df.merge(formations, left_on="key", right_on="match_key", how="left")
    df = df.drop(columns=["match_key"], errors="ignore")
    for side in ("home", "away"):
        parsed = df[f"{side}_formation"].apply(formation_shape)
        df[f"{side}_back"] = parsed.map(lambda value: value[0])
        df[f"{side}_mid"] = parsed.map(lambda value: value[1])
        df[f"{side}_fwd"] = parsed.map(lambda value: value[2])
    for part in ("back", "mid", "fwd"):
        df[f"{part}_gap"] = df[f"home_{part}"] - df[f"away_{part}"]

    # Fit on whatever the database holds. The old fixed 2024-07-01 cutoff and
    # ten-thousand-match floor only ever described the nine-season corpus; a
    # fresh database has to learn from the matches it actually has. The holdout
    # is the most recent fifth, and it falls back to in-sample fitting when
    # there is not enough history to spare.
    MIN_TRAIN = 40
    MIN_TEST = 20
    df = df[df["date"] >= "2017-07-01"].copy()
    df = df.sort_values(["date", "key"]).reset_index(drop=True)
    df["inputs_known"] = df[STRUCTURE + RATINGS].notna().mean(axis=1)
    if len(df) < MIN_TRAIN:
        raise SystemExit(
            f"need at least {MIN_TRAIN} finished matches to fit the stack; the corpus has {len(df)}"
        )

    cutoff = str(df["date"].max())
    in_sample = True
    test_size = max(MIN_TEST, int(round(len(df) * 0.2)))
    if len(df) - test_size >= MIN_TRAIN:
        boundary = str(df["date"].iloc[len(df) - test_size])
        held_out = df[df["date"] >= boundary]
        fitted = df[df["date"] < boundary]
        if len(fitted) >= MIN_TRAIN and fitted["outcome"].nunique() >= 2 and held_out["outcome"].nunique() >= 2:
            cutoff = boundary
            in_sample = False
    train_all = df.copy() if in_sample else df[df["date"] < cutoff].copy()
    print(
        f"split: {'in-sample (no holdout yet)' if in_sample else f'train before {cutoff}'} · "
        f"{len(train_all):,} train · {0 if in_sample else int((df['date'] >= cutoff).sum())} holdout"
    )

    model1 = fit_model(train_all, FEATURES, train_all["outcome"].to_numpy())
    model1.update({
        "label": MODEL1,
        "task": TASKS["m1"],
        "status": "active",
        "trained_rows": int(len(train_all)),
        "reads": ["team_windows", "match_ratings (Elo, rest, congestion)", "player_windows",
                  "availability_snapshots", "replacement_profiles", "lineup state",
                  "de-vigged closing market when a price exists"],
        "does_not_read": ["match_events", "match_state"],
        "emits": ["expected goals per side", "p1/pX/p2", "expected points",
                  "goal heads", "market-versus-model difference"],
    })
    print(f"trained Model 1: {len(train_all):,} matches · {len(FEATURES)} features · closing market included")

    # Goal heads share Model 1's matrix and training window.
    heads_frame = train_all[FEATURES].fillna(pd.Series(model1["fill"], index=FEATURES))
    scaler = StandardScaler().fit(heads_frame)
    z_train = scaler.transform(heads_frame)
    train_all = train_all.assign(
        over25=(train_all["home_score"] + train_all["away_score"] > 2.5).astype(int),
        btts=((train_all["home_score"] > 0) & (train_all["away_score"] > 0)).astype(int),
    )
    over_model = LogisticRegression(max_iter=4000, C=1.0, solver="lbfgs").fit(
        z_train, train_all["over25"].to_numpy()
    )
    btts_model = LogisticRegression(max_iter=4000, C=1.0, solver="lbfgs").fit(
        z_train, train_all["btts"].to_numpy()
    )
    home_goals = PoissonRegressor(alpha=0.1, max_iter=1000).fit(
        z_train, train_all["home_score"].to_numpy(float)
    )
    away_goals = PoissonRegressor(alpha=0.1, max_iter=1000).fit(
        z_train, train_all["away_score"].to_numpy(float)
    )
    heads = {
        "over25": {
            "label": "Over/Under 2.5 goals", "detail": HEAD_LABEL,
            "features": FEATURES, "trained_rows": int(len(train_all)),
            "coef": over_model.coef_.tolist(), "intercept": over_model.intercept_.tolist(),
        },
        "btts": {
            "label": "Both teams to score", "detail": HEAD_LABEL,
            "features": FEATURES, "trained_rows": int(len(train_all)),
            "coef": btts_model.coef_.tolist(), "intercept": btts_model.intercept_.tolist(),
        },
        "score": {
            "label": SCORE_LABEL, "features": FEATURES, "trained_rows": int(len(train_all)),
            "grid": GRID, "classes": CLASSES,
            "home": {"coef": home_goals.coef_.tolist(), "intercept": float(home_goals.intercept_)},
            "away": {"coef": away_goals.coef_.tolist(), "intercept": float(away_goals.intercept_)},
        },
    }

    # Model 2 v1: learn match tempo from the 15k matches that have both
    # formations, using only pre-match shape/strength features. This is not the
    # map's full tactical classifier; that needs the PPDA/counter/style backfill.
    m2_source = df[
        df["home_back"].notna() & df["away_back"].notna()
        & df["home_mid"].notna() & df["away_mid"].notna()
        & df["home_fwd"].notna() & df["away_fwd"].notna()
    ].copy()
    m2_source["match_type"] = [
        match_type_label(home, away)
        for home, away in zip(m2_source["home_score"], m2_source["away_score"])
    ]
    m2_cutoff = "2025-07-01"
    m2_classes = sorted(m2_source["match_type"].unique()) if len(m2_source) else []
    M2_MIN_ROWS = 30
    if len(m2_source) < M2_MIN_ROWS or len(m2_classes) < 2:
        # Model 2 is silent when a side's formation is missing; it is equally
        # silent when the corpus holds no formation-complete fixture to learn
        # from, rather than inventing classes from nothing.
        m2_test_metrics = {"n": 0, "log_loss": None, "accuracy": None}
        model2 = {
            "label": MODEL2,
            "task": TASKS["m2"],
            "status": "silent",
            "version": "formation-tempo-v1",
            "trained_matches": int(len(m2_source)),
            "classes": [],
            "test": m2_test_metrics,
            "features": list(M2_FEATURES),
            "mean": [0.0] * len(M2_FEATURES),
            "scale": [1.0] * len(M2_FEATURES),
            "fill": [0.0] * len(M2_FEATURES),
            "coef": [],
            "intercept": [],
            "reads": ["home/away formation", "back/midfield/forward line sizes",
                      "pre-match strength, form and rest", "lineup availability"],
            "emits": ["match-type class", "scoring-pattern probabilities"],
            "reason": (
                f"Silent: {len(m2_source):,} fixture(s) carry both formations, which is not "
                "enough to learn a match type from. It stays silent rather than guessing."
            ),
        }
        print(f"Model 2 v1: silent — {len(m2_source):,} formation-complete matches")
    else:
        m2_train = m2_source[m2_source["date"] < m2_cutoff].copy()
        m2_test = m2_source[m2_source["date"] >= m2_cutoff].copy()
        m2_index = {name: index for index, name in enumerate(m2_classes)}
        m2_eval = fit_model(m2_train, M2_FEATURES, m2_train["match_type"].to_numpy())
        _, m2_test_probs = score_matrix(m2_test, m2_eval, M2_FEATURES)
        m2_test_metrics = test_metrics(
            m2_test_probs,
            np.array([m2_index[name] for name in m2_test["match_type"]]),
        )
        m2_final = fit_model(m2_source, M2_FEATURES, m2_source["match_type"].to_numpy())
        model2 = {
            "label": MODEL2,
            "task": TASKS["m2"],
            "status": "active",
            "version": "formation-tempo-v1",
            "trained_matches": int(len(m2_source)),
            "classes": m2_classes,
            "test": m2_test_metrics,
            "reads": ["home/away formation", "back/midfield/forward line sizes",
                      "pre-match strength, form and rest", "lineup availability"],
            "emits": ["match-type class", "scoring-pattern probabilities"],
            "reason": (
                "v1 learns match tempo (open, balanced, tight, mismatch) from the matches with "
                "both formations. The map's tactical classes (possession-dominant, "
                "counterattacking, high pressing, low block, physical) need the PPDA/counter/"
                "line-height style backfill before they can be learned rather than assigned."
            ),
            **m2_final,
        }
        print(f"trained Model 2 v1: {len(m2_source):,} matches · test {m2_test_metrics}")

    incidents = incident_parameters(con)
    event_matches = {
        row[0] for row in con.execute("SELECT DISTINCT match_key FROM match_events").fetchall()
    }
    print(
        f"Model 3 hazards: {incidents['trained_matches']} event-covered matches · "
        f"{incidents['goals']} goals · {incidents['reds']} reds"
    )

    model3 = {
        "label": MODEL3,
        "task": TASKS["m3"],
        "status": "provisional",
        "trained_matches": incidents["trained_matches"],
        "goals": incidents["goals"],
        "reds": incidents["reds"],
        "penalties": incidents["penalties"],
        "yellows": incidents["yellows"],
        "home_goal_share": incidents["home_goal_share"],
        "goal_shape": incidents["goal_shape"],
        "red_per_min": incidents["red_per_min"],
        "penalty_share": incidents["penalty_share"],
        "yellow_per_match": incidents["yellow_per_match"],
        "red_effect": incidents["red_effect"],
        "bucket_minutes": incidents["bucket_minutes"],
        "reads": ["match_events", "match_state", "player_windows",
                  "replacement_profiles", "availability_snapshots"],
        "emits": ["goal timing hazard", "first-goal hazard", "red-card hazard",
                  "penalty share", "substitution timing"],
        "reason": (
            "The minute shape, home share and red-card rate are estimated from the 202 stored "
            "event timelines. The per-minute covariate model needs the full 2017→2026 event "
            "backfill before it can be fitted rather than smoothed."
        ),
    }
    model4 = {
        "label": MODEL4,
        "task": TASKS["m4"],
        "status": "active",
        "sims": SIMS,
        "reads": ["Model 1 expected goals", "Model 2 class (when available)",
                  "Model 3 hazards", "match state as it develops"],
        "emits": ["scenario distribution", "win/draw/loss curve", "comeback and collapse "
                  "probabilities", "final score distribution", "uncertainty"],
        "engine": (
            "Minute state machine. Each minute samples a home and away goal from the "
            "Model 3 hazard scaled to Model 1's expected goals, samples red cards, and "
            "changes the remaining intensity while a side is a man down. It never averages "
            "the other models' probabilities."
        ),
    }

    z1, probs1 = score_matrix(df, model1, FEATURES)
    p_over = sigmoid(z1 @ np.asarray(heads["over25"]["coef"], dtype=float).ravel()
                     + float(heads["over25"]["intercept"][0]))
    p_btts = sigmoid(z1 @ np.asarray(heads["btts"]["coef"], dtype=float).ravel()
                     + float(heads["btts"]["intercept"][0]))
    lam_home = np.exp(z1 @ np.asarray(heads["score"]["home"]["coef"], dtype=float).ravel()
                      + float(heads["score"]["home"]["intercept"]))
    lam_away = np.exp(z1 @ np.asarray(heads["score"]["away"]["coef"], dtype=float).ravel()
                      + float(heads["score"]["away"]["intercept"]))
    tops = top_scores(lam_home, lam_away)

    test_mask = np.ones(len(df), dtype=bool) if in_sample else (df["date"] >= cutoff).to_numpy()
    test_labels = df.loc[test_mask, "outcome"].to_numpy()
    metrics = {"m1": test_metrics(probs1[test_mask], test_labels), "m2": m2_test_metrics}
    priced_test = test_mask & (df["price_known"] == 1).to_numpy()
    metrics["m1_priced"] = test_metrics(
        probs1[priced_test], df.loc[priced_test, "outcome"].to_numpy()
    )
    # Ablation: the same model without the closing market, on exactly the
    # priced test rows. This is how the market's contribution is measured.
    no_odds = fit_model(train_all, BASE_FEATURES, train_all["outcome"].to_numpy())
    _, no_odds_probs = score_matrix(df, no_odds, BASE_FEATURES)
    metrics["m1_no_odds"] = test_metrics(
        no_odds_probs[priced_test], df.loc[priced_test, "outcome"].to_numpy()
    )

    # Model 4 is evaluated by the canonical JS pipeline: the same artifact,
    # the same Model 2 silence rule, the same de-vigged inputs and the same
    # seeded simulation the Prediction tab uses. Python does not run a second
    # simulator here.
    eval_mask = np.array([
        key in event_matches and (in_sample or date >= cutoff)
        for key, date in zip(df["key"], df["date"])
    ])
    event_positions = np.flatnonzero(eval_mask)
    formation_positions = np.array([
        position for position in m2_source[m2_source["date"] >= m2_cutoff].index
        if position not in set(event_positions.tolist())
    ], dtype=int)
    eval_specs = [(int(position), "events") for position in event_positions]
    eval_specs += [(int(position), "formation") for position in formation_positions]
    eval_values_columns = list(dict.fromkeys(FEATURES + M2_FEATURES))
    eval_rows = []
    label_index = {"H": 0, "D": 1, "A": 2, "X": 1}
    for position, split in eval_specs:
        row = df.iloc[position]
        values = {
            name: (None if pd.isna(row[name]) else float(row[name]))
            for name in eval_values_columns
        }
        raw_label = row["outcome"]
        label = label_index.get(str(raw_label).strip().upper())
        if label is None:
            label = int(float(raw_label))
        eval_rows.append({
            "key": str(row["key"]),
            "seed_key": str(row["key"]),
            "split": split,
            "outcome": label,
            "values": values,
            "sims": EVAL_SIMS,
        })
    pre_eval = os.path.join(HERE, "data", "predict-model.pre-eval.json")
    with open(pre_eval, "w") as fh:
        json.dump({"models": {"m1": model1, "m2": model2, "m3": model3, "m4": model4},
                   "heads": heads, "version": "pre-eval"}, fh)
    eval_input = os.path.join(HERE, "data", "eval-m4.json")
    eval_output = os.path.join(HERE, "data", "eval-m4-out.json")
    with open(eval_input, "w") as fh:
        json.dump({"rows": eval_rows}, fh)
    subprocess.run(
        ["node", "scripts/eval-m4.mjs", "--artifact", pre_eval,
         "--input", eval_input, "--output", eval_output, "--sims", str(EVAL_SIMS)],
        cwd=HERE, check=True,
    )
    with open(eval_output) as fh:
        evaluated = json.load(fh)["rows"]
    event_rows = [row for row in evaluated if row.get("split") == "events" and row.get("m4")]
    formation_rows = [row for row in evaluated if row.get("split") == "formation" and row.get("m4")]
    sim_probs = np.asarray([row["m4"] for row in event_rows])
    m1_event_probs = np.asarray([row["m1"] for row in event_rows])
    sim_labels = np.array([row["outcome"] for row in event_rows])
    metrics["m4"] = test_metrics(sim_probs, sim_labels)
    metrics["m4"]["sims"] = EVAL_SIMS
    metrics["m4"]["pipeline"] = "canonical lib/pipeline.js + lib/drl.js"
    metrics["m4"]["m2_rows"] = int(sum(1 for row in event_rows if row.get("m2")))
    metrics["m1_events"] = test_metrics(m1_event_probs, sim_labels)
    if formation_rows:
        formation_probs = np.asarray([row["m4"] for row in formation_rows])
        formation_labels = np.array([row["outcome"] for row in formation_rows])
        metrics["m4_formation"] = test_metrics(formation_probs, formation_labels)
        metrics["m4_formation"]["sims"] = EVAL_SIMS
        metrics["m4_formation"]["pipeline"] = "canonical pipeline + Model 2 modifier"
        metrics["m4_formation"]["m2_rows"] = int(sum(1 for row in formation_rows if row.get("m2")))
        metrics["m1_formation"] = test_metrics(
            np.asarray([row["m1"] for row in formation_rows]), formation_labels
        )
    metrics["m3"] = {
        "trained_matches": incidents["trained_matches"],
        "goals": incidents["goals"],
        "reds": incidents["reds"],
        "penalties": incidents["penalties"],
        "goal_shape": incidents["goal_shape"],
        "red_per_min": incidents["red_per_min"],
    }
    # Calibration report: aggregate alignment, not a single scoreline. M1's
    # goal heads and M4's simulated goal markets are measured separately.
    actual_home = df["home_score"].to_numpy(float)
    actual_away = df["away_score"].to_numpy(float)
    actual_over = (actual_home + actual_away > 2.5).astype(float)
    actual_btts = ((actual_home > 0) & (actual_away > 0)).astype(float)
    calibration = {
        "window": "in-sample (no holdout yet)" if in_sample else f"{cutoff}+",
        "m1": {
            "n": int(test_mask.sum()),
            "over25": binary_metrics(p_over[test_mask], actual_over[test_mask]),
            "btts": binary_metrics(p_btts[test_mask], actual_btts[test_mask]),
        },
    }
    score_lookup = {
        str(row["key"]): (int(row["home_score"]), int(row["away_score"]))
        for _, row in df.iterrows()
    }
    for split, label in (("events", "m4_event"), ("formation", "m4_formation")):
        part = [row for row in evaluated if row.get("split") == split]
        if not part:
            continue
        over_pred, over_true, btts_pred, btts_true, top_hits = [], [], [], [], []
        for row in part:
            score = score_lookup.get(str(row["key"]))
            if not score:
                continue
            home, away = score
            over_pred.append(float(row["m4_over25"]))
            over_true.append(1.0 if home + away > 2.5 else 0.0)
            btts_pred.append(float(row["m4_btts"]))
            btts_true.append(1.0 if home > 0 and away > 0 else 0.0)
            top_hits.append(1.0 if any(
                str(entry[0]) == f"{home}-{away}" for entry in row.get("m4_top", [])
            ) else 0.0)
        calibration[label] = {
            "n": len(over_true),
            "over25": binary_metrics(over_pred, over_true),
            "btts": binary_metrics(btts_pred, btts_true),
            "top1_score_hit": float(np.mean(top_hits)) if top_hits else None,
        }
    print(f"Model 4 calibration (formation): {calibration.get('m4_formation')}")
    print(f"Model 4 held-out simulation: {metrics['m4']}")
    print(f"Model 1 on the same event window: {metrics['m1_events']}")

    priced = df["price_known"] == 1
    market = np.full((len(df), 3), np.nan)
    raw = df.loc[priced, PRICE].to_numpy(float)
    inv = 1.0 / raw
    market[priced.to_numpy()] = inv / inv.sum(axis=1, keepdims=True)

    fingerprint = hashlib.sha256(
        json.dumps({"m1": {k: model1[k] for k in ("features", "mean", "scale", "fill", "coef", "intercept")},
                    "heads": heads, "m3": {k: model3[k] for k in ("goal_shape", "red_per_min", "home_goal_share")}},
                   sort_keys=True).encode("utf-8")
    ).hexdigest()[:12]
    stamp = datetime.now(timezone.utc).isoformat()
    version = f"{fingerprint}-{stamp.replace('-', '').replace(':', '').split('.')[0]}"

    keys = df["key"].to_numpy()
    lineup_flags = df["lineup_known"].to_numpy()
    known = df["inputs_known"].to_numpy()
    rows = []
    for index in range(len(df)):
        benchmark = market[index]
        rows.append((
            keys[index], MODEL1, version, int(model1["trained_rows"]), cutoff, stamp,
            float(probs1[index, 0]), float(probs1[index, 1]), float(probs1[index, 2]),
            None if np.isnan(benchmark[0]) else float(benchmark[0]),
            None if np.isnan(benchmark[1]) else float(benchmark[1]),
            None if np.isnan(benchmark[2]) else float(benchmark[2]),
            int(lineup_flags[index]), float(known[index]),
            float(p_over[index]), float(p_btts[index]), tops[index],
            float(lam_home[index]), float(lam_away[index]),
        ))

    con.executescript("""
      DROP TABLE IF EXISTS match_predictions;
      CREATE TABLE match_predictions (
        key TEXT NOT NULL,
        model TEXT NOT NULL,
        model_version TEXT NOT NULL,
        trained_rows INTEGER NOT NULL,
        trained_until TEXT NOT NULL,
        created_at TEXT NOT NULL,
        p1 REAL NOT NULL, pX REAL NOT NULL, p2 REAL NOT NULL,
        market1 REAL, marketX REAL, market2 REAL,
        lineup_known INTEGER NOT NULL DEFAULT 0,
        inputs_known REAL NOT NULL DEFAULT 1,
        p_over25 REAL, p_btts REAL, score_top TEXT,
        lambda_home REAL, lambda_away REAL,
        PRIMARY KEY (key, model)
      );
      CREATE INDEX IF NOT EXISTS idx_predictions_key ON match_predictions (key);
    """)
    with con:
        con.executemany(
            "INSERT OR REPLACE INTO match_predictions VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            rows,
        )
    balance = con.execute(
        "SELECT model, COUNT(*) FROM match_predictions GROUP BY model ORDER BY model"
    ).fetchall()
    con.close()

    payload = {
        "trained_until": cutoff,
        "created_at": stamp,
        "version": version,
        "fingerprint": fingerprint,
        "odds_policy": ("Model 1 reads the de-vigged closing market plus a price-known flag; "
                        "the deep reinforcement model is odds-free and reads earlier results only. "
                        "The closing line remains the benchmark."),
        "models": {"m1": model1},
        "heads": heads,
        "test_metrics": metrics,
        "calibration": calibration,
        "notes": [
            "Model 1 is the priced benchmark; the deep RL model (scripts/train-drl.mjs) is the served prediction.",
            "Models 2–4 were removed with the deep RL replacement.",
            "Model 1 uses the closing market when it exists; the deep RL model is odds-free.",
        ],
    }
    with open(ARTIFACT, "w") as fh:
        json.dump(payload, fh, indent=2)

    print(f"source {source}")
    print(f"Model 1 matrix ({len(FEATURES)}): {', '.join(FEATURES)}")
    print(f"trained before {cutoff}: {len(train_all):,} matches")
    print(f"run {stamp} · version {version}")
    print(f"stored {len(rows):,} prediction rows across {len(df):,} matches")
    for label, count in balance:
        print(f"  {count:>7,}  {label}")
    accuracy = metrics["m1"]["accuracy"]
    print(f"Model 1: log loss {show(metrics['m1']['log_loss'])} · accuracy {show(None if accuracy is None else accuracy * 100, 2)}%")
    print(f"Model 1 priced: {show(metrics['m1_priced']['log_loss'])} · odds-free ablation: {show(metrics['m1_no_odds']['log_loss'])}")
    print("deep RL: fitted next by scripts/train-drl.mjs (environment + self-play Q-learning)")
    print(f"wrote {ARTIFACT}")


if __name__ == "__main__":
    main()
