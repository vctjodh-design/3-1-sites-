/**
 * The one call.
 *
 * The score grid prices every call an ordinary match market can carry. This
 * module reads all of them off the grid and returns the single one whose chance
 * of settling the wrong way is smallest. It is the same grid the match panel
 * shows, so the call and the probabilities beside it cannot drift apart.
 *
 * Nothing here is a certainty, and this module never pretends otherwise: the
 * number it returns is the grid's probability, and the measured hit rate beside
 * it on the card comes from scripts/banker.mjs re-running this exact choice
 * over held-out dates.
 */
import { MAX_GOALS } from './simulation.js';

/** Every call the grid can settle, with what has to happen for it to be right. */
export const MARKETS = [
  { id: 'goal', label: 'At least one goal', hit: (h, a) => h + a >= 1 },
  { id: 'over15', label: 'Over 1.5 goals', hit: (h, a) => h + a >= 2 },
  { id: 'over25', label: 'Over 2.5 goals', hit: (h, a) => h + a >= 3 },
  { id: 'over35', label: 'Over 3.5 goals', hit: (h, a) => h + a >= 4 },
  { id: 'under35', label: 'Under 3.5 goals', hit: (h, a) => h + a <= 3 },
  { id: 'under45', label: 'Under 4.5 goals', hit: (h, a) => h + a <= 4 },
  { id: 'homeScores', label: 'Home side scores', hit: (h) => h >= 1 },
  { id: 'awayScores', label: 'Away side scores', hit: (h, a) => a >= 1 },
  { id: 'dc1x', label: 'Home side or draw', hit: (h, a) => h >= a },
  { id: 'dcx2', label: 'Draw or away side', hit: (h, a) => h <= a },
  { id: 'dc12', label: 'Not a draw', hit: (h, a) => h !== a },
  { id: 'bttsNo', label: 'Not both teams score', hit: (h, a) => !(h > 0 && a > 0) },
  { id: 'btts', label: 'Both teams score', hit: (h, a) => h > 0 && a > 0 },
  { id: 'home', label: 'Home win', hit: (h, a) => h > a },
  { id: 'draw', label: 'Draw', hit: (h, a) => h === a },
  { id: 'away', label: 'Away win', hit: (h, a) => h < a },
];

const BY_ID = new Map(MARKETS.map((m) => [m.id, m]));

const logit = (p) => Math.log(Math.min(0.995, Math.max(0.005, p)) / (1 - Math.min(0.995, Math.max(0.005, p))));
const sigmoid = (z) => 1 / (1 + Math.exp(-Math.max(-30, Math.min(30, z))));

/**
 * Every market's mass on a score grid, most certain first.
 *
 * `calibration` is the per-market Platt fit written by scripts/banker.mjs. It is
 * what makes the markets comparable: a grid is usually overconfident about one
 * of them, and the call must not be handed to whichever market it overrates.
 * The raw grid probability stays on each row as `raw`.
 */
export function marketsFromCells(cells, maxGoals = MAX_GOALS, calibration = null) {
  const out = MARKETS.map((m) => ({ id: m.id, label: m.label, p: 0 }));
  let total = 0;
  for (let h = 0; h < maxGoals; h += 1) {
    for (let a = 0; a < maxGoals; a += 1) {
      const v = cells[h * maxGoals + a];
      if (!v) continue;
      total += v;
      for (let k = 0; k < MARKETS.length; k += 1) {
        if (MARKETS[k].hit(h, a)) out[k].p += v;
      }
    }
  }
  const norm = total > 0 ? 1 / total : 0;
  for (const m of out) {
    m.p *= norm;
    m.raw = m.p;
    const fit = calibration?.[m.id];
    if (fit) m.p = sigmoid(fit.a * logit(m.p) + fit.b);
  }
  out.sort((x, y) => y.p - x.p);
  return out;
}

/** Did that call settle right for this final score? */
export function hitOf(marketId, homeScore, awayScore) {
  const market = BY_ID.get(marketId);
  if (!market) return null;
  const h = Number(homeScore);
  const a = Number(awayScore);
  if (!Number.isFinite(h) || !Number.isFinite(a)) return null;
  return market.hit(h, a);
}

/** The call with the smallest chance of being wrong, plus its nearest rival. */
export function bankerFromCells(cells, maxGoals = MAX_GOALS, calibration = null) {
  const markets = marketsFromCells(cells, maxGoals, calibration);
  if (!markets.length) return null;
  const [top, second] = markets;
  return {
    id: top.id,
    label: top.label,
    p: top.p,
    runnerUp: second ? { id: second.id, label: second.label, p: second.p } : null,
    markets: markets.slice(0, 6).map((m) => ({ id: m.id, label: m.label, p: m.p, raw: m.raw })),
  };
}
