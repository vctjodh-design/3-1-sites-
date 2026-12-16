#!/usr/bin/env node
/**
 * Report (and if needed perform) the move from data/history.json into SQLite.
 *
 * Importing the storage layer performs the migration when the SQLite store is
 * empty, so a plain run prints the source count next to the stored counts. The
 * legacy JSON file is never modified or deleted.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const legacyFile = process.env.HISTORY_DB_FILE
  ? path.resolve(process.env.HISTORY_DB_FILE)
  : path.join(__dirname, '..', 'data', 'history.json');

let sourceRecords = 0;
if (fs.existsSync(legacyFile)) {
  const parsed = JSON.parse(fs.readFileSync(legacyFile, 'utf8'));
  sourceRecords = Object.keys(parsed.records || {}).length;
}

const { storageInfo, databaseStats } = await import('../lib/storage.js');

const info = storageInfo();
const stats = databaseStats();
const jsonBytes = fs.existsSync(legacyFile) ? fs.statSync(legacyFile).size : 0;
const sqliteBytes = ['', '-wal', '-shm']
  .map((suffix) => (fs.existsSync(`${info.file}${suffix}`) ? fs.statSync(`${info.file}${suffix}`).size : 0))
  .reduce((a, b) => a + b, 0);

console.log(JSON.stringify({
  legacyFile,
  legacyRecords: sourceRecords,
  legacyBytes: jsonBytes,
  sqliteFile: info.file,
  sqliteBytes,
  journalMode: info.journalMode,
  matchRows: info.matches,
  payloadRows: info.payloads,
  dates: stats.dates,
  byOutcome: stats.byOutcome,
}, null, 2));

if (info.matches < sourceRecords) {
  console.error(`MISMATCH: ${info.matches} SQLite rows for ${sourceRecords} JSON records — rows were lost.`);
  process.exit(1);
}
console.log(sourceRecords === info.matches
  ? `OK: ${info.matches} rows migrated, count matches the JSON source exactly.`
  : `OK: ${info.matches} rows stored, ${sourceRecords} in the JSON backup (store has grown since migration).`);
