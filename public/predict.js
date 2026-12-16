'use strict';

/**
 * Predictions tab.
 *
 * This tab owns its records: "Process date" stores a date's pre-match fixtures
 * here (past or future, no historical result required) and never writes to the
 * finished-match database. It scores one at a time or the whole card through the
 * served stack, and each fixture shows both reads side by side: the deep RL
 * rollout and Model 1, the priced pre-match benchmark. Every number comes from
 * the stored pre-match record, and the count of stored inputs is shown so thin
 * data is visible rather than hidden.
 */

const predictDateEl = document.getElementById('predict-date');
const predictListEl = document.getElementById('predict-list');
const predictMetaEl = document.getElementById('predict-meta');
const predictEmptyEl = document.getElementById('predict-empty');
const predictAllBtn = document.getElementById('predict-all');
const predictLoadBtn = document.getElementById('predict-load');
const predictResultEl = document.getElementById('predict-result');
const predictDatesEl = document.getElementById('predict-dates');

/** Scored reads, keyed by fixture key, so leaving the tab does not lose them. */
const predictCache = new Map();
let predictFixtures = [];
let predictBusy = false;
/** True once a date was supplied by the caller or picked in the date field. */
let predictDateChosen = false;
let predictInitPromise = null;
/** Dates that hold stored fixtures, from the last store read. */
let predictDates = [];

function escHtml(v) {
  return String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function predictToday() {
  const d = new Date();
  const pad = (v) => String(v).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function predictAddDays(key, amount) {
  const [y, m, d] = String(key).split('-').map(Number);
  const dt = new Date(y, m - 1, d, 12);
  dt.setDate(dt.getDate() + amount);
  const pad = (v) => String(v).padStart(2, '0');
  return `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}`;
}

function pctText(value) {
  const n = Number(value);
  return Number.isFinite(n) ? `${(n * 100).toFixed(1)}%` : '–';
}

function num(value, digits = 2) {
  const n = Number(value);
  return Number.isFinite(n) ? n.toFixed(digits) : '–';
}

function priceText(price) {
  if (!price) return 'no 1X2 price recorded';
  return `1 ${num(price.home)} · X ${num(price.draw)} · 2 ${num(price.away)}`;
}

/* ---------- context selection: no price ---------- */

/**
 * The day's selection comes from the deep context net: pre-match structure
 * only (Elo, table, form, venue, rest, style, league priors, head-to-head).
 * No price is read here, so the ranking is not a market read.
 */
let predictContext = null;
let predictContextDate = '';
/** How many of the day's ranked fixtures the card shows at most. */
const CONTEXT_PICKS_MAX = 15;

async function loadContext(date) {
  predictContextDate = date;
  try {
    const res = await fetch(`/api/context/card?date=${encodeURIComponent(date)}`, { cache: 'no-store' });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Could not read the context model');
    if (predictContextDate !== date) return;
    predictContext = data;
  } catch (error) {
    if (predictContextDate === date) predictContext = { date, error: error.message, fixtures: [] };
  }
}

/** Hit rate at or above a confidence floor, from the artifact's band table. */
function bandRate(bands, floor) {
  const rows = (bands || []).filter((band) => {
    const match = String(band.band).match(/\d+/);
    return match ? Number(match[0]) >= floor : false;
  });
  const n = rows.reduce((sum, band) => sum + band.n, 0);
  const hits = rows.reduce((sum, band) => sum + band.n * band.hitRate, 0);
  return n ? { n, rate: hits / n } : null;
}

function shortClock(time) {
  return time ? String(time).slice(0, 5) : '--:--';
}

function renderContextCard() {
  const context = predictContext;
  if (!context) return '';
  if (context.error) {
    return `<section class="predict-shortlist" aria-label="Context picks">
      <div class="predict-shortlist-head"><h2>Context picks</h2><span class="hint">no price used</span></div>
      <p class="hint">${escHtml(context.error)}</p>
    </section>`;
  }
  // The whole card is ranked, so show the widest useful slice of it (15) rather
  // than only the top three; the measured day-shape line still refers to the
  // top three, which are the first three rows here.
  const rated = (context.fixtures || []).filter((fixture) => fixture.pick && !fixture.error);
  const picks = rated.slice(0, CONTEXT_PICKS_MAX);
  if (!picks.length) return '';

  const metrics = context.metrics || {};
  const strong = bandRate(metrics.bands, 55);
  const shape = metrics.dayShape;
  const rows = picks.map((fixture, index) => {
    const thin = Number(fixture.coverage) < 0.4;
    const why = (fixture.why || []).slice(0, 2)
      .map((item) => `${item.push === 'against' ? 'against' : 'for'}: ${item.label} ${num(item.value)}`)
      .join(' · ');
    return `
    <li class="predict-short" data-jump="${escHtml(fixture.key)}" title="Jump to ${escHtml(fixture.home)} vs ${escHtml(fixture.away)}">
      <span class="predict-short-rank">${index + 1}</span>
      <span class="predict-short-main">
        <b>${escHtml(fixture.pickLabel)}</b>
        <small>${escHtml(shortClock(fixture.time))} · ${escHtml(fixture.home)} vs ${escHtml(fixture.away)}${fixture.league ? ` · ${escHtml(fixture.league)}` : ''}</small>
        ${why ? `<small class="predict-context-why">${escHtml(why)}</small>` : ''}
      </span>
      <span class="predict-short-conf">
        <b>${pctText(fixture.confidence)}</b>
        <small>${thin ? `thin record ${fixture.present}/${fixture.total}` : `${fixture.present}/${fixture.total} inputs`}</small>
      </span>
    </li>`;
  }).join('');

  const measured = Number.isFinite(Number(metrics.accuracy))
    ? `On ${Number(metrics.n).toLocaleString()} held-out fixtures (${escHtml(metrics.testFrom || '')} → ${escHtml(metrics.testTo || '')}) the net called ${pctText(metrics.accuracy)} of results${strong ? `, and ${pctText(strong.rate)} when it was at least ${pctText(0.55)} sure (n=${strong.n.toLocaleString()})` : ''}.`
    : '';
  const dayLine = shape
    ? ` On the ${shape.dates} held-out dates with four or more fixtures, at least two of its top three landed on ${pctText(shape.atLeastTwo)} of them.`
    : '';
  const market = Number.isFinite(Number(metrics.market))
    ? ` The closing market called ${pctText(metrics.market)} of the same results — that is the benchmark this selector is measured against, not an input.`
    : '';

  return `
    <section class="predict-shortlist" aria-label="Context picks">
      <div class="predict-shortlist-head">
        <h2>Context picks on ${escHtml(context.date || 'this date')}</h2>
        <span class="hint">deep context net · ${Number(context.ensemble) || 1} seeds · top ${picks.length} of ${rated.length} fixtures · no price, no market input</span>
      </div>
      <ol class="predict-short-list">${rows}</ol>
      <p class="hint">${measured}${dayLine}${market}</p>
      <p class="hint">Inputs: Elo, table and points, goals for/against, venue splits, form, BTTS/over/clean-sheet rates, first-goal timing, rest and congestion, possession and pressing gaps, league priors and head-to-head — ${Number(context.architecture?.[0]) || 53} values, rebuilt from matches strictly earlier than kick-off.</p>
    </section>`;
}

/* ---------- draw watch: the joint scoreline model ---------- */

/**
 * The 1X2 reads above name one winner. Draws are a quarter of the record and
 * the scoreline model is the only read here that can describe one: it outputs a
 * probability for every scoreline at once, so the draw call and the 0-0, 1-1 and
 * 2-2 calls are the same grid read three ways. No price is involved.
 */
let predictScores = null;
let predictScoresDate = '';
const DRAWS_SHOWN = 6;

async function loadScores(date) {
  predictScoresDate = date;
  try {
    const res = await fetch(`/api/score/card?date=${encodeURIComponent(date)}`, { cache: 'no-store' });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Could not read the scoreline model');
    if (predictScoresDate !== date) return;
    predictScores = data;
  } catch (error) {
    if (predictScoresDate === date) predictScores = { date, error: error.message, fixtures: [] };
  }
}

function renderDrawWatch() {
  const scores = predictScores;
  if (!scores) return '';
  if (scores.error) {
    return `<section class="predict-shortlist" aria-label="Draw and low-score watch">
      <div class="predict-shortlist-head"><h2>Draw &amp; low-score watch</h2><span class="hint">no price used</span></div>
      <p class="hint">${escHtml(scores.error)}</p>
    </section>`;
  }
  const rows = (scores.fixtures || []).filter((fixture) => fixture.draw != null && !fixture.error).slice(0, DRAWS_SHOWN);
  if (!rows.length) return '';

  const metrics = scores.metrics || {};
  const strong = metrics.strong;
  const market = metrics.market;

  const list = rows.map((fixture, index) => `
    <li class="predict-short" data-jump="${escHtml(fixture.key)}" title="Jump to ${escHtml(fixture.home)} vs ${escHtml(fixture.away)}">
      <span class="predict-short-rank">${index + 1}</span>
      <span class="predict-short-main">
        <b>${escHtml(fixture.home)} vs ${escHtml(fixture.away)}</b>
        <small>${escHtml(shortClock(fixture.time))}${fixture.league ? ` · ${escHtml(fixture.league)}` : ''}</small>
        <small class="predict-context-why">1-1 ${pctText(fixture.low?.oneOne)} · 0-0 ${pctText(fixture.low?.nil)} · 2-2 ${pctText(fixture.low?.twoTwo)} · likeliest score ${escHtml(fixture.top?.[0]?.score || '–')} ${pctText(fixture.top?.[0]?.p)}</small>
      </span>
      <span class="predict-short-conf">
        <b>${pctText(fixture.draw)}</b>
        <small>draw</small>
      </span>
    </li>`).join('');

  const measured = Number.isFinite(Number(metrics.n))
    ? `On ${Number(metrics.n).toLocaleString()} held-out fixtures (${escHtml(metrics.testFrom || '')} → ${escHtml(metrics.testTo || '')}) its exact score was right ${pctText(metrics.exactTop1)} of the time and in its top three ${pctText(metrics.exactTop3)}.`
    : '';
  const strongLine = strong && Number.isFinite(Number(metrics.baseRate))
    ? ` When it put the draw at ${pctText(0.27)} or more, ${pctText(strong.rate)} of those matches were drawn (n=${strong.n.toLocaleString()}), against ${pctText(metrics.baseRate)} across the record.`
    : '';
  const marketLine = market && Number.isFinite(Number(metrics.drawBrier))
    ? ` The closing market's draw read scored a Brier of ${Number(market.brier).toFixed(3)} here against ${Number(metrics.drawBrier).toFixed(3)} for this model, so the price is still the sharper draw read — it is shown as the benchmark, not used as an input.`
    : '';

  return `
    <section class="predict-shortlist" aria-label="Draw and low-score watch">
      <div class="predict-shortlist-head">
        <h2>Draw &amp; low-score watch on ${escHtml(scores.date || 'this date')}</h2>
        <span class="hint">deep scoreline net · ${Number(scores.ensemble) || 1} seeds · 0-0 to 5+-5+ · no price</span>
      </div>
      <ol class="predict-short-list">${list}</ol>
      <p class="hint">${measured}${strongLine}${marketLine}</p>
      <p class="hint">One grid read three ways: the draw is the 0-0, 1-1, 2-2, 3-3, 4-4 and 5+-5+ cells added together, so the low-score figures cannot contradict it. Inputs: the same pre-match structure as the context net, plus each side's own draw rate, low-scoring rate, 0-0 and 1-1 rates and how evenly matched the fixture is. Median draw read on this date: ${pctText(scores.day?.medianDraw)}.</p>
    </section>`;
}

/* ---------- prediction read ---------- */

function bar(label, probability, tone) {
  const value = Number(probability);
  const width = Number.isFinite(value) ? Math.max(0, Math.min(100, value * 100)) : 0;
  return `
    <div class="predict-bar">
      <span class="predict-bar-label">${escHtml(label)}</span>
      <span class="predict-bar-track"><span class="predict-bar-fill ${tone}" style="width:${width.toFixed(1)}%"></span></span>
      <b>${pctText(probability)}</b>
    </div>`;
}

/** The call sheet: one committed outcome per market, plus the composed ticket. */
function callSheet(call) {
  if (!call) return '';
  const rows = (call.markets || []).map((market) => `
    <li class="predict-call-row">
      <span class="predict-call-market">${escHtml(market.market_label)}</span>
      <b>${escHtml(market.label)}</b>
      <span class="predict-call-prob">${pctText(market.probability)}</span>
      <span class="predict-grade g-${escHtml(market.confidence)}">${escHtml(market.confidence)}</span>
      ${market.reason ? `<small>${escHtml(market.reason)}</small>` : ''}
    </li>`).join('');

  return `
    <div class="predict-calls">
      <p class="predict-call predict-call-${escHtml(call.confidence)}" title="${escHtml(call.note || '')}">
        <span class="predict-call-kicker">Call</span>
        <b>${escHtml(call.label)}</b>
        <span>${pctText(call.probability)} · ${escHtml(call.headline_market || '')} · ${escHtml(call.confidence)} confidence</span>
      </p>
      ${rows ? `<ul class="predict-call-list">${rows}</ul>` : ''}
      ${call.ticket ? `<p class="predict-call-ticket"><b>Firm calls</b> ${escHtml(call.ticket)}</p>` : ''}
      ${call.script ? `<p class="predict-call-script">${escHtml(call.script)}</p>` : ''}
      ${call.caveat ? `<p class="predict-call-caveat">${escHtml(call.caveat)}</p>` : ''}
    </div>`;
}

/** One model's read: 1X2, goals, and its three most likely scorelines. */
function readCard(read, { title, note, call = null }) {
  const over = Number(read.over25);
  const under = Number.isFinite(over) ? 1 - over : null;
  const btts = Number(read.btts);
  const noBtts = Number.isFinite(btts) ? 1 - btts : null;
  const top = (read.top || []).slice(0, 3);

  return `
    <section class="predict-model">
      <p class="predict-model-head"><b>${escHtml(title)}</b>${note ? `<span>${escHtml(note)}</span>` : ''}</p>
      ${call ? callSheet(call) : ''}
      <div class="predict-1x2">
        ${bar('Home win (1)', read.p1, 'home')}
        ${bar('Draw (X)', read.pX, 'draw')}
        ${bar('Away win (2)', read.p2, 'away')}
      </div>
      <div class="predict-metrics">
        <div class="predict-metric">
          <span>Both teams to score</span>
          <b>${pctText(btts)}</b>
          <small>no ${pctText(noBtts)}</small>
        </div>
        <div class="predict-metric">
          <span>Over 2.5 goals</span>
          <b>${pctText(over)}</b>
          <small>under ${pctText(under)}</small>
        </div>
        <div class="predict-metric">
          <span>Expected goals</span>
          <b>${num(read.lambda_home)} – ${num(read.lambda_away)}</b>
          <small>total ${num(read.expected_goals)}</small>
        </div>
      </div>
      ${read.source === 'causal' ? '' : `<div class="predict-scores">
        <h4>Top 3 correct scores</h4>
        ${top.length
          ? `<ol>${top.map((entry) => `<li><span>${escHtml(entry.score)}</span><b>${pctText(entry.probability)}</b></li>`).join('')}</ol>`
          : '<p class="hint">The score distribution was not returned for this fixture.</p>'}
      </div>`}
    </section>`;
}

/**
 * The causal engine's read: the same fixture played as a phase script, with the
 * vulnerability edges and the mechanism history that moved it. It is shown
 * beside the two statistical reads, not instead of them, and its effect line
 * says what its mechanisms changed against the same model with them off.
 */
function causalCard(causal, { compact = false } = {}) {
  if (!causal) return '';
  const head = `
    <p class="predict-model-head">
      <b>${compact ? 'Why: mechanism graph' : 'Causal state-transition engine'}</b>
      <span>${causal.error ? 'unavailable' : `${Number(causal.runs) || 0} phase scripts · ${compact ? 'edges and mechanism history' : 'mechanism graph'}`}</span>
    </p>`;
  if (causal.error) {
    return `<section class="predict-model causal">${head}<p class="hint">${escHtml(causal.error)}</p></section>`;
  }
  const effect = causal.effect || null;
  const effectLine = effect
    ? `Rate multipliers moved 1 ${effect.p1 >= 0 ? '+' : ''}${(effect.p1 * 100).toFixed(1)} pp · X ${effect.pX >= 0 ? '+' : ''}${(effect.pX * 100).toFixed(1)} · 2 ${effect.p2 >= 0 ? '+' : ''}${(effect.p2 * 100).toFixed(1)} against the same venue/season base rates with every multiplier switched off`
    : null;

  const phases = (causal.phase_script || []).map((phase) => `
    <div class="causal-phase">
      <span class="causal-phase-label">${escHtml(phase.label)}</span>
      <b class="mono">${num(phase.lambda_home, 2)} – ${num(phase.lambda_away, 2)}</b>
      <small>${escHtml(phase.read || '')}</small>
      ${(phase.evidence || []).length ? `<ul>${phase.evidence.map((line) => `<li>${escHtml(line)}</li>`).join('')}</ul>` : ''}
    </div>`).join('');

  const edges = (causal.edges || []).map((edge) => `
    <li class="causal-edge causal-edge-${escHtml(edge.kind || 'other')}">
      <span class="mech-tag">${escHtml(String(edge.kind || 'edge').replace(/_/g, ' '))}</span>
      <b>${escHtml(edge.label || '')}</b>
      <span class="muted">${edge.raises ? `→ ${escHtml(edge.raises)}` : ''} · weight ${num(edge.weight, 2)}</span>
      ${(edge.evidence || []).length ? `<ul>${edge.evidence.filter(Boolean).map((line) => `<li>${escHtml(line)}</li>`).join('')}</ul>` : ''}
    </li>`).join('');

  const tagList = (side) => {
    const entry = causal.mechanisms?.[side];
    if (!entry?.tags?.length) {
      return `<p class="hint">${escHtml(entry?.team || (side === 'home' ? 'Home side' : 'Away side'))}: no mechanism tags stored yet — process its matches to build the graph.</p>`;
    }
    return `<div class="mech-side"><b>${escHtml(entry.team || side)}</b> <small class="muted">${entry.matches} match(es) with tags</small>
      <div class="mech-chips">${entry.tags.map((tag) => `<span class="mech-chip" title="${escHtml(tag.example || '')}">${escHtml(String(tag.tag).replace(/_/g, ' '))} <b>${tag.count}</b>${tag.rate ? ` <small>${num(tag.rate, 2)}/m</small>` : ''}</span>`).join('')}</div></div>`;
  };

  const formLine = (side) => {
    const form = causal.form?.[side];
    if (!form) return '';
    const name = side === 'home' ? 'Home' : 'Away';
    return `<li><b>${name} form</b> <span class="muted">raw ${num(form.raw?.ppg, 2)} PPG from ${form.matches} match(es) · shrunk ${num(form.shrunk?.ppg, 2)} · reliability ${num(form.reliability, 2)}</span></li>`;
  };

  return `
    <section class="predict-model causal">
      ${head}
      ${compact ? '' : `<div class="predict-1x2">
        ${bar('Home win (1)', causal.p1, 'home')}
        ${bar('Draw (X)', causal.pX, 'draw')}
        ${bar('Away win (2)', causal.p2, 'away')}
      </div>
      <div class="predict-metrics">
        <div class="predict-metric"><span>Both teams to score</span><b>${pctText(causal.btts)}</b><small>phase-script share</small></div>
        <div class="predict-metric"><span>Over 2.5 goals</span><b>${pctText(causal.over25)}</b><small>phase-script share</small></div>
        <div class="predict-metric"><span>Expected goals</span><b>${num(causal.lambdas?.home)} – ${num(causal.lambdas?.away)}</b><small>total ${num(causal.expected_goals)}</small></div>
      </div>`}
      ${effectLine ? `<p class="causal-effect">${escHtml(effectLine)}</p>` : ''}
      ${phases ? `<div class="causal-phases">${phases}</div>` : ''}
      <h4 class="causal-title">Vulnerability &amp; capability edges</h4>
      <ul class="causal-edges">${edges || '<li class="hint">No edge could be measured from the stored rows for this fixture.</li>'}</ul>
      <h4 class="causal-title">Form reliability, not raw form</h4>
      <ul class="causal-edges"><li><ul>${formLine('home')}${formLine('away')}</ul></li></ul>
      <h4 class="causal-title">Mechanism history (before kick-off)</h4>
      <div class="mech-sides">${tagList('home')}${tagList('away')}</div>
      ${(causal.gaps || []).length ? `<p class="hint">Gaps: ${escHtml(causal.gaps.join(' · '))}</p>` : ''}
      <p class="hint">${escHtml(causal.basis || '')}</p>
    </section>`;
}

/**
 * The served read first, then every statistical benchmark beside it. The served
 * read is the causal engine when it could be built; the deep RL rollout and
 * Model 1 are rendered as benchmarks over the same stored input vector, so the
 * page always shows all three rather than hiding the models behind one number.
 */
function renderRead(prediction) {
  const served = prediction.served || {};
  const benchmarks = prediction.benchmarks || (prediction.benchmark ? [prediction.benchmark] : []);
  const inputs = prediction.inputs || { total: 0, real: 0, missing: 0 };
  const note = served.source === 'causal'
    ? `served read · ${Number(served.runs) || 0} phase scripts · mechanism graph · ${inputs.real}/${inputs.total} inputs stored`
    : [served.runs ? `${served.runs} rollouts` : null, `${inputs.real}/${inputs.total} inputs stored`].filter(Boolean).join(' · ');
  const cards = [readCard(served, { title: served.model || 'Served read', note, call: prediction.verdict })];
  for (const benchmark of benchmarks) {
    cards.push(readCard(benchmark, {
      title: benchmark.model || 'Statistical model',
      note: benchmark.source === 'm1' ? 'priced benchmark · same stored inputs' : 'statistical benchmark · same stored inputs',
    }));
  }
  return `<div class="predict-read"><div class="predict-models">${cards.join('')}</div>${causalCard(prediction.causal, { compact: served.source === 'causal' })}</div>`;
}

/** The score net's draw read for one fixture, when the date has been loaded. */
function drawFor(key) {
  const rows = predictScores && predictScores.fixtures;
  if (!Array.isArray(rows)) return null;
  return rows.find((entry) => entry.key === key && !entry.error) || null;
}

function renderItem(fixture) {
  const cached = predictCache.get(fixture.key);
  const drawRead = drawFor(fixture.key);
  const coverage = fixture.coverage || { real: 0, total: 0 };
  const share = coverage.total ? Math.round((coverage.real / coverage.total) * 100) : 0;
  return `
    <article class="predict-item" data-key="${escHtml(fixture.key)}">
      <header class="predict-item-head">
        <div class="predict-when">
          <b>${escHtml(fixture.time || '--:--')}</b>
          <span>${escHtml(fixture.league || 'Unknown competition')}</span>
        </div>
        <div class="predict-teams">
          <b>${escHtml(fixture.home)}</b><span>vs</span><b>${escHtml(fixture.away)}</b>
        </div>
        <div class="predict-price">${escHtml(priceText(fixture.price))}</div>
        <div class="predict-item-actions">
          <span class="hint">${coverage.real}/${coverage.total} inputs · ${share}%${drawRead ? ` · draw ${pctText(drawRead.draw)}` : ''}</span>
          <button class="btn small primary" type="button" data-predict="${escHtml(fixture.key)}">${cached ? 'Re-predict' : 'Predict'}</button>
          <button class="btn small danger" type="button" data-delete="${escHtml(fixture.key)}" aria-label="Delete the stored record for ${escHtml(fixture.home)} versus ${escHtml(fixture.away)}">Delete</button>
        </div>
      </header>
      <div class="predict-body" data-body="${escHtml(fixture.key)}">${bodyHtml(fixture.key)}</div>
    </article>`;
}

function renderList() {
  if (!predictListEl) return;
  const date = predictDateEl?.value || '';
  const allPriced = predictFixtures.filter((fixture) => fixture.price).length;
  const stored = predictFixtures.reduce((sum, fixture) => sum + (fixture.coverage?.real || 0), 0);
  const total = predictFixtures.reduce((sum, fixture) => sum + (fixture.coverage?.total || 0), 0);
  if (predictMetaEl) {
    predictMetaEl.textContent = predictFixtures.length
      ? `${predictFixtures.length} fixture(s) on ${date} · ${allPriced} with a 1X2 price · ${stored}/${total} input values stored`
      : `No pre-match fixtures stored for ${date || 'this date'}`;
  }
  predictListEl.innerHTML = renderContextCard() + renderDrawWatch() + predictFixtures.map(renderItem).join('');
  if (predictEmptyEl) predictEmptyEl.hidden = Boolean(predictFixtures.length);
  if (predictAllBtn) predictAllBtn.disabled = !predictFixtures.length || predictBusy;
  renderStoredDates();
}

/**
 * On a date with no stored fixtures, list the dates that do have them as
 * buttons, so the tab is never an empty screen with no way forward.
 */
function renderStoredDates() {
  if (!predictDatesEl) return;
  const date = predictDateEl?.value || '';
  const others = predictDates.filter((entry) => entry.date && entry.date !== date);
  if (predictFixtures.length || !others.length) {
    predictDatesEl.hidden = true;
    predictDatesEl.innerHTML = '';
    return;
  }
  predictDatesEl.hidden = false;
  predictDatesEl.innerHTML = '<p class="hint">Dates that do have stored fixtures:</p>'
    + others.map((entry) => `<button class="btn small" type="button" data-load-date="${escHtml(entry.date)}">${escHtml(entry.date)} · ${Number(entry.fixtures) || 0}</button>`).join('');
}

/* ---------- loading ---------- */

async function loadPredictions(date = predictDateEl?.value || '') {
  if (!predictListEl) return;
  if (!date) return;
  predictListEl.innerHTML = '<p class="hint">Loading stored fixtures…</p>';
  try {
    const res = await fetch(`/api/upcoming?date=${encodeURIComponent(date)}`, { cache: 'no-store' });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Could not load the stored fixtures');
    predictFixtures = data.fixtures || [];
    if (Array.isArray(data.dates)) predictDates = data.dates;
    await Promise.all([loadContext(date), loadScores(date)]);
    renderList();
  } catch (error) {
    predictFixtures = [];
    predictListEl.innerHTML = `<p class="err">${escHtml(error.message)}</p>`;
    if (predictMetaEl) predictMetaEl.textContent = 'Unavailable';
  }
}

async function processUpcoming(date) {
  if (!predictResultEl) return;
  const processBtn = document.getElementById('predict-process-btn');
  if (processBtn) {
    processBtn.disabled = true;
    processBtn.textContent = 'Processing…';
  }
  predictResultEl.innerHTML = `<p class="hint">Reading ${escHtml(date)} from BetExplorer + StatsHub…</p>`;
  try {
    const res = await fetch('/api/upcoming/process', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ date }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Could not process the date');
    predictResultEl.innerHTML = data.rows.length
      ? `<p class="ok">Stored <b>${data.rows.length}</b> pre-match fixture(s) for ${escHtml(date)} (${data.saved} new, ${data.updated} updated, ${data.skipped} skipped). Press <b>Predict</b> on a fixture, or <b>Predict all</b>.</p>`
      : `<p class="err">No fixture was stored for ${escHtml(date)}. ${escHtml((data.skippedRows || []).map((row) => `${row.home} vs ${row.away}: ${row.reason}`).join(' · ') || 'The source returned no fixture for this date.')}</p>`;
    await loadPredictions(date);
  } catch (error) {
    predictResultEl.innerHTML = `<p class="err">${escHtml(error.message)}</p>`;
  } finally {
    if (processBtn) {
      processBtn.disabled = false;
      processBtn.textContent = 'Process date';
    }
  }
}

async function requestPredictions(body) {
  const res = await fetch('/api/upcoming/predict', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Could not score the fixture');
  for (const prediction of data.predictions || []) predictCache.set(prediction.key, prediction);
  return data;
}

function bodyHtml(key) {
  const cached = predictCache.get(key);
  return cached ? renderRead(cached) : '';
}

function paintBody(key) {
  const body = predictListEl?.querySelector(`[data-body="${CSS.escape(key)}"]`);
  if (body) body.innerHTML = bodyHtml(key);
}

function setBusy(key, busy) {
  const button = predictListEl?.querySelector(`[data-predict="${CSS.escape(key)}"]`);
  if (!button) return;
  button.disabled = busy;
  button.textContent = busy ? 'Predicting…' : (predictCache.has(key) ? 'Re-predict' : 'Predict');
}

async function predictOne(key) {
  setBusy(key, true);
  try {
    await requestPredictions({ keys: [key] });
    paintBody(key);
  } catch (error) {
    const body = predictListEl?.querySelector(`[data-body="${CSS.escape(key)}"]`);
    if (body) body.innerHTML = `<p class="err">${escHtml(error.message)}</p>`;
  } finally {
    setBusy(key, false);
  }
}

async function deleteUpcomingFixtures(body) {
  const res = await fetch('/api/upcoming', {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Could not delete the stored fixture');
  return data;
}

async function deleteOne(key) {
  const fixture = predictFixtures.find((entry) => entry.key === key);
  const label = fixture ? `${fixture.home} vs ${fixture.away}` : 'this fixture';
  if (!window.confirm(`Delete the stored pre-match record for ${label}?`)) return;
  try {
    await deleteUpcomingFixtures({ keys: [key] });
    predictCache.delete(key);
    predictFixtures = predictFixtures.filter((entry) => entry.key !== key);
    renderList();
  } catch (error) {
    if (predictResultEl) predictResultEl.innerHTML = `<p class="err">${escHtml(error.message)}</p>`;
  }
}

async function deleteDate() {
  const date = predictDateEl?.value || '';
  if (!date || !predictFixtures.length) return;
  if (!window.confirm(`Delete all ${predictFixtures.length} stored pre-match fixture(s) for ${date}? Finished matches in the database are not touched.`)) return;
  try {
    const data = await deleteUpcomingFixtures({ date });
    for (const fixture of predictFixtures) predictCache.delete(fixture.key);
    predictFixtures = [];
    if (predictResultEl) {
      predictResultEl.innerHTML = `<p class="ok">Deleted <b>${data.deleted}</b> stored pre-match fixture(s) for ${escHtml(date)}.</p>`;
    }
    await loadPredictions(date);
  } catch (error) {
    if (predictResultEl) predictResultEl.innerHTML = `<p class="err">${escHtml(error.message)}</p>`;
  }
}

async function predictAll() {
  if (!predictFixtures.length || predictBusy) return;
  predictBusy = true;
  const date = predictDateEl?.value || '';
  if (predictAllBtn) {
    predictAllBtn.disabled = true;
    predictAllBtn.textContent = `Predicting ${predictFixtures.length}…`;
  }
  try {
    await requestPredictions({ date });
    for (const fixture of predictFixtures) paintBody(fixture.key);
  } catch (error) {
    if (predictResultEl) predictResultEl.innerHTML = `<p class="err">${escHtml(error.message)}</p>`;
  } finally {
    predictBusy = false;
    if (predictAllBtn) predictAllBtn.textContent = 'Predict all';
    renderList();
  }
}

/* ---------- events ---------- */

predictDatesEl?.addEventListener('click', (event) => {
  const button = event.target.closest('[data-load-date]');
  if (!button) return;
  predictDateChosen = true;
  if (predictDateEl) predictDateEl.value = button.dataset.loadDate;
  loadPredictions(button.dataset.loadDate);
});

predictListEl?.addEventListener('click', (event) => {
  const jump = event.target.closest('[data-jump]');
  if (jump) {
    predictListEl.querySelector(`[data-key="${CSS.escape(jump.dataset.jump)}"]`)?.scrollIntoView({ block: 'center' });
    return;
  }
  const remove = event.target.closest('[data-delete]');
  if (remove) {
    deleteOne(remove.dataset.delete);
    return;
  }
  const button = event.target.closest('[data-predict]');
  if (button) {
    predictOne(button.dataset.predict);
    return;
  }
  const process = event.target.closest('[data-process-date]');
  if (process) processUpcoming(process.dataset.processDate);
});

document.getElementById('predict-process-btn')?.addEventListener('click', () => {
  if (predictDateEl?.value) processUpcoming(predictDateEl.value);
});

predictDateEl?.addEventListener('change', () => {
  predictDateChosen = true;
  if (predictDateEl.value) loadPredictions(predictDateEl.value);
});

predictLoadBtn?.addEventListener('click', () => {
  if (predictDateEl?.value) loadPredictions(predictDateEl.value);
});

predictAllBtn?.addEventListener('click', predictAll);
document.getElementById('predict-delete-date')?.addEventListener('click', deleteDate);

/* ---------- init ---------- */

/**
 * A date that actually holds stored fixtures: today when it is stored, else the
 * nearest date ahead of today, else the latest stored date. The tab used to open
 * on tomorrow, so once that date passed it showed nothing even though the
 * earlier dates were still stored.
 */
function predictPickStoredDate(dates) {
  const keys = dates.map((entry) => String(entry.date || '')).filter(Boolean).sort();
  if (!keys.length) return predictAddDays(predictToday(), 1);
  const today = predictToday();
  if (keys.includes(today)) return today;
  return keys.find((key) => key > today) || keys[keys.length - 1];
}

async function predictInitialize() {
  if (!predictDateEl) return;
  await predictRefreshDates();
  if (predictDates.length && !predictDateChosen) {
    predictDateEl.value = predictPickStoredDate(predictDates);
  }
}

/** Re-read the dates that hold stored fixtures, so a later upload is visible. */
async function predictRefreshDates() {
  try {
    const res = await fetch('/api/upcoming', { cache: 'no-store' });
    const data = await res.json();
    if (Array.isArray(data.dates)) predictDates = data.dates;
  } catch {
    /* Keep the dates from the last successful read. */
  }
}

function predictReady() {
  if (!predictInitPromise) predictInitPromise = predictInitialize();
  return predictInitPromise;
}

if (predictDateEl) {
  const tomorrow = predictAddDays(predictToday(), 1);
  if (!predictDateEl.value) predictDateEl.value = tomorrow;
}

window.__loadPredictions = async (date) => {
  if (date) predictDateChosen = true;
  await predictReady();
  // A fixture processed after this tab was first opened landed under a date the
  // tab had never seen, so it stayed on the old default and looked empty. Read
  // the stored dates again, and move off a date that holds nothing when the
  // shown date was only a default rather than a choice.
  await predictRefreshDates();
  if (date && predictDateEl) {
    predictDateEl.value = date;
  } else if (predictDateEl && !predictDateChosen && predictDates.length) {
    const shown = predictDateEl.value;
    if (!predictDates.some((entry) => entry.date === shown)) predictDateEl.value = predictPickStoredDate(predictDates);
  }
  if (!predictDateEl?.value) predictDateEl.value = predictAddDays(predictToday(), 1);
  await loadPredictions(predictDateEl.value);
};

// Warm the store read so the tab opens on a date that has fixtures.
predictReady();

