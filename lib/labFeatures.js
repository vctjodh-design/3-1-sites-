/**
 * The feature engine behind the Feature lab, shared with the match view.
 *
 * One definition, two callers: the discovery script replays the whole record
 * through it, and the match view replays the record up to a clicked fixture and
 * asks for that fixture's snapshot. Because both walk the same state machine,
 * the values the simulation sees are the same values the rankings were measured
 * on.
 *
 * Leak rule: the state is only folded forward by applyResult(), which is called
 * after every day's snapshots are taken. A fixture therefore only ever sees
 * matches dated strictly earlier than itself.
 */

export const LEAGUE_DEFAULT = { goals: 2.7, btts: 0.52, over: 0.52, home: 0.44, draw: 0.26 };

const mean = (a) => (a.length ? a.reduce((s, v) => s + v, 0) / a.length : null);
const avgLast = (a, k, fallback) => {
  const slice = a.slice(-k);
  const m = mean(slice);
  return m === null ? fallback : m;
};
const rateLast = (a, k, fallback) => {
  const slice = a.slice(-k);
  if (!slice.length) return fallback;
  return slice.filter((v) => v > 0).length / slice.length;
};
const num = (v) => (v === null || v === undefined || Number.isNaN(Number(v)) ? null : Number(v));

export function seasonOf(date) {
  const [y, m] = date.split('-').map(Number);
  return m >= 7 ? y : y - 1;
}

export function createState({ styleAt = new Map() } = {}) {
  return {
    teams: new Map(),
    leagues: new Map(),
    tables: new Map(),
    h2h: new Map(),
    styleAt,
  };
}

function team(S, name) {
  let t = S.teams.get(name);
  if (!t) {
    t = {
      last: null,
      gf: [], ga: [], pts: [], btts: [], over: [], cs: [], fts: [], fg: [],
      homeGf: [], homeGa: [], awayGf: [], awayGa: [], win: [],
      style: { poss: [], ppda: [], crosses: [], prog: [], spx: [], counter: [] },
    };
    S.teams.set(name, t);
  }
  return t;
}

function leagueRates(S, league, season) {
  const key = `${league}|${season}`;
  let s = S.leagues.get(key);
  if (!s) {
    s = { n: 0, goals: 0, btts: 0, over: 0, home: 0, draw: 0 };
    S.leagues.set(key, s);
  }
  const prior = (v) => (s.n >= 20 ? v / s.n : null);
  return {
    n: s.n,
    goals: prior(s.goals),
    btts: prior(s.btts),
    over: prior(s.over),
    home: prior(s.home),
    draw: prior(s.draw),
  };
}

function tableRank(S, league, season, name) {
  const key = `${league}|${season}`;
  const table = S.tables.get(key);
  if (!table || !table.size) return { pos: null, ppg: null, teams: 0 };
  const mine = table.get(name);
  if (!mine || mine.mp === 0) return { pos: null, ppg: null, teams: table.size };
  const arr = [...table.entries()].filter(([, v]) => v.mp > 0);
  if (arr.length < 6) return { pos: null, ppg: mine.pts / mine.mp, teams: arr.length };
  arr.sort((a, b) => b[1].pts - a[1].pts || (b[1].gf - b[1].ga) - (a[1].gf - a[1].ga) || b[1].gf - a[1].gf);
  const pos = arr.findIndex(([n]) => n === name) + 1;
  return { pos: pos || null, ppg: mine.pts / mine.mp, teams: arr.length };
}

/**
 * The fixture's pre-match snapshot. Every feature the lab screens, in the order
 * the report ranks them, with null where the record cannot support a value.
 */
export function featuresFor(S, row) {
  const FEATURES = [];
  const feat = (name, label, kind, value) => {
    FEATURES.push({ name, label, kind, value: Number.isFinite(value) ? value : null });
  };

  const lr = leagueRates(S, row.league, seasonOf(row.date));
  const lg = {
    goals: lr.goals ?? LEAGUE_DEFAULT.goals,
    btts: lr.btts ?? LEAGUE_DEFAULT.btts,
    over: lr.over ?? LEAGUE_DEFAULT.over,
    home: lr.home ?? LEAGUE_DEFAULT.home,
    draw: lr.draw ?? LEAGUE_DEFAULT.draw,
  };

  const h = team(S, row.home);
  const a = team(S, row.away);
  const hr = tableRank(S, row.league, seasonOf(row.date), row.home);
  const ar = tableRank(S, row.league, seasonOf(row.date), row.away);

  const daysBetween = (later, earlier) => {
    const d = (Date.parse(`${later}T00:00:00Z`) - Date.parse(`${earlier}T00:00:00Z`)) / 86400000;
    return Number.isFinite(d) ? Math.max(0, Math.round(d)) : null;
  };
  const rest = (t) => (t.last ? Math.min(45, daysBetween(row.date, t.last)) : null);
  const games = (t, days) => {
    if (!t.recent || !t.recent.length) return 0;
    const cutoff = Date.parse(`${row.date}T00:00:00Z`) - days * 86400000;
    return t.recent.filter((d) => Date.parse(`${d}T00:00:00Z`) > cutoff).length;
  };

  const stat = (t, k, kind = 'perGame') => {
    // smoothed per-game rate, prior weight 5 at the league rate
    const arr = k === 'gf' ? t.gf : t.ga;
    const sum = arr.slice(-10).reduce((s, v) => s + v, 0);
    const n = Math.min(10, arr.length);
    const prior = kind === 'goals' ? lg.goals / 2 : null;
    if (prior === null) return n ? sum / n : null;
    return (sum + prior * 5) / (n + 5);
  };

  const possH = avgLast(h.style.poss, 5, null);
  const possA = avgLast(a.style.poss, 5, null);
  const ppdaH = avgLast(h.style.ppda, 5, null);
  const ppdaA = avgLast(a.style.ppda, 5, null);
  const crossH = avgLast(h.style.crosses, 5, null);
  const crossA = avgLast(a.style.crosses, 5, null);
  const spxH = avgLast(h.style.spx, 5, null);
  const spxA = avgLast(a.style.spx, 5, null);

  const h2hKey = row.home < row.away ? `${row.home}|${row.away}` : `${row.away}|${row.home}`;
  const h2h = S.h2h.get(h2hKey) || { n: 0, goals: 0, btts: 0, homeWins: 0 };

  /* structure ----------------------------------------------------------- */
  feat('elo', 'Elo rating (home − away)', 'structure', num(row.elo_diff));
  feat('elo_home', 'Elo rating (home)', 'structure', num(row.elo_home));
  feat('elo_away', 'Elo rating (away)', 'structure', num(row.elo_away));
  feat('pos_gap', 'Table position gap (away − home)', 'structure',
    hr.pos && ar.pos ? ar.pos - hr.pos : null);
  feat('ppg_gap', 'Points per game gap (home − away)', 'structure',
    hr.ppg !== null && ar.ppg !== null ? hr.ppg - ar.ppg : null);
  feat('ppg_home', 'Points per game (home)', 'structure', hr.ppg);
  feat('ppg_away', 'Points per game (away)', 'structure', ar.ppg);

  feat('gf_h', 'Goals scored per game (home, last 10)', 'structure', stat(h, 'gf', 'goals'));
  feat('ga_h', 'Goals conceded per game (home, last 10)', 'structure', stat(h, 'ga', 'goals'));
  feat('gf_a', 'Goals scored per game (away, last 10)', 'structure', stat(a, 'gf', 'goals'));
  feat('ga_a', 'Goals conceded per game (away, last 10)', 'structure', stat(a, 'ga', 'goals'));
  feat('gf_gap', 'Goals-scored gap (home − away)', 'structure',
    stat(h, 'gf', 'goals') !== null && stat(a, 'gf', 'goals') !== null
      ? stat(h, 'gf', 'goals') - stat(a, 'gf', 'goals') : null);
  feat('ga_gap', 'Goals-conceded gap (home − away)', 'structure',
    stat(h, 'ga', 'goals') !== null && stat(a, 'ga', 'goals') !== null
      ? stat(h, 'ga', 'goals') - stat(a, 'ga', 'goals') : null);

  feat('venue_gf_h', 'Home goals per home game (home)', 'structure',
    h.homeGf.length ? avgLast(h.homeGf, 6, lg.goals / 2) : null);
  feat('venue_ga_h', 'Home goals conceded per home game (home)', 'structure',
    h.homeGa.length ? avgLast(h.homeGa, 6, lg.goals / 2) : null);
  feat('venue_gf_a', 'Away goals per away game (away)', 'structure',
    a.awayGf.length ? avgLast(a.awayGf, 6, lg.goals / 2) : null);
  feat('venue_ga_a', 'Away goals conceded per away game (away)', 'structure',
    a.awayGa.length ? avgLast(a.awayGa, 6, lg.goals / 2) : null);

  const form5h = avgLast(h.pts, 5, null);
  const form5a = avgLast(a.pts, 5, null);
  feat('form_gap', 'Form points gap, last 5 (home − away)', 'structure',
    form5h !== null && form5a !== null ? form5h - form5a : null);
  feat('form_h', 'Form points per game, last 5 (home)', 'structure', form5h);
  feat('form_a', 'Form points per game, last 5 (away)', 'structure', form5a);
  feat('form10_gap', 'Form points gap, last 10 (home − away)', 'structure',
    h.pts.length && a.pts.length ? avgLast(h.pts, 10, null) - avgLast(a.pts, 10, null) : null);

  feat('btts_h', 'BTTS rate, last 10 (home)', 'structure', rateLast(h.btts, 10, lg.btts));
  feat('btts_a', 'BTTS rate, last 10 (away)', 'structure', rateLast(a.btts, 10, lg.btts));
  feat('btts_gap', 'BTTS-rate gap (home − away)', 'structure',
    rateLast(h.btts, 10, lg.btts) - rateLast(a.btts, 10, lg.btts));
  feat('over_h', 'Over 2.5 rate, last 10 (home)', 'structure', rateLast(h.over, 10, lg.over));
  feat('over_a', 'Over 2.5 rate, last 10 (away)', 'structure', rateLast(a.over, 10, lg.over));
  feat('over_gap', 'Over 2.5 rate gap (home − away)', 'structure',
    rateLast(h.over, 10, lg.over) - rateLast(a.over, 10, lg.over));
  feat('cs_h', 'Clean-sheet rate, last 10 (home)', 'structure', rateLast(h.cs, 10, null));
  feat('cs_a', 'Clean-sheet rate, last 10 (away)', 'structure', rateLast(a.cs, 10, null));
  feat('fts_h', 'Failed-to-score rate, last 10 (home)', 'structure', rateLast(h.fts, 10, null));
  feat('fts_a', 'Failed-to-score rate, last 10 (away)', 'structure', rateLast(a.fts, 10, null));

  feat('fg_h', 'Mean first-goal minute, last 10 (home)', 'structure', avgLast(h.fg, 10, 33));
  feat('fg_a', 'Mean first-goal minute, last 10 (away)', 'structure', avgLast(a.fg, 10, 33));
  feat('fg_gap', 'First-goal-minute gap (home − away)', 'structure',
    avgLast(h.fg, 10, 33) - avgLast(a.fg, 10, 33));

  feat('rest_gap', 'Rest-days gap (home − away)', 'structure',
    rest(h) !== null && rest(a) !== null ? rest(h) - rest(a) : null);
  feat('rest_h', 'Rest days (home)', 'structure', rest(h));
  feat('rest_a', 'Rest days (away)', 'structure', rest(a));
  feat('games14_gap', 'Matches in last 14 days gap (home − away)', 'structure',
    h.last || a.last ? games(h, 14) - games(a, 14) : null);
  feat('load_h', 'Matches in last 14 days (home)', 'structure', games(h, 14));
  feat('load_a', 'Matches in last 14 days (away)', 'structure', games(a, 14));

  feat('poss_gap', 'Possession gap (home − away)', 'structure',
    possH !== null && possA !== null ? possH - possA : null);
  feat('ppda_gap', 'PPDA gap (home − away)', 'structure',
    ppdaH !== null && ppdaA !== null ? ppdaH - ppdaA : null);
  feat('crosses_gap', 'Crosses gap (home − away)', 'structure',
    crossH !== null && crossA !== null ? crossH - crossA : null);
  feat('setpx_gap', 'Set-piece xG gap (home − away)', 'structure',
    spxH !== null && spxA !== null ? spxH - spxA : null);

  feat('lg_goals', 'League goals per game (prior)', 'structure', lg.goals);
  feat('lg_btts', 'League BTTS rate (prior)', 'structure', lg.btts);
  feat('lg_over', 'League over-2.5 rate (prior)', 'structure', lg.over);
  feat('lg_home', 'League home-win rate (prior)', 'structure', lg.home);
  feat('lg_draw', 'League draw rate (prior)', 'structure', lg.draw);

  feat('h2h_n', 'Head-to-head matches on record', 'structure', h2h.n || null);
  feat('h2h_goals', 'Head-to-head goals per game', 'structure',
    h2h.n >= 3 ? h2h.goals / h2h.n : null);
  feat('h2h_btts', 'Head-to-head BTTS rate', 'structure',
    h2h.n >= 3 ? h2h.btts / h2h.n : null);
  feat('h2h_home', 'Head-to-head home-win rate', 'structure',
    h2h.n >= 3 ? h2h.homeWins / h2h.n : null);

  /* market --------------------------------------------------------------- */
  const oh = num(row.oh);
  const od = num(row.od);
  const oa = num(row.oa);
  if (oh && od && oa) {
    const s = 1 / oh + 1 / od + 1 / oa;
    feat('p_home', 'Closing price: home probability', 'market', 1 / oh / s);
    feat('p_draw', 'Closing price: draw probability', 'market', 1 / od / s);
    feat('p_away', 'Closing price: away probability', 'market', 1 / oa / s);
    feat('p_ratio', 'Closing price: log home/away probability', 'market', Math.log((1 / oh) / (1 / oa)));
    feat('p_margin', 'Closing price: book margin', 'market', num(row.marg) ?? (s - 1));
  } else {
    feat('p_home', 'Closing price: home probability', 'market', null);
    feat('p_draw', 'Closing price: draw probability', 'market', null);
    feat('p_away', 'Closing price: away probability', 'market', null);
    feat('p_ratio', 'Closing price: log home/away probability', 'market', null);
    feat('p_margin', 'Closing price: book margin', 'market', null);
  }
  feat('o25_price', 'Closing price: over-2.5 implied probability', 'market',
    num(row.o25) ? 1 / num(row.o25) : null);
  feat('btts_price', 'Closing price: BTTS implied probability', 'market',
    num(row.btts) ? 1 / num(row.btts) : null);
  feat('o15_price', 'Closing price: over-1.5 implied probability', 'market',
    num(row.o15) ? 1 / num(row.o15) : null);

  return FEATURES;
}

const DRAW_PRIOR = 0.26;
const LOW_PRIOR = 0.4;
const NIL_PRIOR = 0.08;
const ONE_PRIOR = 0.12;

/**
 * Draw-specific signals for the scoreline model.
 *
 * The 53 structure features say who is better and roughly how many goals are
 * coming; none of them says how often these two sides actually draw, or how
 * often their matches sit at 0-0 or 1-1. Those are a side's own habits and are
 * the missing input behind a draw read, so the scoreline model gets them as a
 * second block on top of the same snapshot.
 *
 * Leak rule is unchanged: every value is read off matches dated strictly
 * earlier than the fixture, because the state only folds forward after the
 * snapshot. Small samples are smoothed toward the league-neutral prior instead
 * of being served raw.
 */
export function drawSignalsFor(S, row) {
  const out = [];
  const feat = (name, label, value) => {
    out.push({ name, label, kind: 'structure', value: Number.isFinite(value) ? value : null });
  };

  const h = team(S, row.home);
  const a = team(S, row.away);
  const recent = (t, k) => {
    const n = Math.min(t.gf.length, t.ga.length, t.pts.length);
    const from = Math.max(0, n - k);
    return Array.from({ length: n - from }, (_, i) => ({
      pts: t.pts[from + i], gf: t.gf[from + i], ga: t.ga[from + i],
    }));
  };
  const share = (t, pred, prior) => {
    const rows = recent(t, 10);
    if (!rows.length) return null;
    const hits = rows.filter(pred).length;
    return (hits + prior * 3) / (rows.length + 3);
  };

  const drawH = share(h, (r) => r.pts === 1, DRAW_PRIOR);
  const drawA = share(a, (r) => r.pts === 1, DRAW_PRIOR);
  feat('draw_h', 'Draw rate, last 10 (home)', drawH);
  feat('draw_a', 'Draw rate, last 10 (away)', drawA);
  feat('draw_gap', 'Draw-rate gap (home − away)',
    drawH !== null && drawA !== null ? drawH - drawA : null);

  const lowH = share(h, (r) => r.gf + r.ga <= 2, LOW_PRIOR);
  const lowA = share(a, (r) => r.gf + r.ga <= 2, LOW_PRIOR);
  feat('low_h', 'Share of last 10 with two goals or fewer (home)', lowH);
  feat('low_a', 'Share of last 10 with two goals or fewer (away)', lowA);
  feat('low_gap', 'Low-scoring-rate gap (home − away)',
    lowH !== null && lowA !== null ? lowH - lowA : null);

  const nilH = share(h, (r) => r.gf === 0 && r.ga === 0, NIL_PRIOR);
  const nilA = share(a, (r) => r.gf === 0 && r.ga === 0, NIL_PRIOR);
  feat('nil_h', '0-0 rate, last 10 (home)', nilH);
  feat('nil_a', '0-0 rate, last 10 (away)', nilA);
  feat('nil_gap', '0-0-rate gap (home − away)',
    nilH !== null && nilA !== null ? nilH - nilA : null);

  const oneH = share(h, (r) => r.gf === 1 && r.ga === 1, ONE_PRIOR);
  const oneA = share(a, (r) => r.gf === 1 && r.ga === 1, ONE_PRIOR);
  feat('one_h', '1-1 rate, last 10 (home)', oneH);
  feat('one_a', '1-1 rate, last 10 (away)', oneA);
  feat('one_gap', '1-1-rate gap (home − away)',
    oneH !== null && oneA !== null ? oneH - oneA : null);

  feat('close_elo', 'Elo gap, absolute (small means evenly matched)',
    Number.isFinite(Number(row.elo_diff)) ? Math.abs(Number(row.elo_diff)) / 100 : null);

  return out;
}

/** Every feature the engine emits, with no values attached. */
export const featureMeta = featuresFor(createState(), {
  key: '', date: '2000-01-01', league: '', country: '', home: '', away: '',
}).map(({ name, label, kind }) => ({ name, label, kind }));

function pushStyle(t, st) {
  const map = { poss: st.poss, ppda: st.ppda, crosses: st.crosses, prog: st.prog, spx: st.spx, counter: st.counter };
  for (const [k, v] of Object.entries(map)) {
    if (v === null || v === undefined) continue;
    t.style[k].push(Number(v));
    if (t.style[k].length > 20) t.style[k].shift();
  }
}

/** Fold one finished match into the state. Never call before its snapshot. */
export function applyResult(S, row) {
  const hs = row.hs;
  const as = row.as_;
  const total = hs + as;
  const btts = hs > 0 && as > 0 ? 1 : 0;
  const over = total >= 3 ? 1 : 0;
  const hp = hs > as ? 3 : hs === as ? 1 : 0;
  const ap = hs > as ? 0 : hs === as ? 1 : 3;
  const h = team(S, row.home);
  const a = team(S, row.away);

  h.gf.push(hs); h.ga.push(as); h.pts.push(hp); h.btts.push(btts);
  h.over.push(over); h.cs.push(as === 0 ? 1 : 0); h.fts.push(hs === 0 ? 1 : 0);
  h.win.push(hp === 3 ? 1 : 0);
  h.homeGf.push(hs); h.homeGa.push(as);
  a.gf.push(as); a.ga.push(hs); a.pts.push(ap); a.btts.push(btts);
  a.over.push(over); a.cs.push(hs === 0 ? 1 : 0); a.fts.push(as === 0 ? 1 : 0);
  a.win.push(ap === 3 ? 1 : 0);
  a.awayGf.push(as); a.awayGa.push(hs);

  for (const t of [h, a]) {
    for (const k of ['gf', 'ga', 'pts', 'btts', 'over', 'cs', 'fts', 'win',
      'homeGf', 'homeGa', 'awayGf', 'awayGa']) {
      if (t[k].length > 40) t[k].splice(0, t[k].length - 40);
    }
  }
  if (row.fg !== null && row.fg !== undefined) {
    h.fg.push(row.fg); a.fg.push(row.fg);
    if (h.fg.length > 20) h.fg.shift();
    if (a.fg.length > 20) a.fg.shift();
  }

  const lastDate = row.date;
  if (!h.last || lastDate > h.last) h.last = lastDate;
  if (!a.last || lastDate > a.last) a.last = lastDate;
  const dayCount = (t) => {
    t.recent = t.recent || [];
    t.recent.push(lastDate);
    if (t.recent.length > 12) t.recent.splice(0, t.recent.length - 12);
  };
  dayCount(h); dayCount(a);

  // league running rates
  const key = `${row.league}|${seasonOf(row.date)}`;
  let s = S.leagues.get(key);
  if (!s) { s = { n: 0, goals: 0, btts: 0, over: 0, home: 0, draw: 0 }; S.leagues.set(key, s); }
  s.n += 1; s.goals += total; s.btts += btts; s.over += over;
  if (hs > as) s.home += 1; else if (hs === as) s.draw += 1;

  // table
  const tkey = `${row.league}|${seasonOf(row.date)}`;
  let table = S.tables.get(tkey);
  if (!table) { table = new Map(); S.tables.set(tkey, table); }
  for (const [name, gf, ga, pts] of [[row.home, hs, as, hp], [row.away, as, hs, ap]]) {
    const e = table.get(name) || { mp: 0, pts: 0, gf: 0, ga: 0 };
    e.mp += 1; e.pts += pts; e.gf += gf; e.ga += ga;
    table.set(name, e);
  }

  // head to head
  const hk = row.home < row.away ? `${row.home}|${row.away}` : `${row.away}|${row.home}`;
  const h2h = S.h2h.get(hk) || { n: 0, goals: 0, btts: 0, homeWins: 0 };
  h2h.n += 1; h2h.goals += total; h2h.btts += btts;
  if (hs > as) h2h.homeWins += 1;
  S.h2h.set(hk, h2h);

  // style for this match (only visible from the next match on)
  if (row.htid) {
    const st = S.styleAt.get(`${row.key}|${row.htid}`);
    if (st) pushStyle(h, st);
  }
  if (row.atid) {
    const st = S.styleAt.get(`${row.key}|${row.atid}`);
    if (st) pushStyle(a, st);
  }
}

/** The corpus rows the lab was built on: finished matches that carry a goal timeline. */
export function loadRows(db) {
  return db
    .prepare(
      `select m.key, m.date, m.time, m.league, m.country, m.home, m.away,
              m.home_score as hs, m.away_score as as_,
              ms.total_goals as tg, ms.first_goal_minute as fg,
              o.home as oh, o.draw as od, o.away as oa, o.over25 as o25,
              o.over15 as o15, o.btts as btts, o.margin as marg,
              r.elo_home as elo_home, r.elo_away as elo_away,
              r.elo_diff as elo_diff,
              f.home_team_id as htid, f.away_team_id as atid
         from matches m
         join match_scoring ms on ms.match_key = m.key
         left join odds_snapshots o on o.rowid = (
           select rowid from odds_snapshots
            where match_key = m.key and phase = 'close'
            order by captured_at desc limit 1)
         left join match_ratings r on r.key = m.key
         left join match_facts f on f.match_key = m.key
        where m.home_score is not null and m.away_score is not null
        order by m.date, coalesce(m.time,''), m.key`
    )
    .all();
}

export function loadStyleIndex(db) {
  const styleAt = new Map();
  for (const r of db
    .prepare(
      `select match_key as k, team_id as t, possession as poss, ppda, crosses,
              progressive_passes as prog, set_piece_xg as spx,
              counter_frequency as counter
         from team_match_style`
    )
    .all()) {
    styleAt.set(`${r.k}|${r.t}`, r);
  }
  return styleAt;
}

/** State as of the start of `date`, from every match dated strictly earlier. */
export function replayBefore(rows, date, styleAt) {
  const S = createState({ styleAt });
  for (const row of rows) {
    if (row.date >= date) break;
    applyResult(S, row);
  }
  return S;
}

const normalise = (value) =>
  String(value || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '');

function latestRating(db, teamName, date) {
  const row = db
    .prepare(
      `select r.elo_home, r.elo_away, m.home
         from matches m
         join match_ratings r on r.key = m.key
        where m.date < ? and (m.home = ? or m.away = ?)
          and r.elo_home is not null and r.elo_away is not null
        order by m.date desc, m.key desc limit 1`
    )
    .get(date, teamName, teamName);
  if (!row) return null;
  return normalise(row.home) === normalise(teamName) ? Number(row.elo_home) : Number(row.elo_away);
}

/**
 * Resolve a clicked fixture to a feature row: the stored match when the record
 * holds it, otherwise the upcoming board row, otherwise a bare fixture built
 * from what the page said. Prices ride along so the market features can open.
 */
export function fixtureRow(db, { date, url = '', home, away, league = '', country = '' }) {
  let stored = null;
  if (url) {
    stored = db
      .prepare(
        `select m.key, m.date, m.time, m.league, m.country, m.home, m.away,
                m.home_score as hs, m.away_score as as_,
                ms.total_goals as tg, ms.first_goal_minute as fg,
                o.home as oh, o.draw as od, o.away as oa, o.over25 as o25,
                o.over15 as o15, o.btts as btts, o.margin as marg,
                r.elo_home as elo_home, r.elo_away as elo_away, r.elo_diff as elo_diff,
                f.home_team_id as htid, f.away_team_id as atid
           from matches m
           left join match_scoring ms on ms.match_key = m.key
           left join odds_snapshots o on o.rowid = (
             select rowid from odds_snapshots
              where match_key = m.key and phase = 'close'
              order by captured_at desc limit 1)
           left join match_ratings r on r.key = m.key
           left join match_facts f on f.match_key = m.key
          where m.key = ?`
      )
      .get(`${date}|${url}`);
  }

  let source = 'stored';
  if (!stored) {
    let upcoming = null;
    if (url) {
      upcoming = db
        .prepare('select * from upcoming_fixtures where key = ?')
        .get(`${date}|${url}`);
    }
    if (!upcoming) {
      upcoming = db
        .prepare(
          `select * from upcoming_fixtures
            where date = ? and lower(home) = lower(?) and lower(away) = lower(?)
            limit 1`
        )
        .get(date, home, away);
    }
    if (upcoming) {
      source = 'upcoming';
      stored = {
        key: upcoming.key,
        date: upcoming.date,
        time: upcoming.time,
        league: upcoming.league,
        country: upcoming.country,
        home: upcoming.home,
        away: upcoming.away,
        hs: null,
        as_: null,
        tg: null,
        fg: null,
        oh: upcoming.price_home,
        od: upcoming.price_draw,
        oa: upcoming.price_away,
        o25: upcoming.price_over25,
        o15: upcoming.price_over15,
        btts: upcoming.price_btts_yes,
        marg: null,
        elo_home: null,
        elo_away: null,
        elo_diff: null,
        htid: null,
        atid: null,
      };
    }
  }

  if (!stored) {
    source = 'external';
    // Nothing stored for this fixture yet: still score it from the sides' records.
    const key = `${date}|${url || `${normalise(home)}-${normalise(away)}`}`;
    const odds = url
      ? db
          .prepare(
            `select home, draw, away, over25, btts, over15, margin from odds_snapshots
              where match_key = ? and phase = 'close'
              order by captured_at desc limit 1`
          )
          .get(key)
      : null;
    stored = {
      key,
      date,
      time: '',
      league,
      country,
      home,
      away,
      hs: null,
      as_: null,
      tg: null,
      fg: null,
      oh: odds?.home ?? null,
      od: odds?.draw ?? null,
      oa: odds?.away ?? null,
      o25: odds?.over25 ?? null,
      o15: odds?.over15 ?? null,
      btts: odds?.btts ?? null,
      marg: odds?.margin ?? null,
      elo_home: null,
      elo_away: null,
      elo_diff: null,
      htid: null,
      atid: null,
    };
  }

  // Elo is stored per match, so a fixture that has not been played yet borrows
  // each side's most recent rating — the value that stood before this kick-off.
  if (stored.elo_home === null || stored.elo_home === undefined) {
    const homeRating = latestRating(db, stored.home, date);
    const awayRating = latestRating(db, stored.away, date);
    if (homeRating !== null && awayRating !== null) {
      stored.elo_home = homeRating;
      stored.elo_away = awayRating;
      stored.elo_diff = homeRating - awayRating;
    }
  }

  return { row: stored, source };
}
