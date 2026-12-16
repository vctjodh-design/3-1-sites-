#!/usr/bin/env node
/**
 * Build the engineered rating store (Elo, rolling windows, congestion).
 *
 *   node scripts/build-ratings.mjs                      # full rebuild
 *   node scripts/build-ratings.mjs --since 2026-11-24   # derive the new tail only
 *   node scripts/build-ratings.mjs --cutoff 2023-01-01 --verify
 *
 * --since continues from the checkpoint written by the previous run and replays
 * only the matches after it, so a single-date job costs one day of matches
 * instead of the whole corpus. The checkpoint is fingerprinted against the
 * stored corpus prefix: if that prefix changed (first run, earlier edit, deleted
 * rows) the script says `mode=full` and rebuilds everything, which is the same
 * output it would have produced anyway.
 */
import D from 'better-sqlite3';
import { computeRatings, deriveRatings, serializeRatingsState, deserializeRatingsState } from '../lib/ratings.js';
import { loadCheckpoint, saveCheckpoint, ensureCheckpointTable } from '../lib/deriveCheckpoints.js';

const DB_FILE = process.env.HISTORY_SQLITE_FILE || new URL('../data/history.sqlite', import.meta.url).pathname;
const args = process.argv.slice(2);
const cutoffIndex = args.indexOf('--cutoff');
const cutoff = cutoffIndex >= 0 ? args[cutoffIndex + 1] : null;
const verify = args.includes('--verify');
const sinceIndex = args.indexOf('--since');
const since = sinceIndex >= 0 ? args[sinceIndex + 1] : null;
if (since && !/^\d{4}-\d{2}-\d{2}$/.test(since)) {
  console.error('--since needs a YYYY-MM-DD date');
  process.exit(1);
}

const FIELDS = [
  'elo_home', 'elo_away', 'elo_diff', 'elo_exp_home',
  'home_pts5', 'away_pts5', 'home_pts10', 'away_pts10',
  'home_gf5', 'home_ga5', 'away_gf5', 'away_ga5',
  'home_gf10', 'home_ga10', 'away_gf10', 'away_ga10',
  'home_venue_pts5', 'away_venue_pts5',
  'home_matches7', 'home_matches14', 'home_matches28',
  'away_matches7', 'away_matches14', 'away_matches28',
  'home_history', 'away_history',
];

const db = new D(DB_FILE);
db.exec(`
  CREATE TABLE IF NOT EXISTS match_ratings (
    key TEXT PRIMARY KEY REFERENCES matches(key) ON DELETE CASCADE,
    date TEXT NOT NULL,
    elo_home REAL, elo_away REAL, elo_diff REAL, elo_exp_home REAL,
    home_pts5 INTEGER, away_pts5 INTEGER, home_pts10 INTEGER, away_pts10 INTEGER,
    home_gf5 INTEGER, home_ga5 INTEGER, away_gf5 INTEGER, away_ga5 INTEGER,
    home_gf10 INTEGER, home_ga10 INTEGER, away_gf10 INTEGER, away_ga10 INTEGER,
    home_venue_pts5 INTEGER, away_venue_pts5 INTEGER,
    home_matches7 INTEGER, home_matches14 INTEGER, home_matches28 INTEGER,
    away_matches7 INTEGER, away_matches14 INTEGER, away_matches28 INTEGER,
    home_history INTEGER, away_history INTEGER
  );
  CREATE INDEX IF NOT EXISTS match_ratings_date_idx ON match_ratings(date);
`);
ensureCheckpointTable(db);

const SELECT_ROWS = `
  SELECT key, date, time, league, country, home, away, home_score AS homeScore, away_score AS awayScore, outcome
  FROM matches
`;

if (verify) {
  if (!cutoff) { console.error('--verify needs --cutoff YYYY-MM-DD'); process.exit(1); }
  const rows = db.prepare(`${SELECT_ROWS} ORDER BY date, time, key`).all();
  const recomputed = computeRatings(rows, { cutoff });
  const stored = new Map(db.prepare(`SELECT * FROM match_ratings WHERE date < '${cutoff}'`).all().map((r) => [r.key, r]));
  let compared = 0, missing = 0;
  const diffs = [];
  for (const row of recomputed) {
    const have = stored.get(row.key);
    if (!have) { missing += 1; continue; }
    compared += 1;
    for (const field of FIELDS) {
      if (row[field] !== have[field]) {
        if (diffs.length < 10) diffs.push(`${row.key} · ${field}: ${row[field]} vs ${have[field]}`);
      }
    }
  }
  console.log(`cutoff ${cutoff}: recomputed ${recomputed.length} · compared ${compared} · missing ${missing} · mismatches ${diffs.length}`);
  for (const d of diffs) console.log('  DIFF', d);
  if (diffs.length) process.exit(1);
  console.log('LEAKAGE TEST PASSED (ratings): every pre-cutoff rating is identical when later matches are removed.');
  db.close();
  process.exit(0);
}

// ---------- incremental / full derivation ----------
const checkpoint = since ? loadCheckpoint(db, 'ratings', since) : null;
const mode = checkpoint ? 'incremental' : 'full';
const rows = checkpoint
  ? db.prepare(`${SELECT_ROWS} WHERE date > ? ORDER BY date, time, key`).all(checkpoint.through)
  : db.prepare(`${SELECT_ROWS} ORDER BY date, time, key`).all();

const started = Date.now();
const derived = deriveRatings(rows, { start: checkpoint ? deserializeRatingsState(checkpoint.state) : null });
const elapsed = Date.now() - started;

// A replay starts at the checkpoint date, so every rewritten row is newer.
// Full rebuilds replace the whole store.
const writeRows = derived.rows;
const windowFrom = writeRows.length ? writeRows[0].date : (since || derived.through);
const windowTo = writeRows.length ? writeRows[writeRows.length - 1].date : windowFrom;

const insert = db.prepare(`
  INSERT INTO match_ratings (key, date, elo_home, elo_away, elo_diff, elo_exp_home,
    home_pts5, away_pts5, home_pts10, away_pts10, home_gf5, home_ga5, away_gf5, away_ga5,
    home_gf10, home_ga10, away_gf10, away_ga10, home_venue_pts5, away_venue_pts5,
    home_matches7, home_matches14, home_matches28, away_matches7, away_matches14, away_matches28,
    home_history, away_history)
  VALUES (@key, @date, @elo_home, @elo_away, @elo_diff, @elo_exp_home,
    @home_pts5, @away_pts5, @home_pts10, @away_pts10, @home_gf5, @home_ga5, @away_gf5, @away_ga5,
    @home_gf10, @home_ga10, @away_gf10, @away_ga10, @home_venue_pts5, @away_venue_pts5,
    @home_matches7, @home_matches14, @home_matches28, @away_matches7, @away_matches14, @away_matches28,
    @home_history, @away_history)
  ON CONFLICT(key) DO UPDATE SET
    date=excluded.date, elo_home=excluded.elo_home, elo_away=excluded.elo_away, elo_diff=excluded.elo_diff,
    elo_exp_home=excluded.elo_exp_home, home_pts5=excluded.home_pts5, away_pts5=excluded.away_pts5,
    home_pts10=excluded.home_pts10, away_pts10=excluded.away_pts10, home_gf5=excluded.home_gf5,
    home_ga5=excluded.home_ga5, away_gf5=excluded.away_gf5, away_ga5=excluded.away_ga5,
    home_gf10=excluded.home_gf10, home_ga10=excluded.home_ga10, away_gf10=excluded.away_gf10,
    away_ga10=excluded.away_ga10, home_venue_pts5=excluded.home_venue_pts5, away_venue_pts5=excluded.away_venue_pts5,
    home_matches7=excluded.home_matches7, home_matches14=excluded.home_matches14, home_matches28=excluded.home_matches28,
    away_matches7=excluded.away_matches7, away_matches14=excluded.away_matches14, away_matches28=excluded.away_matches28,
    home_history=excluded.home_history, away_history=excluded.away_history
`);

const writeStarted = Date.now();
db.transaction((items) => {
  if (mode === 'full') db.prepare('DELETE FROM match_ratings').run();
  else db.prepare('DELETE FROM match_ratings WHERE date >= ?').run(windowFrom);
  for (const item of items) insert.run(item);
})(writeRows);

const corpusMax = db.prepare('SELECT MAX(date) AS d, COUNT(*) AS n FROM matches').get();
const saved = corpusMax.d
  ? saveCheckpoint(db, 'ratings', corpusMax.d, serializeRatingsState(derived.state))
  : null;

const sample = db.prepare('SELECT COUNT(*) AS n, MIN(date) AS a, MAX(date) AS b FROM match_ratings').get();
const totalMs = Date.now() - started;
console.log(`wrote ${writeRows.length.toLocaleString()} rating rows in ${(totalMs / 1000).toFixed(1)}s (${mode}${checkpoint ? ` from ${checkpoint.through}` : ' rebuild'}; store ${sample.n.toLocaleString()} rows · ${sample.a} → ${sample.b})`);
console.log(`mode=${mode}${checkpoint ? ` from=${checkpoint.through}` : ''} window=${windowFrom}..${windowTo} rows=${writeRows.length} ms=${Date.now() - writeStarted + elapsed} checkpoint=${saved?.through ?? '-'} bytes=${saved?.bytes ?? 0}`);
db.close();
