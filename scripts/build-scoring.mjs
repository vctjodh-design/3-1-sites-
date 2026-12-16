#!/usr/bin/env node
/**
 * Derive and store scoring timings for every match already in the database:
 * goal minutes, first-goal minute and side, the 15-minute buckets, the late and
 * first-half splits. New writes store these automatically; this fills the rows
 * that were imported before the table existed.
 *
 *   node scripts/build-scoring.mjs [--verify]
 */
import D from 'better-sqlite3';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { saveScoring, scoringStats } from '../lib/scoring.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
const DB_FILE = process.env.HISTORY_SQLITE_FILE || path.join(ROOT, 'data', 'history.sqlite');

const db = new D(DB_FILE);
db.pragma('journal_mode = WAL');

const matches = db
  .prepare('SELECT key, date, outcome, home_score, away_score FROM matches')
  .all();
const eventRows = db
  .prepare("SELECT match_key, minute, side, body FROM match_events WHERE type = 'goal' ORDER BY match_key, minute")
  .all();

const goalsByKey = new Map();
for (const row of eventRows) {
  let player = null;
  try {
    const body = row.body ? JSON.parse(row.body) : null;
    player = body?.player || body?.scorer || null;
  } catch { player = null; }
  const list = goalsByKey.get(row.match_key) || [];
  list.push({ minute: row.minute, side: row.side, player });
  goalsByKey.set(row.match_key, list);
}

let written = 0;
let withTimeline = 0;
const run = db.transaction(() => {
  for (const match of matches) {
    const goals = goalsByKey.get(match.key) || [];
    if (goals.length) withTimeline += 1;
    saveScoring(db, {
      key: match.key,
      date: match.date,
      outcome: match.outcome,
      homeScore: match.home_score,
      awayScore: match.away_score,
      matchEvents: { goals },
    });
    written += 1;
  }
});
run();

console.log(`scored ${written.toLocaleString()} matches · ${withTimeline.toLocaleString()} carry a goal timeline`);
console.log(JSON.stringify(scoringStats(db), null, 2));

if (process.argv.includes('--verify')) {
  const missing = db
    .prepare(`
      SELECT COUNT(*) AS n FROM matches m
       LEFT JOIN match_scoring s ON s.key = m.key
       WHERE s.key IS NULL
    `)
    .get().n;
  const unplayed = db
    .prepare(`
      SELECT COUNT(*) AS n FROM match_scoring
       WHERE (goals_home IS NOT NULL OR goals_away IS NOT NULL)
         AND first_goal_minute IS NULL AND total_goals > 0
    `)
    .get().n;
  console.log(`verify: ${missing} match(es) without a scoring row · ${unplayed} with goals but no first-goal minute`);
  if (missing) process.exitCode = 1;
}

db.close();
