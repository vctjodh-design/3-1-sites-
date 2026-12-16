/**
 * Pre-match incident card.
 *
 * Four goal-flow incidents that the factor ledger scored above 0.55:
 * 3+ goals, 4+ goals, a goal in both halves, and 3+ second-half goals.
 *
 * Each incident has its own logistic head over the factors that scored in the
 * ledger: market prices, league scoring rate, form and quality, rest, and
 * player availability. No team-history feature from the old models is used.
 * Every fixture on a date gets a chance for all four incidents and one card
 * score, the average of the four. The card is ranked by that score.
 *
 * A missing input is left out (it counts as the training average), never
 * filled with a guess.
 */
import fs from 'node:fs';
import { getDb } from './storage.js';
import { listUpcoming } from './upcoming.js';

export const MODEL_FILE = 'data/incident-model.json';
export const INCIDENT_VERSION = 1;
export const PICKS = 16;

export const INCIDENTS = [
  { key: 'goals3', label: '3+ goals', short: '3+ goals' },
  { key: 'goals4', label: '4+ goals', short: '4+ goals' },
  { key: 'bothHalves', label: 'A goal in both halves', short: 'Both halves' },
  { key: 'second3', label: '3+ second-half goals', short: '2H 3+' },
];

export const FEATURES = [
  'over25', 'over35', 'btts', 'draw', 'favGap',
  'lgRate',
  'ppgGap', 'gfSum', 'gaSum', 'formGap', 'oppStrength',
  'minRest', 'restGap', 'max14',
  'outSum', 'outGap',
];

const round = (v, d = 3) => (Number.isFinite(v) ? Math.round(v * 10 ** d) / 10 ** d : null);
const sigmoid = (z) => 1 / (1 + Math.exp(-z));
const implied = (price) => (Number(price) > 1 ? 1 / Number(price) : null);

/** Turn the raw inputs of one fixture into the ledger's feature set. */
export function buildFeatures({ odds = {}, leagueRate = null, home = {}, away = {}, outHome = 0, outAway = 0 }) {
  const pairGap = (a, b) => (Number.isFinite(a) && Number.isFinite(b) ? Math.abs(a - b) : null);
  const pairSum = (a, b) => (Number.isFinite(a) && Number.isFinite(b) ? a + b : null);
  const h = { ppg: home.ppg, gf: home.gf, ga: home.ga, form: home.form, rest: home.rest, run: home.run, opp: home.opp };
  const a = { ppg: away.ppg, gf: away.gf, ga: away.ga, form: away.form, rest: away.rest, run: away.run, opp: away.opp };
  const rests = [h.rest, a.rest].filter(Number.isFinite);
  return {
    over25: implied(odds.over25),
    over35: implied(odds.over35),
    btts: implied(odds.btts),
    draw: implied(odds.draw),
    favGap: pairGap(implied(odds.home), implied(odds.away)),
    lgRate: Number.isFinite(leagueRate) ? leagueRate : null,
    ppgGap: pairGap(h.ppg, a.ppg),
    gfSum: pairSum(h.gf, a.gf),
    gaSum: pairSum(h.ga, a.ga),
    formGap: pairGap(h.form, a.form),
    oppStrength: pairSum(h.opp, a.opp) === null ? null : (h.opp + a.opp) / 2,
    minRest: rests.length ? Math.min(...rests) : null,
    restGap: pairGap(h.rest, a.rest),
    max14: Math.max(Number(h.run) || 0, Number(a.run) || 0),
    outSum: (Number(outHome) || 0) + (Number(outAway) || 0),
    outGap: Math.abs((Number(outHome) || 0) - (Number(outAway) || 0)),
  };
}

function zOf(model, features, feature) {
  const v = features[feature];
  if (!Number.isFinite(v)) return 0;
  return (v - model.mu[feature]) / model.sd[feature];
}

/** Probability of one incident for a feature set. */
export function probabilityOf(model, features, incident) {
  const head = model.heads[incident];
  if (!head) return null;
  let z = head.w[0];
  model.features.forEach((f, i) => { z += head.w[i + 1] * zOf(model, features, f); });
  return sigmoid(z);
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

/** Normalised league name: "Premier League 2025/2026" -> "premier league". */
export function leagueBase(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/\s+\d{4}(?:\s*[/-]\s*\d{2,4})?\s*$/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const norm = (v) => String(v ?? '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();

export function fixturesForDate(db, date) {
  const out = [];
  const seen = new Set();
  const push = (item) => {
    const id = `${norm(item.home)}|${norm(item.away)}`;
    if (!item.home || !item.away || seen.has(id)) return;
    seen.add(id);
    out.push(item);
  };
  for (const row of listUpcoming(date)) {
    push({
      key: row.key, time: row.time, league: row.league, country: row.country, home: row.home, away: row.away,
      odds: {
        over25: row.markets?.over25 ?? null,
        over35: row.markets?.over35 ?? null,
        btts: row.markets?.btts ?? row.markets?.bttsNo ?? null,
        draw: row.price?.draw ?? null,
        home: row.price?.home ?? null,
        away: row.price?.away ?? null,
      },
      played: null,
    });
  }
  const rows = db
    .prepare(`SELECT m.key, m.time, m.league, m.country, m.home, m.away, m.home_score AS hs, m.away_score AS as_,
                     f.ht_home AS hth, f.ht_away AS hta
                FROM matches m LEFT JOIN match_facts f ON f.match_key = m.key
               WHERE m.date = ?`)
    .all(date);
  for (const row of rows) {
    push({
      key: row.key, time: row.time, league: row.league, country: row.country, home: row.home, away: row.away,
      odds: null,
      played: row.hs === null || row.as_ === null
        ? null
        : { home: row.hs, away: row.as_, htHome: row.hth, htAway: row.hta },
    });
  }
  return out;
}

export function sideOf(w5, w19) {
  const w = w5 || {};
  const b = w19 || w5 || {};
  return {
    ppg: Number(b.ppg), gf: Number(b.gf_pg), ga: Number(b.ga_pg),
    form: Number(w.form_pts), rest: Number(w.rest_days), run: Number(w.matches_last_14d),
    opp: Number(b.opponent_strength_avg),
  };
}

export function oddsOf(db, key, fallback) {
  if (fallback && Number(fallback.over25) > 1 && Number(fallback.home) > 1) return fallback;
  const row = db.prepare(`SELECT over25, over35, btts, home, draw, away FROM odds_snapshots WHERE match_key = ?`).get(key);
  if (row) return row;
  if (fallback && (Number(fallback.over25) > 1 || Number(fallback.home) > 1)) return fallback;
  return {};
}

export const LEAGUE_PRIOR = 2.62; // average goals a match across the whole record
const LEAGUE_WEIGHT = 30; // matches a league starts with, so a thin league cannot print a wild rate

/** Goals a match by league, held in memory for ten minutes. */
let leagueCache = null;
export function leagueRates(db) {
  if (leagueCache && Date.now() - leagueCache.at < 10 * 60 * 1000) return leagueCache.map;
  const map = new Map();
  for (const r of db.prepare(`SELECT league, COUNT(*) n, AVG(home_score + away_score) g FROM matches WHERE home_score IS NOT NULL GROUP BY league`).all()) {
    const base = leagueBase(r.league);
    const t = map.get(base) || { n: 0, g: 0 };
    t.n += r.n;
    t.g += r.g * r.n;
    map.set(base, t);
  }
  leagueCache = { at: Date.now(), map };
  return map;
}

/** League rate pulled toward the whole record, with the match itself left out. */
export function leagueRateFor(db, league, ownTotal = null) {
  const t = leagueRates(db).get(leagueBase(league));
  const n = (t?.n || 0) - (ownTotal === null ? 0 : 1);
  const goals = (t?.g || 0) - (ownTotal === null ? 0 : ownTotal);
  return (goals + LEAGUE_PRIOR * LEAGUE_WEIGHT) / (n + LEAGUE_WEIGHT);
}

/** The date's incident card: chances for four incidents, ranked by their average. */
export function incidentCard(date, { limit = PICKS } = {}) {
  const cacheKey = `${date}|${limit}|${INCIDENT_VERSION}`;
  const hit = cache.get(cacheKey);
  if (hit && Date.now() - hit.at < 60 * 1000) return hit.value;

  const model = loadModel();
  if (!model) throw new Error('no incident model; run npm run model:train:incidents');
  const db = getDb();
  const fixtures = fixturesForDate(db, date);
  const windows = (window) => {
    const map = new Map();
    for (const r of db.prepare(`SELECT * FROM team_windows WHERE window = ? AND match_key IN (SELECT key FROM matches WHERE date = ? UNION SELECT key FROM upcoming_fixtures WHERE date = ?)`).all(window, date, date)) {
      map.set(r.match_key, r);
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
      home, away,
      outHome: outByKey.get(`${f.key}|${teams.h}`) || 0,
      outAway: outByKey.get(`${f.key}|${teams.a}`) || 0,
    });
    const chances = {};
    for (const inc of INCIDENTS) chances[inc.key] = round(probabilityOf(model, features, inc.key), 3);
    const score = INCIDENTS.reduce((a, inc) => a + (chances[inc.key] || 0), 0) / INCIDENTS.length;
    return {
      key: f.key,
      time: f.time || null,
      league: f.league || null,
      country: f.country || null,
      home: f.home,
      away: f.away,
      played: f.played,
      chances,
      score: round(score, 3),
    };
  });

  const ordered = reads.slice().sort((a, b) => b.score - a.score || b.chances.goals3 - a.chances.goals3);
  const picks = ordered.slice(0, limit);
  const value = {
    date,
    fixtures: fixtures.length,
    listed: picks.length,
    picks,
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
