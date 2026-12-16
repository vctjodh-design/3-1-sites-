#!/usr/bin/env node
/**
 * Delete stored matches from competitions outside the tracked allowlist.
 *
 * The allowlist in `lib/competitions.js` is applied where the board is fetched,
 * so a competition outside it can no longer be shown or stored. This script
 * clears what was stored before that check existed: every row keyed by an
 * out-of-range match, in every table that carries the match key, plus the
 * pre-match rows of out-of-range fixtures.
 *
 *   node scripts/prune-competitions.mjs            report only
 *   node scripts/prune-competitions.mjs --apply    delete
 *
 * A match is judged by the competition and country stored with it, exactly as
 * the fetch-side filter judges the source's board, so the two can never
 * disagree. Re-running is safe: it deletes nothing once the store is in range.
 */

import path from 'node:path';
import Database from 'better-sqlite3';
import { isAllowedCompetition, isAllowedLeagueName, __test } from '../lib/competitions.js';

const APPLY = process.argv.includes('--apply');
const DB_PATH = process.env.HISTORY_DB || path.join(process.cwd(), 'data/history.sqlite');
const CHUNK = 400;

/** Tables that hold no match-keyed rows and are never touched. */
const SKIP_TABLES = new Set(['matches', 'upcoming_fixtures']);

const db = new Database(DB_PATH);

/**
 * Two shapes are stored: the finished-match table keeps the competition alone
 * ("Premier League 2026/2027"), while the pre-match table keeps the source's
 * full title ("England: Premier League 2026/2027"). Both resolve here.
 */
function inRange(row) {
  const league = String(row.league || '');
  if (league.includes(':')) return isAllowedLeagueName(league);
  return isAllowedCompetition(row.country, league);
}

function outOfRange(rows) {
  return rows.filter((row) => !inRange(row));
}

function summarize(rows) {
  const byCompetition = new Map();
  for (const row of rows) {
    const label = `${row.country || '—'}: ${row.league || '—'}`;
    byCompetition.set(label, (byCompetition.get(label) || 0) + 1);
  }
  return [...byCompetition.entries()].sort((a, b) => b[1] - a[1]);
}

/** Tables with a match key column, other than the two handled explicitly. */
function keyedTables() {
  const names = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all()
    .map((row) => row.name);
  const out = [];
  for (const name of names) {
    if (name.startsWith('sqlite_') || SKIP_TABLES.has(name)) continue;
    const columns = db.prepare(`PRAGMA table_info("${name}")`).all().map((column) => column.name);
    const keyColumn = columns.includes('key') ? 'key' : columns.includes('match_key') ? 'match_key' : null;
    if (keyColumn) out.push({ name, keyColumn });
  }
  return out;
}

function countOf(table) {
  return db.prepare(`SELECT COUNT(*) AS c FROM "${table}"`).get().c;
}

const matches = db.prepare('SELECT key, league, country FROM matches').all();
const droppedMatches = outOfRange(matches);
const upcoming = db.prepare('SELECT key, league, country FROM upcoming_fixtures').all();
const droppedUpcoming = outOfRange(upcoming);
const droppedKeys = droppedMatches.map((row) => row.key);

console.log(`database: ${DB_PATH}`);
console.log(`tracked countries: ${__test.ALLOWED.size}`);
console.log(`matches: ${matches.length} stored, ${droppedMatches.length} outside the tracked competitions`);
console.log(`pre-match fixtures: ${upcoming.length} stored, ${droppedUpcoming.length} outside the tracked competitions`);

const competitions = summarize(droppedMatches);
if (competitions.length) {
  console.log('\ncompetitions to remove:');
  for (const [label, count] of competitions.slice(0, 40)) console.log(`  ${label} — ${count}`);
  if (competitions.length > 40) console.log(`  … ${competitions.length - 40} more`);
}

if (!droppedMatches.length && !droppedUpcoming.length) {
  console.log('\nNothing outside the tracked competitions is stored. Nothing to delete.');
  process.exit(0);
}

if (!APPLY) {
  console.log('\nReport only. Re-run with --apply to delete these rows.');
  process.exit(0);
}

const tables = keyedTables();
const deleted = new Map();

const removeKeyed = db.transaction((keys) => {
  for (let start = 0; start < keys.length; start += CHUNK) {
    const chunk = keys.slice(start, start + CHUNK);
    const placeholders = chunk.map(() => '?').join(',');
    for (const table of tables) {
      const changes = db
        .prepare(`DELETE FROM "${table.name}" WHERE "${table.keyColumn}" IN (${placeholders})`)
        .run(...chunk).changes;
      if (changes) deleted.set(table.name, (deleted.get(table.name) || 0) + changes);
    }
    const removed = db.prepare(`DELETE FROM matches WHERE key IN (${placeholders})`).run(...chunk).changes;
    if (removed) deleted.set('matches', (deleted.get('matches') || 0) + removed);
  }
});

const removeUpcoming = db.transaction((keys) => {
  for (let start = 0; start < keys.length; start += CHUNK) {
    const chunk = keys.slice(start, start + CHUNK);
    const placeholders = chunk.map(() => '?').join(',');
    const changes = db
      .prepare(`DELETE FROM upcoming_fixtures WHERE key IN (${placeholders})`)
      .run(...chunk).changes;
    if (changes) deleted.set('upcoming_fixtures', deleted.get('upcoming_fixtures') || changes);
  }
});

if (droppedKeys.length) removeKeyed(droppedKeys);
if (droppedUpcoming.length) removeUpcoming(droppedUpcoming.map((row) => row.key));

console.log('\nrows deleted:');
for (const [table, count] of [...deleted.entries()].sort((a, b) => b[1] - a[1])) {
  console.log(`  ${table}: ${count}`);
}

console.log(`\nremaining: ${countOf('matches')} matches, ${countOf('upcoming_fixtures')} pre-match fixtures`);

const leftovers = outOfRange(db.prepare('SELECT key, league, country FROM matches').all());
if (leftovers.length) {
  console.log(`WARNING: ${leftovers.length} out-of-range match row(s) still stored.`);
  process.exitCode = 1;
} else {
  console.log('Every remaining match is inside the tracked competitions.');
}

db.close();
