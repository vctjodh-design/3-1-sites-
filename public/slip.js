'use strict';

/* --------------------------------------------------------------- bet slip tab
 *
 * One request builds the slip on the server: every fixture on the date is
 * recycled through the simulation and its odds boards, then one combination of
 * legs is chosen for the total odds asked for. This file only asks, waits and
 * paints the answer — it never scores or picks a leg itself.
 */

(function slipTab() {
  const el = {
    root: document.getElementById('slip-view'),
    date: document.getElementById('slip-date'),
    target: document.getElementById('slip-target'),
    legs: document.getElementById('slip-legs'),
    fixtures: document.getElementById('slip-fixtures'),
    run: document.getElementById('slip-run'),
    note: document.getElementById('slip-note'),
    meta: document.getElementById('slip-meta'),
    out: document.getElementById('slip-out'),
  };
  if (!el.root || !el.run) return;

  const state = { busy: false, loaded: false, token: 0 };

  const esc = (value) =>
    String(value ?? '').replace(/[&<>"']/g, (character) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    })[character]);

  const percent = (value, digits = 1) =>
    Number.isFinite(Number(value)) ? `${(Number(value) * 100).toFixed(digits)}%` : '—';
  const odds = (value) => (Number.isFinite(Number(value)) ? Number(value).toFixed(2) : '—');

  async function loadDates() {
    if (state.loaded) return;
    state.loaded = true;
    try {
      const res = await fetch('/api/match/sim/fixtures');
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Could not read the stored fixture dates.');
      const date = data.date || '';
      if (date && !el.date.value) el.date.value = date;
      const count = data.fixtures?.length ?? 0;
      if (el.note) {
        el.note.textContent = date
          ? `${count} stored fixture${count === 1 ? '' : 's'} on ${date}. Building a slip replays them until the fixture budget is used.`
          : 'No stored fixtures yet. Run Process → Process date first.';
      }
    } catch (error) {
      state.loaded = false;
      if (el.note) el.note.textContent = error.message;
    }
  }

  function renderLoading() {
    if (!el.out) return;
    el.out.innerHTML =
      '<p class="hint">Replaying the date\'s fixtures, reading their odds boards and choosing the combination — this usually takes about a minute on a fresh date…</p>';
  }

  function renderError(message) {
    if (!el.out) return;
    el.out.innerHTML = `<p class="hint">${esc(message)}</p>`;
    if (el.meta) el.meta.textContent = 'No slip built';
  }

  function summaryCards(slip, data) {
    const cards = [
      ['Target odds', odds(slip.targetOdds), 'what you asked for'],
      ['Slip odds', odds(slip.odds), slip.insideTolerance ? 'on target' : 'closest reachable'],
      ['Combined chance', percent(slip.probability), 'all legs coming in, model read'],
      ['Expected value', slip.edge > 0 ? `+${(slip.edge * 100).toFixed(1)}%` : `${(slip.edge * 100).toFixed(1)}%`, 'chance × odds − 1'],
      ['Legs', String(slip.legs.length), `one per fixture · max ${data.maxLegs}`],
    ];
    return `<div class="stat-grid slip-stats">${cards
      .map(
        ([label, value, note]) =>
          `<div class="stat-card"><b>${esc(value)}</b><span>${esc(label)}</span><em>${esc(note)}</em></div>`,
      )
      .join('')}</div>`;
  }

  function legTable(slip) {
    const rows = slip.legs
      .map(
        (leg, index) => `<tr>
          <td>${index + 1}</td>
          <td><b>${esc(leg.home)} v ${esc(leg.away)}</b><span class="hint slip-leg-meta">${esc(
            [leg.league, leg.time].filter(Boolean).join(' · '),
          )}</span></td>
          <td>${esc(leg.selectionLabel)}<span class="hint slip-leg-meta">${esc(leg.marketLabel)}</span></td>
          <td class="slip-num">${odds(leg.odds)}</td>
          <td class="slip-num">${percent(leg.p)}</td>
          <td class="slip-num${leg.edge > 0 ? ' is-positive' : ''}">${leg.edge > 0 ? '+' : ''}${(
            leg.edge * 100
          ).toFixed(1)}%</td>
        </tr>`,
      )
      .join('');
    return `<div class="db-table-wrap"><table class="db-table slip-table">
      <thead><tr><th>#</th><th>Fixture</th><th>Selection</th><th>Odds</th><th>Chance</th><th>Edge</th></tr></thead>
      <tbody>${rows}</tbody>
      <tfoot><tr>
        <td></td><td colspan="2"><b>Combined</b></td>
        <td class="slip-num"><b>${odds(slip.odds)}</b></td>
        <td class="slip-num"><b>${percent(slip.probability)}</b></td>
        <td class="slip-num${slip.edge > 0 ? ' is-positive' : ''}"><b>${slip.edge > 0 ? '+' : ''}${(
          slip.edge * 100
        ).toFixed(1)}%</b></td>
      </tr></tfoot>
    </table></div>`;
  }

  function render(data) {
    const slip = data.slip || {};
    if (!el.out) return;
    if (el.meta) {
      el.meta.textContent = data.cached
        ? `Same slip as the last build · ${data.fixturesSimulated} fixtures`
        : `${data.fixturesSimulated} fixtures · ${data.replays} replays · ${(data.elapsedMs / 1000).toFixed(1)} s`;
    }
    if (!slip.found) {
      const reasons = (data.rejected || [])
        .slice(0, 8)
        .map((row) => `<li>${esc(row.home)} v ${esc(row.away)} — ${esc(row.reason)}</li>`)
        .join('');
      el.out.innerHTML = `<p class="hint">${esc(
        slip.reason || 'No combination of priced legs could be built from this date.',
      )}</p>${reasons ? `<ul class="hint slip-rejected">${reasons}</ul>` : ''}`;
      return;
    }

    const offTarget = slip.insideTolerance
      ? ''
      : `<p class="sim-pick-note">No combination landed within ${percent(slip.tolerance, 0)} of ${odds(
          slip.targetOdds,
        )}; this is the closest total reachable with the prices on the date.</p>`;
    const rejected = data.rejected?.length
      ? `<div class="slip-rejected"><b>Left out of the pool</b><ul>${data.rejected
          .map((row) => `<li>${esc(row.home)} v ${esc(row.away)} — ${esc(row.reason)}</li>`)
          .join('')}</ul></div>`
      : '';
    const fixtures = data.fixtures?.length
      ? `<p class="sim-pick-note">Simulated and priced: ${data.fixtures
          .map((row) => `${esc(row.home)} v ${esc(row.away)} (${row.legs} priced legs)`)
          .join(' · ')}.</p>`
      : '';

    el.out.innerHTML = `
      ${summaryCards(slip, data)}
      ${offTarget}
      ${legTable(slip)}
      <p class="sim-pick-note">${esc(data.note || '')}</p>
      ${fixtures}
      ${rejected}`;
  }

  async function build() {
    if (state.busy) return;
    const date = String(el.date.value || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      renderError('Pick the fixture date to build the slip from.');
      return;
    }
    const targetOdds = Number(el.target.value);
    const maxLegs = Number(el.legs.value);
    const maxFixtures = Number(el.fixtures.value);
    const token = (state.token += 1);
    state.busy = true;
    el.run.disabled = true;
    if (el.meta) el.meta.textContent = 'Simulating…';
    if (el.note) {
      el.note.textContent = `Replaying up to ${maxFixtures} fixtures on ${date}, reading their odds boards, and choosing the slip — about a minute.`;
    }
    renderLoading();
    try {
      const res = await fetch('/api/match/sim/slip', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ date, targetOdds, maxLegs, maxFixtures }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'The slip could not be built.');
      if (token !== state.token) return;
      if (el.note) {
        el.note.textContent = `${data.fixturesSimulated} of ${data.fixturesOnDate} fixtures on ${date} were simulated and priced, ${data.replays} replays in ${(data.elapsedMs / 1000).toFixed(
          1,
        )} s.`;
      }
      render(data);
    } catch (error) {
      if (token !== state.token) return;
      if (el.note) el.note.textContent = error.message;
      renderError(error.message);
    } finally {
      if (token === state.token) {
        state.busy = false;
        el.run.disabled = false;
      }
    }
  }

  el.run.addEventListener('click', build);

  window.__loadSlip = () => {
    loadDates();
  };
})();
