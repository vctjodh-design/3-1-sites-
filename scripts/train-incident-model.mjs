/**
 * Train the pre-match incident model.
 *
 * Four logistic heads over the factors that scored in the ledger:
 * 3+ goals, 4+ goals, a goal in both halves, and 3+ second-half goals.
 * The features come from lib/incidentModel.js, the same builder the card uses.
 *
 * Time split: train before 2025-07-01, score after it.
 * Writes data/incident-model.json.
 */
import Database from 'better-sqlite3';
import { buildFeatures, FEATURES, INCIDENTS, leagueRateFor, saveModel, MODEL_FILE } from '../lib/incidentModel.js';

const SPLIT = '2025-07-01';
const db = new Database('data/history.sqlite', { readonly: true });

const facts = db.prepare(`
  SELECT f.match_key key, f.kickoff_utc ko, f.ht_home ht, f.ht_away hta, f.ft_home ft, f.ft_away fta,
         f.home_team_id hid, f.away_team_id aid, m.league league
  FROM match_facts f JOIN matches m ON m.key = f.match_key
  WHERE f.status = 'fin' AND f.ht_home IS NOT NULL AND f.ft_home IS NOT NULL AND f.extra_time = 0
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
  const ht = f.ht + f.hta;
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
      goals3: total >= 3,
      goals4: total >= 4,
      bothHalves: ht > 0 && total - ht > 0,
      second3: total - ht >= 3,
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

function fit(label) {
  const X = train.map(zRow);
  const y = train.map((r) => (r.y[label] ? 1 : 0));
  const w = new Array(FEATURES.length + 1).fill(0);
  for (let it = 0; it < 900; it += 1) {
    const g = new Array(w.length).fill(0);
    for (let i = 0; i < X.length; i += 1) {
      let z = w[0];
      for (let j = 0; j < FEATURES.length; j += 1) z += w[j + 1] * X[i][j];
      const d = 1 / (1 + Math.exp(-z)) - y[i];
      g[0] += d;
      for (let j = 0; j < FEATURES.length; j += 1) g[j + 1] += d * X[i][j];
    }
    for (let j = 0; j < w.length; j += 1) w[j] -= 0.08 * (g[j] / X.length + (j ? 1e-3 * w[j] : 0));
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

const heads = {};
const baseRates = {};
const metrics = {};
for (const inc of INCIDENTS) {
  const w = fit(inc.key);
  heads[inc.key] = { w };
  baseRates[inc.key] = +(rows.filter((r) => r.y[inc.key]).length / rows.length).toFixed(3);
  const pairs = test.map((r) => {
    const z = zRow(r);
    let s = w[0];
    for (let j = 0; j < FEATURES.length; j += 1) s += w[j + 1] * z[j];
    return { y: r.y[inc.key] ? 1 : 0, p: 1 / (1 + Math.exp(-s)) };
  });
  const base = pairs.reduce((a, x) => a + x.y, 0) / pairs.length;
  const mean = pairs.reduce((a, x) => a + x.p, 0) / pairs.length;
  const brier = pairs.reduce((a, x) => a + (x.p - x.y) ** 2, 0) / pairs.length;
  const brierBase = pairs.reduce((a, x) => a + (base - x.y) ** 2, 0) / pairs.length;
  metrics[inc.key] = {
    auc: +auc(pairs).toFixed(3),
    brier: +brier.toFixed(4),
    brierSkill: +(1 - brier / brierBase).toFixed(3),
    base: +base.toFixed(3),
    meanPredicted: +mean.toFixed(3),
    n: pairs.length,
  };
}

const model = {
  version: 1,
  incidents: INCIDENTS.map((i) => i.key),
  features: FEATURES,
  factors: {
    market: ['over25', 'over35', 'btts', 'draw', 'favGap'],
    league: ['lgRate'],
    form: ['ppgGap', 'gfSum', 'gaSum', 'formGap', 'oppStrength'],
    rest: ['minRest', 'restGap', 'max14'],
    availability: ['outSum', 'outGap'],
  },
  mu: Object.fromEntries(FEATURES.map((f) => [f, +mu[f].toFixed(6)])),
  sd: Object.fromEntries(FEATURES.map((f) => [f, +sd[f].toFixed(6)])),
  heads,
  baseRates,
  trainedOn: train.length,
  split: { at: SPLIT, train: train.length, test: test.length },
  dataFrom: rows[0]?.date,
  dataTo: rows[rows.length - 1]?.date,
  metrics,
  builtAt: new Date().toISOString(),
};
saveModel(model, MODEL_FILE);

console.log(`rows ${rows.length} (train ${train.length}, test ${test.length})`);
for (const inc of INCIDENTS) {
  const m = metrics[inc.key];
  console.log(`${inc.key.padEnd(11)} base ${m.base} predMean ${m.meanPredicted} auc ${m.auc} brierSkill ${m.brierSkill}`);
}
console.log(`saved ${MODEL_FILE}`);
