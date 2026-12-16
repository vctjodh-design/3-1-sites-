/**
 * Train and check the layered second-half model.
 *
 * The record is split at a date. The layers are fitted on everything before it
 * and scored on everything after it, so the numbers belong to matches the fit
 * never saw. The script writes the model the tab loads, then prints:
 *
 *   - log loss and Brier against the base rate (lower is better);
 *   - calibration by predicted decile (predicted against observed);
 *   - the top 16 fixtures on each test date against the rest of that date;
 *   - how often each named idea holds, and the hit rate when it does.
 *
 * Usage: node scripts/train-second-half.mjs [cutoff]
 */
import { getDb } from '../lib/storage.js';
import {
  collect,
  fitModel,
  saveModel,
  probabilityOf,
  FEATURES,
} from '../lib/secondHalfModel.js';

const cutoff = process.argv[2] || '2026-09-01';
const db = getDb();
const rows = collect(db);
const usable = rows.filter((r) => r.known);
console.log(`record ${usable.length} matches with a half-time score, ${usable[0].date} to ${usable[usable.length - 1].date}`);
console.log(`cutoff ${cutoff}`);

const model = fitModel(rows, { cutoff });
const test = usable.filter((r) => r.date >= cutoff);
const train = usable.filter((r) => r.date < cutoff);
console.log(`train ${train.length}  test ${test.length}`);

console.log('weights');
model.features.forEach((name, i) => {
  console.log(`  ${name.padEnd(12)} ${model.w[i + 1].toFixed(3)}`);
});

const scored = test.map((r) => {
  const { raw, calibrated } = probabilityOf(model, r.features);
  return { ...r, raw, p: calibrated };
});

const logLoss = (list) => {
  const eps = 1e-9;
  return -list.reduce((s, r) => s + (r.label ? Math.log(r.p + eps) : Math.log(1 - r.p + eps)), 0) / list.length;
};
const brier = (list) => list.reduce((s, r) => s + (r.p - r.label) ** 2, 0) / list.length;
const base = test.reduce((s, r) => s + r.label, 0) / test.length;
const flat = test.map((r) => ({ ...r, p: base }));

console.log('');
console.log(`base rate 3+ in 2nd half   ${(base * 100).toFixed(2)}%`);
console.log(`log loss   model ${logLoss(scored).toFixed(4)}   base ${logLoss(flat).toFixed(4)}`);
console.log(`Brier      model ${brier(scored).toFixed(4)}   base ${brier(flat).toFixed(4)}`);

console.log('');
console.log('calibration (predicted tenth against observed)');
const sorted = [...scored].sort((a, b) => a.p - b.p);
const size = Math.ceil(sorted.length / 10);
for (let g = 0; g < 10; g += 1) {
  const slice = sorted.slice(g * size, (g + 1) * size);
  if (!slice.length) continue;
  const pred = slice.reduce((s, r) => s + r.p, 0) / slice.length;
  const obs = slice.reduce((s, r) => s + r.label, 0) / slice.length;
  console.log(
    `  ${String(g + 1).padStart(2)}  n ${String(slice.length).padStart(5)}  predicted ${(pred * 100).toFixed(1)}%  observed ${(obs * 100).toFixed(1)}%`,
  );
}

// Per-date: the card the tab would list against the whole date.
const byDate = new Map();
for (const r of scored) {
  if (!byDate.has(r.date)) byDate.set(r.date, []);
  byDate.get(r.date).push(r);
}
let picks = 0;
let hits = 0;
let pool = 0;
let poolHits = 0;
const dates = [...byDate.entries()].filter(([, list]) => list.length >= 16).sort((a, b) => a[0].localeCompare(b[0]));
const perDate = [];
// Simple rules to beat: the same date, the same count, one number each.
const simple = {
  'expected total': (r) => r.features.total,
  'expected 2nd half': (r) => r.features.matchup,
  'loud habit': (r) => r.features.consistency,
};
const simpleHits = Object.fromEntries(Object.keys(simple).map((k) => [k, { hit: 0, of: 0 }]));
for (const [date, list] of dates) {
  const top = [...list].sort((a, b) => b.p - a.p).slice(0, 16);
  const h = top.reduce((s, r) => s + r.label, 0);
  picks += top.length;
  hits += h;
  pool += list.length;
  poolHits += list.reduce((s, r) => s + r.label, 0);
  for (const [name, key] of Object.entries(simple)) {
    const pick = [...list].sort((a, b) => key(b) - key(a)).slice(0, 16);
    simpleHits[name].hit += pick.reduce((s, r) => s + r.label, 0);
    simpleHits[name].of += pick.length;
  }
  perDate.push({ date, n: list.length, hit: h, of: top.length, pool: list.reduce((s, r) => s + r.label, 0) / list.length });
}
console.log('');
console.log(`dates scored ${perDate.length}`);
for (const d of perDate) {
  console.log(
    `  ${d.date}  card ${d.hit}/${d.of} (${((d.hit / d.of) * 100).toFixed(1)}%)   date pool ${(d.pool * 100).toFixed(1)}%`,
  );
}
console.log(
  `card ${(hits / Math.max(1, picks) * 100).toFixed(1)}% (${hits}/${picks})   date pool ${(poolHits / pool * 100).toFixed(1)}%`,
);
for (const [name, s] of Object.entries(simpleHits)) {
  console.log(`  simple rule, ${name.padEnd(16)} ${((s.hit / Math.max(1, s.of)) * 100).toFixed(1)}% (${s.hit}/${s.of})`);
}
// A short card is the point: the best four of each date.
let shortHit = 0;
let shortOf = 0;
for (const [, list] of dates) {
  const top = [...list].sort((a, b) => b.p - a.p).slice(0, 4);
  shortHit += top.reduce((s, r) => s + r.label, 0);
  shortOf += top.length;
}
console.log(`  best 4 of each date ${((shortHit / Math.max(1, shortOf)) * 100).toFixed(1)}% (${shortHit}/${shortOf})`);

// Which ideas carry the result on their own, on the test slice.
console.log('');
console.log('ideas on the test slice');
const ids = [...new Set(scored.flatMap((r) => r.ideas.map((i) => i.id)))];
for (const id of ids) {
  const withIdea = scored.filter((r) => r.ideas.some((i) => i.id === id && i.holds));
  const rate = withIdea.length ? withIdea.reduce((s, r) => s + r.label, 0) / withIdea.length : 0;
  console.log(`  ${id.padEnd(11)} holds ${String(withIdea.length).padStart(5)}  observed ${(rate * 100).toFixed(1)}%  lift ${((rate - base) * 100).toFixed(1)}`);
}

// The full record is the training window for the live model.
const live = fitModel(rows, { cutoff: rows[rows.length - 1].date });
saveModel({ ...live, trainedAt: new Date().toISOString(), rows: train.length + test.length });
console.log('');
console.log(`saved data/second-half-model.json (fit on every match before ${live.cutoff})`);
console.log(`features ${FEATURES.length}`);
