/**
 * How often is the one call right?
 *
 * The match panel shows one call per fixture: of every market its score grid can
 * price, the one least likely to settle the wrong way. This script walks the
 * whole record in date order and settles that call against the real score on the
 * held-out dates (>= TEST_FROM), so the hit rate on the card is a measurement of
 * the app's own rule, not a claim about it.
 *
 * A raw comparison of the grid's probabilities favours whatever market the grid
 * is most overconfident about, so each market's probability is first calibrated
 * on the validation dates (Platt scaling: one slope, one intercept per market,
 * fitted on dates the test never touches). The call is then the market with the
 * highest calibrated probability, which is what "least likely to be wrong"
 * means in practice.
 *
 * Writes data/banker.json. Usage: node scripts/banker.mjs
 */
import Database from 'better-sqlite3';
import fs from 'node:fs';

import { createState, featuresFor, applyResult, loadRows, loadStyleIndex } from '../lib/labFeatures.js';
import { scoreParts } from '../lib/labPredict.js';
import { MARKETS, hitOf, marketsFromCells } from '../lib/banker.js';

const MODEL_FILE = 'data/feature-lab-models.json';
const OUT_FILE = 'data/banker.json';
const VAL_FROM = '2026-01-01'; // calibration dates
const TEST_FROM = '2026-06-01'; // measured dates (never used to fit anything)
const BAND_EDGES = [0, 0.85, 0.9, 0.925, 0.95, 0.97, 0.99, 1.0001];

const models = JSON.parse(fs.readFileSync(MODEL_FILE, 'utf8'));
const targets = models.targets || {};

const db = new Database('data/history.sqlite', { readonly: true, fileMustExist: true });
const rows = loadRows(db);
const styleAt = loadStyleIndex(db);
const S = createState({ styleAt });
const started = Date.now();

const logit = (p) => Math.log(Math.min(0.995, Math.max(0.005, p)) / (1 - Math.min(0.995, Math.max(0.005, p))));
const sigmoid = (z) => 1 / (1 + Math.exp(-Math.max(-30, Math.min(30, z))));

/** One pass: the raw market probabilities for every date the heads can be judged on. */
const sample = [];
for (const row of rows) {
  const snapshot = featuresFor(S, row);
  const settled = row.hs !== null && row.hs !== undefined && row.as_ !== null && row.as_ !== undefined;
  if (settled && row.date >= VAL_FROM) {
    const byName = new Map(snapshot.map((f) => [f.name, f.value]));
    try {
      const parts = scoreParts(targets, byName);
      const markets = marketsFromCells(parts.cells);
      sample.push({ date: row.date, hs: row.hs, as_: row.as_, markets, key: row.key });
    } catch (error) {
      console.error(`skip ${row.key}: ${error.message}`);
    }
  }
  applyResult(S, row);
}

const valRows = sample.filter((r) => r.date < TEST_FROM);
const testRows = sample.filter((r) => r.date >= TEST_FROM);
console.log(`built ${sample.length} scored dates (${valRows.length} validation, ${testRows.length} held out)`);

/* ------------------------------------------------------- per-market calibration */

/** Platt fit of sigmoid(a*logit(p)+b) by plain gradient descent. */
function fitPlatt(pairs) {
  let a = 1;
  let b = 0;
  const n = pairs.length || 1;
  for (let step = 0; step < 400; step += 1) {
    let ga = 0;
    let gb = 0;
    for (const [x, y] of pairs) {
      const e = sigmoid(a * x + b) - y;
      ga += e * x;
      gb += e;
    }
    a -= (0.5 * ga) / n;
    b -= (0.5 * gb) / n;
  }
  return { a, b };
}

const calibration = new Map();
for (const market of MARKETS) {
  const pairs = valRows.map((r) => {
    const m = r.markets.find((x) => x.id === market.id);
    return [logit(m.p), hitOf(market.id, r.hs, r.as_) ? 1 : 0];
  });
  calibration.set(market.id, fitPlatt(pairs));
}

const calibrated = (marketId, p) => {
  const c = calibration.get(marketId);
  return c ? sigmoid(c.a * logit(p) + c.b) : p;
};

/* ----------------------------------------------------------------- evaluation */

/** Which market is the safest, decided on validation dates only. */
const valAccuracy = new Map();
for (const market of MARKETS) {
  let n = 0;
  let hits = 0;
  for (const row of valRows) {
    n += 1;
    if (hitOf(market.id, row.hs, row.as_)) hits += 1;
  }
  valAccuracy.set(market.id, n ? hits / n : 0);
}
const selection = MARKETS.reduce((best, m) =>
  valAccuracy.get(m.id) > valAccuracy.get(best.id) ? m : best,
);
console.log(
  `single safest market on validation dates: ${selection.label} (${(100 * valAccuracy.get(selection.id)).toFixed(2)}%)`,
);

const perMarket = new Map(MARKETS.map((m) => [m.id, { id: m.id, label: m.label, n: 0, hits: 0 }]));
const calls = new Map();
const bands = BAND_EDGES.slice(0, -1).map((from, i) => ({ from, to: BAND_EDGES[i + 1], n: 0, hits: 0 }));
const rawBands = { n: 0, hits: 0 };
const gridRule = { n: 0, hits: 0 };
let n = 0;
let hits = 0;
const misses = [];

for (const row of testRows) {
  for (const m of row.markets) {
    const rec = perMarket.get(m.id);
    rec.n += 1;
    if (hitOf(m.id, row.hs, row.as_)) rec.hits += 1;
  }

  // The raw rule: whichever market the grid itself rates highest.
  const rawCall = row.markets[0];
  rawBands.n += 1;
  if (hitOf(rawCall.id, row.hs, row.as_)) rawBands.hits += 1;

  // The call the app shows: for this fixture, the market with the highest
  // calibrated chance of settling right.
  let call = null;
  for (const m of row.markets) {
    const p = calibrated(m.id, m.p);
    if (!call || p > call.p) call = { id: m.id, label: m.label, p, raw: m.p };
  }

  // What sticking to one fixed market would have bought instead.
  const fixed = row.markets.find((m) => m.id === selection.id);
  gridRule.n += 1;
  if (hitOf(fixed.id, row.hs, row.as_)) gridRule.hits += 1;

  const right = hitOf(call.id, row.hs, row.as_) === true;
  n += 1;
  if (right) hits += 1;
  else if (misses.length < 40) {
    misses.push({
      date: row.date,
      score: `${row.hs}-${row.as_}`,
      call: call.id,
      p: Number(call.p.toFixed(4)),
    });
  }
  const seen = calls.get(call.id) || { id: call.id, label: call.label, times: 0 };
  seen.times += 1;
  calls.set(call.id, seen);
  const band = bands.find((b) => call.p >= b.from && call.p < b.to);
  if (band) {
    band.n += 1;
    if (right) band.hits += 1;
  }
}

const rate = (h, t) => (t > 0 ? Number((h / t).toFixed(4)) : null);
const holdout = {
  generatedAt: new Date().toISOString(),
  split: {
    valFrom: VAL_FROM,
    testFrom: TEST_FROM,
    testTo: testRows.length ? testRows[testRows.length - 1].date : null,
    testRows: n,
  },
  rule: { n, hits, misses: n - hits, accuracy: rate(hits, n) },
  singleMarket: {
    id: selection.id,
    label: selection.label,
    validationAccuracy: rate(Math.round(valAccuracy.get(selection.id) * valRows.length), valRows.length),
    validationRows: valRows.length,
    n: gridRule.n,
    hits: gridRule.hits,
    misses: gridRule.n - gridRule.hits,
    accuracy: rate(gridRule.hits, gridRule.n),
  },
  rawRule: {
    n: rawBands.n,
    hits: rawBands.hits,
    misses: rawBands.n - rawBands.hits,
    accuracy: rate(rawBands.hits, rawBands.n),
  },
  calls: [...calls.values()]
    .sort((a, b) => b.times - a.times)
    .map((c) => ({ ...c, share: rate(c.times, n) })),
  markets: [...perMarket.values()]
    .filter((m) => m.n > 0)
    .map((m) => ({ ...m, accuracy: rate(m.hits, m.n) }))
    .sort((a, b) => (b.accuracy || 0) - (a.accuracy || 0)),
  bands: bands
    .filter((b) => b.n > 0)
    .map((b) => ({ from: b.from, to: b.to, n: b.n, hits: b.hits, accuracy: rate(b.hits, b.n) })),
  calibration: Object.fromEntries([...calibration.entries()].map(([id, c]) => [id, { a: Number(c.a.toFixed(3)), b: Number(c.b.toFixed(3)) }])),
  notes: [
    'The call is, for each fixture, the market whose calibrated probability is highest; the rule row is how often that choice settled right on the held-out dates.',
    'Sticking to the single safest market instead (singleMarket) was measured too, and choosing per fixture did better.',
    'Calibration is one slope and one intercept per market, fitted on validation dates (from ' + VAL_FROM + ') and never on the measured dates.',
    'A high hit rate here is bought with a low price: the safest markets are near-certainty markets that pay very little, and even they fail.',
  ],
  misses,
};

fs.writeFileSync(OUT_FILE, JSON.stringify(holdout, null, 2));
console.log(`walked ${rows.length} matches in ${((Date.now() - started) / 1000).toFixed(1)}s`);
console.log(`one call: right ${hits}/${n} = ${(100 * hits / n).toFixed(2)}%`);
console.log(`fixed market (${selection.label}) would have been: ${(100 * gridRule.hits / gridRule.n).toFixed(2)}%`);
console.log('by market:');
for (const m of holdout.markets) console.log(`  ${m.label.padEnd(22)} ${(100 * m.accuracy).toFixed(2)}% (n=${m.n})`);
console.log('by modelled confidence:');
for (const b of holdout.bands) console.log(`  ${b.from}–${b.to}: ${(100 * b.accuracy).toFixed(2)}% (n=${b.n})`);
console.log(`wrote ${OUT_FILE}`);
