'use strict';

/* Second half: for one date, the fixtures most likely to score 3+ after the break.
 *
 * The page only draws what the server measured. A number it did not receive is
 * printed as a dash; a side with a thin record says how many halves it has.
 */
(function () {
  const el = (id) => document.getElementById(id);
  const dateEl = el('second-date');
  const limitEl = el('second-limit');
  const runBtn = el('second-run');
  const metaEl = el('second-meta');
  const outEl = el('second-out');
  const emptyEl = el('second-empty');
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
  function todayKey() {
    const d = new Date();
    const pad = (v) => String(v).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }
  if (!dateEl.value) dateEl.value = todayKey();

  let running = false;
  let lastKey = null;

  function ideaList(pick) {
    const ideas = pick.ideas || [];
    if (!ideas.length) return '';
    return `<ul class="sh-ideas">${ideas
      .map(
        (idea) =>
          `<li class="${idea.holds ? 'is-on' : 'is-off'}"><span class="sh-mark">${idea.holds ? '✓' : '·'}</span>${esc(idea.text)}</li>`,
      )
      .join('')}</ul>`;
  }

  function pickRow(pick, index) {
    const p = Number(pick.probability);
    const width = Number.isFinite(p) ? Math.max(2, Math.min(100, p * 100)) : 0;
    return `<li class="lg-item${pick.strong ? '' : ' is-thin'}">
      <div class="lg-rank">${index + 1}</div>
      <div class="lg-body">
        <div class="lg-top">
          <span class="lg-teams"><b>${esc(pick.home)}</b> <em>v</em> <b>${esc(pick.away)}</b></span>
          ${pick.time ? `<span class="lg-time">${esc(pick.time)}</span>` : ''}
        </div>
        <div class="lg-meta">${esc(pick.league || '')}${pick.country ? ` · ${esc(pick.country)}` : ''}</div>
        <div class="sh-chance">
          <span class="sh-big">${pct(p)}</span>
          <span class="sh-label">chance of 3+ goals after the break</span>
          <span class="sh-bar"><i style="width:${width}%"></i></span>
        </div>
        <div class="lg-nums">
          <span class="lg-big">${dec(pick.expectedSecond, 2)}</span>
          <span class="lg-small">goals expected in the second half</span>
          <span class="lg-split">
            <span><b>${dec(pick.expectedFirst, 2)}</b> first half</span>
            <span><b>${dec(pick.expectedTotal, 2)}</b> whole match</span>
          </span>
        </div>
        <div class="lg-why">
          <span class="lg-why-head">What the record says${pick.strong ? '' : ' · thinner case'}</span>
          ${ideaList(pick)}
        </div>
        <div class="lg-sides">
          <span>Home ${pick.sides.home.measured} halves · scores ${dec(pick.sides.home.secondFor, 2)} after the break, concedes ${dec(pick.sides.home.secondAgainst, 2)}</span>
          <span>Away ${pick.sides.away.measured} halves · scores ${dec(pick.sides.away.secondFor, 2)} after the break, concedes ${dec(pick.sides.away.secondAgainst, 2)}</span>
        </div>
      </div>
    </li>`;
  }

  function missingBlock(missing) {
    if (!missing.length) return '';
    const shown = missing.slice(0, 24);
    const rest = missing.length - shown.length;
    return `<details class="lg-missing">
      <summary>${missing.length} fixture${missing.length === 1 ? '' : 's'} left out — not enough recorded halves</summary>
      <ul>${shown
        .map((m) => `<li><b>${esc(m.home)} v ${esc(m.away)}</b>${m.league ? ` · ${esc(m.league)}` : ''} — ${esc(m.reason)}</li>`)
        .join('')}${rest > 0 ? `<li>…and ${rest} more.</li>` : ''}</ul>
    </details>`;
  }

  function render(data) {
    const asked = Math.max(1, Math.round(Number(limitEl.value) || 16));
    metaEl.textContent =
      `${data.fixtures} fixture${data.fixtures === 1 ? '' : 's'} on the card for ${data.date} · `
      + `${data.considered} with enough history · listing ${data.picks.length} of ${asked}`
      + (data.picks.length < asked ? ' · no more fixtures on this date have enough history' : '');

    const picks = data.picks || [];
    const notes = [
      `<p class="hint lg-note">The record puts 3 or more goals in the second half in about ${pct(data.base)} of matches. `
      + `Each pick shows the calibrated chance, the goals expected in each half, and the ideas that hold. `
      + `A pick with fewer than two ideas is marked as a thinner case.</p>`,
    ];
    if (!picks.length) {
      outEl.innerHTML = notes.join('')
        + '<p class="hint">No fixture on this date has enough recorded halves to be picked. '
        + 'Process a date first, or choose another day.</p>'
        + missingBlock(data.missing || []);
      return;
    }
    outEl.innerHTML = notes.join('')
      + `<ol class="lg-list">${picks.map(pickRow).join('')}</ol>`
      + missingBlock(data.missing || []);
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
    emptyEl.hidden = true;
    try {
      const res = await fetch('/api/second-half', {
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

  window.__loadSecond = function () {
    if (!lastKey) run();
  };
})();
