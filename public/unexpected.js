'use strict';

/*
 * Unexpected outcomes tab.
 *
 * Two jobs: start a training run and show what the ten models learned, then read
 * any date through them. Every rate on the page comes from the held-out slice
 * inside data/unexpected-models.json — nothing is computed here except the
 * percentages drawn from those numbers.
 */

(() => {
  const els = {
    meta: document.getElementById('un-meta'),
    train: document.getElementById('un-train'),
    trainStatus: document.getElementById('un-train-status'),
    live: document.getElementById('un-live'),
    bar: document.getElementById('un-bar-fill'),
    liveNote: document.getElementById('un-live-note'),
    models: document.getElementById('un-models'),
    modelMeta: document.getElementById('un-model-meta'),
    holdout: document.getElementById('un-holdout'),
    holdoutMeta: document.getElementById('un-holdout-meta'),
    date: document.getElementById('un-date'),
    boardBtn: document.getElementById('un-board-btn'),
    boardMeta: document.getElementById('un-board-meta'),
    boardOut: document.getElementById('un-board-out'),
    picker: document.getElementById('un-picker'),
    pickerMarkets: document.getElementById('un-picker-markets'),
    pickerProb: document.getElementById('un-picker-prob'),
    pickerCount: document.getElementById('un-picker-count'),
    pickerAll: document.getElementById('un-picker-all'),
    pickerNone: document.getElementById('un-picker-none'),
    pickerShow: document.getElementById('un-picker-show'),
    pickerMeta: document.getElementById('un-picker-meta'),
    pickerOut: document.getElementById('un-picker-out'),
  };
  if (!els.models) return;

  // openKey is the fixture whose analyzer is open; clicking one match opens it
  // and clicking it again closes it.
  const state = { data: null, board: null, scores: null, scoreByKey: new Map(), poll: null, openKey: null };

  const esc = (v) =>
    String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const pct = (v, digits = 1) => (v == null || !Number.isFinite(Number(v)) ? '—' : `${(Number(v) * 100).toFixed(digits)}%`);
  const n3 = (v) => (v == null || !Number.isFinite(Number(v)) ? '—' : Number(v).toFixed(3));
  const n1 = (v) => (v == null || !Number.isFinite(Number(v)) ? '—' : Number(v).toFixed(1));
  const n2 = (v) => (v == null || !Number.isFinite(Number(v)) ? '—' : Number(v).toFixed(2));
  const today = () => new Date().toISOString().slice(0, 10);

  const GROUP_ICON = { result: '1X2', goals: '2.5', btts: 'BTTS', timing: 'First goal' };

  /*
   * The picker's markets. The first ten are the outcome models' own reads and
   * carry a price where the board has one; the last four are the side reads the
   * models do not cover, marked so the row can say that its percentage is
   * unmeasured rather than let it pass as a modelled one.
   */
  const PICK_MARKETS = [
    { id: 'home_win', group: 'result', family: '1X2', label: 'Home win' },
    { id: 'draw', group: 'result', family: '1X2', label: 'Draw' },
    { id: 'away_win', group: 'result', family: '1X2', label: 'Away win' },
    { id: 'over25', group: 'goals', family: 'Total goals', label: 'Over 2.5' },
    { id: 'under25', group: 'goals', family: 'Total goals', label: 'Under 2.5' },
    { id: 'btts_yes', group: 'btts', family: 'BTTS', label: 'BTTS yes' },
    { id: 'btts_no', group: 'btts', family: 'BTTS', label: 'BTTS no' },
    { id: 'goal_1_21', group: 'timing', family: 'First goal', label: 'Goal 1–21′' },
    { id: 'goal_22_90', group: 'timing', family: 'First goal', label: 'Goal 22–90′' },
    { id: 'no_goal', group: 'timing', family: 'First goal', label: 'No goal' },
    { id: 'first_home', side: 'firstGoal', key: 'home', family: 'First to score', label: 'Home scores first' },
    { id: 'first_away', side: 'firstGoal', key: 'away', family: 'First to score', label: 'Away scores first' },
    { id: 'corner_over', side: 'corners', key: 'over', family: 'Corners', label: 'Over 9.5 corners' },
    { id: 'corner_under', side: 'corners', key: 'under', family: 'Corners', label: 'Under 9.5 corners' },
    // The added markets: double chance, the two halves, and the total-goal
    // bands. Their percentage is a read, not a measured band, so each row says
    // where the number came from.
    { id: 'dc_home', side: 'doubleChance', key: 'home', family: 'Double chance', label: '1X · home or draw', note: 'the result model\u2019s home and draw calls added' },
    { id: 'dc_away', side: 'doubleChance', key: 'away', family: 'Double chance', label: 'X2 · draw or away', note: 'the result model\u2019s draw and away calls added' },
    { id: 'dc_none', side: 'doubleChance', key: 'none', family: 'Double chance', label: '12 · no draw', note: 'the result model\u2019s home and away calls added' },
    { id: 'half_first', side: 'halves', key: 'first', family: 'Highest scoring half', label: '1st half higher', note: 'the goal rates split by the record\u2019s first-half share' },
    { id: 'half_second', side: 'halves', key: 'second', family: 'Highest scoring half', label: '2nd half higher', note: 'the goal rates split by the record\u2019s first-half share' },
    { id: 'half_level', side: 'halves', key: 'level', family: 'Highest scoring half', label: 'Halves level', note: 'the goal rates split by the record\u2019s first-half share' },
    { id: 'ht_over15', side: 'halves', key: 'over15', family: 'Half-time goals', label: 'HT over 1.5', note: 'the goal rates split by the record\u2019s first-half share' },
    { id: 'ht_under15', side: 'halves', key: 'under15', family: 'Half-time goals', label: 'HT under 1.5', note: 'the goal rates split by the record\u2019s first-half share' },
    { id: 'range_0', side: 'ranges', key: 'r0', family: 'Total goal range', label: 'Exactly 0 goals', note: 'the goal rates read as a Poisson total' },
    { id: 'range_1_2', side: 'ranges', key: 'r1_2', family: 'Total goal range', label: '1–2 goals', note: 'the goal rates read as a Poisson total' },
    { id: 'range_1_3', side: 'ranges', key: 'r1_3', family: 'Total goal range', label: '1–3 goals', note: 'the goal rates read as a Poisson total' },
    { id: 'range_2_4', side: 'ranges', key: 'r2_4', family: 'Total goal range', label: '2–4 goals', note: 'the goal rates read as a Poisson total' },
    { id: 'range_3_5', side: 'ranges', key: 'r3_5', family: 'Total goal range', label: '3–5 goals', note: 'the goal rates read as a Poisson total' },
    { id: 'range_4_6', side: 'ranges', key: 'r4_6', family: 'Total goal range', label: '4–6 goals', note: 'the goal rates read as a Poisson total' },
  ];
  const picked = new Set(PICK_MARKETS.map((m) => m.id));

  /*
   * The two choices are tap targets rather than dropdowns: a select is hard to
   * open on a phone inside a scrolling panel, and the value is then invisible.
   * Every floor and count is a button, so the choice is always one tap away and
   * the current one is highlighted.
   */
  const PICK_FLOORS = [45, 50, 55, 60, 65, 70, 75, 80];
  const PICK_COUNTS = [1, 3, 5, 10, 20];
  let pickerFloor = 60;
  let pickerCount = 10;

  /* ---------------------------------------------------------------- render */

  function renderMeta() {
    const d = state.data;
    const split = d.split || {};
    els.meta.textContent =
      `${d.corpus.matches.toLocaleString()} matches · ${d.corpus.leagues} competitions · ` +
      `${d.featureCount} features · held out from ${split.testFrom || '—'} (${(split.testRows || 0).toLocaleString()} matches)`;
    els.modelMeta.textContent = `trained ${new Date(d.generatedAt).toLocaleString()}`;
    if (state.data.groups.length) els.date.value = els.date.value || today();
  }

  function signatureList(sig, group) {
    if (!sig || !sig.length) return '';
    return sig
      .slice(0, 4)
      .map((s) => {
        const mark = s.dir > 0 ? '↑' : '↓';
        return `<li><span class="un-dir">${mark}</span>${esc(s.label)}</li>`;
      })
      .join('');
  }

  function renderModels() {
    const blocks = state.data.groups
      .map((g) => {
        const holdout = (state.data.holdout || {})[g.id] || {};
        const cards = g.outcomes
          .map((o) => {
            const m = (holdout.byOutcome || {})[o.id] || {};
            return `<div class="un-model">
              <div class="un-model-head"><b>${esc(o.label)}</b><span class="un-badge">${esc(g.label)}</span></div>
              <div class="un-model-stats">
                <span><em>Trained on</em><b>${o.n.toLocaleString()}</b></span>
                <span><em>Precision</em><b>${pct(m.precision)}</b></span>
                <span><em>Recall</em><b>${pct(m.recall)}</b></span>
                <span><em>AUC</em><b>${n3(m.auc)}</b></span>
              </div>
              <div class="un-model-sig">
                <span>What its matches look like</span>
                <ul>${signatureList(g.signatures && g.signatures[o.id], g)}</ul>
              </div>
            </div>`;
          })
          .join('');
        const cu = (holdout.components || {}).unexpected || {};
        const cg = (holdout.components || {}).general || {};
        const weights = `<div class="un-weightsets">
          <div class="un-ws"><span>Unexpected-only weights</span><b>${pct(cu.accuracy)}</b><em>log loss ${n3(cu.logloss)}</em></div>
          <div class="un-ws"><span>General weights · all matches</span><b>${pct(cg.accuracy)}</b><em>log loss ${n3(cg.logloss)}</em></div>
          <div class="un-ws is-blend"><span>Blended · ${Math.round((g.blend || 0) * 100)}% general</span><b>${pct(holdout.accuracy)}</b><em>log loss ${n3(holdout.logloss)}</em></div>
        </div>`;
        return `<div class="un-group">
          <div class="un-group-head">
            <h3>${esc(g.label)}</h3>
            <span>${esc(g.hint || '')} · ${g.features} features · spread ${g.spread === 'group' ? 'pooled' : 'own'} · temperature ${g.temperature} · blend ${Math.round((g.blend || 0) * 100)}% general</span>
          </div>
          <div class="un-grid">${cards}</div>
          ${weights}
        </div>`;
      })
      .join('');
    els.models.innerHTML = blocks;
  }

  function renderHoldout() {
    const rows = state.data.groups
      .map((g) => {
        const h = (state.data.holdout || {})[g.id] || {};
        const mk = h.market;
        const tier = (h.unexpected || []).find((t) => t.threshold === 0.05) || { n: 0, rate: null, marketRate: null };
        const better = mk && h.logloss != null && mk.logloss != null ? h.logloss < mk.logloss : null;
        return `<tr>
          <td><b>${esc(g.label)}</b><span class="un-sub">${(h.n || 0).toLocaleString()} matches</span></td>
          <td class="un-num">${pct(h.accuracy)}</td>
          <td class="un-num">${mk ? pct(mk.accuracy) : '—'}</td>
          <td class="un-num ${better === true ? 'is-good' : better === false ? 'is-bad' : ''}">${n3(h.logloss)}</td>
          <td class="un-num">${mk ? n3(mk.logloss) : '—'}</td>
          <td class="un-num">${tier.n ? `${pct(tier.rate)} <span class="un-sub">vs ${pct(tier.marketRate)} at the price</span>` : '—'}</td>
          <td class="un-num">${tier.n ? tier.n.toLocaleString() : '—'}</td>
        </tr>`;
      })
      .join('');
    els.holdout.innerHTML = `<div class="db-table-wrap"><table class="db-table un-table">
      <thead><tr>
        <th>Group</th><th>Model accuracy</th><th>Market accuracy</th>
        <th>Model log loss</th><th>Market log loss</th>
        <th>Unexpected 5+ hit rate</th><th>Picks</th>
      </tr></thead>
      <tbody>${rows}</tbody></table></div>`;
    els.holdoutMeta.textContent = `${state.data.split.testRows.toLocaleString()} matches held out · ${state.data.split.testFrom} → ${state.data.split.testTo}`;
  }

  function render() {
    renderMeta();
    renderModels();
    renderHoldout();
  }

  /* ------------------------------------------------------------------ load */

  async function load() {
    try {
      const res = await fetch('/api/unexpected', { cache: 'no-store' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        els.meta.textContent = data.error || 'No models yet.';
        els.models.innerHTML = `<p class="hint">${esc(data.error || 'No models yet.')}</p>`;
        if (data.run && data.run.running) startPolling();
        return;
      }
      state.data = data.models;
      render();
      if (data.run && data.run.running) startPolling();
      else els.train.disabled = false;
    } catch (err) {
      els.meta.textContent = 'Could not load the outcome models.';
    }
  }

  function startPolling() {
    if (state.poll) return;
    els.train.disabled = true;
    els.live.hidden = false;
    els.bar.style.width = '2%';
    state.poll = setInterval(async () => {
      try {
        const res = await fetch('/api/unexpected', { cache: 'no-store' });
        const data = await res.json().catch(() => ({}));
        const run = data.run || {};
        const progress = Number.isFinite(run.progress) ? run.progress : 0;
        els.bar.style.width = `${Math.max(2, Math.round(progress * 100))}%`;
        els.liveNote.textContent = run.log || 'Reading the record…';
        els.trainStatus.textContent = run.running ? 'Training…' : '';
        if (!run.running) {
          clearInterval(state.poll);
          state.poll = null;
          els.train.disabled = false;
          els.live.hidden = true;
          els.trainStatus.textContent = run.error ? `Run failed: ${run.error}` : 'Trained. The models below are the new run.';
          state.data = data.models || state.data;
          if (state.data) render();
        }
      } catch (err) {
        /* keep polling */
      }
    }, 1200);
  }

  /* ----------------------------------------------------------------- board */

  function groupCell(gid, g) {
    if (!g) return '';
    const call = g.call;
    const market = g.market && g.market[call.id];
    const edge = g.edge;
    const isUnexpected = edge && edge.value >= 0.07 && edge.p >= 0.3;
    const delta = market == null ? '' : `${call.p >= market ? '+' : ''}${Math.round((call.p - market) * 100)}`;
    const why = (g.why || []).slice(0, 2).map((w) => `${w.dir > 0 ? '↑' : '↓'} ${w.label}`).join(' · ');
    return `<div class="un-chip${isUnexpected ? ' is-unexpected' : ''}">
      <span class="un-chip-group">${esc(GROUP_ICON[gid] || gid)}</span>
      <b>${esc(call.short)} ${pct(call.p, 0)}</b>
      <span class="un-chip-market">${market == null ? 'no price' : `price ${pct(market, 0)} (${delta})`}</span>
      <span class="un-chip-why">${esc(why)}</span>
    </div>`;
  }

  function scoreBlock(sl) {
    if (!sl) return '';
    const next = (sl.top || [])
      .slice(1)
      .map((t) => `${esc(t.score)} ${pct(t.probability, 1)}`)
      .join(' · ');
    const rough = sl.fit != null && sl.fit > 0.08
      ? `<span class="un-score-fit">the groups disagree by ${Math.round(sl.fit * 100)} pts, so this score is a rough read</span>`
      : '';
    return `<div class="un-score">
      <span class="un-score-tag">Correct score</span>
      <b>${esc(sl.score)}</b>
      <span class="un-score-line">${pct(sl.probability, 1)} · ${esc(sl.resultLabel)} · ` +
        `${n2(sl.lambdaHome)}–${n2(sl.lambdaAway)} goals expected (${n2(sl.expectedGoals)} total)</span>
      ${next ? `<span class="un-score-next">next ${esc(sl.resultLabel)} scores: ${next}</span>` : ''}
      ${rough}
    </div>`;
  }

  const scoreKey = (home, away) => `${String(home || '').toLowerCase()}|${String(away || '').toLowerCase()}`;

  /**
   * The deep scoreline model's read: one grid, so the draw figure and the
   * low-score figures are the same call. It is a second opinion beside the
   * outcome models, not a replacement for them, and it is shown even when the
   * price disagrees.
   */
  function drawBlock(s) {
    if (!s) return '';
    const top = (s.top || [])[0];
    return `<div class="un-score">
      <span class="un-score-tag">Draw net</span>
      <b>${pct(s.draw, 0)}</b>
      <span class="un-score-line">draw · 1-1 ${pct(s.low && s.low.oneOne, 1)} · 0-0 ${pct(s.low && s.low.nil, 1)} · ` +
        `2-2 ${pct(s.low && s.low.twoTwo, 1)} · likeliest score ${esc((top && top.score) || '—')} ${pct(top && top.p, 1)}</span>
    </div>`;
  }

  async function loadScores(date) {
    try {
      const res = await fetch(`/api/score/card?date=${encodeURIComponent(date)}`, { cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json();
      state.scores = data;
      state.scoreByKey = new Map(
        (data.fixtures || []).filter((f) => !f.error).map((f) => [scoreKey(f.home, f.away), f])
      );
      if (state.board && state.board.date === date) renderBoard();
    } catch (err) {
      /* the draw read is an extra; the board stands without it */
    }
  }

  function selectionBlock(sel) {
    if (!sel) return '';
    const priced = sel.market !== null && sel.market !== undefined;
    const baseline = priced ? `price ${pct(sel.market, 0)}` : `league base ${pct(sel.baseline, 0)}`;
    const delta = sel.value == null ? '' : `${sel.value >= 0 ? '+' : ''}${Math.round(sel.value * 100)} pts`;
    const adjusted = sel.pAdjusted != null && sel.p - sel.pAdjusted >= 0.01
      ? ` → ${pct(sel.pAdjusted, 0)} after the failure watch`
      : '';
    const basis = sel.basis === 'likeliest' ? 'no positive value, likeliest market · ' : '';
    const risk = sel.fragility
      ? `${Math.round(sel.fragility * 100)} pts at risk`
      : 'nothing in the record';
    const reasons = (sel.reasons || [])
      .map(
        (r) => `<li>
          <b>${esc(r.label)}</b>
          <span>shows in ~${pct(r.rate, 0)} of such fixtures · failed ${pct(r.failRate, 0)} of the time when it did ` +
          `(base ${pct(r.baseFail, 0)}, ×${Number(r.lift).toFixed(2)}, ${Number(r.support).toLocaleString()} matches)</span>
        </li>`
      )
      .join('');
    return `<div class="un-pick">
      <div class="un-pick-head">
        <span class="un-pick-tag">Selected market</span>
        <b>${esc(sel.short)}</b>
        <span class="un-pick-line">${basis}${esc(sel.groupLabel)} · model ${pct(sel.p, 0)}${adjusted} · ${baseline} (${delta})</span>
        <span class="un-pick-risk${sel.fragility >= 0.05 ? ' is-high' : ''}">failure watch ${risk}</span>
      </div>
      ${reasons
        ? `<ul class="un-reasons">${reasons}</ul>`
        : '<p class="un-reasons-empty">No historical failure reason clears 1% of risk for this pick.</p>'}
    </div>`;
  }

  function renderBoard() {
    const b = state.board;
    if (!b) return;
    const byKey = new Map(b.fixtures.map((f) => [f.key, f]));
    const shown = b.unexpected.length;
    const withReasons = b.fixtures.filter((f) => f.selection && f.selection.reasons && f.selection.reasons.length).length;
    els.boardMeta.textContent =
      `${b.count} fixtures · one selected market each · ${withReasons} carrying a recorded failure reason · ` +
      `${b.winnerCount || 0} winner pick${(b.winnerCount || 0) === 1 ? '' : 's'} · ` +
      `${b.flagged} disagreement${b.flagged === 1 ? '' : 's'} at the board` +
      `${b.flagged > shown ? ` (top ${shown} listed)` : ''} · models from ${new Date(b.trainedAt).toLocaleDateString()}`;

    const flags = b.unexpected
      .map((f) => {
        const fx = byKey.get(f.key);
        const risk = f.fragility
          ? `<span class="un-flag-risk">failure watch +${Math.round(f.fragility * 100)} pts` +
            `${f.reasons && f.reasons[0] ? ` — ${esc(f.reasons[0].label)}` : ''}</span>`
          : '';
        return `<li>
          <span class="un-flag-edge">+${Math.round(f.edge * 100)}</span>
          <span class="un-flag-pick"><b>${esc(f.outcomeLabel)}</b> · ${esc(fx ? `${fx.home} v ${fx.away}` : f.key)}</span>
          <span class="un-flag-price">model ${pct(f.p, 0)} · price ${pct(f.market, 0)}</span>
          ${risk}
        </li>`;
      })
      .join('');

    // The winner read: measured hit rate quoted beside each pick, so the number
    // on the badge is what this kind of pick has actually done, not a promise.
    const conf = b.confidence;
    const tiers = (conf && conf.groups && conf.groups.result && conf.groups.result.tiers) || [];
    const tierAt = (band) => tiers.find((t) => Math.abs(t.band - band) < 1e-9);
    const t55 = tierAt(0.55);
    const t60 = tierAt(0.6);
    const winnerNote =
      conf && t55 && t60
        ? `Most certain read per fixture, and only where the margin-free price agrees with it. On ${conf.window.matches.toLocaleString()} matches the models never saw (${conf.window.from} → ${conf.window.to}), these picks won ${pct(t55.agrees.rate, 1)} of ${t55.agrees.n.toLocaleString()} at 55%+ and ${pct(t60.agrees.rate, 1)} of ${t60.agrees.n.toLocaleString()} at 60%+. A high rate is not a certainty.`
        : 'Most certain read per fixture, and only where the margin-free price agrees with it.';
    const winners = (b.winners || [])
      .map((w) => {
        const label = GROUP_LABEL_RESULT[w.outcome] || w.outcome;
        const graded =
          w.played && w.actual !== null && w.actual !== undefined
            ? `<span class="un-win-result ${w.actual ? 'is-won' : 'is-lost'}">${w.actual ? 'won' : 'lost'}</span>`
            : '';
        return `<li>
          <span class="un-flag-edge">${pct(w.p, 0)}</span>
          <span class="un-flag-pick"><b>${esc(label)}</b> · ${esc(w.home)} v ${esc(w.away)}${w.time ? ` · ${esc(w.time)}` : ''}</span>
          <span class="un-flag-price">price ${pct(w.market, 0)} · ${esc(w.groupLabel)}</span>
          ${graded}
          ${w.measured != null ? `<span class="un-win-rate">this level has hit ${pct(w.measured, 1)} of ${Number(w.measuredN).toLocaleString()}</span>` : ''}
          ${w.recent && w.recent.ok === true ? `<span class="un-win-rate">last 7 clear with a goal to spare: ${w.recent.checked} matches</span>` : ''}
        </li>`;
      })
      .join('');
    const heldBack = b.winnerHeldBack || [];
    const heldBackList = heldBack
      .map(
        (w) => `<li>
          <span class="un-flag-edge">${pct(w.p, 0)}</span>
          <span class="un-flag-pick"><b>${esc(GROUP_LABEL_RESULT[w.outcome] || w.outcome)}</b> · ${esc(w.home)} v ${esc(w.away)}${w.time ? ` · ${esc(w.time)}` : ''}</span>
          <span class="un-held-why">${esc((w.recent && w.recent.why) || 'failed the last 7')}</span>
        </li>`
      )
      .join('');
    const heldBackBox = heldBack.length
      ? `<div class="un-held">
          <span class="un-held-label">Held back by the last-7 check${b.winnerHeldBackCount > heldBack.length ? ` (${b.winnerHeldBackCount} in all)` : ''}</span>
          <ul>${heldBackList}</ul>
        </div>`
      : '';
    const winnersBox = `<div class="un-flagbox un-winners">
      <h3>Winner picks on this date</h3>
      <p class="un-winners-note">${winnerNote}</p>
      <p class="un-winners-note">Every pick must also have landed in all of the last 7 stored matches for the sides it commits to, with one goal to spare. One loss or draw in that window holds it back. A home or away win needs a two-goal margin, over 2.5 needs four goals or more, under 2.5 needs one goal or less, and both teams to score needs two goals for each side.</p>
      ${winners ? `<ul>${winners}</ul>` : '<p class="un-reasons-empty">No fixture on this date has a pick at 55% or better with the price agreeing and a clean last 7.</p>'}
      ${heldBackBox}
    </div>`;

    const watch = ((state.scores && state.scores.fixtures) || []).filter((f) => !f.error).slice(0, 6);
    const drawBox = watch.length
      ? `<div class="un-flagbox"><h3>Draw watch on this date · the scoreline net</h3><ul>${watch
          .map(
            (f) => `<li>
              <span class="un-flag-edge">${pct(f.draw, 0)}</span>
              <span class="un-flag-pick"><b>${esc(f.home)} v ${esc(f.away)}</b>${f.league ? ` · ${esc(f.league)}` : ''}</span>
              <span class="un-flag-price">1-1 ${pct(f.low && f.low.oneOne, 1)} · 0-0 ${pct(f.low && f.low.nil, 1)} · 2-2 ${pct(f.low && f.low.twoTwo, 1)}</span>
            </li>`
          )
          .join('')}</ul></div>`
      : '';

    // Each fixture is the way into its own analyzer: the header is the tap
    // target, and the panel opens inside the match it describes.
    const fixtures = b.fixtures
      .map((f) => {
        const draw = state.scoreByKey.get(scoreKey(f.home, f.away));
        const actual = f.played && f.actual
          ? `<span class="un-actual">actual ${esc(f.actual.score)}${f.actual.groups.result ? ` · ${esc(GROUP_LABEL_RESULT[f.actual.groups.result])}` : ''}</span>`
          : '';
        const open = state.openKey === f.key;
        return `<div class="un-fixture${open ? ' is-open' : ''}">
          <button class="un-fixture-hit" type="button" data-un-open="${esc(f.key)}" aria-expanded="${open ? 'true' : 'false'}">
            <span class="un-fixture-time">${esc(f.time || '—')}</span>
            <span class="un-fixture-teams">${esc(f.home)} <em>v</em> ${esc(f.away)}</span>
            ${actual}
            <span class="un-fixture-open">${open ? 'Hide analyzer' : 'Analyze this match'}</span>
          </button>
          <div class="un-fixture-league">${esc(f.league)}${f.country ? ` · ${esc(f.country)}` : ''}</div>
          ${scoreBlock(f.scoreline)}
          ${drawBlock(draw)}
          ${selectionBlock(f.selection)}
          <div class="un-fixture-groups">
            ${groupCell('result', f.groups.result)}
            ${groupCell('goals', f.groups.goals)}
            ${groupCell('btts', f.groups.btts)}
            ${groupCell('timing', f.groups.timing)}
          </div>
          ${open ? analysisBlock(f) : ''}
        </div>`;
      })
      .join('');

    // What a disagreement has actually been worth, so the list is read as what
    // it is: an observation about the price, not a winner.
    const unTiers = (b.holdout && b.holdout.result && b.holdout.result.unexpected) || [];
    const unAt = (threshold) => unTiers.find((t) => Math.abs(t.threshold - threshold) < 1e-9);
    const five = unAt(0.05);
    const ten = unAt(0.1);
    const flagNote =
      five && ten
        ? `<p class="un-winners-note">Measured on the held-out slice: picks five points above the price hit ${pct(five.rate, 1)} of ${Number(five.n).toLocaleString()} (the price side: ${pct(five.marketRate, 1)}); at ten points, ${pct(ten.rate, 1)} of ${Number(ten.n).toLocaleString()}. A disagreement is an observation, not a winner.</p>`
        : '';

    renderPicker();

    els.boardOut.innerHTML = `
      ${winnersBox}
      ${flags ? `<div class="un-flagbox"><h3>Unexpected picks on this date</h3>${flagNote}<ul>${flags}</ul></div>` : '<p class="hint">No model disagreed with the price by seven points on this date.</p>'}
      ${drawBox}
      <div class="un-fixtures">${fixtures || '<p class="hint">No stored fixtures on this date.</p>'}</div>`;
  }

  const GROUP_LABEL_RESULT = { home_win: 'home win', draw: 'draw', away_win: 'away win', over25: 'over 2.5', under25: 'under 2.5', btts_yes: 'BTTS', btts_no: 'no BTTS', goal_1_21: 'goal 1–21′', goal_22_90: 'goal 22–90′', no_goal: 'no goal' };

  /* ---------------------------------------------------------------- picker */

  /**
   * One market's read for one fixture: the model's probability, the closing
   * price where the board quotes one, and — only when this market is the
   * group's own top call — the measured rate of that group's picks at this
   * level on the held-out slice. Nothing is invented for the side reads.
   */
  function marketRead(fixture, market) {
    if (market.side) {
      const src = fixture[market.side];
      const p = src ? src[market.key] : null;
      if (!Number.isFinite(p)) return null;
      return { p, price: null, measured: null, measuredN: null, unmeasured: true };
    }
    const g = fixture.groups && fixture.groups[market.group];
    if (!g) return null;
    const outcome = (g.outcomes || []).find((o) => o.id === market.id);
    if (!outcome || !Number.isFinite(outcome.p)) return null;
    const price = g.market ? g.market[market.id] : null;
    const conf = state.board && state.board.confidence && state.board.confidence.groups
      ? state.board.confidence.groups[market.group]
      : null;
    const isCall = g.call && g.call.id === market.id;
    const tier = isCall && conf
      ? (conf.tiers || []).filter((t) => outcome.p >= t.band).sort((a, b) => b.band - a.band)[0] || null
      : null;
    return {
      p: outcome.p,
      price: price == null ? null : price,
      measured: tier ? tier.agrees.rate : null,
      measuredN: tier ? tier.agrees.n : null,
      unmeasured: false,
    };
  }

  function renderSegs() {
    if (!els.pickerProb.dataset.ready) {
      els.pickerProb.innerHTML = PICK_FLOORS.map(
        (v) => `<button class="un-seg-btn" type="button" data-value="${v}">${v}%+</button>`
      ).join('');
      els.pickerProb.dataset.ready = '1';
      els.pickerProb.addEventListener('click', (event) => {
        const btn = event.target.closest('button[data-value]');
        if (!btn) return;
        pickerFloor = Number(btn.dataset.value);
        markPickerStale();
      });
    }
    if (!els.pickerCount.dataset.ready) {
      els.pickerCount.innerHTML = PICK_COUNTS.map(
        (v) => `<button class="un-seg-btn" type="button" data-value="${v}">${v}</button>`
      ).join('');
      els.pickerCount.dataset.ready = '1';
      els.pickerCount.addEventListener('click', (event) => {
        const btn = event.target.closest('button[data-value]');
        if (!btn) return;
        pickerCount = Number(btn.dataset.value);
        markPickerStale();
      });
    }
    for (const btn of els.pickerProb.querySelectorAll('button[data-value]')) {
      const on = Number(btn.dataset.value) === pickerFloor;
      btn.classList.toggle('is-on', on);
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    }
    for (const btn of els.pickerCount.querySelectorAll('button[data-value]')) {
      const on = Number(btn.dataset.value) === pickerCount;
      btn.classList.toggle('is-on', on);
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    }
  }

  // A choice changes what the list should hold, but only the button redraws it:
  // the panel says so instead of silently showing the old list.
  function markPickerStale() {
    renderSegs();
    if (!state.board) return;
    els.pickerMeta.textContent = 'Choices changed — press Show matches.';
  }

  function renderPickerControls() {
    if (!els.pickerMarkets || els.pickerMarkets.dataset.ready) return;
    const families = [];
    for (const m of PICK_MARKETS) {
      let fam = families.find((f) => f.name === m.family);
      if (!fam) {
        fam = { name: m.family, items: [] };
        families.push(fam);
      }
      fam.items.push(m);
    }
    els.pickerMarkets.innerHTML = families
      .map(
        (fam) => `<div class="un-mkt-family">
          <span class="un-mkt-family-name">${esc(fam.name)}</span>
          <div class="un-mkt-items">${fam.items
            .map(
              (m) => `<label class="un-mkt"><input type="checkbox" value="${esc(m.id)}" checked /> ${esc(m.label)}</label>`
            )
            .join('')}</div>
        </div>`
      )
      .join('');
    els.pickerMarkets.dataset.ready = '1';
    els.pickerMarkets.addEventListener('change', (event) => {
      const box = event.target.closest('input[type="checkbox"]');
      if (!box) return;
      if (box.checked) picked.add(box.value);
      else picked.delete(box.value);
      renderPicker();
    });
  }

  function renderPicker() {
    if (!els.picker || !state.board) return;
    renderPickerControls();
    renderSegs();
    els.picker.hidden = false;
    const floor = pickerFloor / 100;
    const limit = pickerCount;
    const chosen = PICK_MARKETS.filter((m) => picked.has(m.id));

    if (!chosen.length) {
      els.pickerMeta.textContent = '';
      els.pickerOut.innerHTML = '<p class="hint">Pick at least one market.</p>';
      return;
    }

    // The same last-7 rule the date board applies, applied to this band: a
    // market that failed is never offered, a market that passed leads, and a
    // market that cannot be checked follows and says why. Each fixture gives
    // one pick, so a fixture whose best market failed still offers its best
    // clean one.
    const picks = [];
    const heldBack = [];
    let notOffered = 0;
    for (const fixture of state.board.fixtures) {
      let best = null;
      for (const market of chosen) {
        const read = marketRead(fixture, market);
        if (!read || read.p < floor) continue;
        const check =
          (fixture.formChecks && fixture.formChecks[market.id]) ||
          (fixture.formOk && market.id in fixture.formOk
            ? { ok: fixture.formOk[market.id], why: '' }
            : null);
        // A market no stored column can answer is never offered as a pick: it
        // would be a guess wearing a percentage, and the last-7 rule cannot
        // speak to it at all.
        if (check && check.checkable === false) {
          notOffered += 1;
          continue;
        }
        const tier = check && check.ok === false ? 2 : check && check.ok === true ? 0 : 1;
        if (tier === 2) {
          heldBack.push({ fixture, market, p: read.p, check });
          continue;
        }
        if (!best || tier < best.tier || (tier === best.tier && read.p > best.p)) {
          best = { ...read, market, check, tier };
        }
      }
      if (best) picks.push({ fixture, ...best });
    }
    // A clean pick always leads an unchecked one, however sure the unchecked
    // read looks: a rate cannot vouch for a run of results nobody has seen.
    picks.sort((a, b) => a.tier - b.tier || b.p - a.p);
    heldBack.sort((a, b) => b.p - a.p);
    const heldBackFixtures = new Set(heldBack.map((h) => h.fixture.key)).size;
    const cleanCount = picks.filter((p) => p.tier === 0).length;
    const uncheckedCount = picks.length - cleanCount;

    els.pickerMeta.textContent =
      `${picks.length} fixture${picks.length === 1 ? '' : 's'} at ${pct(floor, 0)} or better with the markets you chose` +
      ` · ${cleanCount} last-7 clear` +
      `${uncheckedCount ? ` · ${uncheckedCount} not checkable` : ''}` +
      `${heldBackFixtures ? ` · ${heldBackFixtures} held back by the last 7` : ''}` +
      `${notOffered ? ` · ${notOffered} not offered (cannot be checked)` : ''}` +
      `${picks.length > limit ? ` · top ${limit} listed` : ''} · models from ${new Date(state.board.trainedAt).toLocaleDateString()}`;

    if (!picks.length) {
      els.pickerOut.innerHTML =
        `<p class="hint">No fixture on this date clears ${pct(floor, 0)} for the markets you chose` +
        `${heldBackFixtures ? `, and ${heldBackFixtures} fixture${heldBackFixtures === 1 ? '' : 's'} that did clear it ${heldBackFixtures === 1 ? 'was' : 'were'} held back by the last 7` : ''}. ` +
        `Lower the floor or tick more markets.</p>`;
      return;
    }

    const rows = picks
      .slice(0, limit)
      .map((pick, index) => {
        const f = pick.fixture;
        const market = pick.market;
        let won = null;
        if (f.played && f.actual && f.actual.groups && market.group) {
          won = f.actual.groups[market.group] === market.id;
        }
        const stamp = won === true
          ? '<span class="un-win-result is-won">won</span>'
          : won === false
            ? '<span class="un-win-result is-lost">lost</span>'
            : '';
        const price = pick.price != null ? ` · price ${pct(pick.price, 0)}` : ' · no price';
        const rate = pick.measured != null
          ? `<span class="un-win-rate">this group's top picks at this level have hit ${pct(pick.measured, 1)} of ${Number(pick.measuredN).toLocaleString()}</span>`
          : '';
        const basis = pick.unmeasured
          ? `<span class="un-pick-basis">${esc(
              market.note ||
                (market.family === 'Corners'
                  ? `${(f.corners || {}).homeMatches || 0} and ${(f.corners || {}).awayMatches || 0} stored matches on these two sides`
                  : 'derived from the goal rates')
            )} · no measured band</span>`
          : '';
        const checkLine =
          pick.check && pick.check.ok === true
            ? `<span class="un-analyze-recent is-pass">last 7 clear, one goal to spare (${pick.check.checked} matches)</span>`
            : `<span class="un-analyze-recent">${
                pick.check && pick.check.why
                  ? esc(pick.check.why.startsWith('not checked') ? pick.check.why : `not checked: ${pick.check.why}`)
                  : 'not checked: no stored matches for these sides'
              }</span>`;
        return `<li>
          <span class="un-pick-rank">${index + 1}</span>
          <span class="un-flag-edge">${pct(pick.p, 0)}</span>
          <span class="un-flag-pick"><b>${esc(market.label)}</b> · ${esc(f.home)} v ${esc(f.away)}${f.time ? ` · ${esc(f.time)}` : ''}</span>
          <span class="un-flag-price">${esc(market.family)}${price}</span>
          ${stamp}${rate}${basis}${checkLine}
        </li>`;
      })
      .join('');

    // The held-back box shows a sample rather than the twelve likeliest reads.
    // One family is listed first with its best held read, then the rest by
    // likelihood: a very likely market would otherwise fill every row and hide
    // that the other chosen markets were checked too.
    const heldSample = [];
    const seenFamily = new Set();
    for (const row of heldBack) {
      if (seenFamily.has(row.market.family)) continue;
      seenFamily.add(row.market.family);
      heldSample.push(row);
    }
    for (const row of heldBack) {
      if (heldSample.length >= 12) break;
      if (heldSample.includes(row)) continue;
      heldSample.push(row);
    }
    heldSample.length = Math.min(heldSample.length, 12);
    const heldBackList = heldSample
      .map(
        (h) => `<li>
          <span class="un-flag-edge">${pct(h.p, 0)}</span>
          <span class="un-flag-pick"><b>${esc(h.market.label)}</b> · ${esc(h.fixture.home)} v ${esc(h.fixture.away)}${h.fixture.time ? ` · ${esc(h.fixture.time)}` : ''}</span>
          <span class="un-held-why">${esc((h.check && h.check.why) || 'failed the last 7')}</span>
        </li>`
      )
      .join('');
    const heldBackBox = heldBack.length
      ? `<div class="un-held">
          <span class="un-held-label">Held back by the last-7 check${heldBack.length > heldSample.length ? ` (${heldSample.length} of ${heldBack.length} market reads)` : ''}</span>
          <ul>${heldBackList}</ul>
        </div>`
      : '';

    els.pickerOut.innerHTML = `<div class="un-flagbox un-picks"><ul>${rows}</ul>${heldBackBox}</div>`;
  }

  /* --------------------------------------------------------- bet analyzer */

  const SOURCE_LABEL = { stat: 'stat read', derived: 'goal rates', model: 'model' };

  /**
   * One fixture's analyzer, opened by clicking the match. It shows the market
   * walk — every stat market the store can answer with its expected total and
   * both sides of the nearest line — the markets it cannot answer, and every
   * read ranked together, so the surest selection has a visible field behind
   * it instead of appearing on its own.
   */
  function analysisBlock(f) {
    const a = f.analyzer;
    if (!a || !(a.candidates || []).length) {
      return `<div class="un-analyze"><p class="hint">This fixture has no stored market read yet: not enough of its matches are in the record before this date.</p></div>`;
    }
    const all = a.candidates || [];
    const rows = all
      .map((c, index) => {
        const detail =
          c.source === 'stat'
            ? `line ${n1(c.line)} nearest an expected ${n1(c.expected)} · ${c.coverage.home} and ${c.coverage.away} stored matches for the two sides · not priced anywhere`
            : c.source === 'derived'
              ? 'read from the goal rates behind the scoreline'
              : c.measured != null
                ? `this group's top picks at this level have hit ${pct(c.measured, 1)} of ${Number(c.measuredN).toLocaleString()}`
                : "outcome model read · not this group's top call, so no measured band applies";
        const blocked = c.recent && c.recent.ok === false;
        const recent =
          c.recent && c.recent.ok === false
            ? `<span class="un-analyze-recent is-fail">held back by the last 7: ${esc(c.recent.why)}</span>`
            : c.recent && c.recent.ok === true
              ? `<span class="un-analyze-recent is-pass">last 7 clear, one goal to spare (${c.recent.checked} matches)</span>`
              : c.recent && c.recent.why
                ? `<span class="un-analyze-recent">${esc(c.recent.why)}</span>`
                : '';
        return `<li class="${index === 0 ? 'is-top' : ''}${blocked ? ' is-blocked' : ''}">
          <span class="un-pick-rank">${index + 1}</span>
          <span class="un-flag-edge">${pct(c.p, 0)}</span>
          <span class="un-analyze-pick"><b>${esc(c.label)}</b></span>
          <span class="un-analyze-src${c.source === 'stat' ? ' is-stat' : ''}">${esc(SOURCE_LABEL[c.source] || c.source)}</span>
          <span class="un-analyze-detail">${esc(detail)}</span>
          ${recent}
        </li>`;
      })
      .join('');

    const markets = (a.markets || [])
      .map((r) => {
        if (!r.available) {
          return `<div class="un-market is-missing">
            <span class="un-market-name">${esc(r.label)}</span>
            <span class="un-market-exp">${esc(r.reason || 'not stored')} · not offered rather than guessed</span>
          </div>`;
        }
        const thin = r.rankable === false;
        const lines = r.lines
          .map(
            (l) => `<span class="un-market-line${!thin && l.line === r.nearest ? ' is-near' : ''}">` +
              `${n1(l.line)} · over ${pct(l.over, 0)} / under ${pct(l.under, 0)}</span>`
          )
          .join('');
        return `<div class="un-market${thin ? ' is-thin' : ''}">
          <span class="un-market-name">${esc(r.label)}</span>
          <span class="un-market-exp">expected ${n1(r.expected)} · ${r.coverage.home} and ${r.coverage.away} stored matches` +
            `${thin ? ' · not ranked: too few stored matches on a side' : ''}</span>
          <span class="un-market-lines">${lines}</span>
        </div>`;
      })
      .join('');

    const head = a.best
      ? `<div class="un-analyze-head">
        <span class="un-analyze-label">${a.best.recent && a.best.recent.ok === true ? 'Surest selection here' : 'Best read available · not verified by the last 7'}</span>
        <b>${esc(a.best.label)}</b>
        <span class="un-flag-edge">${pct(a.best.p, 0)}</span>
        <span class="un-analyze-src${a.best.source === 'stat' ? ' is-stat' : ''}">${esc(SOURCE_LABEL[a.best.source] || a.best.source)}</span>
        ${a.best.recent ? `<span class="un-analyze-recent${a.best.recent.ok === true ? ' is-pass' : ''}">${esc(a.best.recent.ok === true ? `last 7 clear, one goal to spare (${a.best.recent.checked} matches)` : a.best.recent.why || 'not checked against the last 7')}</span>` : ''}
      </div>`
      : `<div class="un-analyze-head is-blocked">
        <span class="un-analyze-label">No pick offered here</span>
        <b>Every candidate missed at least once in the last 7</b>
      </div>`;

    return `<div class="un-analyze">
      ${head}
      <span class="un-analyze-label">Markets this fixture was read through</span>
      <div class="un-analyze-markets">${markets}</div>
      <span class="un-analyze-label">Everything it was ranked against</span>
      <ol class="un-analyze-list">${rows}</ol>
      <p class="un-analyze-note">Goal, corner, shot and tackle totals are read from stored counts up to the day before the match: they are rates, not a trained probability and not a quoted price. A stat market is only ranked when both sides have three stored matches with it; thinner reads are shown as context only. Every read is then checked against the last 7 stored matches of the sides it commits to: one miss holds it back, and it stays listed above with the match that broke it. A read must also clear its line with one goal to spare, because a match that just clears the line is one goal away from breaking it: over 2.5 goals needs four goals or more, over 9.5 corners needs eleven or more, and a win needs a two-goal margin. A draw has no margin to give, so a draw keeps the exact rule. Cards, fouls, keeper saves and offsides have no stored column, so they are not offered.</p>
    </div>`;
  }

  async function readBoard() {
    const date = els.date.value;
    if (!date) {
      els.boardMeta.textContent = 'Choose a date first.';
      return;
    }
    els.boardBtn.disabled = true;
    els.boardMeta.textContent = 'Reading the record up to that date…';
    try {
      const res = await fetch('/api/unexpected/board', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ date }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        els.boardMeta.textContent = data.error || 'Could not read that date.';
        return;
      }
      state.board = data;
      renderBoard();
      loadScores(date);
    } catch (err) {
      els.boardMeta.textContent = 'Could not read that date.';
    } finally {
      els.boardBtn.disabled = false;
    }
  }

  /* ---------------------------------------------------------------- events */

  els.train.addEventListener('click', async () => {
    els.train.disabled = true;
    els.trainStatus.textContent = 'Starting…';
    try {
      const res = await fetch('/api/unexpected/train', { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        els.trainStatus.textContent = data.error || 'Could not start the run.';
        els.train.disabled = false;
        return;
      }
      startPolling();
    } catch (err) {
      els.trainStatus.textContent = 'Could not start the run.';
      els.train.disabled = false;
    }
  });

  els.boardBtn.addEventListener('click', readBoard);
  // One match at a time: clicking a fixture opens its analyzer, clicking it
  // again closes it, and clicking another match moves the panel there.
  els.boardOut.addEventListener('click', (event) => {
    const hit = event.target.closest('[data-un-open]');
    if (!hit) return;
    const key = hit.dataset.unOpen;
    state.openKey = state.openKey === key ? null : key;
    renderBoard();
  });
  els.pickerShow.addEventListener('click', () => {
    if (!state.board) return;
    renderPicker();
  });
  els.pickerAll.addEventListener('click', () => {
    picked.clear();
    for (const m of PICK_MARKETS) picked.add(m.id);
    for (const box of els.pickerMarkets.querySelectorAll('input[type="checkbox"]')) box.checked = true;
    renderPicker();
  });
  els.pickerNone.addEventListener('click', () => {
    picked.clear();
    for (const box of els.pickerMarkets.querySelectorAll('input[type="checkbox"]')) box.checked = false;
    renderPicker();
  });

  window.__loadUnexpected = () => {
    if (state.data) render();
    else load();
  };
  load();
})();
