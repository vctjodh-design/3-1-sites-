// Finished scores for dates that were stored as fixtures rather than history.
//
// The slip is issued from stored fixtures, but those fixtures never enter the
// settled database, so the ledger had no way to score them: every pick on a
// stored date sat at "ungraded" even after the matches had finished and the
// Fixtures tab was showing the score. This file keeps the scores the board
// reports, keyed by the same `date|url` key a pick carries, so a pick can be
// scored against what actually happened without writing to the history database.

import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { getFixtures } from './betexplorer.js';

const FILE = 'data/fixture-results.json';
const ENSURE_TTL = 3 * 60 * 1000;

let cache = null;
const lastEnsure = new Map();

function load() {
  if (cache) return cache;
  try {
    cache = existsSync(FILE) ? JSON.parse(readFileSync(FILE, 'utf8')) || {} : {};
  } catch {
    cache = {};
  }
  return cache;
}

function save() {
  const tmp = `${FILE}.tmp`;
  writeFileSync(tmp, JSON.stringify(load()));
  renameSync(tmp, FILE);
}

/**
 * Keep every finished score the board reports for a date.
 * Returns how many scores were new or changed.
 */
export function recordBoard(date, board) {
  if (!date || !board) return 0;
  const store = load();
  const day = store[date] || (store[date] = {});
  let changed = 0;
  for (const league of board.leagues || []) {
    for (const match of league.matches || []) {
      if (match.state !== 'finished') continue;
      const h = Number(match.homeScore);
      const a = Number(match.awayScore);
      if (!Number.isFinite(h) || !Number.isFinite(a) || !match.url) continue;
      const key = `${date}|${match.url}`;
      const prev = day[key];
      if (prev && prev.h === h && prev.a === a) continue;
      day[key] = { h, a, home: match.home, away: match.away, league: league.name, at: new Date().toISOString() };
      changed += 1;
    }
  }
  if (changed) save();
  return changed;
}

/** Scores recorded for a date, keyed exactly as a pick's key. */
export function resultsFor(date) {
  const day = load()[date] || {};
  const out = new Map();
  for (const [key, value] of Object.entries(day)) out.set(key, { h: value.h, a: value.a });
  return out;
}

/**
 * Make sure a date's scores are on file. A date that is still to be played is
 * skipped: a fixture with no result yet is genuinely ungraded, not missing data.
 */
export async function ensureResults(date, expected = 0) {
  if (!date) return 0;
  const have = resultsFor(date).size;
  if (expected && have >= expected) return 0;
  const last = lastEnsure.get(date) || 0;
  if (Date.now() - last < ENSURE_TTL) return 0;
  // Nothing before today can still be won. Today may be half played, so it is
  // read and whatever has finished is kept.
  const today = new Date().toISOString().slice(0, 10);
  if (String(date) > today) return 0;
  lastEnsure.set(date, Date.now());
  try {
    return recordBoard(date, await getFixtures(String(date)));
  } catch {
    return 0;
  }
}
