/**
 * Train the pre-match analysis model.
 *
 * Inputs: the pre-match factor groups that scored in the ledger — market
 * prices, league scoring rate, form and quality, rest, and player availability.
 * Outputs:
 *   - home win / draw / away win (three-way softmax)
 *   - expected goals for each side and for the match (linear)
 *   - over 1.5, over 2.5, over 3.5 and both teams to score (logistic)
 *
 * Time split: train before 2025-07-01, score after it.
 * Writes data/analysis-model.json.
 */
import Database from 'better-sqlite3';
import { buildFeatures, FEATURES, LINES, FACTORS, saveModel, MODEL_FILE } from '../lib/analysisModel.js';
import { leagueRateFor } from '../lib/incidentModel.js';

const SPLIT = '2025-07-01';
const db = new Database('data/history.sqlite', { readonly: true });

const facts = db.prepare(`
  SELECT f.match_key key, f.kickoff_utc ko, f.ft_home ft, f.ft_away fta,
         f.home_team_id hid, f.away_team_id aid, m.league league
  FROM match_facts f JOIN matches m ON m.key = f.match_key
  WHERE f.status = 'fin' AND f.ft_home IS NOT NULL AND f.ft_away IS NOT NULL AND f.extra_time = 0
`).all();

const windows = (w) => {
  const map = new Map();
  for (const r of db.prepare(`SELECT * FROM team_windows WHERE window = ?`).all(w)) map.set(`${r.match_key}|${r.team_id}`, r);
  return map;
};
const w5 = windows(5);
const w19 = windows(19);

const outByKey = new Map();
for (const r of db.prepare(`SELECT match_key, team_id, SUM(status = 'out') n FROM availability_snapshots GROUP BY match_key, team_id`).all()) {
  outByKey.set(`${r.match_key}|${r.team_id}`, r.n);
}
const oddsByKey = new Map();
for (const r of db.prepare(`SELECT match_key, over25, over35, btts, home, draw, away FROM odds_snapshots`).all()) oddsByKey.set(r.match_key, r);

const side = (w5row, w19row) => {
  const w = w5row || {};
  const b = w19row || w5row || {};
  return {
    ppg: Number(b.ppg), gf: Number(b.gf_pg), ga: Number(b.ga_pg),
    form: Number(w.form_pts), rest: Number(w.rest_days), run: Number(w.matches_last_14d),
    opp: Number(b.opponent_strength_avg),
  };
};

const rows = [];
for (const f of facts) {
  const total = f.ft + f.fta;
  const features = buildFeatures({
    odds: oddsByKey.get(f.key) || {},
    leagueRate: leagueRateFor(db, f.league, total),
    home: side(w5.get(`${f.key}|${f.hid}`), w19.get(`${f.key}|${f.hid}`)),
    away: side(w5.get(`${f.key}|${f.aid}`), w19.get(`${f.key}|${f.aid}`)),
    outHome: outByKey.get(`${f.key}|${f.hid}`) || 0,
    outAway: outByKey.get(`${f.key}|${f.aid}`) || 0,
  });
  rows.push({
    date: new Date(f.ko * 1000).toISOString().slice(0, 10),
    features,
    y: {
      outcome: f.ft > f.fta ? 0 : f.ft === f.fta ? 1 : 2,
      home: f.ft,
      away: f.fta,
      total,
      over15: total >= 2,
      over25: total >= 3,
      over35: total >= 4,
      btts: f.ft > 0 && f.fta > 0,
    },
  });
}

const train = rows.filter((r) => r.date < SPLIT);
const test = rows.filter((r) => r.date >= SPLIT);

const mu = {};
const sd = {};
for (const f of FEATURES) {
  const v = train.map((r) => r.features[f]).filter(Number.isFinite);
  const m = v.reduce((a, b) => a + b, 0) / (v.length || 1);
  const s = Math.sqrt(v.reduce((a, b) => a + (b - m) ** 2, 0) / (v.length || 1)) || 1;
  mu[f] = m; sd[f] = s;
}
const zRow = (r) => FEATURES.map((f) => (Number.isFinite(r.features[f]) ? (r.features[f] - mu[f]) / sd[f] : 0));

const softmax = (s) => {
  const m = Math.max(...s);
  const e = s.map((v) => Math.exp(v - m));
  const sum = e.reduce((a, b) => a + b, 0) || 1;
  return e.map((v) => v / sum);
};

/* ---------- three-way result head ---------- */
function fitSoftmax(iterations = 600, lr = 0.25) {
  const X = train.map(zRow);
  const Y = train.map((r) => r.y.outcome);
  const W = Array.from({ length: 3 }, () => new Array(FEATURES.length + 1).fill(0));
  for (let it = 0; it < iterations; it += 1) {
    const G = W.map((row) => new Array(row.length).fill(0));
    for (let i = 0; i < X.length; i += 1) {
      const s = W.map((row) => row[0] + row.slice(1).reduce((a, w, j) => a + w * X[i][j], 0));
      const p = softmax(s);
      for (let k = 0; k < 3; k += 1) {
        const d = p[k] - (Y[i] === k ? 1 : 0);
        G[k][0] += d;
        for (let j = 0; j < FEATURES.length; j += 1) G[k][j + 1] += d * X[i][j];
      }
    }
    for (let k = 0; k < 3; k += 1) {
      for (let j = 0; j < W[k].length; j += 1) W[k][j] -= lr * (G[k][j] / X.length + (j ? 1e-3 * W[k][j] : 0));
    }
  }
  return W.map((row) => row.map((v) => Math.round(v * 1e5) / 1e5));
}

/* ---------- linear goal heads (normal equations) ---------- */
function solve(A, b) {
  const n = A.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let c = 0; c < n; c += 1) {
    let piv = c;
    for (let r = c + 1; r < n; r += 1) if (Math.abs(M[r][c]) > Math.abs(M[piv][c])) piv = r;
    [M[c], M[piv]] = [M[piv], M[c]];
    const div = M[c][c] || 1e-12;
    for (let j = c; j <= n; j += 1) M[c][j] /= div;
    for (let r = 0; r < n; r += 1) {
      if (r === c) continue;
      const factor = M[r][c];
      if (!factor) continue;
      for (let j = c; j <= n; j += 1) M[r][j] -= factor * M[c][j];
    }
  }
  return M.map((row) => row[n]);
}

function fitOLS(label) {
  const X = train.map(zRow);
  const y = train.map((r) => r.y[label]);
  const d = FEATURES.length + 1;
  const A = Array.from({ length: d }, () => new Array(d).fill(0));
  const b = new Array(d).fill(0);
  for (let i = 0; i < X.length; i += 1) {
    const xi = [1, ...X[i]];
    for (let a = 0; a < d; a += 1) {
      b[a] += xi[a] * y[i];
      for (let c = 0; c < d; c += 1) A[a][c] += xi[a] * xi[c];
    }
  }
  for (let a = 1; a < d; a += 1) A[a][a] += 1e-3 * X.length;
  return solve(A, b).map((v) => Math.round(v * 1e5) / 1e5);
}

/* ---------- binary goal-line heads ---------- */
function fitLogistic(label, iterations = 500, lr = 0.25) {
  const X = train.map(zRow);
  const y = train.map((r) => (r.y[label] ? 1 : 0));
  const w = new Array(FEATURES.length + 1).fill(0);
  for (let it = 0; it < iterations; it += 1) {
    const g = new Array(w.length).fill(0);
    for (let i = 0; i < X.length; i += 1) {
      let z = w[0];
      for (let j = 0; j < FEATURES.length; j += 1) z += w[j + 1] * X[i][j];
      const d = 1 / (1 + Math.exp(-z)) - y[i];
      g[0] += d;
      for (let j = 0; j < FEATURES.length; j += 1) g[j + 1] += d * X[i][j];
    }
    for (let j = 0; j < w.length; j += 1) w[j] -= lr * (g[j] / X.length + (j ? 1e-3 * w[j] : 0));
  }
  return w.map((v) => Math.round(v * 1e5) / 1e5);
}

const auc = (pairs) => {
  const s = pairs.slice().sort((a, b) => a.p - b.p);
  let pos = 0; let neg = 0; let sum = 0; let i = 0;
  while (i < s.length) {
    let j = i;
    while (j < s.length && s[j].p === s[i].p) j += 1;
    const n = j - i;
    const ps = s.slice(i, j).reduce((a, x) => a + x.y, 0);
    sum += ps * (neg + (n - ps) / 2);
    pos += ps; neg += n - ps;
    i = j;
  }
  return pos && neg ? sum / (pos * neg) : null;
};

const zTest = test.map(zRow);
const scoreOf = (w, z) => w[0] + w.slice(1).reduce((a, v, j) => a + v * z[j], 0);

const resultW = fitSoftmax();
const resultPairs = test.map((r, i) => ({
  y: r.y.outcome,
  p: softmax(resultW.map((row) => scoreOf(row, zTest[i]))),
}));
const correct = resultPairs.filter((x) => {
  const best = x.p.indexOf(Math.max(...x.p));
  return best === x.y;
}).length;
const logLoss = -resultPairs.reduce((a, x) => a + Math.log(Math.max(1e-12, x.p[x.y])), 0) / resultPairs.length;
const testBase = [0, 1, 2].map((k) => resultPairs.filter((x) => x.y === k).length / resultPairs.length);
const baseLogLoss = -testBase.reduce((a, p) => a + (p ? p * Math.log(p) : 0), 0);
const brier = resultPairs.reduce((a, x) => a + x.p.reduce((s, p, k) => s + (p - (x.y === k ? 1 : 0)) ** 2, 0), 0) / resultPairs.length;
const topMean = resultPairs.reduce((a, x) => a + Math.max(...x.p), 0) / resultPairs.length;

const goals = {};
for (const side of ['home', 'away', 'total']) {
  const w = fitOLS(side);
  const preds = test.map((r, i) => ({ p: scoreOf(w, zTest[i]), y: r.y[side] }));
  const meanPred = preds.reduce((a, x) => a + x.p, 0) / preds.length;
  const meanAct = preds.reduce((a, x) => a + x.y, 0) / preds.length;
  const mae = preds.reduce((a, x) => a + Math.abs(x.p - x.y), 0) / preds.length;
  const cov = preds.reduce((a, x) => a + (x.p - meanPred) * (x.y - meanAct), 0);
  const varP = preds.reduce((a, x) => a + (x.p - meanPred) ** 2, 0);
  const varY = preds.reduce((a, x) => a + (x.y - meanAct) ** 2, 0);
  goals[side] = {
    w,
    mae: +mae.toFixed(3),
    bias: +(meanPred - meanAct).toFixed(3),
    meanPredicted: +meanPred.toFixed(3),
    meanActual: +meanAct.toFixed(3),
    corr: +(varP && varY ? cov / Math.sqrt(varP * varY) : 0).toFixed(3),
    n: preds.length,
  };
}

const heads = {};
const lineMetrics = {};
for (const line of LINES) {
  const w = fitLogistic(line.key);
  heads[line.key] = { w };
  const pairs = test.map((r, i) => ({ y: r.y[line.key] ? 1 : 0, p: 1 / (1 + Math.exp(-scoreOf(w, zTest[i]))) }));
  const base = pairs.reduce((a, x) => a + x.y, 0) / pairs.length;
  const mean = pairs.reduce((a, x) => a + x.p, 0) / pairs.length;
  const br = pairs.reduce((a, x) => a + (x.p - x.y) ** 2, 0) / pairs.length;
  const brBase = pairs.reduce((a, x) => a + (base - x.y) ** 2, 0) / pairs.length;
  lineMetrics[line.key] = {
    auc: +auc(pairs).toFixed(3),
    brierSkill: +(1 - br / brBase).toFixed(3),
    base: +base.toFixed(3),
    meanPredicted: +mean.toFixed(3),
    n: pairs.length,
  };
}

const model = {
  version: 1,
  features: FEATURES,
  factors: FACTORS,
  lines: LINES.map((l) => l.key),
  mu: Object.fromEntries(FEATURES.map((f) => [f, +mu[f].toFixed(6)])),
  sd: Object.fromEntries(FEATURES.map((f) => [f, +sd[f].toFixed(6)])),
  result: { w: resultW, labels: ['home', 'draw', 'away'] },
  goals: Object.fromEntries(['home', 'away', 'total'].map((s) => [s, { w: goals[s].w }])),
  heads,
  baseRates: {
    home: +testBase[0].toFixed(3),
    draw: +testBase[1].toFixed(3),
    away: +testBase[2].toFixed(3),
    over15: lineMetrics.over15.base,
    over25: lineMetrics.over25.base,
    over35: lineMetrics.over35.base,
    btts: lineMetrics.btts.base,
  },
  metrics: {
    result: {
      accuracy: +(correct / resultPairs.length).toFixed(3),
      topMean: +topMean.toFixed(3),
      logLoss: +logLoss.toFixed(4),
      baseLogLoss: +baseLogLoss.toFixed(4),
      logLossSkill: +(1 - logLoss / baseLogLoss).toFixed(3),
      brier: +brier.toFixed(4),
      n: resultPairs.length,
    },
    goals: Object.fromEntries(['home', 'away', 'total'].map((s) => [s, { ...goals[s], w: undefined }])),
    lines: lineMetrics,
  },
  trainedOn: train.length,
  split: { at: SPLIT, train: train.length, test: test.length },
  dataFrom: rows[0]?.date,
  dataTo: rows[rows.length - 1]?.date,
  builtAt: new Date().toISOString(),
};
saveModel(model, MODEL_FILE);

console.log(`rows ${rows.length} (train ${train.length}, test ${test.length})`);
console.log(`result     accuracy ${model.metrics.result.accuracy} topMean ${model.metrics.result.topMean} logLoss ${model.metrics.result.logLoss} (base ${model.metrics.result.baseLogLoss}, skill ${model.metrics.result.logLossSkill}) brier ${model.metrics.result.brier}`);
for (const s of ['home', 'away', 'total']) {
  const m = model.metrics.goals[s];
  console.log(`goals ${s.padEnd(5)} mae ${m.mae} bias ${m.bias} predicted ${m.meanPredicted} actual ${m.meanActual} corr ${m.corr}`);
}
for (const line of LINES) {
  const m = lineMetrics[line.key];
  console.log(`${line.key.padEnd(10)} base ${m.base} predMean ${m.meanPredicted} auc ${m.auc} brierSkill ${m.brierSkill}`);
}
console.log(`wrote ${MODEL_FILE}`);
