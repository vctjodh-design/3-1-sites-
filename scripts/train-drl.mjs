#!/usr/bin/env node
/**
 * Fit the deep reinforcement learning model that replaces Models 2–4.
 *
 *   node scripts/train-drl.mjs [--test 800] [--episodes 30000] [--steps 4000]
 *
 * Steps, all on the stored corpus and all before the cut-off:
 *   1. the scoring environment (Poisson, odds-free) on earlier results;
 *   2. the goal-minute shape from stored goal events;
 *   3. the deep Q-network by self-play inside that environment;
 *   4. the artifact `data/drl-model.json`, and the served `data/predict-model.json`
 *      is rewritten to carry Model 1 plus this model and nothing else.
 *
 * The held-out numbers report the model against the de-vigged closing line and
 * against the same rollout with the policy pinned to "hold", so the agent's
 * contribution is measured rather than assumed.
 */
import D from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  fitEnvironment,
  fitGoalShape,
  trainAgent,
  rollout,
  environmentExpectation,
  deserializeNet,
  ACTIONS,
} from '../lib/drl.js';
import { rawExamples } from '../lib/rawRecord.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
const DB_FILE = process.env.HISTORY_SQLITE_FILE || path.join(ROOT, 'data', 'history.sqlite');

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  if (index < 0) return fallback;
  const value = process.argv[index + 1];
  return value === undefined ? true : value;
}

const CUTOFF_FLAG = arg('cutoff', null);
const MIN_TRAIN = 40;
const TEST_LIMIT = Number(arg('test', 800));
const EPISODES = Number(arg('episodes', 30000));
const STEPS = Number(arg('steps', 4000));
const RUNS = Number(arg('runs', 1200));
const EVAL_RUNS = Number(arg('eval-runs', 100));

const db = new D(DB_FILE, { readonly: true });

function devig(body) {
  try {
    const parsed = typeof body === 'string' ? JSON.parse(body) : body;
    const raw = parsed?.best1x2 || parsed?.odds1x2;
    if (!raw) return null;
    const price = (value) => Number(value && typeof value === 'object' ? value.value : value);
    const o1 = price(raw['1']);
    const oX = price(raw.X);
    const o2 = price(raw['2']);
    if (!(o1 > 1 && oX > 1 && o2 > 1)) return null;
    const inverse = 1 / o1 + 1 / oX + 1 / o2;
    return [(1 / o1) / inverse, (1 / oX) / inverse, (1 / o2) / inverse];
  } catch {
    return null;
  }
}

/**
 * Training rows are the stored database rows themselves (lib/rawRecord.js):
 * the fixture record plus each side's last five matches, column by column,
 * with the price columns removed. No derived feature is built anywhere.
 */
const raw = rawExamples(db).filter(
  (row) => ['1', 'X', '2'].includes(row.outcome) && Number.isFinite(row.goalsHome) && Number.isFinite(row.goalsAway),
);

const examples = raw.map((row) => ({
  key: row.key,
  date: row.date,
  input: row.values,
  goalsHome: row.goalsHome,
  goalsAway: row.goalsAway,
  y: row.outcome === '1' ? 0 : row.outcome === 'X' ? 1 : 2,
  // The closing line of that stored match, for the benchmark column only.
  market: [row.values.fixture_close_home, row.values.fixture_close_draw, row.values.fixture_close_away].every(
    (value) => Number.isFinite(value) && value > 1,
  )
    ? (() => {
        const inverse = [row.values.fixture_close_home, row.values.fixture_close_draw, row.values.fixture_close_away].map(
          (value) => 1 / value,
        );
        const sum = inverse.reduce((a, b) => a + b, 0);
        return inverse.map((value) => value / sum);
      })()
    : null,
}));

/**
 * The cut-off follows the corpus instead of a fixed date. Without --cutoff it
 * reuses the split Model 1 just picked (artifact.trained_until), so both served
 * models are measured on the same window; when that window has too few training
 * matches it walks back from the newest date until the split is usable. A
 * corpus that cannot support a holdout is fitted in-sample and says so.
 */
function resolveCutoff(rows, explicit) {
  if (explicit && typeof explicit === 'string') return explicit;
  const usable = (cutoff) => {
    const trainN = rows.filter((row) => row.date < cutoff).length;
    return trainN >= MIN_TRAIN && rows.length - trainN > 0;
  };
  try {
    const artifact = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'predict-model.json'), 'utf8'));
    if (artifact?.trained_until && usable(String(artifact.trained_until))) {
      return String(artifact.trained_until);
    }
  } catch {
    // No artifact yet: fall through to the corpus-driven split.
  }
  const dates = [...new Set(rows.map((row) => row.date))].sort();
  const target = Math.min(MIN_TRAIN, Math.max(1, Math.round(rows.length * 0.15)));
  for (let index = dates.length - 1; index > 0; index -= 1) {
    const cutoff = dates[index];
    const trainN = rows.filter((row) => row.date < cutoff).length;
    if (trainN >= MIN_TRAIN && rows.length - trainN >= target) return cutoff;
  }
  for (let index = dates.length - 1; index > 0; index -= 1) {
    if (usable(dates[index])) return dates[index];
  }
  return dates[dates.length - 1];
}

const CUTOFF = resolveCutoff(examples, CUTOFF_FLAG);
let train = examples.filter((row) => row.date < CUTOFF);
let test = examples.filter((row) => row.date >= CUTOFF);
if (train.length < MIN_TRAIN) {
  console.warn(`only ${train.length} finished matches before ${CUTOFF}; fitting on all ${examples.length} in-sample`);
  train = examples;
  test = [];
}
console.log(`corpus ${examples.length.toLocaleString()} matches · train ${train.length.toLocaleString()} (< ${CUTOFF}) · test ${test.length.toLocaleString()}`);

/* 1 — the scoring environment */
// The input is wide, so the ridge term matters. It is chosen on a validation
// tail of the training window; the held-out numbers below stay untouched.
const valN = Math.max(80, Math.round(train.length * 0.15));
const envFit = train.slice(0, train.length - valN);
const envVal = train.slice(train.length - valN);
const deviance = (env) =>
  envVal.reduce((sum, row) => {
    const expected = environmentExpectation(env, row.input);
    if (!expected) return sum;
    const term = (goals, lambda) => goals * Math.log(Math.max(lambda, 1e-6)) - lambda;
    return sum - term(row.goalsHome, expected.home) - term(row.goalsAway, expected.away);
  }, 0) / Math.max(1, envVal.length);
let ridge = null;
for (const l2 of [1e-3, 1e-2, 5e-2, 2e-1]) {
  const candidate = fitEnvironment(
    envFit.map((row) => ({ input: row.input, goalsHome: row.goalsHome, goalsAway: row.goalsAway })),
    { iterations: 500, l2 },
  );
  const value = deviance(candidate);
  console.log(`  ridge ${l2} → validation deviance ${value.toFixed(4)}`);
  if (!ridge || value < ridge.value) ridge = { l2, value };
}
console.log(`  ridge ${ridge.l2} chosen on ${envVal.length.toLocaleString()} validation matches`);
const environment = fitEnvironment(
  train.map((row) => ({ input: row.input, goalsHome: row.goalsHome, goalsAway: row.goalsAway })),
  { l2: ridge.l2 },
);
console.log(`environment fitted on ${environment.trained_matches.toLocaleString()} matches · base rate ${environment.base_rate.home} / ${environment.base_rate.away} goals`);

/* 2 — the goal-minute shape from stored goals */
const goalMinutes = db
  .prepare("SELECT minute FROM match_events WHERE type = 'goal' AND minute IS NOT NULL")
  .all()
  .map((row) => row.minute);
const goalShape = fitGoalShape(goalMinutes);
environment.goal_shape = goalShape.shape;
console.log(`goal shape from ${goalShape.goals.toLocaleString()} stored goals`);

/* 3 — the agent, by self-play */
const log = (line) => console.log(`  ${line}`);
const agent = trainAgent(environment, train, {
  episodes: EPISODES,
  steps: STEPS,
  gamma: 0.95,
  lr: 0.004,
  epsilon: 0.25,
  hidden: [24, 16],
  seed: 20261128,
  log,
});
console.log(`agent: ${agent.episodes.toLocaleString()} self-play episodes · ${agent.steps.toLocaleString()} Q steps · average return ${agent.average_return.toFixed(3)}`);

const drl = {
  label: 'Deep RL — match-playing policy',
  task: 'Learned scoring environment plus a deep Q-network that plays the match; its rollouts are the served distribution.',
  status: 'active',
  kind: 'deep-q-network',
  actions: ACTIONS,
  environment,
  goal_shape: goalShape.shape,
  net: agent.netPayload,
  runs: RUNS,
  gamma: agent.gamma,
  hidden: agent.hidden,
  trained_rows: train.length,
  trained_until: train.length ? train[train.length - 1].date : null,
};

/* 4 — held-out evaluation through the same rollout the page uses */
const sample = test.length > TEST_LIMIT
  ? test.filter((_, index) => index % Math.ceil(test.length / TEST_LIMIT) === 0).slice(0, TEST_LIMIT)
  : test;

function metrics(probs, labels) {
  let loss = 0;
  let brier = 0;
  let correct = 0;
  probs.forEach((p, index) => {
    const y = labels[index];
    loss -= Math.log(Math.max(p[y], 1e-12));
    let b = 0;
    for (let k = 0; k < 3; k += 1) b += Math.pow(p[k] - (y === k ? 1 : 0), 2);
    brier += b;
    let best = 0;
    for (let k = 1; k < 3; k += 1) if (p[k] > p[best]) best = k;
    if (best === y) correct += 1;
  });
  const n = probs.length;
  return {
    n,
    log_loss: Number((loss / n).toFixed(5)),
    brier: Number((brier / n).toFixed(5)),
    accuracy: Number((correct / n).toFixed(4)),
  };
}

const modelNet = deserializeNet(agent.netPayload);
const evaluate = (usePolicy) => {
  const probs = [];
  const labels = [];
  const markets = [];
  for (const row of sample) {
    const scored = rollout({ ...drl, net: modelNet }, row.input, {
      runs: EVAL_RUNS,
      seed: 1,
      hold: !usePolicy,
    });
    probs.push([scored.p1, scored.pX, scored.p2]);
    labels.push(row.y);
    if (row.market) markets.push(row.market);
  }
  return { probs, labels, markets, result: metrics(probs, labels) };
};

const withPolicy = sample.length ? evaluate(true) : null;
const withoutPolicy = sample.length ? evaluate(false) : null;
const marketRows = sample.filter((row) => row.market);
const marketMetrics = marketRows.length
  ? metrics(marketRows.map((row) => row.market), marketRows.map((row) => row.y))
  : null;

if (withPolicy) {
  console.log(`\nheld-out ${withPolicy.result.n} fixtures`);
  console.log(`  deep RL (learned policy)  log loss ${withPolicy.result.log_loss} · accuracy ${(withPolicy.result.accuracy * 100).toFixed(2)}%`);
  console.log(`  deep RL (policy pinned)   log loss ${withoutPolicy.result.log_loss} · accuracy ${(withoutPolicy.result.accuracy * 100).toFixed(2)}%`);
  if (marketMetrics) console.log(`  closing line (benchmark)  log loss ${marketMetrics.log_loss} · accuracy ${(marketMetrics.accuracy * 100).toFixed(2)}% · n ${marketMetrics.n}`);
} else {
  console.log('\nno holdout window for this corpus — fitted in-sample; no held-out numbers are claimed');
}

/* first-goal timing, the field the database now stores */
const actualFirst = db
  .prepare(`
    SELECT e.minute
      FROM match_events e
      JOIN matches m ON m.key = e.match_key
     WHERE e.type = 'goal' AND m.date >= ?
     GROUP BY e.match_key
     HAVING MIN(e.minute)
  `)
  .all(test.length ? CUTOFF : '0000-01-01')
  .map((row) => Number(row.minute))
  .filter((minute) => Number.isFinite(minute));
const predictedFirst = sample.map((row) => rollout(drl, row.input, { runs: EVAL_RUNS, seed: 2 }).first_goal.mean_minute);
const actualMean = actualFirst.length ? actualFirst.reduce((a, b) => a + b, 0) / actualFirst.length : null;
const predictedMean = predictedFirst.filter((value) => Number.isFinite(value));
const firstGoalCheck = {
  actual_matches: actualFirst.length,
  actual_mean: actualMean === null ? null : Number(actualMean.toFixed(2)),
  predicted_mean: predictedMean.length
    ? Number((predictedMean.reduce((a, b) => a + b, 0) / predictedMean.length).toFixed(2))
    : null,
};

const metricsPayload = withPolicy
  ? {
      drl: {
        ...withPolicy.result,
        pipeline: 'canonical lib/pipeline.js → lib/drl.js',
        window: `holdout from ${CUTOFF}`,
      },
      drl_hold: withoutPolicy.result,
      market: marketMetrics,
      first_goal: firstGoalCheck,
    }
  : {
      drl: {
        n: 0,
        log_loss: null,
        brier: null,
        accuracy: null,
        pipeline: 'canonical lib/pipeline.js → lib/drl.js',
        window: 'in-sample (no holdout)',
      },
      drl_hold: { n: 0, log_loss: null, brier: null, accuracy: null },
      market: null,
      first_goal: firstGoalCheck,
    };

const version = `drl-${new Date().toISOString().slice(0, 10)}`;
const payload = {
  ...drl,
  version,
  created_at: new Date().toISOString(),
  trained_until: drl.trained_until,
  trained_matches: environment.trained_matches,
  cutoff: CUTOFF,
  corpus: { matches: examples.length, train: train.length, test: test.length },
  environment,
  goal_shape: goalShape.shape,
  actions: ACTIONS,
  net: agent.netPayload,
  runs: RUNS,
  gamma: agent.gamma,
  hidden: agent.hidden,
  training: {
    episodes: agent.episodes,
    transitions: agent.transitions,
    steps: agent.steps,
    average_return: Number(agent.average_return.toFixed(4)),
    td_loss: agent.loss,
    seed: agent.seed,
  },
  metrics: metricsPayload,
  policy_note:
    'The agent chooses between five tactical modes every 15 minutes; the reward is the match result, so the policy optimises the served outcome directly.',
};
fs.writeFileSync(path.join(ROOT, 'data', 'drl-model.json'), JSON.stringify(payload, null, 2));
console.log('\nwrote data/drl-model.json');

/* 5 — the served artifact: Model 1 plus the deep RL model, nothing else */
const artifactPath = path.join(ROOT, 'data', 'predict-model.json');
if (fs.existsSync(artifactPath)) {
  const artifact = JSON.parse(fs.readFileSync(artifactPath, 'utf8'));
  const removed = ['m2', 'm3', 'm4'].filter((key) => artifact.models?.[key]);
  // The top-level version belongs to the Model 1 fit that produced the stored
  // rows, so it is left exactly as scripts/fit-raw-model.mjs wrote it. The deep
  // RL model carries its own version inside its entry. Restoring a version read
  // back from match_predictions would relabel a new fit as an old one.
  artifact.models = { m1: artifact.models.m1, drl: payload };
  artifact.drl_version = version;
  artifact.drl_created_at = payload.created_at;
  artifact.odds_policy =
    'Model 1 reads the de-vigged closing market when a price exists. The deep RL model is odds-free: it learns scoring rates from earlier results only, and the closing line is its benchmark.';
  artifact.notes = [
    ...(artifact.notes || []).filter((note) => !/Models? [234]/.test(note)).slice(0, 8),
    `Served stack: Model 1 + deep RL ${version}.`,
  ];
  artifact.test_metrics = {
    ...(artifact.test_metrics || {}),
    drl: metricsPayload.drl,
    drl_hold: metricsPayload.drl_hold,
    drl_first_goal: metricsPayload.first_goal,
  };
  delete artifact.test_metrics.m2;
  delete artifact.test_metrics.m3;
  delete artifact.test_metrics.m4;
  delete artifact.test_metrics.m4_formation;
  fs.writeFileSync(artifactPath, JSON.stringify(artifact, null, 2));
  console.log(`rewrote data/predict-model.json — removed ${removed.join(', ') || 'nothing'}, serving m1 + drl`);
} else {
  console.warn('no data/predict-model.json found; the artifact was left untouched');
}

db.close();
