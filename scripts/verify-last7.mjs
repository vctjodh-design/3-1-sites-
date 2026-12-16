/**
 * Does the last-7 check help?
 *
 * The rule holds a pick back when it would have missed at least once in the
 * window matches both sides played before the fixture. That is a strong claim —
 * that recent misses predict the next one — so it is measured here instead of
 * asserted. Every stored match is walked in date order; the check only ever
 * sees matches dated before it, and the pick is then scored against what the
 * match actually did.
 *
 * The number to read is the difference between the "all" column (every pick the
 * rule kept or held) and the "kept" column (the picks it let through). If the
 * kept rate is not higher, the rule removes volume without adding accuracy and
 * should be softened, not trusted.
 *
 * Run: node scripts/verify-last7.mjs
 */
import { storedMatches } from '../lib/betAnalyzer.js';
import { WINDOW, checkPick, recordMatch } from '../lib/recentForm.js';

const OUTCOMES = [
  { group: 'result', outcome: 'home_win', label: 'home win' },
  { group: 'result', outcome: 'draw', label: 'draw' },
  { group: 'result', outcome: 'away_win', label: 'away win' },
  { group: 'goals', outcome: 'over25', label: 'over 2.5' },
  { group: 'goals', outcome: 'under25', label: 'under 2.5' },
  { group: 'btts', outcome: 'btts_yes', label: 'BTTS yes' },
  { group: 'btts', outcome: 'btts_no', label: 'BTTS no' },
];

let failures = 0;
const check = (ok, label, detail = '') => {
  if (!ok) failures += 1;
  console.log(`${ok ? 'ok  ' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`);
};

const actualOutcome = (match) => {
  const home = match.stats.goals.home;
  const away = match.stats.goals.away;
  if (home == null || away == null) return {};
  return {
    home_win: home > away,
    draw: home === away,
    away_win: home < away,
    over25: home + away > 2.5,
    under25: home + away < 2.5,
    btts_yes: home > 0 && away > 0,
    btts_no: !(home > 0 && away > 0),
  };
};

const byDate = new Map();
for (const match of storedMatches()) {
  if (!byDate.has(match.date)) byDate.set(match.date, []);
  byDate.get(match.date).push(match);
}

// A budget of n means "up to n misses in the window is still offered". Zero is
// the rule as asked; the wider budgets are measured so the cost of strictness
// is a number, not a guess.
const BUDGETS = [0, 1, 2];
const form = new Map();
const tally = new Map(
  OUTCOMES.map((o) => [
    o.outcome,
    {
      all: 0,
      allHits: 0,
      kept: BUDGETS.map(() => ({ n: 0, hits: 0 })),
      unchecked: 0,
    },
  ])
);
let allPicks = 0;

for (const [, matches] of [...byDate.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
  for (const match of matches) {
    const truth = actualOutcome(match);
    if (!Object.keys(truth).length) continue;
    for (const o of OUTCOMES) {
      const row = tally.get(o.outcome);
      const verdict = checkPick(form, match, { group: o.group, outcome: o.outcome });
      if (verdict.ok === null) {
        row.unchecked += 1;
        continue;
      }
      const hit = truth[o.outcome];
      row.all += 1;
      allPicks += 1;
      if (hit) row.allHits += 1;
      BUDGETS.forEach((budget, i) => {
        if (verdict.misses > budget) return;
        row.kept[i].n += 1;
        if (hit) row.kept[i].hits += 1;
      });
    }
  }
  for (const match of matches) recordMatch(form, match);
}

const pctFmt = (v) => `${(v * 100).toFixed(1)}%`;
console.log(`\nwindow ${WINDOW} · ${allPicks.toLocaleString()} checkable picks\n`);
console.log(`outcome       all rate   keeps 0     keeps <=1   keeps <=2`);
const totals = BUDGETS.map(() => ({ n: 0, hits: 0 }));
let allHits = 0;
for (const o of OUTCOMES) {
  const row = tally.get(o.outcome);
  if (!row.all) continue;
  allHits += row.allHits;
  const cells = row.kept.map((k, i) => {
    totals[i].n += k.n;
    totals[i].hits += k.hits;
    return `${pctFmt(k.n ? k.hits / k.n : 0).padStart(6)}/${String(k.n).padStart(5)}`;
  });
  console.log(`${o.label.padEnd(12)} ${pctFmt(row.allHits / row.all).padStart(7)}    ${cells.join('  ')}`);
}

const allRate = allHits / allPicks;
console.log('');
for (const [i, budget] of BUDGETS.entries()) {
  const keptRate = totals[i].n ? totals[i].hits / totals[i].n : 0;
  const share = totals[i].n / allPicks;
  console.log(
    `budget ${budget}: keeps ${totals[i].n.toLocaleString()} picks (${pctFmt(share)}), hits ${pctFmt(keptRate)} ` +
      `vs ${pctFmt(allRate)} for every pick (${((keptRate - allRate) * 100).toFixed(1)} pts)`
  );
}

const keptRate = totals[0].n ? totals[0].hits / totals[0].n : 0;
check(allRate > 0, 'the corpus has checkable picks', `${allPicks.toLocaleString()}`);
check(
  totals[0].n > 100,
  'the strict rule keeps a measurable set of picks',
  `${totals[0].n.toLocaleString()} of ${allPicks.toLocaleString()} (${pctFmt(totals[0].n / allPicks)})`
);
check(keptRate > allRate, 'picks that pass the strict check land more often than picks in general', `${pctFmt(keptRate)} vs ${pctFmt(allRate)}`);

console.log(`\n${failures === 0 ? 'all checks passed' : `${failures} check(s) failed`}`);
process.exit(failures === 0 ? 0 : 1);
