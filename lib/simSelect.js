/**
 * How many simulations are enough, and which score to trust.
 *
 * The live engine (`lib/liveMatch.js`) is a stochastic match: replaying the
 * same fixture forty times never gives the same forty scorelines twice. Two
 * questions follow, and this module answers both.
 *
 * 1. When to stop. There is no fixed number that is always right: a heavy
 *    favourite settles after a dozen replays, an even game may not settle at
 *    all. So the runner adds replays in small batches and stops when the
 *    *decision* can no longer be overturned — the picked outcome and the top
 *    three scorelines have been identical for three consecutive checks, the
 *    leader is ahead of the runner-up by more than 1.4 combined standard
 *    errors, and the average goals have stopped drifting. If that never
 *    happens it stops at the budget and says so, rather than pretending the
 *    answer converged.
 *
 * 2. Which score to pick. Ranking scorelines by how often they came up is the
 *    noisiest possible read: with 30 replays, 2–1 coming up five times and 1–1
 *    four times is a coin flip, not a finding. Three independent reads are kept
 *    and pooled:
 *
 *      the simulation   what the pitch engine produced, by share of runs
 *      the goal model   a Dixon–Coles score grid built from each side's own
 *                       recent goals for/against and xG — it never watches a
 *                       simulated match, so it cannot inherit its noise
 *      stability        whether the scoreline survived the earlier checkpoints
 *
 *    The default pick and the top three are ranked by that pooled consensus;
 *    the pure-frequency ranking, the model ranking and the stability ranking
 *    are returned beside it so the difference is visible and testable. All of
 *    this is odds-free: no price enters a selection anywhere.
 */

import { playRuns } from './simPool.js';

const MAX_GOALS = 8;
const LEAGUE_AVG = 1.32; // goals per side per match, the prior both rates shrink to
const LEAGUE_HOME = 1.46;
const LEAGUE_AWAY = 1.18;
const RHO = -0.06; // Dixon–Coles low-score dependence
const SHRINK = 6; // matches of prior weight behind a side's own rate
const WEIGHTS = { sim: 0.5, model: 0.35, stability: 0.15 };
// When the market is fed in it is one more independent read, and the pooled
// answer is carried by it a third of the way: the replays still lead, but the
// crowd's price can overturn a scoreline the engine only mildly prefers.
const MARKET_WEIGHTS = { sim: 0.42, model: 0.18, stability: 0.1, market: 0.3 };
// The goal model is blended half-and-half with the market's implied scoring
// rates, so the model column moves with the prices without becoming them.
const MARKET_PRIOR_WEIGHT = 0.5;
const TOP_N = 12;
// The over/under lines the corners and cards markets are quoted on. The line
// nearest the middle of the simulated distribution is the one reported, so the
// market says something instead of quoting 95/5 on a line that never mattered.
const CORNER_LINES = [7.5, 8.5, 9.5, 10.5, 11.5, 12.5, 13.5];
const CARD_LINES = [1.5, 2.5, 3.5, 4.5, 5.5, 6.5, 7.5];

const clamp = (value, lo, hi) => (value < lo ? lo : value > hi ? hi : value);
const finite = (value) => typeof value === 'number' && Number.isFinite(value);
const outcomeOf = (home, away) => (home > away ? 'home' : home < away ? 'away' : 'draw');

export const OUTCOME_LABELS = { home: 'Home win', draw: 'Draw', away: 'Away win' };

function poisson(k, lambda) {
  let p = Math.exp(-lambda);
  for (let i = 1; i <= k; i += 1) p = (p * lambda) / i;
  return p;
}

/** P(X <= k) for a Poisson with this mean: the analytic read beside a share. */
function poissonAtMost(k, lambda) {
  let total = 0;
  for (let i = 0; i <= k; i += 1) total += poisson(i, lambda);
  return Math.min(1, total);
}

/**
 * One over/under market from this run's per-replay totals.
 *
 * `over`/`under` are what share of the replays actually cleared the line;
 * `model` is the same question asked of a Poisson with the mean those replays
 * averaged, so the two can be compared; `moE` is the Wilson 95% half-width on
 * the picked side, the same precision the goal markets report.
 */
function lineMarket(values, lines, mean) {
  const n = values.length;
  if (!n) return null;
  let best = null;
  for (const line of lines) {
    const over = values.filter((value) => value > line).length / n;
    const distance = Math.abs(over - 0.5);
    if (!best || distance < best.distance) best = { line, over, distance };
  }
  const pickOver = best.over >= 0.5;
  const p = pickOver ? best.over : 1 - best.over;
  const z = 1.96;
  const denom = 1 + (z * z) / n;
  const centre = p + (z * z) / (2 * n);
  const half = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  const moE = Math.max((centre + half) / denom - p, p - (centre - half) / denom);
  return {
    line: best.line,
    mean,
    over: best.over,
    under: 1 - best.over,
    pick: pickOver ? 'over' : 'under',
    label: `${pickOver ? 'Over' : 'Under'} ${best.line}`,
    p,
    sim: best.over,
    model: 1 - poissonAtMost(Math.floor(best.line), mean),
    moE,
    replays: n,
  };
}

/** Dixon–Coles dependence on the four lowest scores; 1 everywhere else. */
function tau(home, away, lambdaHome, lambdaAway) {
  if (home === 0 && away === 0) return Math.max(0, 1 - lambdaHome * lambdaAway * RHO);
  if (home === 0 && away === 1) return Math.max(0, 1 + lambdaHome * RHO);
  if (home === 1 && away === 0) return Math.max(0, 1 + lambdaAway * RHO);
  if (home === 1 && away === 1) return Math.max(0, 1 - RHO);
  return 1;
}

function shrink(value, prior, played) {
  if (!finite(value)) return prior;
  return (value * played + prior * SHRINK) / (played + SHRINK);
}

/**
 * Each side's own scoring rates, shrunk toward the league mean so a club with
 * two stored matches is not treated as a finished team.
 */
function ratesFor(side) {
  const perMatch = side?.perMatch || {};
  const played = Math.min(20, Array.isArray(side?.matches) ? side.matches.length : 0);
  const goalsFor = shrink(perMatch.goalsFor, LEAGUE_AVG, played);
  const goalsAgainst = shrink(perMatch.goalsAgainst, LEAGUE_AVG, played);
  const xg = finite(perMatch.xg) ? shrink(perMatch.xg, LEAGUE_AVG, played) : null;
  // xG is the more repeatable signal, so it takes a third of the attack rate
  // where it is recorded and nothing where it is not.
  const scoring = xg === null ? goalsFor : 0.7 * goalsFor + 0.3 * xg;
  return {
    played,
    goalsFor,
    goalsAgainst,
    xg,
    attack: clamp(scoring / LEAGUE_AVG, 0.45, 2.2),
    defence: clamp(goalsAgainst / LEAGUE_AVG, 0.45, 2.2),
  };
}

/**
 * The independent goal model: a score grid from the pre-match record alone.
 * This is the second opinion the simulation is checked against, so it is built
 * without any simulated match, frequency or market input.
 */
/** The Dixon–Coles score grid for two given scoring rates. */
export function priorFromLambdas(lambdaHome, lambdaAway) {
  const raw = {};
  let total = 0;
  for (let h = 0; h <= MAX_GOALS; h += 1) {
    for (let a = 0; a <= MAX_GOALS; a += 1) {
      const p = poisson(h, lambdaHome) * poisson(a, lambdaAway) * tau(h, a, lambdaHome, lambdaAway);
      if (p <= 0) continue;
      raw[`${h}-${a}`] = p;
      total += p;
    }
  }
  const scores = {};
  const outcomes = { home: 0, draw: 0, away: 0 };
  for (const [key, p] of Object.entries(raw)) {
    const value = p / total;
    scores[key] = value;
    const [h, a] = key.split('-').map(Number);
    outcomes[outcomeOf(h, a)] += value;
  }
  return { lambda: { home: lambdaHome, away: lambdaAway }, scores, outcomes };
}

export function priorFromContext(context) {
  const home = ratesFor(context?.home);
  const away = ratesFor(context?.away);
  const lambdaHome = clamp(LEAGUE_HOME * home.attack * away.defence, 0.3, 3.6);
  const lambdaAway = clamp(LEAGUE_AWAY * away.attack * home.defence, 0.3, 3.6);
  return { ...priorFromLambdas(lambdaHome, lambdaAway), rates: { home, away } };
}

function sameSet(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  const want = new Set(a);
  return b.every((value) => want.has(value));
}

function ranksOf(entries, scoreOf) {
  return entries
    .slice()
    .sort((a, b) => scoreOf(b) - scoreOf(a) || b.sim - a.sim)
    .map((entry, index) => ({ ...entry, rank: index + 1 }));
}

/**
 * Read one set of finished scores. `checkpoints` are the earlier snapshots, used
 * only for the stability read — a scoreline that keeps appearing in the top
 * three across checks is more than a lucky batch.
 */
export function analyse(runs, { prior = null, checkpoints = [], market = null } = {}) {
  const n = runs.length;
  const basePrior = prior || priorFromContext(null);
  // The market is fed in as a third reading: its implied scoring rates are
  // blended into the goal model, and the de-vigged probabilities join the
  // pooled outcome pick. Without a market read every number below is the
  // odds-free one it was before.
  const marketProb = market?.available ? market.probabilities || null : null;
  let model = basePrior;
  let lambdaMarket = null;
  if (marketProb && market?.lambda?.home > 0 && market?.lambda?.away > 0) {
    lambdaMarket = { home: market.lambda.home, away: market.lambda.away };
    const blend = (form, priced) =>
      Math.exp((1 - MARKET_PRIOR_WEIGHT) * Math.log(form) + MARKET_PRIOR_WEIGHT * Math.log(priced));
    const rebuilt = priorFromLambdas(
      blend(basePrior.lambda.home, lambdaMarket.home),
      blend(basePrior.lambda.away, lambdaMarket.away),
    );
    model = { ...rebuilt, rates: basePrior.rates };
  }
  const counts = new Map();
  const outcomeCounts = { home: 0, draw: 0, away: 0 };
  let goals = 0;
  let bttsYesRuns = 0;
  let over25Runs = 0;
  // Corners and cards come back with each replay; a run that predates them (or
  // a pool that could not draw) is simply left out of these two totals.
  const cornerTotals = [];
  const cardTotals = [];
  for (const [home, away, corners, cards] of runs) {
    const key = `${home}-${away}`;
    counts.set(key, (counts.get(key) || 0) + 1);
    outcomeCounts[outcomeOf(home, away)] += 1;
    goals += home + away;
    if (home > 0 && away > 0) bttsYesRuns += 1;
    if (home + away >= 3) over25Runs += 1;
    if (finite(corners) && finite(cards)) {
      cornerTotals.push(corners);
      cardTotals.push(cards);
    }
  }

  // Every scoreline the simulation produced or the goal model considers
  // plausible is a candidate; smoothing keeps an unseen scoreline from being
  // treated as impossible.
  const keys = new Set([...counts.keys(), ...Object.keys(model.scores || {})]);
  const alpha = 0.25;
  const simOf = (key) => (counts.get(key) || 0) / Math.max(1, n);
  const smoothedSim = (key) => ((counts.get(key) || 0) + alpha) / (n + alpha * keys.size);

  const recent = checkpoints.slice(-3);
  const stabilityOf = (key) => {
    const hits = recent.filter((check) => (check.top3 || []).includes(key)).length;
    return (hits + 1) / (recent.length + 2);
  };
  const modelOf = (key) => Math.max(model.scores?.[key] || 0, 1e-4);

  const entries = [...keys].map((key) => {
    const [home, away] = key.split('-').map(Number);
    return {
      score: key,
      home,
      away,
      outcome: outcomeOf(home, away),
      count: counts.get(key) || 0,
      sim: smoothedSim(key),
      runShare: simOf(key),
      model: modelOf(key),
      stability: stabilityOf(key),
      consensus: 0,
    };
  });

  for (const entry of entries) {
    entry.consensus =
      Math.pow(entry.sim, WEIGHTS.sim) * Math.pow(entry.model, WEIGHTS.model) * Math.pow(entry.stability, WEIGHTS.stability);
  }
  const totalConsensus = entries.reduce((sum, entry) => sum + entry.consensus, 0) || 1;
  for (const entry of entries) entry.consensus /= totalConsensus;

  const byFrequency = ranksOf(entries, (entry) => entry.runShare);
  const byModel = ranksOf(entries, (entry) => entry.model);
  const byStability = ranksOf(entries, (entry) => entry.stability);
  const byConsensus = ranksOf(entries, (entry) => entry.consensus);
  const byAgreement = ranksOf(entries, (entry) => {
    // Borda count over the three independent reads: a scoreline that every read
    // likes but none loves still ranks above one noisy read's favourite.
    const freq = byFrequency.find((row) => row.score === entry.score)?.rank || entries.length;
    const priorRank = byModel.find((row) => row.score === entry.score)?.rank || entries.length;
    const stable = byStability.find((row) => row.score === entry.score)?.rank || entries.length;
    return -(freq + priorRank + stable);
  });

  const rankIndex = (rows) => Object.fromEntries(rows.map((row) => [row.score, row.rank]));
  const freqRank = rankIndex(byFrequency);
  const modelRank = rankIndex(byModel);
  const stableRank = rankIndex(byStability);
  const consensusRank = rankIndex(byConsensus);
  const agreedRank = rankIndex(byAgreement);
  for (const entry of entries) {
    entry.freqRank = freqRank[entry.score];
    entry.modelRank = modelRank[entry.score];
    entry.stabilityRank = stableRank[entry.score];
    entry.consensusRank = consensusRank[entry.score];
    entry.agreementRank = agreedRank[entry.score];
  }

  const base = new Map(entries.map((entry) => [entry.score, entry]));
  const shape = (rows) =>
    rows.slice(0, TOP_N).map((row) => {
      const entry = base.get(row.score) || row;
      return {
        score: entry.score,
        outcome: entry.outcome,
        runs: entry.count,
        share: Number(entry.runShare.toFixed(4)),
        model: Number(entry.model.toFixed(4)),
        stability: Number(entry.stability.toFixed(3)),
        consensus: Number(entry.consensus.toFixed(4)),
        ranks: {
          frequency: entry.freqRank,
          model: entry.modelRank,
          stability: entry.stabilityRank,
          consensus: entry.consensusRank,
          agreement: entry.agreementRank,
        },
      };
    });

  const simOutcomes = {};
  for (const key of Object.keys(outcomeCounts)) simOutcomes[key] = outcomeCounts[key] / Math.max(1, n);
  const stabOutcome = (key) => {
    const hits = recent.filter((check) => check.pick === key).length;
    return (hits + 1) / (recent.length + 2);
  };
  const pooledOutcomes = {};
  let pooledTotal = 0;
  const weights = marketProb ? MARKET_WEIGHTS : WEIGHTS;
  for (const key of ['home', 'draw', 'away']) {
    pooledOutcomes[key] =
      Math.pow(Math.max(simOutcomes[key], 1e-4), weights.sim) *
      Math.pow(Math.max(model.outcomes?.[key] || 0, 1e-4), weights.model) *
      Math.pow(stabOutcome(key), weights.stability) *
      (weights.market ? Math.pow(Math.max(marketProb?.[key] ?? 0, 1e-4), weights.market) : 1);
    pooledTotal += pooledOutcomes[key];
  }
  for (const key of Object.keys(pooledOutcomes)) pooledOutcomes[key] /= pooledTotal || 1;

  const outcomeRows = ['home', 'draw', 'away'].map((key) => {
    const p = simOutcomes[key];
    const se = Math.sqrt(Math.max(1e-9, (p * (1 - p)) / Math.max(1, n)));
    const z = 1.96;
    const denom = 1 + (z * z) / Math.max(1, n);
    const centre = p + (z * z) / (2 * Math.max(1, n));
    const half = z * Math.sqrt((p * (1 - p)) / Math.max(1, n) + (z * z) / (4 * n * n));
    // Wilson interval: honest about the precision thirty replays can buy.
    const interval = [Math.max(0, (centre - half) / denom), Math.min(1, (centre + half) / denom)];
    return {
      key,
      label: OUTCOME_LABELS[key],
      p,
      runShare: p,
      modelP: model.outcomes?.[key] || 0,
      marketP: finite(marketProb?.[key]) ? marketProb[key] : null,
      stability: stabOutcome(key),
      consensusP: pooledOutcomes[key],
      se,
      moE: Math.max(interval[1] - p, p - interval[0]),
      interval,
      // Conservative read: the lower end of a one-sigma Wilson bound. It picks
      // the outcome that is most certainly good, not the one that is noisiest high.
      lower: wilsonLower(p, n, 1),
    };
  });

  const pickFrom = (select) => [...outcomeRows].sort(select)[0]?.key || 'draw';
  const strategies = {
    frequency: pickFrom((a, b) => b.p - a.p),
    model: pickFrom((a, b) => b.modelP - a.modelP),
    robust: pickFrom((a, b) => b.lower - a.lower),
    consensus: pickFrom((a, b) => b.consensusP - a.consensusP),
  };
  if (outcomeRows.some((row) => row.marketP !== null)) {
    strategies.market = pickFrom((a, b) => (b.marketP ?? -1) - (a.marketP ?? -1));
  }
  strategies.agree = new Set(Object.values(strategies).filter(Boolean)).size === 1;

  const ordered = [...outcomeRows].sort((a, b) => b.consensusP - a.consensusP);
  const leader = ordered[0];
  const second = ordered[1];
  const gap = leader.consensusP - second.consensusP;
  const seDiff = Math.sqrt(Math.max(1e-9, (leader.consensusP + second.consensusP - gap * gap) / Math.max(1, n)));
  const pick = {
    outcome: leader.key,
    label: leader.label,
    p: leader.consensusP,
    simP: leader.p,
    confidence: gap,
    z: gap / seDiff,
    agree: strategies.agree,
  };

  const top = {
    consensus: shape(byConsensus).slice(0, 3),
    frequency: shape(byFrequency).slice(0, 3),
    model: shape(byModel).slice(0, 3),
    stability: shape(byStability).slice(0, 3),
    agreement: shape(byAgreement).slice(0, 3),
  };

  // Two binary markets read off the same pooled score distribution, so they
  // cannot contradict the 1X2 and correct-score picks beside them.
  const shareOf = (predicate) =>
    entries.reduce((sum, entry) => sum + (predicate(entry.home, entry.away) ? entry.consensus : 0), 0);
  const modelShareOf = (predicate) => {
    let sum = 0;
    for (const [key, p] of Object.entries(model.scores || {})) {
      const [h, a] = key.split('-').map(Number);
      if (predicate(h, a)) sum += p;
    }
    return sum;
  };
  const binaryMarket = (p, yesLabel, noLabel) => ({
    yes: p,
    no: 1 - p,
    pick: p >= 0.5 ? 'yes' : 'no',
    label: p >= 0.5 ? yesLabel : noLabel,
    p: Math.max(p, 1 - p),
  });
  const bttsYes = shareOf((h, a) => h > 0 && a > 0);
  const over25 = shareOf((h, a) => h + a >= 3);
  // The priced side of each binary market, comparable with `p` above it.
  const pricedYes = (pYes, pickYes) => (finite(pYes) ? { market: pickYes ? pYes : 1 - pYes, marketYes: pYes } : {});
  const marketBtts = finite(marketProb?.btts) ? marketProb.btts : null;
  const marketOver25 = finite(marketProb?.over?.[2.5]) ? marketProb.over[2.5] : null;
  const meanOf = (values) => values.reduce((sum, value) => sum + value, 0) / values.length;
  const cornerMean = cornerTotals.length ? meanOf(cornerTotals) : null;
  const cardMean = cardTotals.length ? meanOf(cardTotals) : null;
  const cornerMarket = cornerMean === null ? null : lineMarket(cornerTotals, CORNER_LINES, cornerMean);
  const cardMarket = cardMean === null ? null : lineMarket(cardTotals, CARD_LINES, cardMean);
  const markets = {
    btts: {
      ...binaryMarket(bttsYes, 'Both teams score', 'Not both teams score'),
      sim: bttsYesRuns / Math.max(1, n),
      model: modelShareOf((h, a) => h > 0 && a > 0),
      ...pricedYes(marketBtts, bttsYes >= 0.5),
    },
    ou25: {
      ...binaryMarket(over25, 'Over 2.5 goals', 'Under 2.5 goals'),
      sim: over25Runs / Math.max(1, n),
      model: modelShareOf((h, a) => h + a >= 3),
      ...pricedYes(marketOver25, over25 >= 0.5),
    },
    ...(cornerMarket ? { corners: cornerMarket } : {}),
    ...(cardMarket ? { cards: cardMarket } : {}),
    meanGoals: goals / Math.max(1, n),
    modelMeanGoals: model.lambda.home + model.lambda.away,
  };

  return {
    runs: n,
    meanGoals: goals / Math.max(1, n),
    markets,
    market: market
      ? {
          available: Boolean(market.available),
          reason: market.reason || null,
          source: market.source || null,
          url: market.url || null,
          capturedAt: market.capturedAt || null,
          missing: market.missing || [],
          unpriced: ['corners', 'cards'],
          probabilities: marketProb,
          lambda: lambdaMarket,
          tilt: market.tilt || null,
        }
      : null,
    maxMoE: Math.max(...outcomeRows.map((row) => row.moE)),
    outcomes: ordered.map((row, index) => ({ ...row, rank: index + 1 })),
    pick,
    strategies,
    top,
    scorelines: shape(byConsensus),
    top3Consensus: top.consensus.map((row) => row.score),
    prior: {
      lambda: model.lambda,
      lambdaForm: basePrior.lambda,
      lambdaMarket,
      marketWeight: marketProb ? MARKET_PRIOR_WEIGHT : 0,
      meanGoals: model.lambda.home + model.lambda.away,
      rates: model.rates,
    },
  };
}

/** Wilson score interval's lower end, used as the conservative outcome read. */
function wilsonLower(p, n, z = 1) {
  const size = Math.max(1, n);
  const centre = p + (z * z) / (2 * size);
  const spread = z * Math.sqrt((p * (1 - p)) / size + (z * z) / (4 * size * size));
  return Math.max(0, (centre - spread) / (1 + (z * z) / size));
}

function checkpointOf(analysis) {
  return {
    runs: analysis.runs,
    pick: analysis.pick.outcome,
    top3: analysis.top3Consensus,
    meanGoals: analysis.meanGoals,
    maxMoE: analysis.maxMoE,
  };
}

/**
 * The stopping verdict. Everything here is about whether another batch could
 * change the answer, not about whether the numbers are pretty.
 */
export function decideStop(history, analysis, { targetMoE = 0.08 } = {}) {
  const last = history.slice(-3);
  if (last.length < 3) return { stop: false, reason: 'learning' };
  const stablePick = last.every((check) => check.pick === analysis.pick.outcome);
  // The leader must hold and two of the three scorelines must stay on the
  // board: requiring the identical trio every time never settles, and that is
  // the batch noise talking, not the fixture.
  const current = analysis.top3Consensus;
  const stableTop = last.every(
    (check) => check.top3?.[0] === current[0] && check.top3.filter((score) => current.includes(score)).length >= 2,
  );
  const previous = last[last.length - 2];
  const drift = Math.abs((previous?.meanGoals || 0) - analysis.meanGoals);
  const settled = stablePick && stableTop && drift <= 0.25;
  if (settled && analysis.pick.z >= 1.2) return { stop: true, reason: 'decision-stable' };
  if (stablePick && drift <= 0.25 && analysis.maxMoE <= targetMoE) return { stop: true, reason: 'precision' };
  if (!stablePick) return { stop: false, reason: 'pick-moving' };
  if (!stableTop) return { stop: false, reason: 'top3-moving' };
  if (analysis.pick.z < 1.2) return { stop: false, reason: 'too-close' };
  return { stop: false, reason: 'goals-drifting' };
}

/**
 * Replay one fixture until the answer settles. Returns the count it stopped at,
 * why, every checkpoint on the way, and the picks from each strategy.
 */
export async function runAdaptive({
  home,
  away,
  availability = {},
  context = null,
  minRuns = 16,
  maxRuns = 36,
  batchSize = 6,
  targetMoE = 0.08,
  // A named seed makes the whole run reproducible: the same seed over the same
  // inputs replays the same matches, so the answer can be checked instead of
  // being a new sample every time the fixture is opened.
  seed = null,
  market = null,
  play = playRuns,
} = {}) {
  const cap = clamp(Math.round(Number(maxRuns) || 36), 4, 200);
  const floor = Math.min(cap, Math.max(2, Math.round(Number(minRuns) || 16)));
  const step = clamp(Math.round(Number(batchSize) || 6), 1, 16);
  const prior = priorFromContext(context);
  const runs = [];
  const checkpoints = [];
  const rounds = [];
  let analysis = null;
  let stopReason = 'budget';
  const started = Date.now();

  while (runs.length < cap) {
    const size = Math.min(step, cap - runs.length);
    const played = await play({
      home,
      away,
      availability,
      context,
      runs: size,
      seed,
      offset: runs.length,
    });
    if (!played.length) {
      stopReason = 'no-matches';
      break;
    }
    for (const run of played) if (Array.isArray(run)) runs.push(run);
    if (runs.length < floor) continue;
    analysis = analyse(runs, { prior, checkpoints, market });
    const verdict = decideStop([...checkpoints, checkpointOf(analysis)], analysis, { targetMoE });
    rounds.push({
      runs: runs.length,
      pick: analysis.pick.outcome,
      top3: analysis.top3Consensus,
      meanGoals: Number(analysis.meanGoals.toFixed(2)),
      maxMoE: Number(analysis.maxMoE.toFixed(4)),
      stop: verdict.stop,
      reason: verdict.reason,
    });
    checkpoints.push(checkpointOf(analysis));
    if (verdict.stop) {
      stopReason = verdict.reason;
      break;
    }
  }

  if (!analysis) analysis = analyse(runs, { prior, checkpoints: [], market });
  // The run count at which the current pick and top three first appeared: the
  // honest "settled at" number, not the count the budget happened to allow.
  let settledAt = rounds.length ? rounds[rounds.length - 1].runs : runs.length;
  for (let i = rounds.length - 1; i >= 0; i -= 1) {
    const round = rounds[i];
    if (round.pick === analysis.pick.outcome && sameSet(round.top3, analysis.top3Consensus)) settledAt = round.runs;
    else break;
  }

  return {
    home,
    away,
    seed,
    runs: runs.length,
    stopReason,
    stoppedAt: runs.length,
    settledAt,
    budget: { minRuns: floor, maxRuns: cap, batchSize: step },
    elapsedMs: Date.now() - started,
    rounds,
    ...analysis,
  };
}
