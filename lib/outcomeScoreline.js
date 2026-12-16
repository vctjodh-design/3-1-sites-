/**
 * The scoreline the outcome models imply.
 *
 * The ten models read one market group each: a result, the 2.5 line, both teams
 * to score. None of them names a score, so a board that shows a selected market
 * without the score behind it leaves the reader guessing. This module puts the
 * groups back together: it finds the two goal expectations whose independent
 * Poisson grid reproduces the models' own probabilities as closely as it can,
 * then reads the scoreline off that grid.
 *
 * Nothing is trained here and no price is read. The fit is arithmetic over the
 * group probabilities the models just produced, and the residual it leaves is
 * returned rather than hidden — a fixture whose groups disagree (a high over 2.5
 * beside a low both-teams-to-score) gets a smaller exact-score probability and a
 * visible fit miss, not a confident score it has not earned.
 */

const MAX_GOALS = 12;
const LOW = 0.05;
const HIGH = 4.5;
const STEP = 0.05;
const GRID = Math.round((HIGH - LOW) / STEP);

const RESULT_LABEL = { home_win: 'home win', draw: 'draw', away_win: 'away win' };
const RESULT_OF_OUTCOME = new Set(['home_win', 'draw', 'away_win']);
const SIDE_OF_OUTCOME = new Set(['over25', 'under25', 'btts_yes', 'btts_no']);

const round = (value, places = 4) =>
  Number.isFinite(value) ? Number(value.toFixed(places)) : null;
const square = (value) => value * value;

/** Poisson mass for 0..MAX_GOALS goals at one scoring rate. */
function poisson(lambda) {
  const pmf = new Array(MAX_GOALS + 1);
  pmf[0] = Math.exp(-lambda);
  for (let k = 1; k <= MAX_GOALS; k += 1) pmf[k] = (pmf[k - 1] * lambda) / k;
  return pmf;
}

/**
 * The five group probabilities one pair of rates produces on an independent
 * grid. Prefix sums keep the 1X2 and the 2.5 line linear in the goals limit.
 */
function mix(home, away) {
  let covered = 0; // P(home + away <= 2)
  for (let h = 0; h <= 2; h += 1) {
    for (let a = 0; a <= 2 - h; a += 1) covered += home[h] * away[a];
  }
  let prefix = 0;
  let wins = 0;
  let draws = 0;
  for (let h = 0; h <= MAX_GOALS; h += 1) {
    wins += home[h] * prefix;
    draws += home[h] * away[h];
    prefix += away[h];
  }
  return {
    home: wins,
    draw: draws,
    away: 1 - wins - draws,
    over25: 1 - covered,
    btts: (1 - home[0]) * (1 - away[0]),
  };
}

function miss(probs, targets) {
  return (
    square(probs.home - targets[0]) +
    square(probs.draw - targets[1]) +
    square(probs.away - targets[2]) +
    square(probs.over25 - targets[3]) +
    square(probs.btts - targets[4])
  );
}

/** The rate pair whose grid sits closest to the models' own probabilities. */
function fitRates(targets) {
  let best = null;
  for (let i = 0; i <= GRID; i += 1) {
    const home = poisson(LOW + i * STEP);
    for (let j = 0; j <= GRID; j += 1) {
      const lambdaAway = LOW + j * STEP;
      const probs = mix(home, poisson(lambdaAway));
      const error = miss(probs, targets);
      if (!best || error < best.error) best = { error, lambdaHome: LOW + i * STEP, lambdaAway };
    }
  }
  // Refine on a finer step around the best coarse pair.
  const centreHome = best.lambdaHome;
  const centreAway = best.lambdaAway;
  for (let i = -4; i <= 4; i += 1) {
    const lambdaHome = Math.max(LOW, centreHome + i * 0.01);
    const home = poisson(lambdaHome);
    for (let j = -4; j <= 4; j += 1) {
      const lambdaAway = Math.max(LOW, centreAway + j * 0.01);
      const probs = mix(home, poisson(lambdaAway));
      const error = miss(probs, targets);
      if (error < best.error) best = { error, lambdaHome, lambdaAway };
    }
  }
  return best;
}

function resultOf(home, away) {
  if (home > away) return 'home_win';
  if (home < away) return 'away_win';
  return 'draw';
}

/**
 * One fixture's score read. `result`, `goals` and `btts` are the probability
 * maps of the three groups the models scored (outcome id → probability). A
 * missing or non-finite group means no score can be read and the caller gets
 * null rather than a guessed line.
 */
export function scorelineFromGroups(groups, pickedOutcome = null) {
  const result = groups && groups.result;
  const goals = groups && groups.goals;
  const btts = groups && groups.btts;
  if (!result || !goals || !btts) return null;

  const targets = [result.home_win, result.draw, result.away_win, goals.over25, btts.btts_yes];
  if (!targets.every((value) => Number.isFinite(value))) return null;

  const fit = fitRates(targets);
  const home = poisson(fit.lambdaHome);
  const away = poisson(fit.lambdaAway);
  const probs = mix(home, away);

  const cells = [];
  for (let h = 0; h <= 8; h += 1) {
    for (let a = 0; a <= 8; a += 1) {
      if (!(home[h] > 0) || !(away[a] > 0)) continue;
      cells.push({ home: h, away: a, score: `${h}–${a}`, result: resultOf(h, a), probability: home[h] * away[a] });
    }
  }

  // The scoreline is read inside the calls the board already made, so it can
  // never contradict the market printed beside it: the result the model likes
  // most (or the result the board selected, when it picked one), plus the
  // selected side of the 2.5 line or both-teams-to-score. A score that ignored
  // those calls would be a second, hidden call.
  const ranked = ['home_win', 'draw', 'away_win']
    .map((id) => ({ id, p: result[id] }))
    .sort((a, b) => b.p - a.p);
  const resultPick = RESULT_OF_OUTCOME.has(pickedOutcome) ? pickedOutcome : ranked[0].id;
  const sidePick = SIDE_OF_OUTCOME.has(pickedOutcome) ? pickedOutcome : null;

  const fits = (cell, side) => {
    if (cell.result !== resultPick) return false;
    if (!side) return true;
    if (side === 'over25') return cell.home + cell.away >= 3;
    if (side === 'under25') return cell.home + cell.away <= 2;
    if (side === 'btts_yes') return cell.home > 0 && cell.away > 0;
    if (side === 'btts_no') return cell.home === 0 || cell.away === 0;
    return true;
  };
  const rank = (list) =>
    [...list].sort((a, b) => b.probability - a.probability || a.home - b.home || a.away - b.away);

  let wanted = sidePick;
  let within = rank(cells.filter((cell) => fits(cell, wanted)));
  // Some picks cannot share one score (under 2.5 with both teams scoring is the
  // 1–1 draw, which cannot also be a home win). The result stands and the side
  // is dropped rather than a contradictory score being invented.
  if (!within.length) {
    wanted = null;
    within = rank(cells.filter((cell) => fits(cell, null)));
  }

  const top = within.slice(0, 3).map((cell) => ({
    score: cell.score,
    probability: round(cell.probability, 3),
    result: cell.result,
  }));
  const best = within[0];
  const constraints = [RESULT_LABEL[resultPick]];
  if (wanted === 'over25') constraints.push('over 2.5');
  if (wanted === 'under25') constraints.push('under 2.5');
  if (wanted === 'btts_yes') constraints.push('BTTS yes');
  if (wanted === 'btts_no') constraints.push('BTTS no');

  return {
    score: best.score,
    probability: round(best.probability, 3),
    result: resultPick,
    resultLabel: constraints.join(' · '),
    withPickedSide: Boolean(wanted),
    resultProbability: round(result[resultPick], 3),
    top,
    lambdaHome: round(fit.lambdaHome, 2),
    lambdaAway: round(fit.lambdaAway, 2),
    expectedGoals: round(fit.lambdaHome + fit.lambdaAway, 2),
    // The largest single probability the grid could not reproduce. Small means
    // the groups agree on one score; large means they do not, and the read is
    // correspondingly weaker.
    fit: round(
      Math.max(
        Math.abs(probs.home - targets[0]),
        Math.abs(probs.draw - targets[1]),
        Math.abs(probs.away - targets[2]),
        Math.abs(probs.over25 - targets[3]),
        Math.abs(probs.btts - targets[4])
      ),
      3
    ),
  };
}
