/**
 * Replay a past date's fixture list and score the engine against what happened.
 *
 * The schedule is read from the stored pre-match fixtures (`upcoming_fixtures`)
 * for the date, exactly as the Match tab lists them — not by sampling finished
 * matches out of the database. Each fixture is then given only what was known
 * before kick-off: the same last-20 pre-match record the live simulation is fed,
 * cut strictly before the fixture's own date. The stored final score is used for
 * one thing only, marking the replay's answer right or wrong.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { listUpcoming } from './upcoming.js';
import { buildSimContext } from './simContext.js';
import { getClubNews } from './availability.js';
import { resolveClubName } from './liveMatch.js';
import { runAdaptive, OUTCOME_LABELS } from './simSelect.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DB_FILE = path.join(__dirname, '..', 'data', 'history.sqlite');
const REPORT_FILE = path.join(__dirname, '..', 'data', 'sim-backtest.json');

let db = null;
let queries = null;

function ensureDb() {
  if (db !== null) return db;
  if (!fs.existsSync(DB_FILE)) return (db = false);
  db = new Database(DB_FILE, { readonly: true, fileMustExist: true });
  queries = {
    byKey: db.prepare('SELECT home_score, away_score FROM matches WHERE key = ?'),
    byNames: db.prepare(
      `SELECT home_score, away_score FROM matches
        WHERE date = ? AND lower(home) = lower(?) AND lower(away) = lower(?)
        ORDER BY processed_at DESC LIMIT 1`,
    ),
  };
  return db;
}

/** The stored final score for a fixture, used only to mark the replay. */
function resultFor(fixture) {
  if (!ensureDb()) return null;
  const candidates = [];
  const byKey = queries.byKey.get(fixture.key);
  if (byKey) candidates.push(byKey);
  const byNames = queries.byNames.get(fixture.date, fixture.home, fixture.away);
  if (byNames) candidates.push(byNames);
  for (const row of candidates) {
    if (row.home_score === null || row.away_score === null) continue;
    const home = Number(row.home_score);
    const away = Number(row.away_score);
    if (!Number.isFinite(home) || !Number.isFinite(away)) continue;
    return { home, away, outcome: home > away ? 'home' : home < away ? 'away' : 'draw' };
  }
  return null;
}

/**
 * Every fixture on `date` that has both a stored pre-match card and a stored
 * result. `keep` filters to the clubs the simulation can actually field before
 * the caller slices, so a limit counts playable fixtures.
 */
export function pastFixtures(date, { keep = null } = {}) {
  const rows = listUpcoming(date);
  const out = [];
  for (const row of rows) {
    const actual = resultFor(row);
    if (!actual) continue;
    const fixture = {
      key: row.key,
      date: row.date,
      time: row.time || '',
      league: row.league || '',
      country: row.country || '',
      home: row.home,
      away: row.away,
      actual,
    };
    if (keep && !keep(fixture)) continue;
    out.push(fixture);
  }
  return out;
}

/** The same pre-match context the live Match tab feeds, as of that fixture. */
function contextFor(fixture, home, away) {
  return buildSimContext({
    home: fixture.home,
    away: fixture.away,
    date: fixture.date,
    key: fixture.key,
    homeNames: [home],
    awayNames: [away],
    news: {
      home: getClubNews([fixture.home, home]),
      away: getClubNews([fixture.away, away]),
    },
  });
}

const mean = (values) => (values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null);

/**
 * Replay a fixture list and score it. Every fixture is decided by its own
 * adaptive run, so the number of replays is part of the result, not a constant.
 */
export async function runBacktest({ date, limit = 4, minRuns = 12, maxRuns = 30 } = {}) {
  const playable = pastFixtures(date, {
    keep: (fixture) => {
      const home = resolveClubName(fixture.home);
      const away = resolveClubName(fixture.away);
      return Boolean(home && away && home !== away);
    },
  });
  if (!playable.length) {
    const error = new Error(`No stored fixture on ${date} has both a recorded result and two squads in the profile export.`);
    error.status = 404;
    throw error;
  }

  const picked = playable.slice(0, Math.max(1, Math.min(12, Math.round(limit))));
  const started = Date.now();
  const fixtures = [];

  for (const fixture of picked) {
    const home = resolveClubName(fixture.home);
    const away = resolveClubName(fixture.away);
    const analysis = await runAdaptive({
      home,
      away,
      context: contextFor(fixture, home, away),
      minRuns,
      maxRuns,
      batchSize: 6,
    });
    const actual = fixture.actual;
    const actualScore = `${actual.home}-${actual.away}`;
    const probability = Object.fromEntries(analysis.outcomes.map((row) => [row.key, row.consensusP]));
    const consensusTop3 = analysis.top.consensus.map((row) => row.score);
    const frequencyTop3 = analysis.top.frequency.map((row) => row.score);
    const brier = ['home', 'draw', 'away'].reduce(
      (sum, key) => sum + Math.pow((probability[key] || 0) - (key === actual.outcome ? 1 : 0), 2),
      0,
    );
    fixtures.push({
      key: fixture.key,
      date: fixture.date,
      time: fixture.time,
      league: fixture.league,
      home: fixture.home,
      away: fixture.away,
      actual,
      actualLabel: OUTCOME_LABELS[actual.outcome],
      actualScore,
      pick: analysis.pick.outcome,
      pickLabel: analysis.pick.label,
      pickP: Number(analysis.pick.p.toFixed(4)),
      pickZ: Number(analysis.pick.z.toFixed(2)),
      frequencyPick: analysis.strategies.frequency,
      consensusTop3,
      frequencyTop3,
      probability,
      runs: analysis.runs,
      stopReason: analysis.stopReason,
      meanGoals: Number(analysis.meanGoals.toFixed(2)),
      actualGoals: actual.home + actual.away,
      brier: Number(brier.toFixed(4)),
      logLoss: Number(-Math.log(Math.max(probability[actual.outcome] || 1e-6, 1e-6)).toFixed(4)),
      elapsedMs: analysis.elapsedMs,
      hit: {
        outcome: analysis.pick.outcome === actual.outcome,
        outcomeFrequency: analysis.strategies.frequency === actual.outcome,
        outcomeInTop3: analysis.top.consensus.some((row) => row.outcome === actual.outcome),
        exact: consensusTop3[0] === actualScore,
        top3: consensusTop3.includes(actualScore),
        exactFrequency: frequencyTop3[0] === actualScore,
        top3Frequency: frequencyTop3.includes(actualScore),
      },
    });
  }

  const count = (predicate) => fixtures.filter(predicate).length;
  const totaled = (key) => count((row) => row.hit[key]);
  const summary = {
    fixtures: fixtures.length,
    outcome: totaled('outcome'),
    outcomeFrequency: totaled('outcomeFrequency'),
    outcomeInTop3: totaled('outcomeInTop3'),
    exact: totaled('exact'),
    top3: totaled('top3'),
    exactFrequency: totaled('exactFrequency'),
    top3Frequency: totaled('top3Frequency'),
    brier: mean(fixtures.map((row) => row.brier)),
    logLoss: mean(fixtures.map((row) => row.logLoss)),
    goalsMae: mean(fixtures.map((row) => Math.abs(row.meanGoals - row.actualGoals))),
    runs: {
      min: Math.min(...fixtures.map((row) => row.runs)),
      max: Math.max(...fixtures.map((row) => row.runs)),
      mean: mean(fixtures.map((row) => row.runs)),
    },
    settled: count((row) => row.stopReason === 'decision-stable' || row.stopReason === 'precision'),
    elapsedMs: Date.now() - started,
  };

  return { date, ranAt: new Date().toISOString(), budget: { minRuns, maxRuns }, summary, fixtures };
}

/** Keep the latest backtest beside the data so the runs can be inspected later. */
export function writeBacktestReport(report) {
  try {
    fs.writeFileSync(REPORT_FILE, `${JSON.stringify(report, null, 2)}\n`);
    return REPORT_FILE;
  } catch {
    return null;
  }
}
