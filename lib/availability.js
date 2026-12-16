/**
 * Who cannot play, read from the app's own stored record.
 *
 * Two real sources, both already in data/history.sqlite:
 *
 *   availability_snapshots  the team news StatsHub published with each stored
 *                           fixture (injuries, with doubtful players kept apart
 *                           from players ruled out)
 *   player_match_stats      the card record, so the club's most recent match
 *                           suspends whoever was sent off or booked twice
 *
 * Nothing is invented. If the latest stored team news for a club is older than
 * NEWS_WINDOW_DAYS it is reported as unknown rather than applied: an injury from
 * two months ago is not a reason to leave a player out today. Likewise a red card
 * only bans a player when it came in that club's most recent match, which is the
 * match the ban applies to.
 *
 * Read-only and cached per club: the batch runner asks for the same two clubs
 * fifty times in a row.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DB_FILE = path.join(__dirname, '..', 'data', 'history.sqlite');

const NEWS_WINDOW_DAYS = 21;
const CARD_WINDOW_DAYS = 30;
const CACHE_MS = 10 * 60 * 1000;

// Club-type words carry no identity, so they are not compared.
const CLUB_STOPWORDS = new Set([
  'fc', 'cf', 'club', 'team', 'sc', 'ac', 'afc', 'cd', 'ca', 'ec', 'sd', 'se', 'sk', 'fk',
  'nk', 'as', 'ss', 'us', 'ud', 'sv', 'vfl', 'vfb', 'tsg', 'fsv', 'bsc', 'kv', 'ksv', 'rsc',
  'rfc', 'jsk', 'and', 'de', 'del', 'la', 'el', 'do', 'da', 'di',
]);

const normClub = (value) =>
  String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

const clubTokens = (value) =>
  normClub(value)
    .split(' ')
    .filter((token) => token && !CLUB_STOPWORDS.has(token) && !/^\d+$/.test(token));

// Names that cannot be matched by spelling alone. Each one is a single club and
// points at a name the stored table holds, so it says which club this is rather
// than guessing from whatever names look alike.
const CLUB_ALIASES = {
  'wolverhampton wanderers': 'Wolves',
  'queens park rangers': 'QPR',
};

let index = null;

function ensureIndex() {
  if (index) return index;
  index = { db: null, names: new Map(), aliases: new Map() };
  if (!fs.existsSync(DB_FILE)) return index;
  try {
    index.db = new Database(DB_FILE, { readonly: true, fileMustExist: true });
  } catch {
    index.db = null;
    return index;
  }

  const add = (map, key, row) => {
    if (!key) return;
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(row);
  };

  for (const row of index.db.prepare('SELECT team_id, canonical_name FROM teams').all()) {
    add(index.names, normClub(row.canonical_name), row);
  }
  for (const row of index.db.prepare('SELECT alias_norm, team_id FROM team_aliases').all()) {
    const key = String(row.alias_norm || '').split('|')[0];
    add(index.aliases, normClub(key), { team_id: row.team_id });
  }
  return index;
}

/** Team ids a club name can mean; the same name often exists per competition. */
function resolveTeamIds(rawNames) {
  const { names, aliases } = ensureIndex();
  const ids = [];
  const add = (id) => {
    if (id && !ids.includes(id)) ids.push(id);
  };

  const keys = [];
  for (const raw of rawNames) {
    const key = normClub(raw);
    if (key && !keys.includes(key)) keys.push(key);
  }
  for (const key of keys) {
    for (const row of names.get(key) || []) add(row.team_id);
    for (const row of aliases.get(key) || []) add(row.team_id);
    const aliased = CLUB_ALIASES[key];
    if (aliased) for (const row of names.get(normClub(aliased)) || []) add(row.team_id);
  }
  if (ids.length) return ids;

  // Last resort: one source spells the same club slightly differently ("FC
  // Bayern München" against the stored "Bayern Munich", "Dep. Cali" against
  // "Deportivo Cali"). Both names then have to agree word for word once the
  // words that describe the kind of club are set aside, and only one stored
  // club may qualify. A wrong club's injuries are worse than no team news, so
  // anything less decided than that stays unmatched.
  for (const key of keys) {
    const asked = clubTokens(key);
    if (!asked.length) continue;
    const matches = [];
    for (const [name, rows] of names) {
      if (!sameClubName(asked, clubTokens(name))) continue;
      matches.push(rows);
    }
    // "Wanderers" fits Bray Wanderers, Wolverhampton and the Montevideo club.
    if (matches.length !== 1) continue;
    for (const row of matches[0]) add(row.team_id);
    if (ids.length) break;
  }
  return ids;
}

// The only short words the stored table uses as abbreviations of a longer club
// word. "Bra" is a club, not an abbreviation of "Bray".
const ABBREVIATIONS = new Set(['atl', 'ath', 'dep', 'ind', 'din', 'st']);

// Words that say what kind of club it is rather than which club it is, plus the
// abbreviations the stored table uses for them: "Real Betis" is Betis, "Atl.
// Madrid" is Atlético Madrid, "Dep. Cali" is Deportivo Cali. Dropping one of
// these from a name leaves a club identifiable; dropping a place word does not,
// which is why "Bray Wanderers" is not the Montevideo "Wanderers" and
// "Atlético Mineiro" is not "Atletico Atlanta".
const CLUB_FILLER = new Set([
  'real', 'olympique', 'sporting', 'deportivo', 'borussia', 'athletic',
  'city', 'united', 'rovers', 'wanderers', 'town', 'county',
  ...ABBREVIATIONS,
]);

// The same city spelled two ways in two exports.
const TOKEN_SPELLING = { munchen: 'munich' };

const spelling = (token) => TOKEN_SPELLING[token] || token;

/** One edit apart: "Al Taawoun" against "Al Taawon". */
function withinOneEdit(a, b) {
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  let j = 0;
  let edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i += 1;
      j += 1;
      continue;
    }
    edits += 1;
    if (edits > 1) return false;
    if (a.length > b.length) i += 1;
    else if (b.length > a.length) j += 1;
    else {
      i += 1;
      j += 1;
    }
  }
  return edits + (a.length - i) + (b.length - j) <= 1;
}

/**
 * Whether two name words mean the same club: the same word, the stored table's
 * abbreviation of it ("Atl.", "Dep."), a one-letter spelling difference, or the
 * same city spelled with or without an umlaut.
 *
 * A shared opening is not enough: "Leicester" against the South African
 * "Leicesterford City" is another club, and "Kalythion" against "Kalamaria" is
 * another team again.
 */
function sameWord(a, b) {
  const x = spelling(a);
  const y = spelling(b);
  if (x === y) return true;
  if (x.length < 2 || y.length < 2) return false;
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  if (ABBREVIATIONS.has(short) && long.startsWith(short)) return true;
  return short.length >= 5 && withinOneEdit(x, y);
}

/**
 * Every word of both names has to be accounted for. A word on either side that
 * the other does not carry is only tolerated when it says what kind of club this
 * is, never when it names a place or another club.
 */
function sameClubName(asked, stored) {
  if (!asked.length || !stored.length) return false;
  const used = new Set();
  const unmatched = [];
  for (const word of asked) {
    let hit = -1;
    for (let i = 0; i < stored.length; i += 1) {
      if (used.has(i) || !sameWord(word, stored[i])) continue;
      hit = i;
      break;
    }
    if (hit === -1) unmatched.push(word);
    else used.add(hit);
  }
  // Only a word that names the kind of club may be missing from the other name
  // ("Birmingham City" against "Birmingham"); a place never may.
  if (unmatched.some((word) => !CLUB_FILLER.has(spelling(word)))) return false;
  // A stored word the asked name does not carry is only allowed when it is the
  // table's own abbreviation: "Oxford United" must not become "Oxford City".
  for (let i = 0; i < stored.length; i += 1) {
    if (used.has(i) || ABBREVIATIONS.has(spelling(stored[i]))) continue;
    return false;
  }
  return true;
}

function latestSnapshot(db, teamId) {
  return db
    .prepare(
      `SELECT match_key, as_of FROM availability_snapshots
       WHERE team_id = ?
       ORDER BY as_of DESC
       LIMIT 1`,
    )
    .get(teamId);
}

function snapshotRows(db, teamId, matchKey) {
  return db
    .prepare(
      `SELECT s.status, s.kind, p.canonical_name AS name
       FROM availability_snapshots s
       JOIN players p ON p.player_id = s.player_id
       WHERE s.match_key = ? AND s.team_id = ?`,
    )
    .all(matchKey, teamId)
    .filter((row) => row.name);
}

/** The club's most recent match, and who its cards rule out of the next one. */
function recentCards(db, teamId, now) {
  const latest = db
    .prepare('SELECT MAX(date) AS date FROM player_match_stats WHERE team_id = ?')
    .get(teamId);
  if (!latest?.date) return [];
  const ageDays = (now - Date.parse(`${latest.date}T12:00:00Z`)) / 86400000;
  if (!Number.isFinite(ageDays) || ageDays > CARD_WINDOW_DAYS) return [];

  return db
    .prepare(
      `SELECT p.canonical_name AS name, pms.red AS red, pms.yellow AS yellow
       FROM player_match_stats pms
       JOIN players p ON p.player_id = pms.player_id
       WHERE pms.team_id = ? AND pms.date = ? AND (pms.red > 0 OR pms.yellow >= 2)`,
    )
    .all(teamId, latest.date)
    .filter((row) => row.name);
}

function dayLabel(iso) {
  return String(iso || '').slice(0, 10) || null;
}

const cache = new Map();

/**
 * Injuries and suspensions for a club, as stored when its fixtures were
 * processed. `rawNames` may hold the fixture's own name and the squad-profile
 * club name; both are tried so a short bookmaker name still resolves.
 */
export function getClubNews(rawNames) {
  const names = (Array.isArray(rawNames) ? rawNames : [rawNames]).filter(Boolean);
  const key = names.map(normClub).filter(Boolean).sort().join('|');
  if (!key) return unknownNews('No club name to look up.');

  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.news;

  const news = readNews(names);
  cache.set(key, { at: Date.now(), news });
  return news;
}

function unknownNews(note) {
  return {
    known: false,
    teamId: null,
    asOf: null,
    unavailable: [],
    doubtful: [],
    note: note || 'No current team news stored for this club.',
  };
}

function readNews(names) {
  const { db } = ensureIndex();
  if (!db)     return unknownNews('The stored match database is unavailable.');

  const teamIds = resolveTeamIds(names);
  if (!teamIds.length) return unknownNews('No stored team record matches this club.');

  const now = Date.now();
  let snapshot = null;
  let teamId = null;
  for (const id of teamIds) {
    const row = latestSnapshot(db, id);
    if (!row) continue;
    if (!snapshot || row.as_of > snapshot.as_of) {
      snapshot = row;
      teamId = id;
    }
  }

  if (!snapshot) {
    const cardTeam = teamIds[0];
    const cards = recentCards(db, cardTeam, now);
    if (!cards.length) return unknownNews('No current team news stored for this club.');
    return {
      known: true,
      teamId: cardTeam,
      asOf: null,
      unavailable: cards.map((card) => ({
        name: card.name,
        status: 'suspended',
        reason:
          Number(card.red) > 0 ? 'sent off in the last match' : 'two yellow cards in the last match',
      })),
      doubtful: [],
      note: 'Suspensions from the most recent stored match.',
    };
  }

  const ageDays = (now - Date.parse(snapshot.as_of)) / 86400000;
  if (Number.isFinite(ageDays) && ageDays > NEWS_WINDOW_DAYS) {
    return unknownNews(`Team news last recorded on ${dayLabel(snapshot.as_of)}.`);
  }

  const rows = snapshotRows(db, teamId, snapshot.match_key);
  const unavailable = [];
  const doubtful = [];
  const seen = new Set();
  for (const row of rows) {
    const name = row.name;
    const norm = name.toLowerCase();
    if (seen.has(norm)) continue;
    seen.add(norm);
    if (row.status === 'doubtful') doubtful.push({ name, status: 'doubtful', reason: '' });
    else
      unavailable.push({
        name,
        status: 'out',
        reason: row.kind === 'suspension' ? 'suspended' : 'injured',
      });
  }

  // A straight red or two yellows in the club's last match bans the player from
  // this one, unless the stored team news already says why he is missing.
  const cards = recentCards(db, teamId, now);
  for (const card of cards) {
    const norm = card.name.toLowerCase();
    if (seen.has(norm)) continue;
    seen.add(norm);
    unavailable.push({
      name: card.name,
      status: 'suspended',
      reason:
        Number(card.red) > 0 ? 'sent off in the last match' : 'two yellow cards in the last match',
    });
  }

  return {
    known: true,
    teamId,
    asOf: snapshot.as_of,
    unavailable,
    doubtful,
    note: '',
  };
}
