/**
 * Second-half goals: a layered model for "will this match score 3 or more goals
 * after the break?".
 *
 * The layers, from the outside in:
 *
 *   1. environment  the league's second-half goal rate, its first-half rate and
 *                   how often its matches pass 3 after the break, shrunk to the
 *                   whole record;
 *   2. sides        each team's first-half and second-half scored and conceded
 *                   rates, its share of goals after the break, how often it
 *                   trails at half-time, and how often its matches already pass
 *                   3 after the break;
 *   3. matchup      the two sides read as two Poisson halves: an expected
 *                   first-half total and an expected second-half total;
 *   4. hypotheses   named ideas ("the league is open", "both sides score late",
 *                   "both sides leak late", "both have to chase", "both are
 *                   used to a loud second half") that each say how strong the
 *                   case is;
 *   5. learning     one logistic fit over the layer outputs, learned from the
 *                   stored record behind a training cutoff, with weights shrunk
 *                   so a thin habit cannot dominate;
 *   6. calibration  a monotone map from the learned score to observed frequency,
 *                   fitted on a slice the weights did not see;
 *   7. selection    the date's fixtures ranked by the calibrated chance of 3+
 *                   goals in the second half, with the reasons shown.
 *
 * Every feature for a match is read from earlier dates only. Matches that share
 * a date are snapshotted before any of them is applied, so no fixture can learn
 * from its own afternoon.
 *
 * This file holds the layers and the fit. `scripts/train-second-half.mjs` runs
 * the walk-forward check and writes data/second-half-model.json.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getDb } from './storage.js';
import { listUpcoming } from './upcoming.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MODEL_FILE = path.join(__dirname, '..', 'data', 'second-half-model.json');

/** Halves a side's record the layers read. A long window keeps a habit honest. */
const WINDOW = 60;
/** Practice matches a side's rate is pulled toward the league with. */
const SHRINK = 8;
/** A side needs this many recorded halves before it is picked. */
const MIN_MATCHES = 4;
/** Of the named ideas, how many must hold for a pick to count as strong. */
const MIN_IDEAS = 2;
/** The count the card lists. */
const PICKS = 16;
/** The record's own long-run rates, before any league is known. */
const PRIOR = { second: 1.47, half: 1.15, three: 0.184, trailShare: 0.26, goals: 2.65 };

export const FEATURES = [
  'league2',
  'league3',
  'total',
  'firstHalf',
  'matchup',
  'lateAttack',
  'lateDefence',
  'lateShare',
  'chase',
  'consistency',
  'environment',
];

/* ------------------------------------------------------------------ layers */

function round(value, digits = 2) {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  const p = 10 ** digits;
  return Math.round(n * p) / p;
}

function teamState(name) {
  return {
    name,
    matches: 0,
    secondFor: 0,
    secondAgainst: 0,
    halfFor: 0,
    halfAgainst: 0,
    goalsFor: 0,
    goalsAgainst: 0,
    trail: 0,
    trailSecond: 0,
    loud: 0,
  };
}

/** A side's rates, shrunk toward its league. */
function sideRates(state, league) {
  const n = state.matches;
  const rate = (value, prior) => (value + SHRINK * prior) / (n + SHRINK);
  const attack = rate(state.secondFor, league.second);
  const defence = rate(state.secondAgainst, league.second);
  const halfAttack = rate(state.halfFor, league.half);
  const halfDefence = rate(state.halfAgainst, league.half);
  const goalsFor = rate(state.goalsFor, league.goals);
  const goalsAgainst = rate(state.goalsAgainst, league.goals);
  const share = goalsFor > 0 ? Math.min(0.85, Math.max(0.25, attack / goalsFor)) : league.share;
  const trailShare = rate(state.trail, league.trailShare);
  const chase = rate(state.trailSecond, (league.second / 2) * league.trailShare);
  const loud = rate(state.loud, league.three);
  return { n, attack, defence, halfAttack, halfDefence, goalsFor, goalsAgainst, share, trailShare, chase, loud };
}

/** League rates, with the whole record as the prior so week one is not zero. */
function leagueRead(state) {
  const n = state.matches;
  const rate = (value, prior) => (value + 80 * prior) / (n + 80);
  const second = rate(state.second, PRIOR.second);
  const half = rate(state.half, PRIOR.half);
  const goals = rate(state.goals, PRIOR.goals);
  return {
    second,
    half,
    goals,
    three: rate(state.three, PRIOR.three),
    trailShare: rate(state.trail, PRIOR.trailShare),
    share: Math.min(0.75, Math.max(0.4, goals > 0 ? second / goals : 0.555)),
  };
}

/**
 * The matchup layer: both halves read as Poisson rates, side against side.
 * A side's rate is per match, so it is divided by the league's per-side rate,
 * not by the league's match total.
 */
function matchupOf(home, away, league) {
  const perSide = Math.max(0.15, league.second / 2);
  const perSideHalf = Math.max(0.15, league.half / 2);
  const perSideGoals = Math.max(0.25, league.goals / 2);
  const secondHome = (home.attack * away.defence) / perSide;
  const secondAway = (away.attack * home.defence) / perSide;
  const halfHome = (home.halfAttack * away.halfDefence) / perSideHalf;
  const halfAway = (away.halfAttack * home.halfDefence) / perSideHalf;
  const totalHome = (home.goalsFor * away.goalsAgainst) / perSideGoals;
  const totalAway = (away.goalsFor * home.goalsAgainst) / perSideGoals;
  return {
    second: Math.min(5.5, Math.max(0.2, secondHome + secondAway)),
    first: Math.min(5.5, Math.max(0.1, halfHome + halfAway)),
    total: Math.min(8, Math.max(0.4, totalHome + totalAway)),
  };
}

/** The features and named ideas for one pairing. Both readers share this. */
function readPair(home, away, league, extras = {}) {
  const m = matchupOf(home, away, league);
  const ideas = ideasFor(home, away, league, extras);
  const features = {
    league2: league.second,
    league3: league.three,
    total: m.total,
    firstHalf: m.first,
    matchup: m.second,
    lateAttack: (home.attack + away.attack) / 2,
    lateDefence: (home.defence + away.defence) / 2,
    lateShare: (home.share + away.share) / 2,
    chase: (home.chase + away.chase) / 2,
    consistency: (home.loud + away.loud) / 2,
    environment: (home.goalsFor + home.goalsAgainst + away.goalsFor + away.goalsAgainst) / 2,
  };
  return { features, ideas };
}

/**
 * One pass over the stored record, oldest date first. Each row carries the
 * features of the match plus what really happened: goals after the break, and
 * whether that was 3 or more.
 */
export function collect(db, { until = null } = {}) {
  const sql = `SELECT m.key, m.date, m.league, m.country, m.home, m.away,
                      m.home_score AS hs, m.away_score AS as_,
                      f.ht_home AS th, f.ht_away AS ta,
                      mf.home_rest_days AS hr, mf.away_rest_days AS ar,
                      mf.home_pos AS hp, mf.away_pos AS ap
                 FROM matches m
                 JOIN match_facts f ON f.match_key = m.key
                 LEFT JOIN match_features mf ON mf.key = m.key
                WHERE m.home_score IS NOT NULL AND m.away_score IS NOT NULL
                  AND f.ht_home IS NOT NULL AND f.ht_away IS NOT NULL
                  ${until ? 'AND m.date < ?' : ''}
                ORDER BY m.date, m.key`;
  const rows = until ? db.prepare(sql).all(until) : db.prepare(sql).all();

  const teams = new Map();
  const leagues = new Map();
  const leagueState = (key) => {
    let l = leagues.get(key);
    if (!l) {
      l = { matches: 0, second: 0, half: 0, three: 0, goals: 0, trail: 0 };
      leagues.set(key, l);
    }
    return l;
  };

  const out = [];
  let i = 0;
  while (i < rows.length) {
    const date = rows[i].date;
    const batch = [];
    while (i < rows.length && rows[i].date === date) batch.push(rows[i++]);

    for (const r of batch) {
      const lgKey = `${r.country || ''}|${r.league || ''}`;
      const lg = leagueRead(leagueState(lgKey));
      const h = teams.get(r.home) || teamState(r.home);
      const a = teams.get(r.away) || teamState(r.away);
      const home = sideRates(h, lg);
      const away = sideRates(a, lg);
      const { features, ideas } = readPair(home, away, lg, {
        homeRest: r.hr,
        awayRest: r.ar,
        posGap: r.hp !== null && r.ap !== null ? Math.abs(Number(r.hp) - Number(r.ap)) : null,
      });
      const known = home.n >= MIN_MATCHES && away.n >= MIN_MATCHES;
      const second = Number(r.hs) + Number(r.as_) - Number(r.th) - Number(r.ta);

      out.push({
        key: r.key,
        date,
        league: r.league || '',
        country: r.country || '',
        home: r.home,
        away: r.away,
        hs: Number(r.hs),
        as: Number(r.as_),
        th: Number(r.th),
        ta: Number(r.ta),
        homeMatches: home.n,
        awayMatches: away.n,
        known,
        features,
        second,
        label: second >= 3 ? 1 : 0,
        second2: second >= 2 ? 1 : 0,
        ideas,
      });
    }

    // Apply the date only after every fixture on it has been read.
    for (const r of batch) {
      const l = leagueState(`${r.country || ''}|${r.league || ''}`);
      const th = Number(r.th);
      const ta = Number(r.ta);
      const hs = Number(r.hs);
      const as = Number(r.as_);
      const h2 = hs - th;
      const a2 = as - ta;
      const second = h2 + a2;

      const apply = (name, own2, opp2, ownHalf, oppHalf, own, opp) => {
        const state = teams.get(name) || teamState(name);
        state.matches += 1;
        state.secondFor += own2;
        state.secondAgainst += opp2;
        state.halfFor += ownHalf;
        state.halfAgainst += oppHalf;
        state.goalsFor += own;
        state.goalsAgainst += opp;
        if (ownHalf < oppHalf) {
          state.trail += 1;
          state.trailSecond += own2;
        }
        if (second >= 3) state.loud += 1;
        teams.set(name, state);
      };
      apply(r.home, h2, a2, th, ta, hs, as);
      apply(r.away, a2, h2, ta, th, as, hs);

      l.matches += 1;
      l.second += second;
      l.half += th + ta;
      l.goals += hs + as;
      l.trail += th === ta ? 1 : 0;
      l.three += second >= 3 ? 1 : 0;
    }
  }
  return out;
}

/* ------------------------------------------------------- hypothesis layer */

/**
 * The ideas that make a match a second-half candidate. Each is measured, not
 * assumed: an idea only holds when the numbers behind it are on its side.
 */
function ideasFor(home, away, league, { homeRest, awayRest, posGap } = {}) {
  const ideas = [];
  const add = (id, holds, strength, text) =>
    ideas.push({ id, holds, strength: round(Math.min(1, Math.max(0, strength)), 2), text });

  add(
    'open',
    league.goals >= 2.75,
    (league.goals - 2.5) / 0.7,
    `the league averages ${round(league.goals, 2)} goals a match`,
  );
  add(
    'late-share',
    home.share >= 0.55 && away.share >= 0.55,
    ((home.share + away.share) / 2 - 0.52) / 0.12,
    `both sides score more after the break (${Math.round(home.share * 100)}% and ${Math.round(away.share * 100)}% of their goals)`,
  );
  const perSide = league.second / 2;
  add(
    'leak-late',
    home.defence >= perSide * 1.05 && away.defence >= perSide * 1.05,
    ((home.defence + away.defence) / 2 / perSide - 1) / 0.3,
    `both sides concede more second-half goals than the league's ${round(perSide, 2)} a side`,
  );
  add(
    'chase',
    home.trailShare >= 0.3 && away.trailShare >= 0.3,
    ((home.trailShare + away.trailShare) / 2 - 0.25) / 0.2,
    `both sides often trail at the break (${Math.round(home.trailShare * 100)}% and ${Math.round(away.trailShare * 100)}%)`,
  );
  add(
    'loud-habit',
    home.loud >= 0.22 && away.loud >= 0.22,
    ((home.loud + away.loud) / 2 - 0.18) / 0.25,
    `both sides' matches often pass 3 goals after the break (${Math.round(home.loud * 100)}% and ${Math.round(away.loud * 100)}%)`,
  );
  if (homeRest !== null && homeRest !== undefined && awayRest !== null && awayRest !== undefined) {
    add(
      'congested',
      Number(homeRest) <= 3 && Number(awayRest) <= 3,
      (4 - Math.min(Number(homeRest), Number(awayRest))) / 4,
      `both sides had 3 days of rest or less (${homeRest} and ${awayRest})`,
    );
  }
  if (posGap !== null && posGap !== undefined) {
    add(
      'mismatch',
      posGap >= 6,
      (posGap - 5) / 12,
      `the table gap is ${posGap} places, so one side may have to chase`,
    );
  }
  return ideas;
}

/* ----------------------------------------------------------- learning layer */

function standardise(rows, features) {
  const stats = {};
  for (const name of features) {
    const values = rows.map((r) => r.features[name]).filter((v) => Number.isFinite(v));
    const avg = values.reduce((s, v) => s + v, 0) / Math.max(1, values.length);
    const sd = Math.sqrt(values.reduce((s, v) => s + (v - avg) ** 2, 0) / Math.max(1, values.length)) || 1;
    stats[name] = { avg, sd };
  }
  return stats;
}

function vector(row, features, stats) {
  return [1, ...features.map((name) => {
    const v = Number.isFinite(row.features[name]) ? row.features[name] : stats[name].avg;
    return (v - stats[name].avg) / stats[name].sd;
  })];
}

const sigmoid = (z) => 1 / (1 + Math.exp(-Math.max(-30, Math.min(30, z))));

/** Logistic fit with L2. Deterministic, no library, small and readable. */
function fitLogistic(rows, features, { l2 = 0.6, iters = 900, lr = 1.2 } = {}) {
  const stats = standardise(rows, features);
  const X = rows.map((r) => vector(r, features, stats));
  const y = rows.map((r) => r.label);
  const w = new Array(features.length + 1).fill(0);
  const n = Math.max(1, X.length);
  for (let k = 0; k < iters; k += 1) {
    const grad = new Array(w.length).fill(0);
    for (let i = 0; i < X.length; i += 1) {
      const z = X[i].reduce((s, v, j) => s + v * w[j], 0);
      const err = sigmoid(z) - y[i];
      for (let j = 0; j < w.length; j += 1) grad[j] += err * X[i][j];
    }
    for (let j = 0; j < w.length; j += 1) {
      const penalty = j === 0 ? 0 : (l2 * w[j]) / n;
      w[j] -= lr * (grad[j] / n + penalty);
    }
  }
  return { features, stats, w };
}

function scoreOf(model, row) {
  const x = vector(row, model.features, model.stats);
  return x.reduce((s, v, j) => s + v * model.w[j], 0);
}

/**
 * Monotone calibration by bins: the learned score is sorted, split into quantile
 * groups, and each group gets its observed rate. The rates are forced to rise,
 * so a higher score can never mean a lower chance.
 */
function fitCalibration(rows, model, groups = 16) {
  const scored = rows.map((r) => ({ z: scoreOf(model, r), y: r.label })).sort((a, b) => a.z - b.z);
  const centers = [];
  const rates = [];
  const size = Math.ceil(scored.length / groups);
  for (let g = 0; g < groups; g += 1) {
    const slice = scored.slice(g * size, (g + 1) * size);
    if (!slice.length) break;
    centers.push(slice.reduce((s, r) => s + r.z, 0) / slice.length);
    rates.push(slice.reduce((s, r) => s + r.y, 0) / slice.length);
  }
  for (let g = 1; g < rates.length; g += 1) rates[g] = Math.max(rates[g], rates[g - 1]);
  const prior = rows.reduce((s, r) => s + r.label, 0) / Math.max(1, rows.length);
  return { centers, rates, prior };
}

/** Read the map between its bin centres, so two close scores get two chances. */
function calibrate(cal, z) {
  const { centers, rates } = cal;
  if (!centers.length) return cal.prior;
  if (z <= centers[0]) return rates[0];
  if (z >= centers[centers.length - 1]) return rates[rates.length - 1];
  for (let g = 1; g < centers.length; g += 1) {
    if (z <= centers[g]) {
      const span = centers[g] - centers[g - 1] || 1;
      const t = (z - centers[g - 1]) / span;
      return rates[g - 1] + t * (rates[g] - rates[g - 1]);
    }
  }
  return rates[rates.length - 1];
}

/** Fit both learned layers on rows that end before `cutoff`. */
export function fitModel(rows, { cutoff }) {
  const train = rows.filter((r) => r.known && r.date < cutoff);
  if (train.length < 300) throw new Error(`not enough training rows before ${cutoff}: ${train.length}`);
  // The last 20% of the training window is held back for calibration, so the
  // weights and the map are never fitted on the same slice.
  const splitAt = Math.floor(train.length * 0.8);
  const learned = fitLogistic(train.slice(0, splitAt), FEATURES);
  const cal = fitCalibration(train.slice(splitAt), learned);
  const base = train.slice(0, splitAt).reduce((s, r) => s + r.label, 0) / Math.max(1, splitAt);
  return { ...learned, cal, base, trained: splitAt, cutoff };
}

/* ----------------------------------------------------------- read a fixture */

/** A side's state built from the record before the fixture's date. */
function stateFromHistory(history, name) {
  const state = teamState(name);
  let n = 0;
  for (let i = history.length - 1; i >= 0 && n < WINDOW; i -= 1) {
    const r = history[i];
    const isHome = r.home === name;
    if (!isHome && r.away !== name) continue;
    n += 1;
    const own = isHome ? r.hs : r.as;
    const opp = isHome ? r.as : r.hs;
    const ownHalf = isHome ? r.th : r.ta;
    const oppHalf = isHome ? r.ta : r.th;
    const own2 = own - ownHalf;
    state.matches += 1;
    state.secondFor += own2;
    state.secondAgainst += r.second - own2;
    state.halfFor += ownHalf;
    state.halfAgainst += oppHalf;
    state.goalsFor += own;
    state.goalsAgainst += opp;
    if (ownHalf < oppHalf) {
      state.trail += 1;
      state.trailSecond += own2;
    }
    if (r.second >= 3) state.loud += 1;
  }
  return state;
}

function leagueFromHistory(history, fixture) {
  const lg = { matches: 0, second: 0, half: 0, three: 0, goals: 0, trail: 0 };
  for (const r of history) {
    if (r.country !== fixture.country || r.league !== fixture.league) continue;
    lg.matches += 1;
    lg.second += r.second;
    lg.half += r.th + r.ta;
    lg.three += r.label;
    lg.goals += r.hs + r.as;
    lg.trail += r.th === r.ta ? 1 : 0;
  }
  return leagueRead(lg);
}

/** A fixture read by every layer, with the record before its date as input. */
function readFixture(fixture, history, model) {
  const league = leagueFromHistory(history, fixture);
  const home = sideRates(stateFromHistory(history, fixture.home), league);
  const away = sideRates(stateFromHistory(history, fixture.away), league);
  const { features, ideas } = readPair(home, away, league, {
    homeRest: fixture.homeRest ?? null,
    awayRest: fixture.awayRest ?? null,
    posGap: fixture.posGap ?? null,
  });
  const z = scoreOf(model, { features });
  return {
    key: fixture.key,
    date: fixture.date,
    time: fixture.time || null,
    league: fixture.league || null,
    country: fixture.country || null,
    home: fixture.home,
    away: fixture.away,
    known: home.n >= MIN_MATCHES && away.n >= MIN_MATCHES,
    reason: `not enough recorded halves (${home.n} and ${away.n})`,
    probability: calibrate(model.cal, z),
    expectedFirst: round(features.firstHalf, 2),
    expectedSecond: round(features.matchup, 2),
    expectedTotal: round(features.total, 2),
    features: Object.fromEntries(Object.entries(features).map(([k, v]) => [k, round(v, 3)])),
    ideas,
    sides: {
      home: { measured: home.n, secondFor: round(home.attack, 2), secondAgainst: round(home.defence, 2), share: round(home.share, 3) },
      away: { measured: away.n, secondFor: round(away.attack, 2), secondAgainst: round(away.defence, 2), share: round(away.share, 3) },
    },
  };
}

/** The date's card: fixtures ranked by the chance of 3+ goals after the break. */
export function secondHalfCard(date, { limit = PICKS } = {}) {
  const db = getDb();
  const model = loadModel();
  if (!model) throw new Error('no second-half model; run npm run model:train:halves');
  const card = fixturesForDate(db, date);
  const history = collect(db, { until: date });
  const reads = card.map((fixture) => readFixture(fixture, history, model));
  const known = reads.filter((r) => r.known);
  const unknown = reads.filter((r) => !r.known);
  const picks = known
    .sort((a, b) => b.probability - a.probability)
    .slice(0, limit)
    .map((r) => ({ ...r, strong: r.ideas.filter((idea) => idea.holds).length >= MIN_IDEAS }));
  return {
    date,
    fixtures: card.length,
    considered: known.length,
    picks,
    missing: unknown.map((r) => ({ home: r.home, away: r.away, league: r.league, reason: r.reason })),
    base: model.cal.prior,
    strong: picks.filter((p) => p.strong).length,
  };
}

/* --------------------------------------------------------------- runtime */

/** The stored fixtures for one date, with the pre-match extras when held. */
function fixturesForDate(db, date) {
  const out = [];
  const seen = new Set();
  const push = (item) => {
    const id = `${String(item.home).toLowerCase()}|${String(item.away).toLowerCase()}`;
    if (!item.home || !item.away || seen.has(id)) return;
    seen.add(id);
    out.push(item);
  };
  for (const row of listUpcoming(date)) {
    push({ key: row.key, date, time: row.time, league: row.league, country: row.country, home: row.home, away: row.away });
  }
  const rows = db
    .prepare(
      `SELECT m.key, m.time, m.league, m.country, m.home, m.away,
              mf.home_rest_days AS hr, mf.away_rest_days AS ar,
              mf.home_pos AS hp, mf.away_pos AS ap
         FROM matches m
         LEFT JOIN match_features mf ON mf.key = m.key
        WHERE m.date = ?`,
    )
    .all(date);
  for (const row of rows) {
    push({
      key: row.key,
      date,
      time: row.time,
      league: row.league,
      country: row.country,
      home: row.home,
      away: row.away,
      homeRest: row.hr,
      awayRest: row.ar,
      posGap: row.hp !== null && row.ap !== null ? Math.abs(Number(row.hp) - Number(row.ap)) : null,
    });
  }
  return out;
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

/** Probability for a raw feature set, used by the training script's checks. */
export function probabilityOf(model, features) {
  const z = scoreOf(model, { features });
  return { raw: sigmoid(z), calibrated: calibrate(model.cal, z) };
}
