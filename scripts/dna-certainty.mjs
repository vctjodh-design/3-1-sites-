// FOOTBALL DNA — certainty audit.
//
// The question this answers, on the whole stored corpus rather than a hand-picked
// date: is there any prematch signature that makes an outcome effectively
// certain, and when it fails, is there something the other side actually did to
// stop it?
//
// Three passes:
//
//   1. RELIABILITY. Every ready match is bucketed by the projection's own
//      probability for each selection. This says what the layer actually returns
//      on 29,800 matches: whether the top bucket is 70%, 90% or 99%.
//
//   2. CELL SEARCH. For every selection, a grid of prematch / tactical /
//      execution conditions is intersected and the strongest cells are reported
//      with their sample size. Nothing here reads odds, prices or market
//      movement; every condition is built from the two sides' stored matches.
//
//   3. NO WAY OUT. Inside the strongest cells, matches are split by how much the
//      opponent could actually do about it (defensive resistance and counter
//      threat, both read before kickoff). If the outcome were truly
//      unstoppable, that split would not move the hit rate. If it does move, the
//      escape route is the thing the pick has to rule out.
//
//   node scripts/dna-certainty.mjs
//   node scripts/dna-certainty.mjs --min 200 --top 6
//   node scripts/dna-certainty.mjs --forensics 25

import Database from 'better-sqlite3';
import { buildDnaEngine, executionFor } from '../lib/dna.js';
import { wilsonLower } from '../lib/marketMath.js';

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? Number(process.argv[i + 1]) : fallback;
};
const MIN_N = arg('min', 200);
const TOP = arg('top', 5);
const FORENSICS = arg('forensics', 20);

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const fin = (v) => typeof v === 'number' && Number.isFinite(v);
const up = (v, lo, hi) => (fin(v) ? clamp((v - lo) / (hi - lo), 0, 1) : null);
const down = (v, lo, hi) => (fin(v) ? 1 - clamp((v - lo) / (hi - lo), 0, 1) : null);
const mean = (list) => {
  const v = list.filter(fin);
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
};

function tail(lambda, k) {
  if (!fin(lambda) || lambda <= 0) return null;
  let cdf = 0;
  let term = Math.exp(-lambda);
  for (let i = 0; i < k; i += 1) {
    if (i > 0) term *= lambda / i;
    cdf += term;
  }
  return clamp(1 - cdf, 0, 1);
}

// --------------------------------------------------------------- the selections
const PICKS = [
  { id: '1x2|1', market: '1x2', selection: '1', kind: 'side', side: 'home', p: (v) => v.mkt.p1 },
  { id: '1x2|2', market: '1x2', selection: '2', kind: 'side', side: 'away', p: (v) => v.mkt.p2 },
  { id: '1x2|X', market: '1x2', selection: 'X', kind: 'draw', p: (v) => v.mkt.pX },
  { id: 'ou25|over', market: 'ou25', selection: 'over', kind: 'over', p: (v) => v.mkt.over25 },
  { id: 'ou25|under', market: 'ou25', selection: 'under', kind: 'under', p: (v) => 1 - v.mkt.over25 },
  { id: 'ou15|over', market: 'ou15', selection: 'over', kind: 'over', p: (v) => v.mkt.over15 },
  { id: 'ou15|under', market: 'ou15', selection: 'under', kind: 'under', p: (v) => 1 - v.mkt.over15 },
  { id: 'ou35|over', market: 'ou35', selection: 'over', kind: 'over', p: (v) => v.mkt.over35 },
  { id: 'ou35|under', market: 'ou35', selection: 'under', kind: 'under', p: (v) => 1 - v.mkt.over35 },
  { id: 'btts|yes', market: 'btts', selection: 'yes', kind: 'over', p: (v) => v.mkt.bttsYes },
  { id: 'btts|no', market: 'btts', selection: 'no', kind: 'under', p: (v) => 1 - v.mkt.bttsYes },
  { id: 'home_ou15|over', market: 'home_ou15', selection: 'over', kind: 'over', side: 'home', p: (v) => tail(v.lh, 2) },
  { id: 'home_ou25|over', market: 'home_ou25', selection: 'over', kind: 'over', side: 'home', p: (v) => tail(v.lh, 3) },
  { id: 'away_ou15|over', market: 'away_ou15', selection: 'over', kind: 'over', side: 'away', p: (v) => tail(v.la, 2) },
  { id: 'away_ou25|over', market: 'away_ou25', selection: 'over', kind: 'over', side: 'away', p: (v) => tail(v.la, 3) },
];

// How much the opposition can do about it. Both readings are prematch only: a
// side's own stored record, never this match.
function defSolid(d) {
  return mean([
    down(d.leak, 0.75, 1.4),
    down(d.keeperPoor, 0, 0.35),
    up(d.lowBlock, 0, 0.25),
    down(d.concedeDelta, -0.4, 0.5),
  ]);
}
function counter(d) {
  return mean([
    up(d.conversion, 0.75, 1.45),
    up(d.finishDelta, -0.4, 0.45),
    up(d.lateScore, 0, 0.35),
    up(d.crossScore, 0, 0.3),
  ]);
}
function escapeFor(pick, v) {
  if (pick.kind === 'side') {
    const d = pick.side === 'home' ? v.away : v.home;
    return Math.max(defSolid(d) ?? 0, (counter(d) ?? 0) * 0.9);
  }
  if (pick.kind === 'over') return mean([defSolid(v.home), defSolid(v.away)]);
  if (pick.kind === 'under') return mean([counter(v.home), counter(v.away)]);
  return mean([defSolid(v.home), defSolid(v.away), counter(v.home), counter(v.away)]);
}

// --------------------------------------------------------------- build the data
const e = buildDnaEngine();
const N = e.N;
const split = Math.floor(N * 0.7);
console.error(`[certainty] corpus ${N} matches, holdout from ${String(e.views[split].key).slice(0, 10)}`);

const exec = new Map();
for (const pick of PICKS) {
  const arr = new Float32Array(N).fill(NaN);
  for (let i = 0; i < N; i += 1) {
    const v = e.views[i];
    if (!v.ready) continue;
    const x = executionFor(v, pick.market, pick.selection, e.execScale);
    if (Number.isFinite(x.score)) arr[i] = x.score;
  }
  exec.set(pick.id, arr);
}

const escape = new Map();
for (const pick of PICKS) {
  const arr = new Float32Array(N).fill(NaN);
  for (let i = 0; i < N; i += 1) {
    const v = e.views[i];
    if (!v.ready) continue;
    const s = escapeFor(pick, v);
    if (fin(s)) arr[i] = s;
  }
  escape.set(pick.id, arr);
}

const graded = (i, market, selection) => {
  const t = e.truths[i];
  if (!t) return null;
  const actual = t[market];
  if (actual === null || actual === undefined || actual === 'unknown') return null;
  return actual === selection;
};

function tally(indices, pick) {
  let n = 0;
  let hits = 0;
  for (const i of indices) {
    const g = graded(i, pick.market, pick.selection);
    if (g === null) continue;
    n += 1;
    if (g) hits += 1;
  }
  return { n, hits, rate: n ? hits / n : null, low: n ? wilsonLower(hits, n) : null };
}

// ------------------------------------------------------------------- 1. reliability
const BUCKETS = [0.35, 0.45, 0.5, 0.6, 0.7, 0.8, 0.9, 0.95, 1.01];
const reliability = [];
for (const pick of PICKS) {
  const cells = BUCKETS.slice(0, -1).map((from, k) => {
    const to = BUCKETS[k + 1];
    const idx = [];
    for (let i = 0; i < N; i += 1) {
      const v = e.views[i];
      if (!v.ready) continue;
      const p = pick.p(v);
      if (!fin(p) || p < from || p >= to) continue;
      idx.push(i);
    }
    const t = tally(idx, pick);
    return { from, to, ...t };
  });
  const all = [];
  for (let i = 0; i < N; i += 1) if (e.views[i].ready) all.push(i);
  reliability.push({ ...pick, overall: tally(all, pick), cells: cells.filter((c) => c.n > 0) });
}

// -------------------------------------------------------------- 2. cell search
// Each condition is prematch or a layer reading of the two sides. No odds.
const CONDITIONS = (pick) => {
  const list = [];
  for (const t of [0.55, 0.6, 0.65, 0.7, 0.75, 0.8, 0.85, 0.9]) {
    list.push({ id: `p>=${t}`, tag: 'projection', f: (v) => (pick.p(v) ?? -1) >= t });
  }
  const side = pick.kind === 'side' ? (pick.side === 'home' ? 'home' : 'away') : null;
  const opp = side ? (side === 'home' ? 'away' : 'home') : null;
  if (side) {
    for (const t of [3, 5, 7]) {
      list.push({
        id: `shotEdge>=${t}`,
        tag: 'tactical',
        f: (v) => (side === 'home' ? v.shotEdge : fin(v.shotEdge) ? -v.shotEdge : null) >= t,
      });
    }
    for (const t of [0.9, 1.1, 1.3]) {
      list.push({
        id: `oppLeak>=${t}`,
        tag: 'opponent',
        f: (v) => fin(v[opp].leak) && v[opp].leak >= t,
      });
    }
    for (const t of [0.1, 0.2]) {
      list.push({
        id: `oppKeeperPoor>=${t}`,
        tag: 'opponent',
        f: (v) => fin(v[opp].keeperPoor) && v[opp].keeperPoor >= t,
      });
    }
  } else {
    for (const t of [2.8, 3.1, 3.4, 3.7]) {
      list.push({ id: `total>=${t}`, tag: 'projection', f: (v) => v.projectedTotal >= t });
      list.push({ id: `total<=${t}`, tag: 'projection', f: (v) => v.projectedTotal <= t });
    }
    for (const t of [0.9, 1.05, 1.2]) {
      list.push({
        id: `bothLeak>=${t}`,
        tag: 'opponent',
        f: (v) => (v.home.leak ?? 9) >= t && (v.away.leak ?? 9) >= t,
      });
      list.push({
        id: `bothTight<=${t}`,
        tag: 'opponent',
        f: (v) => (v.home.leak ?? 9) <= t && (v.away.leak ?? 9) <= t,
      });
    }
    for (const t of [0.3, 0.45]) {
      list.push({
        id: `bothSolid>=${t}`,
        tag: 'execution',
        f: (v) => (v.home.solid ?? -1) >= t && (v.away.solid ?? -1) >= t,
      });
      list.push({
        id: `bothWaste>=${t}`,
        tag: 'execution',
        f: (v) => (v.home.waste ?? -1) >= t && (v.away.waste ?? -1) >= t,
      });
    }
  }
  for (const t of [0.5, 0.6, 0.7]) {
    list.push({ id: `exec>=${t}`, tag: 'execution', f: (v, i) => (exec.get(pick.id)[i] ?? -1) >= t });
  }
  for (const t of [0.35, 0.5]) {
    list.push({ id: `escape<=${t}`, tag: 'no-way-out', f: (v, i) => (escape.get(pick.id)[i] ?? 9) <= t });
  }
  return list;
};

function scan(indices, pick) {
  const conds = CONDITIONS(pick);
  const rows = [];
  for (let a = 0; a < conds.length; a += 1) {
    const solo = tally(
      indices.filter((i) => conds[a].f(e.views[i], i)),
      pick
    );
    if (solo.n >= 40) {
      rows.push({
        conditions: [conds[a].id],
        tags: [conds[a].tag],
        ...solo,
      });
    }
    for (let b = a + 1; b < conds.length; b += 1) {
      if (conds[a].tag === conds[b].tag && conds[a].tag !== 'execution') continue;
      const pair = tally(
        indices.filter((i) => conds[a].f(e.views[i], i) && conds[b].f(e.views[i], i)),
        pick
      );
      if (pair.n >= 40) {
        rows.push({
          conditions: [conds[a].id, conds[b].id],
          tags: [conds[a].tag, conds[b].tag],
          ...pair,
        });
      }
    }
  }
  return rows;
}

const allIdx = [];
for (let i = 0; i < N; i += 1) if (e.views[i].ready) allIdx.push(i);
const holdIdx = allIdx.filter((i) => i >= split);

const cellReport = [];
for (const pick of PICKS) {
  const rows = scan(allIdx, pick);
  const big = rows.filter((r) => r.n >= MIN_N).sort((a, b) => b.rate - a.rate || b.n - a.n);
  const top = big.slice(0, TOP).map((r) => {
    const held = r.conditions.reduce(
      (acc, id) => acc,
      null
    );
    return r;
  });
  // stability: replay each top cell on the held-out third only
  for (const r of top) {
    const conds = CONDITIONS(pick).filter((c) => r.conditions.includes(c.id));
    const inHold = holdIdx.filter((i) => conds.every((c) => c.f(e.views[i], i)));
    const t = tally(inHold, pick);
    r.holdout = { n: t.n, rate: t.rate };
  }
  const best = big[0] || null;
  cellReport.push({
    pick: pick.id,
    overall: tally(allIdx, pick),
    best,
    top,
  });
}

// ----------------------------------------------------------- 3. no-way-out split
const splitReport = [];
for (const row of cellReport) {
  const pick = PICKS.find((p) => p.id === row.pick);
  for (const r of row.top.slice(0, 3)) {
    const conds = CONDITIONS(pick).filter((c) => r.conditions.includes(c.id));
    const base = allIdx.filter((i) => conds.every((c) => c.f(e.views[i], i)));
    const lowIdx = base.filter((i) => (escape.get(pick.id)[i] ?? 9) <= 0.45);
    const highIdx = base.filter((i) => (escape.get(pick.id)[i] ?? -1) > 0.45);
    const low = tally(lowIdx, pick);
    const high = tally(highIdx, pick);
    if (low.n < 60 || high.n < 60) continue;
    splitReport.push({
      pick: pick.id,
      conditions: r.conditions,
      cellRate: r.rate,
      noWayOut: low,
      wayOut: high,
      gap: low.rate - high.rate,
    });
  }
}
splitReport.sort((a, b) => b.gap - a.gap);

// ------------------------------------------------------------- 4. layer ladder
// The same large sample, read three ways: projection alone, plus tactical, plus
// execution. This is what the three layers actually add on top of each other.
const ladder = [];
for (const pick of PICKS) {
  const base = allIdx.filter((i) => (pick.p(e.views[i]) ?? 0) >= 0.7);
  const b = tally(base, pick);
  const tac = base.filter((i) => {
    const v = e.views[i];
    if (pick.kind === 'side') {
      const e2 = pick.side === 'home' ? v.shotEdge : fin(v.shotEdge) ? -v.shotEdge : null;
      return (e2 ?? 0) >= 3;
    }
    return (v.projectedTotal ?? 0) >= 2.6;
  });
  const t2 = tally(tac, pick);
  const ex = tac.filter((i) => (exec.get(pick.id)[i] ?? 0) >= 0.52);
  const t3 = tally(ex, pick);
  const nw = ex.filter((i) => (escape.get(pick.id)[i] ?? 9) <= 0.45);
  const t4 = tally(nw, pick);
  ladder.push({
    pick: pick.id,
    projection: b,
    plusTactical: t2,
    plusExecution: t3,
    plusNoWayOut: t4,
  });
}

// ------------------------------------------------------------------ 5. forensics
// What did the other side actually do in the matches that broke the best cells?
const db = new Database('data/history.sqlite', { readonly: true, fileMustExist: true });
const statStmt = db.prepare(
  `select s.match_key, s.is_home, s.goals_for, s.goals_against, s.shots, s.shots_on_target, s.xg, s.xga, s.possession
   from team_match_stats s where s.match_key = ?`
);
const redStmt = db.prepare(
  `select side, count(*) as n from match_events where match_key = ? and lower(type) like '%red%' group by side`
);
let forensics = [];
for (const row of cellReport) {
  const pick = PICKS.find((p) => p.id === row.pick);
  const best = row.best;
  if (!best || best.n < MIN_N || best.rate === null) continue;
  const conds = CONDITIONS(pick).filter((c) => best.conditions.includes(c.id));
  const fails = [];
  for (let i = 0; i < N; i += 1) {
    if (!conds.every((c) => c.f(e.views[i], i))) continue;
    const g = graded(i, pick.market, pick.selection);
    if (g !== false) continue;
    const v = e.views[i];
    const rows = statStmt.all(v.key);
    const home = rows.find((r) => r.is_home === 1) || null;
    const away = rows.find((r) => r.is_home === 0) || null;
    const goals = (e.goals.get(v.key) || []).map((g2) => `${g2.m}+${g2.s === 'home' ? 'H' : 'A'}`);
    const reds = redStmt.all(v.key);
    fails.push({
      key: v.key,
      date: v.date,
      home: v.home?.n ? undefined : undefined,
      projected: { home: Number(v.lh.toFixed(2)), away: Number(v.la.toFixed(2)) },
      truth: e.truths[i],
      score: `${home?.goals_for ?? '?'}-${away?.goals_for ?? '?'}`,
      homeStats: home && { shots: home.shots, sot: home.shots_on_target, xg: home.xg, xga: home.xga, pos: home.possession },
      awayStats: away && { shots: away.shots, sot: away.shots_on_target, xg: away.xg, xga: away.xga, pos: away.possession },
      goals,
      reds,
      prematch: {
        escape: Number((escape.get(pick.id)[i] ?? NaN).toFixed(2)),
        execution: Number((exec.get(pick.id)[i] ?? NaN).toFixed(2)),
        homeLeak: Number((v.home.leak ?? NaN).toFixed(2)),
        awayLeak: Number((v.away.leak ?? NaN).toFixed(2)),
        homeLowBlock: Number((v.home.lowBlock ?? NaN).toFixed(2)),
        awayLowBlock: Number((v.away.lowBlock ?? NaN).toFixed(2)),
      },
    });
  }
  const scored = fails.filter((f) => f.homeStats && f.awayStats);
  const stopped = {
    failures: fails.length,
    withStats: scored.length,
    // the favourite was shut out: at most one shot on target in the whole match
    opponentKeptClean: scored.filter((f) => pick.side === 'home'
      ? (f.homeStats.sot ?? 0) === 0
      : (f.awayStats.sot ?? 0) === 0).length,
    // the other side scored from very little: at most 2 shots on target and it scored
    opponentNickedIt: scored.filter((f) => {
      const d = pick.side === 'home' ? f.awayStats : f.homeStats;
      return (d.sot ?? 9) <= 2 && (d.goals_for ?? 0) > 0;
    }).length,
    redCard: fails.filter((f) => f.reds.length > 0).length,
  };
  forensics.push({
    pick: pick.id,
    conditions: best.conditions,
    cell: { n: best.n, rate: best.rate },
    stopped,
    examples: fails.slice(0, Math.max(1, Math.floor(FORENSICS / 3))),
  });
}
db.close();

console.log(
  JSON.stringify(
    {
      corpus: N,
      holdoutFrom: String(e.views[split].key).slice(0, 10),
      standard: { minLift: 0.25, executionGate: 0.52, minSupport: 200 },
      reliability,
      cells: cellReport.map((r) => ({ pick: r.pick, overall: r.overall, best: r.best, top: r.top })),
      noWayOut: splitReport.slice(0, 25),
      ladder,
      forensics,
    },
    null,
    1
  )
);
