/**
 * The score net, served.
 *
 * The 1X2 models can only name "draw" as a label. This module reads the joint
 * scoreline distribution instead: the trained ensemble outputs a probability for
 * every scoreline from 0-0 to 5+-5+, and the draw read is the sum of the 0-0,
 * 1-1, 2-2, 3-3, 4-4 and 5+-5+ cells. P(0-0), P(1-1) and P(2-2) are read
 * directly off the same grid, so the low-score calls cannot disagree with the
 * draw call beside them.
 *
 * Inputs are the same leak-free pre-match snapshot as the context net (53
 * structure features) plus the draw signals from labFeatures (each side's own
 * draw, low-scoring, 0-0 and 1-1 rates, and how evenly matched the fixture is).
 * No price is read.
 *
 * Nothing here is invented: the artifact is written by
 * scripts/train-score-net.mjs, and every rate the page prints travels in it.
 */
import fs from 'node:fs';
import Database from 'better-sqlite3';

import {
  createState,
  drawSignalsFor,
  featuresFor,
  fixtureRow,
  loadRows,
  loadStyleIndex,
  replayBefore,
} from './labFeatures.js';
import { listUpcoming } from './upcoming.js';

const DB_FILE = 'data/history.sqlite';
const ARTIFACT_FILE = 'data/score-net.json';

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

let corpus = null;
function corpusOf() {
  if (!corpus) {
    corpus = { rows: loadRows(database()), styleAt: loadStyleIndex(database()) };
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
  }
  return softmax(a);
}

const round = (v, p = 3) => (Number.isFinite(v) ? Number(v.toFixed(p)) : null);
const scoreLabel = (h, a) => `${h === 5 ? '5+' : h}-${a === 5 ? '5+' : a}`;

/** The grid as a 1X2 read plus the score cells worth naming. */
function readGrid(grid, max) {
  const side = max + 1;
  let home = 0;
  let draw = 0;
  let homeMean = 0;
  let awayMean = 0;
  const cells = [];
  for (let h = 0; h < side; h += 1) {
    for (let a = 0; a < side; a += 1) {
      const p = grid[h * side + a] || 0;
      if (h > a) home += p;
      else if (h === a) draw += p;
      homeMean += h * p;
      awayMean += a * p;
      cells.push({ score: scoreLabel(h, a), home: h, away: a, p });
    }
  }
  cells.sort((x, y) => y.p - x.p || x.home - y.home || x.away - y.away);
  const at = (h, a) => grid[h * side + a] || 0;
  return {
    probs: { home, draw, away: Math.max(0, 1 - home - draw) },
    draw,
    low: {
      nil: at(0, 0),
      oneOne: at(1, 1),
      twoTwo: at(2, 2),
    },
    expected: { home: homeMean, away: awayMean, total: homeMean + awayMean },
    top: cells.slice(0, 5).map((c) => ({ score: c.score, p: c.p })),
  };
}

function impute(byName, art) {
  const raw = art.features.map((name) => {
    const value = byName.get(name);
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

/**
 * One fixture's scoreline read.
 *
 * Returns null when the fixture cannot be located. A thin record is not an
 * error: coverage says how much of the input vector was present, so a call built
 * on two stored matches is shown as such.
 */
export function scoreContext({ date, home, away, league = '', country = '' }) {
  const art = model();
  if (!art) {
    const error = new Error('No score model yet. Run npm run model:score to fit it.');
    error.code = 'NO_MODEL';
    throw error;
  }

  const built = fixtureRow(database(), { date, home, away, league, country });
  const row = built.row;
  const snapshot = [
    ...featuresFor(stateBefore(date), row),
    ...drawSignalsFor(stateBefore(date), row),
  ];
  const byName = new Map(snapshot.map((f) => [f.name, f.value]));
  const { x, present, coverage } = impute(byName, art);

  const max = Number(art.maxGoals) || 5;
  const cells = (max + 1) ** 2;
  const grid = new Array(cells).fill(0);
  for (const layers of art.net) {
    const p = forward(layers, x);
    for (let c = 0; c < cells; c += 1) grid[c] += p[c] / art.net.length;
  }

  const read = readGrid(grid, max);
  const pick = read.probs.home >= read.probs.draw && read.probs.home >= read.probs.away
    ? 'home'
    : read.probs.draw >= read.probs.away
      ? 'draw'
      : 'away';

  return {
    key: row.key,
    date: row.date,
    home: row.home,
    away: row.away,
    league: row.league || '',
    time: row.time || null,
    source: built.source,
    probs: {
      home: round(read.probs.home),
      draw: round(read.probs.draw),
      away: round(read.probs.away),
    },
    draw: round(read.draw),
    low: {
      nil: round(read.low.nil),
      oneOne: round(read.low.oneOne),
      twoTwo: round(read.low.twoTwo),
    },
    expected: {
      home: round(read.expected.home, 2),
      away: round(read.expected.away, 2),
      total: round(read.expected.total, 2),
    },
    top: read.top.map((c) => ({ score: c.score, p: round(c.p) })),
    pick,
    pickLabel: pick === 'draw' ? 'Draw' : pick === 'home' ? `${row.home} to win` : `${row.away} to win`,
    coverage,
    present,
    total: art.features.length,
  };
}

const pctBand = (bands, floor) => {
  const rows = (bands || []).filter((band) => {
    const match = String(band.band).match(/\d+/);
    return match ? Number(match[0]) >= floor : false;
  });
  const n = rows.reduce((sum, band) => sum + band.n, 0);
  const hits = rows.reduce((sum, band) => sum + (band.hitRate ?? 0) * band.n, 0);
  return n ? { n, rate: hits / n } : null;
};

/**
 * The day's draw watch: every stored fixture read through the score net, ranked
 * by how likely a draw is, with the scoreline that draw would most likely take.
 */
export function drawCard(date) {
  const art = model();
  if (!art) {
    return {
      date,
      trained: false,
      fixtures: [],
      message: 'No score model yet. Run npm run model:score to fit it.',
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
    .sort((a, b) => (b.draw ?? -1) - (a.draw ?? -1));

  const usable = fixtures.filter((f) => !f.error);
  const metrics = art.metrics?.test || {};
  const market = art.metrics?.benchmarks?.marketDraw || null;

  return {
    date,
    trained: true,
    version: art.version,
    ensemble: art.ensemble,
    architecture: art.architecture,
    fixtures,
    day: {
      count: usable.length,
      medianDraw: usable.length
        ? usable.map((f) => f.draw).sort((a, b) => a - b)[Math.floor(usable.length / 2)]
        : null,
    },
    metrics: {
      n: metrics.n ?? null,
      scoreLogLoss: metrics.scoreLogLoss ?? null,
      exactTop1: metrics.exactTop1 ?? null,
      exactTop3: metrics.exactTop3 ?? null,
      drawBrier: metrics.drawBrier ?? null,
      drawAuc: metrics.drawAuc ?? null,
      drawBands: metrics.drawBands ?? [],
      lowScores: metrics.lowScores ?? [],
      drawCall: metrics.drawCall ?? null,
      threeWay: metrics.threeWay ?? null,
      strong: pctBand(metrics.drawBands, 27),
      baseRate: art.metrics?.benchmarks?.empiricalDraw ?? null,
      market: market ? { n: market.n, brier: market.drawBrier, auc: market.drawAuc } : null,
      testFrom: art.split?.testFrom ?? null,
      testTo: art.split?.testTo ?? null,
    },
  };
}

/** True when the artifact exists, so a route can answer without throwing. */
export const hasScoreModel = () => Boolean(model());
