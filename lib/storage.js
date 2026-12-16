import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { saveScoring } from './scoring.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, '..', 'data');

/**
 * SQLite history database.
 *
 * The old store kept every record in RAM and re-serialized the whole file on
 * each save, so the process died once the collection outgrew the heap. Now the
 * durable store is an on-disk SQLite file in WAL mode:
 *
 *   matches        one row per match: the spine (identity, result, odds
 *                  summary, standings snapshot, form, explanation…) plus the
 *                  derived flags the dashboard aggregates.
 *   match_payloads one row per match holding the fat payload
 *                  (preMatch, matchEvents, markets, lineups). List and query
 *                  paths never read this table; only a single-record read does.
 *
 * Writes touch only the rows of the match being stored, and the fingerprint is
 * enforced by a unique index instead of an in-memory scan.
 */
export const PAYLOAD_KEYS = ['preMatch', 'matchEvents', 'markets', 'lineups'];

const LEGACY_FILE = process.env.HISTORY_DB_FILE
  ? path.resolve(process.env.HISTORY_DB_FILE)
  : path.join(DATA_DIR, 'history.json');

const DB_FILE = process.env.HISTORY_SQLITE_FILE
  ? path.resolve(process.env.HISTORY_SQLITE_FILE)
  : LEGACY_FILE.toLowerCase().endsWith('.json')
    ? `${LEGACY_FILE.slice(0, -5)}.sqlite`
    : path.join(DATA_DIR, 'history.sqlite');

let db = null;
let stmts = null;

function ensureDir() {
  fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });
}

function prepare(handle) {
  return {
    selectKey: handle.prepare('SELECT key FROM matches WHERE key = ?'),
    selectFingerprint: handle.prepare('SELECT key FROM matches WHERE fingerprint = ? LIMIT 1'),
    selectSpine: handle.prepare('SELECT body FROM matches WHERE key = ?'),
    selectPayload: handle.prepare('SELECT body FROM match_payloads WHERE key = ?'),
    selectDepth: handle.prepare('SELECT has_explanation, has_events FROM matches WHERE key = ?'),
    upsertSpine: handle.prepare(`
      INSERT INTO matches (
        key, date, time, league, country, home, away, outcome,
        home_score, away_score, fingerprint, processed_at, source,
        has_stats, has_standings, has_odds, has_players, has_events,
        has_markets, has_explanation, body
      ) VALUES (
        @key, @date, @time, @league, @country, @home, @away, @outcome,
        @home_score, @away_score, @fingerprint, @processed_at, @source,
        @has_stats, @has_standings, @has_odds, @has_players, @has_events,
        @has_markets, @has_explanation, @body
      )
      ON CONFLICT(key) DO UPDATE SET
        date = excluded.date,
        time = excluded.time,
        league = excluded.league,
        country = excluded.country,
        home = excluded.home,
        away = excluded.away,
        outcome = excluded.outcome,
        home_score = excluded.home_score,
        away_score = excluded.away_score,
        fingerprint = excluded.fingerprint,
        processed_at = excluded.processed_at,
        source = excluded.source,
        has_stats = excluded.has_stats,
        has_standings = excluded.has_standings,
        has_odds = excluded.has_odds,
        has_players = excluded.has_players,
        has_events = excluded.has_events,
        has_markets = excluded.has_markets,
        has_explanation = excluded.has_explanation,
        body = excluded.body
    `),
    upsertPayload: handle.prepare(`
      INSERT INTO match_payloads (key, body) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET body = excluded.body
    `),
    deletePayload: handle.prepare('DELETE FROM match_payloads WHERE key = ?'),
    count: handle.prepare('SELECT COUNT(*) AS c FROM matches'),
    countPayloads: handle.prepare('SELECT COUNT(*) AS c FROM match_payloads'),
  };
}

function open() {
  if (db) return db;
  ensureDir();
  db = new Database(DB_FILE);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  db.pragma('wal_autocheckpoint = 1000');
  db.pragma('journal_size_limit = 67108864');
  db.exec(`
    CREATE TABLE IF NOT EXISTS matches (
      key TEXT PRIMARY KEY,
      date TEXT NOT NULL,
      time TEXT,
      league TEXT,
      country TEXT,
      home TEXT,
      away TEXT,
      outcome TEXT,
      home_score INTEGER,
      away_score INTEGER,
      fingerprint TEXT NOT NULL,
      processed_at TEXT,
      source TEXT NOT NULL DEFAULT 'scraped',
      has_stats INTEGER NOT NULL DEFAULT 0,
      has_standings INTEGER NOT NULL DEFAULT 0,
      has_odds INTEGER NOT NULL DEFAULT 0,
      has_players INTEGER NOT NULL DEFAULT 0,
      has_events INTEGER NOT NULL DEFAULT 0,
      has_markets INTEGER NOT NULL DEFAULT 0,
      has_explanation INTEGER NOT NULL DEFAULT 0,
      body TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS matches_fingerprint_unique ON matches(fingerprint);
    CREATE INDEX IF NOT EXISTS matches_date_idx ON matches(date);
    CREATE INDEX IF NOT EXISTS matches_outcome_idx ON matches(outcome);
    CREATE INDEX IF NOT EXISTS matches_league_idx ON matches(league);
    CREATE TABLE IF NOT EXISTS match_payloads (
      key TEXT PRIMARY KEY REFERENCES matches(key) ON DELETE CASCADE,
      body TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS match_features (
      key TEXT PRIMARY KEY REFERENCES matches(key) ON DELETE CASCADE,
      date TEXT NOT NULL,
      league TEXT,
      has_table INTEGER NOT NULL DEFAULT 0,
      home_pos INTEGER,
      away_pos INTEGER,
      pos_gap INTEGER,
      home_form_pts INTEGER,
      away_form_pts INTEGER,
      form_gap INTEGER,
      home_rest_days INTEGER,
      away_rest_days INTEGER,
      rest_gap INTEGER,
      h2h_mp INTEGER,
      h2h_hw INTEGER,
      h2h_d INTEGER,
      h2h_aw INTEGER,
      body TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS match_features_date_idx ON match_features(date);
    CREATE INDEX IF NOT EXISTS match_features_league_idx ON match_features(league);
    CREATE TABLE IF NOT EXISTS sharp_odds (
      key TEXT PRIMARY KEY REFERENCES matches(key) ON DELETE CASCADE,
      source TEXT NOT NULL,
      ps_open_home REAL, ps_open_draw REAL, ps_open_away REAL,
      ps_close_home REAL, ps_close_draw REAL, ps_close_away REAL,
      b365_close_home REAL, b365_close_draw REAL, b365_close_away REAL,
      books_json TEXT,
      referee TEXT,
      fthg INTEGER, ftag INTEGER,
      link_score REAL
    );
    CREATE INDEX IF NOT EXISTS sharp_odds_referee_idx ON sharp_odds(referee);
    CREATE TABLE IF NOT EXISTS match_referee (
      key TEXT PRIMARY KEY REFERENCES matches(key) ON DELETE CASCADE,
      date TEXT NOT NULL,
      ref_matches INTEGER,
      ref_home_rate REAL,
      ref_goals REAL
    );
    CREATE TABLE IF NOT EXISTS match_lineup_features (
      key TEXT PRIMARY KEY REFERENCES matches(key) ON DELETE CASCADE,
      date TEXT NOT NULL,
      kickoff_utc INTEGER,
      as_of TEXT NOT NULL,
      home_continuity REAL, away_continuity REAL,
      home_changes INTEGER, away_changes INTEGER,
      home_absent INTEGER, away_absent INTEGER,
      home_unavailable INTEGER, away_unavailable INTEGER,
      home_starts14 INTEGER, away_starts14 INTEGER,
      home_strength REAL, away_strength REAL,
      strength_gap REAL,
      body TEXT NOT NULL
    );
  `);
  // A database written before the source column existed gets it now. Rows
  // imported from a CSV file are marked so the Datasets tab can tell the two
  // collections apart; everything else came from the website.
  const columns = db.prepare('PRAGMA table_info(matches)').all().map((c) => c.name);
  if (!columns.includes('source')) {
    db.exec("ALTER TABLE matches ADD COLUMN source TEXT NOT NULL DEFAULT 'scraped'");
    db.exec(`UPDATE matches SET source = 'import' WHERE body LIKE '%"importedFrom"%'`);
  }
  db.exec('CREATE INDEX IF NOT EXISTS matches_source_idx ON matches(source)');
  stmts = prepare(db);
  return db;
}

const fingerprintCache = new WeakMap();

/**
 * Canonical URL for record keys: lower-case host, no query/hash, exactly one
 * trailing slash. Existing stored keys already follow this shape, so
 * re-processing updates a record instead of creating a second one.
 */
export function normalizeUrl(url) {
  const raw = String(url || '').trim();
  if (!raw) return '';
  if (!/^https?:\/\//i.test(raw)) return raw;
  try {
    const parsed = new URL(raw);
    const pathname = parsed.pathname.endsWith('/') ? parsed.pathname : `${parsed.pathname}/`;
    return `${parsed.protocol}//${parsed.host.toLowerCase()}${pathname}`;
  } catch {
    return raw.replace(/[?#].*$/, '');
  }
}

function normalizeRecordKey(key) {
  const raw = String(key || '');
  const index = raw.indexOf('|');
  if (index === -1) return raw;
  const date = raw.slice(0, index);
  const url = raw.slice(index + 1);
  return url ? `${date}|${normalizeUrl(url)}` : raw;
}

export function recordKey(date, url) {
  const u = normalizeUrl(url);
  if (u) return `${date}|${u}`;
  return `${date}|legacy`;
}

function normalizeTeam(name) {
  return String(name || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/**
 * Identity of a fixture that does not depend on URL spelling: the same two
 * teams on the same date are the same match. This is what blocks duplicates,
 * and it is enforced by a unique index on matches.fingerprint.
 */
export function fixtureFingerprint(row) {
  if (!row) return '';
  const cached = fingerprintCache.get(row);
  if (cached) return cached;
  const fingerprint = `${row.date || ''}|${normalizeTeam(row.home)}|${normalizeTeam(row.away)}`;
  fingerprintCache.set(row, fingerprint);
  return fingerprint;
}

function splitRecord(record) {
  const spine = {};
  for (const [key, value] of Object.entries(record)) {
    if (!PAYLOAD_KEYS.includes(key)) spine[key] = value;
  }
  const payload = {};
  for (const key of PAYLOAD_KEYS) {
    if (key in record) payload[key] = record[key];
  }
  return { spine, payload };
}

function scoreValue(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function derivedFlags(record) {
  const marketCount = record.markets
    ? Object.values(record.markets).filter(Boolean).length
    : 0;
  return {
    has_stats: record.hasStats ? 1 : 0,
    has_standings: record.hasStandings ? 1 : 0,
    has_odds: record.odds || record.best1x2 ? 1 : 0,
    has_players: record.preMatch?.home?.players?.length || record.preMatch?.away?.players?.length ? 1 : 0,
    has_events: record.matchEvents?.hasEvents ? 1 : 0,
    has_markets: marketCount,
    has_explanation: record.explanation ? 1 : 0,
  };
}

/** Write one match: only its own rows are touched, inside one transaction. */
function persist(record) {
  const handle = open();
  const { spine, payload } = splitRecord(record);
  const flags = derivedFlags(record);
  const spineKey = {
    key: record.key,
    date: record.date || '',
    time: spine.time ?? null,
    league: spine.league ?? null,
    country: spine.country ?? null,
    home: spine.home ?? null,
    away: spine.away ?? null,
    outcome: spine.outcome ?? null,
    home_score: scoreValue(spine.homeScore),
    away_score: scoreValue(spine.awayScore),
    fingerprint: record.fingerprint || fixtureFingerprint(record),
    processed_at: spine.processedAt ?? null,
    source: spine.importedFrom ? 'import' : 'scraped',
    body: JSON.stringify(spine),
    ...flags,
  };
  const write = handle.transaction(() => {
    stmts.upsertSpine.run(spineKey);
    stmts.upsertPayload.run(spineKey.key, JSON.stringify(payload));
    // Goal timings are stored beside the match in the same transaction, so a
    // record can never exist without its scoring read being consistent with it.
    saveScoring(handle, { ...record, key: spineKey.key });
  });
  write();
}

function mergeSpineAndPayload(spineJson, payloadJson) {
  if (!spineJson) return null;
  const spine = JSON.parse(spineJson);
  if (payloadJson) Object.assign(spine, JSON.parse(payloadJson));
  return spine;
}

function readFull(key) {
  open();
  const spine = stmts.selectSpine.get(key);
  if (!spine) return null;
  const payload = stmts.selectPayload.get(key);
  return mergeSpineAndPayload(spine.body, payload?.body);
}

/**
 * Store a match. Upserts by key, and also refuses a second copy of a fixture
 * seen under a different URL (same date + teams): the existing record is
 * updated in place and keeps its original key.
 */
/** The one open handle, so derived layers share this connection and its pragmas. */
export function getDb() {
  return open();
}

export function upsertRecord(record) {
  open();
  const incoming = { ...record };
  incoming.key = incoming.key
    ? normalizeRecordKey(incoming.key)
    : recordKey(incoming.date, incoming.url);
  const fingerprint = fixtureFingerprint(incoming);
  incoming.fingerprint = fingerprint;

  let targetKey = incoming.key;
  if (!stmts.selectKey.get(targetKey)) {
    const clash = stmts.selectFingerprint.get(fingerprint);
    if (clash && clash.key !== targetKey) targetKey = clash.key;
  }

  const existing = readFull(targetKey);
  const merged = {
    ...existing,
    ...incoming,
    key: targetKey,
    fingerprint,
    processedAt: incoming.processedAt || new Date().toISOString(),
  };
  persist(merged);
  invalidateSummaryCache();
  return merged;
}

/**
 * Store many matches inside one transaction. Used by bulk imports (migration,
 * benchmarks); the collector still writes one match at a time so each result is
 * durable as soon as it is scraped.
 */
export function upsertRecords(records) {
  open();
  const run = db.transaction((rows) => {
    for (const row of rows) upsertRecord(row);
  });
  run(records);
  return records.length;
}

export function getRecord(key) {
  return readFull(String(key || ''));
}

/**
 * True when a stored row already carries work the bulk lane must not overwrite
 * (an explanation or match events). Used to keep thin backfills from degrading
 * rows the full pipeline has processed.
 */
export function isDeepRow(key) {
  open();
  const row = stmts.selectDepth.get(String(key || ''));
  return Boolean(row && (row.has_explanation || row.has_events));
}

/**
 * True when this fixture is already stored with the same final scoreline and a
 * written explanation. Nothing new can be learned by scraping it again, which is
 * what makes re-running a date range cheap and idempotent. A row without an
 * explanation (an older, shallow import) still gets processed.
 */
export function isProcessedResult(key, homeScore, awayScore) {
  open();
  const row = db.prepare('SELECT home_score, away_score, body, has_explanation FROM matches WHERE key = ?').get(String(key || ''));
  if (!row) return false;
  // A match that went to extra time is stored on its 90-minute score while the
  // board shows the score after extra time; compare against that reference so a
  // re-run does not re-scrape it forever.
  let home = row.home_score;
  let away = row.away_score;
  try {
    const body = JSON.parse(row.body);
    if (body.extraTime?.score) {
      home = body.extraTime.score.home;
      away = body.extraTime.score.away;
    }
  } catch {
    // Keep the stored columns when the body cannot be read.
  }
  return Number(home) === Number(homeScore)
    && Number(away) === Number(awayScore)
    && Boolean(row.has_explanation);
}

function likePattern(value) {
  return `%${String(value).toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

function buildWhere(filters = {}) {
  const clauses = [];
  const params = [];
  if (filters.date) {
    clauses.push('date = ?');
    params.push(String(filters.date));
  }
  if (filters.outcome) {
    clauses.push('outcome = ?');
    params.push(String(filters.outcome));
  }
  if (filters.league) {
    clauses.push("lower(coalesce(league, '')) LIKE ? ESCAPE '\\'");
    params.push(likePattern(filters.league));
  }
  if (filters.q) {
    clauses.push("lower(coalesce(home, '') || ' ' || coalesce(away, '') || ' ' || coalesce(league, '')) LIKE ? ESCAPE '\\'");
    params.push(likePattern(filters.q));
  }
  return { where: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '', params };
}

export function listRecords(filters = {}) {
  const handle = open();
  const limit = Math.min(Math.max(Number(filters.limit) || 100, 1), 2000);
  const offset = Math.max(Number(filters.offset) || 0, 0);
  const { where, params } = buildWhere(filters);
  const total = handle.prepare(`SELECT COUNT(*) AS c FROM matches ${where}`).get(...params).c;
  const rows = handle
    .prepare(
      `SELECT body FROM matches ${where}
       ORDER BY date DESC, coalesce(time, 'null') ASC, rowid ASC
       LIMIT ? OFFSET ?`,
    )
    .all(...params, limit, offset);
  return { total, offset, limit, matches: rows.map((row) => JSON.parse(row.body)) };
}

// The stored totals and the per-date roll-up scan the whole match table, and
// both are read on every tab switch. They only change when matches are written,
// so a short cache keeps switching tabs from stalling the server each time.
const SUMMARY_TTL_MS = 15 * 1000;
const summaryCache = new Map();

export function invalidateSummaryCache() {
  summaryCache.clear();
}

function cachedSummary(name, build) {
  const hit = summaryCache.get(name);
  if (hit && Date.now() - hit.at < SUMMARY_TTL_MS) return hit.value;
  const value = build();
  summaryCache.set(name, { at: Date.now(), value });
  return value;
}

export function databaseStats() {
  return cachedSummary('stats', computeDatabaseStats);
}

function computeDatabaseStats() {
  const handle = open();
  const totals = handle.prepare(`
    SELECT
      COUNT(*) AS total,
      SUM(CASE WHEN home_score IS NOT NULL AND away_score IS NOT NULL THEN 1 ELSE 0 END) AS finished,
      SUM(has_odds) AS withOdds,
      SUM(has_stats) AS withStats,
      SUM(has_standings) AS withStandings,
      SUM(has_players) AS withPlayers,
      SUM(has_events) AS withEvents,
      SUM(has_explanation) AS withExplanation,
      SUM(CASE WHEN has_markets >= 5 THEN 1 ELSE 0 END) AS withAllMarkets,
      SUM(CASE WHEN outcome = '1' THEN 1 ELSE 0 END) AS o1,
      SUM(CASE WHEN outcome = 'X' THEN 1 ELSE 0 END) AS oX,
      SUM(CASE WHEN outcome = '2' THEN 1 ELSE 0 END) AS o2,
      COUNT(DISTINCT date) AS dateCount,
      MIN(date) AS firstDate,
      MAX(date) AS lastDate
    FROM matches
  `).get();

  const byOutcome = { '1': totals.o1 || 0, X: totals.oX || 0, '2': totals.o2 || 0 };
  const leagues = handle.prepare(`
    SELECT COALESCE(NULLIF(league, ''), 'Unknown') AS name, COUNT(*) AS count
    FROM matches
    GROUP BY name
    ORDER BY count DESC, MIN(rowid) ASC
    LIMIT 30
  `).all();

  const duplicates = handle.prepare(
    'SELECT (COUNT(*) - COUNT(DISTINCT fingerprint)) AS records FROM matches',
  ).get().records;
  const duplicateGroups = handle.prepare(
    'SELECT COUNT(*) AS groups FROM (SELECT fingerprint FROM matches GROUP BY fingerprint HAVING COUNT(*) > 1)',
  ).get().groups;

  return {
    total: totals.total || 0,
    finished: totals.finished || 0,
    withOdds: totals.withOdds || 0,
    withStats: totals.withStats || 0,
    withStandings: totals.withStandings || 0,
    withPlayers: totals.withPlayers || 0,
    withEvents: totals.withEvents || 0,
    withExplanation: totals.withExplanation || 0,
    withAllMarkets: totals.withAllMarkets || 0,
    duplicates: duplicates || 0,
    duplicateGroups: duplicateGroups || 0,
    byOutcome,
    leagues,
    dates: {
      count: totals.dateCount || 0,
      first: totals.firstDate || null,
      last: totals.lastDate || null,
    },
    dbFile: DB_FILE,
  };
}

/**
 * Every date that has at least one stored match, with its outcome split and
 * the last time that date was processed.
 */
export function listDates() {
  return cachedSummary('dates', computeListDates);
}

function computeListDates() {
  const handle = open();
  const rows = handle.prepare(`
    SELECT
      date,
      COUNT(*) AS matches,
      SUM(CASE WHEN outcome = '1' THEN 1 ELSE 0 END) AS o1,
      SUM(CASE WHEN outcome = 'X' THEN 1 ELSE 0 END) AS oX,
      SUM(CASE WHEN outcome = '2' THEN 1 ELSE 0 END) AS o2,
      SUM(has_explanation) AS explained,
      SUM(has_players) AS withPlayers,
      SUM(has_events) AS withEvents,
      MAX(processed_at) AS lastProcessedAt
    FROM matches
    GROUP BY date
    ORDER BY date DESC
  `).all();

  const dates = rows.map((row) => ({
    date: row.date,
    matches: row.matches,
    byOutcome: { '1': row.o1 || 0, X: row.oX || 0, '2': row.o2 || 0 },
    explained: row.explained || 0,
    withPlayers: row.withPlayers || 0,
    withEvents: row.withEvents || 0,
    lastProcessedAt: row.lastProcessedAt || null,
  }));

  return {
    totalDates: dates.length,
    totalMatches: dates.reduce((sum, entry) => sum + entry.matches, 0),
    dates,
  };
}

export function clearAll() {
  const handle = open();
  const wipe = handle.transaction(() => {
    handle.prepare('DELETE FROM match_payloads').run();
    handle.prepare('DELETE FROM matches').run();
  });
  wipe();
  return { deleted: true };
}

/**
 * Fast full reset: close the SQLite handle and remove the database file
 * instead of deleting 534k rows and cascading through every index. Reopening
 * recreates the schema immediately. Returns the number of matches removed.
 */
export function resetStorage({ includeLegacy = false } = {}) {
  const handle = open();
  const removed = stmts.count.get().c;
  if (db) {
    db.close();
    db = null;
    stmts = null;
  }
  for (const suffix of ['', '-wal', '-shm']) {
    fs.rmSync(`${DB_FILE}${suffix}`, { force: true });
  }
  // A fresh default DB must not silently re-import the old JSON store. Only
  // touch it when explicitly requested and only for the default database path;
  // a throwaway HISTORY_SQLITE_FILE test must never delete production history.
  const defaultDb = path.join(DATA_DIR, 'history.sqlite');
  if (includeLegacy && DB_FILE === defaultDb) {
    fs.rmSync(LEGACY_FILE, { force: true });
  }
  open();
  invalidateSummaryCache();
  return { deleted: removed, remaining: 0 };
}

/**
 * Delete stored matches. Pass `keys` for specific records, `all` to wipe the
 * database, or list filters (date/outcome/league/q) to delete a matching slice.
 */
export function deleteRecords({ keys = [], all = false, ...filters } = {}) {
  const handle = open();
  const wanted = new Set((Array.isArray(keys) ? keys : []).map(String).filter(Boolean));
  const useFilters = wanted.size === 0 && !all;
  let removed = 0;

  const run = handle.transaction(() => {
    if (all) {
      removed = stmts.count.get().c;
      handle.prepare('DELETE FROM match_payloads').run();
      handle.prepare('DELETE FROM matches').run();
      return;
    }
    if (!useFilters) {
      const del = handle.prepare('DELETE FROM matches WHERE key = ?');
      for (const key of wanted) removed += del.run(key).changes;
      return;
    }
    const { where, params } = buildWhere(filters);
    removed = handle.prepare(`SELECT COUNT(*) AS c FROM matches ${where}`).get(...params).c;
    handle.prepare(`DELETE FROM match_payloads WHERE key IN (SELECT key FROM matches ${where})`).run(...params);
    handle.prepare(`DELETE FROM matches ${where}`).run(...params);
  });
  run();

  invalidateSummaryCache();
  return { deleted: removed, remaining: stmts.count.get().c };
}

/**
 * A match without a result teaches nothing and can never be used as an outcome
 * sample, so such records are removed. Called once at startup.
 */
export function pruneWithoutOutcome() {
  const handle = open();
  const missing = "outcome IS NULL OR outcome = ''";
  const removed = handle.prepare(`SELECT COUNT(*) AS c FROM matches WHERE ${missing}`).get().c;
  if (!removed) return 0;
  const run = handle.transaction(() => {
    handle.prepare(`DELETE FROM match_payloads WHERE key IN (SELECT key FROM matches WHERE ${missing})`).run();
    handle.prepare(`DELETE FROM matches WHERE ${missing}`).run();
  });
  run();
  invalidateSummaryCache();
  return removed;
}

/** Return free pages to the filesystem (used after bulk deletes). */
export function compact() {
  const handle = open();
  handle.exec('VACUUM');
  return storageInfo();
}

/**
 * Persist derived pre-match features (see lib/features.js). Rows are keyed to
 * the match, so a rebuild is idempotent: it replaces, never duplicates.
 */
export function saveFeatures(rows) {
  const handle = open();
  const stmt = handle.prepare(`
    INSERT INTO match_features (
      key, date, league, has_table, home_pos, away_pos, pos_gap,
      home_form_pts, away_form_pts, form_gap, home_rest_days, away_rest_days, rest_gap,
      h2h_mp, h2h_hw, h2h_d, h2h_aw, body
    ) VALUES (
      @key, @date, @league, @has_table, @home_pos, @away_pos, @pos_gap,
      @home_form_pts, @away_form_pts, @form_gap, @home_rest_days, @away_rest_days, @rest_gap,
      @h2h_mp, @h2h_hw, @h2h_d, @h2h_aw, @body
    )
    ON CONFLICT(key) DO UPDATE SET
      date = excluded.date, league = excluded.league, has_table = excluded.has_table,
      home_pos = excluded.home_pos, away_pos = excluded.away_pos, pos_gap = excluded.pos_gap,
      home_form_pts = excluded.home_form_pts, away_form_pts = excluded.away_form_pts, form_gap = excluded.form_gap,
      home_rest_days = excluded.home_rest_days, away_rest_days = excluded.away_rest_days, rest_gap = excluded.rest_gap,
      h2h_mp = excluded.h2h_mp, h2h_hw = excluded.h2h_hw, h2h_d = excluded.h2h_d, h2h_aw = excluded.h2h_aw,
      body = excluded.body
  `);
  const run = handle.transaction((items) => {
    for (const item of items) stmt.run(item);
  });
  run(rows);
  return rows.length;
}

export function clearFeatures() {
  const handle = open();
  const removed = handle.prepare('SELECT COUNT(*) AS c FROM match_features').get().c;
  handle.prepare('DELETE FROM match_features').run();
  return removed;
}

/** Features for one match, or null when the store has not been built for it. */
export function getFeatures(key) {
  open();
  const row = db.prepare('SELECT body FROM match_features WHERE key = ?').get(String(key || ''));
  return row ? JSON.parse(row.body) : null;
}

/** Coverage summary for the derived store. */
export function featureCoverage() {
  const handle = open();
  const total = handle.prepare('SELECT COUNT(*) AS c FROM matches').get().c;
  const rows = handle.prepare(`
    SELECT COUNT(*) AS features,
      SUM(CASE WHEN has_table = 1 THEN 1 ELSE 0 END) AS with_table,
      SUM(CASE WHEN pos_gap IS NOT NULL THEN 1 ELSE 0 END) AS with_pos,
      SUM(CASE WHEN h2h_mp > 0 THEN 1 ELSE 0 END) AS with_h2h,
      SUM(CASE WHEN home_rest_days IS NOT NULL AND away_rest_days IS NOT NULL THEN 1 ELSE 0 END) AS with_rest,
      MIN(date) AS first_date, MAX(date) AS last_date
    FROM match_features`).get();
  const noHistory = handle.prepare("SELECT COUNT(*) AS c FROM match_features WHERE json_extract(body, '$.home.hasHistory') = 0 OR json_extract(body, '$.away.hasHistory') = 0").get().c;
  // A feature row is a snapshot of a match as of kickoff; matches processed
  // after the last rebuild show up here until `npm run db:features` runs again.
  const missing = Math.max(0, total - rows.features);
  return { matches: total, ...rows, missing, stale: missing > 0, noHistory };
}

/** Row counts for migration checks and diagnostics. */
export function storageInfo() {
  const handle = open();
  return {
    file: DB_FILE,
    journalMode: handle.pragma('journal_mode', { simple: true }),
    matches: stmts.count.get().c,
    payloads: stmts.countPayloads.get().c,
    legacyFile: LEGACY_FILE,
    legacyExists: fs.existsSync(LEGACY_FILE),
  };
}

/**
 * Move the old JSON database into SQLite. Runs once at startup: if the SQLite
 * store is empty and the legacy file is present, every record is written
 * through the same upsert path the collector uses. The JSON file is left in
 * place as a backup — nothing is deleted here.
 */
export function migrateLegacyJson({ force = false } = {}) {
  open();
  const already = stmts.count.get().c;
  if (already > 0 && !force) return { migrated: 0, skipped: true, rows: already };
  if (!fs.existsSync(LEGACY_FILE)) return { migrated: 0, skipped: true, rows: already, reason: 'no legacy file' };

  const parsed = JSON.parse(fs.readFileSync(LEGACY_FILE, 'utf8'));
  const records = Object.values(parsed.records || {}).filter((row) => row && typeof row === 'object');
  upsertRecords(records);

  const rows = stmts.count.get().c;
  if (rows !== records.length) {
    throw new Error(`migration row count mismatch: json ${records.length} vs sqlite ${rows}`);
  }
  return { migrated: records.length, rows, source: LEGACY_FILE, destination: DB_FILE, skipped: false };
}

// A restored workspace has the JSON backup but no SQLite file; migrate on load
// so the app comes up with the same history it had before.
try {
  const result = migrateLegacyJson();
  if (result.migrated) {
    console.log(
      `[storage] migrated ${result.migrated} record(s) from ${path.basename(LEGACY_FILE)} to ${path.basename(DB_FILE)} (WAL)`,
    );
  }
} catch (error) {
  console.error(`[storage] migration failed: ${error.message}`);
  throw error;
}

/* ---------- player-level layer ---------- */

function parseMaybeJson(text, fallback) {
  try {
    return text ? JSON.parse(text) : fallback;
  } catch {
    return fallback;
  }
}

/**
 * Derived stores are created by the script that fills them, so a freshly reset
 * database may not have one yet. A missing store means "nothing stored", never
 * a crash: these readers run inside async Express handlers, where a throw would
 * take the whole server down instead of failing one request.
 */
const tableCache = new Set();
function hasTable(name) {
  if (tableCache.has(name)) return true;
  const found = db
    .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(name);
  if (found) tableCache.add(name);
  return Boolean(found);
}

/** Confirmed/predicted lineup with its source and as-of stamp. */
export function getLineup(key) {
  open();
  if (!hasTable('match_lineups')) return null;
  const row = db.prepare('SELECT * FROM match_lineups WHERE match_key = ?').get(String(key || ''));
  if (!row) return null;
  return {
    matchKey: row.match_key,
    fotmobId: row.fotmob_id,
    source: row.source,
    sourceUrl: row.source_url,
    fetchedAt: row.fetched_at,
    asOf: row.as_of,
    lineupType: row.lineup_type,
    homeFormation: row.home_formation,
    awayFormation: row.away_formation,
    homeCoach: row.home_coach,
    awayCoach: row.away_coach,
    homeStarters: parseMaybeJson(row.home_starters, []),
    awayStarters: parseMaybeJson(row.away_starters, []),
    homeSubs: parseMaybeJson(row.home_subs, []),
    awaySubs: parseMaybeJson(row.away_subs, []),
    homeUnavailable: parseMaybeJson(row.home_unavailable, []),
    awayUnavailable: parseMaybeJson(row.away_unavailable, []),
  };
}

/** Derived, as-of-kickoff player-level features for one match. */
export function getLineupFeatures(key) {
  open();
  if (!hasTable('match_lineup_features')) return null;
  const row = db
    .prepare('SELECT body, as_of, kickoff_utc FROM match_lineup_features WHERE key = ?')
    .get(String(key || ''));
  return row ? { ...parseMaybeJson(row.body, {}), asOf: row.as_of, kickoffUtc: row.kickoff_utc } : null;
}

/** Every stored model prediction for one match, market-anchored rows first. */
export function getPredictions(key) {
  open();
  if (!hasTable('match_predictions')) return [];
  return db
    .prepare(
      `SELECT * FROM match_predictions WHERE key = ? ORDER BY model`,
    )
    .all(String(key || ''));
}

export function getPrediction(key) {
  return getPredictions(key)[0] || null;
}
