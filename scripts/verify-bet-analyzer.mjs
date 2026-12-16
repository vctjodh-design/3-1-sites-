/**
 * Verifies the bet analyzer two ways.
 *
 *  1. Structural: the board payload for a real date carries, for every fixture,
 *     a stat read per supported market with over and under that add to 1, a
 *     ranked surest pick, and an explicit list of the markets the store cannot
 *     answer.
 *
 *  2. Walk-forward: the same reads are replayed over every stored match in date
 *     order, using only matches before each date, and the surest selection is
 *     checked against what actually happened. That is the only way to say
 *     whether the number on the row means anything: a "surest" pick that hits
 *     no more often than a coin is not sure.
 *
 * No model is retrained here; the stat markets are rates reads by construction,
 * and the script says what they were worth on the store rather than assuming.
 *
 * Run: node scripts/verify-bet-analyzer.mjs [YYYY-MM-DD]
 */
import {
  STAT_MARKETS,
  MIN_SIDE_MATCHES,
  storedMatches,
  emptyState,
  addMatchToState,
  stateForDate,
  readsFor,
  surestBet,
} from '../lib/betAnalyzer.js';
import { boardForDate } from '../lib/unexpectedPredict.js';

let failures = 0;
const check = (ok, label, detail = '') => {
  if (!ok) failures += 1;
  console.log(`${ok ? 'ok  ' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`);
};

const date = process.argv[2] || '2026-12-07';
const close = (a, b, tol = 1e-6) => Math.abs(a - b) <= tol;

/* ---------------------------------------------------------- 1. structure */

console.log(`\n== structure: board for ${date}`);
let board;
try {
  board = boardForDate(date);
} catch (error) {
  console.log(`FAIL  board threw: ${error.message}`);
  process.exit(1);
}
check(board.count > 0, 'board has fixtures', `${board.count}`);
const withAnalyzer = board.fixtures.filter((f) => f.analyzer && (f.analyzer.candidates || []).length).length;
check(
  board.fixtures.length > 0 && withAnalyzer === board.count && !('surest' in board),
  'every fixture carries its own analyzer and no date-wide ranking is sent',
  `${withAnalyzer}/${board.count} fixtures`
);
check(
  board.fixtures[0] && board.fixtures[0].analyzer && board.fixtures[0].analyzer.markets.length === STAT_MARKETS.length,
  'each fixture lists one read per supported stat market'
);

let missingAnalyzer = 0;
let thinRanked = 0;
let statSelections = 0;
let badProb = 0;
let badSplit = 0;
let orderErrors = 0;
let unchecked = 0;
let offered = 0;
let blocked = 0;
let blockErrors = 0;
let cleanPicks = 0;
let medianCoverage = [];
for (const f of board.fixtures) {
  if (!f.analyzer || !(f.analyzer.candidates || []).length) {
    missingAnalyzer += 1;
    continue;
  }
  const all = f.analyzer.candidates;
  // The pick is the highest-ranked candidate that cleared the last 7, or the
  // highest-ranked unchecked one when nothing cleared it. A failed candidate is
  // never the pick, however likely it is.
  const open = all.filter((c) => !c.recent || c.recent.ok !== false);
  const expected = open.find((c) => c.recent && c.recent.ok === true) || open[0] || null;
  if ((f.analyzer.best ? f.analyzer.best.label : null) !== (expected ? expected.label : null)) {
    orderErrors += 1;
  }
  if (f.analyzer.best && f.analyzer.best.recent && f.analyzer.best.recent.ok === false) blockErrors += 1;
  if (f.analyzer.best) offered += 1;
  else blocked += 1;
  if (f.analyzer.best && f.analyzer.best.recent && f.analyzer.best.recent.ok === true) cleanPicks += 1;
  for (const c of all) {
    if (!c.recent || c.recent.window !== 7) unchecked += 1;
  }
  for (const c of all) {
    if (!(c.p > 0 && c.p < 1)) badProb += 1;
    if (c.source === 'stat') {
      const read = f.analyzer.markets.find((m) => m.id === c.market);
      if (!read || read.rankable === false) thinRanked += 1;
    }
  }
  if (all.some((c, i) => i > 0 && c.p > all[i - 1].p)) orderErrors += 1;
  for (const r of f.analyzer.markets) {
    if (!r.available) continue;
    for (const l of r.lines) {
      statSelections += 1;
      if (!close(l.over + l.under, 1)) badSplit += 1;
    }
    medianCoverage.push(r.coverage.home, r.coverage.away);
  }
}
check(missingAnalyzer === 0, 'every fixture carries its analyzed candidates', `${missingAnalyzer} missing`);
check(offered + blocked === board.count, 'every candidate set resolves to a pick or a named block', `${offered} offered, ${blocked} fully held back`);
check(unchecked === 0, 'every candidate carries a last-7 verdict', `${unchecked} without one`);
check(blockErrors === 0, 'no candidate that failed the last 7 is offered as the pick', `${blockErrors} offered`);
console.log(
  `info  ${offered} of ${board.count} fixtures offer a pick, ${cleanPicks} of them cleared the last 7; ` +
    `${blocked} are fully held back`
);
check(badProb === 0, 'every analysed probability is inside (0,1)');
check(badSplit === 0, 'over + under = 1 on every stat line', `${statSelections} stat lines`);
check(orderErrors === 0, 'the opening analyzer lists every candidate, best first');
check(thinRanked === 0, 'no stat line is ranked without stored matches on both sides');

medianCoverage = medianCoverage.sort((a, b) => a - b);
const med = medianCoverage.length ? medianCoverage[Math.floor(medianCoverage.length / 2)] : 0;
check(medianCoverage.length > 0, 'stat reads carry their sample size', `median side has ${med} stored matches`);

// The leak check: the state used by the board must equal a state replayed by
// hand from strictly earlier matches, or a read is seeing its own fixture.
const sample = storedMatches();
const fixtureNow = board.fixtures.find((f) => f.analyzer && f.analyzer.best && f.analyzer.best.source === 'stat');
if (fixtureNow) {
  const manual = emptyState();
  for (const m of sample) {
    if (m.date >= date) break;
    addMatchToState(manual, m);
  }
  const a = readsFor(manual, { home: fixtureNow.home, away: fixtureNow.away });
  const b = readsFor(stateForDate(date), { home: fixtureNow.home, away: fixtureNow.away });
  const same = a.every((r, i) => !r.available || (close(r.expected, b[i].expected, 1e-9) && close(r.lines[0].over, b[i].lines[0].over, 1e-9)));
  check(same, 'reads use only matches before the date', `${fixtureNow.home} v ${fixtureNow.away}`);
}

/* -------------------------------------------------------- 2. walk-forward */

console.log('\n== walk-forward: the surest stat pick on every stored match');
const MIN_TEAM_MATCHES = MIN_SIDE_MATCHES;
const byDate = new Map();
for (const m of sample) {
  if (!byDate.has(m.date)) byDate.set(m.date, []);
  byDate.get(m.date).push(m);
}

const state = emptyState();
const bands = new Map();
const marketStats = new Map();
let picks = 0;
let hits = 0;
let skippedNoEvidence = 0;

for (const [matchDate, matches] of [...byDate.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
  for (const m of matches) {
    const reads = readsFor(state, { home: m.home, away: m.away }).filter(
      (r) =>
        r.available &&
        r.coverage.home >= MIN_TEAM_MATCHES &&
        r.coverage.away >= MIN_TEAM_MATCHES &&
        m.stats[r.id] &&
        m.stats[r.id].home != null &&
        m.stats[r.id].away != null
    );
    if (!reads.length) {
      skippedNoEvidence += 1;
      continue;
    }
    const bet = surestBet({ statReads: reads });
    if (!bet || !bet.best) continue;
    const best = bet.best;
    const actual = m.stats[best.market].home + m.stats[best.market].away;
    const won = best.side === 'over' ? actual > best.line : actual < best.line;
    picks += 1;
    if (won) hits += 1;

    const band = Math.floor(best.p * 20) / 20;
    const row = bands.get(band) || { n: 0, hits: 0 };
    row.n += 1;
    if (won) row.hits += 1;
    bands.set(band, row);

    const mrow = marketStats.get(best.market) || { n: 0, hits: 0 };
    mrow.n += 1;
    if (won) mrow.hits += 1;
    marketStats.set(best.market, mrow);
  }
  for (const m of matches) addMatchToState(state, m);
}

const pctFmt = (v) => `${(v * 100).toFixed(1)}%`;
console.log(
  `${picks.toLocaleString()} surest stat picks with both sides at ${MIN_TEAM_MATCHES}+ stored matches ` +
    `(${skippedNoEvidence.toLocaleString()} matches skipped for thin evidence)`
);
console.log(`overall: ${pctFmt(hits / picks)} of ${picks.toLocaleString()}`);
check(picks > 1000, 'walk-forward had enough matches to mean something', `${picks.toLocaleString()}`);

for (const band of [...bands.keys()].sort((a, b) => a - b)) {
  const row = bands.get(band);
  if (row.n < 50) continue;
  const rate = row.hits / row.n;
  const claimed = band + 0.025;
  console.log(
    `  ${pctFmt(band)}+ band: hit ${pctFmt(rate)} of ${row.n.toLocaleString()} (claimed ~${pctFmt(claimed)})`
  );
}

console.log('\nby market:');
for (const [id, row] of [...marketStats.entries()].sort((a, b) => b[1].n - a[1].n)) {
  console.log(`  ${id.padEnd(16)} ${pctFmt(row.hits / row.n)} of ${row.n.toLocaleString()}`);
}

// A surest pick must at least beat the base rate of the market it is picked
// from; otherwise the "surest" label is decoration.
const overall = hits / picks;
check(overall > 0.5, 'the surest pick beats a coin overall', pctFmt(overall));
const highBand = [...bands.entries()].filter(([b]) => b >= 0.75).reduce(
  (acc, [, r]) => ({ n: acc.n + r.n, hits: acc.hits + r.hits }),
  { n: 0, hits: 0 }
);
if (highBand.n >= 50) {
  check(
    highBand.hits / highBand.n > 0.6,
    'picks at 75%+ are right more than 60% of the time',
    `${pctFmt(highBand.hits / highBand.n)} of ${highBand.n.toLocaleString()}`
  );
}

console.log(`\n${failures === 0 ? 'all checks passed' : `${failures} check(s) failed`}`);
process.exit(failures === 0 ? 0 : 1);
