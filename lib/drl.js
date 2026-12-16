'use strict';

import { RAW_ODDS_FREE, recordFromKey } from './rawRecord.js';

/**
 * The deep reinforcement learning model that replaces Models 2–4.
 *
 * It is one model with three connected parts, all learned from the stored
 * corpus and all auditable in this file:
 *
 *   1. ENVIRONMENT  A Poisson scoring model. log λ = w·x for each side, where x
 *                   is the pre-match structural block (home advantage, table,
 *                   goals, form, rest, squad strength, Elo). Trained by maximum
 *                   likelihood on stored goals, so it never reads a price. The
 *                   goal-minute shape is the corpus's own histogram.
 *
 *   2. AGENT        A deep Q-network (two hidden layers) that plays the match.
 *                   Six 15-minute blocks; in each one a side picks a tactical
 *                   mode that scales its own scoring rate and the opponent's.
 *                   State is the phase, score, expected-goal edge and form. The
 *                   same network plays both sides with a perspective flip, so
 *                   it learns a symmetric zero-sum game and is trained by
 *                   self-play: reward +1 win, 0 draw, −1 loss at full time.
 *
 *   3. ROLLOUT      Serving rolls the greedy policy out against itself, so the
 *                   served distribution is a distribution of played matches,
 *                   not an average of other models. Because the episodes are
 *                   explicit, the same rollout also yields goal timing and the
 *                   first-goal distribution, which the database now stores.
 *
 * Everything is dependency-free and deterministic for a given seed.
 */

/* ---------------------------------------------------------------- utilities */

export function seedFromString(value) {
  let hash = 2166136261;
  const text = String(value || '');
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

export function rng(seed) {
  let a = (Number(seed) || 1) >>> 0;
  return function random() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), 1 | t);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const clamp = (value, low, high) => Math.max(low, Math.min(high, value));
const number = (value) => {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};
const gap = (a, b) => {
  const left = number(a);
  const right = number(b);
  return left === null || right === null ? null : left - right;
};

function poisson(lambda, random) {
  if (!(lambda > 0)) return 0;
  if (lambda > 30) return Math.max(0, Math.round(lambda + Math.sqrt(lambda) * (random() * 2 - 1) * 2));
  const limit = Math.exp(-lambda);
  let k = 0;
  let p = 1;
  do {
    k += 1;
    p *= random();
  } while (p > limit);
  return k - 1;
}

/* ------------------------------------------------------------ neural network */

/** A plain feed-forward net with tanh hidden layers and a linear output. */
export function createNet(sizes, random) {
  const layers = [];
  for (let index = 1; index < sizes.length; index += 1) {
    const input = sizes[index - 1];
    const output = sizes[index];
    const limit = Math.sqrt(6 / (input + output));
    const weights = [];
    for (let row = 0; row < output; row += 1) {
      const line = new Array(input);
      for (let column = 0; column < input; column += 1) line[column] = (random() * 2 - 1) * limit;
      weights.push(line);
    }
    layers.push({
      W: weights,
      b: new Array(output).fill(0),
      mW: weights.map((line) => line.map(() => 0)),
      vW: weights.map((line) => line.map(() => 0)),
      mB: new Array(output).fill(0),
      vB: new Array(output).fill(0),
    });
  }
  return { sizes, layers, step: 0 };
}

function forward(net, input) {
  const acts = [input];
  let current = input;
  for (let layer = 0; layer < net.layers.length; layer += 1) {
    const { W, b } = net.layers[layer];
    const out = new Array(W.length);
    for (let row = 0; row < W.length; row += 1) {
      let sum = b[row];
      const line = W[row];
      for (let column = 0; column < line.length; column += 1) sum += line[column] * current[column];
      out[row] = layer === net.layers.length - 1 ? sum : Math.tanh(sum);
    }
    acts.push(out);
    current = out;
  }
  return acts;
}

export function netPredict(net, input) {
  return forward(net, input)[net.layers.length];
}

/** Backprop one sample; returns the gradient for every layer. */
function backward(net, acts, gradOut) {
  const grads = net.layers.map((layer) => ({
    W: layer.W.map((line) => new Array(line.length).fill(0)),
    b: new Array(layer.b.length).fill(0),
  }));
  let delta = gradOut;
  for (let index = net.layers.length - 1; index >= 0; index -= 1) {
    const { W } = net.layers[index];
    const input = acts[index];
    for (let row = 0; row < W.length; row += 1) {
      const d = delta[row];
      if (d === 0) continue;
      grads[index].b[row] += d;
      const line = W[row];
      const gline = grads[index].W[row];
      for (let column = 0; column < line.length; column += 1) gline[column] += d * input[column];
    }
    if (index === 0) break;
    const prev = new Array(input.length).fill(0);
    for (let row = 0; row < W.length; row += 1) {
      const d = delta[row];
      if (d === 0) continue;
      const line = W[row];
      for (let column = 0; column < line.length; column += 1) prev[column] += d * line[column];
    }
    const previous = acts[index];
    for (let node = 0; node < prev.length; node += 1) prev[node] *= 1 - previous[node] * previous[node];
    delta = prev;
  }
  return grads;
}

/** Adam update in place, accumulating gradients over a batch. */
function applyGrads(net, grads, lr, batch) {
  net.step += 1;
  const b1 = 0.9;
  const b2 = 0.999;
  const eps = 1e-8;
  const scale = 1 / batch;
  for (let index = 0; index < net.layers.length; index += 1) {
    const layer = net.layers[index];
    const grad = grads[index];
    for (let row = 0; row < layer.W.length; row += 1) {
      for (let column = 0; column < layer.W[row].length; column += 1) {
        const g = grad.W[row][column] * scale;
        layer.mW[row][column] = b1 * layer.mW[row][column] + (1 - b1) * g;
        layer.vW[row][column] = b2 * layer.vW[row][column] + (1 - b2) * g * g;
        const mHat = layer.mW[row][column] / (1 - Math.pow(b1, net.step));
        const vHat = layer.vW[row][column] / (1 - Math.pow(b2, net.step));
        layer.W[row][column] -= (lr * mHat) / (Math.sqrt(vHat) + eps);
      }
      const gb = grad.b[row] * scale;
      layer.mB[row] = b1 * layer.mB[row] + (1 - b1) * gb;
      layer.vB[row] = b2 * layer.vB[row] + (1 - b2) * gb * gb;
      const mHatB = layer.mB[row] / (1 - Math.pow(b1, net.step));
      const vHatB = layer.vB[row] / (1 - Math.pow(b2, net.step));
      layer.b[row] -= (lr * mHatB) / (Math.sqrt(vHatB) + eps);
    }
  }
}

export function serializeNet(net) {
  return {
    sizes: net.sizes,
    layers: net.layers.map((layer) => ({ W: layer.W, b: layer.b })),
  };
}

export function deserializeNet(payload) {
  if (!payload?.layers?.length) return null;
  const net = createNet(payload.sizes, rng(1));
  payload.layers.forEach((layer, index) => {
    net.layers[index].W = layer.W.map((line) => line.slice());
    net.layers[index].b = layer.b.slice();
  });
  return net;
}

/* ------------------------------------------------------------ the environment */

/**
 * The pre-match block the scoring environment reads: the stored database rows
 * with every price column removed, the same block `lib/rawRecord.js` builds for
 * the served stack. There is no engineered field in it — no gap, average or
 * rating — so the environment has to learn from what the database recorded.
 */
export const ENV_FEATURES = RAW_ODDS_FREE;

/**
 * One side's row in the environment. The away perspective swaps the two sides'
 * stored blocks; nothing is differenced or combined.
 */
export function envVector(input, side) {
  const own = side === 'home' ? 'home_' : 'away_';
  const other = side === 'home' ? 'away_' : 'home_';
  return ENV_FEATURES.map((name) => {
    const source = name.startsWith(other) ? `${own}${name.slice(other.length)}` : name;
    return number(input?.[source]) ?? 0;
  });
}

/**
 * Fit the Poisson scoring environment by maximum likelihood.
 * rows: [{ input, goalsHome, goalsAway }]
 */
export function fitEnvironment(rows, { iterations = 900, lr = 0.03, l2 = 1e-3 } = {}) {
  const usable = rows.filter((row) => row && Number.isFinite(row.goalsHome) && Number.isFinite(row.goalsAway));
  if (!usable.length) throw new Error('the scoring environment needs finished matches');
  const home = usable.map((row) => envVector(row.input, 'home'));
  const away = usable.map((row) => envVector(row.input, 'away'));
  const mean = new Array(ENV_FEATURES.length).fill(0);
  const scale = new Array(ENV_FEATURES.length).fill(1);
  for (let column = 0; column < ENV_FEATURES.length; column += 1) {
    let total = 0;
    for (const vector of home) total += vector[column];
    mean[column] = total / home.length;
    let variance = 0;
    for (const vector of home) variance += Math.pow(vector[column] - mean[column], 2);
    scale[column] = Math.sqrt(variance / home.length) || 1;
  }
  const standard = (vector) => vector.map((value, column) => (value - mean[column]) / scale[column]);
  const X = home.map(standard);
  const Xa = away.map(standard);

  const w = new Array(ENV_FEATURES.length + 1).fill(0);
  // Start from the corpus base rate so the first iterations are already sane.
  const homeRate = usable.reduce((sum, row) => sum + row.goalsHome, 0) / usable.length;
  const awayRate = usable.reduce((sum, row) => sum + row.goalsAway, 0) / usable.length;
  w[0] = Math.log((homeRate + awayRate) / 2);
  const m = new Array(w.length).fill(0);
  const v = new Array(w.length).fill(0);
  const b1 = 0.9;
  const b2 = 0.999;
  const eps = 1e-8;
  let step = 0;
  const curve = [];
  for (let iteration = 0; iteration < iterations; iteration += 1) {
    const grad = new Array(w.length).fill(0);
    let loss = 0;
    for (let row = 0; row < X.length; row += 1) {
      for (const [vector, goals] of [[X[row], usable[row].goalsHome], [Xa[row], usable[row].goalsAway]]) {
        let z = w[0];
        for (let column = 0; column < vector.length; column += 1) z += w[column + 1] * vector[column];
        const lambda = Math.exp(clamp(z, -3, 2.2));
        loss += lambda - goals * z;
        const error = lambda - goals;
        grad[0] += error;
        for (let column = 0; column < vector.length; column += 1) grad[column + 1] += error * vector[column];
      }
    }
    step += 1;
    const count = X.length * 2;
    for (let index = 0; index < w.length; index += 1) {
      // The input is wide, so the ridge term is what keeps the environment from
      // memorising a few hundred correlated stored columns.
      const g = grad[index] / count + (index === 0 ? 0 : l2 * w[index]);
      m[index] = b1 * m[index] + (1 - b1) * g;
      v[index] = b2 * v[index] + (1 - b2) * g * g;
      const mHat = m[index] / (1 - Math.pow(b1, step));
      const vHat = v[index] / (1 - Math.pow(b2, step));
      w[index] -= (lr * mHat) / (Math.sqrt(vHat) + eps);
    }
    if (iteration % 100 === 0 || iteration === iterations - 1) curve.push(Number((loss / count).toFixed(5)));
  }
  return {
    kind: 'poisson-environment',
    features: ENV_FEATURES,
    mean,
    scale,
    weights: w,
    trained_matches: usable.length,
    base_rate: { home: Number(homeRate.toFixed(4)), away: Number(awayRate.toFixed(4)) },
    curve,
  };
}

export function environmentExpectation(environment, input) {
  if (!environment?.weights) return null;
  const side = (name) => {
    const vector = envVector(input, name).map((value, column) =>
      (value - environment.mean[column]) / (environment.scale[column] || 1),
    );
    let z = environment.weights[0];
    for (let column = 0; column < vector.length; column += 1) z += environment.weights[column + 1] * vector[column];
    return Math.exp(clamp(z, -3, 2.2));
  };
  return { home: side('home'), away: side('away') };
}

/**
 * The corpus's goal-minute shape: 18 five-minute buckets whose mean is 1.
 * Learned from stored goal events; falls back to flat when none exist.
 */
export function fitGoalShape(minutes, buckets = 6) {
  const counts = new Array(18).fill(0);
  let total = 0;
  for (const minute of minutes) {
    const value = Number(minute);
    if (!Number.isFinite(value) || value < 1 || value > 120) continue;
    const index = Math.min(17, Math.floor((value - 1) / 5));
    counts[index] += 1;
    total += 1;
  }
  if (!total) {
    return { buckets, shape: new Array(18).fill(1), goals: 0 };
  }
  const average = total / 18;
  return {
    buckets,
    shape: counts.map((count) => Number((count / average).toFixed(4))),
    goals: total,
  };
}

/** Share of a side's 90-minute goals that fall in each 15-minute block. */
export function blockShares(shape) {
  const weights = Array.isArray(shape) && shape.length === 18 ? shape : new Array(18).fill(1);
  const shares = [];
  for (let block = 0; block < 6; block += 1) {
    let sum = 0;
    for (let index = block * 3; index < block * 3 + 3; index += 1) sum += Math.max(0, Number(weights[index]) || 0);
    shares.push(sum);
  }
  const total = shares.reduce((a, b) => a + b, 0) || 1;
  return shares.map((share) => share / total);
}

/* ------------------------------------------------------------------- the agent */

/** The five tactical modes the agent chooses between each block. */
export const ACTIONS = [
  { key: 'hold', label: 'Hold shape', attack: 1.0, concede: 1.0 },
  { key: 'press', label: 'Press high', attack: 1.1, concede: 1.12 },
  { key: 'block', label: 'Sit deep', attack: 0.82, concede: 0.8 },
  { key: 'chase', label: 'All-out chase', attack: 1.38, concede: 1.3 },
  { key: 'manage', label: 'Game manage', attack: 0.94, concede: 0.88 },
];

export const STATE_FEATURES = [
  'phase',
  'goal_diff',
  'goals',
  'expected_edge',
  'strength_edge',
  'form_edge',
  'rest_edge',
  'prev_hold',
  'prev_press',
  'prev_block',
  'prev_chase',
  'prev_manage',
];

export function stateVector({ input, perspective, block, ownGoals, oppGoals, expectedEdge, previous }) {
  const sign = perspective === 'home' ? 1 : -1;
  const diff = ownGoals - oppGoals;
  const oneHot = ACTIONS.map((_, index) => (index === previous ? 1 : 0));
  // The state is the phase and score plus the raw stored values of each side's
  // most recent match: xG, shots on target and possession, side by side. The
  // network compares them; the vector does not.
  const home = perspective === 'home' ? 'home_' : 'away_';
  const away = perspective === 'home' ? 'away_' : 'home_';
  const raw = (prefix, field, fallback) => {
    const value = number(input?.[`${prefix}1_${field}`]);
    return value === null ? fallback : value;
  };
  return [
    block / 6,
    clamp(diff / 2, -2, 2),
    clamp((ownGoals + oppGoals) / 4, 0, 1.6),
    clamp((sign * expectedEdge) / 1.2, -2, 2),
    clamp(raw(home, 'xg', 1.3) / 3, 0, 2),
    clamp(raw(away, 'xg', 1.3) / 3, 0, 2),
    clamp(raw(home, 'shots_on_target', 4) / 8, 0, 2),
    clamp(raw(away, 'shots_on_target', 4) / 8, 0, 2),
    clamp((raw(home, 'possession', 50) - 50) / 50, -1.5, 1.5),
    clamp((raw(away, 'possession', 50) - 50) / 50, -1.5, 1.5),
    ...oneHot,
  ];
}

function greedy(net, state) {
  const q = netPredict(net, state);
  let best = 0;
  for (let index = 1; index < q.length; index += 1) if (q[index] > q[best]) best = index;
  return best;
}

function epsilonGreedy(net, state, epsilon, random) {
  if (random() < epsilon) return Math.floor(random() * ACTIONS.length);
  return greedy(net, state);
}

/**
 * Train the agent by self-play inside the learned environment.
 * The same net plays both sides with a perspective flip; reward is the match
 * result, so the objective is the served outcome itself.
 */
export function trainAgent(environment, fixtures, {
  episodes = 9000,
  steps = 3200,
  batch = 96,
  gamma = 0.95,
  lr = 0.004,
  epsilon = 0.25,
  replaySize = 40000,
  hidden = [24, 16],
  seed = 23,
  log = null,
} = {}) {
  const random = rng(seed);
  const net = createNet([STATE_FEATURES.length, ...hidden, ACTIONS.length], random);
  const target = createNet([STATE_FEATURES.length, ...hidden, ACTIONS.length], random);
  const copyTarget = () => target.layers.forEach((layer, index) => {
    layer.W = net.layers[index].W.map((line) => line.slice());
    layer.b = net.layers[index].b.slice();
  });
  copyTarget();

  const shares = blockShares(environment?.goal_shape);
  const replay = [];
  let returns = 0;
  let episodesDone = 0;

  const play = (fixture, learn) => {
    const expectation = environmentExpectation(environment, fixture.input);
    if (!expectation) return;
    const lambdaHome = expectation.home;
    const lambdaAway = expectation.away;
    const edgeHome = lambdaHome - lambdaAway;
    let homeGoals = 0;
    let awayGoals = 0;
    let previousHome = 0;
    let previousAway = 0;
    const blocks = [];
    for (let block = 0; block < 6; block += 1) {
      const stateHome = stateVector({
        input: fixture.input, perspective: 'home', block,
        ownGoals: homeGoals, oppGoals: awayGoals, expectedEdge: edgeHome, previous: previousHome,
      });
      const stateAway = stateVector({
        input: fixture.input, perspective: 'away', block,
        ownGoals: awayGoals, oppGoals: homeGoals, expectedEdge: -edgeHome, previous: previousAway,
      });
      const actionHome = learn ? epsilonGreedy(net, stateHome, epsilon, random) : greedy(net, stateHome);
      const actionAway = learn ? epsilonGreedy(net, stateAway, epsilon, random) : greedy(net, stateAway);
      const share = shares[block];
      const homeRate = lambdaHome * share * ACTIONS[actionHome].attack * ACTIONS[actionAway].concede;
      const awayRate = lambdaAway * share * ACTIONS[actionAway].attack * ACTIONS[actionHome].concede;
      homeGoals += poisson(homeRate, random);
      awayGoals += poisson(awayRate, random);
      blocks.push({ stateHome, stateAway, actionHome, actionAway, homeGoals, awayGoals });
      previousHome = actionHome;
      previousAway = actionAway;
    }
    const homeReward = homeGoals > awayGoals ? 1 : homeGoals === awayGoals ? 0 : -1;
    if (!learn) {
      returns += homeReward;
      episodesDone += 1;
      return;
    }
    // The next state of each perspective is the same state at the following
    // block, with the goals scored up to that point. The last block is terminal.
    for (let block = 0; block < blocks.length; block += 1) {
      const step = blocks[block];
      const last = block === blocks.length - 1;
      const nextHome = last ? null : stateVector({
        input: fixture.input, perspective: 'home', block: block + 1,
        ownGoals: step.homeGoals, oppGoals: step.awayGoals, expectedEdge: edgeHome,
        previous: blocks[block + 1].actionHome,
      });
      const nextAway = last ? null : stateVector({
        input: fixture.input, perspective: 'away', block: block + 1,
        ownGoals: step.awayGoals, oppGoals: step.homeGoals, expectedEdge: -edgeHome,
        previous: blocks[block + 1].actionAway,
      });
      replay.push({ state: step.stateHome, action: step.actionHome, reward: homeReward, next: nextHome, terminal: last });
      replay.push({ state: step.stateAway, action: step.actionAway, reward: -homeReward, next: nextAway, terminal: last });
    }
    returns += homeReward;
    episodesDone += 1;
  };

  for (let episode = 0; episode < episodes; episode += 1) {
    play(fixtures[Math.floor(random() * fixtures.length)], true);
    if (replay.length > replaySize) replay.splice(0, replay.length - replaySize);
  }

  // Q-learning on the stored transitions: target = r + γ·max Q_target(s').
  let loss = 0;
  for (let step = 0; step < steps; step += 1) {
    const grads = net.layers.map((layer) => ({
      W: layer.W.map((line) => new Array(line.length).fill(0)),
      b: new Array(layer.b.length).fill(0),
    }));
    let batchLoss = 0;
    for (let sample = 0; sample < batch; sample += 1) {
      const transition = replay[Math.floor(random() * replay.length)];
      let targetValue = transition.reward;
      if (!transition.terminal && transition.next) {
        const future = netPredict(target, transition.next);
        targetValue += gamma * Math.max(...future);
      }
      const acts = forward(net, transition.state);
      const q = acts[acts.length - 1];
      const gradOut = new Array(q.length).fill(0);
      const error = q[transition.action] - targetValue;
      gradOut[transition.action] = 2 * error;
      batchLoss += error * error;
      const gradsSample = backward(net, acts, gradOut);
      for (let layer = 0; layer < grads.length; layer += 1) {
        for (let row = 0; row < grads[layer].W.length; row += 1) {
          for (let column = 0; column < grads[layer].W[row].length; column += 1) {
            grads[layer].W[row][column] += gradsSample[layer].W[row][column];
          }
          grads[layer].b[row] += gradsSample[layer].b[row];
        }
      }
    }
    applyGrads(net, grads, lr, batch);
    loss = batchLoss / batch;
    if ((step + 1) % 300 === 0) copyTarget();
    if (log && (step % 400 === 0 || step === steps - 1)) {
      log(`agent step ${step + 1}/${steps} · TD loss ${loss.toFixed(5)} · episodes ${episodesDone.toLocaleString()}`);
    }
  }

  return {
    net,
    netPayload: serializeNet(net),
    episodes: episodesDone,
    transitions: replay.length,
    steps,
    gamma,
    epsilon,
    hidden,
    average_return: returns / Math.max(1, episodesDone),
    loss: Number(loss.toFixed(5)),
    seed,
  };
}

/* ------------------------------------------------------------------ the model */

/**
 * Roll the trained policy out against itself for one fixture.
 * Returns the served distribution plus the goal-timing read.
 */
export function rollout(drl, input, { runs = null, seed = 1, hold = false } = {}) {
  if (!drl?.net) return null;
  const environment = drl.environment || null;
  const expectation = environmentExpectation(environment, input);
  const net = drl.net;
  const total = Math.max(200, Math.min(20000, Math.round(runs ?? drl.runs ?? 1200)));
  const shares = blockShares(drl.goal_shape);
  const random = rng(seed);
  const actions = drl.actions?.length ? drl.actions : ACTIONS;
  const lambdaHome = clamp(expectation?.home ?? drl.lambda?.home ?? 1.35, 0.2, 4.5);
  const lambdaAway = clamp(expectation?.away ?? drl.lambda?.away ?? 1.05, 0.2, 4.5);
  const edgeHome = lambdaHome - lambdaAway;

  let homeWins = 0;
  let draws = 0;
  let awayWins = 0;
  let over25 = 0;
  let btts = 0;
  let firstHome = 0;
  let firstAway = 0;
  let noGoal = 0;
  let firstMinuteTotal = 0;
  let firstBefore15 = 0;
  let firstBefore30 = 0;
  const firstMinutes = new Array(6).fill(0);
  const bucketGoals = new Array(6).fill(0);
  const actionCount = new Array(actions.length).fill(0);
  let totalGoals = 0;
  const scores = new Map();

  for (let run = 0; run < total; run += 1) {
    let home = 0;
    let away = 0;
    let firstMinute = null;
    let firstSide = null;
    let previousHome = 0;
    let previousAway = 0;
    for (let block = 0; block < 6; block += 1) {
      const stateHome = stateVector({
        input, perspective: 'home', block, ownGoals: home, oppGoals: away, expectedEdge: edgeHome, previous: previousHome,
      });
      const stateAway = stateVector({
        input, perspective: 'away', block, ownGoals: away, oppGoals: home, expectedEdge: -edgeHome, previous: previousAway,
      });
      const actionHome = hold ? 0 : greedy(net, stateHome);
      const actionAway = hold ? 0 : greedy(net, stateAway);
      actionCount[actionHome] += 1;
      actionCount[actionAway] += 1;
      const share = shares[block];
      const homeRate = lambdaHome * share * actions[actionHome].attack * actions[actionAway].concede;
      const awayRate = lambdaAway * share * actions[actionAway].attack * actions[actionHome].concede;
      const homeScored = poisson(homeRate, random);
      const awayScored = poisson(awayRate, random);
      for (let goal = 0; goal < homeScored; goal += 1) {
        const minute = block * 15 + 1 + Math.floor(random() * 15);
        if (firstMinute === null || minute < firstMinute) {
          firstMinute = minute;
          firstSide = 'home';
        }
        bucketGoals[block] += 1;
      }
      for (let goal = 0; goal < awayScored; goal += 1) {
        const minute = block * 15 + 1 + Math.floor(random() * 15);
        if (firstMinute === null || minute < firstMinute) {
          firstMinute = minute;
          firstSide = 'away';
        }
        bucketGoals[block] += 1;
      }
      home += homeScored;
      away += awayScored;
      previousHome = actionHome;
      previousAway = actionAway;
    }
    totalGoals += home + away;
    if (home > away) homeWins += 1;
    else if (home < away) awayWins += 1;
    else draws += 1;
    if (home + away > 2.5) over25 += 1;
    if (home > 0 && away > 0) btts += 1;
    if (home + away === 0) noGoal += 1;
    if (firstSide === 'home') firstHome += 1;
    if (firstSide === 'away') firstAway += 1;
    if (firstMinute !== null) {
      firstMinuteTotal += firstMinute;
      if (firstMinute <= 15) firstBefore15 += 1;
      if (firstMinute <= 30) firstBefore30 += 1;
      firstMinutes[Math.min(5, Math.floor((firstMinute - 1) / 15))] += 1;
    }
    const label = home <= 9 && away <= 9 ? `${home}-${away}` : 'other';
    scores.set(label, (scores.get(label) || 0) + 1);
  }

  const share = (value) => Number((value / total).toFixed(4));
  const p1 = share(homeWins);
  const pX = share(draws);
  const p2 = share(awayWins);
  const se = Math.sqrt((p1 * (1 - p1)) / total);
  const top = [...scores.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 4)
    .map(([score, count]) => [score, Number((count / total).toFixed(4))]);
  const scoringRuns = total - noGoal;

  return {
    label: 'Deep RL — match-playing policy',
    status: 'active',
    runs: total,
    seed,
    p1,
    pX,
    p2,
    over25: share(over25),
    btts: share(btts),
    lambdaHome: Number(lambdaHome.toFixed(3)),
    lambdaAway: Number(lambdaAway.toFixed(3)),
    expected_goals: Number(totalGoals / total).toFixed(3),
    top,
    se,
    confidence: {
      level: 0.95,
      half_width: 1.96 * Math.max(se, Math.sqrt((pX * (1 - pX)) / total), Math.sqrt((p2 * (1 - p2)) / total)),
      se,
    },
    first_goal: {
      home: share(firstHome),
      away: share(firstAway),
      none: share(noGoal),
      before15: share(firstBefore15),
      before30: share(firstBefore30),
      mean_minute: scoringRuns ? Number((firstMinuteTotal / scoringRuns).toFixed(1)) : null,
      buckets: firstMinutes.map((count, index) => ({
        label: `${index * 15 + 1}–${index * 15 + 15}′`,
        share: share(count),
      })),
    },
    goals_timing: bucketGoals.map((count, index) => ({
      label: `${index * 15 + 1}–${index * 15 + 15}′`,
      share: share(count),
    })),
    policy: {
      gamma: drl.gamma ?? null,
      actions: actions.map((action, index) => ({
        key: action.key,
        label: action.label,
        // Each run has 12 side-blocks (six blocks, two sides).
        share: share(actionCount[index] / 12),
      })),
    },
    environment: {
      source: drl.environment?.kind || null,
      trained_matches: drl.environment?.trained_matches ?? null,
      odds_free: true,
    },
  };
}

/* ------------------------------------------------------- input from the corpus */

/**
 * The input block for a live or stored fixture. Both paths hand over the named
 * stored columns from `lib/rawRecord.js`, so the live page and a stored row
 * cannot score different things — and neither can score a derived feature.
 */
export function inputFromValues(values = {}) {
  return values;
}

/** The same block rebuilt from the database for a stored match. */
export function inputFromStored(db, key) {
  const record = recordFromKey(db, key);
  return record ? record.values : {};
}
