'use strict';

/*
 * Feature lab tab.
 *
 * Reads the measured discovery report (scripts/feature-lab.mjs) and shows, for
 * each target, which pre-match features carry signal on the validation slice
 * and what that signal is worth on dates the model never saw.
 */

(() => {
  const els = {
    meta: document.getElementById('lab-meta'),
    targets: document.getElementById('lab-targets'),
    overview: document.getElementById('lab-overview'),
    run: document.getElementById('lab-run'),
    runStatus: document.getElementById('lab-run-status'),
    title: document.getElementById('lab-target-title'),
    targetMeta: document.getElementById('lab-target-meta'),
    models: document.getElementById('lab-models'),
    board: document.getElementById('lab-board'),
    note: document.getElementById('lab-note'),
  };
  if (!els.board) return;

  const state = { report: null, target: 'result', filter: 'structure', timer: null, poll: null };

  const esc = (v) =>
    String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const pct = (v) => (v == null ? '—' : `${(Number(v) * 100).toFixed(1)}%`);
  const n3 = (v) => (v == null ? '—' : Number(v).toFixed(3));
  const n2 = (v) => (v == null ? '—' : Number(v).toFixed(2));
  const n4 = (v) => (v == null ? '—' : Number(v).toFixed(4));

  const HEADS = {
    result: [
      ['accuracy', 'Accuracy', pct],
      ['logloss', 'Log loss', n4],
    ],
    goals: [
      ['mae', 'MAE goals', n3],
      ['rmse', 'RMSE', n3],
      ['within1', 'Within 1 goal', pct],
      ['spearman', 'Rank ρ', n3],
    ],
    btts: [
      ['accuracy', 'Accuracy', pct],
      ['auc', 'AUC', n3],
      ['logloss', 'Log loss', n4],
      ['brier', 'Brier', n3],
    ],
    over25: [
      ['accuracy', 'Accuracy', pct],
      ['auc', 'AUC', n3],
      ['logloss', 'Log loss', n4],
      ['brier', 'Brier', n3],
    ],
    early: [
      ['accuracy', 'Accuracy', pct],
      ['auc', 'AUC', n3],
      ['logloss', 'Log loss', n4],
      ['brier', 'Brier', n3],
    ],
    fg: [
      ['mae', 'MAE min', n2],
      ['rmse', 'RMSE min', n2],
      ['pearson', 'Correlation', n3],
    ],
  };

  const TARGET_LABEL = {
    result: 'Home / draw / away',
    goals: 'Total goals',
    btts: 'Both teams to score',
    over25: 'Over 2.5 goals',
    fg: 'First-goal minute',
    early: 'Goal inside 30 min',
  };

  const UNIT = { result: 'bits of MI', btts: 'AUC', over25: 'AUC', early: 'AUC', goals: '|ρ|', fg: '|ρ|' };

  const NOTE = {
    result:
      'Held-out accuracy is the share of matches whose 1X2 winner the model calls correctly, measured on dates after the training and validation slices. A three-class base rate is the share of the most common outcome.',
    goals:
      'MAE is the average error in goals per match. Rank ρ is the correlation between the predicted goal rate and the goals actually scored; 0 means no ordering information.',
    btts:
      'AUC 0.5 is a coin toss. Accuracy is measured at the 0.5 cut, and Brier is the mean squared probability error. The price row is the closing BTTS board, not a discovery.',
    over25:
      'AUC 0.5 is a coin toss. The price row is the closing over-2.5 board, not a discovery.',
    fg:
      'Only matches with a recorded first goal are scored. A minute prediction this noisy is the honest ceiling of a pre-match view: the timing depends on in-play events.',
    early:
      'Goal inside 30 minutes is scored only on matches with a recorded first goal. The price row is the closing board, which prices goals but not their timing.',
  };

  function modelLabel(name) {
    if (name === 'structure') return 'Structure only';
    if (name === 'market') return 'Closing price only';
    if (name === 'full') return 'Structure + price';
    return name;
  }

  function headCols(target, id) {
    const head = (HEADS[target] || []).find(([key]) => key === id);
    return head ? head[2] : n3;
  }

  function bestModel(target) {
    const models = target.models || [];
    if (!models.length) return null;
    if (target.id === 'goals' || target.id === 'fg') {
      const key = target.id === 'goals' ? 'mae' : 'mae';
      return models.reduce((a, b) => (b.metrics[key] < a.metrics[key] ? b : a));
    }
    if (target.id === 'result') {
      return models.reduce((a, b) => (b.metrics.accuracy > a.metrics.accuracy ? b : a));
    }
    return models.reduce((a, b) => (b.metrics.auc > a.metrics.auc ? b : a));
  }

  function overview() {
    const wanted = ['result', 'goals', 'btts', 'fg'];
    els.overview.innerHTML = wanted
      .map((id) => {
        const t = state.report.targets[id];
        if (!t) return '';
        const top = bestModel(t);
        const base = t.baseline || {};
        let value = '—';
        let detail = '';
        if (id === 'result') {
          value = pct(top?.metrics.accuracy);
          detail = `accuracy · ${modelLabel(top?.name)} · base ${pct(base.accuracy)}`;
        } else if (id === 'goals') {
          value = `${n3(top?.metrics.mae)} goals`;
          detail = `mean error · ${modelLabel(top?.name)} · base ${n3(base.mae)}`;
        } else if (id === 'btts') {
          value = n3(top?.metrics.auc);
          detail = `AUC · ${modelLabel(top?.name)} · base rate ${pct(base.rate)}`;
        } else {
          value = `${n2(top?.metrics.mae)} min`;
          detail = `mean error · ${modelLabel(top?.name)} · base ${n2(base.mae)}`;
        }
        return `<div class="lab-tile"><span>${esc(TARGET_LABEL[id])}</span><b>${esc(value)}</b><em>${esc(detail)}</em></div>`;
      })
      .join('');
  }

  function renderTargets() {
    els.targets.innerHTML = Object.keys(state.report.targets)
      .map((id) => {
        const on = id === state.target ? ' is-on' : '';
        return `<button type="button" class="dna-choice-btn${on}" data-target="${esc(id)}" role="tab" aria-selected="${id === state.target}">${esc(TARGET_LABEL[id] || id)}</button>`;
      })
      .join('');
  }

  function renderModels(t) {
    const cols = HEADS[t.kind] || HEADS[t.id] || [];
    const rows = [];
    const base = t.baseline || {};
    const showBase = (id) => {
      if (id === 'accuracy') return pct(base.accuracy);
      if (id === 'logloss') return n4(base.logloss);
      if (id === 'mae') return n3(base.mae);
      if (id === 'rmse') return n3(base.rmse);
      return null;
    };
    const baseCells = cols
      .map(([id]) => {
        const v = showBase(id);
        return `<td class="lab-metric">${v == null ? '—' : esc(v)}</td>`;
      })
      .join('');
    rows.push(
      `<tr><td class="lab-model-name"><b>Base rate</b><span>most common outcome / mean</span></td>${baseCells}</tr>`
    );
    for (const m of t.models || []) {
      const cells = cols
        .map(([id, , fmt]) => `<td class="lab-metric">${esc(fmt(m.metrics[id]))}</td>`)
        .join('');
      rows.push(
        `<tr><td class="lab-model-name"><b>${esc(modelLabel(m.name))}</b><span>${esc(m.desc)}</span></td>${cells}</tr>`
      );
    }
    els.models.innerHTML = `<div class="db-table-wrap"><table class="db-table lab-models"><thead><tr><th>Model</th>${cols
      .map(([, label]) => `<th>${esc(label)}</th>`)
      .join('')}</tr></thead><tbody>${rows.join('')}</tbody></table></div>`;
  }

  function renderBoard(t) {
    const unit = UNIT[t.id] || 'score';
    const list = (t.features || []).filter((f) => (state.filter === 'structure' ? f.kind === 'structure' : true));
    const showDir = t.kind !== 'multiclass';
    const rows = list.slice(0, 24).map((f, idx) => {
      const arrow = f.dir > 0 ? '↑' : '↓';
      return `<tr class="${f.kind === 'market' ? 'is-price' : ''}">
        <td class="lab-metric">${idx + 1}</td>
        <td>${esc(f.label)}</td>
        <td><span class="lab-badge ${f.kind === 'market' ? 'is-price' : 'is-struct'}">${f.kind === 'market' ? 'price' : 'structure'}</span></td>
        <td class="lab-metric">${esc(n4(f.val))}</td>
        <td class="lab-metric">${esc(f.test == null ? '—' : n4(f.test))}</td>
        <td class="lab-metric">${esc(f.coverage == null ? '—' : `${f.coverage}%`)}</td>
        ${showDir ? `<td class="lab-dir">${arrow}</td>` : ''}
      </tr>`;
    });
    els.board.innerHTML = `<table class="db-table lab-board"><thead><tr>
        <th>#</th><th>Feature</th><th>Uses</th>
        <th>Validation (${esc(unit)})</th><th>Held-out (${esc(unit)})</th><th>Coverage</th>${showDir ? '<th>Dir</th>' : ''}
      </tr></thead><tbody>${rows.join('')}</tbody></table>`;
  }

  function render() {
    const t = state.report.targets[state.target];
    if (!t) return;
    overview();
    renderTargets();
    els.title.textContent = `${TARGET_LABEL[t.id] || t.id} — feature leaderboard`;
    els.targetMeta.textContent = `${(t.features || []).length} candidates · top ${(t.top || []).length} enter the model`;
    renderModels(t);
    renderBoard(t);
    els.note.textContent = NOTE[t.id] || '';
    els.meta.textContent = `${state.report.corpus.matches.toLocaleString()} matches · ${state.report.corpus.leagues} competitions · ${state.report.split.testRows.toLocaleString()} held out from ${state.report.split.testFrom}`;
  }

  async function load() {
    try {
      const res = await fetch('/api/lab', { cache: 'no-store' });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        els.meta.textContent = body.error || 'No discovery report yet.';
        els.board.innerHTML = `<p class="hint">${esc(body.error || 'No discovery report yet.')} Run <code>node scripts/feature-lab.mjs</code>, or press “Discover again”.</p>`;
        return;
      }
      const data = await res.json();
      state.report = data.report;
      if (data.run && data.run.running) startPolling();
      render();
    } catch (err) {
      els.meta.textContent = 'Could not load the discovery report.';
    }
  }

  function startPolling() {
    if (state.poll) return;
    els.run.disabled = true;
    els.runStatus.textContent = 'Measuring every candidate…';
    state.poll = setInterval(async () => {
      try {
        const res = await fetch('/api/lab', { cache: 'no-store' });
        if (res.ok) {
          const data = await res.json();
          if (!data.run || !data.run.running) {
            clearInterval(state.poll);
            state.poll = null;
            els.run.disabled = false;
            els.runStatus.textContent = data.run && data.run.error ? `Run failed: ${data.run.error}` : 'Report updated.';
            state.report = data.report;
            render();
          }
        }
      } catch (err) {
        /* keep polling */
      }
    }, 2500);
  }

  els.targets.addEventListener('click', (event) => {
    const btn = event.target.closest('[data-target]');
    if (!btn) return;
    state.target = btn.dataset.target;
    render();
  });

  els.run.addEventListener('click', async () => {
    els.run.disabled = true;
    els.runStatus.textContent = 'Starting…';
    try {
      const res = await fetch('/api/lab/run', { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        els.runStatus.textContent = data.error || 'Could not start the run.';
        els.run.disabled = false;
        return;
      }
      startPolling();
    } catch (err) {
      els.runStatus.textContent = 'Could not start the run.';
      els.run.disabled = false;
    }
  });

  // Filter chip injected into the leaderboard card header area.
  const filterWrap = document.createElement('div');
  filterWrap.className = 'dna-choice lab-filter';
  filterWrap.innerHTML =
    '<button type="button" class="dna-choice-btn is-on" data-filter="structure" role="radio" aria-checked="true">Structure</button>' +
    '<button type="button" class="dna-choice-btn" data-filter="all" role="radio" aria-checked="false">With price</button>';
  els.board.parentNode.insertBefore(filterWrap, els.models);
  filterWrap.addEventListener('click', (event) => {
    const btn = event.target.closest('[data-filter]');
    if (!btn) return;
    state.filter = btn.dataset.filter;
    filterWrap.querySelectorAll('[data-filter]').forEach((b) => {
      const on = b.dataset.filter === state.filter;
      b.classList.toggle('is-on', on);
      b.setAttribute('aria-checked', String(on));
    });
    if (state.report) renderBoard(state.report.targets[state.target]);
  });

  window.__loadLab = () => {
    if (state.report) render();
    else load();
  };
  load();
})();
