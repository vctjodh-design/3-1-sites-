// REALITY ENSEMBLE — many independent match simulators, each with one job.
//
// The DNA engine asks "which graded claim still holds?". This layer asks the
// question the other way round: what does the stored history say actually happens
// on a pitch, and then lets many small, specialised models simulate the fixture
// independently and vote.
//
// Every expert below is a Poisson goal model — it predicts how many goals each
// side scores, not who is "better". That distinction is the whole point: a
// scoreline distribution implies the 1X2, the totals, both-teams-to-score and the
// correct score at once, so the experts can be compared and mixed on the same
// footing, and the vote is over outcomes rather than over strength ratings.
//
// What each expert is allowed to read is fixed in EXPERTS. The evidence itself is
// built by one causal pass over the stored record:
//
//   * features for match i are computed from each team's record BEFORE match i,
//   * the state is updated with match i only afterwards,
//   * a missing input is null and makes the expert abstain, never imputed.
//
// The pass is deterministic and is the same code path for a stored match and for
// an unplayed fixture, which is what makes a backtest mean anything.

import Database from 'better-sqlite3';
import { readFileSync } from 'node:fs';

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const isFin = (v) => typeof v === 'number' && Number.isFinite(v);
const num = (v) => (v === null || v === undefined || v === '' ? null : Number(v));
const sum = (a) => a.reduce((x, y) => x + y, 0);
const mean = (a) => (a.length ? sum(a) / a.length : null);
const dayGap = (a, b) => {
  const da = Date.parse(`${String(a).slice(0, 10)}T00:00:00Z`);
  const db = Date.parse(`${String(b).slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(da) || !Number.isFinite(db)) return null;
  return Math.round((db - da) / 86400000);
};

// A side's own scoring rates are worth more than any linear fit on top of them.
// These turn the two teams' actual goals for/against into the goal rates the
// match starts from; the experts then adjust that base, never replace it.
function baseRates(h, a, leagueMean) {
  const lgH = leagueMean?.home > 0 ? leagueMean.home : 1.45;
  const lgA = leagueMean?.away > 0 ? leagueMean.away : 1.15;
  const avg = (lgH + lgA) / 2 || 1.3;
  const num = (v) => (isFin(v) && v >= 0 ? v : null);
  // Overall rates, not home/away splits: ten matches split by venue is five
  // games a side, and the noise in that exaggerates every strength gap and
  // squeezes the draw out of the distribution. The exponent shrinks the ratio
  // toward 1, which is the empirically safer read.
  const shrink = 0.75;
  const ratio = (v) => (num(v) !== null && v > 0 ? Math.pow(v / avg, shrink) : 1);
  const attH = ratio(h.gf10);
  const attA = ratio(a.gf10);
  const hDef = ratio(h.ga10);
  const aDef = ratio(a.ga10);
  // Home attack against away defence, away attack against home defence,
  // anchored on how many goals this league actually produces at each end.
  return {
    lh: clamp(lgH * attH * aDef, 0.25, 4.5),
    la: clamp(lgA * attA * hDef, 0.25, 4.5),
  };
}

const MECH = {
  defensive_error_led_to_goal: 'error',
  conceded_via_cross: 'crossConcede',
  scored_via_cross: 'crossScore',
  conceded_from_rebound: 'reboundConcede',
  conceded_headed: 'headerConcede',
  gk_underperformed_post_shot: 'keeperPoor',
  scored_from_bench: 'benchScore',
  conceded_to_bench: 'benchConcede',
  bench_decided_late: 'benchScore',
  conceded_late_after_bench: 'benchConcede',
  low_block_first_half: 'lowBlock',
  pinned_opponent_first_half: 'pinned',
  led_then_lost: 'collapse',
  came_from_behind: 'comeback',
};

// ------------------------------------------------------------------ the experts
//
// One hypothesis each, all stated as "these numbers decide the goals", never as
// "this team is stronger". `fields` are the only inputs it may read; if one is
// missing for a fixture the expert does not vote on that fixture at all.
export const EXPERTS = [
  {
    id: 'venue',
    name: 'Venue baseline',
    hypothesis: 'Home advantage and each side’s own scoring level decide the goals.',
    fields: ['h.gf10', 'a.gf10', 'h.ga10', 'a.ga10'],
  },
  {
    id: 'form',
    name: 'Form',
    hypothesis: 'What each side has actually been producing over five and ten matches.',
    fields: ['h.ppg5', 'a.ppg5', 'h.ppg10', 'a.ppg10', 'h.gd10', 'a.gd10'],
  },
  {
    id: 'strength',
    name: 'Strength',
    hypothesis: 'Cumulative match strength (Elo) and its gap decide who converts pressure.',
    fields: ['h.elo', 'a.elo', 'd.eloDiff', 'h.points', 'a.points'],
  },
  {
    id: 'matchup',
    name: 'Opponent-adjusted rates',
    hypothesis: 'Scoring and conceding only mean something against the opponents it happened to.',
    fields: ['h.adjAtt', 'a.adjAtt', 'h.adjDef', 'a.adjDef', 'h.homePpg', 'a.awayPpg'],
  },
  {
    id: 'venueSplit',
    name: 'Home and away splits',
    hypothesis: 'A side is not one team: its home form and its away form are different machines.',
    fields: ['h.homePpg', 'a.awayPpg', 'h.homeGf', 'a.awayGf', 'h.homeGa', 'a.awayGa'],
  },
  {
    id: 'attack',
    name: 'Chance creation',
    hypothesis: 'Chance volume and finishing decide goals, not reputation.',
    fields: ['h.xgFor10', 'a.xgFor10', 'h.conversion', 'a.conversion'],
  },
  {
    id: 'defence',
    name: 'Defensive integrity',
    hypothesis: 'Leaks between chances created and conceded decide how many go in.',
    fields: ['h.leak', 'a.leak', 'h.xgAgainst10', 'a.xgAgainst10', 'h.keeperPoor', 'a.keeperPoor'],
  },
  {
    id: 'discipline',
    name: 'Discipline',
    hypothesis: 'Red-card exposure hands the opponent a man and the match.',
    fields: ['h.redRate', 'a.redRate', 'h.yellowRate', 'a.yellowRate'],
  },
  {
    id: 'tempo',
    name: 'Tempo',
    hypothesis: 'When goals arrive (first-goal minute, early and late scoring) sets the total.',
    fields: ['h.firstGoalRate', 'a.firstGoalRate', 'h.earlyScore', 'a.earlyScore', 'h.lateScore', 'a.lateScore'],
  },
  {
    id: 'resilience',
    name: 'Resilience',
    hypothesis: 'Leads held, collapses, equalisers and responses decide tight matches.',
    fields: ['h.leadHold', 'a.leadHold', 'h.collapse', 'a.collapse', 'h.equalise', 'a.equalise'],
  },
  {
    id: 'squad',
    name: 'Squad availability',
    hypothesis: 'Who is missing and how much the team depends on them decides execution.',
    fields: ['h.starShare', 'a.starShare', 'h.continuity', 'a.continuity', 'h.depth', 'a.depth'],
  },
  {
    id: 'teamNews',
    name: 'Team news',
    hypothesis: 'Minutes of unavailable players, weighted by how much the side relies on them.',
    fields: ['h.injuryLoad', 'a.injuryLoad', 'h.injuryCount', 'a.injuryCount'],
  },
  {
    id: 'stakes',
    name: 'Stakes and rest',
    hypothesis: 'Table position, congestion and recovery days decide intensity and risk.',
    fields: ['h.position', 'a.position', 'h.restDays', 'a.restDays', 'h.congestion', 'a.congestion'],
  },
  {
    id: 'mechanism',
    name: 'Failure mechanisms',
    hypothesis: 'The stored failure modes (errors, crosses, rebounds, low blocks, bench) repeat.',
    fields: ['h.errorRate', 'a.errorRate', 'h.benchScore', 'a.benchScore', 'h.lowBlock', 'a.lowBlock', 'h.pinned', 'a.pinned'],
  },
  {
    id: 'style',
    name: 'Tactical style',
    hypothesis: 'Possession, shot and corner dominance decide who sustains pressure.',
    fields: ['h.possession', 'a.possession', 'h.shots', 'a.shots'],
  },
];

// Per-side feature names the pass produces. Used to reject a model file whose
// feature spec no longer matches the builder.
export const SIDE_FIELDS = [
  'n', 'ppg5', 'ppg10', 'gf10', 'ga10', 'gd10', 'points', 'position', 'elo',
  'adjAtt', 'adjDef', 'homePpg', 'awayPpg', 'homeGf', 'awayGf', 'homeGa', 'awayGa',
  'restDays', 'congestion', 'cleanSheets10', 'fts10', 'xgFor10', 'xgAgainst10',
  'conversion', 'leak', 'shots', 'shotsAgainst', 'bigChanceUse', 'possession',
  'corners', 'firstGoalRate', 'earlyScore', 'earlyConcede', 'lateScore',
  'lateConcede', 'leadHold', 'collapse', 'equalise', 'redRate', 'yellowRate',
  'errorRate', 'crossConcede', 'crossScore', 'keeperPoor', 'benchScore',
  'benchConcede', 'lowBlock', 'pinned', 'continuity', 'starShare', 'depth',
  'injuryLoad', 'injuryCount', 'benchGoals',
];

const field = (row, name) => {
  const [scope, key] = name.split('.');
  if (scope === 'h') return row.h[key] ?? null;
  if (scope === 'a') return row.a[key] ?? null;
  if (scope === 'd') return row.d[key] ?? null;
  return null;
};

// ------------------------------------------------------------------ data read
function open() {
  return new Database('data/history.sqlite', { readonly: true, fileMustExist: true });
}

function loadCorpus(db) {
  const matches = db
    .prepare(
      `select f.match_key as key, substr(f.match_key, 1, 10) as date,
              f.home_team_id as homeId, f.away_team_id as awayId,
              f.competition_id as comp, f.season_id as season,
              f.ft_home as ftHome, f.ft_away as ftAway,
              f.first_goal_minute as fg, f.status as status,
              ht.canonical_name as home, at.canonical_name as away
       from match_facts f
       left join teams ht on ht.team_id = f.home_team_id
       left join teams at on at.team_id = f.away_team_id
       where f.ft_home is not null and f.ft_away is not null
       order by f.match_key`
    )
    .all();

  const goals = new Map();
  for (const r of db
    .prepare(
      `select match_key, seq, minute, side, score_home, score_away
       from match_events where type in ('goal','own_goal') order by match_key, seq`
    )
    .all()) {
    if (!goals.has(r.match_key)) goals.set(r.match_key, []);
    goals.get(r.match_key).push(r);
  }

  const reds = new Map();
  const yellows = new Map();
  for (const r of db
    .prepare(`select match_key, side, type from match_events where type in ('red','yellow')`)
    .all()) {
    const target = r.type === 'red' ? reds : yellows;
    if (!target.has(r.match_key)) target.set(r.match_key, { home: 0, away: 0 });
    const bucket = target.get(r.match_key);
    if (r.side === 'home') bucket.home += 1;
    else if (r.side === 'away') bucket.away += 1;
  }

  const mechs = new Map();
  for (const r of db
    .prepare('select match_key, tag, side, team_id from match_mechanisms where team_id is not null')
    .all()) {
    if (!MECH[r.tag]) continue;
    if (!mechs.has(r.match_key)) mechs.set(r.match_key, []);
    mechs.get(r.match_key).push({ teamId: r.team_id, bucket: MECH[r.tag] });
  }

  // Team match statistics, where they exist at all (about 5k matches).
  const stats = new Map();
  for (const r of db
    .prepare(
      `select match_key, team_id, xg, xga, shots, shots_on_target, big_chances,
              big_chances_missed, possession, corners, crosses
       from team_match_stats`
    )
    .all()) {
    if (!stats.has(r.match_key)) stats.set(r.match_key, new Map());
    stats.get(r.match_key).set(r.team_id, r);
  }

  // Player minutes and xG per match: the squad layer.
  const players = new Map();
  for (const r of db
    .prepare(
      `select match_key, team_id, player_id, started, minutes, goals, assists, xg
       from player_match_stats`
    )
    .all()) {
    if (!players.has(r.match_key)) players.set(r.match_key, new Map());
    const byTeam = players.get(r.match_key);
    if (!byTeam.has(r.team_id)) byTeam.set(r.team_id, []);
    byTeam.get(r.team_id).push(r);
  }

  // Who was listed unavailable, and when that was knowable.
  const injuries = new Map();
  for (const r of db
    .prepare(
      `select match_key, team_id, player_id, status, kind, confidence
       from availability_snapshots where status in ('out','doubtful','suspended')`
    )
    .all()) {
    if (!injuries.has(r.match_key)) injuries.set(r.match_key, new Map());
    const byTeam = injuries.get(r.match_key);
    if (!byTeam.has(r.team_id)) byTeam.set(r.team_id, []);
    byTeam.get(r.team_id).push(r);
  }

  return { matches, goals, reds, yellows, mechs, stats, players, injuries };
}

// The goals script of one match: who led, who came back, who scored when.
function scriptOf(goalRows) {
  let sh = 0;
  let sa = 0;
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
  let first = null;
  let lastSide = null;
  let lastMinute = -99;
  const minutes = [];
  for (const g of goalRows || []) {
    const side = g.side === 'home' ? 'home' : g.side === 'away' ? 'away' : null;
    const m = num(g.minute);
    if (!side) continue;
    if (first === null) first = side;
    if (side === 'home') sh += 1;
    else sa += 1;
    if (sh > sa) homeLed = true;
    if (sa > sh) awayLed = true;
    if (side === 'home' && sh === sa && awayLed) homeEq = true;
    if (side === 'away' && sh === sa && homeLed) awayEq = true;
    if (isFin(m) && lastSide && lastSide !== side && m - lastMinute <= 15) {
      if (side === 'home') homeResp = true;
      else awayResp = true;
    }
    if (isFin(m)) {
      minutes.push(m);
      if (m <= 20) {
        if (side === 'home') homeEarly += 1;
        else awayEarly += 1;
      }
      if (m >= 76) {
        if (side === 'home') homeLate += 1;
        else awayLate += 1;
      }
      lastMinute = m;
    }
    lastSide = side;
  }
  return { homeLed, awayLed, homeEq, awayEq, homeResp, awayResp, homeLate, awayLate, homeEarly, awayEarly, first, minutes };
}

function emptyTeam(id) {
  return {
    id,
    n: 0,
    results: [], // rolling {date, pts, gf, ga, home}
    elo: 1500,
    lastDate: null,
    earlyFor: 0,
    earlyAgainst: 0,
    lateFor: 0,
    lateAgainst: 0,
    firstGoal: 0,
    scriptN: 0,
    led: 0,
    heldLead: 0,
    collapse: 0,
    equalised: 0,
    responded: 0,
    reds: 0,
    yellows: 0,
    mech: {},
    xgFor: [],
    xgAgainst: [],
    shots: [],
    shotsAgainst: [],
    possession: [],
    corners: [],
    bc: [],
    bcm: [],
    win: [],
    // player layer
    matches: [], // last 10: {starters:Set, subs:[], xg:Map, goals:Map, minutes:Map}
  };
}

const window = (arr, k = 10) => {
  const slice = arr.slice(-k);
  return slice.length >= 3 ? mean(slice) : null;
};

function teamFeatures(t) {
  const last10 = t.results.slice(-10);
  const last5 = t.results.slice(-5);
  const n10 = last10.length;
  const ppg10 = n10 >= 3 ? sum(last10.map((r) => r.pts)) / n10 : null;
  const ppg5 = last5.length >= 3 ? sum(last5.map((r) => r.pts)) / last5.length : null;
  const gf10 = n10 >= 3 ? sum(last10.map((r) => r.gf)) / n10 : null;
  const ga10 = n10 >= 3 ? sum(last10.map((r) => r.ga)) / n10 : null;
  const xgFor10 = window(t.xgFor);
  const xgAgainst10 = window(t.xgAgainst);
  const shots = window(t.shots);
  const shotsAgainst = window(t.shotsAgainst);
  const bc = window(t.bc);
  const bcm = window(t.bcm);
  const clean = n10 >= 3 ? last10.filter((r) => r.ga === 0).length / n10 : null;
  // Rates against the opponent actually faced: a 2-goal game against a defence
  // that concedes 0.7 a game is worth far more than the same against one that
  // concedes 2.2. Without this the model only ever learns the league average.
  const adjPairs = last10.filter((r) => isFin(r.oppGa) && isFin(r.oppGf));
  const adjAtt = adjPairs.length >= 3 ? mean(adjPairs.map((r) => r.gf / Math.max(r.oppGa, 0.35))) : null;
  const adjDef = adjPairs.length >= 3 ? mean(adjPairs.map((r) => r.ga / Math.max(r.oppGf, 0.35))) : null;
  const homeRows = last10.filter((r) => r.home);
  const awayRows = last10.filter((r) => !r.home);
  const homePpg = homeRows.length >= 3 ? sum(homeRows.map((r) => r.pts)) / homeRows.length : null;
  const awayPpg = awayRows.length >= 3 ? sum(awayRows.map((r) => r.pts)) / awayRows.length : null;
  const homeGf = homeRows.length >= 3 ? sum(homeRows.map((r) => r.gf)) / homeRows.length : null;
  const awayGf = awayRows.length >= 3 ? sum(awayRows.map((r) => r.gf)) / awayRows.length : null;
  const homeGa = homeRows.length >= 3 ? sum(homeRows.map((r) => r.ga)) / homeRows.length : null;
  const awayGa = awayRows.length >= 3 ? sum(awayRows.map((r) => r.ga)) / awayRows.length : null;
  const fts = n10 >= 3 ? last10.filter((r) => r.gf === 0).length / n10 : null;
  const scriptN = t.scriptN;
  const conversion = isFin(xgFor10) && xgFor10 > 0 && isFin(gf10) ? gf10 / xgFor10 : null;
  const leak = isFin(xgAgainst10) && xgAgainst10 > 0 && isFin(ga10) ? ga10 / xgAgainst10 : null;
  const bigChanceUse = isFin(bc) && bc >= 0.4 ? 1 - (bcm || 0) / bc : null;
  const restDays = t.lastDate ? dayGap(t.lastDate, t.nextDate || t.lastDate) : null;

  // Squad layer, all from the player's own stored minutes and xG.
  let starShare = null;
  let continuity = null;
  let depth = null;
  let benchGoals = null;
  if (t.matches.length >= 3) {
    const totals = new Map();
    const starts = new Map();
    const minutes = new Map();
    let teamXg = 0;
    let teamGoals = 0;
    let teamMinutes = 0;
    let bench = 0;
    for (const m of t.matches) {
      for (const [pid, xg] of m.xg) {
        totals.set(pid, (totals.get(pid) || 0) + (isFin(xg) ? xg : 0));
        teamXg += isFin(xg) ? xg : 0;
      }
      for (const [pid, min] of m.minutes || []) {
        minutes.set(pid, (minutes.get(pid) || 0) + min);
        teamMinutes += min;
      }
      for (const [pid, g] of m.goals) {
        teamGoals += g;
        if (!totals.has(pid)) totals.set(pid, 0);
      }
      for (const pid of m.starters) starts.set(pid, (starts.get(pid) || 0) + 1);
      for (const [pid, g] of m.goals) if (!m.starters.has(pid)) bench += g;
    }
    // Share of what the side relies on: xG when it exists, minutes otherwise.
    const basis = teamXg > 0 ? totals : minutes;
    const denominator = teamXg > 0 ? teamXg : teamMinutes;
    const ranked = [...basis.entries()].sort((a, b) => b[1] - a[1]);
    const top2 = sum(ranked.slice(0, 2).map((e) => e[1]));
    starShare = denominator > 0 ? clamp(top2 / denominator, 0, 1) : null;
    t.minutesShare = minutes;
    t.minutesTotal = teamMinutes;
    t.goalsTotal = teamGoals;
    depth = [...starts.values()].filter((c) => c >= 3).length;
    benchGoals = bench / t.matches.length;
    if (t.matches.length >= 2) {
      const a = t.matches[t.matches.length - 2].starters;
      const b = t.matches[t.matches.length - 1].starters;
      let both = 0;
      for (const pid of a) if (b.has(pid)) both += 1;
      continuity = a.size && b.size ? both / Math.max(a.size, b.size) : null;
    }
  }

  return {
    n: t.n,
    ppg5,
    ppg10,
    gf10,
    ga10,
    gd10: isFin(gf10) && isFin(ga10) ? gf10 - ga10 : null,
    adjAtt,
    adjDef,
    homePpg,
    awayPpg,
    homeGf,
    awayGf,
    homeGa,
    awayGa,
    points: n10 >= 3 ? sum(last10.map((r) => r.pts)) : null,
    position: t.position ?? null,
    elo: t.n >= 3 ? Math.round(t.elo) : null,
    restDays,
    congestion: t.results.length ? t.results.filter((r) => {
      const gap = dayGap(r.date, t.nextDate || t.lastDate);
      return gap !== null && gap >= 0 && gap <= 14;
    }).length : null,
    cleanSheets10: clean,
    fts10: fts,
    xgFor10,
    xgAgainst10,
    conversion,
    leak,
    shots,
    shotsAgainst,
    bigChanceUse,
    possession: window(t.possession),
    corners: window(t.corners),
    firstGoalRate: scriptN >= 8 ? t.firstGoal / scriptN : null,
    earlyScore: scriptN >= 8 ? t.earlyFor / scriptN : null,
    earlyConcede: scriptN >= 8 ? t.earlyAgainst / scriptN : null,
    lateScore: scriptN >= 8 ? t.lateFor / scriptN : null,
    lateConcede: scriptN >= 8 ? t.lateAgainst / scriptN : null,
    leadHold: t.led >= 4 ? t.heldLead / t.led : null,
    collapse: t.led >= 4 ? t.collapse / t.led : null,
    equalise: scriptN >= 8 ? t.equalised / scriptN : null,
    respond: scriptN >= 8 ? t.responded / scriptN : null,
    redRate: t.n >= 6 ? t.reds / t.n : null,
    yellowRate: t.n >= 6 ? t.yellows / t.n : null,
    errorRate: t.n >= 6 ? (t.mech.error || 0) / t.n : null,
    crossConcede: t.n >= 6 ? (t.mech.crossConcede || 0) / t.n : null,
    crossScore: t.n >= 6 ? (t.mech.crossScore || 0) / t.n : null,
    keeperPoor: t.n >= 6 ? (t.mech.keeperPoor || 0) / t.n : null,
    benchScore: t.n >= 6 ? (t.mech.benchScore || 0) / t.n : null,
    benchConcede: t.n >= 6 ? (t.mech.benchConcede || 0) / t.n : null,
    lowBlock: t.n >= 6 ? (t.mech.lowBlock || 0) / t.n : null,
    pinned: t.n >= 6 ? (t.mech.pinned || 0) / t.n : null,
    continuity,
    starShare,
    depth,
    injuryLoad: t.injuryLoad ?? null,
    injuryCount: t.injuryCount ?? null,
    benchGoals,
  };
}

function matchFeatures(home, away) {
  const h = teamFeatures(home);
  const a = teamFeatures(away);
  const d = {
    eloDiff: isFin(h.elo) && isFin(a.elo) ? h.elo - a.elo : null,
    posGap: isFin(h.position) && isFin(a.position) ? a.position - h.position : null,
    formGap: isFin(h.ppg5) && isFin(a.ppg5) ? h.ppg5 - a.ppg5 : null,
    restGap: isFin(h.restDays) && isFin(a.restDays) ? h.restDays - a.restDays : null,
    xgEdge: isFin(h.xgFor10) && isFin(a.xgFor10) ? h.xgFor10 - a.xgFor10 : null,
    h2hHome: null,
  };
  return { h, a, d };
}

// ------------------------------------------------------------------ the pass
//
// One chronological walk. For each match: build the features from what is known
// BEFORE kickoff, record them, then fold the match into the two team states.
// Nothing that happens in match i can reach the features of match i.
export function buildRows({ until = null } = {}) {
  const db = open();
  let corpus;
  try {
    corpus = loadCorpus(db);
  } finally {
    db.close();
  }
  const { matches, goals, reds, yellows, mechs, stats, players, injuries } = corpus;

  const teams = new Map();
  const getTeam = (id) => {
    if (!teams.has(id)) teams.set(id, emptyTeam(id));
    return teams.get(id);
  };
  const table = new Map(); // `${comp}|${season}` -> Map(teamId -> {pts, played})
  // League scoring means, accumulated causally: a match only ever sees the
  // leagues as they stood before it.
  const leagueTotals = new Map();
  const globalTotals = { hg: 0, ag: 0, n: 0 };
  const globalMean = { home: 1.45, away: 1.15 };

  const rows = [];
  for (const m of matches) {
    if (until && m.date > until) break;
    if (!m.homeId || !m.awayId) continue;

    const home = getTeam(m.homeId);
    const away = getTeam(m.awayId);
    home.nextDate = m.date;
    away.nextDate = m.date;

    // Table position from points already earned this season, never from later.
    const key = `${m.comp}|${m.season}`;
    if (!table.has(key)) table.set(key, new Map());
    const seasonTable = table.get(key);
    const rankOf = (id) => {
      const list = [...seasonTable.entries()]
        .filter(([, v]) => v.played >= 3)
        .sort((x, y) => y[1].pts - x[1].pts);
      const idx = list.findIndex(([tid]) => tid === id);
      return idx === -1 ? null : idx + 1;
    };
    home.position = rankOf(m.homeId);
    away.position = rankOf(m.awayId);

    // Availability: the snapshot is what was knowable at kickoff.
    const absentHome = injuries.get(m.key)?.get(m.homeId) || null;
    const absentAway = injuries.get(m.key)?.get(m.awayId) || null;
    // How much of the side's recent minutes are sitting in the unavailable list.
    const xg90 = (team, list) => {
      if (!list || !list.length) return null;
      teamFeatures(team); // fills minutesTotal/minutesShare
      const totals = team.minutesShare;
      const denominator = team.minutesTotal;
      if (!totals || !denominator) return null;
      let load = 0;
      for (const rec of list) load += totals.get(rec.player_id) || 0;
      return clamp(load / denominator, 0, 1);
    };
    home.injuryLoad = xg90(home, absentHome);
    home.injuryCount = absentHome ? absentHome.length : null;
    away.injuryLoad = xg90(away, absentAway);
    away.injuryCount = absentAway ? absentAway.length : null;

    const feats = matchFeatures(home, away);
    const leagueMean = leagueTotals.get(m.comp)?.n >= 20
      ? {
          home: leagueTotals.get(m.comp).hg / leagueTotals.get(m.comp).n,
          away: leagueTotals.get(m.comp).ag / leagueTotals.get(m.comp).n,
        }
      : globalMean;
    const base = baseRates(feats.h, feats.a, leagueMean);

    // Head to head, home side's record in the fixture, from earlier meetings only.
    const h2hKey = `${m.comp}|${[m.homeId, m.awayId].sort().join('|')}`;
    const h2h = (home.h2h && home.h2h.get(h2hKey)) || null;
    if (h2h && h2h.n >= 2) feats.d.h2hHome = h2h.homeWins / h2h.n;

    const fh = num(m.ftHome);
    const fa = num(m.ftAway);
    rows.push({
      key: m.key,
      date: m.date,
      league: m.comp,
      home: m.home,
      away: m.away,
      homeId: m.homeId,
      awayId: m.awayId,
      h: feats.h,
      a: feats.a,
      d: feats.d,
      base,
      truth: {
        fh,
        fa,
        outcome: fh > fa ? '1' : fh < fa ? 'X' : '2',
        total: fh + fa,
      },
    });

    // ------------------------------------------------------------ fold the match
    const script = scriptOf(goals.get(m.key));
    const red = reds.get(m.key) || { home: 0, away: 0 };
    const yellow = yellows.get(m.key) || { home: 0, away: 0 };
    const stat = stats.get(m.key);
    const squad = players.get(m.key);
    const mechList = mechs.get(m.key) || [];

    const fold = (team, side, opponent) => {
      const gf = side === 'home' ? fh : fa;
      const ga = side === 'home' ? fa : fh;
      team.n += 1;
      // What the opponent was conceding and scoring BEFORE this match: the only
      // fair yardstick for the goals just scored and conceded.
      team.results.push({
        date: m.date,
        pts: gf > ga ? 3 : gf === ga ? 1 : 0,
        gf,
        ga,
        home: side === 'home',
        oppGa: side === 'home' ? feats.a.ga10 : feats.h.ga10,
        oppGf: side === 'home' ? feats.a.gf10 : feats.h.gf10,
      });
      if (team.results.length > 20) team.results.shift();
      team.lastDate = m.date;

      const ownStat = stat?.get(side === 'home' ? m.homeId : m.awayId) || null;
      if (ownStat) {
        if (isFin(ownStat.xg)) {
          team.xgFor.push(ownStat.xg);
          team.xgAgainst.push(isFin(ownStat.xga) ? ownStat.xga : gf);
          if (team.xgFor.length > 20) team.xgFor.shift();
          if (team.xgAgainst.length > 20) team.xgAgainst.shift();
        }
        if (isFin(ownStat.shots)) {
          team.shots.push(ownStat.shots);
          if (isFin(ownStat.xga) && isFin(ownStat.shots)) team.shotsAgainst.push(ownStat.shots);
          if (isFin(ownStat.possession)) team.possession.push(ownStat.possession);
          if (isFin(ownStat.corners)) team.corners.push(ownStat.corners);
          if (isFin(ownStat.big_chances)) {
            team.bc.push(ownStat.big_chances);
            team.bcm.push(isFin(ownStat.big_chances_missed) ? ownStat.big_chances_missed : 0);
          }
          for (const arr of [team.shots, team.shotsAgainst, team.possession, team.corners, team.bc, team.bcm]) {
            if (arr.length > 20) arr.shift();
          }
        }
      }

      if (script.first === side) team.firstGoal += 1;
      team.scriptN += 1;
      if (side === 'home') {
        team.earlyFor += script.homeEarly;
        team.earlyAgainst += script.awayEarly;
        team.lateFor += script.homeLate;
        team.lateAgainst += script.awayLate;
        if (script.homeLed) {
          team.led += 1;
          if (gf > ga) team.heldLead += 1;
          else team.collapse += 1;
        }
        if (script.homeEq) team.equalised += 1;
        if (script.homeResp) team.responded += 1;
      } else {
        team.earlyFor += script.awayEarly;
        team.earlyAgainst += script.homeEarly;
        team.lateFor += script.awayLate;
        team.lateAgainst += script.homeLate;
        if (script.awayLed) {
          team.led += 1;
          if (ga > gf) team.heldLead += 1;
          else team.collapse += 1;
        }
        if (script.awayEq) team.equalised += 1;
        if (script.awayResp) team.responded += 1;
      }

      team.reds += side === 'home' ? red.home : red.away;
      team.yellows += side === 'home' ? yellow.home : yellow.away;
      for (const mech of mechList) {
        if (mech.teamId !== (side === 'home' ? m.homeId : m.awayId)) continue;
        team.mech[mech.bucket] = (team.mech[mech.bucket] || 0) + 1;
      }

      // Squad record for the next match: who started, who came on, who scored.
      const list = squad?.get(side === 'home' ? m.homeId : m.awayId) || [];
      if (list.length) {
        const starters = new Set();
        const xg = new Map();
        const goalsBy = new Map();
        for (const p of list) {
          if (p.started) starters.add(p.player_id);
          if (isFin(p.xg)) xg.set(p.player_id, (xg.get(p.player_id) || 0) + p.xg);
          if (p.goals) goalsBy.set(p.player_id, (goalsBy.get(p.player_id) || 0) + p.goals);
        }
        const minutes = new Map();
        for (const p of list) if (isFin(p.minutes)) minutes.set(p.player_id, (minutes.get(p.player_id) || 0) + p.minutes);
        team.matches.push({ starters, xg, goals: goalsBy, minutes });
        if (team.matches.length > 10) team.matches.shift();
      }

      // Elo, updated after the fact, home advantage as a constant 60 points.
      const expected = 1 / (1 + Math.pow(10, ((side === 'home' ? away.elo : home.elo) + 60 - team.elo) / 400));
      const score = gf > ga ? 1 : gf === ga ? 0.5 : 0;
      const k = gf - ga === 0 ? 16 : Math.abs(gf - ga) > 2 ? 28 : 22;
      team.elo += k * (score - expected);
      team.elo = clamp(team.elo, 800, 2600);

      // Points for the table.
      const entry = seasonTable.get(side === 'home' ? m.homeId : m.awayId) || { pts: 0, played: 0 };
      entry.pts += gf > ga ? 3 : gf === ga ? 1 : 0;
      entry.played += 1;
      seasonTable.set(side === 'home' ? m.homeId : m.awayId, entry);

      // Head-to-head tally, keyed by the pair on both sides.
      const pairKey = `${m.comp}|${[m.homeId, m.awayId].sort().join('|')}`;
      if (!team.h2h) team.h2h = new Map();
      const rec = team.h2h.get(pairKey) || { n: 0, homeWins: 0 };
      if (side === 'home') {
        rec.n += 1;
        if (gf > ga) rec.homeWins += 1;
      }
      team.h2h.set(pairKey, rec);
    };

    fold(home, 'home', away);
    fold(away, 'away', home);

    const lt = leagueTotals.get(m.comp) || { hg: 0, ag: 0, n: 0 };
    lt.hg += fh;
    lt.ag += fa;
    lt.n += 1;
    leagueTotals.set(m.comp, lt);
    globalTotals.hg += fh;
    globalTotals.ag += fa;
    globalTotals.n += 1;
    globalMean.home = globalTotals.hg / globalTotals.n;
    globalMean.away = globalTotals.ag / globalTotals.n;
  }

  const leagueMeans = new Map();
  for (const [comp, t] of leagueTotals) {
    if (t.n >= 20) leagueMeans.set(comp, { home: t.hg / t.n, away: t.ag / t.n });
  }
  return { rows, teams, leagueMeans, globalMean };
}

// A fixture that is not in the stored record still gets the same feature build:
// the two teams' state is wherever the causal pass left it.
export function liveRow(teams, fixture, resolved, leagueMeans = null, globalMean = null) {
  const home = teams.get(resolved.home);
  const away = teams.get(resolved.away);
  if (!home || !away) return null;
  home.nextDate = fixture.date;
  away.nextDate = fixture.date;
  home.injuryLoad = null;
  home.injuryCount = null;
  away.injuryLoad = null;
  away.injuryCount = null;
  const feats = matchFeatures(home, away);
  const leagueMean = leagueMeans?.get(fixture.league) || globalMean || { home: 1.45, away: 1.15 };
  const base = baseRates(feats.h, feats.a, leagueMean);
  const pairKey = `${fixture.league || ''}|${[resolved.home, resolved.away].sort().join('|')}`;
  const h2h = home.h2h?.get(pairKey) || null;
  if (h2h && h2h.n >= 2) feats.d.h2hHome = h2h.homeWins / h2h.n;
  return {
    key: fixture.key,
    date: fixture.date,
    league: fixture.league,
    home: fixture.home,
    away: fixture.away,
    h: feats.h,
    a: feats.a,
    d: feats.d,
    base,
    truth: null,
  };
}

// ------------------------------------------------------------- scoreline maths
const MAXG = 8;
const pmfCache = new Map();
function pmf(lambda) {
  const key = Math.round(clamp(lambda, 0.02, 6) * 100);
  if (pmfCache.has(key)) return pmfCache.get(key);
  const l = key / 100;
  const out = new Float64Array(MAXG + 1);
  let term = Math.exp(-l);
  out[0] = term;
  for (let k = 1; k <= MAXG; k += 1) {
    term = (term * l) / k;
    out[k] = term;
  }
  pmfCache.set(key, out);
  return out;
}

/** Full scoreline matrix (home 0..8 x away 0..8) for two goal rates. */
export function scoreMatrix(lh, la) {
  const ph = pmf(lh);
  const pa = pmf(la);
  const m = new Float64Array((MAXG + 1) * (MAXG + 1));
  for (let i = 0; i <= MAXG; i += 1) {
    for (let j = 0; j <= MAXG; j += 1) {
      m[i * (MAXG + 1) + j] = ph[i] * pa[j];
    }
  }
  return m;
}

export function marketsOf(matrix) {
  let p1 = 0;
  let pX = 0;
  let p2 = 0;
  let over15 = 0;
  let over25 = 0;
  let over35 = 0;
  let bttsYes = 0;
  const exact = new Map();
  let totalMean = 0;
  for (let i = 0; i <= MAXG; i += 1) {
    for (let j = 0; j <= MAXG; j += 1) {
      const p = matrix[i * (MAXG + 1) + j];
      if (p === 0) continue;
      const t = i + j;
      totalMean += p * t;
      if (i > j) p1 += p;
      else if (i === j) pX += p;
      else p2 += p;
      if (t > 1.5) over15 += p;
      if (t > 2.5) over25 += p;
      if (t > 3.5) over35 += p;
      if (i > 0 && j > 0) bttsYes += p;
      const label = `${i}-${j}`;
      exact.set(label, (exact.get(label) || 0) + p);
    }
  }
  const norm = p1 + pX + p2 || 1;
  const topScores = [...exact.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6);
  return {
    p1: p1 / norm,
    pX: pX / norm,
    p2: p2 / norm,
    over15,
    over25,
    over35,
    bttsYes,
    exact,
    topScores,
    totalMean,
  };
}

// ------------------------------------------------------------- expert fitting

/** Standardise on the training rows only, then fit a Poisson goal model. */
export function fitPoisson(rows, fields, { epochs = 300, lr = 0.8, l2 = 3e-4 } = {}) {
  const usable = [];
  for (const row of rows) {
    const x = fields.map((f) => field(row, f));
    if (x.some((v) => !isFin(v))) continue;
    usable.push({
      x,
      yh: row.truth.fh,
      ya: row.truth.fa,
      // The base goal rates are the starting point; the fit learns only the
      // adjustment on top of them. Without this offset the model collapsed to
      // the league average and every scoreline came out 1-1.
      oh: Math.log(clamp(Number(row.base?.lh) || 1.4, 0.2, 5)),
      oa: Math.log(clamp(Number(row.base?.la) || 1.1, 0.2, 5)),
    });
  }
  if (usable.length < 200) return null;

  const d = fields.length;
  const meanV = new Array(d).fill(0);
  const stdV = new Array(d).fill(0);
  for (const r of usable) for (let j = 0; j < d; j += 1) meanV[j] += r.x[j];
  for (let j = 0; j < d; j += 1) meanV[j] /= usable.length;
  for (const r of usable) for (let j = 0; j < d; j += 1) stdV[j] += (r.x[j] - meanV[j]) ** 2;
  for (let j = 0; j < d; j += 1) stdV[j] = Math.sqrt(stdV[j] / usable.length) || 1;

  const X = usable.map((r) => r.x.map((v, j) => (v - meanV[j]) / stdV[j]));
  const yH = usable.map((r) => r.yh);
  const yA = usable.map((r) => r.ya);
  const offsetsH = usable.map((r) => r.oh);
  const offsetsA = usable.map((r) => r.oa);

  const fit = (y, offsets) => {
    const w = new Float64Array(d);
    let b = 0;
    const v = new Float64Array(d);
    let vb = 0;
    const mom = 0.9;
    for (let e = 0; e < epochs; e += 1) {
      const g = new Float64Array(d);
      let gb = 0;
      for (let i = 0; i < X.length; i += 1) {
        const x = X[i];
        let z = b + offsets[i];
        for (let j = 0; j < d; j += 1) z += w[j] * x[j];
        const lambda = Math.exp(clamp(z, -3.5, 2.4));
        const err = lambda - y[i];
        gb += err;
        for (let j = 0; j < d; j += 1) g[j] += err * x[j];
      }
      const scale = lr / X.length;
      for (let j = 0; j < d; j += 1) {
        const grad = g[j] * scale + l2 * w[j];
        v[j] = mom * v[j] - grad;
        w[j] += v[j];
      }
      const gradB = gb * scale;
      vb = mom * vb - gradB;
      b += vb;
    }
    return { w: Array.from(w), b };
  };

  return {
    fields,
    mean: meanV,
    std: stdV,
    home: fit(yH, offsetsH),
    away: fit(yA, offsetsA),
    rows: usable.length,
  };
}

function predictExpert(expert, row) {
  const x = expert.fields.map((f) => field(row, f));
  if (x.some((v) => !isFin(v))) return null;
  const z = x.map((v, j) => (v - expert.mean[j]) / expert.std[j]);
  // The base goal rates for this fixture, then the expert's adjustment on top.
  const baseH = Math.log(clamp(Number(row.base?.lh) || 1.4, 0.2, 5));
  const baseA = Math.log(clamp(Number(row.base?.la) || 1.1, 0.2, 5));
  const lin = (m, offset) => {
    let z0 = offset + m.b;
    for (let j = 0; j < z.length; j += 1) z0 += m.w[j] * z[j];
    return Math.exp(clamp(z0, -3.5, 2.4));
  };
  const lh = lin(expert.home, baseH);
  const la = lin(expert.away, baseA);
  const matrix = scoreMatrix(lh, la);
  return { lh, la, matrix, markets: marketsOf(matrix) };
}

const MARKET_KEYS = ['p1', 'pX', 'p2', 'over25', 'bttsYes'];

function logLossOf(markets, truth) {
  let n = 0;
  let loss = 0;
  const add = (p, hit) => {
    if (!isFin(p)) return;
    n += 1;
    loss -= Math.log(Math.max(hit ? p : 1 - p, 1e-9));
  };
  add(markets.p1, truth.outcome === '1');
  add(markets.pX, truth.outcome === 'X');
  add(markets.p2, truth.outcome === '2');
  add(markets.over25, truth.total > 2.5);
  add(markets.bttsYes, truth.fh > 0 && truth.fa > 0);
  return { n, loss };
}

/**
 * Train the whole ensemble: every expert on the training slice, weights from the
 * validation slice only, so no test row decides how much an expert counts.
 */
export function trainEnsemble(rows, { splitAt } = {}) {
  const cut = splitAt ?? Math.floor(rows.length * 0.7);
  const trainRows = rows.slice(0, cut);
  const valRows = rows.slice(cut);

  const fitted = [];
  for (const spec of EXPERTS) {
    const model = fitPoisson(trainRows, spec.fields);
    if (!model) continue;
    let loss = 0;
    let n = 0;
    let correct = 0;
    let scored = 0;
    for (const row of valRows) {
      const p = predictExpert(model, row);
      if (!p) continue;
      const ll = logLossOf(p.markets, row.truth);
      loss += ll.loss;
      n += ll.n;
      scored += 1;
      const best = p.markets.p1 >= p.markets.pX && p.markets.p1 >= p.markets.p2 ? '1' : p.markets.pX >= p.markets.p2 ? 'X' : '2';
      if (best === row.truth.outcome) correct += 1;
    }
    fitted.push({
      ...spec,
      fields: model.fields,
      mean: model.mean,
      std: model.std,
      home: model.home,
      away: model.away,
      rows: model.rows,
      validation: {
        matches: scored,
        logLoss: n ? loss / n : null,
        accuracy: scored ? correct / scored : null,
      },
    });
  }

  // Weights are relative skill on the validation slice: exp(-gap) against the
  // best expert, floored so a weak but non-zero expert still gets a say.
  const losses = fitted.map((f) => f.validation.logLoss).filter(isFin);
  const bestLoss = losses.length ? Math.min(...losses) : null;
  for (const f of fitted) {
    const ll = f.validation.logLoss;
    f.weight = isFin(ll) && isFin(bestLoss) ? Math.exp(-4 * (ll - bestLoss)) : 0.05;
  }
  const totalW = sum(fitted.map((f) => f.weight)) || 1;
  for (const f of fitted) f.weight /= totalW;

  return { experts: fitted, cut, trainRows: trainRows.length, valRows: valRows.length };
}

const logit = (p) => Math.log(clamp(p, 1e-6, 1 - 1e-6) / (1 - clamp(p, 1e-6, 1 - 1e-6)));
const sigmoid = (z) => 1 / (1 + Math.exp(-z));

/** Apply the stored calibration to a raw market read. */
export function applyCalibration(markets, cal) {
  if (!cal) return markets;
  const o = cal.offsets || [0, 0, 0];
  const p1 = markets.p1 * Math.exp(o[0]);
  const pX = markets.pX * Math.exp(o[1]);
  const p2 = markets.p2 * Math.exp(o[2]);
  const norm = p1 + pX + p2 || 1;
  const bin = (p, cfg) => (cfg ? sigmoid(cfg.s * logit(p) + cfg.b) : p);
  return {
    ...markets,
    p1: p1 / norm,
    pX: pX / norm,
    p2: p2 / norm,
    over25: bin(markets.over25, cal.over25),
    bttsYes: bin(markets.bttsYes, cal.bttsYes),
  };
}

/**
 * Calibrate the mixture on held-out rows: class offsets for 1X2 (a Poisson mixture
 * is systematically shy about home wins) and a Platt fit for the two binary heads.
 * Nothing here can see the test slice; it is always fitted on validation.
 */
export function calibrateEnsemble(rows, model) {
  const raw = { ...model, calibration: null };
  const samples = [];
  for (const row of rows) {
    const sim = simulate(raw, row);
    if (!sim) continue;
    samples.push({ m: sim.markets, truth: row.truth });
  }
  if (samples.length < 200) return null;

  // Fit by log loss, not by accuracy: choosing offsets to maximise hit rate is
  // what turns a shy draw probability into a fake 20% edge on every draw.
  let best = { accuracy: -1, logLoss: Infinity, offsets: [0, 0, 0] };
  // Wide enough to correct a systematic draw deficit, which is what a Poisson
  // scoreline model produces: independence under-states 0-0/1-1 draws.
  for (let a = -0.9; a <= 0.901; a += 0.05) {
    for (let b = -0.9; b <= 0.901; b += 0.05) {
      const o = [a, b, -(a + b)];
      let correct = 0;
      let ll = 0;
      for (const s of samples) {
        const p = [s.m.p1 * Math.exp(o[0]), s.m.pX * Math.exp(o[1]), s.m.p2 * Math.exp(o[2])];
        const t = p[0] + p[1] + p[2] || 1;
        p[0] /= t; p[1] /= t; p[2] /= t;
        const idx = s.truth.outcome === '1' ? 0 : s.truth.outcome === 'X' ? 1 : 2;
        let arg = 0;
        if (p[1] > p[arg]) arg = 1;
        if (p[2] > p[arg]) arg = 2;
        if (arg === idx) correct += 1;
        ll -= Math.log(Math.max(p[idx], 1e-9));
      }
      const accuracy = correct / samples.length;
      const logLoss = ll / samples.length;
      if (logLoss < best.logLoss) {
        best = { accuracy, logLoss, offsets: o };
      }
    }
  }

  const fitBinary = (probOf, hitOf) => {
    let top = { s: 1, b: 0, logLoss: Infinity, accuracy: 0 };
    for (let s = 0.5; s <= 1.81; s += 0.1) {
      for (let b = -0.2; b <= 0.201; b += 0.05) {
        let ll = 0;
        let correct = 0;
        for (const sample of samples) {
          const p = sigmoid(s * logit(probOf(sample.m)) + b);
          const hit = hitOf(sample.truth);
          ll -= Math.log(Math.max(hit ? p : 1 - p, 1e-9));
          if ((p >= 0.5) === hit) correct += 1;
        }
        ll /= samples.length;
        if (ll < top.logLoss) top = { s, b, logLoss: ll, accuracy: correct / samples.length };
      }
    }
    return { s: Number(top.s.toFixed(2)), b: Number(top.b.toFixed(2)), logLoss: top.logLoss, accuracy: top.accuracy };
  };

  const over25 = fitBinary((m) => m.over25, (t) => t.total > 2.5);
  const bttsYes = fitBinary((m) => m.bttsYes, (t) => t.fh > 0 && t.fa > 0);
  return {
    offsets: best.offsets.map((v) => Number(v.toFixed(3))),
    oneXtwo: { accuracy: best.accuracy, logLoss: best.logLoss },
    over25,
    bttsYes,
    rows: samples.length,
  };
}

/** Weighted mixture of all experts that can vote on this row. */
export function simulate(model, row) {
  const parts = [];
  for (const expert of model.experts) {
    const p = predictExpert(expert, row);
    if (!p) continue;
    parts.push({ expert, ...p });
  }
  if (!parts.length) return null;

  const totalW = sum(parts.map((p) => p.expert.weight)) || 1;
  const matrix = new Float64Array((MAXG + 1) * (MAXG + 1));
  for (const p of parts) {
    const w = p.expert.weight / totalW;
    for (let i = 0; i < matrix.length; i += 1) matrix[i] += p.matrix[i] * w;
  }
  const markets = applyCalibration(marketsOf(matrix), model.calibration);

  // The vote: each expert names its own winner per market.
  const votes = {};
  const tally = (name, pick, weight) => {
    if (!votes[name]) votes[name] = new Map();
    votes[name].set(pick, (votes[name].get(pick) || 0) + weight);
  };
  for (const p of parts) {
    const m = p.markets;
    const w = p.expert.weight;
    tally('1x2', m.p1 >= m.pX && m.p1 >= m.p2 ? '1' : m.pX >= m.p2 ? 'X' : '2', w);
    tally('ou25', m.over25 >= 0.5 ? 'over' : 'under', w);
    tally('btts', m.bttsYes >= 0.5 ? 'yes' : 'no', w);
    tally('score', m.topScores[0][0].replace('-', ':'), w);
  }
  const voted = {};
  for (const [name, map] of Object.entries(votes)) {
    const sorted = [...map.entries()].sort((a, b) => b[1] - a[1]);
    voted[name] = {
      pick: sorted[0][0],
      share: sorted[0][1] / (sum(sorted.map((s) => s[1])) || 1),
      tally: sorted.map(([k, v]) => ({ pick: k, share: v / (sum(sorted.map((s) => s[1])) || 1) })),
    };
  }

  // Execution agreement: the pitch-side experts alone (tempo, resilience,
  // mechanism, discipline, squad) have to back the selection. This is the
  // "reality execution" gate, and it is measured, not declared.
  const executionIds = new Set(['tempo', 'resilience', 'mechanism', 'discipline', 'squad']);
  const executionParts = parts.filter((p) => executionIds.has(p.expert.id));

  return {
    matrix,
    markets,
    parts: parts.map((p) => ({
      id: p.expert.id,
      name: p.expert.name,
      weight: p.expert.weight / totalW,
      lh: p.lh,
      la: p.la,
      p1: p.markets.p1,
      pX: p.markets.pX,
      p2: p.markets.p2,
      over25: p.markets.over25,
      bttsYes: p.markets.bttsYes,
      score: p.markets.topScores[0][0].replace('-', ':'),
    })),
    voted,
    abstained: EXPERTS.filter((e) => !parts.some((p) => p.expert.id === e.id)).map((e) => e.id),
    execution: executionParts.map((p) => ({
      id: p.expert.id,
      weight: p.expert.weight / totalW,
      p1: p.markets.p1,
      pX: p.markets.pX,
      p2: p.markets.p2,
      over25: p.markets.over25,
      bttsYes: p.markets.bttsYes,
    })),
  };
}

/** How strongly the pitch-side experts back this exact selection, 0..1. */
export function executionAgreement(sim, market, selection) {
  if (!sim || !sim.execution.length) return null;
  const score = (p) => {
    if (market === '1x2') return selection === '1' ? p.p1 : selection === 'X' ? p.pX : p.p2;
    if (market === 'ou25') return selection === 'over' ? p.over25 : 1 - p.over25;
    if (market === 'btts') return selection === 'yes' ? p.bttsYes : 1 - p.bttsYes;
    return null;
  };
  const total = sum(sim.execution.map((p) => p.weight)) || 1;
  let agree = 0;
  for (const p of sim.execution) {
    const s = score(p);
    if (isFin(s)) agree += p.weight * s;
  }
  return clamp(agree / total, 0, 1);
}

export function loadModel(path = 'data/ensemble-model.json') {
  return JSON.parse(readFileSync(path, 'utf8'));
}

// ------------------------------------------------------------- priced picks
//
// The card is allowed to read prices at this point only: to decide whether a
// selection the ensemble already likes is being offered at a price worth taking,
// and to prove afterwards what it returned. The model never sees a price.
//
// One price per stored line, so only the sides the record actually prices can be
// picked on. Everything else (unders, both-to-score no, correct score) is still
// simulated and shown, but it cannot be claimed as a priced pick.
export const PRICED = [
  { market: '1x2', selection: '1', label: 'Home win', price: (o) => o.home, prob: (m) => m.p1, hit: (t) => t.outcome === '1' },
  { market: '1x2', selection: 'X', label: 'Draw', price: (o) => o.draw, prob: (m) => m.pX, hit: (t) => t.outcome === 'X' },
  { market: '1x2', selection: '2', label: 'Away win', price: (o) => o.away, prob: (m) => m.p2, hit: (t) => t.outcome === '2' },
  { market: 'ou15', selection: 'over', label: 'Over 1.5 goals', price: (o) => o.over15, prob: (m) => m.over15, hit: (t) => t.total > 1.5 },
  { market: 'ou25', selection: 'over', label: 'Over 2.5 goals', price: (o) => o.over25, prob: (m) => m.over25, hit: (t) => t.total > 2.5 },
  { market: 'ou35', selection: 'over', label: 'Over 3.5 goals', price: (o) => o.over35, prob: (m) => m.over35, hit: (t) => t.total > 3.5 },
  { market: 'btts', selection: 'yes', label: 'Both teams score', price: (o) => o.btts, prob: (m) => m.bttsYes, hit: (t) => t.fh > 0 && t.fa > 0 },
];

/**
 * Every priced side of one fixture the ensemble would take at this edge.
 * `edge` is model probability minus what the price implies; a positive edge is
 * the only reason a price is read at all.
 */
/**
 * The bookmaker's margin on the 1X2 line, as a share of the overround. A price
 * implies 1/price, and the three of them sum to more than one; that extra is the
 * house's cut, not a probability. Comparing a model against the raw 1/price
 * makes every longshot look like value, so the cut is removed first.
 */
export function marketMargin(odds) {
  const prices = [odds.home, odds.draw, odds.away].map(Number).filter((p) => Number.isFinite(p) && p > 1);
  if (prices.length < 3) return 0;
  const total = prices.reduce((s, p) => s + 1 / p, 0);
  return clamp(total - 1, 0, 0.3);
}

export function pricedCandidates(row, sim, odds) {
  if (!sim || !odds) return [];
  const margin = marketMargin(odds);
  const out = [];
  for (const spec of PRICED) {
    const price = Number(spec.price(odds));
    const prob = spec.prob(sim.markets);
    if (!Number.isFinite(price) || price <= 1 || !Number.isFinite(prob)) continue;
    const fair = (1 / price) * (1 - margin);
    out.push({
      key: row.key,
      date: row.date,
      home: row.home,
      away: row.away,
      league: row.league,
      market: spec.market,
      selection: spec.selection,
      label: spec.label,
      price,
      prob,
      implied: 1 / price,
      fair,
      edge: prob - fair,
      margin,
      execution: executionAgreement(sim, spec.market, spec.selection),
      total: sim.markets.totalMean,
      score: sim.markets.topScores[0][0].replace('-', ':'),
      scoreProb: sim.markets.topScores[0][1],
      hit: row.truth ? spec.hit(row.truth) : null,
    });
  }
  return out;
}

/**
 * Compose one date's card: strongest edge first, at most one selection per
 * fixture and a cap per market so the card cannot become the same opinion told
 * twenty times. Between ten and twenty is the target; a short card is reported
 * as short, never padded.
 */
export function composeCard(candidates, { max = 20, min = 10, perFixture = 1, perMarket = 6 } = {}) {
  const sorted = [...candidates].sort((a, b) => b.edge - a.edge || b.prob - a.prob);
  const fixtures = new Map();
  const markets = new Map();
  const picks = [];
  let dropped = 0;
  for (const c of sorted) {
    const fx = fixtures.get(c.key) || 0;
    const mk = markets.get(`${c.market}:${c.selection}`) || 0;
    if (fx >= perFixture || mk >= perMarket) {
      dropped += 1;
      continue;
    }
    fixtures.set(c.key, fx + 1);
    markets.set(`${c.market}:${c.selection}`, mk + 1);
    picks.push(c);
    if (picks.length >= max) break;
  }
  return { picks, dropped, short: picks.length < min };
}
