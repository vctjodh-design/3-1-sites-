'use strict';

/**
 * The Analysis tab's team read.
 *
 * The five markets the tab reports (1X2, both teams to score, over/under 2.5,
 * correct score, first goal) are model outputs. This module does not invent a
 * second set of probabilities: it reads the two sides' actual results — the
 * pre-kick-off form StatsHub returned for the fixture (or, failing that, the
 * corpus) — and reports the counts and averages those results support, so the
 * page can show the analysis beside the model's call instead of on its own.
 *
 * Every figure is a count or an average over matches that were played before
 * this kick-off. A side with no stored matches, or a window with no goals, is
 * returned as zero/empty rather than filled in, exactly as the tab's other
 * sections treat missing data.
 */

const WINDOW = 10;
const RESULTS = 6;

function num(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

/** One form row, from the viewing team's side of the scoreline. */
function formRow(match, kickoffLimit) {
  if (!match) return null;
  const kickoff = num(match.kickoff);
  if (kickoff !== null && kickoffLimit !== null && kickoff >= kickoffLimit) return null;
  const homeScore = num(match.score?.home);
  const awayScore = num(match.score?.away);
  const isHome = Boolean(match.isHome);
  const own = isHome ? homeScore : awayScore;
  const against = isHome ? awayScore : homeScore;
  const raw = String(match.result || '').toLowerCase();
  let result = null;
  if (own !== null && against !== null) {
    result = own > against ? 'w' : own === against ? 'd' : 'l';
  } else if (raw === 'w' || raw === 'd' || raw === 'l') {
    result = raw;
  }
  return {
    id: match.id ?? `${kickoff}:${match.opponent || ''}`,
    kickoff,
    isHome,
    opponent: match.opponent || '',
    competition: match.competition || '',
    score: { home: homeScore ?? null, away: awayScore ?? null },
    own,
    against,
    result,
  };
}

/** The side's last matches before the fixture, newest first. */
function windowRows(matches, kickoffLimit) {
  const rows = [];
  for (const match of Array.isArray(matches) ? matches : []) {
    const row = formRow(match, kickoffLimit);
    if (row && row.own !== null && row.against !== null) rows.push(row);
  }
  rows.sort((a, b) => (b.kickoff || 0) - (a.kickoff || 0));
  return rows.slice(0, WINDOW);
}

/** W-D-L, goals and the market-relevant counts over a set of results. */
function summarise(rows) {
  const summary = {
    played: 0,
    w: 0,
    d: 0,
    l: 0,
    gf: 0,
    ga: 0,
    btts: 0,
    over25: 0,
    cs: 0,
    fts: 0,
    avgGoals: null,
    gfpg: null,
    gapg: null,
    ppg: null,
  };
  for (const row of rows) {
    summary.played += 1;
    summary.gf += row.own;
    summary.ga += row.against;
    if (row.result === 'w') summary.w += 1;
    else if (row.result === 'd') summary.d += 1;
    else if (row.result === 'l') summary.l += 1;
    if (row.own > 0 && row.against > 0) summary.btts += 1;
    if (row.own + row.against > 2.5) summary.over25 += 1;
    if (row.against === 0) summary.cs += 1;
    if (row.own === 0) summary.fts += 1;
  }
  if (summary.played) {
    summary.avgGoals = Number(((summary.gf + summary.ga) / summary.played).toFixed(2));
    summary.gfpg = Number((summary.gf / summary.played).toFixed(2));
    summary.gapg = Number((summary.ga / summary.played).toFixed(2));
    summary.ppg = Number(((summary.w * 3 + summary.d) / summary.played).toFixed(2));
  }
  return summary;
}

function pathBody(db, key) {
  if (!key) return null;
  try {
    const row = db.prepare('SELECT body FROM matches WHERE key = ?').get(String(key));
    if (!row?.body) return null;
    return JSON.parse(row.body);
  } catch {
    return null;
  }
}

function fixtureRow(db, key) {
  if (!key) return null;
  try {
    return (
      db
        .prepare(
          `SELECT m.key, m.date, m.time, m.home, m.away, f.kickoff_utc
           FROM matches m LEFT JOIN match_facts f ON f.match_key = m.key
           WHERE m.key = ?`,
        )
        .get(String(key)) || null
    );
  } catch {
    return null;
  }
}

/** Kick-off in the same epoch seconds StatsHub uses, when it can be read. */
function kickoffOf(fixture, body, explicit) {
  const direct = num(explicit) ?? num(fixture?.kickoff_utc) ?? num(body?.statshub?.kickoff);
  if (direct) return direct;
  const date = fixture?.date || body?.date;
  const time = fixture?.time || body?.time;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || '')) || !/^\d{2}:\d{2}$/.test(String(time || ''))) {
    return null;
  }
  const [year, month, day] = String(date).split('-').map(Number);
  const [hour, minute] = String(time).split(':').map(Number);
  return Date.UTC(year, month - 1, day, hour, minute) / 1000;
}

/** Stable team ids for the two sides, so the corpus can be read by team. */
function teamIds(db, key, home, away) {
  try {
    const facts = db
      .prepare('SELECT home_team_id AS h, away_team_id AS a FROM match_facts WHERE match_key = ?')
      .get(String(key || ''));
    if (facts?.h && facts?.a) return facts;
    if (!home || !away) return null;
    const found = db
      .prepare(
        `SELECT m.home AS home, f.home_team_id AS h, f.away_team_id AS a
         FROM matches m JOIN match_facts f ON f.match_key = m.key
         WHERE (m.home = ? AND m.away = ?) OR (m.home = ? AND m.away = ?)
         ORDER BY m.date DESC LIMIT 1`,
      )
      .get(home, away, away, home);
    if (!found) return null;
    return found.home === home ? { h: found.h, a: found.a } : { h: found.a, a: found.h };
  } catch {
    return null;
  }
}

/**
 * First-goal timings from the corpus for the two sides, before this fixture.
 * Reported only when enough of their stored matches carry a goal timeline;
 * otherwise the page says the timing history is not stored.
 */
function firstGoalHistory(db, ids, date) {
  if (!ids?.h || !ids?.a || !date) return null;
  try {
    const rows = db
      .prepare(
        `SELECT s.first_goal_minute AS minute
         FROM matches m
         JOIN match_facts f ON f.match_key = m.key
         JOIN match_scoring s ON s.match_key = m.key
         WHERE (f.home_team_id = ? OR f.away_team_id = ? OR f.home_team_id = ? OR f.away_team_id = ?)
           AND m.date < ?
         GROUP BY m.key
         ORDER BY m.date DESC
         LIMIT 40`,
      )
      .all(ids.h, ids.h, ids.a, ids.a, String(date));
    const timed = rows.map((row) => num(row.minute)).filter((minute) => minute !== null && minute >= 0);
    if (timed.length < 5) {
      return { stored: rows.length, timed: timed.length, meanMinute: null, before15: null, before30: null };
    }
    const mean = timed.reduce((total, minute) => total + minute, 0) / timed.length;
    return {
      stored: rows.length,
      timed: timed.length,
      meanMinute: Number(mean.toFixed(1)),
      before15: timed.filter((minute) => minute <= 15).length,
      before30: timed.filter((minute) => minute <= 30).length,
    };
  } catch {
    return null;
  }
}

function side(name, rows) {
  return {
    name,
    summary: summarise(rows),
    home: summarise(rows.filter((row) => row.isHome)),
    away: summarise(rows.filter((row) => !row.isHome)),
    results: rows.slice(0, RESULTS).map((row) => ({
      kickoff: row.kickoff,
      isHome: row.isHome,
      opponent: row.opponent,
      score: row.score,
      result: row.result,
    })),
  };
}

/**
 * @param {object} db  better-sqlite3 handle
 * @param {{key?: string, date?: string, home?: string, away?: string,
 *          kickoff?: number|string, form?: object, h2hSummary?: object}} options
 * @returns {object|null} null when neither side has a readable result window
 */
export function buildTeamAnalysis(db, options = {}) {
  const fixture = fixtureRow(db, options.key);
  const body = pathBody(db, options.key);
  const form = options.form || body?.form || null;
  if (!form?.home?.matches?.length && !form?.away?.matches?.length) return null;

  const homeName = options.home || fixture?.home || body?.home || form?.home?.name || '';
  const awayName = options.away || fixture?.away || body?.away || form?.away?.name || '';
  const date = options.date || fixture?.date || body?.date || null;
  const kickoff = kickoffOf(fixture, body, options.kickoff);

  const homeRows = windowRows(form.home?.matches, kickoff);
  const awayRows = windowRows(form.away?.matches, kickoff);
  if (!homeRows.length && !awayRows.length) return null;

  const unique = new Map();
  for (const row of [...homeRows, ...awayRows]) unique.set(String(row.id), row);
  const combined = summarise([...unique.values()]);
  const ids = teamIds(db, options.key, homeName, awayName);

  return {
    source: options.form
      ? 'StatsHub form fetched live for this fixture'
      : 'StatsHub form stored with this match',
    window: WINDOW,
    side: { home: homeName, away: awayName },
    home: side(homeName, homeRows),
    away: side(awayName, awayRows),
    combined: {
      played: combined.played,
      btts: combined.btts,
      over25: combined.over25,
      avgGoals: combined.avgGoals,
    },
    h2h: options.h2hSummary || body?.h2h || null,
    firstGoal: firstGoalHistory(db, ids, date),
  };
}
