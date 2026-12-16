/**
 * Train the ten unexpected-outcome models.
 *
 * Every model gets two weight sets on the same feature columns:
 *
 *   unexpected — fitted on the matches its own outcome happened in, and nothing
 *                else. This is the "only that outcome" model.
 *   general    — a logistic fitted on every match in its group, so it also sees
 *                the matches the outcome did not happen in.
 *
 * The blend weight between them is fitted on validation. Nothing but pre-match
 * numbers is read: the record is replayed in date order, so a fixture's features
 * are built from matches dated strictly before it. The split is by
 * date — train, then validation (used only to fit one temperature), then a
 * held-out slice the models never see and every rate below is measured on.
 *
 * Odds are not fed as prices. lib/outcomeFeatures.js turns the closing board
 * into margin-free probabilities first, and the same conversion is what the
 * market baseline is measured with.
 *
 * Writes data/unexpected-models.json.
 */
import Database from 'better-sqlite3';
import fs from 'node:fs';

import { createState, applyResult, loadRows, loadStyleIndex } from '../lib/labFeatures.js';
import { outcomeFeaturesFor, marketProbs } from '../lib/outcomeFeatures.js';
import {
  GROUPS,
  outcomeOf,
  featureStats,
  standardise,
  fitGroup,
  fitGeneral,
  generalLogits,
  scoresFromX,
  softmaxAt,
  blendProbs,
  marketVector,
  baseRates,
} from '../lib/outcomeModel.js';

const TRAIN_UNTIL = '2025-07-01';
const VAL_UNTIL = '2026-01-01';

const step = (msg) => console.log(`[unexpected] ${msg}`);

const db = new Database('data/history.sqlite', { readonly: true, fileMustExist: true });
const rows = loadRows(db);
const styleAt = loadStyleIndex(db);
step(`record read: ${rows.length} finished matches`);

/* --------------------------------------------------------------- dataset */

const S = createState({ styleAt });
const features = [];
const X = [];
const dates = [];
const labels = Object.fromEntries(GROUPS.map((g) => [g.id, []]));
const market = [];

for (let i = 0; i < rows.length; i += 1) {
  const row = rows[i];
  const built = outcomeFeaturesFor(S, row);
  if (i === 0) {
    for (const f of built) features.push({ name: f.name, label: f.label, kind: f.kind });
  }
  const values = new Float64Array(built.length);
  for (let j = 0; j < built.length; j += 1) {
    const v = built[j].value;
    values[j] = v === null || v === undefined || !Number.isFinite(Number(v)) ? NaN : Number(v);
  }
  X.push(values);
  dates.push(row.date);
  for (const g of GROUPS) labels[g.id].push(outcomeOf(g.id, row));
  market.push(marketProbs(row));
  applyResult(S, row);
  if (i % 4000 === 0) step(`replay ${Math.round((i / rows.length) * 100)}% (${i}/${rows.length})`);
}
const D = features.length;
step(`${D} features per fixture · replay complete`);

const trainIdx = [];
const valIdx = [];
const testIdx = [];
dates.forEach((d, i) => {
  if (d < TRAIN_UNTIL) trainIdx.push(i);
  else if (d < VAL_UNTIL) valIdx.push(i);
  else testIdx.push(i);
});
step(`train ${trainIdx.length} · validation ${valIdx.length} · held out ${testIdx.length} (from ${dates[testIdx[0]] || '—'})`);

const norm = featureStats(X, trainIdx, D);
const Z = standardise(X, norm, D);
const featureIndex = new Map(features.map((f, i) => [f.name, i]));

/* ------------------------------------------------------------- utilities */

const round = (v, p = 4) => (v === null || v === undefined || !Number.isFinite(v) ? null : Number(Number(v).toFixed(p)));

function aucBinary(truth, scores) {
  const paired = scores.map((s, i) => [s, truth[i]]).sort((a, b) => a[0] - b[0]);
  let pos = 0;
  let neg = 0;
  let sumRankPos = 0;
  let i = 0;
  while (i < paired.length) {
    let j = i;
    while (j + 1 < paired.length && paired[j + 1][0] === paired[i][0]) j += 1;
    const avgRank = (i + j) / 2 + 1;
    for (let k = i; k <= j; k += 1) {
      if (paired[k][1] === 1) { sumRankPos += avgRank; pos += 1; } else neg += 1;
    }
    i = j + 1;
  }
  if (!pos || !neg) return null;
  return (sumRankPos - (pos * (pos + 1)) / 2) / (pos * neg);
}

/** Every row's standardised vector for a group, plus its general logits. */
function prepare(group, idx, truth) {
  const cols = group.features.map((name) => featureIndex.get(name));
  return idx.map((i) => {
    const x = new Array(cols.length);
    for (let k = 0; k < cols.length; k += 1) {
      const raw = X[i][cols[k]];
      const value = Number.isFinite(raw) ? raw : group.norm.med[k];
      x[k] = (value - group.norm.mean[k]) / (group.norm.sd[k] || 1);
    }
    return {
      i,
      x,
      truth: truth[i],
      market: marketVector(group.id, market[i]),
      logits: group.general ? generalLogits(group, x) : null,
    };
  });
}

/**
 * Fit the three numbers that turn the raw scores into probabilities: the
 * temperature of the unexpected-only densities, the prior power, and the blend
 * weight on the general set. All three are chosen on the validation slice, so
 * the held-out slice stays untouched by that choice.
 */
function tune(group, prepared) {
  const usable = prepared.filter((r) => r.truth !== null);
  const n = usable.length;
  const C = group.outcomes.length;
  let best = { t: 1, power: 1, blend: 0, logloss: Infinity };
  if (!n) return best;

  const truthIdx = usable.map((r) => group.outcomes.findIndex((o) => o.id === r.truth));
  const pG = usable.map((r) => (r.logits ? softmaxAt(r.logits, 1) : null));
  const blendGrid = pG[0] ? Array.from({ length: 11 }, (_, k) => k / 10) : [0];

  const loglossAt = (pU, blend) => {
    let ll = 0;
    for (let r = 0; r < n; r += 1) {
      const a = pU[r];
      const t = truthIdx[r];
      let p;
      if (!blend || !pG[r]) {
        p = a[t];
      } else {
        const b = pG[r];
        const mixed = new Array(C);
        let total = 0;
        for (let c = 0; c < C; c += 1) {
          const v = Math.pow(Math.max(1e-9, a[c]), 1 - blend) * Math.pow(Math.max(1e-9, b[c]), blend);
          mixed[c] = v;
          total += v;
        }
        p = mixed[t] / (total || 1);
      }
      ll += -Math.log(Math.min(1 - 1e-9, Math.max(1e-9, p)));
    }
    return ll / n;
  };

  // The densities can be very peaked (a small variance over 36 columns), so the
  // temperature has to be free to run high; a grid that stops early would pin
  // every group to its ceiling instead of finding the optimum.
  const temperatures = [];
  for (let t = 0.4; t <= 2.001; t += 0.2) temperatures.push(Number(t.toFixed(1)));
  for (let t = 2.5; t <= 40.001; t += 0.5) temperatures.push(Number(t.toFixed(1)));

  const powers = [1, 1.5, 2, 3, 4];
  for (const power of powers) {
    group.priorPower = power;
    const scores = usable.map((r) => scoresFromX(group, r.x));
    for (const t of temperatures) {
      const pU = scores.map((s) => softmaxAt(s, t));
      for (const blend of blendGrid) {
        const ll = loglossAt(pU, blend);
        if (ll < best.logloss) best = { t, power, blend: Number(blend.toFixed(2)), logloss: ll };
      }
    }
  }

  // Second pass around the coarse winner, at a finer temperature and blend.
  // The bounds are captured before the search so improving the winner cannot
  // walk the window along with it.
  group.priorPower = best.power;
  const scores = usable.map((r) => scoresFromX(group, r.x));
  const tFrom = Math.max(0.1, best.t - 0.6);
  const tTo = best.t + 0.6;
  const bFrom = Math.max(0, best.blend - 0.1);
  const bTo = Math.min(1, best.blend + 0.1);
  for (let t = tFrom; t <= tTo + 1e-9; t += 0.1) {
    const pU = scores.map((s) => softmaxAt(s, t));
    for (let blend = bFrom; blend <= bTo + 1e-9; blend += 0.02) {
      const b = Number(blend.toFixed(2));
      const ll = loglossAt(pU, b);
      if (ll < best.logloss) best = { t: Number(t.toFixed(2)), power: best.power, blend: b, logloss: ll };
    }
  }

  group.priorPower = best.power;
  return best;
}

const THRESHOLDS = [0.05, 0.1];

function scoreGroup(group, prepared) {
  const outcomes = group.outcomes.map((o) => o.id);
  const C = outcomes.length;
  let n = 0;
  let correct = 0;
  let ll = 0;
  let brier = 0;
  // Each weight set scored on its own, so the page can show what the blend is
  // actually made of rather than only its result.
  const one = { n: 0, correct: 0, ll: 0 };
  const two = { n: 0, correct: 0, ll: 0 };
  let marketN = 0;
  let marketCorrect = 0;
  let marketLl = 0;
  let marketBrier = 0;
  const byOutcome = Object.fromEntries(outcomes.map((o) => [o, { n: 0, predicted: 0, hits: 0, p: [] }]));
  const tiers = THRESHOLDS.map((threshold) => ({ threshold, n: 0, hits: 0, marketSum: 0 }));

  for (const row of prepared) {
    if (row.truth === null) continue;
    const scores = scoresFromX(group, row.x);
    const probs = blendProbs(group, scores, row.logits, group.temperature, group.blend || 0);
    const tIndex = outcomes.indexOf(row.truth);
    let best = 0;
    for (let c = 1; c < probs.length; c += 1) if (probs[c] > probs[best]) best = c;
    n += 1;
    if (best === tIndex) correct += 1;
    ll += -Math.log(Math.min(1 - 1e-9, Math.max(1e-9, probs[tIndex])));
    for (let c = 0; c < probs.length; c += 1) brier += (probs[c] - (c === tIndex ? 1 : 0)) ** 2;
    // The two weight sets, alone.
    const alone = [
      [one, blendProbs(group, scores, null, group.temperature, 0)],
      [two, row.logits ? blendProbs(group, scores, row.logits, group.temperature, 1) : null],
    ];
    for (const [acc, probsOfSet] of alone) {
      if (!probsOfSet) continue;
      let top = 0;
      for (let c = 1; c < probsOfSet.length; c += 1) if (probsOfSet[c] > probsOfSet[top]) top = c;
      acc.n += 1;
      if (top === tIndex) acc.correct += 1;
      acc.ll += -Math.log(Math.min(1 - 1e-9, Math.max(1e-9, probsOfSet[tIndex])));
    }

    byOutcome[row.truth].n += 1;
    if (best === tIndex) byOutcome[row.truth].hits += 1;
    byOutcome[outcomes[best]].predicted += 1;
    outcomes.forEach((o, c) => byOutcome[o].p.push({ p: probs[c], truth: c === tIndex ? 1 : 0 }));

    if (row.market) {
      const mk = outcomes.map((o) => row.market[o]);
      if (mk.every((v) => v !== null && v !== undefined)) {
        let mb = 0;
        for (let c = 1; c < mk.length; c += 1) if (mk[c] > mk[mb]) mb = c;
        marketN += 1;
        if (mb === tIndex) marketCorrect += 1;
        marketLl += -Math.log(Math.min(1 - 1e-9, Math.max(1e-9, mk[tIndex])));
        for (let c = 0; c < mk.length; c += 1) marketBrier += (mk[c] - (c === tIndex ? 1 : 0)) ** 2;
        // "Unexpected" = the model rates the outcome materially above the price.
        for (const tier of tiers) {
          for (let c = 0; c < probs.length; c += 1) {
            if (probs[c] - mk[c] < tier.threshold || probs[c] < 0.2) continue;
            tier.n += 1;
            tier.marketSum += mk[c];
            if (c === tIndex) tier.hits += 1;
          }
        }
      }
    }
  }

  const perOutcome = {};
  for (const o of outcomes) {
    const e = byOutcome[o];
    perOutcome[o] = {
      n: e.n,
      baseRate: round(e.n / Math.max(1, n)),
      predicted: e.predicted,
      precision: round(e.predicted ? e.hits / e.predicted : null),
      recall: round(e.n ? e.hits / e.n : null),
      auc: round(aucBinary(e.p.map((v) => v.truth), e.p.map((v) => v.p)), 3),
    };
  }

  return {
    n,
    accuracy: round(n ? correct / n : null),
    logloss: round(n ? ll / n : null),
    brier: round(n ? brier / (n * C) : null),
    components: {
      unexpected: { n: one.n, accuracy: round(one.n ? one.correct / one.n : null), logloss: round(one.n ? one.ll / one.n : null) },
      general: { n: two.n, accuracy: round(two.n ? two.correct / two.n : null), logloss: round(two.n ? two.ll / two.n : null) },
    },
    byOutcome: perOutcome,
    market: marketN
      ? {
          n: marketN,
          accuracy: round(marketCorrect / marketN),
          logloss: round(marketLl / marketN),
          brier: round(marketBrier / (marketN * outcomes.length)),
        }
      : null,
    unexpected: tiers.map((t) => ({
      threshold: t.threshold,
      n: t.n,
      hits: t.hits,
      rate: round(t.n ? t.hits / t.n : null),
      marketRate: round(t.n ? t.marketSum / t.n : null),
    })),
  };
}

/* ----------------------------------------------------------------- train */

const artifact = {
  version: 1,
  engine:
    'two weight sets per outcome — an unexpected-only diagonal-Gaussian density and a general all-match logistic — pooled log-linearly within each group',
  generatedAt: new Date().toISOString(),
  split: {
    trainUntil: TRAIN_UNTIL,
    valUntil: VAL_UNTIL,
    trainRows: trainIdx.length,
    valRows: valIdx.length,
    testRows: testIdx.length,
    testFrom: dates[testIdx[0]] || null,
    testTo: dates[testIdx[testIdx.length - 1]] || null,
  },
  corpus: {
    matches: rows.length,
    withTiming: labels.timing.filter((v) => v !== null).length,
    withOdds: market.filter((m) => m.has1x2).length,
    leagues: new Set(rows.map((r) => r.league)).size,
  },
  featureCount: D,
  blend: {
    scale: 'log-linear pool: p ∝ p_unexpected^(1−α) · p_general^α',
    chosen: 'α (and temperature, prior power) fitted on the validation slice, per group',
  },
  groups: {},
  holdout: {},
};

for (const def of GROUPS) {
  const truth = labels[def.id];
  const fitIdx = trainIdx.filter((i) => truth[i] !== null && truth[i] !== undefined);
  const valFit = valIdx.filter((i) => truth[i] !== null);

  // Two honest spreads for the unexpected-only weights: each outcome's own, or
  // the group's pooled one. Both use only the outcomes' own means and priors;
  // the pooled spread is a neutral scale.
  const variants = ['class', 'shared'].map((mode) => {
    const { group, chosen } = fitGroup(def, {
      Z,
      D,
      features,
      labelsByRow: truth,
      trainIdx: fitIdx,
      mode,
    });
    group.norm = {
      mean: chosen.map((j) => round(norm.mean[j], 6)),
      sd: chosen.map((j) => round(norm.sd[j] || 1, 6)),
      med: chosen.map((j) => round(norm.med[j], 6)),
    };
    return { group, chosen };
  });

  // The general weight set is the same whichever spread wins: one logistic per
  // outcome over every labelled match in the group, positives from the outcome
  // and negatives from everything else. Same columns as the densities.
  const general = fitGeneral(def, variants[0].group, {
    Z,
    D,
    featureIndex,
    labelsByRow: truth,
    rows: fitIdx,
  });

  const trained = variants.map((v) => {
    v.group.general = general;
    const valPrepared = prepare(v.group, valFit, truth);
    const fitted = tune(v.group, valPrepared);
    v.group.temperature = fitted.t;
    v.group.blend = fitted.blend;
    v.group.priorPower = fitted.power;
    return { ...v, fitted };
  });
  trained.sort((a, b) => a.fitted.logloss - b.fitted.logloss);
  const { group, fitted } = trained[0];
  step(
    `${def.id}: spread ${group.spread} wins validation (log loss ${fitted.logloss.toFixed(4)}, ` +
      `T ${fitted.t}, prior^${fitted.power}, blend ${fitted.blend} general)`,
  );

  const testPrepared = prepare(group, testIdx.filter((i) => truth[i] !== null), truth);
  const holdout = scoreGroup(group, testPrepared);
  group.base = baseRates(group);
  group.validation = {
    n: valFit.length,
    logloss: round(fitted.logloss),
    temperature: fitted.t,
    blend: fitted.blend,
  };

  artifact.groups[def.id] = group;

  // The overall "unexpected" tally sums the groups' tiers without double counting.
  artifact.holdout[def.id] = holdout;

  step(
    `${def.id}: ${group.outcomes.map((o) => `${o.id} ${o.n}`).join(' · ')} | ` +
      `held out acc ${holdout.accuracy} (market ${holdout.market ? holdout.market.accuracy : '—'}) ` +
      `logloss ${holdout.logloss} (market ${holdout.market ? holdout.market.logloss : '—'}) | ` +
      `unexpected-only ${holdout.components.unexpected.accuracy}/${holdout.components.unexpected.logloss} · ` +
      `general ${holdout.components.general.accuracy}/${holdout.components.general.logloss}`,
  );
}

artifact.generatedAt = new Date().toISOString();
fs.writeFileSync('data/unexpected-models.json', JSON.stringify(artifact));
step(`wrote data/unexpected-models.json (${(fs.statSync('data/unexpected-models.json').size / 1024).toFixed(0)} KB)`);
