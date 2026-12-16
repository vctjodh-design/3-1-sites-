'use strict';

/* Analysis: for one date, every fixture gets a full pre-match prediction and
 * the day is ranked by the confidence of the result call.
 *
 * The model reads only the pre-match factor groups that scored in the factor
 * ledger: market prices, league scoring rate, form and quality, rest, and
 * player availability. Every number is a measured chance, not a promise.
 * A finished match shows its stored score, marks the result call and marks
 * each goal line that hit.
 */
(function () {
  const el = (id) => document.getElementById(id);
  const dateEl = el('an-date');
  const runBtn = el('an-run');
  const metaEl = el('an-meta');
  const outEl = el('an-out');
  if (!runBtn || !dateEl) return;

  const esc = (v) =>
    String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const pct = (v) => {
    const n = Number(v);
    return Number.isFinite(n) ? `${Math.round(n * 100)}%` : '–';
  };
  const count = (v) => (Number.isFinite(Number(v)) ? Number(v).toLocaleString() : '–');
  const num = (v, d = 2) => (Number.isFinite(Number(v)) ? Number(v).toFixed(d) : '–');

  function todayKey() {
    const d = new Date();
    const pad = (v) => String(v).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }
  if (!dateEl.value) dateEl.value = todayKey();

  let running = false;
  let lastDate = null;

  const LINES = [
    { key: 'over15', label: 'Over 1.5', hit: (f, a) => f + a >= 2 },
    { key: 'over25', label: 'Over 2.5', hit: (f, a) => f + a >= 3 },
    { key: 'over35', label: 'Over 3.5', hit: (f, a) => f + a >= 4 },
    { key: 'btts', label: 'Both score', hit: (f, a) => f > 0 && a > 0 },
  ];
  const PICK_LABEL = { home: 'Home win', draw: 'Draw', away: 'Away win' };

  function outcomeOf(played) {
    if (!played) return null;
    return played.home > played.away ? 'home' : played.home === played.away ? 'draw' : 'away';
  }

  function studyBlock(study) {
    if (!study) return '';
    const m = study.metrics || {};
    const res = m.result || {};
    const goals = m.goals || {};
    const lines = m.lines || {};
    const split = study.split || {};
    const lineRows = LINES.map((line) => {
      const x = lines[line.key] || {};
      return `<tr><td>${esc(line.label)}</td><td class="lg-num">${pct(x.base)}</td>
        <td class="lg-num">${pct(x.meanPredicted)}</td>
        <td class="lg-num">${Number.isFinite(x.auc) ? x.auc.toFixed(3) : '–'}</td>
        <td class="lg-num">${Number.isFinite(x.brierSkill) ? x.brierSkill.toFixed(3) : '–'}</td></tr>`;
    }).join('');
    const goalRow = goals.total || {};
    return `<details class="lg-study">
      <summary>The model · ${count(study.trainedOn)} training matches · held-out test ${count(split.test)} matches</summary>
      <table class="lg-table">
        <thead><tr><th>Result call</th><th class="lg-num">Accuracy</th><th class="lg-num">Mean top chance</th><th class="lg-num">Log loss skill</th></tr></thead>
        <tbody><tr><td>Home win / draw / away win</td>
          <td class="lg-num">${pct(res.accuracy)}</td>
          <td class="lg-num">${pct(res.topMean)}</td>
          <td class="lg-num">${Number.isFinite(res.logLossSkill) ? res.logLossSkill.toFixed(3) : '–'}</td></tr></tbody>
      </table>
      <table class="lg-table" style="margin-top:10px">
        <thead><tr><th>Goal line</th><th class="lg-num">Base rate</th><th class="lg-num">Mean chance</th><th class="lg-num">Held-out AUC</th><th class="lg-num">Brier skill</th></tr></thead>
        <tbody>${lineRows}</tbody>
      </table>
      <p class="hint lg-note" style="margin-top:8px">Expected total goals: mean error ${num(goalRow.mae, 3)} goals;
        predicted ${num(goalRow.meanPredicted, 2)} against actual ${num(goalRow.meanActual, 2)}.
        AUC orders the matches: 0.50 is a coin flip. Log loss skill compares the result call with the league's
        home / draw / away base rates. The training split is every stored match before ${esc(split.at || '2025-07-01')};
        the test window is after it. The inputs are the five pre-match factor groups from the ledger: market prices,
        league scoring rate, form and quality, rest, and player availability. A missing input counts as the training
        average, not a guess.</p>
    </details>`;
  }

  function pickRow(pick, index) {
    const played = pick.played;
    const actual = outcomeOf(played);
    const resultMark = actual ? (actual === pick.pick ? ' ✓' : ' ✗') : '';
    const playedTag = played
      ? `<span class="lg-played">finished ${played.home}–${played.away}</span>`
      : '';
    const lineMarks = LINES.map((line) => {
      const mark = played ? (line.hit(played.home, played.away) ? ' ✓' : ' ✗') : '';
      return `<span><b>${pct(pick.lines[line.key])}</b> ${esc(line.label)}${mark}</span>`;
    }).join('');
    const scores = (pick.scores || []).map((s) => `${esc(s.score)} ${pct(s.p)}`).join(' · ');
    return `<li class="lg-item">
      <div class="lg-rank">${index + 1}</div>
      <div class="lg-body">
        <div class="lg-top">
          <span class="lg-teams"><b>${esc(pick.home)}</b> <em>v</em> <b>${esc(pick.away)}</b></span>
          ${pick.time ? `<span class="lg-time">${esc(pick.time)}</span>` : ''}
          ${playedTag}
        </div>
        <div class="lg-meta">${esc(pick.league || '')}${pick.country ? ` · ${esc(pick.country)}` : ''}${pick.priced ? '' : ' · no price recorded'}</div>
        <div class="lg-nums">
          <span class="lg-big">${esc(PICK_LABEL[pick.pick] || pick.pick)} ${pct(pick.confidence)}${resultMark}</span>
          <span class="lg-small">expected goals ${num(pick.goals.home, 1)} – ${num(pick.goals.away, 1)} (${num(pick.goals.total, 1)})</span>
        </div>
        <div class="lg-chance">
          <span><b>${pct(pick.result.home)}</b> Home</span>
          <span><b>${pct(pick.result.draw)}</b> Draw</span>
          <span><b>${pct(pick.result.away)}</b> Away</span>
        </div>
        <div class="lg-chance">${lineMarks}</div>
        <div class="lg-meta">Most likely scores: ${scores}</div>
      </div>
    </li>`;
  }

  function render(data) {
    const picks = data.picks || [];
    metaEl.textContent =
      `${data.fixtures} fixture${data.fixtures === 1 ? '' : 's'} analysed for ${data.date} · `
      + 'ranked by the confidence of the result call';

    const notes = [
      `<p class="hint lg-note">Every fixture gets home, draw and away win chances, expected goals, four goal lines
      and the most likely scores. The model reads only pre-match factors measured in the ledger: market prices,
      league scoring rate, form and quality, rest, and player availability. These are measured chances, not promises.</p>`,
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
    running = true;
    runBtn.disabled = true;
    runBtn.textContent = 'Reading…';
    metaEl.textContent = 'Reading the stored record…';
    try {
      const res = await fetch('/api/analysis', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ date }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Could not read that date.');
      lastDate = date;
      render(data);
    } catch (error) {
      metaEl.textContent = error.message;
      outEl.innerHTML = '';
    } finally {
      running = false;
      runBtn.disabled = false;
      runBtn.textContent = 'Analyse matches';
    }
  }

  runBtn.addEventListener('click', run);
  dateEl.addEventListener('change', () => {
    if (lastDate) run();
  });

  window.__loadAnalysis = function () {
    if (!lastDate) run();
  };
})();
