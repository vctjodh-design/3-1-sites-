/**
 * The Unexpected outcomes board: one date, every fixture, read by the ten
 * outcome models.
 *
 * Nothing is trained here. The models come from data/unexpected-models.json;
 * this module only rebuilds the same pre-match features the training used — the
 * record replayed up to the day before, never including the fixtures being read
 * — and compares each model's probability with the margin-free probability the
 * closing board implies.
 *
 * An "unexpected" pick is a disagreement, not a promise: the model rates an
 * outcome at least seven points above the price and at least 30% in absolute
 * terms. How often those disagreements were right is measured on the held-out
 * slice and travels with the payload, so the board can say it.
 */
import fs from 'node:fs';
import Database from 'better-sqlite3';

import {
  fixtureRow,
  loadRows,
  loadStyleIndex,
  replayBefore,
} from './labFeatures.js';
import { outcomeFeaturesFor, marketProbs } from './outcomeFeatures.js';
import {
  GROUPS,
  outcomeOf,
  predictGroup,
  marketVector,
  contributions,
} from './outcomeModel.js';
import { reasonProfileBefore, failureWatchFor, leagueBaseRate } from './unexpectedReasons.js';
import { scorelineFromGroups } from './outcomeScoreline.js';
import { readsFor, stateForDate, surestBet } from './betAnalyzer.js';
import { formBefore, checkPick } from './recentForm.js';
import { warmLiveForm } from './liveForm.js';

// What the site could resolve for the last board this process built, so the
// payload can say how many windows came from the site and which did not.
let liveFormSummary = null;

const MODEL_FILE = 'data/unexpected-models.json';
const BANDS_FILE = 'data/unexpected-bands.json';
const EDGE = 0.07;
const MIN_PROB = 0.3;

let artifact = null;
let artifactStamp = 0;

/**
 * The measured hit rate of a confident pick, per group and probability band.
 *
 * Written by scripts/eval-unexpected-tiers.mjs from the held-out slice — the
 * matches the models never trained on — so the board can print what a 68% pick
 * has actually done instead of what its probability says it should do. A
 * missing file is not fatal: the picks still render, without a quoted rate.
 */
let bandTable = null;
let bandStamp = 0;

export function confidenceBands() {
  let stat;
  try {
    stat = fs.statSync(BANDS_FILE);
  } catch (error) {
    return null;
  }
  if (bandTable && stat.mtimeMs === bandStamp) return bandTable;
  try {
    bandTable = JSON.parse(fs.readFileSync(BANDS_FILE, 'utf8'));
    bandStamp = stat.mtimeMs;
  } catch (error) {
    console.error(`[unexpected] could not read ${BANDS_FILE}: ${error.message}`);
    bandTable = null;
  }
  return bandTable;
}

export function modelArtifact() {
  let stat;
  try {
    stat = fs.statSync(MODEL_FILE);
  } catch (error) {
    return null;
  }
  if (artifact && stat.mtimeMs === artifactStamp) return artifact;
  try {
    artifact = JSON.parse(fs.readFileSync(MODEL_FILE, 'utf8'));
    artifactStamp = stat.mtimeMs;
  } catch (error) {
    console.error(`[unexpected] could not read ${MODEL_FILE}: ${error.message}`);
    artifact = null;
  }
  return artifact;
}

/** The trained models without their big arrays, for the training tab. */
export function modelSummary() {
  const art = modelArtifact();
  if (!art) return null;
  return {
    generatedAt: art.generatedAt,
    engine: art.engine,
    split: art.split,
    corpus: art.corpus,
    featureCount: art.featureCount,
    holdout: art.holdout,
    groups: Object.values(art.groups).map((g) => ({
      id: g.id,
      label: g.label,
      hint: g.hint,
      features: g.features.length,
      spread: g.spread,
      temperature: g.temperature,
      priorPower: g.priorPower,
      blend: g.blend || 0,
      generalWeights: g.general ? Object.keys(g.general).length : 0,
      generalFeatureCount: g.general ? (Object.values(g.general)[0]?.w || []).length : 0,
      outcomes: g.outcomes,
      signatures: g.signatures,
      base: g.base,
      validation: g.validation,
      labels: g.labels,
      kinds: g.kinds,
    })),
  };
}

/* ------------------------------------------------------------------ corpus */

let db = null;
let corpus = null;
const states = new Map();

function database() {
  if (!db) db = new Database('data/history.sqlite', { readonly: true, fileMustExist: true });
  return db;
}

function stateBefore(date) {
  const cached = states.get(date);
  if (cached) return cached;
  if (!corpus) {
    corpus = {
      rows: loadRows(database()),
      styleAt: loadStyleIndex(database()),
    };
  }
  const state = replayBefore(corpus.rows, date, corpus.styleAt);
  states.set(date, state);
  while (states.size > 6) states.delete(states.keys().next().value);
  return state;
}

/* ------------------------------------------------------------------- board */

const round = (v, p = 3) => (Number.isFinite(v) ? Number(v.toFixed(p)) : null);

/* -------------------------------------------------------------- side reads */

/** P(X <= k) for a Poisson rate; the corner line is read off this. */
function poissonAtMost(lambda, k) {
  let sum = 0;
  let term = Math.exp(-lambda);
  for (let i = 0; i <= k; i += 1) {
    if (i > 0) term *= lambda / i;
    sum += term;
  }
  return sum;
}

/**
 * Who scores first, from the two goal rates the scoreline grid was fitted on.
 *
 * Two independent scoring processes: the chance of any goal at all, split by
 * each side's share of the combined rate. It is the same numbers as the
 * scoreline read, not a separately trained model, and the board says so.
 */
function firstGoalFromRates(lambdaHome, lambdaAway) {
  const lh = Number(lambdaHome);
  const la = Number(lambdaAway);
  if (!Number.isFinite(lh) || !Number.isFinite(la) || lh <= 0 || la <= 0) return null;
  const total = lh + la;
  const noGoal = Math.exp(-total);
  return {
    home: round((lh / total) * (1 - noGoal)),
    away: round((la / total) * (1 - noGoal)),
    none: round(noGoal),
  };
}

/**
 * The share of a match's goals that the record scores before half-time.
 *
 * The half-time markets need a split, and the outcome models have no half-time
 * group. So the split comes from the record itself, replayed up to the day
 * before: the goals scored in first halves over the goals scored in all of
 * them. It is a measured share, not a fitted parameter, and the board quotes
 * it beside those reads. A thin record falls back to 0.45.
 */
const FIRST_HALF_FALLBACK = 0.45;
const halfShares = new Map();

function halfShareBefore(date) {
  const cached = halfShares.get(date);
  if (cached !== undefined) return cached;
  const row = database()
    .prepare(
      `select sum(f.ht_home + f.ht_away) as ht, sum(f.ft_home + f.ft_away) as ft
         from match_facts f
         join matches m on m.key = f.match_key
        where m.date < ? and f.ht_home is not null and f.ft_home is not null`
    )
    .get(date);
  const share = row && row.ft >= 50 ? row.ht / row.ft : FIRST_HALF_FALLBACK;
  const value = Math.min(0.6, Math.max(0.3, share));
  halfShares.set(date, value);
  while (halfShares.size > 6) halfShares.delete(halfShares.keys().next().value);
  return value;
}

/** Poisson mass for 0..max goals at one rate. */
function poissonPmf(lambda, max = 12) {
  const pmf = new Array(max + 1);
  pmf[0] = Math.exp(-lambda);
  for (let k = 1; k <= max; k += 1) pmf[k] = (pmf[k - 1] * lambda) / k;
  return pmf;
}

/**
 * The two half reads, split from the goal rates the scoreline grid was fitted
 * on. First- and second-half goals are two independent Poisson counts at the
 * record's share of the total, so the highest-scoring half and the half-time
 * line come out of the same numbers the scoreline is read from. Nothing is
 * trained here, and the board labels these reads as derived.
 */
function halvesRead(scoreline, share) {
  if (!scoreline) return null;
  const total = Number(scoreline.lambdaHome) + Number(scoreline.lambdaAway);
  if (!Number.isFinite(total) || total <= 0) return null;
  const first = poissonPmf(total * share);
  const second = poissonPmf(total * (1 - share));
  let firstHigher = 0;
  let secondHigher = 0;
  let level = 0;
  for (let i = 0; i < first.length; i += 1) {
    for (let j = 0; j < second.length; j += 1) {
      const p = first[i] * second[j];
      if (i > j) firstHigher += p;
      else if (j > i) secondHigher += p;
      else level += p;
    }
  }
  const atMostOne = poissonAtMost(total * share, 1);
  return {
    share: round(share, 3),
    expectedFirst: round(total * share, 2),
    expectedSecond: round(total * (1 - share), 2),
    first: round(firstHigher),
    second: round(secondHigher),
    level: round(level),
    over15: round(1 - atMostOne),
    under15: round(atMostOne),
    source: 'goal rates split by the record\u2019s first-half share',
  };
}

/**
 * Probability of each total-goal band, from the same Poisson total.
 *
 * The bands are the market's own: 0 goals, 1–2, 1–3, 2–4, 3–5 and 4–6. The
 * probability is for the band as it is sold; the last-7 check then asks for the
 * band to hold with a goal to spare inside it.
 */
const RANGE_BANDS = [
  { id: 'range_0', key: 'r0', lo: 0, hi: 0, label: 'Exactly 0 goals' },
  { id: 'range_1_2', key: 'r1_2', lo: 1, hi: 2, label: '1–2 goals' },
  { id: 'range_1_3', key: 'r1_3', lo: 1, hi: 3, label: '1–3 goals' },
  { id: 'range_2_4', key: 'r2_4', lo: 2, hi: 4, label: '2–4 goals' },
  { id: 'range_3_5', key: 'r3_5', lo: 3, hi: 5, label: '3–5 goals' },
  { id: 'range_4_6', key: 'r4_6', lo: 4, hi: 6, label: '4–6 goals' },
];

function rangesRead(scoreline) {
  if (!scoreline) return null;
  const total = Number(scoreline.lambdaHome) + Number(scoreline.lambdaAway);
  if (!Number.isFinite(total) || total <= 0) return null;
  const pmf = poissonPmf(total, 14);
  const out = {};
  for (const band of RANGE_BANDS) {
    let p = 0;
    for (let k = band.lo; k <= band.hi && k < pmf.length; k += 1) p += pmf[k];
    out[band.key] = round(p);
  }
  return out;
}

/** Double chance, summed from the result model's own three outcomes. */
function doubleChanceRead(result) {
  if (!result) return null;
  const home = Number(result.home_win);
  const draw = Number(result.draw);
  const away = Number(result.away_win);
  if (![home, draw, away].every(Number.isFinite)) return null;
  return { home: round(home + draw), away: round(away + draw), none: round(home + away) };
}

/**
 * The corner line, from stored corner counts.
 *
 * The outcome models do not cover corners and no board here prices them, so
 * this is a rates read and is labelled as one: each side's corners for and
 * against are shrunk toward the competition mean, the two sides are combined,
 * the home share of corners is put back, and the total is read as a Poisson so
 * over/under 9.5 comes out of the same expected total.
 */
let cornerBase = null;
const cornerStates = new Map();

function cornerBaseRows() {
  if (cornerBase) return cornerBase;
  cornerBase = database()
    .prepare(
      `select m.date as date, m.home as home, m.away as away,
              th.corners as hc, ta.corners as ac
         from team_match_stats th
         join team_match_stats ta on ta.match_key = th.match_key and ta.is_home = 0
         join matches m on m.key = th.match_key
        where th.is_home = 1 and th.corners is not null and ta.corners is not null
        order by m.date`
    )
    .all();
  return cornerBase;
}

function cornerStateBefore(date) {
  const cached = cornerStates.get(date);
  if (cached) return cached;
  const teams = new Map();
  let matches = 0;
  let homeSum = 0;
  let awaySum = 0;
  const bump = (name, won, lost) => {
    const t = teams.get(name) || { f: 0, a: 0, n: 0 };
    t.f += won;
    t.a += lost;
    t.n += 1;
    teams.set(name, t);
  };
  for (const r of cornerBaseRows()) {
    if (r.date >= date) break;
    matches += 1;
    homeSum += r.hc;
    awaySum += r.ac;
    bump(r.home, r.hc, r.ac);
    bump(r.away, r.ac, r.hc);
  }
  const state = { teams, matches, homeSum, awaySum };
  cornerStates.set(date, state);
  while (cornerStates.size > 6) cornerStates.delete(cornerStates.keys().next().value);
  return state;
}

function cornerRead(row) {
  const st = cornerStateBefore(row.date);
  if (!st.matches || !st.homeSum || !st.awaySum) return null;
  const mean = (st.homeSum + st.awaySum) / (st.matches * 2);
  const shrink = (sum, n) => (sum + 6 * mean) / (n + 6);
  const h = st.teams.get(row.home) || { f: 0, a: 0, n: 0 };
  const a = st.teams.get(row.away) || { f: 0, a: 0, n: 0 };
  const homeShare = st.homeSum / (st.homeSum + st.awaySum);
  const boost = Math.sqrt(homeShare / (1 - homeShare));
  const lambdaHome = ((shrink(h.f, h.n) + shrink(a.a, a.n)) / 2) * boost;
  const lambdaAway = ((shrink(a.f, a.n) + shrink(h.a, h.n)) / 2) / boost;
  const expected = lambdaHome + lambdaAway;
  const over = 1 - poissonAtMost(expected, 9);
  return {
    line: 9.5,
    expected: round(expected, 2),
    over: round(over),
    under: round(1 - over),
    homeMatches: h.n,
    awayMatches: a.n,
    sample: st.matches,
    source: 'stored corner counts',
  };
}

function listKeys(date) {
  const rows = database()
    .prepare(
      `select key, time, home, away from upcoming_fixtures where date = ?
       union all
       select key, time, home, away from matches where date = ?`
    )
    .all(date, date);
  const seen = new Set();
  return rows
    .filter((r) => {
      if (seen.has(r.key)) return false;
      seen.add(r.key);
      return true;
    })
    .sort((a, b) => String(a.time || '').localeCompare(String(b.time || '')) || a.home.localeCompare(b.home));
}

/**
 * The winner read for one fixture: the most certain outcome, and only where the
 * price agrees with it.
 *
 * This is deliberately the opposite selection to the unexpected board. On the
 * held-out slice the result model hits 67.7% of its picks at 55% and above,
 * 70.8% at 60% and above — but only 34.9% of the picks where it disagrees with
 * the price by five points or more. So a pick qualifies here when three things
 * hold at once: it is the group's top outcome, the model rates it at the
 * measured floor or above, and the margin-free market has the same outcome on
 * top. Nothing is picked on disagreement, and nothing without a price to
 * confirm it (which is why goal timing never appears).
 */
function winnerFor(groupProbs, marketProbsByGroup, actual, bands) {
  if (!bands) return null;
  let best = null;
  for (const gid of Object.keys(groupProbs)) {
    const probs = groupProbs[gid];
    const mk = marketProbsByGroup[gid];
    if (!mk || !probs) continue;
    const ids = Object.keys(probs);
    if (!ids.length) continue;
    const top = ids.reduce((a, b) => (probs[b] > probs[a] ? b : a), ids[0]);
    const p = probs[top];
    if (!(p >= (bands.minProb || 0.55))) continue;
    if (mk[top] === null || mk[top] === undefined) continue;
    const marketTop = ids.reduce((a, b) => ((mk[b] ?? -1) > (mk[a] ?? -1) ? b : a), ids[0]);
    if (marketTop !== top) continue;
    const tier = (bands.groups[gid]?.tiers || [])
      .filter((t) => p >= t.band)
      .sort((a, b) => b.band - a.band)[0] || null;
    const candidate = {
      group: gid,
      groupLabel: bands.groups[gid]?.label || gid,
      outcome: top,
      p: round(p),
      market: round(mk[top]),
      band: tier ? tier.band : null,
      measured: tier ? tier.agrees.rate : null,
      measuredN: tier ? tier.agrees.n : null,
      actual: actual[gid] ? actual[gid] === top : null,
    };
    if (!best || candidate.p > best.p) best = candidate;
  }
  return best;
}

function selectMarket(candidates, profile, row) {
  if (!candidates.length) return null;
  const scored = candidates.map((c) => {
    const watch = failureWatchFor(profile, row, c.id);
    const priced = c.market !== null && c.market !== undefined;
    // With a price, value is the disagreement with the margin-free board. With
    // no stored price (the timing group), value is the model against the
    // outcome's own historical rate — and it is charged a small penalty, because
    // an unverified edge is weaker evidence than a priced one.
    const baseline = priced ? c.market : leagueBaseRate(profile, row.league, c.id);
    const value = c.p - baseline;
    return {
      group: c.group,
      groupLabel: c.groupLabel,
      outcome: c.id,
      outcomeLabel: c.label,
      short: c.short,
      p: round(c.p),
      pAdjusted: round(c.p * (1 - (watch.fragility || 0))),
      market: priced ? round(c.market) : null,
      baseline: round(baseline),
      value: round(value),
      fragility: watch.fragility,
      baseFail: watch.baseFail,
      support: watch.support,
      reasons: watch.reasons,
      // A selected market is both likely and worth its price. Probability
      // carries most of the score, the disagreement adds to it, and the
      // explained failure risk takes it back.
      score: c.p + 0.15 * value - 0.6 * (watch.fragility || 0) - (priced ? 0 : 0.03),
    };
  });
  scored.sort((a, b) => b.score - a.score || b.p - a.p);
  // When the record disagrees with nothing, the market is simply the likeliest
  // outcome; a pick is never dressed up as value it does not have.
  const valued = scored[0].value > 0;
  const best = valued ? scored[0] : [...scored].sort((a, b) => b.p - a.p)[0];
  const { score, ...pick } = best;
  return { ...pick, basis: best === scored[0] ? 'value' : 'likeliest', score: round(score) };
}

/**
 * Fill the last-7 windows for one date from StatsHub before the board is built.
 * The board itself stays synchronous: it reads whatever the site gave, and a
 * fixture the site could not resolve keeps its stored window instead.
 */
export async function prepareLiveForm(date, options = {}) {
  const fixtures = [];
  for (const item of listKeys(date)) {
    const url = item.key.startsWith(`${date}|`) ? item.key.slice(date.length + 1) : item.key;
    const built = fixtureRow(database(), { date, url });
    fixtures.push({ key: item.key, home: built.row.home, away: built.row.away });
  }
  liveFormSummary = await warmLiveForm(date, fixtures, options);
  return liveFormSummary;
}

export function boardForDate(date) {
  const art = modelArtifact();
  if (!art) {
    const error = new Error('No outcome models trained yet. Train them on the Unexpected outcomes tab.');
    error.code = 'NO_MODELS';
    throw error;
  }

  const upcoming = database();
  const underFor = upcoming.prepare('select price_under25, price_btts_no from upcoming_fixtures where key = ?');
  const S = stateBefore(date);
  const reasons = reasonProfileBefore(date);
  const bands = confidenceBands();
  const fixtures = [];
  const flags = [];

  // The last-7 check reads only stored matches dated before this one, and its
  // map is built once for the date rather than once per fixture.
  const form = formBefore(date);
  const heldBack = [];
  for (const item of listKeys(date)) {
    const url = item.key.startsWith(`${date}|`) ? item.key.slice(date.length + 1) : item.key;
    const built = fixtureRow(database(), { date, url });
    const row = built.row;
    const verdictOf = (pick) => checkPick(form, { home: row.home, away: row.away }, pick);
    if (built.source === 'upcoming') {
      const extra = underFor.get(item.key) || {};
      row.under25 = extra.price_under25 ?? null;
      row.bttsNo = extra.price_btts_no ?? null;
    }

    const snapshot = outcomeFeaturesFor(S, row);
    const byName = new Map(snapshot.map((f) => [f.name, f.value]));
    const market = marketProbs(row);
    const played = row.hs !== null && row.hs !== undefined && row.as_ !== null && row.as_ !== undefined;

    const groups = {};
    const groupProbs = {};
    const rawMarket = {};
    const actual = {};
    const candidates = [];
    for (const def of GROUPS) {
      const group = art.groups[def.id];
      if (!group) continue;
      const { probs, x } = predictGroup(group, byName);
      const mk = marketVector(def.id, market);
      if (mk) rawMarket[def.id] = mk;
      const call = group.outcomes.reduce(
        (best, o) => (probs[o.id] > best.p ? { id: o.id, short: o.short, p: probs[o.id] } : best),
        { id: group.outcomes[0].id, short: group.outcomes[0].short, p: -1 }
      );
      let edge = null;
      if (mk) {
        for (const o of group.outcomes) {
          const value = probs[o.id] - mk[o.id];
          if (!edge || value > edge.value) edge = { id: o.id, short: o.short, p: probs[o.id], market: mk[o.id], value };
        }
      }
      const why = contributions(group, call.id, x).slice(0, 3).map((c) => ({ label: c.label, dir: c.adv >= 0 ? 1 : -1, adv: c.adv }));

      for (const o of group.outcomes) {
        candidates.push({
          group: def.id,
          groupLabel: group.label,
          id: o.id,
          short: o.short,
          label: o.label,
          p: probs[o.id],
          market: mk ? mk[o.id] : null,
        });
      }

      groupProbs[def.id] = probs;
      groups[def.id] = {
        label: group.label,
        outcomes: group.outcomes.map((o) => ({ id: o.id, short: o.short, p: round(probs[o.id]) })),
        market: mk ? Object.fromEntries(Object.entries(mk).map(([k, v]) => [k, round(v)])) : null,
        call: { id: call.id, short: call.short, p: round(call.p) },
        edge: edge ? { id: edge.id, short: edge.short, p: round(edge.p), market: round(edge.market), value: round(edge.value) } : null,
        why,
      };
      if (edge && edge.value >= EDGE && edge.p >= MIN_PROB) {
        const watch = failureWatchFor(reasons, row, edge.id);
        flags.push({
          key: item.key,
          fragility: watch.fragility,
          reasons: watch.reasons.slice(0, 2),
          group: def.id,
          groupLabel: group.label,
          outcome: edge.id,
          outcomeLabel: group.outcomes.find((o) => o.id === edge.id)?.label || edge.short,
          short: edge.short,
          p: round(edge.p),
          market: round(edge.market),
          edge: round(edge.value),
        });
      }
      const truth = outcomeOf(def.id, row);
      if (truth) actual[def.id] = truth;
    }

    // One betting market per fixture. Every outcome the ten models can read is a
    // candidate: a positive disagreement with the fair price earns a pick its
    // place, and the explained failure reasons the record has for that outcome
    // are charged against it. A pick whose history fails for reasons this
    // fixture is likely to show drops behind a quieter one.
    const selection = selectMarket(candidates, reasons, row);
    // The correct score the three group reads imply, fitted on their own
    // probabilities. It is read inside the result the model likes most, so it
    // never contradicts the call beside it.
    const scoreline = scorelineFromGroups(groupProbs, selection ? selection.outcome : null);
    // The two side reads the models do not cover, so the picker can offer them.
    const firstGoal = scoreline ? firstGoalFromRates(scoreline.lambdaHome, scoreline.lambdaAway) : null;
    const corners = cornerRead(row);
    // The added markets the models do not cover directly: the half split and
    // the total-goal bands read off the same goal rates, and double chance
    // summed from the result model's three outcomes.
    const halves = halvesRead(scoreline, halfShareBefore(date));
    const doubleChance = doubleChanceRead(groupProbs.result);
    const ranges = rangesRead(scoreline);
    // The confident, price-confirmed read. Deliberately not a disagreement: on
    // the held-out slice this is the only subset of the board that clears 60%.
    let winner = winnerFor(groupProbs, rawMarket, actual, bands);
    // The same rule the analyzer applies: a pick that would have missed once in
    // either side's last seven is held back and named, not offered.
    if (winner) {
      const recent = verdictOf({ group: winner.group, outcome: winner.outcome });
      if (recent.ok === false) {
        heldBack.push({
          key: item.key,
          time: row.time || '',
          league: row.league || '',
          home: row.home,
          away: row.away,
          group: winner.group,
          groupLabel: winner.groupLabel,
          outcome: winner.outcome,
          p: winner.p,
          market: winner.market,
          measured: winner.measured,
          measuredN: winner.measuredN,
          recent,
        });
        winner = null;
      } else {
        winner = { ...winner, recent };
      }
    }
    // The bet analyzer: every stat market the stored counts can support, then
    // the surest selection across those lines and the models' own outcomes.
    const statReads = readsFor(stateForDate(date), { home: row.home, away: row.away });
    // The group's own top call, so a measured band rate is only quoted for the
    // outcome it was measured on — never passed off to a second-best outcome.
    const topOf = {};
    for (const gid of Object.keys(groupProbs)) {
      const probs = groupProbs[gid];
      topOf[gid] = Object.keys(probs).reduce((a, b) => (probs[b] > probs[a] ? b : a), Object.keys(probs)[0]);
    }
    const modelCandidates = candidates.map((c) => {
      const conf = bands && bands.groups ? bands.groups[c.group] : null;
      const tier =
        conf && topOf[c.group] === c.id
          ? (conf.tiers || []).filter((t) => c.p >= t.band).sort((a, b) => b.band - a.band)[0] || null
          : null;
      return {
        source: 'model',
        market: c.group,
        outcome: c.id,
        label: c.short || c.label,
        p: c.p,
        measured: tier ? tier.agrees.rate : null,
        measuredN: tier ? tier.agrees.n : null,
        recent: verdictOf({ group: c.group, outcome: c.id }),
      };
    });
    if (firstGoal) {
      const unchecked = verdictOf({ group: 'timing' });
      modelCandidates.push({ source: 'derived', market: 'first_goal', label: `${row.home} scores first`, p: firstGoal.home, recent: unchecked });
      modelCandidates.push({ source: 'derived', market: 'first_goal', label: `${row.away} scores first`, p: firstGoal.away, recent: unchecked });
    }
    const analyzer = surestBet({ statReads, modelCandidates, check: verdictOf });
    // What the picker needs to apply the same rule to its own list: the whole
    // verdict per market, so the list can say why a pick was held back instead
    // of just dropping it.
    const formChecks = {};
    for (const c of modelCandidates) {
      if (!c.outcome || formChecks[c.outcome]) continue;
      formChecks[c.outcome] = c.recent || { ok: null, why: 'no check was run' };
    }
    formChecks.corner_over = verdictOf({ market: 'corners', side: 'over', line: 9.5 });
    formChecks.corner_under = verdictOf({ market: 'corners', side: 'under', line: 9.5 });
    formChecks.dc_home = verdictOf({ group: 'dc', outcome: 'home' });
    formChecks.dc_away = verdictOf({ group: 'dc', outcome: 'away' });
    formChecks.dc_none = verdictOf({ group: 'dc', outcome: 'none' });
    formChecks.half_first = verdictOf({ group: 'half', outcome: 'first' });
    formChecks.half_second = verdictOf({ group: 'half', outcome: 'second' });
    formChecks.half_level = verdictOf({ group: 'half', outcome: 'level' });
    formChecks.ht_over15 = verdictOf({ group: 'htgoals', outcome: 'over15' });
    formChecks.ht_under15 = verdictOf({ group: 'htgoals', outcome: 'under15' });
    for (const band of RANGE_BANDS) {
      formChecks[band.id] = verdictOf({ group: 'range', lo: band.lo, hi: band.hi });
    }
    // First to score is a goal-time market and no minutes are stored, so it is
    // carried as unchecked rather than passed as clean.
    for (const id of ['first_home', 'first_away']) {
      formChecks[id] = {
        ok: null,
        checkable: false,
        why: 'no goal minutes are stored, so first to score cannot be checked',
      };
    }
    const formOk = Object.fromEntries(Object.entries(formChecks).map(([id, v]) => [id, v.ok]));

    fixtures.push({
      key: item.key,
      date,
      time: row.time || '',
      league: row.league || '',
      country: row.country || '',
      home: row.home,
      away: row.away,
      source: built.source,
      played,
      actual: played ? { score: `${row.hs}-${row.as_}`, groups: actual } : null,
      groups,
      scoreline,
      firstGoal,
      corners,
      halves,
      doubleChance,
      ranges,
      selection,
      winner,
      formOk,
      formChecks,
      analyzer,
    });
  }

  flags.sort((a, b) => b.edge - a.edge);
  // One winner pick per fixture at most, best first. This is the list to read
  // when the question is "which of these is most likely to come in".
  const winners = fixtures
    .filter((f) => f.winner)
    .map((f) => ({
      key: f.key,
      time: f.time,
      league: f.league,
      home: f.home,
      away: f.away,
      played: f.played,
      actual: f.winner.actual,
      ...f.winner,
    }))
    .sort((a, b) => b.p - a.p);

  return {
    date,
    trainedAt: art.generatedAt,
    split: art.split,
    corpus: art.corpus,
    rules: { edge: EDGE, minProb: MIN_PROB },
    holdout: art.holdout,
    liveForm: liveFormSummary && liveFormSummary.date === date ? liveFormSummary : null,
    count: fixtures.length,
    flagged: flags.length,
    unexpected: flags.slice(0, 12),
    winners: winners.slice(0, 12),
    winnerCount: winners.length,
    // Picks that cleared the probability and price rule but failed the last-7
    // check. Named so the date shows what was rejected and why.
    winnerHeldBackCount: heldBack.length,
    winnerHeldBack: heldBack.sort((a, b) => b.p - a.p).slice(0, 12),
    confidence: bands
      ? {
          generatedAt: bands.generatedAt,
          window: bands.window,
          minProb: bands.minProb,
          groups: Object.fromEntries(
            Object.entries(bands.groups).map(([id, g]) => [
              id,
              {
                label: g.label,
                n: g.n,
                accuracy: g.accuracy,
                market: g.market,
                tiers: g.tiers.map((t) => ({ band: t.band, n: t.n, rate: t.rate, agrees: t.agrees })),
              },
            ])
          ),
        }
      : null,
    fixtures,
  };
}
