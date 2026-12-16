#!/usr/bin/env node
/**
 * Build the causal mechanism graph for stored matches.
 *
 * The tags are normally written for every match the pipeline processes. This
 * script runs the same writer over matches that were stored before the engine
 * existed, so the pre-match graph has history to query.
 *
 *   node scripts/backfill-mechanisms.mjs [--limit 500] [--since 2025-01-01] [--until 2025-12-31]
 *
 * It is idempotent: re-running a date rewrites the same rows.
 */
import { backfillMechanisms } from '../lib/causal.js';

const args = process.argv.slice(2);
const read = (name) => {
  const index = args.indexOf(`--${name}`);
  return index === -1 ? null : args[index + 1] || null;
};

const limit = Number(read('limit')) || 0;
const since = read('since');
const until = read('until');

const started = Date.now();
console.log(`[mechanisms] backfilling${limit ? ` ${limit} match(es)` : ' every stored match'}${since ? ` from ${since}` : ''}${until ? ` to ${until}` : ''}`);

const result = backfillMechanisms({
  limit,
  since,
  until,
  log: (line) => console.log(line),
});

console.log(`[mechanisms] ${result.written}/${result.matches} match(es) tagged · ${result.tags} mechanism row(s) · ${result.failed} failed · ${((Date.now() - started) / 1000).toFixed(1)}s`);
