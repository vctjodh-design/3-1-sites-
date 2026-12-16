/**
 * One fixture, scored by what the Feature lab discovered.
 *
 * The chain is the same one the discovery report measures:
 *
 *   pre-match features -> the lab's fitted heads -> a goal expectation and a
 *   result call -> the scoreline simulation -> the markets.
 *
 * The heads are the calibrated ones written beside the report
 * (data/feature-lab-models.json), applied to the same feature values the
 * rankings were measured on: the record is replayed up to the fixture's date and
 * that fixture's snapshot is taken from the state left by earlier dates only.
 *
 * The simulation step is lib/simulation.js — the same mass/summary functions the
 * reality channel uses. The heads do not hand the engine a scoreline; they hand
 * it a total goal expectation and a home-win share, and the engine's Poisson
 * grid is what turns those into 1X2, BTTS, over/under and the correct score.
 */
import fs from 'node:fs';
import Database from 'better-sqlite3';

import { massCells, summarizeCells } from './simulation.js';
import { bankerFromCells } from './banker.js';
import {
  fixtureRow,
  featuresFor,
  loadRows,
  loadStyleIndex,
  replayBefore,
} from './labFeatures.js';

const MODEL_FILE = 'data/feature-lab-models.json';
// The one-call calibration measured by scripts/banker.mjs, if it has been run.
const BANKER_FILE = 'data/banker.json';
const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const sigmoid = (z) => 1 / (1 + Math.exp(-clamp(z, -30, 30)));

let cache = null;

function db() {
  if (!cache) cache = new Database('data/history.sqlite', { readonly: true, fileMustExist: true });
  return cache;
}

/* ------------------------------------------------------------------ models */

let models = null;
let modelsStamp = 0;

function loadModels() {
  let stat;
  try {
    stat = fs.statSync(MODEL_FILE);
  } catch (error) {
    return null;
  }
  if (models && stat.mtimeMs === modelsStamp) return models;
  try {
    models = JSON.parse(fs.readFileSync(MODEL_FILE, 'utf8'));
    modelsStamp = stat.mtimeMs;
    return models;
  } catch (error) {
    console.error(`[lab] could not read ${MODEL_FILE}: ${error.message}`);
    return null;
  }
}

let bankerCalibration = null;
let bankerStamp = 0;

function loadCalibration() {
  let stat;
  try {
    stat = fs.statSync(BANKER_FILE);
  } catch (error) {
    return null;
  }
  if (bankerCalibration !== null && stat.mtimeMs === bankerStamp) return bankerCalibration;
  try {
    const artifact = JSON.parse(fs.readFileSync(BANKER_FILE, 'utf8'));
    bankerCalibration = artifact.calibration || null;
    bankerStamp = stat.mtimeMs;
  } catch (error) {
    console.error(`[lab] could not read ${BANKER_FILE}: ${error.message}`);
    bankerCalibration = null;
  }
  return bankerCalibration;
}

/* ------------------------------------------------------------- feature state */

let corpus = null;
const states = new Map();

function loadCorpus() {
  if (corpus) return corpus;
  const rows = loadRows(db());
  corpus = { rows, styleAt: loadStyleIndex(db()) };
  return corpus;
}

/** State as of a date, cached: replaying the record is the expensive part. */
function stateBefore(date) {
  const cached = states.get(date);
  if (cached) return cached;
  const { rows, styleAt } = loadCorpus();
  const state = replayBefore(rows, date, styleAt);
  states.set(date, state);
  while (states.size > 8) states.delete(states.keys().next().value);
  return state;
}

/* ---------------------------------------------------------------- scoring */

function vector(model, byName) {
  let seen = 0;
  const x = model.features.map((name, i) => {
    const raw = byName.has(name) ? byName.get(name) : null;
    const value = raw === null || raw === undefined || !Number.isFinite(raw) ? model.med[i] : raw;
    if (raw !== null && raw !== undefined && Number.isFinite(raw)) seen += 1;
    return (value - model.mean[i]) / (model.sd[i] || 1);
  });
  return { x, coverage: model.features.length ? seen / model.features.length : 0 };
}

function score(model, x) {
  if (model.kind === 'softmax') {
    const z = model.bias.map((b, c) => b + model.weights[c].reduce((s, w, k) => s + w * x[k], 0));
    const mx = Math.max(...z);
    const ex = z.map((v) => Math.exp(v - mx));
    const total = ex.reduce((s, v) => s + v, 0);
    return ex.map((v) => v / total);
  }
  const d = x.length;
  const z = (model.beta?.[d] ?? 0) + x.reduce((s, v, k) => s + (model.beta?.[k] ?? 0) * v, 0);
  if (model.kind === 'logistic') return sigmoid(z);
  if (model.kind === 'poisson') return clamp(Math.exp(clamp(z, -6, 4)), 0.05, 8);
  return z;
}

const VARIANTS = ['structure'];

/** The structure-only head: no closing price enters this read, priced or not. */
function pickVariant(target) {
  if (!target) return null;
  for (const name of VARIANTS) {
    const model = target[name];
    if (model) return { variant: name, model };
  }
  return null;
}

function runHead(targets, name, byName) {
  const picked = pickVariant(targets[name]);
  if (!picked) return null;
  const { x, coverage } = vector(picked.model, byName);
  return {
    variant: picked.variant,
    features: picked.model.features,
    coverage,
    metrics: picked.model.metrics,
    value: score(picked.model, x),
  };
}

/** Home share of the goal expectation that reproduces the head's home-win call. */
function shareFor(lambdaTotal, targetP1) {
  let lo = 0.15;
  let hi = 0.85;
  let best = 0.5;
  for (let i = 0; i < 26; i += 1) {
    const mid = (lo + hi) / 2;
    const summary = summarizeCells(massCells(lambdaTotal * mid, lambdaTotal * (1 - mid)));
    best = mid;
    if (summary.p1 < targetP1) lo = mid; else hi = mid;
  }
  return best;
}

/* -------------------------------------------------------------- prediction */

/**
 * Feature values -> the lab's heads -> the engine's score grid.
 *
 * Exported so scripts/banker.mjs measures exactly the grid the card shows: the
 * held-out hit rate beside the call is the same arithmetic, not a lookalike.
 */
export function scoreParts(targets, byName) {
  const result = runHead(targets, 'result', byName);
  const goals = runHead(targets, 'goals', byName);
  if (!result || !goals) {
    const error = new Error('The feature models are incomplete. Re-run the Feature lab discovery.');
    error.code = 'NO_MODELS';
    throw error;
  }

  // Every head hands the simulation one number it can act on.
  const [p1Target, pXTarget, p2Target] = result.value;
  const lambdaTotal = clamp(Number(goals.value), 0.5, 5.5);
  const share = shareFor(lambdaTotal, p1Target);
  const lambdaHome = lambdaTotal * share;
  const lambdaAway = lambdaTotal * (1 - share);

  // The simulation, not the heads, is what produces the market surface: the
  // engine's grid carries the correlation between the two sides' goals that a
  // set of independent heads cannot.
  const cells = massCells(lambdaHome, lambdaAway);
  return {
    result,
    goals,
    btts: runHead(targets, 'btts', byName),
    over25: runHead(targets, 'over25', byName),
    fg: runHead(targets, 'fg', byName),
    early: runHead(targets, 'early', byName),
    p1Target,
    pXTarget,
    p2Target,
    lambdaTotal,
    lambdaHome,
    lambdaAway,
    cells,
    summary: summarizeCells(cells),
  };
}

export function predictFixture({ date, url = '', home, away, league = '', country = '' }) {
  const artifact = loadModels();
  if (!artifact) {
    const error = new Error('No fitted feature models yet. Run the Feature lab discovery once.');
    error.code = 'NO_MODELS';
    throw error;
  }

  const built = fixtureRow(db(), { date, url, home, away, league, country });
  const row = built.row;
  const snapshot = featuresFor(stateBefore(date), row);
  const byName = new Map(snapshot.map((f) => [f.name, f.value]));

  const targets = artifact.targets || {};
  const {
    result,
    goals,
    btts,
    over25,
    fg,
    early,
    p1Target,
    pXTarget,
    p2Target,
    lambdaTotal,
    lambdaHome,
    lambdaAway,
    cells,
    summary,
  } = scoreParts(targets, byName);

  const used = new Set([
    ...result.features,
    ...goals.features,
  ]);
  const features = snapshot
    .filter((f) => used.has(f.name))
    .map((f) => ({ name: f.name, label: f.label, kind: f.kind, value: f.value, used: true }));

  return {
    match: {
      key: row.key,
      date: row.date,
      time: row.time || '',
      league: row.league || '',
      home: row.home,
      away: row.away,
      source: built.source,
    },
    split: artifact.split,
    models: {
      result: {
        variant: result.variant,
        p1: p1Target,
        pX: pXTarget,
        p2: p2Target,
        coverage: result.coverage,
        metrics: result.metrics,
      },
      goals: { variant: goals.variant, lambda: lambdaTotal, coverage: goals.coverage, metrics: goals.metrics },
      btts: btts && { variant: btts.variant, p: btts.value, coverage: btts.coverage, metrics: btts.metrics },
      over25: over25 && { variant: over25.variant, p: over25.value, coverage: over25.coverage, metrics: over25.metrics },
      fg: fg && {
        variant: fg.variant,
        minute: clamp(Number(fg.value), 5, 85),
        coverage: fg.coverage,
        metrics: fg.metrics,
      },
      early: early && { variant: early.variant, p: early.value, coverage: early.coverage, metrics: early.metrics },
    },
    // The one call: the market on this grid least likely to be wrong.
    banker: bankerFromCells(cells, undefined, loadCalibration()),
    simulation: {
      engine: 'lib/simulation.js · Poisson score grid',
      lambdaHome: Number(lambdaHome.toFixed(3)),
      lambdaAway: Number(lambdaAway.toFixed(3)),
      p1: summary.p1,
      pX: summary.pX,
      p2: summary.p2,
      pBtts: summary.pBtts,
      pOver25: summary.pOver25,
      pUnder25: summary.pUnder25,
      pNoGoal: cells[0],
      top: summary.top,
      pick: summary.pick,
      outcome: summary.outcome,
    },
    features,
  };
}
