/**
 * Why a market pick fails, read from the record's explained reasons.
 *
 * Every finished match carries `match_mechanisms`: the mechanisms the causal
 * engine derived from the event timeline and box score — a goalkeeper who
 * over-performed, a bench goal, a halftime swing, a headed or penalty goal, a
 * comeback, a depleted backline. Those are the "explanations". This module asks
 * one question of them: when that reason was present, how often did the pick
 * fail?
 *
 * The leak rule is the same as everywhere else in the unexpected tab. Every
 * number here is built from matches dated strictly before the fixture being
 * read: the failure rate of each reason, the league's tendency to produce it,
 * and each team's tendency to produce it. A reason is never read from the
 * fixture itself, because its mechanisms only exist after the final whistle.
 *
 * Two estimates come out of it:
 *
 *   reason rate  — how often this fixture is likely to show the reason, from
 *                  the two teams' and the competition's past behaviour
 *                  (smoothed toward the league, then the record);
 *   failure lift — how much more often the outcome failed historically when
 *                  the reason was present than it failed overall.
 *
 * Their product is the extra failure risk that reason puts on the pick. Rare
 * reasons are kept: the list is cut by contribution (1% of failure risk), not
 * by how often the reason appears.
 */
import Database from 'better-sqlite3';

/* --------------------------------------------------------------- the labels */

export const REASON_LABELS = {
  post_halftime_swing: 'control swung after half-time',
  scored_from_bench: 'a substitute scored',
  bench_decided_late: 'the bench decided it late',
  gk_underperformed_post_shot: 'the goalkeeper under-performed',
  gk_overperformed_post_shot: 'the goalkeeper over-performed',
  box_dominance_first_half: 'one side dominated the box early',
  backline_depleted: 'a depleted backline',
  goalkeeper_unavailable: 'the first-choice goalkeeper was missing',
  defensive_error_led_to_goal: 'a defensive error led to a goal',
  scored_via_cross: 'a goal came from a cross',
  scored_from_rebound: 'a goal came from a rebound',
  came_from_behind: 'a comeback',
  low_block_first_half: 'a low block held the first half',
  benefited_from_own_goal: 'an own goal',
  no_box_entry_first_half: 'no box entry in the first half',
  scored_headed: 'a headed goal',
  scored_penalty: 'a penalty',
  triple_sub_refresh: 'a triple substitution',
  halftime_double_sub: 'a double substitution at half-time',
  halftime_reshape: 'a half-time reshape',
  depletion_punished_by_cross: 'a depleted side punished by a cross',
};

export const reasonLabel = (tag) => REASON_LABELS[tag] || String(tag || '').replace(/_/g, ' ');

// Tags stored from the losing end duplicate the acting side, and one tag only
// describes how much the record knows. Same rules lib/scorelines.js counts by.
const COUNTERPART = new Set([
  'conceded_late_after_bench',
  'lost_control_after_halftime',
  'pinned_opponent_first_half',
  'led_then_lost',
  'conceded_to_bench',
  'conceded_headed',
  'conceded_via_cross',
  'conceded_from_rebound',
  'conceded_penalty',
  'profited_from_opponent_gk',
  'profited_from_opponent_error',
  'denied_by_opponent_gk',
]);
const NOT_A_REASON = new Set(['thin_form_evidence']);

const GROUPS = ['result', 'goals', 'btts', 'timing'];
const OUTCOMES = [
  'home_win', 'draw', 'away_win',
  'over25', 'under25',
  'btts_yes', 'btts_no',
  'goal_1_21', 'goal_22_90', 'no_goal',
];

const MIN_SUPPORT = 200; // matches a reason needs before its failure rate is used
const MIN_SHARE = 0.01; // a reason enters the list at 1% of failure risk
const MIN_LIFT = 1.05; // below this the reason does not separate failures
const MIN_DELTA = 0.015; // and it must move the failure rate at least 1.5 points
const PRIOR_MATCHES = 10; // smoothing weight toward the league rate
const MAX_RATE = 0.6; // a reason shown by more than this is not a reason

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const round = (v, p = 3) => (Number.isFinite(v) ? Number(v.toFixed(p)) : null);

/* ------------------------------------------------------------------ outcomes */

function truthOf(row) {
  const hs = row.hs;
  const as = row.as_;
  const scored = hs !== null && hs !== undefined && as !== null && as !== undefined;
  const tg = scored ? Number(hs) + Number(as) : null;
  return {
    result: scored ? (hs > as ? 'home_win' : hs === as ? 'draw' : 'away_win') : null,
    goals: tg === null ? null : tg >= 3 ? 'over25' : 'under25',
    btts: scored ? (hs > 0 && as > 0 ? 'btts_yes' : 'btts_no') : null,
    timing: tg === null
      ? null
      : tg === 0
        ? 'no_goal'
        : row.fg === null || row.fg === undefined
          ? null
          : Number(row.fg) <= 21 ? 'goal_1_21' : 'goal_22_90',
  };
}

/* --------------------------------------------------------------- the profile */

let db = null;
function database() {
  if (!db) db = new Database('data/history.sqlite', { readonly: true, fileMustExist: true });
  return db;
}

const cache = new Map();

/**
 * Everything the reasons need, from matches dated strictly before `date`:
 * each outcome's failure rate overall and per reason, plus how often each team,
 * league and the record as a whole produce each reason.
 *
 * Cached per date; the board reads one date at a time and the cache is small.
 */
export function reasonProfileBefore(date) {
  const key = String(date);
  const hit = cache.get(key);
  if (hit) return hit;

  const rows = database()
    .prepare(
      `select m.key, m.home, m.away, m.league, m.home_score as hs, m.away_score as as_,
              s.first_goal_minute as fg
         from matches m
         left join match_scoring s on s.match_key = m.key
        where m.date < ? and m.home_score is not null and m.away_score is not null`
    )
    .all(key);

  const byKey = new Map();
  for (const row of rows) byKey.set(row.key, row);

  // Reason presence per match, already merged and filtered.
  let tagRows = [];
  try {
    tagRows = database()
      .prepare(
        `select mm.match_key as key, mm.tag, mm.side
           from match_mechanisms mm
           join matches m on m.key = mm.match_key
          where m.date < ?`
      )
      .all(key);
  } catch {
    tagRows = [];
  }

  const reasonsOf = new Map();
  for (const row of tagRows) {
    if (NOT_A_REASON.has(row.tag) || COUNTERPART.has(row.tag)) continue;
    if (!byKey.has(row.key)) continue;
    let set = reasonsOf.get(row.key);
    if (!set) {
      set = new Map();
      reasonsOf.set(row.key, set);
    }
    const entry = set.get(row.tag) || { home: false, away: false, both: false };
    if (row.side === 'home') entry.home = true;
    else if (row.side === 'away') entry.away = true;
    else entry.both = true;
    set.set(row.tag, entry);
  }

  /* ---- failure rates per outcome, overall and per reason ---- */
  const stats = {};
  for (const id of OUTCOMES) stats[id] = { total: 0, failed: 0, tags: new Map() };
  const leagueOutcomes = new Map();

  for (const row of rows) {
    const truth = truthOf(row);
    const tags = reasonsOf.get(row.key);
    let leagueBucket = null;
    if (row.league && truth.result) {
      leagueBucket = leagueOutcomes.get(row.league);
      if (!leagueBucket) {
        leagueBucket = { n: 0, hits: new Map() };
        leagueOutcomes.set(row.league, leagueBucket);
      }
      leagueBucket.n += 1;
      for (const group of GROUPS) {
        if (truth[group]) leagueBucket.hits.set(truth[group], (leagueBucket.hits.get(truth[group]) || 0) + 1);
      }
    }
    for (const group of GROUPS) {
      const actual = truth[group];
      if (!actual) continue;
      for (const id of OUTCOMES) {
        if (!idIsInGroup(id, group)) continue;
        const s = stats[id];
        const failed = actual !== id;
        s.total += 1;
        if (failed) s.failed += 1;
        if (!tags) continue;
        for (const tag of tags.keys()) {
          let entry = s.tags.get(tag);
          if (!entry) {
            entry = { n: 0, failed: 0 };
            s.tags.set(tag, entry);
          }
          entry.n += 1;
          if (failed) entry.failed += 1;
        }
      }
    }
  }

  for (const s of Object.values(stats)) {
    s.base = s.total ? s.failed / s.total : null;
    for (const entry of s.tags.values()) {
      entry.failRate = entry.n ? entry.failed / entry.n : null;
      entry.lift = s.base && entry.failRate !== null ? entry.failRate / s.base : null;
    }
  }

  /* ---- how often each team / league / the record shows each reason ---- */
  const team = new Map();
  const league = new Map();
  const global = { n: 0, tags: new Map() };
  const bump = (bucket, tags) => {
    bucket.n += 1;
    if (!tags) return;
    for (const tag of tags.keys()) bucket.tags.set(tag, (bucket.tags.get(tag) || 0) + 1);
  };
  for (const row of rows) {
    const tags = reasonsOf.get(row.key);
    for (const name of [row.home, row.away]) {
      if (!name) continue;
      let bucket = team.get(name);
      if (!bucket) {
        bucket = { n: 0, tags: new Map() };
        team.set(name, bucket);
      }
      bump(bucket, tags);
    }
    if (row.league) {
      let bucket = league.get(row.league);
      if (!bucket) {
        bucket = { n: 0, tags: new Map() };
        league.set(row.league, bucket);
      }
      bump(bucket, tags);
    }
    bump(global, tags);
  }

  const profile = { date: key, stats, team, league, global, leagueOutcomes };
  cache.set(key, profile);
  while (cache.size > 8) cache.delete(cache.keys().next().value);
  return profile;
}

function idIsInGroup(id, group) {
  if (group === 'result') return id === 'home_win' || id === 'draw' || id === 'away_win';
  if (group === 'goals') return id === 'over25' || id === 'under25';
  if (group === 'btts') return id === 'btts_yes' || id === 'btts_no';
  if (group === 'timing') return id === 'goal_1_21' || id === 'goal_22_90' || id === 'no_goal';
  return false;
}

/* ---------------------------------------------------------------- the watch */

/**
 * The outcome's own historical rate in this competition, smoothed toward the
 * record. It is the baseline a market with no stored price is judged against.
 */
export function leagueBaseRate(profile, league, outcomeId) {
  const globalStat = profile.stats[outcomeId];
  const globalRate = globalStat && globalStat.base !== null ? 1 - globalStat.base : 0.5;
  const bucket = league ? profile.leagueOutcomes.get(league) : null;
  if (!bucket || bucket.n < 40) return globalRate;
  const hits = bucket.hits.get(outcomeId) || 0;
  return (hits + globalRate * 40) / (bucket.n + 40);
}

const rateOf = (bucket, tag, prior) => {
  const n = bucket ? bucket.n : 0;
  const hits = bucket ? bucket.tags.get(tag) || 0 : 0;
  return (hits + prior * PRIOR_MATCHES) / (n + PRIOR_MATCHES);
};

/**
 * The reasons this pick has failed for, projected onto this fixture.
 *
 * `fragility` is the extra failure probability those reasons carry, in
 * probability points — not a forecast of the result, and not allowed to exceed
 * the outcome's own failure rate. `reasons` keeps every reason contributing at
 * least 1% of failure risk, so a rare but sharp failure mode is not dropped.
 */
export function failureWatchFor(profile, row, outcomeId, { limit = 5 } = {}) {
  const stat = profile.stats[outcomeId];
  if (!stat || stat.base === null) return { reasons: [], fragility: 0, baseFail: null, support: 0 };
  const league = profile.league.get(row.league);
  const homeBucket = profile.team.get(row.home);
  const awayBucket = profile.team.get(row.away);

  const reasons = [];
  for (const [tag, entry] of stat.tags) {
    if (entry.n < MIN_SUPPORT || entry.failRate === null) continue;
    // A tag that all but determines the outcome (a comeback can never be a
    // draw) explains the definition, not the failure. It is not shown.
    if (entry.failRate > 0.97) continue;
    const delta = entry.failRate - stat.base;
    if (delta < MIN_DELTA || entry.lift === null || entry.lift < MIN_LIFT) continue;
    const prior = league && league.n >= 20
      ? rateOf(league, tag, rateOf(profile.global, tag, 0.05))
      : rateOf(profile.global, tag, 0.05);
    const homeRate = rateOf(homeBucket, tag, prior);
    const awayRate = rateOf(awayBucket, tag, prior);
    const rate = clamp(1 - (1 - homeRate) * (1 - awayRate), 0.01, MAX_RATE);
    const contribution = delta * rate;
    if (contribution < MIN_SHARE) continue;
    reasons.push({
      tag,
      label: reasonLabel(tag),
      rate: round(rate),
      failRate: round(entry.failRate),
      baseFail: round(stat.base),
      lift: round(entry.lift, 2),
      delta: round(delta),
      support: entry.n,
      contribution: round(contribution),
    });
  }

  reasons.sort((a, b) => b.contribution - a.contribution);
  const kept = reasons.slice(0, limit);
  const fragility = clamp(
    reasons.reduce((sum, reason) => sum + reason.contribution, 0),
    0,
    Math.min(0.6, Math.max(0, 1 - stat.base))
  );

  return {
    reasons: kept,
    fragility: round(fragility, 3),
    baseFail: round(stat.base),
    support: stat.total,
    counted: reasons.length,
  };
}
