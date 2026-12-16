#!/usr/bin/env node
/**
 * Rebuild the historical corpus one capped window at a time.
 *
 * `POST /api/process` accepts up to a year per run; this walks shorter windows
 * anyway so one interrupted run loses only a month, not a season. The walk goes newest-first: the training guard in `predict-all.py`
 * counts matches before `2024-07-01`, so the freshest seasons clear it soonest.
 *
 * It is safe to re-run. Dates already stored are skipped by the server, and a
 * partially finished range simply continues.
 *
 *   node scripts/backfill-history.mjs
 *   node scripts/backfill-history.mjs --from 2017-07-01 --to 2024-06-30 --window 31
 */
import fs from 'node:fs';

const BASE = process.env.BASE_URL || 'http://127.0.0.1:3000';
const flag = (name, fallback) => {
  const index = process.argv.indexOf(`--${name}`);
  return index > -1 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
};

const FROM = flag('from', '2017-07-01');
const TO = flag('to', '2024-06-30');
const WINDOW = Number(flag('window', 31));
const LOG_FILE = flag('log', '.ingest-history.log');

const DAY = 86400000;
const iso = (ms) => new Date(ms).toISOString().slice(0, 10);
const stamp = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function log(line) {
  const text = `[${stamp()}] ${line}`;
  console.log(text);
  fs.appendFileSync(LOG_FILE, `${text}\n`);
}

async function api(pathname, init) {
  const res = await fetch(`${BASE}${pathname}`, init);
  if (!res.ok) {
    const body = (await res.text()).slice(0, 300);
    throw new Error(`${pathname} → HTTP ${res.status}: ${body}`);
  }
  return res.json();
}

/** One job at a time keeps the scraped sources from being hammered in parallel. */
async function waitForIdle() {
  const deadline = Date.now() + 3 * 3600 * 1000;
  while (Date.now() < deadline) {
    const { jobs = [] } = await api('/api/process');
    const running = jobs.filter((job) => job.status === 'running' && !job.finishedAt);
    if (!running.length) return true;
    log(`waiting on ${running.length} job(s): ${running.map((job) => job.id).join(', ')}`);
    await sleep(30000);
  }
  return false;
}

async function runWindow(start, end, derive = false) {
  const job = await api('/api/process', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ startDate: start, endDate: end, derive }),
  });
  log(`start ${start} → ${end} (job ${job.id})`);
  const deadline = Date.now() + 6 * 3600 * 1000;
  let previous = '';
  for (;;) {
    const state = await api(`/api/process/${job.id}`);
    if (state.finishedAt || state.status !== 'running') return state;
    const progress = `${state.datesDone}/${state.totalDates} · saved ${state.saved} · existing ${state.existing} · failed ${state.failed}`;
    if (progress !== previous) {
      log(`  ${state.currentDate || start} ${progress}`);
      previous = progress;
    }
    if (Date.now() > deadline) throw new Error('window timed out after 6h');
    await sleep(20000);
  }
}

const windows = [];
const stop = Math.min(Date.parse(`${TO}T00:00:00Z`), Date.now());
for (let cursor = Date.parse(`${FROM}T00:00:00Z`); cursor <= stop; ) {
  const end = Math.min(cursor + WINDOW * DAY, stop);
  windows.push([iso(cursor), iso(end)]);
  cursor = end + DAY;
}
windows.reverse();

log(`walk ${windows.length} window(s), newest first: ${windows[0][0]} → ${windows[windows.length - 1][1]}`);
let totals = { saved: 0, existing: 0, failed: 0, errors: 0 };

for (const [start, end] of windows) {
  await waitForIdle();
  // A server restart drops the in-memory job, so the next poll answers 404. That
  // is an interruption, not a bad window: re-post the same range instead of
  // moving on and leaving the dates it never reached unfetched. Stored matches
  // are skipped on the retry, so this only redoes the missing tail.
  let state = null;
  for (let attempt = 1; attempt <= 3 && !state; attempt += 1) {
    try {
      state = await runWindow(start, end);
    } catch (error) {
      totals.errors += 1;
      log(`ERROR ${start} → ${end} (attempt ${attempt}/3): ${error.message}`);
      if (attempt === 3) break;
      await sleep(30000);
      await waitForIdle();
    }
  }
  if (state) {
    totals.saved += state.saved || 0;
    totals.existing += state.existing || 0;
    totals.failed += state.failed || 0;
    log(
      `done ${start} → ${end}: saved ${state.saved}, existing ${state.existing}, failed ${state.failed}` +
        (state.error ? `, error ${state.error}` : ''),
    );
  }
  await sleep(3000);
}

log(`walk complete — saved ${totals.saved}, existing ${totals.existing}, failed ${totals.failed}, errors ${totals.errors}`);

// One derive pass over everything the walk gathered. Re-running the first date
// makes the server rebuild ratings and features from that date forward, which is
// the whole corpus; scoring then lands as soon as a served artifact exists.
const earliest = windows[windows.length - 1][0];
await waitForIdle();
try {
  const state = await runWindow(earliest, earliest, true);
  log(
    `final derive from ${earliest}: ${state.derive?.status || 'unknown'} — ratings/features rebuilt` +
      (state.derive?.status === 'partial'
        ? ' (scoring skipped: no served artifact yet — retrain the stack)'
        : ''),
  );
} catch (error) {
  log(`ERROR final derive from ${earliest}: ${error.message}`);
}
