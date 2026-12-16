#!/usr/bin/env python3
"""
imi_train.py - Stage 1 behavioural cloning on the extracted samples.

A permutation-invariant policy: every player is a token (self + 10 teammates +
11 opponents), a small multi-head attention stack pools the scene, and two heads
predict the focal player's next velocity and, when the frame is labelled, the
discrete on-ball action. Player profiles (pace, stamina, weak foot, work rates)
are part of the self token, so the policy can learn that a fast winger and a
holding midfielder react differently to the same picture.

Validation is a held-out *match* (Metrica game 2), never held-out frames, and it
is scored against two honest baselines: standing still, and continuing at the
current velocity.

Usage
  python3 scripts/imi_train.py                       # default 8 epochs
  python3 scripts/imi_train.py --epochs 20 --hidden 96
"""

from __future__ import annotations

import argparse
import json
import time
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
DATA = ROOT / "data" / "processed" / "imitation"

ACTION_NAMES = ["pass", "shot", "carry", "duel"]


def torch_import():
    import torch
    import torch.nn as nn

    return torch, nn


def build_model(torch, nn, hidden: int, heads: int, layers: int, n_actions: int):
    class Block(nn.Module):
        def __init__(self):
            super().__init__()
            self.attn = nn.MultiheadAttention(hidden, heads, batch_first=True, dropout=0.0)
            self.norm1 = nn.LayerNorm(hidden)
            self.ff = nn.Sequential(nn.Linear(hidden, hidden * 2), nn.ReLU(), nn.Linear(hidden * 2, hidden))
            self.norm2 = nn.LayerNorm(hidden)

        def forward(self, x, pad_mask):
            attended, _ = self.attn(x, x, x, key_padding_mask=pad_mask, need_weights=False)
            x = self.norm1(x + attended)
            return self.norm2(x + self.ff(x))

    class Policy(nn.Module):
        def __init__(self):
            super().__init__()
            self.entity = nn.Sequential(nn.Linear(5, hidden), nn.ReLU(), nn.Linear(hidden, hidden))
            self.self_proj = nn.Sequential(nn.Linear(12 + 5, hidden), nn.ReLU(), nn.Linear(hidden, hidden))
            self.type_emb = nn.Embedding(3, hidden)
            self.blocks = nn.ModuleList([Block() for _ in range(layers)])
            self.vel_head = nn.Sequential(nn.Linear(hidden * 2, hidden), nn.ReLU(), nn.Linear(hidden, 2))
            # Start as "keep going at the current velocity" and let the scene
            # features explain only the deviation. Without this the MSE regression
            # collapses to the average velocity, which is worse than persistence.
            nn.init.zeros_(self.vel_head[-1].weight)
            nn.init.zeros_(self.vel_head[-1].bias)
            self.act_head = nn.Sequential(nn.Linear(hidden * 2, hidden), nn.ReLU(), nn.Linear(hidden, n_actions))

        def forward(self, self_x, mates, mates_mask, opps, opps_mask):
            b = self_x.shape[0]
            me = self.self_proj(self_x).unsqueeze(1)
            mt = self.entity(mates) + self.type_emb.weight[0]
            op = self.entity(opps) + self.type_emb.weight[1]
            tokens = torch.cat([me + self.type_emb.weight[2], mt, op], dim=1)
            mask = torch.cat(
                [
                    torch.zeros(b, 1, dtype=torch.bool, device=self_x.device),
                    mates_mask < 0.5,
                    opps_mask < 0.5,
                ],
                dim=1,
            )
            for block in self.blocks:
                tokens = block(tokens, mask)
            pooled_others = torch.cat([mt, op], dim=1)
            weights = torch.cat([mates_mask, opps_mask], dim=1).unsqueeze(-1)
            denom = weights.sum(1).clamp(min=1.0)
            mean_others = (pooled_others * weights).sum(1) / denom
            scene = torch.cat([tokens[:, 0], mean_others], dim=1)
            delta = 0.3 * self.vel_head(scene)
            return self_x[:, 2:4] + delta, self.act_head(scene)

    return Policy()


def tensors(npz, torch, idx=None):
    out = {}
    for key in ("self", "mates", "mates_mask", "opps", "opps_mask", "y_vel", "y_act", "prof"):
        arr = npz[key] if idx is None else npz[key][idx]
        out[key] = torch.from_numpy(np.ascontiguousarray(arr))
    # the profile rides in the self token: 12 scene features + 5 attributes
    out["self"] = torch.cat([out["self"], out["prof"]], dim=1)
    return out


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--epochs", type=int, default=8)
    ap.add_argument("--batch", type=int, default=512)
    ap.add_argument("--lr", type=float, default=2e-3)
    ap.add_argument("--hidden", type=int, default=64)
    ap.add_argument("--heads", type=int, default=4)
    ap.add_argument("--layers", type=int, default=2)
    ap.add_argument("--action-weight", type=float, default=0.5)
    ap.add_argument("--samples", type=str, default=str(DATA / "stage1_samples.npz"))
    ap.add_argument("--out", type=str, default=str(DATA))
    args = ap.parse_args()

    torch, nn = torch_import()
    torch.manual_seed(0)
    npz = np.load(args.samples)
    meta = json.loads((Path(args.samples).parent / "meta.json").read_text())
    split = npz["split"]

    tr = np.where(split == 0)[0]
    va = np.where(split == 1)[0]
    if len(va) == 0:
        raise SystemExit("no validation rows (split==1); rebuild with metrica game 2")

    model = build_model(torch, nn, args.hidden, args.heads, args.layers, len(ACTION_NAMES))
    opt = torch.optim.AdamW(model.parameters(), lr=args.lr, weight_decay=1e-4)
    mse = nn.MSELoss()
    ce = nn.CrossEntropyLoss(ignore_index=-1)

    tr_t = tensors(npz, torch, tr)
    va_t = tensors(npz, torch, va)
    n = len(tr)
    started = time.time()
    history = []

    for epoch in range(1, args.epochs + 1):
        model.train()
        order = torch.randperm(n)
        total, seen = 0.0, 0
        for start in range(0, n, args.batch):
            idx = order[start : start + args.batch]
            sb = {k: v[idx] for k, v in tr_t.items()}
            vel, act = model(sb["self"], sb["mates"], sb["mates_mask"], sb["opps"], sb["opps_mask"])
            loss = mse(vel, sb["y_vel"])
            if (sb["y_act"] >= 0).any():
                loss = loss + args.action_weight * ce(act, sb["y_act"])
            opt.zero_grad()
            loss.backward()
            opt.step()
            total += float(loss.item()) * len(idx)
            seen += len(idx)
        entry = {"epoch": epoch, "train_loss": round(total / max(seen, 1), 5)}
        history.append(entry)
        print(f"  epoch {epoch:>2}  train {entry['train_loss']:.5f}  ({time.time() - started:.0f}s)", flush=True)

    model.eval()
    with torch.no_grad():
        vel, act = model(va_t["self"], va_t["mates"], va_t["mates_mask"], va_t["opps"], va_t["opps_mask"])
        model_mae = float((vel - va_t["y_vel"]).abs().sum(1).mean()) * 10  # back to m/s, per-axis sum
        model_axis_mae = float((vel - va_t["y_vel"]).abs().mean()) * 10
        zero_mae = float(va_t["y_vel"].abs().sum(1).mean()) * 10
        cont_mae = float((va_t["self"][:, 2:4] - va_t["y_vel"]).abs().sum(1).mean()) * 10
        cont_axis = float((va_t["self"][:, 2:4] - va_t["y_vel"]).abs().mean()) * 10

        labelled = va_t["y_act"] >= 0
        if int(labelled.sum()) > 0:
            pred = act[labelled].argmax(1)
            truth = va_t["y_act"][labelled]
            acc = float((pred == truth).float().mean())
            counts = np.bincount(truth.numpy(), minlength=len(ACTION_NAMES))
            majority = float(counts.max() / counts.sum())
            per_class = {
                ACTION_NAMES[i]: {
                    "n": int(counts[i]),
                    "precision": round(float((pred[truth == i] == i).float().mean()), 3) if counts[i] else None,
                    "recall": round(float((truth[pred == i] == i).float().mean()), 3) if int((pred == i).sum()) else None,
                }
                for i in range(len(ACTION_NAMES))
                if counts[i]
            }
        else:
            acc = majority = None
            per_class = {}

        # on-ball subset: the frames where the focal player actually has the ball
        ob = va_t["self"][:, 10] > 0.5
        ob_mae = float((vel[ob] - va_t["y_vel"][ob]).abs().sum(1).mean()) * 10 if int(ob.sum()) else None

    per_match = []
    match_ids = npz["match"][va]
    for mid in np.unique(match_ids):
        sub = np.where(match_ids == mid)[0]
        sel = torch.from_numpy(np.ascontiguousarray(sub))
        with torch.no_grad():
            v, _ = model(
                va_t["self"][sel], va_t["mates"][sel], va_t["mates_mask"][sel],
                va_t["opps"][sel], va_t["opps_mask"][sel],
            )
        per_match.append(
            {
                "match": meta["matches"][int(mid)]["name"],
                "rows": int(len(sub)),
                "mae_sum_xy_ms": round(float((v - va_t["y_vel"][sel]).abs().sum(1).mean()) * 10, 3),
                "baseline_continue_ms": round(
                    float((va_t["self"][sel][:, 2:4] - va_t["y_vel"][sel]).abs().sum(1).mean()) * 10, 3
                ),
            }
        )

    report = {
        "trained_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "config": {
            "epochs": args.epochs, "batch": args.batch, "lr": args.lr, "hidden": args.hidden,
            "heads": args.heads, "layers": args.layers, "action_weight": args.action_weight,
        },
        "data": {
            "rows_train": int(len(tr)), "rows_val": int(len(va)), "fps": meta["fps"],
            "val_matches": [m["name"] for m in meta["matches"] if m["split"] == "val"],
            "action_counts": meta["action_counts"],
        },
        "velocity_ms": {
            "model_mae_sum_xy": round(model_mae, 3),
            "model_mae_per_axis": round(model_axis_mae, 3),
            "baseline_still_mae_sum_xy": round(zero_mae, 3),
            "baseline_continue_mae_sum_xy": round(cont_mae, 3),
            "baseline_continue_mae_per_axis": round(cont_axis, 3),
            "on_ball_rows": int(ob.sum()),
            "on_ball_mae_sum_xy": round(ob_mae, 3) if ob_mae is not None else None,
            "skill_vs_continue_pct": round(100 * (1 - model_mae / cont_mae), 1) if cont_mae else None,
        },
        "action": {
            "rows_labelled": int(labelled.sum()),
            "accuracy": round(acc, 4) if acc is not None else None,
            "majority_class_accuracy": round(majority, 4) if majority is not None else None,
            "per_class": per_class,
        },
        "per_val_match": per_match,
        "history": history,
        "seconds": round(time.time() - started, 1),
    }

    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)
    torch.save({"state_dict": model.state_dict(), "config": report["config"], "features": meta["features"]},
               out_dir / "stage1_policy.pt")
    (out_dir / "report.json").write_text(json.dumps(report, indent=2))

    print(json.dumps({k: report[k] for k in ("velocity_ms", "action", "per_val_match", "seconds")}, indent=2))
    print(f"-> {out_dir / 'report.json'}\n-> {out_dir / 'stage1_policy.pt'}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
