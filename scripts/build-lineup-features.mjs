#!/usr/bin/env node
/**
 * Turn stored lineups into pre-kickoff features.
 *
 * Everything here is built from matches that kicked off strictly before the
 * match being described: XI continuity, rotation load, absences, and a
 * player-strength estimate from prior results with that player starting.
 * The as-of timestamp is the kickoff itself, so a lineup published later can
 * never leak into its own match.
 *
 * Usage:
 *   node scripts/build-lineup-features.mjs [--verify]
 */
import D from 'better-sqlite3';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DB_FILE = process.env.HISTORY_SQLITE_FILE || path.join(ROOT, 'data', 'history.sqlite');
const VERIFY = process.argv.includes('--verify');

const db = new D(DB_FILE);
db.pragma('journal_mode = WAL');

db.exec(`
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

const rows = db
  .prepare(
    `SELECT l.match_key, l.kickoff_utc, l.as_of, l.home_team_id, l.away_team_id,
            l.home_starters, l.away_starters, l.home_subs, l.away_subs,
            l.home_unavailable, l.away_unavailable, l.home_formation, l.away_formation,
            m.date, m.time, m.outcome, m.home AS be_home, m.away AS be_away
       FROM match_lineups l
       JOIN matches m ON m.key = l.match_key
      ORDER BY COALESCE(l.kickoff_utc, 0), m.date, m.key`,
  )
  .all();

console.log(`matches with lineups: ${rows.length.toLocaleString()}`);

function kickoffOf(row) {
  if (row.kickoff_utc) return Number(row.kickoff_utc);
  // BetExplorer times are UTC+1; fall back only when FotMob had no timestamp.
  const [h, m] = String(row.time || '12:00').split(':').map(Number);
  return Math.floor(Date.parse(`${row.date}T00:00:00Z`) / 1000) + (h - 1) * 3600 + m * 60;
}

function parseArray(text) {
  try {
    const value = JSON.parse(text || '[]');
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

const POINTS = { '1': [3, 0], X: [1, 1], '2': [0, 3] };
const SHRINK_STARTS = 6;
const SHRINK_POINTS = 1.35;
const DAY = 86400;

const history = new Map(); // teamId -> [{ kickoff, starters, squad, resultPts }]
const player = new Map(); // playerId -> { starts, points }

function playerStrength(id) {
  const entry = player.get(id) || { starts: 0, points: 0 };
  return (entry.points + SHRINK_STARTS * SHRINK_POINTS) / (entry.starts + SHRINK_STARTS);
}

function sideFeatures(teamId, starters, subs, unavailable, formation, kickoff) {
  const past = history.get(teamId) || [];
  const previous = past[past.length - 1] || null;
  const curIds = starters.map((p) => p.id);
  const curSquad = new Set([...curIds, ...subs.map((p) => p.id)]);
  const prevStarters = previous ? previous.starters : [];
  const retained = previous ? prevStarters.filter((id) => curIds.includes(id)).length : 0;

  const since = kickoff - 14 * DAY;
  const window = past.filter((entry) => entry.kickoff >= since);
  const starts14 = curIds.reduce(
    (total, id) => total + window.filter((entry) => entry.starters.includes(id)).length,
    0,
  );
  const minutes14 = curIds.reduce(
    (total, id) =>
      total +
      window.filter((entry) => entry.starters.includes(id)).length * 90 +
      window.filter((entry) => entry.subs.includes(id)).length * 25,
    0,
  );
  const absent = previous
    ? prevStarters.filter((id) => !curSquad.has(id)).length
    : 0;
  const unavailableCount = unavailable.filter((entry) => {
    if (!entry.lastUpdated) return true;
    const stamp = Date.parse(entry.lastUpdated);
    return !Number.isFinite(stamp) || stamp / 1000 <= kickoff;
  }).length;
  const strength = curIds.length
    ? curIds.reduce((total, id) => total + playerStrength(id), 0) / curIds.length
    : null;

  return {
    continuity: previous && prevStarters.length ? retained / prevStarters.length : null,
    changes: previous ? curIds.length - retained : null,
    absent,
    unavailable: unavailableCount,
    starts14,
    minutes14,
    strength,
    formationChanged:
      previous && previous.formation && formation
        ? previous.formation !== formation
        : null,
    players: curIds.length,
    bench: subs.length,
  };
}

function recordResult(teamId, row, side) {
  const points = POINTS[row.outcome];
  if (!points) return;
  const gained = side === 'home' ? points[0] : points[1];
  const starters = parseArray(side === 'home' ? row.home_starters : row.away_starters);
  const subs = parseArray(side === 'home' ? row.home_subs : row.away_subs);
  const kickoff = kickoffOf(row);

  for (const p of [...starters, ...subs]) {
    const entry = player.get(p.id) || { starts: 0, points: 0 };
    if (starters.some((s) => s.id === p.id)) {
      entry.starts += 1;
      entry.points += gained;
    }
    player.set(p.id, entry);
  }

  const list = history.get(teamId) || [];
  list.push({
    kickoff,
    starters: starters.map((p) => p.id),
    subs: subs.map((p) => p.id),
    formation: side === 'home' ? row.home_formation : row.away_formation,
    points: gained,
  });
  history.set(teamId, list);
}

const upsert = db.prepare(`
  INSERT INTO match_lineup_features (
    key, date, kickoff_utc, as_of, home_continuity, away_continuity,
    home_changes, away_changes, home_absent, away_absent,
    home_unavailable, away_unavailable, home_starts14, away_starts14,
    home_strength, away_strength, strength_gap, body
  ) VALUES (
    @key, @date, @kickoff_utc, @as_of, @home_continuity, @away_continuity,
    @home_changes, @away_changes, @home_absent, @away_absent,
    @home_unavailable, @away_unavailable, @home_starts14, @away_starts14,
    @home_strength, @away_strength, @strength_gap, @body
  )
  ON CONFLICT(key) DO UPDATE SET
    date = excluded.date, kickoff_utc = excluded.kickoff_utc, as_of = excluded.as_of,
    home_continuity = excluded.home_continuity, away_continuity = excluded.away_continuity,
    home_changes = excluded.home_changes, away_changes = excluded.away_changes,
    home_absent = excluded.home_absent, away_absent = excluded.away_absent,
    home_unavailable = excluded.home_unavailable, away_unavailable = excluded.away_unavailable,
    home_starts14 = excluded.home_starts14, away_starts14 = excluded.away_starts14,
    home_strength = excluded.home_strength, away_strength = excluded.away_strength,
    strength_gap = excluded.strength_gap, body = excluded.body
`);

let stored = 0;
const written = new Map();

db.transaction(() => {
  for (const row of rows) {
    const kickoff = kickoffOf(row);
    const homeStarters = parseArray(row.home_starters);
    const awayStarters = parseArray(row.away_starters);
    if (!homeStarters.length || !awayStarters.length) continue;

    const home = sideFeatures(
      row.home_team_id,
      homeStarters,
      parseArray(row.home_subs),
      parseArray(row.home_unavailable),
      row.home_formation,
      kickoff,
    );
    const away = sideFeatures(
      row.away_team_id,
      awayStarters,
      parseArray(row.away_subs),
      parseArray(row.away_unavailable),
      row.away_formation,
      kickoff,
    );

    const body = {
      asOf: new Date(kickoff * 1000).toISOString(),
      source: 'fotmob',
      home,
      away,
      gap: {
        continuity: home.continuity !== null && away.continuity !== null ? home.continuity - away.continuity : null,
        changes: home.changes !== null && away.changes !== null ? home.changes - away.changes : null,
        absent: home.absent - away.absent,
        unavailable: home.unavailable - away.unavailable,
        starts14: home.starts14 - away.starts14,
        minutes14: home.minutes14 - away.minutes14,
        strength: home.strength !== null && away.strength !== null ? home.strength - away.strength : null,
      },
    };

    upsert.run({
      key: row.match_key,
      date: row.date,
      kickoff_utc: kickoff,
      as_of: body.asOf,
      home_continuity: home.continuity,
      away_continuity: away.continuity,
      home_changes: home.changes,
      away_changes: away.changes,
      home_absent: home.absent,
      away_absent: away.absent,
      home_unavailable: home.unavailable,
      away_unavailable: away.unavailable,
      home_starts14: home.starts14,
      away_starts14: away.starts14,
      home_strength: home.strength,
      away_strength: away.strength,
      strength_gap: body.gap.strength,
      body: JSON.stringify(body),
    });
    written.set(row.match_key, JSON.stringify(body));
    stored += 1;

    // Only now may this match inform future matches.
    recordResult(row.home_team_id, row, 'home');
    recordResult(row.away_team_id, row, 'away');
  }
})();

console.log(`stored ${stored.toLocaleString()} lineup feature rows`);

if (!VERIFY) {
  db.close();
  process.exit(0);
}

/* ---------- leakage check ---------- */

const sample = db
  .prepare(
    `SELECT key, kickoff_utc, body FROM match_lineup_features
      ORDER BY date, key`,
  )
  .all()
  .filter((_, index) => index % Math.max(1, Math.floor(15673 / 25)) === 0)
  .slice(0, 25);

function replayOne(target) {
  const cutoff = target.kickoff_utc;
  const localHistory = new Map();
  const localPlayers = new Map();
  const strength = (id) => {
    const entry = localPlayers.get(id) || { starts: 0, points: 0 };
    return (entry.points + SHRINK_STARTS * SHRINK_POINTS) / (entry.starts + SHRINK_STARTS);
  };

  let result = null;

  for (const row of rows) {
    const kickoff = kickoffOf(row);
    if (kickoff > cutoff) continue;

    const homeStarters = parseArray(row.home_starters);
    const awayStarters = parseArray(row.away_starters);
    if (!homeStarters.length || !awayStarters.length) continue;

    const feats = (teamId, starters, subs, unavailable, formation) => {
      const past = localHistory.get(teamId) || [];
      const previous = past[past.length - 1] || null;
      const ids = starters.map((p) => p.id);
      const squad = new Set([...ids, ...subs.map((p) => p.id)]);
      const prev = previous ? previous.starters : [];
      const retained = previous ? prev.filter((id) => ids.includes(id)).length : 0;
      const since = kickoff - 14 * DAY;
      const win = past.filter((entry) => entry.kickoff >= since);
      const starts14 = ids.reduce(
        (total, id) => total + win.filter((entry) => entry.starters.includes(id)).length,
        0,
      );
      return {
        starts14,
        strength: ids.length ? ids.reduce((t, id) => t + strength(id), 0) / ids.length : null,
        continuity: previous && prev.length ? retained / prev.length : null,
      };
    };

    const home = feats(
      row.home_team_id,
      homeStarters,
      parseArray(row.home_subs),
      parseArray(row.home_unavailable),
      row.home_formation,
    );
    const away = feats(
      row.away_team_id,
      awayStarters,
      parseArray(row.away_subs),
      parseArray(row.away_unavailable),
      row.away_formation,
    );

    if (row.match_key === target.key) result = { home, away };
    if (kickoff >= cutoff) continue;

    const points = POINTS[row.outcome] || [0, 0];
    for (const [teamId, starters, subs, side] of [
      [row.home_team_id, homeStarters, parseArray(row.home_subs), 'home'],
      [row.away_team_id, awayStarters, parseArray(row.away_subs), 'away'],
    ]) {
      const gained = side === 'home' ? points[0] : points[1];
      for (const p of starters) {
        const entry = localPlayers.get(p.id) || { starts: 0, points: 0 };
        entry.starts += 1;
        entry.points += gained;
        localPlayers.set(p.id, entry);
      }
      const list = localHistory.get(teamId) || [];
      list.push({ kickoff, starters: starters.map((p) => p.id) });
      localHistory.set(teamId, list);
    }
  }

  return result;
}

let checked = 0;
let mismatches = 0;
for (const entry of sample) {
  const rebuilt = replayOne(entry);
  if (!rebuilt) continue;
  checked += 1;
  const storedBody = JSON.parse(entry.body);
  for (const side of ['home', 'away']) {
    for (const field of ['continuity', 'starts14', 'strength']) {
      const a = storedBody[side][field];
      const b = rebuilt[side][field];
      const same = a === null || b === null ? a === b : Math.abs(a - b) < 1e-9;
      if (!same) {
        mismatches += 1;
        console.log(`  mismatch ${entry.key} ${side}.${field}: stored ${a} rebuilt ${b}`);
      }
    }
  }
}

console.log(`leakage check: ${checked} matches compared, ${mismatches} mismatched fields`);
if (!checked) {
  console.error('leakage check compared zero matches — refusing to claim a pass');
  process.exit(1);
}
if (mismatches) process.exit(1);
db.close();
