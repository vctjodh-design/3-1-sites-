#!/usr/bin/env node
/**
 * The score net: a deep model of the scoreline itself.
 *
 *   node scripts/train-score-net.mjs
 *
 * The 1X2 classifier can only say "draw" as one of three labels, so it has no
 * way to represent what a draw looks like — how many goals, who fails to score,
 * whether both sides trade one. This model outputs the joint distribution over
 * 36 scorelines (0-5 goals each, 5 meaning "five or more") and the draw read is
 * summed off that grid. Nothing about a draw is inferred from a price.
 *
 * Inputs are the lab's 53 pre-match structural features, rebuilt in date order
 * so a fixture only sees matches dated strictly earlier. Architecture is
 * 53 -> 96 tanh -> 48 tanh -> 36 softmax, five seeds averaged, Adam with early
 * stopping on a validation slice.
 *
 * Benchmarks on the same held-out rows: the empirical score grid, an
 * independent Poisson fitted from the same team rates, and the existing
 * context net's implied draw. Writes data/score-net.json.
 */
import Database from 'better-sqlite3';
import fs from 'node:fs';

import { createState, featuresFor, drawSignalsFor, applyResult, loadRows, loadStyleIndex } from '../lib/labFeatures.js';

const DB = 'data/history.sqlite';
const OUT = process.env.OUT || 'data/score-net.json';
// The served model includes the draw signals; DRAW=0 trains the plain 53-feature
// comparison instead.
const DRAW_SIGNALS = process.env.DRAW !== '0';
const CONTEXT = 'data/context-net.json';

const TRAIN_UNTIL = '2026-01-01';
const VAL_UNTIL = '2026-06-01';

const MAX = 5; // goals per side, 5 = "five or more"
const CELLS = (MAX + 1) * (MAX + 1);
const HIDDEN = [96, 48];
const SEEDS = 5;
const EPOCHS = 90;
const BATCH = 256;
const LR = 0.0015;
const L2 = 1e-4;
const PATIENCE = 9;

const db = new Database(DB, { readonly: true });

/* ------------------------------------------------------------------ build */

const rows = loadRows(db);
const styleAt = loadStyleIndex(db);
const S = createState({ styleAt });

const names = [];
const labels = [];
const rawX = [];
const homeGoals = [];
const awayGoals = [];
const cell = [];
const dates = [];
const market = []; // de-vigged closing draw probability, benchmark only

const clamp = (v) => Math.min(MAX, Math.max(0, v));
const cellIndex = (h, a) => clamp(h) * (MAX + 1) + clamp(a);

for (const row of rows) {
  const snapshot = DRAW_SIGNALS ? [...featuresFor(S, row), ...drawSignalsFor(S, row)] : featuresFor(S, row);
  if (!names.length) {
    for (const f of snapshot) {
      if (f.kind !== 'structure') continue;
      names.push(f.name);
      labels.push(f.label);
    }
  }
  const byName = new Map(snapshot.map((f) => [f.name, f.value]));
  rawX.push(names.map((name) => byName.get(name)));
  homeGoals.push(clamp(Number(row.hs)));
  awayGoals.push(clamp(Number(row.as_)));
  cell.push(cellIndex(Number(row.hs), Number(row.as_)));
  dates.push(row.date);

  const oh = Number(row.oh);
  const od = Number(row.od);
  const oa = Number(row.oa);
  market.push(oh > 1 && od > 1 && oa > 1 ? 1 / od / (1 / oh + 1 / od + 1 / oa) : null);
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
  return arr.length ? arr[Math.floor(arr.length / 2)] : 0;
}
const softmax = (z) => {
  const mx = Math.max(...z);
  const ex = z.map((v) => Math.exp(v - mx));
  const sum = ex.reduce((s, v) => s + v, 0);
  return ex.map((v) => v / sum);
};
const argmax = (arr) => arr.reduce((best, v, i) => (v > arr[best] ? i : best), 0);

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
  let state = 20261208;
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
  const dims = [D, ...HIDDEN, CELLS];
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

function forward(net, x) {
  const acts = [x];
  let a = x;
  for (let l = 0; l < net.length; l += 1) {
    const { w, b, in: fanIn, out: fanOut } = net[l];
    const z = new Array(fanOut);
    for (let o = 0; o < fanOut; o += 1) {
      let sum = b[o];
      const base = o * fanIn;
      for (let i = 0; i < fanIn; i += 1) sum += w[base + i] * a[i];
      z[o] = sum;
    }
    a = l === net.length - 1 ? z : z.map((v) => Math.tanh(v));
    acts.push(a);
  }
  return { acts, probs: softmax(a) };
}

const lossOf = (probs, target) => -Math.log(Math.max(probs[target], 1e-12));

function trainOne(seedOffset) {
  for (let k = 0; k < seedOffset * 23; k += 1) rng();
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
        delta[cell[idx]] -= 1;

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
            for (let i = 0; i < fanIn; i += 1) delta.push(next[i]);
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
          layer.w[k] -= (LR * (layer.mw[k] / (1 - b1 ** step))) / (Math.sqrt(layer.vw[k] / (1 - b2 ** step)) + eps);
        }
        for (let k = 0; k < layer.b.length; k += 1) {
          const g = gb[l][k] * scale;
          layer.mb[k] = b1 * layer.mb[k] + (1 - b1) * g;
          layer.vb[k] = b2 * layer.vb[k] + (1 - b2) * g * g;
          layer.b[k] -= (LR * (layer.mb[k] / (1 - b1 ** step))) / (Math.sqrt(layer.vb[k] / (1 - b2 ** step)) + eps);
        }
      }
    }

    let valLoss = 0;
    for (let i = trainEnd; i < valEnd; i += 1) valLoss += lossOf(forward(net, X[i]).probs, cell[i]);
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
  const acc = new Array(CELLS).fill(0);
  for (const seed of seeds) {
    const p = forward(seed, X[i]).probs;
    for (let c = 0; c < CELLS; c += 1) acc[c] += p[c] / seeds.length;
  }
  return acc;
};

/* -------------------------------------------------------------- baselines */

// The empirical grid the training slice actually produced.
const globalGrid = new Array(CELLS).fill(1); // Laplace on every cell
for (let i = 0; i < trainEnd; i += 1) globalGrid[cell[i]] += 1;
{
  const total = globalGrid.reduce((s, v) => s + v, 0);
  for (let c = 0; c < CELLS; c += 1) globalGrid[c] /= total;
}

const poisson = (lambda) => {
  const pmf = [];
  let term = Math.exp(-lambda);
  let sum = 0;
  for (let k = 0; k <= MAX; k += 1) {
    if (k === MAX) {
      pmf.push(Math.max(1e-6, 1 - sum));
      break;
    }
    pmf.push(Math.max(1e-6, term));
    sum += term;
    term *= lambda / (k + 1);
  }
  return pmf;
};

/** A plain independent-Poisson scoreline model from the two sides' goal rates. */
function poissonGrid(i) {
  const byName = new Map(names.map((name, j) => [name, rawX[i][j]]));
  const val = (key, fallback) => (Number.isFinite(byName.get(key)) ? byName.get(key) : fallback);
  const lg = val('lg_goals', 2.7);
  const half = lg / 2;
  const attH = val('gf_h', half);
  const defH = val('ga_h', half);
  const attA = val('gf_a', half);
  const defA = val('ga_a', half);
  const lh = Math.max(0.15, (attH + defA) / 2);
  const la = Math.max(0.15, (attA + defH) / 2);
  const ph = poisson(lh);
  const pa = poisson(la);
  const grid = new Array(CELLS);
  for (let h = 0; h <= MAX; h += 1) for (let a = 0; a <= MAX; a += 1) grid[h * (MAX + 1) + a] = ph[h] * pa[a];
  const total = grid.reduce((s, v) => s + v, 0);
  return grid.map((v) => v / total);
}

/* ------------------------------------------- the existing context net read */

let context = null;
try {
  context = JSON.parse(fs.readFileSync(CONTEXT, 'utf8'));
} catch {
  context = null;
}

function contextDraw(i) {
  if (!context) return null;
  const byName = new Map(names.map((name, j) => [name, rawX[i][j]]));
  const vec = context.features.map((name, j) => {
    const raw = byName.get(name);
    const value = Number.isFinite(raw) ? raw : context.median[j];
    return (value - context.mean[j]) / (context.sd[j] || 1);
  });
  const acc = [0, 0, 0];
  for (const layers of context.net) {
    let a = vec;
    for (let l = 0; l < layers.length; l += 1) {
      const { w, b, in: fanIn, out: fanOut } = layers[l];
      const z = new Array(fanOut);
      for (let o = 0; o < fanOut; o += 1) {
        let sum = b[o];
        const base = o * fanIn;
        for (let k = 0; k < fanIn; k += 1) sum += w[base + k] * a[k];
        z[o] = sum;
      }
      a = l === layers.length - 1 ? softmax(z) : z.map((v) => Math.tanh(v));
    }
    for (let c = 0; c < 3; c += 1) acc[c] += a[c] / context.net.length;
  }
  const lin = context.linear;
  if (lin) {
    const lx = lin.features.map((name, j) => {
      const raw = byName.get(name);
      const value = Number.isFinite(raw) ? raw : lin.med[j];
      return (value - lin.mean[j]) / (lin.sd[j] || 1);
    });
    const z = lin.bias.map((b, c) => b + lin.weights[c].reduce((s, w, k) => s + w * lx[k], 0));
    const lp = softmax(z);
    const alpha = Number(context.blend?.alpha) || 0;
    for (let c = 0; c < 3; c += 1) acc[c] = (1 - alpha) * acc[c] + alpha * lp[c];
  }
  return acc[1];
}

/* -------------------------------------------------------------- evaluate */

const cellDraw = (grid) => {
  let p = 0;
  for (let h = 0; h <= MAX; h += 1) p += grid[h * (MAX + 1) + h];
  return p;
};
const cellAt = (grid, h, a) => grid[cellIndex(h, a)];
const resultOf = (grid) => {
  let home = 0;
  let draw = 0;
  for (let h = 0; h <= MAX; h += 1) {
    for (let a = 0; a <= MAX; a += 1) {
      const p = grid[h * (MAX + 1) + a];
      if (h > a) home += p;
      else if (h === a) draw += p;
    }
  }
  return { home, draw, away: Math.max(0, 1 - home - draw) };
};

function auc(records) {
  const pos = records.filter((r) => r.y === 1).map((r) => r.p).sort((a, b) => a - b);
  const neg = records.filter((r) => r.y === 0).map((r) => r.p).sort((a, b) => a - b);
  if (!pos.length || !neg.length) return null;
  let wins = 0;
  let i = 0;
  for (const p of pos) {
    while (i < neg.length && neg[i] < p) i += 1;
    let j = i;
    while (j < neg.length && neg[j] === p) j += 1;
    wins += i + (j - i) / 2;
  }
  return wins / (pos.length * neg.length);
}

const DRAW_BANDS = [
  { label: '<20%', test: (p) => p < 0.2 },
  { label: '20–24%', test: (p) => p >= 0.2 && p < 0.24 },
  { label: '24–27%', test: (p) => p >= 0.24 && p < 0.27 },
  { label: '27–30%', test: (p) => p >= 0.27 && p < 0.3 },
  { label: '30–34%', test: (p) => p >= 0.3 && p < 0.34 },
  { label: '34%+', test: (p) => p >= 0.34 },
];
const LOW_BANDS = [
  { label: '<6%', test: (p) => p < 0.06 },
  { label: '6–9%', test: (p) => p >= 0.06 && p < 0.09 },
  { label: '9–12%', test: (p) => p >= 0.09 && p < 0.12 },
  { label: '12–16%', test: (p) => p >= 0.12 && p < 0.16 },
  { label: '16%+', test: (p) => p >= 0.16 },
];

function evaluate(start, end, gridFor) {
  const out = {
    n: 0,
    scoreLogLoss: 0,
    drawBrier: 0,
    drawLogLoss: 0,
    drawRecords: [],
    bands: new Map(DRAW_BANDS.map((b) => [b.label, { n: 0, hits: 0, sum: 0 }])),
    low: {
      nil: { ...Object.fromEntries(LOW_BANDS.map((b) => [b.label, { n: 0, hits: 0, sum: 0 }])) },
      one: { ...Object.fromEntries(LOW_BANDS.map((b) => [b.label, { n: 0, hits: 0, sum: 0 }])) },
      two: { ...Object.fromEntries(LOW_BANDS.map((b) => [b.label, { n: 0, hits: 0, sum: 0 }])) },
    },
    exactTop1: 0,
    exactTop3: 0,
    drawCalls: 0,
    drawCallHits: 0,
    threeWayHits: 0,
  };

  for (let i = start; i < end; i += 1) {
    const grid = gridFor(i);
    if (!grid) continue;
    const h = homeGoals[i];
    const a = awayGoals[i];
    const isDraw = h === a ? 1 : 0;
    const pDraw = cellDraw(grid);
    out.n += 1;
    out.scoreLogLoss -= Math.log(Math.max(grid[cell[i]], 1e-12));
    out.drawBrier += (pDraw - isDraw) ** 2;
    out.drawLogLoss -= Math.log(Math.max(isDraw ? pDraw : 1 - pDraw, 1e-12));
    out.drawRecords.push({ p: pDraw, y: isDraw });

    for (const band of DRAW_BANDS) {
      if (!band.test(pDraw)) continue;
      const b = out.bands.get(band.label);
      b.n += 1;
      b.hits += isDraw;
      b.sum += pDraw;
      break;
    }
    for (const [key, gh, ga] of [['nil', 0, 0], ['one', 1, 1], ['two', 2, 2]]) {
      const p = cellAt(grid, gh, ga);
      for (const band of LOW_BANDS) {
        if (!band.test(p)) continue;
        const b = out.low[key][band.label];
        b.n += 1;
        b.hits += h === gh && a === ga ? 1 : 0;
        b.sum += p;
        break;
      }
    }

    const ranked = grid
      .map((p, c) => ({ p, h: Math.floor(c / (MAX + 1)), a: c % (MAX + 1) }))
      .sort((x, y) => y.p - x.p);
    if (ranked[0].h === h && ranked[0].a === a) out.exactTop1 += 1;
    if (ranked.slice(0, 3).some((entry) => entry.h === h && entry.a === a)) out.exactTop3 += 1;

    const r = resultOf(grid);
    const call = r.home >= r.draw && r.home >= r.away ? 'home' : r.draw >= r.away ? 'draw' : 'away';
    const actual = h > a ? 'home' : h === a ? 'draw' : 'away';
    if (call === 'draw') {
      out.drawCalls += 1;
      if (actual === 'draw') out.drawCallHits += 1;
    }
    if (call === actual) out.threeWayHits += 1;
  }

  const n = out.n || 1;
  return {
    n: out.n,
    scoreLogLoss: out.scoreLogLoss / n,
    drawBrier: out.drawBrier / n,
    drawLogLoss: out.drawLogLoss / n,
    drawAuc: auc(out.drawRecords),
    drawBands: DRAW_BANDS.map((b) => {
      const cellBand = out.bands.get(b.label);
      return {
        band: b.label,
        n: cellBand.n,
        hitRate: cellBand.n ? cellBand.hits / cellBand.n : null,
        meanProb: cellBand.n ? cellBand.sum / cellBand.n : null,
      };
    }),
    lowScores: ['nil', 'one', 'two'].map((key) => ({
      score: key === 'nil' ? '0-0' : key === 'one' ? '1-1' : '2-2',
      bands: LOW_BANDS.map((b) => {
        const cellBand = out.low[key][b.label];
        return {
          band: b.label,
          n: cellBand.n,
          hitRate: cellBand.n ? cellBand.hits / cellBand.n : null,
          meanProb: cellBand.n ? cellBand.sum / cellBand.n : null,
        };
      }),
    })),
    exactTop1: out.exactTop1 / n,
    exactTop3: out.exactTop3 / n,
    threeWay: out.threeWayHits / n,
    drawCall: out.drawCalls
      ? { n: out.drawCalls, rate: out.drawCallHits / out.drawCalls }
      : { n: 0, rate: null },
  };
}

const netMetrics = evaluate(valEnd, X.length, netProbs);
const poissonMetrics = evaluate(valEnd, X.length, poissonGrid);
const globalMetrics = evaluate(valEnd, X.length, () => globalGrid);

// The context net does not produce a scoreline, so only its draw read is measured.
const contextRecords = [];
for (let i = valEnd; i < X.length; i += 1) {
  const p = contextDraw(i);
  if (p === null) continue;
  const record = { p, y: homeGoals[i] === awayGoals[i] ? 1 : 0 };
  contextRecords.push(record);
}
const contextRow = contextRecords.length
  ? {
      n: contextRecords.length,
      drawBrier: mean(contextRecords.map((r) => (r.p - r.y) ** 2)),
      drawAuc: auc(contextRecords),
      meanDraw: mean(contextRecords.map((r) => r.p)),
    }
  : null;

const marketRecords = [];
for (let i = valEnd; i < X.length; i += 1) {
  if (market[i] === null) continue;
  marketRecords.push({ p: market[i], y: homeGoals[i] === awayGoals[i] ? 1 : 0 });
}
const marketRow = marketRecords.length
  ? {
      n: marketRecords.length,
      drawBrier: mean(marketRecords.map((r) => (r.p - r.y) ** 2)),
      drawAuc: auc(marketRecords),
      meanDraw: mean(marketRecords.map((r) => r.p)),
    }
  : null;

const empiricalDraw = mean(homeGoals.slice(0, trainEnd).map((h, i) => (h === awayGoals[i] ? 1 : 0)));

/* ---------------------------------------------------------------- output */

const artifact = {
  version: `score-${new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 12)}`,
  created_at: new Date().toISOString(),
  kind: 'deep-score-net',
  description:
    'Joint distribution over 36 scorelines (0-5 goals each side, 5 = five or more) from 53 pre-match structural features. No price, no market input, no result from the fixture itself.',
  split: {
    trainUntil: TRAIN_UNTIL,
    valUntil: VAL_UNTIL,
    trainRows: trainEnd,
    valRows: valEnd - trainEnd,
    testRows: X.length - valEnd,
    testFrom: dates[valEnd] || null,
    testTo: dates[dates.length - 1] || null,
  },
  architecture: [D, ...HIDDEN, CELLS],
  ensemble: SEEDS,
  maxGoals: MAX,
  cells: Array.from({ length: CELLS }, (_, c) => ({
    home: Math.floor(c / (MAX + 1)),
    away: c % (MAX + 1),
    score: `${Math.floor(c / (MAX + 1))}-${c % (MAX + 1)}`,
  })),
  features: names,
  labels,
  mean: mu,
  sd,
  median: med,
  net: seeds.map((net) => net.map((l) => ({ in: l.in, out: l.out, w: l.w, b: l.b }))),
  metrics: {
    test: netMetrics,
    validation: evaluate(trainEnd, valEnd, netProbs),
    benchmarks: {
      poisson: poissonMetrics,
      globalGrid: globalMetrics,
      contextNetDraw: contextRow,
      marketDraw: marketRow,
      empiricalDraw,
    },
  },
  notes: [
    'Features are rebuilt in date order; a fixture only sees earlier dates.',
    'The draw probability is the sum of the 0-0, 1-1, 2-2, 3-3, 4-4 and 5+-5+ cells.',
    'The market and the context net are measured on the same held-out rows as a benchmark, not as inputs.',
  ],
};

fs.writeFileSync(OUT, `${JSON.stringify(artifact)}\n`);

const pct = (v) => (v === null ? '—' : `${(v * 100).toFixed(1)}%`);
console.log(`score net: ${D} features, ${trainEnd} train / ${valEnd - trainEnd} val / ${X.length - valEnd} test`);
console.log(`architecture ${artifact.architecture.join('-')} ×${SEEDS}`);
console.log(`test score log loss ${netMetrics.scoreLogLoss.toFixed(4)} · exact top-1 ${pct(netMetrics.exactTop1)} · top-3 ${pct(netMetrics.exactTop3)}`);
console.log(`draw: brier ${netMetrics.drawBrier.toFixed(4)} · log loss ${netMetrics.drawLogLoss.toFixed(4)} · AUC ${(netMetrics.drawAuc ?? 0).toFixed(4)} · calls ${netMetrics.drawCall.n} at ${pct(netMetrics.drawCall.rate)}`);
console.log(`benchmarks (draw brier / AUC): poisson ${poissonMetrics.drawBrier.toFixed(4)} / ${(poissonMetrics.drawAuc ?? 0).toFixed(4)} · context ${contextRow ? contextRow.drawBrier.toFixed(4) : '—'} / ${contextRow ? (contextRow.drawAuc ?? 0).toFixed(4) : '—'} · market ${marketRow ? marketRow.drawBrier.toFixed(4) : '—'} / ${marketRow ? (marketRow.drawAuc ?? 0).toFixed(4) : '—'} · base rate ${pct(empiricalDraw)}`);
console.log(`benchmarks (score log loss): poisson ${poissonMetrics.scoreLogLoss.toFixed(4)} · empirical grid ${globalMetrics.scoreLogLoss.toFixed(4)}`);
for (const b of netMetrics.drawBands) console.log(`  draw ${b.band}: n=${b.n} called ${pct(b.meanProb)} landed ${pct(b.hitRate)}`);
for (const low of netMetrics.lowScores) {
  console.log(`  ${low.score}: ` + low.bands.map((b) => `${b.band} n=${b.n} ${pct(b.meanProb)}→${pct(b.hitRate)}`).join(' · '));
}
console.log(`wrote ${OUT}`);
