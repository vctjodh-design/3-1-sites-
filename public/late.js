'use strict';

/* Late goals: for one date, the fixtures the record says will not finish 0-0
 * and will score after the break.
 *
 * Every number on this page is a measured rate from the stored record. The page
 * prints a dash when the server sent no number, and it prints how many matches
 * stand behind each rate, so a thin sample cannot look like a law.
 */
(function () {
  const el = (id) => document.getElementById(id);
  const dateEl = el('late-date');
  const limitEl = el('late-limit');
  const runBtn = el('late-run');
  const metaEl = el('late-meta');
  const outEl = el('late-out');
  const emptyEl = el('late-empty');
  if (!runBtn || !dateEl) return;

  const esc = (v) =>
    String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const dec = (v, digits = 2) => {
    const n = Number(v);
    return Number.isFinite(n) ? n.toFixed(digits) : '–';
  };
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

  function studyBlock(study) {
    if (!study) return '';
    const base = study.base || {};
    const buckets = study.buckets || [];
    const all = study.conditions || [];
    const before = all.filter((c) => c.kind === 'before');
    const atBreak = all.filter((c) => c.kind === 'break');
    // The condition that covers the most 3+ matches, not the rarest one.
    const best = [...before].sort((a, b) => (b.necessity ?? 0) - (a.necessity ?? 0))[0];
    const bucketRows = buckets
      .map(
        (b) => `<tr><td>${esc(b.label)}</td><td class="lg-num">${count(b.n)}</td>
          <td class="lg-num">${pct(b.zero)}</td><td class="lg-num">${pct(b.s2)}</td>
          <td class="lg-num">${pct(b.s3)}</td><td class="lg-num">${pct(b.hi2)}</td></tr>`,
      )
      .join('');
    const condRows = (list) =>
      list
        .map(
          (c) => `<tr><td>${esc(c.label)}</td><td class="lg-num">${count(c.n)}</td>
            <td class="lg-num">${pct(c.zero)}</td><td class="lg-num">${pct(c.s2)}</td>
            <td class="lg-num">${pct(c.s3)}</td><td class="lg-num">${pct(c.necessity)}</td></tr>`,
        )
        .join('');

    return `<details class="lg-study" open>
      <summary>The evidence · ${count(study.matches)} stored matches · ${esc(study.from || '')} to ${esc(study.to || '')}</summary>
      <p class="hint lg-note">Across the whole record, ${pct(base.zero)} of matches finish 0-0,
        ${pct(base.s2)} score 2 or more after the break, ${pct(base.s3)} score 3 or more after it,
        and in ${pct(base.hi2)} the second half is the highest-scoring half.
        A match that has already produced a goal cannot finish 0-0, so the pre-match evidence is
        read as a shift in the rate, never as a promise.</p>

      <h3 class="lg-sub">Before kick-off: how open the league's second halves are</h3>
      <table class="lg-table">
        <thead><tr><th>League second-half rate</th><th class="lg-num">Matches</th>
          <th class="lg-num">0-0</th><th class="lg-num">2H 2+</th><th class="lg-num">2H 3+</th><th class="lg-num">2H highest</th></tr></thead>
        <tbody>${bucketRows}</tbody>
      </table>
      <p class="hint lg-note">The league's own second-half rate is the largest pre-match lever in the record.
        A closed league finishes 0-0 about twice as often as an open one, and scores 3+ after the break
        about half as often. Rest and the table gap add a little on top; alone they add almost nothing.</p>

      <h3 class="lg-sub">Before kick-off: other conditions</h3>
      <table class="lg-table">
        <thead><tr><th>Condition</th><th class="lg-num">Matches</th>
          <th class="lg-num">0-0</th><th class="lg-num">2H 2+</th><th class="lg-num">2H 3+</th><th class="lg-num">In 3+ matches</th></tr></thead>
        <tbody>${condRows(before)}</tbody>
      </table>

      <h3 class="lg-sub">At half-time: what the first half proves</h3>
      <table class="lg-table">
        <thead><tr><th>Condition</th><th class="lg-num">Matches</th>
          <th class="lg-num">0-0</th><th class="lg-num">2H 2+</th><th class="lg-num">2H 3+</th><th class="lg-num">In 3+ matches</th></tr></thead>
        <tbody>${condRows(atBreak)}</tbody>
      </table>
      <p class="hint lg-note lg-honest"><b>No condition causes the goals by itself.</b>
        The pre-match condition present in the most 3+ matches, ${esc(best ? best.label : 'an open league')},
        covers only ${pct(best ? best.necessity : null)} of them.
        The record has no condition that is present in every one of them, so it has no 100% cause
        and this tab does not claim one. The closest thing to a cause is the match itself: a goal
        before the break, or an open first half, raises the second-half rate. That is why the
        half-time rows are shown.</p>
    </details>`;
  }

  function pickRow(pick, index) {
    const played = pick.played
      ? `<span class="lg-played">finished ${pick.played.home}–${pick.played.away}</span>`
      : '';
    const marks = (pick.evidence || [])
      .map(
        (mark) => `<li>${esc(mark.label)}${mark.rate
          ? ` <span class="lg-rate">· 0-0 ${pct(mark.rate.zero)}, 2H 3+ ${pct(mark.rate.s3)} · ${esc(mark.note || `${count(mark.rate.n)} matches`)}</span>`
          : ''}</li>`,
      )
      .join('');
    return `<li class="lg-item">
      <div class="lg-rank">${index + 1}</div>
      <div class="lg-body">
        <div class="lg-top">
          <span class="lg-teams"><b>${esc(pick.home)}</b> <em>v</em> <b>${esc(pick.away)}</b></span>
          ${pick.time ? `<span class="lg-time">${esc(pick.time)}</span>` : ''}
          ${played}
        </div>
        <div class="lg-meta">${esc(pick.league || '')}${pick.country ? ` · ${esc(pick.country)}` : ''} · ${esc(pick.bucketLabel || '')}${pick.leagueSecond !== null ? ` (${dec(pick.leagueSecond, 2)} a match)` : ''}</div>
        <div class="lg-nums">
          <span class="lg-big">${pct(pick.avoidZero)}</span>
          <span class="lg-small">chance this match does not finish 0-0</span>
          <span class="lg-split">
            <span><b>${pct(pick.loudSecond)}</b> scores 2+ after the break</span>
            <span><b>${pct(pick.threeSecond)}</b> scores 3+ after it</span>
            <span><b>${pct(pick.highestSecond)}</b> second half is the highest-scoring half</span>
          </span>
        </div>
        ${marks ? `<div class="lg-why"><span class="lg-why-head">Evidence that holds for this fixture</span><ul>${marks}</ul></div>` : ''}
      </div>
    </li>`;
  }

  function render(data) {
    const base = (data.study && data.study.base) || {};
    const asked = Math.max(1, Math.round(Number(limitEl.value) || 16));
    metaEl.textContent =
      `${data.fixtures} fixture${data.fixtures === 1 ? '' : 's'} on the card for ${data.date} · `
      + `listing ${data.picks.length} of ${asked}`
      + (data.picks.length < asked ? ' · this date has no more fixtures' : '');

    const picks = data.picks || [];
    const notes = [
      `<p class="hint lg-note">The card is ranked by the measured rate of a match scoring twice or more
      after the break, with a 0-0 finish counted against it. Across the record ${pct(base.zero)} of
      matches finish 0-0 and ${pct(base.s3)} score 3+ after the break. Team form is not used.</p>`,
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
    metaEl.textContent = 'Reading the stored evidence…';
    emptyEl.hidden = true;
    try {
      const res = await fetch('/api/late-goals', {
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

  window.__loadLate = function () {
    if (!lastKey) run();
  };
})();
