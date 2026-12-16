/**
 * Corners and cards, the two markets the pitch engine does not play out.
 *
 * `lib/liveMatch.js` models goals: possession, passes, shots, saves. It never
 * awards a corner or books a player, so there is no pitch event to count. These
 * two markets are therefore read from the same pre-match record the goals are
 * read from — each side's own corners and bookings per match, shrunk toward the
 * league mean so a club with two stored matches is not taken as finished — and
 * drawn once per replay from that replay's own seed.
 *
 * Cards are the bookings total: a straight red is recorded in only a few of the
 * stored match rows (a null there means the source did not publish it, not that
 * none was shown), so a per-side red rate out of those rows would be noise. The
 * league's average red-card count is added to the booking mean instead, which
 * keeps a sent-off player's card in the total without pretending the sample
 * measured it.
 *
 * Nothing here is guessed: a side with no recorded corners contributes the
 * league mean, and the answer carries the number of replays it was drawn from
 * plus the same Wilson band the goal markets report.
 */

const LEAGUE_CORNERS = 5.15; // corners per side per match
const LEAGUE_YELLOWS = 1.95; // bookings per side per match
const LEAGUE_REDS = 0.05; // reds per side per match
const SHRINK = 6; // matches of prior weight behind a side's own rate

const clamp = (value, lo, hi) => (value < lo ? lo : value > hi ? hi : value);
const finite = (value) => typeof value === 'number' && Number.isFinite(value);

function shrink(value, prior, played) {
  if (!finite(value)) return prior;
  return (value * played + prior * SHRINK) / (played + SHRINK);
}

/** One side's own corner and booking rates, shrunk toward the league mean. */
function sideRates(side) {
  const perMatch = side?.perMatch || {};
  const played = Math.min(20, Array.isArray(side?.matches) ? side.matches.length : 0);
  return {
    corners: shrink(perMatch.corners, LEAGUE_CORNERS, played),
    yellows: shrink(perMatch.yellowCards, LEAGUE_YELLOWS, played),
  };
}

/**
 * The expected totals for this fixture: both sides' own rates added, which is
 * all the pre-match record supports. The caps only stop a small sample from
 * producing an impossible match.
 */
export function setPieceLambdas(context) {
  const home = sideRates(context?.home);
  const away = sideRates(context?.away);
  return {
    corners: clamp(home.corners + away.corners, 2, 26),
    cards: clamp(home.yellows + away.yellows + LEAGUE_REDS * 2, 0.4, 12),
  };
}

/** One Poisson draw, Knuth's method: the rates here are small. */
function poissonDraw(random, lambda) {
  const limit = Math.exp(-Math.max(0, lambda));
  let k = 0;
  let p = 1;
  do {
    k += 1;
    p *= random();
  } while (p > limit && k < 60);
  return k - 1;
}

/**
 * One replay's corners and cards. `random` is that replay's seeded stream, so
 * the same fixture and seed produce the same totals, and a run split across
 * cores produces the same ones as a single process.
 */
export function drawSetPieces(random, lambdas) {
  return {
    corners: poissonDraw(random, lambdas.corners),
    cards: poissonDraw(random, lambdas.cards),
  };
}
