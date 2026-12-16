#!/usr/bin/env node
/**
 * Bulk historical backfill.
 *
 *   node scripts/backfill.mjs probe 2024-09-14 2019-03-02 …
 *   node scripts/backfill.mjs run 2022-07-01 2026-06-30 [--concurrency 2] [--stop-after N] [--dry-run]
 *
 * `probe` reports what the archive still serves for a date (no writes).
 * `run` walks every date in the range through the bulk lane: finished fixtures
 * with final scores and 1X2 prices, stored through the same idempotent upsert
 * the full pipeline uses. No StatsHub/Soccerway detail calls are made.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getFixtures } from '../lib/betexplorer.js';
import { backfillRange, enumerateDateRange, backfillDate } from '../lib/backfill.js';
import { databaseStats, storageInfo } from '../lib/storage.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SUMMARY_FILE = path.join(__dirname, '..', 'data', 'backfill-summary.json');

const args = process.argv.slice(2);
const command = args[0];
const flags = {};
const positional = [];
for (let i = 1; i < args.length; i += 1) {
  const arg = args[i];
  if (arg.startsWith('--')) {
    const [key, value] = arg.slice(2).split('=');
    if (value !== undefined) flags[key] = value;
    else if (args[i + 1] && !args[i + 1].startsWith('--')) { flags[key] = args[i + 1]; i += 1; }
    else flags[key] = true;
  } else positional.push(arg);
}

const log = (line) => {
  const text = `${new Date().toISOString()} ${line}`;
  console.log(text);
};

async function probe(dates) {
  for (const date of dates) {
    const started = Date.now();
    try {
      const fixtures = await getFixtures(date);
      const matches = (fixtures.leagues || []).flatMap((l) => l.matches || []);
      const finished = matches.filter(
        (m) => m.state === 'finished' && Number.isFinite(Number(m.homeScore)) && Number.isFinite(Number(m.awayScore)),
      );
      const withOdds = finished.filter((m) => Array.isArray(m.odds) && m.odds.every((v) => Number(v) > 1)).length;
      log(`[probe] ${date} leagues ${(fixtures.leagues || []).length} · matches ${matches.length} · finished ${finished.length} · odds ${withOdds} · ${Date.now() - started}ms`);
    } catch (error) {
      log(`[probe] ${date} ERROR: ${error.message}`);
    }
  }
}

async function run() {
  const [start, end] = positional;
  if (!start || !end) {
    console.error('usage: backfill.mjs run <start YYYY-MM-DD> <end YYYY-MM-DD> [--concurrency N] [--stop-after N] [--dry-run]');
    process.exit(1);
  }
  const concurrency = Number(flags.concurrency) || 2;
  const stopAfter = Number(flags['stop-after']) || 0;
  const dryRun = Boolean(flags['dry-run']);

  const before = { rows: storageInfo().matches, stats: databaseStats() };
  const totalDates = enumerateDateRange(start, end).length;
  log(`[backfill] ${start} → ${end} · ${totalDates} dates · concurrency ${concurrency}${dryRun ? ' · DRY RUN' : ''}`);
  log(`[backfill] rows before: ${before.rows} · dates before: ${before.stats.dates.count}`);

  let written = 0;
  const summary = await backfillRange(start, end, {
    concurrency,
    dryRun,
    stopAfter,
    log,
    onDate: (_result, running) => {
      written += 1;
      if (written % 10 === 0 || written === totalDates) {
        log(`[backfill] progress ${written}/${totalDates} dates · stored ${running.matches} · errors ${running.errors.length} · rows ${storageInfo().matches}`);
      }
    },
  });

  summary.beforeRows = before.rows;
  summary.newRows = summary.rows - before.rows;
  summary.datesBefore = before.stats.dates.count;
  summary.datesAfter = summary.stats.dates.count;
  summary.duplicates = summary.stats.duplicates;
  fs.mkdirSync(path.dirname(SUMMARY_FILE), { recursive: true });
  fs.writeFileSync(SUMMARY_FILE, JSON.stringify(summary, null, 2));

  log('[backfill] done');
  log(`[backfill] dates walked ${summary.done}/${summary.dates} · matches stored ${summary.matches} · with odds ${summary.withOdds}`);
  log(`[backfill] preserved deep rows ${summary.preservedDeep} · unfinished skipped ${summary.unfinished} · errors ${summary.errors.length}`);
  log(`[backfill] rows ${summary.beforeRows} → ${summary.rows} (+${summary.newRows}) · dates ${summary.datesBefore} → ${summary.datesAfter} · duplicates ${summary.duplicates}`);
  if (summary.errors.length) {
    const sample = summary.errors.slice(0, 10).map((e) => `${e.date}: ${e.message}`).join(' | ');
    log(`[backfill] first errors: ${sample}`);
  }
}

if (command === 'probe') await probe(positional);
else if (command === 'run') await run();
else if (command === 'date') {
  const [date] = positional;
  const result = await backfillDate(date, { dryRun: Boolean(flags['dry-run']), log });
  log(`[backfill] ${JSON.stringify(result)}`);
} else {
  console.error('usage: backfill.mjs <probe|run|date> …');
  process.exit(1);
}
