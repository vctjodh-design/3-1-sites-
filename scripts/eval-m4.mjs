#!/usr/bin/env node
/**
 * Canonical held-out evaluation for the event-window matches.
 *
 * Reads `data/eval-m4.json` written by scripts/predict-all.py, re-scores every
 * row through `scoreFixture` (the same function the Prediction tab uses), and
 * writes the Model 1 and deep RL outputs. Python computes the log loss and
 * accuracy from these rows; it never runs a separate rollout.
 *
 * The deep RL model comes from `data/drl-model.json` when the artifact being
 * evaluated predates it, so the same file keeps the training pipeline working.
 * The `m4` output names are kept for that consumer; they now carry the deep RL
 * rollout, and `m2` is null because Models 2–4 no longer exist.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scoreFixture } from '../lib/pipeline.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');

function arg(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : fallback;
}

const artifactPath = path.resolve(arg('artifact', path.join(ROOT, 'data', 'predict-model.json')));
const inputPath = path.resolve(arg('input', path.join(ROOT, 'data', 'eval-m4.json')));
const outputPath = path.resolve(arg('output', path.join(ROOT, 'data', 'eval-m4-out.json')));
const sims = Number(arg('sims', 0)) || null;

const artifact = JSON.parse(fs.readFileSync(artifactPath, 'utf8'));
const drlPath = path.join(ROOT, 'data', 'drl-model.json');
if (!artifact.models?.drl && fs.existsSync(drlPath)) {
  artifact.models = { ...(artifact.models || {}), drl: JSON.parse(fs.readFileSync(drlPath, 'utf8')) };
}
const input = JSON.parse(fs.readFileSync(inputPath, 'utf8'));
if (!Array.isArray(input.rows) || !input.rows.length) {
  throw new Error('eval-m4 input has no rows');
}

const rows = input.rows.map((row) => {
  const scored = scoreFixture(artifact, row.values, {
    seedKey: row.seed_key || row.key,
    sims: row.sims || sims,
  });
  return {
    key: row.key,
    split: row.split || 'events',
    outcome: row.outcome,
    m1: [scored.m1.p1, scored.m1.pX, scored.m1.p2],
    m2: null,
    m2_formation_known: false,
    m4: scored.drl ? [scored.drl.p1, scored.drl.pX, scored.drl.p2] : null,
    m4_over25: scored.drl?.over25 ?? null,
    m4_btts: scored.drl?.btts ?? null,
    m4_top: scored.drl?.top ?? [],
    first_goal: scored.drl?.first_goal ?? null,
    incidents: null,
    confidence: scored.drl?.confidence ?? null,
    sims: scored.drl?.runs ?? null,
    seed_key: scored.seed_key,
  };
});

fs.writeFileSync(outputPath, JSON.stringify({
  version: artifact.version || null,
  sims: sims || artifact.models?.drl?.runs || null,
  rows,
}, null, 2));

const count = rows.length;
const withDrl = rows.filter((row) => Array.isArray(row.m4)).length;
console.log(`scored ${count} event-window fixtures through the canonical pipeline · ${withDrl} with a deep RL rollout`);
console.log(`wrote ${outputPath}`);
