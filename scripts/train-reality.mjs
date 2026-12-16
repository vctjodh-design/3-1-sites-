#!/usr/bin/env node
/**
 * Fit the reality engine and score it on a window it never trained on.
 *
 *   node scripts/train-reality.mjs [--train-end=2026-03-31] [--valid-end=2026-06-30]
 *
 * Train window: up to train-end. Validation: the specialists' weights and the
 * calibration are fitted here. Test: untouched until the numbers are printed.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadEvidence } from '../lib/reality.js';
import { trainReality } from '../lib/scenarios.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(__dirname, '..');

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const hit = args.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.split('=')[1] : fallback;
};

const started = Date.now();
const rows = loadEvidence();
console.log(`loaded ${rows.length} matches in ${Date.now() - started} ms`);

const trainEnd = flag('train-end', '2026-03-31');
const validEnd = flag('valid-end', '2026-06-30');

const { model, evaluation } = trainReality(rows, { trainEnd, validEnd });

// What the odds importer actually stored, window by window. A market with no
// price cannot produce a priced pick, so this is read before any pick is claimed.
const priceCoverage = (from, to) => {
  const slice = rows.filter((row) => (!from || row.date > from) && (!to || row.date <= to));
  const priced = (key) => slice.filter((row) => Number(row.odds?.[key]) > 1).length;
  return {
    matches: slice.length,
    oneXtwo: priced('home'),
    over25: priced('over25'),
    btts: priced('btts'),
  };
};
const pricing = {
  train: priceCoverage(null, trainEnd),
  validation: priceCoverage(trainEnd, validEnd),
  test: priceCoverage(validEnd, null),
};

const fmt = (v) => (v == null ? '—' : (v * 100).toFixed(1) + '%');

console.log(`\nwindows · train ${model.counts.train} · validation ${model.counts.valid} · test ${model.counts.test}`);

console.log('\nspecialists (weight on the validation window):');
for (const [id, w] of Object.entries(model.weights).sort((a, b) => b[1] - a[1])) {
  console.log(`  ${id.padEnd(14)} ${(w * 100).toFixed(1)}%`);
}

console.log('\nlearned execution branches (shrinkage already applied):');
for (const [name, b] of Object.entries(model.branches)) {
  console.log(`  ${name.padEnd(12)} n ${String(b.n).padStart(6)}  home ×${b.ratioH.toFixed(3)}  away ×${b.ratioA.toFixed(3)}`);
}

console.log('\nstored prices by window (a market with no price cannot produce a pick):');
for (const [name, p] of Object.entries(pricing)) {
  console.log(`  ${name.padEnd(11)} ${String(p.matches).padStart(6)} matches · 1X2 ${String(p.oneXtwo).padStart(6)} · over 2.5 ${String(p.over25).padStart(6)} · both score ${String(p.btts).padStart(6)}`);
}

console.log('\nlearned effects:');
for (const [name, e] of Object.entries(model.effects)) {
  if (!e) { console.log(`  ${name.padEnd(14)} insufficient evidence`); continue; }
  if ('ratioH' in e) console.log(`  ${name.padEnd(14)} n ${String(e.n).padStart(6)}  home ×${e.ratioH.toFixed(3)}  away ×${e.ratioA.toFixed(3)}`);
  else console.log(`  ${name.padEnd(14)} ${JSON.stringify(e)}`);
}

if (model.failure) {
  console.log(`\nexpectation failure: fitted on ${model.failure.n} priced matches, base failure rate ${fmt(model.failure.base)}`);
}

for (const name of ['validation', 'test']) {
  const e = evaluation[name];
  console.log(`\n${name.toUpperCase()} (${e.n} matches)`);
  console.log(`  1X2        ${fmt(e.accuracy)}  base ${fmt(e.base)}  edge ${((e.accuracy - e.base) * 100).toFixed(1)} pts  logloss ${e.logLoss.toFixed(4)}`);
  console.log(`  over 1.5   ${fmt(e.over15)}  base ${fmt(e.baseOver15)}  edge ${((e.over15 - e.baseOver15) * 100).toFixed(1)} pts`);
  console.log(`  over 2.5   ${fmt(e.over25)}  base ${fmt(e.baseOver25)}  edge ${((e.over25 - e.baseOver25) * 100).toFixed(1)} pts`);
  console.log(`  over 3.5   ${fmt(e.over35)}  base ${fmt(e.baseOver35)}  edge ${((e.over35 - e.baseOver35) * 100).toFixed(1)} pts`);
  console.log(`  both score ${fmt(e.btts)}  base ${fmt(e.baseBtts)}  edge ${((e.btts - e.baseBtts) * 100).toFixed(1)} pts`);
  console.log(`  exact score ${fmt(e.exact)}  top call ${e.topScores[0]?.score} at ${fmt(e.topScores[0]?.share)}`);
  console.log(`  top scorelines ${e.topScores.map((s) => `${s.score} ${(s.share * 100).toFixed(0)}%`).join(' · ')}`);
}

console.log('\nskill against the acceptance bar (+2 pts over base):');
for (const [k, v] of Object.entries(model.skill)) {
  const edge = typeof v.edge === 'number' ? v.edge : 0;
  console.log(`  ${k.padEnd(12)} ${(edge * 100).toFixed(1)} pts  ${edge >= 0.02 ? 'ELIGIBLE' : 'gated'}`);
}

fs.mkdirSync(path.join(root, 'artifacts'), { recursive: true });
fs.writeFileSync(path.join(root, 'data', 'reality-model.json'), JSON.stringify(model));
fs.writeFileSync(
  path.join(root, 'artifacts', 'reality-eval.json'),
  JSON.stringify({ generatedAt: new Date().toISOString(), counts: model.counts, evaluation, pricing, weights: model.weights, calibration: model.calibration, skill: model.skill, branches: model.branches, effects: model.effects }, null, 2),
);
console.log(`\nwrote data/reality-model.json (${(fs.statSync(path.join(root, 'data', 'reality-model.json')).size / 1024).toFixed(0)} KB) and artifacts/reality-eval.json`);
console.log(`done in ${Date.now() - started} ms`);
