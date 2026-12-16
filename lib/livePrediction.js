/**
 * Live pre-match feature block for a fixture the corpus has not processed yet.
 *
 * Every value is tagged with the source that produced it, so the Prediction tab
 * can show a per-input table instead of quietly filling gaps. Sources:
 *
 *   BetExplorer  the fixture's recorded 1X2 prices, current table, H2H
 *   StatsHub     squads and season comparison averages (line-ups refused for
 *                unplayed fixtures)
 *   FotMob       probable XI, bench, injuries/suspensions, formation, coach
 *   Corpus DB    both sides' last five stored matches, column by column
 *
 * Only the last of those reaches a model, and only as stored columns. The rest
 * feed the panels beside the numbers (extra markets, line-ups, comparison
 * averages). Nothing is imputed: a value the database does not hold is reported
 * as missing.
 */
import D from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeRatings } from './ratings.js';
import { similarity } from './teamNames.js';
import { fetchText } from './statshubHttp.js';
import { scoreFixture } from './pipeline.js';
import { loadRecords, recordFor, describeRecord } from './rawRecord.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DB_FILE = process.env.HISTORY_SQLITE_FILE || path.join(HERE, '..', 'data', 'history.sqlite');
const ARTIFACT = path.join(HERE, '..', 'data', 'predict-model.json');

const DAY = 86_400_000; // milliseconds for date maths
const DAY_SECONDS = 86_400; // seconds for kickoff windows
const SHRINK_STARTS = 6;
const SHRINK_POINTS = 1.35;
const POINTS = { 1: [3, 0], X: [1, 1], 2: [0, 3] };

let db = null;
let artifactCache = null;
let artifactMtime = 0;

function handle() {
  if (!db) db = new D(DB_FILE, { readonly: true });
  return db;
}

function artifact() {
  const stat = fs.statSync(ARTIFACT);
  if (!artifactCache || stat.mtimeMs !== artifactMtime) {
    artifactCache = JSON.parse(fs.readFileSync(ARTIFACT, 'utf8'));
    artifactMtime = stat.mtimeMs;
  }
  return artifactCache;
}

function normalize(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/**
 * BetExplorer's live table row for one club. Names differ across sources, so
 * match on similarity and only accept a confident hit.
 */
function standingsRow(standings, team) {
  const rows = standings?.rows || standings?.table || [];
  const wanted = normalize(team);
  if (!wanted) return null;
  let best = null;
  let score = 0;
  for (const row of rows) {
    const name = normalize(row.team || row.name);
    const current =
      name === wanted ? 1 : name.startsWith(wanted) || wanted.startsWith(name) ? 0.9 : similarity(name, wanted);
    if (current > score) {
      score = current;
      best = row;
    }
  }
  if (!best || score < 0.72) return null;
  const num = (value) => {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  };
  return {
    rank: num(best.rank),
    played: num(best.played),
    points: num(best.points),
    goalDifference: num(best.goalDifference),
    goalsFor: num(best.goalsFor),
    goalsAgainst: num(best.goalsAgainst),
    wins: num(best.wins),
    draws: num(best.draws),
    losses: num(best.losses),
    form: Array.isArray(best.form) ? best.form : null,
  };
}

function daysBetween(later, earlier) {
  const a = Date.parse(`${later}T00:00:00Z`);
  const b = Date.parse(`${earlier}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.round((a - b) / DAY);
}

function formPoints(form) {
  if (!Array.isArray(form)) return null;
  let pts = 0;
  for (const entry of form) {
    const value = String(entry || '').toLowerCase();
    pts += value === 'w' ? 3 : value === 'd' ? 1 : 0;
  }
  return pts;
}

function parseArray(text) {
  try {
    const value = JSON.parse(text || '[]');
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

/* ---------------- corpus rows ---------------- */

function teamRows(home, away, date) {
  const rows = handle()
    .prepare(
      `SELECT key, date, time, league, country, home, away,
              home_score AS homeScore, away_score AS awayScore, outcome
         FROM matches
        WHERE date < ? AND (home IN (?, ?) OR away IN (?, ?))
        ORDER BY date, time, key`,
    )
    .all(date, home, away, home, away);
  if (rows.length >= 2) return rows;

  return handle()
    .prepare(
      `SELECT key, date, time, league, country, home, away,
              home_score AS homeScore, away_score AS awayScore, outcome
         FROM matches
        WHERE date < ?
          AND (lower(home) LIKE lower(?) OR lower(home) LIKE lower(?)
               OR lower(away) LIKE lower(?) OR lower(away) LIKE lower(?))
        ORDER BY date, time, key`,
    )
    .all(date, `%${home}%`, `%${away}%`, `%${home}%`, `%${away}%`);
}

/**
 * BetExplorer and the corpus disagree on some club names ("Jong AZ Alkmaar" vs
 * "Jong AZ"), so resolve each side against the names actually stored before
 * querying history. Without this the away side silently loses every stat.
 */
function resolveTeam(name, date) {
  const rows = handle()
    .prepare(
      `SELECT team, COUNT(*) AS n FROM (
         SELECT home AS team FROM matches WHERE date >= ? AND date < ?
         UNION ALL
         SELECT away AS team FROM matches WHERE date >= ? AND date < ?
       ) GROUP BY team ORDER BY n DESC`,
    )
    .all(shiftDate(date, -1200), date, shiftDate(date, -1200), date);
  let best = null;
  let bestScore = 0;
  for (const row of rows) {
    const score = similarity(row.team, name);
    if (score > bestScore) {
      bestScore = score;
      best = row.team;
    }
  }
  const target = normalize(name);
  for (const row of rows) {
    const candidate = normalize(row.team);
    if (!candidate || !target) continue;
    // "Jong AZ Alkmaar" against "Jong AZ": one name contains the other.
    if (candidate.startsWith(target) || target.startsWith(candidate)) {
      const score = 0.9;
      if (score > bestScore) {
        bestScore = score;
        best = row.team;
      }
    }
  }
  return bestScore >= 0.72 ? { name: best, similarity: bestScore } : { name, similarity: bestScore };
}

function shiftDate(date, days) {
  const stamp = Date.parse(`${date}T00:00:00Z`);
  if (!Number.isFinite(stamp)) return date;
  return new Date(stamp + days * DAY).toISOString().slice(0, 10);
}

function resolveLeague(match, home, away, date) {
  const rows = handle()
    .prepare(
      `SELECT league, COUNT(*) AS n FROM matches
        WHERE date >= ? AND date < ? AND (home IN (?, ?) OR away IN (?, ?))
        GROUP BY league ORDER BY n DESC`,
    )
    .all(shiftDate(date, -400), date, home, away, home, away);
  if (!rows.length) return match.league || '';
  const wanted = normalize(match.league || '');
  const byName = rows.find((row) => normalize(row.league) === wanted || normalize(row.league).startsWith(wanted.replace(/\s\d{4}\/\d{4}$/, '')));
  return (byName || rows[0]).league;
}

function leagueRows(league, date) {
  if (!league) return [];
  return handle()
    .prepare(
      `SELECT key, date, time, league, country, home, away,
              home_score AS homeScore, away_score AS awayScore, outcome
         FROM matches
        WHERE league = ? AND date < ?
        ORDER BY date, time, key`,
    )
    .all(league, date);
}

function seasonTable(rows, team) {
  let played = 0;
  let wins = 0;
  let draws = 0;
  let losses = 0;
  let gf = 0;
  let ga = 0;
  let homePlayed = 0;
  let homeWins = 0;
  let homeDraws = 0;
  let homeLosses = 0;
  let homeGf = 0;
  let homeGa = 0;
  let awayPlayed = 0;
  let awayWins = 0;
  let awayDraws = 0;
  let awayLosses = 0;
  let awayGf = 0;
  let awayGa = 0;

  for (const row of rows) {
    const isHome = row.home === team;
    const isAway = row.away === team;
    if (!isHome && !isAway) continue;
    const scored = Number(isHome ? row.homeScore : row.awayScore);
    const conceded = Number(isHome ? row.awayScore : row.homeScore);
    if (!Number.isFinite(scored) || !Number.isFinite(conceded)) continue;
    played += 1;
    gf += scored;
    ga += conceded;
    const result = scored > conceded ? 'w' : scored === conceded ? 'd' : 'l';
    if (result === 'w') wins += 1;
    else if (result === 'd') draws += 1;
    else losses += 1;

    if (isHome) {
      homePlayed += 1;
      homeGf += scored;
      homeGa += conceded;
      if (result === 'w') homeWins += 1;
      else if (result === 'd') homeDraws += 1;
      else homeLosses += 1;
    } else {
      awayPlayed += 1;
      awayGf += scored;
      awayGa += conceded;
      if (result === 'w') awayWins += 1;
      else if (result === 'd') awayDraws += 1;
      else awayLosses += 1;
    }
  }

  return {
    played, wins, draws, losses, gf, ga, gd: gf - ga, points: wins * 3 + draws,
    home: { played: homePlayed, wins: homeWins, draws: homeDraws, losses: homeLosses, gf: homeGf, ga: homeGa },
    away: { played: awayPlayed, wins: awayWins, draws: awayDraws, losses: awayLosses, gf: awayGf, ga: awayGa },
  };
}

function leagueTable(rows) {
  const teams = new Set();
  for (const row of rows) {
    teams.add(row.home);
    teams.add(row.away);
  }
  return [...teams]
    .map((team) => ({ team, ...seasonTable(rows, team) }))
    .sort((a, b) => b.points - a.points || b.gd - a.gd || b.gf - a.gf || a.team.localeCompare(b.team))
    .map((entry, index) => ({ ...entry, rank: index + 1 }));
}

function h2hOf(rows, home, away) {
  const meetings = rows.filter(
    (row) => (row.home === home && row.away === away) || (row.home === away && row.away === home),
  );
  let homeWins = 0;
  let draws = 0;
  let awayWins = 0;
  let goalsHome = 0;
  let goalsAway = 0;
  let atHome = 0;
  let atHomeWins = 0;
  let atHomeDraws = 0;
  let atHomeLosses = 0;
  let atAway = 0;
  let atAwayWins = 0;
  let atAwayDraws = 0;
  let atAwayLosses = 0;

  for (const row of meetings) {
    const hs = Number(row.homeScore);
    const as = Number(row.awayScore);
    if (!Number.isFinite(hs) || !Number.isFinite(as)) continue;
    const homeTeam = row.home === home;
    const scored = homeTeam ? hs : as;
    const conceded = homeTeam ? as : hs;
    goalsHome += scored;
    goalsAway += conceded;
    if (scored > conceded) {
      homeWins += 1;
    } else if (scored === conceded) {
      draws += 1;
    } else {
      awayWins += 1;
    }
    if (homeTeam) {
      atHome += 1;
      if (scored > conceded) atHomeWins += 1;
      else if (scored === conceded) atHomeDraws += 1;
      else atHomeLosses += 1;
    } else {
      atAway += 1;
      if (scored > conceded) atAwayWins += 1;
      else if (scored === conceded) atAwayDraws += 1;
      else atAwayLosses += 1;
    }
  }

  return {
    mp: meetings.length,
    diff: homeWins - awayWins,
    homeWins, draws, awayWins, goalsHome, goalsAway,
    atHome, atHomeWins, atHomeDraws, atHomeLosses,
    atAway, atAwayWins, atAwayDraws, atAwayLosses,
  };
}

/* ---------------- prices ---------------- */

function bookPrices(detail) {
  const boards = [detail?.odds, detail?.prematch?.['1x2']];
  for (const board of boards) {
    const books = board?.lines?.flatMap((line) => line.rows || []) || [];
    const rows = [];
    for (const book of books) {
      const odds = (book.odds || []).map((entry) => Number(entry && typeof entry === 'object' ? entry.value : entry));
      if (odds.length !== 3 || !odds.every((o) => Number.isFinite(o) && o > 1)) continue;
      const raw = 1 / odds[0] + 1 / odds[1] + 1 / odds[2];
      rows.push({ bookmaker: book.bookmaker, odds, overround: raw - 1, probs: odds.map((o) => (1 / o) / raw) });
    }
    if (rows.length) {
      const mean = [0, 0, 0];
      for (const row of rows) for (let i = 0; i < 3; i += 1) mean[i] += row.probs[i];
      for (let i = 0; i < 3; i += 1) mean[i] /= rows.length;
      // The ladder is fitted on the Pinnacle closing line, so live scoring uses
      // Pinnacle's de-vigged row when the board has it and the consensus only
      // as a labelled fallback.
      const pinnacle = rows.find((row) => /pinnacle/i.test(String(row.bookmaker || '')));
      return { books: rows, probs: pinnacle ? pinnacle.probs : mean, consensus: mean, pinnacle: Boolean(pinnacle) };
    }
  }
  return null;
}

/**
 * The fixture's own recorded 1X2 prices, exactly as the page lists them. They
 * are copied into the input; nothing de-vigs them.
 */
function rawPriceOf(detail) {
  const candidates = [detail?.match?.odds, detail?.odds];
  for (const candidate of candidates) {
    if (!Array.isArray(candidate) || candidate.length !== 3) continue;
    const odds = candidate.map((entry) => Number(entry && typeof entry === 'object' ? entry.value : entry));
    if (odds.every((value) => Number.isFinite(value) && value > 1)) return odds;
  }
  return null;
}

function lineSummary(board, target) {
  const lines = (board?.lines || []).filter((line) => (line.rows || []).length);
  if (!lines.length) return null;
  // The main line, not the first one the page lists (0.5 is not the total).
  const best = lines.reduce((choice, line) => {
    const distance = Math.abs(Number(line.line) - target);
    const bestDistance = Math.abs(Number(choice.line) - target);
    return distance < bestDistance ? line : choice;
  }, lines[0]);
  const rows = best.rows || [];
  if (!rows.length) return null;
  const odds = (rows[0].odds || []).map((entry) => Number(entry && typeof entry === 'object' ? entry.value : entry));
  return { line: best.line, odds, books: rows.length };
}

/* ---------------- FotMob ---------------- */

/**
 * Player block from StatsHub alone.
 *
 * Its player-performance feed carries ~20 recent matches with per-player
 * minutes and ratings; an XI is every player who played at least 45 minutes in
 * that match. Team news carries the current injury/suspension list. Continuity
 * is the observed overlap of consecutive XIs scaled by who is available.
 */
function statshubLineup(detail, side, date) {
  const matrix = detail?.statshub?.matrices?.[side];
  if (!matrix?.matches?.length) return null;

  const news = detail?.statshub?.teamNews?.[side] || [];
  const outIds = new Set(
    news.filter((item) => item.tone !== 'doubt' && item.id).map((item) => Number(item.id)),
  );
  const minutesFor = (player, matchId) => Number(player?.stats?.[matchId]?.minutesPlayed) || 0;
  const ratingFor = (player, matchId) => {
    const value = Number(player?.stats?.[matchId]?.rating);
    return Number.isFinite(value) ? value : null;
  };

  const recent = matrix.matches
    .filter((m) => m.kickoff && new Date(m.kickoff * 1000).toISOString().slice(0, 10) < date)
    .slice(0, 10);
  const xis = recent
    .map((m) => ({
      match: m,
      day: new Date(m.kickoff * 1000).toISOString().slice(0, 10),
      xi: matrix.players
        .filter((player) => minutesFor(player, m.id) >= 45)
        .map((player) => ({ id: player.id, name: player.name, rating: ratingFor(player, m.id) })),
    }))
    .filter((entry) => entry.xi.length >= 7);
  if (!xis.length) return null;

  const latest = xis[0];
  const announced = detail?.statshub?.lineups?.[side]?.starters || [];
  const announcedIds = announced
    .map((player) => Number(player.id))
    .filter((id) => Number.isFinite(id));
  const expected = announcedIds.length >= 7
    ? announcedIds
        .filter((id) => !outIds.has(id))
        .map((id) => {
          const known = latest.xi.find((player) => Number(player.id) === id);
          const anywhere = matrix.players.find((player) => Number(player.id) === id);
          return {
            id,
            name: known?.name || anywhere?.name || '',
            rating: known?.rating ?? ratingFor(anywhere, latest.match.id),
          };
        })
    : latest.xi.filter((player) => !outIds.has(Number(player.id)));
  const overlaps = [];
  if (announcedIds.length >= 7) {
    // A published XI: continuity is how many of the previous XI it retains.
    const previous = xis[1]?.xi || latest.xi;
    if (previous.length) {
      const ids = new Set(expected.map((player) => player.id));
      overlaps.push(previous.filter((player) => ids.has(Number(player.id))).length / previous.length);
    }
  } else {
    for (let index = 0; index < xis.length - 1; index += 1) {
      const previous = xis[index + 1].xi;
      const ids = new Set(xis[index].xi.map((player) => player.id));
      if (previous.length) {
        overlaps.push(previous.filter((player) => ids.has(player.id)).length / previous.length);
      }
    }
  }
  const observed = overlaps.length ? overlaps.reduce((a, b) => a + b, 0) / overlaps.length : null;
  const availability = latest.xi.length ? expected.length / latest.xi.length : null;
  const continuity = observed != null && availability != null ? observed * availability : null;
  const changes = continuity != null ? Math.max(0, 11 - Math.round(continuity * 11)) : null;

  const kickoffMs = Date.parse(`${date}T00:00:00Z`);
  const starts14 = expected.reduce((total, player) => {
    const appearances = xis.filter((entry) => {
      const played = entry.match.kickoff * 1000;
      return kickoffMs >= played && kickoffMs - played <= 14 * DAY;
    });
    return total + appearances.filter((entry) => entry.xi.some((p) => p.id === player.id)).length;
  }, 0);

  const ratings = expected.map((player) => player.rating).filter((value) => Number.isFinite(value));
  const ratingMean = ratings.length ? ratings.reduce((a, b) => a + b, 0) / ratings.length : null;

  return {
    continuity: continuity != null ? Number(continuity.toFixed(4)) : null,
    changes,
    absent: latest.xi.length - expected.length,
    unavailable: news.filter((item) => item.tone === 'out' || item.tone === 'suspended').length,
    starts14,
    // Ratings live on a 4-10 scale; the model's strength column is a shrunk
    // points-per-start around 1.35, so 6.5 maps to that league average.
    strength: ratingMean != null ? Number((1.35 + (ratingMean - 6.5) * 0.2).toFixed(4)) : null,
    ratingMean: ratingMean != null ? Number(ratingMean.toFixed(2)) : null,
    observedContinuity: observed != null ? Number(observed.toFixed(4)) : null,
    xiMatches: xis.slice(0, 3).map((entry) => entry.day),
    announced: announcedIds.length >= 7,
    formation: detail?.statshub?.lineups?.[side]?.formation || null,
    injuries: news,
    players: expected.length,
    hasHistory: xis.length > 1,
  };
}

/* ---------------- scoring ---------------- */

function formationShape(value) {
  const parts = String(value || '')
    .split('-')
    .map((part) => Number(part))
    .filter((part) => Number.isFinite(part));
  if (parts.length < 3) return { back: null, mid: null, fwd: null };
  return {
    back: parts[0],
    mid: parts.slice(1, -1).reduce((sum, part) => sum + part, 0),
    fwd: parts[parts.length - 1],
  };
}


/* ---------------- BetExplorer league results ---------------- */

const RESULTS_TTL = 5 * 60 * 1000;
const resultsCache = new Map();

function decodeEntities(value) {
  return value
    .replace(/&amp;/g, '&')
    .replace(/&#039;|&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&nbsp;/g, ' ');
}

function resultsUrlFor(matchUrl) {
  try {
    const url = new URL(matchUrl);
    const parts = url.pathname.split('/').filter(Boolean);
    if (parts.length < 4 || parts[0] !== 'football') return null;
    return `${url.origin}/${parts.slice(0, 3).join('/')}/results/`;
  } catch {
    return null;
  }
}

/** Every played fixture the site lists for this competition, with dates. */
export async function leagueResults(matchUrl, fixtureDate, options = {}) {
  const url = resultsUrlFor(matchUrl);
  if (!url) return [];
  const cached = resultsCache.get(url);
  if (cached && Date.now() - cached.timestamp < RESULTS_TTL) return cached.rows;

  let html;
  try {
    html = await fetchText(url, { interactive: options.interactive !== false, referer: matchUrl });
  } catch (error) {
    console.error(`[results] ${url}: ${error.message}`);
    return cached?.rows || [];
  }

  const rows = [];
  const trRe = /<tr\b[^>]*>([\s\S]*?)<\/tr>/g;
  let match;
  while ((match = trRe.exec(html))) {
    const tr = match[1];
    if (!tr.includes('class="in-match"')) continue;
    const link = /<a[^>]*class="in-match"[^>]*>([\s\S]*?)<\/a>/.exec(tr);
    if (!link) continue;
    const text = decodeEntities(link[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
    const [home, away] = text.split(' - ').map((part) => part.trim());
    if (!home || !away) continue;
    const score = /<td class="h-text-center">[\s\S]*?>(\d+)\s*:\s*(\d+)</.exec(tr);
    const date = /h-text-no-wrap">(\d{2})\.(\d{2})\.</.exec(tr);
    if (!date) continue;
    let year = Number(fixtureDate.slice(0, 4));
    let iso = `${year}-${date[2]}-${date[1]}`;
    if (iso > fixtureDate) iso = `${year - 1}-${date[2]}-${date[1]}`;
    rows.push({
      date: iso,
      home,
      away,
      homeGoals: score ? Number(score[1]) : null,
      awayGoals: score ? Number(score[2]) : null,
    });
  }

  rows.sort((a, b) => a.date.localeCompare(b.date));
  resultsCache.set(url, { rows, timestamp: Date.now() });
  if (resultsCache.size > 30) resultsCache.delete(resultsCache.keys().next().value);
  return rows;
}

function sameTeam(a, b) {
  const clean = (value) =>
    String(value || '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9 ]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  const left = clean(a);
  const right = clean(b);
  if (!left || !right) return false;
  if (left === right) return true;
  return left.includes(right) || right.includes(left);
}

/** Rest, congestion, venue and rolling form for one side from the site's results. */
export function siteSummary(rows, team, fixtureDate, venue) {
  const played = rows
    .filter((row) => sameTeam(row.home, team) || sameTeam(row.away, team))
    .filter((row) => row.date < fixtureDate)
    .sort((a, b) => a.date.localeCompare(b.date));
  if (!played.length) return null;

  const last = played.at(-1);
  const within = (days) => played.filter((row) => daysBetween(fixtureDate, row.date) <= days).length;
  const points = (row) => {
    const isHome = sameTeam(row.home, team);
    const own = isHome ? row.homeGoals : row.awayGoals;
    const other = isHome ? row.awayGoals : row.homeGoals;
    if (own == null || other == null) return null;
    return own > other ? 3 : own === other ? 1 : 0;
  };
  const slice = (count) => played.slice(-count);
  const form = (count) => {
    const games = slice(count);
    const scored = games.reduce((acc, row) => {
      const isHome = sameTeam(row.home, team);
      return acc + (isHome ? row.homeGoals ?? 0 : row.awayGoals ?? 0);
    }, 0);
    const conceded = games.reduce((acc, row) => {
      const isHome = sameTeam(row.home, team);
      return acc + (isHome ? row.awayGoals ?? 0 : row.homeGoals ?? 0);
    }, 0);
    return {
      points: games.reduce((acc, row) => acc + (points(row) ?? 0), 0),
      goalsFor: scored,
      goalsAgainst: conceded,
      played: games.length,
    };
  };
  const atVenue = played.filter((row) => (venue === 'home' ? sameTeam(row.home, team) : sameTeam(row.away, team)));

  return {
    last,
    rest: daysBetween(fixtureDate, last.date),
    matches7: within(7),
    matches14: within(14),
    matches28: within(28),
    form5: form(5),
    form10: form(10),
    venuePoints5: atVenue.slice(-5).reduce((acc, row) => acc + (points(row) ?? 0), 0),
    venueGames: atVenue.length,
    lastWasHome: sameTeam(last.home, team),
    total: played.length,
  };
}

/* ---------------- main ---------------- */

/**
 * @returns {Promise<null|{predictions: Array, inputs: Array, extras: Array,
 *   coverage: object, sources: Array, imputed: Array}>}
 */
export async function livePrediction(detail) {
  const match = detail?.match;
  if (!match?.home || !match?.away || !match?.date) return null;

  const date = match.date;
  const homeTeam = resolveTeam(match.home, date).name;
  const awayTeam = resolveTeam(match.away, date).name;
  const league = resolveLeague(match, homeTeam, awayTeam, date);
  const rows = teamRows(homeTeam, awayTeam, date);
  if (!rows.length) {
    return {
      predictions: [],
      inputs: [],
      extras: [],
      imputed: [],
      coverage: { real: 0, imputed: 0, total: 0 },
      sources: [{ name: 'Corpus DB', status: 'missing', detail: 'no prior matches for these clubs' }],
    };
  }

  const kickoffDate = date;
  const kickoffEpoch = Math.floor(Date.parse(`${kickoffDate}T00:00:00Z`) / 1000) + 12 * 3600;
  const synthetic = {
    key: `live|${match.url || `${match.home}-${match.away}`}`,
    date,
    time: match.time || '00:00',
    league,
    country: match.country || '',
    home: homeTeam,
    away: awayTeam,
    homeScore: null,
    awayScore: null,
    outcome: null,
  };

  // Ratings over every match either club has played, plus this fixture.
  const ratings = computeRatings([...rows, synthetic]).find((row) => row.key === synthetic.key);

  const leagueMatches = leagueRows(league, date);
  const table = leagueTable(leagueMatches);
  // A played fixture cannot read the site's standings: BetExplorer's table,
  // form string and home/away splits are the table *as of now*, so they already
  // contain this match's own result. Those inputs would be the model grading
  // itself with the answer. Only an unplayed fixture may use them; a played one
  // falls back to the corpus table and rolling form, which are snapshotted from
  // dates strictly before kickoff.
  const played =
    match.status === 'FIN' ||
    (Number.isFinite(match.score?.home) && Number.isFinite(match.score?.away)) ||
    (Number.isFinite(match.homeScore) && Number.isFinite(match.awayScore));
  const betHome = played ? null : standingsRow(detail?.standings, match.home);
  const betAway = played ? null : standingsRow(detail?.standings, match.away);
  const homeVenue = played ? null : standingsRow(detail?.standings?.splits?.home, match.home);
  const awayVenue = played ? null : standingsRow(detail?.standings?.splits?.away, match.away);
  const homeTable = table.find((entry) => entry.team === homeTeam) || null;
  const awayTable = table.find((entry) => entry.team === awayTeam) || null;

  // The live BetExplorer table knows the current season; the corpus table is
  // built from processed matches and can lag. Prefer the site's row for rank,
  // played, points and goal difference, and keep corpus splits alongside.
  const homePlayed = betHome?.played ?? homeTable?.played ?? null;
  const awayPlayed = betAway?.played ?? awayTable?.played ?? null;
  const homePoints = betHome?.points ?? homeTable?.points ?? null;
  const awayPoints = betAway?.points ?? awayTable?.points ?? null;
  const homeGd = betHome?.goalDifference ?? homeTable?.gd ?? null;
  const awayGd = betAway?.goalDifference ?? awayTable?.gd ?? null;
  const homeRank = betHome?.rank ?? homeTable?.rank ?? null;
  const awayRank = betAway?.rank ?? awayTable?.rank ?? null;
  const sourceFor = {
    table: betHome && betAway ? 'BetExplorer table' : 'Corpus league table',
  };
  const totalTeams = table.length;

  const homeMatches = rows.filter((row) => row.home === homeTeam || row.away === homeTeam);
  const awayMatches = rows.filter((row) => row.home === awayTeam || row.away === awayTeam);
  const lastHome = homeMatches.at(-1) || null;
  const lastAway = awayMatches.at(-1) || null;
  const h2h = h2hOf(rows, homeTeam, awayTeam);

  // The site lists every played fixture; the corpus only holds what has been
  // processed. When the corpus is behind for a side, the site's results are the
  // truthful source for rest, congestion and rolling form.
  const siteRows = await leagueResults(match.url, date, { interactive: true }).catch(() => []);
  const homeSite = siteRows.length ? siteSummary(siteRows, homeTeam, date, 'home') : null;
  const awaySite = siteRows.length ? siteSummary(siteRows, awayTeam, date, 'away') : null;
  const homeFresh = Boolean(homeSite && (!lastHome || homeSite.last.date > lastHome.date));
  const awayFresh = Boolean(awaySite && (!lastAway || awaySite.last.date > lastAway.date));

  const priceBoard = bookPrices(detail);
  const price = priceBoard?.probs || null;

  // Player block comes from StatsHub only: its 20-match player matrices give
  // each recent XI (minutes >= 45), and its team-news feed gives the current
  // injury/suspension list. Nothing here is a training median, and no other
  // provider is consulted.
  const homeLineup = statshubLineup(detail, 'home', date);
  const awayLineup = statshubLineup(detail, 'away', date);
  const lineupSource = homeLineup || awayLineup ? 'StatsHub player matrices + team news' : null;

  const restGap =
    lastHome && lastAway ? daysBetween(date, lastHome.date) - daysBetween(date, lastAway.date) : null;

  const seasonHome = seasonTable(leagueMatches, homeTeam);
  const seasonAway = seasonTable(leagueMatches, awayTeam);

  // The model input is the database, copied column by column: the fixture's own
  // recorded prices and kick-off time plus each side's last five stored matches.
  // Nothing is averaged, differenced or rolled up here, and a match the database
  // does not hold stays missing rather than being estimated. The corpus tables
  // and player matrices still feed the panels below, but no model reads them.
  const record = recordFor(loadRecords(handle()), {
    date,
    time: match.time || null,
    home: homeTeam,
    away: awayTeam,
    price: rawPriceOf(detail) || priceBoard?.books?.[0]?.odds || null,
  });
  const values = record.values;
  const lineupKnown = 0;

  const run = artifact();
  const described = describeRecord(values);
  const inputs = described.inputs;
  const coverage = described.coverage;

  const stamp = new Date().toISOString();
  const m1 = run.models?.m1;
  if (!m1) throw new Error('the served artifact has no Model 1 pre-match model');
  const drlModel = run.models?.drl || null;

  // One canonical scorer for the page, the fixture audit and offline evaluation.
  // The deep RL model is the served prediction; Model 1 stays the priced baseline.
  const scored = scoreFixture(run, values, {
    seedKey: match.url || synthetic.key,
  });
  const probs1 = [scored.m1.p1, scored.m1.pX, scored.m1.p2];
  const distribution = {
    lambdaHome: scored.m1.lambda_home,
    lambdaAway: scored.m1.lambda_away,
    top: scored.m1.top,
  };
  const pOver = scored.m1.p_over25;
  const pBtts = scored.m1.p_btts;
  const sim = scored.drl;

  const predictions = [
    {
      key: synthetic.key,
      model: sim?.label || drlModel?.label || 'Deep RL — match-playing policy',
      model_version: run.version,
      trained_rows: sim?.trained_rows || drlModel?.trained_rows || m1.trained_rows,
      trained_until: run.trained_until,
      created_at: stamp,
      p1: sim?.p1 ?? null,
      pX: sim?.pX ?? null,
      p2: sim?.p2 ?? null,
      p_over25: sim?.over25 ?? null,
      p_btts: sim?.btts ?? null,
      score_top: sim ? JSON.stringify(sim.top) : null,
      lambda_home: sim?.lambdaHome ?? null,
      lambda_away: sim?.lambdaAway ?? null,
      market1: price ? price[0] : null,
      marketX: price ? price[1] : null,
      market2: price ? price[2] : null,
      lineup_known: lineupKnown,
      inputs_known: coverage.real / coverage.total,
      sims: sim?.runs ?? null,
      sim_se: sim?.se ?? null,
      first_goal: sim?.first_goal ?? null,
      goals_timing: sim?.goals_timing ?? null,
      policy: sim?.policy ?? null,
      final: true,
      live: true,
    },
    {
      key: synthetic.key,
      model: m1.label,
      model_version: run.version,
      trained_rows: m1.trained_rows,
      trained_until: run.trained_until,
      created_at: stamp,
      p1: probs1[0],
      pX: probs1[1],
      p2: probs1[2],
      p_over25: pOver,
      p_btts: pBtts,
      score_top: distribution ? JSON.stringify(distribution.top) : null,
      lambda_home: distribution?.lambdaHome ?? null,
      lambda_away: distribution?.lambdaAway ?? null,
      market1: price ? price[0] : null,
      marketX: price ? price[1] : null,
      market2: price ? price[2] : null,
      lineup_known: lineupKnown,
      inputs_known: coverage.real / coverage.total,
      final: false,
      live: true,
    },
  ];

  const stack = {
    m1: {
      label: m1.label,
      status: m1.status || 'active',
      p1: probs1[0], pX: probs1[1], p2: probs1[2],
      lambda_home: distribution?.lambdaHome ?? null,
      lambda_away: distribution?.lambdaAway ?? null,
      p_over25: pOver,
      p_btts: pBtts,
    },
    drl: sim
      ? {
          label: sim.label,
          status: sim.status,
          p1: sim.p1, pX: sim.pX, p2: sim.p2,
          lambdaHome: sim.lambdaHome,
          lambdaAway: sim.lambdaAway,
          over25: sim.over25,
          btts: sim.btts,
          runs: sim.runs,
          se: sim.se,
          confidence: sim.confidence,
          top: sim.top,
          first_goal: sim.first_goal,
          goals_timing: sim.goals_timing,
          policy: sim.policy,
          environment: sim.environment,
          trained_rows: sim.trained_rows,
        }
      : null,
    odds: price ? { probs: price } : null,
  };

  const extras = describeExtras({ detail, rowsForLoad: rows, match, h2h, seasonHome, seasonAway, table, totalTeams, lastHome, lastAway, homeLineup, awayLineup, homeTeam, awayTeam, homeVenue, awayVenue, betHome, betAway, ratings, homeSite, awaySite, homeFresh, awayFresh, lineupSource });
  if (price) {
    extras.push({
      group: 'Market',
      label: 'Closing line (de-vigged, benchmark only)',
      value: `${(price[0] * 100).toFixed(1)}% / ${(price[1] * 100).toFixed(1)}% / ${(price[2] * 100).toFixed(1)}%`,
      source: 'BetExplorer closing prices',
    });
  }

  const ouBoard = lineSummary(detail?.prematch?.ou, 2.5);
  const btsBoard = lineSummary(detail?.prematch?.bts, 0);
  const pair = (board) => {
    if (!board?.odds || board.odds.length < 2) return null;
    const inv = board.odds.slice(0, 2).map((price) => 1 / Number(price));
    const sum = inv[0] + inv[1];
    if (!sum) return null;
    return { prices: board.odds.slice(0, 2), probs: inv.map((value) => value / sum), books: board.books };
  };
  const goalsMarket = ouBoard || btsBoard
    ? { over25: pair(ouBoard), btts: pair(btsBoard) }
    : null;

  return {
    predictions,
    stack,
    // The exact vector and canonical outputs used above. The fixture audit CLI
    // re-scores this same vector through the same module and must match to four
    // decimals; the page exposes the artifact version beside the numbers.
    pipeline: {
      version: scored.version,
      seed_key: scored.seed_key,
      values,
      m1: scored.m1,
      drl: scored.drl,
    },
    goalsMarket,
    inputs,
    extras,
    coverage,
    imputed: inputs.filter((entry) => entry.status === 'imputed'),
    sources: [
      {
        name: 'BetExplorer',
        status: priceBoard ? 'ok' : 'partial',
        detail: priceBoard
          ? `${priceBoard.books.length} bookmakers${priceBoard.pinnacle ? ' · Pinnacle' : ' · no Pinnacle row'} · table · H2H`
          : 'no usable 1X2 board on this page',
      },
      {
        name: 'StatsHub',
        status: 'ok',
        detail: [
          hasStatshubLineups(detail) ? 'published XI' : 'no published XI on this fixture',
          detail?.statshub?.squads ? `squads (${(detail.statshub.squads.home || []).length + (detail.statshub.squads.away || []).length} players)` : null,
          detail?.statshub?.comparison ? 'season comparison averages' : null,
          detail?.statshub?.matrices ? 'player matrices' : null,
        ]
          .filter(Boolean)
          .join(' · '),
      },
      {
        name: 'StatsHub players',
        status: homeLineup || awayLineup ? 'ok' : 'missing',
        detail: homeLineup || awayLineup
          ? `${detail?.statshub?.matrices?.home?.matches?.length || 0} recent matches · XIs from minutes · ${
              (detail?.statshub?.teamNews?.home?.length || 0) + (detail?.statshub?.teamNews?.away?.length || 0)
            } team-news items`
          : 'no player-performance matrices',
      },
      {
        name: 'Corpus DB',
        status: 'ok',
        detail: `${rows.length} prior club matches · the stored rows each side's input is copied from`,
      },
    ],
    price: price ? { probs: price, books: priceBoard.books.length } : null,
  };
}

function hasStatshubLineups(detail) {
  const lineups = detail?.statshub?.lineups;
  return Boolean(lineups?.home?.length || lineups?.away?.length || lineups?.home?.starters?.length || lineups?.away?.starters?.length);
}

function ratingOrNull(value) {
  return Number.isFinite(value) ? value : null;
}

function diff(a, b) {
  return Number.isFinite(a) && Number.isFinite(b) ? a - b : null;
}

/* ---------------- provenance ---------------- */

function describeExtras({ detail, match, h2h, seasonHome, seasonAway, table, totalTeams, lastHome, lastAway, homeLineup, awayLineup, rowsForLoad, homeTeam, awayTeam, homeVenue, awayVenue, betHome, betAway, ratings, homeSite, awaySite, homeFresh, awayFresh, lineupSource }) {
  const extras = [];
  const ou = lineSummary(detail?.prematch?.ou, 2.5);
  if (ou) extras.push({ group: 'Extra markets', label: `Over/Under ${ou.line}`, value: ou.odds.join(' / '), source: `BetExplorer (${ou.books} books)` });
  const ah = lineSummary(detail?.prematch?.ah, 0);
  if (ah) extras.push({ group: 'Extra markets', label: `Asian handicap ${ah.line}`, value: ah.odds.join(' / '), source: `BetExplorer (${ah.books} books)` });

  const comparison = detail?.statshub?.comparison || [];
  const shots = comparison.find((row) => row.key === 'shots');
  if (shots) {
    extras.push({ group: 'Shot proxies', label: 'Shots per match (season)', value: `${shots.home?.average} vs ${shots.away?.average}`, source: 'StatsHub' });
  }
  const proxy = (key, label) => {
    const row = comparison.find((entry) => entry.key === key);
    if (!row) return;
    extras.push({
      group: 'Shot proxies',
      label: `${label} (season)`,
      value: `${row.home?.average} vs ${row.away?.average}`,
      source: 'StatsHub',
    });
  };
  proxy('shotsOnTarget', 'Shots on goal per match');
  proxy('bigChances', 'Big chances per match');
  proxy('touchesInOppBox', 'Touches in opposition box');
  proxy('crosses', 'Crosses per match');
  proxy('corners', 'Corners per match');

  const squads = detail?.statshub?.squads;
  if (squads) {
    extras.push({
      group: 'Squad',
      label: 'Squad sizes available',
      value: `${(squads.home || []).length} home · ${(squads.away || []).length} away`,
      source: 'StatsHub squads',
    });
  }
  const news = detail?.statshub?.teamNews;
  if (news && (news.home?.length || news.away?.length)) {
    extras.push({
      group: 'Squad',
      label: 'Team news',
      value: `${(news.home || []).length} home · ${(news.away || []).length} away items`,
      source: 'StatsHub',
    });
  }

  const record = (split, fallback) =>
    split?.wins != null
      ? `${split.wins}-${split.draws}-${split.losses}, ${split.goalsFor}:${split.goalsAgainst}`
      : `${fallback.wins}-${fallback.draws}-${fallback.losses}, ${fallback.gf}:${fallback.ga}`;
  extras.push({
    group: 'Splits',
    label: 'Home record (W-D-L, GF:GA)',
    value: record(homeVenue, seasonHome.home),
    source: homeVenue ? 'BetExplorer home table' : 'Corpus league table',
  });
  extras.push({
    group: 'Splits',
    label: 'Away record (W-D-L, GF:GA)',
    value: record(awayVenue, seasonAway.away),
    source: awayVenue ? 'BetExplorer away table' : 'Corpus league table',
  });
  if (ratings) {
    extras.push({
      group: 'Splits',
      label: 'Rolling form last 10 (points, GF:GA)',
      value: `${ratings.home_pts10 ?? '—'} pts, ${ratings.home_gf10 ?? '—'}:${ratings.home_ga10 ?? '—'} vs ${
        ratings.away_pts10 ?? '—'
      } pts, ${ratings.away_gf10 ?? '—'}:${ratings.away_ga10 ?? '—'}`,
      source: 'Corpus rolling form',
    });
  }
  extras.push({
    group: 'Splits',
    label: 'Season goals (for:against)',
    value: `${betHome?.goalsFor ?? '—'}:${betHome?.goalsAgainst ?? '—'} vs ${betAway?.goalsFor ?? '—'}:${betAway?.goalsAgainst ?? '—'}`,
    source: betHome && betAway ? 'BetExplorer table' : 'Corpus',
  });
  extras.push({
    group: 'Splits',
    label: 'Head-to-head at this venue',
    value: `${h2h.atHome} played · ${h2h.atHomeWins}W ${h2h.atHomeDraws}D ${h2h.atHomeLosses}L`,
    source: 'Corpus',
  });

  const congestion = (team, days) => rowsForLoad.filter((row) => {
    const gap = daysBetween(match.date, row.date);
    return (row.home === team || row.away === team) && gap !== null && gap <= days;
  }).length;
  const homeLoad = homeFresh
    ? `${homeSite.matches14} / ${homeSite.matches28}`
    : [14, 21].map((days) => congestion(homeTeam, days)).join(' / ');
  const awayLoad = awayFresh
    ? `${awaySite.matches14} / ${awaySite.matches28}`
    : [14, 21].map((days) => congestion(awayTeam, days)).join(' / ');
  extras.push({
    group: 'Load',
    label: 'Matches in last 14 / 21 days (home / away)',
    value: `${homeLoad} · ${awayLoad}`,
    source: homeFresh || awayFresh ? 'BetExplorer results (stale side: corpus)' : 'Corpus fixtures',
  });

  const travel = (site, fresh, last, team) => {
    if (fresh) return site.lastWasHome ? 'last match at home' : 'last match away';
    if (!last) return 'no prior match';
    return last.home === team ? 'last match at home' : 'last match away';
  };
  extras.push({ group: 'Load', label: 'Home side venue switch', value: travel(homeSite, homeFresh, lastHome, homeTeam), source: homeFresh ? 'BetExplorer results' : 'Corpus fixtures' });
  extras.push({ group: 'Load', label: 'Away side venue switch', value: travel(awaySite, awayFresh, lastAway, awayTeam), source: awayFresh ? 'BetExplorer results' : 'Corpus fixtures' });

  const coverageSide = (site, fresh, last, team) => {
    if (fresh) return `${team}: last played ${site.last.date} (site lists ${site.total} results) · corpus last ${last ? last.date : 'none'}`;
    return `${team}: last played ${last ? last.date : 'none'} (corpus; site lists ${site ? site.total : 0} results)`;
  };
  extras.push({
    group: 'Load',
    label: 'Results coverage (home · away)',
    value: `${coverageSide(homeSite, homeFresh, lastHome, homeTeam)} · ${coverageSide(awaySite, awayFresh, lastAway, awayTeam)}`,
    source: 'BetExplorer results + corpus',
  });

  // Motivation comes from the live table the site shows today, not the
  // corpus table (whose league labels span seasons).
  const liveRows = (detail?.standings?.rows || [])
    .map((row) => ({
      rank: Number(row.rank),
      team: row.team,
      points: Number(row.points),
    }))
    .filter((row) => Number.isFinite(row.rank) && Number.isFinite(row.points))
    .sort((a, b) => a.rank - b.rank);

  if (liveRows.length && betHome && betAway) {
    const total = liveRows.length;
    const relegationRank = Math.max(1, total - 2);
    const europeRank = Math.min(5, total);
    const pointsAt = (rank) => liveRows.find((row) => row.rank === rank)?.points ?? null;
    const stakes = (row) => {
      const title = row.points - pointsAt(1);
      const europe = row.points - pointsAt(europeRank);
      const drop = row.points - pointsAt(relegationRank);
      return `${row.rank <= europeRank ? 'in Europe' : `${Math.abs(europe)} pts off ${europeRank}th`} · ${
        row.rank >= relegationRank ? 'in drop zone' : `${Math.abs(drop)} pts above ${relegationRank}th`
      } · ${title === 0 ? 'top of the table' : `${Math.abs(title)} pts off 1st`}`;
    };
    extras.push({
      group: 'Motivation',
      label: 'Table context',
      value: `home ${betHome.rank}/${total} (${betHome.points} pts) · away ${betAway.rank}/${total} (${betAway.points} pts)`,
      source: 'BetExplorer table',
    });
    extras.push({ group: 'Motivation', label: 'Home stakes', value: stakes(betHome), source: 'BetExplorer table' });
    extras.push({ group: 'Motivation', label: 'Away stakes', value: stakes(betAway), source: 'BetExplorer table' });
  }

  const cupPattern = /cup|copa|coupe|coppa|pokal|taca|taça|beker|kupa|trophy|playoff|play-off/i;
  if (cupPattern.test(match.league || '')) {
    extras.push({
      group: 'Motivation',
      label: 'Competition stage',
      value: `${match.league} — knockout competition; league thresholds do not apply`,
      source: 'BetExplorer fixture',
    });
  }

  if (lineupSource) {
    const xis = (side) => (side?.xiMatches?.length ? side.xiMatches.join(', ') : '—');
    extras.push({
      group: 'Squad',
      label: 'XI source (StatsHub player matrices)',
      value: `XIs rebuilt from minutes in the last matches ${xis(homeLineup)} / ${xis(awayLineup)} · no published probable XI on the fixture`,
      source: lineupSource,
    });
    extras.push({
      group: 'Squad',
      label: 'Unavailable (home / away)',
      value: `${homeLineup?.unavailable ?? '—'} / ${awayLineup?.unavailable ?? '—'}`,
      source: 'StatsHub team news',
    });
    extras.push({
      group: 'Squad',
      label: `Observed rotation | continuity (home / away) · rating ${homeLineup?.ratingMean ?? '—'} / ${awayLineup?.ratingMean ?? '—'}`,
      value: `${homeLineup?.observedContinuity == null ? '—' : `${(homeLineup.observedContinuity * 100).toFixed(0)}%`} | ${
        homeLineup?.continuity == null ? '—' : `${(homeLineup.continuity * 100).toFixed(0)}%`
      } / ${awayLineup?.observedContinuity == null ? '—' : `${(awayLineup.observedContinuity * 100).toFixed(0)}%`} | ${
        awayLineup?.continuity == null ? '—' : `${(awayLineup.continuity * 100).toFixed(0)}%`
      }`,
      source: 'StatsHub matrices',
    });
    const homeValue = homeLineup?.continuity;
    const awayValue = awayLineup?.continuity;
    extras.push({
      group: 'Squad',
      label: 'XI continuity (home / away)',
      value: `${homeValue == null ? '—' : `${(homeValue * 100).toFixed(0)}%`} / ${awayValue == null ? '—' : `${(awayValue * 100).toFixed(0)}%`}`,
      source: 'StatsHub matrices + team news',
    });
  }

  return extras;
}
