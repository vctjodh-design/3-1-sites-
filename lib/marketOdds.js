/**
 * The market's own read of a fixture, from every board the site quotes.
 *
 * A prediction can be fed the prices as well as the form: BetExplorer publishes
 * a 1X2, an over/under, an Asian handicap, a draw-no-bet, a double-chance and a
 * both-teams-to-score board for a fixture, and each one carries the crowd's
 * opinion of the same match. This module turns those boards into numbers the
 * engine can use, without letting a single bookmaker's margin through:
 *
 *   de-vig      every bookmaker's prices are normalised so its own overround is
 *               removed, then the fair probabilities are averaged across books.
 *               The 1X2 board's margin is reported, not subtracted from one
 *               price and left on the others.
 *   fit         the 1X2, over/under and both-to-score boards are fitted jointly
 *               to a Dixon–Coles score grid, giving the two scoring rates the
 *               market implies (`lambda`). The fit is regularised toward the
 *               form-based rates so a thin board cannot drag it anywhere.
 *   tilt        the engine's finishing and shooting appetite are scaled toward
 *               the market's rates, bounded so the market informs the match
 *               instead of replacing it. The tilt is returned and shown, so the
 *               effect of feeding odds in is visible rather than silent.
 *
 * Nothing here invents a market: a board that did not come back is listed as
 * missing, and corners and cards have no quoted board on this source, so they
 * are reported as unpriced rather than estimated.
 */

import { MARKETS, getMarketBoards } from './match.js';
import { priorFromContext } from './simSelect.js';

const RHO = -0.06; // Dixon–Coles low-score dependence, the same as the model's
const MAX_GOALS = 9;
const FORM_REG = 0.03; // fit is pulled toward the form rates by this weight
const TILT_WEIGHT = 0.6; // how hard the market tilts the engine
const TILT_BOUNDS = [0.7, 1.4];

const clamp = (value, lo, hi) => (value < lo ? lo : value > hi ? hi : value);
const finite = (value) => typeof value === 'number' && Number.isFinite(value);

function priceOf(cell) {
  const value = Number(cell && typeof cell === 'object' ? cell.value : cell);
  return Number.isFinite(value) && value > 1 ? value : null;
}

/** One bookmaker's prices with its own margin removed, or null when incomplete. */
function fairRow(row, columns) {
  const prices = [];
  for (let i = 0; i < columns; i += 1) {
    const price = priceOf(row?.odds?.[i] ?? row?.odds?.[i]?.value);
    if (price === null) return null;
    prices.push(price);
  }
  const book = prices.reduce((sum, price) => sum + 1 / price, 0);
  if (!(book > 0)) return null;
  return {
    fair: prices.map((price) => 1 / price / book),
    margin: book - 1,
  };
}

/** The fair price per column for a board, averaged across every book that posted it. */
function fairBoard(board) {
  if (!board || !Array.isArray(board.lines) || !board.lines.length) return null;
  const columns = (board.columns || []).length;
  const lines = [];
  for (const line of board.lines) {
    const rows = Array.isArray(line.rows) ? line.rows : [];
    const sums = new Array(columns).fill(0);
    // The quoted prices are kept beside the de-vigged shares: a bet slip needs
    // the price a bookmaker actually posts (margin included), while the fit and
    // the probabilities need the margin removed. Both are per-board averages.
    const quotedSums = new Array(columns).fill(0);
    const quotedCounts = new Array(columns).fill(0);
    let books = 0;
    let margin = 0;
    for (const row of rows) {
      const fair = fairRow(row, columns);
      if (!fair) continue;
      books += 1;
      margin += fair.margin;
      for (let i = 0; i < columns; i += 1) sums[i] += fair.fair[i];
      for (let i = 0; i < columns; i += 1) {
        const price = priceOf(row?.odds?.[i] ?? row?.odds?.[i]?.value);
        if (price === null) continue;
        quotedSums[i] += price;
        quotedCounts[i] += 1;
      }
    }
    if (!books) continue;
    lines.push({
      line: line.line === undefined || line.line === null ? null : Number.parseFloat(String(line.line).replace('+', '')),
      raw: line.line ?? null,
      books,
      margin: margin / books,
      fair: sums.map((sum) => sum / books),
      quoted: quotedSums.map((sum, i) => (quotedCounts[i] ? sum / quotedCounts[i] : null)),
    });
  }
  if (!lines.length) return null;
  return {
    label: board.label || null,
    columns: board.columns || [],
    lines,
    books: Math.max(...lines.map((line) => line.books)),
    margin: lines.reduce((sum, line) => sum + line.margin, 0) / lines.length,
  };
}

/**
 * A board whose columns overlap (double chance) cannot be de-vigged: every
 * column is a separate bet over overlapping outcomes, so summing their inverse
 * prices proves nothing. Its quoted prices are kept, and it says so.
 */
function quotedBoard(board) {
  if (!board || !Array.isArray(board.lines) || !board.lines.length) return null;
  const columns = (board.columns || []).length;
  const lines = [];
  for (const line of board.lines) {
    const rows = Array.isArray(line.rows) ? line.rows : [];
    const sums = new Array(columns).fill(0);
    const counts = new Array(columns).fill(0);
    for (const row of rows) {
      for (let i = 0; i < columns; i += 1) {
        const price = priceOf(row?.odds?.[i]);
        if (price === null) continue;
        sums[i] += price;
        counts[i] += 1;
      }
    }
    if (!counts.some(Boolean)) continue;
    lines.push({
      line: line.line === undefined || line.line === null ? null : Number.parseFloat(String(line.line).replace('+', '')),
      raw: line.line ?? null,
      books: rows.length,
      average: sums.map((sum, i) => (counts[i] ? sum / counts[i] : null)),
    });
  }
  if (!lines.length) return null;
  return {
    label: board.label || null,
    columns: board.columns || [],
    lines,
    books: Math.max(...lines.map((line) => line.books)),
    deVigged: false,
    note: 'Double chance columns overlap, so no margin can be removed; the quoted prices are shown as they are.',
  };
}

/** The one line a board is really quoted on: the line with the most bookmakers. */
function mainLine(read) {
  if (!read?.lines?.length) return null;
  return read.lines.slice().sort((a, b) => b.books - a.books || (a.line ?? 0) - (b.line ?? 0))[0];
}

function poisson(k, lambda) {
  let p = Math.exp(-lambda);
  for (let i = 1; i <= k; i += 1) p = (p * lambda) / i;
  return p;
}

function tau(home, away, lambdaHome, lambdaAway) {
  if (home === 0 && away === 0) return Math.max(0, 1 - lambdaHome * lambdaAway * RHO);
  if (home === 0 && away === 1) return Math.max(0, 1 + lambdaHome * RHO);
  if (home === 1 && away === 0) return Math.max(0, 1 + lambdaAway * RHO);
  if (home === 1 && away === 1) return Math.max(0, 1 - RHO);
  return 1;
}

/** The score grid's own read of the outcome, the goal lines and both-to-score. */
function gridRead(lambdaHome, lambdaAway, lines) {
  const home = new Array(MAX_GOALS + 1).fill(0).map((_, k) => poisson(k, lambdaHome));
  const away = new Array(MAX_GOALS + 1).fill(0).map((_, k) => poisson(k, lambdaAway));
  let p1 = 0;
  let pX = 0;
  let p2 = 0;
  let btts = 0;
  let total = 0;
  const over = new Array(lines.length).fill(0);
  for (let h = 0; h <= MAX_GOALS; h += 1) {
    for (let a = 0; a <= MAX_GOALS; a += 1) {
      const p = home[h] * away[a] * tau(h, a, lambdaHome, lambdaAway);
      if (!(p > 0)) continue;
      total += p;
      if (h > a) p1 += p;
      else if (h < a) p2 += p;
      else pX += p;
      if (h > 0 && a > 0) btts += p;
      for (let i = 0; i < lines.length; i += 1) if (h + a > lines[i]) over[i] += p;
    }
  }
  const norm = total || 1;
  return {
    home: p1 / norm,
    draw: pX / norm,
    away: p2 / norm,
    btts: btts / norm,
    over: over.map((value) => value / norm),
  };
}

/**
 * The scoring rates the market implies: the 1X2 outcome, the quoted goal lines
 * and both-to-score fitted jointly, kept close to the form rates by a small
 * penalty so an incomplete board cannot choose the answer on its own.
 */
function fitLambdas({ outcomes, over, btts }, prior) {
  if (!outcomes) return null;
  const lines = over.map((row) => row.line);
  const cost = (lambdaHome, lambdaAway) => {
    const read = gridRead(lambdaHome, lambdaAway, lines);
    let sum = (read.home - outcomes.home) ** 2 + (read.draw - outcomes.draw) ** 2 + (read.away - outcomes.away) ** 2;
    for (let i = 0; i < over.length; i += 1) sum += (read.over[i] - over[i].p) ** 2;
    if (btts !== null) sum += (read.btts - btts) ** 2;
    if (prior) sum += FORM_REG * ((lambdaHome - prior.home) ** 2 + (lambdaAway - prior.away) ** 2);
    return sum;
  };
  let best = { home: 1.4, away: 1.1, cost: Infinity };
  for (let total = 0.8; total <= 5.4; total += 0.15) {
    for (let edge = -2.8; edge <= 2.8; edge += 0.15) {
      const lambdaHome = total / 2 + edge / 2;
      const lambdaAway = total / 2 - edge / 2;
      if (lambdaHome < 0.15 || lambdaAway < 0.15) continue;
      const value = cost(lambdaHome, lambdaAway);
      if (value < best.cost) best = { home: lambdaHome, away: lambdaAway, cost: value };
    }
  }
  // Refine around the coarse winner; a 0.02 step is finer than the prices are.
  const centre = { ...best };
  for (let dh = -0.15; dh <= 0.1501; dh += 0.02) {
    for (let da = -0.15; da <= 0.1501; da += 0.02) {
      const lambdaHome = centre.home + dh;
      const lambdaAway = centre.away + da;
      if (lambdaHome < 0.15 || lambdaAway < 0.15) continue;
      const value = cost(lambdaHome, lambdaAway);
      if (value < best.cost) best = { home: lambdaHome, away: lambdaAway, cost: value };
    }
  }
  return {
    home: Number(best.home.toFixed(2)),
    away: Number(best.away.toFixed(2)),
    total: Number((best.home + best.away).toFixed(2)),
    cost: Number(best.cost.toFixed(5)),
  };
}

/**
 * Fetch and de-vig every board, then read it as probabilities and rates.
 * Returns `{ available: false, reason }` (never an invented market) when the
 * fixture has no odds page or nothing usable came back.
 */
export async function marketSnapshot({ url = '', fresh = true, prior = null } = {}) {
  const read = url ? await getMarketBoards(url, { markets: Object.keys(MARKETS), fresh }) : null;
  if (!read) return { available: false, reason: 'no BetExplorer fixture URL to price' };
  const capturedAt = new Date().toISOString();
  const boards = {};
  const missing = [];
  for (const key of Object.keys(MARKETS)) {
    const fair = key === 'dc' ? quotedBoard(read.boards?.[key]) : fairBoard(read.boards?.[key]);
    if (fair) boards[key] = key === 'dc' ? fair : { ...fair, deVigged: true };
    else missing.push(key);
  }
  const outcomeBoard = boards['1x2'];
  const outcomeMain = mainLine(outcomeBoard);
  const outcomes = outcomeMain
    ? { home: outcomeMain.fair[0], draw: outcomeMain.fair[1], away: outcomeMain.fair[2] }
    : null;

  const overBoard = boards.ou;
  const over = [];
  if (overBoard) {
    for (const line of overBoard.lines) {
      if (!finite(line.line)) continue;
      // Quarter lines are split bets, not total-goal lines: the grid cannot be
      // asked for them, so only whole and half lines are fitted.
      const fraction = Math.abs(line.line % 1);
      if (fraction !== 0 && fraction !== 0.5) continue;
      over.push({ line: line.line, p: line.fair[0], under: line.fair[1], books: line.books });
    }
  }
  over.sort((a, b) => a.line - b.line);
  const bttsMain = mainLine(boards.bts);
  const btts = bttsMain ? bttsMain.fair[0] : null;
  const dnbMain = mainLine(boards.dnb);
  const dcMain = mainLine(boards.dc);
  const ahMain = mainLine(boards.ah);

  if (!outcomes && !over.length && btts === null) {
    return {
      available: false,
      reason: missing.length === Object.keys(MARKETS).length
        ? 'BetExplorer returned no odds board for this fixture'
        : `no usable prices (missing: ${missing.join(', ')})`,
      url: read.url,
      eventId: read.id,
      capturedAt,
      missing,
    };
  }

  const lambda = fitLambdas({ outcomes, over, btts }, prior);
  return {
    available: true,
    source: 'BetExplorer odds boards — every bookmaker de-vigged, then averaged',
    url: read.url,
    eventId: read.id,
    capturedAt,
    missing,
    boards,
    probabilities: {
      home: outcomes?.home ?? null,
      draw: outcomes?.draw ?? null,
      away: outcomes?.away ?? null,
      btts,
      over: Object.fromEntries(over.map((row) => [row.line, row.p])),
    },
    main: {
      '1x2': outcomeMain ? { books: outcomeMain.books, margin: outcomeBoard.margin } : null,
      ou: over.length ? { line: over[Math.floor(over.length / 2)].line, books: boards.ou.books, margin: boards.ou.margin } : null,
      bts: bttsMain ? { books: bttsMain.books, margin: boards.bts.margin } : null,
      dnb: dnbMain ? { books: dnbMain.books, margin: boards.dnb.margin } : null,
      dc: dcMain ? { books: dcMain.books, margin: null } : null,
      ah: ahMain ? { books: ahMain.books, margin: boards.ah.margin } : null,
    },
    // The side markets quote only goals; nothing on this source prices corners
    // or cards, so those two stay unpriced instead of being estimated.
    lambda,
  };
}

/**
 * Feed a market read into a simulation context.
 *
 * The engine's form factors are what it uses to finish and to shoot; both are
 * scaled by the same bounded multiplier per side, derived from the ratio of the
 * market's implied scoring rate to the form model's. The raw factors, the
 * multipliers and the resulting factors are all returned so the tilt can be
 * inspected and, if it is ever wrong, turned off by simply not attaching a
 * market.
 */
export function feedMarket(context, market) {
  if (!context) return { context, tilt: { applied: false, reason: 'no context to feed' } };
  if (!market?.available || !market?.lambda) {
    return {
      context: { ...context, market: market ? { ...market, tilt: null } : null },
      tilt: { applied: false, reason: market?.reason || 'no market read' },
    };
  }
  const form = priorFromContext(context).lambda;
  const marketLambda = market.lambda;
  const factorFor = (target, source) => {
    if (!(target > 0) || !(source > 0)) return 1;
    return Number(clamp(Math.pow(target / source, TILT_WEIGHT), TILT_BOUNDS[0], TILT_BOUNDS[1]).toFixed(3));
  };
  const multipliers = {
    home: factorFor(marketLambda.home, form.home),
    away: factorFor(marketLambda.away, form.away),
  };
  const tilt = {
    applied: true,
    form,
    market: marketLambda,
    multipliers,
    note: 'Market odds scaled the engine\'s finishing and shooting appetite, bounded to ±40% so the prices inform the match rather than replace it.',
  };
  const side = (input, name) => ({
    ...input,
    factors: {
      ...(input.factors || {}),
      finish: Number(clamp((input.factors?.finish ?? 1) * multipliers[name], 0.4, 2.2).toFixed(3)),
      shoot: Number(clamp((input.factors?.shoot ?? 1) * multipliers[name], 0.4, 1.8).toFixed(3)),
    },
  });
  return {
    context: {
      ...context,
      market: { ...market, tilt },
      home: side(context.home, 'home'),
      away: side(context.away, 'away'),
    },
    tilt,
  };
}

export const __test = { fairBoard, fitLambdas, gridRead, mainLine };
