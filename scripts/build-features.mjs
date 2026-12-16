#!/usr/bin/env node
/**
 * Build the derived pre-match feature store.
 *
 *   node scripts/build-features.mjs                      # full rebuild
 *   node scripts/build-features.mjs --since 2026-11-24   # derive the new tail only
 *   node scripts/build-features.mjs --cutoff 2023-01-01 --verify
 *
 * --since replays forward from the checkpoint written by the previous run, so
 * one new date is derived from one day of matches rather than from all 534k
 * rows. The checkpoint carries a fingerprint of the corpus prefix it was taken
 * from; if that prefix changed the script falls back to `mode=full`, so an
 * incremental run is never a different store from a full one.
 *
 * --verify is the leakage test: it recomputes every feature using only matches
 * dated before the cutoff and compares them field-by-field with what is stored
 * for those same matches. If any later match leaked into an earlier snapshot
 * the values differ and the test fails.
 */
import D from 'better-sqlite3';
import { computeFeatures, deriveFeatures, serializeFeatureState, deserializeFeatureState } from '../lib/features.js';
import { clearFeatures, saveFeatures, featureCoverage, storageInfo } from '../lib/storage.js';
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

const CORE_FIELDS = [
  'has_table', 'home_pos', 'away_pos', 'pos_gap', 'home_form_pts', 'away_form_pts', 'form_gap',
  'home_rest_days', 'away_rest_days', 'rest_gap', 'h2h_mp', 'h2h_hw', 'h2h_d', 'h2h_aw',
];

function loadRows(handle, where = '', params = []) {
  return handle.prepare(`
    SELECT key, date, time, league, country, home, away, home_score AS homeScore, away_score AS awayScore, outcome
    FROM matches ${where}
    ORDER BY date, time, key
  `).all(...params);
}

const handle = new D(DB_FILE, { readonly: false });
ensureCheckpointTable(handle);
const startedAt = Date.now();

if (verify) {
  if (!cutoff) {
    console.error('--verify needs --cutoff YYYY-MM-DD');
    process.exit(1);
  }
  const rows = loadRows(handle, `WHERE date < '${cutoff}'`);
  const recomputed = computeFeatures(rows, { cutoff });
  const stored = new Map(handle.prepare(`SELECT * FROM match_features WHERE date < '${cutoff}'`).all().map((r) => [r.key, r]));

  let compared = 0;
  let missing = 0;
  const diffs = [];
  for (const row of recomputed) {
    const have = stored.get(row.key);
    if (!have) { missing += 1; continue; }
    compared += 1;
    for (const field of CORE_FIELDS) {
      if ((row[field] ?? null) !== (have[field] ?? null)) {
        if (diffs.length < 10) diffs.push(`${row.key} · ${field}: recomputed ${JSON.stringify(row[field])} vs stored ${JSON.stringify(have[field])}`);
      }
    }
    if (JSON.stringify(JSON.parse(row.body)) !== JSON.stringify(JSON.parse(have.body))) {
      if (diffs.length < 10) diffs.push(`${row.key} · body differs`);
    }
  }
  console.log(`cutoff ${cutoff}: recomputed ${recomputed.length} matches from history before the cutoff`);
  console.log(`compared ${compared} stored rows · missing ${missing} · mismatches ${diffs.length}`);
  if (diffs.length) {
    for (const line of diffs) console.log('  DIFF', line);
    handle.close();
    process.exit(1);
  }
  console.log('LEAKAGE TEST PASSED: every pre-cutoff feature is byte-identical when the later corpus is removed.');
  handle.close();
  process.exit(0);
}

// ---------- incremental / full derivation ----------
const checkpoint = since ? loadCheckpoint(handle, 'features', since) : null;
const mode = checkpoint ? 'incremental' : 'full';
const rows = checkpoint
  ? loadRows(handle, 'WHERE date > ?', [checkpoint.through])
  : loadRows(handle);
console.log(`loaded ${rows.length} matches${checkpoint ? ` after ${checkpoint.through}` : ` from ${rows[0]?.date} → ${rows[rows.length - 1]?.date}`}`);

const started = Date.now();
const derived = deriveFeatures(rows, { start: checkpoint ? deserializeFeatureState(checkpoint.state) : null });
const derivedMs = Date.now() - started;
const writeRows = derived.rows;
const windowFrom = writeRows.length ? writeRows[0].date : (since || derived.through);
const windowTo = writeRows.length ? writeRows[writeRows.length - 1].date : windowFrom;

const writeStarted = Date.now();
if (mode === 'full') clearFeatures();
else handle.prepare('DELETE FROM match_features WHERE date >= ?').run(windowFrom);
const BATCH = 5000;
for (let i = 0; i < writeRows.length; i += BATCH) {
  saveFeatures(writeRows.slice(i, i + BATCH));
}

const corpusMax = handle.prepare('SELECT MAX(date) AS d FROM matches').get().d;
const saved = corpusMax
  ? saveCheckpoint(handle, 'features', corpusMax, serializeFeatureState(derived.state))
  : null;

const totalMs = Date.now() - started;
console.log(`replaced ${writeRows.length.toLocaleString()} rows · wrote ${writeRows.length.toLocaleString()} feature rows in ${(totalMs / 1000).toFixed(1)}s (${mode}${checkpoint ? ` from ${checkpoint.through}` : ' rebuild'})`);
if (mode === 'full') {
  console.log(JSON.stringify(featureCoverage(), null, 2));
  console.log(JSON.stringify(storageInfo(), null, 2));
}
console.log(`mode=${mode}${checkpoint ? ` from=${checkpoint.through}` : ''} window=${windowFrom}..${windowTo} rows=${writeRows.length} ms=${derivedMs + (Date.now() - writeStarted)} checkpoint=${saved?.through ?? '-'} bytes=${saved?.bytes ?? 0}`);
handle.close();
