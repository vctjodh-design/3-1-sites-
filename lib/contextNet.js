/**
 * The context net, served.
 *
 * The selector reads only pre-match context — no price of any kind. For each
 * stored fixture on a date it rebuilds the lab's 53 structural features from
 * matches dated strictly earlier, runs the trained deep ensemble, and returns
 * the 1X2 read, the pick, how much of the feature vector was actually present,
 * and the few inputs that moved the call most.
 *
 * Everything here reads the artifact written by scripts/train-context-net.mjs;
 * no number is invented in this module.
 */
import fs from 'node:fs';
import Database from 'better-sqlite3';

import { createState, featuresFor, fixtureRow, loadRows, loadStyleIndex, replayBefore } from './labFeatures.js';
import { listUpcoming } from './upcoming.js';

const DB_FILE = 'data/history.sqlite';
const ARTIFACT_FILE = 'data/context-net.json';

let db = null;
function database() {
  if (!db) db = new Database(DB_FILE, { readonly: true, fileMustExist: true });
  return db;
}

let artifact = null;
let artifactStamp = 0;

function model() {
  let stat;
  try {
    stat = fs.statSync(ARTIFACT_FILE);
  } catch {
    return null;
  }
  if (artifact && stat.mtimeMs === artifactStamp) return artifact;
  artifact = JSON.parse(fs.readFileSync(ARTIFACT_FILE, 'utf8'));
  artifactStamp = stat.mtimeMs;
  return artifact;
}

/** The whole recorded corpus and the state as of a date, cached per process. */
let corpus = null;
function corpusOf() {
  if (!corpus) {
    const rows = loadRows(database());
    corpus = { rows, styleAt: loadStyleIndex(database()) };
  }
  return corpus;
}

const states = new Map();
function stateBefore(date) {
  if (states.has(date)) return states.get(date);
  const { rows, styleAt } = corpusOf();
  const state = replayBefore(rows, date, styleAt);
  states.set(date, state);
  while (states.size > 8) states.delete(states.keys().next().value);
  return state;
}

const softmax = (z) => {
  const mx = Math.max(...z);
  const ex = z.map((v) => Math.exp(v - mx));
  const sum = ex.reduce((s, v) => s + v, 0);
  return ex.map((v) => v / sum);
};

function forward(layers, x) {
  const acts = [x];
  let a = x;
  for (let l = 0; l < layers.length; l += 1) {
    const { w, b, in: fanIn, out: fanOut } = layers[l];
    const z = new Array(fanOut);
    for (let o = 0; o < fanOut; o += 1) {
      let sum = b[o];
      const base = o * fanIn;
      for (let i = 0; i < fanIn; i += 1) sum += w[base + i] * a[i];
      z[o] = sum;
    }
    a = l === layers.length - 1 ? z : z.map((v) => Math.tanh(v));
    acts.push(a);
  }
  return { acts, probs: softmax(a) };
}

/** d(logit of the chosen class)/d(input), averaged over the ensemble. */
function contributions(seeds, x, pick) {
  const average = new Array(x.length).fill(0);
  for (const layers of seeds) {
    const { acts } = forward(layers, x);
    let delta = new Array(3).fill(0);
    delta[pick] = 1;
    for (let l = layers.length - 1; l >= 0; l -= 1) {
      const { w, in: fanIn, out: fanOut } = layers[l];
      const next = new Array(fanIn).fill(0);
      for (let o = 0; o < fanOut; o += 1) {
        const d = delta[o];
        if (!d) continue;
        const base = o * fanIn;
        for (let i = 0; i < fanIn; i += 1) next[i] += d * w[base + i];
      }
      if (l > 0) {
        const tanhOut = acts[l];
        for (let i = 0; i < fanIn; i += 1) next[i] *= 1 - tanhOut[i] * tanhOut[i];
      }
      delta = next;
    }
    for (let i = 0; i < x.length; i += 1) average[i] += delta[i] / seeds.length;
  }
  return average.map((g, i) => g * x[i]);
}

const CLASS = ['home', 'draw', 'away'];

function impute(row, art) {
  const raw = art.features.map((name) => {
    const value = row.get(name);
    return Number.isFinite(value) ? value : null;
  });
  let present = 0;
  const x = raw.map((value, i) => {
    if (value !== null) present += 1;
    const filled = value === null ? art.median[i] : value;
    return (filled - art.mean[i]) / (art.sd[i] || 1);
  });
  return { x, present, coverage: raw.length ? present / raw.length : 0 };
}

function linearProbs(art, byName) {
  const lin = art.linear;
  if (!lin) return null;
  const x = lin.features.map((name, i) => {
    const raw = byName.get(name);
    const value = Number.isFinite(raw) ? raw : lin.med[i];
    return (value - lin.mean[i]) / (lin.sd[i] || 1);
  });
  const z = lin.bias.map((b, c) => b + lin.weights[c].reduce((s, w, k) => s + w * x[k], 0));
  return softmax(z);
}

function describe(name, value, art) {
  const index = art.features.indexOf(name);
  const label = index >= 0 ? art.labels[index] : name;
  return { name, label, value: value === null ? null : Number(value.toFixed(3)) };
}

/**
 * One fixture's context read.
 *
 * Returns null when the fixture cannot be located at all. A thin record is not
 * an error: coverage says how much of the vector was present, so a call built
 * on two stored matches is shown as such.
 */
export function scoreContext({ date, home, away, league = '', country = '' }) {
  const art = model();
  if (!art) {
    const error = new Error('No context model yet. Run npm run model:context to fit it.');
    error.code = 'NO_MODEL';
    throw error;
  }

  const built = fixtureRow(database(), { date, home, away, league, country });
  const row = built.row;
  const snapshot = featuresFor(stateBefore(date), row);
  const byName = new Map(snapshot.map((f) => [f.name, f.value]));
  const { x, present, coverage } = impute(byName, art);

  const probs = new Array(3).fill(0);
  for (const layers of art.net) {
    const p = forward(layers, x).probs;
    for (let c = 0; c < 3; c += 1) probs[c] += p[c] / art.net.length;
  }
  const lin = linearProbs(art, byName);
  const alpha = Number(art.blend?.alpha) || 0;
  const final = lin && alpha
    ? probs.map((p, c) => (1 - alpha) * p + alpha * lin[c])
    : probs;

  let pick = 0;
  for (let c = 1; c < 3; c += 1) if (final[c] > final[pick]) pick = c;

  const contribution = contributions(art.net, x, pick);
  // A raw head-to-head count says how much record exists, not which way the
  // match leans, so it is not offered as a reason.
  const why = art.features
    .map((name, i) => ({ name, i, value: contribution[i] }))
    .filter((entry) => entry.name !== 'h2h_n')
    .sort((a, b) => Math.abs(b.value) - Math.abs(a.value))
    .slice(0, 3)
    .map(({ i, value }) => ({
      ...describe(art.features[i], byName.get(art.features[i]), art),
      push: value >= 0 ? 'for' : 'against',
      weight: Math.abs(value),
    }));

  return {
    key: row.key,
    date: row.date,
    home: row.home,
    away: row.away,
    league: row.league || '',
    time: row.time || null,
    source: built.source,
    probs: { home: final[0], draw: final[1], away: final[2] },
    pick: CLASS[pick],
    pickLabel: pick === 0 ? `${row.home} to win` : pick === 2 ? `${row.away} to win` : 'Draw',
    confidence: final[pick],
    coverage,
    present,
    total: art.features.length,
    why,
  };
}

/** Every stored fixture on a date, ranked by how sure the context net is. */
export function contextCard(date) {
  const art = model();
  if (!art) {
    return {
      date,
      trained: false,
      fixtures: [],
      message: 'No context model yet. Run npm run model:context to fit it.',
    };
  }
  const fixtures = listUpcoming(date)
    .map((fixture) => {
      try {
        return scoreContext({
          date,
          home: fixture.home,
          away: fixture.away,
          league: fixture.league || '',
          country: fixture.country || '',
        });
      } catch (error) {
        return { key: fixture.key, home: fixture.home, away: fixture.away, error: error.message };
      }
    })
    .sort((a, b) => (b.confidence ?? -1) - (a.confidence ?? -1));

  return {
    date,
    trained: true,
    version: art.version,
    ensemble: art.ensemble,
    architecture: art.architecture,
    blend: art.blend,
    metrics: {
      n: art.metrics?.test?.n ?? null,
      accuracy: art.metrics?.test?.accuracy ?? null,
      bands: art.metrics?.test?.bands ?? [],
      dayShape: art.metrics?.test?.dayShape ?? null,
      market: art.metrics?.benchmark?.market?.accuracy ?? null,
      testFrom: art.split?.testFrom ?? null,
      testTo: art.split?.testTo ?? null,
    },
    fixtures,
  };
}

/** True when the artifact exists, so the route can answer without throwing. */
export const hasContextModel = () => Boolean(model());
