'use strict';

/* ---------- view switching ---------- */

let appView = 'fixtures';

function showAppView(view) {
  const listView = document.getElementById('list-view');
  const detailView = document.getElementById('detail-view');
  const processView = document.getElementById('process-view');
  const databaseView = document.getElementById('database-view');
  const datasetsView = document.getElementById('datasets-view');
  const modelsView = document.getElementById('models-view');
  const predictView = document.getElementById('predict-view');
  const dnaView = document.getElementById('dna-view');
  const realityView = document.getElementById('reality-view');
  const labView = document.getElementById('lab-view');
  const unexpectedView = document.getElementById('unexpected-view');
  const lateView = document.getElementById('late-view');
  const secondView = document.getElementById('second-view');
  const incidentsView = document.getElementById('incidents-view');
  const analysisView = document.getElementById('analysis-view');
  const libraryView = document.getElementById('library-view');
  const matchView = document.getElementById('match-view');
  const slipView = document.getElementById('slip-view');
  const tabs = document.querySelectorAll('.app-tab');

  tabs.forEach((t) => t.classList.toggle('is-active', t.dataset.view === view));
  appView = view;
  if (dnaView) dnaView.hidden = view !== 'dna';
  if (realityView) realityView.hidden = view !== 'reality';
  if (labView) labView.hidden = view !== 'lab';
  if (unexpectedView) unexpectedView.hidden = view !== 'unexpected';
  if (lateView) lateView.hidden = view !== 'late';
  if (secondView) secondView.hidden = view !== 'second';
  if (incidentsView) incidentsView.hidden = view !== 'incidents';
  if (analysisView) analysisView.hidden = view !== 'analysis';
  if (libraryView) libraryView.hidden = view !== 'library';
  if (matchView) matchView.hidden = view !== 'match';
  if (slipView) slipView.hidden = view !== 'slip';
  if (datasetsView) datasetsView.hidden = view !== 'datasets';
  // Whole pages share the body flex row; without this each is squeezed to half.
  document.body.classList.toggle(
    'page-mode',
    view === 'process' || view === 'database' || view === 'datasets' || view === 'models' || view === 'predict' || view === 'dna' || view === 'reality' || view === 'lab' || view === 'unexpected' || view === 'late' || view === 'second' || view === 'incidents' || view === 'analysis' || view === 'library' || view === 'match' || view === 'slip'
  );
  renderJobStrip();

  // The live match stream is ~37 KB/s: keep it open only while Match is on screen.
  if (window.__syncMatchTransport) window.__syncMatchTransport();

  if (view === 'reality') {
    listView.hidden = true;
    detailView.hidden = true;
    processView.hidden = true;
    databaseView.hidden = true;
    modelsView.hidden = true;
    predictView.hidden = true;
    document.body.classList.remove('detail-open');
    window.scrollTo(0, 0);
    if (window.__loadSim) window.__loadSim();
  } else if (view === 'process') {
    listView.hidden = true;
    detailView.hidden = true;
    processView.hidden = false;
    databaseView.hidden = true;
    modelsView.hidden = true;
    predictView.hidden = true;
    document.body.classList.remove('detail-open');
    window.scrollTo(0, 0);
    // Pick up a run that started before the tab was left (or before a reload).
    resumeProcessJob();
    refreshUpcomingState();
  } else if (view === 'models') {
    listView.hidden = true;
    detailView.hidden = true;
    processView.hidden = true;
    databaseView.hidden = true;
    predictView.hidden = true;
    modelsView.hidden = false;
    document.body.classList.remove('detail-open');
    window.scrollTo(0, 0);
    if (window.__loadModels) window.__loadModels();
  } else if (view === 'predict') {
    listView.hidden = true;
    detailView.hidden = true;
    processView.hidden = true;
    databaseView.hidden = true;
    modelsView.hidden = true;
    predictView.hidden = false;
    document.body.classList.remove('detail-open');
    window.scrollTo(0, 0);
    if (window.__loadPredictions) window.__loadPredictions();
  } else if (view === 'dna') {
    listView.hidden = true;
    detailView.hidden = true;
    processView.hidden = true;
    databaseView.hidden = true;
    modelsView.hidden = true;
    predictView.hidden = true;
    document.body.classList.remove('detail-open');
    window.scrollTo(0, 0);
    if (window.__loadDna) window.__loadDna();
  } else if (view === 'lab') {
    listView.hidden = true;
    detailView.hidden = true;
    processView.hidden = true;
    databaseView.hidden = true;
    modelsView.hidden = true;
    predictView.hidden = true;
    document.body.classList.remove('detail-open');
    window.scrollTo(0, 0);
    if (window.__loadLab) window.__loadLab();
  } else if (view === 'unexpected') {
    listView.hidden = true;
    detailView.hidden = true;
    processView.hidden = true;
    databaseView.hidden = true;
    modelsView.hidden = true;
    predictView.hidden = true;
    document.body.classList.remove('detail-open');
    window.scrollTo(0, 0);
    if (window.__loadUnexpected) window.__loadUnexpected();
  } else if (view === 'late') {
    listView.hidden = true;
    detailView.hidden = true;
    processView.hidden = true;
    databaseView.hidden = true;
    modelsView.hidden = true;
    predictView.hidden = true;
    document.body.classList.remove('detail-open');
    window.scrollTo(0, 0);
    if (window.__loadLate) window.__loadLate();
  } else if (view === 'second') {
    listView.hidden = true;
    detailView.hidden = true;
    processView.hidden = true;
    databaseView.hidden = true;
    modelsView.hidden = true;
    predictView.hidden = true;
    document.body.classList.remove('detail-open');
    window.scrollTo(0, 0);
    if (window.__loadSecond) window.__loadSecond();
  } else if (view === 'incidents') {
    listView.hidden = true;
    detailView.hidden = true;
    processView.hidden = true;
    databaseView.hidden = true;
    modelsView.hidden = true;
    predictView.hidden = true;
    document.body.classList.remove('detail-open');
    window.scrollTo(0, 0);
    if (window.__loadIncidents) window.__loadIncidents();
  } else if (view === 'analysis') {
    listView.hidden = true;
    detailView.hidden = true;
    processView.hidden = true;
    databaseView.hidden = true;
    modelsView.hidden = true;
    predictView.hidden = true;
    document.body.classList.remove('detail-open');
    window.scrollTo(0, 0);
    if (window.__loadAnalysis) window.__loadAnalysis();
  } else if (view === 'match') {
    listView.hidden = true;
    detailView.hidden = true;
    processView.hidden = true;
    databaseView.hidden = true;
    modelsView.hidden = true;
    predictView.hidden = true;
    document.body.classList.remove('detail-open');
    window.scrollTo(0, 0);
    if (window.__loadMatch) window.__loadMatch();
  } else if (view === 'slip') {
    listView.hidden = true;
    detailView.hidden = true;
    processView.hidden = true;
    databaseView.hidden = true;
    modelsView.hidden = true;
    predictView.hidden = true;
    document.body.classList.remove('detail-open');
    window.scrollTo(0, 0);
    if (window.__loadSlip) window.__loadSlip();
  } else if (view === 'library') {
    listView.hidden = true;
    detailView.hidden = true;
    processView.hidden = true;
    databaseView.hidden = true;
    modelsView.hidden = true;
    predictView.hidden = true;
    document.body.classList.remove('detail-open');
    window.scrollTo(0, 0);
    if (window.__loadLibrary) window.__loadLibrary();
  } else if (view === 'datasets') {
    listView.hidden = true;
    detailView.hidden = true;
    processView.hidden = true;
    databaseView.hidden = true;
    modelsView.hidden = true;
    predictView.hidden = true;
    document.body.classList.remove('detail-open');
    window.scrollTo(0, 0);
    if (window.__loadDatasets) window.__loadDatasets();
  } else if (view === 'database') {
    listView.hidden = true;
    detailView.hidden = true;
    processView.hidden = true;
    modelsView.hidden = true;
    predictView.hidden = true;
    databaseView.hidden = false;
    document.body.classList.remove('detail-open');
    window.scrollTo(0, 0);
    loadDatabase();
    loadProcessedDates();
    loadIntelligenceTables();
  } else {
    processView.hidden = true;
    databaseView.hidden = true;
    modelsView.hidden = true;
    predictView.hidden = true;
    if (window.__detailIsOpen && window.__detailIsOpen()) {
      listView.hidden = true;
      detailView.hidden = false;
      document.body.classList.add('detail-open');
    } else {
      detailView.hidden = true;
      listView.hidden = false;
      document.body.classList.remove('detail-open');
    }
  }
}

document.querySelectorAll('.app-tab').forEach((btn) => {
  btn.addEventListener('click', () => showAppView(btn.dataset.view));
});

// The strip is itself a shortcut back to the full progress panel.
document.getElementById('job-strip')?.addEventListener('click', () => showAppView('process'));

// expose detail-open check from detail.js if present
document.addEventListener('detail-opened', () => {
  document.querySelectorAll('.app-tab').forEach((t) => t.classList.toggle('is-active', t.dataset.view === 'fixtures'));
});

/* ---------- helpers ---------- */

function processTodayKey() {
  const d = new Date();
  const pad = (v) => String(v).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
function addDaysKey(key, amount) {
  const [y, m, d] = key.split('-').map(Number);
  const dt = new Date(y, m - 1, d, 12);
  dt.setDate(dt.getDate() + amount);
  const pad = (v) => String(v).padStart(2, '0');
  return `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}`;
}
function esc(v) {
  return String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function nice(v) {
  if (v === null || v === undefined || v === '') return '–';
  return esc(v);
}
function dec(v, digits = 2) {
  const n = Number(v);
  return Number.isFinite(n) ? n.toFixed(digits) : '–';
}
function roundPct(v) {
  const n = Number(v);
  return Number.isFinite(n) ? `${(n * 100).toFixed(1)}%` : '–';
}

/* ---------- process tab ---------- */

const processDateEl = document.getElementById('process-date');
const processStartEl = document.getElementById('process-start');
const processEndEl = document.getElementById('process-end');
const processCurrentEl = document.getElementById('process-current');
const processDatesEl = document.getElementById('process-dates');
const processLimitEl = document.getElementById('process-limit');
const processBtn = document.getElementById('process-btn');
const processLogEl = document.getElementById('process-log');
const processProgressEl = document.getElementById('process-progress');
const processBarFillEl = document.getElementById('process-bar-fill');
const processMetaEl = document.getElementById('process-meta');
const processResultEl = document.getElementById('process-result');

let processTimer = null;
let processJobId = null;
let lastJob = null;
let jobPollBusy = false;
let stripUntil = 0;

function jobIsBusy(job) {
  return Boolean(job) && (job.status === 'running' || job.status === 'pending');
}

function setProcessRunning(running) {
  if (!processBtn) return;
  processBtn.disabled = running;
  processBtn.textContent = running ? 'Processing…' : 'Process';
}

/**
 * A run lives on the server, so it must stay visible from every tab: while you
 * are elsewhere a strip under the tab bar shows the date, counts and percent.
 */
function renderJobStrip() {
  const strip = document.getElementById('job-strip');
  if (!strip) return;
  const job = lastJob;
  const busy = jobIsBusy(job);
  if (!job || appView === 'process' || (!busy && Date.now() >= stripUntil)) {
    strip.hidden = true;
    return;
  }
  const pct = job.total ? Math.round((job.done / job.total) * 100) : 0;
  strip.hidden = false;
  strip.classList.toggle('is-error', job.status === 'error');
  strip.classList.toggle('is-done', !busy && job.status !== 'error');
  const deriving = busy && job.phase === 'derive';
  const title = busy
    ? deriving
      ? 'Deriving features & predictions'
      : job.currentDate
        ? `Processing ${job.currentDate}`
        : `Preparing ${job.totalDates} date(s)`
    : job.status === 'error'
      ? 'Processing failed'
      : 'Processing finished';
  const meta = busy
    ? deriving
      ? `${deriveStepLabel(job)} · ${job.saved} saved`
      : `${job.done}/${job.total} · ${job.saved} saved${job.totalDates > 1 ? ` · ${job.datesDone}/${job.totalDates} dates` : ''}`
    : job.status === 'error'
      ? job.error || 'unknown error'
      : `${job.saved} saved · ${job.failed} failed · ${job.skipped || 0} skipped${job.derive?.scored ? ` · ${job.derive.scored} predicted` : ''}`;
  document.getElementById('job-strip-title').textContent = title;
  document.getElementById('job-strip-meta').textContent = meta;
  document.getElementById('job-strip-pct').textContent = `${pct}%`;
  document.getElementById('job-strip-fill').style.width = `${pct}%`;
}

function applyJob(job) {
  lastJob = job;
  processLog(job.log || []);
  processProgress(job);
  renderJobStrip();
}

function stopJobPolling() {
  clearInterval(processTimer);
  processTimer = null;
}

// A status read must never be able to latch this poller. Without a deadline,
// one request the network never answers leaves jobPollBusy true forever: the
// panel then freezes on its last numbers until the page is reloaded.
const POLL_TIMEOUT = 8000;
let pollAbort = null;

async function pollJobOnce() {
  if (!processJobId || jobPollBusy) return;
  jobPollBusy = true;
  const controller = new AbortController();
  pollAbort = controller;
  const deadline = setTimeout(() => controller.abort(), POLL_TIMEOUT);
  try {
    const res = await fetch(`/api/process/${encodeURIComponent(processJobId)}`, {
      cache: 'no-store',
      signal: controller.signal,
    });
    if (res.status === 404) {
      // The job is gone (server restarted): stop pretending it is still running,
      // and say so instead of leaving stale numbers on screen.
      stopJobPolling();
      setProcessRunning(false);
      if (processCurrentEl) processCurrentEl.textContent = 'Run lost — the server restarted before it finished.';
      if (processMetaEl) processMetaEl.textContent = 'Start the date again; fixtures already stored are not re-scraped.';
      return;
    }
    const job = await res.json();
    if (!res.ok) return;
    applyJob(job);
    if (!jobIsBusy(job)) {
      stopJobPolling();
      jobFinished(job);
    }
  } catch {
    /* transient network error or a slow answer: the next tick tries again */
  } finally {
    clearTimeout(deadline);
    if (pollAbort === controller) pollAbort = null;
    jobPollBusy = false;
  }
}

function startJobPolling(jobId) {
  stopJobPolling();
  processJobId = jobId;
  processTimer = setInterval(pollJobOnce, 1500);
  pollJobOnce();
}

/*
 * A browser pauses timers in a hidden tab, and in a preview iframe that is not
 * on screen, while the run keeps going on the server. Poll once the page is
 * visible again instead of waiting for a throttled tick that may be a minute
 * away — that wait is what looks like "stuck until I reopen the preview".
 */
function pollNow() {
  if (processTimer) pollJobOnce();
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) pollNow(); });
window.addEventListener('focus', pollNow);
window.addEventListener('pageshow', pollNow);

function renderDeriveResult(job) {
  const derive = job.derive;
  if (!derive) return '';
  if (derive.status === 'done') {
    return `<p class="ok">Derived store rebuilt — <b>${derive.scored}</b> prediction row(s) scored with Model 1, so every row above opens in the <b>Database</b> tab with its features, its stored prediction and the deep RL read beside the explanation.</p>`;
  }
  if (derive.status === 'failed') {
    return `<p class="err">Stored, but the derived store failed: ${esc(derive.error || 'unknown error')}. Those rows have an explanation but no prediction yet — re-run the date, or run the batch scripts.</p>`;
  }
  return '';
}

function renderProcessResult(job) {
  if (!processResultEl) return;
  const range = job.startDate === job.endDate ? esc(job.startDate) : `${esc(job.startDate)} → ${esc(job.endDate)}`;
  processResultEl.innerHTML = job.status === 'done'
    ? `<p class="ok">Done — <b>${job.saved}</b> of ${job.total} matches saved for ${range} across ${job.datesDone} date(s); ${job.existing || 0} already up to date (not re-scraped), ${job.skipped || 0} skipped without a final score, ${job.failed} failed, ${job.retried} retried. Open the <b>Database</b> tab to browse them.</p>${renderDeriveResult(job)}${renderLayerReport(job)}`
    : `<p class="err">Failed: ${esc(job.error || 'unknown error')}</p>`;
}

/**
 * Per-layer report for the run: what landed in the new tables, and how many
 * matches had nothing for that layer. A missing layer is stated, never hidden.
 */
function renderLayerReport(job) {
  const layers = job.layers;
  if (!layers) return '';
  const rows = Object.entries(layers)
    .filter(([, value]) => value.rows > 0 || value.empty > 0)
    .map(([table, value]) => `
      <tr>
        <td class="mono">${esc(table)}</td>
        <td class="mono">${value.rows}</td>
        <td class="mono">${value.matches}</td>
        <td class="mono muted">${value.empty || 0}</td>
      </tr>`).join('');
  if (!rows) return '';
  const missing = Object.entries(layers)
    .filter(([, value]) => value.rows === 0 || value.empty > 0)
    .map(([table, value]) => `${table} (${value.rows === 0 ? 'no rows at all' : `${value.empty} match(es) without rows`})`);
  const missingLine = missing.length
    ? `<p class="hint"><b>Not served for some matches:</b> ${missing.map((entry) => esc(entry)).join(', ')}. The source had nothing for those layers on those fixtures, and no placeholder row was written.</p>`
    : '';
  return `
    <h5>What landed in the new tables</h5>
    <div class="table-scroll"><table class="mini">
      <thead><tr><th>Table</th><th>Rows</th><th>Matches with rows</th><th>Matches with none</th></tr></thead>
      <tbody>${rows}</tbody>
    </table></div>
    ${missingLine}
    <p class="hint">Rows are genuine rows written for these fixtures. A table with \"matches with none\" was simply not served by the source for those matches — no placeholder row was written in its place.</p>`;
}

function jobFinished(job) {
  setProcessRunning(false);
  renderProcessResult(job);
  refreshProcessDbState();
  // The Database tab may be the one on screen when a run ends.
  if (appView === 'database') {
    loadDatabase();
    loadProcessedDates();
    loadIntelligenceTables();
  }
  // Keep the strip for a few seconds so a run that ends off-tab is not silent.
  stripUntil = Date.now() + 8000;
  renderJobStrip();
  setTimeout(renderJobStrip, 8100);
}

/** A tab switch or a reload must resume the in-flight run, never lose it. */
async function resumeProcessJob() {
  // Already polling: take one fresh reading now rather than waiting for the
  // next tick, so coming back to the tab never shows stale numbers.
  if (processTimer) { pollJobOnce(); return; }
  try {
    const res = await fetch('/api/process', { cache: 'no-store' });
    if (!res.ok) return;
    const data = await res.json();
    const active = (data.jobs || []).find(jobIsBusy);
    if (active) {
      applyJob(active);
      setProcessRunning(true);
      processProgressEl.hidden = false;
      startJobPolling(active.id);
      return;
    }
    // A finished job keeps its per-layer report after a reload instead of
    // vanishing with the page state.
    const latest = data.latest;
    if (latest && latest.status === 'done') {
      lastJob = latest;
      processLog(latest.log || []);
      processProgress(latest);
      renderProcessResult(latest);
      renderJobStrip();
    }
  } catch {
    /* no server-side state to restore */
  }
}

async function refreshProcessDbState() {
  const el = document.getElementById('process-db-state');
  if (!el) return;
  try {
    const res = await fetch('/api/database/stats');
    const s = await res.json();
    el.textContent = `Database: ${s.total} matches stored over ${s.dates?.count ?? 0} date(s)${s.dates?.first ? ` (${s.dates.first} → ${s.dates.last})` : ''} · ${s.withExplanation || 0} explained · ${s.withPlayers || 0} with player form · ${s.withEvents || 0} with match events. See every date under Database → Processed dates.`;
  } catch { el.textContent = 'Database state unavailable.'; }
}
refreshProcessDbState();
setInterval(refreshProcessDbState, 15000);

if (processDateEl) processDateEl.value = addDaysKey(processTodayKey(), -1);

document.getElementById('process-today-btn')?.addEventListener('click', () => {
  if (processDateEl) processDateEl.value = processTodayKey();
  if (processStartEl) processStartEl.value = '';
  if (processEndEl) processEndEl.value = '';
});
document.getElementById('process-yesterday-btn')?.addEventListener('click', () => {
  if (processDateEl) processDateEl.value = addDaysKey(processTodayKey(), -1);
  if (processStartEl) processStartEl.value = '';
  if (processEndEl) processEndEl.value = '';
});

const DERIVE_STEPS = {
  ratings: 'rating store',
  features: 'pre-match features',
  matrix: 'feature matrix',
  predictions: 'predictions',
};

function deriveStepLabel(job) {
  const step = job.derive?.step;
  return step ? `Rebuilding ${DERIVE_STEPS[step] || step}` : 'Rebuilding the derived store';
}

function processLog(lines) {
  if (!processLogEl) return;
  processLogEl.textContent = lines.slice(-80).join('\n');
  processLogEl.scrollTop = processLogEl.scrollHeight;
}

function processProgress(job) {
  if (!processProgressEl) return;
  processProgressEl.hidden = false;
  const pct = job.total ? Math.round((job.done / job.total) * 100) : 0;
  processBarFillEl.style.width = `${pct}%`;
  const dateIndex = (job.dates || []).findIndex((d) => d.date === job.currentDate);
  const dateNumber = Math.max(dateIndex, 0) + 1;
  if (processCurrentEl) {
    if (job.phase === 'derive') {
      processCurrentEl.textContent = `Matches stored — ${deriveStepLabel(job)}…`;
    } else if (!job.currentDate) {
      processCurrentEl.textContent = `Preparing ${job.totalDates} date(s)…`;
    } else if (job.status === 'running') {
      processCurrentEl.textContent = `Now processing ${job.currentDate} — date ${dateNumber} of ${job.totalDates}`;
    } else {
      processCurrentEl.textContent = `Finished on ${job.currentDate} — ${job.datesDone} of ${job.totalDates} date(s) done`;
    }
  }
  processMetaEl.textContent = `${job.done}/${job.total} matches · ${job.saved} saved · ${job.skipped || 0} skipped · ${job.failed} failed · ${job.retried} retried · ${pct}%`;
  renderJobDates(job);
}

function renderJobDates(job) {
  if (!processDatesEl) return;
  const rows = (job.dates || []).map((entry) => `
    <tr>
      <td class="mono">${esc(entry.date)}</td>
      <td><span class="job-status job-${esc(entry.status)}">${esc(entry.status)}</span></td>
      <td class="mono">${entry.done}/${entry.total}</td>
      <td class="mono">${entry.saved}</td>
      <td class="mono">${entry.existing || 0}</td>
      <td class="mono">${entry.skipped || 0}</td>
      <td class="mono">${entry.failed}</td>
      <td class="mono">${entry.retried}</td>
    </tr>`).join('');
  processDatesEl.innerHTML = `<table class="mini"><thead><tr><th>Date</th><th>Status</th><th>Done</th><th>Saved</th><th>Up to date</th><th>Skipped</th><th>Failed</th><th>Retried</th></tr></thead><tbody>${rows}</tbody></table>`;
}

processBtn?.addEventListener('click', async () => {
  const date = processDateEl.value;
  const startDate = processStartEl?.value || '';
  const endDate = processEndEl?.value || '';
  const limit = Number(processLimitEl.value) || 0;

  let range = null;
  if (startDate || endDate) {
    if (!startDate || !endDate) {
      processResultEl.innerHTML = '<p class="err">Fill both Range start and Range end, or leave both empty to use the single date.</p>';
      return;
    }
    if (startDate > endDate) {
      processResultEl.innerHTML = '<p class="err">Range start must be on or before Range end.</p>';
      return;
    }
    // Matches the server's cap: a full year per run. A longer range would only
    // mean a run that is lost if the server restarts before it finishes.
    const span = (Date.parse(`${endDate}T00:00:00Z`) - Date.parse(`${startDate}T00:00:00Z`)) / 86400000;
    if (span > 365) {
      processResultEl.innerHTML = '<p class="err">A range can cover at most 366 days (a full year). Pick a narrower window.</p>';
      return;
    }
    range = { startDate, endDate };
  } else if (!date) {
    processResultEl.innerHTML = '<p class="err">Pick a single date, or fill a start and end date.</p>';
    return;
  }

  processBtn.disabled = true;
  processBtn.textContent = 'Processing…';
  processResultEl.innerHTML = '';
  processLog([`Starting job for ${range ? `${range.startDate} → ${range.endDate}` : date}…`]);
  processProgressEl.hidden = false;
  processBarFillEl.style.width = '0%';
  processMetaEl.textContent = 'Loading fixtures…';
  if (processCurrentEl) processCurrentEl.textContent = 'Preparing…';
  try {
    const res = await fetch('/api/process', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(range ? { ...range, limit } : { date, limit }),
    });
    const job = await res.json();
    if (!res.ok) throw new Error(job.error || 'Could not start job');
    stripUntil = 0;
    applyJob(job);
    setProcessRunning(true);
    startJobPolling(job.id);
  } catch (e) {
    processBtn.disabled = false;
    processBtn.textContent = 'Process';
    processResultEl.innerHTML = `<p class="err">${esc(e.message)}</p>`;
  }
});

/* ---------- date (pre-match processing) ---------- */

const upcomingDateEl = document.getElementById('upcoming-date');
const upcomingLimitEl = document.getElementById('upcoming-limit');
const upcomingBtn = document.getElementById('upcoming-btn');
const upcomingLogEl = document.getElementById('upcoming-log');
const upcomingResultEl = document.getElementById('upcoming-result');
const upcomingStateEl = document.getElementById('upcoming-state');

function setUpcomingRunning(running) {
  if (!upcomingBtn) return;
  upcomingBtn.disabled = running;
  upcomingBtn.textContent = running ? 'Processing…' : 'Process date';
}

async function refreshUpcomingState() {
  if (!upcomingStateEl) return;
  try {
    const res = await fetch('/api/upcoming', { cache: 'no-store' });
    const data = await res.json();
    const dates = data.dates || [];
    upcomingStateEl.textContent = dates.length
      ? `Stored dates: ${dates.map((entry) => `${entry.date} (${entry.fixtures} fixture${entry.fixtures === 1 ? '' : 's'})`).join(' · ')}`
      : 'No date stored yet. Pick a date and press Process date.';
  } catch {
    upcomingStateEl.textContent = 'Upcoming store unavailable.';
  }
}

function renderUpcomingResult(data) {
  if (!upcomingResultEl) return;
  const rows = (data.rows || []).map((row) => `
    <tr>
      <td class="mono">${esc(row.time || '–')}</td>
      <td>${esc(row.league || '—')}</td>
      <td>${esc(row.home)} <span class="muted">vs</span> ${esc(row.away)}</td>
      <td class="mono">${row.price ? row.price.map((price) => Number(price).toFixed(2)).join(' / ') : '–'}</td>
      <td class="mono">${row.coverage.real}/${row.coverage.total}</td>
    </tr>`).join('');
  const skipped = (data.skippedRows || []).map((row) => `${row.home} vs ${row.away} (${row.reason})`);
  upcomingResultEl.innerHTML = data.rows.length
    ? `<p class="ok"><b>${data.rows.length}</b> pre-match fixture(s) stored for ${esc(data.date)} — ${data.saved} new, ${data.updated} updated, ${data.skipped} skipped. ${data.coverage.real}/${data.coverage.total} input values present, ${data.coverage.missing} recorded as unavailable. Open the <b>Predictions</b> tab to score them.</p>
      <div class="table-scroll"><table class="mini"><thead><tr><th>Time</th><th>League</th><th>Fixture</th><th>1 / X / 2</th><th>Inputs</th></tr></thead><tbody>${rows}</tbody></table></div>
      ${skipped.length ? `<p class="hint"><b>Skipped:</b> ${skipped.map((entry) => esc(entry)).join(' · ')}</p>` : ''}`
    : `<p class="err">No fixture was stored for ${esc(data.date)}. ${skipped.length ? esc(skipped.join(' · ')) : 'The source returned no fixture for this date.'}</p>`;
}

async function runUpcoming() {
  if (!upcomingDateEl || !upcomingResultEl) return;
  const date = upcomingDateEl.value;
  if (!date) {
    upcomingResultEl.innerHTML = '<p class="err">Pick the date you want to process.</p>';
    return;
  }
  const limit = Number(upcomingLimitEl?.value) || 0;
  setUpcomingRunning(true);
  upcomingResultEl.innerHTML = '';
  if (upcomingLogEl) upcomingLogEl.textContent = `Reading ${date} from BetExplorer + StatsHub…`;
  try {
    const res = await fetch('/api/upcoming/process', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ date, limit }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Could not process the date');
    if (upcomingLogEl) upcomingLogEl.textContent = (data.log || []).join('\n');
    renderUpcomingResult(data);
    refreshUpcomingState();
  } catch (error) {
    if (upcomingLogEl) upcomingLogEl.textContent = `Failed: ${error.message}`;
    upcomingResultEl.innerHTML = `<p class="err">${esc(error.message)}</p>`;
  } finally {
    setUpcomingRunning(false);
  }
}

if (upcomingDateEl) upcomingDateEl.value = addDaysKey(processTodayKey(), 1);
document.getElementById('upcoming-tomorrow-btn')?.addEventListener('click', () => {
  if (upcomingDateEl) upcomingDateEl.value = addDaysKey(processTodayKey(), 1);
});
upcomingBtn?.addEventListener('click', runUpcoming);
document.getElementById('upcoming-open-btn')?.addEventListener('click', () => {
  // Open the Predictions tab on the date that was just processed, not its own
  // default, so the stored fixtures are on screen straight away.
  const date = upcomingDateEl?.value || '';
  showAppView('predict');
  if (date && window.__loadPredictions) window.__loadPredictions(date);
});
refreshUpcomingState();

/* ---------- database tab ---------- */

const dbStatsEl = document.getElementById('db-stats');
const dbRowsEl = document.getElementById('db-rows');
const dbEmptyEl = document.getElementById('db-empty');
const dbCountEl = document.getElementById('db-count');
const dbDetailEl = document.getElementById('db-detail');
const dbDateEl = document.getElementById('db-date');
const dbOutcomeEl = document.getElementById('db-outcome');
const dbQEl = document.getElementById('db-q');
const dbConfirmEl = document.getElementById('db-confirm');
const dbDeleteAllBtn = document.getElementById('db-delete-all');
const dbDatesEl = document.getElementById('db-dates');
const dbDatesCountEl = document.getElementById('db-dates-count');
let dbLastTotal = 0;
// Only the most recent database load may render. Incremented per load; any
// response (and its stats/count/empty-state writes) from an older load is dropped.
let dbLoadSeq = 0;
let dbLoadController = null;

function outcomeLabel(o) {
  if (o === '1') return '1 · Home win';
  if (o === 'X') return 'X · Draw';
  if (o === '2') return '2 · Away win';
  return '—';
}
function fmtOdds(r) {
  const b = r.best1x2;
  if (b && (b['1'] || b.X || b['2'])) {
    const f = (p) => (p?.value ? Number(p.value).toFixed(2) : '–');
    return `${f(b['1'])} / ${f(b.X)} / ${f(b['2'])}`;
  }
  if (Array.isArray(r.odds)) return r.odds.map((o) => (o === null ? '–' : Number(o).toFixed(2))).join(' / ');
  return '–';
}
function fmtStandings(r) {
  const s = r.standings;
  if (!s?.home || !s?.away) return '–';
  const f = (x) => `${x.rank ?? '?'} (${x.points ?? '?'}pts)`;
  return `${f(s.home)} vs ${f(s.away)}`;
}

function renderStats(stats) {
  if (!dbStatsEl) return;
  const o = stats.byOutcome || {};
  const cards = [
    ['Matches', stats.total],
    ['Finished', stats.finished],
    ['Home wins', o['1'] || 0],
    ['Draws', o.X || 0],
    ['Away wins', o['2'] || 0],
    ['With odds', stats.withOdds],
    ['All markets', stats.withAllMarkets || 0],
    ['With player form', stats.withPlayers || 0],
    ['With match events', stats.withEvents || 0],
    ['Explained', stats.withExplanation || 0],
    ['With StatsHub stats', stats.withStats],
    ['With standings', stats.withStandings],
    ['First goal timed', stats.scoring?.withFirstGoal ?? 0],
    ['Dates', `${stats.dates?.count ?? 0}${stats.dates?.first ? ` (${stats.dates.first} → ${stats.dates.last})` : ''}`],
    ['Duplicates', stats.duplicates ?? 0],
  ];
  dbStatsEl.innerHTML = cards.map(([k, v]) => `<div class="stat-card"><span>${esc(k)}</span><b>${esc(v)}</b></div>`).join('');
}

async function loadProcessedDates() {
  if (!dbDatesEl) return;
  try {
    const res = await fetch('/api/database/dates');
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Could not load processed dates');
    if (dbDatesCountEl) {
      dbDatesCountEl.textContent = `${data.totalDates} date(s) · ${data.totalMatches} match(es) stored`;
    }
    dbDatesEl.innerHTML = (data.dates || []).map((entry) => `
      <button type="button" class="date-chip${dbDateEl.value === entry.date ? ' is-active' : ''}" data-date="${esc(entry.date)}">
        <b>${esc(entry.date)}</b>
        <span>${entry.matches} match${entry.matches === 1 ? '' : 'es'} · ${entry.byOutcome['1']}/${entry.byOutcome.X}/${entry.byOutcome['2']} · ${entry.explained} explained</span>
      </button>`).join('') || '<p class="muted">No dates processed yet. Go to the Process tab and run a date.</p>';
  } catch (e) {
    if (dbDatesCountEl) dbDatesCountEl.textContent = 'Unavailable';
    dbDatesEl.innerHTML = `<p class="err">Could not load processed dates: ${esc(e.message)}</p>`;
  }
}

const dbIntelEl = document.getElementById('db-intel');
const dbIntelMetaEl = document.getElementById('db-intel-meta');

/** Per-table row counts, straight from the intelligence tables. */
async function loadIntelligenceTables() {
  if (!dbIntelEl) return;
  try {
    const res = await fetch('/api/database/intelligence', { cache: 'no-store' });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Could not load intelligence tables');
    dbIntelEl.innerHTML = (data.tables || []).map((row) => `
      <tr>
        <td>${esc(row.label)} <span class="muted mono">${esc(row.table)}</span></td>
        <td class="mono">${row.rows}</td>
        <td class="mono">${row.matches === null ? '—' : row.matches}</td>
      </tr>`).join('') || '<tr><td colspan="3">No tables yet.</td></tr>';
    if (dbIntelMetaEl) {
      dbIntelMetaEl.textContent = data.lastWrite
        ? `last write ${new Date(data.lastWrite).toLocaleString()}`
        : 'no rows written yet';
    }
  } catch (e) {
    if (dbIntelMetaEl) dbIntelMetaEl.textContent = 'Unavailable';
    dbIntelEl.innerHTML = `<tr><td colspan="3">Could not load tables: ${esc(e.message)}</td></tr>`;
  }
}

dbDatesEl?.addEventListener('click', (e) => {
  const chip = e.target.closest('[data-date]');
  if (!chip) return;
  dbDateEl.value = chip.dataset.date;
  dbDateEl.dispatchEvent(new Event('change', { bubbles: true }));
  dbDatesEl.querySelectorAll('.date-chip').forEach((btn) => btn.classList.toggle('is-active', btn === chip));
});

// The table paints one page at once and appends the next as the reader reaches
// the bottom. A first visit used to wait for a thousand rows — about a megabyte
// through the preview — before it showed anything.
const DB_PAGE = 100;
const DB_LOOKAHEAD_PX = 600;
let dbQuery = null;
let dbOffset = 0;
let dbHasMore = false;
let dbLoadingMore = false;

function dbRow(r) {
  return `
      <tr>
        <td>${esc(r.date)}${r.time ? ` <span class="muted">${esc(r.time)}</span>` : ''}</td>
        <td>${esc(r.league || '')}</td>
        <td>${esc(r.home)}</td>
        <td class="score">${r.homeScore !== null && r.homeScore !== undefined ? `${r.homeScore} – ${r.awayScore}` : '–'}${r.extraTime?.score ? ` <span class="muted" title="Score after extra time — the result above is the 90-minute score every market settles on">${esc(r.extraTime.label || 'AET')} ${r.extraTime.score.home}–${r.extraTime.score.away}</span>` : ''}</td>
        <td>${esc(r.away)}</td>
        <td><span class="outcome o-${esc(r.outcome || 'none')}">${esc(outcomeLabel(r.outcome))}</span></td>
        <td class="mono">${r.scoring?.first_goal_minute ? `${r.scoring.first_goal_minute}′ <span class="muted">${r.scoring.first_goal_side === 'home' ? 'H' : 'A'}</span>` : '<span class="muted">—</span>'}</td>
        <td class="mono">${r.scoring?.goal_minutes?.length ? r.scoring.goal_minutes.map((minute) => `${minute}′`).join(' ') : '<span class="muted">—</span>'}</td>
        <td class="mono">${esc(fmtOdds(r))}</td>
        <td>${esc(fmtStandings(r))}</td>
        <td class="why">${r.explanation?.headline ? esc(r.explanation.headline) : '<span class="muted">not explained</span>'}</td>
        <td class="row-actions"><button type="button" class="btn small" data-key="${esc(r.key)}">View</button><button type="button" class="btn small danger" data-delete-key="${esc(r.key)}" data-delete-label="${esc(`${r.home} vs ${r.away} · ${r.date}`)}">Delete</button></td>
      </tr>`;
}

// A footer row that says how far down the table we are; it sits just below the
// last rendered match, so it comes into view exactly when the next page is due.
const dbMoreEl = document.createElement('tr');
dbMoreEl.id = 'db-more';
dbMoreEl.hidden = true;
dbMoreEl.innerHTML = '<td colspan="12" class="muted"></td>';

function syncDbMore() {
  dbMoreEl.hidden = !dbHasMore;
  const cell = dbMoreEl.firstElementChild;
  if (!cell) return;
  cell.textContent = dbLoadingMore
    ? `Loading more… (${dbOffset} of ${dbLastTotal})`
    : `Showing ${dbOffset} of ${dbLastTotal} matches — scroll for more`;
}

async function fetchDbPage(query, offset, signal) {
  const params = new URLSearchParams(query);
  params.set('limit', String(DB_PAGE));
  params.set('offset', String(offset));
  const res = await fetch(`/api/database?${params}`, { signal });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Could not load database');
  return data;
}

function maybeLoadMore() {
  if (!dbHasMore || dbLoadingMore || !dbQuery) return;
  const box = dbMoreEl.getBoundingClientRect();
  if (box.top <= (window.innerHeight || 0) + DB_LOOKAHEAD_PX) loadMoreRows();
}

async function loadMoreRows() {
  if (!dbHasMore || dbLoadingMore || !dbQuery) return;
  const seq = dbLoadSeq;
  const query = dbQuery;
  dbLoadingMore = true;
  syncDbMore();
  try {
    const data = await fetchDbPage(query, dbOffset);
    if (seq !== dbLoadSeq) return;
    const rows = data.matches || [];
    if (rows.length) dbMoreEl.insertAdjacentHTML('beforebegin', rows.map(dbRow).join(''));
    dbOffset += rows.length;
    dbHasMore = rows.length > 0 && dbOffset < data.total;
  } catch (e) {
    if (seq !== dbLoadSeq) return;
    // The footer stays put, so scrolling again retries the page.
    dbHasMore = true;
    dbLoadingMore = false;
    dbMoreEl.firstElementChild.textContent = `Could not load more rows: ${e.message}`;
    return;
  } finally {
    if (seq === dbLoadSeq) {
      dbLoadingMore = false;
      if (!dbMoreEl.isConnected) dbRowsEl.appendChild(dbMoreEl);
      syncDbMore();
    }
  }
  maybeLoadMore();
}

async function loadDatabase() {
  if (!dbRowsEl) return;

  // A newer load owns the table from here on. The previous request is aborted
  // and, even if its response still arrives (e.g. it was already in flight),
  // the sequence check below stops it from painting anything.
  const seq = (dbLoadSeq += 1);
  if (dbLoadController) dbLoadController.abort();
  const controller = new AbortController();
  dbLoadController = controller;
  dbLoadingMore = false;

  const query = {};
  if (dbDateEl.value) query.date = dbDateEl.value;
  if (dbOutcomeEl.value) query.outcome = dbOutcomeEl.value;
  if (dbQEl.value.trim()) query.q = dbQEl.value.trim();
  dbQuery = query;
  dbOffset = 0;
  dbHasMore = false;

  dbRowsEl.innerHTML = '<tr><td colspan="12">Loading…</td></tr>';
  dbEmptyEl.hidden = true;
  dbCountEl.textContent = 'Loading…';

  try {
    const data = await fetchDbPage(query, 0, controller.signal);
    if (seq !== dbLoadSeq) return;
    renderStats(data.stats || {});
    dbLastTotal = data.total;
    dbCountEl.textContent = `${data.total} match${data.total === 1 ? '' : 'es'}`;
    dbEmptyEl.hidden = data.total > 0;
    const rows = data.matches || [];
    dbRowsEl.innerHTML = rows.map(dbRow).join('');
    dbOffset = rows.length;
    dbHasMore = rows.length > 0 && dbOffset < data.total;
    dbRowsEl.appendChild(dbMoreEl);
    syncDbMore();
    maybeLoadMore();
  } catch (e) {
    // A stale or aborted request must not replace what is on screen.
    if (seq !== dbLoadSeq || e.name === 'AbortError') return;
    dbEmptyEl.hidden = true;
    dbCountEl.textContent = 'Unavailable';
    dbRowsEl.innerHTML = `<tr><td colspan="12">Could not load database: ${esc(e.message)}</td></tr>`;
  } finally {
    if (seq === dbLoadSeq) dbLoadController = null;
  }
}

window.addEventListener('scroll', maybeLoadMore, { passive: true });
window.addEventListener('resize', maybeLoadMore, { passive: true });

/* ---------- detail renderers ---------- */

const SIDE_LABEL = { market: 'Market', match: 'Match', home: 'Home side', away: 'Away side' };

function renderExplanation(explanation) {
  if (!explanation) return '<p class="muted">No explanation stored for this record yet — re-process the date to build one.</p>';
  const factors = (explanation.factors || []).map((factor) => `
    <div class="factor">
      <div class="factor-head"><span class="factor-side">${esc(SIDE_LABEL[factor.side] || factor.side)}</span><b>${esc(factor.title)}</b></div>
      <ul>${(factor.evidence || []).map((line) => `<li>${esc(line)}</li>`).join('')}</ul>
    </div>`).join('');
  const gaps = (explanation.dataGaps || []).length
    ? `<div class="factor muted"><div class="factor-head"><b>Data gaps (not assumed)</b></div><ul>${explanation.dataGaps.map((gap) => `<li>${esc(gap)}</li>`).join('')}</ul></div>`
    : '';
  return `
    <p class="reason-summary">${esc(explanation.summary)}</p>
    <div class="factors">${factors}${gaps}</div>
    <p class="hint">${esc(explanation.basis || '')}</p>`;
}

/**
 * The stored "why" only becomes evidence when the pre-kickoff state is visible
 * beside it, so these are the signals the outcome was produced against.
 */
function renderDerived(features, record) {
  if (!features) {
    return '<p class="muted">No derived pre-match row stored for this match. Rebuild with <code>npm run db:features</code>.</p>';
  }
  const home = features.home || {};
  const away = features.away || {};
  const val = (v, suffix = '') => (v === null || v === undefined || v === '' ? '—' : `${v}${suffix}`);
  const side = (team, key, formatter) => (team.hasHistory ? formatter(team) : '<span class="muted">no prior matches in history</span>');
  const row = (label, homeCell, awayCell) => `<tr><td>${label}</td><td class="mono">${homeCell}</td><td class="mono">${awayCell}</td></tr>`;
  const table = [
    row('Matches before kickoff', side(home, 'mp', (t) => t.mp), side(away, 'mp', (t) => t.mp)),
    row('Table position', side(home, 'pos', (t) => (t.pos ? `#${t.pos}` : '<span class="muted">table not yet ranked</span>')), side(away, 'pos', (t) => (t.pos ? `#${t.pos}` : '<span class="muted">table not yet ranked</span>'))),
    row('Points · PPG', side(home, 'pts', (t) => `${t.pts} · ${t.ppg === null || t.ppg === undefined ? '—' : Number(t.ppg).toFixed(2)}`), side(away, 'pts', (t) => `${t.pts} · ${t.ppg === null || t.ppg === undefined ? '—' : Number(t.ppg).toFixed(2)}`)),
    row('Goals for / against · GD', side(home, 'gd', (t) => `${t.gf} / ${t.ga} · ${t.gd > 0 ? '+' : ''}${t.gd}`), side(away, 'gd', (t) => `${t.gf} / ${t.ga} · ${t.gd > 0 ? '+' : ''}${t.gd}`)),
    row('Last 5 (points)', side(home, 'form5', (t) => `${esc(t.form5 || '—')} <span class="muted">(${t.formPts})</span>`), side(away, 'form5', (t) => `${esc(t.form5 || '—')} <span class="muted">(${t.formPts})</span>`)),
    row('Venue split before this match', side(home, 'venueMp', (t) => `${esc(t.venueForm || '—')} <span class="muted">home, ${t.venueMp} played</span>`), side(away, 'venueMp', (t) => `${esc(t.venueForm || '—')} <span class="muted">away, ${t.venueMp} played</span>`)),
    row('Rest since previous fixture', val(home.restDays, ' days'), val(away.restDays, ' days')),
  ].join('');
  const h2h = features.h2h || { mp: 0, homeWins: 0, draws: 0, awayWins: 0 };
  const h2hLine = h2h.mp
    ? `${h2h.mp} earlier meeting(s) before this date — ${esc(record.home)} ${h2h.homeWins}W, ${h2h.draws}D, ${esc(record.away)} ${h2h.awayWins}W`
    : 'No earlier meeting between these two in the stored history for this competition and season.';
  return `
    <p class="hint">Rebuilt from earlier finished fixtures only — no odds, no bookmaker input, and no match from this date or later. Deleting every later match leaves these numbers unchanged. Positions are per competition-season in the stored fixtures: a split-season league (Apertura/Clausura) pools both tournaments into one table, and a competition's table is only as complete as the fixtures stored for it — compare the "matches before kickoff" row with the source table before leaning on a position.</p>
    <div class="table-scroll"><table class="mini">
      <thead><tr><th>Pre-kickoff signal</th><th>${esc(record.home)}</th><th>${esc(record.away)}</th></tr></thead>
      <tbody>${table}</tbody>
    </table></div>
    <p class="hint">Head-to-head: ${h2hLine}</p>`;
}

function renderTimeline(events, record) {
  if (!events?.goals?.length && !events?.disallowed?.length) {
    return '<p class="muted">No Soccerway goal timeline stored for this match.</p>';
  }
  const sideName = (side) => (side === '1' ? record.home : record.away);
  const rows = [
    ...(events.goals || []).map((goal) => ({ ...goal, kind: 'goal' })),
    ...(events.disallowed || []).map((goal) => ({ ...goal, kind: 'disallowed' })),
  ].sort((a, b) => (parseInt(a.minute, 10) || 0) - (parseInt(b.minute, 10) || 0));
  return `<ul class="tl">${rows.map((row) => `
    <li class="tl-${row.kind}">
      <span class="tl-min">${esc(row.minute || '')}</span>
      <span class="tl-side">${esc(sideName(row.side))}</span>
      <span>${esc(row.player || 'unknown')}${row.assist ? ` <span class="muted">(assist ${esc(row.assist)})</span>` : ''}${row.kind === 'disallowed' ? ` <b>— disallowed${row.reason ? `: ${esc(row.reason)}` : ''}</b>` : ''}${row.score ? ` <span class="mono">${row.score.home}-${row.score.away}</span>` : ''}</span>
    </li>`).join('')}</ul>`;
}

function renderMarket(key, board) {
  if (!board?.lines?.length) return '';
  const columns = board.columns || [];
  const limit = key === 'ou' || key === 'ah' ? 24 : 12;
  const lines = board.lines.slice(0, limit).map((line) => `
    <tr>
      <td>${line.line === null || line.line === undefined ? '—' : esc(line.line)}</td>
      <td class="mono muted">${line.bookmakers}</td>
      ${columns.map((_, index) => `<td class="mono">${line.best?.[index]?.value ? Number(line.best[index].value).toFixed(2) : '–'}</td>`).join('')}
      ${columns.map((_, index) => `<td class="mono muted">${line.average?.[index] ? Number(line.average[index]).toFixed(2) : '–'}</td>`).join('')}
    </tr>`).join('');
  return `
    <details class="market-block" ${key === '1x2' ? 'open' : ''}>
      <summary>${esc(board.label || key)} <span class="muted">· ${board.lines.length} line(s) · ${board.totalRows || 0} priced rows</span></summary>
      <div class="table-scroll">
        <table class="mini">
          <thead>
            <tr><th>Line</th><th>Books</th>${columns.map((c) => `<th>best ${esc(c)}</th>`).join('')}${columns.map((c) => `<th>avg ${esc(c)}</th>`).join('')}</tr>
          </thead>
          <tbody>${lines}</tbody>
        </table>
      </div>
    </details>`;
}

function renderMarkets(record) {
  const order = ['1x2', 'ou', 'ah', 'dnb', 'dc', 'bts'];
  const blocks = order.map((key) => renderMarket(key, record.markets?.[key])).filter(Boolean);
  if (!blocks.length) return '<p class="muted">No market boards stored for this record.</p>';
  const missing = order.filter((key) => !record.markets?.[key]);
  return `${blocks.join('')}${missing.length ? `<p class="hint">Not priced / not stored: ${missing.join(', ')}</p>` : ''}`;
}

function renderTeamProfile(profile, teamName) {
  if (!profile) return '';
  const overall = profile.overall || {};
  const last5 = profile.last5 || {};
  const avg = overall.averages || {};
  const players = (profile.players || []).map((player) => `
    <tr>
      <td>${esc(player.name)} <span class="muted">${esc(player.position || '')}</span></td>
      <td class="mono">${player.appearances}</td>
      <td class="mono">${player.minutes}</td>
      <td class="mono">${player.goals}</td>
      <td class="mono">${player.assists}</td>
      <td class="mono">${dec(player.xg)}</td>
      <td class="mono">${dec(player.xa)}</td>
      <td class="mono">${dec(player.rating)}</td>
      <td class="mono">${player.per90 ? dec(player.per90.goals) : '–'}</td>
      <td>${player.status ? `<span class="avail avail-${esc(player.status.tone)}">${esc(player.status.label)}</span>` : ''}</td>
    </tr>`).join('');

  const recent = (profile.recent || []).map((match) => `
    <tr>
      <td>${esc(match.date || '')}</td>
      <td>${esc(match.homeAway)}</td>
      <td>${esc(match.opponent)}</td>
      <td class="mono">${match.score?.home ?? '?'}–${match.score?.away ?? '?'}</td>
      <td><span class="outcome o-${match.result === 'w' ? '1' : match.result === 'd' ? 'X' : '2'}">${esc(String(match.result || '').toUpperCase())}</span></td>
      <td class="mono">${dec(match.xg)}</td>
      <td class="mono">${match.possession === null || match.possession === undefined ? '–' : `${match.possession}%`}</td>
      <td class="mono">${match.shots ?? '–'}</td>
    </tr>`).join('');

  return `
    <details class="team-block" open>
      <summary>${esc(teamName)} — pre-match record <span class="muted">(${profile.matchesConsidered} matches, current fixture excluded)</span></summary>
      <div class="profile-grid">
        <div><span>Form (last 5)</span><b class="mono">${esc(profile.formString || '—')}</b></div>
        <div><span>PPG</span><b>${nice(overall.ppg)}</b></div>
        <div><span>Last 5 record</span><b>${last5.wins ?? 0}W ${last5.draws ?? 0}D ${last5.losses ?? 0}L</b></div>
        <div><span>Goals for / against</span><b>${overall.goalsFor ?? 0} / ${overall.goalsAgainst ?? 0}</b></div>
        <div><span>Avg xG · shots · on target</span><b>${dec(avg.expectedGoals)} · ${dec(avg.shots, 1)} · ${dec(avg.onTarget, 1)}</b></div>
        <div><span>Avg possession</span><b>${avg.possession === null || avg.possession === undefined ? '–' : `${dec(avg.possession, 1)}%`}</b></div>
        <div><span>Home/away split</span><b>${profile.atVenue?.wins ?? 0}W ${profile.atVenue?.draws ?? 0}D ${profile.atVenue?.losses ?? 0}L (${profile.atVenue?.played ?? 0})</b></div>
        <div><span>Rest</span><b>${profile.restDays === null || profile.restDays === undefined ? '–' : `${profile.restDays} days`}</b></div>
      </div>
      ${recent ? `<h5>Last matches before kick-off</h5><div class="table-scroll"><table class="mini"><thead><tr><th>Date</th><th>H/A</th><th>Opponent</th><th>Score (H–A)</th><th>Res</th><th>xG</th><th>Poss</th><th>Shots</th></tr></thead><tbody>${recent}</tbody></table></div>` : ''}
      ${players ? `<h5>Player form before kick-off</h5><div class="table-scroll"><table class="mini"><thead><tr><th>Player</th><th>Apps</th><th>Min</th><th>G</th><th>A</th><th>xG</th><th>xA</th><th>Rating</th><th>G/90</th><th>Status</th></tr></thead><tbody>${players}</tbody></table></div>` : '<p class="muted">No player-level form stored.</p>'}
      ${(profile.availability || []).length ? `<h5>Availability</h5><ul class="avail-list">${profile.availability.map((row) => `<li><span class="avail avail-${esc(row.tone)}">${esc(row.status)}</span> ${esc(row.name)} ${row.reason ? `<span class="muted">— ${esc(row.reason)}</span>` : ''}</li>`).join('')}</ul>` : ''}
    </details>`;
}

/**
 * The rows written by the intelligence layer, read back from their own tables:
 * match record, odds, event timeline, availability snapshot, the 19-match
 * player windows and the team form windows.
 */
function renderStoredLayers(stored, record) {
  if (!stored) return '';
  const facts = stored.facts || null;
  const eventList = stored.events || [];
  const odds = stored.odds || [];
  const availability = stored.availability || [];
  const playerWindows = stored.playerWindows || [];
  const teamWindows = (stored.teamWindows || []).filter((row) => row.window === 19);
  const replacements = stored.replacements || [];
  const playerStats = stored.playerStats || [];
  const mechanisms = stored.mechanisms || [];
  const causal = stored.causal || null;

  if (!facts && !eventList.length && !odds.length && !playerWindows.length) {
    return `<section class="dossier-section"><h4>Stored intelligence layers</h4><p class="muted">No rows in the shared tables for this match yet — re-process its date to write them.</p></section>`;
  }

  const factLine = facts
    ? [
        facts.kickoff_utc ? `kick-off ${new Date(facts.kickoff_utc * 1000).toISOString().replace('T', ' ').slice(0, 16)}Z${facts.kickoff_estimated ? ' (estimated)' : ''}` : null,
        facts.ht_home !== null && facts.ht_away !== null ? `HT ${facts.ht_home}–${facts.ht_away}` : null,
        facts.referee ? `referee ${facts.referee}` : null,
        facts.venue ? facts.venue : null,
        facts.first_goal_minute !== null ? `first goal ${facts.first_goal_minute}' (${facts.first_goal_side})` : null,
        `status ${facts.status}`,
      ].filter(Boolean).join(' · ')
    : '';

  const eventRows = eventList.map((event) => `
    <tr>
      <td class="mono">${event.minute}'</td>
      <td>${esc(event.type)}</td>
      <td>${esc(event.side)}</td>
      <td>${esc(event.player_name || '—')}</td>
      <td>${esc(event.assist_name || '—')}</td>
      <td class="mono">${event.score_home === null || event.score_away === null ? '—' : `${event.score_home}–${event.score_away}`}</td>
    </tr>`).join('');

  const oddsRows = odds.map((row) => `
    <tr>
      <td>${esc(row.source)}</td>
      <td>${esc(row.phase)}</td>
      <td class="mono">${dec(row.home)} / ${dec(row.draw)} / ${dec(row.away)}</td>
      <td class="mono">${row.margin === null ? '—' : dec(row.margin, 4)}</td>
      <td class="muted">${row.captured_at ? esc(String(row.captured_at).replace('T', ' ').slice(0, 16)) : ''}${row.captured_at_inferred ? ' (inferred)' : ''}</td>
    </tr>`).join('');

  const availRows = availability.map((row) => `
    <tr>
      <td>${esc(row.player_name || row.player_id)}</td>
      <td>${esc(row.status)}</td>
      <td>${esc(row.kind || '—')}</td>
      <td class="mono">${dec(row.confidence, 2)}</td>
      <td class="muted">${row.timestamp_inferred ? 'timestamp inferred' : 'reported'}</td>
    </tr>`).join('');

  const windowRows = playerWindows.slice(0, 12).map((row) => `
    <tr>
      <td>${esc(row.player_name || row.player_id)}</td>
      <td class="mono">${row.window_n}</td>
      <td class="mono">${row.starts}</td>
      <td class="mono">${dec(row.importance, 3)}</td>
      <td class="mono">${dec(row.reliability, 2)}</td>
      <td class="mono">${row.team_dependence === null ? '—' : dec(row.team_dependence, 2)}</td>
    </tr>`).join('');

  const teamRows = teamWindows.map((row) => `
    <tr>
      <td>${esc(row.team_name || (row.team_id === facts?.home_team_id ? record.home : record.away))}</td>
      <td class="mono">${row.played}</td>
      <td class="mono">${dec(row.ppg, 2)}</td>
      <td class="mono">${esc(row.form_string || '')}</td>
      <td class="mono">${row.rest_days === null ? '—' : row.rest_days}</td>
      <td class="mono">${row.opponent_strength_avg === null ? '—' : row.opponent_strength_avg}</td>
    </tr>`).join('');

  const replacementRows = replacements.map((row) => `
    <tr>
      <td>${esc(row.absent_name || row.absent_player)}</td>
      <td>${esc(row.replacement_name || '—')}</td>
      <td class="mono">${row.quality_delta === null ? '—' : dec(row.quality_delta, 3)}</td>
      <td class="mono">${row.role_changed ? 'yes' : 'no'}</td>
    </tr>`).join('');

  const teamNameOf = (side) => (side === 'home' ? record.home : side === 'away' ? record.away : 'match');
  const mechanismRows = mechanisms.map((row) => `
    <tr>
      <td><span class="mech-tag">${esc(String(row.tag).replace(/_/g, ' '))}</span></td>
      <td>${esc(teamNameOf(row.side))}</td>
      <td class="mono">${row.minute === null || row.minute === undefined ? '—' : `${row.minute}′`}</td>
      <td class="mono">${dec(row.weight, 2)}</td>
      <td>${esc(row.narrative || '')}${Array.isArray(row.evidence) && row.evidence.length ? `<ul class="mech-evidence">${row.evidence.map((line) => `<li>${esc(line)}</li>`).join('')}</ul>` : ''}</td>
    </tr>`).join('');

  const causalLine = causal?.pre_match
    ? (() => {
        const pre = causal.pre_match;
        const actual = causal.actual || {};
        const xg = (pair) => (pair && pair.home !== null && pair.away !== null ? `${dec(pair.home, 2)}–${dec(pair.away, 2)}` : '—');
        const effect = pre.effect
          ? ` With every rate multiplier switched off (same base rates): 1 ${roundPct(pre.neutral?.p1)}, X ${roundPct(pre.neutral?.pX)}, 2 ${roundPct(pre.neutral?.p2)}.`
          : '';
        return `<p class="hint">At kick-off the causal engine read <b>1 ${roundPct(pre.p1)} · X ${roundPct(pre.pX)} · 2 ${roundPct(pre.p2)}</b>.${esc(effect)} Stored halves: xG ${xg(actual.xg_first)} before half-time, ${xg(actual.xg_second)} after; box touches ${xg(actual.box_touches_first)} before half-time.</p>`;
      })()
    : '';
  const causalEdges = (causal?.pre_match?.edges || []).slice(0, 6).map((edge) => `
    <li><b>${esc(edge.label || '')}</b> <span class="muted">→ ${esc(edge.raises || '')} · weight ${dec(edge.weight, 2)}</span>
      ${(edge.evidence || []).length ? `<ul class="mech-evidence">${edge.evidence.filter(Boolean).map((line) => `<li>${esc(line)}</li>`).join('')}</ul>` : ''}
    </li>`).join('');

  return `
    <section class="dossier-section stagger-in">
      <h4>Causal mechanisms</h4>
      ${causalLine}
      ${causalEdges ? `<h5>Edges present at kick-off</h5><ul class="causal-edges">${causalEdges}</ul>` : ''}
      ${mechanismRows ? `<h5>Mechanism tags — proof, not narrative</h5><div class="table-scroll"><table class="mini"><thead><tr><th>Mechanism</th><th>Side</th><th>Minute</th><th>Weight</th><th>Evidence</th></tr></thead><tbody>${mechanismRows}</tbody></table></div>` : '<p class="muted">No mechanism tag yet for this match — re-process its date to write them.</p>'}
      <p class="hint">Each tag is written only when a stored row proves it (commentary text, a half-split stat, the availability snapshot, goals prevented, errors leading to a goal). The graph reads the same tags before the next kick-off.</p>
    </section>

    <section class="dossier-section">
      <h4>Stored intelligence layers</h4>
      <p class="hint">Read back from <span class="mono">match_facts</span>, <span class="mono">odds_snapshots</span>, <span class="mono">match_events</span>, <span class="mono">availability_snapshots</span>, <span class="mono">player_windows</span> and <span class="mono">team_windows</span> — not from the record blob.</p>
      ${facts ? `<p class="hint">${esc(factLine)}</p>` : ''}

      ${oddsRows ? `<h5>Odds snapshots (never a model feature)</h5><div class="table-scroll"><table class="mini"><thead><tr><th>Source</th><th>Phase</th><th>1 / X / 2</th><th>Margin</th><th>Captured</th></tr></thead><tbody>${oddsRows}</tbody></table></div>` : '<p class="muted">No odds snapshot rows for this match.</p>'}

      ${eventRows ? `<h5>Event timeline — ${eventList.length} row(s), reconciled to the final score</h5><div class="table-scroll"><table class="mini"><thead><tr><th>Min</th><th>Type</th><th>Side</th><th>Player</th><th>Assist</th><th>Score</th></tr></thead><tbody>${eventRows}</tbody></table></div>` : '<p class="muted">No event rows stored for this match.</p>'}

      ${availRows ? `<h5>Availability snapshot — known at kick-off only</h5><div class="table-scroll"><table class="mini"><thead><tr><th>Player</th><th>Status</th><th>Kind</th><th>Confidence</th><th>Timestamp</th></tr></thead><tbody>${availRows}</tbody></table></div>` : '<p class="muted">No availability snapshot rows for this match.</p>'}

      ${windowRows ? `<h5>Player 19-match windows — highest importance first</h5><div class="table-scroll"><table class="mini"><thead><tr><th>Player</th><th>Window</th><th>Starts</th><th>Importance</th><th>Reliability</th><th>Dependence</th></tr></thead><tbody>${windowRows}</tbody></table></div><p class="hint">Window is the number of prior matches with stored minutes; reliability falls as that gap grows, so a thin history is visible rather than hidden.</p>` : '<p class="muted">No player window rows: this match has no stored line-up, and the window is built from players who actually played.</p>'}

      ${teamRows ? `<h5>Team form windows — last 19, recomputed from the corpus at kick-off</h5><div class="table-scroll"><table class="mini"><thead><tr><th>Team</th><th>Played</th><th>PPG</th><th>Form</th><th>Rest</th><th>Avg opp. Elo</th></tr></thead><tbody>${teamRows}</tbody></table></div><p class="hint">${esc(stored.teamWindowsNote || '')} A window that held one match when the row was written is not one match now.</p>` : ''}

      ${replacementRows ? `<h5>Replacement quality</h5><div class="table-scroll"><table class="mini"><thead><tr><th>Absent</th><th>Replacement</th><th>Quality delta</th><th>Role changed</th></tr></thead><tbody>${replacementRows}</tbody></table></div>` : ''}

      <p class="hint">${playerStats.length} player match row(s) · ${(stored.state || []).length} match-state row(s) · ${(stored.style || []).length} style row(s).</p>
    </section>`;
}

function renderLineup(lineup, teamName) {
  if (!lineup) return '';
  return `
    <div class="lineup">
      <h5>${esc(teamName)} — ${esc(lineup.formation || 'XI')} <span class="muted">(${esc(lineup.source || 'n/a')})</span></h5>
      <div class="lineup-chips">${(lineup.starters || []).map((player) => `
        <span class="chip" title="${esc(player.position || '')}${player.rating ? ` · rating ${player.rating}` : ''}">
          ${player.jersey ? `<b>${esc(player.jersey)}</b> ` : ''}${esc(player.name)}${player.goals ? ` ⚽${player.goals}` : ''}${player.assists ? ` 🅰${player.assists}` : ''}${player.rating ? ` <span class="muted">${dec(player.rating, 1)}</span>` : ''}
        </span>`).join('')}</div>
    </div>`;
}

function renderCoverage(coverage) {
  if (!coverage) return '';
  const tone = (status) => status === 'ok' ? 'done' : status === 'unavailable' ? 'pending' : status === 'partial' ? 'partial' : status === 'unknown' ? 'pending' : 'error';
  const rows = Object.entries(coverage).map(([key, value]) => {
    const note = value.reason || (value.missing?.length ? `missing: ${value.missing.join(', ')}` : '');
    return `<tr><td>${esc(key)}</td><td><span class="job-status job-${tone(value.status)}">${esc(value.status)}</span></td><td class="muted">${esc(note)}</td></tr>`;
  }).join('');
  return `<h5>Source coverage for this record</h5><div class="table-scroll"><table class="mini"><thead><tr><th>Source</th><th>Status</th><th>Note</th></tr></thead><tbody>${rows}</tbody></table></div>`;
}

function renderStatsStages(stages) {
  if (!stages?.length) return '';
  return stages.map((stage) => `
    <h5>${esc(stage.name)}</h5>
    <div class="table-scroll"><table class="mini"><thead><tr><th>Metric</th><th>Home</th><th>Away</th></tr></thead><tbody>
      ${(stage.groups || []).flatMap((group) => (group.stats || []).map((stat) => `<tr><td>${esc(stat.label)}</td><td class="mono">${esc(stat.home)}</td><td class="mono">${esc(stat.away)}</td></tr>`)).join('')}
    </tbody></table></div>`).join('');
}

/**
 * The Analysis read for a stored match: the same form windows, venue splits,
 * table positions and head-to-head the match page's Analysis tab shows, plus
 * the scoring timings the database now stores for every match.
 */
function renderStoredAnalysis(analysis, record) {
  if (!analysis) return '<p class="muted">No analysis read stored for this match.</p>';
  const scoring = analysis.scoring || {};
  const sideName = (side) => (side === 'home' ? record.home : side === 'away' ? record.away : '—');
  const buckets = (scoring.buckets || [])
    .map(
      (bucket) => `<div class="trait-card">
        <div class="trait-title">${esc(bucket.label)}</div>
        <div class="trait-line home"><span class="trait-bar"><b style="width:${Math.round((bucket.share || 0) * 100)}%"></b></span><span class="trait-value">${bucket.count}</span></div>
        <div class="trait-note">${((bucket.share || 0) * 100).toFixed(0)}% of goals</div>
      </div>`,
    )
    .join('');

  const firstRow = scoring.first_goal_minute
    ? `<b>${scoring.first_goal_minute}′</b> · ${esc(sideName(scoring.first_goal_side))} · opening goal in ${esc(scoring.first_goal_bucket || '—')}`
    : '<span class="muted">no opening goal stored</span>';
  const timingRows = [
    ['Result', `${esc(record.outcome === '1' ? 'Home win' : record.outcome === 'X' ? 'Draw' : record.outcome === '2' ? 'Away win' : '—')} · ${scoring.goals_home ?? record.homeScore ?? '?'}–${scoring.goals_away ?? record.awayScore ?? '?'}${record.extraTime?.score ? ` <span class="muted">(90 minutes; ${esc(record.extraTime.label || 'AET')} ${record.extraTime.score.home}–${record.extraTime.score.away})</span>` : ''}`],
    ['First goal', firstRow],
    ['Goal minutes', scoring.goal_minutes?.length ? scoring.goal_minutes.map((minute) => `${minute}′`).join(' · ') : '<span class="muted">no timeline stored</span>'],
    ['Goal sequence', esc(scoring.sequence || '—')],
    ['Half split', scoring.half_goals?.length ? `${scoring.half_goals[0]} before half-time · ${scoring.half_goals[1]} after` : '—'],
    ['Late goals', `${scoring.late_goals ?? 0} after 75′`],
    ['Average goal minute', Number.isFinite(analysis.goals?.meanMinute) ? `${analysis.goals.meanMinute}′` : '—'],
    ['Source', esc(scoring.source || '—')],
  ]
    .map(([label, value]) => `<tr><td>${esc(label)}</td><td>${value}</td></tr>`)
    .join('');

  const windowCell = (side) => {
    if (!side) return '—';
    return [5, 10, 20]
      .map((size) => {
        const row = side[size];
        if (!row) return '<span class="muted">—</span>';
        if (row.wins === null || row.wins === undefined) {
          return `last 5 ${esc(row.form || '—')} (${row.formPts ?? '—'} pts) · season ${row.goalsFor ?? '—'}-${row.goalsAgainst ?? '—'} · ${row.ppg === null || row.ppg === undefined ? '—' : Number(row.ppg).toFixed(2)} PPG${row.source ? ` <span class="muted">· ${esc(row.source)}</span>` : ''}`;
        }
        return `${row.wins}W ${row.draws}D ${row.losses}L · ${row.goalsFor}-${row.goalsAgainst} · ${row.ppg === null || row.ppg === undefined ? '—' : Number(row.ppg).toFixed(2)} PPG · ${esc(row.form || '')}`;
      })
      .map((text, index) => `<div><span class="muted">last ${[5, 10, 20][index]}:</span> ${text}</div>`)
      .join('');
  };

  const tableCell = (side) => (side?.pos ? `#${side.pos}` : '<span class="muted">unranked</span>');
  const h2h = analysis.h2h;
  const h2hLine = h2h?.mp
    ? `${h2h.mp} earlier meeting(s) — ${esc(record.home)} ${h2h.homeWins}W, ${h2h.draws}D, ${esc(record.away)} ${h2h.awayWins}W`
    : '<span class="muted">no earlier meeting in the stored history</span>';

  return `
    <p class="hint">Stored at processing time, so this is the same read the <b>Analysis</b> tab shows for a live fixture — form, venue, table and head-to-head rebuilt from earlier results only, with the match itself excluded.</p>
    <h5>Scoring timings</h5>
    <div class="table-scroll"><table class="mini"><tbody>${timingRows}</tbody></table></div>
    ${buckets ? `<div class="trait-grid">${buckets}</div>` : ''}
    <h5>Form windows before kick-off</h5>
    <div class="table-scroll"><table class="mini">
      <thead><tr><th>Window</th><th>${esc(record.home)}</th><th>${esc(record.away)}</th></tr></thead>
      <tbody>
        <tr><td>Points &amp; goals</td><td class="mono">${windowCell(analysis.form?.home)}</td><td class="mono">${windowCell(analysis.form?.away)}</td></tr>
        <tr><td>Table position</td><td class="mono">${tableCell(analysis.table?.home)}</td><td class="mono">${tableCell(analysis.table?.away)}</td></tr>
        <tr><td>Points · PPG</td><td class="mono">${analysis.table?.home?.pts ?? '—'} · ${analysis.table?.home?.ppg === null || analysis.table?.home?.ppg === undefined ? '—' : Number(analysis.table.home.ppg).toFixed(2)}</td><td class="mono">${analysis.table?.away?.pts ?? '—'} · ${analysis.table?.away?.ppg === null || analysis.table?.away?.ppg === undefined ? '—' : Number(analysis.table.away.ppg).toFixed(2)}</td></tr>
        <tr><td>Venue split</td><td class="mono">${esc(analysis.venue?.home || '—')}</td><td class="mono">${esc(analysis.venue?.away || '—')}</td></tr>
        <tr><td>Rest days</td><td class="mono">${analysis.rest?.home ?? '—'}</td><td class="mono">${analysis.rest?.away ?? '—'}</td></tr>
      </tbody>
    </table></div>
    <p class="hint">Head-to-head: ${h2hLine}</p>`;
}

function renderProcessDetail(record) {
  const r = record;
  const best = r.best1x2;
  const bestText = best
    ? `1: ${dec(best['1']?.value)} · X: ${dec(best.X?.value)} · 2: ${dec(best['2']?.value)}`
    : '–';
  const stats = (r.matchStats || []).map((m) => `<tr><td>${esc(m.label)}</td><td class="mono">${nice(m.home)}</td><td class="mono">${nice(m.away)}</td></tr>`).join('');
  const cards = (r.matchEvents?.cards || []).map((card) => `<li><span class="tl-min">${esc(card.minute)}</span> <span class="avail avail-${card.color === 'red' ? 'out' : 'doubt'}">${esc(card.color)}</span> ${esc(card.player)} <span class="muted">${esc(card.side === '1' ? r.home : r.away)}${card.reason ? ` — ${esc(card.reason)}` : ''}</span></li>`).join('');
  const commentary = (r.matchEvents?.commentary || []).map((row) => `<li><span class="tl-min">${esc(row.minute)}</span> ${esc(row.text)}</li>`).join('');

  return `
    <div class="db-detail-card">
      <div class="db-detail-head">
        <b>${esc(r.home)} ${r.homeScore ?? '?'} – ${r.awayScore ?? '?'} ${esc(r.away)}</b>
        <span class="outcome o-${esc(r.outcome || 'none')}">${esc(outcomeLabel(r.outcome))}</span>
      </div>
      <div class="db-detail-meta">${esc(r.date)} · ${esc(r.league || '')} · ${esc(r.country || '')} · ${esc(r.time || '')} · ${esc(r.status || '')}${r.venue ? ` · ${esc(r.venue)}` : ''}${r.referee ? ` · Ref: ${esc(r.referee)}` : ''}${r.lineups?.home?.formation || r.lineups?.away?.formation ? ` · ${esc(r.lineups?.home?.formation || '?')} vs ${esc(r.lineups?.away?.formation || '?')}` : ''}</div>

      <section class="dossier-section" id="db-sim-pred">
        <h4>Simulation prediction</h4>
        <p class="hint" id="db-sim-note">Replaying this fixture until the answer settles…</p>
        <div id="db-sim-body"></div>
      </section>

      <section class="dossier-section">
        <h4>Why this result happened</h4>
        ${renderExplanation(r.explanation)}
      </section>

      <section class="dossier-section">
        <h4>Pre-kickoff state the result was produced against</h4>
        ${renderDerived(r.features, r)}
      </section>

      <section class="dossier-section">
        <h4>What happened — goal timeline</h4>
        ${renderTimeline(r.matchEvents, r)}
      </section>

      <section class="dossier-section">
        <h4>Analysis — scoring timings, form and venue</h4>
        ${renderStoredAnalysis(r.analysis, r)}
      </section>

      <section class="dossier-section">
        <h4>Closing odds — every stored market</h4>
        <p class="hint">Best 1X2 prices: <span class="mono">${esc(bestText)}</span></p>
        ${renderMarkets(r)}
      </section>

      <section class="dossier-section">
        <h4>Before kick-off — form, averages and players</h4>
        <p class="hint">Built only from matches played before this fixture; the match itself is removed from every figure.</p>
        ${r.preMatch ? `${renderTeamProfile(r.preMatch.home, r.home)}${renderTeamProfile(r.preMatch.away, r.away)}` : '<p class="muted">No pre-match profile stored for this record.</p>'}
      </section>

      ${(r.lineups?.home || r.lineups?.away) ? `<section class="dossier-section"><h4>Line-ups</h4>${renderLineup(r.lineups.home, r.home)}${renderLineup(r.lineups.away, r.away)}</section>` : ''}

      ${renderPlayerLayer(r)}

      <section class="dossier-section">
        <h4>In-match team stats</h4>
        ${stats ? `<div class="table-scroll"><table class="mini"><thead><tr><th>Metric</th><th>${esc(r.home)}</th><th>${esc(r.away)}</th></tr></thead><tbody>${stats}</tbody></table></div>` : '<p class="muted">No StatsHub team stats saved for this match.</p>'}
        ${renderStatsStages(r.matchEvents?.statsStages)}
      </section>

      ${cards ? `<section class="dossier-section"><h4>Cards</h4><ul class="tl">${cards}</ul></section>` : ''}
      ${commentary ? `<section class="dossier-section"><h4>Key commentary</h4><ul class="tl">${commentary}</ul></section>` : ''}

      <section class="dossier-section">
        <h4>Head-to-head, table and sources</h4>
        <div class="db-detail-grid">
          <div><h5>Head-to-head</h5><p>${r.h2h ? `${r.h2h.wins}W · ${r.h2h.draws}D · ${r.h2h.losses}L (${r.h2h.totalMeetings || r.h2h.total || 0} meetings)` : '–'}</p></div>
          <div><h5>Standings before match</h5><p>${esc(fmtStandings(r))}</p><p class="muted">Home form: ${esc((r.standings?.home?.form || []).join('') || '–')} · Away form: ${esc((r.standings?.away?.form || []).join('') || '–')}</p></div>
          <div><h5>Sources</h5><p class="muted">
            ${r.sources?.betexplorer ? `<a href="${esc(r.sources.betexplorer)}" target="_blank" rel="noopener noreferrer">BetExplorer</a>` : 'BetExplorer –'}
            · ${r.sources?.statshub ? `<a href="${esc(r.sources.statshub)}" target="_blank" rel="noopener noreferrer">StatsHub</a>` : 'StatsHub –'}
            · ${r.sources?.soccerway ? `<a href="${esc(r.sources.soccerway)}" target="_blank" rel="noopener noreferrer">Soccerway</a>` : 'Soccerway –'}</p>
            <p class="muted">Saved: ${esc(r.processedAt)}</p></div>
        </div>
        ${renderCoverage(r.coverage)}
      </section>
      ${renderStoredLayers(r.stored, r)}
      <button type="button" class="btn small" id="db-detail-close">Close</button>
    </div>`;
}

/*
 * The same prediction the match page shows, run from the stored fixture. The
 * engine call and the tile markup are the ones in detail.js, so the Database
 * tab cannot drift from the match page.
 */
let dbSimToken = 0;

async function loadDbSimPrediction(record) {
  const body = document.getElementById('db-sim-body');
  const note = document.getElementById('db-sim-note');
  if (!body) return;
  const recordKey = String(record.key || '');
  const url = recordKey.split('|')[1] || '';
  if (!url || !record.home || !record.away) {
    if (note) note.textContent = 'No fixture key for this record.';
    body.innerHTML = '<p class="muted">This record has no BetExplorer fixture to replay.</p>';
    return;
  }

  const token = (dbSimToken += 1);
  body.innerHTML = '<p class="muted">Playing full matches off-screen, then reading the 1X2, both teams to score, the 2.5-goal line, corners, cards and the top three scorelines…</p>';
  if (note) note.textContent = 'Simulating…';

  try {
    const res = await fetch('/api/match/sim/adaptive', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        home: record.home,
        away: record.away,
        statshubId: record.statshubId || null,
        fixture: {
          home: record.home,
          away: record.away,
          date: record.date || '',
          time: record.time || '',
          league: record.league || '',
          key: recordKey,
        },
      }),
    });
    const payload = await res.json().catch(() => null);
    if (token !== dbSimToken) return;
    if (!res.ok) throw new Error(payload?.error || `HTTP ${res.status}`);
    const feed = payload.feed;
    const feedText = !feed
      ? ''
      : feed.live
        ? ' Inputs were fetched from StatsHub for this run, not read from the stored database.'
        : ` StatsHub did not supply fresh data, so the stored record was used${feed.reason ? ` (${feed.reason})` : ''}.`;
    const leader = (payload.outcomes || []).find((row) => row.key === payload.pick.outcome);
    const band =
      leader && Number.isFinite(leader.moE)
        ? ` (the replays gave ${simPct(leader.p)} ± ${(leader.moE * 100).toFixed(1)} at 95%)`
        : '';
    const settledText =
      Number.isFinite(payload.settledAt) && payload.settledAt < payload.runs
        ? ` The pick and top three have not changed since replay ${payload.settledAt}.`
        : '';
    const seedText = payload.feed?.seed
      ? ` Seed ${payload.feed.seed}: the same inputs replay these same ${payload.runs} matches.`
      : '';
    body.innerHTML = `${simPredictionTiles(payload)}
      <p class="hint">${esc(payload.pick.label)} — ${simPct(payload.pick.p)} pooled${band}. ${payload.runs} replays, ${Number(payload.meanGoals).toFixed(2)} goals per replay; ${
        payload.stopReason === 'budget'
          ? 'the budget ran out before the answer settled.'
          : 'the answer stopped moving and the engine stopped there.'
      }${settledText} Pooled from the simulation, an independent goal model and the earlier checks — never ranked by how often a score came up.${simMarketText(payload)}${feedText}${seedText}</p>`;
    if (note) note.textContent = `${payload.runs} replays · engine-chosen`;
  } catch (error) {
    if (token !== dbSimToken) return;
    if (note) note.textContent = 'Unavailable';
    body.innerHTML = `<p class="muted">No simulation prediction for this fixture — ${esc(
      error.message || 'the simulation failed.',
    )}</p>`;
  }
}

const DELETE_PHRASE = { one: 'DELETE', all: 'DELETE ALL' };

/** Deleting is irreversible, so the user must type the exact phrase. */
function openDeleteConfirm({ scope, keys = [], label = '' }) {
  if (!dbConfirmEl) return;
  const phrase = DELETE_PHRASE[scope];
  dbConfirmEl.innerHTML = `
    <div class="danger-panel">
      <div class="danger-head">
        <b>${scope === 'all' ? `Delete all ${dbLastTotal} stored matches?` : `Delete ${esc(label)}?`}</b>
        <span class="danger-tag">Destructive</span>
      </div>
      <p class="hint">${scope === 'all'
        ? 'This removes every saved match plus all derived features, predictions and ratings, the feature matrix and the trained model artifact. The empty schema is recreated immediately. It cannot be undone.'
        : 'This removes this match from the database. It cannot be undone.'}</p>
      <label class="field danger-field"><span>Type <code>${phrase}</code> to confirm</span><input id="db-confirm-input" type="text" autocomplete="off" spellcheck="false" /></label>
      <div class="danger-actions">
        <button type="button" class="btn small danger" id="db-confirm-go" disabled>${scope === 'all' ? 'Delete all matches' : 'Delete match'}</button>
        <button type="button" class="btn small" id="db-confirm-cancel">Cancel</button>
        <span class="hint" id="db-confirm-msg"></span>
      </div>
    </div>`;

  const input = document.getElementById('db-confirm-input');
  const go = document.getElementById('db-confirm-go');
  input.addEventListener('input', () => {
    go.disabled = input.value.trim() !== phrase;
  });
  document.getElementById('db-confirm-cancel').addEventListener('click', () => { dbConfirmEl.innerHTML = ''; });
  go.addEventListener('click', async () => {
    if (input.value.trim() !== phrase) return;
    go.disabled = true;
    go.textContent = scope === 'all' ? 'Resetting…' : 'Deleting…';
    const msg = document.getElementById('db-confirm-msg');
    try {
      const res = await fetch('/api/database', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(scope === 'all' ? { all: true, confirm: phrase } : { keys, confirm: phrase }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Delete failed');
      dbConfirmEl.innerHTML = `<p class="ok">${scope === 'all' ? 'Database reset' : `Deleted ${data.deleted} record${data.deleted === 1 ? '' : 's'}`} — ${data.remaining} left in the database.</p>`;
      dbDetailEl.innerHTML = '';
      loadDatabase();
      loadProcessedDates();
      refreshProcessDbState();
    } catch (err) {
      msg.textContent = err.message;
      go.disabled = false;
      go.textContent = scope === 'all' ? 'Delete all matches' : 'Delete match';
    }
  });
  input.focus();
}

dbDeleteAllBtn?.addEventListener('click', () => openDeleteConfirm({ scope: 'all' }));

dbRowsEl?.addEventListener('click', async (e) => {
  const del = e.target.closest('[data-delete-key]');
  if (del) {
    openDeleteConfirm({ scope: 'one', keys: [del.dataset.deleteKey], label: del.dataset.deleteLabel });
    return;
  }
  const btn = e.target.closest('[data-key]');
  if (!btn) return;
  const key = btn.dataset.key;
  dbDetailEl.innerHTML = '<p class="muted" style="padding:12px">Loading…</p>';
  try {
    const res = await fetch(`/api/database/match?key=${encodeURIComponent(key)}`);
    const record = await res.json();
    if (!res.ok) throw new Error(record.error || 'Record not found');
    dbDetailEl.innerHTML = renderProcessDetail(record);
    dbDetailEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    loadDbSimPrediction(record);
    document.getElementById('db-detail-close')?.addEventListener('click', () => { dbDetailEl.innerHTML = ''; });
  } catch (err) {
    dbDetailEl.innerHTML = `<p class="err">Could not load record: ${esc(err.message)}</p>`;
  }
});

document.getElementById('db-refresh')?.addEventListener('click', loadDatabase);
dbDateEl?.addEventListener('change', loadDatabase);
dbOutcomeEl?.addEventListener('change', loadDatabase);
dbQEl?.addEventListener('input', () => { clearTimeout(dbQEl._t); dbQEl._t = setTimeout(loadDatabase, 350); });

/* A run keeps going server-side, so restore it on load instead of showing nothing. */
resumeProcessJob();

/* ---------- player-level layer: XI, bench, absences, rotation ---------- */

function fmtPct(value) {
  return Number.isFinite(value) ? `${(value * 100).toFixed(1)}%` : '—';
}

function isoDay(iso) {
  if (!iso) return '—';
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? String(iso) : date.toISOString().replace('T', ' ').slice(0, 16) + 'Z';
}

function playerNames(players) {
  return (players || []).map((p) => esc(p.name || '')).join(', ');
}

/**
 * Everything here is the as-of-kickoff picture: the XI that actually started,
 * who was benched, who was unavailable, and the derived rotation load. Each
 * block states where it came from and when it was true.
 */
function renderPlayerLayer(record) {
  const lineup = record.lineup;
  const features = record.lineupFeatures;
  const predictions = Array.isArray(record.predictions)
    ? record.predictions
    : record.prediction
      ? [record.prediction]
      : [];
  if (!lineup && !features && !predictions.length) return '';

  const provenance = lineup
    ? `<p class="hint">Source: <a href="${esc(lineup.sourceUrl || '#')}" target="_blank" rel="noreferrer">${esc(
        lineup.source || 'unknown',
      )}</a> · as of ${esc(isoDay(lineup.asOf))} · ${esc(lineup.lineupType || 'unconfirmed')} line-up · fetched ${esc(
        isoDay(lineup.fetchedAt),
      )}</p>`
    : '<p class="hint">No line-up document stored for this match; only derived features are available.</p>';

  const side = (label, starters, subs, unavailable, formation, coach, derived) => `
      <div class="db-detail-grid">
        <div>
          <h4>${esc(label)} XI${formation ? ` · ${esc(formation)}` : ''}${coach ? ` · ${esc(coach)}` : ''}</h4>
          <p class="muted">${starters.length ? playerNames(starters) : 'Not stored'}</p>
          <p class="muted">Bench (${subs.length}): ${subs.length ? playerNames(subs) : '—'}</p>
          ${
            unavailable.length
              ? `<p class="muted">Unavailable: ${unavailable
                  .map((p) => `${esc(p.name)}${p.type ? ` (${esc(p.type)}${p.expectedReturn ? `, ${esc(p.expectedReturn)}` : ''})` : ''}`)
                  .join('; ')}</p>`
              : '<p class="muted">No absences listed.</p>'
          }
          <p class="muted">Continuity ${fmtPct(derived?.continuity)} · changes ${derived?.changes ?? '—'} · starts in last 14 days ${derived?.starts14 ?? '—'} · XI strength ${Number.isFinite(derived?.strength) ? derived.strength.toFixed(2) : '—'}</p>
        </div>
      </div>`;

  const derivedBlock = features
    ? `<p class="hint">Derived as of ${esc(isoDay(features.asOf))} from matches played before kickoff only. XI strength is shrunk points-per-start of the players who actually started.</p>
       ${side(record.home, lineup?.homeStarters || [], lineup?.homeSubs || [], lineup?.homeUnavailable || [], lineup?.homeFormation, lineup?.homeCoach, features.home)}
       ${side(record.away, lineup?.awayStarters || [], lineup?.awaySubs || [], lineup?.awayUnavailable || [], lineup?.awayFormation, lineup?.awayCoach, features.away)}`
    : side(record.home, lineup?.homeStarters || [], lineup?.homeSubs || [], lineup?.homeUnavailable || [], lineup?.homeFormation, lineup?.homeCoach, null) +
      side(record.away, lineup?.awayStarters || [], lineup?.awaySubs || [], lineup?.awayUnavailable || [], lineup?.awayFormation, lineup?.awayCoach, null);

  const predictionBlock = predictions.length
    ? `<div class="db-detail-grid">
        <div>
          <h4>Model says</h4>
          ${predictions
            .map(
              (p) => `<p class="muted"><strong>${esc(p.model)}</strong> — home win ${fmtPct(p.p1)} · draw ${fmtPct(p.pX)} · away win ${fmtPct(
                p.p2,
              )}${
                Number.isFinite(p.market1)
                  ? ` &nbsp;|&nbsp; close ${fmtPct(p.market1)} / ${fmtPct(p.marketX)} / ${fmtPct(p.market2)}`
                  : ' &nbsp;|&nbsp; no Pinnacle close stored'
              }<br><span class="muted">trained on ${Number(p.trained_rows).toLocaleString()} matches before ${esc(
                p.trained_until,
              )} · run ${esc(isoDay(p.created_at))}</span></p>`,
            )
            .join('')}
          <p class="muted">Verdict: rows are stored probabilities, not edge. The deep RL model and Model 1 behind them are on the match's <b>Prediction</b> tab.</p>
        </div>
      </div>`
    : '<p class="muted">No model prediction stored for this match.</p>';

  return `
      <section class="dossier-section">
        <h4>Player-level state — actual XI, bench, absences, rotation</h4>
        ${provenance}
        ${derivedBlock}
        ${predictionBlock}
      </section>`;
}
