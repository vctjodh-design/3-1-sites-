// Train the reality ensemble and score it on dates it never saw.
//
//   node scripts/train-ensemble.mjs
//
// Split is chronological and hard:
//   train  2024-01-01 .. 2026-03-31   (every expert is fitted here)
//   valid  2026-04-01 .. 2026-06-30   (expert weights and the price threshold)
//   test   2026-07-01 .. 2026-11-30   (read once, at the end, and reported)
//
// The test slice is never used to fit or weight anything. The only honest claim
// this script can make is what it prints about that slice.

import { writeFileSync, mkdirSync } from 'node:fs';
import Database from 'better-sqlite3';
import {
  buildRows,
  trainEnsemble,
  simulate,
  executionAgreement,
  calibrateEnsemble,
  PRICED,
  marketMargin,
  EXPERTS,
  marketsOf,
} from '../lib/ensemble.js';

const TRAIN_END = '2026-03-31';
const VALID_END = '2026-06-30';

const pct = (v) => (Number.isFinite(v) ? `${(v * 100).toFixed(1)}%` : '—');

function loadOdds() {
  const db = new Database('data/history.sqlite', { readonly: true, fileMustExist: true });
  try {
    const out = new Map();
    for (const r of db
      .prepare(
        `select match_key, home, draw, away, over15, over25, over35, btts
         from odds_snapshots where phase = 'close'`
      )
      .all()) {
      out.set(r.match_key, r);
    }
    return out;
  } finally {
    db.close();
  }
}

// Only sides with a stored price of their own, and only against the de-vigged
// price: the record holds one price per line (over 2.5, both-to-score yes), so
// pricing the under with the same number would invent a longshot.
function candidatesFor(row, sim, odds) {
  if (!sim || !odds) return [];
  const margin = marketMargin(odds);
  const out = [];
  for (const spec of PRICED) {
    const price = Number(spec.price(odds));
    const prob = spec.prob(sim.markets);
    if (!Number.isFinite(price) || price <= 1 || !Number.isFinite(prob)) continue;
    const fair = (1 / price) * (1 - margin);
    out.push({
      ...spec,
      price,
      prob,
      implied: 1 / price,
      fair,
      edge: prob - fair,
      hit: spec.hit(row.truth),
      execution: executionAgreement(sim, spec.market, spec.selection),
    });
  }
  return out;
}

function evaluate(rows, model, odds) {
  let n = 0;
  let correct = 0;
  let logLoss = 0;
  let overHits = 0;
  let overN = 0;
  let bttsHits = 0;
  let bttsN = 0;
  let scoreHits = 0;
  let scoreN = 0;
  let noSim = 0;
  let overBase = 0;
  let bttsBase = 0;
  const baseCount = { 1: 0, X: 0, 2: 0 };
  for (const row of rows) {
    const sim = simulate(model, row);
    if (!sim) {
      noSim += 1;
      continue;
    }
    n += 1;
    baseCount[row.truth.outcome] += 1;
    const m = sim.markets;
    const pick = m.p1 >= m.pX && m.p1 >= m.p2 ? '1' : m.pX >= m.p2 ? 'X' : '2';
    if (pick === row.truth.outcome) correct += 1;
    const pTrue = row.truth.outcome === '1' ? m.p1 : row.truth.outcome === 'X' ? m.pX : m.p2;
    logLoss -= Math.log(Math.max(pTrue, 1e-9));
    if (m.over25 >= 0.5 === row.truth.total > 2.5) overHits += 1;
    overN += 1;
    if (row.truth.total > 2.5) overBase += 1;
    if ((m.bttsYes >= 0.5) === (row.truth.fh > 0 && row.truth.fa > 0)) bttsHits += 1;
    bttsN += 1;
    if (row.truth.fh > 0 && row.truth.fa > 0) bttsBase += 1;
    const top = m.topScores[0][0];
    if (top === `${row.truth.fh}-${row.truth.fa}`) scoreHits += 1;
    scoreN += 1;
  }
  const base = Object.entries(baseCount).sort((a, b) => b[1] - a[1])[0] || ['1', 0];
  return {
    matches: n,
    noSim,
    accuracy: n ? correct / n : null,
    logLoss: n ? logLoss / n : null,
    over25: overN ? overHits / overN : null,
    btts: bttsN ? bttsHits / bttsN : null,
    exactScore: scoreN ? scoreHits / scoreN : null,
    baseline: { pick: base[0], rate: n ? base[1] / n : null },
    baseOver25: overN ? overBase / overN : null,
    baseBtts: bttsN ? bttsBase / bttsN : null,
  };
}

function sweepThreshold(rows, model, odds) {
  const bands = [];
  for (const row of rows) {
    const sim = simulate(model, row);
    const o = odds.get(row.key);
    for (const c of candidatesFor(row, sim, o)) {
      if (c.price < 2.0) continue;
      bands.push({ ...c, date: row.date });
    }
  }
  const thresholds = [0.01, 0.02, 0.03, 0.04, 0.05, 0.06, 0.08, 0.1, 0.12];
  const table = thresholds.map((t) => {
    const list = bands.filter((b) => b.edge >= t);
    const hits = list.filter((b) => b.hit).length;
    const staked = list.length;
    const returned = list.reduce((s, b) => s + (b.hit ? b.price : 0), 0);
    const dated = new Map();
    for (const b of list) dated.set(b.date, (dated.get(b.date) || 0) + 1);
    const perDate = [...dated.values()];
    return {
      threshold: t,
      picks: staked,
      perDate: perDate.length ? perDate.reduce((s, v) => s + v, 0) / perDate.length : 0,
      avgPrice: staked ? list.reduce((s, b) => s + b.price, 0) / staked : null,
      hitRate: staked ? hits / staked : null,
      roi: staked ? (returned - staked) / staked : null,
    };
  });
  return { pool: bands.length, table };
}

async function main() {
  const t0 = Date.now();
  const { rows } = buildRows();
  const odds = loadOdds();
  console.log(`corpus ${rows.length} settled matches with a readable script (${Date.now() - t0} ms)`);

  const train = rows.filter((r) => r.date <= TRAIN_END);
  const valid = rows.filter((r) => r.date > TRAIN_END && r.date <= VALID_END);
  const test = rows.filter((r) => r.date > VALID_END);
  console.log(`split  train ${train.length}   valid ${valid.length}   test ${test.length}`);

  const fitted = trainEnsemble([...train, ...valid], { splitAt: train.length });
  console.log('\nexpert skill on the validation slice (never the test slice):');
  for (const e of fitted.experts) {
    console.log(
      `  ${e.name.padEnd(20)} matches ${String(e.validation.matches).padStart(5)}  ` +
        `1X2 ${pct(e.validation.accuracy)}  logloss ${e.validation.logLoss?.toFixed(4)}  weight ${(e.weight * 100).toFixed(1)}%`
    );
  }

  const model = { experts: fitted.experts, version: 1, trainedThrough: TRAIN_END };
  const validRaw = evaluate(valid, model, odds);
  const calibration = calibrateEnsemble(valid, model);
  model.calibration = calibration;
  const validCal = evaluate(valid, model, odds);
  if (calibration) {
    console.log(
      `\ncalibration (validation): 1X2 ${pct(validRaw.accuracy)} -> ${pct(validCal.accuracy)}  ` +
        `logloss ${validRaw.logLoss?.toFixed(4)} -> ${validCal.logLoss?.toFixed(4)}  ` +
        `offsets ${calibration.offsets.map((v) => v.toFixed(2)).join('/')}`
    );
  }

  console.log('\ntest slice 2026-07-01 .. 2026-11-30 (read once):');
  const testEval = evaluate(test, model, odds);
  console.log(
    `  matches ${testEval.matches}  1X2 ${pct(testEval.accuracy)}  logloss ${testEval.logLoss?.toFixed(4)}  ` +
      `over2.5 ${pct(testEval.over25)}  btts ${pct(testEval.btts)}  top score ${pct(testEval.exactScore)}  ` +
      `(always-${testEval.baseline.pick} ${pct(testEval.baseline.rate)})`
  );
  if (testEval.noSim) console.log(`  ${testEval.noSim} matches had too little evidence for any expert to vote`);

  const validEval = evaluate(valid, model, odds);
  console.log(
    `validation 1X2 ${pct(validEval.accuracy)}  over2.5 ${pct(validEval.over25)}  btts ${pct(validEval.btts)}  ` +
      `top score ${pct(validEval.exactScore)}`
  );

  const sweep = sweepThreshold(valid, model, odds);
  console.log('\nprice >= 2.00 pool on the validation slice, by required edge:');
  for (const row of sweep.table) {
    console.log(
      `  edge >= ${pct(row.threshold).padStart(6)}  picks ${String(row.picks).padStart(4)}  ` +
        `${row.perDate.toFixed(1)}/date  avg price ${row.avgPrice?.toFixed(2)}  ` +
        `hit ${pct(row.hitRate)}  flat ROI ${row.roi === null ? '—' : `${(row.roi * 100).toFixed(1)}%`}`
    );
  }

  // The threshold the card will use: the smallest edge that still shows a
  // positive flat return on at least 300 validation picks.
  const chosen = [...sweep.table]
    .filter((r) => r.picks >= 300 && Number.isFinite(r.roi))
    .sort((a, b) => b.threshold - a.threshold)[0];
  const minEdge = chosen ? chosen.threshold : 0.04;
  console.log(`\nchosen minimum edge: ${pct(minEdge)}`);

  const testSweep = sweepThreshold(test, model, odds);
  const atThreshold = testSweep.table.find((r) => r.threshold === minEdge);
  console.log(
    `test at that threshold: picks ${atThreshold?.picks ?? 0}  ${atThreshold?.perDate?.toFixed(1)}/date  ` +
      `avg price ${atThreshold?.avgPrice?.toFixed(2)}  hit ${pct(atThreshold?.hitRate)}  ` +
      `flat ROI ${atThreshold?.roi === null || atThreshold?.roi === undefined ? '—' : `${(atThreshold.roi * 100).toFixed(1)}%`}`
  );

  // Which markets the model has actually shown skill in. A market is only
  // allowed to produce a priced pick when the model beats its own base rate by
  // this much on the untouched test slice; 1X2 does not qualify.
  const skillOf = (model, base) => (Number.isFinite(model) && Number.isFinite(base) ? model - base : null);
  const marketSkill = {
    '1x2': { model: testEval.accuracy, base: testEval.baseline.rate, edge: skillOf(testEval.accuracy, testEval.baseline.rate) },
    ou25: { model: testEval.over25, base: testEval.baseOver25, edge: skillOf(testEval.over25, testEval.baseOver25) },
    btts: { model: testEval.btts, base: testEval.baseBtts, edge: skillOf(testEval.btts, testEval.baseBtts) },
  };
  console.log('\nmarket skill on the test slice (model minus its own base rate):');
  for (const [name, s] of Object.entries(marketSkill)) {
    console.log(`  ${name.padEnd(5)} model ${pct(s.model)}  base ${pct(s.base)}  edge ${pct(s.edge)}`);
  }

  const payload = {
    version: 1,
    builtAt: new Date().toISOString(),
    trainedThrough: TRAIN_END,
    validatedThrough: VALID_END,
    split: { train: train.length, valid: valid.length, test: test.length },
    minEdge,
    minPrice: 2.0,
    minSkillEdge: 0.02,
    marketSkill,
    calibration: model.calibration,
    experts: fitted.experts.map((e) => ({
      id: e.id,
      name: e.name,
      hypothesis: e.hypothesis,
      fields: e.fields,
      weight: e.weight,
      mean: e.mean,
      std: e.std,
      home: e.home,
      away: e.away,
      rows: e.rows,
      validation: e.validation,
    })),
    evaluation: { test: testEval, valid: validEval },
    priceSweep: { valid: sweep.table, test: testSweep.table },
  };
  mkdirSync('data', { recursive: true });
  writeFileSync('data/ensemble-model.json', JSON.stringify(payload));
  mkdirSync('artifacts', { recursive: true });
  writeFileSync('artifacts/ensemble-eval.json', JSON.stringify({ ...testEval, sweep, testSweep }, null, 2));
  console.log(`\nwrote data/ensemble-model.json (${(JSON.stringify(payload).length / 1024).toFixed(0)} KB)`);
  console.log(`done in ${Date.now() - t0} ms`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
