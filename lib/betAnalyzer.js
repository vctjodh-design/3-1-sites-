/**
 * Bet analyzer: the StatsHub "Bet Analyzer" markets, read for one fixture and
 * ranked so the surest selection on a date can be named.
 *
 * Only markets a stored team stat can support are offered. Goals, corners,
 * shots on target, total shots and tackles are in team_match_stats; cards,
 * fouls, goalkeeper saves and offsides are not stored at all, so they are
 * reported as unavailable rather than read from nothing.
 *
 * Each stat market is read the same way: the two sides' for and against rates
 * are shrunk toward the competition mean, the home share of the stat is put
 * back, and the combined expected total is read as a Poisson. Over and under
 * come out of that one total, so the two sides always add to 1. This is a rates
 * read, not a trained model, and the payload says so.
 */
import Database from 'better-sqlite3';

let db = null;
function database() {
  if (!db) db = new Database('data/history.sqlite', { readonly: true, fileMustExist: true });
  return db;
}

// Matches of prior evidence given the competition mean's weight. Six is the
// same shrinkage the corner read uses, so a side with two games is not taken at
// face value.
const SHRINK = 6;

// A stat read for a side with no stored matches is the competition mean wearing
// a team's name. Both sides must have a few matches before the line can be
// ranked against the models; thinner reads are still shown, as context only.
export const MIN_SIDE_MATCHES = 3;

export const STAT_MARKETS = [
  { id: 'goals', label: 'Goals', lines: [1.5, 2.5, 3.5] },
  { id: 'corners', label: 'Corners', lines: [8.5, 9.5, 10.5] },
  { id: 'shots_on_target', label: 'Shots on target', lines: [7.5, 8.5, 9.5] },
  { id: 'shots', label: 'Total shots', lines: [23.5, 25.5, 27.5] },
  { id: 'tackles', label: 'Tackles', lines: [24.5, 26.5, 28.5] },
];

const round = (v, p = 3) => (Number.isFinite(v) ? Number(v.toFixed(p)) : null);

function poissonAtMost(lambda, k) {
  let sum = 0;
  let term = Math.exp(-lambda);
  for (let i = 0; i <= k; i += 1) {
    if (i > 0) term *= lambda / i;
    sum += term;
  }
  return sum;
}

/* ------------------------------------------------------------- sample rows */

let sampleCache = null;

/**
 * One row per stored match, both sides' stats side by side, oldest first. The
 * per-team state is replayed from this, so no read ever sees the fixture it
 * describes.
 */
export function storedMatches() {
  if (sampleCache) return sampleCache;
  const rows = database()
    .prepare(
      `select m.date as date, m.home as home, m.away as away,
              th.goals_for as hg, ta.goals_for as ag,
              th.corners as hc, ta.corners as ac,
              th.shots_on_target as hsot, ta.shots_on_target as asot,
              th.shots as hsh, ta.shots as ash,
              th.tackles as ht, ta.tackles as atk,
              mf.ht_home as hth, mf.ht_away as hta
         from team_match_stats th
         join team_match_stats ta on ta.match_key = th.match_key and ta.is_home = 0
         join matches m on m.key = th.match_key
         left join match_facts mf on mf.match_key = m.key
        where th.is_home = 1
        order by m.date`
    )
    .all();
  sampleCache = rows.map((r) => ({
    date: r.date,
    home: r.home,
    away: r.away,
    // The half-time score, for the half-time markets. Null where the record has
    // no facts row for the match.
    ht: r.hth == null || r.hta == null ? null : { home: r.hth, away: r.hta },
    stats: {
      goals: { home: r.hg, away: r.ag },
      corners: { home: r.hc, away: r.ac },
      shots_on_target: { home: r.hsot, away: r.asot },
      shots: { home: r.hsh, away: r.ash },
      tackles: { home: r.ht, away: r.atk },
    },
  }));
  return sampleCache;
}

/* ------------------------------------------------------------ running state */

export function emptyState() {
  return {
    markets: Object.fromEntries(
      STAT_MARKETS.map((m) => [m.id, { teams: new Map(), matches: 0, homeSum: 0, awaySum: 0 }])
    ),
  };
}

function bump(map, name, f, a) {
  const t = map.get(name) || { f: 0, a: 0, n: 0 };
  t.f += f;
  t.a += a;
  t.n += 1;
  map.set(name, t);
}

/** Add one stored match to the running totals. Null stats are skipped. */
export function addMatchToState(state, match) {
  for (const m of STAT_MARKETS) {
    const pair = match.stats && match.stats[m.id];
    if (!pair || pair.home == null || pair.away == null) continue;
    const st = state.markets[m.id];
    st.matches += 1;
    st.homeSum += pair.home;
    st.awaySum += pair.away;
    bump(st.teams, match.home, pair.home, pair.away);
    bump(st.teams, match.away, pair.away, pair.home);
  }
}

const states = new Map();

/** The state as of the day before `date`, replayed from stored matches. */
export function stateForDate(date) {
  const cached = states.get(date);
  if (cached) return cached;
  const state = emptyState();
  for (const match of storedMatches()) {
    if (match.date >= date) break;
    addMatchToState(state, match);
  }
  states.set(date, state);
  while (states.size > 6) states.delete(states.keys().next().value);
  return state;
}

/* ------------------------------------------------------------------- reads */

/**
 * Every supported stat market for one fixture: the expected total, the over and
 * under for each line, and how many stored matches stand behind each side.
 */
export function readsFor(state, match) {
  const reads = [];
  for (const m of STAT_MARKETS) {
    const st = state.markets[m.id];
    if (!st || !st.matches || !st.homeSum || !st.awaySum) {
      reads.push({
        id: m.id,
        label: m.label,
        available: false,
        reason: 'no stored matches with this stat before the date',
      });
      continue;
    }
    const mean = (st.homeSum + st.awaySum) / (st.matches * 2);
    const shrink = (sum, n) => (sum + SHRINK * mean) / (n + SHRINK);
    const h = st.teams.get(match.home) || { f: 0, a: 0, n: 0 };
    const a = st.teams.get(match.away) || { f: 0, a: 0, n: 0 };
    const homeShare = st.homeSum / (st.homeSum + st.awaySum);
    const boost = Math.sqrt(homeShare / (1 - homeShare));
    const lambdaHome = ((shrink(h.f, h.n) + shrink(a.a, a.n)) / 2) * boost;
    const lambdaAway = ((shrink(a.f, a.n) + shrink(h.a, h.n)) / 2) / boost;
    const expected = lambdaHome + lambdaAway;
    // The store's own league mean fixes where a line can sensibly sit, so the
    // line beside the expected total is always present; the standard lines are
    // there for context. Without this, a quiet tackles match (21 expected)
    // would be "surest" on under 30.5 — a tail no board quotes.
    const derived = Math.floor(expected) + 0.5;
    const lines = [...new Set([...m.lines, derived])].sort((a, b) => a - b)
      .map((line) => {
        const over = round(1 - poissonAtMost(expected, Math.floor(line)));
        // A line whose two sides round to nothing is not a bet anybody could
        // take, so it is dropped rather than offered as a certainty.
        if (!(over > 0 && over < 1)) return null;
        return { line, over, under: round(1 - over) };
      })
      .filter(Boolean);
    // The line nearest the expected total stands in for the line a book would
    // quote; the outer lines are shown for context but never ranked as the
    // surest bet, because a line far from the expected total is a tail this
    // store cannot price and no board is offering.
    const nearest = lines.reduce(
      (best, l) => (!best || Math.abs(l.line - expected) < Math.abs(best.line - expected) ? l : best),
      null
    );
    const rankable = h.n >= MIN_SIDE_MATCHES && a.n >= MIN_SIDE_MATCHES;
    reads.push({
      id: m.id,
      label: m.label,
      available: true,
      expected: round(expected, 2),
      lines,
      nearest: nearest ? nearest.line : null,
      coverage: { home: h.n, away: a.n },
      rankable,
    });
  }
  return reads;
}

/**
 * The single surest selection for a fixture, across the outcome models, the
 * first-team-to-score split and every supported stat line.
 *
 * `modelCandidates` are the caller's own reads ({ label, p, market, source }),
 * so the models keep their calibration and their measured bands; the stat lines
 * are added beside them with their expected total and coverage. Sorting is by
 * probability alone: "surest" is the highest number, not the biggest edge.
 */
export function surestBet({ statReads, modelCandidates = [], check = null }) {
  const candidates = [];
  for (const c of modelCandidates) {
    if (!Number.isFinite(c.p)) continue;
    candidates.push({ ...c, p: round(c.p) });
  }
  for (const r of statReads) {
    // A line read with no evidence behind either side is not a surest bet; it
    // stays in the market walk as context and never enters the ranking.
    if (!r.available || r.rankable === false || !r.lines || !r.lines.length) continue;
    const name = r.label.toLowerCase();
    const l = r.lines.find((row) => row.line === r.nearest) || r.lines[0];
    // One selection per market: the likelier side of the line nearest the
    // expected total. Taking the best of every line would just pick the tail.
    const side = l.over >= l.under ? 'over' : 'under';
    const recent = check ? check({ market: r.id, side, line: l.line }) : null;
    candidates.push({
      source: 'stat',
      market: r.id,
      label: `${side === 'over' ? 'Over' : 'Under'} ${l.line} ${name}`,
      side,
      line: l.line,
      p: side === 'over' ? l.over : l.under,
      expected: r.expected,
      coverage: r.coverage,
      ...(recent ? { recent } : {}),
    });
  }
  if (!candidates.length) return null;
  candidates.sort((a, b) => b.p - a.p || a.label.localeCompare(b.label));
  // Every candidate, ranked, so one fixture's analyzer can show the whole walk
  // instead of only the winner. The market reads travel beside it, so a thin
  // read is visible as context even though it was not ranked.
  // A candidate held back by the last-7 check stays in the list, marked, so the
  // call is visible as an investigated miss rather than a silent skip.
  // A clean last-7 verdict wins over an unchecked one, which still wins over a
  // candidate that failed: an unmeasured pick is weaker evidence, not equal.
  const open = candidates.filter((c) => !c.recent || c.recent.ok !== false);
  return {
    best: open.find((c) => c.recent && c.recent.ok === true) || open[0] || null,
    candidates,
    markets: statReads,
  };
}
