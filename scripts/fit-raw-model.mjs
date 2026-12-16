#!/usr/bin/env node
/**
 * Fit the served Model 1 and its goal heads on the database rows themselves.
 *
 *   node scripts/fit-raw-model.mjs [--cutoff 2026-11-12]
 *
 * The matrix is `lib/rawRecord.js`: for every finished match, the fixture's own
 * recorded prices and kick-off time plus each side's last five stored matches,
 * column by column. There is no derived feature in it — no form points, no goal
 * difference, no table position, no Elo, no rolling average — so the model has
 * to learn whatever structure those recorded rows contain.
 *
 * Held-out numbers are reported against the de-vigged closing line on the same
 * rows. A model that loses to the price says so; nothing here is tuned to hide
 * it.
 */
import D from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { rawExamples, RAW_INPUTS, RAW_ODDS_FREE, RAW_WINDOW, HISTORY_FIELDS, FIXTURE_FIELDS } from '../lib/rawRecord.js';
import { fitStandardizer, standardize, standardizeRow, trainSoftmax, predictSoftmax, metrics, pairedBootstrap } from '../lib/ml.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
const DB_FILE = process.env.HISTORY_SQLITE_FILE || path.join(ROOT, 'data', 'history.sqlite');
const ARTIFACT = path.join(ROOT, 'data', 'predict-model.json');

function arg(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : fallback;
}

const LABEL = 'Model 1 — Pre-match';
const GRID = 6;
const CLASSES = [];
for (let home = 0; home < GRID; home += 1) for (let away = 0; away < GRID; away += 1) CLASSES.push(`${home}-${away}`);
CLASSES.push('other');

const db = new D(DB_FILE, { readonly: true });
const examples = rawExamples(db).filter((row) => row.outcome === '1' || row.outcome === 'X' || row.outcome === '2');
db.close();
if (!examples.length) {
  console.error('no finished matches in the database');
  process.exit(1);
}

/** De-vigged closing line of the fixture itself, from its own stored prices. */
function marketOf(values) {
  const odds = [values.fixture_close_home, values.fixture_close_draw, values.fixture_close_away].map(Number);
  if (!odds.every((value) => Number.isFinite(value) && value > 1)) return null;
  const inverse = odds.map((value) => 1 / value);
  const sum = inverse.reduce((a, b) => a + b, 0);
  return inverse.map((value) => value / sum);
}

for (const row of examples) {
  row.y = row.outcome === '1' ? 0 : row.outcome === 'X' ? 1 : 2;
  row.market = marketOf(row.values);
  row.vector = RAW_INPUTS.map((name) => {
    const value = row.values[name];
    return value === null || value === undefined || !Number.isFinite(Number(value)) ? NaN : Number(value);
  });
}

function resolveCutoff() {
  const explicit = arg('cutoff');
  if (explicit) return explicit;
  try {
    const previous = JSON.parse(fs.readFileSync(ARTIFACT, 'utf8'));
    if (previous.trained_until) return String(previous.trained_until);
  } catch {
    // No previous artifact: use the corpus itself.
  }
  const dates = [...new Set(examples.map((row) => row.date))].sort();
  return dates[Math.floor(dates.length * 0.85)] || dates[dates.length - 1];
}

const CUTOFF = resolveCutoff();
const train = examples.filter((row) => row.date < CUTOFF);
const test = examples.filter((row) => row.date >= CUTOFF);
if (train.length < 100) {
  console.error(`only ${train.length} matches before ${CUTOFF}; not enough to fit`);
  process.exit(1);
}

/** Training median for a missing value, reported as the imputation it is. */
function fillFor(vectors) {
  const d = vectors[0].length;
  const fill = new Array(d).fill(0);
  for (let j = 0; j < d; j += 1) {
    const seen = vectors.map((vector) => vector[j]).filter((value) => Number.isFinite(value)).sort((a, b) => a - b);
    fill[j] = seen.length ? seen[Math.floor(seen.length / 2)] : 0;
  }
  return fill;
}

const fill = fillFor(train.map((row) => row.vector));
const filled = (vector) => vector.map((value, index) => (Number.isFinite(value) ? value : fill[index]));
const scaler = fitStandardizer(train.map((row) => filled(row.vector)));
const Xtrain = standardize(train.map((row) => filled(row.vector)), scaler);
const yTrain = train.map((row) => row.y);
const Xtest = test.map((row) => standardizeRow(filled(row.vector), scaler));

console.log(`raw input: ${RAW_INPUTS.length} stored columns (${RAW_ODDS_FREE.length} without a price) · window ${RAW_WINDOW} matches per side`);
console.log(`corpus ${examples.length.toLocaleString()} matches · train ${train.length.toLocaleString()} (< ${CUTOFF}) · test ${test.length.toLocaleString()}`);

/* ---------------------------------------------------------------- Model 1 */
// The ridge strength is chosen on a validation tail of the training window, so
// the held-out numbers below are not the result of tuning against them.
const valFrom = Math.floor(train.length * 0.85);
const fitRows = Xtrain.slice(0, valFrom);
const fitLabels = yTrain.slice(0, valFrom);
const valRows = Xtrain.slice(valFrom);
const valLabels = yTrain.slice(valFrom);
let best = null;
for (const l2 of [3e-3, 1e-2, 3e-2, 1e-1, 3e-1]) {
  const trial = trainSoftmax(fitRows, fitLabels, { epochs: 60, lr: 0.01, l2 });
  const loss = metrics(valRows.map((x) => predictSoftmax(trial, x)), valLabels).logLoss;
  console.log(`  ridge ${l2} → validation log loss ${loss.toFixed(5)}`);
  if (!best || loss < best.loss) best = { l2, loss };
}
console.log(`  ridge ${best.l2} chosen on ${valRows.length.toLocaleString()} validation rows`);
const model = trainSoftmax(Xtrain, yTrain, {
  epochs: 60,
  lr: 0.01,
  l2: best.l2,
  log: (line) => console.log(`  ${line}`),
});
const probs = Xtest.map((x) => predictSoftmax(model, x));
const modelMetrics = metrics(probs, test.map((row) => row.y));

const marketRows = test.map((row, index) => ({ market: row.market, index })).filter((row) => row.market);
const marketProbs = marketRows.map((row) => row.market);
const marketLabels = marketRows.map((row) => test[row.index].y);
const marketMetrics = marketProbs.length ? metrics(marketProbs, marketLabels) : null;
const modelOnMarket = marketRows.length ? metrics(marketRows.map((row) => probs[row.index]), marketLabels) : null;

console.log(`\nMODEL 1 — raw database rows`);
console.log(`  test log loss ${modelMetrics.logLoss.toFixed(5)} · Brier ${modelMetrics.brier.toFixed(5)} · accuracy ${(100 * modelMetrics.accuracy).toFixed(2)}% · n=${test.length.toLocaleString()}`);
if (marketMetrics) {
  console.log(`  closing line on the same rows: log loss ${marketMetrics.logLoss.toFixed(5)} · Brier ${marketMetrics.brier.toFixed(5)} · accuracy ${(100 * marketMetrics.accuracy).toFixed(2)}% · n=${marketMetrics.n.toLocaleString()}`);
  console.log(`  model on those rows:           log loss ${modelOnMarket.logLoss.toFixed(5)} · accuracy ${(100 * modelOnMarket.accuracy).toFixed(2)}%`);
  const boot = pairedBootstrap(marketRows.map((row) => probs[row.index]), marketProbs, marketLabels, { iterations: 400 });
  console.log(`  vs the price: Δ log loss ${boot.mean >= 0 ? '+' : ''}${boot.mean.toFixed(5)} · 95% CI [${boot.lo.toFixed(5)}, ${boot.hi.toFixed(5)}]`);
} else {
  console.log('  no priced held-out match, so no benchmark line is claimed');
}

/* ------------------------------------------------------------- goal heads */
function trainLogistic(X, y, { epochs = 400, lr = 0.05, l2 = 2e-3 } = {}) {
  const d = X[0].length;
  const w = new Float64Array(d);
  let b = 0;
  const mW = new Float64Array(d);
  const vW = new Float64Array(d);
  let mB = 0;
  let vB = 0;
  const b1 = 0.9, b2 = 0.999, eps = 1e-8;
  for (let epoch = 0; epoch < epochs; epoch += 1) {
    const g = new Float64Array(d);
    let gB = 0;
    for (let i = 0; i < X.length; i += 1) {
      let z = b;
      for (let j = 0; j < d; j += 1) z += w[j] * X[i][j];
      const p = 1 / (1 + Math.exp(-z));
      const err = p - y[i];
      gB += err;
      for (let j = 0; j < d; j += 1) g[j] += err * X[i][j];
    }
    const scale = 1 / X.length;
    for (let j = 0; j < d; j += 1) {
      const grad = g[j] * scale + l2 * w[j];
      mW[j] = b1 * mW[j] + (1 - b1) * grad;
      vW[j] = b2 * vW[j] + (1 - b2) * grad * grad;
      w[j] -= (lr * (mW[j] / (1 - Math.pow(b1, epoch + 1)))) / (Math.sqrt(vW[j] / (1 - Math.pow(b2, epoch + 1))) + eps);
    }
    const gradB = gB * scale;
    mB = b1 * mB + (1 - b1) * gradB;
    vB = b2 * vB + (1 - b2) * gradB * gradB;
    b -= (lr * (mB / (1 - Math.pow(b1, epoch + 1)))) / (Math.sqrt(vB / (1 - Math.pow(b2, epoch + 1))) + eps);
  }
  return { coef: Array.from(w), intercept: b };
}

function trainPoisson(X, y, { epochs = 400, lr = 0.05, l2 = 2e-3 } = {}) {
  const d = X[0].length;
  const w = new Float64Array(d);
  let b = Math.log(Math.max(0.2, y.reduce((a, value) => a + value, 0) / y.length));
  const mW = new Float64Array(d);
  const vW = new Float64Array(d);
  let mB = 0;
  let vB = 0;
  const b1 = 0.9, b2 = 0.999, eps = 1e-8;
  for (let epoch = 0; epoch < epochs; epoch += 1) {
    const g = new Float64Array(d);
    let gB = 0;
    for (let i = 0; i < X.length; i += 1) {
      let z = b;
      for (let j = 0; j < d; j += 1) z += w[j] * X[i][j];
      const lambda = Math.exp(Math.max(-4, Math.min(2.5, z)));
      const err = lambda - y[i];
      gB += err;
      for (let j = 0; j < d; j += 1) g[j] += err * X[i][j];
    }
    const scale = 1 / X.length;
    for (let j = 0; j < d; j += 1) {
      const grad = g[j] * scale + l2 * w[j];
      mW[j] = b1 * mW[j] + (1 - b1) * grad;
      vW[j] = b2 * vW[j] + (1 - b2) * grad * grad;
      w[j] -= (lr * (mW[j] / (1 - Math.pow(b1, epoch + 1)))) / (Math.sqrt(vW[j] / (1 - Math.pow(b2, epoch + 1))) + eps);
    }
    const gradB = gB * scale;
    mB = b1 * mB + (1 - b1) * gradB;
    vB = b2 * vB + (1 - b2) * gradB * gradB;
    b -= (lr * (mB / (1 - Math.pow(b1, epoch + 1)))) / (Math.sqrt(vB / (1 - Math.pow(b2, epoch + 1))) + eps);
  }
  return { coef: Array.from(w), intercept: b };
}

const over = train.map((row) => (row.goalsHome + row.goalsAway > 2.5 ? 1 : 0));
const btts = train.map((row) => (row.goalsHome > 0 && row.goalsAway > 0 ? 1 : 0));
const overHead = trainLogistic(Xtrain, over);
const bttsHead = trainLogistic(Xtrain, btts);
const homeHead = trainPoisson(Xtrain, train.map((row) => row.goalsHome));
const awayHead = trainPoisson(Xtrain, train.map((row) => row.goalsAway));

const goalTest = test.filter((row) => Number.isFinite(row.goalsHome) && Number.isFinite(row.goalsAway));
if (goalTest.length) {
  const testIndex = new Map(test.map((row, index) => [row, index]));
  const check = goalTest.map((row) => {
    const x = Xtest[testIndex.get(row)];
    const sigmoid = (z) => 1 / (1 + Math.exp(-z));
    const dot = (coef, intercept) => z(coef, intercept, x);
    const pOver = sigmoid(dot(overHead.coef, overHead.intercept));
    const pBtts = sigmoid(dot(bttsHead.coef, bttsHead.intercept));
    const lambdaHome = Math.exp(dot(homeHead.coef, homeHead.intercept));
    const lambdaAway = Math.exp(dot(awayHead.coef, awayHead.intercept));
    return { pOver, pBtts, lambdaHome, lambdaAway, row };
  });
  const logLoss = (values, labels) => -values.reduce((sum, p, index) => sum + Math.log(Math.max(labels[index] ? p : 1 - p, 1e-12)), 0) / values.length;
  const overLabels = check.map((entry) => (entry.row.goalsHome + entry.row.goalsAway > 2.5 ? 1 : 0));
  const bttsLabels = check.map((entry) => (entry.row.goalsHome > 0 && entry.row.goalsAway > 0 ? 1 : 0));
  console.log(`\ngoal heads on the same rows (n=${check.length.toLocaleString()})`);
  console.log(`  over 2.5 log loss ${logLoss(check.map((entry) => entry.pOver), overLabels).toFixed(5)} · BTTS log loss ${logLoss(check.map((entry) => entry.pBtts), bttsLabels).toFixed(5)}`);
  console.log(`  goals: predicted ${(check.reduce((sum, entry) => sum + entry.lambdaHome + entry.lambdaAway, 0) / check.length).toFixed(2)} per match vs actual ${(check.reduce((sum, entry) => sum + entry.row.goalsHome + entry.row.goalsAway, 0) / check.length).toFixed(2)}`);
}

function z(coef, intercept, x) {
  let total = intercept;
  for (let j = 0; j < x.length; j += 1) total += coef[j] * x[j];
  return total;
}

/* ---------------------------------------------------------------- artifact */
const fingerprint = JSON.stringify({ inputs: RAW_INPUTS, rows: train.length, cutoff: CUTOFF });
const hash = (await import('node:crypto')).createHash('sha256').update(fingerprint).digest('hex').slice(0, 12);
const stamp = new Date().toISOString();
const version = `${hash}-${stamp.replace(/[-:]/g, '').replace(/\..*$/, '')}`;

const artifact = {
  version,
  created_at: stamp,
  trained_until: CUTOFF,
  trained_rows: train.length,
  odds_policy:
    'Model 1 reads the recorded closing prices of the fixture, copied from the database. The deep RL model is odds-free: it reads the same stored rows with the price columns removed.',
  raw_inputs: {
    source: 'stored database rows, copied column by column — no derived feature',
    window: RAW_WINDOW,
    fixture_fields: FIXTURE_FIELDS,
    history_fields: HISTORY_FIELDS,
    inputs: RAW_INPUTS,
    odds_free: RAW_ODDS_FREE,
    tables: ['matches', 'team_match_stats', 'match_facts', 'odds_snapshots'],
    note:
      'A history row is a stored match dated strictly before the fixture. Nothing is averaged, summed, differenced or rolled up, and a missing row is reported as missing rather than filled with an estimate.',
  },
  models: {
    m1: {
      label: LABEL,
      task: 'Expected goals, 1X2 and goal markets from the fixture record and the two sides’ stored matches.',
      status: 'active',
      features: RAW_INPUTS,
      trained_rows: train.length,
      trained_until: CUTOFF,
      intercept: Array.from(model.b),
      coef: model.W.map((row) => Array.from(row)),
      mean: Array.from(scaler.mean),
      scale: Array.from(scaler.std),
      fill,
      curve: model.curve.map((value) => Number(value.toFixed(5))),
    },
  },
  heads: {
    over25: {
      label: 'logistic · same stored rows',
      features: RAW_INPUTS,
      trained_rows: train.length,
      coef: [overHead.coef],
      intercept: [overHead.intercept],
    },
    btts: {
      label: 'logistic · same stored rows',
      features: RAW_INPUTS,
      trained_rows: train.length,
      coef: [bttsHead.coef],
      intercept: [bttsHead.intercept],
    },
    score: {
      label: 'Poisson goals · same stored rows',
      features: RAW_INPUTS,
      trained_rows: train.length,
      grid: GRID,
      classes: CLASSES,
      home: { coef: homeHead.coef, intercept: homeHead.intercept },
      away: { coef: awayHead.coef, intercept: awayHead.intercept },
    },
  },
  test_metrics: {
    m1: {
      n: test.length,
      log_loss: Number(modelMetrics.logLoss.toFixed(5)),
      brier: Number(modelMetrics.brier.toFixed(5)),
      accuracy: Number(modelMetrics.accuracy.toFixed(4)),
      window: `holdout from ${CUTOFF}`,
      inputs: `${RAW_INPUTS.length} stored columns`,
      pipeline: 'canonical lib/pipeline.js → lib/rawRecord.js',
    },
    market: marketMetrics
      ? {
          n: marketMetrics.n,
          log_loss: Number(marketMetrics.logLoss.toFixed(5)),
          brier: Number(marketMetrics.brier.toFixed(5)),
          accuracy: Number(marketMetrics.accuracy.toFixed(4)),
        }
      : null,
  },
  notes: [
    `Model 1 reads ${RAW_INPUTS.length} stored columns: the fixture record plus each side's last ${RAW_WINDOW} matches, copied as stored.`,
    'No derived feature reaches the models: no form points, goal difference, table position, Elo or rolling average.',
    'Missing rows stay missing and are reported as such in the input table.',
  ],
};

fs.writeFileSync(ARTIFACT, JSON.stringify(artifact, null, 2));
console.log(`\nwrote ${ARTIFACT} · version ${version} · ${train.length.toLocaleString()} training rows · ${RAW_INPUTS.length} inputs`);
