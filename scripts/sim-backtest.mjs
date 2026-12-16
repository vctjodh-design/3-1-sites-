#!/usr/bin/env node
/**
 * Backtest the live engine on a stored past date's fixture list.
 *
 * The schedule and the input record come from the fixtures; the stored result is
 * read only to mark the replay. Each fixture gets its own adaptive run, so the
 * number of replays shown is the count the stopping rule actually chose.
 *
 *   node scripts/sim-backtest.mjs                       # newest past stored date
 *   node scripts/sim-backtest.mjs --date 2026-12-03 --limit 6 --runs 36
 *
 * Writes the same report the API returns to data/sim-backtest.json.
 */

import { runBacktest, writeBacktestReport } from '../lib/simBacktest.js';
import { OUTCOME_LABELS } from '../lib/simSelect.js';
import { upcomingDates } from '../lib/upcoming.js';

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const index = args.findIndex((arg) => arg === `--${name}`);
  return index >= 0 && args[index + 1] !== undefined ? args[index + 1] : fallback;
};

const today = new Date().toISOString().slice(0, 10);
const latestPast = upcomingDates()
  .filter((entry) => entry.date < today)
  .map((entry) => entry.date)
  .pop();
const date = option('date', latestPast);
if (!date) {
  console.error('No stored fixture date is in the past; pass --date YYYY-MM-DD.');
  process.exit(1);
}
const limit = Math.max(1, Math.min(12, Number(option('limit', 4)) || 4));
const maxRuns = Math.max(8, Math.min(60, Number(option('runs', 30)) || 30));
const minRuns = Math.max(4, Math.min(maxRuns, Number(option('min', 12)) || 12));

const pct = (value, digits = 1) => `${(value * 100).toFixed(digits)}%`;

try {
  console.log(`Backtesting ${date}: up to ${limit} fixtures, ${minRuns}–${maxRuns} replays each.\n`);
  const report = await runBacktest({ date, limit, minRuns, maxRuns });
  const { summary, fixtures } = report;

  for (const row of fixtures) {
    const score = `${row.actual.home}-${row.actual.away}`;
    const marks = [
      row.hit.outcome ? 'outcome ✓' : 'outcome ✗',
      row.hit.exact ? 'score ✓' : row.hit.top3 ? 'top3 ✓' : 'score ✗',
    ].join(' · ');
    console.log(
      `${row.home} v ${row.away}\n` +
        `  pick    ${OUTCOME_LABELS[row.pick]} ${pct(row.pickP)} (${row.runs} replays, ${row.stopReason})\n` +
        `  top 3   ${row.consensusTop3.join(' · ')}   [frequency: ${row.frequencyTop3.join(' · ')}]\n` +
        `  actual  ${score} ${OUTCOME_LABELS[row.actual.outcome]}   ${marks}`,
    );
  }

  const s = summary;
  console.log('\nSummary');
  console.log(`  consensus outcome hit   ${s.outcome}/${s.fixtures}`);
  console.log(`  frequency outcome hit   ${s.outcomeFrequency}/${s.fixtures}`);
  console.log(`  exact score, top 1      ${s.exact}/${s.fixtures}`);
  console.log(`  exact score, top 3      ${s.top3}/${s.fixtures}`);
  console.log(`  outcome inside top 3    ${s.outcomeInTop3}/${s.fixtures}`);
  console.log(`  Brier                   ${s.brier?.toFixed(3)}   (frequency-only top1 exact: ${s.exactFrequency}/${s.fixtures}, top3: ${s.top3Frequency}/${s.fixtures})`);
  console.log(`  log loss                ${s.logLoss?.toFixed(3)}`);
  console.log(`  mean goals error        ${s.goalsMae?.toFixed(2)}`);
  console.log(`  replays used            ${s.runs.min}–${s.runs.max} (mean ${s.runs.mean?.toFixed(1)}), ${s.settled} settled before the budget`);
  console.log(`  wall time               ${(s.elapsedMs / 1000).toFixed(0)} s`);

  const file = writeBacktestReport(report);
  if (file) console.log(`\nReport written to ${file}`);
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
