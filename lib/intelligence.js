/**
 * Shared intelligence layer — the blueprint's tables, written from the data the
 * existing pipeline already fetches for one match.
 *
 * Nothing here re-scrapes: `processOne` hands over the record it has just built
 * plus the raw source payloads, and every layer is derived from those. A match
 * that is already stored can be rebuilt from its stored record alone
 * (`writeStoredLayers`), which is what keeps a re-run of a range free of
 * network calls and free of duplicates.
 *
 * Honesty rules that hold for every table:
 *   - an unknown value is NULL, never 0;
 *   - every row that describes knowledge records when it became knowable, and a
 *     pre-kickoff snapshot never contains anything stamped after kickoff;
 *   - a row that could not be derived is reported as missing for that match, not
 *     written as a placeholder.
 */
import crypto from 'node:crypto';
import { getDb } from './storage.js';
import { writeMechanisms, readMechanisms, reviewMatch } from './causal.js';
import { goalPricesOf } from './markets.js';

/* ---------- small helpers ---------- */

const norm = (value) => String(value ?? '')
  .toLowerCase()
  .normalize('NFD')
  .replace(/[\u0300-\u036f]/g, '')
  .replace(/[^a-z0-9]+/g, ' ')
  .trim();

const hash = (value) => crypto.createHash('sha1').update(String(value)).digest('hex').slice(0, 14);
const slug = (value) => norm(value).replace(/ /g, '-');
const num = (value) => {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};
const round = (value, digits = 4) => {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return null;
  const factor = 10 ** digits;
  return Math.round(parsed * factor) / factor;
};

/** Season token from a league name ("Premier League 2025/2026" -> "2025/2026"). */
function seasonOf(league, date) {
  const raw = String(league || '').trim();
  const match = raw.match(/^(.*?)\s+(\d{4})(?:\s*[/-]\s*(\d{2,4}))?$/);
  if (match && match[2]) {
    const start = Number(match[2]);
    const tail = match[3] ? (match[3].length === 2 ? `20${match[3]}` : match[3]) : null;
    return { base: match[1].trim() || raw, label: tail ? `${start}/${String(Number(tail) % 100).padStart(2, '0')}` : String(start) };
  }
  const [year, month] = String(date || '').split('-').map(Number);
  if (!Number.isFinite(year)) return { base: raw, label: 'unknown' };
  const start = month >= 7 ? year : year - 1;
  return { base: raw, label: `${start}/${String((start + 1) % 100).padStart(2, '0')}` };
}

/** BetExplorer prints UTC+1; a missing time falls back to midday and is flagged. */
function kickoffOf(record) {
  if (Number.isFinite(Number(record.kickoff)) && Number(record.kickoff) > 0) {
    return { kickoff: Number(record.kickoff), estimated: 0 };
  }
  const [hour, minute] = String(record.time || '12:00').split(':').map(Number);
  const [year, month, day] = String(record.date || '').split('-').map(Number);
  if (!Number.isFinite(year)) return { kickoff: null, estimated: 1 };
  const seconds = Date.UTC(year, month - 1, day, Number.isFinite(hour) ? hour : 12, Number.isFinite(minute) ? minute : 0) / 1000 - 3600;
  return { kickoff: Math.floor(seconds), estimated: record.time ? 0 : 1 };
}

const iso = (seconds) => (Number.isFinite(seconds) ? new Date(seconds * 1000).toISOString() : null);

/* ---------- schema ---------- */

const SCHEMA = `
CREATE TABLE IF NOT EXISTS competitions (
  competition_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  country TEXT NOT NULL,
  tier INTEGER,
  format TEXT NOT NULL DEFAULT 'league',
  is_continental INTEGER NOT NULL DEFAULT 0,
  is_womens INTEGER NOT NULL DEFAULT 0,
  is_youth INTEGER NOT NULL DEFAULT 0,
  tracked INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS seasons (
  season_id TEXT PRIMARY KEY,
  competition_id TEXT NOT NULL REFERENCES competitions(competition_id),
  label TEXT NOT NULL,
  start_date TEXT,
  end_date TEXT,
  team_count INTEGER
);
CREATE TABLE IF NOT EXISTS teams (
  team_id TEXT PRIMARY KEY,
  canonical_name TEXT NOT NULL,
  country TEXT,
  founded INTEGER,
  stadium TEXT
);
CREATE TABLE IF NOT EXISTS team_aliases (
  alias_norm TEXT PRIMARY KEY,
  team_id TEXT NOT NULL REFERENCES teams(team_id),
  source TEXT NOT NULL,
  confidence REAL NOT NULL DEFAULT 1.0
);
CREATE TABLE IF NOT EXISTS players (
  player_id TEXT PRIMARY KEY,
  canonical_name TEXT NOT NULL,
  full_name TEXT,
  position_group TEXT,
  primary_position TEXT,
  foot TEXT,
  birth_date TEXT,
  nationality TEXT
);
CREATE TABLE IF NOT EXISTS player_aliases (
  alias_key TEXT PRIMARY KEY,
  player_id TEXT NOT NULL REFERENCES players(player_id),
  source TEXT NOT NULL,
  confidence REAL NOT NULL DEFAULT 1.0
);
CREATE TABLE IF NOT EXISTS player_team_spells (
  player_id TEXT NOT NULL REFERENCES players(player_id),
  team_id TEXT NOT NULL REFERENCES teams(team_id),
  from_date TEXT NOT NULL,
  to_date TEXT,
  shirt_number INTEGER,
  PRIMARY KEY (player_id, team_id, from_date)
);
CREATE TABLE IF NOT EXISTS match_facts (
  match_key TEXT PRIMARY KEY REFERENCES matches(key) ON DELETE CASCADE,
  competition_id TEXT,
  season_id TEXT,
  home_team_id TEXT,
  away_team_id TEXT,
  kickoff_utc INTEGER,
  kickoff_estimated INTEGER NOT NULL DEFAULT 0,
  venue TEXT,
  venue_city TEXT,
  attendance INTEGER,
  referee TEXT,
  status TEXT NOT NULL DEFAULT 'finished',
  ht_home INTEGER, ht_away INTEGER,
  ft_home INTEGER, ft_away INTEGER,
  et_home INTEGER, et_away INTEGER,
  pens_home INTEGER, pens_away INTEGER,
  extra_time INTEGER NOT NULL DEFAULT 0,
  shootout INTEGER NOT NULL DEFAULT 0,
  first_goal_minute INTEGER,
  first_goal_side TEXT,
  source_result TEXT,
  fetched_at TEXT NOT NULL,
  written_at TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS team_match_stats (
  match_key TEXT NOT NULL REFERENCES matches(key) ON DELETE CASCADE,
  team_id TEXT NOT NULL,
  opponent_id TEXT NOT NULL,
  is_home INTEGER NOT NULL,
  goals_for INTEGER, goals_against INTEGER,
  result TEXT,
  xg REAL, xga REAL,
  shots INTEGER, shots_on_target INTEGER, big_chances INTEGER, big_chances_missed INTEGER,
  possession REAL, pass_accuracy REAL, key_passes INTEGER, crosses INTEGER, corners INTEGER,
  tackles INTEGER, interceptions INTEGER, clearances INTEGER, blocks INTEGER,
  ppda REAL,
  source TEXT NOT NULL,
  knowable_at TEXT NOT NULL,
  PRIMARY KEY (match_key, team_id)
);
CREATE TABLE IF NOT EXISTS team_windows (
  match_key TEXT NOT NULL REFERENCES matches(key) ON DELETE CASCADE,
  team_id TEXT NOT NULL,
  as_of TEXT NOT NULL,
  window INTEGER NOT NULL,
  played INTEGER, wins INTEGER, draws INTEGER, losses INTEGER,
  goals_for INTEGER, goals_against INTEGER,
  ppg REAL, gf_pg REAL, ga_pg REAL,
  clean_sheets INTEGER, failed_to_score INTEGER,
  home_ppg REAL, away_ppg REAL,
  form_pts INTEGER, form_string TEXT,
  rest_days INTEGER, matches_last_14d INTEGER,
  opponent_strength_avg REAL,
  PRIMARY KEY (match_key, team_id, window)
);
CREATE TABLE IF NOT EXISTS player_match_stats (
  match_key TEXT NOT NULL REFERENCES matches(key) ON DELETE CASCADE,
  player_id TEXT NOT NULL,
  team_id TEXT NOT NULL,
  date TEXT,
  started INTEGER,
  minutes INTEGER,
  minutes_estimated INTEGER NOT NULL DEFAULT 0,
  position TEXT,
  goals INTEGER NOT NULL DEFAULT 0,
  assists INTEGER NOT NULL DEFAULT 0,
  xg REAL, xa REAL,
  shots INTEGER, shots_on_target INTEGER, key_passes INTEGER, big_chances_created INTEGER,
  passes INTEGER, pass_accuracy REAL, crosses INTEGER, progressive_passes INTEGER,
  tackles INTEGER, interceptions INTEGER, clearances INTEGER, blocks INTEGER,
  duels_won INTEGER, aerials_won INTEGER, recoveries INTEGER,
  fouls INTEGER, fouled INTEGER, yellow INTEGER, red INTEGER,
  saves INTEGER, goals_prevented REAL,
  rating REAL,
  source TEXT NOT NULL,
  knowable_at TEXT NOT NULL,
  PRIMARY KEY (match_key, player_id)
);
CREATE TABLE IF NOT EXISTS player_windows (
  player_id TEXT NOT NULL,
  match_key TEXT NOT NULL REFERENCES matches(key) ON DELETE CASCADE,
  team_id TEXT NOT NULL,
  as_of TEXT NOT NULL,
  window_n INTEGER NOT NULL,
  starts INTEGER NOT NULL DEFAULT 0,
  sub_apps INTEGER NOT NULL DEFAULT 0,
  unused_sub INTEGER NOT NULL DEFAULT 0,
  absent INTEGER NOT NULL DEFAULT 0,
  minutes INTEGER NOT NULL DEFAULT 0,
  att REAL, cre REAL, def REAL, mid REAL, gk REAL,
  importance REAL NOT NULL,
  consistency REAL,
  team_dependence REAL,
  team_dependence_n INTEGER,
  availability_rate REAL,
  xg90 REAL, xa90 REAL, goals90 REAL, assists90 REAL,
  opp_adj_factor REAL,
  reliability REAL NOT NULL,
  knowable_at TEXT NOT NULL,
  PRIMARY KEY (player_id, match_key)
);
CREATE TABLE IF NOT EXISTS player_absence_matches (
  player_id TEXT NOT NULL,
  match_key TEXT NOT NULL REFERENCES matches(key) ON DELETE CASCADE,
  team_id TEXT NOT NULL,
  reason TEXT,
  confirmed INTEGER NOT NULL DEFAULT 0,
  opponent_id TEXT, opponent_osa REAL, opponent_table_pos INTEGER, opponent_form_pts INTEGER,
  is_home INTEGER, goals_for INTEGER, goals_against INTEGER, result TEXT,
  xg REAL, xga REAL, formation TEXT,
  replacement_player_id TEXT,
  PRIMARY KEY (player_id, match_key)
);
CREATE TABLE IF NOT EXISTS availability_events (
  event_id TEXT PRIMARY KEY,
  player_id TEXT NOT NULL,
  team_id TEXT NOT NULL,
  match_key TEXT REFERENCES matches(key) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  subtype TEXT,
  status TEXT NOT NULL,
  started_at TEXT,
  reported_at TEXT,
  expected_return TEXT,
  actual_return TEXT,
  matches_banned INTEGER,
  confirmed INTEGER NOT NULL DEFAULT 0,
  confidence REAL NOT NULL DEFAULT 0.5,
  source TEXT NOT NULL,
  source_url TEXT
);
CREATE TABLE IF NOT EXISTS availability_snapshots (
  match_key TEXT NOT NULL REFERENCES matches(key) ON DELETE CASCADE,
  team_id TEXT NOT NULL,
  as_of TEXT NOT NULL,
  player_id TEXT NOT NULL,
  status TEXT NOT NULL,
  kind TEXT,
  confidence REAL NOT NULL,
  timestamp_inferred INTEGER NOT NULL DEFAULT 0,
  knowable_at TEXT NOT NULL,
  PRIMARY KEY (match_key, team_id, player_id)
);
CREATE TABLE IF NOT EXISTS replacement_profiles (
  match_key TEXT NOT NULL REFERENCES matches(key) ON DELETE CASCADE,
  team_id TEXT NOT NULL,
  absent_player TEXT NOT NULL,
  replacement TEXT,
  role_changed INTEGER NOT NULL DEFAULT 0,
  formation_before TEXT,
  formation_after TEXT,
  quality_delta REAL,
  familiarity REAL,
  replacement_w19_starts INTEGER,
  same_position_group INTEGER,
  PRIMARY KEY (match_key, team_id, absent_player)
);
CREATE TABLE IF NOT EXISTS team_match_style (
  match_key TEXT NOT NULL REFERENCES matches(key) ON DELETE CASCADE,
  team_id TEXT NOT NULL,
  formation TEXT,
  possession REAL, ppda REAL, high_turnovers INTEGER, deep_completions INTEGER,
  progressive_passes INTEGER, progressive_carries INTEGER,
  crosses INTEGER, cross_accuracy REAL,
  long_ball_share REAL, build_up_share REAL,
  counter_frequency REAL, counter_effectiveness REAL,
  set_piece_goals INTEGER, set_piece_xg REAL,
  defensive_line_height REAL, width REAL, depth REAL,
  source TEXT NOT NULL, knowable_at TEXT NOT NULL,
  PRIMARY KEY (match_key, team_id)
);
CREATE TABLE IF NOT EXISTS match_events (
  event_id TEXT PRIMARY KEY,
  match_key TEXT NOT NULL REFERENCES matches(key) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  minute INTEGER NOT NULL,
  minute_extra INTEGER,
  half TEXT,
  type TEXT NOT NULL,
  side TEXT NOT NULL,
  player_id TEXT,
  assist_id TEXT,
  player_out TEXT,
  score_home INTEGER,
  score_away INTEGER,
  body TEXT,
  source TEXT NOT NULL,
  UNIQUE (match_key, seq)
);
CREATE TABLE IF NOT EXISTS match_scoring (
  match_key TEXT PRIMARY KEY REFERENCES matches(key) ON DELETE CASCADE,
  date TEXT NOT NULL,
  outcome TEXT,
  goals_home INTEGER, goals_away INTEGER,
  first_goal_minute INTEGER, first_goal_side TEXT, first_goal_bucket TEXT,
  goal_minutes TEXT NOT NULL DEFAULT '[]',
  goals TEXT NOT NULL DEFAULT '[]',
  buckets TEXT NOT NULL DEFAULT '[]',
  half_goals TEXT NOT NULL DEFAULT '[]',
  late_goals INTEGER NOT NULL DEFAULT 0,
  sequence TEXT,
  total_goals INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT 'derived',
  written_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_scoring_date ON match_scoring (date);
CREATE INDEX IF NOT EXISTS idx_scoring_first ON match_scoring (first_goal_bucket);
CREATE TABLE IF NOT EXISTS match_state (
  match_key TEXT NOT NULL REFERENCES matches(key) ON DELETE CASCADE,
  minute INTEGER NOT NULL,
  score_home INTEGER NOT NULL,
  score_away INTEGER NOT NULL,
  reds_home INTEGER NOT NULL DEFAULT 0,
  reds_away INTEGER NOT NULL DEFAULT 0,
  subs_home INTEGER NOT NULL DEFAULT 0,
  subs_away INTEGER NOT NULL DEFAULT 0,
  xg_home REAL, xg_away REAL,
  shots_home INTEGER, shots_away INTEGER,
  pressure_home REAL, pressure_away REAL,
  PRIMARY KEY (match_key, minute)
);
CREATE TABLE IF NOT EXISTS odds_snapshots (
  match_key TEXT NOT NULL REFERENCES matches(key) ON DELETE CASCADE,
  source TEXT NOT NULL,
  captured_at TEXT NOT NULL,
  phase TEXT NOT NULL,
  captured_at_inferred INTEGER NOT NULL DEFAULT 0,
  minute INTEGER,
  score_home INTEGER, score_away INTEGER,
  home REAL, draw REAL, away REAL,
  over15 REAL, over25 REAL, over35 REAL, btts REAL,
  ah_line REAL, ah_home REAL, ah_away REAL,
  margin REAL,
  PRIMARY KEY (match_key, source, captured_at, phase)
);
CREATE INDEX IF NOT EXISTS matches_home_idx ON matches(home);
CREATE INDEX IF NOT EXISTS matches_away_idx ON matches(away);
CREATE INDEX IF NOT EXISTS match_events_key_idx ON match_events(match_key, minute);
CREATE INDEX IF NOT EXISTS pms_player_idx ON player_match_stats(player_id);
CREATE INDEX IF NOT EXISTS pw_player_idx ON player_windows(player_id);
CREATE INDEX IF NOT EXISTS odds_key_idx ON odds_snapshots(match_key, phase);
CREATE INDEX IF NOT EXISTS avail_key_idx ON availability_snapshots(match_key, team_id);
CREATE INDEX IF NOT EXISTS player_windows_key_idx ON player_windows(match_key);
CREATE INDEX IF NOT EXISTS team_windows_key_idx ON team_windows(match_key, team_id);
`;

/** Tables that hold one match's rows, in the order they are written. */
export const LAYERS = [
  { table: 'competitions', label: 'Competitions' },
  { table: 'seasons', label: 'Seasons' },
  { table: 'teams', label: 'Teams' },
  { table: 'players', label: 'Players' },
  { table: 'match_facts', label: 'Match record' },
  { table: 'team_match_stats', label: 'Team match stats' },
  { table: 'team_windows', label: 'Team form windows' },
  { table: 'player_match_stats', label: 'Player match stats' },
  { table: 'player_windows', label: 'Player 19-match windows' },
  { table: 'player_absence_matches', label: 'Absence matches' },
  { table: 'availability_events', label: 'Injury / suspension events' },
  { table: 'availability_snapshots', label: 'Availability snapshot' },
  { table: 'replacement_profiles', label: 'Replacement quality' },
  { table: 'team_match_style', label: 'Team style' },
  { table: 'match_events', label: 'Match events' },
  { table: 'match_scoring', label: 'Scoring timings' },
  { table: 'match_state', label: 'Match state' },
  { table: 'odds_snapshots', label: 'Odds snapshots' },
];

/** Tables deleted and rewritten when one match is (re)written. */
const MATCH_TABLES = [
  'match_facts', 'team_match_stats', 'team_windows', 'player_match_stats', 'player_windows',
  'player_absence_matches', 'availability_events', 'availability_snapshots',
  'replacement_profiles', 'team_match_style', 'match_events', 'match_state', 'odds_snapshots',
];

let schemaReady = false;

function db() {
  const handle = getDb();
  if (!schemaReady) {
    handle.exec(SCHEMA);
    // The date was added to player_match_stats after the first release: a player
    // window must not join the 534k-row match table to find its own history.
    const columns = handle.prepare('PRAGMA table_info(player_match_stats)').all();
    if (!columns.some((column) => column.name === 'date')) {
      handle.exec('ALTER TABLE player_match_stats ADD COLUMN date TEXT');
    }
    handle.exec('CREATE INDEX IF NOT EXISTS pms_player_date_idx ON player_match_stats(player_id, date)');
    // fetched_at is the source's scrape time, so it cannot tell the Database tab
    // when a run last wrote here. written_at can.
    const factColumns = handle.prepare('PRAGMA table_info(match_facts)').all();
    if (!factColumns.some((column) => column.name === 'written_at')) {
      handle.exec("ALTER TABLE match_facts ADD COLUMN written_at TEXT NOT NULL DEFAULT ''");
    }
    schemaReady = true;
  }
  return handle;
}

/* ---------- identity ---------- */

function teamRecord(handle, country, name) {
  const canonicalCountry = String(country || 'unknown');
  const teamId = `t:${hash(`${canonicalCountry}|${norm(name)}`)}`;
  handle.prepare('INSERT OR IGNORE INTO teams (team_id, canonical_name, country) VALUES (?, ?, ?)')
    .run(teamId, String(name || '').trim(), canonicalCountry);
  const alias = norm(name);
  if (alias) {
    handle.prepare('INSERT OR IGNORE INTO team_aliases (alias_norm, team_id, source, confidence) VALUES (?, ?, ?, ?)')
      .run(`${alias}|${slug(canonicalCountry)}`, teamId, 'betexplorer', 1.0);
  }
  return teamId;
}

const POSITION_GROUP = (position) => {
  const code = String(position || '').toUpperCase();
  // Unknown is null, not a guessed midfielder: role comparisons depend on it.
  if (!code) return null;
  if (code === 'G' || code === 'GK' || code.includes('GOALKEEPER')) return 'GK';
  if (code.startsWith('D') || code.includes('B') || code.startsWith('SW')) return 'D';
  if (code.includes('M')) return 'M';
  if (/^(ST|CF|SS|LW|RW|LF|RF|FW|F)/.test(code)) return 'F';
  return 'M';
};

/**
 * Resolve a player to one stable id.
 *
 * Source ids win (they survive a name change); a name alias scoped to the team
 * is the fallback, which is what lets a lineup entry and a later event with a
 * source id end up on the same player row.
 */
function resolvePlayer(handle, teamId, { name, ids = {}, position = null } = {}) {
  const clean = String(name || '').trim();
  if (!clean) return null;

  const idKeys = Object.entries(ids)
    .filter(([, value]) => value !== null && value !== undefined && String(value).trim() !== '')
    .map(([source, value]) => ({ source, key: `${source}:${String(value).trim()}` }));
  for (const candidate of idKeys) {
    const hit = handle.prepare('SELECT player_id FROM player_aliases WHERE alias_key = ?').get(candidate.key);
    if (hit) return hit.player_id;
  }

  const nameKey = `nm:${teamId}|${norm(clean)}`;
  // "R. Vieira" (line-up) and "Vieira R." (incident feed) are one player: the
  // same tokens in a different order must resolve to the same row.
  const sortedKey = `nms:${teamId}|${norm(clean).split(' ').filter(Boolean).sort().join(' ')}`;
  const byName = handle.prepare('SELECT player_id FROM player_aliases WHERE alias_key IN (?, ?)')
    .get(nameKey, sortedKey);
  let playerId = byName?.player_id || null;

  if (!playerId) {
    playerId = idKeys.length ? `pl:${idKeys[0].key}` : `pl:nm:${hash(nameKey)}`;
    handle.prepare(`
      INSERT OR IGNORE INTO players (player_id, canonical_name, full_name, position_group, primary_position)
      VALUES (?, ?, ?, ?, ?)
    `).run(playerId, clean, clean, POSITION_GROUP(position), position || null);
  }
  if (position) {
    handle.prepare(`
      UPDATE players SET position_group = COALESCE(position_group, ?), primary_position = COALESCE(primary_position, ?)
       WHERE player_id = ?
    `).run(POSITION_GROUP(position), position, playerId);
  }

  handle.prepare('INSERT OR IGNORE INTO player_aliases (alias_key, player_id, source, confidence) VALUES (?, ?, ?, ?)')
    .run(nameKey, playerId, 'name', byName ? 1.0 : 0.8);
  handle.prepare('INSERT OR IGNORE INTO player_aliases (alias_key, player_id, source, confidence) VALUES (?, ?, ?, ?)')
    .run(sortedKey, playerId, 'name-sorted', byName ? 1.0 : 0.8);
  for (const candidate of idKeys) {
    handle.prepare('INSERT OR IGNORE INTO player_aliases (alias_key, player_id, source, confidence) VALUES (?, ?, ?, ?)')
      .run(candidate.key, playerId, candidate.source, 1.0);
  }
  handle.prepare(`INSERT OR IGNORE INTO player_team_spells (player_id, team_id, from_date) VALUES (?, ?, ?)`)
    .run(playerId, teamId, new Date().toISOString().slice(0, 10));
  return playerId;
}

function competitionRecord(handle, record, date) {
  const country = String(record.country || 'unknown');
  const { base, label } = seasonOf(record.league, date);
  const competitionId = `c:${slug(`${country}|${base}`)}`;
  const continental = /^(Europe|Asia|Africa|South America|North & Central America|World)$/i.test(country) ? 1 : 0;
  handle.prepare(`
    INSERT INTO competitions (competition_id, name, country, tier, format, is_continental, is_womens, is_youth, tracked)
    VALUES (?, ?, ?, NULL, 'league', ?, ?, ?, 1)
    ON CONFLICT(competition_id) DO UPDATE SET name = excluded.name, country = excluded.country
  `).run(
    competitionId,
    base,
    country,
    continental,
    /women|ladies|feminine|damen/i.test(base) ? 1 : 0,
    /\bu(15|16|17|19|20|21|23)\b|youth/i.test(base) ? 1 : 0,
  );
  const seasonId = `s:${slug(`${competitionId}|${label}`)}`;
  handle.prepare(`
    INSERT INTO seasons (season_id, competition_id, label) VALUES (?, ?, ?)
    ON CONFLICT(season_id) DO UPDATE SET label = excluded.label
  `).run(seasonId, competitionId, label);
  return { competitionId, seasonId };
}

/* ---------- events ---------- */

const minuteOf = (value) => {
  const match = /(\d+)/.exec(String(value || ''));
  return match ? Number(match[1]) : 0;
};

/** Structured events, preferring the raw source payload (it carries player ids). */
function eventRows(record, source) {
  const goals = source?.goals || record.matchEvents?.goals || [];
  const cards = source?.cards || record.matchEvents?.cards || [];
  const subs = source?.substitutions || record.matchEvents?.substitutions || [];
  const disallowed = source?.disallowed || record.matchEvents?.disallowed || [];

  const rows = [];
  for (const goal of goals) {
    const type = /penalt/i.test(String(goal.type || goal.body || ''))
      ? 'penalty_goal'
      : /own/i.test(String(goal.type || '')) ? 'own_goal' : 'goal';
    rows.push({
      minute: minuteOf(goal.minute ?? goal.order),
      half: goal.half || null,
      type,
      side: goal.side === '2' || goal.side === 'away' ? 'away' : 'home',
      player: goal.player || '',
      playerId: goal.playerId || null,
      assist: goal.assist || '',
      assistId: goal.assistId || null,
      score: goal.score || null,
      body: goal.text || goal.type || null,
    });
  }
  for (const card of cards) {
    const text = String(card.type || card.color || '').toLowerCase();
    rows.push({
      minute: minuteOf(card.minute ?? card.order),
      half: card.half || null,
      type: text.includes('second') ? 'second_yellow' : /red/.test(text) ? 'red' : 'yellow',
      side: card.side === '2' || card.side === 'away' ? 'away' : 'home',
      player: card.player || '',
      playerId: card.playerId || null,
      score: null,
      body: card.reason || card.type || null,
    });
  }
  for (const sub of subs) {
    rows.push({
      minute: minuteOf(sub.minute ?? sub.order),
      half: sub.half || null,
      type: 'substitution',
      side: sub.side === '2' || sub.side === 'away' ? 'away' : 'home',
      player: sub.in || '',
      playerId: sub.inId || null,
      playerOut: sub.out || '',
      playerOutId: sub.outId || null,
      score: null,
      body: sub.out ? `${sub.out} → ${sub.in}` : null,
    });
  }
  for (const goal of disallowed) {
    rows.push({
      minute: minuteOf(goal.minute ?? goal.order),
      half: goal.half || null,
      type: 'var',
      side: goal.side === '2' || goal.side === 'away' ? 'away' : 'home',
      player: goal.player || '',
      playerId: goal.playerId || null,
      score: null,
      body: `Disallowed${goal.reason ? `: ${goal.reason}` : ''}`,
    });
  }
  return rows;
}

/* ---------- team form windows ---------- */

const PRIOR_COLUMNS = `m.key, m.date, m.time, m.home, m.away, m.home_score, m.away_score, m.outcome,
           r.elo_home, r.elo_away`;

/**
 * The team's last 19 matches before a date, from earlier dates only.
 *
 * Two indexed lookups merged here beat a single `home = ? OR away = ?` scan: on a
 * 534k-row corpus the OR form degrades to a table scan, and this function runs
 * once per team (and is cached) rather than once per player.
 */
function priorTeamMatches(handle, teamName, date) {
  const home = handle.prepare(`
    SELECT ${PRIOR_COLUMNS} FROM matches m
    LEFT JOIN match_ratings r ON r.key = m.key
     WHERE m.home = ? AND m.date < ?
     ORDER BY m.date DESC, coalesce(m.time, '99:99') DESC LIMIT 19
  `).all(teamName, date);
  const away = handle.prepare(`
    SELECT ${PRIOR_COLUMNS} FROM matches m
    LEFT JOIN match_ratings r ON r.key = m.key
     WHERE m.away = ? AND m.date < ?
     ORDER BY m.date DESC, coalesce(m.time, '99:99') DESC LIMIT 19
  `).all(teamName, date);
  return [...home, ...away]
    .sort((a, b) => b.date.localeCompare(a.date) || String(b.time || '99:99').localeCompare(String(a.time || '99:99')))
    .slice(0, 19);
}

/** The team's last 19 results, used for dependence. Same shape, cached by caller. */
function teamResultRows(handle, teamName, date) {
  const home = handle.prepare(`
    SELECT key, date, home, away, outcome FROM matches
     WHERE home = ? AND date < ? ORDER BY date DESC LIMIT 19
  `).all(teamName, date);
  const away = handle.prepare(`
    SELECT key, date, home, away, outcome FROM matches
     WHERE away = ? AND date < ? ORDER BY date DESC LIMIT 19
  `).all(teamName, date);
  return [...home, ...away].sort((a, b) => b.date.localeCompare(a.date)).slice(0, 19);
}

function windowAggregate(rows, teamName, size, kickoffIso) {
  const slice = rows.slice(0, size);
  if (!slice.length) return null;
  let wins = 0; let draws = 0; let losses = 0;
  let gf = 0; let ga = 0; let clean = 0; let failed = 0;
  let homePts = 0; let homeN = 0; let awayPts = 0; let awayN = 0;
  let eloSum = 0; let eloN = 0;
  const form = [];
  slice.forEach((row, index) => {
    const isHome = row.home === teamName;
    const own = num(isHome ? row.home_score : row.away_score);
    const against = num(isHome ? row.away_score : row.home_score);
    const opponentElo = num(isHome ? row.elo_away : row.elo_home);
    if (opponentElo !== null) { eloSum += opponentElo; eloN += 1; }
    if (own === null || against === null) return;
    gf += own; ga += against;
    if (against === 0) clean += 1;
    if (own === 0) failed += 1;
    let pts = 0;
    if (own > against) { wins += 1; pts = 3; } else if (own === against) { draws += 1; pts = 1; } else { losses += 1; }
    if (isHome) { homePts += pts; homeN += 1; } else { awayPts += pts; awayN += 1; }
    if (index < 5) form.push(pts === 3 ? 'W' : pts === 1 ? 'D' : 'L');
  });
  const played = wins + draws + losses;
  if (!played) return null;
  const first = slice[0];
  const restDays = kickoffIso && first?.date
    ? Math.round((Date.parse(`${kickoffIso.slice(0, 10)}T00:00:00Z`) - Date.parse(`${first.date}T00:00:00Z`)) / 86400000)
    : null;
  const congestion = slice.filter((row) => {
    if (!kickoffIso || !row.date) return false;
    const diff = (Date.parse(`${kickoffIso.slice(0, 10)}T00:00:00Z`) - Date.parse(`${row.date}T00:00:00Z`)) / 86400000;
    return diff >= 0 && diff <= 14;
  }).length;
  return {
    window: size,
    played,
    wins, draws, losses,
    goals_for: gf,
    goals_against: ga,
    ppg: round((wins * 3 + draws) / played, 3),
    gf_pg: round(gf / played, 3),
    ga_pg: round(ga / played, 3),
    clean_sheets: clean,
    failed_to_score: failed,
    home_ppg: homeN ? round(homePts / homeN, 3) : null,
    away_ppg: awayN ? round(awayPts / awayN, 3) : null,
    form_pts: form.reduce((total, code) => total + (code === 'W' ? 3 : code === 'D' ? 1 : 0), 0),
    form_string: form.join(''),
    rest_days: restDays,
    matches_last_14d: congestion,
    opponent_strength_avg: eloN ? round(eloSum / eloN, 1) : null,
  };
}

/* ---------- the writer ---------- */

/** W/D/L from this team's point of view, not the home side's. */
function teamResult(record, side) {
  const own = num(side === 'home' ? record.homeScore : record.awayScore);
  const against = num(side === 'home' ? record.awayScore : record.homeScore);
  if (own === null || against === null) return null;
  return own > against ? 'W' : own === against ? 'D' : 'L';
}

function statsLookup(record) {
  const metrics = Array.isArray(record.matchStats) ? record.matchStats : [];
  const find = (needle) => metrics.find((metric) => String(metric.label || '').toLowerCase().includes(needle));
  return {
    possession: num(find('possession')?.home) !== null ? { home: num(find('possession')?.home), away: num(find('possession')?.away) } : null,
    shots: { home: num(find('shots')?.home), away: num(find('shots')?.away) },
    onTarget: { home: num(find('shots on target')?.home), away: num(find('shots on target')?.away) },
    xg: { home: num(find('expected goals')?.home), away: num(find('expected goals')?.away) },
    bigChances: { home: num(find('big chances')?.home), away: num(find('big chances')?.away) },
    corners: { home: num(find('corners')?.home), away: num(find('corners')?.away) },
    passes: { home: num(find('passes')?.home), away: num(find('passes')?.away) },
    passAccuracy: { home: num(find('pass accuracy')?.home), away: num(find('pass accuracy')?.away) },
    tackles: { home: num(find('tackles')?.home), away: num(find('tackles')?.away) },
    interceptions: { home: num(find('interceptions')?.home), away: num(find('interceptions')?.away) },
    keyPasses: null,
    crosses: { home: null, away: null },
    ppda: null,
  };
}

/**
 * Write every layer for one match from the record plus the raw payloads.
 * Returns per-table row counts. A table with 0 rows is genuinely empty for this
 * match — the job report says so instead of inventing rows.
 */
export function writeMatchLayers(record, payloads = {}) {
  const handle = db();
  const { kickoff, estimated } = kickoffOf(record);
  const kickoffIso = iso(kickoff) || (record.date ? `${record.date}T12:00:00.000Z` : null);
  const asOf = kickoffIso || new Date().toISOString();
  const counts = Object.fromEntries(LAYERS.map((layer) => [layer.table, 0]));

  // Opt-in timings: LAYER_PROFILE=1 node ... prints one line per layer stage.
  const prof = process.env.LAYER_PROFILE ? [] : null;
  let lastMark = Date.now();
  const mark = (label) => {
    if (!prof) return;
    const now = Date.now();
    prof.push([label, now - lastMark]);
    lastMark = now;
  };

  const run = handle.transaction(() => {
    const { competitionId, seasonId } = competitionRecord(handle, record, record.date);
    const homeTeam = teamRecord(handle, record.country, record.home);
    const awayTeam = teamRecord(handle, record.country, record.away);
    counts.competitions = 1;
    counts.seasons = 1;
    counts.teams = 2;

    // Start from a clean slate for this match so a re-run cannot duplicate.
    for (const table of MATCH_TABLES) {
      handle.prepare(`DELETE FROM ${table} WHERE match_key = ?`).run(record.key);
    }

    const sw = payloads.sw || null;
    const events = eventRows(record, sw);
    const halves = sw?.halves || record.matchEvents?.halves || [];
    const firstHalf = halves.find((half) => /1st/i.test(half.name || '')) || null;
    const firstGoal = events.filter((event) => event.type === 'goal' || event.type === 'penalty_goal' || event.type === 'own_goal')
      .sort((a, b) => a.minute - b.minute)[0] || null;

    const facts = {
      match_key: record.key,
      competition_id: competitionId,
      season_id: seasonId,
      home_team_id: homeTeam,
      away_team_id: awayTeam,
      kickoff_utc: kickoff,
      kickoff_estimated: estimated,
      venue: record.venue || null,
      venue_city: sw?.venue?.city || null,
      attendance: null,
      referee: record.referee || sw?.referee?.name || null,
      status: String(record.status || 'finished').toLowerCase(),
      ht_home: firstHalf ? num(firstHalf.home) : null,
      ht_away: firstHalf ? num(firstHalf.away) : null,
      // ft_* is the 90-minute result (what every 1X2 and goal market settles
      // on); et_* is the score after extra time, kept only as the reference.
      ft_home: num(record.homeScore),
      ft_away: num(record.awayScore),
      et_home: record.extraTime?.score ? num(record.extraTime.score.home) : null,
      et_away: record.extraTime?.score ? num(record.extraTime.score.away) : null,
      pens_home: null,
      pens_away: null,
      extra_time: record.extraTime ? 1 : 0,
      shootout: record.extraTime?.shootout ? 1 : 0,
      first_goal_minute: firstGoal ? firstGoal.minute : null,
      first_goal_side: firstGoal ? firstGoal.side : null,
      source_result: 'betexplorer',
      fetched_at: record.processedAt || new Date().toISOString(),
      written_at: new Date().toISOString(),
    };
    handle.prepare(`
      INSERT INTO match_facts (match_key, competition_id, season_id, home_team_id, away_team_id, kickoff_utc,
        kickoff_estimated, venue, venue_city, attendance, referee, status, ht_home, ht_away, ft_home, ft_away,
        et_home, et_away, pens_home, pens_away, extra_time, shootout, first_goal_minute, first_goal_side,
        source_result, fetched_at, written_at)
      VALUES (@match_key, @competition_id, @season_id, @home_team_id, @away_team_id, @kickoff_utc,
        @kickoff_estimated, @venue, @venue_city, @attendance, @referee, @status, @ht_home, @ht_away, @ft_home, @ft_away,
        @et_home, @et_away, @pens_home, @pens_away, @extra_time, @shootout, @first_goal_minute, @first_goal_side,
        @source_result, @fetched_at, @written_at)
    `).run(facts);
    counts.match_facts = 1;

    mark('identity+facts');

    /* events */
    const insertEvent = handle.prepare(`
      INSERT INTO match_events (event_id, match_key, seq, minute, minute_extra, half, type, side,
        player_id, assist_id, player_out, score_home, score_away, body, source)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const ordered = events
      .map((event, index) => ({ ...event, index }))
      .sort((a, b) => a.minute - b.minute || a.index - b.index);
    const teamOf = (side) => (side === 'home' ? homeTeam : awayTeam);
    ordered.forEach((event, index) => {
      const seq = index + 1;
      const playerId = event.player
        ? resolvePlayer(handle, teamOf(event.side), { name: event.player, ids: { sw: event.playerId } })
        : null;
      const assistId = event.assist
        ? resolvePlayer(handle, teamOf(event.side), { name: event.assist, ids: { sw: event.assistId } })
        : null;
      const outId = event.playerOut
        ? resolvePlayer(handle, teamOf(event.side), { name: event.playerOut, ids: { sw: event.playerOutId } })
        : null;
      handle.prepare('INSERT OR REPLACE INTO match_events (event_id, match_key, seq, minute, minute_extra, half, type, side, player_id, assist_id, player_out, score_home, score_away, body, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(
          `ev:${hash(`${record.key}|${seq}|${event.type}`)}`,
          record.key,
          seq,
          event.minute,
          null,
          event.half,
          event.type,
          event.side,
          playerId,
          assistId,
          outId,
          event.score?.home ?? null,
          event.score?.away ?? null,
          event.body ? String(event.body).slice(0, 400) : null,
          sw ? 'soccerway' : 'stored-record',
        );
    });
    counts.match_events = ordered.length;

    mark('events');

    /* match state at each event minute, then the final whistle */
    const stateByMinute = new Map();
    let scoreHome = 0; let scoreAway = 0; let redsHome = 0; let redsAway = 0; let subsHome = 0; let subsAway = 0;
    for (const event of ordered) {
      if (event.type === 'goal' || event.type === 'penalty_goal') {
        if (event.side === 'home') scoreHome += 1; else scoreAway += 1;
      } else if (event.type === 'own_goal') {
        if (event.side === 'home') scoreAway += 1; else scoreHome += 1;
      } else if (event.type === 'red' || event.type === 'second_yellow') {
        if (event.side === 'home') redsHome += 1; else redsAway += 1;
      } else if (event.type === 'substitution') {
        if (event.side === 'home') subsHome += 1; else subsAway += 1;
      }
      stateByMinute.set(event.minute, {
        minute: event.minute, score_home: scoreHome, score_away: scoreAway,
        reds_home: redsHome, reds_away: redsAway, subs_home: subsHome, subs_away: subsAway,
      });
    }
    const insertState = handle.prepare(`
      INSERT OR REPLACE INTO match_state (match_key, minute, score_home, score_away, reds_home, reds_away,
        subs_home, subs_away, xg_home, xg_away, shots_home, shots_away, pressure_home, pressure_away)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const state of stateByMinute.values()) {
      insertState.run(record.key, state.minute, state.score_home, state.score_away,
        state.reds_home, state.reds_away, state.subs_home, state.subs_away, null, null, null, null, null, null);
    }
    if (num(record.homeScore) !== null) {
      insertState.run(record.key, 90, num(record.homeScore), num(record.awayScore),
        redsHome, redsAway, subsHome, subsAway, null, null, null, null, null, null);
    }
    counts.match_state = stateByMinute.size + (num(record.homeScore) !== null ? 1 : 0);

    mark('state');

    /* team match stats + style */
    const stats = statsLookup(record);
    const sideStat = (side, key) => (stats[key] ? stats[key][side] : null);
    const insertTeamStat = handle.prepare(`
      INSERT OR REPLACE INTO team_match_stats (match_key, team_id, opponent_id, is_home, goals_for, goals_against,
        result, xg, xga, shots, shots_on_target, big_chances, big_chances_missed, possession, pass_accuracy,
        key_passes, crosses, corners, tackles, interceptions, clearances, blocks, ppda, source, knowable_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const hasStats = stats.shots.home !== null || stats.shots.away !== null;
    if (hasStats) {
      for (const side of ['home', 'away']) {
        const other = side === 'home' ? 'away' : 'home';
        insertTeamStat.run(record.key, side === 'home' ? homeTeam : awayTeam, side === 'home' ? awayTeam : homeTeam,
          side === 'home' ? 1 : 0,
          num(side === 'home' ? record.homeScore : record.awayScore),
          num(side === 'home' ? record.awayScore : record.homeScore),
          teamResult(record, side),
          sideStat(side, 'xg'), sideStat(other, 'xg'),
          sideStat(side, 'shots'), sideStat(side, 'onTarget'), sideStat(side, 'bigChances'),
          null, sideStat(side, 'possession'), sideStat(side, 'passAccuracy'),
          sideStat(side, 'keyPasses'), sideStat(side, 'crosses'), sideStat(side, 'corners'),
          sideStat(side, 'tackles'), sideStat(side, 'interceptions'), sideStat(side, 'clearances'), null,
          sideStat(side, 'ppda'), 'statshub', asOf);
      }
      counts.team_match_stats = 2;
    }

    const insertStyle = handle.prepare(`
      INSERT OR REPLACE INTO team_match_style (match_key, team_id, formation, possession, ppda, high_turnovers,
        deep_completions, progressive_passes, progressive_carries, crosses, cross_accuracy, long_ball_share,
        build_up_share, counter_frequency, counter_effectiveness, set_piece_goals, set_piece_xg,
        defensive_line_height, width, depth, source, knowable_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const lineupFor = (side) => (side === 'home' ? record.lineups?.home : record.lineups?.away) || null;
    if (hasStats || lineupFor('home')?.formation || lineupFor('away')?.formation) {
      for (const side of ['home', 'away']) {
        const lineup = lineupFor(side);
        if (!hasStats && !lineup?.formation) continue;
        insertStyle.run(record.key, side === 'home' ? homeTeam : awayTeam, lineup?.formation || null,
          sideStat(side, 'possession'), sideStat(side, 'ppda'), null, null, null, null,
          sideStat(side, 'crosses'), null, null, null, null, null,
          null, null, null, null, null, 'statshub', asOf);
        counts.team_match_style += 1;
      }
    }

    mark('team-stats+style');

    // Prior-match lookups are the hot path: cache them per team so the absence
    // loop and the window loop share one query instead of rescanning the corpus.
    const priorCache = new Map();
    const priorFor = (teamName) => {
      if (!priorCache.has(teamName)) priorCache.set(teamName, priorTeamMatches(handle, teamName, record.date));
      return priorCache.get(teamName);
    };

    /* team windows (5/10/15/19) from earlier finished matches only */
    const insertWindow = handle.prepare(`
      INSERT OR REPLACE INTO team_windows (match_key, team_id, as_of, window, played, wins, draws, losses,
        goals_for, goals_against, ppg, gf_pg, ga_pg, clean_sheets, failed_to_score, home_ppg, away_ppg,
        form_pts, form_string, rest_days, matches_last_14d, opponent_strength_avg)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const side of ['home', 'away']) {
      const teamName = side === 'home' ? record.home : record.away;
      const teamId = side === 'home' ? homeTeam : awayTeam;
      const prior = priorFor(teamName);
      for (const size of [5, 10, 15, 19]) {
        const aggregate = windowAggregate(prior, teamName, size, kickoffIso);
        if (!aggregate) continue;
        insertWindow.run(record.key, teamId, asOf, size, aggregate.played, aggregate.wins, aggregate.draws,
          aggregate.losses, aggregate.goals_for, aggregate.goals_against, aggregate.ppg, aggregate.gf_pg,
          aggregate.ga_pg, aggregate.clean_sheets, aggregate.failed_to_score, aggregate.home_ppg,
          aggregate.away_ppg, aggregate.form_pts, aggregate.form_string, aggregate.rest_days,
          aggregate.matches_last_14d, aggregate.opponent_strength_avg);
        counts.team_windows += 1;
      }
    }

    /* lineups -> player match stats (minutes estimated when the source has none) */
    const lineupPlayers = [];
    for (const side of ['home', 'away']) {
      const lineup = lineupFor(side);
      if (!lineup) continue;
      const teamId = side === 'home' ? homeTeam : awayTeam;
      const opponents = side === 'home' ? awayTeam : homeTeam;
      for (const player of lineup.starters || []) {
        lineupPlayers.push({ side, teamId, opponents, name: player.name, position: player.position, started: 1, player });
      }
      for (const player of lineup.substitutes || []) {
        lineupPlayers.push({ side, teamId, opponents, name: player.name, position: player.position, started: 0, player });
      }
    }

    const goalsByPlayer = new Map();
    const assistsByPlayer = new Map();
    for (const event of ordered) {
      if (!['goal', 'penalty_goal', 'own_goal'].includes(event.type) || !event.player) continue;
      const key = `${event.side}|${norm(event.player)}`;
      goalsByPlayer.set(key, (goalsByPlayer.get(key) || 0) + (event.type === 'own_goal' ? 0 : 1));
      if (event.assist) {
        const assistKey = `${event.side}|${norm(event.assist)}`;
        assistsByPlayer.set(assistKey, (assistsByPlayer.get(assistKey) || 0) + 1);
      }
    }
    const cardsByPlayer = new Map();
    for (const event of ordered) {
      if (!['yellow', 'red', 'second_yellow'].includes(event.type) || !event.player) continue;
      const key = `${event.side}|${norm(event.player)}`;
      const entry = cardsByPlayer.get(key) || { yellow: 0, red: 0 };
      if (event.type === 'yellow') entry.yellow += 1; else entry.red += 1;
      cardsByPlayer.set(key, entry);
    }

    const insertPlayerStat = handle.prepare(`
      INSERT OR REPLACE INTO player_match_stats (match_key, player_id, team_id, date, started, minutes,
        minutes_estimated, position, goals, assists, xg, xa, shots, shots_on_target, key_passes,
        big_chances_created, passes, pass_accuracy, crosses, progressive_passes, tackles, interceptions,
        clearances, blocks, duels_won, aerials_won, recoveries, fouls, fouled, yellow, red, saves,
        goals_prevented, rating, source, knowable_at)
      VALUES (@match_key, @player_id, @team_id, @date, @started, @minutes, @minutes_estimated, @position,
        @goals, @assists, @xg, @xa, @shots, @shots_on_target, @key_passes, @big_chances_created,
        @passes, @pass_accuracy, @crosses, @progressive_passes, @tackles, @interceptions, @clearances,
        @blocks, @duels_won, @aerials_won, @recoveries, @fouls, @fouled, @yellow, @red, @saves,
        @goals_prevented, @rating, @source, @knowable_at)
    `);

    const playerIds = new Map();
    for (const entry of lineupPlayers) {
      const playerId = resolvePlayer(handle, entry.teamId, {
        name: entry.name,
        position: entry.position,
        ids: { fm: entry.player?.id ?? null },
      });
      if (!playerId) continue;
      playerIds.set(`${entry.side}|${norm(entry.name)}`, playerId);
      const goals = goalsByPlayer.get(`${entry.side}|${norm(entry.name)}`) || 0;
      const assists = assistsByPlayer.get(`${entry.side}|${norm(entry.name)}`) || 0;
      const cards = cardsByPlayer.get(`${entry.side}|${norm(entry.name)}`) || { yellow: 0, red: 0 };
      const minutes = entry.started ? 90 : 25;
      insertPlayerStat.run({
        match_key: record.key,
        player_id: playerId,
        team_id: entry.teamId,
        date: record.date,
        started: entry.started,
        minutes,
        minutes_estimated: 1,
        position: entry.position || null,
        goals,
        assists,
        xg: null, xa: null, shots: null, shots_on_target: null, key_passes: null, big_chances_created: null,
        passes: null, pass_accuracy: null, crosses: null, progressive_passes: null, tackles: null,
        interceptions: null, clearances: null, blocks: null, duels_won: null, aerials_won: null,
        recoveries: null, fouls: null, fouled: null,
        yellow: cards.yellow,
        red: cards.red,
        saves: null, goals_prevented: null,
        rating: entry.player?.rating ?? null,
        source: 'lineup+events',
        knowable_at: asOf,
      });
      counts.player_match_stats += 1;
    }

    /* 19-match player windows, from stored player rows strictly before this match */
    mark('team-windows');

    // Player rows first (indexed), dates via the IN subquery. Joining the whole
    // match table here made SQLite scan 534k rows per player.
    const priorPlayerStats = handle.prepare(`
      SELECT minutes, goals, assists, started, xg, xa, red, yellow
        FROM player_match_stats
       WHERE player_id = ? AND date < ?
       ORDER BY date DESC
       LIMIT 19
    `);
    const insertPlayerWindow = handle.prepare(`
      INSERT OR REPLACE INTO player_windows (player_id, match_key, team_id, as_of, window_n, starts, sub_apps,
        unused_sub, absent, minutes, att, cre, def, mid, gk, importance, consistency, team_dependence,
        team_dependence_n, availability_rate, xg90, xa90, goals90, assists90, opp_adj_factor, reliability,
        knowable_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const resultCache = new Map();
    const resultsFor = (teamName) => {
      if (!resultCache.has(teamName)) resultCache.set(teamName, teamResultRows(handle, teamName, record.date));
      return resultCache.get(teamName);
    };

    for (const entry of lineupPlayers) {
      const playerId = playerIds.get(`${entry.side}|${norm(entry.name)}`);
      if (!playerId) continue;
      const history = priorPlayerStats.all(playerId, record.date);
      const minutes = history.reduce((total, row) => total + (num(row.minutes) || 0), 0);
      const starts = history.filter((row) => row.started === 1).length;
      const goals = history.reduce((total, row) => total + (num(row.goals) || 0), 0);
      const assists = history.reduce((total, row) => total + (num(row.assists) || 0), 0);
      const xg = history.reduce((total, row) => total + (num(row.xg) || 0), 0);
      const xa = history.reduce((total, row) => total + (num(row.xa) || 0), 0);
      const goals90 = minutes ? (goals / minutes) * 90 : 0;
      const assists90 = minutes ? (assists / minutes) * 90 : 0;
      const per90 = history.map((row) => (row.minutes ? ((num(row.goals) || 0) + (num(row.assists) || 0)) / row.minutes * 90 : 0));
      const mean = per90.length ? per90.reduce((a, b) => a + b, 0) / per90.length : 0;
      const sd = per90.length > 1 ? Math.sqrt(per90.reduce((total, value) => total + (value - mean) ** 2, 0) / per90.length) : 0;
      const consistency = mean > 0 ? Math.max(0, 1 - sd / mean) : null;
      const att = goals90;
      const cre = assists90;
      const importance = 0.6 * att + 0.4 * cre;
      const reliability = Math.min(1, history.length / 19) * (history.length ? 1 : 0.25);

      // Team dependence: points in the team's last 19 with him on the pitch vs without.
      const teamName = entry.side === 'home' ? record.home : record.away;
      const teamRows = resultsFor(teamName);
      const pointsFor = (row) => {
        if (row.outcome === 'X') return 1;
        const homeWon = row.outcome === '1';
        return (row.home === teamName) === homeWon ? 3 : 0;
      };
      const appeared = new Set(
        handle.prepare('SELECT match_key FROM player_match_stats WHERE player_id = ?').all(playerId).map((row) => row.match_key),
      );
      let withPts = 0; let withN = 0; let withoutPts = 0; let withoutN = 0;
      for (const row of teamRows) {
        if (appeared.has(row.key)) { withPts += pointsFor(row); withN += 1; } else { withoutPts += pointsFor(row); withoutN += 1; }
      }
      const dep = withN >= 3 && withoutN >= 3
        ? round(withPts / withN - withoutPts / withoutN, 3)
        : null;

      insertPlayerWindow.run(playerId, record.key, entry.teamId, asOf, history.length, starts,
        history.length - starts, 0, 0, minutes, round(att, 4), round(cre, 4), null, null, null,
        round(importance, 4), consistency === null ? null : round(consistency, 3), dep,
        withN + withoutN, round(history.length / 19, 3), minutes ? round(xg / minutes * 90, 3) : null,
        minutes ? round(xa / minutes * 90, 3) : null, round(goals90, 3), round(assists90, 3), 1,
        round(reliability, 3), asOf);
      counts.player_windows += 1;
    }

    mark('player-stats+windows');

    /* absence matches for the players the availability snapshot flags */
    const availabilityNews = [
      ...(record.availability?.home || []).map((row) => ({ ...row, side: 'home' })),
      ...(record.availability?.away || []).map((row) => ({ ...row, side: 'away' })),
    ];
    const insertAbsence = handle.prepare(`
      INSERT OR REPLACE INTO player_absence_matches (player_id, match_key, team_id, reason, confirmed,
        opponent_id, opponent_osa, opponent_table_pos, opponent_form_pts, is_home, goals_for, goals_against,
        result, xg, xga, formation, replacement_player_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const news of availabilityNews) {
      const teamId = news.side === 'home' ? homeTeam : awayTeam;
      const playerId = resolvePlayer(handle, teamId, { name: news.name, ids: { sh: news.id } });
      if (!playerId) continue;
      const teamName = news.side === 'home' ? record.home : record.away;
      const prior = priorFor(teamName).slice(0, 19);
      for (const row of prior) {
        const isHome = row.home === teamName;
        const own = num(isHome ? row.home_score : row.away_score);
        const against = num(isHome ? row.away_score : row.home_score);
        insertAbsence.run(playerId, row.key, teamId, null, 0,
          isHome ? awayTeam : homeTeam, null, null, null, isHome ? 1 : 0,
          own, against, row.outcome, null, null, null, null);
        counts.player_absence_matches += 1;
      }
    }

    mark('absences');

    /* availability: event rows + the kickoff-filtered snapshot */
    const insertAvailabilityEvent = handle.prepare(`
      INSERT OR REPLACE INTO availability_events (event_id, player_id, team_id, match_key, kind, subtype,
        status, started_at, reported_at, expected_return, actual_return, matches_banned, confirmed,
        confidence, source, source_url)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertSnapshot = handle.prepare(`
      INSERT OR REPLACE INTO availability_snapshots (match_key, team_id, as_of, player_id, status, kind,
        confidence, timestamp_inferred, knowable_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const snapshotState = new Map();
    for (const news of availabilityNews) {
      const teamId = news.side === 'home' ? homeTeam : awayTeam;
      // The team-news row carries the position; passing it lets the role group
      // be known at the snapshot, which is what injury impact is read from.
      const playerId = resolvePlayer(handle, teamId, { name: news.name, ids: { sh: news.id }, position: news.position || null });
      if (!playerId) continue;
      const kind = /suspens/i.test(news.status || news.tone || '') ? 'suspension'
        : /doubt/i.test(news.status || news.tone || '') ? 'injury' : 'injury';
      const status = /suspens/i.test(news.status || '') ? 'suspended'
        : /doubt/i.test(news.status || news.tone || '') ? 'doubtful' : 'out';
      // StatsHub lists team news without publication times. It is the pre-match
      // list, so its timestamp is inferred from kickoff and scored lower.
      const confidence = 0.6;
      insertAvailabilityEvent.run(
        `av:${hash(`${record.key}|${teamId}|${playerId}|${kind}`)}`,
        playerId, teamId, record.key, kind, news.reason || null, status,
        asOf, null, news.note || null, null, null, 0, confidence, 'statshub',
        record.sources?.statshub || null,
      );
      counts.availability_events += 1;
      const key = `${teamId}|${playerId}`;
      const existing = snapshotState.get(key);
      if (!existing || (existing.confidence < confidence)) {
        snapshotState.set(key, { teamId, playerId, status, kind, confidence, inferred: 1, knowable: asOf });
      }
    }
    for (const row of snapshotState.values()) {
      // The snapshot never holds knowledge stamped after kickoff.
      if (kickoffIso && row.knowable > kickoffIso) continue;
      insertSnapshot.run(record.key, row.teamId, asOf, row.playerId, row.status, row.kind,
        row.confidence, row.inferred, row.knowable);
      counts.availability_snapshots += 1;
    }

    mark('availability');

    /* replacement quality: absent player vs the starter who covers his role */
    const insertReplacement = handle.prepare(`
      INSERT OR REPLACE INTO replacement_profiles (match_key, team_id, absent_player, replacement,
        role_changed, formation_before, formation_after, quality_delta, familiarity,
        replacement_w19_starts, same_position_group)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const row of snapshotState.values()) {
      const lineup = row.teamId === homeTeam ? record.lineups?.home : record.lineups?.away;
      if (!lineup) continue;
      const absentPlayer = handle.prepare('SELECT canonical_name, position_group FROM players WHERE player_id = ?').get(row.playerId);
      const absentGroup = absentPlayer?.position_group || null;
      // Without a known role there is no honest way to say who replaces him.
      if (!absentGroup) continue;
      const candidate = (lineup.starters || []).find((player) => POSITION_GROUP(player.position) === absentGroup);
      if (!candidate) continue;
      const replacementId = playerIds.get(`${row.teamId === homeTeam ? 'home' : 'away'}|${norm(candidate.name)}`)
        || resolvePlayer(handle, row.teamId, { name: candidate.name, position: candidate.position, ids: { fm: candidate.id ?? null } });
      if (!replacementId) continue;
      const absentWindow = handle.prepare('SELECT importance FROM player_windows WHERE player_id = ? AND match_key = ?').get(row.playerId, record.key);
      const replacementWindow = handle.prepare('SELECT importance, starts FROM player_windows WHERE player_id = ? AND match_key = ?').get(replacementId, record.key);
      const delta = absentWindow && replacementWindow
        ? round(replacementWindow.importance - absentWindow.importance, 4)
        : null;
      const sameGroup = absentGroup === POSITION_GROUP(candidate.position);
      insertReplacement.run(record.key, row.teamId, row.playerId, replacementId,
        sameGroup ? 0 : 1,
        lineup.formation || null, lineup.formation || null, delta, null,
        replacementWindow?.starts ?? null, sameGroup ? 1 : 0);
      counts.replacement_profiles += 1;
    }

    mark('replacements');

    /* odds, stored away from every feature table */
    const insertOdds = handle.prepare(`
      INSERT OR REPLACE INTO odds_snapshots (match_key, source, captured_at, phase, captured_at_inferred,
        minute, score_home, score_away, home, draw, away, over15, over25, over35, btts,
        ah_line, ah_home, ah_away, margin)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const sharp = handle.prepare('SELECT * FROM sharp_odds WHERE key = ?').get(record.key) || null;
    const closeAt = asOf;
    const openAt = kickoff ? iso(kickoff - 3 * 86400) : null;
    const addOdds = (source, phase, capturedAt, home, draw, away, inferred, goals = null) => {
      if (home === null || draw === null || away === null) return;
      const total = (1 / home) + (1 / draw) + (1 / away);
      insertOdds.run(record.key, source, capturedAt, phase, inferred, null, null, null,
        home, draw, away,
        goals?.over15 ?? null, goals?.over25 ?? null, goals?.over35 ?? null, goals?.btts ?? null,
        null, null, null, round(total - 1, 5));
      counts.odds_snapshots += 1;
    };
    const best = record.best1x2 || {};
    const bestHome = num(best['1']?.value ?? best['1']);
    const bestDraw = num(best.X?.value ?? best.X);
    const bestAway = num(best['2']?.value ?? best['2']);
    counts.players = handle.prepare(`
      SELECT COUNT(DISTINCT player_id) AS c FROM (
        SELECT player_id FROM player_match_stats WHERE match_key = @k
        UNION SELECT player_id FROM match_events WHERE match_key = @k AND player_id IS NOT NULL
        UNION SELECT player_id FROM availability_snapshots WHERE match_key = @k
        UNION SELECT assist_id FROM match_events WHERE match_key = @k AND assist_id IS NOT NULL
      )
    `).get({ k: record.key }).c;

    // The goal markets belong to the same price snapshot as the result market:
    // over 2.5 and both-to-score are read from the boards this record already
    // holds, so a priced pick never has to look for a price somewhere else.
    const goals = goalPricesOf(record);
    addOdds('betexplorer', 'close', closeAt, bestHome, bestDraw, bestAway, 1, goals);
    if (sharp) {
      addOdds('sharp', 'close', closeAt, num(sharp.ps_close_home), num(sharp.ps_close_draw), num(sharp.ps_close_away), 1);
      if (openAt) {
        addOdds('sharp', 'open', openAt, num(sharp.ps_open_home), num(sharp.ps_open_draw), num(sharp.ps_open_away), 1);
      }
    }
  });

  run();

  // Causal mechanism tags are written from the layers that were just stored, so
  // a re-run of a range rebuilds them with no network call. A tagging error is
  // reported and never loses the match.
  try {
    counts.match_mechanisms = writeMechanisms(record.key).written;
  } catch (error) {
    counts.mechanisms_error = error.message;
  }

  if (prof) {
    mark('odds+players');
    console.log(`[layers:profile] ${record.home} v ${record.away} :: ${prof.map(([label, ms]) => `${label}=${ms}ms`).join(' ')}`);
  }
  return counts;
}

function parseList(text) {
  try {
    const value = JSON.parse(text || '[]');
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

function lineupPlayerRow(player) {
  return {
    id: player.id ?? null,
    name: player.name || player.shortName || '',
    position: player.position || null,
    jersey: player.shirt ?? player.jersey ?? null,
    rating: player.rating ?? null,
  };
}

let lineupTableKnown = null;
function hasLineupTable(handle) {
  if (lineupTableKnown !== null) return lineupTableKnown;
  lineupTableKnown = Boolean(
    handle
      .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'match_lineups'")
      .get(),
  );
  return lineupTableKnown;
}

/** The XI lives in `match_lineups`, which is independent of the record blob. */
function lineupsFromTable(row) {
  const side = (prefix) => {
    const starters = parseList(row[`${prefix}_starters`]).map(lineupPlayerRow).filter((player) => player.name);
    if (!starters.length) return null;
    return {
      source: 'fotmob',
      confirmed: true,
      formation: row[`${prefix}_formation`] || '',
      starters,
      substitutes: parseList(row[`${prefix}_subs`]).map(lineupPlayerRow).filter((player) => player.name),
    };
  };
  return { home: side('home'), away: side('away') };
}

/** Injuries and suspensions as listed in the stored lineup payload. */
function availabilityFromTable(row) {
  const side = (prefix) => parseList(row[`${prefix}_unavailable`]).map((entry) => ({
    id: entry.id ?? null,
    name: entry.name || '',
    position: entry.position || '',
    status: /doubt/i.test(String(entry.expectedReturn || '')) ? 'Doubtful' : /suspens/i.test(String(entry.type || '')) ? 'Suspended' : 'Out',
    tone: /doubt/i.test(String(entry.expectedReturn || '')) ? 'doubt' : 'out',
    reason: entry.type || '',
    note: entry.expectedReturn || '',
    lastUpdated: entry.lastUpdated || null,
  })).filter((entry) => entry.name);
  const home = side('home');
  const away = side('away');
  if (!home.length && !away.length) return null;
  return { home, away, note: 'Team news stored with the line-up snapshot.' };
}

/** Rebuild every layer for an already-stored match, without touching the network. */
export function writeStoredLayers(key) {
  const handle = db();
  const row = handle.prepare('SELECT body FROM matches WHERE key = ?').get(key);
  if (!row) return null;
  const record = { ...JSON.parse(row.body), key };

  // The fat payload (preMatch, matchEvents, markets, lineups) is stored apart
  // from the spine; a thin body still has a complete payload beside it.
  const payloadRow = handle.prepare('SELECT body FROM match_payloads WHERE key = ?').get(key);
  if (payloadRow) {
    const payload = JSON.parse(payloadRow.body);
    for (const field of ['preMatch', 'matchEvents', 'lineups']) {
      if (payload[field] && !record[field]) record[field] = payload[field];
    }
  }

  const hasXI = (record.lineups?.home?.starters?.length || record.lineups?.away?.starters?.length);
  // The XI table is created by the lineup ingester, so a freshly reset database
  // has no such table yet. That is a match without a lineup, not an error.
  const lineupRow = hasLineupTable(handle)
    ? handle.prepare('SELECT * FROM match_lineups WHERE match_key = ?').get(key)
    : null;
  if (!hasXI && lineupRow) record.lineups = lineupsFromTable(lineupRow);
  if (!record.availability && lineupRow) record.availability = availabilityFromTable(lineupRow);

  return writeMatchLayers(record, {});
}

// Counting the layer tables scans the multi-gigabyte history database, so the
// panel is built once and reused for a short while instead of stalling the
// server on every visit to the Database tab.
const STATS_TTL_MS = 10 * 1000;
let statsCache = null;

/** Per-table row counts for the Database tab. */
export function intelligenceStats() {
  if (statsCache && Date.now() - statsCache.at < STATS_TTL_MS) return statsCache.value;
  const value = countLayerRows();
  statsCache = { at: Date.now(), value };
  return value;
}

function countLayerRows() {
  const handle = db();
  const tables = LAYERS.map((layer) => {
    const rows = handle.prepare(`SELECT COUNT(*) AS c FROM ${layer.table}`).get().c;
    const hasMatch = handle.prepare(`PRAGMA table_info(${layer.table})`).all().some((column) => column.name === 'match_key');
    const matches = hasMatch
      ? handle.prepare(`SELECT COUNT(DISTINCT match_key) AS c FROM ${layer.table}`).get().c
      : null;
    return { table: layer.table, label: layer.label, rows, matches };
  });
  const lastWrite =
    handle.prepare("SELECT MAX(NULLIF(written_at, '')) AS at FROM match_facts").get()?.at || null;
  return { tables, lastWrite };
}

/** One match's stored layers, joined back to readable names. */
export function readStoredLayers(key) {
  const handle = db();
  const facts = handle.prepare('SELECT * FROM match_facts WHERE match_key = ?').get(key) || null;
  const odds = handle.prepare('SELECT * FROM odds_snapshots WHERE match_key = ? ORDER BY phase DESC, source').all(key);
  const events = handle.prepare(`
    SELECT e.*, p.canonical_name AS player_name, a.canonical_name AS assist_name
      FROM match_events e
      LEFT JOIN players p ON p.player_id = e.player_id
      LEFT JOIN players a ON a.player_id = e.assist_id
     WHERE e.match_key = ? ORDER BY e.seq
  `).all(key);
  const availability = handle.prepare(`
    SELECT s.*, p.canonical_name AS player_name
      FROM availability_snapshots s
      LEFT JOIN players p ON p.player_id = s.player_id
     WHERE s.match_key = ? ORDER BY s.team_id, s.status, p.canonical_name
  `).all(key);
  const playerWindows = handle.prepare(`
    SELECT w.*, p.canonical_name AS player_name, p.position_group
      FROM player_windows w
      LEFT JOIN players p ON p.player_id = w.player_id
     WHERE w.match_key = ? ORDER BY w.importance DESC
  `).all(key);
  const teamWindowsStored = handle.prepare('SELECT * FROM team_windows WHERE match_key = ? ORDER BY window DESC').all(key);
  // The window rows are written when the match is processed, so a match
  // processed before its league was ingested shows a one-match window forever.
  // Rebuild them at read time against the corpus as of kick-off; the stored
  // rows stay for comparison.
  const teamWindows = liveTeamWindows(key) || teamWindowsStored;
  const replacements = handle.prepare(`
    SELECT r.*, pa.canonical_name AS absent_name, pr.canonical_name AS replacement_name
      FROM replacement_profiles r
      LEFT JOIN players pa ON pa.player_id = r.absent_player
      LEFT JOIN players pr ON pr.player_id = r.replacement
     WHERE r.match_key = ?
  `).all(key);
  const style = handle.prepare('SELECT * FROM team_match_style WHERE match_key = ?').all(key);
  const state = handle.prepare('SELECT * FROM match_state WHERE match_key = ? ORDER BY minute').all(key);
  const playerStats = handle.prepare(`
    SELECT s.*, p.canonical_name AS player_name
      FROM player_match_stats s
      LEFT JOIN players p ON p.player_id = s.player_id
     WHERE s.match_key = ? ORDER BY s.started DESC, s.goals DESC
  `).all(key);
  let mechanisms = [];
  let causal = null;
  try {
    mechanisms = readMechanisms(key);
  } catch {
    mechanisms = [];
  }
  try {
    causal = reviewMatch(key, { runs: 900 });
  } catch {
    causal = null;
  }
  return {
    facts, odds, events, availability, playerWindows, teamWindows, teamWindowsStored,
    replacements, style, state, playerStats, mechanisms, causal,
    teamWindowsNote: 'Recomputed at read time from matches dated before kick-off; the stored rows were a snapshot of the corpus at processing time.',
  };
}

/**
 * The 5/10/15/19-match windows for a stored match, rebuilt now from matches
 * strictly before kick-off. This is the read the report should show: it does
 * not depend on when the row happened to be processed.
 */
export function liveTeamWindows(key) {
  const handle = db();
  const row = handle.prepare('SELECT date, home, away FROM matches WHERE key = ?').get(String(key));
  if (!row) return null;
  const out = [];
  for (const side of ['home', 'away']) {
    const teamName = side === 'home' ? row.home : row.away;
    if (!teamName) continue;
    const teamId = handle.prepare('SELECT team_id FROM teams WHERE canonical_name = ?').get(teamName)?.team_id || null;
    const prior = priorTeamMatches(handle, teamName, row.date);
    for (const size of [5, 10, 15, 19]) {
      const aggregate = windowAggregate(prior, teamName, size, `${row.date}T12:00:00.000Z`);
      if (!aggregate) continue;
      out.push({
        match_key: String(key),
        team_id: teamId,
        side,
        team_name: teamName,
        as_of: `${row.date}T12:00:00.000Z`,
        ...aggregate,
        recomputed: 1,
      });
    }
  }
  return out.length ? out : null;
}
