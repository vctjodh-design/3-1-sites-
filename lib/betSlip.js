/**
 * The bet slip: one priced combination out of a set of simulated fixtures.
 *
 * The engine answers a fixture with probabilities, not prices. This module reads
 * the same fixture's de-vigged boards for the prices, turns every market the
 * simulation actually models into a leg, and then chooses one combination:
 *
 *   - at most one leg per fixture, so the slip never repeats the same match;
 *   - at most `maxLegs` legs;
 *   - combined decimal odds close to the total the caller asked for;
 *   - among the combinations that land on that total, the one whose legs have
 *     the highest product of probabilities (the highest chance of all of them
 *     coming in).
 *
 * The probability on a leg is the simulation's own pooled read (the same blended
 * number the prediction tiles show), never the bookmaker's. The price is the
 * average of the prices BetExplorer's books posted for that selection, with the
 * margin left in, so the combined odds are close to what a slip would actually
 * pay rather than a margin-free fantasy.
 *
 * Markets the simulation does not model are not invented here: Asian handicap
 * needs a line probability the engine does not produce and corners/cards have
 * no quoted board on this source, so all three are left out and reported.
 */

const MIN_ODDS = 1.01;

const clamp = (value, lo, hi) => (value < lo ? lo : value > hi ? hi : value);
const finite = (value) => typeof value === 'number' && Number.isFinite(value);
const round2 = (value) => Math.round(value * 100) / 100;

/** The line a board is really quoted on: the one the most books posted. */
function mainLine(read) {
  if (!read?.lines?.length) return null;
  return read.lines.slice().sort((a, b) => (b.books || 0) - (a.books || 0) || (a.line ?? 0) - (b.line ?? 0))[0];
}

/**
 * A leg's price: the average quoted price across books. Where a board came back
 * without quoted prices, the de-vigged fair probability is turned back into a
 * fair price so the leg is still usable and the caller can see the difference.
 */
function priceOf(read, column) {
  const quoted = read?.quoted?.[column];
  if (finite(quoted) && quoted > MIN_ODDS) return { odds: quoted, source: 'quoted' };
  const fair = read?.fair?.[column];
  if (finite(fair) && fair > 0 && fair < 1) return { odds: 1 / fair, source: 'fair' };
  return null;
}

function lineAt(read, wanted) {
  if (!read?.lines?.length) return null;
  const exact = read.lines.find((line) => finite(line.line) && Math.abs(line.line - wanted) < 1e-9);
  if (exact) return exact;
  return read.lines
    .filter((line) => finite(line.line))
    .sort((a, b) => Math.abs(a.line - wanted) - Math.abs(b.line - wanted))[0] || null;
}

/**
 * Every priced leg one simulated fixture offers. `analysis` is the adaptive
 * run's result (the same object the prediction tiles read), `market` is the
 * snapshot the run was fed, whose boards carry the quoted prices.
 */
export function legsFor(analysis, market) {
  const boards = market?.boards || {};
  const legs = [];
  const add = (leg) => {
    if (!leg || !(leg.odds > MIN_ODDS) || !(leg.p > 0) || !(leg.p < 1)) return;
    legs.push({
      market: leg.market,
      marketLabel: leg.marketLabel,
      selection: leg.selection,
      selectionLabel: leg.selectionLabel,
      odds: round2(leg.odds),
      p: Number(clamp(leg.p, 0.001, 0.999).toFixed(4)),
      edge: Number((leg.p * leg.odds - 1).toFixed(4)),
      priceSource: leg.priceSource || 'quoted',
    });
  };

  const outcomes = Object.fromEntries((analysis?.outcomes || []).map((row) => [row.key, row.consensusP]));

  // 1X2: the simulation's pooled outcome read against the 1X2 board.
  const outcomeBoard = mainLine(boards['1x2']);
  if (outcomeBoard && finite(outcomes.home) && finite(outcomes.draw) && finite(outcomes.away)) {
    [
      ['home', 0, 'Home win', '1'],
      ['draw', 1, 'Draw', 'X'],
      ['away', 2, 'Away win', '2'],
    ].forEach(([key, column, label, selection]) => {
      const price = priceOf(outcomeBoard, column);
      if (!price) return;
      add({
        market: '1x2',
        marketLabel: '1X2',
        selection,
        selectionLabel: label,
        odds: price.odds,
        p: outcomes[key],
        priceSource: price.source,
      });
    });
  }

  // Both teams to score.
  const bttsRead = analysis?.markets?.btts;
  const bttsBoard = mainLine(boards.bts);
  if (bttsRead && bttsBoard) {
    [
      [0, 'yes', 'Both teams score — yes'],
      [1, 'no', 'Both teams score — no'],
    ].forEach(([column, selection, label]) => {
      const price = priceOf(bttsBoard, column);
      if (!price) return;
      add({
        market: 'btts',
        marketLabel: 'BTTS',
        selection,
        selectionLabel: label,
        odds: price.odds,
        p: selection === 'yes' ? bttsRead.yes : bttsRead.no,
        priceSource: price.source,
      });
    });
  }

  // The 2.5-goal line, the one the simulation reports.
  const ouRead = analysis?.markets?.ou25;
  const ouBoard = lineAt(boards.ou, 2.5);
  if (ouRead && ouBoard) {
    [
      [0, 'over', `Over ${ouBoard.line} goals`],
      [1, 'under', `Under ${ouBoard.line} goals`],
    ].forEach(([column, selection, label]) => {
      const price = priceOf(ouBoard, column);
      if (!price) return;
      add({
        market: 'ou25',
        marketLabel: 'Total goals',
        selection,
        selectionLabel: label,
        odds: price.odds,
        p: selection === 'over' ? ouRead.yes : ouRead.no,
        priceSource: price.source,
      });
    });
  }

  // Draw no bet is a 1X2 read with the draw removed, which the outcome shares
  // already give: home / (home + away).
  const dnbBoard = mainLine(boards.dnb);
  if (dnbBoard && finite(outcomes.home) && finite(outcomes.away) && outcomes.home + outcomes.away > 0) {
    const homeShare = outcomes.home / (outcomes.home + outcomes.away);
    [
      [0, homeShare, 'Draw no bet — home'],
      [1, 1 - homeShare, 'Draw no bet — away'],
    ].forEach(([column, p, label]) => {
      const price = priceOf(dnbBoard, column);
      if (!price) return;
      add({
        market: 'dnb',
        marketLabel: 'Draw no bet',
        selection: column === 0 ? 'home' : 'away',
        selectionLabel: label,
        odds: price.odds,
        p,
        priceSource: price.source,
      });
    });
  }

  // Double chance, read straight off the same outcome shares.
  const dcBoard = mainLine(boards.dc);
  if (dcBoard && finite(outcomes.home) && finite(outcomes.draw) && finite(outcomes.away)) {
    [
      [0, outcomes.home + outcomes.draw, 'Double chance — 1X'],
      [1, outcomes.home + outcomes.away, 'Double chance — 12'],
      [2, outcomes.draw + outcomes.away, 'Double chance — X2'],
    ].forEach(([column, p, label]) => {
      const price = priceOf(dcBoard, column);
      if (!price) return;
      add({
        market: 'dc',
        marketLabel: 'Double chance',
        selection: ['1X', '12', 'X2'][column],
        selectionLabel: label,
        odds: price.odds,
        p,
        priceSource: price.source,
      });
    });
  }

  return legs;
}

/**
 * Choose one leg per fixture so the combined odds land on `targetOdds` and the
 * combined probability is as high as it can be.
 *
 * This is a knapsack over a quantised log-odds axis: each fixture can be skipped
 * or contribute exactly one leg, and every reachable total keeps the best
 * (highest) log-probability found for it. Quantising at 1% of odds keeps the
 * states bounded while staying finer than a price move. Combinations closest to
 * the target's tolerance are preferred, then the one with the highest combined
 * chance; if nothing reaches the tolerance the closest total is returned and
 * `insideTolerance` says so.
 */
export function buildSlip(fixtures, { targetOdds = 5, maxLegs = 5, tolerance = 0.06 } = {}) {
  const target = clamp(Number(targetOdds) || 5, 1.2, 200);
  const legsCap = clamp(Math.round(Number(maxLegs) || 5), 1, 10);
  const window = clamp(Number(tolerance) || 0.06, 0.01, 0.25);
  const step = 0.01;
  const ceiling = Math.log(target * (1 + window * 3));
  const bins = Math.max(1, Math.ceil(ceiling / step));
  let states = new Array(bins + 1).fill(null);
  states[0] = { logOdds: 0, logP: 0, legs: [] };

  for (const fixture of fixtures) {
    const next = states.slice();
    for (const leg of fixture.legs || []) {
      if (!(leg.odds > MIN_ODDS) || !(leg.p > 0) || !(leg.p < 1)) continue;
      const logOdds = Math.log(leg.odds);
      const logP = Math.log(leg.p);
      for (let bin = 0; bin <= bins; bin += 1) {
        const from = states[bin];
        if (!from || from.legs.length >= legsCap) continue;
        const total = from.logOdds + logOdds;
        if (total > ceiling) continue;
        const index = Math.min(bins, Math.round(total / step));
        const candidate = {
          logOdds: total,
          logP: from.logP + logP,
          legs: from.legs.concat([{ ...leg, fixture }]),
        };
        if (!next[index] || candidate.logP > next[index].logP) next[index] = candidate;
      }
    }
    states = next;
  }

  const options = states
    .filter((state) => state && state.legs.length)
    .map((state) => ({
      odds: Math.exp(state.logOdds),
      p: Math.exp(state.logP),
      legs: state.legs,
    }));
  const inside = options.filter((option) => Math.abs(option.odds - target) / target <= window);
  const pool = inside.length ? inside : options;
  pool.sort((a, b) =>
    inside.length
      ? b.p - a.p || Math.abs(a.odds - target) - Math.abs(b.odds - target)
      : Math.abs(a.odds - target) - Math.abs(b.odds - target) || b.p - a.p,
  );
  const best = pool[0] || null;
  if (!best) {
    return {
      found: false,
      targetOdds: target,
      maxLegs: legsCap,
      odds: null,
      probability: null,
      edge: null,
      insideTolerance: false,
      legs: [],
      reason: 'no priced leg was available on the fixtures that were simulated',
    };
  }
  const legs = best.legs.map((leg) => ({
    home: leg.fixture.home,
    away: leg.fixture.away,
    league: leg.fixture.league || '',
    time: leg.fixture.time || '',
    key: leg.fixture.key || '',
    market: leg.market,
    marketLabel: leg.marketLabel,
    selection: leg.selection,
    selectionLabel: leg.selectionLabel,
    odds: leg.odds,
    p: leg.p,
    edge: leg.edge,
    priceSource: leg.priceSource,
  }));
  const odds = round2(legs.reduce((product, leg) => product * leg.odds, 1));
  const probability = Number(legs.reduce((product, leg) => product * leg.p, 1).toFixed(4));
  return {
    found: true,
    targetOdds: target,
    maxLegs: legsCap,
    odds,
    probability,
    edge: Number((probability * odds - 1).toFixed(4)),
    insideTolerance: inside.length > 0,
    tolerance: window,
    legs,
    reason: null,
  };
}

export const __test = { mainLine, priceOf, lineAt };
