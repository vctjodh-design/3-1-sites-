'use strict';

/* Models tab: the served stack — Model 1 and the deep reinforcement model. */

const modelsState = { polling: null };

function mesc(v) {
  return String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function mnum(v, d = 5) {
  return Number.isFinite(v) ? v.toFixed(d) : '—';
}
function mint(v) {
  return Number.isFinite(v) ? Math.round(v).toLocaleString() : '—';
}
function mwhen(iso) {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return String(iso);
  return date.toISOString().replace('T', ' ').slice(0, 16) + 'Z';
}
function mStatCard(label, value) {
  return `<div class="stat-card"><span>${mesc(label)}</span><b>${mesc(value)}</b></div>`;
}

function testCell(model) {
  if (model.status === 'blocked') return '<span class="model-status blocked">blocked</span>';
  const test = model.test;
  if (!test || !test.n) return '—';
  return `${mnum(test.log_loss)} <span class="models-source">n ${mint(test.n)}</span>`;
}

function accuracyCell(model) {
  const test = model.test;
  if (!test || !test.n || !Number.isFinite(test.accuracy)) return '—';
  return `${(test.accuracy * 100).toFixed(2)}%`;
}

function learnedCell(model) {
  if (model.key === 'm1') return `${mint(model.trained_rows)} matches`;
  if (model.key === 'drl') {
    return model.trained_matches
      ? `${mint(model.trained_matches)} matches`
      : `${mint(model.sims)} rollouts`;
  }
  return '—';
}

function statusCell(model) {
  const status = model.status || 'active';
  const text = status === 'active' ? 'serving' : status;
  return `<span class="model-status ${mesc(status)}">${mesc(text)}</span>`;
}

function modelCard(model) {
  return `<article class="model-card">
    <div class="model-card-head">
      <strong>${mesc(model.label)}</strong>
      ${statusCell(model)}
    </div>
    <p class="model-card-task">${mesc(model.task)}</p>
    <div class="model-card-metrics">
      <div><span>Learned on</span><b>${learnedCell(model)}</b></div>
      <div><span>Test log loss</span><b>${testCell(model)}</b></div>
      <div><span>Accuracy</span><b>${accuracyCell(model)}</b></div>
    </div>
  </article>`;
}

function renderLadderStats(served) {
  const el = document.getElementById('model-stats');
  if (!el) return;
  if (!served) {
    el.innerHTML = mStatCard('Served stack', 'No artifact');
    return;
  }
  const m1 = served.models.find((model) => model.key === 'm1');
  const drl = served.models.find((model) => model.key === 'drl');
  const deep = served.deep_rl || {};
  el.innerHTML = [
    `<div class="stat-card"><span>Served version</span><b class="model-version-stat">${mesc(served.version || '—')}</b></div>`,
    mStatCard('Deep RL version', deep.version || '—'),
    mStatCard('Stored matches', mint(served.corpus?.matches)),
    mStatCard('Environment matches', mint(deep.environment_matches)),
    mStatCard('Model 1 log loss', m1?.test ? mnum(m1.test.log_loss) : '—'),
    mStatCard('Deep RL log loss', drl?.test ? mnum(drl.test.log_loss) : '—'),
    mStatCard('Rollouts per match', mint(deep.runs)),
    mStatCard('Written', mwhen(served.created_at)),
  ].join('');
}

function heldOutTable(tests) {
  if (!tests) return '';
  const row = (label, test) => {
    if (!test || !test.n) return '';
    return `<tr><td>${mesc(label)}</td><td class="num">${mnum(test.log_loss)}</td><td class="num">${(test.accuracy * 100).toFixed(2)}%</td><td class="num">${mint(test.n)}</td></tr>`;
  };
  const first = tests.drl_first_goal;
  return `<div class="heldout-block">
    <h3 class="models-heading">Held-out evaluation — same pipeline as the page</h3>
    <p class="section-note">Every row is scored by <code>lib/pipeline.js</code> → <code>lib/drl.js</code>. Model 1 reads the de-vigged closing market; the ablation is the only Model 1 row without it. The deep RL rows roll the trained policy out for each held-out fixture: one with the learned policy, one with the policy pinned to “hold”, so the agent's own contribution is measured rather than claimed.</p>
    <table class="models-table">
      <thead><tr><th>Test</th><th class="num">Log loss</th><th class="num">Accuracy</th><th class="num">N</th></tr></thead>
      <tbody>
        ${row('Model 1 — pre-match', tests.m1)}
        ${row('Model 1 — priced rows', tests.m1_priced)}
        ${row('Model 1 — odds-free ablation', tests.m1_no_odds)}
        ${row('Deep RL — learned policy (served)', tests.drl)}
        ${row('Deep RL — policy pinned to hold', tests.drl_hold)}
        ${row('Closing line — benchmark', tests.market)}
      </tbody>
    </table>
    ${first && Number.isFinite(first.actual_mean)
      ? `<p class="hint">First-goal timing on the same window: stored matches average <b>${first.actual_mean}′</b> to the opening goal across ${mint(first.actual_matches)} fixtures; the rollouts average <b>${first.predicted_mean ?? '—'}′</b>.</p>`
      : ''}
  </div>`;
}

function calibrationTable(calibration) {
  if (!calibration) return '';
  const row = (label, market) => {
    if (!market || !market.n) return '';
    const bias = market.bias * 100;
    return `<tr><td>${mesc(label)}</td><td class="num">${market.n.toLocaleString()}</td><td class="num">${(market.predicted * 100).toFixed(2)}%</td><td class="num">${(market.actual * 100).toFixed(2)}%</td><td class="num">${bias >= 0 ? '+' : ''}${bias.toFixed(2)} pts</td><td class="num">${mnum(market.brier)}</td><td class="num">${mnum(market.log_loss)}</td></tr>`;
  };
  const rows = [row('M1 head — BTTS', calibration.m1?.btts), row('M1 head — Over 2.5', calibration.m1?.over25)].filter(Boolean);
  if (!rows.length) return '';
  return `<div class="heldout-block">
    <h3 class="models-heading">Calibration — predicted vs actual</h3>
    <p class="section-note">A bias near 0 means the model's average probability matches the observed rate; Brier and log loss measure the full distribution. These are Model 1's goal heads, which stay in the artifact as the priced reference beside the deep RL goal numbers.</p>
    <table class="models-table">
      <thead><tr><th>Model / market</th><th class="num">N</th><th class="num">Predicted</th><th class="num">Actual</th><th class="num">Bias</th><th class="num">Brier</th><th class="num">Log loss</th></tr></thead>
      <tbody>${rows.join('')}</tbody>
    </table>
  </div>`;
}

function renderServed(served) {
  renderLadderStats(served);
  const rows = document.getElementById('served-rows');
  const meta = document.getElementById('served-meta');
  const note = document.getElementById('served-note');
  const evaluation = document.getElementById('served-eval');
  if (!rows) return;
  if (!served) {
    rows.innerHTML = '<p class="hint">No served artifact. Press retrain to fit the stack.</p>';
    if (meta) meta.textContent = '';
    if (note) note.textContent = '';
    return;
  }
  if (meta) {
    meta.textContent = `version ${served.version} · ${mint(served.corpus?.rows)} stored rows across ${mint(served.corpus?.matches)} matches · written ${mwhen(served.created_at)}`;
  }
  rows.innerHTML = served.models.map(modelCard).join('');
  if (evaluation) evaluation.innerHTML = heldOutTable(served.test) + calibrationTable(served.calibration);

  if (note) {
    const deep = served.deep_rl || {};
    note.textContent = 'The served stack has two models. Model 1 reads the pre-match block and the de-vigged closing market when a price exists, and stays the priced benchmark. '
      + 'The deep reinforcement model is the served prediction: its Poisson scoring environment learns each side′s goal rate from earlier results only, a deep Q-network learns by self-play which tactical mode to play in each 15-minute block, '
      + 'and the greedy policy rolled out against itself produces the 1X2, goals, scoreline and first-goal-timing numbers.'
      + (deep.environment_matches ? ` Environment fitted on ${mint(deep.environment_matches)} matches · ${mint(deep.episodes)} self-play episodes · ${mint(deep.q_steps)} Q-learning steps.` : '');
  }
}

function renderTrain(train) {
  const status = document.getElementById('model-train-status');
  const stepsEl = document.getElementById('model-train-steps');
  const bar = document.getElementById('model-train-progress');
  const log = document.getElementById('model-train-log');
  const result = document.getElementById('model-train-result');
  const btn = document.getElementById('model-train-btn');
  if (!status) return;

  const steps = Array.isArray(train?.steps) ? train.steps : [];
  const done = steps.filter((step) => step.status === 'done').length;
  const running = train?.status === 'running';
  if (btn) btn.disabled = running;

  if (running) {
    status.textContent = train.step
      ? `Running step ${train.step.index + 1} of ${steps.length || 5} — ${train.step.label}`
      : 'Starting the stack refit…';
  } else if (train?.status === 'done') {
    status.textContent = train.result
      ? `Done — now serving version ${train.result.version}`
      : 'Done — served artifact refreshed';
  } else if (train?.status === 'failed') {
    status.textContent = `Failed — ${train.error || 'see log'}`;
  } else {
    status.textContent = 'Idle — press retrain to refit the served stack.';
  }
  status.className = train?.status === 'failed' ? 'progress-meta err' : train?.status === 'done' ? 'progress-meta ok' : 'progress-meta';

  if (bar) {
    const fraction = steps.length ? (done + (running && train.step ? 0.5 : 0)) / steps.length : 0;
    bar.style.width = `${Math.min(100, Math.round(fraction * 100))}%`;
  }
  if (stepsEl) {
    stepsEl.innerHTML = steps.map((step) => `<li class="${mesc(step.status)}">${mesc(step.label)}</li>`).join('');
  }
  if (log) log.textContent = (train?.log || []).slice(-80).join('\n') || 'No run yet.';

  if (result) {
    if (train?.status === 'done' && train.result) {
      const served = train.result;
      result.innerHTML = `<div class="model-result">
        <p class="ok"><strong>Completed.</strong> Served version <span class="model-version">${mesc(served.version)}</span> · trained until ${mesc(served.trained_until)} · written ${mwhen(served.created_at)}</p>
        <p class="hint">${mint(served.corpus?.rows)} stored rows across ${mint(served.corpus?.matches)} matches, all on this version. The served 1X2 is the deep RL model; Model 1 is the priced benchmark. Held-out numbers are on matches after the training cutoff.</p>
        <div class="served-models">${served.models.map(modelCard).join('')}</div>
      </div>`;
    } else if (train?.status === 'failed') {
      result.innerHTML = `<p class="err">${mesc(train.error || 'Retraining failed.')} The previously served artifact and its rows were left in place.</p>`;
    } else {
      result.innerHTML = '';
    }
  }
}

async function loadModels() {
  try {
    const res = await fetch('/api/models', { cache: 'no-store' });
    const data = await res.json();
    renderServed(data.served);
    renderTrain(data.train);
    if (data.train?.status === 'running' && !modelsState.polling) pollTraining();
  } catch (error) {
    const el = document.getElementById('model-stats');
    if (el) el.innerHTML = mStatCard('Error', error.message);
  }
}

function pollTraining() {
  if (modelsState.polling) return;
  modelsState.polling = setInterval(async () => {
    try {
      const res = await fetch('/api/models/train', { cache: 'no-store' });
      const train = await res.json();
      renderTrain(train);
      if (train.status !== 'running') {
        clearInterval(modelsState.polling);
        modelsState.polling = null;
        loadModels();
      }
    } catch {
      clearInterval(modelsState.polling);
      modelsState.polling = null;
    }
  }, 2000);
}

async function startTraining() {
  const btn = document.getElementById('model-train-btn');
  if (btn) btn.disabled = true;
  try {
    const res = await fetch('/api/models/train', { method: 'POST' });
    const body = await res.json();
    if (!res.ok) {
      renderTrain({ status: 'failed', error: body.error || `HTTP ${res.status}`, steps: [], log: [] });
      return;
    }
    renderTrain(body);
    pollTraining();
  } catch (error) {
    renderTrain({ status: 'failed', error: error.message, steps: [], log: [] });
  }
}

window.__loadModels = loadModels;
document.getElementById('model-train-btn')?.addEventListener('click', startTraining);
