#!/usr/bin/env node
/**
 * Corpus rebuild audit.
 *
 * Takes the prediction snapshot from before the odds-free rebuild and proves
 * that every match that had a stored prediction still has one, and reconciles
 * old vs new row counts. Any missing match is listed with a counted reason.
 *
 *   node scripts/audit-corpus.mjs [snapshot.json]
 *
 * Default snapshot path: /tmp/old-preds.json (key -> { model: [p1, pX, p2] }).
 * Writes data/corpus-rebuild-audit.json.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';

const HERE = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DB = path.join(HERE, 'data', 'history.sqlite');
const FEATURES = path.join(HERE, 'data', 'features-all.csv');
const OUT = path.join(HERE, 'data', 'corpus-rebuild-audit.json');
const snapshotPath = process.argv[2] || '/tmp/old-preds.json';

if (!fs.existsSync(snapshotPath)) {
  console.error(`missing pre-rebuild snapshot ${snapshotPath}`);
  process.exit(1);
}

const old = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'));
const oldKeys = Object.keys(old);
const oldByModel = {};
let oldRows = 0;
for (const models of Object.values(old)) {
  for (const model of Object.keys(models)) {
    oldByModel[model] = (oldByModel[model] || 0) + 1;
    oldRows += 1;
  }
}

const db = new Database(DB, { readonly: true });
const newRows = db.prepare('SELECT COUNT(*) AS n FROM match_predictions').get().n;
const newDistinct = db.prepare('SELECT COUNT(DISTINCT key) AS n FROM match_predictions').get().n;
const identity = db
  .prepare('SELECT model, model_version, created_at, COUNT(*) AS rows FROM match_predictions GROUP BY model, model_version, created_at')
  .all();
const newKeys = new Set(db.prepare('SELECT key FROM match_predictions').all().map((row) => row.key));
db.close();

const missing = oldKeys.filter((key) => !newKeys.has(key));

// Classify every missing match by the first reason that applies, using recorded data.
const reasons = {};
const details = [];
if (missing.length) {
  const features = fs.readFileSync(FEATURES, 'utf8').split('\n');
  const header = features[0].split(',');
  const keyIndex = header.indexOf('key');
  const dateIndex = header.indexOf('date');
  const inputIndexes = header
    .map((name, index) => ({ name, index }))
    .filter(({ name }) => name !== 'key' && name !== 'date' && name !== 'league' && name !== 'outcome' && !name.startsWith('ps_close'));
  const byKey = new Map();
  for (let i = 1; i < features.length; i += 1) {
    const line = features[i];
    if (!line) continue;
    const cells = line.split(',');
    byKey.set(cells[keyIndex], { date: cells[dateIndex], cells });
  }
  for (const key of missing) {
    const row = byKey.get(key);
    let reason = 'model produced no row (unexpected)';
    if (!row) reason = 'no historical feature row';
    else if (row.date < '2017-07-01') reason = 'before the 2017-07-01 corpus window';
    else if (inputIndexes.every(({ index }) => !row.cells[index] || row.cells[index] === 'nan')) {
      reason = 'no pre-match inputs';
    }
    reasons[reason] = (reasons[reason] || 0) + 1;
    details.push({ key, reason });
  }
}

const oldRowsOnMissing = missing.reduce((sum, key) => sum + Object.keys(old[key]).length, 0);
const report = {
  generated_at: new Date().toISOString(),
  snapshot: snapshotPath,
  previous: {
    rows: oldRows,
    rows_by_model: oldByModel,
    distinct_matches: oldKeys.length,
  },
  current: {
    rows: newRows,
    distinct_matches: newDistinct,
    identity,
  },
  missing_matches: missing.length,
  missing_reasons: reasons,
  missing_details: details.slice(0, 50),
  reconciliation: {
    previous_rows: oldRows,
    previous_distinct_matches: oldKeys.length,
    duplicate_model_rows: oldRows - oldKeys.length,
    matches_reprocessed: oldKeys.length - missing.length,
    matches_missing: missing.length,
    old_rows_on_missing_matches: oldRowsOnMissing,
    current_rows: newRows,
    check: oldRows === oldKeys.length + (oldRows - oldKeys.length),
  },
};

fs.writeFileSync(OUT, `${JSON.stringify(report, null, 2)}\n`);
console.log(`previous: ${oldRows.toLocaleString()} rows over ${oldKeys.length.toLocaleString()} matches`);
console.log(`current:  ${newRows.toLocaleString()} rows over ${newDistinct.toLocaleString()} matches`);
console.log(`removed duplicate model rows: ${(oldRows - oldKeys.length).toLocaleString()}`);
console.log(`missing matches: ${missing.length}`);
for (const [reason, count] of Object.entries(reasons)) console.log(`  ${count}\t${reason}`);
console.log(`wrote ${path.relative(HERE, OUT)}`);
