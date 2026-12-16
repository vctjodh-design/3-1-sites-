/**
 * Stage 1/2 evidence: reconstruct what was knowable before each match and what
 * actually happened in it.
 *
 * Nothing here fetches. Every field comes from tables the pipeline already
 * fills, so the record can be rebuilt for any historical date and compared like
 * for like. The one rule that matters: pre-match fields must only contain
 * information written before kickoff, or every model trained on this learns from
 * its own answers.
 */
import Database from 'better-sqlite3';

let cache = null;

function db() {
  if (!cache) cache = new Database('data/history.sqlite', { readonly: true, fileMustExist: true });
  return cache;
}

const push = (map, key, value) => {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
};

/** Season label for a date: European seasons roll over in July. */
export function seasonOf(date) {
  const [y, m] = date.split('-').map(Number);
  return m >= 7 ? y : y - 1;
}

const MONTH_WEIGHT = { 7: 0, 8: 0.1, 9: 0.2, 10: 0.25, 11: 0.3, 12: 0.4, 1: 0.5, 2: 0.6, 3: 0.75, 4: 0.9, 5: 1, 6: 0.9 };

/**
 * Every completed match, with its pre-match context and its post-match reality.
 * One pass over each source table, then assembled in memory.
 */
export function loadEvidence({ until = null } = {}) {
  const d = db();
  const where = until ? 'and date <= ?' : '';
  const params = until ? [until] : [];

  const matches = d
    .prepare(`select key, date, league, home, away, home_score, away_score from matches
              where home_score is not null and away_score is not null ${where} order by date, key`)
    .all(...params);

  const facts = new Map();
  for (const r of d.prepare('select match_key, home_team_id, away_team_id, ht_home, ht_away, referee from match_facts').all()) {
    facts.set(r.match_key, r);
  }

  // Goal timing is already reduced into match_scoring, so goals never need a
  // second pass over the event table.
  const scoring = new Map();
  for (const r of d.prepare('select match_key, first_goal_minute, first_goal_side, total_goals, late_goals, half_goals from match_scoring').all()) {
    scoring.set(r.match_key, r);
  }

  const reds = new Map();
  for (const r of d.prepare("select match_key, minute, side from match_events where type = 'red'").all()) {
    push(reds, r.match_key, { minute: Number(r.minute) || 0, side: r.side });
  }

  const mech = new Map();
  for (const r of d.prepare('select match_key, tag, side, weight from match_mechanisms').all()) {
    push(mech, r.match_key, { tag: r.tag, side: r.side, weight: Number(r.weight) || 0.5 });
  }

  // xG exists for a minority of matches and is used as a variance signal only.
  const stats = new Map();
  for (const r of d.prepare('select match_key, is_home, xg, xga, shots, possession from team_match_stats').all()) {
    if (!stats.has(r.match_key)) stats.set(r.match_key, {});
    stats.get(r.match_key)[r.is_home ? 'h' : 'a'] = r;
  }

  // A match can hold more than one snapshot (closing, opening, a second source);
  // the first priced value of each market wins, so a goal line stored beside the
  // result market is kept rather than overwritten by a snapshot without it.
  const odds = new Map();
  for (const r of d.prepare('select match_key, home, draw, away, over15, over25, over35, btts from odds_snapshots').all()) {
    const price = (value) => (value == null ? null : Number(value));
    const row = {
      home: price(r.home), draw: price(r.draw), away: price(r.away),
      over15: price(r.over15), over25: price(r.over25), over35: price(r.over35), btts: price(r.btts),
    };
    const existing = odds.get(r.match_key);
    if (!existing) {
      odds.set(r.match_key, row);
      continue;
    }
    for (const key of Object.keys(row)) {
      if (existing[key] == null) existing[key] = row[key];
    }
  }

  const ratings = new Map();
  for (const r of d.prepare('select key, elo_home, elo_away, elo_diff, home_pts10, away_pts10, home_gf10, home_ga10, away_gf10, away_ga10, home_venue_pts5, away_venue_pts5 from match_ratings').all()) {
    ratings.set(r.key, r);
  }

  // Who was missing, and how much of the side's usual minutes that represents.
  const absent = new Map();
  for (const r of d.prepare('select match_key, team_id, status, kind, confidence from availability_snapshots').all()) {
    const k = `${r.match_key}|${r.team_id}`;
    push(absent, k, { status: r.status, kind: r.kind, confidence: Number(r.confidence) || 0.5 });
  }

  const rows = [];
  for (const m of matches) {
    const f = facts.get(m.key);
    const sc = scoring.get(m.key);
    const rt = ratings.get(m.key);
    const homeId = f?.home_team_id || null;
    const awayId = f?.away_team_id || null;
    if (!homeId || !awayId) continue;

    const fh = Number(m.home_score);
    const fa = Number(m.away_score);
    if (!Number.isFinite(fh) || !Number.isFinite(fa)) continue;

    const tagsH = [];
    const tagsA = [];
    for (const t of mech.get(m.key) || []) {
      if (t.side === 'home') tagsH.push(t.tag);
      else if (t.side === 'away') tagsA.push(t.tag);
    }

    rows.push({
      key: m.key,
      date: m.date,
      league: m.league,
      home: m.home,
      away: m.away,
      homeId,
      awayId,
      season: seasonOf(m.date),
      month: Number(m.date.slice(5, 7)),
      phase: MONTH_WEIGHT[Number(m.date.slice(5, 7))] ?? 0.5,
      // pre-match
      eloDiff: rt?.elo_diff == null ? null : Number(rt.elo_diff),
      pts10: rt ? Number(rt.home_pts10) - Number(rt.away_pts10) : null,
      gd10: rt ? Number(rt.home_gf10) - Number(rt.home_ga10) - (Number(rt.away_gf10) - Number(rt.away_ga10)) : null,
      venue5: rt ? Number(rt.home_venue_pts5) - Number(rt.away_venue_pts5) : null,
      odds: odds.get(m.key) || null,
      absentH: (absent.get(`${m.key}|${homeId}`) || []).length,
      absentA: (absent.get(`${m.key}|${awayId}`) || []).length,
      absentWeightH: (absent.get(`${m.key}|${homeId}`) || []).reduce((s, a) => s + a.confidence, 0),
      absentWeightA: (absent.get(`${m.key}|${awayId}`) || []).reduce((s, a) => s + a.confidence, 0),
      // post-match reality
      fh,
      fa,
      htH: f?.ht_home == null ? null : Number(f.ht_home),
      htA: f?.ht_away == null ? null : Number(f.ht_away),
      firstMin: sc?.first_goal_minute == null ? null : Number(sc.first_goal_minute),
      firstSide: sc?.first_goal_side || null,
      lateGoals: sc?.late_goals == null ? null : Number(sc.late_goals),
      halfGoals: sc?.half_goals == null ? null : Number(sc.half_goals),
      reds: reds.get(m.key) || [],
      tagsH,
      tagsA,
      xgH: stats.get(m.key)?.h?.xg == null ? null : Number(stats.get(m.key).h.xg),
      xgA: stats.get(m.key)?.a?.xg == null ? null : Number(stats.get(m.key).a.xg),
      shotsH: stats.get(m.key)?.h?.shots == null ? null : Number(stats.get(m.key).h.shots),
      shotsA: stats.get(m.key)?.a?.shots == null ? null : Number(stats.get(m.key).a.shots),
      possH: stats.get(m.key)?.h?.possession == null ? null : Number(stats.get(m.key).h.possession),
      possA: stats.get(m.key)?.a?.possession == null ? null : Number(stats.get(m.key).a.possession),
    });
  }
  return rows;
}

/** Strength gap in goals, from Elo when present, otherwise recent form. */
export function gapOf(row) {
  if (Number.isFinite(row.eloDiff)) return Math.max(-3, Math.min(3, row.eloDiff / 120));
  if (Number.isFinite(row.pts10)) return Math.max(-3, Math.min(3, row.pts10 / 8));
  return 0;
}

export function gapBucket(gap) {
  if (gap <= -1.6) return 'big_away';
  if (gap <= -0.7) return 'away';
  if (gap < -0.25) return 'slight_away';
  if (gap <= 0.25) return 'even';
  if (gap < 0.7) return 'slight_home';
  if (gap < 1.6) return 'home';
  return 'big_home';
}

export const GAP_BUCKETS = ['big_away', 'away', 'slight_away', 'even', 'slight_home', 'home', 'big_home'];

export function minuteBucket(min) {
  if (!Number.isFinite(min)) return null;
  if (min <= 15) return '0_15';
  if (min <= 30) return '16_30';
  if (min <= 45) return '31_45';
  if (min <= 60) return '46_60';
  if (min <= 75) return '61_75';
  return '76_90';
}

export function outcomeOf(row) {
  return row.fh > row.fa ? '1' : row.fh < row.fa ? '2' : 'X';
}

/** De-vigged 1X2 probabilities from stored prices, or null when unpriced. */
export function fairOdds(odds) {
  if (!odds) return null;
  const [h, d, a] = [odds.home, odds.draw, odds.away].map(Number);
  if (![h, d, a].every((p) => Number.isFinite(p) && p > 1)) return null;
  const raw = [1 / h, 1 / d, 1 / a];
  const total = raw[0] + raw[1] + raw[2];
  if (!Number.isFinite(total) || total <= 1) return null;
  return { p1: raw[0] / total, pX: raw[1] / total, p2: raw[2] / total, margin: total - 1 };
}
