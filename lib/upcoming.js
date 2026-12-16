'use strict';

import { composeVerdict } from './verdict.js';
import { firstGoalCurve } from './causal.js';

/**
 * Pre-match fixtures: store a date's card before the models read it.
 *
 * The finished-match pipeline only stores matches that have a final score, so
 * it can never hold tomorrow's card. This module stores the pre-match record of
 * each fixture instead, for a date still ahead or one that has already been
 * played:
 *
 *   - the fixture's own recorded 1X2 board price, kick-off minute, league, teams
 *   - each side's last five stored matches, copied column by column
 *
 * That is exactly the block `lib/rawRecord.js` builds for the models, so the
 * Prediction tab scores the fixture through the same `scoreFixture` path the
 * live page and the offline evaluation use. Nothing is stored that the sources
 * did not return: a column the database does not hold stays null and is
 * reported as unavailable.
 *
 * The fixture being predicted is excluded from its own inputs by construction:
 * `recordFor` only reads stored matches dated strictly before the fixture, so
 * neither an unplayed fixture nor the result of one already played can reach its
 * own inputs.
 */

import { getProcessFixtures } from './fixtures.js';
import { getGoalOdds } from './match.js';
import { getDb, recordKey } from './storage.js';
import { loadRecords, recordFor, describeRecord } from './rawRecord.js';
import { scoreFixture } from './pipeline.js';
import { causalReadout, ENGINE as CAUSAL_ENGINE } from './causal.js';

const TABLE = 'upcoming_fixtures';

/**
 * A fixture in one of these states has no reliable pre-match card to store.
 * A finished fixture is not here: its own result is excluded from its inputs,
 * so it is processed like any other fixture.
 */
const SKIP_STATES = new Set(['live', 'postponed', 'cancelled', 'canceled', 'abandoned', 'suspended']);

function ensureTable(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${TABLE} (
      key TEXT PRIMARY KEY,
      date TEXT NOT NULL,
      time TEXT,
      league TEXT,
      country TEXT,
      home TEXT NOT NULL,
      away TEXT NOT NULL,
      home_logo TEXT,
      away_logo TEXT,
      price_home REAL,
      price_draw REAL,
      price_away REAL,
      price_known INTEGER NOT NULL DEFAULT 0,
      price_over15 REAL,
      price_over25 REAL,
      price_over35 REAL,
      price_under25 REAL,
      price_btts_yes REAL,
      price_btts_no REAL,
      markets_known INTEGER NOT NULL DEFAULT 0,
      markets_at TEXT,
      inputs_known INTEGER NOT NULL DEFAULT 0,
      inputs_total INTEGER NOT NULL DEFAULT 0,
      inputs TEXT NOT NULL,
      history TEXT NOT NULL,
      processed_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS upcoming_fixtures_date_idx ON ${TABLE}(date);
  `);

  // Tables created before the goal markets were stored lack these columns, so a
  // stored card is migrated rather than dropped.
  const columns = new Set(db.prepare(`PRAGMA table_info(${TABLE})`).all().map((column) => column.name));
  for (const [name, type] of [
    ['price_over15', 'REAL'],
    ['price_over25', 'REAL'],
    ['price_over35', 'REAL'],
    ['price_under25', 'REAL'],
    ['price_btts_yes', 'REAL'],
    ['price_btts_no', 'REAL'],
    ['markets_known', 'INTEGER NOT NULL DEFAULT 0'],
    ['markets_at', 'TEXT'],
  ]) {
    if (!columns.has(name)) db.exec(`ALTER TABLE ${TABLE} ADD COLUMN ${name} ${type}`);
  }
}

function flattenFixtures(fixtures) {
  const out = [];
  for (const league of fixtures?.leagues || []) {
    for (const match of league.matches || []) {
      out.push({
        ...match,
        leagueName: league.name || null,
        leagueCountry: league.country || null,
      });
    }
  }
  return out;
}

/** The fixture's own recorded board price, in the order 1, X, 2. */
function priceOf(match) {
  const odds = Array.isArray(match?.odds) ? match.odds : null;
  if (!odds || odds.length !== 3) return null;
  const values = odds.map((entry) => Number(entry && typeof entry === 'object' ? entry.value : entry));
  return values.every((value) => Number.isFinite(value) && value > 1) ? values : null;
}

function keyOf(date, match) {
  const url = match?.url || `${match?.home || 'home'}-vs-${match?.away || 'away'}`;
  return recordKey(date, url);
}

function coverageOf(known, total) {
  return { total: Number(total) || 0, real: Number(known) || 0, missing: Math.max(0, (Number(total) || 0) - (Number(known) || 0)) };
}

function mapRow(row) {
  return {
    key: row.key,
    date: row.date,
    time: row.time || null,
    league: row.league || null,
    country: row.country || null,
    home: row.home,
    away: row.away,
    home_logo: row.home_logo || null,
    away_logo: row.away_logo || null,
    price: row.price_known
      ? { home: row.price_home, draw: row.price_draw, away: row.price_away }
      : null,
    // Goal markets as they were posted for this fixture, or null when no board
    // had a price yet. The engine never invents a price it was not offered.
    markets: row.markets_known
      ? {
          over15: row.price_over15 ?? null,
          over25: row.price_over25 ?? null,
          over35: row.price_over35 ?? null,
          under25: row.price_under25 ?? null,
          btts: row.price_btts_yes ?? null,
          bttsNo: row.price_btts_no ?? null,
          capturedAt: row.markets_at || null,
        }
      : null,
    coverage: coverageOf(row.inputs_known, row.inputs_total),
    processed_at: row.processed_at,
  };
}

/**
 * Store the pre-match record for every fixture on `date`, whether the date is
 * still ahead or already played.
 *
 * A finished fixture is processed like any other: `recordFor` reads only matches
 * dated before it, so its own result cannot reach its inputs. A fixture that is
 * live, postponed or cancelled is skipped and listed with its reason, and its
 * already stored row is kept while the fixture stays on the date's card.
 */
export async function processUpcomingDate(date, { limit = 0 } = {}) {
  const started = Date.now();
  const fixtures = await getProcessFixtures(date);
  const all = flattenFixtures(fixtures);
  const log = [
    `[upcoming] ${date}: ${all.length} fixture(s) in the tracked competitions on the date`
      + (fixtures.sync?.paired !== undefined ? ` (${fixtures.sync.paired} paired with StatsHub)` : ''),
  ];

  // Every fixture still on the date's card, including the ones this run does
  // not store. Stored rows are only dropped when their fixture leaves the card,
  // never because the fixture kicked off, finished or a limit trimmed the run.
  const presentKeys = new Set();
  for (const match of all) {
    if (!match.home || !match.away) continue;
    presentKeys.add(keyOf(date, match));
  }

  const usable = [];
  const skipped = [];
  for (const match of all) {
    if (!match.home || !match.away) continue;
    const label = `${match.home} vs ${match.away}`;
    if (!match.url) {
      skipped.push({ home: match.home, away: match.away, reason: 'no match page to read its details from' });
      log.push(`[upcoming] skipped ${label}: no match page`);
      continue;
    }
    if (SKIP_STATES.has(match.state)) {
      skipped.push({ home: match.home, away: match.away, reason: `fixture state is ${match.state}` });
      log.push(`[upcoming] skipped ${label}: state ${match.state}`);
      continue;
    }
    usable.push(match);
  }

  const chosen = limit > 0 ? usable.slice(0, limit) : usable;
  if (limit > 0 && usable.length > chosen.length) {
    log.push(`[upcoming] limit ${limit}: processing ${chosen.length} of ${usable.length} fixture(s)`);
  }

  // A goal board only means anything before kick-off: a played fixture's prices
  // are already stored with its record, so the requests are spent only on a card
  // whose date has not passed.
  const todayKey = new Date().toISOString().slice(0, 10);
  const goalPrices = new Map();
  if (date >= todayKey && chosen.length) {
    log.push(`[upcoming] reading over/under and both-to-score boards for ${chosen.length} fixture(s)`);
    await Promise.all(chosen.map(async (match) => {
      const odds = await getGoalOdds(match.url).catch(() => null);
      if (odds) goalPrices.set(keyOf(date, match), odds);
    }));
    log.push(`[upcoming] goal boards returned for ${goalPrices.size} of ${chosen.length} fixture(s) — the rest had no price posted`);
  }

  const db = getDb();
  ensureTable(db);
  const loaded = loadRecords(db);
  const rows = chosen.map((match) => {
    const price = priceOf(match);
    // Only stored matches dated before this fixture are read, so the fixture can
    // never contribute to its own inputs.
    const record = recordFor(loaded, {
      date,
      time: match.time || null,
      home: match.home,
      away: match.away,
      price,
    });
    const described = describeRecord(record.values);
    return {
      key: keyOf(date, match),
      date,
      time: match.time || null,
      league: match.leagueName,
      country: match.leagueCountry,
      home: match.home,
      away: match.away,
      home_logo: match.homeLogo || null,
      away_logo: match.awayLogo || null,
      price,
      markets: goalPrices.get(keyOf(date, match)) || null,
      values: record.values,
      history: record.rows,
      coverage: described.coverage,
    };
    });

  if (!rows.length) {
    log.push('[upcoming] no fixture to store on this date — existing rows were left untouched');
    return {
      date,
      total: all.length,
      saved: 0,
      updated: 0,
      skipped: skipped.length,
      rows: [],
      skippedRows: skipped,
      coverage: { total: 0, real: 0, missing: 0 },
      log,
      fetchedAt: fixtures.fetchedAt || null,
      durationMs: Date.now() - started,
    };
  }

  const upsert = db.prepare(`
    INSERT INTO ${TABLE} (
      key, date, time, league, country, home, away, home_logo, away_logo,
      price_home, price_draw, price_away, price_known,
      price_over15, price_over25, price_over35, price_under25, price_btts_yes, price_btts_no,
      markets_known, markets_at,
      inputs_known, inputs_total, inputs, history, processed_at
    ) VALUES (
      @key, @date, @time, @league, @country, @home, @away, @home_logo, @away_logo,
      @price_home, @price_draw, @price_away, @price_known,
      @price_over15, @price_over25, @price_over35, @price_under25, @price_btts_yes, @price_btts_no,
      @markets_known, @markets_at,
      @inputs_known, @inputs_total, @inputs, @history, @processed_at
    )
    ON CONFLICT(key) DO UPDATE SET
      date = excluded.date,
      time = excluded.time,
      league = excluded.league,
      country = excluded.country,
      home = excluded.home,
      away = excluded.away,
      home_logo = excluded.home_logo,
      away_logo = excluded.away_logo,
      price_home = excluded.price_home,
      price_draw = excluded.price_draw,
      price_away = excluded.price_away,
      price_known = excluded.price_known,
      -- A run that could not read a board keeps the prices it already had.
      price_over15 = coalesce(excluded.price_over15, price_over15),
      price_over25 = coalesce(excluded.price_over25, price_over25),
      price_over35 = coalesce(excluded.price_over35, price_over35),
      price_under25 = coalesce(excluded.price_under25, price_under25),
      price_btts_yes = coalesce(excluded.price_btts_yes, price_btts_yes),
      price_btts_no = coalesce(excluded.price_btts_no, price_btts_no),
      markets_known = max(excluded.markets_known, markets_known),
      markets_at = coalesce(excluded.markets_at, markets_at),
      inputs_known = excluded.inputs_known,
      inputs_total = excluded.inputs_total,
      inputs = excluded.inputs,
      history = excluded.history,
      processed_at = excluded.processed_at
  `);

  const stamp = new Date().toISOString();
  let updated = 0;
  const write = db.transaction(() => {
    // Fixtures that dropped off the card for this date no longer have an input
    // record, so their rows go with them. Everything still on the card is kept,
    // so a run with a limit cannot delete the fixtures it did not process.
    const keep = [...presentKeys];
    if (keep.length) {
      const placeholders = keep.map(() => '?').join(',');
      db.prepare(`DELETE FROM ${TABLE} WHERE date = ? AND key NOT IN (${placeholders})`).run(date, ...keep);
    }
    for (const row of rows) {
      const existing = db.prepare(`SELECT processed_at FROM ${TABLE} WHERE key = ?`).get(row.key);
      if (existing) updated += 1;
      upsert.run({
        key: row.key,
        date: row.date,
        time: row.time,
        league: row.league,
        country: row.country,
        home: row.home,
        away: row.away,
        home_logo: row.home_logo,
        away_logo: row.away_logo,
        price_home: row.price ? row.price[0] : null,
        price_draw: row.price ? row.price[1] : null,
        price_away: row.price ? row.price[2] : null,
        price_known: row.price ? 1 : 0,
        price_over15: row.markets?.over15 ?? null,
        price_over25: row.markets?.over25 ?? null,
        price_over35: row.markets?.over35 ?? null,
        price_under25: row.markets?.under25 ?? null,
        price_btts_yes: row.markets?.bttsYes ?? null,
        price_btts_no: row.markets?.bttsNo ?? null,
        markets_known: row.markets ? 1 : 0,
        markets_at: row.markets?.capturedAt ?? null,
        inputs_known: row.coverage.real,
        inputs_total: row.coverage.total,
        inputs: JSON.stringify(row.values),
        history: JSON.stringify(row.history),
        processed_at: stamp,
      });
    }
  });
  write();

  const real = rows.reduce((sum, row) => sum + row.coverage.real, 0);
  const totalInputs = rows.reduce((sum, row) => sum + row.coverage.total, 0);
  log.push(
    `[upcoming] stored ${rows.length} fixture(s): ${rows.filter((row) => row.price).length} with a 1X2 board price, `
    + `${rows.filter((row) => row.markets?.over25).length} with an over 2.5 price, `
    + `${rows.filter((row) => row.markets?.bttsYes).length} with a both-to-score price, `
    + `${real}/${totalInputs} input values present (${totalInputs - real} unavailable)`,
  );
  log.push('[upcoming] each fixture read only matches dated before it, so the fixture is excluded from its own inputs — including a finished fixture’s own result');
  log.push(`[upcoming] finished in ${((Date.now() - started) / 1000).toFixed(1)}s — open the Predictions tab and press Predict`);

  const saved = rows.length - updated;
  return {
    date,
    total: all.length,
    saved,
    updated,
    skipped: skipped.length,
    rows: rows.map((row) => ({
      key: row.key,
      time: row.time,
      league: row.league,
      home: row.home,
      away: row.away,
      price: row.price,
      markets: row.markets ? { over25: row.markets.over25, btts: row.markets.bttsYes } : null,
      coverage: row.coverage,
    })),
    skippedRows: skipped,
    coverage: { total: totalInputs, real, missing: totalInputs - real },
    log,
    fetchedAt: fixtures.fetchedAt || null,
    durationMs: Date.now() - started,
  };
}

/** Stored upcoming fixtures for one date. */
export function listUpcoming(date) {
  const db = getDb();
  ensureTable(db);
  return db
    .prepare(`SELECT * FROM ${TABLE} WHERE date = ? ORDER BY coalesce(time, '99:99') ASC, home ASC`)
    .all(String(date))
    .map(mapRow);
}

export function getUpcoming(key) {
  const db = getDb();
  ensureTable(db);
  const row = db.prepare(`SELECT * FROM ${TABLE} WHERE key = ?`).get(String(key));
  return row || null;
}

/**
 * Remove stored upcoming fixtures: specific keys, or every row on a date.
 * Only the pre-match records go — the finished-match database is untouched.
 */
export function deleteUpcoming({ date = null, keys = [] } = {}) {
  const db = getDb();
  ensureTable(db);
  const wanted = (Array.isArray(keys) ? keys : []).map(String).filter(Boolean);
  let deleted = 0;
  if (wanted.length) {
    const remove = db.prepare(`DELETE FROM ${TABLE} WHERE key = ?`);
    for (const key of wanted) deleted += remove.run(key).changes;
  } else if (date) {
    deleted = db.prepare(`DELETE FROM ${TABLE} WHERE date = ?`).run(String(date)).changes;
  }
  const remaining = date
    ? db.prepare(`SELECT COUNT(*) AS c FROM ${TABLE} WHERE date = ?`).get(String(date)).c
    : db.prepare(`SELECT COUNT(*) AS c FROM ${TABLE}`).get().c;
  return { deleted, remaining, date: date || null, keys: wanted };
}

/** Every date that currently holds upcoming fixtures. */
export function upcomingDates() {
  const db = getDb();
  ensureTable(db);
  return db
    .prepare(`
      SELECT date, COUNT(*) AS fixtures, SUM(price_known) AS priced,
             SUM(inputs_known) AS inputs_known, SUM(inputs_total) AS inputs_total,
             MAX(processed_at) AS processed_at
        FROM ${TABLE}
       GROUP BY date
       ORDER BY date ASC
    `)
    .all()
    .map((row) => ({
      date: row.date,
      fixtures: row.fixtures,
      priced: row.priced || 0,
      coverage: coverageOf(row.inputs_known, row.inputs_total),
      processed_at: row.processed_at,
    }));
}

function latestOf(list) {
  const rows = (list || []).filter((entry) => Array.isArray(entry) && Number.isFinite(Number(entry[1])));
  if (!rows.length) return null;
  return { score: String(rows[0][0]), probability: Number(rows[0][1]) };
}

function topScores(list, count = 3) {
  return (list || [])
    .filter((entry) => Array.isArray(entry) && Number.isFinite(Number(entry[1])) && entry[0] !== 'other')
    .slice(0, count)
    .map((entry) => ({ score: String(entry[0]), probability: Number(entry[1]) }));
}

/**
 * The causal readout in the shape the Predictions tab draws. The full graph
 * stays server-side; the page gets the probabilities, the phase script, the
 * exposure edges and the mechanism priors behind them.
 */
function serveCausal(readout) {
  if (!readout) return null;
  const script = readout.script || null;
  const form = (entry) => (entry
    ? {
        matches: entry.matches,
        raw: entry.raw,
        shrunk: entry.shrunk,
        reliability: entry.reliability,
        prior: entry.prior,
      }
    : null);
  const availability = (entry) => (entry
    ? {
        asOf: entry.asOf,
        ageDays: entry.ageDays,
        out: entry.counts?.out ?? 0,
        byGroup: entry.counts?.byGroup || {},
        names: (entry.rows || []).filter((row) => row.status !== 'doubtful').map((row) => `${row.name}${row.group ? ` (${row.group})` : ''}`),
        note: entry.note,
      }
    : null);
  const tags = (entry) => (entry?.tags || []).slice(0, 6).map((tag) => ({
    tag: tag.tag,
    count: tag.count,
    rate: tag.rate,
    example: tag.example,
  }));
  return {
    engine: readout.engine,
    p1: script?.p1 ?? null,
    pX: script?.pX ?? null,
    p2: script?.p2 ?? null,
    over25: script?.over25 ?? null,
    btts: script?.btts ?? null,
    expected_goals: script?.expected_goals ?? null,
    runs: script?.runs ?? null,
    half_width: script?.half_width ?? null,
    lambdas: readout.lambdas,
    baseline: readout.baseline,
    neutral: readout.neutral
      ? { p1: readout.neutral.p1, pX: readout.neutral.pX, p2: readout.neutral.p2, expected_goals: readout.neutral.expected_goals }
      : null,
    effect: readout.effect,
    phases: script?.phases || [],
    phase_script: readout.phase_script || [],
    pathways: script?.pathways || null,
    edges: (readout.edges || []).sort((a, b) => b.weight - a.weight).slice(0, 8),
    form: { home: form(readout.form?.home), away: form(readout.form?.away) },
    availability: { home: availability(readout.availability?.home), away: availability(readout.availability?.away) },
    mechanisms: {
      home: { team: readout.mechanisms?.home?.team, matches: readout.mechanisms?.home?.matches ?? 0, tags: tags(readout.mechanisms?.home) },
      away: { team: readout.mechanisms?.away?.team, matches: readout.mechanisms?.away?.matches ?? 0, tags: tags(readout.mechanisms?.away) },
    },
    gaps: readout.gaps || [],
    basis: readout.basis,
  };
}

/**
 * Score one stored upcoming fixture with the served artifact.
 *
 * The deep RL rollout is the served read; Model 1's numbers are returned beside
 * it as the priced benchmark. Nothing here re-reads the sources — the stored
 * record is the model's input.
 */
export function predictUpcoming(artifact, key, { runs = null } = {}) {
  const row = getUpcoming(key);
  if (!row) return null;
  let values;
  try {
    values = JSON.parse(row.inputs);
  } catch {
    return null;
  }
  const scored = scoreFixture(artifact, values, { seedKey: row.key, runs: runs || undefined });
  const described = describeRecord(values);
  // The causal engine reads only rows dated before the fixture, so it is a
  // second, mechanism-based read of the same fixture rather than a refit of
  // the same block. A failure here never blocks the served prediction.
  let causal = null;
  try {
    causal = serveCausal(causalReadout({
      home: row.home,
      away: row.away,
      date: row.date,
      league: row.league || '',
      country: row.country || '',
      runs: 2500,
      seedKey: row.key,
    }));
  } catch (error) {
    causal = { engine: CAUSAL_ENGINE, error: error.message };
  }
  const m1 = scored.m1;
  const drl = scored.drl;
  const goals = (home, away) => (Number.isFinite(home) && Number.isFinite(away) ? Number((home + away).toFixed(2)) : null);

  const m1Read = {
    model: m1.label,
    source: 'm1',
    p1: m1.p1,
    pX: m1.pX,
    p2: m1.p2,
    over25: m1.p_over25,
    btts: m1.p_btts,
    lambda_home: m1.lambda_home,
    lambda_away: m1.lambda_away,
    expected_goals: goals(m1.lambda_home, m1.lambda_away),
    top: topScores(m1.top),
    most_likely: latestOf(m1.top),
    runs: null,
    se: null,
  };
  const drlRead = drl
    ? {
        model: drl.label,
        source: 'drl',
        p1: drl.p1,
        pX: drl.pX,
        p2: drl.p2,
        over25: drl.over25,
        btts: drl.btts,
        lambda_home: drl.lambdaHome,
        lambda_away: drl.lambdaAway,
        expected_goals: goals(drl.lambdaHome, drl.lambdaAway),
        top: topScores(drl.top),
        most_likely: latestOf(drl.top),
        runs: drl.runs,
        se: drl.se,
      }
    : null;
  const causalRead = causal && !causal.error && Number.isFinite(causal.p1)
    ? {
        model: 'Causal state-transition engine',
        source: 'causal',
        p1: causal.p1,
        pX: causal.pX,
        p2: causal.p2,
        over25: causal.over25,
        btts: causal.btts,
        lambda_home: causal.lambdas?.home ?? null,
        lambda_away: causal.lambdas?.away ?? null,
        expected_goals: causal.expected_goals ?? goals(causal.lambdas?.home, causal.lambdas?.away),
        top: [],
        most_likely: null,
        runs: causal.runs,
        se: causal.half_width ?? null,
      }
    : null;

  // The served read is the causal engine: it models the phase script and the
  // mechanism graph rather than a flat recent-match block. The statistical
  // models stay in the response as benchmarks and are never removed, so a
  // failure of the engine falls back to them instead of a blank prediction.
  const served = causalRead || drlRead || m1Read;
  const benchmarks = [drlRead, m1Read].filter((entry) => entry && entry.source !== served.source);
  const mapped = mapRow(row);
  return {
    ...mapped,
    model_version: scored.version,
    served,
    verdict: composeVerdict(served, { timing: firstGoalCurve() }),
    benchmarks,
    causal,
    benchmark: m1Read,
    inputs: {
      ...described.coverage,
      missing: described.inputs.filter((entry) => entry.status !== 'real').map((entry) => entry.name),
    },
  };
}

/** Every stored upcoming fixture on a date, scored in one pass. */
export function predictUpcomingDate(artifact, date, { runs = null } = {}) {
  const rows = listUpcoming(date);
  const predictions = [];
  const missing = [];
  for (const row of rows) {
    const prediction = predictUpcoming(artifact, row.key, { runs });
    if (prediction) predictions.push(prediction);
    else missing.push(row.key);
  }
  return { date, count: predictions.length, predictions, missing };
}
