/**
 * Matches divided by scoreline, then by the reasons the record says decided them.
 *
 * Every finished match carries `match_mechanisms` rows: the mechanisms the causal
 * engine derived from the event timeline, the box score and the second-half
 * windows — a bench goal, a comeback, a goalkeeper who under-performed, a
 * depleted backline. Those rows are the reasons. This module groups them first by
 * exact score, then counts how much more often each reason shows up inside that
 * score than it does across every stored match.
 *
 * Two facts about the stored tags shape the counting:
 *   - six mechanisms are written from both ends of one event (a bench goal and
 *     the goal conceded to that bench, a comeback and the lead given up). The two
 *     rows cover exactly the same matches, so the counterpart is dropped and one
 *     reason is counted, named after what the acting side did;
 *   - a tag present in most matches cannot explain why one match differed from
 *     another. It stays in the table with its lift of 1.0, but it is never named
 *     as a match's decisive reason.
 *
 * Read-only. The index is built once per process and rebuilt when the record
 * moves, so a Process run cannot leave the tab quoting stale counts.
 */
import { getDb } from './storage.js';
import { listUpcoming } from './upcoming.js';

// Tags that describe how much the record knows, not how the match was decided.
export const NOT_A_REASON = new Set(['thin_form_evidence']);

// mechanism stored from the losing end → the reason it belongs to.
export const COUNTERPART = {
  conceded_late_after_bench: 'bench_decided_late',
  lost_control_after_halftime: 'post_halftime_swing',
  pinned_opponent_first_half: 'low_block_first_half',
  led_then_lost: 'came_from_behind',
  conceded_to_bench: 'scored_from_bench',
  conceded_headed: 'scored_headed',
  conceded_via_cross: 'scored_via_cross',
  conceded_from_rebound: 'scored_from_rebound',
  conceded_penalty: 'scored_penalty',
  profited_from_opponent_gk: 'gk_underperformed_post_shot',
  profited_from_opponent_error: 'defensive_error_led_to_goal',
  denied_by_opponent_gk: 'gk_overperformed_post_shot',
};

const UBIQUITOUS_RATE = 0.6;
const round = (value, places = 4) => Math.round(value * 10 ** places) / 10 ** places;

let cache = null;
let cacheStamp = null;

function stampOf(db) {
  const row = db.prepare(`
    SELECT (SELECT COUNT(*) FROM matches) || ':' ||
           (SELECT COALESCE(MAX(date), '') FROM matches) || ':' ||
           (SELECT COUNT(*) FROM match_mechanisms) || ':' ||
           (SELECT COALESCE(MAX(created_at), '') FROM match_mechanisms) AS stamp
  `).get();
  return row ? String(row.stamp) : '';
}

function carrierOf(entry) {
  const home = entry.home ?? -1;
  const away = entry.away ?? -1;
  if (home >= 0 && away >= 0 && Math.abs(home - away) <= 0.05) return 'both';
  return home >= away ? 'home' : 'away';
}

/* ------------------------------------------------------------------- the index */

export function loadScorelineIndex({ force = false } = {}) {
  const db = getDb();
  const stamp = stampOf(db);
  if (!force && cache && cacheStamp === stamp) return cache;

  const matches = new Map();
  for (const row of db.prepare(`
    SELECT key, date, league, home, away, home_score, away_score
      FROM matches
     WHERE home_score IS NOT NULL AND away_score IS NOT NULL
  `).all()) {
    matches.set(row.key, {
      key: row.key,
      date: row.date,
      league: row.league,
      home: row.home,
      away: row.away,
      score: `${row.home_score}-${row.away_score}`,
      outcome: row.home_score > row.away_score ? '1' : row.home_score < row.away_score ? '2' : 'X',
      reasons: new Map(),
    });
  }
  const stored = matches.size;

  let tagRows = 0;
  for (const row of db.prepare('SELECT match_key, tag, side, weight FROM match_mechanisms').all()) {
    const match = matches.get(row.match_key);
    if (!match || NOT_A_REASON.has(row.tag) || COUNTERPART[row.tag]) continue;
    const weight = Number(row.weight) || 0.5;
    const entry = match.reasons.get(row.tag) || { home: null, away: null };
    if (row.side === 'home' || row.side === 'away') {
      entry[row.side] = Math.max(entry[row.side] ?? 0, weight);
    }
    match.reasons.set(row.tag, entry);
    tagRows += 1;
  }

  const tagged = [...matches.values()].filter((match) => match.reasons.size);
  const total = tagged.length;

  const tagTotals = new Map();
  for (const match of tagged) {
    for (const tag of match.reasons.keys()) tagTotals.set(tag, (tagTotals.get(tag) || 0) + 1);
  }
  const rateOf = (tag) => (tagTotals.get(tag) || 0) / (total || 1);
  const decisive = (tag) => rateOf(tag) <= UBIQUITOUS_RATE;

  const byScore = new Map();
  for (const match of tagged) {
    if (!byScore.has(match.score)) byScore.set(match.score, []);
    byScore.get(match.score).push(match);
  }

  const scores = new Map();
  for (const [score, group] of byScore) scores.set(score, summariseScore(score, group, rateOf, decisive));

  const scorelineList = [...scores.values()].sort((a, b) => b.matches - a.matches);

  // For each reason, the scorelines it actually produces.
  const reasonView = new Map();
  for (const line of scorelineList) {
    for (const reason of line.reasons) {
      if (!reasonView.has(reason.tag)) reasonView.set(reason.tag, { tag: reason.tag, matches: 0, scorelines: [] });
      const view = reasonView.get(reason.tag);
      view.scorelines.push({
        score: line.score,
        matches: reason.matches,
        shareOfReason: 0,
        shareOfScoreline: reason.share,
        lift: reason.lift,
      });
    }
  }
  for (const [tag, view] of reasonView) {
    view.matches = tagTotals.get(tag) || 0;
    for (const entry of view.scorelines) entry.shareOfReason = view.matches ? round(entry.matches / view.matches) : 0;
    view.scorelines.sort((a, b) => b.matches - a.matches);
    view.scorelines = view.scorelines.slice(0, 8);
  }

  const byDate = new Map();
  for (const match of matches.values()) {
    if (!byDate.has(match.date)) byDate.set(match.date, []);
    byDate.get(match.date).push(match);
  }

  cache = {
    stamp,
    totals: { matches: stored, withMechanisms: total, tagRows, scorelines: scores.size, reasons: tagTotals.size },
    scores,
    scorelineList,
    reasons: [...reasonView.values()].sort((a, b) => b.matches - a.matches),
    byDate,
  };
  cacheStamp = stamp;
  return cache;
}

function summariseScore(score, group, rateOf, decisive) {
  const n = group.length;
  const reasonHits = new Map();
  const dominant = new Map();
  const signatures = new Map();

  for (const match of group) {
    const ranked = [...match.reasons.entries()]
      .filter(([tag]) => decisive(tag))
      .map(([tag, entry]) => ({ tag, weight: Math.max(entry.home ?? 0, entry.away ?? 0) }))
      .sort((a, b) => b.weight - a.weight || a.tag.localeCompare(b.tag));

    for (const [tag, entry] of match.reasons) {
      const carrier = carrierOf(entry);
      const bucket = reasonHits.get(tag) || { count: 0, home: 0, away: 0, both: 0 };
      bucket.count += 1;
      bucket[carrier] += 1;
      reasonHits.set(tag, bucket);
    }
    if (ranked.length) dominant.set(ranked[0].tag, (dominant.get(ranked[0].tag) || 0) + 1);

    const key = ranked.slice(0, 3).map((entry) => entry.tag).sort().join(' + ') || 'no distinctive reason';
    if (!signatures.has(key)) signatures.set(key, { signature: key, count: 0, example: null });
    const entry = signatures.get(key);
    entry.count += 1;
    if (!entry.example) entry.example = `${match.home} v ${match.away} (${match.date})`;
  }

  const reasons = [...reasonHits.entries()]
    .map(([tag, bucket]) => ({
      tag,
      matches: bucket.count,
      share: round(bucket.count / n),
      lift: round((bucket.count / n) / (rateOf(tag) || 1e-9), 2),
      home: bucket.home,
      away: bucket.away,
      both: bucket.both,
      decisive: decisive(tag),
    }))
    .sort((a, b) => b.lift - a.lift || b.matches - a.matches);

  return {
    score,
    matches: n,
    reasons,
    dominant: [...dominant.entries()]
      .map(([tag, count]) => ({ tag, matches: count, share: round(count / n) }))
      .sort((a, b) => b.matches - a.matches),
    signatures: [...signatures.values()]
      .sort((a, b) => b.count - a.count)
      .slice(0, 6)
      .map((entry) => ({ ...entry, share: round(entry.count / n) })),
  };
}

/* ------------------------------------------------------------------ the views */

/** Everything the offline report prints: all scorelines and all reasons. */
export function scorelineReportData() {
  const index = loadScorelineIndex();
  return {
    generatedAt: new Date().toISOString(),
    totals: {
      ...index.totals,
      notAReason: [...NOT_A_REASON],
      counterpartsMerged: COUNTERPART,
    },
    scorelines: index.scorelineList,
    reasons: index.reasons,
  };
}

/**
 * One date, divided by scoreline. A settled date is grouped by the scores that
 * actually happened, each with its own matches and the record-wide reason table
 * for that score; a date with nothing settled falls back to the scorelines the
 * record produces most often, and says so rather than inventing groups.
 */
export function scorelinePayload(date, { limit = 12 } = {}) {
  const index = loadScorelineIndex();
  const day = index.byDate.get(String(date)) || [];
  const settled = day.filter((match) => match.score);

  const groups = [];
  const byScore = new Map();
  for (const match of settled) {
    if (!byScore.has(match.score)) byScore.set(match.score, []);
    byScore.get(match.score).push(match);
  }
  for (const [score, list] of [...byScore.entries()].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))) {
    groups.push({
      score,
      matches: list
        .map((match) => ({
          home: match.home,
          away: match.away,
          league: match.league,
          key: match.key,
          reasons: [...match.reasons.entries()]
            .map(([tag, entry]) => ({ tag, side: carrierOf(entry), weight: round(Math.max(entry.home ?? 0, entry.away ?? 0), 2) }))
            .sort((a, b) => b.weight - a.weight),
        }))
        .sort((a, b) => String(a.home).localeCompare(String(b.home))),
      reference: index.scores.get(score) || null,
    });
  }

  const fallback = groups.length
    ? []
    : index.scorelineList.slice(0, limit).map((line) => ({
        score: line.score,
        matches: line.matches,
        share: round(line.matches / (index.totals.withMechanisms || 1)),
        reasons: line.reasons.slice(0, 6),
      }));

  // A date can hold stored fixtures that have not been played yet; they have no
  // scoreline, but saying so beats claiming the date is empty.
  let pending = 0;
  try {
    pending = listUpcoming(String(date)).length;
  } catch {
    pending = 0;
  }

  return {
    date: String(date),
    mode: groups.length ? 'settled' : 'empty',
    settled: settled.length,
    stored: day.length,
    pending,
    totals: index.totals,
    groups,
    fallback,
    note: groups.length
      ? `${settled.length} settled match${settled.length === 1 ? '' : 'es'} stored for this date, divided by final score.`
      : day.length || pending
        ? `${Math.max(day.length, pending)} fixture${Math.max(day.length, pending) === 1 ? '' : 's'} stored for this date but none settled yet, so no scoreline has happened. The most common scorelines in the record are shown instead.`
        : 'Nothing is stored for this date, so there is no scoreline to divide. Process the date first.',
  };
}
