import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import { Worker } from 'node:worker_threads';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseDateKey } from './lib/betexplorer.js';
import { getProcessFixtures } from './lib/fixtures.js';
import { getMatchDetails, getPrematchOdds, parseMatchUrl } from './lib/match.js';
import { getStatshubMatch, statsHubStatus } from './lib/statshub.js';
import { getSoccerwayMatch } from './lib/soccerway.js';
import { fetchImage } from './lib/statshubHttp.js';
import { createJob, runProcessJob, saveProcessJobs, loadProcessJobs } from './lib/process.js';
import { intelligenceStats, readStoredLayers } from './lib/intelligence.js';
import { loadEvidence, fairOdds } from './lib/reality.js';
import { simulateReality, contextFromHistory } from './lib/scenarios.js';
import { livePrediction } from './lib/livePrediction.js';
import { processUpcomingDate, listUpcoming, upcomingDates, predictUpcoming, predictUpcomingDate, deleteUpcoming } from './lib/upcoming.js';
import { seedFromString, deserializeNet, rollout, inputFromStored } from './lib/drl.js';
import { readScoring, scoringStats, scoringForKeys, analysisFor } from './lib/scoring.js';
import { buildTeamAnalysis } from './lib/teamAnalysis.js';
import {
  listRecords,
  databaseStats,
  getRecord,
  getFeatures,
  getLineup,
  getLineupFeatures,
  getPrediction,
  getPredictions,
  getDb,
  featureCoverage,
  deleteRecords,
  resetStorage,
  pruneWithoutOutcome,
  listDates,
} from './lib/storage.js';
import { requestBuffer, netguardStatus } from './lib/netguard.js';
import { buildDnaEngine, dnaStamp, investigate as investigateDna, dnaSummary } from './lib/dna.js';
import { buildRows, simulate, pricedCandidates, composeCard, loadModel, liveRow } from './lib/ensemble.js';
import { resolveFixtureTeams } from './lib/teamNames.js';
import { predictFixture } from './lib/labPredict.js';
import { contextCard, hasContextModel, scoreContext } from './lib/contextNet.js';
import { drawCard, hasScoreModel } from './lib/scoreNet.js';
import { boardForDate, modelSummary, prepareLiveForm } from './lib/unexpectedPredict.js';
import { evidenceCard } from './lib/goalEvidence.js';
import { secondHalfCard } from './lib/secondHalfModel.js';
import { incidentCard } from './lib/incidentModel.js';
import { analysisCard } from './lib/analysisModel.js';
import { buildSlip, slipLedger, slipDates, slipLoggedDates } from './lib/slip.js';
import { recordBoard, ensureResults } from './lib/results.js';
import { scorelinePayload } from './lib/scorelines.js';
import { loadPath, evaluateAll, selectForDate, massCells, summarizeCells, GATES, DEFAULT_WEIGHTS, MAX_GOALS } from './lib/simulation.js';
import { createMatch, advance, runToFullTime, snapshot as simSnapshot, metaOf as simMeta, listClubs as simClubs, resolveClubName } from './lib/liveMatch.js';
import { getClubNews } from './lib/availability.js';
import { buildSimContext } from './lib/simContext.js';
import { liveSimSnapshot, newsFromTeamNews } from './lib/simLive.js';
import { priorFromContext, runAdaptive } from './lib/simSelect.js';
import { feedMarket, marketSnapshot } from './lib/marketOdds.js';
import { buildSlip as buildBetSlip, legsFor as betSlipLegs } from './lib/betSlip.js';
import { runBacktest, writeBacktestReport } from './lib/simBacktest.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 3000;
const IMAGE_REFERERS = {
  'www.betexplorer.com': 'https://www.betexplorer.com/',
  'cci.betexplorer.com': 'https://www.betexplorer.com/',
  'images.statshub.com': 'https://www.statshub.com/',
};
const ALLOWED_IMAGE_HOSTS = new Set(Object.keys(IMAGE_REFERERS));
const imageCache = new Map();
const MAX_IMAGE_CACHE = 600;

// Express 4 does not catch a rejected async handler, and Node treats an
// unhandled rejection as fatal: one bad read used to take the whole site down
// and leave the browser with a bare 502. Log it and keep serving instead.
process.on('unhandledRejection', (reason) => {
  console.error('[unhandled]', reason instanceof Error ? reason.stack : reason);
});

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '2mb' }));

// ---------- history database + processing ----------
const processJobs = new Map();
const persistProcessJobs = () => saveProcessJobs([...processJobs.values()]);

/**
 * A run must outlive the server. On start, the saved jobs come back, and any
 * run that was not finished keeps going: finished dates are skipped, and a
 * date that was interrupted is redone with its stored matches skipped.
 */
function resumeInterruptedJobs() {
  const saved = loadProcessJobs();
  if (!saved.length) return;
  let resumed = 0;
  for (const job of saved) {
    processJobs.set(job.id, job);
    if (job.status !== 'running') continue;
    const left = job.dates.filter((entry) => entry.status !== 'done' && entry.status !== 'partial').length;
    job.status = 'running';
    job.log = Array.isArray(job.log) ? job.log : [];
    job.log.push(`[resume] server restarted — ${left} date(s) still to process`);
    console.log(`[process] resuming run ${job.id}: ${left} date(s) left`);
    resumed += 1;
    runProcessJob(job, { ...(job.options || {}), onProgress: persistProcessJobs }).catch((e) => console.error('[process]', e.message));
  }
  if (resumed) persistProcessJobs();
}

app.post('/api/process', (req, res) => {
  const body = req.body || {};
  const single = String(body.date || '').trim();
  const startDate = String(body.startDate || single || '').trim();
  const endDate = String(body.endDate || single || '').trim();

  if (!parseDateKey(startDate) || !parseDateKey(endDate)) {
    res.status(400).json({ error: 'Provide valid dates in YYYY-MM-DD format.' });
    return;
  }
  if (startDate > endDate) {
    res.status(400).json({ error: 'Start date must be on or before the end date.' });
    return;
  }
  // The job already walks its dates one after another and reports progress, so
  // a year is only a long run, not a bigger batch. The cap stays so a mistyped
  // year cannot queue decades of scraping in a single job.
  const spanDays = (Date.parse(`${endDate}T00:00:00Z`) - Date.parse(`${startDate}T00:00:00Z`)) / 86400000;
  if (spanDays > 365) {
    res.status(400).json({ error: 'A range can cover at most 366 days (a full year). Process a narrower window.' });
    return;
  }

  const limit = Math.max(0, Number(body.limit) || 0);
  // A batch backfill passes derive: false and rebuilds the stores once at the end.
  const derive = !(body.derive === false || body.derive === 0 || body.derive === '0');
  const job = createJob(startDate, endDate);
  job.options = { limit, derive };
  processJobs.set(job.id, job);
  while (processJobs.size > 8) processJobs.delete(processJobs.keys().next().value);
  persistProcessJobs();
  runProcessJob(job, { limit, derive, onProgress: persistProcessJobs }).catch((e) => console.error('[process]', e.message));
  res.json(job);
});

app.get('/api/process/:jobId', (req, res) => {
  const job = processJobs.get(req.params.jobId);
  if (!job) { res.status(404).json({ error: 'Job not found' }); return; }
  res.json(job);
});

app.get('/api/process', (_req, res) => {
  const latest = [...processJobs.values()].pop() || null;
  res.json({ jobs: [...processJobs.values()], latest });
});

app.get('/api/database/stats', (_req, res) => {
  res.json({ ...databaseStats(), scoring: scoringStats(getDb()) });
});

app.get('/api/database', (req, res) => {
  const payload = listRecords({
    date: req.query.date || null,
    outcome: req.query.outcome || null,
    league: req.query.league || null,
    q: req.query.q || null,
    limit: req.query.limit || 100,
    offset: req.query.offset || 0,
  });
  // Scoring timings for the rows on this page, in one query.
  const scoring = scoringForKeys(getDb(), payload.matches.map((row) => row.key));
  const matches = payload.matches.map((row) => listRow(row, scoring.get(row.key) || null));
  res.json({ ...payload, matches, stats: { ...databaseStats(), scoring: scoringStats(getDb()) } });
});

const standingCell = (s) => (s ? { rank: s.rank ?? null, points: s.points ?? null } : null);

/**
 * The Database table shows a fixed set of columns. The stored record also holds
 * events, line-ups, odds boards and predictions, and a thousand of those put
 * tens of megabytes on every visit; only the cells the table paints are sent.
 */
function listRow(row, scoring) {
  return {
    key: row.key,
    date: row.date,
    time: row.time || null,
    league: row.league || '',
    home: row.home,
    away: row.away,
    homeScore: row.homeScore ?? null,
    awayScore: row.awayScore ?? null,
    outcome: row.outcome || null,
    extraTime: row.extraTime
      ? { label: row.extraTime.label || null, score: row.extraTime.score || null }
      : null,
    scoring: scoring || null,
    best1x2: row.best1x2 || null,
    odds: Array.isArray(row.odds) ? row.odds : null,
    standings: row.standings
      ? { home: standingCell(row.standings.home), away: standingCell(row.standings.away) }
      : null,
    explanation: row.explanation ? { headline: row.explanation.headline || null } : null,
  };
}

/**
 * The Datasets tab reads both collections from one place: the rows scraped
 * from the website, and the rows imported from a CSV file. Only the spine
 * columns are read, so a page of 100 rows stays cheap on a 260k-row table.
 */
app.get('/api/datasets', (req, res) => {
  const handle = getDb();
  const wanted = String(req.query.source || '');
  const source = wanted === 'scraped' || wanted === 'import' ? wanted : null;
  const date = String(req.query.date || '').trim();
  const q = String(req.query.q || '').trim();
  const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 500);
  const offset = Math.max(Number(req.query.offset) || 0, 0);

  const clauses = [];
  const params = [];
  if (source) { clauses.push('source = ?'); params.push(source); }
  if (/^\d{4}-\d{2}-\d{2}$/.test(date)) { clauses.push('date = ?'); params.push(date); }
  if (q) {
    clauses.push("lower(coalesce(home, '') || ' ' || coalesce(away, '') || ' ' || coalesce(league, '')) LIKE ? ESCAPE '\\'");
    params.push(`%${q.toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const total = handle.prepare(`SELECT COUNT(*) AS c FROM matches ${where}`).get(...params).c;
  const rows = handle
    .prepare(
      `SELECT key, date, source, time, league, country, home, away, home_score, away_score, outcome, body
       FROM matches ${where}
       ORDER BY date DESC, rowid DESC
       LIMIT ? OFFSET ?`,
    )
    .all(...params, limit, offset)
    .map((row) => {
      // The list stays light: the panel fetches the stored fields of one match on tap.
      let body = {};
      try { body = JSON.parse(row.body || '{}'); } catch { body = {}; }
      return {
        key: row.key,
        date: row.date,
        source: row.source,
        league: row.league,
        country: row.country,
        home: row.home,
        away: row.away,
        home_score: row.home_score,
        away_score: row.away_score,
        outcome: row.outcome,
        detail: { time: row.time || body.time || null },
      };
    });
  const sources = handle
    .prepare(
      `SELECT source, COUNT(*) AS matches, COUNT(DISTINCT date) AS dates, MIN(date) AS first, MAX(date) AS last
       FROM matches GROUP BY source ORDER BY source`,
    )
    .all();
  res.json({ total, offset, limit, rows, sources });
});

/**
 * Every stored field of one match, for the panel under the Datasets table.
 * Read on tap so a page of 50 rows does not carry 50 full bodies.
 */
app.get('/api/datasets/match', (req, res) => {
  const key = String(req.query.key || '').trim();
  if (!key) { res.status(400).json({ error: 'A match key is required.' }); return; }
  const record = getRecord(key);
  if (!record) { res.status(404).json({ error: 'Match not found.' }); return; }
  let facts = null;
  try {
    facts = getDb()
      .prepare('SELECT ht_home, ht_away, ft_home, ft_away, et_home, et_away, venue, venue_city, referee, attendance, status FROM match_facts WHERE match_key = ?')
      .get(key) || null;
  } catch { facts = null; }
  res.set('Cache-Control', 'no-store');
  res.json({ record, facts });
});

app.get('/api/database/dates', (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(listDates());
});

app.get('/api/database/intelligence', (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(intelligenceStats());
});

app.get('/api/database/match', (req, res) => {
  const key = String(req.query.key || '');
  const record = getRecord(key);
  if (!record) { res.status(404).json({ error: 'Record not found' }); return; }
  // Derived pre-match state, keyed to the match. Never bookmaker input.
  record.features = getFeatures(key);
  record.lineup = getLineup(key);
  record.lineupFeatures = getLineupFeatures(key);
  record.predictions = getPredictions(key);
  // The served row is the deep RL rollout. A stored match carries Model 1's rows, so the
  // simulation can be rebuilt deterministically without re-deriving features.
  const servedArtifact = readJson('predict-model.json');
  const storedRow = record.predictions[0] || null;
  const drl = servedArtifact?.models?.drl ? scoreStored(servedArtifact, key) : null;
  if (storedRow && drl) {
    record.predictions = [{
      ...storedRow,
      model: drl.label,
      p1: drl.p1,
      pX: drl.pX,
      p2: drl.p2,
      p_over25: drl.over25,
      p_btts: drl.btts,
      score_top: JSON.stringify(drl.top),
      lambda_home: drl.lambdaHome,
      lambda_away: drl.lambdaAway,
      sims: drl.runs,
      sim_se: drl.se,
      confidence: drl.confidence,
      first_goal: drl.first_goal,
      goals_timing: drl.goals_timing,
      policy: drl.policy,
      final: true,
    }, ...record.predictions];
  }
  record.prediction = record.predictions[0] || null;
  // Stored scoring timings and the analysis read the Database tab shows.
  record.scoring = readScoring(getDb(), key) || analysisFor(getDb(), key).scoring;
  record.analysis = analysisFor(getDb(), key);
  // The new shared layers, read from their own tables.
  record.stored = readStoredLayers(key);
  res.set('Cache-Control', 'no-store');
  res.json(record);
});

app.get('/api/features/coverage', (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(featureCoverage());
});

app.delete('/api/database', (req, res) => {
  const body = req.body || {};
  const all = Boolean(body.all);
  const keys = Array.isArray(body.keys) ? body.keys.map(String).filter(Boolean) : [];
  const filters = {
    date: body.date || null,
    outcome: body.outcome || null,
    league: body.league || null,
    q: body.q || null,
  };
  const hasFilters = Boolean(filters.date || filters.outcome || filters.league || filters.q);

  if (!all && !keys.length && !hasFilters) {
    res.status(400).json({ error: 'Choose matches to delete, or confirm deleting the whole database.' });
    return;
  }

  // Deletion is irreversible, so the caller must type the exact phrase.
  const phrase = all ? 'DELETE ALL' : 'DELETE';
  if (String(body.confirm || '').trim() !== phrase) {
    res.status(400).json({ error: `Type ${phrase} to confirm deletion.` });
    return;
  }

  // A full wipe is a file-level reset: row-by-row deletion of 534k matches
  // plus cascades takes minutes and leaves the WAL bloated. Specific keys and
  // filtered slices still use the transactional delete path.
  const result = all ? resetStorage({ includeLegacy: true }) : deleteRecords({ keys, all, ...filters });
  if (all) {
    for (const name of [
      'features-all.csv',
      'features-all.meta.json',
      'predict-model.json',
      'eval-m4.json',
      'eval-m4-out.json',
      'test-probs.npz',
      'training.csv',
    ]) {
      fs.rmSync(path.join(__dirname, 'data', name), { force: true });
    }
  }
  console.log(`[database] deleted ${result.deleted} record(s); ${result.remaining} remaining`);
  res.json({ ...result, stats: databaseStats() });
});

/* ---------- open-data library (data/raw + data/processed) ---------- */
function dirUsage(dir) {
  let files = 0;
  let bytes = 0;
  const stack = [dir];
  while (stack.length) {
    const current = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name === '.git') continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile()) {
        files += 1;
        try {
          bytes += fs.statSync(full).size;
        } catch {
          /* raced with a delete */
        }
      }
    }
  }
  return { files, bytes };
}

app.get('/api/library', (_req, res) => {
  const out = {
    checkedAt: new Date().toISOString(),
    generatedAt: null,
    datasets: [],
    totals: { datasets: 0, present: 0, files: 0, bytes: 0 },
    validation: null,
    errors: [],
  };
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, 'data', 'processed', 'manifest.json'), 'utf8'));
    out.generatedAt = manifest.generated_at ?? null;
    for (const set of manifest.datasets ?? []) {
      const abs = path.join(__dirname, set.local_path);
      const live = fs.existsSync(abs) ? dirUsage(abs) : { files: 0, bytes: 0 };
      out.datasets.push({
        name: set.name,
        category: set.category,
        localPath: set.local_path,
        format: set.format,
        records: set.matches,
        license: set.license,
        attribution: set.attribution,
        terms: set.terms,
        notes: set.notes ?? '',
        liveFiles: live.files,
        liveBytes: live.bytes,
        present: live.files > 0,
      });
      out.totals.files += live.files;
      out.totals.bytes += live.bytes;
    }
    out.totals.datasets = out.datasets.length;
    out.totals.present = out.datasets.filter((d) => d.present).length;
  } catch (error) {
    out.errors.push(`manifest: ${error.message}`);
  }
  try {
    out.validation = JSON.parse(fs.readFileSync(path.join(__dirname, 'data', 'processed', 'validation.json'), 'utf8'));
  } catch (error) {
    out.errors.push(`validation: ${error.message}`);
  }
  res.json(out);
});

app.get('/api/net-status', async (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ netguard: netguardStatus(), statshub: await statsHubStatus() });
});

app.get('/api/fixtures', async (req, res) => {
  const date = String(req.query.date || '');
  if (!parseDateKey(date)) {
    res.status(400).json({ error: 'Provide a valid date in YYYY-MM-DD format.' });
    return;
  }

  try {
    const data = await getProcessFixtures(date);
    // Keep the finished scores: the DNA slip is issued from stored fixtures, and
    // without the score on file its picks could never be graded.
    recordBoard(date, data);
    res.set('Cache-Control', 'no-store');
    res.json(data);
  } catch (error) {
    console.error(`[fixtures] ${date}: ${error.message}`);
    res.status(502).json({
      error: 'Could not load fixtures from BetExplorer. Please try again in a moment.',
    });
  }
});

const MATCH_CACHE_TTL = 60 * 1000;
const matchCache = new Map();
// Optional sources get this long before the route answers with what is ready.
const MATCH_BUDGET_MS = Number(process.env.MATCH_BUDGET_MS) || 1500;

/**
 * Give a source a deadline without cancelling it: work that misses the deadline
 * keeps running and warms the caches for the next request.
 */
function withDeadline(promise, ms) {
  const started = Date.now();
  let timer;
  const settle = (status, value, error) => ({ status, value, error, ms: Date.now() - started });
  const guarded = Promise.resolve(promise)
    .then((value) => settle(value ? 'ok' : 'empty', value))
    .catch((error) => settle('error', null, error.message));
  const deadline = new Promise((resolve) => {
    timer = setTimeout(() => resolve(settle('pending', null)), ms);
  });
  return Promise.race([guarded, deadline]).finally(() => clearTimeout(timer));
}

app.get('/api/match', async (req, res) => {
  const url = String(req.query.url || '');
  const market = String(req.query.market || '1x2');
  const statshubId = Number(req.query.sh || 0);

  // A quick render returns the hero immediately; ?full=1 waits for the extras
  // (head-to-head, standings, odds) that the quick call warms in the background.
  const quick = req.query.full !== '1';
  const cacheKey = `${url}|${market}|${statshubId}`;
  const cached = matchCache.get(cacheKey);
  if (cached && Date.now() - cached.at < MATCH_CACHE_TTL) {
    res.set('Cache-Control', 'no-store');
    res.json({ ...cached.payload, cached: true });
    return;
  }

  const started = Date.now();

  try {
    // Soccerway uses the same Livesport match code as BetExplorer's URL id.
    const soccerwayId = parseMatchUrl(url)?.id || null;
    const deadline = MATCH_BUDGET_MS;
    const optional = (promise, label) =>
      promise
        ? withDeadline(
            promise.catch((error) => {
              console.error(`[match:${label}] ${url}: ${error.message}`);
              return null;
            }),
            deadline,
          )
        : Promise.resolve({ status: 'none', value: null, ms: 0 });

    const pageTask = getMatchDetails(url, market, { interactive: true, quick });
    const [pageFirst, statshub, prematch, soccerway] = await Promise.all([
      withDeadline(pageTask, deadline),
      optional(statshubId > 0 ? getStatshubMatch(statshubId, { interactive: true }) : null, 'statshub'),
      optional(getPrematchOdds(url, { interactive: true }), 'prematch'),
      optional(soccerwayId ? getSoccerwayMatch(soccerwayId, { interactive: true }) : null, 'soccerway'),
    ]);

    // The hero and odds need the BetExplorer page; wait for it rather than
    // failing the whole view, and keep the optional sources on their deadline.
    const page =
      pageFirst.status === 'ok' ? pageFirst : await withDeadline(pageTask, 8000);

    if (!page.value) {
      throw new Error(page.error || 'BetExplorer returned no match page.');
    }

    const payload = {
      ...page.value,
      prematch: prematch.value,
      statshub: statshub.value,
      soccerway: soccerway.value,
      statshubStatus: await statsHubStatus(),
      extrasPending: Boolean(page.value?.extrasPending),
      sources: {
        betexplorer: {
          status: page.value?.extrasPending ? 'partial' : page.status,
          ms: page.ms,
        },
        statshub: { status: statshub.status, ms: statshub.ms },
        prematch: { status: prematch.status, ms: prematch.ms },
        soccerway: { status: soccerway.status, ms: soccerway.ms },
      },
      fetchedInMs: Date.now() - started,
    };

    const complete = Object.values(payload.sources).every((source) =>
      source.status === 'ok' || source.status === 'none',
    );
    if (complete) {
      matchCache.set(cacheKey, { payload, at: Date.now() });
      while (matchCache.size > 80) matchCache.delete(matchCache.keys().next().value);
    }

    res.set('Cache-Control', 'no-store');
    res.json(payload);
  } catch (error) {
    const status = error.statusCode === 400 ? 400 : 502;
    console.error(`[match] ${url}: ${error.message}`);
    res.status(status).json({
      error:
        status === 400
          ? error.message
          : 'Could not load match details from BetExplorer. Please try again in a moment.',
    });
  }
});

// Live rows for unprocessed fixtures are rebuilt from the sources; a short
// cache keeps re-clicking a match from re-fetching the whole match page.
const livePredictionCache = new Map();
const LIVE_PREDICTION_TTL = 5 * 60 * 1000;

app.get('/api/prediction', async (req, res) => {
  const url = String(req.query.url || '');
  const date = String(req.query.date || '');
  if (!url || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    res.status(400).json({ error: 'Provide a match URL and its date.' });
    return;
  }

  const sh = Number(req.query.sh || 0);
  const key = `${date}|${url}`;
  const artifact = readJson('predict-model.json');
  const liveKey = `${key}|sh:${sh}`;
  let predictions = getPredictions(key);
  const lineup = getLineup(key);
  const lineupFeatures = getLineupFeatures(key);
  const evaluation = readJson('lineup-eval.json');

  // A fixture that has not been processed yet has no stored row. Build the
  // feature block live from the sources the match page already reaches, and
  // label every number as live rather than stored.
  let live = null;
  // The live read also supplies the team form the Analysis tab analyses; it is
  // cached beside the prediction so a cached answer keeps the same window.
  let liveTeam = null;
  if (!predictions.length) {
    const cachedLive = livePredictionCache.get(liveKey);
    if (cachedLive && Date.now() - cachedLive.at < LIVE_PREDICTION_TTL) {
      live = cachedLive.value;
      liveTeam = cachedLive.team || null;
    } else {
      try {
        const [detail, prematch, statshub] = await Promise.all([
          getMatchDetails(url, '1x2', { interactive: true, quick: false }),
          getPrematchOdds(url, { interactive: true }).catch(() => null),
          sh > 0 ? getStatshubMatch(sh, { interactive: false }).catch(() => null) : null,
        ]);
        if (detail && prematch) detail.prematch = prematch;
        if (detail && statshub) detail.statshub = statshub;
        live = await livePrediction(detail);
        liveTeam = detail
          ? {
              form: detail.statshub?.form || null,
              h2h: detail.h2h || null,
              home: detail.home || null,
              away: detail.away || null,
              kickoff: detail.statshub?.kickoff || null,
            }
          : null;
        if (live?.predictions?.length) {
          livePredictionCache.set(liveKey, { at: Date.now(), value: live, team: liveTeam });
        }
      } catch (error) {
        console.error(`[prediction:live] ${url}: ${error.message}`);
      }
    }
    if (live?.predictions?.length) predictions = live.predictions;
  }

  // A processed match has Model 1 stored. The served row is the deep RL
  // rollout, rebuilt from the same stored inputs the training read.
  let stack = live?.stack || null;
  if (!live && predictions.length) {
    const row = predictions[0];
    const drl = artifact?.models?.drl ? scoreStored(artifact, key) : null;
    if (drl) {
      predictions = [{
        ...row,
        model: drl.label,
        p1: drl.p1,
        pX: drl.pX,
        p2: drl.p2,
        p_over25: drl.over25,
        p_btts: drl.btts,
        score_top: JSON.stringify(drl.top),
        lambda_home: drl.lambdaHome,
        lambda_away: drl.lambdaAway,
        sims: drl.runs,
        sim_se: drl.se,
        confidence: drl.confidence,
        first_goal: drl.first_goal,
        goals_timing: drl.goals_timing,
        policy: drl.policy,
        final: true,
      }, ...predictions];
      stack = {
        m1: {
          label: artifact.models.m1?.label,
          status: artifact.models.m1?.status || 'active',
          p1: row.p1, pX: row.pX, p2: row.p2,
          lambda_home: row.lambda_home,
          lambda_away: row.lambda_away,
          p_over25: row.p_over25,
          p_btts: row.p_btts,
        },
        drl: {
          label: drl.label,
          status: drl.status,
          p1: drl.p1, pX: drl.pX, p2: drl.p2,
          lambdaHome: drl.lambdaHome,
          lambdaAway: drl.lambdaAway,
          over25: drl.over25,
          btts: drl.btts,
          runs: drl.runs,
          se: drl.se,
          confidence: drl.confidence,
          top: drl.top,
          first_goal: drl.first_goal,
          goals_timing: drl.goals_timing,
          policy: drl.policy,
          environment: drl.environment,
        },
        odds: Number.isFinite(row.market1)
          ? { probs: [row.market1, row.marketX, row.market2] }
          : null,
      };
    }
  }

  // The teams' own results behind the five markets: counts and averages over
  // the window before this kick-off, never a second set of probabilities.
  let teamAnalysis = null;
  try {
    teamAnalysis = buildTeamAnalysis(getDb(), {
      key,
      date,
      home: liveTeam?.home || undefined,
      away: liveTeam?.away || undefined,
      kickoff: liveTeam?.kickoff || undefined,
      form: liveTeam?.form || undefined,
      h2hSummary: liveTeam?.h2h || undefined,
    });
  } catch (error) {
    console.error(`[prediction:analysis] ${key}: ${error.message}`);
  }

  res.set('Cache-Control', 'no-store');
  res.json({
    key,
    predictions,
    teamAnalysis,
    live: Boolean(live?.predictions?.length),
    inputs: live?.inputs || [],
    extras: live?.extras || [],
    goalsMarket: live?.goalsMarket || null,
    coverage: live?.coverage || null,
    liveSources: live?.sources || [],
    liveMissing: live?.missing || [],
    lineup,
    lineupFeatures,
    stack,
    pipeline: live?.pipeline || null,
    modelVersion: artifact?.version || null,
    evaluation: evaluation
      ? {
          marketLogLoss: evaluation.benchmark?.market_log_loss ?? null,
          marketAccuracy: evaluation.benchmark?.market_accuracy ?? null,
          testN: evaluation.overlap?.test ?? null,
          decisiveModel: evaluation.decisive?.model ?? null,
          vsNoPlayer: evaluation.decisive?.vs_no_player ?? null,
          vsMarket: evaluation.decisive?.vs_market ?? null,
        }
      : null,
  });
});

// ---------- upcoming fixtures: pre-match processing and prediction ----------

/**
 * The finished-match Process lane only stores what has a final score, so a
 * date's pre-match card is handled here instead: each fixture's own recorded
 * price and kick-off plus both sides' earlier stored matches, ready for the
 * Predictions tab. It works for a date still ahead and for one already played;
 * the fixture never contributes to its own inputs either way.
 */
app.post('/api/upcoming/process', async (req, res) => {
  const body = req.body || {};
  const date = String(body.date || '').trim();
  if (!parseDateKey(date)) {
    res.status(400).json({ error: 'Provide a valid date in YYYY-MM-DD format.' });
    return;
  }
  const limit = Math.max(0, Number(body.limit) || 0);
  try {
    const result = await processUpcomingDate(date, { limit });
    console.log(
      `[upcoming] ${date}: ${result.rows.length} fixture(s) stored, ${result.skipped} skipped, `
        + `${result.coverage.real}/${result.coverage.total} input values present`,
    );
    res.set('Cache-Control', 'no-store');
    res.json(result);
  } catch (error) {
    console.error(`[upcoming] ${date}: ${error.message}`);
    res.status(502).json({ error: `Could not load fixtures for ${date}: ${error.message}` });
  }
});

app.get('/api/upcoming', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const date = String(req.query.date || '').trim();
  if (!date) {
    res.json({ dates: upcomingDates() });
    return;
  }
  if (!parseDateKey(date)) {
    res.status(400).json({ error: 'Provide a valid date in YYYY-MM-DD format.' });
    return;
  }
  const artifact = readJson('predict-model.json');
  res.json({
    date,
    fixtures: listUpcoming(date),
    dates: upcomingDates(),
    modelVersion: artifact?.version || null,
  });
});

/**
 * Remove stored upcoming fixtures — one match, or the whole date. Only the
 * pre-match records are removed; finished matches stay in the database.
 */
app.delete('/api/upcoming', (req, res) => {
  const body = req.body || {};
  const keys = Array.isArray(body.keys) ? body.keys.map(String).filter(Boolean) : [];
  const date = String(body.date || '').trim();
  if (!keys.length && !parseDateKey(date)) {
    res.status(400).json({ error: 'Provide fixture keys or a date to delete.' });
    return;
  }
  const result = deleteUpcoming({ date: parseDateKey(date) ? date : null, keys });
  console.log(`[upcoming] deleted ${result.deleted} stored fixture(s)${date ? ` for ${date}` : ''}`);
  res.set('Cache-Control', 'no-store');
  res.json(result);
});

/**
 * Score stored upcoming fixtures. One key for the per-fixture Predict button,
 * or a date to score the whole card in one request.
 */
app.post('/api/upcoming/predict', (req, res) => {
  const body = req.body || {};
  const artifact = readJson('predict-model.json');
  if (!artifact?.models?.m1) {
    res.status(503).json({ error: 'No served model artifact. Retrain the stack under Models first.' });
    return;
  }
  const rawRuns = Number(body.runs);
  const options = { runs: Number.isFinite(rawRuns) && rawRuns >= 200 ? Math.min(rawRuns, 5000) : null };
  const keys = Array.isArray(body.keys) ? body.keys.map(String).filter(Boolean) : [];
  const date = String(body.date || '').trim();
  if (!keys.length && !parseDateKey(date)) {
    res.status(400).json({ error: 'Provide fixture keys or a stored upcoming date.' });
    return;
  }

  const predictions = [];
  const missing = [];
  try {
    if (keys.length) {
      for (const key of keys) {
        const prediction = predictUpcoming(artifact, key, options);
        if (prediction) predictions.push(prediction);
        else missing.push(key);
      }
    } else {
      const result = predictUpcomingDate(artifact, date, options);
      predictions.push(...result.predictions);
      missing.push(...result.missing);
    }
  } catch (error) {
    console.error(`[upcoming:predict] ${keys.join(',') || date}: ${error.message}`);
    res.status(500).json({ error: `Could not score the stored fixture: ${error.message}` });
    return;
  }

  res.set('Cache-Control', 'no-store');
  res.json({ predictions, missing, modelVersion: artifact.version || null });
});

// ---------- context net: selection without a price ----------

/**
 * The odds-free selector. Every stored fixture on the date is scored from
 * earlier matches only: Elo, table, form, venue, rest, style, league priors and
 * head-to-head. No price is read, so an unpriced fixture is still selectable.
 */
app.get('/api/context/card', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const date = String(req.query.date || '').trim();
  if (!parseDateKey(date)) {
    res.status(400).json({ error: 'Provide a valid date in YYYY-MM-DD format.' });
    return;
  }
  if (!hasContextModel()) {
    res.status(503).json({ error: 'No context model yet. Run npm run model:context to fit it.' });
    return;
  }
  try {
    res.json(contextCard(date));
  } catch (error) {
    console.error(`[context] ${date}: ${error.message}`);
    res.status(500).json({ error: `Could not read the context model: ${error.message}` });
  }
});

/** One fixture's context read, for a caller that already knows the sides. */
app.get('/api/context/fixture', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const date = String(req.query.date || '').trim();
  const home = String(req.query.home || '').trim();
  const away = String(req.query.away || '').trim();
  if (!parseDateKey(date) || !home || !away) {
    res.status(400).json({ error: 'Provide a date, home and away.' });
    return;
  }
  if (!hasContextModel()) {
    res.status(503).json({ error: 'No context model yet. Run npm run model:context to fit it.' });
    return;
  }
  try {
    res.json(scoreContext({ date, home, away, league: String(req.query.league || ''), country: String(req.query.country || '') }));
  } catch (error) {
    console.error(`[context] ${date} ${home} v ${away}: ${error.message}`);
    res.status(500).json({ error: `Could not score the fixture: ${error.message}` });
  }
});

// ---------- score net: the draw and low-score read ----------

/**
 * The day's draw watch. Every stored fixture is read through the deep scoreline
 * model, which outputs the joint distribution over 0-0 … 5+-5+, so the draw call
 * and the 0-0 / 1-1 / 2-2 calls come off one grid and cannot contradict each
 * other. No price is read.
 */
app.get('/api/score/card', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const date = String(req.query.date || '').trim();
  if (!parseDateKey(date)) {
    res.status(400).json({ error: 'Provide a valid date in YYYY-MM-DD format.' });
    return;
  }
  if (!hasScoreModel()) {
    res.status(503).json({ error: 'No score model yet. Run npm run model:score to fit it.' });
    return;
  }
  try {
    res.json(drawCard(date));
  } catch (error) {
    console.error(`[score] ${date}: ${error.message}`);
    res.status(500).json({ error: `Could not read the score model: ${error.message}` });
  }
});

/**
 * FOOTBALL DNA — the investigation surface.
 *
 * A match is examined from matches that finished before it, every conclusion
 * carries its measured record, and "no outcome meets the standard" is a valid
 * answer. Read-only.
 */
let dnaEngine = null;
let dnaEngineStamp = null;
// The engine is a snapshot of the stored record. Rebuild when the record moves,
// so a Process run cannot leave the tab quoting evidence that is already stale.
function getDnaEngine() {
  let stamp = null;
  try {
    stamp = dnaStamp();
  } catch {
    stamp = null;
  }
  if (!dnaEngine || (stamp && stamp !== dnaEngineStamp)) {
    dnaEngine = buildDnaEngine();
    dnaEngineStamp = stamp;
  }
  return dnaEngine;
}

app.get('/api/dna/summary', (_req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    res.json(dnaSummary(getDnaEngine()));
  } catch (error) {
    console.error(`[dna:summary] ${error.message}`);
    res.status(500).json({ error: `Could not build the DNA ledger: ${error.message}` });
  }
});

// Fixtures on one date, so a match can be selected for the three-pillar read.
// Unplayed dates come from upcoming_fixtures; played dates from match_facts.
app.get('/api/dna/fixtures', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const date = String(req.query.date || '').trim();
  if (!parseDateKey(date)) {
    res.status(400).json({ error: 'Provide a valid date in YYYY-MM-DD format.' });
    return;
  }
  try {
    const upcoming = listUpcoming(date);
    if (upcoming.length) {
      const played = new Map(
        getDb()
          .prepare(
            `select match_key, ft_home, ft_away from match_facts
             where substr(match_key, 1, 10) = ? and ft_home is not null and ft_away is not null`
          )
          .all(date)
          .map((r) => [r.match_key, `${r.ft_home}-${r.ft_away}`])
      );
      res.json({
        date,
        fixtures: upcoming.map((f) => ({
          key: f.key,
          home: f.home,
          away: f.away,
          league: f.league || null,
          time: f.time || null,
          result: played.get(f.key) || null,
        })),
      });
      return;
    }
    const rows = getDb()
      .prepare(
        `select f.match_key as key, th.canonical_name as home, ta.canonical_name as away,
                f.competition_id as league, f.ft_home, f.ft_away
         from match_facts f
         left join teams th on th.team_id = f.home_team_id
         left join teams ta on ta.team_id = f.away_team_id
         where substr(f.match_key, 1, 10) = ?
         order by f.match_key`
      )
      .all(date);
    res.json({
      date,
      fixtures: rows.map((r) => ({
        key: r.key,
        home: r.home || 'Home side',
        away: r.away || 'Away side',
        league: r.league || null,
        time: null,
        result: r.ft_home !== null && r.ft_away !== null ? `${r.ft_home}-${r.ft_away}` : null,
      })),
    });
  } catch (error) {
    console.error(`[dna:fixtures] ${date}: ${error.message}`);
    res.status(500).json({ error: `Could not list the fixtures for ${date}: ${error.message}` });
  }
});

app.get('/api/dna/investigate', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const key = String(req.query.key || '').trim();
  if (!key) {
    res.status(400).json({ error: 'Provide a fixture key to investigate.' });
    return;
  }
  try {
    const report = investigateDna(getDnaEngine(), key);
    if (!report.found) {
      res.status(404).json(report);
      return;
    }
    res.json(report);
  } catch (error) {
    console.error(`[dna:investigate] ${key}: ${error.message}`);
    res.status(500).json({ error: `Could not investigate the fixture: ${error.message}` });
  }
});

/**
 * The slip for one date. A fixture earns a place only when a claim has been
 * graded forward in time, survived the held-out fifth for an unplayed match, and
 * been independently supported by the execution layer. Everything else is
 * counted, not explained — the tab hands over picks, not a report.
 * Read-only: issued slips go to data/dna-slips.jsonl, never into the record.
 */
app.get('/api/dna/slip', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const date = String(req.query.date || '').trim();
  if (!parseDateKey(date)) {
    res.status(400).json({ error: 'Provide a valid date in YYYY-MM-DD format.' });
    return;
  }
  try {
    const fixtures = listUpcoming(date);
    if (fixtures.length) await ensureResults(date, fixtures.length);
    const slip = buildSlip(getDnaEngine(), date, { log: String(req.query.log || '1') !== '0' });
    res.json(slip);
  } catch (error) {
    console.error(`[dna:slip] ${date}: ${error.message}`);
    res.status(500).json({ error: `Could not build the slip for ${date}: ${error.message}` });
  }
});

// Dates the tab can step through without the user typing blind.
// --------------------------------------------------------- reality ensemble
//
// Many small goal models, each with one job, simulated independently and then
// mixed by measured skill. The card only reads a price at the end, to ask whether
// a selection the ensemble already likes is offered above what it is worth.
let ensembleState = null;
function getEnsemble() {
  if (!ensembleState) {
    const model = loadModel();
    const { rows, teams, leagueMeans, globalMean } = buildRows();
    ensembleState = { model, rows, teams, leagueMeans, globalMean };
  }
  return ensembleState;
}

function closeOddsFor(date) {
  const db = getDb();
  const out = new Map();
  for (const r of db
    .prepare(
      `select match_key, home, draw, away, over15, over25, over35, btts
       from odds_snapshots where phase = 'close' and substr(match_key, 1, 10) = ?`
    )
    .all(String(date))) {
    out.set(r.match_key, r);
  }
  return out;
}

// ---------------------------------------------------------------- reality engine
//
// Stage 1 evidence and Stage 3 execution. Ten specialists answer the same
// fixture from different dimensions; the scenario mixture is the prediction.

let realityState = null;

const normName = (s) => String(s || '')
  .normalize('NFD')
  .replace(/[\u0300-\u036f]/g, '')
  .toLowerCase()
  .replace(/[^a-z0-9]+/g, ' ')
  .trim();

function getReality() {
  if (!realityState) {
    const model = JSON.parse(fs.readFileSync(path.join(__dirname, 'data', 'reality-model.json'), 'utf8'));
    const rows = loadEvidence();
    const byName = new Map();
    for (const r of rows) {
      byName.set(normName(r.home), r.homeId);
      byName.set(normName(r.away), r.awayId);
    }
    realityState = { model, rows, byName };
  }
  return realityState;
}

const REALITY_MARKETS = [
  { market: '1x2', selection: '1', label: 'Home win', price: (o) => o.home, prob: (m) => m.p1, hit: (t) => t.outcome === '1' },
  { market: '1x2', selection: 'X', label: 'Draw', price: (o) => o.draw, prob: (m) => m.pX, hit: (t) => t.outcome === 'X' },
  { market: '1x2', selection: '2', label: 'Away win', price: (o) => o.away, prob: (m) => m.p2, hit: (t) => t.outcome === '2' },
  { market: 'ou15', selection: 'over', label: 'Over 1.5 goals', price: (o) => o.over15, prob: (m) => m.over15, hit: (t) => t.total > 1.5 },
  { market: 'ou25', selection: 'over', label: 'Over 2.5 goals', price: (o) => o.over25, prob: (m) => m.over25, hit: (t) => t.total > 2.5 },
  { market: 'ou35', selection: 'over', label: 'Over 3.5 goals', price: (o) => o.over35, prob: (m) => m.over35, hit: (t) => t.total > 3.5 },
  { market: 'btts', selection: 'yes', label: 'Both teams score', price: (o) => o.btts, prob: (m) => m.bttsYes, hit: (t) => t.fh > 0 && t.fa > 0 },
];

app.get('/api/dna/reality', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const date = String(req.query.date || '').trim();
  if (!parseDateKey(date)) {
    res.status(400).json({ error: 'Provide a valid date in YYYY-MM-DD format.' });
    return;
  }
  try {
    const { model, rows, byName } = getReality();
    const db = getDb();
    const minSkill = 0.02;
    const eligible = Object.entries(model.skill || {})
      .filter(([, s]) => Number.isFinite(s?.edge) && s.edge >= minSkill)
      .map(([name]) => name);
    // Each market answers to the record of its own line: over 1.5 is never
    // priced on the strength of the model's over 2.5 record.
    const skillKey = { '1x2': 'oneXtwo', ou15: 'ou15', ou25: 'ou25', ou35: 'ou35', btts: 'btts' };

    const fixtures = [];
    const picks = [];
    const upcoming = listUpcoming(date);
    // A fixture stored as upcoming may since have been played; the result is
    // attached so yesterday's card can be read against what actually happened.
    const playedIndex = new Map();
    for (const r of rows) playedIndex.set(`${r.date}|${normName(r.home)}|${normName(r.away)}`, r);
    const truthOf = (r) => (r ? { fh: r.fh, fa: r.fa, outcome: r.fh > r.fa ? '1' : r.fh < r.fa ? '2' : 'X', total: r.fh + r.fa } : null);
    const source = upcoming.length
      ? upcoming.map((f) => {
          const played = playedIndex.get(`${date}|${normName(f.home)}|${normName(f.away)}`);
          // The result market and the goal markets are merged into one price
          // book: a fixture's over 2.5 and both-to-score prices sit beside its
          // 1X2 price, whichever source stored them.
          const odds = {
            ...(played?.odds || {}),
            ...(f.price || {}),
            ...(f.markets || {}),
          };
          const priced = Object.values(odds).some((value) => Number(value) > 1);
          return { home: f.home, away: f.away, league: f.league, time: f.time, key: f.key, odds: priced ? odds : null, truth: truthOf(played) };
        })
      : rows.filter((r) => r.date === date).map((r) => ({ home: r.home, away: r.away, league: r.league, time: null, key: r.key, odds: r.odds, truth: { fh: r.fh, fa: r.fa, outcome: r.fh > r.fa ? '1' : r.fh < r.fa ? '2' : 'X', total: r.fh + r.fa } }));

    for (const f of source) {
      // The alias resolver knows about renamed and re-promoted clubs; the name map
      // is only the fallback for a side the resolver has never stored.
      const resolved = resolveFixtureTeams(db, f.key || `${date}|${f.home}|${f.away}`, f.home, f.away) || {};
      const homeId = resolved.home || byName.get(normName(f.home));
      const awayId = resolved.away || byName.get(normName(f.away));
      const base = { home: f.home, away: f.away, league: f.league, time: f.time, key: f.key, result: f.truth ? `${f.truth.fh}-${f.truth.fa}` : null };
      const odds = f.odds || null;
      if (!homeId || !awayId) {
        fixtures.push({ ...base, simulated: false, reason: 'this fixture\'s teams are not in the evidence store' });
        continue;
      }
      const ctx = contextFromHistory(rows, homeId, awayId, date);
      if (!ctx) {
        fixtures.push({ ...base, simulated: false, reason: 'fewer than one prior match for one of the sides' });
        continue;
      }
      ctx.odds = odds;
      ctx.fair = fairOdds(odds);
      ctx.league = f.league || null;
      const sim = simulateReality(model, ctx);
      fixtures.push({
        ...base,
        simulated: true,
        lambda: sim.lambda,
        markets: {
          p1: sim.consensus.p1, pX: sim.consensus.pX, p2: sim.consensus.p2,
          over15: sim.consensus.over15, over25: sim.consensus.over25, over35: sim.consensus.over35,
          bttsYes: sim.consensus.bttsYes, totalMean: sim.consensus.totalMean,
          topScores: sim.consensus.topScores.slice(0, 3),
        },
        mixture: {
          p1: sim.markets.p1, pX: sim.markets.pX, p2: sim.markets.p2,
          over25: sim.markets.over25, bttsYes: sim.markets.bttsYes,
          totalMean: sim.markets.totalMean, topScores: sim.markets.topScores.slice(0, 3),
        },
        branches: sim.branches,
        votes: sim.votes,
        risk: sim.risk,
        specialists: sim.specialists.map((v) => ({
          id: v.id,
          name: v.name,
          note: v.note,
          weight: model.weights[v.id] || 0,
          abstained: Boolean(v.abstained),
          p1: v.markets?.p1 ?? null,
          pX: v.markets?.pX ?? null,
          p2: v.markets?.p2 ?? null,
          over25: v.markets?.over25 ?? null,
          bttsYes: v.markets?.bttsYes ?? null,
          score: v.markets?.topScores?.[0]?.[0] ?? null,
        })),
      });

      for (const spec of REALITY_MARKETS) {
        const key = skillKey[spec.market];
        if (!eligible.includes(key)) continue;
        // A price of the market this skill was measured on, from the fixture's
        // own book. No price stored means no pick, never a made-up one.
        const price = Number(spec.price(odds || {}));
        if (!Number.isFinite(price) || price <= 1) continue;
        const prob = spec.prob(sim.consensus);
        if (!Number.isFinite(prob)) continue;
        const fair = 1 / price;
        const edge = prob - fair;
        if (edge <= 0) continue;
        picks.push({
          ...base, market: spec.market, selection: spec.selection, label: spec.label,
          price, prob, implied: fair, edge, score: sim.consensus.topScores[0][0].replace('-', ':'),
          agreement: sim.votes['1x2']?.share ?? null,
          hit: f.truth ? spec.hit(f.truth) : null,
        });
      }
    }

    res.json({
      date,
      mode: upcoming.length ? 'upcoming' : 'replay',
      trainedAt: model.trainedAt,
      counts: model.counts,
      windows: { trainEnd: '2026-03-31', validEnd: '2026-06-30' },
      skill: model.skill,
      evaluation: model.evaluation,
      weights: model.weights,
      branches: model.branches,
      effects: model.effects,
      minSkillEdge: minSkill,
      eligibleMarkets: eligible,
      pricedMarkets: [...new Set(picks.map((p) => p.market))],
      countsSummary: {
        fixtures: fixtures.length,
        simulated: fixtures.filter((f) => f.simulated).length,
        noEvidence: fixtures.filter((f) => !f.simulated).length,
      },
      fixtures,
      picks,
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/dna/ensemble', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const date = String(req.query.date || '').trim();
  if (!parseDateKey(date)) {
    res.status(400).json({ error: 'Provide a valid date in YYYY-MM-DD format.' });
    return;
  }
  try {
    const { model, rows, teams, leagueMeans, globalMean } = getEnsemble();
    const minEdge = model.minEdge ?? 0.1;
    const minPrice = model.minPrice ?? 2;
    const minSkill = model.minSkillEdge ?? 0.02;
    // A market may only produce a priced pick when the model beat its own base
    // rate on the untouched test slice. Measured, not assumed: on this evidence
    // 1X2 does not qualify, goals and both-to-score do.
    const skill = model.marketSkill || {};
    const eligible = new Set(
      Object.entries(skill)
        .filter(([, s]) => Number.isFinite(s?.edge) && s.edge >= minSkill)
        .map(([name]) => name)
    );
    const fixtures = listUpcoming(date);
    const payload = {
      date,
      mode: fixtures.length ? 'upcoming' : 'replay',
      trainedThrough: model.trainedThrough,
      evaluation: model.evaluation || null,
      minEdge,
      minPrice,
      marketSkill: skill,
      minSkillEdge: minSkill,
      eligibleMarkets: [...eligible],
      fixtures: [],
      picks: [],
    };
    const candidates = [];
    let noEvidence = 0;

    const describe = (row, sim, extra = {}) => ({
      ...extra,
      home: row.home,
      away: row.away,
      league: row.league,
      simulated: true,
      markets: {
        p1: sim.markets.p1,
        pX: sim.markets.pX,
        p2: sim.markets.p2,
        over15: sim.markets.over15,
        over25: sim.markets.over25,
        over35: sim.markets.over35,
        bttsYes: sim.markets.bttsYes,
        totalMean: sim.markets.totalMean,
        topScores: sim.markets.topScores.slice(0, 3),
      },
      votes: sim.voted,
      experts: sim.parts.length,
      abstained: sim.abstained,
    });

    if (fixtures.length) {
      const db = getDb();
      for (const fixture of fixtures) {
        const resolved = resolveFixtureTeams(db, fixture.key, fixture.home, fixture.away);
        const row = resolved.home && resolved.away ? liveRow(teams, fixture, resolved, leagueMeans, globalMean) : null;
        const sim = row ? simulate(model, row) : null;
        if (!sim) {
          noEvidence += 1;
          payload.fixtures.push({ key: fixture.key, time: fixture.time, league: fixture.league, home: fixture.home, away: fixture.away, simulated: false });
          continue;
        }
        const odds = fixture.price
          ? { home: fixture.price.home, draw: fixture.price.draw, away: fixture.price.away }
          : null;
        candidates.push(...pricedCandidates(row, sim, odds).filter((c) => eligible.has(c.market)));
        payload.fixtures.push(describe(row, sim, { key: fixture.key, time: fixture.time, price: fixture.price || null }));
      }
    } else {
      const odds = closeOddsFor(date);
      for (const row of rows.filter((r) => r.date === date)) {
        const sim = simulate(model, row);
        if (!sim) {
          noEvidence += 1;
          payload.fixtures.push({ key: row.key, home: row.home, away: row.away, league: row.league, simulated: false });
          continue;
        }
        candidates.push(...pricedCandidates(row, sim, odds.get(row.key)).filter((c) => eligible.has(c.market)));
        payload.fixtures.push(
          describe(row, sim, {
            key: row.key,
            result: `${row.truth.fh}-${row.truth.fa}`,
            price: odds.get(row.key) || null,
          })
        );
      }
    }

    const filtered = candidates.filter((c) => c.price >= minPrice && c.edge >= minEdge);
    const card = composeCard(filtered);
    payload.picks = card.picks;
    payload.counts = {
      fixtures: payload.fixtures.length,
      simulated: payload.fixtures.filter((f) => f.simulated).length,
      noEvidence,
      pricedCandidates: candidates.length,
      overThreshold: filtered.length,
      picks: card.picks.length,
      short: card.short,
      pricedMarkets: [...new Set(candidates.map((c) => c.market))],
    };
    res.json(payload);
  } catch (error) {
    console.error(`[dna:ensemble] ${date}: ${error.message}`);
    res.status(500).json({ error: `Could not run the ensemble for ${date}: ${error.message}` });
  }
});

app.get('/api/dna/dates', (_req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    res.json(slipDates());
  } catch (error) {
    console.error(`[dna:dates] ${error.message}`);
    res.status(500).json({ error: `Could not list dates: ${error.message}` });
  }
});

/**
 * One date divided by scoreline, then by the reason each score was decided.
 * Shares the grouping with scripts/scoreline-mechanisms.mjs: the same index,
 * the same lift, the same sample sizes. Read-only.
 */
app.get('/api/dna/scorelines', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const date = String(req.query.date || '').trim();
  if (!parseDateKey(date)) {
    res.status(400).json({ error: 'Provide a valid date in YYYY-MM-DD format.' });
    return;
  }
  try {
    res.json(scorelinePayload(date, { limit: 10 }));
  } catch (error) {
    console.error(`[dna:scorelines] ${date}: ${error.message}`);
    res.status(500).json({ error: `Could not divide ${date} by scoreline: ${error.message}` });
  }
});

// ---------------------------------------------------------------- DNA test
//
// The traits of a result, asked as a question: who won, when the first goal
// came, whether both sides scored, which side of 2.5 goals it finished on. Read
// from finished matches only — a fixture that has not been played has no first
// goal, so nothing here infers one.
const FIRST_GOAL_BUCKETS = [
  { key: '1-15', label: '1–15′', min: 1, max: 15 },
  { key: '16-30', label: '16–30′', min: 16, max: 30 },
  { key: '31-45', label: '31–45′', min: 31, max: 45 },
  { key: '46-60', label: '46–60′', min: 46, max: 60 },
  { key: '61-75', label: '61–75′', min: 61, max: 75 },
  { key: '76+', label: '76′ onwards', min: 76, max: 999 },
];

const DNA_OUTCOMES = { 1: 'home win', X: 'draw', 2: 'away win' };

// Bookmaker prices turned into probabilities: the overround is removed by
// dividing each implied chance by their sum, which is all a prediction needs.
function deVigOdds(prices) {
  const implied = prices.map((p) => (Number.isFinite(p) && p > 1 ? 1 / p : 0));
  const total = implied.reduce((sum, v) => sum + v, 0);
  if (!total) return null;
  return implied.map((v) => v / total);
}

// The goal expectation that makes P(3 goals or more) equal the 2.5 line. The
// first-goal timing is then scaled by the chance the match has a goal at all.
function poissonMeanForOver25(pOver) {
  const chance = Math.min(0.999, Math.max(0.001, pOver));
  let lo = 0.05;
  let hi = 9;
  for (let i = 0; i < 60; i += 1) {
    const mid = (lo + hi) / 2;
    const tail = 1 - Math.exp(-mid) * (1 + mid + (mid * mid) / 2);
    if (tail < chance) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

app.get('/api/dna/test', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const date = String(req.query.date || '').trim();
  if (!parseDateKey(date)) {
    res.status(400).json({ error: 'Provide a valid date in YYYY-MM-DD format.' });
    return;
  }
  // "any" leaves the result unconstrained, so a single trait can be tested on
  // its own instead of forcing a choice in every section.
  const outcomeRaw = String(req.query.outcome || 'any').trim().toUpperCase();
  const outcome = outcomeRaw === 'ANY' ? null : outcomeRaw;
  if (outcome && !DNA_OUTCOMES[outcome]) {
    res.status(400).json({ error: 'Choose home win, draw, away win — or any result.' });
    return;
  }
  const firstGoal = String(req.query.firstGoal || 'any').trim();
  const bucket = FIRST_GOAL_BUCKETS.find((b) => b.key === firstGoal) || null;
  if (firstGoal !== 'any' && !bucket) {
    res.status(400).json({ error: 'Choose a first-goal window, or any time.' });
    return;
  }
  const btts = String(req.query.btts || 'any').trim().toLowerCase();
  if (!['any', 'yes', 'no'].includes(btts)) {
    res.status(400).json({ error: 'Both teams score takes yes, no or any.' });
    return;
  }
  const ou25 = String(req.query.ou25 || 'any').trim().toLowerCase();
  if (!['any', 'over', 'under'].includes(ou25)) {
    res.status(400).json({ error: 'The goals line takes over, under or any.' });
    return;
  }
  const limit = Math.min(50, Math.max(1, Math.round(Number(req.query.limit)) || 10));
  if (!outcome && firstGoal === 'any' && btts === 'any' && ou25 === 'any') {
    res.status(400).json({ error: 'Choose at least one trait: a result, a first-goal window, both teams score or the goals line.' });
    return;
  }

  try {
    const db = getDb();

    // One pass over the finished record: it is the prior every pick leans on.
    // The requested date is left out of it, so nothing that happened on the day
    // being predicted can reach the answer even when that day is already past.
    const record = db
      .prepare(
        `select m.key, m.home_score as hs, m.away_score as aw,
                s.first_goal_minute as fgm
         from matches m left join match_scoring s on s.match_key = m.key
         where m.home_score is not null and m.away_score is not null
           and m.date <> ?`
      )
      .all(date);

    const fits = (r) => {
      const result = r.hs > r.aw ? '1' : r.hs < r.aw ? '2' : 'X';
      if (outcome && result !== outcome) return false;
      const both = r.hs > 0 && r.aw > 0;
      if (btts === 'yes' && !both) return false;
      if (btts === 'no' && both) return false;
      const total = r.hs + r.aw;
      if (ou25 === 'over' && total < 3) return false;
      if (ou25 === 'under' && total > 2) return false;
      if (bucket) {
        const minute = r.fgm;
        if (!Number.isFinite(minute) || minute < bucket.min || minute > bucket.max) return false;
      }
      return true;
    };

    const recordMatched = record.filter(fits).length;

    // Every fixture stored for the date, played or not. The score columns are
    // never selected: a match that has been played is predicted exactly like one
    // that has not, from what was known before kick-off.
    const playedRows = db
      .prepare(
        `select key, time, league, country, home, away
         from matches
         where date = ? and home_score is not null and away_score is not null`
      )
      .all(date);
    const playedKeys = new Set(playedRows.map((r) => r.key));
    const upcomingRows = db
      .prepare(
        `select key, time, league, country, home, away,
                price_home as ph, price_draw as pd, price_away as pa,
                price_over25 as po25, price_under25 as pu25,
                price_btts_yes as pby, price_btts_no as pbn,
                price_known as pk, markets_known as mk
         from upcoming_fixtures
         where date = ?
         order by time asc, home asc`
      )
      .all(date);

    const fixtures = new Map();
    for (const row of upcomingRows) {
      fixtures.set(row.key, {
        key: row.key,
        time: row.time,
        league: row.league,
        country: row.country,
        home: row.home,
        away: row.away,
        market: row,
      });
    }
    for (const row of playedRows) {
      const fixture = fixtures.get(row.key) || { key: row.key };
      fixtures.set(row.key, {
        ...fixture,
        time: row.time || fixture.time || null,
        league: row.league || fixture.league || null,
        country: row.country || fixture.country || null,
        home: row.home || fixture.home,
        away: row.away || fixture.away,
      });
    }

    // The prices stored for the fixtures, which the odds store keeps a snapshot
    // of for almost every match. One reading per fixture: the first snapshot
    // with a market wins, and the next fills what it lacks.
    const oddsByKey = new Map();
    for (const row of db
      .prepare(
        `select s.match_key as key, s.home, s.draw, s.away, s.over25, s.btts, s.margin
         from odds_snapshots s join matches m on m.key = s.match_key
         where m.date = ?
         order by s.match_key asc, s.captured_at asc`
      )
      .all(date)) {
      const existing = oddsByKey.get(row.key) || {};
      for (const field of ['home', 'draw', 'away', 'over25', 'btts', 'margin']) {
        if (existing[field] == null && row[field] != null) existing[field] = Number(row[field]);
      }
      oddsByKey.set(row.key, existing);
    }

    // The pre-match model forecast stored for the fixture, where one was scored.
    const modelByKey = new Map();
    for (const row of db
      .prepare(
        `select p.key, p.p1, p.pX, p.p2, p.p_over25, p.p_btts,
                p.lambda_home, p.lambda_away
         from match_predictions p join matches m on m.key = p.key
         where m.date = ?`
      )
      .all(date)) {
      modelByKey.set(row.key, row);
    }

    // ---- the record's own rates: the prior every unplayed fixture starts from
    const outcomeCount = { 1: 0, X: 0, 2: 0 };
    const bucketCount = Object.fromEntries(FIRST_GOAL_BUCKETS.map((b) => [b.key, 0]));
    // First-goal windows by the total the match finished with: the opening goal
    // arrives earlier in a high-scoring match, which is what makes the window
    // part of a fixture's own profile rather than a constant across the date.
    const firstGoalByTotal = new Map();
    let scoredFirst = 0;
    let bttsCount = 0;
    let overCount = 0;
    let goalsTotal = 0;
    for (const r of record) {
      goalsTotal += r.hs + r.aw;
      const result = r.hs > r.aw ? '1' : r.hs < r.aw ? '2' : 'X';
      outcomeCount[result] += 1;
      if (r.hs > 0 && r.aw > 0) bttsCount += 1;
      if (r.hs + r.aw > 2) overCount += 1;
      if (Number.isFinite(r.fgm)) {
        scoredFirst += 1;
        const b = FIRST_GOAL_BUCKETS.find((x) => r.fgm >= x.min && r.fgm <= x.max);
        if (b) {
          bucketCount[b.key] += 1;
          const totalKey = Math.min(r.hs + r.aw, 6);
          const cell = firstGoalByTotal.get(totalKey) || { scored: 0, buckets: {} };
          cell.scored += 1;
          cell.buckets[b.key] = (cell.buckets[b.key] || 0) + 1;
          firstGoalByTotal.set(totalKey, cell);
        }
      }
    }
    const finished = record.length || 1;
    const recordRate = {
      outcome: outcome ? outcomeCount[outcome] / finished : 1,
      bttsYes: bttsCount / finished,
      over25: overCount / finished,
      goals: record.length ? goalsTotal / record.length : 2.6,
    };
    const bucketShare = Object.fromEntries(
      FIRST_GOAL_BUCKETS.map((b) => [b.key, scoredFirst ? bucketCount[b.key] / scoredFirst : 0])
    );

    // Poisson weight of finishing with exactly n goals.
    const poissonPmf = (mean, n) => {
      let term = Math.exp(-mean);
      for (let i = 1; i <= n; i += 1) term *= mean / i;
      return term;
    };

    // P(opening goal in this window) for a fixture whose goal expectation is
    // `mean`: the record's window share at each finishing total, weighted by how
    // likely that total is given the prices held for the fixture. Two fixtures
    // on the same date therefore convert the window differently, and changing
    // the window reorders them rather than shifting every chance equally.
    const firstGoalChance = (bucket, mean) => {
      if (!bucket) return 1;
      if (!firstGoalByTotal.size) {
        return Math.min(0.95, Math.max(0, (1 - Math.exp(-mean)) * (bucketShare[bucket.key] || 0)));
      }
      let chance = 0;
      let below = poissonPmf(mean, 0);
      for (let n = 1; n <= 6; n += 1) {
        const cell = firstGoalByTotal.get(n);
        const weight = n < 6 ? poissonPmf(mean, n) : Math.max(0, 1 - below);
        if (cell && cell.scored) {
          chance += weight * ((cell.buckets[bucket.key] || 0) / cell.scored);
        }
        if (n < 6) below += weight;
      }
      return Math.min(0.95, Math.max(0, chance));
    };

    // Each fixture on the date is ranked from pre-match evidence only: the
    // prices stored before kick-off, the pre-match model forecast stored for it,
    // or this record's own rates. Nothing about the result is read, so a date in
    // the past answers with picks exactly as it would have before kick-off.
    const predictions = [...fixtures.values()]
      .map((f) => {
        const market = f.market || {};
        const odds = oddsByKey.get(f.key) || null;
        const model = modelByKey.get(f.key) || null;
        const clamp01 = (v) => Math.min(0.999, Math.max(0.001, Number(v)));
        // A price with no opposing side is made fair by taking the book's own
        // measured margin out, the way a de-vigged pair removes the overround.
        const fairPrice = (price, margin) =>
          Number.isFinite(price) && price > 1.01
            ? clamp01((1 / price) * (1 - (Number.isFinite(margin) ? margin : 0.06)))
            : null;

        const priceTriad = deVigOdds([market.ph, market.pd, market.pa]);
        const oddsTriad = odds ? deVigOdds([odds.home, odds.draw, odds.away]) : null;
        const modelTriad =
          model && Number.isFinite(model.p1) && Number.isFinite(model.pX) && Number.isFinite(model.p2)
            ? [clamp01(model.p1), clamp01(model.pX), clamp01(model.p2)]
            : null;
        const triad = priceTriad || oddsTriad || modelTriad;
        const outcomeSource = priceTriad || oddsTriad ? 'market' : modelTriad ? 'model' : 'record';

        const priceLine = deVigOdds([market.po25, market.pu25]);
        const priceBoth = deVigOdds([market.pby, market.pbn]);
        const marketOver = priceLine ? priceLine[0] : fairPrice(market.po25);
        const marketBoth = priceBoth ? priceBoth[0] : fairPrice(market.pby);
        const oddsOver = odds ? fairPrice(odds.over25, odds.margin) : null;
        const oddsBoth = odds ? fairPrice(odds.btts, odds.margin) : null;
        const modelOver = model && Number.isFinite(model.p_over25) ? clamp01(model.p_over25) : null;
        const modelBoth = model && Number.isFinite(model.p_btts) ? clamp01(model.p_btts) : null;

        const pOver = marketOver ?? oddsOver ?? modelOver ?? recordRate.over25;
        const pBttsYes = marketBoth ?? oddsBoth ?? modelBoth ?? recordRate.bttsYes;
        const lineSource =
          marketOver != null || oddsOver != null ? 'market' : modelOver != null ? 'model' : 'record';
        const bttsSource =
          marketBoth != null || oddsBoth != null ? 'market' : modelBoth != null ? 'model' : 'record';

        const pOutcome = !outcome
          ? 1
          : triad
            ? triad[outcome === '1' ? 0 : outcome === 'X' ? 1 : 2]
            : recordRate.outcome;
        const pBtts = btts === 'yes' ? pBttsYes : btts === 'no' ? 1 - pBttsYes : 1;
        const pLine = ou25 === 'over' ? pOver : ou25 === 'under' ? 1 - pOver : 1;
        const modelLambda =
          model && Number.isFinite(model.lambda_home) && Number.isFinite(model.lambda_away)
            ? Math.max(0.2, Number(model.lambda_home) + Number(model.lambda_away))
            : null;
        const lambda =
          marketOver != null || oddsOver != null
            ? poissonMeanForOver25(pOver)
            : modelLambda != null
              ? modelLambda
              : recordRate.goals;
        const pFirst = bucket ? firstGoalChance(bucket, lambda) : 1;
        const basis =
          outcomeSource === 'market' || lineSource === 'market' || bttsSource === 'market'
            ? 'prices'
            : outcomeSource === 'model' || lineSource === 'model' || bttsSource === 'model'
              ? 'pre-match model'
              : 'record rates';
        return {
          key: f.key,
          time: f.time,
          league: f.league,
          country: f.country,
          home: f.home,
          away: f.away,
          probability: pOutcome * pBtts * pLine * pFirst,
          probabilities: { outcome: pOutcome, btts: pBtts, line: pLine, firstGoal: pFirst },
          expectedGoals: lambda,
          basis,
          priced: basis !== 'record rates',
          sources: { outcome: outcomeSource, btts: bttsSource, line: lineSource, firstGoal: 'record' },
        };
      })
      .sort((a, b) => b.probability - a.probability);

    const priced = predictions.filter((p) => p.priced).length;
    const pending = [...fixtures.keys()].filter((key) => !playedKeys.has(key)).length;

    res.json({
      date,
      mode: fixtures.size ? (priced ? 'predict' : 'unpriced') : 'none',
      filters: {
        outcome: outcome || 'any',
        outcomeLabel: outcome ? DNA_OUTCOMES[outcome] : 'any result',
        firstGoal,
        firstGoalLabel: bucket ? bucket.label : null,
        btts,
        ou25,
        limit,
      },
      counts: {
        dateMatches: fixtures.size,
        pending,
        priced,
        predicted: predictions.length,
        recordMatched,
        recordFinished: record.length,
      },
      predictions: predictions.slice(0, limit),
    });
  } catch (error) {
    console.error(`[dna:test] ${date}: ${error.message}`);
    res.status(500).json({ error: `Could not test ${date}: ${error.message}` });
  }
});

// Every slip that was actually issued, scored against what happened.
app.get('/api/dna/ledger', async (_req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    // Bring the scores for issued dates up to date first, so the ledger scores
    // the slips it already holds instead of reporting them as waiting.
    await Promise.all(
      slipLoggedDates().map(async (date) => {
        const fixtures = listUpcoming(date);
        if (fixtures.length) await ensureResults(date, fixtures.length);
      })
    );
    res.json(slipLedger(getDnaEngine()));
  } catch (error) {
    console.error(`[dna:ledger] ${error.message}`);
    res.status(500).json({ error: `Could not score the ledger: ${error.message}` });
  }
});

app.get('/api/img', async (req, res) => {
  let target;
  try {
    target = new URL(String(req.query.url || ''));
  } catch {
    res.status(400).json({ error: 'Invalid image URL.' });
    return;
  }

  if (target.protocol !== 'https:' || !ALLOWED_IMAGE_HOSTS.has(target.hostname)) {
    res.status(403).json({ error: 'Image host is not allowed.' });
    return;
  }

  const key = target.href;
  const cached = imageCache.get(key);
  if (cached && Date.now() - cached.timestamp < 24 * 60 * 60 * 1000) {
    res.set('Content-Type', cached.contentType);
    res.set('Cache-Control', 'public, max-age=86400');
    res.send(cached.buffer);
    return;
  }

  if (target.hostname === 'images.statshub.com') {
    const image = await fetchImage(target.href).catch(() => null);
    if (!image) {
      res.status(404).end();
      return;
    }
    imageCache.set(key, {
      buffer: image.buffer,
      contentType: image.contentType,
      timestamp: Date.now(),
    });
    if (imageCache.size > MAX_IMAGE_CACHE) {
      imageCache.delete(imageCache.keys().next().value);
    }
    res.set('Content-Type', image.contentType);
    res.set('Cache-Control', 'public, max-age=86400');
    res.send(image.buffer);
    return;
  }

  try {
    const upstream = await requestBuffer(target.href, {
      referer: IMAGE_REFERERS[target.hostname] || 'https://www.betexplorer.com/',
      timeoutMs: 15000,
      retries: 1,
    });

    const finalUrl = new URL(upstream.url);
    if (!ALLOWED_IMAGE_HOSTS.has(finalUrl.hostname)) {
      res.status(403).end();
      return;
    }

    const contentType = (upstream.headers.get('content-type') || '').split(';')[0].trim();
    if (!contentType.startsWith('image/') || upstream.buffer.length > 2 * 1024 * 1024) {
      res.status(415).end();
      return;
    }

    const buffer = upstream.buffer;

    imageCache.set(key, { buffer, contentType, timestamp: Date.now() });
    if (imageCache.size > MAX_IMAGE_CACHE) {
      const oldestKey = imageCache.keys().next().value;
      imageCache.delete(oldestKey);
    }

    res.set('Content-Type', contentType);
    res.set('Cache-Control', 'public, max-age=86400');
    res.send(buffer);
  } catch (error) {
    console.error(`[img] ${key}: ${error.message}`);
    res.status(502).end();
  }
});

// ---------- served ladder + retrain job ----------
const modelTrain = {
  status: 'idle',
  startedAt: null,
  finishedAt: null,
  exitCode: null,
  steps: [],
  step: null,
  log: [],
  error: null,
  result: null,
};

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(path.join(__dirname, 'data', file), 'utf8')); }
  catch { return null; }
}

/**
 * The deep RL model from the served artifact, deserialized once per version.
 * The network is the model, so it is built from the artifact rather than read
 * from a cache file of its own.
 */
let drlCache = { version: null, run: null };
function drlRuntime(artifact) {
  const model = artifact?.models?.drl;
  if (!model?.net) return null;
  if (drlCache.version === artifact.version && drlCache.run) return drlCache.run;
  const net = deserializeNet(model.net);
  if (!net) return null;
  const run = {
    net,
    environment: model.environment || null,
    goal_shape: model.goal_shape || null,
    actions: model.actions || null,
    gamma: model.gamma ?? null,
    runs: model.runs || 1200,
  };
  drlCache = { version: artifact.version || 'unversioned', run };
  return run;
}

/** Roll the served policy out for a stored match from its own stored inputs. */
function scoreStored(artifact, key) {
  const run = drlRuntime(artifact);
  if (!run) return null;
  try {
    const input = inputFromStored(getDb(), key);
    return { ...rollout(run, input, { seed: seedFromString(String(key).split('|').slice(1).join('|') || key) }), version: artifact.version || null };
  } catch (error) {
    console.error(`[drl] ${key}: ${error.message}`);
    return null;
  }
}

/** Rows and coverage actually stored for each model, not just what training wrote. */
function predictionCounts() {
  try {
    const db = getDb();
    const models = db.prepare(`
      SELECT model, COUNT(*) AS rows, COUNT(DISTINCT key) AS matches,
             COUNT(DISTINCT model_version) AS versions
        FROM match_predictions GROUP BY model ORDER BY model
    `).all();
    const total = db.prepare('SELECT COUNT(*) AS rows, COUNT(DISTINCT key) AS matches FROM match_predictions').get();
    return { rows: total.rows, matches: total.matches, models };
  } catch {
    return null;
  }
}

/** The served stack — Model 1 plus the deep RL model — joined to the rows it produced. */
function servedLadder() {
  const artifact = readJson('predict-model.json');
  if (!artifact?.models?.m1) return null;
  const counts = predictionCounts();
  const byLabel = new Map((counts?.models || []).map((row) => [row.model, row]));
  const tests = artifact.test_metrics || {};
  const drl = artifact.models.drl || null;
  return {
    version: artifact.version,
    fingerprint: artifact.fingerprint || null,
    created_at: artifact.created_at,
    trained_until: artifact.trained_until,
    odds_policy: artifact.odds_policy || null,
    calibration: artifact.calibration || null,
    notes: artifact.notes || [],
    corpus: counts ? { rows: counts.rows, matches: counts.matches } : null,
    event_matches: drl?.environment?.trained_matches || 0,
    deep_rl: drl ? {
      version: artifact.drl_version || null,
      runs: drl.runs || null,
      gamma: drl.gamma ?? null,
      actions: (drl.actions || []).map((action) => action.label),
      environment_matches: drl.environment?.trained_matches ?? null,
      episodes: drl.training?.episodes ?? null,
      q_steps: drl.training?.steps ?? null,
      test: tests.drl || null,
      hold: tests.drl_hold || null,
      first_goal: tests.drl_first_goal || null,
    } : null,
    models: ['m1', 'drl'].filter((key) => artifact.models[key]).map((key) => {
      const model = artifact.models[key];
      const stored = byLabel.get(model.label);
      return {
        key,
        label: model.label,
        task: model.task || '',
        status: model.status || 'active',
        features: model.features?.length || 0,
        trained_rows: model.trained_rows || model.trained_matches || 0,
        trained_matches: model.trained_matches || model.environment?.trained_matches || 0,
        rows: stored?.rows ?? 0,
        matches: stored?.matches ?? 0,
        versions: stored?.versions ?? 0,
        sims: model.runs || null,
        reason: model.reason || null,
        test: key === 'm1' ? (tests.m1 || null) : (tests.drl || null),
      };
    }),
    test: tests,
  };
}

function trainState() {
  return {
    status: modelTrain.status,
    startedAt: modelTrain.startedAt,
    finishedAt: modelTrain.finishedAt,
    exitCode: modelTrain.exitCode,
    step: modelTrain.step,
    steps: modelTrain.steps,
    log: modelTrain.log.slice(-120),
    error: modelTrain.error,
    result: modelTrain.result,
  };
}

app.get('/api/models', (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ served: servedLadder(), train: trainState() });
});

app.get('/api/models/train', (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(trainState());
});

const TRAIN_MIN_ROWS = 40;

/**
 * The stack fits on whatever the database holds, so the only floor is the
 * minimum the fit needs to place all three outcomes. Answering it here turns
 * that failure into an explanation instead of a job that dies three steps in.
 */
function trainingReadiness() {
  const db = getDb();
  const row = db
    .prepare(
      `SELECT COUNT(*) AS rows, MIN(date) AS first, MAX(date) AS last
         FROM matches
        WHERE outcome IN ('1','X','2')`,
    )
    .get();
  return { rows: row.rows, first: row.first, last: row.last, required: TRAIN_MIN_ROWS };
}

// The models read the database itself (lib/rawRecord.js), so a retrain is three
// Node steps and no feature store, matrix export or Python environment.
const TRAIN_STEPS = [
  {
    key: 'fit',
    label: 'Fit Model 1 on the stored rows',
    command: () => ['node', ['scripts/fit-raw-model.mjs']],
  },
  {
    key: 'drl',
    label: 'Fit the deep reinforcement learning model by self-play',
    command: () => ['node', ['scripts/train-drl.mjs']],
  },
  {
    key: 'predict',
    label: 'Re-score the corpus through the canonical pipeline',
    command: () => ['node', ['scripts/predict-corpus.mjs']],
  },
];

app.post('/api/models/train', (_req, res) => {
  if (modelTrain.status === 'running') {
    res.status(409).json({ error: 'Training is already running.', status: modelTrain.status });
    return;
  }
  const readiness = trainingReadiness();
  if (readiness.rows < readiness.required) {
    res.status(422).json({
      error:
        `Not enough matches to fit the stack: ${readiness.rows.toLocaleString()} finished matches in the database, ` +
        `and it needs at least ${readiness.required}. ` +
        `Ingest a few more dates first (the Process tab covers up to a year per run).`,
      readiness,
    });
    return;
  }

  Object.assign(modelTrain, {
    status: 'running',
    startedAt: new Date().toISOString(),
    finishedAt: null,
    exitCode: null,
    step: null,
    steps: TRAIN_STEPS.map((step) => ({ key: step.key, label: step.label, status: 'pending' })),
    log: [],
    error: null,
    result: null,
  });

  const fail = (message) => {
    modelTrain.status = 'failed';
    modelTrain.error = message;
    modelTrain.finishedAt = new Date().toISOString();
    if (modelTrain.step) modelTrain.steps[modelTrain.step.index].status = 'failed';
    modelTrain.log.push(`[failed] ${message}`);
  };

  const runNext = (index) => {
    if (index >= TRAIN_STEPS.length) {
      modelTrain.status = 'done';
      modelTrain.finishedAt = new Date().toISOString();
      modelTrain.step = null;
      modelTrain.exitCode = 0;
      modelTrain.result = servedLadder();
      if (modelTrain.result) {
        modelTrain.log.push(`[done] serving version ${modelTrain.result.version} · ${modelTrain.result.corpus?.rows?.toLocaleString() || '?'} stored rows across ${modelTrain.result.corpus?.matches?.toLocaleString() || '?'} matches · deep RL final`);
      } else {
        fail('training finished but no served artifact was written');
      }
      return;
    }

    const spec = TRAIN_STEPS[index];
    const [cmd, args] = spec.command();
    modelTrain.step = { index, key: spec.key, label: spec.label };
    modelTrain.steps[index].status = 'running';
    modelTrain.log.push(`$ ${path.basename(cmd)} ${args.join(' ')}`);

    const child = spawn(cmd, args, {
      cwd: __dirname,
      env: { ...process.env, ...(spec.env || {}) },
    });
    let tail = '';
    const push = (chunk) => {
      const lines = String(chunk).split(/\r?\n/).filter(Boolean);
      if (!lines.length) return;
      tail = lines[lines.length - 1];
      modelTrain.log.push(...lines);
      if (modelTrain.log.length > 400) modelTrain.log.splice(0, modelTrain.log.length - 400);
    };
    child.stdout.on('data', push);
    child.stderr.on('data', push);
    child.on('close', (code) => {
      modelTrain.exitCode = code;
      if (code !== 0) {
        fail(`${spec.label} failed (exit ${code})${tail ? `: ${tail}` : ''}`);
        return;
      }
      modelTrain.steps[index].status = 'done';
      runNext(index + 1);
    });
  };

  runNext(0);
  res.json(trainState());
});

// ---------- reality simulation: the path, the channel, the lanes ----------
//
// A run pours candidate weight vectors through the same channel and scores each
// one on matches from the historical record. One scored match is one sample; the
// lane count is the number of independent searches, and the server keeps the
// lane that leaves the strongest reproduction behind.
const realityPaths = new Map();
const realityJobs = new Map();
let realityLastRun = null;

const SIM_LANES = Math.max(1, Math.min(4, (os.availableParallelism?.() || 4) - 1));
const SIM_MAX_MS = 15 * 60 * 1000;

function realityPathFor({ from, to, folds }) {
  const key = `${from}|${to}|${folds}`;
  const hit = realityPaths.get(key);
  if (hit) return hit;
  const built = loadPath({ from, to, folds });
  while (realityPaths.size >= 3) realityPaths.delete(realityPaths.keys().next().value);
  realityPaths.set(key, built);
  return built;
}

const shiftDate = (key, amount) => {
  const [y, m, d] = key.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + amount);
  return dt.toISOString().slice(0, 10);
};

function realitySnapshot(job) {
  const now = Date.now();
  const elapsedMs = (job.finishedAt || now) - job.startedAt;
  return {
    id: job.id,
    status: job.status,
    budget: job.budget,
    lanes: job.lanes,
    samples: job.samples,
    elapsedMs,
    rate: elapsedMs > 0 ? job.samples / (elapsedMs / 1000) : 0,
    target: job.target,
    progress: job.budget > 0 ? Math.min(1, job.samples / job.budget) : 0,
    best: job.best,
    result: job.result || null,
    error: job.error || null,
  };
}

function realityFinish(job) {
  if (job.status === 'done') return;
  job.status = 'done';
  job.finishedAt = Date.now();
  for (const w of job.workers) w.terminate().catch(() => {});
  job.workers = [];

  // A lane that never sent a final message still reported progress, so a run
  // stopped by hand keeps the best flow it had reached instead of falling back
  // to the vector the channel started with.
  const usable = job.laneResults.filter((r) => r && r.weights && r.metrics);
  if (job.best && job.best.weights && job.best.metrics) usable.push(job.best);
  const fallback = { weights: DEFAULT_WEIGHTS.slice(), metrics: evaluateAll(DEFAULT_WEIGHTS, job.corpus) };
  let best = fallback;
  for (const r of usable) if (r.metrics.fitness > best.metrics.fitness) best = r;

  // Read the winning flow over the whole path once more on this thread, so the
  // numbers reported are one pass of one vector and not a lane's progress note.
  const metrics = evaluateAll(best.weights, job.corpus);
  job.best = { weights: best.weights, metrics };
  job.result = {
    weights: best.weights,
    gateWeights: GATES.map((g, i) => ({ ...g, weight: best.weights[i] ?? 0 })),
    metrics,
    samples: job.samples,
    elapsedMs: (job.finishedAt || Date.now()) - job.startedAt,
    lanes: job.laneResults.map((r) => (r ? { samples: r.samples, exactRate: r.metrics.exactRate, outcomeRate: r.metrics.outcomeRate } : null)),
    path: job.pathMeta,
    target: job.target,
    reached: job.target > 0 && metrics.exactRate >= job.target,
  };
  realityLastRun = {
    weights: best.weights,
    metrics,
    at: new Date().toISOString(),
    samples: job.samples,
    from: job.pathMeta.from,
    to: job.pathMeta.to,
  };
  if (job.workerError && !usable.length) {
    job.status = 'failed';
    job.error = job.workerError;
  }
}

app.get('/api/reality/path', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const from = String(req.query.from || '2024-01-01').trim();
  const to = String(req.query.to || '').trim() || '2100-12-31';
  const folds = Math.max(1, Math.min(24, Math.round(Number(req.query.folds)) || 8));
  if (!parseDateKey(from) || !parseDateKey(to)) {
    res.status(400).json({ error: 'Provide valid dates in YYYY-MM-DD format.' });
    return;
  }
  try {
    const built = realityPathFor({ from, to, folds });
    res.json({
      meta: built.meta,
      stages: built.corpus.segments.map((s, index) => ({ index: index + 1, from: s.from, to: s.to, matches: s.matches })),
      channel: GATES.map((g, i) => ({ ...g, default: DEFAULT_WEIGHTS[i] ?? 0 })),
      lanes: SIM_LANES,
      lastRun: realityLastRun,
      baseline: evaluateAll(DEFAULT_WEIGHTS, built.corpus),
    });
  } catch (error) {
    res.status(500).json({ error: `Could not lay the path: ${error.message}` });
  }
});

app.post('/api/reality/run', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const body = req.body || {};
  const from = String(body.from || '2024-01-01').trim();
  const to = String(body.to || '').trim() || '2100-12-31';
  const folds = Math.max(1, Math.min(24, Math.round(Number(body.folds)) || 8));
  const budget = Math.max(1e6, Math.min(1e12, Math.round(Number(body.budget)) || 1e9));
  const target = Math.max(0, Math.min(0.6, Number(body.target) || 0));
  if (!parseDateKey(from) || !parseDateKey(to)) {
    res.status(400).json({ error: 'Provide valid dates in YYYY-MM-DD format.' });
    return;
  }

  const running = [...realityJobs.values()].find((j) => j.status === 'running');
  if (running) {
    res.status(409).json({ error: 'A run is already in the channel. Stop it before starting another.', id: running.id });
    return;
  }

  let built;
  try {
    built = realityPathFor({ from, to, folds });
  } catch (error) {
    res.status(500).json({ error: `Could not lay the path: ${error.message}` });
    return;
  }
  if (!built.corpus.n) {
    res.status(400).json({ error: 'No finished matches in that window, so the channel has nothing to flow through.' });
    return;
  }

  const lanes = Math.max(1, Math.min(4, Math.round(Number(body.lanes)) || SIM_LANES));
  const job = {
    id: `sim-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
    status: 'running',
    startedAt: Date.now(),
    finishedAt: 0,
    budget,
    target,
    lanes,
    samples: 0,
    best: null,
    result: null,
    error: null,
    corpus: built.corpus,
    pathMeta: built.meta,
    workers: [],
    laneSamples: new Array(lanes).fill(0),
    laneResults: new Array(lanes).fill(null),
    workerError: null,
  };
  realityJobs.set(job.id, job);
  while (realityJobs.size > 6) realityJobs.delete(realityJobs.keys().next().value);

  const perLane = Math.ceil(budget / lanes);
  const deadline = job.startedAt + SIM_MAX_MS;
  let done = 0;

  for (let lane = 0; lane < lanes; lane++) {
    const worker = new Worker(new URL('./lib/simulationWorker.js', import.meta.url), {
      workerData: {
        corpus: { F: built.corpus.F, K: built.corpus.K, n: built.corpus.n, hs: built.corpus.hs, aw: built.corpus.aw, outc: built.corpus.outc, segments: built.corpus.segments },
        weights: DEFAULT_WEIGHTS.slice(),
        seed: 1000 + lane * 7919 + Math.floor(job.startedAt % 100000),
        budget: perLane,
        target: target > 0 ? target : 1,
        window: 2048,
        deadline,
      },
    });

    worker.on('message', (msg) => {
      if (msg.type === 'progress') {
        job.laneSamples[lane] = msg.samples;
        job.samples = job.laneSamples.reduce((s, v) => s + v, 0);
        if (msg.best) job.best = { weights: msg.weights, metrics: msg.best };
      } else if (msg.type === 'done') {
        job.laneSamples[lane] = msg.samples;
        job.samples = job.laneSamples.reduce((s, v) => s + v, 0);
        job.laneResults[lane] = msg;
      } else if (msg.type === 'error') {
        job.workerError = msg.message;
      }
    });
    worker.on('error', (error) => {
      job.workerError = String(error?.message || error);
    });
    worker.on('exit', () => {
      done++;
      if (done >= lanes && job.status === 'running') realityFinish(job);
    });
    job.workers.push(worker);
  }

  res.json(realitySnapshot(job));
});

app.get('/api/reality/run/:id', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const job = realityJobs.get(String(req.params.id));
  if (!job) {
    res.status(404).json({ error: 'No such run. It may have been cleared by a newer one.' });
    return;
  }
  res.json(realitySnapshot(job));
});

app.post('/api/reality/run/:id/stop', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const job = realityJobs.get(String(req.params.id));
  if (!job) {
    res.status(404).json({ error: 'No such run.' });
    return;
  }
  if (job.status === 'running') realityFinish(job);
  res.json(realitySnapshot(job));
});

app.post('/api/reality/select', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const date = String((req.body || {}).date || '').trim();
  if (!parseDateKey(date)) {
    res.status(400).json({ error: 'Provide a valid date in YYYY-MM-DD format.' });
    return;
  }
  if (!realityLastRun) {
    res.status(409).json({ error: 'Run the simulation first: a date is selected through the channel a run settles.' });
    return;
  }
  try {
    // State is built from matches strictly before the date, so the fixtures being
    // selected can never contribute to their own inputs.
    const path = realityPathFor({ from: '1990-01-01', to: shiftDate(date, -1), folds: 1 });
    const out = selectForDate(realityLastRun.weights, date, path);
    res.json({
      ...out,
      trainedOn: { from: realityLastRun.from, to: realityLastRun.to, samples: realityLastRun.samples },
      channel: GATES.map((g, i) => ({ id: g.id, label: g.label, weight: realityLastRun.weights[i] ?? 0 })),
    });
  } catch (error) {
    res.status(500).json({ error: `Could not select that date: ${error.message}` });
  }
});

// One match, sampled: the channel fixes the goal expectation for each side, and
// the lanes draw scorelines from it. The sampled share is what actually came out
// of the draws, and the exact mass beside it is where those draws converge.
const realityMatchJobs = new Map();
const MATCH_MAX_MS = 3 * 60 * 1000;

function matchCells(job) {
  const cells = new Float64Array(MAX_GOALS * MAX_GOALS);
  for (const c of job.laneCells) {
    if (!c) continue;
    for (let i = 0; i < cells.length; i++) cells[i] += c[i];
  }
  return cells;
}

function matchSnapshot(job) {
  const elapsedMs = (job.finishedAt || Date.now()) - job.startedAt;
  const sampled = summarizeCells(matchCells(job));
  return {
    id: job.id,
    status: job.status,
    date: job.date,
    key: job.key,
    budget: job.budget,
    samples: job.samples,
    elapsedMs,
    rate: elapsedMs > 0 ? job.samples / (elapsedMs / 1000) : 0,
    progress: job.budget > 0 ? Math.min(1, job.samples / job.budget) : 0,
    lanes: job.lanes,
    fixture: job.fixture,
    exact: job.exact,
    selected: { outcome: sampled.outcome, score: sampled.pick, share: sampled.top[0] ? sampled.top[0].p : 0 },
    sampled,
    error: job.error || null,
  };
}

function matchFinish(job) {
  if (job.status === 'done') return;
  job.status = 'done';
  job.finishedAt = Date.now();
  for (const w of job.workers) w.terminate().catch(() => {});
  job.workers = [];
  if (job.workerError && job.laneResults.every((r) => !r)) {
    job.status = 'failed';
    job.error = job.workerError;
  }
}

app.post('/api/reality/match', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const body = req.body || {};
  const date = String(body.date || '').trim();
  const key = String(body.key || '').trim();
  const budget = Math.max(1000, Math.min(1e12, Math.round(Number(body.samples)) || 1e6));
  if (!parseDateKey(date)) {
    res.status(400).json({ error: 'Provide a valid date in YYYY-MM-DD format.' });
    return;
  }
  if (!key) {
    res.status(400).json({ error: 'Pick a match on that date first.' });
    return;
  }
  if (!realityLastRun) {
    res.status(409).json({ error: 'Run the simulation first: a match is sampled through the channel a run settles.' });
    return;
  }
  const running = [...realityMatchJobs.values()].find((j) => j.status === 'running');
  if (running) {
    res.status(409).json({ error: 'A match is already sampling. Stop it before starting another.', id: running.id });
    return;
  }

  let fixture;
  try {
    const path = realityPathFor({ from: '1990-01-01', to: shiftDate(date, -1), folds: 1 });
    const day = selectForDate(realityLastRun.weights, date, path);
    fixture = day.fixtures.find((f) => f.key === key);
  } catch (error) {
    res.status(500).json({ error: `Could not read that date: ${error.message}` });
    return;
  }
  if (!fixture) {
    res.status(404).json({ error: 'No fixture with that key on that date.' });
    return;
  }

  const lanes = Math.max(1, Math.min(4, SIM_LANES));
  const job = {
    id: `match-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
    status: 'running',
    startedAt: Date.now(),
    finishedAt: 0,
    date,
    key,
    budget,
    lanes,
    samples: 0,
    laneCells: new Array(lanes).fill(null),
    laneResults: new Array(lanes).fill(null),
    workers: [],
    workerError: null,
    error: null,
    fixture,
    exact: summarizeCells(massCells(fixture.lambda.home, fixture.lambda.away)),
  };
  realityMatchJobs.set(job.id, job);
  while (realityMatchJobs.size > 6) realityMatchJobs.delete(realityMatchJobs.keys().next().value);

  const perLane = Math.ceil(budget / lanes);
  const deadline = job.startedAt + MATCH_MAX_MS;
  let done = 0;

  for (let lane = 0; lane < lanes; lane++) {
    const worker = new Worker(new URL('./lib/matchWorker.js', import.meta.url), {
      workerData: {
        lambdaHome: fixture.lambda.home,
        lambdaAway: fixture.lambda.away,
        budget: perLane,
        seed: 7919 + lane * 104729 + Math.floor(job.startedAt % 100000),
        deadline,
      },
    });
    worker.on('message', (msg) => {
      if (msg.type === 'progress') {
        job.laneCells[lane] = Float64Array.from(msg.cells);
        job.laneResults[lane] = { samples: msg.samples };
        job.samples = job.laneResults.reduce((s, r) => s + (r ? r.samples : 0), 0);
      } else if (msg.type === 'done') {
        job.laneCells[lane] = Float64Array.from(msg.cells);
        job.laneResults[lane] = { samples: msg.samples };
        job.samples = job.laneResults.reduce((s, r) => s + (r ? r.samples : 0), 0);
      } else if (msg.type === 'error') {
        job.workerError = msg.message;
      }
    });
    worker.on('error', (error) => {
      job.workerError = String(error?.message || error);
    });
    worker.on('exit', () => {
      done++;
      if (done >= lanes && job.status === 'running') matchFinish(job);
    });
    job.workers.push(worker);
  }

  res.json(matchSnapshot(job));
});

app.get('/api/reality/match/:id', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const job = realityMatchJobs.get(String(req.params.id));
  if (!job) {
    res.status(404).json({ error: 'No such sample run.' });
    return;
  }
  res.json(matchSnapshot(job));
});

app.post('/api/reality/match/:id/stop', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const job = realityMatchJobs.get(String(req.params.id));
  if (!job) {
    res.status(404).json({ error: 'No such sample run.' });
    return;
  }
  if (job.status === 'running') matchFinish(job);
  res.json(matchSnapshot(job));
});

/* ------------------------------ feature lab ------------------------------ */

let labRun = { running: false, startedAt: null, finishedAt: null, error: null };

app.get('/api/lab', (_req, res) => {
  res.set('Cache-Control', 'no-store');
  const report = readJson('feature-lab.json');
  if (!report) {
    return res.status(404).json({ error: 'No discovery report yet. Run scripts/feature-lab.mjs to measure one.' });
  }
  res.json({ report, run: labRun });
});

// One clicked fixture, scored the way the lab measures: its pre-match features
// through the fitted heads, then the scoreline engine over their output.
// How the one call has actually settled on held-out dates (scripts/banker.mjs).
let bankerHoldout = null;
let bankerHoldoutStamp = 0;
function readBankerHoldout() {
  try {
    const stat = fs.statSync('data/banker.json');
    if (!bankerHoldout || stat.mtimeMs !== bankerHoldoutStamp) {
      bankerHoldout = JSON.parse(fs.readFileSync('data/banker.json', 'utf8'));
      bankerHoldoutStamp = stat.mtimeMs;
    }
    return bankerHoldout;
  } catch (error) {
    return null;
  }
}

app.get('/api/lab/match', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const date = String(req.query.date || '').trim();
  const home = String(req.query.home || '').trim();
  const away = String(req.query.away || '').trim();
  if (!parseDateKey(date) || !home || !away) {
    res.status(400).json({ error: 'Tell the engine which fixture: a date, the home side and the away side.' });
    return;
  }
  try {
    const payload = predictFixture({
      date,
      url: String(req.query.url || ''),
      home,
      away,
      league: String(req.query.league || ''),
      country: String(req.query.country || ''),
    });
    const holdout = readBankerHoldout();
    res.json(
      holdout
        ? { ...payload, bankerHoldout: { rule: holdout.rule, bands: holdout.bands, split: holdout.split } }
        : payload,
    );
  } catch (error) {
    const status = error.code === 'NO_MODELS' ? 503 : 500;
    console.error(`[lab:match] ${home} v ${away} ${date}: ${error.message}`);
    res.status(status).json({ error: error.message });
  }
});

app.post('/api/lab/run', (_req, res) => {
  if (labRun.running) {
    return res.status(409).json({ error: 'A discovery run is already going.', run: labRun });
  }
  const startedAt = new Date().toISOString();
  labRun = { running: true, startedAt, finishedAt: null, error: null };
  const child = spawn(process.execPath, ['scripts/feature-lab.mjs'], {
    cwd: __dirname,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  const collect = (chunk) => { log = (log + chunk.toString()).slice(-3000); };
  child.stdout.on('data', collect);
  child.stderr.on('data', collect);
  child.on('error', (err) => {
    labRun = { running: false, startedAt, finishedAt: new Date().toISOString(), error: err.message };
  });
  child.on('exit', (code) => {
    labRun = code === 0
      ? { running: false, startedAt, finishedAt: new Date().toISOString(), error: null }
      : { running: false, startedAt, finishedAt: new Date().toISOString(), error: `exit ${code}`, log };
  });
  res.status(202).json({ started: true, run: labRun });
});

/* ------------------------ unexpected outcome models ---------------------- */

let unexpectedRun = { running: false, startedAt: null, finishedAt: null, error: null, log: '' };

const unexpectedStep = (text) => {
  const lines = String(text).split('\n').filter(Boolean);
  const last = lines[lines.length - 1] || '';
  unexpectedRun.log = last;
  const pct = /replay (\d+)%/.exec(last);
  if (pct) unexpectedRun.progress = Number(pct[1]) / 100;
  else if (/wrote data\/unexpected-models\.json/.test(last)) unexpectedRun.progress = 1;
};

app.get('/api/unexpected', (_req, res) => {
  res.set('Cache-Control', 'no-store');
  const models = modelSummary();
  if (!models) {
    return res.status(404).json({
      error: 'No outcome models trained yet. Press “Train the models” — the run fits all ten from this record.',
      run: unexpectedRun,
    });
  }
  res.json({ models, run: unexpectedRun });
});

app.post('/api/unexpected/train', (_req, res) => {
  if (unexpectedRun.running) {
    return res.status(409).json({ error: 'A training run is already going.', run: unexpectedRun });
  }
  const startedAt = new Date().toISOString();
  unexpectedRun = { running: true, startedAt, finishedAt: null, error: null, log: '', progress: 0 };
  const child = spawn(process.execPath, ['scripts/train-unexpected.mjs'], {
    cwd: __dirname,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (chunk) => unexpectedStep(chunk.toString()));
  child.stderr.on('data', (chunk) => unexpectedStep(chunk.toString()));
  child.on('error', (err) => {
    unexpectedRun = { running: false, startedAt, finishedAt: new Date().toISOString(), error: err.message, log: '', progress: 0 };
  });
  child.on('exit', (code) => {
    unexpectedRun = {
      ...unexpectedRun,
      running: false,
      finishedAt: new Date().toISOString(),
      error: code === 0 ? null : `exit ${code} — ${unexpectedRun.log || 'no output'}`,
    };
  });
  res.status(202).json({ started: true, run: unexpectedRun });
});

app.post('/api/unexpected/board', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const date = String((req.body || {}).date || '').trim();
  if (!parseDateKey(date)) {
    res.status(400).json({ error: 'Provide a valid date in YYYY-MM-DD format.' });
    return;
  }
  try {
    // The last-7 windows come from the site first, so a side the record does not
    // hold is still checked instead of passing as unchecked.
    await prepareLiveForm(date).catch((error) => {
      console.error(`[unexpected:board] ${date}: site form failed: ${error.message}`);
    });
    res.json(boardForDate(date));
  } catch (error) {
    const status = error.code === 'NO_MODELS' ? 503 : 500;
    console.error(`[unexpected:board] ${date}: ${error.message}`);
    res.status(status).json({ error: error.message });
  }
});

app.post('/api/second-half', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const date = String((req.body || {}).date || '').trim();
  const wanted = Number((req.body || {}).limit);
  const limit = Number.isFinite(wanted) ? Math.min(100, Math.max(1, Math.round(wanted))) : 16;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    res.status(400).json({ error: 'Choose a date first.' });
    return;
  }
  try {
    res.json(secondHalfCard(date, { limit }));
  } catch (error) {
    console.error(`[second-half] ${date}: ${error.message}`);
    res.status(502).json({ error: 'Could not read the record for that date. Please try again in a moment.' });
  }
});

app.post('/api/incidents', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const date = String((req.body || {}).date || '').trim();
  const wanted = Number((req.body || {}).limit);
  const limit = Number.isFinite(wanted) ? Math.min(100, Math.max(1, Math.round(wanted))) : 16;
  if (!parseDateKey(date)) {
    res.status(400).json({ error: 'Provide a valid date in YYYY-MM-DD format.' });
    return;
  }
  try {
    res.json(incidentCard(date, { limit }));
  } catch (error) {
    console.error(`[incidents] ${date}: ${error.message}`);
    res.status(502).json({ error: 'Could not read the record for that date. Please try again in a moment.' });
  }
});

app.post('/api/analysis', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const date = String((req.body || {}).date || '').trim();
  if (!parseDateKey(date)) {
    res.status(400).json({ error: 'Provide a valid date in YYYY-MM-DD format.' });
    return;
  }
  try {
    res.json(analysisCard(date));
  } catch (error) {
    console.error(`[analysis] ${date}: ${error.message}`);
    res.status(502).json({ error: 'Could not read the record for that date. Please try again in a moment.' });
  }
});

app.post('/api/late-goals', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const date = String((req.body || {}).date || '').trim();
  const wanted = Number((req.body || {}).limit);
  // The page owns the count; the server only keeps it sane.
  const limit = Number.isFinite(wanted) ? Math.min(100, Math.max(1, Math.round(wanted))) : 16;
  if (!parseDateKey(date)) {
    res.status(400).json({ error: 'Provide a valid date in YYYY-MM-DD format.' });
    return;
  }
  try {
    res.json(evidenceCard(date, { limit }));
  } catch (error) {
    console.error(`[late-goals] ${date}: ${error.message}`);
    res.status(502).json({ error: 'Could not read the record for that date. Please try again in a moment.' });
  }
});

/* ---------------------------------------------------------- live match engine */
//
// A single match runs on the server and is streamed to every open Match tab, so
// two viewers see the same game. The engine itself (lib/match.js) is pure: this
// section only owns the clock, the frame rate and the subscribers.
let simMatch = null;
let simTimer = null;
let simHome = 'FC Barcelona';
let simAway = 'Real Madrid';
let simFixture = null;
// How the running match's inputs were obtained (live StatsHub fetch or stored).
let simFeed = null;
let simSpeed = 8;
let simPaused = false;
const simClients = new Set();
const SIM_TICK_MS = 40;

/**
 * Injuries and suspensions for the two sides, read from the stored team news and
 * the most recent card record. A fixture name resolves better than a profile
 * club name, so both are offered to the lookup.
 */
function simAvailability(home, away, fixture) {
  return {
    home: getClubNews([fixture?.home, home]),
    away: getClubNews([fixture?.away, away]),
  };
}

/**
 * What both sides bring to the simulation: their last 20 real matches one by
 * one (score and that match's own stats), the league snapshot stored with them,
 * and the injuries / suspensions on record. Only matches dated before the
 * fixture are read, so the match being watched never feeds itself.
 */
function simContext(home, away, fixture) {
  const availability = simAvailability(home, away, fixture);
  return buildSimContext({
    home: fixture?.home || home,
    away: fixture?.away || away,
    date: fixture?.date || upcomingDates()?.[0]?.date || new Date().toISOString().slice(0, 10),
    key: fixture?.key || '',
    homeNames: [home],
    awayNames: [away],
    news: { home: availability.home, away: availability.away },
  });
}

/**
 * The record a prediction is fed, fetched from StatsHub for this very run.
 *
 * The stored database is only asked for the fixture's StatsHub link when the
 * live fixture list for the date cannot place the match; every match row and
 * every injury then comes from the site. When StatsHub cannot be reached the
 * stored record is used and the answer carries the reason, so nothing is
 * presented as fresh when it is not.
 */
async function freshSimContext(home, away, fixture, statshubId = null) {
  let live = null;
  try {
    live = await liveSimSnapshot({
      home: fixture?.home || home,
      away: fixture?.away || away,
      date: fixture?.date || '',
      key: fixture?.key || '',
      homeNames: [home],
      awayNames: [away],
      statshubId,
    });
  } catch (error) {
    console.error(`[match:live] ${error.message}`);
    live = { live: false, reason: `StatsHub could not be read: ${error.message}` };
  }

  const availability = live?.live
    ? {
        home: newsFromTeamNews(live.home?.teamNews, { club: home, asOf: live.asOf }),
        away: newsFromTeamNews(live.away?.teamNews, { club: away, asOf: live.asOf }),
      }
    : simAvailability(home, away, fixture);

  const context = buildSimContext({
    home: fixture?.home || home,
    away: fixture?.away || away,
    date: fixture?.date || upcomingDates()?.[0]?.date || new Date().toISOString().slice(0, 10),
    key: fixture?.key || '',
    homeNames: [home],
    awayNames: [away],
    news: { home: availability.home, away: availability.away },
    live: live?.live ? live : null,
  });

  return {
    context,
    availability,
    feed: {
      live: Boolean(live?.live),
      eventId: live?.eventId || null,
      resolvedVia: live?.resolvedVia || null,
      fetchedAt: live?.asOf || null,
      source: live?.live ? live.source : null,
      reason: live?.live ? null : live?.reason || null,
    },
  };
}

/**
 * A side can be played when the profile export holds its squad, or when the
 * live snapshot brought the squad StatsHub lists for this fixture.
 */
function sidePlayable(contextSide, resolvedName) {
  if (resolvedName) return true;
  return Array.isArray(contextSide?.squad) && contextSide.squad.length >= 11;
}

/** Why a side cannot be played, naming both sources that came up empty. */
function unplayableMessage(name) {
  return `${name} has no squad in the profile export and StatsHub listed none for this fixture.`;
}

// Predictions already made, by fixture and input snapshot. A repeat inside this
// window is the same question about the same data, so it is answered with the
// run already made instead of a fresh sample.
const adaptiveRuns = new Map();
const ADAPTIVE_TTL = 5 * 60 * 1000;

/** A stable seed for one fixture and one input snapshot. */
function simSeed(identity) {
  return (seedFromString(identity) % 2147483646) + 1;
}

/**
 * The BetExplorer URL a fixture can be priced from. The fixture key is
 * `date|url`, so the URL is either the key's second part or given beside it;
 * a fixture with neither simply runs without a market.
 */
function fixtureOddsUrl(fixture, extra = '') {
  const candidates = [
    fixture?.url,
    extra,
    ...String(fixture?.key || '').split('|'),
  ];
  return (
    candidates.find(
      (value) => typeof value === 'string' && /^https?:\/\/www\.betexplorer\.com\/football\//.test(value),
    ) || ''
  );
}

/** The market an identity was run against, so a moved price is a new question. */
function marketIdentity(market) {
  if (!market?.available) return 'no-market';
  const p = market.probabilities || {};
  const round = (value) => (Number.isFinite(value) ? value.toFixed(2) : '-');
  const lambda = market.lambda || {};
  return `mkt:${round(p.home)}-${round(p.draw)}-${round(p.away)}-${round(p.btts)}-${round(p.over?.[2.5])}-l${round(lambda.home)}-${round(lambda.away)}`;
}

/**
 * The inputs a run was fed, as one string: the 20 match rows per side (date and
 * score), the unavailable players and the squad size. Two runs over the same
 * fingerprint are the same question even if StatsHub was re-read between them.
 */
function contextFingerprint(context) {
  const side = (s) => {
    const matches = (s?.matches || [])
      .slice(0, 20)
      .map((row) => `${row.date}:${row.scoreFor}-${row.scoreAgainst}`)
      .join(',');
    const news = [...(s?.news?.unavailable || []), ...(s?.news?.doubtful || [])]
      .map((row) => row.name)
      .join('+');
    return [matches, news, s?.squad?.length || 0].join('~');
  };
  return `${side(context?.home)}||${side(context?.away)}`;
}

function rememberAdaptive(identity, payload) {
  adaptiveRuns.set(identity, { at: Date.now(), payload });
  while (adaptiveRuns.size > 120) adaptiveRuns.delete(adaptiveRuns.keys().next().value);
}

function simFrame() {
  const frame = simSnapshot(simMatch);
  frame.paused = simPaused;
  if (simFixture) frame.fixture = simFixture;
  return frame;
}

/** The meta payload, carrying the stored fixture the match was started from. */
function simMetaPayload() {
  const meta = simMeta(simMatch);
  if (simFixture) meta.fixture = simFixture;
  if (simFeed) meta.feed = simFeed;
  return meta;
}

function broadcastSim(name, payload) {
  const chunk = `event: ${name}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of simClients) {
    try {
      res.write(chunk);
    } catch {
      simClients.delete(res);
    }
  }
}

function simTick() {
  if (!simMatch) return;
  const now = Date.now();
  if (simMatch.status === 'halftime') {
    if (!simMatch.holdUntil) simMatch.holdUntil = now + 2500;
    if (now >= simMatch.holdUntil) {
      simMatch.holdUntil = 0;
      simMatch.status = 'live';
    }
  }
  if (simMatch.status === 'live' && !simPaused) {
    advance(simMatch, (SIM_TICK_MS / 1000) * simSpeed);
  }
  // Nobody is watching: keep the clock moving but do not serialise and send a
  // frame 25 times a second. A viewer that connects gets the current frame at
  // once from the stream route.
  if (simClients.size) broadcastSim('frame', simFrame());
}

function ensureSim() {
  if (!simMatch) {
    const availability = simAvailability(simHome, simAway, simFixture);
    simMatch = createMatch({
      home: simHome,
      away: simAway,
      speed: simSpeed,
      availability,
      context: simContext(simHome, simAway, simFixture),
    });
  }
  if (!simTimer) {
    simTimer = setInterval(simTick, SIM_TICK_MS);
    if (typeof simTimer.unref === 'function') simTimer.unref();
  }
  return simMatch;
}

/** A viewer arriving after the whistle gets a new match, not a static result. */
function restartIfFinished() {
  if (simMatch && simMatch.status === 'fulltime') {
    const home = simMatch.home.name;
    const away = simMatch.away.name;
    const availability = simAvailability(home, away, simFixture);
    simMatch = createMatch({ home, away, speed: simSpeed, availability, context: simContext(home, away, simFixture) });
    simFixture = null;
    simFeed = null;
    simPaused = false;
    broadcastSim('meta', simMetaPayload());
    return true;
  }
  return false;
}

app.get('/api/match/sim', (_req, res) => {
  ensureSim();
  restartIfFinished();
  res.set('Cache-Control', 'no-store');
  res.json({ meta: simMetaPayload(), frame: simFrame(), paused: simPaused });
});

app.get('/api/match/sim/clubs', (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ clubs: simClubs() });
});

/**
 * The stored pre-match card a match can be run from: the dates holding fixtures,
 * and every fixture on one of them. Each side is resolved to the squad-profile
 * club that will actually play it, so the viewer can see the substitution before
 * kick-off instead of after.
 */
app.get('/api/match/sim/fixtures', (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const dates = upcomingDates();
    const wanted = String(req.query.date || '').trim();
    // A date the user picked is served as picked (possibly with no fixtures);
    // only an unanswered request falls back to the latest stored date.
    const date = /^\d{4}-\d{2}-\d{2}$/.test(wanted) ? wanted : dates[dates.length - 1]?.date || '';
    const fixtures = (date ? listUpcoming(date) : []).map((row) => {
      const homeClub = resolveClubName(row.home);
      const awayClub = resolveClubName(row.away);
      return {
        key: row.key,
        date: row.date,
        time: row.time || '',
        league: row.league || '',
        country: row.country || '',
        home: row.home,
        away: row.away,
        homeClub,
        awayClub,
        // `ready` says the profile export holds both squads. A club outside it
        // is still playable when StatsHub lists its squad, so only the two names
        // resolving to one club actually blocks the run.
        ready: Boolean(homeClub && awayClub && homeClub !== awayClub),
        sameClub: Boolean(homeClub && awayClub && homeClub === awayClub),
      };
    });
    res.json({
      date,
      dates: [...dates].sort((a, b) => (a.date < b.date ? 1 : -1)),
      fixtures,
    });
  } catch (error) {
    console.error(`[match:fixtures] ${error.message}`);
    res.status(500).json({ error: error.message });
  }
});

/**
 * The record a simulation is about to be fed: each side's last 20 matches with
 * the score and that match's own performance detail, the league snapshot and
 * the injuries / suspensions, fetched from StatsHub for this request. Shown
 * beside the pitch so the numbers behind the engine are never hidden.
 */
app.get('/api/match/sim/context', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const askedHome = String(req.query.home || '').trim();
    const askedAway = String(req.query.away || '').trim();
    if (!askedHome || !askedAway) {
      res.status(400).json({ error: 'Ask for both a home and an away side.' });
      return;
    }
    const wanted = String(req.query.date || '');
    const date = /^\d{4}-\d{2}-\d{2}$/.test(wanted)
      ? wanted
      : upcomingDates()?.[0]?.date || new Date().toISOString().slice(0, 10);
    const fixture = {
      home: askedHome,
      away: askedAway,
      date,
      key: String(req.query.key || ''),
    };
    const home = resolveClubName(askedHome) || askedHome;
    const away = resolveClubName(askedAway) || askedAway;
    const { context, feed } = await freshSimContext(home, away, fixture, req.query.sh || req.query.statshubId);
    res.json({ ...context, feed });
  } catch (error) {
    console.error(`[match:context] ${error.message}`);
    res.status(500).json({ error: error.message });
  }
});

/**
 * Replay the same two squads `runs` times and return every final score. The
 * matches are played off-screen (no streaming, no clock) and the loop yields
 * between runs so the live match and the rest of the API keep answering.
 */
app.post('/api/match/sim/batch', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const body = req.body || {};
  const askedHome = String(body.home || '').trim();
  const askedAway = String(body.away || '').trim();
  if (!askedHome || !askedAway) {
    res.status(400).json({ error: 'Pick a home and an away club.' });
    return;
  }
  if (resolveClubName(askedHome) && resolveClubName(askedHome) === resolveClubName(askedAway)) {
    res.status(400).json({ error: `${askedHome} and ${askedAway} are the same club, so pick another fixture.` });
    return;
  }
  const home = resolveClubName(askedHome) || askedHome;
  const away = resolveClubName(askedAway) || askedAway;
  const runs = Math.round(Number(body.runs));
  if (!Number.isFinite(runs) || runs < 1 || runs > 50) {
    res.status(400).json({ error: 'Number of simulations must be between 1 and 50.' });
    return;
  }

  try {
    const fixture = body.fixture && typeof body.fixture === 'object' ? body.fixture : null;
    const { availability, context, feed } = await freshSimContext(home, away, fixture, body.statshubId);
    if (!sidePlayable(context.home, resolveClubName(askedHome)) || !sidePlayable(context.away, resolveClubName(askedAway))) {
      const missing = !sidePlayable(context.home, resolveClubName(askedHome)) ? askedHome : askedAway;
      res.status(400).json({ error: unplayableMessage(missing) });
      return;
    }
    const results = [];
    for (let i = 0; i < runs; i += 1) {
      const played = runToFullTime(createMatch({ home, away, availability, context }));
      results.push({
        run: i + 1,
        home: played.score.home,
        away: played.score.away,
        homeName: played.home.name,
        awayName: played.away.name,
      });
      // Yield so the streamed match keeps painting while the batch runs.
      await new Promise((resolve) => setImmediate(resolve));
    }
    const summary = {
      homeWins: results.filter((r) => r.home > r.away).length,
      draws: results.filter((r) => r.home === r.away).length,
      awayWins: results.filter((r) => r.home < r.away).length,
      goals: results.reduce((sum, r) => sum + r.home + r.away, 0),
    };
    res.json({
      home: results[0].homeName,
      away: results[0].awayName,
      runs: results.length,
      results,
      summary,
      feed,
    });
  } catch (error) {
    console.error(`[match:batch] ${error.message}`);
    res.status(500).json({ error: error.message });
  }
});

/**
 * Replay one fixture until the answer settles, and say how it was chosen.
 * The batch route above takes a count from the viewer; this one lets the engine
 * decide the count from what the replays are actually showing.
 */
app.post('/api/match/sim/adaptive', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const body = req.body || {};
  const askedHome = String(body.home || '').trim();
  const askedAway = String(body.away || '').trim();
  if (!askedHome || !askedAway) {
    res.status(400).json({ error: 'Pick a home and an away club.' });
    return;
  }
  if (resolveClubName(askedHome) && resolveClubName(askedHome) === resolveClubName(askedAway)) {
    res.status(400).json({ error: `${askedHome} and ${askedAway} are the same club, so pick another fixture.` });
    return;
  }
  const home = resolveClubName(askedHome) || askedHome;
  const away = resolveClubName(askedAway) || askedAway;
  try {
    const fixture = body.fixture && typeof body.fixture === 'object' ? body.fixture : null;
    const { availability, context, feed } = await freshSimContext(home, away, fixture, body.statshubId);
    if (!sidePlayable(context.home, resolveClubName(askedHome)) || !sidePlayable(context.away, resolveClubName(askedAway))) {
      const missing = !sidePlayable(context.home, resolveClubName(askedHome)) ? askedHome : askedAway;
      res.status(400).json({ error: unplayableMessage(missing) });
      return;
    }
    // The prices for this fixture, fetched for this run: every board the site
    // quotes is de-vigged and fed in as a bounded tilt on the engine. A fixture
    // with no odds page still runs on form alone, and the answer says which
    // markets were fed in and which were not. `market: false` asks for the
    // odds-free run, so the two can be compared on the same fixture.
    const oddsUrl = fixtureOddsUrl(fixture, body.url);
    const useMarket = body.market !== false;
    const market = useMarket
      ? await marketSnapshot({ url: oddsUrl, fresh: true, prior: priorFromContext(context).lambda }).catch(
          (error) => ({ available: false, reason: error.message }),
        )
      : { available: false, reason: 'the caller asked for the odds-free run' };
    const fed = feedMarket(context, market);

    // One identity per fixture, input snapshot and market read. The seed is
    // derived from it, so the same question replays the same matches and can be
    // checked; a repeat within five minutes returns the run already made.
    const identity = [
      home,
      away,
      fixture?.date || '',
      fixture?.key || '',
      `runs:${body.minRuns || ''}-${body.maxRuns || ''}-${body.batchSize || ''}`,
      marketIdentity(fed.context.market),
      contextFingerprint(fed.context),
    ].join('|');
    const seed = simSeed(identity);
    const cached = adaptiveRuns.get(identity);
    if (cached && Date.now() - cached.at < ADAPTIVE_TTL) {
      res.json({ ...cached.payload, cached: true });
      return;
    }
    const result = await runAdaptive({
      home,
      away,
      availability,
      context: fed.context,
      market: fed.context.market,
      minRuns: body.minRuns,
      maxRuns: body.maxRuns,
      batchSize: body.batchSize,
      seed,
    });
    const payload = {
      ...result,
      home: result.home || home,
      away: result.away || away,
      market: { ...(result.market || {}), oddsUrl: oddsUrl || null, tilt: fed.tilt },
      feed: {
        ...feed,
        seed,
        market: {
          available: Boolean(market.available),
          reason: market.reason || null,
          source: market.source || null,
          capturedAt: market.capturedAt || null,
          missing: market.missing || [],
        },
      },
    };
    rememberAdaptive(identity, payload);
    res.json(payload);
  } catch (error) {
    console.error(`[match:adaptive] ${error.message}`);
    res.status(500).json({ error: error.message });
  }
});

// Slips already built, by date, target and budget. Building one replays every
// fixture on the date, so a repeat inside the window is answered with the slip
// already made instead of another minute of the same work.
const slipRuns = new Map();
const SLIP_TTL = 5 * 60 * 1000;

/**
 * Build one bet slip from a date's stored fixtures.
 *
 * Every fixture is replayed and priced for this request: the fresh StatsHub
 * record feeds the engine, every BetExplorer board is read and de-vigged, and
 * the prices are the average each board quotes. The legs come from the markets
 * the simulation actually models (1X2, both-to-score, the 2.5-goal line, draw
 * no bet and double chance), the slip takes at most one leg per fixture, and the
 * combination is the one whose combined odds land on the caller's target with
 * the highest combined probability. Corners, cards and the Asian handicap are
 * not in a slip because the engine does not price them against a board.
 */
app.post('/api/match/sim/slip', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const started = Date.now();
  const body = req.body || {};
  const wanted = String(body.date || '');
  const date = /^\d{4}-\d{2}-\d{2}$/.test(wanted) ? wanted : upcomingDates()?.[0]?.date || '';
  if (!date) {
    res.status(400).json({ error: 'No stored fixture date to build a slip from.' });
    return;
  }
  const targetOdds = Math.min(200, Math.max(1.2, Number(body.targetOdds) || 5));
  const maxLegs = Math.min(10, Math.max(1, Math.round(Number(body.maxLegs) || 5)));
  const maxFixtures = Math.min(10, Math.max(1, Math.round(Number(body.maxFixtures) || 8)));
  const identity = `${date}|${targetOdds.toFixed(2)}|${maxLegs}|${maxFixtures}`;
  const cached = slipRuns.get(identity);
  if (cached && Date.now() - cached.at < SLIP_TTL) {
    res.json({ ...cached.payload, cached: true });
    return;
  }

  try {
    const rows = listUpcoming(date);
    const candidates = [];
    const rejected = [];
    let replays = 0;
    for (const row of rows) {
      if (candidates.length >= maxFixtures) break;
      const fixture = {
        home: row.home,
        away: row.away,
        date: row.date,
        time: row.time || '',
        league: row.league || '',
        key: row.key,
      };
      const home = resolveClubName(row.home) || row.home;
      const away = resolveClubName(row.away) || row.away;
      if (home === away) {
        rejected.push({ ...fixture, reason: 'both sides resolve to the same club' });
        continue;
      }
      try {
        const { availability, context } = await freshSimContext(home, away, fixture);
        if (
          !sidePlayable(context.home, resolveClubName(row.home)) ||
          !sidePlayable(context.away, resolveClubName(row.away))
        ) {
          rejected.push({ ...fixture, reason: 'no squad in the profile export or on StatsHub' });
          continue;
        }
        const oddsUrl = fixtureOddsUrl(fixture);
        const market = oddsUrl
          ? await marketSnapshot({ url: oddsUrl, fresh: true, prior: priorFromContext(context).lambda })
          : { available: false, reason: 'no BetExplorer page for this fixture' };
        if (!market.available) {
          rejected.push({ ...fixture, reason: market.reason || 'no prices came back' });
          continue;
        }
        const fed = feedMarket(context, market);
        // Same identity rule as the adaptive run: one seed per fixture, input
        // snapshot and market read, so a repeated request replays the same
        // matches instead of a new sample.
        const seed = simSeed(
          [
            home,
            away,
            fixture.date,
            fixture.key,
            'slip:12-20-4',
            marketIdentity(fed.context.market),
            contextFingerprint(fed.context),
          ].join('|'),
        );
        const result = await runAdaptive({
          home,
          away,
          availability,
          context: fed.context,
          market: fed.context.market,
          minRuns: 12,
          maxRuns: 20,
          batchSize: 4,
          seed,
        });
        replays += result.runs;
        const legs = betSlipLegs(result, market);
        if (!legs.length) {
          rejected.push({ ...fixture, reason: 'the boards returned no usable price' });
          continue;
        }
        candidates.push({
          home: row.home,
          away: row.away,
          homeClub: home,
          awayClub: away,
          league: row.league || '',
          time: row.time || '',
          key: row.key,
          runs: result.runs,
          meanGoals: Number(result.meanGoals.toFixed(2)),
          legs,
        });
      } catch (error) {
        rejected.push({ ...fixture, reason: error.message });
      }
    }

    const slip = buildBetSlip(candidates, { targetOdds, maxLegs });
    const payload = {
      date,
      targetOdds,
      maxLegs,
      maxFixtures,
      fixturesOnDate: rows.length,
      fixturesSimulated: candidates.length,
      replays,
      rejected,
      fixtures: candidates.map((candidate) => ({
        home: candidate.home,
        away: candidate.away,
        league: candidate.league,
        time: candidate.time,
        runs: candidate.runs,
        meanGoals: candidate.meanGoals,
        legs: candidate.legs.length,
      })),
      slip,
      note:
        'Leg probabilities are the simulation\'s pooled read for this request; prices are the average of the BetExplorer books with the margin left in. Corners, cards and the Asian handicap are not in a slip because the engine does not price them against a board.',
      elapsedMs: Date.now() - started,
    };
    slipRuns.set(identity, { at: Date.now(), payload });
    res.json(payload);
  } catch (error) {
    console.error(`[match:slip] ${error.message}`);
    res.status(500).json({ error: error.message });
  }
});

/**
 * Replay a past date's stored fixture list and score the engine against the
 * result. The schedule and the input record come from the fixtures, never from
 * the finished-match rows: the stored score is read only to mark the answer.
 */
app.post('/api/match/sim/backtest', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const body = req.body || {};
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(body.date || '')) ? String(body.date) : '';
  if (!date) {
    res.status(400).json({ error: 'Pick a fixture date (YYYY-MM-DD).' });
    return;
  }
  const limit = Math.min(12, Math.max(1, Math.round(Number(body.limit) || 4)));
  const maxRuns = Math.min(60, Math.max(8, Math.round(Number(body.maxRuns) || 30)));
  const minRuns = Math.min(maxRuns, Math.max(4, Math.round(Number(body.minRuns) || 12)));

  try {
    const report = await runBacktest({ date, limit, minRuns, maxRuns });
    writeBacktestReport(report);
    res.json(report);
  } catch (error) {
    console.error(`[match:backtest] ${error.message}`);
    res.status(error.status || 500).json({ error: error.message });
  }
});

app.get('/api/match/sim/stream', (req, res) => {
  ensureSim();
  restartIfFinished();
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-store, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write(': connected\n\n');
  res.write(`event: meta\ndata: ${JSON.stringify(simMetaPayload())}\n\n`);
  res.write(`event: frame\ndata: ${JSON.stringify(simFrame())}\n\n`);
  simClients.add(res);
  const heartbeat = setInterval(() => {
    try {
      res.write(': ping\n\n');
    } catch {
      /* the close handler removes it */
    }
  }, 15000);
  if (typeof heartbeat.unref === 'function') heartbeat.unref();
  req.on('close', () => {
    clearInterval(heartbeat);
    simClients.delete(res);
  });
});

app.post('/api/match/sim/control', async (req, res) => {
  const body = req.body || {};
  const action = String(body.action || '');
  res.set('Cache-Control', 'no-store');

  if (action === 'restart') {
    const clubs = simClubs();
    const askedHome = String(body.home || '').trim();
    const askedAway = String(body.away || '').trim();
    const resolvedHome = resolveClubName(askedHome);
    const resolvedAway = resolveClubName(askedAway);
    if (resolvedHome && resolvedAway && resolvedHome === resolvedAway) {
      res.status(400).json({
        error: `${askedHome} and ${askedAway} both resolve to ${resolvedHome}, so pick another fixture.`,
      });
      return;
    }
    const home =
      resolvedHome ||
      (askedHome ? askedHome : clubs.some((c) => c.name === simHome) ? simHome : clubs[0]?.name);
    const away =
      resolvedAway && resolvedAway !== home
        ? resolvedAway
        : askedAway && askedAway !== home
          ? askedAway
          : clubs.find((c) => c.name !== home)?.name;
    simHome = home;
    simAway = away;
    // A club the profile export does not hold keeps its own name when the live
    // squad is available, instead of kicking off with an unrelated club.
    // The stored fixture is only a label for the scoreboard; a match started from
    // the club selects carries none.
    const fixture = body.fixture && typeof body.fixture === 'object' ? {
      key: String(body.fixture.key || ''),
      date: String(body.fixture.date || ''),
      time: String(body.fixture.time || ''),
      league: String(body.fixture.league || ''),
      home: String(body.fixture.home || ''),
      away: String(body.fixture.away || ''),
    } : null;
    simFixture = fixture;
    try {
      // A kick-off is an explicit click, so it can wait for the site: the match
      // is played from the record StatsHub serves now, not the stored copy.
      const { availability, context, feed } = await freshSimContext(home, away, fixture, body.statshubId);
      if (!sidePlayable(context.home, resolvedHome) || !sidePlayable(context.away, resolvedAway)) {
        const missing = !sidePlayable(context.home, resolvedHome) ? askedHome || home : askedAway || away;
        res.status(400).json({ error: unplayableMessage(missing) });
        return;
      }
      simFeed = feed;
      simMatch = createMatch({ home, away, speed: simSpeed, availability, context });
    } catch (error) {
      res.status(500).json({ error: error.message });
      return;
    }
    simPaused = false;
    broadcastSim('meta', simMetaPayload());
    broadcastSim('frame', simFrame());
    res.json({ ok: true, meta: simMetaPayload(), frame: simFrame(), feed: simFeed });
    return;
  }

  if (action === 'pause' || action === 'resume') {
    simPaused = action === 'pause';
  } else if (action === 'speed') {
    const speed = Number(body.speed);
    if (!Number.isFinite(speed) || speed < 1 || speed > 100) {
      res.status(400).json({ error: 'Speed must be between 1 and 100.' });
      return;
    }
    simSpeed = Math.round(speed);
    if (simMatch) simMatch.speed = simSpeed;
    simPaused = false;
  } else {
    res.status(400).json({ error: 'Unknown action.' });
    return;
  }

  ensureSim();
  res.json({ ok: true, speed: simSpeed, paused: simPaused, frame: simFrame() });
});

app.use('/api', (_req, res) => {
  res.status(404).json({ error: 'Not found' });
});

app.use(express.static(path.join(__dirname, 'public'), { maxAge: 0, etag: true }));

app.use((_req, res) => {
  res.status(404).sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Football fixtures app listening on http://0.0.0.0:${PORT}`);
  // Only the process that owns the port may touch the saved jobs. A second
  // start that loses the port (EADDRINUSE) must exit before this point: run a
  // resumed job from there and two runners would scrape the same dates, which
  // looks like a run frozen on one date.
  resumeInterruptedJobs();

  const pruned = pruneWithoutOutcome();
  if (pruned) console.log(`[database] removed ${pruned} stored match(es) without an outcome`);
});
