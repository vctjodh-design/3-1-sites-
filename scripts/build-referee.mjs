#!/usr/bin/env node
/**
 * Referee history as a control feature, computed strictly from earlier dates.
 *
 * A referee's prior home-win rate and goals per match are taken from matches
 * with a strictly earlier date, so a fixture can never contribute to its own
 * control value. This is the only in-match-adjacent information used, and only
 * through its history.
 */
import D from 'better-sqlite3';

const DB_FILE = process.env.HISTORY_SQLITE_FILE || new URL('../data/history.sqlite', import.meta.url).pathname;
const db = new D(DB_FILE);

db.exec(`
  CREATE TABLE IF NOT EXISTS match_referee (
    key TEXT PRIMARY KEY REFERENCES matches(key) ON DELETE CASCADE,
    date TEXT NOT NULL,
    ref_matches INTEGER,
    ref_home_rate REAL,
    ref_goals REAL
  );
`);

const rows = db.prepare(`
  SELECT s.key, m.date, s.referee, s.fthg, s.ftag
  FROM sharp_odds s JOIN matches m ON m.key = s.key
  WHERE s.referee IS NOT NULL AND s.referee <> '' AND s.fthg IS NOT NULL AND s.ftag IS NOT NULL
  ORDER BY m.date, s.key
`).all();

const stats = new Map(); // referee -> {n, homeWins, goals}
const out = [];
let i = 0;
while (i < rows.length) {
  const date = rows[i].date;
  const group = [];
  while (i < rows.length && rows[i].date === date) { group.push(rows[i]); i += 1; }

  for (const row of group) {
    const s = stats.get(row.referee) || { n: 0, homeWins: 0, goals: 0 };
    // Smoothed toward league priors so a debutant is not a spurious extreme.
    out.push({
      key: row.key, date: row.date,
      ref_matches: s.n,
      ref_home_rate: (s.homeWins + 0.5 * 12) / (s.n + 12),
      ref_goals: (s.goals + 2.6 * 12) / (s.n + 12),
    });
  }

  for (const row of group) {
    const s = stats.get(row.referee) || { n: 0, homeWins: 0, goals: 0 };
    s.n += 1;
    if (row.fthg > row.ftag) s.homeWins += 1;
    s.goals += row.fthg + row.ftag;
    stats.set(row.referee, s);
  }
}

const insert = db.prepare(`
  INSERT INTO match_referee (key, date, ref_matches, ref_home_rate, ref_goals)
  VALUES (@key, @date, @ref_matches, @ref_home_rate, @ref_goals)
  ON CONFLICT(key) DO UPDATE SET
    date=excluded.date, ref_matches=excluded.ref_matches,
    ref_home_rate=excluded.ref_home_rate, ref_goals=excluded.ref_goals
`);
const tx = db.transaction((items) => {
  db.prepare('DELETE FROM match_referee').run();
  for (const item of items) insert.run(item);
});
tx(out);
console.log(`referee history: ${out.length.toLocaleString()} rows · ${stats.size} referees`);
console.log(db.prepare('SELECT ROUND(AVG(ref_matches),1) avg_prior, MAX(ref_matches) max_prior FROM match_referee').get());
db.close();
