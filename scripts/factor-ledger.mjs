/**
 * Factor ledger: measure the 216-factor framework against the stored record.
 *
 * For each factor group it reports how much of an incident the record can
 * decode, on a time split (train before 2025-07-01, test after). Nothing here
 * is a model for the site; it is the evidence table behind
 * docs/unpredictability-factors.md.
 *
 * Honesty rules:
 *   - only data knowable before kick-off is used for a pre-match factor;
 *   - a factor with no stored column is reported as not measurable, not guessed;
 *   - every rate carries the count behind it.
 */
import fs from 'node:fs';
import Database from 'better-sqlite3';

const db = new Database('data/history.sqlite', { readonly: true });
const SPLIT = '2025-07-01';

const facts = db.prepare(`
  select match_key key, competition_id comp, kickoff_utc ko, ht_home ht, ht_away hta,
         ft_home ft, ft_away fta, first_goal_minute fg, first_goal_side fgs,
         referee, attendance, extra_time, pens_home, pens_away
  from match_facts
  where status='fin' and ht_home is not null and ft_home is not null and extra_time=0
`).all();

const windows = new Map();
for (const r of db.prepare(`select * from team_windows where window=5`).all()) {
  windows.set(`${r.match_key}|${r.team_id}`, r);
}
const baseWindows = new Map();
for (const r of db.prepare(`select * from team_windows where window=19`).all()) {
  baseWindows.set(`${r.match_key}|${r.team_id}`, r);
}
const teamOf = new Map();
for (const r of db.prepare(`select match_key key, home_team_id h, away_team_id a from match_facts`).all()) teamOf.set(r.key, r);

const out = new Map();
for (const r of db.prepare(`
  select match_key key, team_id, sum(status='out') n, sum(status='doubt') d
  from availability_snapshots group by match_key, team_id
`).all()) out.set(`${r.key}|${r.team_id}`, r);

const events = new Map();
for (const r of db.prepare(`select match_key key, type, minute, side from match_events order by seq`).all()) {
  if (!events.has(r.key)) events.set(r.key, []);
  events.get(r.key).push(r);
}

// per-match totals from the post-match stat sheet (10.5k matches only)
const stats = new Map();
for (const r of db.prepare(`select match_key key, sum(xg) xg, sum(big_chances_missed) bcm, sum(shots) sh, count(*) n from team_match_stats group by match_key`).all()) stats.set(r.key, r);

const odds = new Map();
for (const r of db.prepare(`select match_key key, over25, over35, btts, home, draw, away from odds_snapshots`).all()) odds.set(r.key, r);

const leagues = new Map();
for (const f of facts) {
  const t = leagues.get(f.comp) || { n: 0, g: 0 };
  t.n += 1; t.g += f.ft + f.fta;
  leagues.set(f.comp, t);
}
const comps = new Map(db.prepare(`select * from competitions`).all().map((c) => [c.competition_id, c]));

const num = (v) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Number(v) : null);
const rows = [];
for (const f of facts) {
  const t = teamOf.get(f.key) || {};
  const hw = windows.get(`${f.key}|${t.h}`) || {};
  const aw = windows.get(`${f.key}|${t.a}`) || {};
  const hb = baseWindows.get(`${f.key}|${t.h}`) || {};
  const ab = baseWindows.get(`${f.key}|${t.a}`) || {};
  const ho = out.get(`${f.key}|${t.h}`) || {};
  const ao = out.get(`${f.key}|${t.a}`) || {};
  const od = odds.get(f.key) || {};
  const ev = events.get(f.key) || [];
  const st = stats.get(f.key) || {};
  const comp = comps.get(f.comp) || {};
  const lg = leagues.get(f.comp) || { n: 0, g: 0 };
  const imp = (v) => (Number(v) > 1 ? 1 / Number(v) : null);
  const total = f.ft + f.fta;
  const htTotal = f.ht + f.hta;
  const second = total - htTotal;
  const leadHt = Math.sign(f.ht - f.hta);
  const leadFt = Math.sign(f.ft - f.fta);
  const goals = ev.filter((e) => e.type === 'goal' || e.type === 'own_goal');
  const beforeHt = (type) => ev.some((e) => e.type === type && Number(e.minute) <= 45);
  rows.push({
    key: f.key,
    date: new Date(f.ko * 1000).toISOString().slice(0, 10),
    y: {
      goals3: total >= 3,
      goals4: total >= 4,
      second2: second >= 2,
      second3: second >= 3,
      late: goals.some((g) => Number(g.minute) >= 85),
      red: ev.some((e) => e.type === 'red'),
      own: ev.some((e) => e.type === 'own_goal'),
      var: ev.some((e) => e.type === 'var'),
      comeback: leadHt !== 0 && leadFt === -leadHt,
      bothHalves: htTotal > 0 && second > 0,
    },
    x: {
      lgRate: lg.n > 30 ? (lg.g - total) / (lg.n - 1) : null,
      lgOpen: lg.n > 30 ? ((lg.g - total) / (lg.n - 1) >= 2.7 ? 1 : 0) : null,
      over25: imp(od.over25),
      over35: imp(od.over35),
      btts: imp(od.btts),
      draw: imp(od.draw),
      favGap: imp(od.home) && imp(od.away) ? Math.abs(imp(od.home) - imp(od.away)) : null,
      ppgGap: num(hb.ppg) && num(ab.ppg) ? Math.abs(hb.ppg - ab.ppg) : null,
      gfSum: num(hb.gf_pg) !== null && num(ab.gf_pg) !== null ? hb.gf_pg + ab.gf_pg : null,
      gaSum: num(hb.ga_pg) !== null && num(ab.ga_pg) !== null ? hb.ga_pg + ab.ga_pg : null,
      formGap: num(hw.form_pts) !== null && num(aw.form_pts) !== null ? Math.abs(hw.form_pts - aw.form_pts) : null,
      oppStrength: num(hb.opponent_strength_avg) && num(ab.opponent_strength_avg)
        ? (hb.opponent_strength_avg + ab.opponent_strength_avg) / 2 : null,
      minRest: Math.min(num(hw.rest_days) ?? 99, num(aw.rest_days) ?? 99),
      restGap: num(hw.rest_days) !== null && num(aw.rest_days) !== null ? Math.abs(hw.rest_days - aw.rest_days) : null,
      max14: Math.max(num(hw.matches_last_14d) ?? 0, num(aw.matches_last_14d) ?? 0),
      outSum: (num(ho.n) ?? 0) + (num(ao.n) ?? 0),
      outGap: Math.abs((num(ho.n) ?? 0) - (num(ao.n) ?? 0)),
      tier: num(comp.tier),
      continental: comp.is_continental ? 1 : null,
      cup: comp.format && comp.format !== 'league' ? 1 : 0,
      crowd: num(f.attendance),
      // live / in-match state
      htTotal,
      htDiff: Math.abs(f.ht - f.hta),
      // 91 means the match had no goal, so the half-time group keeps every match
      fg: num(f.fg) ?? 91,
      earlyGoal: num(f.fg) !== null && num(f.fg) <= 25 ? 1 : 0,
      redBeforeHt: beforeHt('red') ? 1 : 0,
      ownBeforeHt: beforeHt('own_goal') ? 1 : 0,
      // post-match execution (explanation only)
      xg: num(st.xg),
      bcm: num(st.bcm),
      shots: num(st.sh),
      xgOver: num(st.xg) !== null ? total - st.xg : null,
    },
  });
}

const train = rows.filter((r) => r.date < SPLIT);
const test = rows.filter((r) => r.date >= SPLIT);

function aucOf(pairs) {
  const s = pairs.filter((p) => Number.isFinite(p.s)).sort((a, b) => a.s - b.s);
  let pos = 0, neg = 0, sum = 0, i = 0;
  while (i < s.length) {
    let j = i;
    while (j < s.length && s[j].s === s[i].s) j += 1;
    const n = j - i;
    const ps = s.slice(i, j).reduce((a, p) => a + p.y, 0);
    const ns = n - ps;
    sum += ps * (neg + ns / 2);
    pos += ps; neg += ns;
    i = j;
  }
  return pos && neg ? sum / (pos * neg) : null;
}

function logistic(trainRows, label, fns) {
  const mu = {}, sd = {};
  for (const f of fns) {
    const v = trainRows.map((r) => r.x[f]).filter((x) => Number.isFinite(x));
    const m = v.reduce((a, b) => a + b, 0) / (v.length || 1);
    const s = Math.sqrt(v.reduce((a, b) => a + (b - m) ** 2, 0) / (v.length || 1)) || 1;
    mu[f] = m; sd[f] = s;
  }
  const X = trainRows.map((r) => fns.map((f) => (Number.isFinite(r.x[f]) ? (r.x[f] - mu[f]) / sd[f] : 0)));
  const y = trainRows.map((r) => (r.y[label] ? 1 : 0));
  const w = new Array(fns.length + 1).fill(0);
  for (let it = 0; it < 700; it += 1) {
    const g = new Array(w.length).fill(0);
    for (let i = 0; i < X.length; i += 1) {
      let z = w[0];
      for (let j = 0; j < fns.length; j += 1) z += w[j + 1] * X[i][j];
      const p = 1 / (1 + Math.exp(-z));
      const d = p - y[i];
      g[0] += d;
      for (let j = 0; j < fns.length; j += 1) g[j + 1] += d * X[i][j];
    }
    for (let j = 0; j < w.length; j += 1) w[j] -= 0.08 * (g[j] / X.length + (j ? 1e-3 * w[j] : 0));
  }
  return (r) => {
    let z = w[0];
    fns.forEach((f, j) => { z += w[j + 1] * (Number.isFinite(r.x[f]) ? (r.x[f] - mu[f]) / sd[f] : 0); });
    return 1 / (1 + Math.exp(-z));
  };
}

const GROUPS = {
  market: ['over25', 'over35', 'btts', 'draw', 'favGap'],
  league: ['lgRate'],
  form: ['ppgGap', 'gfSum', 'gaSum', 'formGap', 'oppStrength'],
  rest: ['minRest', 'restGap', 'max14'],
  availability: ['outSum', 'outGap'],
  prematchAll: ['over25', 'over35', 'btts', 'draw', 'favGap', 'lgRate', 'ppgGap', 'gfSum', 'gaSum', 'formGap', 'minRest', 'max14', 'outSum', 'outGap'],
  halfTime: ['htTotal', 'htDiff', 'fg', 'earlyGoal'],
};
const labels = Object.keys(rows[0].y);

// single-factor decoding power on the held-out half
const single = {};
for (const label of labels) {
  single[label] = {};
  for (const [group, fns] of Object.entries(GROUPS)) {
    for (const f of fns) {
      const pairs = test.map((r) => ({ y: r.y[label] ? 1 : 0, s: r.x[f] })).filter((p) => Number.isFinite(p.s));
      const a = aucOf(pairs);
      if (a !== null) single[label][f] = { auc: +a.toFixed(3), n: pairs.length };
    }
  }
}

// group models vs the base rate
const groupAuc = {};
for (const label of labels) {
  groupAuc[label] = {};
  const base = test.filter((r) => r.y[label]).length / test.length;
  for (const [group, fns] of Object.entries(GROUPS)) {
    const gate = (r) => fns.every((f) => Number.isFinite(r.x[f]));
    const tr = train.filter(gate);
    const te = test.filter(gate);
    if (tr.length < 500 || tr.filter((r) => r.y[label]).length < 40) { groupAuc[label][group] = null; continue; }
    const p = logistic(tr, label, fns);
    const pairs = te.map((r) => ({ y: r.y[label] ? 1 : 0, p: p(r) }));
    const b = pairs.reduce((a, x) => a + x.y, 0) / pairs.length;
    const brier = pairs.reduce((a, x) => a + (x.p - x.y) ** 2, 0) / pairs.length;
    const brierBase = pairs.reduce((a, x) => a + (b - x.y) ** 2, 0) / pairs.length;
    groupAuc[label][group] = {
      base: +b.toFixed(3),
      auc: +aucOf(pairs.map((x) => ({ y: x.y, s: x.p }))).toFixed(3),
      brierSkill: +(1 - brier / brierBase).toFixed(3),
      n: pairs.length,
    };
  }
}

// rate tables for a few named conditions
function rate(cond, label, subset = rows) {
  const s = subset.filter(cond);
  return { n: s.length, rate: s.length ? +(s.filter((r) => r.y[label]).length / s.length * 100).toFixed(1) : null };
}
const conditions = {
  base: () => true,
  openLeague: (r) => r.x.lgOpen === 1,
  closedLeague: (r) => r.x.lgOpen === 0,
  bothShortRest: (r) => r.x.minRest <= 3,
  marketSaysGoals: (r) => r.x.over25 !== null && r.x.over25 >= 0.6,
  heavyRun: (r) => r.x.max14 >= 3,
  bigTableGap: (r) => r.x.ppgGap !== null && r.x.ppgGap >= 0.6,
  highAbsence: (r) => r.x.outSum >= 6,
  bothHalves: (r) => r.x.htTotal > 0,
  nilNilHt: (r) => r.x.htTotal === 0,
  earlyGoal: (r) => r.x.earlyGoal === 1,
  redBeforeHt: (r) => r.x.redBeforeHt === 1,
  redInMatch: (r) => r.x.redBeforeHt === 1,
};
const table = {};
for (const [name, fn] of Object.entries(conditions)) {
  table[name] = {};
  for (const label of ['goals3', 'second3', 'late', 'red', 'own', 'comeback', 'bothHalves']) {
    table[name][label] = rate(fn, label);
  }
}

/* ---------------- referee: does his record follow him? ---------------- */
const refPrior = new Map();
const refRun = new Map();
const chrono = [...facts].sort((a, b) => a.ko - b.ko);
const refRows = [];
for (const f of chrono) {
  const cards = (events.get(f.key) || []).filter((e) => e.type === 'yellow' || e.type === 'red').length;
  const total = f.ft + f.fta;
  const name = String(f.referee || '').trim();
  if (name) {
    const r = refRun.get(name) || { n: 0, goals: 0, cards: 0 };
    if (r.n >= 15) {
      refRows.push({
        date: new Date(f.ko * 1000).toISOString().slice(0, 10),
        cards,
        goals: total,
        priorCards: r.cards / r.n,
        priorGoals: r.goals / r.n,
      });
    }
    r.n += 1; r.goals += total; r.cards += cards;
    refRun.set(name, r);
  }
}
const refTest = refRows.filter((r) => r.date >= SPLIT);
const cardsMedian = [...refRows].map((r) => r.cards).sort((a, b) => a - b)[Math.floor(refRows.length / 2)];
const referee = {
  matchesWithLongRunRef: refRows.length,
  cardsPerMatch: +(refRows.reduce((a, r) => a + r.cards, 0) / refRows.length).toFixed(2),
  medianCards: cardsMedian,
  cardAuc: +aucOf(refTest.map((r) => ({ y: r.cards > cardsMedian ? 1 : 0, s: r.priorCards }))).toFixed(3),
  cardSpread: (() => {
    const s = refRows.map((r) => r.priorCards).sort((a, b) => a - b);
    return [s[Math.floor(s.length * 0.1)], s[Math.floor(s.length * 0.9)]].map((v) => +v.toFixed(2));
  })(),
  goalAuc: +aucOf(refTest.map((r) => ({ y: r.goals >= 3 ? 1 : 0, s: r.priorGoals }))).toFixed(3),
};

/* ---------------- finishing: does overperformance repeat? ---------------- */
const shotRows = db.prepare(`
  select s.match_key key, s.team_id team, s.goals_for g, s.xg xg, f.kickoff_utc ko
  from team_match_stats s join match_facts f on f.match_key = s.match_key
  where s.xg is not null and s.xg > 0
`).all();
const byTeam = new Map();
for (const r of shotRows) {
  if (!byTeam.has(r.team)) byTeam.set(r.team, []);
  byTeam.get(r.team).push(r);
}
const pairs = [];
for (const list of byTeam.values()) {
  list.sort((a, b) => a.ko - b.ko);
  for (let i = 0; i + 1 < list.length; i += 1) {
    pairs.push({ x: list[i].g - list[i].xg, y: list[i + 1].g - list[i + 1].xg });
  }
}
const mean = (v) => v.reduce((a, b) => a + b, 0) / v.length;
const mx = mean(pairs.map((p) => p.x));
const my = mean(pairs.map((p) => p.y));
const cov = pairs.reduce((a, p) => a + (p.x - mx) * (p.y - my), 0);
const sdx = Math.sqrt(pairs.reduce((a, p) => a + (p.x - mx) ** 2, 0));
const sdy = Math.sqrt(pairs.reduce((a, p) => a + (p.y - my) ** 2, 0));
const finishing = {
  matchesWithXg: shotRows.length,
  overperformanceRepeat: +(cov / (sdx * sdy)).toFixed(3),
  pairs: pairs.length,
  goalsPerXg: +(shotRows.reduce((a, r) => a + r.g, 0) / shotRows.reduce((a, r) => a + r.xg, 0)).toFixed(2),
};

console.log(JSON.stringify({
  referee,
  finishing,
  matches: rows.length,
  train: train.length,
  test: test.length,
  testFrom: test[0]?.date,
  testTo: test[test.length - 1]?.date,
  refCoverage: facts.filter((f) => f.referee).length / facts.length,
  crowdCoverage: facts.filter((f) => f.attendance).length / facts.length,
  statCoverage: stats.size / facts.length,
  single,
  groupAuc,
  table,
}, null, 1));
