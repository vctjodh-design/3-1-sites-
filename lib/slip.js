// The slip: what the DNA engine would actually put on the table for one date.
//
// A fixture earns a place only when a claim has been graded forward in time, its
// claim survived the held-out fifth (for an unplayed match), AND the execution
// layer independently supports the same outcome. Everything else is counted, not
// dressed up: no stored history, no graded claim, no execution support.
//
// The history database is read-only here, exactly as everywhere else. Issued
// slips are appended to data/dna-slips.jsonl so they can be scored later without
// pretending the record was edited.

import Database from 'better-sqlite3';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { listUpcoming, upcomingDates } from './upcoming.js';
import { investigate, DNA_STANDARD, settlementFor } from './dna.js';
import { resultsFor } from './results.js';

export const SLIP_LOG = 'data/dna-slips.jsonl';

// One opinion per family, not fifteen. Above this, the card is repeating itself.
// Five, not three: measured on ten held-out dates, allowing five of one family is
// what lets a twenty-fixture card reach the ten-to-twenty range without dropping
// the execution gate. Beyond that the card is the same opinion repeated.
export const MAX_PER_FAMILY = 5;

// The card is meant to be playable: between ten and twenty selections a date.
// When more than twenty clear the bar the weakest are dropped by rank; when fewer
// than ten clear it the slip is short and says so, because a pick is never added
// to hit a number.
export const MAX_PER_DATE = 20;
export const TARGET_PER_DATE = 10;

export function selectionLabel(market, selection) {
  if (market === '1x2') return selection === '1' ? 'Home win' : selection === 'X' ? 'Draw' : 'Away win';
  if (market === 'ou25') return selection === 'over' ? 'Over 2.5 goals' : 'Under 2.5 goals';
  if (market === 'ou15') return selection === 'over' ? 'Over 1.5 goals' : 'Under 1.5 goals';
  if (market === 'ou35') return selection === 'over' ? 'Over 3.5 goals' : 'Under 3.5 goals';
  if (market === 'home_ou15') return selection === 'over' ? 'Home team over 1.5 goals' : 'Home team under 1.5 goals';
  if (market === 'home_ou25') return selection === 'over' ? 'Home team over 2.5 goals' : 'Home team under 2.5 goals';
  if (market === 'away_ou15') return selection === 'over' ? 'Away team over 1.5 goals' : 'Away team under 1.5 goals';
  if (market === 'away_ou25') return selection === 'over' ? 'Away team over 2.5 goals' : 'Away team under 2.5 goals';
  if (market === 'btts') return selection === 'yes' ? 'Both teams score — yes' : 'Both teams score — no';
  if (market === 'late_goal') return selection === 'yes' ? "Over 0.5 goals after 75'" : "No goal after 75'";
  return selection;
}

function openHistory() {
  return new Database('data/history.sqlite', { readonly: true, fileMustExist: true });
}

function pickFromReport(report, fixture) {
  const conclusions = report?.verdict?.conclusions || [];
  const best = conclusions[0];
  if (!best) return null;
  return {
    key: fixture.key,
    time: fixture.time || null,
    league: fixture.league || null,
    home: fixture.home,
    away: fixture.away,
    market: best.market,
    marketLabel: best.marketLabel,
    selection: best.selection,
    selectionLabel: selectionLabel(best.market, best.selection),
    family: best.family,
    rationale: best.evidence.rationale,
    lift: best.evidence.lift,
    edge: best.evidence.edge,
    hitRate: best.evidence.hitRate,
    baselineRate: best.evidence.baselineRate,
    wilsonLower: best.evidence.wilsonLower,
    pastMatches: best.evidence.pastMatches,
    holdoutRate: best.evidence.holdoutRate,
    holdoutMatches: best.evidence.holdoutMatches,
    execution: {
      score: best.execution.score,
      gate: best.execution.gate,
      reasons: best.execution.reasons,
    },
    // The goal count itself, per side: what the slip is actually claiming.
    expected: {
      home: report.expectation?.projectedHome ?? null,
      away: report.expectation?.projectedAway ?? null,
      total: report.expectation?.projectedTotal ?? null,
      basis: report.expectation?.basis || null,
    },
    layers: {
      expectation: {
        projectedTotal: report.expectation?.projectedTotal ?? null,
        projectedOutcome: report.expectation?.projectedOutcome ?? null,
        basis: report.expectation?.basis || null,
      },
      history: report.layers?.history || null,
    },
  };
}

function aggregate(picks) {
  const mean = (values) => {
    const list = values.filter((v) => typeof v === 'number' && Number.isFinite(v));
    return list.length ? list.reduce((a, b) => a + b, 0) / list.length : null;
  };
  return {
    picks: picks.length,
    meanLift: mean(picks.map((p) => p.lift)),
    meanEdge: mean(picks.map((p) => p.edge)),
    expectedHits: picks.reduce((sum, p) => sum + (p.hitRate || 0), 0),
    baselineHits: picks.reduce((sum, p) => sum + (p.baselineRate || 0), 0),
    meanExecution: mean(picks.map((p) => p.execution?.score)),
  };
}

/** How strongly a selection earns its place: execution first, past evidence second. */
function rankOf(pick) {
  const x = Number.isFinite(pick.execution?.score) ? pick.execution.score : 0;
  const lift = Number.isFinite(pick.lift) ? pick.lift : 0;
  return x * 0.65 + lift * 0.35;
}

/** Apply the family cap and the twenty-pick ceiling, keeping the strongest. */
function compose(candidates) {
  const sorted = [...candidates].sort(
    (a, b) =>
      rankOf(b) - rankOf(a) || b.edge - a.edge || String(a.time || '').localeCompare(String(b.time || ''))
  );
  const perFamily = new Map();
  const picks = [];
  let correlated = 0;
  for (const pick of sorted) {
    const count = perFamily.get(pick.family) || 0;
    if (count >= MAX_PER_FAMILY) {
      correlated += 1;
      continue;
    }
    perFamily.set(pick.family, count + 1);
    picks.push(pick);
  }
  const capped = picks.slice(0, MAX_PER_DATE);
  const overCap = picks.length - capped.length;
  return { picks: capped, correlated: correlated + overCap, overCap };
}

function readLog() {
  if (!existsSync(SLIP_LOG)) return [];
  const out = [];
  for (const line of readFileSync(SLIP_LOG, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line);
      if (entry && entry.date && Array.isArray(entry.picks)) out.push(entry);
    } catch {
      /* a half-written line is not allowed to break the ledger */
    }
  }
  return out;
}

function logSlip(date, picks, kind = 'live') {
  try {
    // One record per date and kind: the first slip issued for a date is the
    // record, so re-reading a date cannot pad its own ledger.
    const kindOf = (entry) => (entry.kind === 'replay' ? 'replay' : 'live');
    if (readLog().some((entry) => entry.date === date && kindOf(entry) === kind)) return false;
    mkdirSync(dirname(SLIP_LOG), { recursive: true });
    appendFileSync(
      SLIP_LOG,
      `${JSON.stringify({
        loggedAt: new Date().toISOString(),
        date,
        kind,
        picks: picks.map((p) => ({
          key: p.key,
          market: p.market,
          selection: p.selection,
          selectionLabel: p.selectionLabel,
          lift: p.lift,
          hitRate: p.hitRate,
          baselineRate: p.baselineRate,
          reasons: p.execution?.reasons || [],
        })),
      })}\n`
    );
    return true;
  } catch (error) {
    console.error(`[dna:slip:log] ${date}: ${error.message}`);
    return false;
  }
}

/**
 * Build the slip for a date. Unplayed dates are read from the stored fixtures;
 * a date that is already settled is replayed from the record and scored, which is
 * the honest way to show what the engine would have said.
 */
export function buildSlip(engine, date, options = {}) {
  const fixtures = listUpcoming(date);

  if (!fixtures.length) return replaySlip(engine, date, options);

  const candidates = [];
  const noHistory = [];
  let noClaim = 0;
  let executionRejected = 0;
  let belowCertainty = 0;

  for (const fixture of fixtures) {
    const report = investigate(engine, fixture.key);
    if (!report || !report.found) {
      noHistory.push({
        key: fixture.key,
        home: fixture.home,
        away: fixture.away,
        reason: report?.reason || 'no stored history for both sides',
      });
      continue;
    }
    const evaluated = report.verdict.claimsEvaluated || 0;
    const confirmed = report.verdict.claimsConfirmed || 0;
    if (!confirmed) {
      if (evaluated > 0) executionRejected += 1;
      else noClaim += 1;
      continue;
    }
    const pick = pickFromReport(report, fixture);
    if (!pick) continue;
    // The measured floor: a claim's own forward record has to still clear the
    // standard at its pessimistic end. A strong projection tail is not a reason
    // to put a pick on the card.
    if (!(pick.wilsonLower >= DNA_STANDARD.minClaimLower)) {
      belowCertainty += 1;
      continue;
    }
    candidates.push(pick);
  }

  const composed = compose(candidates);
  const { correlated, overCap } = composed;

  // A stored fixture is still a fixture: once its score is on file the pick is
  // scored against it, so the card says what happened instead of leaving every
  // selection waiting forever for a result the history database never receives.
  const scores = resultsFor(date);
  let won = 0;
  let lost = 0;
  let ungraded = 0;
  const picks = composed.picks.map((pick) => {
    const score = scores.get(pick.key);
    if (!score) {
      ungraded += 1;
      return { ...pick, score: null, actual: null, result: 'ungraded' };
    }
    const truth = settlementFor(score.h, score.a);
    const actual = truth ? truth[pick.market] : null;
    const graded = actual !== null && actual !== undefined && actual !== 'unknown';
    if (graded && actual === pick.selection) won += 1;
    else if (graded) lost += 1;
    else ungraded += 1;
    return {
      ...pick,
      score: `${score.h}-${score.a}`,
      actual: graded ? actual : null,
      result: !graded ? 'ungraded' : actual === pick.selection ? 'won' : 'lost',
    };
  });

  if (options.log !== false && picks.length) logSlip(date, picks, 'live');

  return {
    date,
    mode: 'upcoming',
    fixtures: fixtures.length,
    picks,
    results: { won, lost, ungraded, settled: won + lost > 0 },
    counts: {
      examined: fixtures.length,
      picks: picks.length,
      noHistory: noHistory.length,
      noClaim,
      executionRejected,
      belowCertainty,
      correlated,
      overCap,
      belowTarget: picks.length < TARGET_PER_DATE,
    },
    targets: { min: TARGET_PER_DATE, max: MAX_PER_DATE },
    noHistory: noHistory.slice(0, 8),
    aggregates: aggregate(picks),
    minLift: DNA_STANDARD.minLift,
    minEdge: DNA_STANDARD.minEdge,
    executionGate: DNA_STANDARD.executionGate,
    standard: DNA_STANDARD,
  };
}

// -------------------------------------------------------------------- replay

function replaySlip(engine, date, options = {}) {
  const db = openHistory();
  let rows;
  try {
    rows = db
      .prepare(
        `select f.match_key as key, f.ft_home, f.ft_away,
                ht.canonical_name as home, at.canonical_name as away
         from match_facts f
         left join teams ht on ht.team_id = f.home_team_id
         left join teams at on at.team_id = f.away_team_id
         where substr(f.match_key, 1, 10) = ? and f.ft_home is not null and f.ft_away is not null
         order by f.match_key`
      )
      .all(String(date));
  } finally {
    db.close();
  }

  if (!rows.length) {
    return {
      date,
      mode: 'none',
      fixtures: 0,
      picks: [],
      counts: { examined: 0, picks: 0, noHistory: 0, noClaim: 0, executionRejected: 0, correlated: 0 },
      aggregates: aggregate([]),
      minLift: DNA_STANDARD.minLift,
      minEdge: DNA_STANDARD.minEdge,
      executionGate: DNA_STANDARD.executionGate,
      standard: DNA_STANDARD,
    };
  }

  const candidates = [];
  let noClaim = 0;
  let executionRejected = 0;
  let belowCertainty = 0;

  for (const row of rows) {
    const i = engine.index.get(row.key);
    if (i === undefined) {
      noClaim += 1;
      continue;
    }
    const report = investigate(engine, row.key);
    const confirmed = report?.verdict?.claimsConfirmed || 0;
    if (!confirmed) {
      if ((report?.verdict?.claimsEvaluated || 0) > 0) executionRejected += 1;
      else noClaim += 1;
      continue;
    }
    const fixture = {
      key: row.key,
      time: null,
      league: null,
      home: row.home || '',
      away: row.away || '',
    };
    const pick = pickFromReport(report, fixture);
    if (!pick) continue;
    if (!(pick.wilsonLower >= DNA_STANDARD.minClaimLower)) {
      belowCertainty += 1;
      continue;
    }
    const truth = engine.truths[i];
    const actual = truth ? truth[pick.market] : null;
    pick.actual = actual === 'unknown' ? null : actual;
    pick.result =
      pick.actual === null || pick.actual === undefined ? 'ungraded' : pick.actual === pick.selection ? 'won' : 'lost';
    candidates.push(pick);
  }

  const { picks, correlated } = compose(candidates);
  const won = picks.filter((p) => p.result === 'won').length;
  const lost = picks.filter((p) => p.result === 'lost').length;
  const ungraded = picks.filter((p) => p.result === 'ungraded').length;

  // A replay is issued through the same Investigate path as any other slip, and
  // recorded as a replay so the ledger can score it without pretending it was a
  // pick anyone could have acted on before kickoff.
  if (options.log !== false && picks.length) logSlip(date, picks, 'replay');

  return {
    date,
    mode: 'replay',
    fixtures: rows.length,
    picks,
    counts: {
      examined: rows.length,
      picks: picks.length,
      noHistory: 0,
      noClaim,
      executionRejected,
      belowCertainty,
      correlated,
    },
    results: { won, lost, ungraded },
    aggregates: aggregate(picks),
    minLift: DNA_STANDARD.minLift,
    minEdge: DNA_STANDARD.minEdge,
    executionGate: DNA_STANDARD.executionGate,
    standard: DNA_STANDARD,
  };
}

// ------------------------------------------------------------------- ledger

const emptyBucket = () => ({
  entries: 0,
  picks: 0,
  won: 0,
  lost: 0,
  ungraded: 0,
  expectedHits: 0,
  baselineHits: 0,
  accuracy: null,
});

/**
 * Score every slip that was actually issued, against the stored record.
 *
 * Live slips were issued before kickoff; replayed slips were issued for a date
 * that had already been played. Both are scored against the same stored truth,
 * but they are reported separately: a replay is a check on the engine, never a
 * pick anyone could have acted on.
 */
/** Dates that already have a slip on file. */
export function slipLoggedDates() {
  return [...new Set(readLog().map((entry) => entry.date))];
}

export function slipLedger(engine) {
  const entries = [];
  const live = emptyBucket();
  const after = emptyBucket();
  const replay = emptyBucket();
  const totals = emptyBucket();
  const byMarket = {};
  const seen = new Set();

  for (const entry of readLog()) {
    const kind = entry.kind === 'replay' ? 'replay' : 'live';
    const key = `${entry.date}|${kind}`;
    // The first slip issued for a date is the record; re-reading that date must
    // not multiply its own results.
    if (seen.has(key)) continue;
    seen.add(key);

    // When was this slip issued, relative to the matches it names? A slip built
    // after a fixture had already kicked off is not a live record, however well
    // it scored, so it is kept in its own bucket instead of flattering the one.
    const kickoffs = new Map(listUpcoming(entry.date).map((f) => [f.key, f.time]));
    const loggedAt = String(entry.loggedAt || '');
    const postKickoff = entry.picks.filter((p) => {
      const time = kickoffs.get(p.key);
      if (!time) return loggedAt.slice(0, 10) > entry.date;
      return loggedAt.slice(0, 16) >= `${entry.date}T${time}`;
    }).length;

    // A pick issued from a stored fixture has no row in the settled corpus, so
    // its score is read from the recorded board result instead of being left
    // ungraded for a match that finished hours ago.
    const scores = resultsFor(entry.date);
    const picks = entry.picks.map((p) => {
      const i = engine.index.get(p.key);
      const truth = i === undefined ? null : engine.truths[i];
      const score = i === undefined ? scores.get(p.key) : null;
      const fallback = score ? settlementFor(score.h, score.a) : null;
      const actual = truth ? truth[p.market] : fallback ? fallback[p.market] : null;
      const graded = actual !== null && actual !== undefined && actual !== 'unknown';
      const result = !graded ? 'ungraded' : actual === p.selection ? 'won' : 'lost';
      return {
        ...p,
        score: score ? `${score.h}-${score.a}` : null,
        actual: graded ? actual : null,
        result,
      };
    });
    const won = picks.filter((p) => p.result === 'won').length;
    const lost = picks.filter((p) => p.result === 'lost').length;
    const ungraded = picks.filter((p) => p.result === 'ungraded').length;
    const expectedHits = picks.reduce((s, p) => s + (p.hitRate || 0), 0);
    const baselineHits = picks.reduce((s, p) => s + (p.baselineRate || 0), 0);

    entries.push({
      date: entry.date,
      kind,
      loggedAt: entry.loggedAt,
      picks,
      won,
      lost,
      ungraded,
      hitRate: won + lost ? won / (won + lost) : null,
      expectedHits,
      postKickoff,
      timing: postKickoff > 0 ? 'after-kickoff' : 'before-kickoff',
    });

    for (const bucket of [totals, kind === 'replay' ? replay : postKickoff > 0 ? after : live]) {
      bucket.entries += 1;
      bucket.picks += picks.length;
      bucket.won += won;
      bucket.lost += lost;
      bucket.ungraded += ungraded;
      bucket.expectedHits += expectedHits;
      bucket.baselineHits += baselineHits;
    }
    for (const p of picks) {
      const m = (byMarket[p.market] = byMarket[p.market] || { picks: 0, won: 0, lost: 0 });
      m.picks += 1;
      if (p.result === 'won') m.won += 1;
      if (p.result === 'lost') m.lost += 1;
    }
  }

  for (const bucket of [totals, live, after, replay]) {
    bucket.accuracy = bucket.won + bucket.lost ? bucket.won / (bucket.won + bucket.lost) : null;
  }
  for (const m of Object.values(byMarket)) m.accuracy = m.won + m.lost ? m.won / (m.won + m.lost) : null;

  return { entries: entries.reverse(), totals, live, after, replay, byMarket };
}

/** Dates the tab can step through: stored fixtures first, then the record. */
export function slipDates(limit = 40) {
  const raw = upcomingDates() || [];
  const upcoming = raw
    .map((r) => (typeof r === 'string' ? { date: r, count: null } : { date: r.date, count: r.count ?? r.n ?? null }))
    .filter((r) => r.date);

  const db = openHistory();
  let settled = [];
  try {
    settled = db
      .prepare(
        `select substr(match_key, 1, 10) as date, count(*) as count from match_facts
         where ft_home is not null group by date order by date desc limit ?`
      )
      .all(Number(limit));
  } finally {
    db.close();
  }

  return { upcoming, settled };
}
