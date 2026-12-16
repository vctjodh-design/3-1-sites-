/**
 * Durable snapshots of the sequential derivation state.
 *
 * Ratings and pre-match features are computed match-by-match in date order, so
 * the state after one date is enough to derive any later date without replaying
 * the 534k-row corpus. A snapshot is only reused when the corpus prefix it was
 * taken from is provably unchanged: it records the row count plus a cheap
 * fingerprint (last processed_at, score sum, name lengths) of every match up to
 * its date. Any insert, delete or rewrite inside that prefix makes the
 * fingerprint miss and the caller falls back to a full rebuild.
 *
 * Two kinds of snapshot are kept:
 *   · job checkpoints — written after every successful derive, newest two kept,
 *     so re-processing the latest date replays one day;
 *   · rungs — a sparse ladder (every RUNG_STRIDE_DAYS over the last
 *     RUNG_BACK_DAYS, see scripts/build-checkpoints.mjs) so a back-dated range
 *     can start near its own date instead of from 2017.
 */
import zlib from 'node:zlib';

export function ensureCheckpointTable(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS derive_checkpoints (
      kind TEXT NOT NULL,
      through_date TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      matches_count INTEGER NOT NULL,
      payload BLOB NOT NULL,
      saved_at TEXT NOT NULL,
      rung INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (kind, through_date)
    )
  `);
  const columns = db.prepare('PRAGMA table_info(derive_checkpoints)').all().map((column) => column.name);
  if (!columns.includes('rung')) {
    db.exec('ALTER TABLE derive_checkpoints ADD COLUMN rung INTEGER NOT NULL DEFAULT 0');
  }
}

/**
 * Cheap, order-insensitive signature of the matches that actually feed the
 * derivations up to and including a date: how many, which dates, and the result
 * and team-name bytes. Deliberately excludes processed_at — re-processing an
 * older date rewrites that timestamp while leaving every input identical, and a
 * checkpoint must survive that (otherwise one backfill forces a full rebuild of
 * the whole tail). A change of match count, date, score, or team-name length
 * still invalidates it.
 */
export function corpusFingerprint(db, through) {
  const row = db.prepare(`
    SELECT COUNT(*) AS n,
           COALESCE(MIN(date), '') AS first_date,
           COALESCE(MAX(date), '') AS last_date,
           COALESCE(SUM(home_score), 0) AS goals_home,
           COALESCE(SUM(away_score), 0) AS goals_away,
           COALESCE(SUM(home_score * away_score), 0) AS goals_pair,
           COALESCE(SUM(LENGTH(home) + LENGTH(away)), 0) AS name_bytes
    FROM matches
    WHERE date <= ?
  `).get(through);
  return {
    count: row.n,
    signature: [row.n, row.first_date, row.last_date, row.goals_home, row.goals_away, row.goals_pair, row.name_bytes].join('|'),
  };
}

/**
 * Newest checkpoint strictly before `beforeDate`, hydrated, or null when there
 * is none or its fingerprint no longer matches the stored corpus prefix.
 */
export function loadCheckpoint(db, kind, beforeDate) {
  ensureCheckpointTable(db);
  // Walk back past stale candidates: a checkpoint can go out of date while the
  // one before it is still perfectly usable, and silently giving up would turn a
  // small replay into a full-corpus rebuild.
  const rows = db.prepare(`
    SELECT through_date, fingerprint, matches_count, payload
    FROM derive_checkpoints
    WHERE kind = ? AND through_date < ?
    ORDER BY through_date DESC
    LIMIT 8
  `).all(kind, beforeDate);
  for (const row of rows) {
    const now = corpusFingerprint(db, row.through_date);
    if (now.count !== row.matches_count || now.signature !== row.fingerprint) continue;
    try {
      return { through: row.through_date, state: JSON.parse(zlib.gunzipSync(row.payload).toString('utf8')) };
    } catch {
      continue;
    }
  }
  return null;
}

/**
 * Store the state as of `through`.
 *
 * Retention: the two newest checkpoints are always kept (a job that re-processes
 * the newest date replays from the one before it), plus every ladder rung inside
 * the horizon so a back-dated range keeps its nearby starting point.
 */
export function saveCheckpoint(db, kind, through, state, { rung = false, horizonDays = 150 } = {}) {
  ensureCheckpointTable(db);
  const fingerprint = corpusFingerprint(db, through);
  const payload = zlib.gzipSync(Buffer.from(JSON.stringify(state)));
  db.prepare(`
    INSERT INTO derive_checkpoints (kind, through_date, fingerprint, matches_count, payload, saved_at, rung)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(kind, through_date) DO UPDATE SET
      fingerprint = excluded.fingerprint,
      matches_count = excluded.matches_count,
      payload = excluded.payload,
      saved_at = excluded.saved_at,
      rung = MAX(excluded.rung, derive_checkpoints.rung)
  `).run(kind, through, fingerprint.signature, fingerprint.count, payload, new Date().toISOString(), rung ? 1 : 0);

  const newest = db.prepare('SELECT MAX(through_date) AS d FROM derive_checkpoints WHERE kind = ?').get(kind).d;
  const cutoff = new Date(Date.parse(`${newest}T00:00:00Z`) - horizonDays * 86400000).toISOString().slice(0, 10);
  db.prepare(`
    DELETE FROM derive_checkpoints
    WHERE kind = ?
      AND NOT (
        through_date IN (
          SELECT through_date FROM derive_checkpoints WHERE kind = ? ORDER BY through_date DESC LIMIT 2
        )
        OR (rung = 1 AND through_date >= ?)
      )
  `).run(kind, kind, cutoff);
  return { through, matches: fingerprint.count, bytes: payload.length };
}
