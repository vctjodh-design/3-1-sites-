#!/usr/bin/env node
/**
 * Score one fixture through the canonical Models 1–4 pipeline.
 *
 * Input is the exact `pipeline.values` object the Prediction tab scored, plus
 * its `seed_key`. This is the offline half of the fixture parity check: it must
 * reproduce the page's M1, M2 (or its explicit silence) and M4 outputs to four
 * decimals.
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
const inputPath = arg('values');
if (!inputPath) {
  console.error('usage: node scripts/score-fixture.mjs --values fixture-values.json [--seed-key KEY] [--sims 3000]');
  process.exit(2);
}

const artifact = JSON.parse(fs.readFileSync(artifactPath, 'utf8'));
const input = JSON.parse(fs.readFileSync(path.resolve(inputPath), 'utf8'));
const values = input.values || input;
const seedKey = arg('seed-key', input.seed_key || input.key || 'fixture');
const sims = Number(arg('sims', 0)) || null;
const result = scoreFixture(artifact, values, { seedKey, sims });

process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
