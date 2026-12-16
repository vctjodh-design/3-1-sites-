'use strict';

/* Data tab: the open-data library on disk, recounted on every request. */

const libraryState = { timer: null };

function lesc(v) {
  return String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function lbytes(n) {
  const v = Number(n) || 0;
  if (v >= 1024 ** 3) return `${(v / 1024 ** 3).toFixed(2)} GB`;
  if (v >= 1024 ** 2) return `${(v / 1024 ** 2).toFixed(1)} MB`;
  if (v >= 1024) return `${(v / 1024).toFixed(0)} KB`;
  return `${v} B`;
}
function lnum(n) {
  return Number.isFinite(Number(n)) ? Number(n).toLocaleString() : '—';
}
function lwhen(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toISOString().replace('T', ' ').slice(0, 19) + 'Z';
}
function lStat(label, value, note) {
  return `<div class="stat-card"><span>${lesc(label)}</span><b>${lesc(value)}</b>${
    note ? `<em>${lesc(note)}</em>` : ''
  }</div>`;
}

/* One line of the numbers behind a validation check, for the list. */
function checkSummary(detail) {
  const skip = new Set(['check', 'ok', 'note', 'missing_xy_note', 'coordinate_system', 'error']);
  const bits = [];
  for (const [key, value] of Object.entries(detail)) {
    if (skip.has(key) || value === null || value === undefined) continue;
    if (Array.isArray(value)) bits.push(`${key} ${value.join('×')}`);
    else if (typeof value === 'object') continue;
    else bits.push(`${key} ${value}`);
    if (bits.length >= 5) break;
  }
  return bits.join(' · ');
}

function renderLibrary(data) {
  const stats = document.getElementById('library-stats');
  const table = document.getElementById('library-table');
  const checks = document.getElementById('library-checks');
  const meta = document.getElementById('library-meta');
  if (!stats || !table || !checks) return;

  const totals = data.totals ?? {};
  const valid = data.validation;
  const passed = (valid?.checks ?? []).filter((c) => c.ok).length;
  const totalChecks = (valid?.checks ?? []).length;

  stats.innerHTML = [
    lStat('Datasets on disk', `${totals.present ?? 0}/${totals.datasets ?? 0}`, totals.present === totals.datasets ? 'all present' : 'missing files'),
    lStat('Library size', lbytes(totals.bytes), `${lnum(totals.files)} files`),
    lStat('kloppy checks', totalChecks ? `${passed}/${totalChecks}` : '—', valid?.kloppy ? `kloppy ${valid.kloppy}` : 'not run'),
    lStat('Manifest written', data.generatedAt ? lwhen(data.generatedAt).slice(0, 10) : '—', 'data/processed/manifest.json'),
  ].join('');

  if (meta) meta.textContent = `Recounted ${lwhen(data.checkedAt)} · ${data.errors?.length ? data.errors.join('; ') : 'no errors'}`;

  const rows = (data.datasets ?? []).map((set) => {
    const size = `<b>${lbytes(set.liveBytes)}</b><div class="lib-note">${lnum(set.liveFiles)} files</div>`;
    return `<tr>
      <td><b>${lesc(set.name)}</b><div class="lib-note">${lesc(set.notes)}</div></td>
      <td class="lib-path">${lesc(set.localPath)}</td>
      <td class="num">${lnum(set.records)}</td>
      <td>${lesc(set.format)}</td>
      <td class="num">${set.present ? size : '<span class="lib-bad">missing</span>'}</td>
      <td class="lib-licence">${lesc(set.license)}</td>
    </tr>`;
  });
  table.innerHTML = rows.length
    ? `<div class="db-table-wrap"><table class="models-table">
        <thead><tr><th>Dataset</th><th>Local path</th><th class="num">Matches / rows</th><th>Format</th><th class="num">On disk</th><th>Licence</th></tr></thead>
        <tbody>${rows.join('')}</tbody>
      </table></div>`
    : '<p class="hint">No manifest found — run <code>python3 scripts/setup_data.py all</code>.</p>';

  const checkRows = (valid?.checks ?? []).map((c) => {
    const state = c.ok ? '<span class="lib-status ok">PASS</span>' : '<span class="lib-status bad">FAIL</span>';
    const detail = c.error ? lesc(c.error) : lesc(checkSummary(c));
    return `<li>${state} <b>${lesc(c.check)}</b><span class="lib-note">${detail}</span></li>`;
  });
  checks.innerHTML = checkRows.length
    ? `<ul class="lib-checks">${checkRows.join('')}</ul>`
    : '<p class="hint">No validation report yet — run <code>python3 scripts/setup_data.py validate</code>.</p>';
}

async function loadLibrary() {
  const table = document.getElementById('library-table');
  if (table) table.innerHTML = '<p class="hint">Reading data/processed…</p>';
  try {
    const res = await fetch('/api/library', { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    renderLibrary(await res.json());
  } catch (error) {
    if (table) table.innerHTML = `<p class="hint">Could not read the library: ${lesc(error.message)}</p>`;
  }
  clearTimeout(libraryState.timer);
  libraryState.timer = setTimeout(() => {
    if (!document.getElementById('library-view')?.hidden) loadLibrary();
  }, 20000);
}

window.__loadLibrary = loadLibrary;
document.getElementById('library-refresh')?.addEventListener('click', loadLibrary);
