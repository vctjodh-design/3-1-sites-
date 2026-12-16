/**
 * The models read the database, not engineered features.
 *
 * A fixture's input is a straight projection of recorded rows:
 *
 *   fixture_*   the fixture's own recorded 1X2 prices and kick-off time
 *   <side>_<n>  that side's n-th most recent stored match, one row per match,
 *               carrying the columns the database actually stores for it:
 *               the score, the half-time score, the team's own xG, shots,
 *               possession, passes, corners, tackles and interceptions, and the
 *               closing prices of that match.
 *
 * Nothing is averaged, summed, differenced or rolled up. There is no form
 * string, no points total, no goal difference, no table position, no Elo and no
 * "gap" column: every value below is copied from a stored column. A match the
 * database does not hold leaves its row empty and its `present` column 0, so a
 * thin history is visible as thin data rather than as a fabricated average.
 *
 * Sides are never aligned: `home_score` is the home side's score and `is_home`
 * says whether the team of that row played at home. The model learns the
 * alignment; the loader does not perform it.
 *
 * Leakage is prevented by construction: a row enters a team's history only if
 * its date is strictly earlier than the fixture's date, and every fixture is
 * snapshotted before that day's results are applied.
 */

/** Matches per side that make up the input. */
export const RAW_WINDOW = 5;

/**
 * Columns kept from each stored match, in order. Each name is a column of
 * `matches`, `team_match_stats`, `match_facts` or `odds_snapshots`; `present`
 * records whether the row exists at all.
 */
export const HISTORY_FIELDS = [
  'present',
  'is_home',
  'home_score',
  'away_score',
  'ht_home',
  'ht_away',
  'xg',
  'xga',
  'shots',
  'shots_on_target',
  'big_chances',
  'possession',
  'pass_accuracy',
  'corners',
  'tackles',
  'interceptions',
  'close_home',
  'close_draw',
  'close_away',
];

/** Columns taken from the fixture itself. */
export const FIXTURE_FIELDS = ['close_home', 'close_draw', 'close_away', 'price_known', 'kickoff_minutes'];

const LABELS = {
  present: 'match recorded',
  is_home: 'played at home',
  home_score: 'home goals',
  away_score: 'away goals',
  ht_home: 'half-time home goals',
  ht_away: 'half-time away goals',
  xg: 'xG',
  xga: 'xG conceded',
  shots: 'shots',
  shots_on_target: 'shots on target',
  big_chances: 'big chances',
  possession: 'possession %',
  pass_accuracy: 'pass accuracy %',
  corners: 'corners',
  tackles: 'tackles',
  interceptions: 'interceptions',
  close_home: 'closing price 1',
  close_draw: 'closing price X',
  close_away: 'closing price 2',
  price_known: 'closing price recorded',
  kickoff_minutes: 'kick-off minute of day',
};

const SOURCES = {
  present: 'matches',
  is_home: 'team_match_stats',
  home_score: 'matches.home_score',
  away_score: 'matches.away_score',
  ht_home: 'match_facts.ht_home',
  ht_away: 'match_facts.ht_away',
  xg: 'team_match_stats.xg',
  xga: 'team_match_stats.xga',
  shots: 'team_match_stats.shots',
  shots_on_target: 'team_match_stats.shots_on_target',
  big_chances: 'team_match_stats.big_chances',
  possession: 'team_match_stats.possession',
  pass_accuracy: 'team_match_stats.pass_accuracy',
  corners: 'team_match_stats.corners',
  tackles: 'team_match_stats.tackles',
  interceptions: 'team_match_stats.interceptions',
  close_home: 'odds_snapshots (close)',
  close_draw: 'odds_snapshots (close)',
  close_away: 'odds_snapshots (close)',
  price_known: 'odds_snapshots (close)',
  kickoff_minutes: 'matches.time',
};

/** Order of the model's input vector; every entry names a stored column. */
export const RAW_INPUTS = [
  ...FIXTURE_FIELDS.map((field) => `fixture_${field}`),
  ...['home', 'away'].flatMap((side) =>
    Array.from({ length: RAW_WINDOW }, (_, index) =>
      HISTORY_FIELDS.map((field) => `${side}_${index + 1}_${field}`),
    ).flat(),
  ),
];

const PRICE_FIELD = /close_(home|draw|away)$|price_known$/;

/**
 * The same block without a price anywhere. The deep RL model is odds-free by
 * contract, so its environment may only see these columns.
 */
export const RAW_ODDS_FREE = RAW_INPUTS.filter((name) => !PRICE_FIELD.test(name));

/** Human and machine description of one input, for the provenance table. */
export function describeInput(name) {
  const fixture = name.startsWith('fixture_');
  const rest = fixture ? name.slice('fixture_'.length) : name;
  if (fixture) {
    return { name, label: `Fixture · ${LABELS[rest] || rest}`, source: SOURCES[rest] || 'database', field: rest, side: null, order: null };
  }
  const [, side, order, ...field] = name.split('_');
  const key = field.join('_');
  return {
    name,
    label: `${side === 'home' ? 'Home' : 'Away'} · match ${Number(order)} · ${LABELS[key] || key}`,
    source: `Stored match ${Number(order)} ago · ${SOURCES[key] || 'database'}`,
    field: key,
    side,
    order: Number(order),
  };
}

function number(value) {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function kickoffMinutes(time) {
  const match = String(time || '').match(/^(\d{1,2}):(\d{2})/);
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

/* ------------------------------------------------------------- stored rows */

/**
 * Every stored match with the columns the input reads, keyed for lookup.
 * One pass over four tables instead of a join per fixture.
 */
export function loadRecords(db) {
  const matches = db
    .prepare(
      `SELECT key, date, time, home, away, home_score, away_score, outcome
         FROM matches
        ORDER BY date, time, key`,
    )
    .all();
  const stats = new Map();
  for (const row of db.prepare('SELECT * FROM team_match_stats').all()) {
    stats.set(`${row.match_key}|${row.is_home}`, row);
  }
  const facts = new Map();
  for (const row of db.prepare('SELECT match_key, ht_home, ht_away FROM match_facts').all()) {
    facts.set(row.match_key, row);
  }
  const odds = new Map();
  for (const row of db
    .prepare("SELECT match_key, home, draw, away FROM odds_snapshots WHERE phase = 'close' ORDER BY captured_at")
    .all()) {
    odds.set(row.match_key, row);
  }
  return { matches, stats, facts, odds };
}

/** One history row for `team` from a stored match. */
function historyRow(loaded, match, team) {
  const isHome = match.home === team;
  const stats = loaded.stats.get(`${match.key}|${isHome ? 1 : 0}`) || null;
  const facts = loaded.facts.get(match.key) || null;
  const odds = loaded.odds.get(match.key) || null;
  const raw = {
    is_home: isHome ? 1 : 0,
    home_score: number(match.home_score),
    away_score: number(match.away_score),
    ht_home: number(facts?.ht_home),
    ht_away: number(facts?.ht_away),
    xg: number(stats?.xg),
    xga: number(stats?.xga),
    shots: number(stats?.shots),
    shots_on_target: number(stats?.shots_on_target),
    big_chances: number(stats?.big_chances),
    possession: number(stats?.possession),
    pass_accuracy: number(stats?.pass_accuracy),
    corners: number(stats?.corners),
    tackles: number(stats?.tackles),
    interceptions: number(stats?.interceptions),
    close_home: number(odds?.home),
    close_draw: number(odds?.draw),
    close_away: number(odds?.away),
  };
  if (!stats) {
    // No per-team row: fall back to the score columns of the match itself, in
    // the side the match's own home/away columns assign. Nothing is inferred.
    raw.is_home = isHome ? 1 : 0;
  }
  return raw;
}

/** The input vector for one fixture, as named stored values. */
export function recordFor(loaded, { date, home, away, time, price = null }) {
  const values = {};
  const rows = { home: [], away: [] };
  const history = new Map([
    ['home', []],
    ['away', []],
  ]);
  for (const match of loaded.matches) {
    if (match.date >= date) break;
    if (match.home !== home && match.away !== home) {
      if (match.home !== away && match.away !== away) continue;
    }
    if (match.home === home || match.away === home) history.get('home').push(match);
    if (match.home === away || match.away === away) history.get('away').push(match);
  }

  const price3 = price ? price.map((value) => number(value)) : null;
  const stored = price3 && price3.every((value) => Number.isFinite(value)) ? price3 : null;
  values.fixture_close_home = stored ? stored[0] : null;
  values.fixture_close_draw = stored ? stored[1] : null;
  values.fixture_close_away = stored ? stored[2] : null;
  values.fixture_price_known = stored ? 1 : 0;
  values.fixture_kickoff_minutes = kickoffMinutes(time);

  for (const side of ['home', 'away']) {
    const team = side === 'home' ? home : away;
    const recent = history.get(side).slice(-RAW_WINDOW).reverse();
    rows[side] = recent.map((match) => ({ key: match.key, date: match.date, ...historyRow(loaded, match, team) }));
    for (let index = 0; index < RAW_WINDOW; index += 1) {
      const row = rows[side][index] || null;
      values[`${side}_${index + 1}_present`] = row ? 1 : 0;
      for (const field of HISTORY_FIELDS) {
        if (field === 'present') continue;
        values[`${side}_${index + 1}_${field}`] = row ? row[field] : null;
      }
    }
  }

  return { values, rows };
}

/** The same block for a match already in the corpus, keyed by its own key. */
export function recordFromKey(db, key) {
  const match = db
    .prepare('SELECT key, date, time, home, away FROM matches WHERE key = ?')
    .get(String(key));
  if (!match) return null;
  const loaded = loadRecords(db);
  const price = loaded.odds.get(match.key);
  return recordFor(loaded, {
    date: match.date,
    time: match.time,
    home: match.home,
    away: match.away,
    price: price ? [price.home, price.draw, price.away] : null,
  });
}

/**
 * Every finished match as a training row. Same-day fixtures are snapshotted
 * from the state left by earlier dates, so a result can never reach its own
 * input or a fixture on the same afternoon.
 */
export function rawExamples(db) {
  const loaded = loadRecords(db);
  const byTeam = new Map();
  const examples = [];
  const push = (match) => {
    for (const team of [match.home, match.away]) {
      if (!byTeam.has(team)) byTeam.set(team, []);
      byTeam.get(team).push(match);
    }
  };

  let index = 0;
  const finished = loaded.matches.filter((match) => match.home && match.away);
  while (index < finished.length) {
    const date = finished[index].date;
    const day = [];
    while (index < finished.length && finished[index].date === date) {
      day.push(finished[index]);
      index += 1;
    }
    for (const match of day) {
      const stored = loaded.odds.get(match.key) || null;
      const { values } = recordFor(
        { ...loaded, matches: [] },
        {
          date: match.date,
          time: match.time,
          home: match.home,
          away: match.away,
          price: stored ? [stored.home, stored.draw, stored.away] : null,
        },
      );
      // Fill the history from the per-team index built from earlier dates only.
      for (const side of ['home', 'away']) {
        const team = side === 'home' ? match.home : match.away;
        const recent = (byTeam.get(team) || []).slice(-RAW_WINDOW).reverse();
        for (let position = 0; position < RAW_WINDOW; position += 1) {
          const prior = recent[position];
          const prefix = `${side}_${position + 1}`;
          values[`${prefix}_present`] = prior ? 1 : 0;
          if (!prior) {
            for (const field of HISTORY_FIELDS) if (field !== 'present') values[`${prefix}_${field}`] = null;
            continue;
          }
          const row = historyRow(loaded, prior, team);
          for (const field of HISTORY_FIELDS) if (field !== 'present') values[`${prefix}_${field}`] = row[field];
        }
      }
      examples.push({
        key: match.key,
        date: match.date,
        outcome: match.outcome,
        goalsHome: number(match.home_score),
        goalsAway: number(match.away_score),
        values,
      });
    }
    for (const match of day) push(match);
  }
  return examples;
}

/** Counts of what is actually present, for the provenance panel. */
export function describeRecord(values) {
  const inputs = RAW_INPUTS.map((name) => {
    const info = describeInput(name);
    const value = values[name];
    const real = value !== null && value !== undefined && Number.isFinite(Number(value));
    return {
      ...info,
      value: real ? Number(value) : null,
      status: real ? 'real' : 'missing',
      note: real ? null : 'not recorded in the database for this match',
    };
  });
  const real = inputs.filter((entry) => entry.status === 'real').length;
  return {
    inputs,
    coverage: { total: inputs.length, real, imputed: 0, missing: inputs.length - real },
  };
}
