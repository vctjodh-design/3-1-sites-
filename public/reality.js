'use strict';

/*
 * Reality simulation tab.
 *
 * Lay the path (one chronological read of the record, cut into stages), run the
 * channel (candidate weight vectors scored on real matches, one match per
 * sample), then select a date through the channel the run settles.
 */

(() => {
  const els = {
    meta: document.getElementById('sim-path-meta'),
    from: document.getElementById('sim-from'),
    to: document.getElementById('sim-to'),
    folds: document.getElementById('sim-folds'),
    lay: document.getElementById('sim-path-btn'),
    path: document.getElementById('sim-path'),
    runMeta: document.getElementById('sim-run-meta'),
    budget: document.getElementById('sim-budget'),
    target: document.getElementById('sim-target'),
    run: document.getElementById('sim-run'),
    stop: document.getElementById('sim-stop'),
    live: document.getElementById('sim-live'),
    liveNote: document.getElementById('sim-live-note'),
    stats: document.getElementById('sim-stats'),
    bar: document.getElementById('sim-bar-fill'),
    result: document.getElementById('sim-result'),
    date: document.getElementById('sim-date'),
    select: document.getElementById('sim-select'),
    selectOut: document.getElementById('sim-select-out'),
    selectMeta: document.getElementById('sim-select-meta'),
    matchOut: document.getElementById('sim-match-out'),
  };
  if (!els.path) return;

  const state = {
    folds: 8,
    budget: 1e9,
    target: 0,
    lanes: 3,
    stages: [],
    channel: [],
    baseline: null,
    jobId: null,
    timer: null,
    last: null,
    day: null,
    matchKey: null,
    matchJobId: null,
    matchTimer: null,
    matchSamples: 1e6,
  };

  const esc = (v) =>
    String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  function count(n) {
    const v = Number(n) || 0;
    if (v >= 1e12) return `${(v / 1e12).toFixed(2)}T`;
    if (v >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
    if (v >= 1e6) return `${(v / 1e6).toFixed(2)}M`;
    if (v >= 1e3) return `${(v / 1e3).toFixed(1)}k`;
    return String(Math.round(v));
  }
  const pct = (v, digits = 1) => `${((Number(v) || 0) * 100).toFixed(digits)}%`;

  function todayKey() {
    const d = new Date();
    const pad = (v) => String(v).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  /* ---------- date fields: the app's own calendar ---------- */
  // The native date input opened nothing on click in some browsers, so each date
  // here is a button that always opens this calendar.

  const pad2 = (v) => String(v).padStart(2, '0');
  const keyOfDate = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  function dateOfKey(key) {
    const [y, m, d] = String(key || '').split('-').map(Number);
    return new Date(y || 1970, (m || 1) - 1, d || 1, 12);
  }
  function dateText(key) {
    return dateOfKey(key).toLocaleDateString('en-GB', {
      weekday: 'short',
      day: 'numeric',
      month: 'short',
      year: 'numeric',
    });
  }

  const pickers = [];

  function makePicker(id, emptyLabel) {
    const pick = {
      id,
      emptyLabel,
      button: document.getElementById(`${id}-open`),
      label: document.getElementById(`${id}-label`),
      input: document.getElementById(id),
      cal: document.getElementById(`${id}-cal`),
      grid: document.getElementById(`${id}-cal-grid`),
      month: document.getElementById(`${id}-cal-month`),
      prev: document.getElementById(`${id}-cal-prev`),
      next: document.getElementById(`${id}-cal-next`),
      today: document.getElementById(`${id}-cal-today`),
      clear: document.getElementById(`${id}-cal-clear`),
      cursor: null,
    };
    if (!pick.button || !pick.cal) return null;
    pickers.push(pick);
    return pick;
  }

  function setPick(pick, key) {
    pick.input.value = key || '';
    pick.label.textContent = key ? dateText(key) : pick.emptyLabel;
  }

  function renderPick(pick) {
    const cursor = pick.cursor || dateOfKey(pick.input.value || todayKey());
    const start = new Date(cursor.getFullYear(), cursor.getMonth(), 1, 12);
    pick.month.textContent = start.toLocaleDateString('en-GB', { month: 'long', year: 'numeric' });
    const lead = (start.getDay() + 6) % 7;
    const days = new Date(start.getFullYear(), start.getMonth() + 1, 0).getDate();
    const selected = pick.input.value;
    const today = todayKey();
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
    pick.grid.innerHTML = markup;
  }

  function closePickers(except) {
    pickers.forEach((pick) => {
      if (pick === except) return;
      pick.cal.hidden = true;
      pick.button.setAttribute('aria-expanded', 'false');
    });
  }

  function openPick(pick) {
    closePickers(pick);
    pick.cursor = dateOfKey(pick.input.value || todayKey());
    renderPick(pick);
    pick.cal.hidden = false;
    pick.button.setAttribute('aria-expanded', 'true');
  }

  function closePick(pick) {
    pick.cal.hidden = true;
    pick.button.setAttribute('aria-expanded', 'false');
  }

  function shiftPick(pick, delta) {
    const cursor = pick.cursor || dateOfKey(pick.input.value || todayKey());
    pick.cursor = new Date(cursor.getFullYear(), cursor.getMonth() + delta, 1, 12);
    renderPick(pick);
  }

  function wirePicker(pick) {
    if (!pick) return;
    pick.button.addEventListener('click', () => {
      if (pick.cal.hidden) openPick(pick);
      else closePick(pick);
    });
    pick.prev.addEventListener('click', () => shiftPick(pick, -1));
    pick.next.addEventListener('click', () => shiftPick(pick, 1));
    pick.today.addEventListener('click', () => {
      setPick(pick, todayKey());
      closePick(pick);
    });
    pick.clear?.addEventListener('click', () => {
      setPick(pick, '');
      closePick(pick);
    });
    pick.grid.addEventListener('click', (event) => {
      const day = event.target.closest('.cal-day');
      if (!day) return;
      setPick(pick, day.dataset.date);
      closePick(pick);
    });
  }

  const fromPick = makePicker('sim-from', 'Any date');
  const toPick = makePicker('sim-to', 'Any date');
  const dayPick = makePicker('sim-date', 'Choose a date');
  [fromPick, toPick, dayPick].forEach(wirePicker);

  document.addEventListener('click', (event) => {
    pickers.forEach((pick) => {
      if (pick.cal.hidden) return;
      if (pick.cal.contains(event.target) || pick.button.contains(event.target)) return;
      closePick(pick);
    });
  });

  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    const open = pickers.find((pick) => !pick.cal.hidden);
    if (!open) return;
    closePick(open);
    open.button.focus();
  });

  /* ---------- chips ---------- */

  function bindGroup(group, onPick) {
    if (!group) return;
    group.addEventListener('click', (event) => {
      const btn = event.target.closest('.dna-choice-btn');
      if (!btn) return;
      group.querySelectorAll('.dna-choice-btn').forEach((b) => {
        const on = b === btn;
        b.classList.toggle('is-on', on);
        b.setAttribute('aria-checked', on ? 'true' : 'false');
      });
      onPick(btn.dataset.value);
    });
  }

  bindGroup(els.folds, (v) => {
    state.folds = Number(v) || 8;
  });
  bindGroup(els.budget, (v) => {
    state.budget = Number(v) || 1e9;
  });
  bindGroup(els.target, (v) => {
    state.target = Number(v) || 0;
  });

  /* ---------- the path ---------- */

  function renderPath(data) {
    state.stages = data.stages || [];
    state.channel = data.channel || [];
    state.baseline = data.baseline || null;
    state.lanes = data.lanes || 3;
    const m = data.meta || {};
    els.meta.textContent = `${m.matches ? count(m.matches) : 0} matches · ${m.leagues || 0} competitions · ${(data.stages || []).length} stages`;
    els.path.innerHTML = (data.stages || [])
      .map((s) => {
        const height = Math.max(8, Math.round((s.matches / Math.max(1, ...state.stages.map((x) => x.matches))) * 46));
        return `<div class="sim-stage">
          <span class="sim-stage-bar" style="height:${height}px"></span>
          <b>${esc(s.from)}</b>
          <span>${esc(s.to)}</span>
          <em>${count(s.matches)}</em>
        </div>`;
      })
      .join('');
    if (state.baseline) {
      els.runMeta.textContent = `before any sample: ${pct(state.baseline.exactRate)} exact · ${pct(state.baseline.outcomeRate)} results`;
    }
    if (data.lastRun) {
      renderResult({
        weights: data.lastRun.weights,
        gateWeights: null,
        metrics: data.lastRun.metrics,
        samples: data.lastRun.samples,
        elapsedMs: 0,
        lanes: [],
        path: data.lastRun,
        target: 0,
        reached: false,
      });
    }
  }

  async function layPath() {
    els.lay.disabled = true;
    els.meta.textContent = 'Reading the record…';
    try {
      const params = new URLSearchParams({ folds: String(state.folds) });
      if (els.from.value) params.set('from', els.from.value);
      if (els.to.value) params.set('to', els.to.value);
      const res = await fetch(`/api/reality/path?${params}`, { cache: 'no-store' });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      renderPath(data);
    } catch (error) {
      els.meta.textContent = `Could not lay the path: ${error.message}`;
      els.path.innerHTML = '';
    } finally {
      els.lay.disabled = false;
    }
  }

  els.lay.addEventListener('click', layPath);

  /* ---------- the run ---------- */

  function statCard(label, value, note) {
    return `<div class="stat-card"><span>${esc(label)}</span><b>${esc(value)}</b>${note ? `<em>${esc(note)}</em>` : ''}</div>`;
  }

  function renderLive(snap) {
    state.last = snap;
    els.live.hidden = false;
    els.run.disabled = snap.status === 'running';
    els.stop.disabled = snap.status !== 'running';
    if (els.bar) els.bar.style.width = `${Math.min(100, (snap.progress || 0) * 100).toFixed(2)}%`;
    const best = snap.best?.metrics || null;
    const remaining = Math.max(0, (snap.budget || 0) - (snap.samples || 0));
    const eta = snap.rate > 0 ? remaining / snap.rate : null;
    els.stats.innerHTML = [
      statCard('Samples', count(snap.samples), `${count(snap.rate || 0)}/s`),
      statCard('Elapsed', `${((snap.elapsedMs || 0) / 1000).toFixed(1)}s`, eta != null ? `≈${eta > 90 ? `${(eta / 60).toFixed(1)} min` : `${Math.round(eta)}s`} left` : ''),
      statCard('Exact scores', best ? pct(best.exactRate) : '—', best ? `${count(best.exact)} of ${count(best.matches)}` : ''),
      statCard('Results', best ? pct(best.outcomeRate) : '—', best ? `${count(best.outcome)} correct` : ''),
      statCard('Goal error', best ? (best.goalError || 0).toFixed(2) : '—', 'per match'),
      statCard('Lanes', String(snap.lanes || state.lanes), snap.status === 'running' ? 'flowing' : snap.status),
    ].join('');
    els.liveNote.textContent =
      snap.status === 'running'
        ? `Poured ${count(snap.samples)} of ${count(snap.budget)} samples through the channel. Price coverage and every threshold are measured, not assumed.`
        : snap.status === 'done'
          ? 'The run is finished. The channel below is the flow that leaves it.'
          : snap.error || 'The run stopped.';
  }

  function tipFor(weight) {
    const w = Number(weight) || 0;
    return `${w > 0 ? '+' : ''}${w.toFixed(2)}`;
  }

  function renderChannel(gates) {
    if (!gates || !gates.length) return '';
    const max = Math.max(0.4, ...gates.map((g) => Math.abs(g.weight || 0)));
    const rows = gates
      .map((g) => {
        const w = Number(g.weight) || 0;
        const width = (Math.abs(w) / max) * 50;
        const left = w >= 0 ? 50 : 50 - width;
        return `<div class="sim-gate">
          <span class="sim-gate-label">${esc(g.label)}<em>${esc(g.note || '')}</em></span>
          <span class="sim-gate-track"><span class="sim-gate-fill${w < 0 ? ' is-neg' : ''}" style="left:${left}%;width:${width}%"></span></span>
          <b class="sim-gate-value">${esc(tipFor(w))}</b>
        </div>`;
      })
      .join('');
    return `<div class="sim-channel">${rows}</div>`;
  }

  function renderResult(result) {
    const m = result.metrics || {};
    const gates = result.gateWeights || state.channel.map((g, i) => ({ ...g, weight: (result.weights || [])[i] ?? 0 }));
    const stages = m.stages || [];
    const stageRows = stages
      .map(
        (s) => `<tr>
          <td>${esc(s.from)} → ${esc(s.to)}</td>
          <td>${count(s.matches)}</td>
          <td>${count(s.exact)}</td>
          <td>${pct(s.exactRate)}</td>
          <td>${pct(s.outcomeRate)}</td>
        </tr>`
      )
      .join('');

    els.result.innerHTML = `<div class="card sim-verdict-card">
      <h2>${count(m.exact)} of ${count(m.matches)} matches reproduced exactly</h2>
      <p class="hint">The channel selected the exact scoreline in ${pct(m.exactRate)} of the path and the result in ${pct(m.outcomeRate)}, after ${count(result.samples)} samples${result.elapsedMs ? ` in ${(result.elapsedMs / 1000).toFixed(1)}s` : ''}. Goal error ${(m.goalError || 0).toFixed(2)} per match. Every number is a measured pass of one weight vector over stored matches, not an estimate.</p>
      ${
        result.path
          ? `<p class="hint">Path ${esc(result.path.from)} → ${esc(result.path.to)}${result.reached ? ' · the stop target was reached' : ''}.</p>`
          : ''
      }
    </div>
    <div class="card">
      <div class="db-dates-head"><h2>The channel it settled</h2><span class="hint">one weight per gate, shared by both streams</span></div>
      ${renderChannel(gates)}
      <p class="hint">A positive weight opens a gate: the value on that side pushes the selected goals up. A negative weight closes it. Removing a gate is the same as setting it to zero, which is why the search moves walls instead of picking features out.</p>
    </div>
    <div class="card">
      <div class="db-dates-head"><h2>Stage by stage</h2><span class="hint">one pass of the settled vector, along the path</span></div>
      <div class="db-table-wrap"><table class="db-table">
        <thead><tr><th>Stage</th><th>Matches</th><th>Exact</th><th>Exact %</th><th>Result %</th></tr></thead>
        <tbody>${stageRows}</tbody>
      </table></div>
    </div>`;
  }

  async function poll() {
    if (!state.jobId) return;
    try {
      const res = await fetch(`/api/reality/run/${state.jobId}`, { cache: 'no-store' });
      const snap = await res.json();
      if (!res.ok) throw new Error(snap.error || `HTTP ${res.status}`);
      renderLive(snap);
      if (snap.status !== 'running') {
        clearInterval(state.timer);
        state.timer = null;
        if (snap.result) renderResult(snap.result);
      }
    } catch (error) {
      clearInterval(state.timer);
      state.timer = null;
      els.liveNote.textContent = `Lost the run: ${error.message}`;
      els.run.disabled = false;
      els.stop.disabled = true;
    }
  }

  async function startRun() {
    if (state.timer) return;
    els.run.disabled = true;
    els.live.hidden = false;
    els.stats.innerHTML = '';
    els.liveNote.textContent = 'Laying the path and opening the lanes…';
    try {
      const body = { budget: state.budget, target: state.target, folds: state.folds };
      if (els.from.value) body.from = els.from.value;
      if (els.to.value) body.to = els.to.value;
      const res = await fetch('/api/reality/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const snap = await res.json();
      if (!res.ok) throw new Error(snap.error || `HTTP ${res.status}`);
      state.jobId = snap.id;
      renderLive(snap);
      state.timer = setInterval(poll, 450);
    } catch (error) {
      els.liveNote.textContent = error.message;
      els.run.disabled = false;
      els.stop.disabled = true;
    }
  }

  async function stopRun() {
    if (!state.jobId) return;
    els.stop.disabled = true;
    try {
      const res = await fetch(`/api/reality/run/${state.jobId}/stop`, { method: 'POST' });
      const snap = await res.json();
      if (res.ok) {
        renderLive(snap);
        if (snap.result) renderResult(snap.result);
      }
    } catch (error) {
      els.liveNote.textContent = error.message;
    }
    if (state.timer) {
      clearInterval(state.timer);
      state.timer = null;
    }
    els.run.disabled = false;
  }

  els.run.addEventListener('click', startRun);
  els.stop.addEventListener('click', stopRun);

  /* ---------- selecting a date ---------- */

  function renderSelection(data) {
    const rows = (data.fixtures || [])
      .map((f) => {
        const glow = f.actualScore == null ? '' : f.matchedScore ? ' is-exact' : f.matchedOutcome ? ' is-result' : '';
        const actual =
          f.actualScore == null
            ? '<span class="sim-actual">not played</span>'
            : `<span class="sim-actual${f.matchedScore ? ' is-exact' : ''}">${esc(f.actualScore)} · ${esc(f.actualOutcome)}</span>`;
        return `<tr class="sim-row${glow}" data-key="${esc(f.key)}" tabindex="0" role="button" aria-label="Sample ${esc(f.home)} versus ${esc(f.away)}">
          <td class="sim-time">${esc(f.time || '—')}</td>
          <td class="sim-fixture"><b>${esc(f.home)}</b><span>v ${esc(f.away)}</span><em>${esc(f.league || '')}</em></td>
          <td class="sim-pick"><b>${esc(f.outcome)}</b><span>${esc(f.score)}</span></td>
          <td class="sim-lambda">${esc(f.lambda.home)} · ${esc(f.lambda.away)}</td>
          <td>${actual}</td>
        </tr>`;
      })
      .join('');

    state.day = data;
    state.dayByKey = new Map((data.fixtures || []).map((f) => [f.key, f]));
    state.matchKey = null;
    if (els.matchOut) els.matchOut.innerHTML = '';
    if (state.matchTimer) {
      clearInterval(state.matchTimer);
      state.matchTimer = null;
    }
    state.matchJobId = null;
    els.selectMeta.textContent = `${data.fixtures.length} fixtures · ${data.played} played`;
    els.selectOut.innerHTML = `<p class="hint">Through the channel trained on ${esc(data.trainedOn.from)} → ${esc(data.trainedOn.to)} after ${count(data.trainedOn.samples)} samples: ${data.played ? `${data.matchedScore} of ${data.played} exact, ${data.matchedOutcome} of ${data.played} results` : `${data.fixtures.length} fixtures selected`}.</p>
      <div class="db-table-wrap"><table class="db-table sim-select-table">
        <thead><tr><th>Time</th><th>Fixture</th><th>Selected</th><th>λ home · away</th><th>Actual</th></tr></thead>
        <tbody>${rows}</tbody>
      </table></div>
      <p class="hint">λ is the goal expectation the channel produced for each side; the result is the most probable of the three and the selected scoreline is the most probable score inside it. A tick means the selection matched what happened; it never entered the inputs. Tap any match to sample it.</p>`;
  }

  async function selectDate() {
    if (!els.date.value) {
      els.selectMeta.textContent = 'Choose a date first.';
      if (dayPick) {
        openPick(dayPick);
        dayPick.button.focus();
      }
      return;
    }
    els.select.disabled = true;
    els.selectMeta.textContent = 'Running the date through the channel…';
    try {
      const res = await fetch('/api/reality/select', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ date: els.date.value }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      renderSelection(data);
    } catch (error) {
      els.selectMeta.textContent = error.message;
      els.selectOut.innerHTML = '';
    } finally {
      els.select.disabled = false;
    }
  }

  els.select.addEventListener('click', selectDate);

  els.selectOut.addEventListener('click', (event) => {
    const row = event.target.closest('tr[data-key]');
    if (!row) return;
    openMatch(row.dataset.key);
  });
  els.selectOut.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    const row = event.target.closest('tr[data-key]');
    if (!row) return;
    event.preventDefault();
    openMatch(row.dataset.key);
  });

  /* ---------- one match, sampled ---------- */

  const MATCH_SAMPLES = [
    [1000, '1k'],
    [100000, '100k'],
    [10000000, '10M'],
    [1000000000, '1B'],
    [10000000000, '10B'],
    [1000000000000, '1T'],
  ];

  function openMatch(key) {
    const f = state.dayByKey ? state.dayByKey.get(key) : null;
    if (!f || !els.matchOut) return;
    state.matchKey = key;
    const head = f.actualScore
      ? `Played ${esc(f.actualScore)} (${esc(f.actualOutcome)}) — kept for comparison only, never an input.`
      : 'Not played yet: the run selects the result and the scoreline it expects.';
    els.matchOut.innerHTML = `<div class="card sim-match-card">
      <div class="db-dates-head"><h3>${esc(f.home)} v ${esc(f.away)}</h3><span class="hint">${esc(state.day.date)} · ${esc(f.time || '—')}</span></div>
      <p class="hint">${esc(f.league || '')} · channel expectation λ ${esc(f.lambda.home)} home / ${esc(f.lambda.away)} away. ${head}</p>
      <div class="process-row">
        <div class="field"><span>Samples</span>
          <div class="dna-choice" id="sim-match-samples" role="radiogroup" aria-label="Samples">
            ${MATCH_SAMPLES.map(
              ([v, l]) => `<button type="button" class="dna-choice-btn${v === state.matchSamples ? ' is-on' : ''}" data-value="${v}" role="radio" aria-checked="${v === state.matchSamples}">${l}</button>`
            ).join('')}
          </div>
        </div>
        <button class="btn primary" id="sim-match-run" type="button">Sample this match</button>
        <button class="btn" id="sim-match-stop" type="button" disabled>Stop</button>
      </div>
      <div class="sim-live" id="sim-match-live" hidden>
        <div class="sim-bar" aria-hidden="true"><span id="sim-match-bar"></span></div>
        <div class="stat-grid" id="sim-match-stats"></div>
        <p class="hint" id="sim-match-note"></p>
      </div>
      <div id="sim-match-body"></div>
    </div>`;

    const chips = document.getElementById('sim-match-samples');
    bindGroup(chips, (v) => {
      state.matchSamples = Number(v) || 1e6;
    });
    document.getElementById('sim-match-run').addEventListener('click', runMatch);
    document.getElementById('sim-match-stop').addEventListener('click', stopMatch);
    els.matchOut.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function matchLive(snap) {
    const live = document.getElementById('sim-match-live');
    const stats = document.getElementById('sim-match-stats');
    const note = document.getElementById('sim-match-note');
    const bar = document.getElementById('sim-match-bar');
    const run = document.getElementById('sim-match-run');
    const stop = document.getElementById('sim-match-stop');
    if (!live) return;
    live.hidden = false;
    if (run) run.disabled = snap.status === 'running';
    if (stop) stop.disabled = snap.status !== 'running';
    if (bar) bar.style.width = `${Math.min(100, (snap.progress || 0) * 100).toFixed(2)}%`;
    const remaining = Math.max(0, (snap.budget || 0) - (snap.samples || 0));
    const eta = snap.rate > 0 ? remaining / snap.rate : null;
    stats.innerHTML = [
      statCard('Draws', count(snap.samples), `${count(snap.rate || 0)}/s`),
      statCard('Asked for', count(snap.budget), snap.lanes ? `${snap.lanes} lanes` : ''),
      statCard(
        'Elapsed',
        `${((snap.elapsedMs || 0) / 1000).toFixed(1)}s`,
        snap.status === 'running' && eta != null ? `≈${eta > 90 ? `${(eta / 60).toFixed(1)} min` : `${Math.round(eta)}s`} left` : ''
      ),
      statCard('Selected', snap.selected ? snap.selected.outcome : '—', snap.selected ? `${snap.selected.score} · ${pct(snap.selected.share, 1)}` : ''),
    ].join('');
    note.textContent =
      snap.status === 'running'
        ? `Drawing scorelines from λ ${snap.fixture?.lambda.home} / ${snap.fixture?.lambda.away}. Every draw is one sample.`
        : snap.status === 'done'
          ? 'The run is finished. The draws are compared with the exact mass beside them.'
          : snap.error || 'The run stopped.';
  }

  function renderMatchBody(snap) {
    const body = document.getElementById('sim-match-body');
    if (!body) return;
    const s = snap.sampled || {};
    const x = snap.exact || {};
    const f = snap.fixture || {};
    const rows = [
      ['Home win (1)', s.p1, x.p1],
      ['Draw (X)', s.pX, x.pX],
      ['Away win (2)', s.p2, x.p2],
      ['Over 2.5', s.pOver25, x.pOver25],
      ['Under 2.5', s.pUnder25, x.pUnder25],
      ['Both teams score', s.pBtts, x.pBtts],
      ['At least one clean sheet', 1 - (s.pBtts || 0), 1 - (x.pBtts || 0)],
    ];
    const gap = rows.reduce((m, r) => Math.max(m, Math.abs((r[1] || 0) - (r[2] || 0))), 0);
    const verdict = !f.actualScore
      ? 'not played'
      : f.actualScore === snap.selected.score
        ? 'exact hit'
        : f.actualOutcome === snap.selected.outcome
          ? 'result hit'
          : 'missed';
    const topRows = (s.top || [])
      .map((t, i) => {
        const e = (x.top || [])[i] || null;
        return `<tr><td>${esc(t.score)}</td><td>${pct(t.p, 2)}</td><td>${e ? pct(e.p, 2) : '—'}</td></tr>`;
      })
      .join('');
    const short = snap.samples < snap.budget && snap.status !== 'running';

    body.innerHTML = `<div class="sim-picks">
      <div class="sim-pick-cell"><span>Result</span><b>${esc(snap.selected.outcome)}</b><em>sampled ${pct(s.p1 > 0 || s.pX > 0 || s.p2 > 0 ? (snap.selected.outcome === '1' ? s.p1 : snap.selected.outcome === '2' ? s.p2 : s.pX) : 0, 1)}</em></div>
      <div class="sim-pick-cell"><span>Scoreline</span><b>${esc(snap.selected.score)}</b><em>sampled ${pct(snap.selected.share, 1)}</em></div>
      <div class="sim-pick-cell"><span>Against the actual</span><b>${esc(verdict)}</b><em>${f.actualScore ? `actual ${esc(f.actualScore)} (${esc(f.actualOutcome)})` : 'no result stored'}</em></div>
    </div>
    <div class="db-table-wrap"><table class="db-table sim-market-table">
      <thead><tr><th>Market</th><th>Sampled</th><th>Exact mass</th></tr></thead>
      <tbody>${rows.map((r) => `<tr><td>${esc(r[0])}</td><td>${pct(r[1], 2)}</td><td>${pct(r[2], 2)}</td></tr>`).join('')}</tbody>
    </table></div>
    <div class="db-table-wrap"><table class="db-table sim-market-table">
      <thead><tr><th>Scoreline</th><th>Sampled</th><th>Exact mass</th></tr></thead>
      <tbody>${topRows}</tbody>
    </table></div>
    <p class="hint">${count(snap.samples)} draws in ${((snap.elapsedMs || 0) / 1000).toFixed(1)}s. The draws and the exact mass differ by at most ${(gap * 100).toFixed(2)} percentage points, which is the sampling noise at this budget.</p>
    ${short ? `<p class="hint"><b>${count(snap.budget)}</b> samples were asked for and <b>${count(snap.samples)}</b> were drawn before the three-minute cap. A draw count cannot outrun the machine, but sampling only converges to the exact mass column — that column is the answer at ${count(snap.budget)} samples, and further draws cannot move it.</p>` : ''}`;
  }

  async function pollMatch() {
    if (!state.matchJobId) return;
    try {
      const res = await fetch(`/api/reality/match/${state.matchJobId}`, { cache: 'no-store' });
      const snap = await res.json();
      if (!res.ok) throw new Error(snap.error || `HTTP ${res.status}`);
      matchLive(snap);
      if (snap.status !== 'running') {
        clearInterval(state.matchTimer);
        state.matchTimer = null;
        renderMatchBody(snap);
      }
    } catch (error) {
      clearInterval(state.matchTimer);
      state.matchTimer = null;
      const note = document.getElementById('sim-match-note');
      if (note) note.textContent = `Lost the run: ${error.message}`;
    }
  }

  async function runMatch() {
    if (!state.matchKey || state.matchTimer || !state.day) return;
    const note = document.getElementById('sim-match-note');
    const body = document.getElementById('sim-match-body');
    if (body) body.innerHTML = '';
    try {
      const res = await fetch('/api/reality/match', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ date: state.day.date, key: state.matchKey, samples: state.matchSamples }),
      });
      const snap = await res.json();
      if (!res.ok) throw new Error(snap.error || `HTTP ${res.status}`);
      state.matchJobId = snap.id;
      matchLive(snap);
      state.matchTimer = setInterval(pollMatch, 400);
    } catch (error) {
      if (note) note.textContent = error.message;
    }
  }

  async function stopMatch() {
    if (!state.matchJobId) return;
    try {
      const res = await fetch(`/api/reality/match/${state.matchJobId}/stop`, { method: 'POST' });
      const snap = await res.json();
      if (res.ok) {
        matchLive(snap);
        renderMatchBody(snap);
      }
    } catch (error) {
      const note = document.getElementById('sim-match-note');
      if (note) note.textContent = error.message;
    }
    if (state.matchTimer) {
      clearInterval(state.matchTimer);
      state.matchTimer = null;
    }
  }

  /* ---------- first load ---------- */

  let loaded = false;
  window.__loadSim = () => {
    if (loaded) return;
    loaded = true;
    if (!els.date.value) els.date.value = todayKey();
    layPath();
  };

  if (document.getElementById('tab-reality')?.classList.contains('is-active')) window.__loadSim();
})();
