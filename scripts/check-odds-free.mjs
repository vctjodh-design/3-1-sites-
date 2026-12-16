#!/usr/bin/env node
/**
 * Leakage and provenance gate for the served stack.
 *
 *   node scripts/check-odds-free.mjs
 *
 * The contract:
 *   1. the artifact serves exactly Model 1 and the deep RL model;
 *   2. every input is a stored database column from `lib/rawRecord.js` — no
 *      derived feature (form points, goal difference, table position, Elo,
 *      rolling average) and no aggregate is allowed in either matrix;
 *   3. the fixture's own block carries prices and kick-off time only, so a
 *      result can never reach its own input;
 *   4. the deep RL environment reads the odds-free subset: odds never train it;
 *   5. the corpus holds one label, one version, one run and complete rows.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { RAW_INPUTS, RAW_ODDS_FREE, RAW_WINDOW, HISTORY_FIELDS, FIXTURE_FIELDS } from '../lib/rawRecord.js';

const HERE = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const ARTIFACT = path.join(HERE, 'data', 'predict-model.json');
const DB = path.join(HERE, 'data', 'history.sqlite');

const DERIVED_TABLES = /match_features|match_ratings|match_lineup_features|match_referee|team_windows|player_windows|sharp_odds/i;
const PRICE = /close_(home|draw|away)$|price_known$/;
const RESULT_FIELD = /score|goals|outcome|xg|shots|possession|pass_accuracy|corners|tackles|interceptions/i;

const problems = [];
const fail = (message) => problems.push(message);

if (!fs.existsSync(ARTIFACT)) fail(`missing artifact ${ARTIFACT}`);
if (!fs.existsSync(DB)) fail(`missing database ${DB}`);

let artifact = null;
if (fs.existsSync(ARTIFACT)) {
  artifact = JSON.parse(fs.readFileSync(ARTIFACT, 'utf8'));
  if (!artifact.version) fail('artifact has no version, so stored rows cannot be tied to it');

  /* 1 — what is served */
  const models = artifact.models || {};
  const keys = Object.keys(models);
  if (keys.join(',') !== 'm1,drl') fail(`artifact must serve exactly m1 and drl (found ${keys.join(', ') || 'none'})`);

  /* 2 — the input is the database, column by column */
  const declared = artifact.raw_inputs || {};
  if (JSON.stringify(declared.inputs) !== JSON.stringify(RAW_INPUTS)) {
    fail('artifact does not declare exactly the stored columns in lib/rawRecord.js');
  }
  if (JSON.stringify(declared.odds_free) !== JSON.stringify(RAW_ODDS_FREE)) {
    fail('artifact does not declare the odds-free subset in lib/rawRecord.js');
  }
  if (declared.window !== RAW_WINDOW) fail(`artifact window ${declared.window} is not ${RAW_WINDOW} stored matches per side`);
  if (JSON.stringify(declared.history_fields) !== JSON.stringify(HISTORY_FIELDS)) fail('artifact history columns differ from lib/rawRecord.js');
  if (JSON.stringify(declared.fixture_fields) !== JSON.stringify(FIXTURE_FIELDS)) fail('artifact fixture columns differ from lib/rawRecord.js');
  for (const table of declared.tables || []) {
    if (DERIVED_TABLES.test(table)) fail(`artifact reads the derived table "${table}"; only recorded rows may be used`);
  }
  for (const required of ['matches', 'team_match_stats', 'match_facts', 'odds_snapshots']) {
    if (!(declared.tables || []).includes(required)) fail(`artifact does not list the recorded table "${required}"`);
  }

  /* 3 — the fixture's own block may not carry a result */
  for (const name of RAW_INPUTS.filter((entry) => entry.startsWith('fixture_'))) {
    const field = name.slice('fixture_'.length);
    if (RESULT_FIELD.test(field)) fail(`fixture input "${name}" is a result field, not a pre-match record`);
  }

  /* 4 — Model 1 */
  const m1 = models.m1;
  if (!m1) fail('artifact has no Model 1');
  if (m1) {
    if (m1.status !== 'active') fail('Model 1 is not active');
    if (!m1.label?.startsWith('Model 1')) fail('Model 1 needs its contract label');
    if (JSON.stringify(m1.features) !== JSON.stringify(RAW_INPUTS)) {
      fail('Model 1 does not read exactly the stored columns (order matters: scoring is positional)');
    }
    if (m1.features.length !== new Set(m1.features).size) fail('Model 1 repeats an input column');
    if (!m1.coef?.length || !m1.coef.every((row) => row.length === RAW_INPUTS.length)) fail('Model 1 coefficients do not cover every column');
    if (m1.mean?.length !== RAW_INPUTS.length || m1.scale?.length !== RAW_INPUTS.length || m1.fill?.length !== RAW_INPUTS.length) {
      fail('Model 1 scaler or fill vector does not cover every column');
    }
    if (!m1.coef?.every((row) => row.every((value) => Number.isFinite(value)))) fail('Model 1 has a non-finite coefficient');
  }

  /* 5 — heads read the same matrix */
  for (const [key, head] of Object.entries(artifact.heads || {})) {
    if (JSON.stringify(head.features) !== JSON.stringify(RAW_INPUTS)) {
      fail(`head "${key}" does not read exactly the stored columns`);
    }
    if (key === 'score') {
      if (!head.home?.coef?.length || !head.away?.coef?.length) fail('score head is missing its goal models');
      if (!Array.isArray(head.classes) || !head.classes.length) fail('score head has no classes');
    } else if (!head.coef?.[0]?.length || !Number.isFinite(head.intercept?.[0])) {
      fail(`head "${key}" is missing coefficients`);
    }
  }

  /* 6 — the deep RL model, and its odds-free environment */
  const drl = models.drl;
  if (!drl?.label?.startsWith('Deep RL')) fail('the deep RL model is missing its contract label');
  if (drl) {
    if (drl.status !== 'active') fail('the deep RL model is not the active served model');
    if (!Number.isFinite(drl.runs) || drl.runs < 200) fail('the deep RL model has no rollout size');
    if (!Array.isArray(drl.goal_shape) || drl.goal_shape.length !== 18) fail('the deep RL model has no 18-bucket goal shape');
    if (!Array.isArray(drl.actions) || drl.actions.length < 2) fail('the deep RL model has no action set');
    if (!drl.net?.layers?.length || drl.net.layers.length < 3) fail('the deep RL model is not a deep network');
    if (!drl.environment?.weights?.length) fail('the deep RL model has no learned scoring environment');
    if (!drl.environment?.trained_matches) fail('the scoring environment was not fitted on matches');
    if (JSON.stringify(drl.environment?.features) !== JSON.stringify(RAW_ODDS_FREE)) {
      fail('the scoring environment does not read exactly the odds-free stored columns');
    }
    for (const name of drl.environment?.features || []) {
      if (PRICE.test(name)) fail(`the scoring environment reads a price column "${name}"`);
      if (!RAW_INPUTS.includes(name)) fail(`the scoring environment reads "${name}", which is not a stored column`);
    }
    if (drl.environment?.weights.length !== RAW_ODDS_FREE.length + 1) {
      fail('the scoring environment has one weight per stored column plus an intercept; the count does not match');
    }
    if (!drl.trained_rows) fail('the deep RL model has no training rows');
  }
}

/* 7 — the corpus those models wrote */
if (fs.existsSync(DB) && artifact) {
  const db = new Database(DB, { readonly: true });
  const rows = db.prepare('SELECT model, COUNT(*) AS n FROM match_predictions GROUP BY model').all();
  if (!rows.length) fail('match_predictions is empty');
  const label = artifact.models?.m1?.label;
  if (rows.length !== 1 || rows[0].model !== label) {
    fail(`corpus must hold exactly "${label}" (found ${rows.map((row) => row.model).join(', ') || 'none'})`);
  }
  const totalKeys = db.prepare('SELECT COUNT(DISTINCT key) AS n FROM match_predictions').get().n;
  const finished = db.prepare("SELECT COUNT(*) AS n FROM matches WHERE outcome IN ('1','X','2')").get().n;
  if (rows[0]?.n !== totalKeys) fail('Model 1 does not cover every stored match');
  if (totalKeys !== finished) fail(`${finished - totalKeys} finished matches have no stored prediction`);
  const bad = db.prepare('SELECT COUNT(*) AS n FROM match_predictions WHERE p1 IS NULL OR pX IS NULL OR p2 IS NULL').get();
  if (bad.n) fail(`${bad.n} stored rows have missing probabilities`);
  const sum = db.prepare('SELECT COUNT(*) AS n FROM match_predictions WHERE ABS(p1 + pX + p2 - 1) > 1e-6').get();
  if (sum.n) fail(`${sum.n} stored rows do not sum to one`);
  const stale = db.prepare('SELECT COUNT(*) AS n FROM match_predictions WHERE model_version IS NULL OR model_version != ?').get(artifact.version ?? '');
  if (stale.n) fail(`${stale.n} stored rows were not produced by artifact ${artifact.version}`);
  const goals = db.prepare('SELECT COUNT(*) AS n FROM match_predictions WHERE p_over25 IS NULL OR p_btts IS NULL OR score_top IS NULL OR p_over25 < 0 OR p_over25 > 1 OR p_btts < 0 OR p_btts > 1').get();
  if (goals.n) fail(`${goals.n} rows are missing a goal or score prediction`);
  const lambdas = db.prepare('SELECT COUNT(*) AS n FROM match_predictions WHERE lambda_home IS NULL OR lambda_away IS NULL OR lambda_home <= 0 OR lambda_away <= 0').get();
  if (lambdas.n) fail(`${lambdas.n} rows are missing their expected goals`);
  const runs = db.prepare('SELECT COUNT(DISTINCT created_at) AS runs FROM match_predictions').get();
  if (runs.runs !== 1) fail(`corpus spans ${runs.runs} regeneration runs`);
  const benchmark = db.prepare('SELECT COUNT(*) AS n FROM match_predictions WHERE market1 IS NOT NULL').get();
  const total = rows[0]?.n || 0;
  db.close();
  if (problems.length === 0) {
    console.log(`corpus: ${total.toLocaleString()} rows · ${totalKeys.toLocaleString()} matches · ${benchmark.n.toLocaleString()} with a benchmark close`);
    console.log(`version ${artifact.version} · one run · the deep RL model is the served prediction`);
  }
}

if (problems.length) {
  console.error('STORED-DATA CHECK FAILED');
  for (const problem of problems) console.error(`  ✗ ${problem}`);
  process.exit(1);
}

console.log(`artifact: Model 1 + deep RL · ${RAW_INPUTS.length} stored columns (${RAW_ODDS_FREE.length} without a price) · window ${RAW_WINDOW} matches per side`);
console.log('no derived feature reaches a model; stored-data check passed');
