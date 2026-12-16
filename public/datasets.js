'use strict';

/* Datasets tab: the scraped website rows and the imported CSV rows, side by side. */

const dsStatsEl = document.getElementById('ds-stats');
const dsRowsEl = document.getElementById('ds-rows');
const dsEmptyEl = document.getElementById('ds-empty');
const dsCountEl = document.getElementById('ds-count');
const dsSourceEl = document.getElementById('ds-source');
const dsDateEl = document.getElementById('ds-date');
const dsQEl = document.getElementById('ds-q');
const dsDetailEl = document.getElementById('ds-detail-out');

const DS_PAGE = 50;
let dsOffset = 0;
let dsTotal = 0;
// Each load gets a sequence number. A slow answer for an older filter is dropped
// instead of overwriting the rows of the filter the user picked last.
let dsSeq = 0;
let dsLastRows = [];

function dsEsc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function dsLabel(source) {
  return source === 'import' ? 'CSV import' : 'Website';
}

function dsScore(row) {
  const home = row.home_score;
  const away = row.away_score;
  if (home === null || home === undefined || away === null || away === undefined) return '–';
  return `${home}–${away}`;
}

function renderStats(sources) {
  if (!dsStatsEl) return;
  const total = sources.reduce((sum, s) => sum + s.matches, 0);
  const cards = [['All rows', total]];
  for (const s of sources) {
    const range = s.first ? `${s.first} → ${s.last}` : 'no dates';
    cards.push([`${dsLabel(s.source)} · ${s.dates} date(s) · ${range}`, s.matches]);
  }
  dsStatsEl.innerHTML = cards
    .map(([k, v]) => `<div class="stat-card"><span>${dsEsc(k)}</span><b>${dsEsc(v)}</b></div>`)
    .join('');
}

function dsPair(pair) {
  if (!Array.isArray(pair) || !pair.some((v) => v !== null && v !== undefined && v !== '')) return null;
  return pair.map((v) => (v === null || v === undefined || v === '' ? '–' : String(v))).join(' – ');
}

function dsList(list) {
  if (!Array.isArray(list) || !list.some((v) => v !== null && v !== undefined && v !== '')) return null;
  return list.map((v) => (v === null || v === undefined || v === '' ? '–' : String(v))).join(' / ');
}

function dsNum(value) {
  return value === null || value === undefined || value === '' ? null : String(value);
}

function dsRow(label, value) {
  if (value === null || value === undefined || value === '') return '';
  return `<span class="ds-k">${dsEsc(label)}</span><span class="ds-v">${dsEsc(value)}</span>`;
}

function dsSection(title, rows) {
  const body = rows.filter(Boolean).join('');
  if (!body) return '';
  return `<p class="ds-sec">${dsEsc(title)}</p><div class="ds-detail">${body}</div>`;
}

/** Every stored field of one match, as label / value lines. Empty fields are left out. */
function dsDetail(record, facts, row = {}) {
  const body = record || {};
  const f = facts || {};
  const score = dsNum(body.homeScore) !== null && dsNum(body.awayScore) !== null
    ? `${body.homeScore}–${body.awayScore}`
    : dsScore(row);
  const s = body.stats || {};
  const ht = f.ht_home !== null && f.ht_home !== undefined && f.ht_away !== null && f.ht_away !== undefined
    ? `${f.ht_home}–${f.ht_away}`
    : body.halfTime ? `${body.halfTime.home}–${body.halfTime.away}` : null;
  const basics = [
    dsRow('Score', score),
    dsRow('Half-time', ht),
    dsRow('Outcome', body.outcome),
    dsRow('FT result', s.result),
    dsRow('HT result', s.halfTimeResult),
    dsRow('Status', body.status || f.status),
    dsRow('Kick-off', body.time ? String(body.time).replace(/(:\d{2}):\d{2}$/, '$1') : null),
    dsRow('League', body.league || row.league),
    dsRow('Country', body.country || row.country),
    dsRow('Division', s.division),
    dsRow('Venue', body.venue || f.venue),
    dsRow('Referee', body.referee || f.referee),
    dsRow('Attendance', f.attendance),
    dsRow('Source', row.source ? dsLabel(row.source) : null),
    dsRow('Date', body.date || row.date),
  ];

  const stats = Array.isArray(body.matchStats) ? body.matchStats : [];
  const statRows = stats.length
    ? stats
      .filter((row) => row && (dsNum(row.home) !== null || dsNum(row.away) !== null))
      .map((row) => {
        const home = dsNum(row.home);
        const away = dsNum(row.away);
        const unit = row.suffix || '';
        return dsRow(row.label || row.key, `${home === null ? '–' : `${home}${unit}`} – ${away === null ? '–' : `${away}${unit}`}`);
      })
    : [
      ['Shots', s.shots],
      ['On target', s.onTarget],
      ['Corners', s.corners],
      ['Fouls', s.fouls],
      ['Yellow', s.yellow],
      ['Red', s.red],
    ].map(([label, pair]) => dsRow(label, dsPair(pair))).filter(Boolean);

  const best = body.best1x2 || {};
  const bestText = ['1', 'X', '2']
    .filter((k) => best[k] && best[k].value !== undefined)
    .map((k) => `${k} ${best[k].value}${best[k].bookmaker ? ` @ ${best[k].bookmaker}` : ''}`)
    .join('  ·  ');
  const lines = (list) => (Array.isArray(list) && list.length
    ? list.map((l) => `${l.line ? `${l.line}: ` : ''}${l.price}`).join(' / ')
    : null);
  const odds = [
    dsRow('Odds 1/X/2', dsList(body.odds || s.odds)),
    dsRow('Best 1/X/2', bestText),
    dsRow('Over/Under', lines(body.ouLines)),
    dsRow('Both to score', lines(body.btsLines)),
    dsRow('Handicap', dsList(s.handicap)),
    dsRow('Elo', dsPair(s.elo) || (dsNum(body.homeElo) !== null && dsNum(body.awayElo) !== null ? `${body.homeElo} – ${body.awayElo}` : null)),
    dsRow('Form 3', dsPair(s.form3)),
    dsRow('Form 5', dsPair(s.form5)),
  ];

  const formRows = [];
  for (const side of ['home', 'away']) {
    const team = body.form?.[side];
    if (!team || !Array.isArray(team.matches)) continue;
    const last = team.matches.slice(0, 5).map((m) => {
      const score = m.score ? `${m.score.home}–${m.score.away}` : '';
      return `${String(m.result || '?').toUpperCase()} ${score} ${m.opponent ? `v ${m.opponent}` : ''}`.trim();
    });
    formRows.push(dsRow(`Form (${side})`, last.join('  ·  ')));
  }

  const tableRows = ['home', 'away'].map((side) => {
    const row = body.standings?.[side];
    if (!row) return '';
    const form = Array.isArray(row.form) ? row.form.join(' ') : null;
    return dsRow(
      `Table (${side})`,
      [row.rank ? `#${row.rank}` : null, row.points !== undefined ? `${row.points} pts` : null, row.played !== undefined ? `${row.played} played` : null, row.goalDifference !== undefined ? `${row.goalDifference} GD` : null, form]
        .filter(Boolean)
        .join(' · '),
    );
  });

  const newsRows = ['home', 'away'].flatMap((side) => {
    const rows = body.availability?.[side];
    if (!Array.isArray(rows) || !rows.length) return [];
    return [dsRow(`Team news (${side})`, rows.map((p) => `${p.name}${p.status ? ` (${p.status})` : ''}`).join(', '))];
  });

  const sourceKeys = body.sources && typeof body.sources === 'object' ? Object.keys(body.sources) : [];

  const sections = [
    dsSection('Match', basics),
    dsSection('Match stats', statRows),
    dsSection('Odds and form', odds),
    dsSection('Recent matches', formRows),
    dsSection('Standings', tableRows),
    dsSection('Team news', newsRows),
    dsSection('Sources', [dsRow('Scraped from', sourceKeys.join(', '))]),
  ].filter(Boolean);

  if (!sections.length) return '<p class="hint">No other fields stored for this match.</p>';
  return `${sections.join('')}<p class="hint ds-homeaway">Numbers in pairs are home – away.</p>`;
}

function renderRows(rows) {
  if (!dsRowsEl) return;
  dsLastRows = rows;
  dsRowsEl.innerHTML = rows
    .map(
      (row, i) => `<tr class="ds-row" data-i="${i}">
        <td class="ds-date">${dsEsc(row.date)}</td>
        <td>${dsEsc(row.home || '–')}</td>
        <td>${dsEsc(dsScore(row))}</td>
        <td>${dsEsc(row.away || '–')}</td>
      </tr>`,
    )
    .join('');
  if (dsEmptyEl) dsEmptyEl.hidden = rows.length > 0;
  if (dsDetailEl) dsDetailEl.hidden = true;
}

// Tap a row to show every stored field of that match in the panel under the table.
// The fields are fetched per match, so the list stays light on a phone.
let dsDetailSeq = 0;

dsRowsEl?.addEventListener('click', async (event) => {
  const tr = event.target.closest('tr.ds-row');
  if (!tr || !dsDetailEl) return;
  const row = dsLastRows[Number(tr.dataset.i)];
  if (!row) return;
  const open = tr.classList.contains('open');
  for (const other of dsRowsEl.querySelectorAll('tr.ds-row.open')) other.classList.remove('open');
  if (open) { dsDetailEl.hidden = true; return; }
  tr.classList.add('open');
  const head = `<p class="ds-detail-head"><b>${dsEsc(row.home || '–')} ${dsEsc(dsScore(row))} ${dsEsc(row.away || '–')}</b> · ${dsEsc(row.date)}</p>`;
  const seq = ++dsDetailSeq;
  dsDetailEl.innerHTML = `${head}<p class="hint">Loading stored fields…</p>`;
  dsDetailEl.hidden = false;
  try {
    const res = await fetch(`/api/datasets/match?key=${encodeURIComponent(row.key || '')}`, { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (seq !== dsDetailSeq) return;
    dsDetailEl.innerHTML = `${head}${dsDetail(data.record, data.facts, row)}`;
  } catch (error) {
    if (seq !== dsDetailSeq) return;
    dsDetailEl.innerHTML = `${head}<p class="hint">Could not load this match: ${dsEsc(error.message)}</p>`;
  }
});

async function loadDatasets() {
  const seq = ++dsSeq;
  const params = new URLSearchParams({ limit: String(DS_PAGE), offset: String(dsOffset) });
  if (dsSourceEl?.value) params.set('source', dsSourceEl.value);
  if (dsDateEl?.value) params.set('date', dsDateEl.value);
  if (dsQEl?.value.trim()) params.set('q', dsQEl.value.trim());
  try {
    const res = await fetch(`/api/datasets?${params}`, { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (seq !== dsSeq) return;
    dsTotal = data.total;
    renderStats(data.sources || []);
    renderRows(data.rows || []);
    const shownFrom = data.total === 0 ? 0 : data.offset + 1;
    const shownTo = Math.min(data.offset + (data.rows || []).length, data.total);
    if (dsCountEl) dsCountEl.textContent = `Showing ${shownFrom}–${shownTo} of ${data.total}`;
  } catch (error) {
    if (seq === dsSeq && dsCountEl) dsCountEl.textContent = `Could not load the rows: ${error.message}`;
  }
}

function resetAndLoad() {
  dsOffset = 0;
  loadDatasets();
}

document.getElementById('ds-refresh')?.addEventListener('click', resetAndLoad);
dsSourceEl?.addEventListener('change', resetAndLoad);
dsDateEl?.addEventListener('change', resetAndLoad);
dsQEl?.addEventListener('change', resetAndLoad);
dsQEl?.addEventListener('keydown', (event) => { if (event.key === 'Enter') resetAndLoad(); });

document.getElementById('ds-newer')?.addEventListener('click', () => {
  dsOffset = Math.max(0, dsOffset - DS_PAGE);
  loadDatasets();
});

document.getElementById('ds-older')?.addEventListener('click', () => {
  if (dsOffset + DS_PAGE >= dsTotal) return;
  dsOffset += DS_PAGE;
  loadDatasets();
});

window.__loadDatasets = loadDatasets;
