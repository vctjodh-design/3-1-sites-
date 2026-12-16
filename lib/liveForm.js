/**
 * The last-7 window, fetched from StatsHub instead of read from the stored
 * record.
 *
 * The record only holds the matches that were processed into it, so a side
 * that was never ingested has no window at all and its picks come back
 * unchecked. The site has the window for every side it lists, with each match's
 * own stat line and the opponent's beside it:
 *
 *   /api/team/{id}/performance?limit=25   the last 25 matches, score, both
 *                                         sides' statistics
 *
 * One call per side is enough to check every market: goals come from the score,
 * and corners, shots on target, total shots and tackles are the side's own
 * column plus the opponent's, so a total is read the same way the stored record
 * reads it.
 *
 * The form line carries the full-time score only, and the half-time markets
 * need the score at the break. The date's own event feed does carry it:
 *
 *   /api/event/by-date?startOfDay=&endOfDay=   every fixture that day, each
 *                                              with period1Home / period1Away
 *
 * so the dates of the window matches are fetched once, and every event's
 * half-time score is kept by event id. It is the cheapest source measured: one
 * call per date (about 1.9 s and 2 MB) covers the whole day, where asking for
 * one event at a time costs about 0.53 s and one request each.
 *
 * Nothing here guesses a side. A fixture whose two names cannot be matched to
 * the date's StatsHub events is reported as unmatched, and its picks stay
 * unchecked. Responses are cached on disk, so a board rebuild does not ask the
 * site again.
 */
import fs from 'node:fs';

import { getStatshubEvents, nameScore } from './statshub.js';
import { fetchJson, fetchJsonBatch } from './statshubHttp.js';

const CACHE_FILE = 'data/live-form.json';
const TTL = 6 * 60 * 60 * 1000;
const MIN_NAME_SCORE = 0.62;
const LIMIT = 25;

// The cache layout. A file written before the match ids and half-time scores
// were kept cannot answer the half-time markets, so it is dropped once.
const CACHE_FORMAT = 2;

// A played match never changes its half-time score, so the day's events are
// kept far longer than the form line. This is what keeps the cost one-time.
const HALF_TTL = 30 * 24 * 60 * 60 * 1000;
const DAY = 24 * 60 * 60;
const DAY_PAD = 14 * 60 * 60;
// Eight days of events is about 16 MB through the bridge, well under its
// buffer, and a fraction of the spawns a day-by-day walk would need.
const HALF_CHUNK = 8;

// Each stored total the check reads, and the site's own column for it.
const STAT_FIELDS = {
  corners: 'cornerKicks',
  shots_on_target: 'shotsOnGoal',
  shots: 'totalShotsOnGoal',
  tackles: 'totalTackle',
};

let cache = null;

function loadCache() {
  if (cache) return cache;
  try {
    cache = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
  } catch {
    cache = null;
  }
  if (!cache || cache.format !== CACHE_FORMAT) cache = { format: CACHE_FORMAT, teams: {}, links: {}, halves: {}, halfDates: {} };
  cache.teams = cache.teams || {};
  cache.links = cache.links || {};
  cache.halves = cache.halves || {};
  cache.halfDates = cache.halfDates || {};
  return cache;
}

function saveCache() {
  try {
    fs.mkdirSync('data', { recursive: true });
    fs.writeFileSync(CACHE_FILE, JSON.stringify(cache));
  } catch (error) {
    console.error(`[live-form] could not write ${CACHE_FILE}: ${error.message}`);
  }
}

const num = (value) => {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};

/** The match's date as YYYY-MM-DD, from the kickoff timestamp. */
function dateOf(ts) {
  const seconds = num(ts);
  if (!seconds) return null;
  return new Date(seconds * 1000).toISOString().slice(0, 10);
}

/** One side's match, seen from one team, with the match's stat totals. */
function entryFrom(row, teamId) {
  const event = row.event || {};
  const score = event.score || {};
  const isHome = Number(row.homeTeam?.id) === Number(teamId);
  const gf = num(isHome ? score.home : score.away);
  const ga = num(isHome ? score.away : score.home);
  const own = row.statistics || {};
  const other = row.opponentStatistics || {};
  const totals = { goals: gf == null || ga == null ? null : gf + ga };
  for (const [id, field] of Object.entries(STAT_FIELDS)) {
    const mine = num(own[field]);
    const theirs = num(other[field]);
    totals[id] = mine == null || theirs == null ? null : mine + theirs;
  }
  return {
    // The site's own match id, so the half-time score of this match can be
    // found in the date's event feed.
    id: event.id == null ? null : Number(event.id),
    date: dateOf(event.timeStartTimestamp),
    isHome,
    opponent: (isHome ? row.awayTeam : row.homeTeam)?.shortname
      || (isHome ? row.awayTeam : row.homeTeam)?.name
      || '',
    venue: isHome ? 'home' : 'away',
    goalsFor: gf,
    goalsAgainst: ga,
    // The form line carries the full-time score only. The half-time score is
    // put on from the date's event feed by windowFor, or from the record's own
    // facts by formBefore when the site has no date for it.
    htFor: null,
    htAgainst: null,
    totals,
    source: 'site',
  };
}

/** The side's window as the site lists it: oldest first, seven at most. */
function rawWindow(teamId, fixtureDate) {
  const cached = loadCache().teams[String(teamId)];
  if (!cached || !Array.isArray(cached.matches)) return [];
  return cached.matches
    .filter((entry) => entry.date && entry.date < fixtureDate)
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
    .slice(-7);
}

/** One match's half-time score from the date feed, as [home, away]. */
function halfTimeOf(entry) {
  if (entry.id == null) return null;
  const pair = loadCache().halves[String(entry.id)];
  return Array.isArray(pair) && pair.length === 2 ? pair : null;
}

/** The window as the check expects it, with each match's half-time score on it. */
function windowFor(teamId, fixtureDate) {
  return rawWindow(teamId, fixtureDate).map((entry) => {
    if (entry.htFor != null && entry.htAgainst != null) return entry;
    const half = halfTimeOf(entry);
    if (!half) return entry;
    const home = entry.isHome !== false;
    return { ...entry, htFor: home ? half[0] : half[1], htAgainst: home ? half[1] : half[0] };
  });
}

/** The date's event feed URL, the same day window the fixture feed uses. */
function dayUrl(dateKey) {
  const [year, month, day] = String(dateKey).split('-').map(Number);
  if (!year || !month || !day) return null;
  const start = Date.UTC(year, month - 1, day) / 1000;
  return `https://api.statshub.com/api/event/by-date?startOfDay=${start - DAY_PAD}&endOfDay=${start + DAY + DAY_PAD}`;
}

/**
 * Keep the half-time score of every event on the given dates.
 *
 * Only dates whose copy is older than HALF_TTL are asked for, so a board on a
 * nearby date reuses what this one fetched. Returns what it cost, so the board
 * can print the time and the number of calls.
 */
async function warmHalfTimes(dates, { fresh = false } = {}) {
  const started = Date.now();
  const store = loadCache();
  const wanted = dates.filter((dateKey) => {
    if (!dateKey) return false;
    if (fresh) return true;
    const at = store.halfDates[dateKey];
    return !at || Date.now() - new Date(at).getTime() > HALF_TTL;
  });
  const result = { dates: dates.length, cached: dates.length - wanted.length, fetched: 0, failed: 0, matches: 0, ms: 0 };

  for (let i = 0; i < wanted.length; i += HALF_CHUNK) {
    const chunk = wanted.slice(i, i + HALF_CHUNK).filter(Boolean);
    const urls = chunk.map((dateKey) => ({ dateKey, url: dayUrl(dateKey) })).filter((row) => row.url);
    if (!urls.length) continue;
    let payloads = null;
    try {
      payloads = await fetchJsonBatch(urls.map((row) => row.url), { ttl: 0, timeoutSeconds: 60 });
    } catch (error) {
      console.error(`[live-form] half-time feeds: ${error.message}`);
      result.failed += urls.length;
      continue;
    }
    for (const { dateKey, url } of urls) {
      const payload = payloads.get(url);
      const rows = Array.isArray(payload?.data) ? payload.data : [];
      if (!rows.length) {
        result.failed += 1;
        continue;
      }
      for (const row of rows) {
        const event = row?.events;
        const id = event?.id == null ? null : String(event.id);
        const home = Number(event?.period1Home);
        const away = Number(event?.period1Away);
        if (!id || !Number.isFinite(home) || !Number.isFinite(away)) continue;
        store.halves[id] = [home, away];
      }
      store.halfDates[dateKey] = new Date().toISOString();
      result.fetched += 1;
    }
  }

  result.matches = Object.keys(store.halves).length;
  result.ms = Date.now() - started;
  if (result.fetched) saveCache();
  return result;
}

function scoreName(name, candidates) {
  let best = 0;
  for (const candidate of candidates) {
    if (!candidate) continue;
    const score = nameScore(name, candidate);
    if (score > best) best = score;
  }
  return best;
}

/** The date's event that is this fixture, by both sides' names. */
function findEvent(events, home, away) {
  let best = null;
  for (const event of events || []) {
    const homeHit = scoreName(home, [event.homeTeam?.name, event.homeTeam?.shortname, event.homeTeam?.shortName]);
    const awayHit = scoreName(away, [event.awayTeam?.name, event.awayTeam?.shortname, event.awayTeam?.shortName]);
    const score = Math.min(homeHit, awayHit);
    if (score < MIN_NAME_SCORE) continue;
    if (!best || score > best.score) best = { event, score };
  }
  return best?.event || null;
}

async function fetchTeam(teamId, fresh) {
  const key = String(teamId);
  const cached = loadCache().teams[key];
  if (!fresh && cached && Date.now() - new Date(cached.fetchedAt).getTime() < TTL) return cached;
  const url = `https://www.statshub.com/api/team/${teamId}/performance?limit=${LIMIT}&location=both`;
  let payload = null;
  try {
    payload = await fetchJson(url, { ttl: 0, timeoutSeconds: 25 });
  } catch (error) {
    console.error(`[live-form] team ${teamId}: ${error.message}`);
    return cached || null;
  }
  const rows = Array.isArray(payload?.data) ? payload.data : [];
  const matches = rows
    .map((row) => entryFrom(row, teamId))
    .filter((entry) => entry.date && entry.goalsFor != null && entry.goalsAgainst != null);
  const record = { fetchedAt: new Date().toISOString(), matches };
  loadCache().teams[key] = record;
  return record;
}

/**
 * Fill the window for one date's fixtures from the site.
 *
 * `fixtures` is `[{ key, home, away }]`. Every side is fetched at most once per
 * run, and only when its cached copy is older than the TTL or `fresh` is set.
 * Returns what happened, so the board can say how many fixtures the site could
 * and could not resolve instead of quietly leaving them unchecked.
 */
export async function warmLiveForm(date, fixtures, { fresh = false, halves = true } = {}) {
  const result = { date, resolved: 0, unmatched: [], teams: 0, failed: 0 };
  if (!Array.isArray(fixtures) || !fixtures.length) return result;
  let events = [];
  try {
    events = await getStatshubEvents(date);
  } catch (error) {
    console.error(`[live-form] fixtures for ${date}: ${error.message}`);
    result.error = error.message;
    return result;
  }

  const ids = new Set();
  const plan = [];
  for (const fixture of fixtures) {
    const event = findEvent(events, fixture.home, fixture.away);
    if (!event?.homeTeam?.id || !event?.awayTeam?.id) {
      result.unmatched.push(fixture.key || `${fixture.home} v ${fixture.away}`);
      continue;
    }
    plan.push({
      key: fixture.key || `${date}|${fixture.home} v ${fixture.away}`,
      home: fixture.home,
      away: fixture.away,
      homeId: event.homeTeam.id,
      awayId: event.awayTeam.id,
    });
    ids.add(String(event.homeTeam.id));
    ids.add(String(event.awayTeam.id));
  }

  const wanted = [...ids].filter((id) => {
    const cached = loadCache().teams[id];
    return fresh || !cached || Date.now() - new Date(cached.fetchedAt).getTime() >= TTL;
  });
  result.teams = wanted.length;

  // The site is asked for a few sides at a time: a date can carry eighty sides,
  // and a burst of that size is how a rate limit starts.
  const queue = [...wanted];
  const workers = Array.from({ length: Math.min(4, queue.length) }, async () => {
    while (queue.length) {
      const id = queue.shift();
      const record = await fetchTeam(id, fresh);
      if (!record) result.failed += 1;
    }
  });
  await Promise.all(workers);

  // The half-time score is not on the form line, so the dates of the window
  // matches are read from the day feed. Only the dates that still lack a score
  // are asked for, and a played match's break score never changes, so this cost
  // is paid once. A fixture with no window at all is skipped.
  const halvesNeeded = new Set();
  const windows = [];
  for (const row of plan) {
    const home = rawWindow(row.homeId, date);
    const away = rawWindow(row.awayId, date);
    windows.push({ row, home, away });
    if (!home.length || !away.length) continue;
    for (const entry of [...home, ...away]) {
      if (entry.htFor == null && entry.id != null) halvesNeeded.add(entry.date);
    }
  }
  result.halves = halves
    ? await warmHalfTimes([...halvesNeeded], { fresh })
    : { skipped: true, dates: halvesNeeded.size };

  for (const { row, home, away } of windows) {
    if (!home.length || !away.length) {
      result.unmatched.push(row.key);
      continue;
    }
    loadCache().links[`${date}|${row.key}`] = {
      fetchedAt: new Date().toISOString(),
      home: row.home,
      away: row.away,
      homeId: row.homeId,
      awayId: row.awayId,
    };
    result.resolved += 1;
  }
  saveCache();
  return result;
}

/**
 * The windows the site gave for this date, as a map of team name to entries, so
 * the last-7 check can read them beside the stored record. Only fixtures the
 * site resolved for this date are in the map.
 */
export function liveWindowsFor(date) {
  const windows = new Map();
  const store = loadCache();
  const prefix = `${date}|`;
  for (const [key, link] of Object.entries(store.links)) {
    if (!key.startsWith(prefix)) continue;
    const home = windowFor(link.homeId, date);
    const away = windowFor(link.awayId, date);
    if (home?.length) windows.set(link.home, home);
    if (away?.length) windows.set(link.away, away);
  }
  return windows;
}
