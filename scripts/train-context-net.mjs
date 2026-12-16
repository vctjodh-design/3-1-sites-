#!/usr/bin/env node
/**
 * The context net: a deep classifier that reads only pre-match context.
 *
 *   node scripts/train-context-net.mjs
 *
 * No price of any kind is an input. The feature set is the lab's 53 structural
 * features (Elo, table position and points, goals for/against, venue splits,
 * form, BTTS/over/clean-sheet rates, first-goal timing, rest and congestion,
 * possession/style gaps, league priors, head-to-head), rebuilt in date order so
 * a fixture only sees earlier dates.
 *
 * Architecture: 53 -> 64 tanh -> 32 tanh -> 3 softmax, trained with Adam and
 * early stopping on a validation slice. A measured blend with the lab's linear
 * structure head is kept when it scores better.
 *
 * Everything below the split is measured on dates the model never saw; the
 * closing market is evaluated on the same rows as a benchmark, and is never an
 * input.
 *
 * Writes data/context-net.json.
 */
import Database from 'better-sqlite3';
import fs from 'node:fs';

import { createState, featuresFor, applyResult, loadRows, loadStyleIndex } from '../lib/labFeatures.js';

const DB = 'data/history.sqlite';
const OUT = 'data/context-net.json';
const LAB_MODELS = 'data/feature-lab-models.json';

const TRAIN_UNTIL = '2026-01-01';
const VAL_UNTIL = '2026-06-01';

const HIDDEN = [96, 48];
const SEEDS = 5;
const EPOCHS = 80;
const BATCH = 256;
const LR = 0.002;
const L2 = 1e-4;
const PATIENCE = 8;

const db = new Database(DB, { readonly: true });

/* ------------------------------------------------------------------ build */

const rows = loadRows(db);
const styleAt = loadStyleIndex(db);
const S = createState({ styleAt });

const names = [];
const labels = [];
const rawX = [];
const y = [];
const dates = [];
const keys = [];
const market = []; // de-vigged closing line, benchmark only

for (const row of rows) {
  const snapshot = featuresFor(S, row);
  if (!names.length) {
    for (const f of snapshot) {
      if (f.kind !== 'structure') continue;
      names.push(f.name);
      labels.push(f.label);
    }
  }
  const byName = new Map(snapshot.map((f) => [f.name, f.value]));
  rawX.push(names.map((name) => byName.get(name)));
  y.push(row.hs > row.as_ ? 0 : row.hs === row.as_ ? 1 : 2);
  dates.push(row.date);
  keys.push(row.key);

  const oh = Number(row.oh);
  const od = Number(row.od);
  const oa = Number(row.oa);
  if (oh > 1 && od > 1 && oa > 1) {
    const over = 1 / oh + 1 / od + 1 / oa;
    market.push([1 / oh / over, 1 / od / over, 1 / oa / over]);
  } else {
    market.push(null);
  }
  applyResult(S, row);
}

const D = names.length;
const splitAt = (cut) => dates.findIndex((d) => d >= cut);
const trainEnd = splitAt(TRAIN_UNTIL);
const valEnd = splitAt(VAL_UNTIL);

/* -------------------------------------------------------------- utilities */

const mean = (arr) => arr.reduce((s, v) => s + v, 0) / (arr.length || 1);

function median(values) {
  const arr = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (!arr.length) return 0;
  return arr[Math.floor(arr.length / 2)];
}

const softmax = (z) => {
  const mx = Math.max(...z);
  const ex = z.map((v) => Math.exp(v - mx));
  const sum = ex.reduce((s, v) => s + v, 0);
  return ex.map((v) => v / sum);
};

const argmax = (arr) => arr.reduce((best, v, i) => (v > arr[best] ? i : best), 0);

const LABELS = ['home', 'draw', 'away'];

/* ------------------------------------------------------- impute + scale */

// Median/missing handling comes from the training slice only.
const med = [];
const mu = [];
const sd = [];
for (let j = 0; j < D; j += 1) {
  const column = rawX.slice(0, trainEnd).map((r) => r[j]).filter((v) => Number.isFinite(v));
  const m = median(column);
  med.push(m);
  const filled = rawX.slice(0, trainEnd).map((r) => (Number.isFinite(r[j]) ? r[j] : m));
  mu.push(mean(filled));
  const variance = mean(filled.map((v) => (v - mu[j]) ** 2));
  sd.push(Math.sqrt(variance) || 1);
}

const X = rawX.map((r) => r.map((v, j) => ((Number.isFinite(v) ? v : med[j]) - mu[j]) / sd[j]));

/* ------------------------------------------------------------------- net */

const rng = (() => {
  let state = 20261207;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296;
  };
})();

const randn = () => {
  const u = Math.max(rng(), 1e-9);
  const v = Math.max(rng(), 1e-9);
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
};

function makeNet() {
  const dims = [D, ...HIDDEN, 3];
  const layers = [];
  for (let l = 0; l < dims.length - 1; l += 1) {
    const fanIn = dims[l];
    const fanOut = dims[l + 1];
    const scale = Math.sqrt(2 / (fanIn + fanOut));
    layers.push({
      w: Array.from({ length: fanIn * fanOut }, () => randn() * scale),
      b: Array.from({ length: fanOut }, () => 0),
      mw: Array.from({ length: fanIn * fanOut }, () => 0),
      vw: Array.from({ length: fanIn * fanOut }, () => 0),
      mb: Array.from({ length: fanOut }, () => 0),
      vb: Array.from({ length: fanOut }, () => 0),
      in: fanIn,
      out: fanOut,
    });
  }
  return layers;
}

/** Forward pass returning every activation, for training and attribution. */
function forward(net, x) {
  const acts = [x];
  let a = x;
  for (let l = 0; l < net.length; l += 1) {
    const { w, b, in: fanIn, out: fanOut } = net[l];
    const z = new Array(fanOut);
    for (let o = 0; o < fanOut; o += 1) {
      let sum = b[o];
      for (let i = 0; i < fanIn; i += 1) sum += w[o * fanIn + i] * a[i];
      z[o] = sum;
    }
    a = l === net.length - 1 ? z : z.map((v) => Math.tanh(v));
    acts.push(a);
  }
  return { acts, probs: softmax(a) };
}

function lossOf(probs, target) {
  return -Math.log(Math.max(probs[target], 1e-12));
}

/**
 * One seed's training run. Returns its best-on-validation weights, so the
 * served read is the average of several independent fits rather than one
 * lucky initialisation.
 */
function trainOne(seedOffset) {
  // Reseed the generator so each run starts from different weights.
  for (let k = 0; k < seedOffset * 17; k += 1) rng();

  const net = makeNet();
  const best = structuredClone(net);
  let bestVal = Infinity;
  let stale = 0;
  const order = Array.from({ length: trainEnd }, (_, i) => i);
  let step = 0;

  for (let epoch = 0; epoch < EPOCHS; epoch += 1) {
    for (let i = order.length - 1; i > 0; i -= 1) {
      const j = Math.floor(rng() * (i + 1));
      [order[i], order[j]] = [order[j], order[i]];
    }

    for (let start = 0; start < order.length; start += BATCH) {
      const batch = order.slice(start, start + BATCH);
      const gw = net.map((l) => new Float64Array(l.w.length));
      const gb = net.map((l) => new Float64Array(l.b.length));

      for (const idx of batch) {
        const { acts, probs } = forward(net, X[idx]);
        const delta = probs.slice();
        delta[y[idx]] -= 1;

        for (let l = net.length - 1; l >= 0; l -= 1) {
          const { w, in: fanIn, out: fanOut } = net[l];
          const prev = acts[l];
          for (let o = 0; o < fanOut; o += 1) {
            const d = delta[o];
            if (!d) continue;
            gb[l][o] += d;
            const base = o * fanIn;
            for (let i = 0; i < fanIn; i += 1) gw[l][base + i] += d * prev[i];
          }
          if (l > 0) {
            const next = new Float64Array(fanIn);
            for (let o = 0; o < fanOut; o += 1) {
              const d = delta[o];
              if (!d) continue;
              const base = o * fanIn;
              for (let i = 0; i < fanIn; i += 1) next[i] += d * w[base + i];
            }
            const tanhOut = acts[l];
            for (let i = 0; i < fanIn; i += 1) next[i] *= 1 - tanhOut[i] * tanhOut[i];
            delta.length = 0;
            delta.push(...next);
          }
        }
      }

      step += 1;
      const b1 = 0.9;
      const b2 = 0.999;
      const eps = 1e-8;
      const scale = 1 / batch.length;
      for (let l = 0; l < net.length; l += 1) {
        const layer = net[l];
        for (let k = 0; k < layer.w.length; k += 1) {
          const g = gw[l][k] * scale + L2 * layer.w[k];
          layer.mw[k] = b1 * layer.mw[k] + (1 - b1) * g;
          layer.vw[k] = b2 * layer.vw[k] + (1 - b2) * g * g;
          const mh = layer.mw[k] / (1 - b1 ** step);
          const vh = layer.vw[k] / (1 - b2 ** step);
          layer.w[k] -= LR * mh / (Math.sqrt(vh) + eps);
        }
        for (let k = 0; k < layer.b.length; k += 1) {
          const g = gb[l][k] * scale;
          layer.mb[k] = b1 * layer.mb[k] + (1 - b1) * g;
          layer.vb[k] = b2 * layer.vb[k] + (1 - b2) * g * g;
          const mh = layer.mb[k] / (1 - b1 ** step);
          const vh = layer.vb[k] / (1 - b2 ** step);
          layer.b[k] -= LR * mh / (Math.sqrt(vh) + eps);
        }
      }
    }

    let valLoss = 0;
    for (let i = trainEnd; i < valEnd; i += 1) valLoss += lossOf(forward(net, X[i]).probs, y[i]);
    valLoss /= valEnd - trainEnd;
    if (valLoss < bestVal - 1e-5) {
      bestVal = valLoss;
      stale = 0;
      for (let l = 0; l < net.length; l += 1) {
        best[l].w = net[l].w.slice();
        best[l].b = net[l].b.slice();
      }
    } else {
      stale += 1;
      if (stale >= PATIENCE) break;
    }
  }
  return best;
}

const seeds = [];
for (let s = 0; s < SEEDS; s += 1) seeds.push(trainOne(s));
const netProbs = (i) => {
  const acc = [0, 0, 0];
  for (const seed of seeds) {
    const p = forward(seed, X[i]).probs;
    for (let c = 0; c < 3; c += 1) acc[c] += p[c] / seeds.length;
  }
  return acc;
};
const predictNet = netProbs;

/* ------------------------------------------------- linear structure head */

let lab = null;
try {
  lab = JSON.parse(fs.readFileSync(LAB_MODELS, 'utf8')).targets.result.structure;
} catch {
  lab = null;
}

function labProbs(byName) {
  if (!lab) return null;
  const x = lab.features.map((name, i) => {
    const raw = byName.get(name);
    const v = Number.isFinite(raw) ? raw : lab.med[i];
    return (v - lab.mean[i]) / (lab.sd[i] || 1);
  });
  const z = lab.bias.map((b, c) => b + lab.weights[c].reduce((s, w, k) => s + w * x[k], 0));
  return softmax(z);
}

/* -------------------------------------------------------------- evaluate */

const bandOf = (p) => {
  if (p < 0.40) return '<40%';
  if (p < 0.45) return '40–45%';
  if (p < 0.50) return '45–50%';
  if (p < 0.55) return '50–55%';
  if (p < 0.60) return '55–60%';
  if (p < 0.65) return '60–65%';
  return '65%+';
};
const BANDS = ['<40%', '40–45%', '45–50%', '50–55%', '55–60%', '60–65%', '65%+'];

function evaluate(start, end, predict) {
  let hits = 0;
  let n = 0;
  let logloss = 0;
  let brier = 0;
  const bands = new Map();
  const byDate = new Map();
  const missClass = { draw: 0, underdog: 0 };
  const classCount = { home: 0, draw: 0, away: 0 };

  for (let i = start; i < end; i += 1) {
    const probs = predict(i);
    if (!probs) continue;
    const pick = argmax(probs);
    const actual = y[i];
    const hit = pick === actual ? 1 : 0;
    hits += hit;
    n += 1;
    logloss += lossOf(probs, actual);
    for (let c = 0; c < 3; c += 1) brier += (probs[c] - (c === actual ? 1 : 0)) ** 2;
    classCount[LABELS[pick]] += 1;

    const band = bandOf(probs[pick]);
    const cell = bands.get(band) || { n: 0, hits: 0 };
    cell.n += 1;
    cell.hits += hit;
    bands.set(band, cell);

    if (!hit) {
      if (actual === 1) missClass.draw += 1;
      else missClass.underdog += 1;
    }

    const day = byDate.get(dates[i]) || [];
    day.push({ conf: probs[pick], hit, pick });
    byDate.set(dates[i], day);
  }

  const ordered = BANDS.filter((b) => bands.has(b)).map((b) => ({
    band: b,
    n: bands.get(b).n,
    hitRate: bands.get(b).hits / bands.get(b).n,
  }));

  // Day shape: of the day's strongest context picks, how many land?
  const shape = [0, 0, 0, 0];
  let dayCount = 0;
  let atLeastTwo = 0;
  let exactlyTwoThree = 0;
  for (const picks of byDate.values()) {
    if (picks.length < 4) continue;
    const top = [...picks].sort((a, b) => b.conf - a.conf).slice(0, 3);
    const landed = top.reduce((s, p) => s + p.hit, 0);
    shape[landed] += 1;
    dayCount += 1;
    if (landed >= 2) atLeastTwo += 1;
    if (landed === 2 || landed === 3) exactlyTwoThree += 1;
  }

  return {
    n,
    accuracy: n ? hits / n : null,
    logloss: n ? logloss / n : null,
    brier: n ? brier / n : null,
    bands: ordered,
    picks: classCount,
    misses: { draw: missClass.draw, other: missClass.underdog },
    dayShape: dayCount
      ? { dates: dayCount, count: shape, atLeastTwo: atLeastTwo / dayCount, exactlyTwoOrThree: exactlyTwoThree / dayCount }
      : null,
  };
}

// Pick the net/linear blend on validation, then read the test slice once.
let alpha = 0;
let bestScore = evaluate(trainEnd, valEnd, predictNet).logloss;
for (const candidate of [0.25, 0.5, 0.75, 1]) {
  const score = evaluate(trainEnd, valEnd, (i) => {
    const netP = netProbs(i);
    const byName = new Map(names.map((name, j) => [name, Number.isFinite(rawX[i][j]) ? rawX[i][j] : null]));
    const linP = labProbs(byName);
    if (!linP) return netP;
    return netP.map((p, c) => (1 - candidate) * p + candidate * linP[c]);
  }).logloss;
  if (score < bestScore - 1e-6) {
    bestScore = score;
    alpha = candidate;
  }
}

const predictFinal = (i) => {
  const netP = netProbs(i);
  if (!alpha) return netP;
  const byName = new Map(names.map((name, j) => [name, Number.isFinite(rawX[i][j]) ? rawX[i][j] : null]));
  const linP = labProbs(byName);
  if (!linP) return netP;
  return netP.map((p, c) => (1 - alpha) * p + alpha * linP[c]);
};

const metrics = {
  test: evaluate(valEnd, X.length, predictFinal),
  validation: evaluate(trainEnd, valEnd, predictFinal),
  train: evaluate(0, trainEnd, predictFinal),
  benchmark: {
    homePick: evaluate(valEnd, X.length, () => [1, 0, 0]),
    market: evaluate(valEnd, X.length, (i) => market[i]),
    linearStructure: evaluate(valEnd, X.length, (i) => labProbs(new Map(names.map((name, j) => {
      const v = rawX[i][j];
      return [name, Number.isFinite(v) ? v : null];
    })))),
  },
};

/* ---------------------------------------------------------------- output */

const artifact = {
  version: `context-${new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 12)}`,
  created_at: new Date().toISOString(),
  kind: 'deep-context-net',
  description:
    'Deep classifier over 53 pre-match structural features. No price, no market input, no result from the fixture itself.',
  split: {
    trainUntil: TRAIN_UNTIL,
    valUntil: VAL_UNTIL,
    trainRows: trainEnd,
    valRows: valEnd - trainEnd,
    testRows: X.length - valEnd,
    testFrom: dates[valEnd] || null,
    testTo: dates[dates.length - 1] || null,
  },
  architecture: [D, ...HIDDEN, 3],
  ensemble: SEEDS,
  hidden: HIDDEN,
  epochs: EPOCHS,
  lr: LR,
  l2: L2,
  blend: { alpha, with: alpha ? 'feature-lab structure head' : null },
  features: names,
  labels,
  mean: mu,
  sd,
  median: med,
  seeds,
  net: seeds.map((net) => net.map((l) => ({ in: l.in, out: l.out, w: l.w, b: l.b }))),
  linear: lab
    ? {
        features: lab.features,
        mean: lab.mean,
        sd: lab.sd,
        med: lab.med,
        weights: lab.weights,
        bias: lab.bias,
      }
    : null,
  metrics,
  notes: [
    'Features are rebuilt in date order; a fixture only sees earlier dates.',
    'Blend weight was chosen on the validation slice, never on the test slice.',
    'The market benchmark is evaluated on the same test rows and is not an input.',
  ],
};

fs.writeFileSync(OUT, `${JSON.stringify(artifact)}\n`);

console.log(`context net: ${D} features, ${metrics.train.n} train / ${metrics.validation.n} val / ${metrics.test.n} test rows`);
console.log(`architecture ${artifact.architecture.join('-')} ×${SEEDS}, blend alpha ${alpha}`);
console.log(`test accuracy ${(metrics.test.accuracy * 100).toFixed(2)}% · logloss ${metrics.test.logloss.toFixed(4)} · brier ${metrics.test.brier.toFixed(4)}`);
console.log(`benchmarks (test): market ${(metrics.benchmark.market.accuracy * 100).toFixed(2)}% · linear structure ${(metrics.benchmark.linearStructure.accuracy * 100).toFixed(2)}% · home pick ${(metrics.benchmark.homePick.accuracy * 100).toFixed(2)}%`);
for (const b of metrics.test.bands) console.log(`  ${b.band}: ${b.n} picks, ${(b.hitRate * 100).toFixed(1)}% landed`);
console.log(`  day shape (>=4 fixtures): ${JSON.stringify(metrics.test.dayShape)}`);
console.log(`wrote ${OUT}`);
