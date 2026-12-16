#!/usr/bin/env node
/**
 * Train models on the corpus and test them the only way that counts: on matches
 * after the training window, against the closing line they never saw.
 *
 *   node scripts/train-model.mjs [--cutoff 2024-07-01]
 *
 * Models:
 *   A  structure only       — table gap, form, rest, H2H, PPG, GD (no price)
 *   B  market + structure   — the same features plus the de-vigged closing line
 *
 * If B does not beat the price, the price already contains what these features
 * know. The bootstrap interval is the verdict, not the point estimate.
 */
import D from 'better-sqlite3';
import { fitStandardizer, standardize, standardizeRow, trainSoftmax, predictSoftmax, metrics, pairedBootstrap } from '../lib/ml.js';
import fs from 'node:fs';

const DB_FILE = process.env.HISTORY_SQLITE_FILE || new URL('../data/history.sqlite', import.meta.url).pathname;
const args = process.argv.slice(2);
const cutoffIndex = args.indexOf('--cutoff');
const CUTOFF = cutoffIndex >= 0 ? args[cutoffIndex + 1] : '2024-07-01';

const db = new D(DB_FILE, { readonly: true });
const rows = db.prepare(`
  SELECT m.date, m.league, m.country, m.home, m.away, m.outcome, m.body, f.body AS fbody
  FROM matches m JOIN match_features f ON f.key = m.key
  WHERE m.date >= '2019-11-01' AND m.has_odds = 1 AND m.outcome IN ('1','X','2')
`).all();

function price(body) {
  try {
    const parsed = JSON.parse(body);
    const raw = parsed.best1x2 || parsed.odds1x2;
    if (!raw) return null;
    const p = (v) => Number(v && typeof v === 'object' ? v.value : v);
    const o1 = p(raw['1']), oX = p(raw.X), o2 = p(raw['2']);
    if (!(o1 > 1 && oX > 1 && o2 > 1)) return null;
    const inv = 1 / o1 + 1 / oX + 1 / o2;
    return [(1 / o1) / inv, (1 / oX) / inv, (1 / o2) / inv];
  } catch { return null; }
}

const clip = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

const examples = [];
for (const row of rows) {
  const market = price(row.body);
  if (!market) continue;
  let f;
  try { f = JSON.parse(row.fbody); } catch { continue; }
  const home = f.home || {}, away = f.away || {}, h2h = f.h2h || {};
  const y = row.outcome === '1' ? 0 : row.outcome === 'X' ? 1 : 2;
  const posGap = home.pos && away.pos ? clip(away.pos - home.pos, -20, 20) : 0;
  const posKnown = home.pos && away.pos ? 1 : 0;
  const structure = [
    posGap / 10,
    posKnown,
    clip((home.formPts ?? 0) - (away.formPts ?? 0), -15, 15) / 9,
    clip(home.formPts ?? 0, 0, 15) / 15,
    clip(away.formPts ?? 0, 0, 15) / 15,
    clip(home.restDays ?? 7, 0, 21) / 7,
    clip(away.restDays ?? 7, 0, 21) / 7,
    clip((home.restDays ?? 0) - (away.restDays ?? 0), -14, 14) / 7,
    clip((home.ppg ?? 0) - (away.ppg ?? 0), -3, 3) / 1.5,
    clip((home.gd ?? 0) - (away.gd ?? 0), -30, 30) / 10,
    clip((home.venuePts ?? 0) / Math.max(1, home.venueMp ?? 0) - (away.venuePts ?? 0) / Math.max(1, away.venueMp ?? 0), -3, 3),
    h2h.mp ? clip(h2h.homeWins - h2h.awayWins, -4, 4) / 2 : 0,
    h2h.mp >= 2 ? 1 : 0,
    clip(home.mp ?? 0, 0, 38) / 38,
    clip(away.mp ?? 0, 0, 38) / 38,
  ];
  examples.push({ date: row.date, y, market, structure, homeMp: home.mp ?? 0, awayMp: away.mp ?? 0 });
}

const train = examples.filter((e) => e.date < CUTOFF);
const test = examples.filter((e) => e.date >= CUTOFF);
console.log(`matches: ${examples.length.toLocaleString()} · train (< ${CUTOFF}): ${train.length.toLocaleString()} · test: ${test.length.toLocaleString()}`);

const marketProbs = test.map((e) => e.market);
const marketMetrics = metrics(marketProbs, test.map((e) => e.y));
console.log(`\nMARKET (de-vigged closing line)  log loss ${marketMetrics.logLoss.toFixed(5)} · Brier ${marketMetrics.brier.toFixed(5)} · accuracy ${(100 * marketMetrics.accuracy).toFixed(2)}%`);

function evaluate(name, buildFeatures, withMarket) {
  const rawTrain = train.map(buildFeatures);
  const scaler = fitStandardizer(rawTrain);
  const Xtrain = standardize(rawTrain, scaler);
  const yTrain = train.map((e) => e.y);
  console.log(`\n${name}`);
  const model = trainSoftmax(Xtrain, yTrain, { epochs: 40, lr: 0.01, l2: 5e-4, log: (line) => console.log(`  ${line}`) });
  const Xtest = test.map((e) => standardizeRow(buildFeatures(e), scaler));
  const probs = Xtest.map((x) => predictSoftmax(model, x));
  const m = metrics(probs, test.map((e) => e.y));
  console.log(`  test log loss ${m.logLoss.toFixed(5)} · Brier ${m.brier.toFixed(5)} · accuracy ${(100 * m.accuracy).toFixed(2)}% · n=${m.n.toLocaleString()}`);
  return { name, model, scaler, probs, metrics: m, withMarket };
}

const modelA = evaluate('MODEL A — structure only (no price)', (e) => e.structure, false);
const modelC = evaluate('MODEL C — closing price only (recalibration, no structure)', (e) => e.market.map((p) => Math.log(p)), true);
const modelB = evaluate('MODEL B — closing price + structure', (e) => [...e.market.map((p) => Math.log(p)), ...e.structure], true);

// Non-linear capacity: bucket the structural signals and let them interact with
// the price, so a linear form cannot be the reason structure looks useless.
const bucketize = (v, edges) => edges.map((edge) => (v >= edge ? 1 : 0));
const posEdges = [-10, -5, -1, 1, 5, 10];
const formEdges = [-9, -4, 0, 4, 9];
const restEdges = [-4, 0, 4];
function nonlinear(e) {
  const lp = e.market.map((p) => Math.log(p));
  const posBins = bucketize(e.structure[0] * 10, posEdges);
  const formBins = bucketize(e.structure[2] * 9, formEdges);
  const restBins = bucketize(e.structure[7] * 7, restEdges);
  return [
    ...lp,
    ...e.structure,
    ...posBins,
    ...formBins,
    ...restBins,
    // price x position: a strong-priced favourite that is also far up the table
    ...posBins.map((b) => b * lp[0]),
    ...posBins.map((b) => b * lp[2]),
    ...formBins.map((b) => b * lp[0]),
  ];
}
const modelD = evaluate('MODEL D — closing price + non-linear structure + price interactions', nonlinear, true);

function compare(label, probs, reference, referenceLabel) {
  const boot = pairedBootstrap(probs, reference, test.map((e) => e.y), { iterations: 400 });
  const dir = boot.mean < 0 ? 'beats' : 'loses to';
  console.log(`\n${label} vs ${referenceLabel}: Δlog loss ${boot.mean >= 0 ? '+' : ''}${boot.mean.toFixed(5)} · 95% CI [${boot.lo.toFixed(5)}, ${boot.hi.toFixed(5)}] · ${boot.excludesZero ? `${dir} the reference, and the interval excludes zero` : 'no measurable difference'}`);
  return boot;
}

const vsMarketA = compare('Model A', modelA.probs, marketProbs, 'market');
const vsMarketC = compare('Model C (price only)', modelC.probs, marketProbs, 'market');
const vsMarketB = compare('Model B', modelB.probs, marketProbs, 'market');
const bVsA = compare('Model B', modelB.probs, modelA.probs, 'model A');
console.log('\nTHE DECIDING COMPARISON');
const bVsC = compare('Model B (price + structure)', modelB.probs, modelC.probs, 'model C (price only)');
const dVsC = compare('Model D (price + non-linear structure)', modelD.probs, modelC.probs, 'model C (price only)');
console.log((bVsC.excludesZero && bVsC.mean < 0) || (dVsC.excludesZero && dVsC.mean < 0)
  ? 'Structure adds information beyond recalibrating the price.'
  : 'Structure adds nothing once the price is recalibrated, linear or not: every gain over the raw line is the calibration correction, not football knowledge.');

// Does the learned model add anything on top of the price, per implied band?
console.log('\nMODEL B − MARKET log loss by market-implied home band (negative = model better)');
const bands = [[0, 0.25], [0.25, 0.35], [0.35, 0.45], [0.45, 0.55], [0.55, 0.65], [0.65, 0.75], [0.75, 1]];
for (const [lo, hi] of bands) {
  let n = 0, dm = 0, db = 0;
  for (let i = 0; i < test.length; i += 1) {
    const p = test[i].market[0];
    if (p < lo || p >= hi) continue;
    const y = test[i].y;
    n += 1;
    dm -= Math.log(Math.max(marketProbs[i][y], 1e-12));
    db -= Math.log(Math.max(modelB.probs[i][y], 1e-12));
  }
  if (!n) continue;
  console.log(`  ${(100 * lo).toFixed(0)}–${(100 * hi).toFixed(0)}%: n=${String(n).padStart(6)} · market ${(dm / n).toFixed(4)} · model ${(db / n).toFixed(4)} · ${((db - dm) / n >= 0 ? '+' : '')}${((db - dm) / n).toFixed(4)}`);
}

// Sanity: a model trained on shuffled labels must not beat the market.
const shuffledY = train.map((e) => e.y);
for (let i = shuffledY.length - 1; i > 0; i -= 1) { const j = Math.floor(Math.random() * (i + 1)); [shuffledY[i], shuffledY[j]] = [shuffledY[j], shuffledY[i]]; }
const rawTrain = train.map((e) => [...e.market.map((p) => Math.log(p)), ...e.structure]);
const scaler = fitStandardizer(rawTrain);
const Xs = standardize(rawTrain, scaler);
const shuf = trainSoftmax(Xs, shuffledY, { epochs: 40, lr: 0.01, l2: 5e-4 });
const shufProbs = test.map((e) => predictSoftmax(shuf, standardizeRow([...e.market.map((p) => Math.log(p)), ...e.structure], scaler)));
const shufMetrics = metrics(shufProbs, test.map((e) => e.y));
console.log(`\nCONTROL — same model on shuffled labels: log loss ${shufMetrics.logLoss.toFixed(5)} (market ${marketMetrics.logLoss.toFixed(5)}) → ${shufMetrics.logLoss > marketMetrics.logLoss ? 'worse than the market, as it must be' : 'SUSPICIOUS: beats the market on noise'}`);

const payload = {
  trainedAt: new Date().toISOString(),
  cutoff: CUTOFF,
  trainSize: train.length,
  testSize: test.length,
  market: marketMetrics,
  modelA: { metrics: modelA.metrics },
  modelC: { metrics: modelC.metrics },
  modelB: { metrics: modelB.metrics },
  modelD: { metrics: modelD.metrics },
  deltas: { aVsMarket: vsMarketA, cVsMarket: vsMarketC, bVsMarket: vsMarketB, dVsMarket: compare('Model D', modelD.probs, marketProbs, 'market'), bVsA, bVsC, dVsC },
  controlShuffled: shufMetrics,
  modelBWeights: {
    features: ['market_log_p1', 'market_log_pX', 'market_log_p2', ...Array.from({ length: 15 }, (_, i) => `structure_${i + 1}`)],
    W: modelB.model.W.map((row) => Array.from(row)),
    b: Array.from(modelB.model.b),
    scaler: { mean: Array.from(modelB.scaler.mean), std: Array.from(modelB.scaler.std) },
  },
};
fs.writeFileSync(new URL('../data/model.json', import.meta.url), JSON.stringify(payload, null, 2));
console.log('\nwrote data/model.json');
db.close();
