'use strict';

/* Incidents: for one date, each fixture's chance of four goal-flow incidents,
 * ranked by the average chance.
 *
 * The four incidents are the ones the factor ledger scored above 0.55:
 * 3+ goals, 4+ goals, a goal in both halves, and 3+ second-half goals.
 * Every chance comes from the pre-match factors that scored in the ledger.
 * A finished match shows the stored result and marks each incident that hit.
 */
(function () {
  const el = (id) => document.getElementById(id);
  const dateEl = el('inc-date');
  const limitEl = el('inc-limit');
  const runBtn = el('inc-run');
  const metaEl = el('inc-meta');
  const outEl = el('inc-out');
  const emptyEl = el('inc-empty');
  if (!runBtn || !dateEl) return;

  const esc = (v) =>
    String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const pct = (v) => {
    const n = Number(v);
    return Number.isFinite(n) ? `${Math.round(n * 100)}%` : '–';
  };
  const count = (v) => (Number.isFinite(Number(v)) ? Number(v).toLocaleString() : '–');

  function todayKey() {
    const d = new Date();
    const pad = (v) => String(v).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }
  if (!dateEl.value) dateEl.value = todayKey();

  let running = false;
  let lastKey = null;

  const ITEMS = [
    { key: 'goals3', label: '3+ goals' },
    { key: 'goals4', label: '4+ goals' },
    { key: 'bothHalves', label: 'a goal in both halves' },
    { key: 'second3', label: '3+ second-half goals' },
  ];

  function hits(played) {
    if (!played || played.htHome === null || played.htHome === undefined) return null;
    const ft = played.home + played.away;
    const ht = played.htHome + played.htAway;
    return { goals3: ft >= 3, goals4: ft >= 4, bothHalves: ht > 0 && ft - ht > 0, second3: ft - ht >= 3 };
  }

  function studyBlock(study) {
    if (!study) return '';
    const rows = ITEMS.map((inc) => {
      const m = (study.metrics || {})[inc.key] || {};
      return `<tr><td>${esc(inc.label)}</td><td class="lg-num">${pct(m.base)}</td>
        <td class="lg-num">${Number.isFinite(m.auc) ? m.auc.toFixed(3) : '–'}</td>
        <td class="lg-num">${Number.isFinite(m.meanPredicted) ? pct(m.meanPredicted) : '–'}</td></tr>`;
    }).join('');
    const split = study.split || {};
    return `<details class="lg-study">
      <summary>The model · ${count(study.trainedOn)} training matches · held-out test ${count(split.test)} matches</summary>
      <table class="lg-table">
        <thead><tr><th>Incident</th><th class="lg-num">Base rate</th><th class="lg-num">Held-out AUC</th><th class="lg-num">Mean chance</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
      <p class="hint lg-note">Base rate is how often the incident happened in the test window. AUC is how well the
        chance orders the matches: 0.50 is a coin flip. Mean chance is the average the model predicted for the same
        window. The training split is every stored match before ${esc(split.at || '2025-07-01')}; the test window is
        after it. The inputs are the five factor groups from the ledger: market prices, league scoring rate, form and
        quality, rest, and player availability. A missing input counts as the training average, not a guess.</p>
    </details>`;
  }

  function pickRow(pick, index) {
    const actual = hits(pick.played);
    const played = pick.played
      ? `<span class="lg-played">finished ${pick.played.home}–${pick.played.away}</span>`
      : '';
    const marks = ITEMS.map((inc) => {
      const mark = actual ? (actual[inc.key] ? ' ✓' : ' ✗') : '';
      return `<span><b>${pct(pick.chances[inc.key])}</b> ${esc(inc.label)}${mark}</span>`;
    }).join('');
    return `<li class="lg-item">
      <div class="lg-rank">${index + 1}</div>
      <div class="lg-body">
        <div class="lg-top">
          <span class="lg-teams"><b>${esc(pick.home)}</b> <em>v</em> <b>${esc(pick.away)}</b></span>
          ${pick.time ? `<span class="lg-time">${esc(pick.time)}</span>` : ''}
          ${played}
        </div>
        <div class="lg-meta">${esc(pick.league || '')}${pick.country ? ` · ${esc(pick.country)}` : ''} · card score ${pct(pick.score)}</div>
        <div class="lg-nums">
          <span class="lg-split">${marks}</span>
        </div>
      </div>
    </li>`;
  }

  function render(data) {
    const asked = Math.max(1, Math.round(Number(limitEl.value) || 16));
    const picks = data.picks || [];
    metaEl.textContent =
      `${data.fixtures} fixture${data.fixtures === 1 ? '' : 's'} on the card for ${data.date} · `
      + `listing ${picks.length} of ${asked}`
      + (picks.length < asked && data.fixtures > picks.length ? ' · this date has no more fixtures' : '');

    const notes = [
      `<p class="hint lg-note">Each match gets a chance of four incidents: 3+ goals, 4+ goals, a goal in both halves,
      and 3+ second-half goals. The card is ranked by the average of the four. These are measured chances, not promises:
      across the record ${pct((data.base || {}).goals4)} of matches reach 4+ goals and ${pct((data.base || {}).second3)}
      score 3+ after the break.</p>`,
      studyBlock(data.study),
    ];

    if (!picks.length) {
      outEl.innerHTML = notes.join('')
        + '<p class="hint">No fixtures are stored for this date. Process the date first, or choose another day.</p>';
      return;
    }
    outEl.innerHTML = notes.join('') + `<ol class="lg-list">${picks.map(pickRow).join('')}</ol>`;
  }

  async function run() {
    if (running) return;
    const date = String(dateEl.value || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      metaEl.textContent = 'Choose a date first.';
      return;
    }
    const wanted = Math.round(Number(limitEl.value));
    const limit = Number.isFinite(wanted) && wanted > 0 ? Math.min(100, wanted) : 16;
    limitEl.value = String(limit);

    running = true;
    runBtn.disabled = true;
    runBtn.textContent = 'Reading…';
    metaEl.textContent = 'Reading the stored record…';
    if (emptyEl) emptyEl.hidden = true;
    try {
      const res = await fetch('/api/incidents', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ date, limit }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Could not read that date.');
      lastKey = `${date}|${limit}`;
      render(data);
    } catch (error) {
      metaEl.textContent = error.message;
      outEl.innerHTML = '';
    } finally {
      running = false;
      runBtn.disabled = false;
      runBtn.textContent = 'Pick matches';
    }
  }

  runBtn.addEventListener('click', run);
  dateEl.addEventListener('change', () => {
    if (lastKey) run();
  });
  limitEl.addEventListener('change', () => {
    if (lastKey) run();
  });

  window.__loadIncidents = function () {
    if (!lastKey) run();
  };
})();
