/**
 * Feature lab: which pre-match features actually predict goals, BTTS, the
 * result and the first-goal minute?
 *
 * Everything is measured, never assumed. The corpus is read in date order and
 * every team/league value is written only after the whole day has been
 * snapshotted, so a row can only see earlier dates. Features are ranked on a
 * validation slice that sits between the training dates and the test dates,
 * and every accuracy in the report is computed on dates the model never saw.
 *
 * Writes data/feature-lab.json for the app.
 */
import Database from 'better-sqlite3';
import fs from 'node:fs';

import { createState, featuresFor, applyResult, loadRows, loadStyleIndex } from '../lib/labFeatures.js';

const db = new Database('data/history.sqlite', { readonly: true });

const TRAIN_UNTIL = '2026-01-01'; // train:      date <  this
const VAL_UNTIL = '2026-06-01'; //   validation:  [TRAIN_UNTIL, VAL_UNTIL)
// test: date >= VAL_UNTIL

const rows = loadRows(db);
const styleAt = loadStyleIndex(db);

/* ------------------------------------------------------------------ state */

const S = createState({ styleAt });

/* ----------------------------------------------------------------- build */

const names = [];
const labels = [];
const kinds = [];
const X = [];
const Y = { result: [], goals: [], btts: [], over25: [], fg: [], early: [] };
const dates = [];
const keys = [];

for (let i = 0; i < rows.length; i += 1) {
  const row = rows[i];
  const fs = featuresFor(S, row);
  if (i === 0) {
    for (const f of fs) { names.push(f.name); labels.push(f.label); kinds.push(f.kind); }
  }
  X.push(fs.map((f) => f.value));
  dates.push(row.date);
  keys.push(row.key);
  Y.result.push(row.hs > row.as_ ? 0 : row.hs === row.as_ ? 1 : 2);
  Y.goals.push(row.tg);
  Y.btts.push(row.hs > 0 && row.as_ > 0 ? 1 : 0);
  Y.over25.push(row.tg >= 3 ? 1 : 0);
  Y.fg.push(row.fg === null || row.fg === undefined ? null : row.fg);
  Y.early.push(row.fg === null || row.fg === undefined ? null : row.fg <= 30 ? 1 : 0);
  applyResult(S, row);
}

/* ------------------------------------------------------------- utilities */

const isTrain = (i) => dates[i] < TRAIN_UNTIL;
const isVal = (i) => dates[i] >= TRAIN_UNTIL && dates[i] < VAL_UNTIL;
const isTest = (i) => dates[i] >= VAL_UNTIL;
const mean = (a) => (a.length ? a.reduce((s, v) => s + v, 0) / a.length : null);

function quantileEdges(values, nBins) {
  const v = values.filter((x) => x !== null).sort((a, b) => a - b);
  const edges = [];
  for (let k = 1; k < nBins; k += 1) edges.push(v[Math.floor((k * v.length) / nBins)]);
  return edges;
}
function binOf(x, edges) {
  let lo = 0;
  let hi = edges.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (x < edges[mid]) hi = mid; else lo = mid + 1;
  }
  return lo;
}
function buildColumn(j, trainIdx) {
  const vals = trainIdx.map((i) => X[i][j]).filter((v) => v !== null && Number.isFinite(v));
  const sorted = [...vals].sort((a, b) => a - b);
  const med = sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0;
  const column = (i) => {
    const v = X[i][j];
    return v === null || !Number.isFinite(v) ? med : v;
  };
  column.med = med;
  return column;
}

function stats(trainIdx, j) {
  const f = buildColumn(j, trainIdx);
  let s = 0;
  let ss = 0;
  let n = 0;
  for (const i of trainIdx) { const v = f(i); s += v; ss += v * v; n += 1; }
  const m = n ? s / n : 0;
  const sd = n ? Math.sqrt(Math.max(1e-12, ss / n - m * m)) : 1;
  return { m, sd: sd || 1, med: f.med, get: f };
}

function matrix(indices, columns, norm) {
  const out = [];
  for (const i of indices) {
    const row = new Float64Array(columns.length);
    for (let c = 0; c < columns.length; c += 1) {
      row[c] = (norm[c].get(i) - norm[c].m) / norm[c].sd;
    }
    out.push(row);
  }
  return out;
}

const sigmoid = (z) => 1 / (1 + Math.exp(-z));
const clip = (z) => Math.max(-30, Math.min(30, z));

function auc(y, p) {
  const pairs = y.map((v, i) => [p[i], v]).sort((a, b) => a[0] - b[0]);
  let rank = 0;
  let pos = 0;
  let neg = 0;
  let sumRankPos = 0;
  let i = 0;
  while (i < pairs.length) {
    let j = i;
    while (j + 1 < pairs.length && pairs[j + 1][0] === pairs[i][0]) j += 1;
    const avg = (i + j) / 2 + 1;
    for (let k = i; k <= j; k += 1) {
      if (pairs[k][1] === 1) { sumRankPos += avg; pos += 1; } else neg += 1;
    }
    i = j + 1;
  }
  if (!pos || !neg) return null;
  return (sumRankPos - (pos * (pos + 1)) / 2) / (pos * neg);
}

function logloss(y, p) {
  let s = 0;
  for (let i = 0; i < y.length; i += 1) {
    const q = Math.min(1 - 1e-9, Math.max(1e-9, p[i]));
    s += -(y[i] ? Math.log(q) : Math.log(1 - q));
  }
  return s / y.length;
}
function accuracy(y, p) {
  let s = 0;
  for (let i = 0; i < y.length; i += 1) s += (p[i] >= 0.5 ? 1 : 0) === y[i] ? 1 : 0;
  return s / y.length;
}
function mae(y, p) {
  let s = 0;
  for (let i = 0; i < y.length; i += 1) s += Math.abs(y[i] - p[i]);
  return s / y.length;
}
function rmse(y, p) {
  let s = 0;
  for (let i = 0; i < y.length; i += 1) s += (y[i] - p[i]) ** 2;
  return Math.sqrt(s / y.length);
}
function pearson(y, p) {
  const my = mean(y);
  const mp = mean(p);
  let a = 0; let b = 0; let c = 0;
  for (let i = 0; i < y.length; i += 1) {
    const dy = y[i] - my; const dp = p[i] - mp;
    a += dy * dp; b += dy * dy; c += dp * dp;
  }
  return b && c ? a / Math.sqrt(b * c) : null;
}
function ranks(v) {
  const order = v.map((x, i) => [x, i]).sort((a, b) => a[0] - b[0]);
  const r = new Array(v.length);
  let i = 0;
  while (i < order.length) {
    let j = i;
    while (j + 1 < order.length && order[j + 1][0] === order[i][0]) j += 1;
    const avg = (i + j) / 2 + 1;
    for (let k = i; k <= j; k += 1) r[order[k][1]] = avg;
    i = j + 1;
  }
  return r;
}
function spearman(y, p) {
  return pearson(ranks(y), ranks(p));
}
function poissonDeviance(y, mu) {
  let s = 0;
  for (let i = 0; i < y.length; i += 1) {
    const m = Math.max(1e-6, mu[i]);
    s += 2 * ((y[i] === 0 ? 0 : y[i] * Math.log(y[i] / m)) - (y[i] - m));
  }
  return s / y.length;
}
function mi(values, y, nClasses, nBins = 10) {
  const idx = values.map((v, i) => i).filter((i) => values[i] !== null);
  const edges = quantileEdges(idx.map((i) => values[i]), nBins);
  const nb = nBins;
  const joint = Array.from({ length: nb }, () => new Array(nClasses).fill(0));
  const px = new Array(nb).fill(0);
  const py = new Array(nClasses).fill(0);
  for (const i of idx) {
    const b = binOf(values[i], edges);
    joint[b][y[i]] += 1; px[b] += 1; py[y[i]] += 1;
  }
  const n = idx.length;
  let out = 0;
  for (let b = 0; b < nb; b += 1) {
    for (let c = 0; c < nClasses; c += 1) {
      if (!joint[b][c]) continue;
      out += (joint[b][c] / n) * Math.log2((joint[b][c] * n) / (px[b] * py[c]));
    }
  }
  return Math.max(0, out);
}

const trainIdx = dates.map((d, i) => i).filter((i) => isTrain(i));
const valIdx = dates.map((d, i) => i).filter((i) => isVal(i));
const testIdx = dates.map((d, i) => i).filter((i) => isTest(i));
const fitIdx = [...trainIdx, ...valIdx];

/* --------------------------------------------------------------- models  */

function solveLinear(Ain, b) {
  const n = b.length;
  const M = Ain.map((row, i) => [...row, b[i]]);
  for (let c = 0; c < n; c += 1) {
    let p = c;
    for (let r = c + 1; r < n; r += 1) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    if (Math.abs(M[p][c]) < 1e-12) continue;
    [M[c], M[p]] = [M[p], M[c]];
    const piv = M[c][c];
    for (let k = c; k <= n; k += 1) M[c][k] /= piv;
    for (let r = 0; r < n; r += 1) {
      if (r === c) continue;
      const f = M[r][c];
      if (!f) continue;
      for (let k = c; k <= n; k += 1) M[r][k] -= f * M[c][k];
    }
  }
  const x = new Float64Array(n);
  for (let i = 0; i < n; i += 1) x[i] = Number.isFinite(M[i][n]) ? M[i][n] : 0;
  return x;
}

/** Weighted ridge solve used by every head: works for logistic, Poisson and least squares. */
function weightedRidge(X, y, weight, zFn, { iterations = 20, l2 = 1e-3 } = {}) {
  const n = X.length;
  const d = X[0].length;
  let beta = new Float64Array(d + 1);
  for (let it = 0; it < iterations; it += 1) {
    const A = Array.from({ length: d + 1 }, () => new Float64Array(d + 1));
    const g = new Float64Array(d + 1);
    for (let i = 0; i < n; i += 1) {
      const xi = X[i];
      let eta = beta[d];
      for (let k = 0; k < d; k += 1) eta += beta[k] * xi[k];
      const w = weight(eta, y[i]);
      const z = zFn(eta, y[i]);
      for (let a = 0; a <= d; a += 1) {
        const xa = a < d ? xi[a] : 1;
        g[a] += w * xa * z;
        for (let b = a; b <= d; b += 1) {
          const xb = b < d ? xi[b] : 1;
          A[a][b] += w * xa * xb;
        }
      }
    }
    for (let a = 0; a <= d; a += 1) {
      for (let b = 0; b < a; b += 1) A[a][b] = A[b][a];
      A[a][a] += a < d ? l2 * n : 0;
    }
    const next = solveLinear(A, g);
    let diff = 0;
    for (let a = 0; a <= d; a += 1) diff += Math.abs(next[a] - beta[a]);
    beta = next;
    if (diff < 1e-7) break;
  }
  const predict = (Xte) => Xte.map((xi) => {
    let eta = beta[d];
    for (let k = 0; k < d; k += 1) eta += beta[k] * xi[k];
    return eta;
  });
  predict.beta = Array.from(beta);
  return predict;
}

function fitLogistic(Xtr, ytr, { l2 = 1e-3 } = {}) {
  const eta = weightedRidge(Xtr, ytr, (e, y) => {
    const mu = sigmoid(clip(e));
    return Math.max(1e-6, mu * (1 - mu));
  }, (e, y) => e + (y - sigmoid(clip(e))) / Math.max(1e-6, sigmoid(clip(e)) * (1 - sigmoid(clip(e)))), { l2 });
  const predict = (Xte) => eta(Xte).map((z) => sigmoid(clip(z)));
  predict.beta = eta.beta;
  return predict;
}

function fitSoftmax(Xtr, ytr, nClasses = 3, { epochs = 420, lr = 0.12, l2 = 1e-3 } = {}) {
  const d = Xtr[0].length;
  const W = Array.from({ length: nClasses }, () => new Float64Array(d));
  const B = new Float64Array(nClasses);
  const VW = Array.from({ length: nClasses }, () => new Float64Array(d));
  const VB = new Float64Array(nClasses);
  const n = Xtr.length;
  for (let e = 0; e < epochs; e += 1) {
    const GW = Array.from({ length: nClasses }, () => new Float64Array(d));
    const GB = new Float64Array(nClasses);
    for (let i = 0; i < n; i += 1) {
      const xi = Xtr[i];
      const z = new Array(nClasses);
      for (let c = 0; c < nClasses; c += 1) {
        let s = B[c];
        for (let k = 0; k < d; k += 1) s += W[c][k] * xi[k];
        z[c] = s;
      }
      const mx = Math.max(...z);
      let sum = 0;
      for (let c = 0; c < nClasses; c += 1) { z[c] = Math.exp(z[c] - mx); sum += z[c]; }
      for (let c = 0; c < nClasses; c += 1) {
        const err = z[c] / sum - (ytr[i] === c ? 1 : 0);
        for (let k = 0; k < d; k += 1) GW[c][k] += err * xi[k];
        GB[c] += err;
      }
    }
    for (let c = 0; c < nClasses; c += 1) {
      for (let k = 0; k < d; k += 1) {
        const g = GW[c][k] / n + l2 * W[c][k];
        VW[c][k] = 0.9 * VW[c][k] + g;
        W[c][k] -= lr * VW[c][k];
      }
      VB[c] = 0.9 * VB[c] + GB[c] / n;
      B[c] -= lr * VB[c];
    }
  }
  const predict = (Xte) => Xte.map((xi) => {
    const z = new Array(nClasses);
    for (let c = 0; c < nClasses; c += 1) {
      let s = B[c];
      for (let k = 0; k < d; k += 1) s += W[c][k] * xi[k];
      z[c] = s;
    }
    const mx = Math.max(...z);
    let sum = 0;
    for (let c = 0; c < nClasses; c += 1) { z[c] = Math.exp(z[c] - mx); sum += z[c]; }
    return z.map((v) => v / sum);
  });
  predict.weights = W.map((row) => Array.from(row));
  predict.bias = Array.from(B);
  return predict;
}

function fitPoisson(Xtr, ytr, { l2 = 1e-3 } = {}) {
  const clipEta = (e) => Math.max(-6, Math.min(4, e));
  const muOf = (e) => Math.exp(clipEta(e));
  const eta = weightedRidge(Xtr, ytr, (e) => Math.max(0.05, muOf(e)), (e, y) => e + (y - muOf(e)) / Math.max(0.05, muOf(e)), { l2 });
  const predict = (Xte) => eta(Xte).map((z) => Math.min(8, Math.max(0.05, Math.exp(clipEta(z)))));
  predict.beta = eta.beta;
  return predict;
}

function fitLinear(Xtr, ytr, { l2 = 1e-3 } = {}) {
  const eta = weightedRidge(Xtr, ytr, () => 1, (e, y) => y, { l2 });
  const predict = (Xte) => eta(Xte);
  predict.beta = eta.beta;
  return predict;
}

/* ------------------------------------------------------- univariate rank */

const structIdx = names.map((n, j) => (kinds[j] === 'structure' ? j : -1)).filter((j) => j >= 0);
const marketIdx = names.map((n, j) => (kinds[j] === 'market' ? j : -1)).filter((j) => j >= 0);

function featureColumn(indices, j) {
  const n = stats(fitIdx, j);
  return indices.map((i) => (X[i][j] === null ? n.m : X[i][j]));
}

function rankFeatures(target) {
  const out = [];
  for (let j = 0; j < names.length; j += 1) {
    const all = fitIdx.map((i) => X[i][j]);
    if (all.filter((v) => v !== null).length < fitIdx.length * 0.4) continue;
    const valVals = featureColumn(valIdx, j);
    const testVals = featureColumn(testIdx, j);
    let vMetric = null;
    let tMetric = null;
    let dir = 1;
    let unit = '';
    if (target === 'result') {
      vMetric = mi(valVals, valIdx.map((i) => Y.result[i]), 3);
      tMetric = mi(testVals, testIdx.map((i) => Y.result[i]), 3);
      unit = 'bits';
      const py = valIdx.map((i) => Y.result[i]);
      const p1 = valVals;
      const corr = spearman(py, p1);
      dir = corr !== null && corr < 0 ? -1 : 1;
    } else if (target === 'btts' || target === 'over25' || target === 'early') {
      const yv = valIdx.map((i) => Y[target][i]).filter((v) => v !== null);
      const keep = valIdx.filter((i) => Y[target][i] !== null);
      const tv = testIdx.filter((i) => Y[target][i] !== null);
      const pv = featureColumn(keep, j);
      const pt = featureColumn(tv, j);
      const av = auc(yv, pv);
      const at = auc(tv.map((i) => Y[target][i]), pt);
      vMetric = av;
      tMetric = at;
      unit = 'AUC';
      if (av !== null && av < 0.5) { vMetric = 1 - av; dir = -1; if (at !== null) tMetric = 1 - at; }
    } else if (target === 'goals') {
      const yv = valIdx.map((i) => Y.goals[i]);
      const tv = testIdx.map((i) => Y.goals[i]);
      vMetric = spearman(yv, valVals);
      tMetric = spearman(tv, testVals);
      unit = 'ρ';
      dir = vMetric !== null && vMetric < 0 ? -1 : 1;
      vMetric = vMetric === null ? null : Math.abs(vMetric);
      tMetric = tMetric === null ? null : Math.abs(tMetric);
    } else if (target === 'fg') {
      const keep = valIdx.filter((i) => Y.fg[i] !== null);
      const tv = testIdx.filter((i) => Y.fg[i] !== null);
      const vv = featureColumn(keep, j);
      const tt = featureColumn(tv, j);
      vMetric = spearman(keep.map((i) => Y.fg[i]), vv);
      tMetric = spearman(tv.map((i) => Y.fg[i]), tt);
      unit = 'ρ';
      dir = vMetric !== null && vMetric < 0 ? -1 : 1;
      vMetric = vMetric === null ? null : Math.abs(vMetric);
      tMetric = tMetric === null ? null : Math.abs(tMetric);
    }
    if (vMetric === null) continue;
    out.push({
      name: names[j],
      label: labels[j],
      kind: kinds[j],
      dir,
      unit,
      val: Number(vMetric.toFixed(4)),
      test: tMetric === null ? null : Number(tMetric.toFixed(4)),
      coverage: Number(
        ((all.filter((v) => v !== null).length / all.length) * 100).toFixed(1)
      ),
    });
  }
  out.sort((a, b) => b.val - a.val);
  out.forEach((f, i) => { f.rank = i + 1; });
  return out;
}

/* ------------------------------------------------------------- modelling */

function evalBinary(indices, probs, target) {
  const y = indices.map((i) => Y[target][i]);
  const p = probs;
  return {
    n: y.length,
    accuracy: Number(accuracy(y, p).toFixed(4)),
    auc: Number((auc(y, p) ?? 0).toFixed(4)),
    logloss: Number(logloss(y, p).toFixed(4)),
    brier: Number((mean(y.map((v, i) => (p[i] - v) ** 2))).toFixed(4)),
  };
}

function evalMulticlass(indices, probs) {
  const y = indices.map((i) => Y.result[i]);
  let acc = 0;
  let ll = 0;
  for (let i = 0; i < y.length; i += 1) {
    const p = probs[i];
    const best = p[0] >= p[1] && p[0] >= p[2] ? 0 : p[1] >= p[2] ? 1 : 2;
    if (best === y[i]) acc += 1;
    ll += -Math.log(Math.max(1e-9, p[y[i]]));
  }
  return { n: y.length, accuracy: Number((acc / y.length).toFixed(4)), logloss: Number((ll / y.length).toFixed(4)) };
}

function evalGoals(indices, mu) {
  const y = indices.map((i) => Y.goals[i]);
  return {
    n: y.length,
    mae: Number(mae(y, mu).toFixed(3)),
    rmse: Number(rmse(y, mu).toFixed(3)),
    deviance: Number(poissonDeviance(y, mu).toFixed(4)),
    within1: Number((y.filter((v, i) => Math.abs(v - mu[i]) <= 1).length / y.length).toFixed(4)),
    spearman: Number((spearman(y, mu) ?? 0).toFixed(4)),
  };
}

function evalFg(indices, pred) {
  const y = indices.map((i) => Y.fg[i]);
  return {
    n: y.length,
    mae: Number(mae(y, pred).toFixed(2)),
    rmse: Number(rmse(y, pred).toFixed(2)),
    pearson: Number((pearson(y, pred) ?? 0).toFixed(4)),
  };
}

function runModels(target, topStructural) {
  const targetIdx = target === 'fg' || target === 'early'
    ? fitIdx.filter((i) => Y.fg[i] !== null)
    : fitIdx;
  const testTarget = target === 'fg' || target === 'early'
    ? testIdx.filter((i) => Y.fg[i] !== null)
    : testIdx;

  const colsStruct = topStructural;
  const colsMarket = marketIdx;
  const colsAll = [...colsStruct, ...colsMarket];

  const plan = [
    { name: 'structure', cols: colsStruct, desc: `top ${colsStruct.length} structural features` },
    { name: 'market', cols: colsMarket, desc: 'closing price only' },
    { name: 'full', cols: colsAll, desc: 'top structural features + closing price' },
  ];

  const results = [];
  const artifacts = {};
  for (const p of plan) {
    if (!p.cols.length) continue;
    const norms = p.cols.map((j) => stats(targetIdx, j));
    const Xtr = matrix(targetIdx, p.cols, norms);
    const Xte = matrix(testTarget, p.cols, norms);
    let metrics;
    let fn;
    let kind;
    if (target === 'result') {
      kind = 'softmax';
      const ytr = targetIdx.map((i) => Y.result[i]);
      fn = fitSoftmax(Xtr, ytr);
      const probs = fn(Xte);
      metrics = evalMulticlass(testTarget, probs);
      metrics.confusion = [0, 1, 2].map((c) => {
        const tp = testTarget.filter((i, k) => Y.result[i] === c && probs[k][c] >= Math.max(...probs[k])).length;
        const total = testTarget.filter((i) => Y.result[i] === c).length;
        return Number((tp / total).toFixed(3));
      });
    } else if (target === 'goals') {
      kind = 'poisson';
      const ytr = targetIdx.map((i) => Y.goals[i]);
      fn = fitPoisson(Xtr, ytr);
      metrics = evalGoals(testTarget, fn(Xte));
    } else if (target === 'fg') {
      kind = 'linear';
      const ytr = targetIdx.map((i) => Y.fg[i]);
      fn = fitLinear(Xtr, ytr);
      metrics = evalFg(testTarget, fn(Xte));
    } else {
      kind = 'logistic';
      const ytr = targetIdx.map((i) => Y[target][i]);
      fn = fitLogistic(Xtr, ytr);
      metrics = evalBinary(testTarget, fn(Xte), target);
    }
    results.push({ name: p.name, desc: p.desc, features: p.cols.length, metrics });

    // What the match view needs to score one fixture: the columns, the training
    // normalisation and the settled coefficients. Same head, same numbers.
    const round = (v) => Number(Number(v).toFixed(8));
    artifacts[p.name] = {
      kind,
      features: p.cols.map((j) => names[j]),
      mean: norms.map((n) => round(n.m)),
      sd: norms.map((n) => round(n.sd)),
      med: norms.map((n) => round(n.med ?? 0)),
      beta: fn.beta ? fn.beta.map(round) : null,
      weights: fn.weights ? fn.weights.map((row) => row.map(round)) : null,
      bias: fn.bias ? fn.bias.map(round) : null,
      metrics,
    };
  }
  return { results, artifacts };
}

/* ---------------------------------------------------------------- report */

const base = (target) => {
  const idx = target === 'fg' || target === 'early'
    ? testIdx.filter((i) => Y.fg[i] !== null)
    : testIdx;
  if (target === 'result') {
    const counts = [0, 0, 0];
    for (const i of idx) counts[Y.result[i]] += 1;
    return {
      n: idx.length,
      home: Number((counts[0] / idx.length).toFixed(4)),
      draw: Number((counts[1] / idx.length).toFixed(4)),
      away: Number((counts[2] / idx.length).toFixed(4)),
      accuracy: Number((Math.max(...counts) / idx.length).toFixed(4)),
      logloss: Number(
        (-idx.reduce((s, i) => {
          const p = counts[Y.result[i]] / idx.length;
          return s + Math.log(p);
        }, 0) / idx.length).toFixed(4)
      ),
    };
  }
  if (target === 'goals') {
    const y = idx.map((i) => Y.goals[i]);
    const m = mean(y);
    return {
      n: y.length,
      mean: Number(m.toFixed(3)),
      mae: Number(mae(y, y.map(() => m)).toFixed(3)),
      rmse: Number(rmse(y, y.map(() => m)).toFixed(3)),
    };
  }
  if (target === 'fg') {
    const y = idx.map((i) => Y.fg[i]);
    const m = mean(y);
    return { n: y.length, mean: Number(m.toFixed(2)), mae: Number(mae(y, y.map(() => m)).toFixed(2)) };
  }
  const y = idx.map((i) => Y[target][i]);
  const p = mean(y);
  return {
    n: y.length,
    rate: Number(p.toFixed(4)),
    accuracy: Number((Math.max(p, 1 - p)).toFixed(4)),
    logloss: Number(logloss(y, y.map(() => p)).toFixed(4)),
  };
};

const TOP_N = 12;
const report = {
  corpus: {
    matches: rows.length,
    withFirstGoal: Y.fg.filter((v) => v !== null).length,
    from: dates[0],
    to: dates[dates.length - 1],
    leagues: new Set(rows.map((r) => r.league)).size,
    withOdds: rows.filter((r) => r.oh).length,
  },
  split: {
    trainUntil: TRAIN_UNTIL,
    valUntil: VAL_UNTIL,
    trainRows: trainIdx.length,
    valRows: valIdx.length,
    testRows: testIdx.length,
    testFrom: dates[testIdx[0]],
    testTo: dates[testIdx[testIdx.length - 1]],
  },
  notes: [
    'Rankings are measured on the validation slice; every model score below is measured on test dates the model never saw.',
    'No in-match value (shots, xG, corners, half-time score, events) is read as a feature. Team, league, table and head-to-head values are written only after the whole match day is snapshotted.',
    'A feature ranked high is a measured association on this record, not a guarantee on future matches. Market prices are listed as a benchmark, not as a discovery.',
  ],
};

const targets = [
  { id: 'result', label: 'Result (home / draw / away)', kind: 'multiclass' },
  { id: 'goals', label: 'Total goals', kind: 'count' },
  { id: 'btts', label: 'Both teams to score', kind: 'binary' },
  { id: 'over25', label: 'Over 2.5 goals', kind: 'binary' },
  { id: 'fg', label: 'First-goal minute', kind: 'regression' },
  { id: 'early', label: 'Goal inside 30 minutes', kind: 'binary' },
];

report.targets = {};
const artifacts = {};
for (const t of targets) {
  const ranked = rankFeatures(t.id);
  const top = ranked.filter((f) => f.kind === 'structure').slice(0, TOP_N).map((f) => f.name);
  const colsTop = top.map((n) => names.indexOf(n)).filter((j) => j >= 0);
  const fit = runModels(t.id, colsTop);
  const models = fit.results;
  artifacts[t.id] = fit.artifacts;
  report.targets[t.id] = {
    id: t.id,
    label: t.label,
    kind: t.kind,
    baseline: base(t.id),
    features: ranked,
    top: top,
    models,
  };
  const head = ranked.slice(0, 3).map((f) => `${f.label} (${f.val})`).join(', ');
  console.log(`${t.id}: top — ${head}`);
  for (const m of models) console.log(`  ${m.name.padEnd(10)} ${JSON.stringify(m.metrics)}`);
}

report.generatedAt = new Date().toISOString();
fs.writeFileSync('data/feature-lab.json', JSON.stringify(report, null, 2));
console.log(`\nwrote data/feature-lab.json (${rows.length} matches, test from ${report.split.testFrom})`);

// The match view scores single fixtures with these exact heads, so the
// coefficients and the training normalisation travel beside the report.
const modelArtifact = {
  generatedAt: report.generatedAt,
  split: {
    trainUntil: TRAIN_UNTIL,
    valUntil: VAL_UNTIL,
    testFrom: report.split.testFrom,
    testTo: report.split.testTo,
    trainRows: report.split.trainRows,
    valRows: report.split.valRows,
    testRows: report.split.testRows,
  },
  corpus: report.corpus,
  targets: artifacts,
};
fs.writeFileSync('data/feature-lab-models.json', JSON.stringify(modelArtifact, null, 1));
console.log(`wrote data/feature-lab-models.json (${Object.keys(artifacts).length} targets)`);
