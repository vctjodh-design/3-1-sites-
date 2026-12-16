// FOOTBALL DNA — investigation engine.
//
// A match is settled in three layers, and the engine is built in that order:
//
//   1. HISTORY — what these two sides have actually done, weighted towards their
//      recent matches. Every figure is traceable to a stored match; nothing is a
//      rating pulled from the air.
//   2. TACTICAL EXPECTATION — the plan each side brings, projected against the
//      opponent it will actually face. This is an interaction (home attack
//      against this away defence), never a comparison of two strength scores.
//   3. EXECUTION — whether the projected chances actually get taken: conversion
//      against created xG, keeper and back-line leaks, leads held and lost,
//      equalisers, goals after 75', bench impact, and the specific weaknesses one
//      plan can attack in the other.
//
// A conclusion is offered only when a statistically graded claim survives the
// walk-forward test AND the execution layer independently supports the same
// outcome. Statistics say an edge has existed; execution says this side can
// execute it now. Neither alone is a pick.
//
// Two hard rules hold everywhere below:
//   * Leakage: a claim about match i is graded only on matches before i. An
//     unplayed fixture is after every stored match, so it may use all of them.
//   * Abstention: a match with no read, or a claim without the data behind it,
//     produces "not enough evidence" — never an imputed guess.

import Database from 'better-sqlite3';
import { resolveFixtureTeams } from './teamNames.js';
import { marketProbs, wilsonLower } from './marketMath.js';

export const DNA_STANDARD = {
  // A claim needs this much forward evidence before it may be offered.
  minSupport: 200,
  // ...and must beat "always pick the commonest outcome" by this many points...
  minEdge: 0.05,
  // ...and capture this share of the headroom that guessing leaves on the table.
  // With the certainty floor in place the lift bar stops mattering (0.18 to 0.25
  // give the same card), so it is left where it was measured to be safe.
  minLift: 0.25,
  // The Wilson lower bound of the claim's hit rate must still clear the baseline.
  // (applied inside gradeClaim)
  // An unplayed fixture additionally has to survive the held-out fifth.
  holdoutSupport: 60,
  holdoutEdge: 0.02,
  // The execution layer must support the selection this strongly for a pick.
  // Measured on four separate ten-date windows (scripts/dna-dates.mjs --back),
  // 0.46 and 0.52 return the same accuracy once the certainty floor below is in
  // place (82.1% both); 0.46 returns more of the card. Execution still sets the
  // order of the slip, which is what decides which picks survive the caps.
  executionGate: 0.46,
  // The hard certainty floor: the Wilson lower bound of the claim's OWN forward
  // hit rate. This is the answer to "gather a huge set of matches with certain
  // characteristics": a claim is only offered when its measured record, not its
  // projection tail, still clears 70% at the pessimistic end. Measured on 40
  // dated windows: 76.8% of picks at 13.2 a date without it, 81.8% at 10.3 a date
  // with it. No price, no implied probability, no market movement is read.
  minClaimLower: 0.7,
  // A side needs this many stored matches before it is read at all.
  minTeamMatches: 6,
  minStatMatches: 5,
  minXgMatches: 5,
};

const MARKETS = [
  '1x2',
  'ou25',
  'ou15',
  'ou35',
  'btts',
  'home_ou15',
  'home_ou25',
  'away_ou15',
  'away_ou25',
  'late_goal',
];

const MARKET_LABEL = {
  '1x2': 'Match result',
  ou25: 'Total goals over/under 2.5',
  ou15: 'Total goals over/under 1.5',
  ou35: 'Total goals over/under 3.5',
  btts: 'Both teams to score',
  home_ou15: 'Home team over/under 1.5 goals',
  home_ou25: 'Home team over/under 2.5 goals',
  away_ou15: 'Away team over/under 1.5 goals',
  away_ou25: 'Away team over/under 2.5 goals',
  late_goal: 'A goal after the 75th minute',
};

// Every outcome a market can settle to. Used for baseline prefixes: "guessing"
// is the commonest of these over the same window the claim is graded on.
const BASE_VALUES = {
  '1x2': ['1', 'X', '2'],
  ou25: ['over', 'under'],
  ou15: ['over', 'under'],
  ou35: ['over', 'under'],
  btts: ['yes', 'no'],
  home_ou15: ['over', 'under'],
  home_ou25: ['over', 'under'],
  away_ou15: ['over', 'under'],
  away_ou25: ['over', 'under'],
  late_goal: ['yes', 'no'],
};

const MECH_BUCKET = {
  defensive_error_led_to_goal: 'error',
  conceded_via_cross: 'crossConcede',
  scored_via_cross: 'crossScore',
  conceded_from_rebound: 'reboundConcede',
  scored_from_rebound: 'reboundScore',
  conceded_headed: 'headerConcede',
  gk_underperformed_post_shot: 'keeperPoor',
  scored_from_bench: 'benchScore',
  conceded_to_bench: 'benchConcede',
  bench_decided_late: 'benchScore',
  conceded_late_after_bench: 'benchConcede',
  low_block_first_half: 'lowBlock',
  pinned_opponent_first_half: 'pinned',
  thin_form_evidence: 'thinForm',
  goalkeeper_unavailable: 'gkUnavailable',
  halftime_reshape: 'reshaped',
  post_halftime_swing: 'reshaped',
  led_then_lost: 'collapse',
  came_from_behind: 'comeback',
};

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const num = (v) => (v === null || v === undefined || v === '' ? null : Number(v));
const isFin = (v) => typeof v === 'number' && Number.isFinite(v);
const pctS = (v) => `${Math.round(v * 100)}%`;
const numS = (v) => (isFin(v) ? v.toFixed(2) : '—');

// 0 at `lo`, 1 at `hi`, clamped. The engine never needs more than this to turn a
// measured rate into a comparable execution reading.
const sc = (v, lo, hi) => (hi === lo ? (v >= hi ? 1 : 0) : clamp((v - lo) / (hi - lo), 0, 1));

// P(goals >= k) for a Poisson rate. Used to turn a projection into an actual goal
// count — "how many", not "scores at all".
function pAtLeast(lambda, k) {
  if (!isFin(lambda) || lambda <= 0) return 0;
  let below = 0;
  let term = Math.exp(-lambda);
  for (let i = 0; i < k; i += 1) {
    below += term;
    term *= lambda / (i + 1);
  }
  return clamp(1 - below, 0, 1);
}

function open() {
  return new Database('data/history.sqlite', { readonly: true, fileMustExist: true });
}

function leagueKey(league) {
  return String(league || 'unknown').replace(/\s+\d{4}(-\d{4})?$/, '').trim();
}

// --------------------------------------------------------------- data loading

function loadMatches(db) {
  return db
    .prepare(
      `select f.match_key as key, f.ft_home, f.ft_away, f.first_goal_minute, f.status,
              f.home_team_id as home_id, f.away_team_id as away_id,
              f.competition_id as league, substr(f.match_key, 1, 10) as date,
              hs.xg as h_xg, hs.xga as h_xga, hs.shots as h_sh, hs.shots_on_target as h_sot,
              hs.big_chances as h_bc, hs.big_chances_missed as h_bcm,
              hs.possession as h_pos, hs.corners as h_cor, hs.crosses as h_cross,
              asx.xg as a_xg, asx.xga as a_xga, asx.shots as a_sh, asx.shots_on_target as a_sot,
              asx.big_chances as a_bc, asx.big_chances_missed as a_bcm,
              asx.possession as a_pos, asx.corners as a_cor, asx.crosses as a_cross
       from match_facts f
       left join team_match_stats hs on hs.match_key = f.match_key and hs.team_id = f.home_team_id
       left join team_match_stats asx on asx.match_key = f.match_key and asx.team_id = f.away_team_id
       order by f.match_key`
    )
    .all();
}

function loadGoals(db) {
  const out = new Map();
  const rows = db
    .prepare(
      `select match_key, seq, minute, type, side, score_home, score_away
       from match_events where type in ('goal', 'own_goal') order by match_key, seq`
    )
    .all();
  for (const r of rows) {
    if (!out.has(r.match_key)) out.set(r.match_key, []);
    out.get(r.match_key).push({ m: num(r.minute), side: r.side, h: num(r.score_home), a: num(r.score_away) });
  }
  return out;
}

function loadMechanisms(db) {
  const out = new Map();
  const rows = db
    .prepare('select match_key, tag, team_id from match_mechanisms where team_id is not null')
    .all();
  for (const r of rows) {
    if (!MECH_BUCKET[r.tag]) continue;
    if (!out.has(r.match_key)) out.set(r.match_key, []);
    out.get(r.match_key).push({ team_id: r.team_id, bucket: MECH_BUCKET[r.tag] });
  }
  return out;
}

// ------------------------------------------------------- the match's own script
//
// What actually happened in order: who scored first, who led, who levelled, who
// answered within fifteen minutes, who scored and conceded late. Derived from the
// stored score state after each goal, so it never depends on trusting a tag.
// A script that does not reconcile with the full-time score is marked incomplete
// and is not allowed to feed a behavioural rate.

function matchScript(goalRows, ftHome, ftAway) {
  let sh = 0;
  let sa = 0;
  let first = null;
  let homeLed = false;
  let awayLed = false;
  let homeEq = false;
  let awayEq = false;
  let homeResp = false;
  let awayResp = false;
  let homeLate = 0;
  let awayLate = 0;
  let homeEarly = 0;
  let awayEarly = 0;
  let lastScorer = null;
  let lastMinute = -99;
  let complete = true;

  for (const g of goalRows) {
    let side = null;
    if (isFin(g.h) && isFin(g.a) && g.h === sh && g.a === sa) {
      // A repeated score state adds no goal; it can still carry a minute.
      side = g.side === 'home' ? 'home' : g.side === 'away' ? 'away' : null;
    } else if (isFin(g.h) && isFin(g.a)) {
      if (g.h >= sh && g.a >= sa && (g.h > sh || g.a > sa)) {
        side = g.h > sh ? 'home' : 'away';
        if (g.h > sh && g.a > sa) side = null;
      } else {
        side = g.side === 'home' ? 'home' : g.side === 'away' ? 'away' : null;
      }
      sh = g.h;
      sa = g.a;
    } else {
      side = g.side === 'home' ? 'home' : g.side === 'away' ? 'away' : null;
      if (side === 'home') sh += 1;
      else if (side === 'away') sa += 1;
      else complete = false;
    }
    if (!side) {
      complete = false;
      continue;
    }
    if (!first) first = side;
    const diff = sh - sa;
    if (diff > 0) homeLed = true;
    if (diff < 0) awayLed = true;
    if (diff === 0) {
      if (side === 'home') homeEq = true;
      else awayEq = true;
    }
    if (isFin(g.m)) {
      if (lastScorer && lastScorer !== side && g.m - lastMinute <= 15) {
        if (side === 'home') homeResp = true;
        else awayResp = true;
      }
      if (g.m >= 75) {
        if (side === 'home') homeLate += 1;
        else awayLate += 1;
      }
      if (g.m <= 15) {
        if (side === 'home') homeEarly += 1;
        else awayEarly += 1;
      }
      lastMinute = g.m;
    }
    lastScorer = side;
  }

  if (isFin(ftHome) && isFin(ftAway) && (sh !== ftHome || sa !== ftAway)) complete = false;
  const winner = !isFin(ftHome) || !isFin(ftAway) ? null : ftHome > ftAway ? 'home' : ftAway > ftHome ? 'away' : 'draw';

  return {
    complete,
    first,
    homeLed,
    awayLed,
    homeEq,
    awayEq,
    homeResp,
    awayResp,
    homeLate,
    awayLate,
    homeEarly,
    awayEarly,
    winner,
  };
}

// ------------------------------------------------------------- team profiles

// ------------------------------------------------------- evidence weighting
//
// A stored match is not equal evidence, and treating every one the same is how a
// history layer quietly becomes a strength table. Three things set its weight:
//
//   recency      every match already in the profile is multiplied DOWN before the
//                next one is added, so a side is described by what it is doing
//                now rather than by its whole career;
//   opposition   beating a side averaging 2.2 points a game says more than beating
//                one averaging 0.5, so the opponent's own record — as it stood
//                BEFORE that match, never after — scales the weight;
//   competition  a second division, a cup tie or a friendly is weaker evidence
//                about a league match, and is discounted explicitly.
//
// These weights are the only job history is given: they shape a prior on
// capability. They never choose an outcome. Layer 3 does that.

const DECAY = 0.94; // each earlier match counts a little less than the last
const PPG_PAR = 1.35; // points per game of an average side, the opposition yardstick

// Competition level, matched on the stored competition slug (`c:england-championship`).
// Anything unclassified keeps full weight and says so, rather than being guessed at.
const COMPETITION_LEVELS = [
  { re: /(champions-league|europa-league|conference-league|libertadores|sudamericana)/, weight: 1.08, label: 'continental' },
  { re: /(friendl|club-friendly)/, weight: 0.45, label: 'friendly' },
  { re: /(women|feminine|femenin|youth|u1[5-9]|u2[0-3]|reserve)/, weight: 0.6, label: 'youth/womens' },
  { re: /(qualif)/, weight: 0.7, label: 'qualifier' },
  { re: /(cup|copa|coupe|pokal|taca|beker|trophy|supercopa|supercup)/, weight: 0.78, label: 'cup' },
  { re: /(championship|challenger|league-one|league-two|serie-b|bundesliga-2|2-bundesliga|ligue-2|primera-nacional|primera-b|segunda|proximus|jupiler-pro-league)/, weight: 0.85, label: 'second tier' },
];

function competitionLevel(competitionId) {
  const id = String(competitionId || '').toLowerCase();
  for (const level of COMPETITION_LEVELS) if (level.re.test(id)) return level;
  return { weight: 1, label: id ? 'top flight' : 'unclassified' };
}

/** How strong the opponent's record was, on the same 1.0 yardstick. */
function opponentStrength(stats) {
  if (!stats || stats.n < 5) return { weight: 1, ppg: null, label: 'no opponent record yet' };
  const ppg = stats.sum / stats.n;
  return {
    weight: clamp(0.62 + 0.62 * (ppg / PPG_PAR), 0.55, 1.45),
    ppg,
    label: `${ppg.toFixed(2)} points a game`,
  };
}

function acc() {
  return { sum: 0, w: 0 };
}
const rateOf = (a) => (a.w > 0 ? a.sum / a.w : null);
function put(a, value, weight = 1) {
  if (!isFin(value)) return;
  a.sum += value * weight;
  a.w += weight;
}

function emptyProfile() {
  return {
    n: 0,
    statN: 0,
    xgN: 0,
    scriptN: 0,
    gf: acc(),
    ga: acc(),
    xgf: acc(),
    xga: acc(),
    shf: acc(),
    sha: acc(),
    sotf: acc(),
    sota: acc(),
    bcf: acc(),
    bcm: acc(),
    cor: acc(),
    cross: acc(),
    pos: acc(),
    led: 0,
    heldLead: 0,
    collapse: 0,
    equalised: 0,
    responded: 0,
    firstGoal: 0,
    lateGoals: 0,
    lateConceded: 0,
    earlyGoals: 0,
    earlyConceded: 0,
    mech: {
      error: 0,
      crossConcede: 0,
      crossScore: 0,
      reboundConcede: 0,
      reboundScore: 0,
      headerConcede: 0,
      keeperPoor: 0,
      benchScore: 0,
      benchConcede: 0,
      lowBlock: 0,
      pinned: 0,
      thinForm: 0,
      gkUnavailable: 0,
      reshaped: 0,
      collapse: 0,
      comeback: 0,
    },
  };
}

// Every rate accumulator ages by one step before the next match is added. Integer
// counters are left alone: they are reliability counts ("has led in 14 matches"),
// and decaying them would quietly change what the reliability threshold means.
const RATE_KEYS = ['gf', 'ga', 'xgf', 'xga', 'shf', 'sha', 'sotf', 'sota', 'bcf', 'bcm', 'cor', 'cross', 'pos'];

function decayProfile(p) {
  for (const key of RATE_KEYS) {
    const a = p[key];
    if (!a) continue;
    a.sum *= DECAY;
    a.w *= DECAY;
  }
}

function statSide(row, side) {
  const home = side === 'home';
  return {
    xg: num(home ? row.h_xg : row.a_xg),
    xga: num(home ? row.h_xga : row.a_xga),
    sh: num(home ? row.h_sh : row.a_sh),
    sot: num(home ? row.h_sot : row.a_sot),
    bc: num(home ? row.h_bc : row.a_bc),
    bcm: num(home ? row.h_bcm : row.a_bcm),
    pos: num(home ? row.h_pos : row.a_pos),
    cor: num(home ? row.h_cor : row.a_cor),
    cross: num(home ? row.h_cross : row.a_cross),
  };
}

// One accumulation path for both the corpus walk and an unplayed fixture's
// history, so a side is read the same way whichever door it came through.
function accumulate(profile, row, side, script, mechs, weight = 1) {
  const p = profile;
  const w = isFin(weight) && weight > 0 ? weight : 1;
  const mine = statSide(row, side);
  const theirs = statSide(row, side === 'home' ? 'away' : 'home');
  const gf = num(side === 'home' ? row.ft_home : row.ft_away);
  const ga = num(side === 'home' ? row.ft_away : row.ft_home);

  decayProfile(p);
  p.n += 1;
  put(p.gf, gf, w);
  put(p.ga, ga, w);

  if (isFin(mine.sh)) {
    p.statN += 1;
    put(p.shf, mine.sh, w);
    put(p.sha, theirs.sh, w);
    put(p.sotf, mine.sot, w);
    put(p.sota, theirs.sot, w);
    put(p.cor, mine.cor, w);
    put(p.cross, mine.cross, w);
    put(p.pos, mine.pos, w);
    if (isFin(mine.bc)) {
      put(p.bcf, mine.bc, w);
      put(p.bcm, mine.bcm, w);
    }
  }
  if (isFin(mine.xg)) {
    p.xgN += 1;
    put(p.xgf, mine.xg, w);
    put(p.xga, theirs.xg, w);
  }

  if (script && script.complete) {
    p.scriptN += 1;
    const led = side === 'home' ? script.homeLed : script.awayLed;
    const won = script.winner === side;
    if (led) {
      p.led += 1;
      if (won) p.heldLead += 1;
      else p.collapse += 1;
    }
    if (side === 'home' ? script.homeEq : script.awayEq) p.equalised += 1;
    if (side === 'home' ? script.homeResp : script.awayResp) p.responded += 1;
    if (script.first === side) p.firstGoal += 1;
    p.lateGoals += side === 'home' ? script.homeLate : script.awayLate;
    p.lateConceded += side === 'home' ? script.awayLate : script.homeLate;
    p.earlyGoals += side === 'home' ? script.homeEarly : script.awayEarly;
    p.earlyConceded += side === 'home' ? script.awayEarly : script.homeEarly;
  }

  for (const m of mechs || []) {
    if (m.team_id !== (side === 'home' ? row.home_id : row.away_id)) continue;
    p.mech[m.bucket] = (p.mech[m.bucket] || 0) + 1;
  }
}

function profileView(p) {
  const n = p.n || 0;
  const scriptN = p.scriptN || 0;
  const goalsFor = rateOf(p.gf);
  const goalsAgainst = rateOf(p.ga);
  const xgFor = rateOf(p.xgf);
  const xgAgainst = rateOf(p.xga);
  const shots = rateOf(p.shf);
  const shotsAgainst = rateOf(p.sha);
  const pos = rateOf(p.pos);

  const hasXg = p.xgN >= DNA_STANDARD.minXgMatches && isFin(xgFor) && xgFor > 0;
  const hasStats = p.statN >= DNA_STANDARD.minStatMatches;

  const conversion = hasXg && isFin(goalsFor) ? goalsFor / xgFor : null;
  const leak = p.xgN >= DNA_STANDARD.minXgMatches && isFin(xgAgainst) && xgAgainst > 0
    ? goalsAgainst / xgAgainst
    : null;
  const chanceQuality = hasStats && isFin(xgFor) && xgFor > 0 && shots > 0 ? xgFor / shots : null;
  const chanceQualityAgainst =
    hasStats && isFin(xgAgainst) && xgAgainst > 0 && shotsAgainst > 0 ? xgAgainst / shotsAgainst : null;
  const finishDelta = hasXg && isFin(goalsFor) ? goalsFor - xgFor : null;
  const concedeDelta = p.xgN >= DNA_STANDARD.minXgMatches && isFin(goalsAgainst) ? goalsAgainst - xgAgainst : null;
  const bc = rateOf(p.bcf);
  const bcm = rateOf(p.bcm);
  const bigChanceUse = hasStats && isFin(bc) && bc >= 0.4 ? 1 - (bcm || 0) / bc : null;
  const bigChanceShare = hasStats && isFin(bc) && isFin(shots) && shots > 0 ? bc / shots : null;
  const shotsPerGoal = isFin(goalsFor) && goalsFor > 0 && isFin(shots) ? shots / goalsFor : null;

  const ready = n >= DNA_STANDARD.minTeamMatches;

  return {
    n,
    statN: p.statN,
    xgN: p.xgN,
    scriptN,
    ready,
    // Layer 1 — history
    goalsFor,
    goalsAgainst,
    xgFor,
    xgAgainst,
    shots,
    shotsAgainst,
    corners: rateOf(p.cor),
    possession: pos,
    // Layer 3 — execution
    conversion,
    finishDelta,
    leak,
    concedeDelta,
    chanceQuality,
    chanceQualityAgainst,
    bigChanceUse,
    bigChanceShare,
    shotsPerGoal,
    // 0..1 orientation of the two headline execution numbers, so a claim can test
    // "wastes its chances" / "keeps them out" without re-deriving the ratio.
    waste: isFin(conversion) ? clamp((1 - conversion) * 3, 0, 1) : null,
    solid: isFin(leak) ? clamp((1 - leak) * 3, 0, 1) : null,
    leadHold: p.led >= 4 ? p.heldLead / p.led : null,
    collapse: p.led >= 4 ? p.collapse / p.led : null,
    equalise: scriptN >= 8 ? p.equalised / scriptN : null,
    respond: scriptN >= 8 ? p.responded / scriptN : null,
    firstGoalRate: scriptN >= 8 ? p.firstGoal / scriptN : null,
    lateScore: scriptN >= 8 ? p.lateGoals / scriptN : null,
    lateConcede: scriptN >= 8 ? p.lateConceded / scriptN : null,
    earlyScore: scriptN >= 8 ? p.earlyGoals / scriptN : null,
    earlyConcede: scriptN >= 8 ? p.earlyConceded / scriptN : null,
    errorRate: n ? p.mech.error / n : null,
    crossConcede: n ? p.mech.crossConcede / n : null,
    crossScore: n ? p.mech.crossScore / n : null,
    reboundConcede: n ? p.mech.reboundConcede / n : null,
    reboundScore: n ? p.mech.reboundScore / n : null,
    headerConcede: n ? p.mech.headerConcede / n : null,
    keeperPoor: n ? p.mech.keeperPoor / n : null,
    benchScore: n ? p.mech.benchScore / n : null,
    benchConcede: n ? p.mech.benchConcede / n : null,
    lowBlock: n ? p.mech.lowBlock / n : null,
    pinned: n ? p.mech.pinned / n : null,
    thinForm: n ? p.mech.thinForm / n : null,
  };
}

// Interaction, not ranking: each side's attacking rate is projected against THIS
// opponent's defending rate, anchored on the league's own home/away scoring.
//
// The rate itself is chance creation (xG) whenever both sides have enough of it,
// because goals scored is part luck and part the scoreline chasing itself. A side
// that creates 1.6 xG and finishes badly is not a weak attack, and a side that
// scored twice from 0.4 xG is not a strong one. Stored results are the fallback
// only where there is no chance data to read, and the basis travels with the
// projection so the slip can say which one it used.
function project(home, away, priors) {
  const lgH = priors.homeGoals;
  const lgA = priors.awayGoals;
  const chances =
    home.xgN >= 8 &&
    away.xgN >= 8 &&
    isFin(home.xgFor) && home.xgFor > 0 &&
    isFin(home.xgAgainst) && home.xgAgainst > 0 &&
    isFin(away.xgFor) && away.xgFor > 0 &&
    isFin(away.xgAgainst) && away.xgAgainst > 0;
  const hFor = chances ? home.xgFor : home.goalsFor;
  const hAg = chances ? home.xgAgainst : home.goalsAgainst;
  const aFor = chances ? away.xgFor : away.goalsFor;
  const aAg = chances ? away.xgAgainst : away.goalsAgainst;
  const hAtt = isFin(hFor) ? hFor / lgH : 1;
  const hDef = isFin(hAg) ? hAg / lgA : 1;
  const aAtt = isFin(aFor) ? aFor / lgA : 1;
  const aDef = isFin(aAg) ? aAg / lgH : 1;
  return {
    lh: clamp(hAtt * aDef * lgH, 0.25, 4.5),
    la: clamp(aAtt * hDef * lgA, 0.25, 4.5),
    basis: chances ? 'chances' : 'results',
  };
}

function buildView(home, away, priors, row) {
  const { lh, la, basis } = project(home, away, priors);
  const mkt = marketProbs(lh, la);
  return {
    key: row.key,
    date: row.date || String(row.key).slice(0, 10),
    home,
    away,
    lh,
    la,
    basis,
    projectedTotal: lh + la,
    mkt,
    ready: home.ready && away.ready,
    possessionEdge:
      isFin(home.possession) && isFin(away.possession) ? home.possession - away.possession : null,
    shotEdge:
      isFin(home.shots) && isFin(away.shots) ? home.shots - away.shots : null,
    xgEdge: isFin(home.xgFor) && isFin(away.xgFor) ? home.xgFor - away.xgFor : null,
    lateShareSum:
      isFin(home.lateScore) || isFin(away.lateScore)
        ? (home.lateScore || 0) + (away.lateScore || 0)
        : null,
    cornersSum: isFin(home.corners) && isFin(away.corners) ? home.corners + away.corners : null,
  };
}

// ------------------------------------------------------- can it be stopped?
//
// A projection says what should happen. It does not say the other side has no
// way out. Measured on 29,800 stored matches (scripts/dna-certainty.mjs), the
// strongest projection cells break at a steady rate, and inside those same cells
// the split that moves the hit rate most is this reading: whether the side facing
// the outcome can (a) keep chances out — a back line and keeper that concede less
// than the chances are worth, plus a low block — or (b) turn one chance into a
// goal against the run of play. When both routes are closed the cell holds
// materially more often (over 2.5: 79.5% vs 62.6%; both-score: 77.2% vs 66.1%).
//
// Both halves are read from the side's own stored matches, before kickoff, so the
// reading can be graded like any other claim. Nothing here reads a price.

const up01 = (v, lo, hi) => (isFin(v) ? clamp((v - lo) / (hi - lo), 0, 1) : null);
const down01 = (v, lo, hi) => (isFin(v) ? 1 - clamp((v - lo) / (hi - lo), 0, 1) : null);
const avgOf = (list) => {
  const vals = list.filter(isFin);
  return vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
};

/** How hard this side is to break down: chances kept out, keeper, low block. */
export function defensiveFloor(p) {
  if (!p || !p.ready) return null;
  return avgOf([
    down01(p.leak, 0.75, 1.4),
    down01(p.keeperPoor, 0, 0.35),
    up01(p.lowBlock, 0, 0.25),
    down01(p.concedeDelta, -0.4, 0.5),
  ]);
}

/** How cheaply this side can score against the run of play. */
export function counterThreat(p) {
  if (!p || !p.ready) return null;
  return avgOf([
    up01(p.conversion, 0.75, 1.45),
    up01(p.finishDelta, -0.4, 0.45),
    up01(p.lateScore, 0, 0.35),
    up01(p.crossScore, 0, 0.3),
  ]);
}

/**
 * What the opposition can still do about this selection, 0 (nothing) to 1 (plenty).
 * A side pick is escaped by that opponent; a goals pick by whichever half of the
 * match the claim needs to fail — the defences for over, the attacks for under.
 */
export function escapeFor(view, market, selection) {
  if (!view) return null;
  const side = selection === '1' || selection === '2' ? (selection === '1' ? view.away : view.home) : null;
  if (market === '1x2' && side) {
    const floor = defensiveFloor(side);
    const counter = counterThreat(side);
    if (!isFin(floor) && !isFin(counter)) return null;
    return Math.max(floor ?? 0, (counter ?? 0) * 0.9);
  }
  const overSide = selection === 'over' || selection === 'yes';
  if (overSide) return avgOf([defensiveFloor(view.home), defensiveFloor(view.away)]);
  return avgOf([counterThreat(view.home), counterThreat(view.away)]);
}

// --------------------------------------------------------------- claim set
//
// Each claim is a statement about one match with one outcome, so it can be right
// or wrong and therefore measured. `layer` says which of the three readings it
// belongs to; `family` groups claims that are really the same idea, so a slip can
// avoid presenting one opinion fifteen times.
//
// Every claim guards its own inputs. A missing statistic must make a claim fall
// silent, never fire on an imputed zero.

function claims() {
  const out = [];
  const add = (id, market, claim, test, rationale, family, layer) =>
    out.push({ id, market, claim, test, rationale, family, layer });

  const has = (...vals) => vals.every(isFin);
  const atk = (v, s) => (s === 'home' ? v.home : v.away);
  const opp = (v, s) => (s === 'home' ? v.away : v.home);

  // ---- Layer 2: tactical expectation. What the two plans should produce.
  for (const t of [2.0, 2.2, 2.4, 2.6, 2.8, 3.0, 3.3, 3.6]) {
    add(`P_over_${t}`, 'ou25', 'over', (v) => v.ready && v.projectedTotal >= t, `projected goals >= ${t}`, 'projection-over', 'expectation');
    add(`P_under_${t}`, 'ou25', 'under', (v) => v.ready && v.projectedTotal <= t, `projected goals <= ${t}`, 'projection-under', 'expectation');
  }
  for (const t of [0.52, 0.56, 0.6, 0.64, 0.68]) {
    add(`B_yes_${t}`, 'btts', 'yes', (v) => v.ready && v.mkt.bttsYes >= t, `projected both-score >= ${t}`, 'projection-btts-yes', 'expectation');
    add(`B_no_${t}`, 'btts', 'no', (v) => v.ready && 1 - v.mkt.bttsYes >= t, `projected both-fail >= ${t}`, 'projection-btts-no', 'expectation');
  }
  for (const t of [0.45, 0.55, 0.65, 0.75]) {
    add(`R_home_${t}`, '1x2', '1', (v) => v.ready && v.mkt.p1 >= t, `projected home win >= ${t}`, 'projection-home', 'expectation');
    add(`R_away_${t}`, '1x2', '2', (v) => v.ready && v.mkt.p2 >= t, `projected away win >= ${t}`, 'projection-away', 'expectation');
    add(`R_draw_${t}`, '1x2', 'X', (v) => v.ready && v.mkt.pX >= t, `projected draw >= ${t}`, 'projection-draw', 'expectation');
  }

  // ---- Layer 2a: goal counts. "Scores" is a yes/no; these say how many, for a
  // side and for the match, so the slip can answer "how many goals should this
  // team get" instead of stopping at "someone scores".
  for (const t of [0.6, 0.68, 0.76]) {
    add(`T15_over_${t}`, 'ou15', 'over', (v) => v.ready && pAtLeast(v.projectedTotal, 2) >= t, `projected 2+ goals >= ${t}`, 'projection-over15', 'expectation');
  }
  for (const t of [0.28, 0.38]) {
    add(`T15_under_${t}`, 'ou15', 'under', (v) => v.ready && pAtLeast(v.projectedTotal, 2) <= t, `projected 2+ goals <= ${t}`, 'projection-under15', 'expectation');
  }
  for (const t of [0.42, 0.52, 0.62]) {
    add(`T35_over_${t}`, 'ou35', 'over', (v) => v.ready && pAtLeast(v.projectedTotal, 4) >= t, `projected 4+ goals >= ${t}`, 'projection-over35', 'expectation');
  }
  add(`T35_under`, 'ou35', 'under', (v) => v.ready && pAtLeast(v.projectedTotal, 4) <= 0.22, 'projected 4+ goals <= 0.22', 'projection-under35', 'expectation');

  for (const s of ['home', 'away']) {
    const lambda = s === 'home' ? 'lh' : 'la';
    const line15 = s === 'home' ? 'home_ou15' : 'away_ou15';
    const line25 = s === 'home' ? 'home_ou25' : 'away_ou25';
    for (const t of [0.58, 0.68, 0.78]) {
      add(`S15_${s}_${t}`, line15, 'over', (v) => v.ready && pAtLeast(v[lambda], 2) >= t, `projected ${s} 2+ goals >= ${t}`, `projection-${s}-over15`, 'expectation');
    }
    for (const t of [0.2, 0.3]) {
      add(`S15u_${s}_${t}`, line15, 'under', (v) => v.ready && pAtLeast(v[lambda], 2) <= t, `projected ${s} 2+ goals <= ${t}`, `projection-${s}-under15`, 'expectation');
    }
    for (const t of [0.3, 0.4, 0.5]) {
      add(`S25_${s}_${t}`, line25, 'over', (v) => v.ready && pAtLeast(v[lambda], 3) >= t, `projected ${s} 3+ goals >= ${t}`, `projection-${s}-over25`, 'expectation');
    }
    add(`S25u_${s}`, line25, 'under', (v) => v.ready && pAtLeast(v[lambda], 3) <= 0.18, `projected ${s} 3+ goals <= 0.18`, `projection-${s}-under25`, 'expectation');
  }

  // ---- Layer 2c: the same projections, but only where the other side has no
  // escape route. A projection that should happen against an opponent that can
  // still defend its box or score from nothing is the exact pick this engine kept
  // getting wrong, so the closed route is stated as part of the claim and graded
  // on the same forward record as everything else. Family names are unchanged:
  // these are stricter versions of the same opinion, not a new opinion.
  const noWayOut = (v, market, selection, t) => v.ready && escapeFor(v, market, selection) <= t;
  for (const t of [0.55, 0.65, 0.72, 0.78]) {
    add(`N_home_${t}`, '1x2', '1', (v) => v.ready && v.mkt.p1 >= t && noWayOut(v, '1x2', '1', 0.45), `projected home win >= ${t} with the away side unable to sit deep or counter`, 'projection-home', 'expectation');
    add(`N_away_${t}`, '1x2', '2', (v) => v.ready && v.mkt.p2 >= t && noWayOut(v, '1x2', '2', 0.45), `projected away win >= ${t} with the home side unable to sit deep or counter`, 'projection-away', 'expectation');
  }
  for (const t of [0.68, 0.78, 0.85]) {
    add(`N_over_${t}`, 'ou25', 'over', (v) => v.ready && v.mkt.over25 >= t && noWayOut(v, 'ou25', 'over', 0.45), `projected over 2.5 >= ${t} against two defences that cannot keep chances out`, 'projection-over', 'expectation');
  }
  for (const t of [0.78, 0.86, 0.9]) {
    add(`N_under_${t}`, 'ou25', 'under', (v) => v.ready && 1 - v.mkt.over25 >= t && noWayOut(v, 'ou25', 'under', 0.45), `projected under 2.5 >= ${t} with neither attack able to turn a half-chance into a goal`, 'projection-under', 'expectation');
  }
  for (const t of [0.85, 0.9]) {
    add(`N_over15_${t}`, 'ou15', 'over', (v) => v.ready && v.mkt.over15 >= t && noWayOut(v, 'ou15', 'over', 0.45), `projected over 1.5 >= ${t} against defences that cannot keep chances out`, 'projection-over15', 'expectation');
    add(`N_under35_${t}`, 'ou35', 'under', (v) => v.ready && 1 - v.mkt.over35 >= t && noWayOut(v, 'ou35', 'under', 0.45), `projected under 3.5 >= ${t} with neither attack able to turn a half-chance into a goal`, 'projection-under35', 'expectation');
  }
  for (const t of [0.72, 0.8]) {
    add(`N_btts_${t}`, 'btts', 'yes', (v) => v.ready && v.mkt.bttsYes >= t && noWayOut(v, 'btts', 'yes', 0.45), `projected both-score >= ${t} against defences that cannot keep chances out`, 'projection-btts-yes', 'expectation');
  }
  for (const s of ['home', 'away']) {
    const lambda = s === 'home' ? 'lh' : 'la';
    const market = s === 'home' ? 'home_ou15' : 'away_ou15';
    const family = `projection-${s}-over15`;
    for (const t of [0.7, 0.8]) {
      add(`N_s15_${s}_${t}`, market, 'over', (v) => v.ready && pAtLeast(v[lambda], 2) >= t && noWayOut(v, market, 'over', 0.45), `projected ${s} 2+ goals >= ${t} against a defence that cannot keep chances out`, family, 'expectation');
    }
  }

  // ---- Layer 2b: the shape of the plan. Volume and territorial control only
  // fire when both sides actually have the numbers.
  for (const t of [3, 5, 7]) {
    add(`S_home_${t}`, '1x2', '1', (v) => v.ready && has(v.shotEdge) && v.shotEdge >= t, `shot dominance >= ${t} per game`, 'dominance', 'tactical');
    add(`S_away_${t}`, '1x2', '2', (v) => v.ready && has(v.shotEdge) && v.shotEdge <= -t, `shot deficit >= ${t} per game`, 'dominance', 'tactical');
  }
  for (const t of [6, 10, 14]) {
    add(`POSS_home_${t}`, '1x2', '1', (v) => v.ready && has(v.possessionEdge) && v.possessionEdge >= t, `possession gap >= ${t} points`, 'territory', 'tactical');
    add(`POSS_away_${t}`, '1x2', '2', (v) => v.ready && has(v.possessionEdge) && v.possessionEdge <= -t, `possession deficit >= ${t} points`, 'territory', 'tactical');
  }
  for (const t of [9, 10.5, 12]) {
    add(`K_over_${t}`, 'ou25', 'over', (v) => v.ready && has(v.cornersSum) && v.cornersSum >= t, `combined corners >= ${t}`, 'setpiece', 'tactical');
    add(`K_btts_${t}`, 'btts', 'yes', (v) => v.ready && has(v.cornersSum) && v.cornersSum >= t, `combined corners >= ${t}`, 'setpiece', 'tactical');
  }
  for (const t of [0.15, 0.3, 0.45]) {
    add(`XG_home_${t}`, '1x2', '1', (v) => v.ready && has(v.xgEdge) && v.xgEdge >= t, `created xG edge >= ${t}`, 'chance-volume', 'tactical');
    add(`XG_away_${t}`, '1x2', '2', (v) => v.ready && has(v.xgEdge) && v.xgEdge <= -t, `created xG deficit >= ${t}`, 'chance-volume', 'tactical');
  }

  // ---- Layer 3: execution. Can the projected chances actually be taken, and
  // does the opponent's own execution leak in the direction of this outcome?
  for (const s of ['home', 'away']) {
    const mark = s === 'home' ? '1' : '2';
    add(
      `EX_conv_${s}`,
      '1x2',
      mark,
      (v) => v.ready && has(atk(v, s).conversion, opp(v, s).leak) && atk(v, s).conversion >= 1.12 && opp(v, s).leak >= 1.1,
      `${s} converts above its chances against a defence that leaks`,
      'execution-conversion',
      'execution'
    );
    add(
      `EX_quality_${s}`,
      '1x2',
      mark,
      (v) => v.ready && has(atk(v, s).chanceQuality, opp(v, s).chanceQualityAgainst) && atk(v, s).chanceQuality >= 0.12 && opp(v, s).chanceQualityAgainst >= 0.12,
      `${s} creates high-value chances against a defence that concedes them`,
      'execution-quality',
      'execution'
    );
    add(
      `EX_lead_${s}`,
      '1x2',
      mark,
      (v) => v.ready && has(atk(v, s).leadHold, opp(v, s).collapse) && atk(v, s).leadHold >= 0.65 && opp(v, s).collapse >= 0.3,
      `${s} holds leads, opponent loses them`,
      'execution-lead',
      'execution'
    );
    add(
      `EX_late_${s}`,
      'late_goal',
      'yes',
      (v) => v.ready && has(atk(v, s).lateScore) && atk(v, s).lateScore >= 0.35,
      `${s} scores after 75' in a third of its matches`,
      'execution-late',
      'execution'
    );
    add(
      `EX_cross_${s}`,
      'ou25',
      'over',
      (v) => v.ready && has(opp(v, s).crossConcede, atk(v, s).crossScore) && opp(v, s).crossConcede >= 0.2 && atk(v, s).crossScore >= 0.12,
      `${s} scores from crosses into a side that concedes them`,
      'execution-cross',
      'execution'
    );
    add(
      `EX_keeper_${s}`,
      'ou25',
      'over',
      (v) => v.ready && has(opp(v, s).keeperPoor) && opp(v, s).keeperPoor >= 0.2,
      `opponent keeper is beaten beyond the chances faced`,
      'execution-keeper',
      'execution'
    );
    add(
      `EX_waste_${s}`,
      '1x2',
      s === 'home' ? '2' : '1',
      (v) => v.ready && has(atk(v, s).conversion, opp(v, s).conversion) && atk(v, s).conversion <= 0.88 && opp(v, s).conversion >= 1.05,
      `${s} wastes its chances while the opponent converts`, 
      'execution-waste-side',
      'execution'
    );
  }
  add(
    'EX_draw_both',
    '1x2',
    'X',
    (v) =>
      v.ready &&
      has(v.home.waste, v.away.waste, v.home.equalise, v.away.equalise) &&
      v.home.waste >= 0.6 &&
      v.away.waste >= 0.6 &&
      v.home.equalise >= 0.3 &&
      v.away.equalise >= 0.3,
    'both sides waste chances and both level after conceding',
    'execution-draw',
    'execution'
  );

  // Broader execution statements, so the layer itself can be graded rather than
  // only used as a filter on expectation claims.
  add('EXC_convert_home', 'home_ou15', 'over', (v) => v.ready && has(v.home.conversion) && v.home.conversion >= 1.1, 'home converts above what its chances are worth, so it should clear 1.5 goals', 'execution-convert', 'execution');
  add('EXC_convert_away', 'away_ou15', 'over', (v) => v.ready && has(v.away.conversion) && v.away.conversion >= 1.1, 'away converts above what its chances are worth, so it should clear 1.5 goals', 'execution-convert', 'execution');
  add('EXC_leak_home', 'ou25', 'over', (v) => v.ready && has(v.home.leak) && v.home.leak >= 1.1, 'home concedes more than the chances against it', 'execution-leak', 'execution');
  add('EXC_leak_away', 'ou25', 'over', (v) => v.ready && has(v.away.leak) && v.away.leak >= 1.1, 'away concedes more than the chances against it', 'execution-leak', 'execution');
  add('EXC_lead_home', '1x2', '1', (v) => v.ready && has(v.home.leadHold) && v.home.leadHold >= 0.65, 'home holds the leads it takes', 'execution-lead', 'execution');
  add('EXC_lead_away', '1x2', '2', (v) => v.ready && has(v.away.leadHold) && v.away.leadHold >= 0.65, 'away holds the leads it takes', 'execution-lead', 'execution');
  add('EXC_collapse_away', '1x2', '1', (v) => v.ready && has(v.away.collapse) && v.away.collapse >= 0.3, 'away loses leads', 'execution-collapse', 'execution');
  add('EXC_collapse_home', '1x2', '2', (v) => v.ready && has(v.home.collapse) && v.home.collapse >= 0.3, 'home loses leads', 'execution-collapse', 'execution');
  add('EXC_waste_home', 'ou25', 'under', (v) => v.ready && has(v.home.conversion) && v.home.conversion <= 0.9, 'home wastes the chances it creates', 'execution-waste', 'execution');
  add('EXC_waste_away', 'ou25', 'under', (v) => v.ready && has(v.away.conversion) && v.away.conversion <= 0.9, 'away wastes the chances it creates', 'execution-waste', 'execution');
  add('EXC_late_both', 'late_goal', 'yes', (v) => v.ready && has(v.home.lateScore, v.away.lateScore) && v.home.lateScore + v.away.lateScore >= 0.6, 'both sides score after 75\' regularly', 'execution-late', 'execution');
  add('EXC_error_away', 'ou25', 'over', (v) => v.ready && has(v.away.errorRate) && v.away.errorRate >= 0.25, 'away errors lead to goals', 'execution-error', 'execution');
  add('EXC_error_home', 'ou25', 'over', (v) => v.ready && has(v.home.errorRate) && v.home.errorRate >= 0.25, 'home errors lead to goals', 'execution-error', 'execution');
  add('EXC_keeper_away', 'ou25', 'over', (v) => v.ready && has(v.away.keeperPoor) && v.away.keeperPoor >= 0.2, 'away keeper is beaten beyond the chances faced', 'execution-keeper', 'execution');
  add('EXC_equalise_both', 'btts', 'yes', (v) => v.ready && has(v.home.equalise, v.away.equalise) && v.home.equalise + v.away.equalise >= 0.6, 'both sides level after conceding', 'execution-response', 'execution');

  add(
    'EX_leak_both',
    'ou25',
    'over',
    (v) => v.ready && has(v.home.leak, v.away.leak) && v.home.leak >= 1.1 && v.away.leak >= 1.1,
    'both defences concede more than the chances against them',
    'execution-leak',
    'execution'
  );
  add(
    'EX_waste_both',
    'ou25',
    'under',
    (v) =>
      v.ready &&
      has(v.home.conversion, v.away.conversion) &&
      v.home.conversion <= 0.9 &&
      v.away.conversion <= 0.9,
    'both sides waste the chances they create',
    'execution-waste',
    'execution'
  );
  add(
    'EX_equalise_both',
    'btts',
    'yes',
    (v) => v.ready && has(v.home.equalise, v.away.equalise) && v.home.equalise >= 0.3 && v.away.equalise >= 0.3,
    'both sides habitually level after conceding',
    'execution-response',
    'execution'
  );
  add(
    'EX_respond_both',
    'ou25',
    'over',
    (v) => v.ready && has(v.home.respond, v.away.respond) && v.home.respond >= 0.4 && v.away.respond >= 0.4,
    'both sides answer within fifteen minutes',
    'execution-response',
    'execution'
  );
  add(
    'EX_bench_both',
    'late_goal',
    'yes',
    (v) =>
      v.ready &&
      has(v.home.benchScore, v.away.benchScore) &&
      v.home.benchScore + v.away.benchScore >= 0.4,
    'both benches decide matches late',
    'execution-bench',
    'execution'
  );
  add(
    'EX_lowblock',
    'ou25',
    'under',
    (v) =>
      v.ready &&
      has(v.home.pinned, v.away.lowBlock) &&
      v.home.pinned >= 0.25 &&
      v.away.lowBlock >= 0.3,
    'a side that pins meets a side that sits deep',
    'execution-block',
    'execution'
  );
  add(
    'EX_rebound',
    'btts',
    'yes',
    (v) =>
      v.ready &&
      has(v.home.reboundScore, v.away.reboundConcede) &&
      v.home.reboundScore >= 0.12 &&
      v.away.reboundConcede >= 0.12,
    'second-ball chances against a defence that concedes them',
    'execution-rebound',
    'execution'
  );
  add(
    'EX_thin_form',
    'ou25',
    'over',
    (v) => v.ready && isFin(v.home.thinForm) && isFin(v.away.thinForm) && v.home.thinForm + v.away.thinForm >= 0.5,
    'both sides carry thin form evidence into the match',
    'execution-form',
    'execution'
  );

  return out;
}

// ----------------------------------------------------------- settlement truth

function truthOf(row, lastGoalMinute) {
  const h = num(row.ft_home);
  const a = num(row.ft_away);
  if (!isFin(h) || !isFin(a)) return null;
  const total = h + a;
  const outcome = h > a ? '1' : h < a ? '2' : 'X';
  // A goalless match genuinely has no late goal. A match with goals but no stored
  // minute is unknown, and is excluded rather than counted as "no".
  const late = total === 0 ? 'no' : isFin(lastGoalMinute) ? 'yes' : 'unknown';
  return {
    '1x2': outcome,
    total,
    btts: h > 0 && a > 0 ? 'yes' : 'no',
    ou25: total > 2.5 ? 'over' : 'under',
    ou15: total > 1.5 ? 'over' : 'under',
    ou35: total > 3.5 ? 'over' : 'under',
    home_scores: h > 0 ? 'yes' : 'no',
    away_scores: a > 0 ? 'yes' : 'no',
    home_ou15: h > 1.5 ? 'over' : 'under',
    home_ou25: h > 2.5 ? 'over' : 'under',
    away_ou15: a > 1.5 ? 'over' : 'under',
    away_ou25: a > 2.5 ? 'over' : 'under',
    late_goal: late,
  };
}

/**
 * The same settlement read, from a bare score. Used when a pick is graded from
 * the finished score the board reports for a stored fixture, which has no goal
 * minutes — a late-goal claim then stays unknown instead of being called.
 */
export function settlementFor(homeGoals, awayGoals) {
  return truthOf({ ft_home: homeGoals, ft_away: awayGoals }, null);
}

// ------------------------------------------------------------- engine build

export function buildDnaEngine() {
  const db = open();
  try {
    const rows = loadMatches(db);
    const goals = loadGoals(db);
    const mechanisms = loadMechanisms(db);
    const teamNames = new Map(
      db.prepare('select team_id, canonical_name from teams').all().map((t) => [t.team_id, t.canonical_name])
    );

    // League scoring rates from the opening fifth, so early reads are not shaped
    // by matches that had not been played yet.
    const priorEnd = Math.max(500, Math.floor(rows.length * 0.2));
    let hg = 0;
    let ag = 0;
    let pn = 0;
    for (let i = 0; i < priorEnd; i += 1) {
      const h = num(rows[i].ft_home);
      const a = num(rows[i].ft_away);
      if (!isFin(h) || !isFin(a)) continue;
      hg += h;
      ag += a;
      pn += 1;
    }
    const priors = { homeGoals: pn ? hg / pn : 1.45, awayGoals: pn ? ag / pn : 1.15 };

    const scripts = new Array(rows.length);
    const matchMechs = new Array(rows.length);
    const lastGoal = new Array(rows.length);
    const teamIndex = new Map();

    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      const list = goals.get(row.key) || [];
      scripts[i] = matchScript(list, num(row.ft_home), num(row.ft_away));
      matchMechs[i] = mechanisms.get(row.key) || [];
      lastGoal[i] = list.length ? list[list.length - 1].m : null;
      if (row.home_id) {
        if (!teamIndex.has(row.home_id)) teamIndex.set(row.home_id, []);
        teamIndex.get(row.home_id).push(i);
      }
      if (row.away_id) {
        if (!teamIndex.has(row.away_id)) teamIndex.set(row.away_id, []);
        teamIndex.get(row.away_id).push(i);
      }
    }

    const profiles = new Map();
    const views = [];
    const truths = [];
    // Points-per-game carried forward. A side is faced at the strength it had
    // BEFORE the match, never after it, so the opposition weight cannot leak.
    const ppg = new Map();
    const ppgOf = (id) => ppg.get(id) || { sum: 0, n: 0 };
    const logResult = (id, points) => {
      if (!id) return;
      const s = ppg.get(id) || { sum: 0, n: 0 };
      s.sum += points;
      s.n += 1;
      ppg.set(id, s);
    };

    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      const homeBefore = ppgOf(row.home_id);
      const awayBefore = ppgOf(row.away_id);
      const comp = competitionLevel(row.league);
      const hp = profiles.get(row.home_id) || emptyProfile();
      const ap = profiles.get(row.away_id) || emptyProfile();
      const view = buildView(profileView(hp), profileView(ap), priors, row);
      views.push(view);
      truths.push(truthOf(row, lastGoal[i]));

      // Profiles are updated only AFTER the view is built, so this match's own
      // statistics can never enter its own read. The weight it is filed under is
      // recency (inside accumulate) x opposition record x competition level.
      accumulate(hp, row, 'home', scripts[i], matchMechs[i], comp.weight * opponentStrength(awayBefore).weight);
      accumulate(ap, row, 'away', scripts[i], matchMechs[i], comp.weight * opponentStrength(homeBefore).weight);
      profiles.set(row.home_id, hp);
      profiles.set(row.away_id, ap);

      const h = num(row.ft_home);
      const a = num(row.ft_away);
      if (isFin(h) && isFin(a)) {
        logResult(row.home_id, h > a ? 3 : h === a ? 1 : 0);
        logResult(row.away_id, a > h ? 3 : h === a ? 1 : 0);
      }
    }

    // Execution readings are normalised against the training fifth, so "strong"
    // means the same thing for every side and both directions of a market.
    const execScale = metricScale(views.slice(0, priorEnd));

    const rules = claims();
    const N = views.length;
    const codes = new Uint8Array(rules.length * N);
    for (let r = 0; r < rules.length; r += 1) {
      const offset = r * N;
      for (let i = 0; i < N; i += 1) {
        const v = views[i];
        let fires = false;
        try {
          fires = rules[r].test(v);
        } catch {
          fires = false;
        }
        if (!fires) continue;
        const truth = truths[i];
        const actual = truth ? truth[rules[r].market] : null;
        if (actual === null || actual === undefined || actual === 'unknown') continue;
        codes[offset + i] = rules[r].claim === actual ? 1 : 2;
      }
    }

    // Prefix sums per rule and per market outcome. These make every historical
    // claim O(1) to grade, which is what allows replaying a whole date and
    // calibrating a threshold without walking the corpus for each match.
    const firedPrefix = new Array(rules.length);
    const hitPrefix = new Array(rules.length);
    for (let r = 0; r < rules.length; r += 1) {
      const offset = r * N;
      const fp = new Int32Array(N + 1);
      const hp = new Int32Array(N + 1);
      let f = 0;
      let h = 0;
      for (let i = 0; i < N; i += 1) {
        const c = codes[offset + i];
        if (c) {
          f += 1;
          if (c === 1) h += 1;
        }
        fp[i + 1] = f;
        hp[i + 1] = h;
      }
      firedPrefix[r] = fp;
      hitPrefix[r] = hp;
    }

    const basePrefix = {};
    for (const market of MARKETS) {
      basePrefix[market] = {};
      for (const value of BASE_VALUES[market]) basePrefix[market][value] = new Int32Array(N + 1);
      for (let i = 0; i < N; i += 1) {
        const truth = truths[i];
        for (const value of BASE_VALUES[market]) {
          const prior = basePrefix[market][value][i];
          basePrefix[market][value][i + 1] = prior + (truth && truth[market] === value ? 1 : 0);
        }
      }
    }

    return {
      rows,
      goals,
      scripts,
      matchMechs,
      lastGoal,
      teamIndex,
      priors,
      ppgFinal: ppg,
      execScale,
      views,
      truths,
      rules,
      codes,
      N,
      firedPrefix,
      hitPrefix,
      basePrefix,
      teamNames,
      index: new Map(views.map((v, i) => [v.key, i])),
    };
  } finally {
    db.close();
  }
}

// A cheap stamp the server can compare to notice that the stored record moved.
export function dnaStamp() {
  const db = open();
  try {
    const a = db.prepare('select count(*) n, max(match_key) k from match_facts').get();
    const b = db.prepare('select count(*) n from team_match_stats').get();
    return `${a.n}:${a.k}:${b.n}`;
  } finally {
    db.close();
  }
}

// ------------------------------------------------------------- evidence maths

function tallyRange(e, r, from, to) {
  return {
    fired: e.firedPrefix[r][to] - e.firedPrefix[r][from],
    hits: e.hitPrefix[r][to] - e.hitPrefix[r][from],
  };
}

function baselineAt(e, market, from, to) {
  let pick = null;
  let best = -1;
  let total = 0;
  for (const value of BASE_VALUES[market]) {
    const count = e.basePrefix[market][value][to] - e.basePrefix[market][value][from];
    total += count;
    if (count > best) {
      best = count;
      pick = value;
    }
  }
  return { pick, rate: total ? best / total : null, n: total };
}

function statWindow(e, r, from, to) {
  const t = tallyRange(e, r, from, to);
  const b = baselineAt(e, e.rules[r].market, from, to);
  return {
    n: t.fired,
    hits: t.hits,
    rate: t.fired ? t.hits / t.fired : null,
    lower: t.fired ? wilsonLower(t.hits, t.fired) : 0,
    baseline: b.rate,
    baselinePick: b.pick,
    baselineN: b.n,
  };
}

/**
 * Turn a claim's forward record into a grade, or null when it has not earned one.
 * `holdout` is optional and is only ever supplied for an unplayed fixture, where
 * the held-out fifth is also in the past and therefore legal to consult.
 */
function gradeClaim(stat, holdout = null) {
  if (!stat || stat.rate === null || stat.baseline === null || stat.n === 0) return null;
  if (stat.n < DNA_STANDARD.minSupport) return null;
  const edge = stat.rate - stat.baseline;
  const headroom = 1 - stat.baseline;
  const lift = headroom > 0.05 ? edge / headroom : 0;
  if (edge < DNA_STANDARD.minEdge || lift < DNA_STANDARD.minLift) return null;
  // The claim's weakest plausible hit rate must still clear guessing.
  if (stat.lower < stat.baseline) return null;

  let holdEdge = null;
  let holdLift = null;
  let holdoutN = 0;
  let holdoutRate = null;
  if (holdout) {
    holdoutN = holdout.n;
    holdoutRate = holdout.rate;
    if (holdout.n >= DNA_STANDARD.holdoutSupport && holdout.rate !== null) {
      holdEdge = holdout.rate - stat.baseline;
      holdLift = headroom > 0.05 ? holdEdge / headroom : 0;
    }
  }
  return { ...stat, edge, lift, holdEdge, holdLift, holdoutN, holdoutRate };
}

// --------------------------------------------------------- execution layer
//
// The execution reading is what turns "this should happen" into "this side can
// make it happen". It is built only from measured behaviour, and every component
// carries the sentence it would say out loud.

function weighted(parts) {
  let sum = 0;
  let weight = 0;
  const used = [];
  for (const part of parts) {
    if (!isFin(part.v)) continue;
    const s = clamp(part.v, 0, 1);
    sum += s * part.w;
    weight += part.w;
    used.push({ ...part, s });
  }
  return weight ? { score: sum / weight, weight, used } : { score: null, weight: 0, used: [] };
}

// Percentile bands are measured on the training fifth only, so reading a side
// against its peers never borrows from matches that had not happened yet.
function percentile(sorted, p) {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor(p * (sorted.length - 1))));
  return sorted[idx];
}

const SCALE_KEYS = [
  'conversion',
  'finishDelta',
  'chanceQuality',
  'bigChanceUse',
  'leadHold',
  'equalise',
  'lateScore',
  'leak',
  'concedeDelta',
  'errorRate',
  'crossConcede',
  'reboundConcede',
  'keeperPoor',
  'collapse',
  'lateConcede',
  'benchScore',
  'benchConcede',
];

function metricScale(views) {
  const buckets = Object.fromEntries(SCALE_KEYS.map((k) => [k, []]));
  for (const v of views) {
    for (const side of [v.home, v.away]) {
      for (const k of SCALE_KEYS) if (isFin(side[k])) buckets[k].push(side[k]);
    }
  }
  const out = {};
  for (const k of SCALE_KEYS) {
    const vals = buckets[k].sort((a, b) => a - b);
    out[k] = vals.length >= 50
      ? { p10: percentile(vals, 0.1), p50: percentile(vals, 0.5), p90: percentile(vals, 0.9), n: vals.length }
      : null;
  }
  return out;
}

// xG arrived in the stored record long after the training fifth begins, so those
// metrics cannot have a percentile band without borrowing from the future. They
// use a symmetric structural band instead: "par" sits at 0.5, not at star level.
const EXEC_BAND = {
  conversion: { lo: 0.8, hi: 1.2 },
  leak: { lo: 0.8, hi: 1.2 },
  finishDelta: { lo: -0.15, hi: 0.15 },
  concedeDelta: { lo: -0.15, hi: 0.15 },
  chanceQuality: { lo: 0.08, hi: 0.14 },
  bigChanceUse: { lo: 0.45, hi: 0.75 },
};

// The median sits at 0.5, the top decile at 1 and the bottom decile at 0. That
// matters: a score built from "1 - attack" has to mean the same thing as one
// built from "weakness", or the gate quietly bans one half of the market.
function norm(v, key, scale) {
  if (!isFin(v)) return null;
  const band = scale?.[key] || EXEC_BAND[key];
  if (!band) return null;
  const mid = isFin(band.p50) ? band.p50 : (band.lo + band.hi) / 2;
  const top = isFin(band.p90) ? band.p90 : band.hi;
  const bottom = isFin(band.p10) ? band.p10 : band.lo;
  if (v >= mid) return clamp(0.5 + (v - mid) / (2 * Math.max(top - mid, 1e-9)), 0, 1);
  return clamp(0.5 - (mid - v) / (2 * Math.max(mid - bottom, 1e-9)), 0, 1);
}

function sideExecution(side, own, scale) {
  const tag = side === 'home' ? 'Home' : 'Away';
  const attack = weighted([
    { v: norm(own.conversion, 'conversion', scale), w: 3, label: `converts ${numS(own.conversion)} goals per xG`, side },
    { v: norm(own.finishDelta, 'finishDelta', scale), w: 2, label: `scores ${numS(own.finishDelta)} more than its chances are worth`, side },
    { v: norm(own.chanceQuality, 'chanceQuality', scale), w: 2, label: `creates ${numS(own.chanceQuality)} xG per shot`, side },
    { v: norm(own.bigChanceUse, 'bigChanceUse', scale), w: 1, label: `takes ${pctS(own.bigChanceUse)} of its big chances`, side },
    { v: norm(own.leadHold, 'leadHold', scale), w: 2, label: `holds the lead ${pctS(own.leadHold)} of the time`, side },
    { v: norm(own.equalise, 'equalise', scale), w: 1, label: `levels after conceding in ${pctS(own.equalise)} of matches`, side },
    { v: norm(own.lateScore, 'lateScore', scale), w: 1, label: `scores after 75' in ${pctS(own.lateScore)} of matches`, side },
  ]);

  const weakness = weighted([
    { v: norm(own.leak, 'leak', scale), w: 3, label: `concedes ${numS(own.leak)} goals per xG faced`, side },
    { v: norm(own.concedeDelta, 'concedeDelta', scale), w: 2, label: `concedes ${numS(own.concedeDelta)} more than the chances against`, side },
    { v: norm(own.errorRate, 'errorRate', scale), w: 2, label: `errors lead to goals in ${pctS(own.errorRate)} of matches`, side },
    { v: norm(own.crossConcede, 'crossConcede', scale), w: 2, label: `concedes from crosses in ${pctS(own.crossConcede)} of matches`, side },
    { v: norm(own.reboundConcede, 'reboundConcede', scale), w: 1, label: `concedes from rebounds in ${pctS(own.reboundConcede)} of matches`, side },
    { v: norm(own.keeperPoor, 'keeperPoor', scale), w: 2, label: `keeper beaten beyond the chances faced in ${pctS(own.keeperPoor)}`, side },
    { v: norm(own.collapse, 'collapse', scale), w: 2, label: `loses leads in ${pctS(own.collapse)} of the matches it leads`, side },
    { v: norm(own.lateConcede, 'lateConcede', scale), w: 1, label: `concedes after 75' in ${pctS(own.lateConcede)} of matches`, side },
  ]);

  const late = weighted([
    { v: norm(own.lateScore, 'lateScore', scale), w: 2, label: `scores after 75' in ${pctS(own.lateScore)} of matches`, side },
    { v: norm(own.benchScore, 'benchScore', scale), w: 2, label: `bench changes matches late in ${pctS(own.benchScore)}`, side },
  ]);
  const lateLeak = weighted([
    { v: norm(own.lateConcede, 'lateConcede', scale), w: 2, label: `concedes after 75' in ${pctS(own.lateConcede)} of matches`, side },
    { v: norm(own.benchConcede, 'benchConcede', scale), w: 2, label: `concedes to bench changes in ${pctS(own.benchConcede)}`, side },
  ]);

  // A reading only becomes a reason when it actually points the way the pick
  // needs; otherwise the card would be quoting its own counter-evidence.
  const signs = (parts, min = 0.55) =>
    parts.filter((p) => p.s >= min).map((p) => `${tag}: ${p.label}`);

  const wasteLabels = [];
  if (isFin(own.conversion) && own.conversion < 1) wasteLabels.push(`converts only ${numS(own.conversion)} goals per xG`);
  if (isFin(own.finishDelta) && own.finishDelta < 0) wasteLabels.push(`scores ${numS(own.finishDelta)} against its chances`);
  if (isFin(own.leadHold) && own.leadHold < 0.5) wasteLabels.push(`holds a lead only ${pctS(own.leadHold)} of the time`);
  if (isFin(own.lateScore) && own.lateScore < 0.15) wasteLabels.push(`scores after 75' in only ${pctS(own.lateScore)} of matches`);
  if (isFin(own.equalise) && own.equalise < 0.2) wasteLabels.push(`levels after conceding in only ${pctS(own.equalise)} of matches`);
  const solidLabels = [];
  if (isFin(own.leak) && own.leak < 1) solidLabels.push(`concedes only ${numS(own.leak)} goals per xG faced`);
  if (isFin(own.concedeDelta) && own.concedeDelta < 0) solidLabels.push(`concedes ${numS(own.concedeDelta)} less than its chances against`);
  if (isFin(own.collapse) && own.collapse < 0.3) solidLabels.push(`loses a lead in only ${pctS(own.collapse)} of the matches it leads`);
  if (isFin(own.lateConcede) && own.lateConcede < 0.2) solidLabels.push(`concedes after 75' in only ${pctS(own.lateConcede)} of matches`);
  if (isFin(own.errorRate) && own.errorRate < 0.1) solidLabels.push(`errors lead to goals in only ${pctS(own.errorRate)} of matches`);
  const levelLabels = [];
  if (isFin(own.equalise) && own.equalise >= 0.3) levelLabels.push(`levels after conceding in ${pctS(own.equalise)} of matches`);

  return {
    attack: attack.score,
    weakness: weakness.score,
    late: late.score,
    lateLeak: lateLeak.score,
    waste: isFin(attack.score) ? 1 - attack.score : null,
    solid: isFin(weakness.score) ? 1 - weakness.score : null,
    raw: {
      conversion: own.conversion,
      finishDelta: own.finishDelta,
      leak: own.leak,
      equalise: own.equalise,
    },
    attackLabels: signs(attack.used.filter((p) => p.w >= 2)),
    weaknessLabels: signs(weakness.used.filter((p) => p.w >= 2)),
    lateLabels: signs(late.used),
    lateLeakLabels: signs(lateLeak.used),
    wasteLabels: wasteLabels.map((l) => `${tag}: ${l}`),
    solidLabels: solidLabels.map((l) => `${tag}: ${l}`),
    levelLabels: levelLabels.map((l) => `${tag}: ${l}`),
  };
}

function execSides(view, scale) {
  return {
    home: sideExecution('home', view.home, scale),
    away: sideExecution('away', view.away, scale),
  };
}

function blend(parts) {
  let sum = 0;
  let n = 0;
  for (const p of parts) {
    if (!isFin(p.v)) continue;
    sum += p.v * (p.w || 1);
    n += p.w || 1;
  }
  return n ? { score: sum / n, n } : { score: null, n: 0 };
}

/**
 * Does the execution layer support this exact selection? Returns the score, the
 * sentences it is built from, and the components it is missing. `ok` is the gate
 * a pick has to clear on top of its statistical grade.
 */
export function executionFor(view, market, selection, scale = null) {
  const x = execSides(view, scale);
  const h = x.home;
  const a = x.away;
  const reasons = [];
  const missing = [];

  let read;
  if (market === '1x2' && selection === '1') {
    read = blend([
      { v: h.attack, w: 3 },
      { v: a.weakness, w: 2 },
      { v: h.late, w: 1 },
    ]);
    reasons.push(...h.attackLabels, ...a.weaknessLabels, ...h.lateLabels);
  } else if (market === '1x2' && selection === '2') {
    read = blend([
      { v: a.attack, w: 3 },
      { v: h.weakness, w: 2 },
      { v: a.late, w: 1 },
    ]);
    reasons.push(...a.attackLabels, ...h.weaknessLabels, ...a.lateLabels);
  } else if (market === '1x2' && selection === 'X') {
    read = blend([
      { v: h.waste, w: 2 },
      { v: a.waste, w: 2 },
      { v: h.equalise, w: 1 },
      { v: a.equalise, w: 1 },
    ]);
    reasons.push(...h.wasteLabels, ...a.wasteLabels, ...h.levelLabels, ...a.levelLabels);
  } else if (market === 'ou25' && selection === 'over') {
    read = blend([
      { v: h.attack, w: 1 },
      { v: a.attack, w: 1 },
      { v: h.weakness, w: 1.5 },
      { v: a.weakness, w: 1.5 },
    ]);
    reasons.push(...h.attackLabels, ...a.attackLabels, ...h.weaknessLabels, ...a.weaknessLabels);
  } else if (market === 'ou25' && selection === 'under') {
    read = blend([
      { v: h.waste, w: 2 },
      { v: a.waste, w: 2 },
      { v: h.solid, w: 1.5 },
      { v: a.solid, w: 1.5 },
    ]);
    reasons.push(...h.wasteLabels, ...a.wasteLabels, ...h.solidLabels, ...a.solidLabels);
  } else if (market === 'btts' && selection === 'yes') {
    read = blend([
      { v: h.attack, w: 1 },
      { v: a.attack, w: 1 },
      { v: h.weakness, w: 1 },
      { v: a.weakness, w: 1 },
    ]);
    reasons.push(...h.attackLabels, ...a.attackLabels, ...h.weaknessLabels, ...a.weaknessLabels);
  } else if (market === 'btts' && selection === 'no') {
    read = blend([
      { v: h.waste, w: 1.5 },
      { v: a.waste, w: 1.5 },
      { v: h.solid, w: 1.5 },
      { v: a.solid, w: 1.5 },
    ]);
    reasons.push(...h.wasteLabels, ...a.wasteLabels, ...h.solidLabels, ...a.solidLabels);
  } else if (market === 'home_scores' && selection === 'yes') {
    read = blend([
      { v: h.attack, w: 3 },
      { v: a.weakness, w: 2 },
      { v: h.equalise, w: 1 },
    ]);
    reasons.push(...h.attackLabels, ...a.weaknessLabels);
  } else if (market === 'home_scores' && selection === 'no') {
    read = blend([
      { v: h.waste, w: 3 },
      { v: a.solid, w: 2 },
    ]);
    reasons.push(...h.wasteLabels, ...a.solidLabels);
  } else if (market === 'away_scores' && selection === 'yes') {
    read = blend([
      { v: a.attack, w: 3 },
      { v: h.weakness, w: 2 },
      { v: a.equalise, w: 1 },
    ]);
    reasons.push(...a.attackLabels, ...h.weaknessLabels);
  } else if (market === 'away_scores' && selection === 'no') {
    read = blend([
      { v: a.waste, w: 3 },
      { v: h.solid, w: 2 },
    ]);
    reasons.push(...a.wasteLabels, ...h.solidLabels);
  } else if (market === 'ou15' || market === 'ou35') {
    if (selection === 'over') {
      read = blend([
        { v: h.attack, w: 1 },
        { v: a.attack, w: 1 },
        { v: h.weakness, w: 1.5 },
        { v: a.weakness, w: 1.5 },
      ]);
      reasons.push(...h.attackLabels, ...a.attackLabels, ...h.weaknessLabels, ...a.weaknessLabels);
    } else {
      read = blend([
        { v: h.waste, w: 2 },
        { v: a.waste, w: 2 },
        { v: h.solid, w: 1.5 },
        { v: a.solid, w: 1.5 },
      ]);
      reasons.push(...h.wasteLabels, ...a.wasteLabels, ...h.solidLabels, ...a.solidLabels);
    }
  } else if (market === 'home_ou15' || market === 'home_ou25' || market === 'away_ou15' || market === 'away_ou25') {
    const atkSide = market.startsWith('home_') ? h : a;
    const defSide = market.startsWith('home_') ? a : h;
    if (selection === 'over') {
      read = blend([
        { v: atkSide.attack, w: 3 },
        { v: defSide.weakness, w: 2 },
        { v: atkSide.equalise, w: 1 },
      ]);
      reasons.push(...atkSide.attackLabels, ...defSide.weaknessLabels);
    } else {
      read = blend([
        { v: atkSide.waste, w: 3 },
        { v: defSide.solid, w: 2 },
      ]);
      reasons.push(...atkSide.wasteLabels, ...defSide.solidLabels);
    }
  } else if (market === 'late_goal') {
    read = blend([
      { v: h.late, w: 1.5 },
      { v: a.late, w: 1.5 },
      { v: h.lateLeak, w: 1 },
      { v: a.lateLeak, w: 1 },
    ]);
    reasons.push(...h.lateLabels, ...a.lateLabels, ...h.lateLeakLabels, ...a.lateLeakLabels);
  } else {
    return { ok: false, score: null, reasons: [], missing: ['no execution model for this selection'] };
  }

  const need = read.n >= 2;
  const score = read.score;
  const ok = need && isFin(score) && score >= DNA_STANDARD.executionGate;

  // Keep the two sentences that carry the most weight, so a card can show the
  // reason without turning into a report.
  const chosen = [];
  const seen = new Set();
  for (const label of reasons) {
    if (chosen.length >= 2) break;
    if (seen.has(label)) continue;
    seen.add(label);
    chosen.push(label);
  }
  if (!need) missing.push('execution data too thin for this selection');

  return { ok, score, reasons: chosen, missing };
}

// ------------------------------------------------------------- investigation

function layerSummary(view, execution) {
  return {
    history: {
      homeMatches: view.home.n,
      awayMatches: view.away.n,
      homeStatMatches: view.home.statN,
      awayStatMatches: view.away.statN,
      homeXgMatches: view.home.xgN,
      awayXgMatches: view.away.xgN,
    },
    tactical: {
      projectedHome: view.lh,
      projectedAway: view.la,
      projectedTotal: view.projectedTotal,
      basis: view.basis || null,
      projectedOutcome:
        view.mkt.p1 >= Math.max(view.mkt.pX, view.mkt.p2)
          ? 'home win'
          : view.mkt.p2 >= view.mkt.pX
            ? 'away win'
            : 'draw',
      confidence: Math.max(view.mkt.p1, view.mkt.pX, view.mkt.p2),
      possessionEdge: view.possessionEdge,
      shotEdge: view.shotEdge,
      xgEdge: view.xgEdge,
    },
    execution: {
      score: execution?.score ?? null,
      supported: Boolean(execution?.ok),
      reasons: execution?.reasons || [],
      missing: execution?.missing || [],
    },
  };
}

function conclusionOf(rule, view, graded, execution) {
  return {
    market: rule.market,
    marketLabel: MARKET_LABEL[rule.market],
    selection: rule.claim,
    family: rule.family,
    layer: rule.layer,
    strength: 'supported',
    confirmed: Boolean(execution.ok),
    execution: {
      ok: Boolean(execution.ok),
      score: execution.score,
      gate: DNA_STANDARD.executionGate,
      reasons: execution.reasons,
      missing: execution.missing,
    },
    evidence: {
      rule: rule.id,
      rationale: rule.rationale,
      family: rule.family,
      layer: rule.layer,
      pastMatches: graded.n,
      hitRate: graded.rate,
      wilsonLower: graded.lower,
      baselineRate: graded.baseline,
      baselinePick: graded.baselinePick,
      edge: graded.edge,
      lift: graded.lift,
      holdoutMatches: graded.holdoutN ?? null,
      holdoutRate: graded.holdoutRate ?? null,
      holdoutEdge: graded.holdEdge,
      holdoutLift: graded.holdLift,
    },
  };
}

// A shot, possession or xG EDGE describes what happened in past matches. It is
// evidence about the match script, never a mechanism that will execute tonight,
// so it is demoted: it can appear in the considered list and nowhere else. A pick
// must stand on a projection of goal counts or on the execution layer.
const SURFACE_FAMILIES = new Set(['dominance', 'territory', 'chance-volume', 'setpiece']);

function assemble(ruleRows, view, scale = null) {
  // Best expression of each market first: the engine may only say one thing per
  // market, so the strongest graded claim wins it.
  const byMarket = new Map();
  for (const row of ruleRows) {
    const cur = byMarket.get(row.rule.market);
    if (!cur || row.graded.lift > cur.graded.lift || (row.graded.lift === cur.graded.lift && row.graded.edge > cur.graded.edge)) {
      byMarket.set(row.rule.market, row);
    }
  }
  const conclusions = [];
  const demoted = [];
  for (const row of byMarket.values()) {
    const execution = executionFor(view, row.rule.market, row.rule.claim, scale);
    const conclusion = conclusionOf(row.rule, view, row.graded, execution);
    if (SURFACE_FAMILIES.has(row.rule.family)) {
      demoted.push({ ...conclusion, demoted: 'surface pattern — context only' });
      continue;
    }
    conclusions.push(conclusion);
  }

  // Execution decides the order, evidence only refines it. Ranking by the past
  // hit rate alone is what made the tab chase whatever had been performing.
  const rankOf = (c) =>
    (isFin(c.execution.score) ? c.execution.score : 0) * 0.65 + (isFin(c.evidence.lift) ? c.evidence.lift : 0) * 0.35;
  conclusions.sort((a, b) => rankOf(b) - rankOf(a) || b.evidence.edge - a.evidence.edge);
  const confirmed = conclusions.filter((c) => c.confirmed && isFin(c.execution.score) && c.execution.score >= DNA_STANDARD.executionGate);
  return {
    conclusions: confirmed.slice(0, 3),
    considered: conclusions,
    demoted,
    evaluated: ruleRows.length,
    confirmedCount: confirmed.length,
  };
}

// ------------------------------------------------------------ three pillars
//
// One selected match, read aloud in the three layers the engine is built on.
// Each pillar carries its own sentences with the numbers that produced them,
// so a reader can check the reasoning instead of trusting a rating. No price,
// no odds-implied probability and no win-rate comparison enters any pillar.

const SELECTION_WORD = {
  '1': 'home win',
  X: 'draw',
  '2': 'away win',
  over: 'over',
  under: 'under',
  yes: 'yes',
  no: 'no',
};

/** A readable name for one selection, using the team names where they apply. */
export function selectionText(market, selection, names = null) {
  const home = names?.home || 'Home';
  const away = names?.away || 'Away';
  if (market === '1x2') {
    return selection === '1' ? `${home} win` : selection === '2' ? `${away} win` : 'Draw';
  }
  if (market === 'ou15' || market === 'ou25' || market === 'ou35') {
    const line = market === 'ou15' ? '1.5' : market === 'ou25' ? '2.5' : '3.5';
    return `${selection === 'over' ? 'Over' : 'Under'} ${line} goals`;
  }
  if (market === 'btts') return selection === 'yes' ? 'Both teams score' : 'Not both teams score';
  if (market === 'home_ou15') return `Home team ${selection} 1.5 goals`;
  if (market === 'home_ou25') return `Home team ${selection} 2.5 goals`;
  if (market === 'away_ou15') return `Away team ${selection} 1.5 goals`;
  if (market === 'away_ou25') return `Away team ${selection} 2.5 goals`;
  if (market === 'home_scores') return selection === 'yes' ? 'Home team scores' : 'Home team fails to score';
  if (market === 'away_scores') return selection === 'yes' ? 'Away team scores' : 'Away team fails to score';
  if (market === 'late_goal') return selection === 'yes' ? 'A goal after the 75th minute' : 'No goal after the 75th minute';
  return SELECTION_WORD[selection] || String(selection);
}

function recentFor(e, teamId, beforeKey, limit = 5) {
  const idxs = e.teamIndex.get(teamId) || [];
  const out = [];
  for (let k = idxs.length - 1; k >= 0 && out.length < limit; k -= 1) {
    const row = e.rows[idxs[k]];
    if (row.key >= beforeKey) continue;
    const h = num(row.ft_home);
    const a = num(row.ft_away);
    if (!isFin(h) || !isFin(a)) continue;
    const atHome = row.home_id === teamId;
    const gf = atHome ? h : a;
    const ga = atHome ? a : h;
    const oppId = atHome ? row.away_id : row.home_id;
    out.push({
      date: row.date,
      home: atHome,
      opponent: e.teamNames?.get(oppId) || 'the opponent',
      gf,
      ga,
      result: gf > ga ? 'W' : gf < ga ? 'L' : 'D',
      league: leagueKey(row.league),
    });
  }
  return out;
}

function historyPillar(e, view, row, key, names) {
  const reasons = [];
  const sides = {};
  for (const side of ['home', 'away']) {
    const p = view[side];
    const name = names[side];
    const lines = [];
    if (!p.ready) {
      lines.push(
        `${name} has ${p.n} stored matches before this fixture — below the ${DNA_STANDARD.minTeamMatches} needed for a full read.`
      );
    } else if (isFin(p.goalsFor) || isFin(p.goalsAgainst)) {
      let s = `${name}: ${p.n} matches read, weighted toward recent matches.`;
      if (isFin(p.goalsFor)) s += ` Scores ${numS(p.goalsFor)} a match`;
      if (isFin(p.goalsAgainst)) s += ` and concedes ${numS(p.goalsAgainst)}.`;
      if (isFin(p.xgFor) && isFin(p.xgAgainst)) {
        s += ` Chance data covers ${p.xgN} of them: ${numS(p.xgFor)} xG created and ${numS(p.xgAgainst)} xG faced.`;
      } else {
        s += ` Chance data (xG) is stored for only ${p.xgN} matches, so these are the stored goal counts.`;
      }
      lines.push(s);
    }
    if (isFin(p.shots)) {
      let s = `${name} takes ${numS(p.shots)} shots a match`;
      if (isFin(p.shotsAgainst)) s += ` and faces ${numS(p.shotsAgainst)}`;
      if (isFin(p.bigChanceUse)) s += `; it takes ${pctS(p.bigChanceUse)} of its big chances`;
      lines.push(`${s}.`);
    }
    if (isFin(p.possession) && isFin(p.corners)) {
      lines.push(`${name} averages ${pctS(p.possession / 100)} possession and ${numS(p.corners)} corners a match.`);
    }
    const recent = recentFor(e, side === 'home' ? row.home_id : row.away_id, key, 5);
    if (recent.length) {
      const text = recent.map((r) => `${r.result} ${r.gf}-${r.ga} ${r.home ? 'v' : 'at'} ${r.opponent}`);
      lines.push(`Last ${recent.length} before this match: ${text.join(', ')}.`);
    }
    if (!lines.length) lines.push(`${name} has no stored matches before this fixture, so history gives no prior.`);
    reasons.push(...lines);
    sides[side] = {
      name,
      matches: p.n,
      statMatches: p.statN,
      xgMatches: p.xgN,
      ready: p.ready,
      goalsFor: p.goalsFor,
      goalsAgainst: p.goalsAgainst,
      xgFor: p.xgFor,
      xgAgainst: p.xgAgainst,
      shots: p.shots,
      shotsAgainst: p.shotsAgainst,
      possession: p.possession,
      corners: p.corners,
      bigChanceUse: p.bigChanceUse,
      recent,
    };
  }
  return {
    title: '1 · Historical performances',
    summary: `What the two sides have actually done, weighted toward recent matches and the opposition faced. It is the prior for the other two pillars, not a win-rate comparison. ${names.home} has ${view.home.n} stored matches read and ${names.away} ${view.away.n}.`,
    reasons,
    sides,
  };
}

function tacticalPillar(view, names, priors) {
  const h = view.home;
  const a = view.away;
  const chances = view.basis === 'chances';
  const reasons = [];
  if (chances) {
    reasons.push(
      `${names.home}'s chance creation (${numS(h.xgFor)} xG a match) is set against ${names.away}'s concession (${numS(a.xgAgainst)} xG against a match), on the league anchor of ${numS(priors.homeGoals)} home goals. That projects ${numS(view.lh)} goals for ${names.home}.`
    );
    reasons.push(
      `${names.away}'s chance creation (${numS(a.xgFor)} xG a match) is set against ${names.home}'s concession (${numS(h.xgAgainst)} xG against a match), on the league anchor of ${numS(priors.awayGoals)} away goals. That projects ${numS(view.la)} goals for ${names.away}.`
    );
  } else {
    reasons.push(
      `Chance data is too thin for a full xG projection, so the plan uses stored scoring. ${names.home} scores ${numS(h.goalsFor)} a match against ${names.away} conceding ${numS(a.goalsAgainst)}; on the league anchor of ${numS(priors.homeGoals)} home goals that projects ${numS(view.lh)} for ${names.home}.`
    );
    reasons.push(
      `${names.away} scores ${numS(a.goalsFor)} a match against ${names.home} conceding ${numS(h.goalsAgainst)}; on the league anchor of ${numS(priors.awayGoals)} away goals that projects ${numS(view.la)} for ${names.away}.`
    );
  }
  reasons.push(
    `The two plans meet at ${numS(view.projectedTotal)} total goals. A Poisson read of those two rates gives ${names.home} win ${pctS(view.mkt.p1)}, draw ${pctS(view.mkt.pX)}, ${names.away} win ${pctS(view.mkt.p2)}; over 2.5 is ${pctS(view.mkt.over25)} and both teams to score is ${pctS(view.mkt.bttsYes)}.`
  );
  const edges = [];
  if (isFin(view.possessionEdge)) {
    const side = view.possessionEdge >= 0 ? names.home : names.away;
    edges.push(`${side} controls possession by ${Math.abs(view.possessionEdge).toFixed(1)} points`);
  }
  if (isFin(view.shotEdge)) {
    const side = view.shotEdge >= 0 ? names.home : names.away;
    edges.push(`${side} takes ${Math.abs(view.shotEdge).toFixed(1)} more shots a match`);
  }
  if (isFin(view.xgEdge)) {
    const side = view.xgEdge >= 0 ? names.home : names.away;
    edges.push(`${side} creates ${Math.abs(view.xgEdge).toFixed(2)} more xG a match`);
  }
  if (edges.length) reasons.push(`Shape of the plan: ${edges.join('; ')}.`);
  else reasons.push('Shape of the plan: shot, possession and xG edges are not stored for both sides, so the projection rests on the scoring rates alone.');

  const projectedOutcome =
    view.mkt.p1 >= Math.max(view.mkt.pX, view.mkt.p2)
      ? `${names.home} win`
      : view.mkt.p2 >= view.mkt.pX
        ? `${names.away} win`
        : 'draw';
  return {
    title: '2 · Tactical expectations and planning',
    summary: `Each side's attack is projected against the opponent it will face, never compared as two strength scores. Basis: ${chances ? 'chances created (xG)' : 'stored goals'}.
      The plan projects ${names.home} ${numS(view.lh)}–${numS(view.la)} ${names.away}, ${projectedOutcome} (${pctS(Math.max(view.mkt.p1, view.mkt.pX, view.mkt.p2))}).`,
    reasons,
    projection: { home: view.lh, away: view.la, total: view.projectedTotal, basis: view.basis },
    probabilities: { home: view.mkt.p1, draw: view.mkt.pX, away: view.mkt.p2, over25: view.mkt.over25, btts: view.mkt.bttsYes },
    projectedOutcome,
    edges: { possession: view.possessionEdge, shots: view.shotEdge, xg: view.xgEdge },
  };
}

// Measured routes from one side's execution to the opponent's weakness, and the
// reverse reading for picks that need the chances to be wasted or kept out.
function attackChecks(atk, def, an, dn, out) {
  if (isFin(atk.conversion) && isFin(def.leak) && atk.conversion >= 1.05 && def.leak >= 1.05) {
    out.push(`${an} converts ${numS(atk.conversion)} goals per xG and ${dn} concedes ${numS(def.leak)} goals per xG faced`);
  } else if (isFin(atk.goalsFor) && isFin(def.goalsAgainst) && atk.goalsFor > def.goalsAgainst) {
    out.push(`${an} scores ${numS(atk.goalsFor)} a match and ${dn} concedes ${numS(def.goalsAgainst)} a match`);
  }
  if (isFin(atk.bigChanceUse) && isFin(def.bigChanceUse) && atk.bigChanceUse >= 0.5) {
    out.push(`${an} takes ${pctS(atk.bigChanceUse)} of its big chances`);
  }
  if (isFin(def.keeperPoor) && def.keeperPoor >= 0.15) {
    out.push(`${dn}'s keeper is beaten beyond the chances faced in ${pctS(def.keeperPoor)} of matches`);
  }
  if (isFin(atk.leadHold) && isFin(def.collapse) && atk.leadHold >= 0.55 && def.collapse >= 0.25) {
    out.push(`${an} holds the lead ${pctS(atk.leadHold)} of the time and ${dn} loses it ${pctS(def.collapse)} of the time`);
  }
  if (isFin(atk.lateScore) && isFin(def.lateConcede) && atk.lateScore >= 0.2 && def.lateConcede >= 0.2) {
    out.push(`${an} scores after 75' in ${pctS(atk.lateScore)} of matches and ${dn} concedes after 75' in ${pctS(def.lateConcede)}`);
  }
  if (isFin(atk.crossScore) && isFin(def.crossConcede) && atk.crossScore >= 0.08 && def.crossConcede >= 0.08) {
    out.push(`${an} scores from crosses in ${pctS(atk.crossScore)} of matches and ${dn} concedes from crosses in ${pctS(def.crossConcede)}`);
  }
  if (isFin(def.errorRate) && def.errorRate >= 0.15) {
    out.push(`${dn} has errors that lead to goals in ${pctS(def.errorRate)} of matches`);
  }
  if (isFin(atk.equalise) && atk.equalise >= 0.3) {
    out.push(`${an} levels after conceding in ${pctS(atk.equalise)} of matches`);
  }
}

function solidChecks(atk, def, an, dn, out) {
  if (isFin(atk.conversion) && atk.conversion <= 0.95) {
    out.push(`${an} converts only ${numS(atk.conversion)} goals per xG`);
  } else if (isFin(atk.goalsFor) && isFin(def.goalsAgainst) && atk.goalsFor < def.goalsAgainst) {
    out.push(`${an} scores only ${numS(atk.goalsFor)} a match against a side conceding ${numS(def.goalsAgainst)}`);
  }
  if (isFin(def.leak) && def.leak <= 0.95) {
    out.push(`${dn} concedes only ${numS(def.leak)} goals per xG faced`);
  }
  if (isFin(atk.leadHold) && atk.leadHold < 0.5) {
    out.push(`${an} holds a lead only ${pctS(atk.leadHold)} of the time`);
  }
  if (isFin(atk.lateScore) && atk.lateScore < 0.15) {
    out.push(`${an} scores after 75' in only ${pctS(atk.lateScore)} of matches`);
  }
  if (isFin(def.lateConcede) && def.lateConcede < 0.2) {
    out.push(`${dn} concedes after 75' in only ${pctS(def.lateConcede)} of matches`);
  }
  if (isFin(def.errorRate) && def.errorRate < 0.1) {
    out.push(`${dn} has errors that lead to goals in only ${pctS(def.errorRate)} of matches`);
  }
}

function matchupChecks(view, market, selection, names) {
  const out = [];
  const h = view.home;
  const a = view.away;
  const hn = names.home;
  const an = names.away;
  if (market === '1x2' && selection === '1') {
    attackChecks(h, a, hn, an, out);
  } else if (market === '1x2' && selection === '2') {
    attackChecks(a, h, an, hn, out);
  } else if (market === '1x2' && selection === 'X') {
    solidChecks(h, a, hn, an, out);
    solidChecks(a, h, an, hn, out);
    if (isFin(h.equalise) && isFin(a.equalise) && h.equalise >= 0.2 && a.equalise >= 0.2) {
      out.push(`both sides level after conceding (${pctS(h.equalise)} and ${pctS(a.equalise)} of matches)`);
    }
  } else if (selection === 'over' || selection === 'yes') {
    attackChecks(h, a, hn, an, out);
    attackChecks(a, h, an, hn, out);
  } else if (market === 'home_ou15' || market === 'home_ou25' || market === 'home_scores') {
    if (selection === 'over' || selection === 'yes') attackChecks(h, a, hn, an, out);
    else solidChecks(h, a, hn, an, out);
  } else if (market === 'away_ou15' || market === 'away_ou25' || market === 'away_scores') {
    if (selection === 'over' || selection === 'yes') attackChecks(a, h, an, hn, out);
    else solidChecks(a, h, an, hn, out);
  } else {
    solidChecks(h, a, hn, an, out);
    solidChecks(a, h, an, hn, out);
  }
  return [...new Set(out)].slice(0, 4);
}

function executionPillar(view, names, pick, scale, projSel) {
  const sides = {};
  const reading = [];
  for (const side of ['home', 'away']) {
    const p = view[side];
    const name = names[side];
    const lines = [];
    if (isFin(p.conversion)) {
      const delta = isFin(p.finishDelta)
        ? `, finishing ${numS(Math.abs(p.finishDelta))} ${p.finishDelta >= 0 ? 'above' : 'below'} what its chances are worth`
        : '';
      lines.push(`${name} converts ${numS(p.conversion)} goals per xG${delta}.`);
    } else if (isFin(p.goalsFor) && isFin(p.shots)) {
      lines.push(
        `${name} scores ${numS(p.goalsFor)} goals from ${numS(p.shots)} shots a match; xG is stored for only ${p.xgN} matches, so conversion is read from goals and shots.`
      );
    }
    if (isFin(p.leak)) {
      lines.push(`${name} concedes ${numS(p.leak)} goals per xG faced.`);
    } else if (isFin(p.goalsAgainst)) {
      lines.push(`${name} concedes ${numS(p.goalsAgainst)} goals a match.`);
    }
    if (isFin(p.leadHold) && isFin(p.collapse)) {
      lines.push(`${name} holds the lead ${pctS(p.leadHold)} of the time it leads and loses it ${pctS(p.collapse)}.`);
    }
    if (isFin(p.equalise) && isFin(p.respond)) {
      lines.push(`${name} levels after conceding in ${pctS(p.equalise)} of matches and answers within fifteen minutes in ${pctS(p.respond)}.`);
    }
    if (isFin(p.lateScore) && isFin(p.lateConcede)) {
      lines.push(`${name} scores after 75' in ${pctS(p.lateScore)} of matches and concedes after 75' in ${pctS(p.lateConcede)}.`);
    }
    if (isFin(p.errorRate) && isFin(p.keeperPoor)) {
      lines.push(`${name} has errors that lead to goals in ${pctS(p.errorRate)} of matches; its keeper is beaten beyond the chances faced in ${pctS(p.keeperPoor)}.`);
    }
    if (isFin(p.crossScore) && isFin(p.crossConcede)) {
      lines.push(`${name} scores from crosses in ${pctS(p.crossScore)} of matches and concedes from crosses in ${pctS(p.crossConcede)}.`);
    }
    if (!lines.length) lines.push(`${name} has too few stored matches with stats or goal timing to read execution.`);
    reading.push(...lines);
    sides[side] = {
      name,
      conversion: p.conversion,
      finishDelta: p.finishDelta,
      leak: p.leak,
      concedeDelta: p.concedeDelta,
      bigChanceUse: p.bigChanceUse,
      leadHold: p.leadHold,
      collapse: p.collapse,
      equalise: p.equalise,
      lateScore: p.lateScore,
      lateConcede: p.lateConcede,
      errorRate: p.errorRate,
      keeperPoor: p.keeperPoor,
      crossScore: p.crossScore,
      crossConcede: p.crossConcede,
      benchScore: p.benchScore,
      benchConcede: p.benchConcede,
    };
  }

  const market = pick ? pick.market : '1x2';
  const selection = pick ? pick.selection : projSel;
  const matchup = matchupChecks(view, market, selection, names);
  const exec = pick ? pick.execution : executionFor(view, market, selection, scale);
  const gate = DNA_STANDARD.executionGate;
  const supported = Boolean(exec.ok && isFin(exec.score) && exec.score >= gate);
  const label = pick ? `${pick.marketLabel}: ${selectionText(pick.market, pick.selection, names)}` : `${selectionText(market, selection, names)}`;
  const reasons = [...reading];
  if (matchup.length) reasons.push(`The weakness this selection attacks: ${matchup.join('; ')}.`);
  if (exec.reasons?.length) reasons.push(`Measured signs for ${label}: ${exec.reasons.join('; ')}.`);
  for (const missing of exec.missing || []) reasons.push(`Missing for this read: ${missing}.`);

  const scoreText = isFin(exec.score) ? numS(exec.score) : '—';
  return {
    title: '3 · Reality execution and sporting weakness',
    summary: supported
      ? `Execution supports ${label} at ${scoreText} against a gate of ${numS(gate)}. The measured route: ${matchup[0] || exec.reasons?.[0] || 'the execution readings point the same way as the plan'}.`
      : `Execution reads ${scoreText} for ${label}, below the gate of ${numS(gate)}. The engine does not claim this outcome can be executed yet.`,
    reasons,
    sides,
    matchup,
    execution: {
      label,
      score: exec.score,
      gate,
      supported,
      reasons: exec.reasons || [],
      missing: exec.missing || [],
    },
  };
}

function buildVerdict(view, names, pick, projSel, scale) {
  const projLabel =
    projSel === '1' ? `${names.home} win` : projSel === '2' ? `${names.away} win` : 'Draw';
  const projProb = projSel === '1' ? view.mkt.p1 : projSel === '2' ? view.mkt.p2 : view.mkt.pX;
  const projExec = executionFor(view, '1x2', projSel, scale);
  const exec = pick ? pick.execution : projExec;
  const gate = DNA_STANDARD.executionGate;
  const canExecute = Boolean(exec?.ok && isFin(exec.score) && exec.score >= gate);
  const market = pick ? pick.market : '1x2';
  const selection = pick ? pick.selection : projSel;
  const callLabel = pick
    ? `${pick.marketLabel}: ${selectionText(pick.market, pick.selection, names)}`
    : projLabel;
  const ready = Boolean(view.home.ready && view.away.ready);
  const matchup = matchupChecks(view, market, selection, names);
  const why = [...(exec?.reasons || []), ...matchup].filter(Boolean).slice(0, 3);
  const h = view.home;
  const a = view.away;

  const historyLine =
    isFin(h.goalsFor) && isFin(a.goalsFor)
      ? `${names.home} has ${h.n} stored matches read and ${names.away} ${a.n}: ${names.home} scores ${numS(h.goalsFor)} and concedes ${numS(h.goalsAgainst)} a match, ${names.away} scores ${numS(a.goalsFor)} and concedes ${numS(a.goalsAgainst)}.` +
        (isFin(h.xgFor) && isFin(a.xgFor)
          ? ` On chances that is ${numS(h.xgFor)} xG created and ${numS(h.xgAgainst)} faced for ${names.home}, ${numS(a.xgFor)} created and ${numS(a.xgAgainst)} faced for ${names.away}.`
          : '')
      : `${names.home} has ${h.n} stored matches read and ${names.away} ${a.n}.`;
  const tacticalLine = `The plan projects ${names.home} ${numS(view.lh)}–${numS(view.la)} ${names.away} (${projLabel}, ${pctS(projProb)}) from ${view.basis === 'chances' ? 'chances created' : 'stored scoring'}.`;

  let status;
  let headline;
  let reason;
  if (pick) {
    status = 'executable';
    headline = `${callLabel} is the executable call.`;
    const ev = pick.evidence || {};
    const whyText = why.length ? why.join('; ') : 'the measured execution readings point the same way as the plan';
    reason =
      `${historyLine} ${tacticalLine} ` +
      `Execution supports ${callLabel} at ${numS(exec.score)} against a gate of ${numS(gate)} because ${whyText}.` +
      (isFin(escapeFor(view, market, selection))
        ? ` The route is open: the side that must stop it reads ${numS(escapeFor(view, market, selection))} of 1 on the escape scale.`
        : '') +
      ` That claim landed in ${pctS(ev.hitRate)} of ${Number(ev.pastMatches) || 0} earlier matches against ${pctS(ev.baselineRate)} by guessing (worst case ${pctS(ev.wilsonLower)}` +
      (isFin(ev.holdoutRate) ? `, held-out ${pctS(ev.holdoutRate)}` : '') +
      ').';
  } else if (canExecute && ready) {
    status = 'lean';
    headline = `${projLabel} is the plan's outcome; execution supports it, but no graded claim clears the reliability bar.`;
    const whyText = why.length ? why.join('; ') : 'the measured execution readings point the same way as the plan';
    reason =
      `${historyLine} ${tacticalLine} Execution supports ${projLabel} at ${numS(projExec.score)} against a gate of ${numS(gate)} because ${whyText}.` +
      ' The engine states the lean openly but does not issue it as a pick, because the historical claim did not pass its reliability test.';
  } else {
    status = 'abstain';
    headline = ready
      ? `No outcome is confirmed: the plan projects ${projLabel}, but execution does not clear the gate.`
      : `No outcome is confirmed: one side has fewer than ${DNA_STANDARD.minTeamMatches} stored matches, so the history pillar cannot support a read yet.`;
    const missing = (exec?.missing || []).join('; ');
    reason =
      `${historyLine} ${tacticalLine} ` +
      (ready
        ? `Execution for ${callLabel} reads ${isFin(exec?.score) ? numS(exec.score) : '—'} against a gate of ${numS(gate)}` +
          (missing ? ` (${missing})` : '') +
          '. The engine will not claim this outcome can execute the plan until the measured execution and the forward record both support it.'
        : `Execution for ${callLabel} is not claimed because the history behind it is too thin; the engine needs at least ${DNA_STANDARD.minTeamMatches} stored matches for each side before it reads execution or issues a call.`);
  }

  return {
    callStatus: status,
    headline,
    reason,
    call: pick
      ? {
          market: pick.market,
          marketLabel: pick.marketLabel,
          selection: pick.selection,
          label: selectionText(pick.market, pick.selection, names),
          executionScore: pick.execution?.score ?? null,
          executionGate: gate,
          canExecute,
        }
      : null,
    projectedOutcome: projLabel,
    projectedProbability: projProb,
    execution: { score: exec?.score ?? null, gate, supported: canExecute, reasons: exec?.reasons || [], missing: exec?.missing || [] },
    canExecute,
  };
}

function buildPillars(e, view, row, key, fixture, assembled, scale, priors) {
  const names = {
    home: fixture?.home || e.teamNames?.get(row.home_id) || 'Home side',
    away: fixture?.away || e.teamNames?.get(row.away_id) || 'Away side',
  };
  const pick = assembled.conclusions[0] || null;
  const projSel =
    view.mkt.p1 >= Math.max(view.mkt.pX, view.mkt.p2)
      ? '1'
      : view.mkt.p2 >= view.mkt.pX
        ? '2'
        : 'X';
  const history = historyPillar(e, view, row, key, names);
  const tactical = tacticalPillar(view, names, priors);
  const execution = executionPillar(view, names, pick, scale, projSel);
  const verdict = buildVerdict(view, names, pick, projSel, scale);
  return { names, pillars: { history, tactical, execution }, verdict };
}

export function investigate(e, key) {
  const i = e.index.get(key);
  if (i === undefined) return investigateUpcoming(e, key);

  const view = e.views[i];
  const row = e.rows[i];
  const rows = [];
  for (let r = 0; r < e.rules.length; r += 1) {
    let fires = false;
    try {
      fires = e.rules[r].test(view);
    } catch {
      fires = false;
    }
    if (!fires) continue;
    // Historical fixture: only what preceded it may grade the claim.
    const graded = gradeClaim(statWindow(e, r, 0, i));
    if (!graded) continue;
    rows.push({ rule: e.rules[r], graded });
  }
  const assembled = assemble(rows, view, e.execScale);
  const truth = e.truths[i];
  const pillarReport = buildPillars(e, view, row, key, null, assembled, e.execScale, e.priors);

  const settled = truth ? (truth['1x2'] === '1' ? 'home win' : truth['1x2'] === '2' ? 'away win' : 'draw') : null;

  return {
    found: true,
    key,
    date: row.date,
    unplayed: false,
    match: {
      home: pillarReport.names.home,
      away: pillarReport.names.away,
      date: row.date,
      league: leagueKey(row.league),
      result: isFin(num(row.ft_home)) && isFin(num(row.ft_away)) ? `${num(row.ft_home)}-${num(row.ft_away)}` : null,
    },
    layers: layerSummary(view, assembled.conclusions[0]?.execution),
    pillars: pillarReport.pillars,
    verdict: {
      ...pillarReport.verdict,
      status: assembled.conclusions.length ? 'conclusions' : 'abstain',
      conclusions: assembled.conclusions,
      considered: assembled.considered,
      claimsEvaluated: assembled.evaluated,
      claimsConfirmed: assembled.confirmedCount,
    },
    expectation: layerSummary(view, null).tactical,
    reality: truth
      ? {
          total: truth.total,
          outcome: settled,
          btts: truth.btts,
          over25: truth.ou25,
          lateGoal: truth.late_goal,
          expectationMet: settled === layerSummary(view, null).tactical.projectedOutcome,
        }
      : null,
    profile: {
      home: view.home,
      away: view.away,
    },
    standard: DNA_STANDARD,
  };
}

// ------------------------------------------------- examining an unplayed match
//
// A fixture that has not been played is not in the settled corpus, but it is
// exactly the match the project exists to examine. Both sides are rebuilt from
// their own stored history — every match strictly before this fixture — using the
// same accumulation as the corpus, so nothing about the fixture is invented.

function profileFromEngine(e, teamId, beforeKey, limit = 20) {
  const idxs = e.teamIndex.get(teamId) || [];
  const usable = [];
  for (let k = idxs.length - 1; k >= 0 && usable.length < limit; k -= 1) {
    const i = idxs[k];
    if (e.rows[i].key < beforeKey) usable.push(i);
  }
  const p = emptyProfile();
  let withStats = 0;
  let withXg = 0;
  for (const i of usable.reverse()) {
    const row = e.rows[i];
    const side = row.home_id === teamId ? 'home' : 'away';
    // The fixture is in the future, so every stored record is already known:
    // the opponent's CURRENT record is the legal weight for all of its matches.
    const oppId = side === 'home' ? row.away_id : row.home_id;
    const weight = competitionLevel(row.league).weight * opponentStrength(e.ppgFinal?.get(oppId)).weight;
    accumulate(p, row, side, e.scripts[i], e.matchMechs[i], weight);
    if (isFin(num(row[side === 'home' ? 'h_sh' : 'a_sh']))) withStats += 1;
    if (isFin(num(row[side === 'home' ? 'h_xg' : 'a_xg']))) withXg += 1;
  }
  return { profile: p, matches: usable.length, withStats, withXg };
}

export function investigateUpcoming(e, key) {
  const db = open();
  try {
    const fixture = db
      .prepare('select key, date, time, league, home, away from upcoming_fixtures where key = ?')
      .get(key);
    if (!fixture) {
      return {
        found: false,
        reason:
          'this fixture is not stored, so there is nothing to examine. Store the date first — the engine will not guess inputs it does not have.',
      };
    }

    const resolved = resolveFixtureTeams(db, key, fixture.home, fixture.away);
    const homeTeam = resolved.home ? { team_id: resolved.home } : null;
    const awayTeam = resolved.away ? { team_id: resolved.away } : null;
    if (!homeTeam || !awayTeam) {
      return {
        found: false,
        reason: `could not match ${fixture.home} and ${fixture.away} to teams in the stored record, so no profile can be built and none will be invented.`,
      };
    }

    const home = profileFromEngine(e, homeTeam.team_id, key);
    const away = profileFromEngine(e, awayTeam.team_id, key);
    if (!home.matches || !away.matches) {
      return {
        found: false,
        reason:
          home.matches || away.matches
            ? 'one side has no matches stored before this fixture, so no profile can be built for it.'
            : 'neither side has a match stored before this fixture, so no profile can be built.',
      };
    }

    const view = buildView(profileView(home.profile), profileView(away.profile), e.priors, {
      key,
      date: fixture.date,
    });

    const splitAt = Math.floor(e.N * 0.8);
    const rows = [];
    for (let r = 0; r < e.rules.length; r += 1) {
      let fires = false;
      try {
        fires = e.rules[r].test(view);
      } catch {
        fires = false;
      }
      if (!fires) continue;
      // The fixture is after every stored match, so the whole corpus is legal
      // training data; the held-out fifth is a confirmation, not a selection set.
      const train = statWindow(e, r, 0, e.N);
      const hold = statWindow(e, r, splitAt, e.N);
      const graded = gradeClaim(train, hold);
      if (!graded) continue;
      rows.push({ rule: e.rules[r], graded });
    }
    const assembled = assemble(rows, view, e.execScale);
    const pillarReport = buildPillars(
      e,
      view,
      { home_id: homeTeam.team_id, away_id: awayTeam.team_id, key, date: fixture.date },
      key,
      fixture,
      assembled,
      e.execScale,
      e.priors
    );

    return {
      found: true,
      key,
      unplayed: true,
      date: fixture.date,
      fixture: {
        home: fixture.home,
        away: fixture.away,
        date: fixture.date,
        time: fixture.time,
        league: fixture.league,
      },
      match: {
        home: pillarReport.names.home,
        away: pillarReport.names.away,
        date: fixture.date,
        time: fixture.time,
        league: fixture.league,
        result: null,
      },
      pillars: pillarReport.pillars,
      coverage: {
        homeMatches: home.matches,
        awayMatches: away.matches,
        homeWithStats: home.withStats,
        awayWithStats: away.withStats,
        homeWithXg: home.withXg,
        awayWithXg: away.withXg,
      },
      layers: layerSummary(view, assembled.conclusions[0]?.execution),
      verdict: {
        ...pillarReport.verdict,
        status: assembled.conclusions.length ? 'conclusions' : 'abstain',
        conclusions: assembled.conclusions,
        considered: assembled.considered,
        claimsEvaluated: assembled.evaluated,
        claimsConfirmed: assembled.confirmedCount,
      },
      expectation: layerSummary(view, null).tactical,
      reality: null,
      profile: { home: view.home, away: view.away },
      standard: DNA_STANDARD,
    };
  } finally {
    db.close();
  }
}

// ------------------------------------------------------------------ summary

export function dnaSummary(e) {
  const splitAt = Math.floor(e.N * 0.8);

  const graded = [];
  for (let r = 0; r < e.rules.length; r += 1) {
    // Selection uses the first four fifths only; the held-out fifth stays unread
    // until the out-of-sample loop below, or this number would be flattering itself.
    const g = gradeClaim(statWindow(e, r, 0, splitAt));
    if (!g) continue;
    graded.push({ r, rule: e.rules[r], g });
  }

  // Out-of-sample: rules were selected on the training fifth, so every commitment
  // counted here is made on matches they never saw.
  const supportedByMarket = new Map();
  for (const item of graded) {
    const cur = supportedByMarket.get(item.rule.market);
    if (!cur || item.g.lift > cur.g.lift) supportedByMarket.set(item.rule.market, item);
  }

  let committed = 0;
  let correct = 0;
  let committedBaseline = 0;
  let confirmedRejected = 0;
  let abstained = 0;
  const baselineByMarket = {};
  for (const market of MARKETS) baselineByMarket[market] = baselineAt(e, market, 0, splitAt).rate ?? 0;
  const byMarket = {};
  for (let i = splitAt; i < e.N; i += 1) {
    const v = e.views[i];
    const truth = e.truths[i];
    let done = false;
    for (const item of supportedByMarket.values()) {
      let fires = false;
      try {
        fires = item.rule.test(v);
      } catch {
        fires = false;
      }
      if (!fires) continue;
      const execution = executionFor(v, item.rule.market, item.rule.claim, e.execScale);
      if (!execution.ok) {
        confirmedRejected += 1;
        continue;
      }
      const hit = truth && truth[item.rule.market] === item.rule.claim;
      committed += 1;
      if (hit) correct += 1;
      committedBaseline += baselineByMarket[item.rule.market] ?? 0;
      const m = (byMarket[item.rule.market] = byMarket[item.rule.market] || { committed: 0, correct: 0 });
      m.committed += 1;
      if (hit) m.correct += 1;
      done = true;
      break;
    }
    if (!done) abstained += 1;
  }
  for (const m of Object.keys(byMarket)) {
    byMarket[m].accuracy = byMarket[m].committed ? byMarket[m].correct / byMarket[m].committed : null;
  }

  const markets = {};
  for (const market of MARKETS) markets[market] = baselineAt(e, market, 0, e.N);

  return {
    corpus: e.N,
    claims: e.rules.length,
    standard: DNA_STANDARD,
    markets,
    rules: {
      evaluated: e.rules.length,
      graded: graded.length,
      byLayer: graded.reduce((acc, x) => {
        acc[x.rule.layer] = (acc[x.rule.layer] || 0) + 1;
        return acc;
      }, {}),
    },
    decisions: {
      committed,
      correct,
      accuracy: committed ? correct / committed : null,
      baselineAccuracy: committed ? committedBaseline / committed : null,
      liftOverGuessing:
        committed && committedBaseline ? (correct - committedBaseline) / committed : null,
      confirmedRejected,
      abstained,
      total: e.N - splitAt,
      commitmentRate: e.N - splitAt ? committed / (e.N - splitAt) : null,
    },
    outOfSampleByMarket: byMarket,
    executionRejected: confirmedRejected,
  };
}

/** One rule's grade using only the matches before `upto` — the replay setting. */
export function ruleEvidence(e, r, upto) {
  return gradeClaim(statWindow(e, r, 0, upto));
}

/** The walk-forward grade of every rule that earned one. Used by the calibration
 *  script and by the tab's own published record, never by a pick's reasoning. */
export function gradedRules(e) {
  const splitAt = Math.floor(e.N * 0.8);
  const out = [];
  for (let r = 0; r < e.rules.length; r += 1) {
    const train = statWindow(e, r, 0, splitAt);
    const hold = statWindow(e, r, splitAt, e.N);
    const g = gradeClaim(train, hold);
    if (!g) continue;
    out.push({
      id: e.rules[r].id,
      market: e.rules[r].market,
      selection: e.rules[r].claim,
      layer: e.rules[r].layer,
      family: e.rules[r].family,
      n: g.n,
      rate: g.rate,
      baseline: g.baseline,
      edge: g.edge,
      lift: g.lift,
      lower: g.lower,
      holdRate: g.holdoutRate,
      holdEdge: g.holdEdge,
    });
  }
  return out;
}

export function publicView(v) {
  return {
    key: v.key,
    projectedTotal: v.projectedTotal,
    lh: v.lh,
    la: v.la,
    possessionEdge: v.possessionEdge,
    shotEdge: v.shotEdge,
  };
}
