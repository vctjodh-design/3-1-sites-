'use strict';

/**
 * Scoring timings of a stored match.
 *
 * The Database tab needs more than a final score: when the goals went in, which
 * side scored first, how early, and how the goals were spread across the match.
 * The event store already carries that, but reading it per row on every request
 * means joining 97k goal events each time. So the timings are derived once, when
 * a match is written, kept in `match_scoring`, and read back as one row.
 *
 * Nothing here is guessed: an unplayed or event-less match stores null timings
 * rather than a default.
 */

const BUCKETS = [
  [1, 15],
  [16, 30],
  [31, 45],
  [46, 60],
  [61, 75],
  [76, 90],
];

/** "45+2" is minute 45; a missing value stays null. */
export function minuteValue(value) {
  const match = String(value ?? '').match(/\d+/);
  if (!match) return null;
  const minute = Number(match[0]);
  return Number.isFinite(minute) && minute >= 0 && minute <= 130 ? minute : null;
}

export function bucketOf(minute) {
  if (!Number.isFinite(minute)) return null;
  if (minute > 90) return '90+′';
  for (const [low, high] of BUCKETS) {
    if (minute >= low && minute <= high) return `${low}–${high}′`;
  }
  return null;
}

const EMPTY_BUCKETS = () => BUCKETS.map(([low, high]) => ({ label: `${low}–${high}′`, count: 0, share: 0 }));

function sideOf(goal) {
  const raw = String(goal?.side ?? '').toLowerCase();
  if (raw === '1' || raw === 'home' || raw === 'h') return 'home';
  if (raw === '2' || raw === 'away' || raw === 'a') return 'away';
  return null;
}

/**
 * Derive the scoring record from a stored match (payload + spine). The goal
 * list is soccerway's timeline; the score is the record's own final score.
 */
export function deriveScoring(record) {
  const goals = [];
  for (const goal of record?.matchEvents?.goals || []) {
    const minute = minuteValue(goal.minute);
    const side = sideOf(goal);
    if (minute === null || !side) continue;
    goals.push({ minute, side, player: goal.player || null });
  }
  goals.sort((a, b) => a.minute - b.minute);

  const homeScore = Number(record?.homeScore);
  const awayScore = Number(record?.awayScore);
  const scored = Number.isFinite(homeScore) && Number.isFinite(awayScore);
  const first = goals[0] || null;

  const buckets = EMPTY_BUCKETS();
  let late = 0;
  let firstHalf = 0;
  for (const goal of goals) {
    const label = bucketOf(goal.minute);
    const bucket = buckets.find((entry) => entry.label === label);
    if (bucket) bucket.count += 1;
    if (goal.minute >= 76) late += 1;
    if (goal.minute <= 45) firstHalf += 1;
  }
  if (goals.length) {
    for (const bucket of buckets) bucket.share = Number((bucket.count / goals.length).toFixed(4));
  }

  return {
    key: record?.key || null,
    date: record?.date || null,
    outcome: record?.outcome ?? null,
    goals_home: scored ? homeScore : null,
    goals_away: scored ? awayScore : null,
    first_goal_minute: first ? first.minute : null,
    first_goal_side: first ? first.side : null,
    first_goal_bucket: first ? bucketOf(first.minute) : null,
    goal_minutes: goals.map((goal) => goal.minute),
    goals: goals.map((goal) => ({ minute: goal.minute, side: goal.side, player: goal.player })),
    buckets,
    half_goals: [firstHalf, goals.length - firstHalf],
    late_goals: late,
    sequence: goals.map((goal) => `${goal.side === 'home' ? 'H' : 'A'}${goal.minute}`).join(','),
    total_goals: goals.length,
    source: goals.length ? 'event timeline' : scored ? 'score only (no timeline stored)' : 'unavailable',
  };
}

/* --------------------------------------------------------------- the store */

const prepared = new WeakSet();

function ensureTable(db) {
  if (prepared.has(db)) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS match_scoring (
      match_key TEXT PRIMARY KEY REFERENCES matches(key) ON DELETE CASCADE,
      date TEXT NOT NULL,
      outcome TEXT,
      goals_home INTEGER,
      goals_away INTEGER,
      first_goal_minute INTEGER,
      first_goal_side TEXT,
      first_goal_bucket TEXT,
      goal_minutes TEXT NOT NULL DEFAULT '[]',
      goals TEXT NOT NULL DEFAULT '[]',
      buckets TEXT NOT NULL DEFAULT '[]',
      half_goals TEXT NOT NULL DEFAULT '[]',
      late_goals INTEGER NOT NULL DEFAULT 0,
      sequence TEXT,
      total_goals INTEGER NOT NULL DEFAULT 0,
      source TEXT NOT NULL DEFAULT 'derived',
      written_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_scoring_date ON match_scoring (date);
    CREATE INDEX IF NOT EXISTS idx_scoring_first ON match_scoring (first_goal_bucket);
  `);
  // Earlier builds keyed this table by `key`; the layer tables all use
  // `match_key`, so the derived store is rebuilt rather than left inconsistent.
  const columns = db.prepare('PRAGMA table_info(match_scoring)').all();
  if (!columns.some((column) => column.name === 'match_key')) {
    db.exec('DROP TABLE IF EXISTS match_scoring');
    db.exec(`
      CREATE TABLE match_scoring (
        match_key TEXT PRIMARY KEY REFERENCES matches(key) ON DELETE CASCADE,
        date TEXT NOT NULL,
        outcome TEXT,
        goals_home INTEGER, goals_away INTEGER,
        first_goal_minute INTEGER, first_goal_side TEXT, first_goal_bucket TEXT,
        goal_minutes TEXT NOT NULL DEFAULT '[]',
        goals TEXT NOT NULL DEFAULT '[]',
        buckets TEXT NOT NULL DEFAULT '[]',
        half_goals TEXT NOT NULL DEFAULT '[]',
        late_goals INTEGER NOT NULL DEFAULT 0,
        sequence TEXT,
        total_goals INTEGER NOT NULL DEFAULT 0,
        source TEXT NOT NULL DEFAULT 'derived',
        written_at TEXT NOT NULL
      )
    `);
    db.exec('CREATE INDEX idx_scoring_date ON match_scoring (date)');
    db.exec('CREATE INDEX idx_scoring_first ON match_scoring (first_goal_bucket)');
  }
  prepared.add(db);
}

const toRow = (scoring) => ({
  match_key: scoring.key,
  date: scoring.date || '',
  outcome: scoring.outcome ?? null,
  goals_home: scoring.goals_home ?? null,
  goals_away: scoring.goals_away ?? null,
  first_goal_minute: scoring.first_goal_minute ?? null,
  first_goal_side: scoring.first_goal_side ?? null,
  first_goal_bucket: scoring.first_goal_bucket ?? null,
  goal_minutes: JSON.stringify(scoring.goal_minutes || []),
  goals: JSON.stringify(scoring.goals || []),
  buckets: JSON.stringify(scoring.buckets || []),
  half_goals: JSON.stringify(scoring.half_goals || []),
  late_goals: scoring.late_goals || 0,
  sequence: scoring.sequence || null,
  total_goals: scoring.total_goals || 0,
  source: scoring.source || 'derived',
  written_at: new Date().toISOString(),
});

/** Write one match's timings. Called inside the same transaction as the match. */
export function saveScoring(db, record) {
  if (!record?.key) return null;
  ensureTable(db);
  const scoring = deriveScoring(record);
  db.prepare(`
    INSERT INTO match_scoring (
      match_key, date, outcome, goals_home, goals_away, first_goal_minute, first_goal_side,
      first_goal_bucket, goal_minutes, goals, buckets, half_goals, late_goals,
      sequence, total_goals, source, written_at
    ) VALUES (
      @match_key, @date, @outcome, @goals_home, @goals_away, @first_goal_minute, @first_goal_side,
      @first_goal_bucket, @goal_minutes, @goals, @buckets, @half_goals, @late_goals,
      @sequence, @total_goals, @source, @written_at
    )
    ON CONFLICT(match_key) DO UPDATE SET
      date = excluded.date,
      outcome = excluded.outcome,
      goals_home = excluded.goals_home,
      goals_away = excluded.goals_away,
      first_goal_minute = excluded.first_goal_minute,
      first_goal_side = excluded.first_goal_side,
      first_goal_bucket = excluded.first_goal_bucket,
      goal_minutes = excluded.goal_minutes,
      goals = excluded.goals,
      buckets = excluded.buckets,
      half_goals = excluded.half_goals,
      late_goals = excluded.late_goals,
      sequence = excluded.sequence,
      total_goals = excluded.total_goals,
      source = excluded.source,
      written_at = excluded.written_at
  `).run(toRow({ ...scoring, key: record.key, date: record.date }));
  return scoring;
}

function fromRow(row) {
  if (!row) return null;
  const parse = (value, fallback) => {
    try { return JSON.parse(value); } catch { return fallback; }
  };
  return {
    key: row.match_key,
    date: row.date,
    outcome: row.outcome,
    goals_home: row.goals_home,
    goals_away: row.goals_away,
    first_goal_minute: row.first_goal_minute,
    first_goal_side: row.first_goal_side,
    first_goal_bucket: row.first_goal_bucket,
    goal_minutes: parse(row.goal_minutes, []),
    goals: parse(row.goals, []),
    buckets: parse(row.buckets, []),
    half_goals: parse(row.half_goals, []),
    late_goals: row.late_goals,
    sequence: row.sequence,
    total_goals: row.total_goals,
    source: row.source,
  };
}

export function readScoring(db, key) {
  try {
    ensureTable(db);
    return fromRow(db.prepare('SELECT * FROM match_scoring WHERE match_key = ?').get(String(key)));
  } catch {
    return null;
  }
}

/** First-goal timings for a whole page of rows in one query. */
export function scoringForKeys(db, keys) {
  const out = new Map();
  if (!keys?.length) return out;
  try {
    ensureTable(db);
    const placeholders = keys.map(() => '?').join(',');
    for (const row of db.prepare(`SELECT * FROM match_scoring WHERE match_key IN (${placeholders})`).all(...keys.map(String))) {
      out.set(row.match_key, fromRow(row));
    }
  } catch {
    return out;
  }
  return out;
}

export function scoringStats(db) {
  try {
    ensureTable(db);
    const total = db.prepare('SELECT COUNT(*) AS n FROM match_scoring').get().n;
    const withTimeline = db.prepare("SELECT COUNT(*) AS n FROM match_scoring WHERE total_goals > 0").get().n;
    const withFirst = db.prepare('SELECT COUNT(*) AS n FROM match_scoring WHERE first_goal_minute IS NOT NULL').get().n;
    const firstGoal = db.prepare(`
      SELECT COALESCE(first_goal_bucket, 'none') AS bucket, COUNT(*) AS n
        FROM match_scoring GROUP BY bucket ORDER BY bucket
    `).all();
    return {
      total,
      withTimeline,
      withFirstGoal: withFirst,
      firstGoal: Object.fromEntries(firstGoal.map((row) => [row.bucket, row.n])),
    };
  } catch {
    return null;
  }
}

/* ------------------------------------------------------ the analysis read */

function windowRow(rows, teamId, size) {
  const row = rows.find((entry) => entry.team_id === teamId && entry.window === size);
  if (!row) return null;
  return {
    played: row.played,
    wins: row.wins,
    draws: row.draws,
    losses: row.losses,
    goalsFor: row.goals_for,
    goalsAgainst: row.goals_against,
    ppg: row.ppg,
    cleanSheets: row.clean_sheets,
    failedToScore: row.failed_to_score,
    homePpg: row.home_ppg,
    awayPpg: row.away_ppg,
    formPts: row.form_pts,
    form: row.form_string,
    restDays: row.rest_days,
    last14: row.matches_last_14d,
  };
}

function sideWindows(rows, teamId, fallback) {
  const summary = {
    5: teamId ? windowRow(rows, teamId, 5) : null,
    10: teamId ? windowRow(rows, teamId, 10) : null,
    20: teamId ? windowRow(rows, teamId, 20) : null,
  };
  if (summary[5] || summary[10] || summary[20]) return summary;
  // No rolling window stored for this match: fall back to the pre-match
  // feature row, which does carry the last-five results string and the season
  // totals. Marked with null win counts so the page cannot read it as a five
  // match record.
  if (!fallback || !fallback.mp) return null;
  return {
    5: {
      played: fallback.mp ?? null,
      wins: null,
      draws: null,
      losses: null,
      goalsFor: fallback.gf ?? null,
      goalsAgainst: fallback.ga ?? null,
      ppg: fallback.ppg ?? null,
      form: fallback.form5 ?? null,
      formPts: fallback.formPts ?? null,
      restDays: fallback.restDays ?? null,
      source: 'pre-match feature row · season totals',
    },
    10: null,
    20: null,
  };
}

/**
 * The Analysis tab's stored counterpart: the same pre-kickoff form windows,
 * venue splits, table position, rest and head-to-head, plus the scoring timings.
 * It reads only stored rows, so a Database row can show the analysis the match
 * page derives from its live payload.
 */
export function analysisFor(db, key) {
  ensureTable(db);
  const match = db.prepare('SELECT date, home, away, outcome, home_score, away_score FROM matches WHERE key = ?').get(String(key));
  const scoring = readScoring(db, key);
  if (!match) return { scoring, form: null, venue: null, table: null, rest: null, h2h: null };

  let features = null;
  try {
    const row = db.prepare('SELECT body FROM match_features WHERE key = ?').get(String(key));
    if (row) features = JSON.parse(row.body);
  } catch { features = null; }

  let facts = null;
  try {
    facts = db.prepare('SELECT home_team_id, away_team_id, referee, venue FROM match_facts WHERE match_key = ?').get(String(key));
  } catch { facts = null; }

  let windows = [];
  try {
    windows = db.prepare('SELECT * FROM team_windows WHERE match_key = ? ORDER BY window').all(String(key));
  } catch { windows = []; }

  return {
    scoring,
    form: {
      home: sideWindows(windows, facts?.home_team_id, features?.home),
      away: sideWindows(windows, facts?.away_team_id, features?.away),
    },
    venue: {
      home: features?.home?.venueForm ?? null,
      away: features?.away?.venueForm ?? null,
    },
    table: {
      home: features?.home ? { pos: features.home.pos, pts: features.home.pts, ppg: features.home.ppg, gd: features.home.gd, mp: features.home.mp } : null,
      away: features?.away ? { pos: features.away.pos, pts: features.away.pts, ppg: features.away.ppg, gd: features.away.gd, mp: features.away.mp } : null,
    },
    rest: { home: features?.home?.restDays ?? null, away: features?.away?.restDays ?? null },
    h2h: features?.h2h || null,
    goals: {
      first: scoring?.first_goal_minute ?? null,
      firstSide: scoring?.first_goal_side ?? null,
      meanMinute: scoring?.total_goals ? Number((scoring.goal_minutes.reduce((a, b) => a + b, 0) / scoring.total_goals).toFixed(1)) : null,
      latest: scoring?.goal_minutes?.length ? Math.max(...scoring.goal_minutes) : null,
    },
  };
}
