'use strict';

/**
 * Canonical fixture scoring for the served stack: Model 1 + the deep RL model.
 *
 * This module is the only place that turns an artifact plus a feature vector
 * into served probabilities. The live page, the fixture audit CLI and the
 * held-out evaluation all call `scoreFixture`, so a number cannot be produced by
 * one path and compared against another.
 *
 * Model 1 is the pre-match regression (closing market plus structure) and stays
 * as the priced benchmark. The deep RL model is the served prediction: it learns
 * a scoring environment from earlier results, plays the match with a deep
 * Q-network, and its rollouts are the 1X2, goals and goal-timing distribution.
 */

import { deserializeNet, rollout, inputFromValues, seedFromString } from './drl.js';

export { seedFromString };

export function softmax(z) {
  const max = Math.max(...z);
  const exp = z.map((value) => Math.exp(value - max));
  const sum = exp.reduce((a, b) => a + b, 0);
  return exp.map((value) => value / sum);
}

export function sigmoid(z) {
  return 1 / (1 + Math.exp(-z));
}

/** The artifact names its features; scoring reads exactly those names. */
export function vectorFor(model, values) {
  return (model.features || []).map((name) => values[name] ?? null);
}

export function score(model, values) {
  const z = model.intercept.map((base, cls) =>
    base +
    model.coef[cls].reduce((acc, coef, index) => {
      const raw = values[index];
      const fallback = model.fill?.[index] ?? model.mean[index];
      const filled = Number.isFinite(raw) ? raw : fallback;
      return acc + coef * ((filled - model.mean[index]) / (model.scale[index] || 1));
    }, 0),
  );
  return softmax(z);
}

export function headProbability(head, base, values) {
  const z = head.coef[0].reduce((acc, coef, index) => {
    const name = head.features[index];
    const raw = values[name];
    const fallback = base.fill?.[index] ?? base.mean[index];
    const filled = Number.isFinite(raw) ? raw : fallback;
    return acc + coef * ((filled - base.mean[index]) / (base.scale[index] || 1));
  }, head.intercept[0]);
  return sigmoid(z);
}

function poissonPmf(lambda, size) {
  const out = [Math.exp(-lambda)];
  for (let k = 1; k < size; k += 1) out.push((out[k - 1] * lambda) / k);
  return out;
}

export function scoreDistribution(run, values, base) {
  const head = run.heads?.score;
  if (!base || !head) return null;
  const mean = (side) => {
    const coef = head[side].coef;
    const z = coef.reduce((acc, weight, index) => {
      const name = head.features[index];
      const raw = values[name];
      const fallback = base.fill?.[index] ?? base.mean[index];
      const filled = Number.isFinite(raw) ? raw : fallback;
      return acc + weight * ((filled - base.mean[index]) / (base.scale[index] || 1));
    }, head[side].intercept);
    return Math.exp(z);
  };
  const lambdaHome = mean('home');
  const lambdaAway = mean('away');
  const home = poissonPmf(lambdaHome, head.grid);
  const away = poissonPmf(lambdaAway, head.grid);
  const grid = [];
  let total = 0;
  for (let h = 0; h < head.grid; h += 1) {
    for (let a = 0; a < head.grid; a += 1) {
      const p = home[h] * away[a];
      total += p;
      grid.push({ score: `${h}-${a}`, p });
    }
  }
  grid.push({ score: 'other', p: Math.max(0, 1 - total) });
  grid.sort((a, b) => b.p - a.p);
  return {
    lambdaHome,
    lambdaAway,
    top: grid.slice(0, 3).map((x) => [x.score, Number(x.p.toFixed(4))]),
  };
}

/** Deserialized nets, cached per artifact model object. */
const nets = new WeakMap();

function runtimeBeat(model) {
  if (!model?.net) return null;
  const cached = nets.get(model);
  if (cached) return cached;
  const net = deserializeNet(model.net);
  if (!net) return null;
  const run = {
    net,
    environment: model.environment || null,
    goal_shape: model.goal_shape || null,
    actions: model.actions || null,
    gamma: model.gamma ?? null,
    runs: model.runs || 1200,
    lambda: model.lambda || null,
  };
  nets.set(model, run);
  return run;
}

/**
 * Score one fixture with the served stack.
 *
 * Model 1 needs the full feature vector. The deep RL model needs only its
 * declared, odds-free block; when the artifact carries one, its rollout is the
 * served distribution. An artifact without the deep RL model returns null
 * there rather than inventing numbers.
 */
export function scoreFixture(artifact, values, { seedKey = 'fixture', runs = null } = {}) {
  const m1 = artifact?.models?.m1;
  if (!m1) throw new Error('artifact has no Model 1');

  const probs1 = score(m1, vectorFor(m1, values));
  const distribution = scoreDistribution(artifact, values, m1);
  const pOver = artifact.heads?.over25 ? headProbability(artifact.heads.over25, m1, values) : null;
  const pBtts = artifact.heads?.btts ? headProbability(artifact.heads.btts, m1, values) : null;

  const model = artifact.models?.drl || null;
  const run = runtimeBeat(model);
  const drl = run
    ? {
        ...rollout(run, inputFromValues(values), { runs, seed: seedFromString(seedKey) }),
        label: model.label || 'Deep RL — match-playing policy',
        status: model.status || 'active',
        version: artifact.version || null,
        trained_rows: model.trained_rows || 0,
      }
    : null;

  return {
    version: artifact.version || null,
    seed_key: seedKey,
    m1: {
      label: m1.label,
      status: m1.status || 'active',
      p1: probs1[0],
      pX: probs1[1],
      p2: probs1[2],
      p_over25: pOver,
      p_btts: pBtts,
      lambda_home: distribution?.lambdaHome ?? null,
      lambda_away: distribution?.lambdaAway ?? null,
      top: distribution?.top || [],
      trained_rows: m1.trained_rows || 0,
    },
    drl,
  };
}
