#!/usr/bin/env node
/**
 * Storage ceiling benchmark.
 *
 * Loads N synthetic matches (default 50,000) with realistic fat payloads —
 * pre-match profiles, market boards, match events and line-ups — into the live
 * SQLite store, printing RSS/heap every few thousand rows. The point is that
 * memory stays flat as the row count grows, because rows live on disk rather
 * than in a parsed in-memory object.
 *
 * Synthetic rows use date 1900-01-01 and are deleted at the end, so the real
 * collection is left exactly as it was. Set KEEP=1 to keep them.
 */
import fs from 'node:fs';
import { compact, databaseStats, deleteRecords, getRecord, listRecords, storageInfo, upsertRecord } from '../lib/storage.js';

const N = Math.max(1, Number(process.argv[2]) || 50000);
const KEEP = process.env.KEEP === '1';
const SYNTH_DATE = '1900-01-01';
const STEP = Math.max(1, Math.min(5000, Math.floor(N / 10)));

const mb = (bytes) => Number((bytes / 1048576).toFixed(1));
const sample = () => {
  const usage = process.memoryUsage();
  return { rss: mb(usage.rss), heap: mb(usage.heapUsed) };
};
const fmt = (ms) => `${(ms / 1000).toFixed(1)}s`;

function makeRecord(index) {
  const stamp = String(index).padStart(6, '0');
  const players = Array.from({ length: 18 }, (_, p) => ({
    id: index * 100 + p,
    name: `Player ${stamp}-${p}`,
    position: ['GK', 'DF', 'MF', 'FW'][p % 4],
    matches: 12 + (p % 7),
    goals: p % 5,
    assists: p % 3,
    rating: Number((6 + (p % 10) / 10).toFixed(2)),
    minutes: 900 + p * 7,
  }));
  const markets = {};
  for (const market of ['1x2', 'ou', 'ah', 'dnb', 'dc', 'bts']) {
    markets[market] = {
      lines: Array.from({ length: 8 }, (_, l) => ({
        line: `${market}-${l}`,
        home: Number((1.3 + l / 20).toFixed(2)),
        away: Number((1.5 + l / 17).toFixed(2)),
        bookmakers: 24,
      })),
    };
  }
  const events = {
    hasEvents: true,
    goals: Array.from({ length: 4 }, (_, g) => ({ minute: `${10 + g * 17}'`, side: g % 2 ? '2' : '1', player: `Scorer ${stamp}-${g}` })),
    cards: Array.from({ length: 5 }, (_, c) => ({ minute: `${20 + c * 9}'`, color: c % 3 ? 'yellow' : 'red', player: `Booked ${stamp}-${c}` })),
    commentary: Array.from({ length: 10 }, (_, c) => ({ minute: `${c * 9}'`, text: `Phase ${c} of synthetic match ${stamp} with a longer descriptive note about the passage of play.` })),
  };
  const lineup = {
    home: { formation: '4-3-3', starters: players },
    away: { formation: '4-2-3-1', starters: players.slice().reverse() },
  };
  return {
    key: `${SYNTH_DATE}|synthetic/${stamp}`,
    date: SYNTH_DATE,
    time: '12:00',
    league: 'Synthetic Benchmark League',
    country: 'Nowhere',
    home: `Home ${stamp}`,
    away: `Away ${stamp}`,
    status: 'finished',
    homeScore: index % 4,
    awayScore: index % 3,
    outcome: index % 4 > index % 3 ? '1' : index % 4 === index % 3 ? 'X' : '2',
    odds: { '1': 1.9, X: 3.4, '2': 4.1 },
    best1x2: { '1': 1.95, X: 3.5, '2': 4.2 },
    markets,
    standings: { home: { rank: 1 + (index % 18), points: 30 + index % 20 }, away: { rank: 1 + ((index + 5) % 18), points: 25 + index % 15 } },
    form: { home: 'WWDLW', away: 'LDWWW' },
    preMatch: { home: { players, matchesConsidered: 10 }, away: { players: players.slice().reverse(), matchesConsidered: 10 } },
    lineups: lineup,
    matchEvents: events,
    explanation: { headline: `Synthetic record ${stamp}`, factors: [], dataGaps: [] },
    hasStats: true,
    hasStandings: true,
    hasOdds: true,
    hasPlayers: true,
    hasEvents: true,
    processedAt: new Date().toISOString(),
  };
}

const before = storageInfo();
const statsBefore = databaseStats();
const start = sample();
console.log(`store: ${before.file}`);
console.log(`journal_mode: ${before.journalMode} | rows before: ${before.matches} | rss/heap: ${start.rss} MB / ${start.heap} MB`);
console.log(`loading ${N.toLocaleString()} synthetic matches (fat payloads included)…`);

const started = Date.now();
let peak = start;
for (let i = 1; i <= N; i += 1) {
  upsertRecord(makeRecord(i));
  if (i % STEP === 0 || i === N) {
    const now = sample();
    peak = { rss: Math.max(peak.rss, now.rss), heap: Math.max(peak.heap, now.heap) };
    console.log(`  ${String(i).padStart(6)} rows · rss ${String(now.rss).padStart(6)} MB · heap ${String(now.heap).padStart(5)} MB · ${fmt(Date.now() - started)}`);
  }
}
const elapsed = Date.now() - started;
const after = storageInfo();
const statsAfter = databaseStats();

// The list path must stay payload-free; the single-record path still has them.
const listed = listRecords({ date: SYNTH_DATE, limit: 1 }).matches[0];
const detail = getRecord(`${SYNTH_DATE}|synthetic/${String(N).padStart(6, '0')}`);
const listHasPayload = Boolean(listed && (listed.preMatch || listed.markets || listed.matchEvents || listed.lineups));
const detailHasPayload = Boolean(detail && detail.preMatch && detail.markets && detail.matchEvents && detail.lineups);

const dbBytes = ['', '-wal', '-shm']
  .map((suffix) => (fs.existsSync(`${before.file}${suffix}`) ? fs.statSync(`${before.file}${suffix}`).size : 0))
  .reduce((a, b) => a + b, 0);

console.log(`\nloaded ${N.toLocaleString()} rows in ${fmt(elapsed)} (${Math.round(N / (elapsed / 1000)).toLocaleString()} rows/s)`);
console.log(`rows after: ${after.matches} (delta ${after.matches - before.matches}) · payload rows: ${after.payloads}`);
console.log(`rss after: ${sample().rss} MB · peak rss: ${peak.rss} MB · heap after: ${sample().heap} MB · peak heap: ${peak.heap} MB`);
console.log(`list path returned payload: ${listHasPayload} | detail path returned payload: ${detailHasPayload}`);
console.log(`database size on disk: ${mb(dbBytes)} MB`);
console.log(`stats total: ${statsBefore.total} -> ${statsAfter.total}`);

if (KEEP) {
  console.log('KEEP=1: synthetic rows left in place.');
} else {
  const removed = deleteRecords({ date: SYNTH_DATE });
  const reclaimed = compact();
  const final = databaseStats();
  console.log(`removed ${removed.deleted} synthetic rows; real total ${final.total} (expected ${statsBefore.total}) · rows now ${reclaimed.matches}`);
  if (final.total !== statsBefore.total) {
    console.error('CLEANUP MISMATCH: real total changed.');
    process.exit(1);
  }
  console.log('cleanup verified');
}
