#!/usr/bin/env node
/**
 * Re-score every stored match with the served artifact and rewrite
 * `match_predictions`.
 *
 *   node scripts/predict-corpus.mjs
 *
 * Each row is built by `lib/rawRecord.js` from the database itself and scored
 * by `lib/pipeline.js`, the same function the Prediction tab calls, so a stored
 * probability and a live one cannot come from different code. Only Model 1 is
 * stored; the deep RL rollout is prepended live from the same stored rows.
 */
import D from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scoreFixture } from '../lib/pipeline.js';
import { loadRecords, recordFor, RAW_INPUTS } from '../lib/rawRecord.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
const DB_FILE = process.env.HISTORY_SQLITE_FILE || path.join(ROOT, 'data', 'history.sqlite');
const ARTIFACT = path.join(ROOT, 'data', 'predict-model.json');

const artifact = JSON.parse(fs.readFileSync(ARTIFACT, 'utf8'));
if (!artifact.models?.m1) {
  console.error('the artifact has no Model 1');
  process.exit(1);
}
// Only Model 1 is stored; the rollout is a live read, so the artifact's drl is
// detached here rather than simulated 200 times per match.
const m1Only = { ...artifact, models: { m1: artifact.models.m1 } };

const db = new D(DB_FILE);
const loaded = loadRecords(db);
const matches = db
  .prepare("SELECT key, date, time, home, away FROM matches WHERE outcome IN ('1','X','2') ORDER BY date, key")
  .all();

const label = artifact.models.m1.label;
const version = artifact.version;
const stamp = new Date().toISOString();
const trainedUntil = artifact.trained_until;
const trainedRows = artifact.models.m1.trained_rows;

const insert = db.prepare('INSERT OR REPLACE INTO match_predictions VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)');

let written = 0;
let benchmark = 0;
const run = db.transaction((rows) => {
  db.prepare('DELETE FROM match_predictions').run();
  for (const match of matches) {
    const odds = loaded.odds.get(match.key) || null;
    const { values } = recordFor(loaded, {
      date: match.date,
      time: match.time,
      home: match.home,
      away: match.away,
      price: odds ? [odds.home, odds.draw, odds.away] : null,
    });
    const scored = scoreFixture(m1Only, values, { seedKey: match.key });
    const real = RAW_INPUTS.filter((name) => Number.isFinite(Number(values[name]))).length;
    const market = [values.fixture_close_home, values.fixture_close_draw, values.fixture_close_away];
    const priced = market.every((value) => Number.isFinite(Number(value)) && Number(value) > 1);
    let probs = [null, null, null];
    if (priced) {
      const inverse = market.map((value) => 1 / Number(value));
      const sum = inverse.reduce((a, b) => a + b, 0);
      probs = inverse.map((value) => value / sum);
      benchmark += 1;
    }
    rows.push([
      match.key,
      label,
      version,
      trainedRows,
      trainedUntil,
      stamp,
      scored.m1.p1,
      scored.m1.pX,
      scored.m1.p2,
      probs[0],
      probs[1],
      probs[2],
      0,
      real / RAW_INPUTS.length,
      scored.m1.p_over25,
      scored.m1.p_btts,
      JSON.stringify(scored.m1.top),
      scored.m1.lambda_home,
      scored.m1.lambda_away,
    ]);
    written += 1;
  }
  return rows;
});

const rows = [];
run(rows);
for (let index = 0; index < rows.length; index += 500) {
  const slice = rows.slice(index, index + 500);
  const batch = db.transaction((chunk) => chunk.forEach((row) => insert.run(row)));
  batch(slice);
}

db.close();
console.log(`scored ${written.toLocaleString()} stored matches · ${benchmark.toLocaleString()} carry a benchmark close`);
console.log(`wrote match_predictions for ${label} · version ${version} · one run at ${stamp}`);
