import { getFixtures } from './betexplorer.js';
import { recordKey, upsertRecord, isDeepRow, storageInfo, databaseStats } from './storage.js';

/**
 * Bulk backfill lane.
 *
 * The full pipeline spends most of its per-match time on StatsHub profiles,
 * line-ups and Soccerway incidents — the endpoints that answer 403 and that a
 * historical corpus does not need in order to be useful. BetExplorer's date
 * page already carries the finished score and the 1X2 prices for every match
 * of that day, so one request per date is enough to store the outcome and the
 * closing odds for a whole day of football.
 *
 * Rows written here are deliberately thin and honestly labelled:
 *   coverage.mode = 'bulk', explanation = null, explanationPending = true.
 * The full pipeline re-processes the same key later (same date|url, so the
 * fingerprint and primary key match) and fills in markets, pre-match profiles,
 * line-ups, events and the explanation without creating a second row.
 */

const FINISHED_STATES = new Set(['finished']);

function pad(value) {
  return String(value).padStart(2, '0');
}

/** Every date from start to end inclusive, as YYYY-MM-DD. */
export function enumerateDateRange(startDate, endDate) {
  const out = [];
  const [sy, sm, sd] = String(startDate).split('-').map(Number);
  const [ey, em, ed] = String(endDate).split('-').map(Number);
  if (![sy, sm, sd, ey, em, ed].every((v) => Number.isFinite(v))) return out;
  let cursor = Date.UTC(sy, sm - 1, sd);
  const end = Date.UTC(ey, em - 1, ed);
  while (cursor <= end) {
    const d = new Date(cursor);
    out.push(`${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`);
    cursor += 24 * 60 * 60 * 1000;
  }
  return out;
}

/** "England: Premier League 2024/2025" -> country + competition name. */
export function splitLeagueName(fullName) {
  const text = String(fullName || '').trim();
  const index = text.indexOf(':');
  if (index > 0) {
    return { country: text.slice(0, index).trim(), league: text.slice(index + 1).trim() };
  }
  return { country: '', league: text };
}

export function outcomeOf(homeScore, awayScore) {
  if (!Number.isFinite(homeScore) || !Number.isFinite(awayScore)) return null;
  if (homeScore > awayScore) return '1';
  if (homeScore === awayScore) return 'X';
  return '2';
}

/** A finished fixture with a final score, reduced to what the bulk lane keeps. */
export function bulkRecord(date, match, leagueName) {
  const { country, league } = splitLeagueName(leagueName);
  const homeScore = Number(match.homeScore);
  const awayScore = Number(match.awayScore);
  const oddsRaw = Array.isArray(match.odds) ? match.odds : [];
  const odds = oddsRaw.length === 3 && oddsRaw.every((v) => Number(v) > 1)
    ? oddsRaw.map(Number)
    : null;
  return {
    key: recordKey(date, match.url),
    date,
    time: match.time || null,
    league: league || null,
    country: country || null,
    home: match.home,
    away: match.away,
    homeLogo: match.homeLogo || null,
    awayLogo: match.awayLogo || null,
    status: match.status || 'FIN',
    homeScore,
    awayScore,
    outcome: outcomeOf(homeScore, awayScore),
    odds,
    oddsHighlight: Number.isFinite(match.highlight) ? match.highlight : null,
    odds1x2: null,
    best1x2: odds ? { '1': odds[0], X: odds[1], '2': odds[2] } : null,
    markets: null,
    ouLines: [],
    btsLines: [],
    standings: null,
    h2h: null,
    matchStats: [],
    form: null,
    preMatch: null,
    lineups: null,
    availability: null,
    matchEvents: null,
    venue: null,
    referee: null,
    kickoff: null,
    statshubId: match.statshub?.id || null,
    soccerwayId: null,
    url: match.url,
    sources: {
      betexplorer: match.url || null,
      statshub: match.statshub?.url || null,
      soccerway: null,
    },
    coverage: {
      mode: 'bulk',
      betexplorer: { status: 'ok', note: 'fixture list: final score + 1X2 prices' },
      statshub: { status: 'not-collected', note: 'bulk lane skips the per-match profile endpoints' },
      soccerway: { status: 'not-collected', note: 'bulk lane skips incidents' },
      markets: { status: '1x2-only', note: 'other market boards not collected' },
    },
    explanation: null,
    explanationPending: true,
    hasStats: false,
    hasStandings: false,
    hasOdds: Boolean(odds),
    hasPlayers: false,
    hasEvents: false,
    processedAt: new Date().toISOString(),
  };
}

/**
 * Load one date: fixtures -> finished matches -> upsert.
 * Rows that already carry deep data (explanation or events) are left alone so
 * a bulk pass can never degrade work the full pipeline did.
 */
export async function backfillDate(date, { dryRun = false, log = () => {} } = {}) {
  const fixtures = await getFixtures(date);
  const candidates = [];
  let unfinished = 0;
  for (const league of fixtures.leagues || []) {
    for (const match of league.matches || []) {
      const finished = FINISHED_STATES.has(match.state)
        && Number.isFinite(Number(match.homeScore))
        && Number.isFinite(Number(match.awayScore));
      if (!finished) { unfinished += 1; continue; }
      candidates.push(bulkRecord(date, match, league.name));
    }
  }

  const result = {
    date,
    leagues: (fixtures.leagues || []).length,
    fixtures: candidates.length + unfinished,
    stored: 0,
    preservedDeep: 0,
    unfinished,
    withOdds: candidates.filter((r) => r.odds).length,
    failed: null,
  };

  if (dryRun) {
    result.stored = candidates.length;
    return result;
  }

  for (const record of candidates) {
    if (isDeepRow(record.key)) { result.preservedDeep += 1; continue; }
    upsertRecord(record);
    result.stored += 1;
  }
  return result;
}

/** Walk a date range, one date at a time, with a small concurrency window. */
export async function backfillRange(startDate, endDate, options = {}) {
  const {
    concurrency = 3,
    dryRun = false,
    log = () => {},
    onDate = () => {},
    stopAfter = 0,
  } = options;
  const dates = enumerateDateRange(startDate, endDate);
  if (stopAfter > 0) dates.length = Math.min(dates.length, stopAfter);

  const summary = {
    startDate,
    endDate,
    dates: dates.length,
    done: 0,
    matches: 0,
    withOdds: 0,
    preservedDeep: 0,
    unfinished: 0,
    errors: [],
    startedAt: new Date().toISOString(),
  };

  let index = 0;
  async function worker() {
    while (index < dates.length) {
      const date = dates[index];
      index += 1;
      try {
        const result = await backfillDate(date, { dryRun, log });
        summary.done += 1;
        summary.matches += result.stored;
        summary.withOdds += result.withOdds;
        summary.preservedDeep += result.preservedDeep;
        summary.unfinished += result.unfinished;
        log(`[backfill] ${date} leagues ${result.leagues} · stored ${result.stored} · odds ${result.withOdds}/${result.stored} · preserved ${result.preservedDeep} · unfinished ${result.unfinished}`);
        onDate(result, summary);
      } catch (error) {
        summary.done += 1;
        summary.errors.push({ date, message: error.message });
        log(`[backfill] ${date} FAILED: ${error.message}`);
        onDate({ date, error: error.message, stored: 0 }, summary);
      }
    }
  }

  await Promise.all(Array.from({ length: Math.max(1, concurrency) }, () => worker()));
  summary.finishedAt = new Date().toISOString();
  summary.rows = storageInfo().matches;
  summary.stats = databaseStats();
  return summary;
}
