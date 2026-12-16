/**
 * The last-7 check: a pick is offered only if the same pick would have landed
 * in every one of the window matches both sides played before this date.
 *
 * The rule is deliberately blunt. A side that lost or drew once in its last
 * seven is not a side to call at 1.18, whatever the price says, and the read
 * that liked it was reading an average rather than the run of results in front
 * of it. Expected totals have the same problem: a fixture read at 3.1 goals is
 * not an over-2.5 bet if one of the two sides has just played a 1-0.
 *
 * Every pick must land with one goal to spare. A match that only just clears a
 * line is one goal away from breaking it, so it is not counted as a pass: over
 * 2.5 goals needs four goals or more in every window match, under 2.5 needs one
 * goal or less, over 9.5 corners needs eleven or more, a home win needs a
 * two-goal margin, both teams to score needs two goals for each side, and both
 * teams to score — no needs a 0-0. A draw cannot carry a cushion at all, so a
 * draw pick keeps the exact rule.
 *
 * The same rule covers the added markets. A double chance passes when its win
 * leg has the two-goal margin or its draw leg is an exact draw. The higher-
 * scoring half needs a two-goal lead in the half split. Half-time over 1.5
 * needs three first-half goals in every match, and half-time under 1.5 needs
 * none. A total-goal band keeps its two edges one goal inside, so 2–4 goals
 * asks for exactly three: 2–4 with three goals is one goal from both edges. A
 * band too narrow for that (0 goals, 1–2 goals) can never pass, so it is
 * reported as not offered rather than guessed.
 *
 * Three outcomes per check, never two:
 *   ok: true    the pick landed in every window match
 *   ok: false   it missed at least once, so it is held back, with the match
 *               and score that broke it, so the call is investigated rather
 *               than silently dropped
 *   ok: null    it cannot be checked (too few stored matches, no goal minutes,
 *               a stat column with gaps), so it is kept and labelled unchecked
 *
 * Only matches that are in the record before the date are read, in date order,
 * so a check never sees the fixture it is describing.
 */
import { storedMatches } from './betAnalyzer.js';
import { liveWindowsFor } from './liveForm.js';

export const WINDOW = 7;

// A side with fewer stored matches than this cannot clear anybody's window, so
// its picks are reported as unchecked instead of being passed as clean.
export const MIN_CHECKED = 3;

// The headroom every pick must show in every window match: one goal. A match
// that clears the line by a single goal is one goal from a miss, so it fails.
export const CUSHION = 1;

const formCache = new Map();

/** One stored match seen from one team's side, with the match's stat totals. */
function entryFor(match, team) {
  const isHome = match.home === team;
  const goalsFor = match.stats.goals ? match.stats.goals[isHome ? 'home' : 'away'] : null;
  const goalsAgainst = match.stats.goals ? match.stats.goals[isHome ? 'away' : 'home'] : null;
  const totals = {};
  for (const [id, pair] of Object.entries(match.stats)) {
    totals[id] = pair.home == null || pair.away == null ? null : pair.home + pair.away;
  }
  const halfTime = match.ht || null;
  return {
    date: match.date,
    opponent: isHome ? match.away : match.home,
    venue: isHome ? 'home' : 'away',
    goalsFor,
    goalsAgainst,
    // The half-time score of that match, when the record has it. A site window
    // entry has none of its own; the record's is copied onto it by formBefore.
    htFor: halfTime ? (isHome ? halfTime.home : halfTime.away) : null,
    htAgainst: halfTime ? (isHome ? halfTime.away : halfTime.home) : null,
    totals,
  };
}

/**
 * Add a stored match to a running form map. The map holds each team's most
 * recent WINDOW matches, oldest first, so the window can be walked forward one
 * date at a time without replaying the record for every date.
 */
export function recordMatch(form, match) {
  for (const team of [match.home, match.away]) {
    const list = form.get(team) || [];
    list.push(entryFor(match, team));
    if (list.length > WINDOW) list.shift();
    form.set(team, list);
  }
  return form;
}

/** The form map as it stood on the day before `date`. */
export function formBefore(date) {
  const cached = formCache.get(date);
  if (cached) return cached;
  const form = new Map();
  for (const match of storedMatches()) {
    if (match.date >= date) break;
    recordMatch(form, match);
  }
  // The site's windows sit beside the record's: a side the record does not hold
  // gets its seven matches from the site, and a side with a longer site window
  // keeps it, so a pick is checked on the full run instead of a short one.
  for (const [name, list] of liveWindowsFor(date)) {
    if (!list.length) continue;
    const stored = form.get(name) || [];
    if (list.length < stored.length) continue;
    // The site's form line has no half-time score. The record's own match, found
    // by date and score, gives it one wherever the record holds that match, so
    // the half-time markets are not lost to the site's window.
    const known = new Map(
      stored
        .filter((entry) => entry.htFor != null && entry.htAgainst != null)
        .map((entry) => [`${entry.date}|${entry.goalsFor}-${entry.goalsAgainst}`, entry])
    );
    form.set(
      name,
      list.map((entry) => {
        if (entry.htFor != null && entry.htAgainst != null) return entry;
        const hit = known.get(`${entry.date}|${entry.goalsFor}-${entry.goalsAgainst}`);
        return hit ? { ...entry, htFor: hit.htFor, htAgainst: hit.htAgainst } : entry;
      })
    );
  }
  formCache.set(date, form);
  while (formCache.size > 6) formCache.delete(formCache.keys().next().value);
  return form;
}

/** Which sides a pick commits to. A draw is about both of them. */
function teamsFor(fixture, pick) {
  if (pick.group === 'result') {
    if (pick.outcome === 'home_win') return [fixture.home];
    if (pick.outcome === 'away_win') return [fixture.away];
    return [fixture.home, fixture.away];
  }
  return [fixture.home, fixture.away];
}

/** Did the pick land in this match? null when the match cannot answer it. */
function verdictFor(entry, pick) {
  const gf = entry.goalsFor;
  const ga = entry.goalsAgainst;
  if (pick.group === 'result') {
    if (gf == null || ga == null) return null;
    // A win must hold with one goal removed, so the margin has to be two.
    // A draw has no margin to give, so it keeps the exact rule.
    if (pick.outcome === 'home_win') return gf - ga >= CUSHION + 1;
    if (pick.outcome === 'away_win') return ga - gf >= CUSHION + 1;
    return gf === ga;
  }
  if (pick.group === 'goals') {
    if (gf == null || ga == null) return null;
    // 2.5 + 1 goal of headroom: four goals or more, and one goal or less.
    return pick.outcome === 'over25' ? gf + ga >= 2.5 + CUSHION : gf + ga <= 2.5 - CUSHION;
  }
  if (pick.group === 'btts') {
    if (gf == null || ga == null) return null;
    // Both score with a goal to spare means two each; both score — no with a
    // goal to spare means neither side scored at all.
    return pick.outcome === 'btts_yes'
      ? gf >= 1 + CUSHION && ga >= 1 + CUSHION
      : gf === 0 && ga === 0;
  }
  if (pick.group === 'dc') {
    if (gf == null || ga == null) return null;
    const margin = gf - ga;
    // A win inside the double chance still needs its two-goal margin, and a
    // draw has no margin to give, so an exact draw passes it.
    if (pick.outcome === 'home') return margin >= CUSHION + 1 || margin === 0;
    if (pick.outcome === 'away') return -margin >= CUSHION + 1 || margin === 0;
    return Math.abs(margin) >= CUSHION + 1;
  }
  if (pick.group === 'half') {
    if (entry.htFor == null || entry.htAgainst == null || gf == null || ga == null) return null;
    const first = entry.htFor + entry.htAgainst;
    const second = gf + ga - first;
    // The higher-scoring half needs a two-goal lead, like a win does. A level
    // split has no margin to give, so it keeps the exact rule.
    if (pick.outcome === 'first') return first - second >= CUSHION + 1;
    if (pick.outcome === 'second') return second - first >= CUSHION + 1;
    return first === second;
  }
  if (pick.group === 'htgoals') {
    if (entry.htFor == null || entry.htAgainst == null) return null;
    const halfTime = entry.htFor + entry.htAgainst;
    // Over 1.5 at half-time + one goal of headroom: three goals or more.
    return pick.outcome === 'over15' ? halfTime >= 1.5 + CUSHION : halfTime <= 1.5 - CUSHION;
  }
  if (pick.group === 'range') {
    if (gf == null || ga == null) return null;
    const total = gf + ga;
    // Both edges keep a goal of room, so 2–4 goals asks for exactly three.
    return total >= pick.lo + CUSHION && total <= pick.hi - CUSHION;
  }
  if (pick.market) {
    const total = entry.totals[pick.market];
    if (total == null) return null;
    return pick.side === 'over' ? total >= pick.line + CUSHION : total <= pick.line - CUSHION;
  }
  return null;
}

/** "1 goal", "2 goals". */
const goalCount = (n) => `${n} goal${n === 1 ? '' : 's'}`;

/** The line that broke the pick, in words, so the call can be looked at. */
function describe(entry, pick) {
  const gf = entry.goalsFor;
  const ga = entry.goalsAgainst;
  const score = gf == null || ga == null ? 'score not stored' : `${gf}-${ga}`;
  const where = `${entry.venue} v ${entry.opponent}`;
  if (pick.group === 'result') return `${score} ${where}`;
  if (pick.group === 'goals') return `${goalCount(gf + ga)} (${score}) ${where}`;
  if (pick.group === 'btts') return `${score} ${where}`;
  if (pick.group === 'dc') return `${score} ${where}`;
  if (pick.group === 'range') return `${goalCount(gf + ga)} (${score}) ${where}`;
  if (entry.htFor == null || entry.htAgainst == null) return `${score} ${where}`;
  const halfTime = `${entry.htFor}-${entry.htAgainst} at half-time`;
  if (pick.group === 'half') return `${halfTime} (${score}) ${where}`;
  return `${goalCount(entry.htFor + entry.htAgainst)} at half-time (${halfTime}) ${where}`;
}

/**
 * Check one pick against both sides' last WINDOW stored matches.
 *
 * `pick` is either `{ group, outcome }` for a model outcome or
 * `{ market, side, line }` for a stat line. A pick that missed once comes back
 * `ok: false` with the failing matches; the caller decides to hold it back.
 */
export function checkPick(form, fixture, pick) {
  if (!pick) return { ok: null, window: WINDOW, why: 'no pick to check' };
  if (pick.group === 'timing') {
    return {
      ok: null,
      window: WINDOW,
      checkable: false,
      why: 'no goal minutes are stored, so this market cannot be checked',
    };
  }
  // A band with less than two goals of room has no total it can hold with a
  // goal to spare, so it is never offered instead of failing every window.
  if (pick.group === 'range' && pick.hi - pick.lo < 2 * CUSHION) {
    return {
      ok: null,
      window: WINDOW,
      checkable: false,
      why: `no total clears ${pick.lo}-${pick.hi} goals with a one-goal cushion, so this band is not offered`,
    };
  }
  const failures = [];
  let checked = 0;
  let thin = null;
  for (const team of teamsFor(fixture, pick)) {
    const list = form.get(team) || [];
    if (list.length < MIN_CHECKED) {
      thin = thin || `${team} has only ${list.length} match${list.length === 1 ? '' : 'es'} in the record or on the site`;
      continue;
    }
    for (const entry of list) {
      const hit = verdictFor(entry, pick);
      if (hit === null) continue;
      checked += 1;
      if (!hit) failures.push({ team, date: entry.date, detail: describe(entry, pick) });
    }
  }
  if (thin) {
    return {
      ok: null,
      window: WINDOW,
      checked,
      misses: failures.length,
      failures: failures.slice(0, 2),
      why: `not checked: ${thin}`,
    };
  }
  // A window can be full and still answer only a match or two, because no
  // half-time score is stored for the rest. Two matches are not a last-7 pass,
  // so the pick is unchecked rather than called clean.
  if (checked < MIN_CHECKED) {
    return {
      ok: null,
      window: WINDOW,
      checked,
      misses: failures.length,
      failures: failures.slice(0, 2),
      why: `not checked: only ${checked} of the window's matches could answer this market`,
    };
  }
  return {
    ok: failures.length === 0,
    window: WINDOW,
    checked,
    misses: failures.length,
    failures: failures.slice(0, 2),
          why:
      failures.length === 0
        ? `landed with a goal to spare in all ${checked} stored matches it was checked on`
        : `missed in ${failures.length} of ${checked} checked matches: ${failures[0].detail}`,
  };
}
