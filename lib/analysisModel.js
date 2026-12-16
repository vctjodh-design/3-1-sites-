/**
 * Pre-match fixture analysis.
 *
 * One model trained only on the pre-match factor groups that scored in the
 * factor ledger: market prices, league scoring rate, form and quality, rest,
 * and player availability. No in-match data and no past-performance labels
 * are used as inputs.
 *
 * The model gives each fixture:
 *   - home win, draw and away win chances (one three-way softmax head)
 *   - expected goals for each side and for the match (three linear heads)
 *   - over 1.5, over 2.5, over 3.5 and both-teams-to-score chances (four logistic heads)
 *   - the three most likely scores from the expected goals (Poisson)
 *
 * A missing input counts as the training average (zero after standardising),
 * never a guess. The card ranks the day by the confidence of the result call.
 */
import fs from 'node:fs';
import { getDb } from './storage.js';
import { fixturesForDate, sideOf, oddsOf, leagueRateFor } from './incidentModel.js';

export const MODEL_FILE = 'data/analysis-model.json';
export const ANALYSIS_VERSION = 1;

export const RESULT_LABELS = [
  { key: 'home', label: 'Home win' },
  { key: 'draw', label: 'Draw' },
  { key: 'away', label: 'Away win' },
];

export const FEATURES = [
  'impHome', 'impDraw', 'impAway', 'over25', 'over35', 'btts',
  'lgRate',
  'ppgDiff', 'gfDiff', 'gaDiff', 'formDiff', 'oppAvg',
  'minRest', 'restDiff', 'max14',
  'outHome', 'outAway', 'outDiff',
];

export const LINES = [
  { key: 'over15', label: 'Over 1.5 goals' },
  { key: 'over25', label: 'Over 2.5 goals' },
  { key: 'over35', label: 'Over 3.5 goals' },
  { key: 'btts', label: 'Both teams score' },
];

export const FACTORS = {
  market: ['impHome', 'impDraw', 'impAway', 'over25', 'over35', 'btts'],
  league: ['lgRate'],
  form: ['ppgDiff', 'gfDiff', 'gaDiff', 'formDiff', 'oppAvg'],
  rest: ['minRest', 'restDiff', 'max14'],
  availability: ['outHome', 'outAway', 'outDiff'],
};

const round = (v, d = 3) => (Number.isFinite(v) ? Math.round(v * 10 ** d) / 10 ** d : null);
const sigmoid = (z) => 1 / (1 + Math.exp(-z));
const implied = (price) => (Number(price) > 1 ? 1 / Number(price) : null);

/** Turn the raw inputs of one fixture into the model's feature set. */
export function buildFeatures({ odds = {}, leagueRate = null, home = {}, away = {}, outHome = 0, outAway = 0 }) {
  const diff = (a, b) => (Number.isFinite(a) && Number.isFinite(b) ? a - b : null);
  const h = { ppg: home.ppg, gf: home.gf, ga: home.ga, form: home.form, rest: home.rest, run: home.run, opp: home.opp };
  const a = { ppg: away.ppg, gf: away.gf, ga: away.ga, form: away.form, rest: away.rest, run: away.run, opp: away.opp };
  const rests = [h.rest, a.rest].filter(Number.isFinite);
  const oH = Number(outHome) || 0;
  const oA = Number(outAway) || 0;
  return {
    impHome: implied(odds.home),
    impDraw: implied(odds.draw),
    impAway: implied(odds.away),
    over25: implied(odds.over25),
    over35: implied(odds.over35),
    btts: implied(odds.btts),
    lgRate: Number.isFinite(leagueRate) ? leagueRate : null,
    ppgDiff: diff(h.ppg, a.ppg),
    gfDiff: diff(h.gf, a.gf),
    gaDiff: diff(h.ga, a.ga),
    formDiff: diff(h.form, a.form),
    oppAvg: Number.isFinite(h.opp) && Number.isFinite(a.opp) ? (h.opp + a.opp) / 2 : null,
    minRest: rests.length ? Math.min(...rests) : null,
    restDiff: diff(h.rest, a.rest),
    max14: Math.max(Number(h.run) || 0, Number(a.run) || 0),
    outHome: oH,
    outAway: oA,
    outDiff: oH - oA,
  };
}

function zOf(model, features, feature) {
  const v = features[feature];
  if (!Number.isFinite(v)) return 0;
  return (v - model.mu[feature]) / model.sd[feature];
}

const softmax = (s) => {
  const m = Math.max(...s);
  const e = s.map((v) => Math.exp(v - m));
  const sum = e.reduce((a, b) => a + b, 0) || 1;
  return e.map((v) => v / sum);
};

/** Home, draw and away chances for a feature set. */
export function resultOf(model, features) {
  const z = model.features.map((f) => zOf(model, features, f));
  const s = model.result.w.map((row) => row[0] + row.slice(1).reduce((a, v, j) => a + v * z[j], 0));
  const p = softmax(s);
  return { home: p[0], draw: p[1], away: p[2] };
}

/** Expected goals for one side ("home", "away" or "total"). */
export function goalsOf(model, features, side) {
  const head = model.goals[side];
  const z = model.features.map((f) => zOf(model, features, f));
  const v = head.w[0] + head.w.slice(1).reduce((a, w, j) => a + w * z[j], 0);
  return Math.max(0.05, v);
}

/** Chance of one goal line for a feature set. */
export function lineOf(model, features, key) {
  const head = model.heads[key];
  if (!head) return null;
  let z = head.w[0];
  model.features.forEach((f, i) => { z += head.w[i + 1] * zOf(model, features, f); });
  return sigmoid(z);
}

const FACT = [1, 1, 2, 6, 24, 120, 720, 5040, 40320];
const poisson = (k, lambda) => Math.exp(-lambda) * lambda ** k / FACT[k];

/** The three most likely scorelines from the expected goals. */
export function topScores(homeGoals, awayGoals) {
  const out = [];
  for (let h = 0; h <= 8; h += 1) {
    const ph = poisson(h, homeGoals);
    for (let a = 0; a <= 8; a += 1) {
      out.push({ score: `${h}-${a}`, p: ph * poisson(a, awayGoals) });
    }
  }
  out.sort((x, y) => y.p - x.p);
  return out.slice(0, 3).map((s) => ({ score: s.score, p: round(s.p, 3) }));
}

/** Every prediction for one feature set. */
export function predict(model, features) {
  const result = resultOf(model, features);
  const home = goalsOf(model, features, 'home');
  const away = goalsOf(model, features, 'away');
  const total = goalsOf(model, features, 'total');
  const lines = {};
  for (const line of LINES) lines[line.key] = round(lineOf(model, features, line.key), 3);
  const ranked = RESULT_LABELS
    .map((r) => ({ key: r.key, label: r.label, p: result[r.key] }))
    .sort((a, b) => b.p - a.p);
  return {
    result: { home: round(result.home, 3), draw: round(result.draw, 3), away: round(result.away, 3) },
    goals: { home: round(home, 2), away: round(away, 2), total: round(total, 2) },
    lines,
    scores: topScores(home, away),
    pick: ranked[0].key,
    pickLabel: ranked[0].label,
    confidence: round(ranked[0].p, 3),
  };
}

export function loadModel(file = MODEL_FILE) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

export function saveModel(model, file = MODEL_FILE) {
  fs.writeFileSync(file, JSON.stringify(model, null, 2));
}

/* --------------------------------------------------------------- the card */

const cache = new Map();

/** The date's analysis card: every fixture predicted and ranked by confidence. */
export function analysisCard(date) {
  const cacheKey = `${date}|${ANALYSIS_VERSION}`;
  const hit = cache.get(cacheKey);
  if (hit && Date.now() - hit.at < 60 * 1000) return hit.value;

  const model = loadModel();
  if (!model) throw new Error('no analysis model; run npm run model:train:analysis');
  const db = getDb();
  const fixtures = fixturesForDate(db, date);
  const windows = (window) => {
    const map = new Map();
    for (const r of db.prepare(`SELECT * FROM team_windows WHERE window = ? AND match_key IN (SELECT key FROM matches WHERE date = ? UNION SELECT key FROM upcoming_fixtures WHERE date = ?)`).all(window, date, date)) {
      map.set(`${r.match_key}|${r.team_id}`, r);
    }
    return map;
  };
  const w5 = windows(5);
  const w19 = windows(19);
  const outByKey = new Map();
  for (const r of db.prepare(`SELECT match_key, team_id, SUM(status = 'out') n FROM availability_snapshots WHERE match_key IN (SELECT key FROM matches WHERE date = ? UNION SELECT key FROM upcoming_fixtures WHERE date = ?) GROUP BY match_key, team_id`).all(date, date)) {
    outByKey.set(`${r.match_key}|${r.team_id}`, r.n);
  }
  const teamOf = new Map();
  for (const r of db.prepare(`SELECT match_key, home_team_id h, away_team_id a FROM match_facts WHERE match_key IN (SELECT key FROM matches WHERE date = ? UNION SELECT key FROM upcoming_fixtures WHERE date = ?)`).all(date, date)) {
    teamOf.set(r.match_key, r);
  }

  const reads = fixtures.map((f) => {
    const odds = oddsOf(db, f.key, f.odds);
    const teams = teamOf.get(f.key) || {};
    const home = sideOf(w5.get(`${f.key}|${teams.h}`), w19.get(`${f.key}|${teams.h}`));
    const away = sideOf(w5.get(`${f.key}|${teams.a}`), w19.get(`${f.key}|${teams.a}`));
    const features = buildFeatures({
      odds,
      leagueRate: leagueRateFor(db, f.league),
      home,
      away,
      outHome: outByKey.get(`${f.key}|${teams.h}`) || 0,
      outAway: outByKey.get(`${f.key}|${teams.a}`) || 0,
    });
    const read = predict(model, features);
    return {
      key: f.key,
      time: f.time || null,
      league: f.league || null,
      country: f.country || null,
      home: f.home,
      away: f.away,
      priced: Number(odds.home) > 1 || Number(odds.over25) > 1,
      played: f.played,
      ...read,
    };
  });

  const ordered = reads.slice().sort((a, b) => b.confidence - a.confidence || b.goals.total - a.goals.total);
  const value = {
    date,
    fixtures: fixtures.length,
    picks: ordered,
    base: model.baseRates,
    study: {
      trainedOn: model.trainedOn,
      split: model.split,
      from: model.dataFrom,
      to: model.dataTo,
      metrics: model.metrics,
      factors: model.factors,
    },
  };
  cache.set(cacheKey, { at: Date.now(), value });
  while (cache.size > 6) cache.delete(cache.keys().next().value);
  return value;
}
