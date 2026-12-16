'use strict';

// Scoped so nothing here can collide with globals owned by other page scripts.
(() => {
/**
 * FOOTBALL DNA — the date slip.
 *
 * Pick a date, press Investigate. Every stored fixture on that date is read in
 * three layers — what the sides have actually done, what the plan projects, and
 * whether the chances get taken — and the answer is the slip: one selection per
 * match, with the execution reason that earned it. A fixture that clears nothing
 * is counted, never listed.
 */

const dnaDateEl = document.getElementById('dna-date');
const dnaInvestigateBtn = document.getElementById('dna-investigate');
const dnaPrevBtn = document.getElementById('dna-prev');
const dnaNextBtn = document.getElementById('dna-next');
const dnaRecordBtn = document.getElementById('dna-record');
const dnaReportEl = document.getElementById('dna-report');
const dnaStandardEl = document.getElementById('dna-standard');
const dnaLedgerEl = document.getElementById('dna-ledger');
const dnaMatchSelect = document.getElementById('dna-match-select');
const dnaMatchRun = document.getElementById('dna-match-run');
const dnaMatchOut = document.getElementById('dna-match-out');

// ---------------------------------------------------- match DNA (3 pillars)
//
// One fixture, read in the three pillars the engine is built on. Each pillar
// lists the measured sentences that produced it, and the verdict says plainly
// whether the outcome can execute the plan and why.
let dnaMatchList = [];
let dnaMatchSeq = 0;

const two = (v) => (v === null || v === undefined || !Number.isFinite(Number(v)) ? '—' : Number(v).toFixed(2));
const CALL_STATUS = {
  executable: 'Executable call',
  lean: 'Lean — no graded pick',
  abstain: 'Abstain — no confirmed outcome',
};

function pillarBlock(p) {
  if (!p) return '';
  const reasons = (p.reasons || []).filter(Boolean).map((r) => `<li>${dnaEsc(r)}</li>`).join('');
  return `<article class="dna-pillar">
    <h3>${dnaEsc(p.title)}</h3>
    <p class="dna-pillar-summary">${dnaEsc(p.summary)}</p>
    <ul class="dna-pillar-reasons">${reasons}</ul>
  </article>`;
}

function renderMatchDna(data) {
  if (!dnaMatchOut) return;
  const m = data.match || {};
  const v = data.verdict || {};
  const status = v.callStatus || 'abstain';
  const ex = v.execution || {};
  const call = v.call
    ? `<p class="dna-pillar-call">Call: <b>${dnaEsc(v.call.marketLabel)} — ${dnaEsc(v.call.label)}</b> · execution ${two(v.call.executionScore)} against a gate of ${two(v.call.executionGate)}</p>`
    : '';
  const outcome = `<p class="dna-pillar-call">Plan's outcome: <b>${dnaEsc(v.projectedOutcome || '—')}</b> at ${dnaPct(v.projectedProbability)} · execution for that outcome ${two(ex.score)} (gate ${two(ex.gate)})</p>`;
  const played = m.result
    ? `<p class="dna-note">Played: ${dnaEsc(m.home)} ${dnaEsc(m.result)} ${dnaEsc(m.away)}${data.reality?.expectationMet != null ? ` · the plan's outcome ${data.reality.expectationMet ? 'landed' : 'did not land'}` : ''}.</p>`
    : '';
  const claims = (v.conclusions || [])
    .map((c) => `<li><b>${dnaEsc(c.marketLabel)} — ${dnaEsc(c.selection)}</b>: held ${dnaPct(c.evidence?.hitRate)} of ${Number(c.evidence?.pastMatches) || 0} earlier matches (guessing ${dnaPct(c.evidence?.baselineRate)}, worst case ${dnaPct(c.evidence?.wilsonLower)}); execution ${two(c.execution?.score)}.</li>`)
    .join('');
  const pillars = data.pillars || {};
  dnaMatchOut.innerHTML = `
    <section class="card dna-card dna-pillars-card">
      <p class="dna-kicker">Match DNA · ${dnaEsc(m.date || data.date || '')}${m.league ? ` · ${dnaEsc(m.league)}` : ''}</p>
      <header class="dna-pillars-head">
        <h2 class="dna-verdict">${dnaEsc(m.home || 'Home')} <span class="dna-vs">v</span> ${dnaEsc(m.away || 'Away')}</h2>
        <span class="dna-call-status is-${dnaEsc(status)}">${dnaEsc(CALL_STATUS[status] || status)}</span>
      </header>
      <div class="dna-call-block">
        <p class="dna-call-headline">${dnaEsc(v.headline || '')}</p>
        ${call}
        ${outcome}
        <p class="dna-verdict-reason">${dnaEsc(v.reason || '')}</p>
        ${played}
        ${claims ? `<p class="dna-models-title">Graded claims confirmed for this match</p><ul class="dna-pillar-reasons">${claims}</ul>` : ''}
      </div>
      <div class="dna-pillar-grid">
        ${pillarBlock(pillars.history)}
        ${pillarBlock(pillars.tactical)}
        ${pillarBlock(pillars.execution)}
      </div>
      <p class="dna-note">Historical performances set the prior, tactical expectations project each plan against the opponent it will face, and reality execution checks whether that side's measured finishing and the opponent's measured weakness actually turn the plan into goals. No price, odds or win-rate ranking is read.</p>
    </section>`;
  dnaMatchOut.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

async function runMatchDna(fixture) {
  if (!fixture || !dnaMatchOut) return;
  const seq = (dnaMatchSeq += 1);
  if (dnaMatchRun) dnaMatchRun.disabled = true;
  dnaMatchOut.innerHTML = `<section class="card dna-card"><p class="dna-kicker">Match DNA · ${dnaEsc(fixture.home)} v ${dnaEsc(fixture.away)}</p><p class="hint">Reading the three pillars for this match…</p></section>`;
  try {
    const data = await dnaJson(`/api/dna/investigate?key=${encodeURIComponent(fixture.key)}`, 'Could not read this match.');
    if (seq !== dnaMatchSeq) return;
    renderMatchDna(data);
  } catch (error) {
    if (seq !== dnaMatchSeq) return;
    dnaMatchOut.innerHTML = `<section class="card dna-card"><p class="dna-kicker">Match DNA</p><p class="err">${dnaEsc(error.message)}</p></section>`;
  } finally {
    if (dnaMatchRun) dnaMatchRun.disabled = false;
  }
}

async function loadDnaFixtures(date, auto = true) {
  if (!dnaMatchSelect) return;
  dnaMatchList = [];
  dnaMatchSelect.disabled = true;
  dnaMatchSelect.innerHTML = '<option value="">Loading matches…</option>';
  try {
    const data = await dnaJson(`/api/dna/fixtures?date=${encodeURIComponent(date)}`, 'Could not list the matches for this date.');
    const list = data.fixtures || [];
    if (!list.length) {
      dnaMatchSelect.innerHTML = '<option value="">No stored fixtures on this date</option>';
      if (dnaMatchOut) {
        dnaMatchOut.innerHTML = `<section class="card dna-card"><p class="dna-kicker">Match DNA · ${dnaEsc(date)}</p><p class="dna-note">No fixture is stored for this date. Store the date in the Process tab first; the engine will not invent a match.</p></section>`;
      }
      return;
    }
    dnaMatchList = list;
    dnaMatchSelect.innerHTML = list
      .map((f, i) => `<option value="${i}">${dnaEsc(`${f.time ? `${f.time} · ` : ''}${f.home} v ${f.away}${f.result ? ` · ${f.result}` : ''}`)}</option>`)
      .join('');
    dnaMatchSelect.disabled = false;
    if (auto) runMatchDna(list[0]);
  } catch (error) {
    dnaMatchSelect.innerHTML = '<option value="">Could not load matches</option>';
    if (dnaMatchOut) {
      dnaMatchOut.innerHTML = `<section class="card dna-card"><p class="dna-kicker">Match DNA</p><p class="err">${dnaEsc(error.message)}</p></section>`;
    }
  }
}

function runSelectedMatch() {
  if (!dnaMatchSelect || !dnaMatchList.length) return;
  const idx = Number(dnaMatchSelect.value);
  if (!Number.isInteger(idx) || !dnaMatchList[idx]) return;
  runMatchDna(dnaMatchList[idx]);
}

dnaMatchSelect?.addEventListener('change', runSelectedMatch);
dnaMatchRun?.addEventListener('click', () => {
  if (!dnaDateEl.value) {
    dnaOpenCalendar();
    dnaDateBtn?.focus();
    return;
  }
  if (!dnaMatchList.length) loadDnaFixtures(dnaDateEl.value);
  else runSelectedMatch();
});

const dnaEsc = (value) =>
  String(value === null || value === undefined ? '' : value).replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[ch]));

/**
 * Ask the server for data.
 *
 * A server restart, or a slow first pass, can make the proxy send a web page
 * instead of data. The old code called res.json() on that page and printed
 * "Unexpected token '<'", which tells the reader nothing. This reads the body
 * as text and turns a page into one plain sentence. A page or a dropped
 * connection is tried once more before it is reported.
 */
async function dnaJson(url, fallback = 'The server did not answer with data.', tries = 2) {
  let note = fallback;
  for (let attempt = 0; attempt < tries; attempt += 1) {
    if (attempt > 0) await new Promise((done) => setTimeout(done, 2500));
    let res;
    try {
      res = await fetch(url, { cache: 'no-store' });
    } catch {
      note = 'The server could not be reached. It may be restarting.';
      continue;
    }
    const text = await res.text().catch(() => '');
    let data = null;
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
    if (data && typeof data === 'object') {
      if (!res.ok) throw new Error(data.error || `${fallback} (HTTP ${res.status}.)`);
      return data;
    }
    // A real answer with a small error code: no point in asking again.
    if (res.status >= 400 && res.status < 500) {
      throw new Error(`${fallback} The server said HTTP ${res.status}. Reload the page and try again.`);
    }
    note = `The server sent a web page instead of data (HTTP ${res.status}). It is probably restarting.`;
  }
  throw new Error(`${note} Try again in a moment.`);
}

const dnaPct = (v) => (v === null || v === undefined || !Number.isFinite(v) ? '—' : `${(v * 100).toFixed(1)}%`);
const one = (v) => (v === null || v === undefined || !Number.isFinite(v) ? '—' : Number(v).toFixed(1));

function dnaTodayKey() {
  const d = new Date();
  const pad = (v) => String(v).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// ---- date control + calendar ---------------------------------------------
// The native date input opened nothing on click in some browsers, so the date is
// a button that always opens the app's own calendar.
const dnaDateBtn = document.getElementById('dna-date-open');
const dnaDateLabel = document.getElementById('dna-date-label');
const dnaCalEl = document.getElementById('dna-cal');
const dnaCalGrid = document.getElementById('dna-cal-grid');
const dnaCalMonthEl = document.getElementById('dna-cal-month');
const dnaCalPrev = document.getElementById('dna-cal-prev');
const dnaCalNext = document.getElementById('dna-cal-next');
const dnaCalToday = document.getElementById('dna-cal-today');

const pad2 = (v) => String(v).padStart(2, '0');
const keyOfDate = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
function dateOfKey(key) {
  const [y, m, d] = String(key || '').split('-').map(Number);
  return new Date(y || 1970, (m || 1) - 1, d || 1, 12);
}

let calCursor = null;

function dnaDateText(key) {
  if (!key) return 'Choose a date';
  return dateOfKey(key).toLocaleDateString('en-GB', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });
}

function setDnaDate(key) {
  if (dnaDateEl) dnaDateEl.value = key || '';
  if (dnaDateLabel) dnaDateLabel.textContent = dnaDateText(key);
  syncNav();
}

function dnaRenderCalendar() {
  if (!dnaCalEl) return;
  const cursor = calCursor || dateOfKey(dnaDateEl.value || dnaTodayKey());
  const start = new Date(cursor.getFullYear(), cursor.getMonth(), 1, 12);
  if (dnaCalMonthEl) {
    dnaCalMonthEl.textContent = start.toLocaleDateString('en-GB', { month: 'long', year: 'numeric' });
  }
  const lead = (start.getDay() + 6) % 7;
  const days = new Date(start.getFullYear(), start.getMonth() + 1, 0).getDate();
  const selected = dnaDateEl.value;
  const today = dnaTodayKey();
  let markup = '';
  for (let i = 0; i < lead; i += 1) markup += '<span class="cal-blank"></span>';
  for (let day = 1; day <= days; day += 1) {
    const key = keyOfDate(new Date(start.getFullYear(), start.getMonth(), day, 12));
    const classes = ['cal-day'];
    if (key === selected) classes.push('is-selected');
    if (key === today) classes.push('is-today');
    markup += `<button class="${classes.join(' ')}" type="button" data-date="${key}" aria-label="${key}"${
      key === selected ? ' aria-current="date"' : ''
    }>${day}</button>`;
  }
  dnaCalGrid.innerHTML = markup;
}

function dnaOpenCalendar() {
  if (!dnaCalEl) return;
  calCursor = dateOfKey(dnaDateEl.value || dnaTodayKey());
  dnaRenderCalendar();
  dnaCalEl.hidden = false;
  dnaDateBtn?.setAttribute('aria-expanded', 'true');
}

function dnaCloseCalendar() {
  if (!dnaCalEl) return;
  dnaCalEl.hidden = true;
  dnaDateBtn?.setAttribute('aria-expanded', 'false');
}

function dnaShiftMonth(delta) {
  const cursor = calCursor || dateOfKey(dnaDateEl.value || dnaTodayKey());
  calCursor = new Date(cursor.getFullYear(), cursor.getMonth() + delta, 1, 12);
  dnaRenderCalendar();
}

let knownDates = [];

// A date button that cannot move is disabled rather than silently re-reading the
// same day, so the control never looks like it did something it did not.
function syncNav() {
  const current = dnaDateEl ? dnaDateEl.value : '';
  const hasEarlier = knownDates.some((d) => d < current);
  const hasLater = knownDates.some((d) => d > current);
  if (dnaPrevBtn) dnaPrevBtn.disabled = !hasEarlier;
  if (dnaNextBtn) dnaNextBtn.disabled = !hasLater;
}

async function loadDates() {
  try {
    const data = await dnaJson('/api/dna/dates', 'Could not list the stored dates.');
    const all = [...(data.upcoming || []), ...(data.settled || [])].map((d) => d.date).filter(Boolean);
    knownDates = [...new Set(all)].sort();
  } catch {
    knownDates = [];
  }
  syncNav();
}

function step(direction) {
  if (!knownDates.length) return false;
  const current = dnaDateEl.value;
  const list = knownDates;
  if (!current) {
    setDnaDate(list[list.length - 1]);
    return true;
  }
  if (direction > 0) {
    const next = list.find((d) => d > current);
    if (!next) return false;
    setDnaDate(next);
  } else {
    const prev = [...list].reverse().find((d) => d < current);
    if (!prev) return false;
    setDnaDate(prev);
  }
  return true;
}

function standardNote(standard) {
  if (!standard) return '';
  const edge = `${(standard.minEdge * 100).toFixed(0)}pp`;
  const lift = `${(standard.minLift * 100).toFixed(0)}%`;
  const gate = standard.executionGate;
  const floor = `${((standard.minClaimLower ?? 0.7) * 100).toFixed(0)}%`;
  return `<p class="dna-standard-note">A pick needs a claim that beat guessing by ${dnaEsc(edge)} and ${dnaEsc(lift)} of the
    headroom on ${dnaEsc(standard.minSupport)}+ earlier matches, survived the held-out fifth, kept a worst-case hit rate of
    ${dnaEsc(floor)} or better on those matches, and an execution reading of ${dnaEsc(gate)} or better. Nothing else reaches
    the slip.</p>`;
}

// The projection is a goal count for each side, not just "someone scores" — a
// slip that cannot say 1.8 v 0.9 is not telling you anything you can price.
function goalsLine(pick) {
  const e = pick.expected;
  if (!e || !Number.isFinite(e.home) || !Number.isFinite(e.away)) return '';
  const total = Number.isFinite(e.total) ? e.total : e.home + e.away;
  const basis = e.basis === 'chances' ? 'from chances created' : 'from stored results';
  return `<p class="dna-slip-goals">Expected: <b>${dnaEsc(pick.home)} ${e.home.toFixed(1)} – ${e.away.toFixed(1)} ${dnaEsc(
    pick.away
  )}</b> <span>· ${total.toFixed(1)} goals in the match, ${dnaEsc(basis)}</span></p>`;
}

function pickCard(pick, index) {
  const reasons = (pick.execution?.reasons || []).filter(Boolean).join(' · ');
  const score = pick.score ? ` ${dnaEsc(pick.score)}` : '';
  const result =
    pick.result === 'won'
      ? `<span class="dna-slip-result won">WON${score}</span>`
      : pick.result === 'lost'
        ? `<span class="dna-slip-result lost">LOST${score}</span>`
        : '';
  const coverage = pick.layers?.history
    ? `Base: ${Number(pick.layers.history.homeMatches) || 0} + ${Number(pick.layers.history.awayMatches) || 0} stored matches before kickoff`
    : '';
  return `
    <li class="dna-slip-pick">
      <div class="dna-slip-head">
        <span class="dna-slip-sign">PICK — add this to your slip</span>
        ${result}
      </div>
      <p class="dna-slip-when">${index + 1}.${pick.time ? ` ${dnaEsc(pick.time)}` : ''}${
        pick.league ? ` · ${dnaEsc(pick.league)}` : ''
      }</p>
      <p class="dna-slip-match"><b>${dnaEsc(pick.home)}</b> <span>vs</span> <b>${dnaEsc(pick.away)}</b></p>
      <p class="dna-slip-call">${dnaEsc(pick.marketLabel)}: <b>${dnaEsc(pick.selectionLabel || pick.selection)}</b></p>
      ${goalsLine(pick)}
      ${reasons ? `<p class="dna-slip-reason">${dnaEsc(reasons)}</p>` : ''}
      <p class="dna-slip-evidence">Held ${dnaPct(pick.hitRate)} of ${Number(pick.pastMatches) || 0} earlier matches ·
        ${dnaPct(pick.baselineRate)} by guessing · worst case ${dnaPct(pick.wilsonLower)}</p>
      ${coverage ? `<p class="dna-slip-coverage">${dnaEsc(coverage)}</p>` : ''}
    </li>`;
}

function countsLine(counts) {
  if (!counts) return '';
  const parts = [];
  if (counts.noClaim) parts.push(`${counts.noClaim} without a graded claim`);
  if (counts.executionRejected) parts.push(`${counts.executionRejected} without execution support`);
  if (counts.belowCertainty) parts.push(`${counts.belowCertainty} below the measured certainty floor`);
  if (counts.noHistory) parts.push(`${counts.noHistory} without stored history`);
  if (counts.correlated) parts.push(`${counts.correlated} held back as repeats or surplus`);
  if (!parts.length) return `${counts.examined} fixture(s) examined · every one produced a pick.`;
  return `${counts.examined} fixture(s) examined · ${parts.join(' · ')}.`;
}

// The card is sized to be playable: ten to twenty selections a date. When a date
// is too thin to reach ten, the shortfall is stated rather than padded.
function targetLine(data) {
  const t = data.targets || { min: 10, max: 20 };
  const n = data.picks.length;
  if (n < t.min) {
    return `${n} pick${n === 1 ? '' : 's'} — below the ${t.min}–${t.max} target because only ${data.fixtures} fixture(s) were read and the rest could not clear the bar. Nothing is padded to reach a number.`;
  }
  if (n >= t.max) return `${n} picks — the ${t.max}-pick ceiling, so the weakest by execution support were dropped.`;
  return `${n} picks · target ${t.min}–${t.max} a date · ranked by execution support, then by past evidence.`;
}

function aggregateLine(data) {
  const a = data.aggregates || {};
  if (!data.picks.length) return '';
  return `${data.picks.length} pick${data.picks.length === 1 ? '' : 's'} for the slip ·
    expected ${one(a.expectedHits)} of ${data.picks.length} · guessing would return ${one(a.baselineHits)} ·
    mean edge ${a.meanLift === null ? '—' : `${(a.meanLift * 100).toFixed(0)}% of headroom`}`;
}

function copyText(data) {
  const lines = [`FOOTBALL DNA — slip ${data.date}`];
  data.picks.forEach((p, i) => {
    lines.push(
      `${i + 1}. ${p.time || '--:--'} ${p.home} vs ${p.away} — ${p.selectionLabel || p.selection} (${p.marketLabel})` +
        (p.expected && Number.isFinite(p.expected.home)
          ? ` · expected ${p.expected.home.toFixed(1)}–${p.expected.away.toFixed(1)}`
          : '')
    );
  });
  return lines.join('\n');
}

function renderSlip(data) {
  if (data.mode === 'none') {
    dnaReportEl.innerHTML = `
      <section class="card dna-card">
        <p class="dna-kicker">Slip · ${dnaEsc(data.date)}</p>
        <h2 class="dna-abstain">Nothing stored for that date.</h2>
        <p class="dna-note">Store the date in the Process tab first. The slip is built only from fixtures already in the
          record — nothing is invented, and a played date can be replayed from the results instead.</p>
      </section>`;
    return;
  }

  if (!data.picks.length) {
    dnaReportEl.innerHTML = `
      <section class="card dna-card">
        <p class="dna-kicker">${data.mode === 'replay' ? 'Replay' : 'Slip'} · ${dnaEsc(data.date)}</p>
        <h2 class="dna-abstain">No pick clears the bar for this date.</h2>
        <p class="dna-note">${countsLine(data.counts)}</p>
        <p class="dna-note">The engine will not hand over a selection it cannot support on the forward record and on
          execution. An empty slip is the answer, not a failure.</p>
        ${standardNote(data.standard)}
      </section>`;
    return;
  }

  const picks = data.picks.map(pickCard).join('');
  const replay = data.mode === 'replay'
    ? `<p class="dna-note">Replay: the engine read this date with only what preceded each kickoff.
        Won ${data.results.won} · lost ${data.results.lost}${data.results.ungraded ? ` · ungraded ${data.results.ungraded}` : ''}.</p>`
    : '';
  // A stored fixture that has since been played is scored, not left waiting.
  const settled =
    data.mode !== 'replay' && data.results && data.results.settled
      ? `<p class="dna-note">Settled: ${data.results.won} of ${data.results.won + data.results.lost} landed (${Math.round(
          (data.results.won / (data.results.won + data.results.lost)) * 100
        )}%)${data.results.ungraded ? ` · ${data.results.ungraded} still to be played` : ''}.</p>`
      : '';

  dnaReportEl.innerHTML = `
    <section class="card dna-card">
      <p class="dna-kicker">${data.mode === 'replay' ? 'Replay' : 'Slip'} · ${dnaEsc(data.date)}</p>
      <h2 class="dna-verdict">${data.picks.length} pick${data.picks.length === 1 ? '' : 's'} for ${dnaEsc(data.date)}, each with the goals expected.</h2>
      <div class="dna-slip-tools">
        <p class="dna-slip-stats">${dnaEsc(aggregateLine(data))}</p>
        <button class="btn" id="dna-copy" type="button">Copy slip</button>
      </div>
      ${replay}
      ${settled}
      <ul class="dna-slip-list">${picks}</ul>
      <p class="dna-note">${dnaEsc(targetLine(data))}</p>
      <p class="dna-note">${dnaEsc(countsLine(data.counts))}</p>
      ${standardNote(data.standard)}
    </section>`;

  const copyBtn = document.getElementById('dna-copy');
  if (copyBtn) {
    copyBtn.addEventListener('click', async () => {
      const text = copyText(data);
      try {
        await navigator.clipboard.writeText(text);
        copyBtn.textContent = 'Copied';
      } catch {
        copyBtn.textContent = 'Copy failed';
      }
      setTimeout(() => {
        copyBtn.textContent = 'Copy slip';
      }, 1600);
    });
  }
}

async function investigate(date, button) {
  const label = button.textContent;
  button.disabled = true;
  button.textContent = 'Investigating…';
  dnaReportEl.innerHTML = '<section class="card dna-card"><p class="hint">Reading every stored fixture on this date…</p></section>';
  try {
    const data = await dnaJson(`/api/dna/slip?date=${encodeURIComponent(date)}`, 'Could not build the slip.');
    renderSlip(data);
    loadDnaFixtures(date);
    dnaReportEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (error) {
    dnaReportEl.innerHTML = `<section class="card dna-card"><p class="err">${dnaEsc(error.message)}</p></section>`;
  } finally {
    button.disabled = false;
    button.textContent = label;
  }
}

async function showLedger() {
  if (!dnaLedgerEl) return;
  dnaLedgerEl.innerHTML = '<section class="card dna-card"><p class="hint">Reading the slips that were actually issued…</p></section>';
  try {
    const data = await dnaJson('/api/dna/ledger', 'Could not read the record.');
    const t = data.totals || {};
    if (!data.entries.length) {
      dnaLedgerEl.innerHTML = `<section class="card dna-card"><h2 class="dna-verdict">No slip has been issued yet.</h2>
        <p class="dna-note">Every slip you build is recorded here and scored once the results are stored, so the
          engine's own record is never something you have to take on trust.</p></section>`;
      return;
    }
    // Live slips were issued before kickoff; replays were issued for a date that
    // had already been played. They are scored the same way and kept apart, so an
    // unplayed slip reads as waiting instead of borrowing a replay's result.
    const live = data.live || t;
    const after = data.after || {};
    const replay = data.replay || {};
    const liveGraded = (live.won || 0) + (live.lost || 0);
    const replayGraded = (replay.won || 0) + (replay.lost || 0);
    const headline = liveGraded
      ? `${live.won} of ${liveGraded} live picks landed.`
      : 'No live pick has been graded yet.';
    const liveNote = liveGraded
      ? `${live.picks} live picks issued · expected ${one(live.expectedHits)} · guessing ${one(live.baselineHits)}.${
          live.ungraded ? ` ${live.ungraded} still ungraded.` : ''
        }`
      : `${live.picks} live picks issued${live.entries ? ` across ${live.entries} slip(s)` : ''} · expected ${one(
          live.expectedHits
        )} · guessing ${one(live.baselineHits)} · waiting for those results to be stored.`;
    const replayNote = replayGraded
      ? `Replayed record: ${replay.won} of ${replayGraded} landed across ${replay.entries} date(s) · expected ${one(
          replay.expectedHits
        )} · guessing ${one(replay.baselineHits)}.`
      : '';
    // A slip built after the match had kicked off cannot be called a live pick,
    // so it is reported next to the record, never inside it.
    const afterNote = after.entries
      ? `Issued after kickoff: ${after.won}–${after.lost} across ${after.picks} pick(s) on ${after.entries} date(s) —
          those matches had already started when the slip was built, so they count as a check on the engine, not a live record.`
      : '';
    const rows = data.entries
      .map(
        (e) => `<tr><td>${dnaEsc(e.date)}</td><td>${e.kind === 'replay' ? 'Replay' : 'Live'}</td>
          <td>${e.timing === 'after-kickoff' ? 'After KO' : 'Before KO'}</td>
          <td>${e.picks.length}</td><td>${e.won}–${e.lost}</td>
          <td>${e.hitRate === null ? '—' : dnaPct(e.hitRate)}</td></tr>`
      )
      .join('');
    dnaLedgerEl.innerHTML = `
      <section class="card dna-card">
        <p class="dna-kicker">Issued slips</p>
        <h2 class="dna-verdict">${dnaEsc(headline)}</h2>
        <p class="dna-note">${dnaEsc(liveNote)}</p>
        ${replayNote ? `<p class="dna-note">${dnaEsc(replayNote)}</p>` : ''}
        ${afterNote ? `<p class="dna-note">${dnaEsc(afterNote)}</p>` : ''}
        <table class="dna-slip-ledger">
          <thead><tr><th>Date</th><th>Type</th><th>Timing</th><th>Picks</th><th>W–L</th><th>Hit</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </section>`;
  } catch (error) {
    dnaLedgerEl.innerHTML = `<section class="card dna-card"><p class="err">${dnaEsc(error.message)}</p></section>`;
  }
}

window.__loadDna = () => {
  setDnaDate(dnaDateEl.value || dnaTodayKey());
  knownDates = [];
  loadDates();
};

window.__dnaStandard = () => dnaStandardEl;

dnaInvestigateBtn?.addEventListener('click', () => {
  // An empty date used to fall back to today without saying so, which quietly
  // answered a question that had not been asked.
  if (!dnaDateEl.value) {
    dnaReportEl.innerHTML = `<section class="card dna-card">
      <h2 class="dna-abstain">Choose a date first.</h2>
      <p class="dna-note">The slip is read one date at a time; nothing is guessed when the date is empty.</p>
    </section>`;
    dnaOpenCalendar();
    dnaDateBtn?.focus();
    return;
  }
  investigate(dnaDateEl.value, dnaInvestigateBtn);
});

dnaPrevBtn?.addEventListener('click', () => {
  if (!step(-1)) return;
  if (dnaDateEl.value) investigate(dnaDateEl.value, dnaPrevBtn);
});

dnaNextBtn?.addEventListener('click', () => {
  if (!step(1)) return;
  if (dnaDateEl.value) investigate(dnaDateEl.value, dnaNextBtn);
});

dnaDateBtn?.addEventListener('click', () => {
  if (dnaCalEl.hidden) dnaOpenCalendar();
  else dnaCloseCalendar();
});

dnaCalPrev?.addEventListener('click', () => dnaShiftMonth(-1));
dnaCalNext?.addEventListener('click', () => dnaShiftMonth(1));

dnaCalToday?.addEventListener('click', () => {
  const key = dnaTodayKey();
  setDnaDate(key);
  dnaCloseCalendar();
  investigate(key, dnaInvestigateBtn);
});

dnaCalGrid?.addEventListener('click', (event) => {
  const day = event.target.closest('.cal-day');
  if (!day) return;
  const key = day.dataset.date;
  setDnaDate(key);
  dnaCloseCalendar();
  investigate(key, dnaInvestigateBtn);
});

document.addEventListener('click', (event) => {
  if (!dnaCalEl || dnaCalEl.hidden) return;
  if (dnaCalEl.contains(event.target) || dnaDateBtn?.contains(event.target)) return;
  dnaCloseCalendar();
});

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && dnaCalEl && !dnaCalEl.hidden) {
    dnaCloseCalendar();
    dnaDateBtn?.focus();
  }
});

dnaRecordBtn?.addEventListener('click', showLedger);
// ------------------------------------------------------------- reality ensemble
//
// A different question from the slip: what do many independent goal models say
// about this fixture, and do they agree? Each expert votes on the result, the
// goals line, both-to-score and the correct score; the mixture is what the card
// prices. The measured skill printed here is from dates the models never saw.
const dnaSimBtn = document.getElementById('dna-simulate');
const dnaSimEl = document.getElementById('dna-sim');

function simHeadline(evaluation) {
  if (!evaluation || !evaluation.test) return '';
  const t = evaluation.test;
  return `Measured on ${Number(t.matches).toLocaleString()} matches from 2026-07-01 to 2026-11-30 that no model was trained on:
    1X2 ${dnaPct(t.accuracy)} (always picking the home side returns ${dnaPct(t.baseline?.rate)}),
    over 2.5 goals ${dnaPct(t.over25)}, both teams score ${dnaPct(t.btts)}, exact score ${dnaPct(t.exactScore)}.`;
}

function simFixtureRow(f) {
  if (!f.simulated) {
    return `<tr><td>${dnaEsc(f.home)} v ${dnaEsc(f.away)}</td><td colspan="6" class="hint">not enough stored evidence for either side</td></tr>`;
  }
  const m = f.markets || {};
  const vote = f.votes?.['1x2'];
  const score = m.topScores?.[0] || ['—', 0];
  return `<tr>
    <td>${f.time ? `${dnaEsc(f.time)} ` : ''}${dnaEsc(f.home)} v ${dnaEsc(f.away)}${f.result ? ` <span class="hint">(${dnaEsc(f.result)})</span>` : ''}</td>
    <td>${dnaEsc(String(score[0]).replace('-', ':'))} <span class="hint">${dnaPct(score[1])}</span></td>
    <td>${dnaPct(m.p1)}</td><td>${dnaPct(m.pX)}</td><td>${dnaPct(m.p2)}</td>
    <td>${dnaPct(m.over25)}</td><td>${dnaPct(m.bttsYes)}</td>
    <td>${vote ? `${dnaEsc(vote.pick === '1' ? 'home' : vote.pick === 'X' ? 'draw' : 'away')} <span class="hint">${dnaPct(vote.share)}</span>` : '—'}</td>
  </tr>`;
}

function renderEnsemble(data) {
  if (!dnaSimEl) return;
  const c = data.counts || {};
  const picks = data.picks || [];
  const pickRows = picks
    .map(
      (p) => `<li class="dna-slip-pick">
        <p class="dna-slip-match"><b>${dnaEsc(p.home)}</b> <span>vs</span> <b>${dnaEsc(p.away)}</b></p>
        <p class="dna-slip-call">${dnaEsc(p.label)} at <b>${Number(p.price).toFixed(2)}</b></p>
        <p class="dna-slip-evidence">Simulated ${dnaPct(p.prob)} · price implies ${dnaPct(p.fair)} · edge ${dnaPct(p.edge)} ·
          execution agreement ${dnaPct(p.execution)} · most likely score ${dnaEsc(p.score)}</p>
      </li>`
    )
    .join('');

  // Which markets earned the right to a priced pick: the model has to beat its
  // own base rate there on dates it never saw. This is stated on the card so an
  // empty card is never mistaken for a quiet date.
  const skill = data.marketSkill || {};
  const labelOf = (m) => (m === '1x2' ? 'match result' : m === 'ou25' ? 'over/under 2.5' : m === 'ou15' ? 'over/under 1.5' : m === 'ou35' ? 'over/under 3.5' : 'both to score');
  const eligible = data.eligibleMarkets || [];
  const skillLine = Object.entries(skill)
    .filter(([, s]) => s && Number.isFinite(s.model))
    .map(([m, s]) => `${labelOf(m)} ${dnaPct(s.model)} against a ${dnaPct(s.base)} base rate`)
    .join(' · ');
  const eligibleLine = eligible.length
    ? `Priced picks are allowed only in markets with measured skill: ${eligible.map(labelOf).join(', ')}.`
    : 'No market has measured skill on this evidence, so no priced pick is claimed here.';
  const resultNote = eligible.length && !eligible.includes('1x2')
    ? ' Match results are simulated and shown, but they are not claimed as value: the model only matches "always pick the home side".'
    : '';

  const abstain = new Set();
  for (const f of data.fixtures || []) for (const id of f.abstained || []) abstain.add(id);
  const abstainNote = abstain.size
    ? `Experts that abstained somewhere on this date because their evidence was missing: ${[...abstain].join(', ')}.`
    : 'Every expert had its evidence on this date.';

  dnaSimEl.innerHTML = `
    <section class="card dna-card">
      <p class="dna-kicker">Reality ensemble · ${dnaEsc(data.date)} · ${data.mode === 'upcoming' ? 'unplayed fixtures' : 'replayed from the record'}</p>
      <h2 class="dna-verdict">${picks.length} priced selection${picks.length === 1 ? '' : 's'} at 2.00 or better.</h2>
      <p class="dna-note">${dnaEsc(simHeadline(data.evaluation))}</p>
      <p class="dna-note">${c.fixtures ?? 0} fixtures · ${c.simulated ?? 0} simulated · ${c.noEvidence ?? 0} without enough stored evidence.
        Prices are read only at this last step: a selection needs a price of ${Number(data.minPrice).toFixed(2)} or better and a
        simulated probability ${dnaPct(data.minEdge)} above what the de-vigged price implies.</p>
      <p class="dna-note">${dnaEsc(skillLine)}${skillLine ? '.' : ''} ${dnaEsc(eligibleLine)}${dnaEsc(resultNote)}</p>
      ${picks.length
        ? `<ul class="dna-slip-list">${pickRows}</ul>`
        : `<p class="dna-note">No priced pick this date. ${
            eligible.length && c.pricedMarkets && c.pricedMarkets.length
              ? 'The eligible markets were priced here but nothing cleared both bars — a short card is the honest answer.'
              : 'Only result prices are stored for unplayed fixtures, and result markets are not eligible, so there is nothing this model can claim as value on an upcoming date.'
          }</p>`}
      ${picks.length
        ? `<p class="dna-note">The hit rate at these prices is low by construction — a price of 2.00 or better cannot be a
            likely outcome. Treat the card as a simulation with its measured record attached, not as a promise of accuracy.</p>`
        : ''}
      <details class="dna-details"><summary>Every simulated fixture</summary>
        <table class="dna-slip-ledger">
          <thead><tr><th>Fixture</th><th>Top score</th><th>Home</th><th>Draw</th><th>Away</th><th>Over 2.5</th><th>Both score</th><th>Vote</th></tr></thead>
          <tbody>${(data.fixtures || []).map(simFixtureRow).join('')}</tbody>
        </table>
        <p class="dna-note">${dnaEsc(abstainNote)}</p>
      </details>
    </section>`;
  dnaSimEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

async function runEnsemble(date, button) {
  if (!dnaSimEl) return;
  const label = button ? button.textContent : '';
  if (button) {
    button.disabled = true;
    button.textContent = 'Simulating…';
  }
  dnaSimEl.innerHTML = `<section class="card dna-card"><p class="hint">Running the experts over every stored match…
    The first run of a server session builds the evidence pass and takes a few seconds.</p></section>`;
  try {
    const data = await dnaJson(`/api/dna/ensemble?date=${encodeURIComponent(date)}`, 'Could not run the ensemble.');
    renderEnsemble(data);
  } catch (error) {
    dnaSimEl.innerHTML = `<section class="card dna-card"><p class="err">${dnaEsc(error.message)}</p></section>`;
  } finally {
    if (button) {
      button.disabled = false;
      button.textContent = label;
    }
  }
}

dnaSimBtn?.addEventListener('click', () => {
  if (!dnaDateEl.value) {
    dnaSimEl.innerHTML = `<section class="card dna-card"><h2 class="dna-abstain">Choose a date first.</h2>
      <p class="dna-note">The ensemble simulates the fixtures of one date; nothing is guessed when the date is empty.</p></section>`;
    dnaOpenCalendar();
    dnaDateBtn?.focus();
    return;
  }
  runEnsemble(dnaDateEl.value, dnaSimBtn);
});

// --------------------------------------------------------------- reality engine
//
// Stage 1 learns what mechanisms produce results, Stage 2 turns them into
// execution scenarios, Stage 3 has ten specialists answer the same fixture from
// their own dimension. The mixture is the prediction; the branch split is the
// explanation.
const dnaRealityBtn = document.getElementById('dna-reality');
const dnaRealityEl = document.getElementById('dna-reality-out');

const BRANCH_LABEL = {
  clean: 'clean game',
  early_home: 'early home goal',
  early_away: 'early away goal',
  red_home: 'home red card',
  red_away: 'away red card',
};

const MARKET_LABEL = { oneXtwo: 'match result', ou15: 'over 1.5', ou25: 'over 2.5', ou35: 'over 3.5', btts: 'both to score' };

function realityScenarioText(f) {
  const list = [...(f.branches || [])].sort((a, b) => b.p - a.p).slice(0, 3);
  return list.map((b) => `${dnaEsc(BRANCH_LABEL[b.name] || b.name)} ${dnaPct(b.p)}`).join(' · ');
}

// One specialist's own answer to one fixture. Read down the card, not across a
// wide table: the fixture sits on top and every model's prediction follows it.
function realityModelLine(s) {
  const parts = [];
  if (s.p1 != null) {
    parts.push(`home ${dnaPct(s.p1)} · draw ${dnaPct(s.pX)} · away ${dnaPct(s.p2)}`);
    if (s.over25 != null) parts.push(`over 2.5 ${dnaPct(s.over25)}`);
    if (s.bttsYes != null) parts.push(`both score ${dnaPct(s.bttsYes)}`);
    if (s.score) parts.push(`score ${dnaEsc(String(s.score).replace('-', ':'))}`);
  }
  return `<li class="dna-model${s.abstained ? ' is-abstained' : ''}">
    <div class="dna-model-head"><b>${dnaEsc(s.name)}</b>
      <span class="dna-model-weight">${s.abstained ? 'no read, no weight' : `weight ${dnaPct(s.weight)}`}</span>
    </div>
    <p class="dna-model-numbers">${s.abstained ? '<span class="dna-model-abstain">abstained</span>' : parts.join(' · ') || 'no read'}</p>
    ${s.note ? `<p class="dna-model-note">${dnaEsc(s.note)}</p>` : ''}
  </li>`;
}

function realityCard(f) {
  const head = `<header class="dna-match-head">
      <p class="dna-match-teams">${f.time ? `<span class="dna-match-time">${dnaEsc(f.time)}</span>` : ''}<b>${dnaEsc(f.home)}</b><span class="dna-vs">v</span><b>${dnaEsc(f.away)}</b>${
        f.result ? ` <span class="dna-match-result">played ${dnaEsc(f.result)}</span>` : ''
      }</p>
      ${f.league ? `<p class="dna-match-league">${dnaEsc(f.league)}</p>` : ''}
    </header>`;
  if (!f.simulated) {
    return `<article class="dna-match is-empty">${head}
      <p class="dna-match-empty">${dnaEsc(f.reason || 'no evidence')}</p></article>`;
  }
  const m = f.markets || {};
  const top = m.topScores?.[0] || ['—', 0];
  const vote = f.votes?.['1x2'];
  const risk = f.risk;
  return `<article class="dna-match">
    ${head}
    <p class="dna-match-scenarios"><span>Execution</span>${realityScenarioText(f) || '—'}</p>
    <dl class="dna-match-markets">
      <div><dt>Match result</dt><dd>home ${dnaPct(m.p1)} · draw ${dnaPct(m.pX)} · away ${dnaPct(m.p2)}</dd></div>
      <div><dt>Top score</dt><dd>${dnaEsc(String(top[0]).replace('-', ':'))} at ${dnaPct(top[1])}</dd></div>
      <div><dt>Goals</dt><dd>over 2.5 ${dnaPct(m.over25)} · expected ${one(m.totalMean)}</dd></div>
      <div><dt>Both score</dt><dd>${dnaPct(m.bttsYes)}</dd></div>
      <div><dt>Specialist vote</dt><dd>${vote ? `${dnaEsc(vote.pick === '1' ? 'home' : vote.pick === 'X' ? 'draw' : 'away')} ${dnaPct(vote.share)}` : '—'}${
        risk ? ` · failure risk ${dnaPct(risk.prob)}` : ''
      }</dd></div>
    </dl>
    <p class="dna-models-title">Each model's prediction for this match</p>
    <ul class="dna-models">${(f.specialists || []).map(realityModelLine).join('')}</ul>
  </article>`;
}

function renderReality(data) {
  if (!dnaRealityEl) return;
  const c = data.countsSummary || {};
  const skill = data.skill || {};
  const eligible = data.eligibleMarkets || [];
  const picks = data.picks || [];
  const t = data.evaluation?.test;

  const skillLine = Object.entries(skill)
    .filter(([k]) => MARKET_LABEL[k])
    .map(([k, s]) => `${MARKET_LABEL[k]} ${dnaPct(s.model)} against a ${dnaPct(s.base)} base rate (${Number(s.edge) >= 0 ? '+' : ''}${(s.edge * 100).toFixed(1)} pts)`)
    .join(' · ');

  const expectation = skill.expectation;
  const expectationLine = expectation && Number.isFinite(expectation.brierModel)
    ? `Expectation Failure: Brier ${expectation.brierModel.toFixed(3)} against the price's ${expectation.brierImplied.toFixed(3)} — ${expectation.edge >= 0.002 ? 'a measured edge, so it may speak' : 'no reliable edge over the market, so it abstains rather than pretending to know which favourites fail'}.`
    : '';

  dnaRealityEl.innerHTML = `
    <section class="card dna-card">
      <p class="dna-kicker">Reality engine · ${dnaEsc(data.date)} · ${data.mode === 'upcoming' ? 'unplayed fixtures' : 'replayed from the record'}</p>
      <h2 class="dna-verdict">${c.simulated ?? 0} of ${c.fixtures ?? 0} fixtures reconstructed from evidence.</h2>
      <p class="dna-note">Trained on ${Number(data.counts?.train || 0).toLocaleString()} matches, weighted on ${Number(data.counts?.valid || 0).toLocaleString()} it never trained on, scored on ${Number(data.counts?.test || 0).toLocaleString()} it had never seen.
        ${t ? `On that unseen window: match result ${dnaPct(t.accuracy)} (home-side baseline ${dnaPct(t.base)}, closing favourite ${dnaPct(t.market)}), over 2.5 ${dnaPct(t.over25)} against ${dnaPct(t.baseOver25)}, both to score ${dnaPct(t.btts)} against ${dnaPct(t.baseBtts)}.` : ''}</p>
      <p class="dna-note">${dnaEsc(skillLine)}.</p>
      ${expectationLine ? `<p class="dna-note">${dnaEsc(expectationLine)}</p>` : ''}
      <p class="dna-note">${eligible.length
        ? `Only markets that beat their own base rate by two points may produce a priced pick: ${eligible.map((k) => MARKET_LABEL[k] || k).join(', ')}.`
        : 'No market cleared its base rate here, so nothing on this date is claimed as a priced pick.'}
        ${picks.length ? '' : ` Result markets are shown with their simulated probabilities, not sold as value.`}</p>
      ${picks.length
        ? `<ul class="dna-slip-list">${picks.map((p) => `<li class="dna-slip-pick">
            <p class="dna-slip-match"><b>${dnaEsc(p.home)}</b> <span>vs</span> <b>${dnaEsc(p.away)}</b></p>
            <p class="dna-slip-call">${dnaEsc(p.label)} at <b>${Number(p.price).toFixed(2)}</b></p>
            <p class="dna-slip-evidence">Simulated ${dnaPct(p.prob)} · price implies ${dnaPct(p.implied)} · edge ${dnaPct(p.edge)}${p.agreement != null ? ` · specialist agreement ${dnaPct(p.agreement)}` : ''}</p>
          </li>`).join('')}</ul>`
        : ''}
      <p class="dna-models-title dna-models-title-top">Every reconstructed fixture, with each model's prediction underneath</p>
      <p class="dna-note">Weights come from each specialist's log loss on the validation window; a specialist that cannot beat the field earns almost nothing.</p>
      <div class="dna-matches">${(data.fixtures || []).map(realityCard).join('')}</div>
    </section>`;
  dnaRealityEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

async function runReality(date, button) {
  if (!dnaRealityEl) return;
  const label = button ? button.textContent : '';
  if (button) {
    button.disabled = true;
    button.textContent = 'Reconstructing…';
  }
  dnaRealityEl.innerHTML = `<section class="card dna-card"><p class="hint">Rebuilding each fixture's pre-match state, its execution scenarios and the ten specialists' answers…</p></section>`;
  try {
    const data = await dnaJson(`/api/dna/reality?date=${encodeURIComponent(date)}`, 'Could not run the reality engine.');
    renderReality(data);
  } catch (error) {
    dnaRealityEl.innerHTML = `<section class="card dna-card"><p class="err">${dnaEsc(error.message)}</p></section>`;
  } finally {
    if (button) {
      button.disabled = false;
      button.textContent = label;
    }
  }
}

dnaRealityBtn?.addEventListener('click', () => {
  if (!dnaDateEl.value) {
    dnaRealityEl.innerHTML = `<section class="card dna-card"><h2 class="dna-abstain">Choose a date first.</h2>
      <p class="dna-note">The engine reconstructs the fixtures of one date; nothing is guessed when the date is empty.</p></section>`;
    dnaOpenCalendar();
    dnaDateBtn?.focus();
    return;
  }
  runReality(dnaDateEl.value, dnaRealityBtn);
});

// ------------------------------------------------------------------ scorelines
//
// The same division the offline report makes, for one date: matches grouped by
// exact final score, and inside each score the reasons that turn up there far
// more often than across the whole record. Lift is always measured against every
// stored match, so each scoreline brings its own sample size, never the date's.
const dnaScorelinesBtn = document.getElementById('dna-scorelines');
const dnaScorelinesEl = document.getElementById('dna-scorelines-out');

const reasonLabel = (tag) => String(tag || '').replace(/_/g, ' ');

// Which side carried the reason, said in one phrase: the strongest side when it
// clearly dominates, "split" when both sides did it about as often.
function reasonSideText(reason) {
  const parts = [
    { key: 'home', n: reason.home || 0 },
    { key: 'away', n: reason.away || 0 },
    { key: 'both', n: reason.both || 0 },
  ].sort((a, b) => b.n - a.n);
  const total = parts.reduce((sum, part) => sum + part.n, 0);
  const top = parts[0];
  if (!total || !top.n) return '';
  const label = top.key === 'both' ? 'both sides' : top.key;
  const share = top.n / total;
  return share >= 0.65 ? `${label} ${dnaPct(share)}` : `split · ${label} ${dnaPct(share)}`;
}

function scorelineReasonTable(reference) {
  const rows = (reference?.reasons || []).filter((reason) => reason.decisive).slice(0, 4);
  if (!rows.length) return '<p class="dna-note">No decisive reason recorded for this scoreline yet.</p>';
  return `<table class="dna-score-table">
      <thead><tr><th>deciding reason</th><th class="num">matches</th><th class="num">share</th><th class="num">lift</th></tr></thead>
      <tbody>${rows.map((reason) => `<tr>
        <td>${dnaEsc(reasonLabel(reason.tag))}<span class="dna-score-side">${dnaEsc(reasonSideText(reason))}</span></td>
        <td class="num">${Number(reason.matches).toLocaleString()}</td>
        <td class="num">${dnaPct(reason.share)}</td>
        <td class="num">×${Number(reason.lift).toFixed(1)}</td>
      </tr>`).join('')}</tbody>
    </table>`;
}

function scorelineMatches(list) {
  return `<ul class="dna-score-matches">${list.map((match) => {
    const reasons = (match.reasons || []).slice(0, 3)
      .map((reason) => `${reasonLabel(reason.tag)}${reason.side && reason.side !== 'both' ? ` (${reason.side})` : ''}`)
      .join(' · ');
    return `<li><b>${dnaEsc(match.home)}</b> <span>v</span> <b>${dnaEsc(match.away)}</b>${
      match.league ? ` <span class="dna-score-league">${dnaEsc(match.league)}</span>` : ''
    }<span class="dna-score-mine">${dnaEsc(reasons || 'no mechanism recorded')}</span></li>`;
  }).join('')}</ul>`;
}

function renderScorelines(data) {
  if (!dnaScorelinesEl) return;
  const groups = data.groups || [];
  const fallback = data.fallback || [];
  const head = `<p class="dna-kicker">Scorelines · ${dnaEsc(data.date)} · ${data.mode === 'settled' ? 'settled matches' : 'no settled match'}</p>
    <h2 class="dna-verdict">${groups.length
      ? `${groups.length} scoreline${groups.length === 1 ? '' : 's'} on this date`
      : 'Nothing has been played on this date'}</h2>
    <p class="dna-note">${dnaEsc(data.note)}</p>
    <p class="dna-note">Grouped from ${Number(data.totals?.withMechanisms || 0).toLocaleString()} stored matches that carry a mechanism record.
      Lift is how much more often a reason appears in that score than across every match; the matches column is the sample behind that reading, and the share is of that scoreline's own matches.</p>`;

  const body = groups.length
    ? groups.map((group) => `<article class="dna-score">
        <header class="dna-score-head">
          <span class="dna-score-num">${dnaEsc(group.score)}</span>
          <span class="dna-score-count">${group.matches.length} on this date${group.reference ? ` · ${Number(group.reference.matches).toLocaleString()} in the record` : ''}</span>
        </header>
        ${scorelineReasonTable(group.reference)}
        ${scorelineMatches(group.matches)}
      </article>`).join('')
    : `<article class="dna-score">
        <p class="dna-models-title">Most common scorelines in the record</p>
        ${fallback.length
          ? `<table class="dna-score-table">
              <thead><tr><th>score</th><th class="num">matches</th><th class="num">share</th><th>top deciding reasons</th></tr></thead>
              <tbody>${fallback.map((line) => `<tr>
                <td><b>${dnaEsc(line.score)}</b></td>
                <td class="num">${Number(line.matches).toLocaleString()}</td>
                <td class="num">${dnaPct(line.share)}</td>
                <td>${(line.reasons || []).filter((reason) => reason.decisive).slice(0, 3)
                  .map((reason) => `${reasonLabel(reason.tag)} ×${Number(reason.lift).toFixed(1)}`).join(' · ') || '—'}</td>
              </tr>`).join('')}</tbody>
            </table>`
          : '<p class="dna-note">The record holds no scoreline yet.</p>'}
      </article>`;

  dnaScorelinesEl.innerHTML = `<section class="card dna-card">${head}<div class="dna-scores">${body}</div></section>`;
  dnaScorelinesEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

async function runScorelines(date, button) {
  if (!dnaScorelinesEl) return;
  const label = button ? button.textContent : '';
  if (button) {
    button.disabled = true;
    button.textContent = 'Dividing…';
  }
  dnaScorelinesEl.innerHTML = `<section class="card dna-card"><p class="hint">Dividing the stored matches of ${dnaEsc(date)} by final score, then by the reasons the record says decided them…</p></section>`;
  try {
    const data = await dnaJson(`/api/dna/scorelines?date=${encodeURIComponent(date)}`, 'Could not divide this date by scoreline.');
    renderScorelines(data);
  } catch (error) {
    dnaScorelinesEl.innerHTML = `<section class="card dna-card"><p class="err">${dnaEsc(error.message)}</p></section>`;
  } finally {
    if (button) {
      button.disabled = false;
      button.textContent = label;
    }
  }
}

dnaScorelinesBtn?.addEventListener('click', () => {
  if (!dnaDateEl.value) {
    dnaScorelinesEl.innerHTML = `<section class="card dna-card"><h2 class="dna-abstain">Choose a date first.</h2>
      <p class="dna-note">The division reads the matches of one date; nothing is grouped when the date is empty.</p></section>`;
    dnaOpenCalendar();
    dnaDateBtn?.focus();
    return;
  }
  runScorelines(dnaDateEl.value, dnaScorelinesBtn);
});

// ------------------------------------------------------------------- DNA test
//
// The reverse of every card above: choose the traits a result carries —
// outcome, first-goal window, both to score, the goals line — and the date
// answers with picks. Every fixture of the date is predicted from pre-match
// evidence only: the prices stored before kick-off, the pre-match model forecast
// stored for it, or this record's own rates. A date in the past answers exactly
// like a future one — no result from that date is read or shown.
const dnaTestRunBtn = document.getElementById('dna-test-run');
const dnaTestEl = document.getElementById('dna-test-out');
const dnaTestOutcome = document.getElementById('dna-test-outcome');
const dnaTestFirst = document.getElementById('dna-test-first');
const dnaTestBtts = document.getElementById('dna-test-btts');
const dnaTestOu25 = document.getElementById('dna-test-ou25');
const dnaTestLimit = document.getElementById('dna-test-limit');

// The trait pickers are buttons, not selects: an embedded mobile browser may
// never open a native dropdown, and a row of tappable options always answers.
// Every group starts empty and shows green only on what was chosen, so one
// trait can be tested alone; tapping a green chip again clears it.
function dnaChoiceValue(el, fallback) {
  if (!el) return fallback;
  const on = el.querySelector('.dna-choice-btn.is-on');
  return on ? on.dataset.value : fallback;
}

function dnaBindChoices() {
  document.querySelectorAll('.dna-choice').forEach((group) => {
    const select = (btn) => {
      group.querySelectorAll('.dna-choice-btn').forEach((b) => {
        const on = b === btn;
        b.classList.toggle('is-on', on);
        b.setAttribute('aria-checked', on ? 'true' : 'false');
      });
    };
    group.addEventListener('click', (event) => {
      const btn = event.target.closest('.dna-choice-btn');
      if (!btn || !group.contains(btn)) return;
      if (btn.classList.contains('is-on')) select(null);
      else select(btn);
    });
  });
}

dnaBindChoices();

// The match count is stepped with buttons as well as typed: a number field is
// the one control a mobile keyboard can still refuse to open.
document.querySelectorAll('.dna-step').forEach((btn) => {
  btn.addEventListener('click', () => {
    if (!dnaTestLimit) return;
    const current = Math.round(Number(dnaTestLimit.value)) || 10;
    const next = Math.min(50, Math.max(1, current + Number(btn.dataset.step || 0)));
    dnaTestLimit.value = String(next);
  });
});

function dnaTestProfile(f) {
  const parts = [];
  if (f.outcome && f.outcome !== 'any') parts.push(f.outcomeLabel || 'a result');
  if (f.firstGoalLabel) parts.push(`first goal ${f.firstGoalLabel}`);
  if (f.btts !== 'any') parts.push(`both teams score: ${f.btts}`);
  if (f.ou25 !== 'any') parts.push(`${f.ou25} 2.5 goals`);
  return parts.length ? parts.join(' · ') : 'no trait chosen';
}

function dnaTestTraits(s, f) {
  const pr = s.probabilities || {};
  const bits = [];
  if (f.outcome && f.outcome !== 'any') bits.push(`${f.outcomeLabel} ${dnaPct(pr.outcome)}`);
  if (f.btts !== 'any') bits.push(`both score ${f.btts} ${dnaPct(f.btts === 'yes' ? pr.btts : 1 - pr.btts)}`);
  if (f.ou25 !== 'any') bits.push(`${f.ou25} 2.5 ${dnaPct(f.ou25 === 'over' ? pr.line : 1 - pr.line)}`);
  if (f.firstGoalLabel) bits.push(`first goal ${f.firstGoalLabel} ${dnaPct(pr.firstGoal)}`);
  return bits.join(' · ');
}

function dnaTestPredictionList(list, f, recordRate) {
  return `<ul class="dna-test-list">${list
    .map((s) => {
      const ratio = recordRate > 0 ? s.probability / recordRate : null;
      return `<li class="dna-test-match">
        <p class="dna-match-teams">${s.time ? `<span class="dna-match-time">${dnaEsc(s.time)}</span>` : ''}<b>${dnaEsc(
        s.home
      )}</b><span class="dna-vs">v</span><b>${dnaEsc(s.away)}</b><span class="dna-test-score">${dnaPct(
        s.probability
      )}</span></p>
        ${s.league ? `<p class="dna-match-league">${dnaEsc(s.league)}</p>` : ''}
        <p class="dna-test-facts">${dnaEsc(dnaTestTraits(s, f))}${
        ratio ? ` · ${ratio.toFixed(1)}× the record rate` : ''
      }${s.basis ? ` · ${dnaEsc(s.basis)}` : ''}</p>
      </li>`;
    })
    .join('')}</ul>`;
}

function renderDnaTest(data) {
  if (!dnaTestEl) return;
  const c = data.counts || {};
  const f = data.filters || {};
  const picks = data.predictions || [];
  const profile = dnaTestProfile(f);
  const mode = data.mode || 'none';
  const recordRate = c.recordFinished ? c.recordMatched / c.recordFinished : 0;
  const rateLine = c.recordFinished
    ? `Across ${Number(c.recordFinished).toLocaleString()} earlier finished matches (this date left out), ${Number(
        c.recordMatched
      ).toLocaleString()} (${dnaPct(recordRate)}) carry this DNA.`
    : '';
  const evidence =
    "No result from this date is read. Every fixture is ranked on what was known before kick-off: the prices stored for it, otherwise the pre-match model forecast stored for it, otherwise this record's own rates. The first-goal window comes from this record's timing at each goals total, weighted by the total that evidence implies.";

  if (mode === 'predict') {
    const unpriced = Number(c.dateMatches || 0) - Number(c.priced || 0);
    dnaTestEl.innerHTML = `<section class="card dna-card">
      <p class="dna-kicker">DNA test · ${dnaEsc(data.date)}</p>
      <h2 class="dna-verdict">${
        picks.length
          ? `${picks.length} fixture${picks.length === 1 ? '' : 's'} on this date fit that profile best`
          : 'No fixture on this date could be ranked'
      }</h2>
      <p class="dna-test-profile">${dnaEsc(profile)}</p>
      <p class="dna-note">${dnaEsc(evidence)}${
        unpriced > 0
          ? ` ${unpriced} fixture(s) hold neither a price nor a stored forecast, so their traits fall back to the record's own rates.`
          : ''
      }</p>
      ${picks.length ? dnaTestPredictionList(picks, f, recordRate) : ''}
      <p class="dna-note">${dnaEsc(
        rateLine
      )} These are probabilities from pre-match evidence — the likeliest fits, not certainties.</p>
    </section>`;
    dnaTestEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
    return;
  }

  if (mode === 'unpriced') {
    dnaTestEl.innerHTML = `<section class="card dna-card">
      <p class="dna-kicker">DNA test · ${dnaEsc(data.date)}</p>
      <h2 class="dna-abstain">This date's fixtures hold nothing to rank them by.</h2>
      <p class="dna-test-profile">${dnaEsc(profile)}</p>
      <p class="dna-note">${Number(
        c.dateMatches || 0
      )} fixture(s) are stored for the date, but none holds a price or a stored pre-match forecast, so one cannot be separated from another. Store the date again with prices (Process tab) to rank them.</p>
      <p class="dna-note">${dnaEsc(rateLine)}</p>
    </section>`;
    dnaTestEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
    return;
  }

  dnaTestEl.innerHTML = `<section class="card dna-card">
    <p class="dna-kicker">DNA test · ${dnaEsc(data.date)}</p>
    <h2 class="dna-abstain">No fixtures are stored for this date.</h2>
    <p class="dna-test-profile">${dnaEsc(profile)}</p>
    <p class="dna-note">Nothing is stored for the date, so there is nothing to predict. Store it in the Process tab first.</p>
    <p class="dna-note">${dnaEsc(rateLine)}</p>
  </section>`;
  dnaTestEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

async function runDnaTest(date, button) {
  if (!dnaTestEl) return;
  const label = button ? button.textContent : '';
  if (button) {
    button.disabled = true;
    button.textContent = 'Testing…';
  }
  dnaTestEl.innerHTML =
    '<section class="card dna-card"><p class="hint">Reading the stored fixtures of this date against the profile…</p></section>';
  const params = new URLSearchParams({
    date,
    outcome: dnaChoiceValue(dnaTestOutcome, 'any'),
    firstGoal: dnaChoiceValue(dnaTestFirst, 'any'),
    btts: dnaChoiceValue(dnaTestBtts, 'any'),
    ou25: dnaChoiceValue(dnaTestOu25, 'any'),
    limit: dnaTestLimit ? dnaTestLimit.value : '10',
  });
  try {
    const data = await dnaJson(`/api/dna/test?${params.toString()}`, 'Could not run the test.');
    renderDnaTest(data);
  } catch (error) {
    dnaTestEl.innerHTML = `<section class="card dna-card"><p class="err">${dnaEsc(error.message)}</p></section>`;
  } finally {
    if (button) {
      button.disabled = false;
      button.textContent = label;
    }
  }
}

dnaTestRunBtn?.addEventListener('click', () => {
  if (!dnaDateEl.value) {
    dnaTestEl.innerHTML = `<section class="card dna-card"><h2 class="dna-abstain">Choose a date first.</h2>
      <p class="dna-note">The test reads the matches of one date; nothing is tested when the date is empty.</p></section>`;
    dnaOpenCalendar();
    dnaDateBtn?.focus();
    return;
  }
  runDnaTest(dnaDateEl.value, dnaTestRunBtn);
});
})();

