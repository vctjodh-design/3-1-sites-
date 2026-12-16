#!/usr/bin/env node
/**
 * Seed the checkpoint ladder used by back-dated Process runs.
 *
 *   node scripts/build-checkpoints.mjs
 *   RUNG_STRIDE_DAYS=14 RUNG_BACK_DAYS=120 node scripts/build-checkpoints.mjs
 *
 * A back-dated range needs the derivation state as of the day before it starts
 * without replaying the corpus from 2017. This script walks the corpus once and
 * writes a checkpoint (a "rung") every stride days across the last `back` days,
 * so `build-ratings.mjs --since D` / `build-features.mjs --since D` can pick the
 * newest rung before D. Rungs inside the horizon are preserved by
 * saveCheckpoint's retention; job checkpoints are still only the newest two.
 */
import D from 'better-sqlite3';
import { deriveRatings, serializeRatingsState } from '../lib/ratings.js';
import { deriveFeatures, serializeFeatureState } from '../lib/features.js';
import { ensureCheckpointTable, saveCheckpoint } from '../lib/deriveCheckpoints.js';

const DB_FILE = process.env.HISTORY_SQLITE_FILE || new URL('../data/history.sqlite', import.meta.url).pathname;
const STRIDE = Math.max(1, Number(process.env.RUNG_STRIDE_DAYS) || 14);
const BACK = Math.max(STRIDE, Number(process.env.RUNG_BACK_DAYS) || 120);
const DAY_MS = 86400000;

const db = new D(DB_FILE);
ensureCheckpointTable(db);

const rows = db.prepare(`
  SELECT key, date, time, league, country, home, away, home_score AS homeScore, away_score AS awayScore, outcome
  FROM matches
  ORDER BY date, time, key
`).all();
if (!rows.length) {
  console.error('no matches stored; nothing to checkpoint');
  process.exit(1);
}
const maxDate = rows[rows.length - 1].date;

function daysBeforeMax(date) {
  return Math.round((Date.parse(`${maxDate}T00:00:00Z`) - Date.parse(`${date}T00:00:00Z`)) / DAY_MS);
}

const boundaries = new Set();
for (const row of rows) {
  const delta = daysBeforeMax(row.date);
  if (delta <= BACK && delta % STRIDE === 0) boundaries.add(row.date);
}
boundaries.add(maxDate);
const keepDates = [...boundaries];

/** Walk the corpus once per derivation, snapshotting the state at each rung. */
function seed(kind, derive, serializeState) {
  const started = Date.now();
  let state = null;
  let segment = [];
  let index = 0;
  const rungs = [];
  const flush = (date) => {
    const result = derive(segment, { start: state, collect: false });
    state = result.state;
    segment = [];
    const saved = saveCheckpoint(db, kind, date, serializeState(state), { rung: true });
    rungs.push({ date, ...saved });
    console.log(`  ${kind} rung ${date} · ${saved.matches.toLocaleString()} matches · ${(saved.bytes / 1e6).toFixed(1)} MB`);
  };

  while (index < rows.length) {
    const date = rows[index].date;
    while (index < rows.length && rows[index].date === date) {
      segment.push(rows[index]);
      index += 1;
    }
    if (boundaries.has(date)) flush(date);
  }
  // Keep the ladder bounded: this run's rungs plus the two newest checkpoints.
  // Otherwise every re-seed at a new max date leaves another full ladder behind.
  const keepNewest = db.prepare('SELECT through_date FROM derive_checkpoints WHERE kind = ? ORDER BY through_date DESC LIMIT 2').all(kind).map((row) => row.through_date);
  const keep = new Set([...keepDates, ...keepNewest]);
  const removed = db.prepare('SELECT through_date FROM derive_checkpoints WHERE kind = ?').all(kind)
    .filter((row) => !keep.has(row.through_date));
  for (const row of removed) {
    db.prepare('DELETE FROM derive_checkpoints WHERE kind = ? AND through_date = ?').run(kind, row.through_date);
  }
  console.log(`${kind}: ${rungs.length} rungs · pruned ${removed.length} stale · ${((Date.now() - started) / 1000).toFixed(1)}s`);
  return rungs;
}

const startedAt = Date.now();
const ratings = seed('ratings', deriveRatings, serializeRatingsState);
const features = seed('features', deriveFeatures, serializeFeatureState);
console.log(`mode=ladder stride=${STRIDE} back=${BACK} rungs=${ratings.length}/${features.length} from=${maxDate} ms=${Date.now() - startedAt}`);
db.close();
