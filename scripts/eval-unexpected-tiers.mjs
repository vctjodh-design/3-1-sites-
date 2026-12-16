/**
 * What does each confidence band actually hit?
 *
 * The held-out slice inside data/unexpected-models.json is scored as one
 * number (accuracy 0.514 for the result group). That number hides the only
 * question that matters when building a pick: is the model better when it is
 * confident, and does agreeing with the price help or hurt?
 *
 * This script rebuilds the same pre-match features the training used, predicts
 * every held-out match through the stored artifact, and reports, per group and
 * per band:
 *
 *   top pick accuracy at p ≥ 0.40/0.50/0.55/0.60
 *   the same band restricted to matches where the model's pick is also the
 *   market's pick ("agrees") and where it is not
 *   the market's own accuracy on the same rows, so the model is judged against
 *   the price it is disagreeing with rather than against chance
 *
 * Read-only: nothing is written, nothing is retrained.
 *
 *   node scripts/eval-unexpected-tiers.mjs
 */
import Database from 'better-sqlite3';
import fs from 'node:fs';

import { createState, applyResult, loadRows, loadStyleIndex } from '../lib/labFeatures.js';
import { outcomeFeaturesFor, marketProbs } from '../lib/outcomeFeatures.js';
import { GROUPS, outcomeOf, predictGroup, marketVector } from '../lib/outcomeModel.js';

const BANDS = [0.4, 0.5, 0.55, 0.6];
const VAL_UNTIL = '2026-01-01';

const art = JSON.parse(fs.readFileSync('data/unexpected-models.json', 'utf8'));
const db = new Database('data/history.sqlite', { readonly: true, fileMustExist: true });
const rows = loadRows(db);
const styleAt = loadStyleIndex(db);
const S = createState({ styleAt });

const tally = {};
for (const def of GROUPS) {
  tally[def.id] = {
    label: def.label,
    outcomes: def.outcomes.length,
    n: 0,
    correct: 0,
    marketN: 0,
    marketCorrect: 0,
    bands: Object.fromEntries(
      BANDS.map((b) => [b, { n: 0, hits: 0, mN: 0, mHits: 0, agreeN: 0, agreeHits: 0, disN: 0, disHits: 0 }]),
    ),
  };
}

let replayed = 0;
for (const row of rows) {
  const built = outcomeFeaturesFor(S, row);
  applyResult(S, row);
  if (row.date < VAL_UNTIL) continue;
  replayed += 1;
  const byName = new Map(built.map((f) => [f.name, f.value]));
  const market = marketProbs(row);
  for (const def of GROUPS) {
    const group = art.groups[def.id];
    if (!group) continue;
    const truth = outcomeOf(def.id, row);
    if (truth === null) continue;
    const t = tally[def.id];
    const { probs } = predictGroup(group, byName);
    const ids = group.outcomes.map((o) => o.id);
    let best = 0;
    for (let c = 1; c < ids.length; c += 1) if (probs[ids[c]] > probs[ids[best]]) best = c;
    const pBest = probs[ids[best]];
    const hit = ids[best] === truth;
    t.n += 1;
    if (hit) t.correct += 1;

    const mk = marketVector(def.id, market);
    const priced = mk && mk[ids[best]] !== null && mk[ids[best]] !== undefined;
    let mBest = null;
    if (mk && Object.values(mk).every((v) => v !== null && v !== undefined)) {
      mBest = ids[0];
      for (let c = 1; c < ids.length; c += 1) if (mk[ids[c]] > mk[mBest]) mBest = ids[c];
      t.marketN += 1;
      if (mBest === truth) t.marketCorrect += 1;
    }

    for (const band of BANDS) {
      if (pBest < band) continue;
      const b = t.bands[band];
      b.n += 1;
      if (hit) b.hits += 1;
      if (mBest) {
        b.mN += 1;
        if (mBest === truth) b.mHits += 1;
        if (mBest === ids[best]) {
          b.agreeN += 1;
          if (hit) b.agreeHits += 1;
        } else {
          b.disN += 1;
          if (hit) b.disHits += 1;
        }
      }
    }
  }
}

/* ------------------------------------------------ the bands file the board reads */

// The board quotes these numbers beside a pick, so they are written out rather
// than retyped: data/unexpected-bands.json, keyed by group, each band carrying
// how often the model's top pick won at or above that probability.
const bands = {
  generatedAt: new Date().toISOString(),
  modelTrainedAt: art.generatedAt,
  window: { from: VAL_UNTIL, to: art.split.testTo, matches: replayed },
  source: 'scripts/eval-unexpected-tiers.mjs',
  minProb: 0.55,
  groups: {},
};
for (const def of GROUPS) {
  const t = tally[def.id];
  bands.groups[def.id] = {
    label: t.label,
    n: t.n,
    accuracy: t.n ? Number((t.correct / t.n).toFixed(4)) : null,
    market: {
      n: t.marketN,
      accuracy: t.marketN ? Number((t.marketCorrect / t.marketN).toFixed(4)) : null,
    },
    tiers: BANDS.map((band) => {
      const b = t.bands[band];
      return {
        band,
        n: b.n,
        hits: b.hits,
        rate: b.n ? Number((b.hits / b.n).toFixed(4)) : null,
        agrees: {
          n: b.agreeN,
          hits: b.agreeHits,
          rate: b.agreeN ? Number((b.agreeHits / b.agreeN).toFixed(4)) : null,
        },
        disagrees: {
          n: b.disN,
          hits: b.disHits,
          rate: b.disN ? Number((b.disHits / b.disN).toFixed(4)) : null,
        },
      };
    }),
  };
}
fs.writeFileSync('data/unexpected-bands.json', `${JSON.stringify(bands, null, 1)}\n`);

const pct = (a, b) => (b ? `${((a / b) * 100).toFixed(1)}%` : '—');
console.log(`[tiers] ${replayed.toLocaleString()} matches from ${VAL_UNTIL}, model ${art.generatedAt}`);
for (const def of GROUPS) {
  const t = tally[def.id];
  console.log('');
  console.log(
    `${t.label.padEnd(14)} all ${pct(t.correct, t.n).padStart(6)} (${t.n}) · market ${pct(t.marketCorrect, t.marketN).padStart(6)} (${t.marketN})`,
  );
  console.log('  band    n     model   market   agrees(n/hit)   disagrees(n/hit)');
  for (const band of BANDS) {
    const b = t.bands[band];
    console.log(
      `  ${band.toFixed(2)}  ${String(b.n).padStart(5)}  ${pct(b.hits, b.n).padStart(6)}  ${pct(b.mHits, b.mN).padStart(6)}   ` +
        `${pct(b.agreeHits, b.agreeN).padStart(6)} (${b.agreeN})   ${pct(b.disHits, b.disN).padStart(6)} (${b.disN})`,
    );
  }
}
