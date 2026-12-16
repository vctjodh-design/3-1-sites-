/**
 * The pre-match record for a simulation, fetched from StatsHub when the
 * prediction is asked for — not read from data/history.sqlite.
 *
 * A simulation needs two things from the website: each side's recent matches
 * one by one (score plus that match's own stats) and the injuries / suspensions
 * listed right now. StatsHub serves both for a fixture it has an event for:
 *
 *   /api/team/{id}/performance   the last 20 matches, each with its full stat
 *                                line, already carrying the opponent, venue,
 *                                score, result and referee
 *   /api/team/{id}/players/performance
 *                                the current unavailability list (injuries,
 *                                suspensions, doubtful)
 *
 * The event id is the only thing allowed to come from the stored record, and
 * only when neither the caller nor the live fixture list supplies one: an id is
 * a link to the match, not the match's data. Every value the payload does not
 * carry stays absent rather than invented, and when nothing live is available
 * the caller is told why so it can say so instead of silently passing stored
 * numbers off as fresh ones.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { getStatshubEvents, getStatshubMatch, nameScore } from './statshub.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DB_FILE = path.join(__dirname, '..', 'data', 'history.sqlite');

/** Both sides must clear this against a live event before it is treated as the fixture. */
const MIN_NAME_SCORE = 0.62;

const num = (value) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
};

function scoreName(name, candidates) {
  let best = 0;
  for (const candidate of candidates) {
    if (!candidate) continue;
    const score = nameScore(name, candidate);
    if (score > best) best = score;
  }
  return best;
}

function scoreEvent(event, home, away, homeNames, awayNames) {
  const eventHome = [event.homeTeam?.name, event.homeTeam?.shortName, event.homeTeam?.shortname].filter(Boolean);
  const eventAway = [event.awayTeam?.name, event.awayTeam?.shortName, event.awayTeam?.shortname].filter(Boolean);
  const best = (names, candidates) => Math.max(0, ...names.map((name) => scoreName(name, candidates)));
  const homeHit = best(eventHome, [home, ...homeNames]);
  const awayHit = best(eventAway, [away, ...awayNames]);
  return Math.min(homeHit, awayHit);
}

/** The live event on this date that is this fixture, by both sides' names. */
function pickEvent(events, home, away, homeNames, awayNames) {
  let best = null;
  for (const event of events || []) {
    const score = scoreEvent(event, home, away, homeNames, awayNames);
    if (score < MIN_NAME_SCORE) continue;
    if (!best || score > best.score) best = { event, score };
  }
  return best?.event || null;
}

/**
 * The stored record's own StatsHub link, used only when the live fixture list
 * for that date has no event for this match (or the date is outside its window).
 */
function storedEventId(key) {
  if (!key || !fs.existsSync(DB_FILE)) return null;
  let db = null;
  try {
    db = new Database(DB_FILE, { readonly: true, fileMustExist: true });
    const row = db.prepare('SELECT body FROM matches WHERE key = ?').get(key);
    if (!row?.body) return null;
    const body = JSON.parse(row.body);
    return num(body.statshubId) || num(body.statshub?.id);
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      /* read-only handle, nothing to flush */
    }
  }
}

async function resolveEventId({ home, away, date, key, homeNames, awayNames, statshubId }) {
  const given = num(statshubId);
  if (given) return { id: given, via: 'the caller' };
  if (date) {
    const events = await getStatshubEvents(date).catch(() => []);
    const event = pickEvent(events, home, away, homeNames, awayNames);
    if (event?.id) return { id: Number(event.id), via: `StatsHub fixtures for ${date}` };
  }
  const stored = storedEventId(key);
  if (stored) return { id: stored, via: 'the stored fixture link' };
  return { id: null, via: null };
}

/**
 * The engine's own baseline attributes for a player StatsHub lists without
 * ratings. Skill differences between the two clubs are carried by the team
 * factors read off their last 20 matches; these numbers only make a body move.
 */
const BASELINE = { overall: 70, sprint: 65, acceleration: 65, stamina: 65, weakFoot: 3, foot: 'R' };

/** StatsHub's short position code in the engine's slot vocabulary. */
function positionRole(position) {
  const code = String(position || '').toUpperCase();
  if (code === 'G' || code === 'GK' || code === 'GOALKEEPER') return 'GK';
  if (code.includes('B') || code.startsWith('D') || code.startsWith('SW')) return 'CB';
  if (code.includes('M')) return 'CM';
  if (/^(ST|CF|SS|LW|RW|LF|RF|FW|F)/.test(code)) return 'ST';
  return 'CM';
}

/** A published StatsHub player rating (6-10) as an engine rating (45-92). */
function overallFor(rating) {
  if (!Number.isFinite(rating) || rating <= 3) return BASELINE.overall;
  return Math.min(92, Math.max(45, Math.round(55 + (rating - 6) * 15)));
}

/**
 * The squad StatsHub lists for this fixture, one row per person. Jersey numbers
 * and positions are the site's; a player rating is used when the site publishes
 * one, otherwise the engine baseline is applied and reported as such.
 */
function squadFor(payload, side) {
  const rows = Array.isArray(payload?.squads?.[side]) ? payload.squads[side] : [];
  const seen = new Set();
  const squad = [];
  let rated = 0;
  for (const row of rows) {
    const name = row?.name || row?.shortName;
    if (!name) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const seasonRating = Number(row.season?.rating);
    const overall = overallFor(seasonRating);
    if (Number.isFinite(seasonRating) && seasonRating > 3) rated += 1;
    const jersey = Number(row.jersey);
    squad.push({
      name,
      position: positionRole(row.position),
      jersey: Number.isInteger(jersey) && jersey > 0 ? jersey : null,
      overall,
      sprint: BASELINE.sprint,
      acceleration: BASELINE.acceleration,
      stamina: BASELINE.stamina,
      weakFoot: BASELINE.weakFoot,
      foot: BASELINE.foot,
    });
  }
  return {
    squad,
    rated,
    note: squad.length
      ? rated
        ? `${rated} of ${squad.length} players carry a published StatsHub rating; the rest use the engine baseline.`
        : 'StatsHub lists the squad without player ratings, so the engine baseline is used and the club\'s form carries its strength.'
      : 'StatsHub listed no squad for this side.',
  };
}

/** StatsHub's unavailability list in the shape the squad builder reads. */
export function newsFromTeamNews(rows, { club = '', asOf = null } = {}) {
  const unavailable = [];
  const doubtful = [];
  const list = Array.isArray(rows) ? rows : [];
  for (const row of list) {
    if (!row?.name) continue;
    if (row.status === 'Doubtful') {
      doubtful.push({ name: row.name, status: 'doubtful', reason: row.reason || '' });
      continue;
    }
    unavailable.push({
      name: row.name,
      status: row.status === 'Suspended' || row.kind === 'suspension' ? 'suspended' : 'out',
      reason: row.reason || (row.kind === 'suspension' ? 'suspended' : 'injured'),
    });
  }
  return {
    known: list.length > 0,
    teamId: null,
    asOf,
    unavailable,
    doubtful,
    note: list.length
      ? `Live from StatsHub for ${club || 'this club'}.`
      : `StatsHub lists nobody unavailable for ${club || 'this club'}.`,
  };
}

/**
 * Fetch this fixture's record from StatsHub for one prediction run.
 *
 * Returns `{ live: true, home: { matches, teamNews }, away: {...}, ... }` when
 * both sides' recent matches came back, and `{ live: false, reason }` otherwise
 * so the caller can fall back and say why.
 */
export async function liveSimSnapshot({
  home,
  away,
  date = '',
  key = '',
  homeNames = [],
  awayNames = [],
  statshubId = null,
} = {}) {
  if (!home || !away) return { live: false, reason: 'both sides are needed to look a fixture up.' };

  let resolved = { id: null, via: null };
  try {
    resolved = await resolveEventId({ home, away, date, key, homeNames, awayNames, statshubId });
  } catch (error) {
    return { live: false, reason: `StatsHub fixtures could not be listed: ${error.message}` };
  }
  if (!resolved.id) {
    return { live: false, reason: `StatsHub has no fixture for ${home} v ${away}${date ? ` on ${date}` : ''}.` };
  }

  let payload = null;
  try {
    // `fresh` skips every in-memory copy: the run is fed what the site says now.
    payload = await getStatshubMatch(resolved.id, { core: true, fresh: true, interactive: true });
  } catch (error) {
    return { live: false, eventId: resolved.id, reason: `StatsHub event ${resolved.id} could not be read: ${error.message}` };
  }
  if (!payload) {
    return { live: false, eventId: resolved.id, reason: `StatsHub event ${resolved.id} did not answer.` };
  }

  const homeMatches = payload.form?.home?.matches || [];
  const awayMatches = payload.form?.away?.matches || [];
  if (!homeMatches.length || !awayMatches.length) {
    return {
      live: false,
      eventId: resolved.id,
      reason: `StatsHub returned no recent form for ${!homeMatches.length ? home : away}.`,
    };
  }

  const asOf = new Date().toISOString();
  const homeSquad = squadFor(payload, 'home');
  const awaySquad = squadFor(payload, 'away');
  return {
    live: true,
    eventId: resolved.id,
    resolvedVia: resolved.via,
    asOf,
    source: 'api.statshub.com — fetched for this run',
    league: payload.competition?.name || '',
    status: payload.status || null,
    coverage: payload.availability || null,
    // `squad` is the fallback for a club the profile export does not hold.
    home: { matches: homeMatches, teamNews: payload.teamNews?.home || [], squad: homeSquad.squad, squadNote: homeSquad.note },
    away: { matches: awayMatches, teamNews: payload.teamNews?.away || [], squad: awaySquad.squad, squadNote: awaySquad.note },
  };
}
