/**
 * Pre-match feature derivation.
 *
 * Every value here is reconstructed strictly as of kickoff: a match only ever
 * sees the results of matches played on *earlier dates*. Matches sharing a date
 * are snapshotted from the state at the end of the previous date and their
 * results are applied afterwards, so two fixtures on the same afternoon can
 * never influence each other. That is what makes the store leak-free by
 * construction rather than by convention.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * A table belongs to one season. Modern league names already carry it
 * ("Premier League 2020/2021"); legacy archive names do not ("First Division"),
 * so without a derived season key the same name pools several seasons into one
 * table and a team shows 33 matches by November. Season-less names therefore get
 * the football year (Jul–Jun) appended.
 */
function seasonKeyOf(date) {
  const [year, month] = String(date || '').split('-').map(Number);
  if (!Number.isFinite(year) || !Number.isFinite(month)) return 'unknown';
  const start = month >= 7 ? year : year - 1;
  return `${start}/${String((start + 1) % 100).padStart(2, '0')}`;
}

function leagueKeyOf(row) {
  const raw = String(row.league || '').trim();
  // Strip a trailing season token so "Premier League" and "Premier League
  // 2026/2027" resolve to one competition-season instead of two partial tables.
  const base = raw.replace(/\s+\d{4}(\s*[/-]\s*\d{2,4})?$/, '').trim() || raw;
  const token = raw.slice(base.length).trim();
  let season = null;
  const match = token.match(/^(\d{4})(?:\s*[/-]\s*(\d{2,4}))?$/);
  if (match) {
    season = match[2]
      ? `${match[1]}/${match[2].length === 2 ? match[2] : match[2].slice(-2)}`
      : match[1];
  }
  // No season in the name: fall back to the football year (Jul–Jun).
  if (!season) season = seasonKeyOf(row.date);
  return `${row.country || ''}|${base}|${season}`;
}

/** Rest days follow the club, not the competition it played in. */
function teamKeyOf(row, side) {
  return String((side === 'home' ? row.home : row.away) || '').trim();
}

function score(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function emptyEntry() {
  return {
    mp: 0, pts: 0, w: 0, d: 0, l: 0, gf: 0, ga: 0,
    homeMp: 0, homePts: 0, homeW: 0, homeD: 0, homeL: 0, homeGf: 0, homeGa: 0,
    awayMp: 0, awayPts: 0, awayW: 0, awayD: 0, awayL: 0, awayGf: 0, awayGa: 0,
    form: [],
  };
}

function dayDiff(laterDate, earlierDate) {
  const later = Date.parse(`${laterDate}T00:00:00Z`);
  const earlier = Date.parse(`${earlierDate}T00:00:00Z`);
  if (!Number.isFinite(later) || !Number.isFinite(earlier)) return null;
  const diff = Math.round((later - earlier) / DAY_MS);
  return diff >= 0 ? diff : null;
}

function formPoints(form) {
  return form.slice(0, 5).reduce((sum, r) => sum + (r === 'W' ? 3 : r === 'D' ? 1 : 0), 0);
}

function formString(form) {
  return form.slice(0, 5).join('');
}

/** Rank within the competition's live table, or null when it is not a table. */

function rankOf(table, team) {
  const me = table.get(team);
  if (!me || me.mp === 0) return { pos: null, teams: 0 };
  let better = 0;
  let teams = 0;
  const myGd = me.gf - me.ga;
  for (const [name, other] of table) {
    if (other.mp === 0) continue;
    teams += 1;
    if (name === team) continue;
    const gd = other.gf - other.ga;
    const ahead = other.pts !== me.pts ? other.pts > me.pts : gd !== myGd ? gd > myGd : other.gf > me.gf;
    if (ahead) better += 1;
  }
  return { pos: teams >= 6 ? better + 1 : null, teams };
}

function h2hKeyOf(row) {
  const [a, b] = row.home <= row.away ? [row.home, row.away] : [row.away, row.home];
  return { id: `${leagueKeyOf(row)}|${a}|${b}`, first: a };
}

function snapshot(row, state) {
  const lk = leagueKeyOf(row);
  const table = state.leagues.get(lk) || new Map();
  const home = table.get(row.home) || emptyEntry();
  const away = table.get(row.away) || emptyEntry();
  const homeRank = rankOf(table, row.home);
  const awayRank = rankOf(table, row.away);

  const homeLast = state.lastDate.get(teamKeyOf(row, 'home'));
  const awayLast = state.lastDate.get(teamKeyOf(row, 'away'));

  const pair = state.pairs.get(h2hKeyOf(row).id) || { a: 0, b: 0, d: 0 };
  const homeIsFirst = h2hKeyOf(row).first === row.home;

  const homePpg = home.mp ? home.pts / home.mp : null;
  const awayPpg = away.mp ? away.pts / away.mp : null;

  return {
    leagueTeams: homeRank.teams || awayRank.teams || table.size,
    hasTable: homeRank.pos !== null && awayRank.pos !== null ? 1 : 0,
    home: {
      mp: home.mp,
      pts: home.pts,
      ppg: homePpg === null ? null : Number(homePpg.toFixed(3)),
      gf: home.gf,
      ga: home.ga,
      gd: home.gf - home.ga,
      pos: homeRank.pos,
      form5: formString(home.form),
      formPts: formPoints(home.form),
      venueMp: home.homeMp,
      venuePts: home.homePts,
      venueForm: `${home.homeW}W ${home.homeD}D ${home.homeL}L`,
      restDays: homeLast ? dayDiff(row.date, homeLast) : null,
      hasHistory: home.mp > 0 ? 1 : 0,
    },
    away: {
      mp: away.mp,
      pts: away.pts,
      ppg: awayPpg === null ? null : Number(awayPpg.toFixed(3)),
      gf: away.gf,
      ga: away.ga,
      gd: away.gf - away.ga,
      pos: awayRank.pos,
      form5: formString(away.form),
      formPts: formPoints(away.form),
      venueMp: away.awayMp,
      venuePts: away.awayPts,
      venueForm: `${away.awayW}W ${away.awayD}D ${away.awayL}L`,
      restDays: awayLast ? dayDiff(row.date, awayLast) : null,
      hasHistory: away.mp > 0 ? 1 : 0,
    },
    h2h: {
      mp: pair.a + pair.b + pair.d,
      homeWins: homeIsFirst ? pair.a : pair.b,
      draws: pair.d,
      awayWins: homeIsFirst ? pair.b : pair.a,
    },
  };
}

function applyResult(row, state) {
  const lk = leagueKeyOf(row);
  let table = state.leagues.get(lk);
  if (!table) { table = new Map(); state.leagues.set(lk, table); }

  const homeGoals = score(row.homeScore);
  const awayGoals = score(row.awayScore);
  if (homeGoals === null || awayGoals === null) return;

  const home = table.get(row.home) || emptyEntry();
  const away = table.get(row.away) || emptyEntry();

  const homePts = homeGoals > awayGoals ? 3 : homeGoals === awayGoals ? 1 : 0;
  const awayPts = homeGoals > awayGoals ? 0 : homeGoals === awayGoals ? 1 : 3;
  const homeResult = homePts === 3 ? 'W' : homePts === 1 ? 'D' : 'L';
  const awayResult = awayPts === 3 ? 'W' : awayPts === 1 ? 'D' : 'L';

  home.mp += 1; home.pts += homePts; home.gf += homeGoals; home.ga += awayGoals;
  home.homeMp += 1; home.homePts += homePts; home.homeGf += homeGoals; home.homeGa += awayGoals;
  if (homeResult === 'W') { home.w += 1; home.homeW += 1; } else if (homeResult === 'D') { home.d += 1; home.homeD += 1; } else { home.l += 1; home.homeL += 1; }
  home.form.unshift(homeResult); home.form.length = Math.min(home.form.length, 10);

  away.mp += 1; away.pts += awayPts; away.gf += awayGoals; away.ga += homeGoals;
  away.awayMp += 1; away.awayPts += awayPts; away.awayGf += awayGoals; away.awayGa += homeGoals;
  if (awayResult === 'W') { away.w += 1; away.awayW += 1; } else if (awayResult === 'D') { away.d += 1; away.awayD += 1; } else { away.l += 1; away.awayL += 1; }
  away.form.unshift(awayResult); away.form.length = Math.min(away.form.length, 10);

  table.set(row.home, home);
  table.set(row.away, away);

  const key = h2hKeyOf(row);
  const pair = state.pairs.get(key.id) || { a: 0, b: 0, d: 0 };
  if (homeGoals === awayGoals) pair.d += 1;
  else if (homeGoals > awayGoals) { if (key.first === row.home) pair.a += 1; else pair.b += 1; }
  else if (key.first === row.home) pair.b += 1;
  else pair.a += 1;
  state.pairs.set(key.id, pair);

  state.lastDate.set(teamKeyOf(row, 'home'), row.date);
  state.lastDate.set(teamKeyOf(row, 'away'), row.date);
}

/**
 * Compute features for every match, date by date. Returns rows shaped for the
 * match_features table: flat, queryable columns plus the full body as JSON.
 */
export function deriveFeatures(rows, { cutoff = null, start = null, collect = true } = {}) {
  const usable = rows.filter((row) => row && row.date && row.home && row.away);
  const ordered = usable
    .filter((row) => (cutoff ? row.date < cutoff : true))
    .sort((a, b) => a.date.localeCompare(b.date) || String(a.time || '').localeCompare(String(b.time || '')) || a.key.localeCompare(b.key));

  const state = start || { leagues: new Map(), pairs: new Map(), lastDate: new Map() };
  const out = [];
  let index = 0;

  while (index < ordered.length) {
    const date = ordered[index].date;
    const group = [];
    while (index < ordered.length && ordered[index].date === date) {
      group.push(ordered[index]);
      index += 1;
    }

    // Snapshot every match of the day from the state left by earlier dates.
    for (const row of group) {
      if (!collect) continue;
      const features = snapshot(row, state);
      out.push({
        key: row.key,
        date: row.date,
        league: row.league || null,
        has_table: features.hasTable,
        home_pos: features.home.pos,
        away_pos: features.away.pos,
        pos_gap: features.home.pos !== null && features.away.pos !== null ? features.away.pos - features.home.pos : null,
        home_form_pts: features.home.formPts,
        away_form_pts: features.away.formPts,
        form_gap: features.home.formPts - features.away.formPts,
        home_rest_days: features.home.restDays,
        away_rest_days: features.away.restDays,
        rest_gap: features.home.restDays !== null && features.away.restDays !== null ? features.home.restDays - features.away.restDays : null,
        h2h_mp: features.h2h.mp,
        h2h_hw: features.h2h.homeWins,
        h2h_d: features.h2h.draws,
        h2h_aw: features.h2h.awayWins,
        body: JSON.stringify(features),
      });
    }

    // Only now do this day's results become visible.
    for (const row of group) applyResult(row, state);
  }

  return { rows: out, state, through: ordered.length ? ordered[ordered.length - 1].date : null };
}

export function computeFeatures(rows, options = {}) {
  return deriveFeatures(rows, options).rows;
}

/** JSON-safe form of the feature state: nested Maps become [key, value] lists. */
export function serializeFeatureState(state) {
  return {
    leagues: [...state.leagues.entries()].map(([league, table]) => [league, [...table.entries()]]),
    pairs: [...state.pairs.entries()],
    lastDate: [...state.lastDate.entries()],
  };
}

export function deserializeFeatureState(payload) {
  if (!payload) return null;
  return {
    leagues: new Map((payload.leagues || []).map(([league, teams]) => [league, new Map(teams)])),
    pairs: new Map(payload.pairs || []),
    lastDate: new Map(payload.lastDate || []),
  };
}
