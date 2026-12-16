import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getProcessFixtures } from './fixtures.js';
import { getMatchDetails, getPrematchOdds, parseMatchUrl } from './match.js';
import { getStatshubMatch } from './statshub.js';
import { getSoccerwayMatch } from './soccerway.js';
import { summarizeMarket, bestPriceOf, lineTable } from './markets.js';
import { buildPreMatchProfile, enrichLineup } from './prematch.js';
import { buildExplanation } from './reason.js';
import { upsertRecord, recordKey, isProcessedResult } from './storage.js';
import { writeMatchLayers, writeStoredLayers, LAYERS } from './intelligence.js';
import { resolveRegulation } from './regulation.js';

// StatsHub is the slowest source; its bridge is globally paced in statshubHttp.
const CONCURRENCY = 2;
const STORED_MARKETS = ['1x2', 'ou', 'ah', 'dnb', 'dc', 'bts'];
const RETRY_DELAY = 1500;
const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DERIVE_TIMEOUT = 10 * 60 * 1000;
// Jobs used to live only in memory: when the server stopped, the run and its
// progress were gone. They are written here after every finished date so a
// restarted server can pick the run up where it stopped.
const JOBS_FILE = path.join(ROOT, 'data', 'process-jobs.json');
const JOBS_LOG_KEPT = 400;

/** Save the job list to disk. A partial write cannot corrupt the last good copy. */
export function saveProcessJobs(jobs) {
  try {
    fs.mkdirSync(path.dirname(JOBS_FILE), { recursive: true });
    const payload = {
      savedAt: new Date().toISOString(),
      jobs: jobs.map((job) => ({ ...job, log: (job.log || []).slice(-JOBS_LOG_KEPT) })),
    };
    const tmp = `${JOBS_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(payload));
    fs.renameSync(tmp, JOBS_FILE);
  } catch (error) {
    console.error('[process] could not save job state:', error.message);
  }
}

/** Read the saved job list. An absent or broken file means no saved runs. */
export function loadProcessJobs() {
  try {
    const raw = JSON.parse(fs.readFileSync(JOBS_FILE, 'utf8'));
    return Array.isArray(raw.jobs) ? raw.jobs : [];
  } catch {
    return [];
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function layerSummary(counts) {
  if (!counts) return 'none';
  if (counts.error) return `failed: ${counts.error}`;
  return Object.entries(counts)
    .filter(([, value]) => Number(value) > 0)
    .map(([table, value]) => `${table}=${value}`)
    .join(' ');
}

/** Fold one match's per-table counts into the job's running per-layer report. */
function addLayers(job, counts) {
  if (!counts || counts.error) return;
  job.layers = job.layers || {};
  for (const [table, value] of Object.entries(counts)) {
    const entry = job.layers[table] || { rows: 0, matches: 0, empty: 0 };
    entry.rows += Number(value) || 0;
    if (Number(value) > 0) entry.matches += 1;
    else entry.empty += 1;
    job.layers[table] = entry;
  }
}

function isScore(value) {
  return value !== null && value !== undefined && value !== '' && Number.isFinite(Number(value));
}

function outcomeOf(score) {
  if (!score || !isScore(score.home) || !isScore(score.away)) return null;
  const home = Number(score.home);
  const away = Number(score.away);
  if (home > away) return '1';
  if (home === away) return 'X';
  return '2';
}

/** A match with no result can never become an outcome sample, so it is not stored. */
class NoOutcomeError extends Error {
  constructor(label) {
    super(`${label}: no final score`);
    this.code = 'NO_OUTCOME';
  }
}

const NOT_FINISHED_STATES = new Set(['scheduled', 'live', 'postponed', 'cancelled', 'abandoned', 'suspended']);

/** Skip clearly unfinished fixtures before spending requests on them. */
function fixtureIsUnfinished(match) {
  if (isScore(match?.homeScore) && isScore(match?.awayScore)) return false;
  return NOT_FINISHED_STATES.has(match?.state);
}

function standingsSnapshot(standings, home, away) {
  if (!standings?.rows?.length) return null;
  const h = standings.rows.find((r) => r.isHome);
  const a = standings.rows.find((r) => r.isAway);
  const snap = (row) => row ? {
    rank: row.rank ?? null,
    played: row.played ?? null,
    points: row.points ?? null,
    goalDifference: row.goalDifference ?? null,
    form: row.form || [],
  } : null;
  return { home: snap(h), away: snap(a), homeName: home, awayName: away };
}

function flattenMatches(fixtures) {
  const out = [];
  for (const league of fixtures.leagues || []) {
    for (const m of league.matches || []) {
      out.push({ ...m, leagueName: league.name, leagueFlag: league.flag, leagueCountry: league.country });
    }
  }
  return out;
}

/** Every stored market, reduced to lines + best/consensus prices. */
function buildMarketsBoards(prematch) {
  const boards = {};
  for (const key of STORED_MARKETS) {
    boards[key] = summarizeMarket(prematch?.[key]);
  }
  return boards;
}

/** What actually happened, from Soccerway's incident/commentary feeds. */
function buildMatchEvents(soccerway) {
  if (!soccerway?.available && !soccerway?.hasEvents) return null;

  const goals = (soccerway.goals || []).map((goal) => ({
    minute: goal.minute || '',
    side: goal.side === 'home' ? '1' : '2',
    player: goal.player || '',
    playerId: goal.playerId || null,
    assist: goal.assist || '',
    assistId: goal.assistId || null,
    score: goal.score || null,
  }));

  const disallowed = (soccerway.disallowed || []).map((goal) => ({
    minute: goal.minute || '',
    side: goal.side === 'home' ? '1' : '2',
    player: goal.player || '',
    reason: goal.reason || '',
    type: goal.type || '',
  }));

  const cards = (soccerway.cards || []).map((card) => ({
    minute: card.minute || '',
    side: card.side === 'home' ? '1' : '2',
    player: card.player || '',
    color: card.color || 'other',
    reason: card.reason || '',
  }));

  const substitutions = (soccerway.substitutions || []).map((sub) => ({
    minute: sub.minute || '',
    side: sub.side === 'home' ? '1' : '2',
    out: sub.out || '',
    in: sub.in || '',
  }));

  // Only the editorial "important" notes keep the record compact.
  const commentary = (soccerway.commentary || [])
    .filter((row) => row.important)
    .slice(0, 40)
    .map((row) => ({ minute: row.minute, text: row.text }));

  const stages = (soccerway.stats?.stages || []).slice(0, 3).map((stage) => ({
    name: stage.name,
    groups: (stage.groups || []).map((group) => ({
      name: group.name,
      stats: (group.stats || []).map((stat) => ({
        label: stat.label,
        home: stat.home,
        away: stat.away,
      })),
    })),
  }));

  return {
    available: true,
    goals,
    disallowed,
    cards,
    substitutions,
    halves: soccerway.halves || [],
    statsStages: stages,
    commentary,
    highlights: soccerway.highlights || null,
    hasEvents: Boolean(goals.length || cards.length || disallowed.length || substitutions.length),
  };
}

function buildAvailability(statshub) {
  const news = statshub?.teamNews;
  if (!news?.home?.length && !news?.away?.length) return null;
  return {
    home: news.home || [],
    away: news.away || [],
    capturedAt: new Date().toISOString(),
    note: 'StatsHub availability as returned when this record was processed.',
  };
}

function settledReason(result) {
  if (result.status === 'fulfilled') return null;
  return String(result.reason?.message || result.reason || 'unknown error');
}

/**
 * Per-source status for one match. A failed source is never silent: it is
 * stored here and repeated as a labelled gap in the explanation.
 */
function buildCoverage({ base, statshub, soccerway, shId, soccerwayId, markets, sh, prematch, matchEvents }) {
  const betexplorerError = settledReason(base);
  const statshubError = settledReason(statshub);
  const soccerwayError = settledReason(soccerway);

  const missingMarkets = STORED_MARKETS.filter((key) => !markets[key]);

  return {
    betexplorer: {
      status: betexplorerError ? 'error' : 'ok',
      reason: betexplorerError,
    },
    statshub: {
      status: statshubError ? 'error' : shId ? 'ok' : 'unavailable',
      reason: statshubError || (shId ? null : 'no StatsHub fixture id'),
    },
    soccerway: {
      status: soccerwayError ? 'error' : soccerwayId ? 'ok' : 'unavailable',
      reason: soccerwayError || (soccerwayId ? null : 'no Soccerway match id'),
    },
    markets: {
      status: missingMarkets.length === 0 ? 'ok' : missingMarkets.length === STORED_MARKETS.length ? 'error' : 'partial',
      missing: missingMarkets,
      oddsError: prematch.status === 'rejected' ? settledReason(prematch) : null,
    },
    players: {
      status: sh?.matrices?.home?.players?.length || sh?.matrices?.away?.players?.length ? 'ok' : sh ? 'unavailable' : 'unknown',
    },
  };
}

/** Only real errors are worth a second full attempt; "unavailable" is not. */
function hasRetryableSourceError(record) {
  return ['betexplorer', 'statshub', 'soccerway'].some(
    (key) => record?.coverage?.[key]?.status === 'error',
  );
}

/**
 * Fetch, derive and store one fixture. Exported so a single lost record can be
 * rebuilt with exactly the same pipeline instead of a second implementation.
 */
export async function processOne(match, date) {
  const url = match.url || '';
  const shId = match.statshub?.id ? Number(match.statshub.id) : 0;
  const soccerwayId = parseMatchUrl(url)?.id || null;

  const [base, statshub, prematch, soccerway] = await Promise.allSettled([
    getMatchDetails(url),
    shId > 0 ? getStatshubMatch(shId, { core: true }) : Promise.resolve(null),
    getPrematchOdds(url),
    soccerwayId ? getSoccerwayMatch(soccerwayId) : Promise.resolve(null),
  ]);

  const baseData = base.status === 'fulfilled' ? base.value : null;
  const sh = statshub.status === 'fulfilled' ? statshub.value : null;
  const pre = prematch.status === 'fulfilled' ? prematch.value : null;
  const sw = soccerway.status === 'fulfilled' ? soccerway.value : null;

  const score = baseData?.match?.score || (isScore(match.homeScore) && isScore(match.awayScore)
    ? { home: match.homeScore, away: match.awayScore }
    : null);
  const status = baseData?.match?.status || (match.state === 'finished' ? 'FIN' : match.state === 'live' ? 'LIVE' : 'Scheduled');
  const kickoff = sh?.kickoff || match.statshub?.kickoff || null;

  const markets = buildMarketsBoards(pre);
  const matchEvents = buildMatchEvents(sw);

  // 1X2 and every goal market settle on 90 minutes: a tie won in extra time is
  // a draw, and the score after extra time is kept beside it as the reference.
  const resolved = resolveRegulation({
    finalScore: score,
    halves: matchEvents?.halves,
    goals: matchEvents?.goals,
    statusLabel: match.status,
  });
  const counting = resolved.score || score;
  if (!isScore(counting?.home) || !isScore(counting?.away)) {
    throw new NoOutcomeError(`${match.home} vs ${match.away}`);
  }
  // Extra time is known but its 90-minute score is not: store the row with no
  // 1X2 label rather than mislabel it.
  const outcome = resolved.extraTime && !resolved.regulationKnown ? null : outcomeOf(counting);
  const countingStatus = resolved.extraTime ? resolved.label : status;

  const homeName = baseData?.match?.home || match.home;
  const awayName = baseData?.match?.away || match.away;

  const preMatch = sh
    ? {
        home: buildPreMatchProfile({
          form: sh.form?.home,
          matrix: sh.matrices?.home,
          teamNews: sh.teamNews?.home,
          teamId: sh.homeTeam?.id,
          teamName: homeName,
          fixtureId: shId,
          kickoff,
          side: 'home',
        }),
        away: buildPreMatchProfile({
          form: sh.form?.away,
          matrix: sh.matrices?.away,
          teamNews: sh.teamNews?.away,
          teamId: sh.awayTeam?.id,
          teamName: awayName,
          fixtureId: shId,
          kickoff,
          side: 'away',
        }),
      }
    : null;

  const coverage = buildCoverage({
    base,
    statshub,
    soccerway,
    shId,
    soccerwayId,
    markets,
    sh,
    prematch,
    matchEvents,
  });

  const record = {
    key: recordKey(date, url),
    date,
    time: baseData?.match?.time || match.time || null,
    league: baseData?.match?.league || match.leagueName || null,
    country: baseData?.match?.country || match.leagueCountry || null,
    home: homeName,
    away: awayName,
    homeLogo: baseData?.match?.homeLogo || match.homeLogo || null,
    awayLogo: baseData?.match?.awayLogo || match.awayLogo || null,
    status: countingStatus,
    homeScore: Number(counting.home),
    awayScore: Number(counting.away),
    outcome,
    extraTime: resolved.extraTime
      ? {
          label: resolved.label,
          score: resolved.final || { home: Number(counting.home), away: Number(counting.away) },
          shootout: resolved.shootout,
          regulationKnown: resolved.regulationKnown,
        }
      : null,
    odds: match.odds || null,
    oddsHighlight: match.highlight ?? null,
    odds1x2: baseData?.odds || null,
    best1x2: {
      '1': bestPriceOf(markets['1x2'], '1'),
      X: bestPriceOf(markets['1x2'], 'X'),
      '2': bestPriceOf(markets['1x2'], '2'),
    },
    markets,
    ouLines: lineTable(markets.ou, 'Over'),
    btsLines: lineTable(markets.bts, 'Yes'),
    standings: standingsSnapshot(baseData?.standings, homeName, awayName),
    h2h: baseData?.h2h?.summary ? { ...baseData.h2h.summary, totalMeetings: baseData.h2h.totalMeetings } : null,
    matchStats: sh?.matchStats?.metrics || [],
    form: sh?.form || null,
    preMatch,
    lineups: {
      home: enrichLineup(sh?.lineups?.home, sh?.squads?.home),
      away: enrichLineup(sh?.lineups?.away, sh?.squads?.away),
    },
    availability: buildAvailability(sh),
    matchEvents,
    venue: sh?.venue?.name || null,
    referee: sh?.referee?.name || null,
    kickoff,
    statshubId: shId || null,
    soccerwayId: soccerwayId || null,
    url,
    sources: {
      betexplorer: url || null,
      statshub: shId ? `https://www.statshub.com/fixture/${sh?.slug || ''}/${shId}` : null,
      soccerway: soccerwayId ? `https://uk.soccerway.com/matches/${soccerwayId}/` : null,
    },
    coverage,
    hasStats: Boolean(sh?.matchStats?.metrics?.length),
    hasStandings: Boolean(baseData?.standings?.rows?.length),
    hasOdds: Boolean(markets['1x2']),
    hasPlayers: Boolean(preMatch?.home?.players?.length || preMatch?.away?.players?.length),
    hasEvents: Boolean(matchEvents?.hasEvents),
    processedAt: new Date().toISOString(),
  };

  const explanation = buildExplanation(record);

  // Repeat every source-level failure as a labelled gap on the record itself.
  if (coverage.betexplorer.status !== 'ok') {
    explanation.dataGaps.push(`BetExplorer match page unavailable${coverage.betexplorer.reason ? `: ${coverage.betexplorer.reason}` : ''}`);
  }
  if (coverage.statshub.status !== 'ok') {
    explanation.dataGaps.push(`StatsHub match data ${coverage.statshub.status}${coverage.statshub.reason ? `: ${coverage.statshub.reason}` : ''}`);
  }
  if (coverage.soccerway.status !== 'ok') {
    explanation.dataGaps.push(`Soccerway incidents ${coverage.soccerway.status}${coverage.soccerway.reason ? `: ${coverage.soccerway.reason}` : ''}`);
  }
  if (coverage.markets.status !== 'ok') {
    explanation.dataGaps.push(
      `BetExplorer market boards missing: ${coverage.markets.missing.join(', ')}${coverage.markets.oddsError ? ` (${coverage.markets.oddsError})` : ''}`,
    );
  }
  explanation.dataGaps = [...new Set(explanation.dataGaps)];
  record.explanation = explanation;

  const stored = upsertRecord(record);

  // Shared intelligence layers (identity, facts, events, windows, availability,
  // odds). A layer error is reported and never loses the stored record.
  let layers = null;
  try {
    layers = writeMatchLayers(record, { sw });
  } catch (error) {
    console.error(`[intelligence] ${record.key}: ${error.message}`);
    layers = { error: error.message };
  }
  stored.intelligence = layers;
  console.log(`[layers] ${record.home} ${record.homeScore}-${record.awayScore} ${record.away} -> ${layerSummary(layers)}`);
  if (record.extraTime) {
    console.log(
      `[extra time] ${record.home} ${record.homeScore}-${record.awayScore} ${record.away}`
        + ` in 90 minutes · ${record.extraTime.label} ${record.extraTime.score.home}-${record.extraTime.score.away}`
        + (record.outcome ? '' : ' · no 1X2 label stored'),
    );
  }

  // Server-side proof of the three steps per match: fetch coverage, resolved
  // outcome, and the explanation that was written with the record.
  console.log(
    `[process] ${date} ${record.home} ${record.homeScore}-${record.awayScore} ${record.away}`
      + ` -> ${record.outcome}`
      + ` | sources betexplorer=${coverage.betexplorer.status} statshub=${coverage.statshub.status} soccerway=${coverage.soccerway.status}`
      + ` | explanation ${explanation.headline ? `"${String(explanation.headline).slice(0, 80)}"` : 'MISSING'}`
      + ` (${explanation.factors?.length || 0} factors, ${explanation.dataGaps.length} gaps)`
      + ` | stored ${stored.key}`,
  );
  return stored;
}

export function enumerateDates(startDate, endDate) {
  const out = [];
  const [sy, sm, sd] = String(startDate).split('-').map(Number);
  const [ey, em, ed] = String(endDate).split('-').map(Number);
  let cursor = Date.UTC(sy, sm - 1, sd);
  const end = Date.UTC(ey, em - 1, ed);
  // The range decides the length, not a hidden ceiling: cutting the list short
  // made a long range look processed when its last dates had never been queued.
  while (cursor <= end) {
    const d = new Date(cursor);
    const pad = (v) => String(v).padStart(2, '0');
    out.push(`${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`);
    cursor += 24 * 60 * 60 * 1000;
  }
  return out;
}

/** One child process, its last lines kept for the job log. */
function runStep(cmd, args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd: ROOT, env: { ...process.env, ...env } });
    const lines = [];
    const collect = (chunk) => {
      for (const line of String(chunk).split(/\r?\n/)) if (line.trim()) lines.push(line.trim());
      if (lines.length > 300) lines.splice(0, lines.length - 300);
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    const timer = setTimeout(() => child.kill('SIGTERM'), DERIVE_TIMEOUT);
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ code: -1, lines: [error.message] });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, lines });
    });
  });
}

function windowOf(line) {
  const match = /window=(\d{4}-\d{2}-\d{2})\.\.(\d{4}-\d{2}-\d{2})/.exec(String(line || ''));
  return match ? { from: match[1], to: match[2] } : null;
}

/** One derive step, its status line kept for the job log. */
async function runDeriveStep(job, step) {
  job.derive.step = step.name;
  job.log.push(`[derive] ${step.label}…`);
  const result = await runStep(step.cmd, step.args, step.env);
  const last = result.lines.find((line) => /^(mode=|scored )/.test(line))
    || result.lines[result.lines.length - 1]
    || '';
  job.derive.steps.push({ name: step.name, code: result.code, line: last });
  if (result.code !== 0) {
    job.derive.status = 'failed';
    job.derive.error = `${step.name} failed (exit ${result.code})${last ? `: ${last}` : ''}`;
    job.derive.step = null;
    job.phase = null;
    job.log.push(`[derive] ${step.name} FAILED (exit ${result.code})${last ? `: ${last}` : ''}`);
    return false;
  }
  if (step.name === 'predictions') {
    const match = /scored (\d+)/.exec(result.lines.join('\n'));
    job.derive.scored = match ? Number(match[1]) : 0;
  }
  job.log.push(`[derive] ${step.name} ok${last ? ` — ${last}` : ''}`);
  return true;
}

/**
 * A stored row is only usable when it carries the same derived state as the
 * older corpus: the rating store, the pre-match feature store and a prediction.
 *
 * Ratings and features are sequential in date order, so this replays them
 * forward from the last checkpoint instead of recomputing the whole corpus — a
 * single new date costs one day of matches. The scripts fall back to a full
 * rebuild by themselves when the checkpoint no longer matches the corpus (first
 * run, earlier edit, deleted rows) and say which mode they used. Predictions are
 * then scored for exactly the window whose derived rows changed, with the
 * existing artifact — no retraining of the ladder.
 */
async function deriveForJob(job) {
  const dates = job.dates.filter((entry) => entry.saved > 0).map((entry) => entry.date);
  job.phase = 'derive';
  job.derive = { status: 'pending', step: null, steps: [], mode: null, window: null, scored: 0, error: null };

  if (!dates.length) {
    job.derive.status = 'skipped';
    job.phase = null;
    job.log.push(job.existing
      ? `[derive] all ${job.existing} match(es) were already up to date — nothing to derive, counts unchanged`
      : '[derive] nothing was saved, so features and predictions were left untouched');
    return;
  }

  const since = dates.slice().sort()[0];
  const deriveStarted = Date.now();

  job.derive.status = 'running';
  for (const step of [
    { name: 'ratings', cmd: 'node', args: ['scripts/build-ratings.mjs', '--since', since], label: `deriving ratings since ${since}` },
    { name: 'features', cmd: 'node', args: ['scripts/build-features.mjs', '--since', since], label: `deriving pre-match features since ${since}` },
  ]) {
    if (!(await runDeriveStep(job, step))) return;
  }

  // The window the derive actually rewrote: normally just this job's dates, but
  // wider when a back-dated run had to advance the states after it too.
  const featureLine = job.derive.steps.find((entry) => entry.name === 'features')?.line;
  const window = windowOf(featureLine) || { from: since, to: dates.slice().sort().pop() };
  job.derive.window = window;
  job.derive.mode = /mode=incremental/.test(featureLine || '') ? 'incremental' : 'full';
  const span = window.from === window.to ? window.from : `${window.from} → ${window.to}`;

  const tail = [
    {
      name: 'matrix',
      cmd: 'node',
      args: ['scripts/export-dataset.mjs'],
      env: {
        ALL_ROWS: '1',
        DATE_FROM: '2017-07-01',
        TRAINING_CSV: path.join(ROOT, 'data', 'features-all.csv'),
        EXPORT_FROM: window.from,
        EXPORT_TO: window.to,
      },
      label: `merging ${span} into the feature matrix`,
    },
    {
      name: 'predictions',
      cmd: 'node',
      args: ['scripts/predict-corpus.mjs'],
      label: `scoring predictions through the canonical pipeline for ${span}`,
    },
  ];
  for (const step of tail) {
    if (!(await runDeriveStep(job, step))) return;
  }

  job.derive.status = 'done';
  job.derive.step = null;
  job.phase = null;
  job.log.push(`[derive] ${job.derive.mode} derive for ${span} in ${((Date.now() - deriveStarted) / 1000).toFixed(1)}s`);
}

export function createJob(startDate, endDate) {
  const dates = enumerateDates(startDate, endDate);
  return {
    id: `${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
    startDate,
    endDate,
    date: startDate === endDate ? startDate : null,
    status: 'running',
    phase: 'process',
    derive: null,
    totalDates: dates.length,
    datesDone: 0,
    currentDate: null,
    total: 0,
    layers: null,
    layersSummary: null,
    done: 0,
    saved: 0,
    skipped: 0,
    existing: 0,
    failed: 0,
    retried: 0,
    dates: dates.map((date) => ({ date, status: 'pending', total: 0, done: 0, saved: 0, skipped: 0, existing: 0, failed: 0, retried: 0 })),
    startedAt: new Date().toISOString(),
    finishedAt: null,
    error: null,
    log: [`Job started for ${startDate === endDate ? startDate : `${startDate} → ${endDate}`} (${dates.length} date${dates.length === 1 ? '' : 's'})`],
  };
}

/** One match with a single retry when a source errored (not when it is absent). */
async function processMatch(m, date, job, entry) {
  const label = `${m.home} vs ${m.away}`;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const record = await processOne(m, date);
      if (attempt === 1 && hasRetryableSourceError(record)) {
        entry.retried += 1;
        job.retried += 1;
        job.log.push(`[${date}] retrying ${label} (source error)`);
        await sleep(RETRY_DELAY);
        continue;
      }
      return record;
    } catch (error) {
      // No result means no record; retrying cannot change that.
      if (error.code === 'NO_OUTCOME') throw error;
      if (attempt === 1) {
        entry.retried += 1;
        job.retried += 1;
        job.log.push(`[${date}] retrying ${label} after error: ${error.message}`);
        await sleep(RETRY_DELAY);
        continue;
      }
      throw error;
    }
  }
  return null;
}

async function runDate(job, entry, options) {
  const { limit = 0 } = options;
  job.currentDate = entry.date;
  entry.status = 'running';
  job.log.push(`[${entry.date}] loading fixtures…`);

  let fixtures;
  try {
    fixtures = await getProcessFixtures(entry.date);
  } catch (error) {
    entry.status = 'error';
    entry.error = error.message;
    job.datesDone += 1;
    job.log.push(`[${entry.date}] fixtures failed: ${error.message}`);
    return;
  }

  let matches = flattenMatches(fixtures);
  if (limit && limit > 0) matches = matches.slice(0, limit);
  entry.total = matches.length;
  job.total += matches.length;
  const sync = fixtures.sync || {};
  job.log.push(
    `[${entry.date}] ${matches.length} matches in the tracked competitions on the date${limit ? ` (limit ${limit})` : ''}`
      + (sync.paired !== undefined ? ` — ${sync.paired} paired with StatsHub, ${sync.unpaired || 0} without` : ''),
  );

  let index = 0;
  async function worker() {
    while (index < matches.length) {
      const m = matches[index];
      index += 1;
      const label = `${m.home} vs ${m.away}`;
      try {
        if (!m.url) {
          entry.skipped += 1;
          job.skipped += 1;
          job.log.push(`[${entry.date}] skipped ${label}: no match page to read its details from`);
        } else if (fixtureIsUnfinished(m)) {
          entry.skipped += 1;
          job.skipped += 1;
          job.log.push(`[${entry.date}] skipped ${label}: not finished (no outcome to store)`);
        } else if (isProcessedResult(recordKey(entry.date, m.url), m.homeScore, m.awayScore)) {
          // Same fixture, same scoreline, explanation already written: scraping
          // it again cannot change anything, so a re-run of a range is cheap.
          // The layers are rebuilt from the stored record, so a range already in
          // the database still reports its rows and a re-run stays idempotent.
          entry.existing += 1;
          job.existing += 1;
          let layers = null;
          try {
            layers = writeStoredLayers(recordKey(entry.date, m.url));
          } catch (error) {
            console.error(`[intelligence] ${recordKey(entry.date, m.url)}: ${error.message}`);
            job.log.push(`[${entry.date}] layers failed for ${label}: ${error.message}`);
          }
          addLayers(job, layers);
          job.log.push(`[${entry.date}] up to date ${label}: ${m.homeScore}-${m.awayScore} already stored (not re-scraped)`);
        } else {
          const processed = await processMatch(m, entry.date, job, entry);
          addLayers(job, processed?.intelligence);
          entry.saved += 1;
          job.saved += 1;
        }
      } catch (error) {
        if (error.code === 'NO_OUTCOME') {
          entry.skipped += 1;
          job.skipped += 1;
          job.log.push(`[${entry.date}] skipped ${label}: no final score (not stored)`);
        } else {
          entry.failed += 1;
          job.failed += 1;
          job.log.push(`[${entry.date}] FAILED ${label}: ${error.message}`);
        }
      }
      entry.done += 1;
      job.done += 1;
      if (entry.done % 10 === 0 || entry.done === matches.length) {
        job.log.push(`[${entry.date}] ${entry.done}/${matches.length} — saved ${entry.saved}, skipped ${entry.skipped}, failed ${entry.failed}`);
      }
    }
  }

  const workers = Array.from({ length: Math.min(CONCURRENCY, matches.length || 1) }, () => worker());
  await Promise.all(workers);

  entry.status = entry.failed ? 'partial' : 'done';
  job.datesDone += 1;
  job.log.push(`[${entry.date}] finished — ${entry.saved}/${entry.total} saved, ${entry.existing} already stored, ${entry.skipped} skipped, ${entry.failed} failed, ${entry.retried} retried`);
}

export async function runProcessJob(job, options = {}) {
  const report = () => {
    if (typeof options.onProgress !== 'function') return;
    try { options.onProgress(job); } catch (error) { console.error('[process] progress:', error.message); }
  };
  try {
    for (const entry of job.dates) {
      // A resumed run keeps the dates it already finished.
      if (entry.status === 'done' || entry.status === 'partial') continue;
      await runDate(job, entry, options);
      report();
    }
    job.log.push(
      `All dates finished: ${job.saved}/${job.total} matches saved across ${job.datesDone} dates, ${job.existing} already stored, ${job.skipped} skipped without an outcome, ${job.failed} failed, ${job.retried} retried.`,
    );
    // The per-layer report is part of the result: what landed, and how many
    // matches genuinely had nothing for that layer.
    if (job.layers) {
      job.layersSummary = LAYERS
        .filter((layer) => job.layers[layer.table])
        .map((layer) => `${layer.table} ${job.layers[layer.table].rows} row(s)/${job.layers[layer.table].matches} match(es)`);
      job.log.push(`[layers] ${job.layersSummary.join(' · ')}`);
    } else if (job.total > 0) {
      job.log.push('[layers] no match was written, so no intelligence rows were produced');
    }
    // Close the loop inside the job: the rows it just wrote must open in the
    // Database tab with features and a prediction, not only an explanation.
    // A batch backfill defers it instead: deriving per window would rebuild
    // ratings, features and predictions over the whole corpus every time.
    if (options.derive === false) {
      job.derive = { status: 'deferred', step: null, steps: [], mode: null, window: null, scored: 0, error: null };
      job.log.push('[derive] deferred — the batch rebuilds ratings, features and scoring once at the end');
    } else {
      await deriveForJob(job);
      if (job.derive?.status === 'done') {
        job.log.push(`Derived store ready: ${job.derive.scored} prediction row(s) rebuilt with Model 1; the deep RL read is rolled out on demand.`);
      }
    }
    job.status = 'done';
    job.finishedAt = new Date().toISOString();
  } catch (error) {
    job.status = 'error';
    job.error = error.message;
    job.finishedAt = new Date().toISOString();
    job.log.push(`Job failed: ${error.message}`);
  }
  report();
  return job;
}
