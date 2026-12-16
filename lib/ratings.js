/**
 * Engineered pre-match ratings: Elo, rolling form windows and fixture
 * congestion.
 *
 * Same contract as lib/features.js — every value is taken from the state at the
 * end of the previous date, and a date's matches are applied only after all of
 * that date's snapshots are taken. A match can therefore never see its own
 * result, or any other result from the same day.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const START_ELO = 1500;
const HFA = 65; // home advantage in Elo points
const K = 20;
const MAX_HISTORY = 20;

function daysBetween(later, earlier) {
  const a = Date.parse(`${later}T00:00:00Z`);
  const b = Date.parse(`${earlier}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.round((a - b) / DAY_MS);
}

/**
 * A club is one entity across competitions. Keying by country split Manchester
 * City into a domestic and a European team, so a Champions League tie started a
 * fresh 1500 rating four days after a league match at 2065.
 */
function teamKey(row, side) {
  return String((side === 'home' ? row.home : row.away) || '').trim();
}

function emptyTeam() {
  return { elo: START_ELO, matches: [] };
}

function sumPoints(matches, count) {
  let pts = 0;
  for (let i = 0; i < Math.min(count, matches.length); i += 1) pts += matches[i].pts;
  return pts;
}

function sumGoals(matches, count) {
  let gf = 0, ga = 0;
  for (let i = 0; i < Math.min(count, matches.length); i += 1) {
    gf += matches[i].gf;
    ga += matches[i].ga;
  }
  return { gf, ga };
}

function venuePoints(matches, venue, count) {
  let pts = 0, seen = 0;
  for (let i = 0; i < matches.length && seen < count; i += 1) {
    if (matches[i].venue !== venue) continue;
    pts += matches[i].pts;
    seen += 1;
  }
  return { pts, played: seen };
}

function congestion(matches, date, days) {
  let count = 0;
  for (const m of matches) {
    const gap = daysBetween(date, m.date);
    if (gap === null || gap <= 0) continue;
    if (gap <= days) count += 1;
    else if (gap > days) break; // matches are newest-first
  }
  return count;
}

function snapshot(row, teams) {
  const home = teams.get(teamKey(row, 'home')) || emptyTeam();
  const away = teams.get(teamKey(row, 'away')) || emptyTeam();

  const expectedHome = 1 / (1 + Math.pow(10, (away.elo - home.elo - HFA) / 400));
  const home5 = sumPoints(home.matches, 5);
  const away5 = sumPoints(away.matches, 5);
  const home10 = sumPoints(home.matches, 10);
  const away10 = sumPoints(away.matches, 10);
  const homeGoals5 = sumGoals(home.matches, 5);
  const awayGoals5 = sumGoals(away.matches, 5);
  const homeGoals10 = sumGoals(home.matches, 10);
  const awayGoals10 = sumGoals(away.matches, 10);
  const homeVenue5 = venuePoints(home.matches, 'home', 5);
  const awayVenue5 = venuePoints(away.matches, 'away', 5);

  return {
    key: row.key,
    date: row.date,
    elo_home: home.elo,
    elo_away: away.elo,
    elo_diff: home.elo - away.elo,
    elo_exp_home: expectedHome,
    home_pts5: home5,
    away_pts5: away5,
    home_pts10: home10,
    away_pts10: away10,
    home_gf5: homeGoals5.gf,
    home_ga5: homeGoals5.ga,
    away_gf5: awayGoals5.gf,
    away_ga5: awayGoals5.ga,
    home_gf10: homeGoals10.gf,
    home_ga10: homeGoals10.ga,
    away_gf10: awayGoals10.gf,
    away_ga10: awayGoals10.ga,
    home_venue_pts5: homeVenue5.pts,
    away_venue_pts5: awayVenue5.pts,
    home_matches7: congestion(home.matches, row.date, 7),
    home_matches14: congestion(home.matches, row.date, 14),
    home_matches28: congestion(home.matches, row.date, 28),
    away_matches7: congestion(away.matches, row.date, 7),
    away_matches14: congestion(away.matches, row.date, 14),
    away_matches28: congestion(away.matches, row.date, 28),
    home_history: home.matches.length,
    away_history: away.matches.length,
  };
}

function applyResult(row, teams) {
  const homeGoals = Number(row.homeScore);
  const awayGoals = Number(row.awayScore);
  if (!Number.isFinite(homeGoals) || !Number.isFinite(awayGoals)) return;

  const hk = teamKey(row, 'home');
  const ak = teamKey(row, 'away');
  const home = teams.get(hk) || emptyTeam();
  const away = teams.get(ak) || emptyTeam();

  const homePts = homeGoals > awayGoals ? 3 : homeGoals === awayGoals ? 1 : 0;
  const awayPts = homeGoals > awayGoals ? 0 : homeGoals === awayGoals ? 1 : 3;

  // Elo update with a goal-difference multiplier.
  const expectedHome = 1 / (1 + Math.pow(10, (away.elo - home.elo - HFA) / 400));
  const actualHome = homeGoals > awayGoals ? 1 : homeGoals === awayGoals ? 0.5 : 0;
  const margin = Math.abs(homeGoals - awayGoals);
  const multiplier = margin <= 1 ? 1 : margin === 2 ? 1.5 : 1.75 + (margin - 3) / 8;
  const delta = K * multiplier * (actualHome - expectedHome);
  home.elo += delta;
  away.elo -= delta;

  home.matches.unshift({ date: row.date, venue: 'home', gf: homeGoals, ga: awayGoals, pts: homePts });
  away.matches.unshift({ date: row.date, venue: 'away', gf: awayGoals, ga: homeGoals, pts: awayPts });
  if (home.matches.length > MAX_HISTORY) home.matches.length = MAX_HISTORY;
  if (away.matches.length > MAX_HISTORY) away.matches.length = MAX_HISTORY;

  teams.set(hk, home);
  teams.set(ak, away);
}

/**
 * Derive ratings for the given rows, optionally continuing from a checkpoint
 * state (`start`, as returned by serializeRatingsState). Returns the per-match
 * snapshots plus the state after the last row, so the caller can checkpoint the
 * tail instead of replaying the whole corpus next time.
 */
export function deriveRatings(rows, { cutoff = null, start = null, collect = true } = {}) {
  const usable = rows.filter((row) => row && row.date && row.home && row.away);
  const ordered = usable
    .filter((row) => (cutoff ? row.date < cutoff : true))
    .sort((a, b) => a.date.localeCompare(b.date) || String(a.time || '').localeCompare(String(b.time || '')) || a.key.localeCompare(b.key));

  const teams = start || new Map();
  const out = [];
  let index = 0;
  while (index < ordered.length) {
    const date = ordered[index].date;
    const group = [];
    while (index < ordered.length && ordered[index].date === date) {
      group.push(ordered[index]);
      index += 1;
    }
    for (const row of group) if (collect) out.push(snapshot(row, teams));
    for (const row of group) applyResult(row, teams);
  }
  return { rows: out, state: teams, through: ordered.length ? ordered[ordered.length - 1].date : null };
}

export function computeRatings(rows, options = {}) {
  return deriveRatings(rows, options).rows;
}

/** JSON-safe form of the rating state (a Map does not survive JSON). */
export function serializeRatingsState(teams) {
  return { teams: [...teams.entries()] };
}

export function deserializeRatingsState(state) {
  return new Map(state?.teams || []);
}
