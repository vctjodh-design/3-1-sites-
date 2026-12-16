#!/usr/bin/env node
/**
 * Fill the goal prices on `odds_snapshots` from the records already stored.
 *
 * Every stored match kept its over/under and both-teams-to-score best prices in
 * its record (`ouLines`, `btsLines`), but the odds table only ever received the
 * 1X2 board. This reads the stored boards and writes the goal prices onto the
 * same closing snapshot, so a price exists for the markets the goal models are
 * measured on. It touches the network not at all, and a match with no stored
 * goal board is left exactly as it was.
 *
 *   node scripts/backfill-odds-markets.mjs
 */
import D from 'better-sqlite3';
import { goalPricesOf } from '../lib/markets.js';

const DB_FILE = process.env.HISTORY_SQLITE_FILE || new URL('../data/history.sqlite', import.meta.url).pathname;
const db = new D(DB_FILE);

const update = db.prepare(`
  UPDATE odds_snapshots
     SET over15 = ?, over25 = ?, over35 = ?, btts = ?
   WHERE match_key = ? AND phase = 'close' AND source = 'betexplorer'
`);

const total = db.prepare('SELECT COUNT(*) AS c FROM matches').get().c;
console.log(`stored matches: ${total.toLocaleString()}`);

let touched = 0, withOver = 0, withBtts = 0, unreadable = 0, noBoard = 0;
const bySeason = new Map();

// Records are read in rowid pages: the whole table holds gigabytes of boards and
// a single SELECT of it would exhaust the heap.
const page = db.prepare('SELECT rowid AS id, key, date, body FROM matches WHERE rowid > ? ORDER BY rowid LIMIT 500');
let lastId = 0;

const write = db.transaction((rows) => {
  for (const row of rows) {
    let body;
    try {
      body = JSON.parse(row.body);
    } catch {
      unreadable += 1;
      continue;
    }
    const goals = goalPricesOf(body);
    const any = goals.over15 ?? goals.over25 ?? goals.over35 ?? goals.btts;
    if (any === null || any === undefined) {
      noBoard += 1;
      continue;
    }
    const changed = update.run(goals.over15, goals.over25, goals.over35, goals.btts, row.key).changes;
    if (!changed) {
      noBoard += 1;
      continue;
    }
    touched += 1;
    if (goals.over25 !== null) withOver += 1;
    if (goals.btts !== null) withBtts += 1;
    const bucket = row.date.slice(0, 4);
    bySeason.set(bucket, (bySeason.get(bucket) || 0) + 1);
  }
});

for (;;) {
  const rows = page.all(lastId);
  if (!rows.length) break;
  write(rows);
  lastId = rows[rows.length - 1].id;
  if (lastId % 5000 < 500) process.stdout.write(`\r  scanned ${lastId.toLocaleString()} / ${total.toLocaleString()}`);
}
process.stdout.write(`\r  scanned ${total.toLocaleString()} / ${total.toLocaleString()}\n`);

console.log(`snapshots updated: ${touched.toLocaleString()} · with over 2.5 ${withOver.toLocaleString()} · with both-to-score ${withBtts.toLocaleString()}`);
console.log(`no stored goal board: ${noBoard.toLocaleString()} · unreadable record: ${unreadable.toLocaleString()}`);
for (const [year, count] of [...bySeason.entries()].sort()) {
  console.log(`  ${year}: ${count.toLocaleString()}`);
}

const coverage = db.prepare(`
  SELECT COUNT(*) AS rows,
         SUM(CASE WHEN home IS NOT NULL THEN 1 ELSE 0 END) AS result_prices,
         SUM(CASE WHEN over25 IS NOT NULL THEN 1 ELSE 0 END) AS over25,
         SUM(CASE WHEN btts IS NOT NULL THEN 1 ELSE 0 END) AS btts
    FROM odds_snapshots
   WHERE phase = 'close'
`).get();
console.log(`odds_snapshots (close): ${coverage.rows.toLocaleString()} rows · 1X2 ${coverage.result_prices.toLocaleString()} · over 2.5 ${coverage.over25.toLocaleString()} · both score ${coverage.btts.toLocaleString()}`);
db.close();
