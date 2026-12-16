function detailPlayersTab(data) {
  const sh = data.statshub;
  if (!sh) {
    return `
      <section class="detail-section">
        <div class="section-head"><h2>Players</h2><span class="section-sub">StatsHub</span></div>
        <p class="section-note">Player stats need a StatsHub fixture for this match.</p>
      </section>`;
  }

  const side = state.detail.matrixSide;
  const matrix = sh.matrices?.[side];
  const gameCount = matrix?.matches?.length || 0;

  const homeSquad = sh.squads?.home || [];
  const awaySquad = sh.squads?.away || [];
  const squadBlock =
    homeSquad.length || awaySquad.length
      ? `
      <div class="squad-head">
        ${beLogo(data, 'home') ? `<img src="${escapeHtml(imageUrl(beLogo(data, 'home')))}" alt="" loading="lazy" />` : ''}
        <b>${escapeHtml(sh.homeTeam.name)}</b>
      </div>
      ${squadRows(homeSquad)}
      <div class="squad-head">
        ${beLogo(data, 'away') ? `<img src="${escapeHtml(imageUrl(beLogo(data, 'away')))}" alt="" loading="lazy" />` : ''}
        <b>${escapeHtml(sh.awayTeam.name)}</b>
      </div>
      ${squadRows(awaySquad)}`
      : '<p class="section-note">Per-player match ratings are not available for this match yet.</p>';

  return `
    <section class="detail-section">
      <div class="section-head"><h2>Player stats</h2><span class="section-sub">Last ${gameCount} games · StatsHub</span></div>
      ${matrixControls(data)}
      ${playerMatrix(data, side)}
    </section>
    <section class="detail-section">
      <div class="section-head"><h2>Match ratings</h2><span class="section-sub">This match</span></div>
      ${squadBlock}
    </section>`;
}

function lineupGroup(position) {
  const code = String(position || '').toUpperCase();
  if (code === 'G' || code === 'GK') return 'GK';
  if (code.includes('B') || code.startsWith('D') || code.startsWith('SW')) return 'D';
  if (code.includes('M')) return 'M';
  return 'F';
}

function lineupStatValue(playerId, matrix, stat, count = 5) {
  const player = (matrix?.players || []).find((row) => String(row.id) === String(playerId));
  const cells = [];
  let total = 0;
  let games = 0;
  for (const match of matrix?.matches || []) {
    const row = player?.stats?.[String(match.id)];
    if (!row) continue;
    const minutes = Number(row.minutesPlayed) || 0;
    if (minutes <= 0) continue;
    const value = Number(row[stat]);
    if (!Number.isFinite(value)) continue;
    total += value;
    games += 1;
    if (cells.length < count) cells.push(value);
  }
  return { cells, avg: games ? total / games : null };
}

function lineupNode(player, side, x, y, stat, matrix) {
  const jersey = player.jersey === null || player.jersey === undefined ? '' : `<i>${player.jersey}</i>`;
  const { cells, avg } = lineupStatValue(player.id, matrix, stat);
  const strip = Array.from(
    { length: 5 },
    (_value, index) => `<i>${cells[index] === undefined ? '·' : matrixText(cells[index], stat)}</i>`,
  ).join('');

  return `<div class="pitch-player ${side}" style="left:${x}%;top:${y}%">
    <span class="pitch-pill">${avg === null ? '–' : matrixText(avg, stat)}</span>
    <span class="pitch-photo">${playerPhoto(player, 'pitch-img')}${jersey}</span>
    <span class="pitch-name">${escapeHtml(player.name)}</span>
    <span class="pitch-strip">${strip}</span>
  </div>`;
}

function lineupPitch(home, away, matrices, stats) {
  const rows = { GK: 92, D: 74, M: 56, F: 38 };
  const groupsFor = (lineup) => {
    const groups = { GK: [], D: [], M: [], F: [] };
    for (const player of lineup?.starters || []) groups[lineupGroup(player.position)].push(player);
    for (const key of Object.keys(groups)) {
      groups[key].sort((a, b) => (a.jersey ?? 99) - (b.jersey ?? 99));
    }
    return groups;
  };

  const render = (lineup, side) => {
    const groups = groupsFor(lineup);
    let markup = '';
    for (const key of ['GK', 'D', 'M', 'F']) {
      const row = groups[key];
      if (!row.length) continue;
      row.forEach((player, index) => {
        const x = row.length === 1 ? 50 : 13 + (74 * index) / (row.length - 1);
        const y = side === 'home' ? rows[key] : 100 - rows[key];
        markup += lineupNode(
          player,
          side,
          Math.round(x),
          y,
          stats[side],
          matrices[side],
        );
      });
    }
    return markup;
  };

  return `<div class="pitch">
    <span class="pitch-half"></span><span class="pitch-circle"></span>
    <span class="pitch-box top"></span><span class="pitch-box bottom"></span>
    ${home ? render(home, 'home') : ''}
    ${away ? render(away, 'away') : ''}
  </div>`;
}

function lineupSource(lineup) {
  if (!lineup) return 'Unavailable';
  return lineup.source === 'confirmed' ? 'Confirmed' : 'Predicted';
}

function benchList(lineup, team) {
  if (!lineup?.substitutes?.length) return '';
  return `<div class="bench-col">
    <h3>${escapeHtml(team.shortName || team.name)} <span>${lineup.substitutes.length} subs</span></h3>
    ${lineup.substitutes
      .map(
        (player) => `<div class="bench-row">
          ${playerPhoto(player, 'bench-photo')}
          <b>${escapeHtml(player.name)}</b>
          <small>${escapeHtml(player.position)}${player.minutes ? ` · ${player.minutes}'` : ''}</small>
        </div>`,
      )
      .join('')}
  </div>`;
}

function lineupStatSelect(side, team) {
  const current = state.detail.lineupStat[side];
  const options = LINEUP_STATS.map(
    ([key, label]) =>
      `<option value="${key}"${key === current ? ' selected' : ''}>${label}</option>`,
  ).join('');

  return `<label>
    <span>${escapeHtml(team.shortName || team.name)} stat</span>
    <select data-lineup-stat="${side}">${options}</select>
  </label>`;
}

function teamNewsRows(items) {
  if (!items.length) return '<p class="news-empty">No injuries or suspensions reported.</p>';

  return items
    .map(
      (item) => `<div class="news-row">
        ${playerPhoto(item, 'news-photo')}
        <span class="news-info">
          <b>${escapeHtml(item.name)}</b>
          <small>${escapeHtml(
            [item.position, item.reason, item.note].filter(Boolean).join(' · '),
          )}</small>
        </span>
        <span class="news-status ${item.tone}">${escapeHtml(item.status)}</span>
      </div>`,
    )
    .join('');
}

function teamNewsColumn(items, team) {
  return `<div class="news-col">
    <div class="news-team">
      <b>${escapeHtml(team.shortName || team.name)}</b>
      <span>${items.length ? `${items.length} unavailable` : 'No absences'}</span>
    </div>
    ${teamNewsRows(items)}
  </div>`;
}

/** Plain-language reason for a source that is not in this render. */
function sourceStatusText(status) {
  switch (status) {
    case 'pending':
      return 'still answering (upstream missed the 2s budget)';
    case 'partial':
      return 'hero ready; head-to-head, standings and odds arrive with the refresh';
    case 'empty':
      return 'returned no data';
    case 'error':
      return 'request failed';
    default:
      return 'unavailable';
  }
}

function statshubStatus(data) {
  return data?.sources?.statshub?.status || null;
}

function lineupsUnavailableNote(data) {
  const status = statshubStatus(data);
  if (status === 'pending') {
    return 'StatsHub has not answered yet, so line-ups and availability are not available in this view.';
  }
  if (status === 'empty' || status === 'error') {
    return 'StatsHub did not return line-up data for this fixture, so line-ups and availability are unavailable.';
  }
  if (status === 'none') {
    return 'No StatsHub fixture is linked to this match, so line-ups and availability are unavailable.';
  }
  return 'StatsHub returned no line-up for this fixture, so line-ups and availability are unavailable.';
}

function detailLineupsTab(data) {
  const sh = data.statshub;
  if (!sh) {
    return `
      <section class="detail-section">
        <div class="section-head"><h2>Line-ups</h2><span class="section-sub">StatsHub</span></div>
        <p class="section-note">${escapeHtml(lineupsUnavailableNote(data))}</p>
      </section>`;
  }

  const home = sh.lineups?.home;
  const away = sh.lineups?.away;
  const news = sh.teamNews || { home: [], away: [] };
  const homeNews = news.home || [];
  const awayNews = news.away || [];
  const unavailable = homeNews.length + awayNews.length;

  const teamMeta = (lineup, team, side) =>
    lineup
      ? `<span class="lineup-team ${side}">
          <b>${escapeHtml(team.shortName || team.name)}</b>
          <em>${escapeHtml(lineup.formation || '—')} · ${lineupSource(lineup)}</em>
        </span>`
      : '';

  const lineupsSection =
    home || away
      ? `<section class="detail-section">
          <div class="section-head"><h2>Line-ups</h2><span class="section-sub">Starting XI · subs</span></div>
          <div class="lineup-meta">
            ${teamMeta(home, sh.homeTeam, 'home')}
            ${teamMeta(away, sh.awayTeam, 'away')}
          </div>
          <div class="lineup-controls">
            ${lineupStatSelect('home', sh.homeTeam)}
            ${lineupStatSelect('away', sh.awayTeam)}
          </div>
          <p class="lineup-note">Pill is the average · cells are the last 5 matches, newest first</p>
          ${lineupPitch(home, away, sh.matrices || {}, state.detail.lineupStat)}
          <div class="bench-grid">
            ${benchList(home, sh.homeTeam)}
            ${benchList(away, sh.awayTeam)}
          </div>
        </section>`
      : `<section class="detail-section">
          <div class="section-head"><h2>Line-ups</h2><span class="section-sub">StatsHub</span></div>
          <p class="section-note">${
            sh.availability?.lineups === 'denied'
              ? 'StatsHub refused the line-up request (HTTP 403), so line-ups and availability are unavailable from this source.'
              : 'StatsHub has not published a line-up for this fixture yet.'
          }</p>
        </section>`;

  return `
    ${lineupsSection}
    <section class="detail-section">
      <div class="section-head"><h2>Team news</h2><span class="section-sub">${unavailable} unavailable</span></div>
      <div class="news-grid">
        ${teamNewsColumn(homeNews, sh.homeTeam)}
        ${teamNewsColumn(awayNews, sh.awayTeam)}
      </div>
    </section>`;
}

function heatPitch(points, label) {
  const max = Math.max(1, ...points.map((point) => Number(point[2]) || 1));
  const circles = points
    .map((point) => {
      const x = Number(point[0]);
      const y = (Number(point[1]) || 0) * 0.64;
      const intensity = Math.min(1, (Number(point[2]) || 1) / max);
      return `<circle cx="${x}" cy="${y}" r="${(1.7 + intensity * 2.8).toFixed(1)}" fill="#ffe6a0" opacity="${(
        0.16 +
        intensity * 0.5
      ).toFixed(2)}"/>`;
    })
    .join('');

  return `<svg class="heat-pitch" viewBox="0 0 100 64" role="img" aria-label="${escapeHtml(
    label,
  )} heatmap">
    <rect width="100" height="64" rx="2" fill="#1c6a46"/>
    <g fill="none" stroke="rgba(255,255,255,.3)" stroke-width="0.4">
      <rect x="2" y="2" width="96" height="60" rx="1"/>
      <path d="M50 2v60"/><circle cx="50" cy="32" r="8"/>
      <rect x="2" y="17" width="12" height="30"/><rect x="86" y="17" width="12" height="30"/>
      <rect x="2" y="25" width="5" height="14"/><rect x="93" y="25" width="5" height="14"/>
    </g>
    <g>${circles}</g>
  </svg>`;
}

function detailHeatmapsTab(data) {
  const sh = data.statshub;
  const items = sh?.heatmaps?.items || [];
  if (!items.length) {
    return `
      <section class="detail-section">
        <div class="section-head"><h2>Heatmaps</h2><span class="section-sub">StatsHub</span></div>
        <p class="section-note">StatsHub has no heatmap data for this fixture yet. Heatmaps appear once player positions are recorded.</p>
      </section>`;
  }

  const side = state.detail.heatSide;
  const filtered = side === 'all' ? items : items.filter((item) => item.side === side);
  const visible = state.detail.heatAll ? filtered : filtered.slice(0, 10);
  const filters = [
    ['all', 'All'],
    ['home', sh.homeTeam.shortName || sh.homeTeam.name],
    ['away', sh.awayTeam.shortName || sh.awayTeam.name],
  ]
    .map(
      ([key, label]) =>
        `<button class="heat-filter-btn${state.detail.heatSide === key ? ' is-active' : ''}" type="button" data-heat-side="${key}">${escapeHtml(
          label,
        )}</button>`,
    )
    .join('');

  return `
    <section class="detail-section">
      <div class="section-head"><h2>Heatmaps</h2><span class="section-sub">${filtered.length} players</span></div>
      <div class="heat-filter" role="group" aria-label="Heatmap team">${filters}</div>
      <div class="heat-grid">
        ${visible
          .map(
            (item) => `<article class="heat-card">
              <div class="heat-head">
                ${playerPhoto(item, 'heat-photo')}
                <b>${escapeHtml(item.name)}</b>
                <small>${escapeHtml(
                  item.side === 'home'
                    ? sh.homeTeam.shortName || sh.homeTeam.name
                    : sh.awayTeam.shortName || sh.awayTeam.name,
                )}</small>
              </div>
              ${heatPitch(item.points, item.name)}
            </article>`,
          )
          .join('')}
      </div>
      ${
        filtered.length > 10
          ? `<button class="show-more" type="button" data-action="heat-all">${
              state.detail.heatAll ? 'Show fewer players' : `Show all ${filtered.length} players`
            }</button>`
          : ''
      }
    </section>`;
}

function comparisonRows(sh) {
  const rows = (sh.comparison || []).slice(0, 12);
  if (!rows.length) return '';

  const cell = (entry) =>
    entry.average === null
      ? '–'
      : `${statText(entry.average)}${entry.rank ? `<small>#${entry.rank}</small>` : ''}`;

  return `
    <div class="cmp-row head"><span>Per game</span><span>${escapeHtml(
      sh.homeTeam.shortName || 'Home',
    )}</span><span>${escapeHtml(sh.awayTeam.shortName || 'Away')}</span></div>
    ${rows
      .map(
        (row) => `
      <div class="cmp-row">
        <span>${escapeHtml(row.label)}</span>
        <span>${cell(row.home)}</span>
        <span>${cell(row.away)}</span>
      </div>`,
      )
      .join('')}`;
}

/**
 * Every value StatsHub's team page lists for a side's recent matches, in the
 * order the breakdown renders it. Grouped the way the page reads it, so the
 * columns stay legible across the whole scroll.
 */
const RECENT_STATS = [
  { key: 'expectedGoals', label: 'xG', title: 'Expected goals', group: 'Attacking', decimals: 2 },
  { key: 'shots', label: 'Shots', title: 'Total shots', group: 'Attacking' },
  { key: 'onTarget', label: 'On', title: 'Shots on target', group: 'Attacking' },
  { key: 'offTarget', label: 'Off', title: 'Shots off target', group: 'Attacking' },
  { key: 'insideBox', label: 'In box', title: 'Shots inside the box', group: 'Attacking' },
  { key: 'outsideBox', label: 'Out box', title: 'Shots outside the box', group: 'Attacking' },
  { key: 'bigChances', label: 'BC', title: 'Big chances created', group: 'Attacking' },
  { key: 'bigChancesMissed', label: 'BC miss', title: 'Big chances missed', group: 'Attacking' },
  { key: 'corners', label: 'Corners', title: 'Corners', group: 'Attacking' },
  { key: 'crosses', label: 'Crosses', title: 'Accurate crosses', group: 'Attacking' },
  { key: 'touchesInOppBox', label: 'Box tch', title: 'Touches in the opposition box', group: 'Attacking' },
  { key: 'possession', label: 'Poss', title: 'Possession', group: 'Build-up', suffix: '%' },
  { key: 'passes', label: 'Passes', title: 'Passes', group: 'Build-up' },
  { key: 'passAccuracy', label: 'Pass %', title: 'Pass accuracy', group: 'Build-up', decimals: 1, suffix: '%' },
  { key: 'finalThirdEntries', label: 'Final 3rd', title: 'Final third entries', group: 'Build-up' },
  { key: 'tackles', label: 'Tackles', title: 'Tackles', group: 'Defending' },
  { key: 'interceptions', label: 'Inter', title: 'Interceptions won', group: 'Defending' },
  { key: 'clearances', label: 'Clear', title: 'Clearances', group: 'Defending' },
  { key: 'blockedShots', label: 'Blocks', title: 'Blocked shots', group: 'Defending' },
  { key: 'saves', label: 'Saves', title: 'Goalkeeper saves', group: 'Defending' },
  { key: 'recoveries', label: 'Recov', title: 'Ball recoveries', group: 'Defending' },
  { key: 'fouls', label: 'Fouls', title: 'Fouls', group: 'Discipline' },
  { key: 'offsides', label: 'Offside', title: 'Offsides', group: 'Discipline' },
  { key: 'yellowCards', label: 'YC', title: 'Yellow cards', group: 'Discipline' },
  { key: 'redCards', label: 'RC', title: 'Red cards', group: 'Discipline' },
  { key: 'dispossessed', label: 'Disp', title: 'Dispossessed', group: 'Discipline' },
  { key: 'errorsLeadingToShot', label: 'Err', title: 'Errors leading to a shot', group: 'Discipline' },
  { key: 'freeKicks', label: 'Free', title: 'Free kicks', group: 'Set pieces' },
  { key: 'goalKicks', label: 'Goal k.', title: 'Goal kicks', group: 'Set pieces' },
  { key: 'throwIns', label: 'Throw', title: 'Throw-ins', group: 'Set pieces' },
];

/** StatsHub leaves a stat out when it was not tracked; that is a dash, not a zero. */
function recentCell(match, stat) {
  const raw = match.stats ? match.stats[stat.key] : null;
  const value = Number(raw);
  if (raw === null || raw === undefined || raw === '' || !Number.isFinite(value)) return '–';
  const text = stat.decimals ? value.toFixed(stat.decimals) : String(Math.round(value));
  return `${text}${stat.suffix || ''}`;
}

function recentRows(data, side) {
  const sh = data.statshub;
  const form = sh.form?.[side];
  const matches = form?.matches || [];
  if (!matches.length) return '';
  const logo = beLogo(data, side);

  const groups = [];
  for (const stat of RECENT_STATS) {
    const last = groups[groups.length - 1];
    if (last && last.name === stat.group) last.span += 1;
    else groups.push({ name: stat.group, span: 1 });
  }

  return `
    <div class="recent-head">
      ${logo ? `<img src="${escapeHtml(imageUrl(logo))}" alt="" loading="lazy" />` : ''}
      <b>${escapeHtml(
        (side === 'home' ? sh.homeTeam : sh.awayTeam).shortName ||
          (side === 'home' ? sh.homeTeam : sh.awayTeam).name,
      )}</b>
      <span class="section-sub">Last ${matches.length} before this match · every stat, scroll sideways</span>
    </div>
    <div class="recent-scroll">
      <table class="recent-grid">
        <thead>
          <tr class="recent-groups">
            <th class="col-date" colspan="2">Match</th>
            <th colspan="2">Result</th>
            ${groups.map((group) => `<th colspan="${group.span}">${escapeHtml(group.name)}</th>`).join('')}
          </tr>
          <tr>
            <th class="col-date sticky">Date</th>
            <th class="col-opp sticky">Opponent</th>
            <th>Res</th>
            <th>Score</th>
            ${RECENT_STATS.map(
              (stat) => `<th title="${escapeHtml(stat.title)}">${escapeHtml(stat.label)}</th>`,
            ).join('')}
          </tr>
        </thead>
        <tbody>
      ${matches
        .map(
          (match) => `
        <tr>
          <td class="col-date sticky">${shiftedDate(match.kickoff).date}</td>
          <td class="col-opp sticky"><span class="recent-opp">${match.isHome ? '' : '@ '}${escapeHtml(
            match.opponent,
          )}</span></td>
          <td><i class="form-chip ${match.result || ''}">${(match.result || '?').toUpperCase()}</i></td>
          <td>${match.score.home ?? '–'}–${match.score.away ?? '–'}</td>
          ${RECENT_STATS.map((stat) => `<td>${recentCell(match, stat)}</td>`).join('')}
        </tr>`,
        )
        .join('')}
        </tbody>
      </table>
    </div>`;
}

function detailTeamsTab(data) {
  const sh = data.statshub;
  if (!sh) {
    return `
      <section class="detail-section">
        <div class="section-head"><h2>Teams</h2><span class="section-sub">StatsHub</span></div>
        <p class="section-note">Team stats need a StatsHub fixture for this match.</p>
      </section>`;
  }

  return `
    <section class="detail-section">
      <div class="section-head"><h2>Season averages</h2><span class="section-sub">StatsHub · per game</span></div>
      <div class="cmp-table">${comparisonRows(sh)}</div>
    </section>
    <section class="detail-section">
      <div class="section-head"><h2>Team form</h2><span class="section-sub">Recent matches</span></div>
      ${recentRows(data, 'home')}
      ${recentRows(data, 'away')}
    </section>`;
}

/* ---------- match analysis: the seven factors ---------- */

/** Style averages the tactical read compares, in the order it renders them. */
const ANALYSIS_STYLE = [
  ['possession', 'Possession', 0, '%'],
  ['passes', 'Passes', 0, ''],
  ['passAccuracy', 'Pass accuracy', 1, '%'],
  ['finalThirdEntries', 'Final-third entries', 0, ''],
  ['recoveries', 'Ball recoveries', 0, ''],
  ['tackles', 'Tackles', 0, ''],
  ['interceptions', 'Interceptions', 0, ''],
  ['crosses', 'Accurate crosses', 0, ''],
  ['corners', 'Corners', 0, ''],
  ['bigChances', 'Big chances created', 0, ''],
  ['touchesInOppBox', 'Touches in opposition box', 0, ''],
  ['fouls', 'Fouls', 0, ''],
];

/** Season comparison rows the data section lists, in reading order. */
const ANALYSIS_SEASON_KEYS = [
  'goals',
  'shots',
  'shotsOnTarget',
  'shotAccuracy',
  'bigChances',
  'touchesInOppBox',
  'passes',
  'finalThirdEntries',
  'crosses',
  'corners',
  'tackles',
  'yellowCards',
];

/** Metrics where a smaller number is the better one. */
const ANALYSIS_LOWER_BETTER = new Set([
  'yellowCards',
  'redCards',
  'offsides',
  'bigChancesMissed',
  'errorsLeadingToGoal',
  'errorsLeadingToShot',
]);

const ANALYSIS_KNOCKOUT = /playoff|play-off|final|semi|cup|qualif|knockout|round of|trophy/i;

function analysisNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function analysisNum(value, decimals = 2, suffix = '') {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return '–';
  return `${Number(value).toFixed(decimals)}${suffix}`;
}

function analysisSameName(a, b) {
  return String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();
}

/** W-D-L, goals and per-game stats over a set of matches, from the team's side. */
function analysisBucket(matches) {
  const bucket = { played: matches.length, w: 0, d: 0, l: 0, gf: 0, ga: 0, cs: 0, fts: 0 };
  const sums = {};
  const counts = {};

  for (const match of matches) {
    const score = match.score || {};
    const own = analysisNumber(match.isHome ? score.home : score.away);
    const against = analysisNumber(match.isHome ? score.away : score.home);
    if (own !== null) bucket.gf += own;
    if (against !== null) bucket.ga += against;
    if (own !== null && against !== null) {
      if (against === 0) bucket.cs += 1;
      if (own === 0) bucket.fts += 1;
    }

    const result = String(match.result || '').toLowerCase();
    if (result === 'w') bucket.w += 1;
    else if (result === 'd') bucket.d += 1;
    else if (result === 'l') bucket.l += 1;

    for (const [key, raw] of Object.entries(match.stats || {})) {
      const value = analysisNumber(raw);
      if (value === null) continue;
      sums[key] = (sums[key] || 0) + value;
      counts[key] = (counts[key] || 0) + 1;
    }
  }

  bucket.points = bucket.w * 3 + bucket.d;
  bucket.ppg = bucket.played ? bucket.points / bucket.played : null;
  bucket.gfpg = bucket.played ? bucket.gf / bucket.played : null;
  bucket.gapg = bucket.played ? bucket.ga / bucket.played : null;
  bucket.avg = (key) => (counts[key] ? sums[key] / counts[key] : null);
  return bucket;
}

function analysisForm(data, side) {
  const matches = data.statshub?.form?.[side]?.matches || [];
  return {
    matches,
    all: analysisBucket(matches),
    last5: analysisBucket(matches.slice(0, 5)),
    last10: analysisBucket(matches.slice(0, 10)),
    prior5: analysisBucket(matches.slice(5, 10)),
  };
}

/** One split of a team's form: only its home games or only its away games. */
function analysisVenue(form, atHome) {
  return analysisBucket(form.matches.filter((match) => Boolean(match.isHome) === atHome));
}

function analysisLeader(homeValue, awayValue, options = {}) {
  if (!Number.isFinite(homeValue) || !Number.isFinite(awayValue)) return null;
  const diff = homeValue - awayValue;
  if (Math.abs(diff) <= (options.tolerance || 0)) return null;
  const homeWins = options.lower ? diff < 0 : diff > 0;
  return homeWins ? 'home' : 'away';
}

function analysisRow(label, homeText, awayText, edge = null) {
  return `<div class="cmp-row">
    <span>${escapeHtml(label)}</span>
    <span${edge === 'home' ? ' class="is-lead"' : ''}>${homeText}</span>
    <span${edge === 'away' ? ' class="is-lead"' : ''}>${awayText}</span>
  </div>`;
}

function analysisHead(label, homeName, awayName) {
  return `<div class="cmp-row head"><span>${escapeHtml(label)}</span><span>${escapeHtml(
    homeName,
  )}</span><span>${escapeHtml(awayName)}</span></div>`;
}

function analysisTeamName(team, data, side) {
  return (
    team?.shortName ||
    team?.name ||
    (side === 'home' ? data.match?.home : data.match?.away) ||
    (side === 'home' ? 'Home' : 'Away')
  );
}

function analysisResultRows(matches, limit = 5) {
  return matches
    .slice(0, limit)
    .map((match) => {
      const score = match.score || {};
      return `<div class="analysis-result">
        <span class="analysis-date">${shiftedDate(match.kickoff).date}</span>
        <span class="analysis-opp">${match.isHome ? 'vs' : 'at'} ${escapeHtml(match.opponent || '')}</span>
        <span class="analysis-score">${score.home ?? '–'}–${score.away ?? '–'}</span>
        <i class="form-chip ${match.result || ''}">${(match.result || '?').toUpperCase()}</i>
      </div>`;
    })
    .join('');
}

function analysisResultsBlock(matches, teamName, limit = 5) {
  if (!matches.length) return '';
  return `<div class="analysis-results-col">
    <div class="analysis-results-head">${escapeHtml(teamName)} · last ${Math.min(
      limit,
      matches.length,
    )}</div>
    ${analysisResultRows(matches, limit)}
  </div>`;
}

function analysisSum(bucket, keys) {
  let total = 0;
  let seen = false;
  for (const key of keys) {
    const value = bucket.avg(key);
    if (value !== null) {
      total += value;
      seen = true;
    }
  }
  return seen ? total : null;
}

function analysisSection(title, sub, body) {
  return `<section class="detail-section">
    <div class="section-head"><h2>${escapeHtml(title)}</h2><span class="section-sub">${escapeHtml(
      sub,
    )}</span></div>
    ${body}
  </section>`;
}

/* 1 — recent form and team performance */
function analysisFormSection(data, homeForm, awayForm, homeName, awayName, factors) {
  const home = homeForm.last10;
  const away = awayForm.last10;
  if (!home.played || !away.played) return '';

  const rows = [
    analysisRow(
      'Record (W–D–L)',
      `${home.w}–${home.d}–${home.l}`,
      `${away.w}–${away.d}–${away.l}`,
      analysisLeader(home.ppg, away.ppg, { tolerance: 0.15 }),
    ),
    analysisRow('Points per game', analysisNum(home.ppg), analysisNum(away.ppg)),
    analysisRow('Goals for / game', analysisNum(home.gfpg), analysisNum(away.gfpg)),
    analysisRow(
      'Goals against / game',
      analysisNum(home.gapg),
      analysisNum(away.gapg),
      analysisLeader(home.gapg, away.gapg, { lower: true }),
    ),
    analysisRow(
      'xG for / game',
      analysisNum(home.avg('expectedGoals')),
      analysisNum(away.avg('expectedGoals')),
      analysisLeader(home.avg('expectedGoals'), away.avg('expectedGoals')),
    ),
    analysisRow(
      'Shots / game',
      analysisNum(home.avg('shots'), 1),
      analysisNum(away.avg('shots'), 1),
      analysisLeader(home.avg('shots'), away.avg('shots')),
    ),
    analysisRow(
      'Shots on target / game',
      analysisNum(home.avg('onTarget'), 1),
      analysisNum(away.avg('onTarget'), 1),
      analysisLeader(home.avg('onTarget'), away.avg('onTarget')),
    ),
    analysisRow(
      'Big chances / game',
      analysisNum(home.avg('bigChances'), 1),
      analysisNum(away.avg('bigChances'), 1),
      analysisLeader(home.avg('bigChances'), away.avg('bigChances')),
    ),
    analysisRow(
      'Clean sheets',
      String(home.cs),
      String(away.cs),
      analysisLeader(home.cs, away.cs),
    ),
    analysisRow(
      'Failed to score',
      String(home.fts),
      String(away.fts),
      analysisLeader(home.fts, away.fts, { lower: true }),
    ),
  ].join('');

  const trend = (form, name) => {
    if (form.last5.ppg === null || form.prior5.ppg === null) return null;
    const delta = form.last5.ppg - form.prior5.ppg;
    const word = Math.abs(delta) < 0.1 ? 'level with' : delta > 0 ? 'up on' : 'down on';
    return `${name} average ${form.last5.ppg.toFixed(2)} points per game over their last five, ${word} ${form.prior5.ppg.toFixed(2)} in the five before`;
  };
  const trends = [trend(homeForm, homeName), trend(awayForm, awayName)].filter(Boolean);

  factors.push({
    title: '1 · Recent form',
    edge: analysisLeader(home.ppg, away.ppg, { tolerance: 0.15 }),
    detail: `${analysisNum(home.ppg)} vs ${analysisNum(away.ppg)} points per game`,
  });

  return analysisSection(
    '1 · Recent form and team performance',
    `Last ${Math.min(10, homeForm.matches.length)} before this match`,
    `<div class="cmp-table">${analysisHead(
      'Per game',
      homeName,
      awayName,
    )}${rows}</div>
    <div class="analysis-results">
      ${analysisResultsBlock(homeForm.matches, homeName)}
      ${analysisResultsBlock(awayForm.matches, awayName)}
    </div>
    <p class="section-note">${escapeHtml(
      trends.join('; ') || 'Not enough matches to read a trend.',
    )}.</p>`,
  );
}

/* 2 — injuries and suspensions */
function analysisTopPlayers(sh, side, matchIds) {
  const matrix = sh?.matrices?.[side];
  if (!matrix?.players?.length) return null;
  const ids = new Set((matchIds || []).map((match) => String(match.id)));

  const rows = matrix.players
    .map((player) => {
      let goals = 0;
      let minutes = 0;
      let apps = 0;
      for (const [id, row] of Object.entries(player.stats || {})) {
        if (ids.size && !ids.has(String(id))) continue;
        const mins = analysisNumber(row.minutesPlayed);
        if (mins !== null && mins > 0) {
          minutes += mins;
          apps += 1;
        }
        const scored = analysisNumber(row.goals);
        if (scored !== null) goals += scored;
      }
      return { name: player.name, goals, minutes, apps };
    })
    .filter((row) => row.apps > 0);

  if (!rows.length) return null;
  return {
    scorers: [...rows].sort((a, b) => b.goals - a.goals || b.minutes - a.minutes).slice(0, 3),
    workers: [...rows].sort((a, b) => b.minutes - a.minutes).slice(0, 3),
  };
}

function analysisKeyAbsentees(players, absences) {
  if (!players || !absences.length) return [];
  return absences
    .map((absence) => {
      const scorer = players.scorers.findIndex((row) => analysisSameName(row.name, absence.name));
      const worker = players.workers.findIndex((row) => analysisSameName(row.name, absence.name));
      if (scorer < 0 && worker < 0) return null;
      const parts = [];
      if (scorer === 0) parts.push('top scorer');
      else if (scorer > 0) parts.push(`joint ${scorer + 1}${scorer === 1 ? 'nd' : 'rd'}-highest scorer`);
      if (worker === 0) parts.push('most minutes');
      else if (worker > 0) parts.push(`top ${worker + 1} for minutes`);
      return `${absence.name} (${parts.join(', ')} over the last ${players.span || 10})`;
    })
    .filter(Boolean);
}

function analysisAvailabilitySection(data, homeName, awayName, homeForm, awayForm, factors) {
  const sh = data.statshub;
  if (!sh) return '';

  const news = sh.teamNews || { home: [], away: [] };
  const homeNews = news.home || [];
  const awayNews = news.away || [];

  const homeIds = homeForm.matches.slice(0, 10);
  const awayIds = awayForm.matches.slice(0, 10);
  const homePlayers = analysisTopPlayers(sh, 'home', homeIds);
  const awayPlayers = analysisTopPlayers(sh, 'away', awayIds);

  const homeKeys = analysisKeyAbsentees(homePlayers, homeNews);
  const awayKeys = analysisKeyAbsentees(awayPlayers, awayNews);
  const notes = [];
  if (homeKeys.length) notes.push(`${homeName}: ${homeKeys.join('; ')}`);
  if (awayKeys.length) notes.push(`${awayName}: ${awayKeys.join('; ')}`);

  const edge = analysisLeader(homeNews.length, awayNews.length, { lower: true });
  factors.push({
    title: '2 · Availability',
    edge,
    detail: `${homeNews.length} vs ${awayNews.length} unavailable`,
  });

  return analysisSection(
    '2 · Player injuries and suspensions',
    `${homeNews.length + awayNews.length} unavailable`,
    `<div class="cmp-table">${analysisHead(
      'Unavailable',
      homeName,
      awayName,
    )}${analysisRow(
      'Players out or doubtful',
      String(homeNews.length),
      String(awayNews.length),
      edge,
    )}</div>
    <div class="news-grid">
      ${teamNewsColumn(homeNews, sh.homeTeam)}
      ${teamNewsColumn(awayNews, sh.awayTeam)}
    </div>
    <p class="section-note">${
      notes.length
        ? `Key men among the absences — ${escapeHtml(notes.join(' · '))}.`
        : 'No listed absence is among either side’s leading scorers or minutes over the last ten matches.'
    }</p>`,
  );
}

/* 3 — home and away performance */
function analysisSplitRow(label, bucket, edge = null) {
  return `<div class="analysis-split${edge === 'lead' ? ' is-lead' : ''}">
    <span>${escapeHtml(label)}</span>
    <span>${bucket.played}</span>
    <span>${bucket.w}–${bucket.d}–${bucket.l}</span>
    <span>${analysisNum(bucket.ppg)}</span>
    <span>${analysisNum(bucket.gfpg, 1)} / ${analysisNum(bucket.gapg, 1)}</span>
  </div>`;
}

function analysisVenueSection(data, homeForm, awayForm, homeName, awayName, factors) {
  if (!homeForm.matches.length || !awayForm.matches.length) return '';

  const homeAtHome = analysisVenue(homeForm, true);
  const homeAway = analysisVenue(homeForm, false);
  const awayAtHome = analysisVenue(awayForm, true);
  const awayAway = analysisVenue(awayForm, false);

  const split = [
    `<div class="analysis-split head"><span>Split</span><span>P</span><span>W–D–L</span><span>PPG</span><span>GF / GA</span></div>`,
    analysisSplitRow(`${homeName} · home`, homeAtHome, 'lead'),
    analysisSplitRow(`${homeName} · away`, homeAway),
    analysisSplitRow(`${awayName} · away`, awayAway),
    analysisSplitRow(`${awayName} · home`, awayAtHome),
  ].join('');

  const rows = [
    analysisRow(
      'Points per game',
      analysisNum(homeAtHome.ppg),
      analysisNum(awayAway.ppg),
      analysisLeader(homeAtHome.ppg, awayAway.ppg, { tolerance: 0.15 }),
    ),
    analysisRow('Goals for / game', analysisNum(homeAtHome.gfpg), analysisNum(awayAway.gfpg)),
    analysisRow(
      'Goals against / game',
      analysisNum(homeAtHome.gapg),
      analysisNum(awayAway.gapg),
      analysisLeader(homeAtHome.gapg, awayAway.gapg, { lower: true }),
    ),
    analysisRow(
      'xG for / game',
      analysisNum(homeAtHome.avg('expectedGoals')),
      analysisNum(awayAway.avg('expectedGoals')),
      analysisLeader(homeAtHome.avg('expectedGoals'), awayAway.avg('expectedGoals')),
    ),
    analysisRow(
      'Clean sheets',
      `${homeAtHome.cs} of ${homeAtHome.played}`,
      `${awayAway.cs} of ${awayAway.played}`,
      analysisLeader(homeAtHome.cs / (homeAtHome.played || 1), awayAway.cs / (awayAway.played || 1)),
    ),
  ].join('');

  const shift = (splitBucket, overall, label) => {
    if (splitBucket.ppg === null || overall.ppg === null) return null;
    const delta = splitBucket.ppg - overall.ppg;
    const word = Math.abs(delta) < 0.1 ? 'about the same as' : delta > 0 ? 'better than' : 'worse than';
    return `${label} ${splitBucket.ppg.toFixed(2)} points per game, ${word} their overall ${overall.ppg.toFixed(
      2,
    )}`;
  };
  const shifts = [
    shift(homeAtHome, homeForm.all, `${homeName} at home`),
    shift(awayAway, awayForm.all, `${awayName} away`),
  ].filter(Boolean);

  const edge = analysisLeader(homeAtHome.ppg, awayAway.ppg, { tolerance: 0.15 });
  factors.push({
    title: '3 · Venue',
    edge,
    detail: `home ${analysisNum(homeAtHome.ppg)} vs away ${analysisNum(awayAway.ppg)} PPG`,
  });

  return analysisSection(
    '3 · Home and away performance',
    'Home side at home vs away side on the road',
    `<div class="analysis-split-table">${split}</div>
    <div class="cmp-table">${analysisHead('This venue', homeName, awayName)}${rows}</div>
    <p class="section-note">${escapeHtml(
      shifts.join('; ') || 'Venue splits need matches in both settings.',
    )}.</p>`,
  );
}

/* 4 — head to head */
function analysisH2H(data) {
  const groups = data.h2h?.groups || [];
  const home = data.match?.home || '';
  const away = data.match?.away || '';
  const meetings = [];

  for (const group of groups) {
    for (const match of group.matches || []) {
      // The fixture being analysed is never part of its own head-to-head.
      if (data.match?.url && match.url && match.url === data.match.url) continue;
      meetings.push(match);
    }
  }
  if (!meetings.length) return null;

  let wins = 0;
  let draws = 0;
  let losses = 0;
  let gf = 0;
  let ga = 0;
  let btts = 0;

  for (const meeting of meetings) {
    const homeScore = analysisNumber(meeting.homeScore);
    const awayScore = analysisNumber(meeting.awayScore);
    if (homeScore === null || awayScore === null) continue;

    let own = null;
    let against = null;
    if (analysisSameName(meeting.home, home)) {
      own = homeScore;
      against = awayScore;
    } else if (analysisSameName(meeting.away, home)) {
      own = awayScore;
      against = homeScore;
    }
    if (own === null) continue;

    gf += own;
    ga += against;
    if (own > against) wins += 1;
    else if (own === against) draws += 1;
    else losses += 1;
    if (homeScore > 0 && awayScore > 0) btts += 1;
  }

  const total = wins + draws + losses;
  if (!total) return null;
  return { meetings, wins, draws, losses, total, gf, ga, btts, home, away };
}

function analysisH2HSection(data, h2h, homeName, awayName, factors) {
  if (!h2h) return '';
  const { total, wins, draws, losses } = h2h;
  const percent = (value) => Math.round((value / total) * 100);
  const list = h2h.meetings.slice(0, 5).map(meetingMarkup).join('');
  const bttsShare = Math.round((h2h.btts / total) * 100);
  const goalsPerMeeting = (h2h.gf + h2h.ga) / total;
  const edge = wins - losses >= 2 ? 'home' : losses - wins >= 2 ? 'away' : null;

  factors.push({
    title: '4 · Head to head',
    edge,
    detail: `home ${wins}W–${draws}D–${losses}L in ${total}`,
  });

  return analysisSection(
    '4 · Head-to-head record',
    `${total} previous meeting${total === 1 ? '' : 's'}`,
    `<div class="h2h-record">
      <span><i class="dot win"></i><b>${wins}</b> ${escapeHtml(homeName)} wins</span>
      <span><i class="dot draw"></i><b>${draws}</b> draw${draws === 1 ? '' : 's'}</span>
      <span><i class="dot loss"></i><b>${losses}</b> ${escapeHtml(awayName)} wins</span>
    </div>
    <div class="h2h-bar">
      <span class="win" style="width:${percent(wins)}%">${percent(wins) >= 16 ? `${percent(wins)}%` : ''}</span>
      <span class="draw" style="width:${percent(draws)}%">${percent(draws) >= 16 ? `${percent(draws)}%` : ''}</span>
      <span class="loss" style="width:${percent(losses)}%">${percent(losses) >= 16 ? `${percent(losses)}%` : ''}</span>
    </div>
    <div class="h2h-list">${list}</div>
    <p class="section-note">${total} meeting${total === 1 ? '' : 's'} before this match, ${goalsPerMeeting.toFixed(
      2,
    )} goals per game, both teams scored in ${bttsShare}%. Head-to-head ignores changes of squad, coach and level, so it is context rather than evidence of current strength.</p>`,
  );
}

/* 5 — style traits, one 0–1 number per side per trait */

/**
 * The traits the style read puts a number on, in the order the cards render.
 * Each one is an average over that side's last ten StatsHub matches (the form
 * window already drops the fixture being viewed), and `band` is the range of
 * real per-game values that spans 0–1, so traits in different units can be
 * compared with each other and across the two sides.
 */
const ANALYSIS_TRAITS = [
  {
    key: 'press',
    label: 'Pressing intensity',
    note: 'recoveries + tackles and interceptions per match',
    band: [45, 95],
    read: (bucket) => analysisSum(bucket, ['recoveries', 'tackles', 'interceptions']),
  },
  {
    key: 'line',
    label: 'Defensive line height',
    note: 'possession % and points per game',
    band: [0.3, 0.9],
    read: (bucket) => {
      const possession = bucket.avg('possession');
      if (possession === null || bucket.ppg === null) return null;
      return 0.6 * (possession / 100) + 0.4 * (bucket.ppg / 3);
    },
  },
  {
    key: 'direct',
    label: 'Build-up directness',
    note: 'final-third entries as a share of passes',
    band: [0.05, 0.24],
    read: (bucket) => {
      const passes = bucket.avg('passes');
      const entries = bucket.avg('finalThirdEntries');
      return passes ? entries / passes : null;
    },
  },
  {
    key: 'width',
    label: 'Attacking width',
    note: 'accurate crosses per match',
    band: [1.5, 7],
    read: (bucket) => bucket.avg('crosses'),
  },
  {
    key: 'execution',
    label: 'Technical execution',
    note: 'pass accuracy and xG per shot',
    band: [0.4, 0.95],
    read: (bucket) => {
      const accuracy = bucket.avg('passAccuracy');
      const shots = bucket.avg('shots');
      const xg = bucket.avg('expectedGoals');
      if (accuracy === null || !shots || xg === null) return null;
      const clean = Math.min(1, Math.max(0, (accuracy - 65) / 25));
      return 0.7 * clean + 0.3 * Math.min(1, xg / shots / 0.15);
    },
  },
];

/** The two extra chip values the summary carries beside the five traits. */
const ANALYSIS_TRAIT_CHIPS = [
  {
    key: 'risk',
    label: 'risk',
    note: 'dispossessions and errors leading to a shot per match',
    band: [3, 16],
    read: (bucket) => analysisSum(bucket, ['dispossessed', 'errorsLeadingToShot']),
  },
  {
    key: 'tempo',
    label: 'tempo',
    note: 'passes per match',
    band: [300, 700],
    read: (bucket) => bucket.avg('passes'),
  },
];

/** Chips in the order the summary reads them. */
const ANALYSIS_CHIP_ORDER = ['press', 'line', 'width', 'risk', 'tempo', 'direct'];

/** One trait on the 0–1 scale, or null when StatsHub did not track it. */
function analysisTraitValue(trait, bucket) {
  const raw = trait.read(bucket);
  if (raw === null || raw === undefined || !Number.isFinite(Number(raw))) return null;
  if (!trait.band) return Math.min(1, Math.max(0, raw));
  const [low, high] = trait.band;
  return Math.min(1, Math.max(0, (raw - low) / (high - low)));
}

function analysisTraitSet(bucket) {
  const set = new Map();
  for (const trait of ANALYSIS_TRAITS) set.set(trait.key, analysisTraitValue(trait, bucket));
  for (const chip of ANALYSIS_TRAIT_CHIPS) set.set(chip.key, analysisTraitValue(chip, bucket));
  return set;
}

/** The tag a side's card carries: the trait that clears its threshold by most. */
const ANALYSIS_STYLE_TAGS = [
  ['press', 0.7, 'HIGH PRESS'],
  ['line', 0.6, 'HIGH LINE'],
  ['direct', 0.66, 'DIRECT PLAY'],
  ['width', 0.55, 'WIDE PLAY'],
  ['execution', 0.75, 'TECHNICAL'],
];

function analysisStyleTag(traits) {
  let best = null;
  for (const [key, threshold, tag] of ANALYSIS_STYLE_TAGS) {
    const value = traits.get(key);
    if (value === null || value === undefined || value < threshold) continue;
    if (!best || value - threshold > best.margin) best = { tag, margin: value - threshold };
  }
  if (best) return best.tag;
  const press = traits.get('press');
  const line = traits.get('line');
  if (press !== null && line !== null && press < 0.45 && line < 0.45) return 'LOW BLOCK';
  return 'BALANCED';
}

function analysisTraitsBlock(home, away, homeName, awayName) {
  const homeTraits = analysisTraitSet(home);
  const awayTraits = analysisTraitSet(away);
  const cards = ANALYSIS_TRAITS.filter(
    (trait) => homeTraits.get(trait.key) !== null || awayTraits.get(trait.key) !== null,
  );
  if (!cards.length) return '';

  const bar = (side, value) => `<div class="trait-line ${side}">
        <span class="trait-bar"><b style="width:${Math.round((value || 0) * 100)}%"></b></span>
        <span class="trait-value">${analysisNum(value, 2)}</span>
      </div>`;

  const grid = cards
    .map(
      (trait) => `<div class="trait-card">
        <div class="trait-title">${escapeHtml(trait.label)}</div>
        ${bar('home', homeTraits.get(trait.key))}
        ${bar('away', awayTraits.get(trait.key))}
        <div class="trait-note">${escapeHtml(trait.note)}</div>
      </div>`,
    )
    .join('');

  const chipRow = (side, name, traits) => `<div class="trait-chips">
      <span class="trait-chip-side">${escapeHtml(name)}</span>
      ${ANALYSIS_CHIP_ORDER.map(
        (key) => `<i class="trait-chip">${escapeHtml(key)} ${analysisNum(traits.get(key), 2)}</i>`,
      ).join('')}
      <b class="trait-tag ${side}">${escapeHtml(analysisStyleTag(traits))}</b>
    </div>`;

  return `<h3 class="analysis-subhead">Style traits · 0–1 scale</h3>
    <div class="trait-legend"><span><i class="trait-dot home"></i>${escapeHtml(
      homeName,
    )}</span><span><i class="trait-dot away"></i>${escapeHtml(awayName)}</span></div>
    <div class="trait-grid">${grid}</div>
    ${chipRow('home', homeName, homeTraits)}
    ${chipRow('away', awayName, awayTraits)}
    <p class="section-note">Every trait is the average of that side's last ten StatsHub matches, with the fixture being viewed excluded. Each trait's real per-game range is mapped onto 0–1 so the five can be compared with each other and across the two sides: pressing 45–95 defensive events, line height 0.30–0.90 of its possession and points blend, directness 5–24% of passes into the final third, width 1.5–7 accurate crosses, execution 0.40–0.95 of its accuracy and xG-per-shot blend, risk 3–16 losses, tempo 300–700 passes. The tag names the trait that clears its threshold by the widest margin. These readings explain the style; they are not inputs to the served probabilities.</p>`;
}

/* 5 — formations and playing style */
function analysisStyleSection(data, homeForm, awayForm, homeName, awayName, factors) {
  const home = homeForm.last10;
  const away = awayForm.last10;
  if (!home.played || !away.played) return '';

  const rows = ANALYSIS_STYLE.map(([key, label, decimals, suffix]) => {
    const homeValue = home.avg(key);
    const awayValue = away.avg(key);
    const lower = key === 'fouls';
    return analysisRow(
      label,
      analysisNum(homeValue, decimals, suffix),
      analysisNum(awayValue, decimals, suffix),
      analysisLeader(homeValue, awayValue, { lower }),
    );
  }).join('');

  const formation = (side, name) => {
    const lineup = data.statshub?.lineups?.[side];
    if (!lineup?.formation) return null;
    const source = lineup.source === 'confirmed' ? 'confirmed' : 'predicted';
    return `${name} ${lineup.formation} (${source})`;
  };
  const shapes = [formation('home', homeName), formation('away', awayName)].filter(Boolean);

  const press = (bucket) => analysisSum(bucket, ['recoveries', 'tackles', 'interceptions']);
  const direct = (bucket) => {
    const entries = bucket.avg('finalThirdEntries');
    const passes = bucket.avg('passes');
    return entries !== null && passes ? (entries / passes) * 100 : null;
  };
  const shots = (bucket) => bucket.avg('shots');
  const xg = (bucket) => bucket.avg('expectedGoals');
  const quality = (bucket) => {
    const shotsValue = shots(bucket);
    const xgValue = xg(bucket);
    return shotsValue ? xgValue / shotsValue : null;
  };

  const possessionEdge = analysisLeader(home.avg('possession'), away.avg('possession'), {
    tolerance: 1.5,
  });
  factors.push({
    title: '5 · Style',
    edge: possessionEdge,
    detail: `${analysisNum(home.avg('possession'), 0, '%')} vs ${analysisNum(
      away.avg('possession'),
      0,
      '%',
    )} possession`,
  });

  const lines = [];
  const possHome = home.avg('possession');
  const possAway = away.avg('possession');
  if (possHome !== null && possAway !== null) {
    const [more, less, moreName, lessName] =
      possHome >= possAway
        ? [possHome, possAway, homeName, awayName]
        : [possAway, possHome, awayName, homeName];
    lines.push(`On the ball ${moreName} are the more dominant side (${more.toFixed(1)}% possession vs ${less.toFixed(1)}%)`);
  }
  const pressHome = press(home);
  const pressAway = press(away);
  if (pressHome !== null && pressAway !== null) {
    lines.push(
      `${pressHome >= pressAway ? homeName : awayName} do more defensive work (${Math.max(
        pressHome,
        pressAway,
      ).toFixed(1)} tackles, interceptions and recoveries per game vs ${Math.min(
        pressHome,
        pressAway,
      ).toFixed(1)})`,
    );
  }
  const directHome = direct(home);
  const directAway = direct(away);
  if (directHome !== null && directAway !== null) {
    lines.push(
      `Progressing into the final third comes ${
        directHome >= directAway ? homeName : awayName
      }’s way more often (${Math.max(directHome, directAway).toFixed(
        1,
      )}% of their passes vs ${Math.min(directHome, directAway).toFixed(1)}%)`,
    );
  }
  const traits = analysisTraitsBlock(home, away, homeName, awayName);
  const qualityHome = quality(home);
  const qualityAway = quality(away);
  if (qualityHome !== null && qualityAway !== null) {
    lines.push(
      `Shot quality per attempt is ${qualityHome >= qualityAway ? 'higher' : 'lower'} for ${homeName} (${qualityHome.toFixed(
        2,
      )} xG per shot vs ${qualityAway.toFixed(2)})`,
    );
  }

  return analysisSection(
    '5 · Tactical formations and playing styles',
    shapes.length ? shapes.join(' · ') : 'Formations not published yet',
    `${
      shapes.length
        ? ''
        : '<p class="section-note">StatsHub has not published a line-up for this fixture, so the shapes are unknown; the style read below comes from the last ten matches’ numbers, not a formation.</p>'
    }
    <div class="cmp-table">${analysisHead('Per game', homeName, awayName)}${rows}</div>
    ${
      lines.length
        ? `<ul class="analysis-list">${lines
            .map((line) => `<li>${escapeHtml(line)}</li>`)
            .join('')}</ul>`
        : ''
    }
    ${traits}
    <p class="section-note">Higher possession and pass accuracy point to control; more tackles, interceptions and recoveries point to pressing; a bigger share of passes into the final third points to direct play. Corners and free kicks carry the set-piece threat.</p>`,
  );
}

/* 6 — match statistics and data */
function analysisStatsSection(data, homeForm, awayForm, homeName, awayName, factors) {
  const sh = data.statshub;
  const comparison = new Map((sh?.comparison || []).map((row) => [row.key, row]));

  let homeWins = 0;
  let awayWins = 0;
  const rows = ANALYSIS_SEASON_KEYS.map((key) => {
    const row = comparison.get(key);
    if (!row) return '';
    const homeValue = analysisNumber(row.home?.average);
    const awayValue = analysisNumber(row.away?.average);
    const edge = analysisLeader(homeValue, awayValue, { lower: ANALYSIS_LOWER_BETTER.has(key) });
    if (edge === 'home') homeWins += 1;
    if (edge === 'away') awayWins += 1;
    const cell = (entry, value) =>
      value === null
        ? '–'
        : `${analysisNum(value, 2)}${entry?.rank ? `<small>#${entry.rank}</small>` : ''}`;
    return analysisRow(row.label, cell(row.home, homeValue), cell(row.away, awayValue), edge);
  })
    .filter(Boolean)
    .join('');

  const quality = (bucket) => {
    const shots = bucket.avg('shots');
    const xg = bucket.avg('expectedGoals');
    return shots ? xg / shots : null;
  };
  const finishing = (bucket) => {
    const xg = bucket.avg('expectedGoals');
    return xg === null || bucket.gfpg === null ? null : bucket.gfpg - xg;
  };

  const derived = [
    analysisRow(
      'xG per shot (last 10)',
      analysisNum(quality(homeForm.last10), 2),
      analysisNum(quality(awayForm.last10), 2),
      analysisLeader(quality(homeForm.last10), quality(awayForm.last10)),
    ),
    analysisRow(
      'Goals minus xG per game',
      analysisNum(finishing(homeForm.last10), 2),
      analysisNum(finishing(awayForm.last10), 2),
      analysisLeader(finishing(homeForm.last10), finishing(awayForm.last10)),
    ),
  ].join('');

  const metrics = sh?.matchStats?.metrics || [];
  const played = metrics.length
    ? `<div class="cmp-table">${analysisHead('This match', homeName, awayName)}${metrics
        .slice(0, 8)
        .map((metric) =>
          analysisRow(
            metric.label,
            `${analysisNumber(metric.home) ?? '–'}${metric.suffix || ''}`,
            `${analysisNumber(metric.away) ?? '–'}${metric.suffix || ''}`,
          ),
        )
        .join('')}</div>`
    : '';

  if (!rows && !comparison.size) {
    return played
      ? analysisSection('6 · Match statistics and data', 'What this match produced', played)
      : '';
  }

  factors.push({
    title: '6 · Season numbers',
    edge: analysisLeader(homeWins, awayWins, { tolerance: 0 }),
    detail: `${homeWins}–${awayWins} shared metrics led`,
  });

  return analysisSection(
    '6 · Match statistics and data',
    'Season averages · per game',
    `<div class="cmp-table">${analysisHead('Per game', homeName, awayName)}${rows}</div>
    <p class="section-note">${escapeHtml(homeName)} lead ${homeWins} of the ${
      homeWins + awayWins
    } comparable season metrics, ${escapeHtml(
      awayName,
    )} ${awayWins}. xG per shot separates chance quality from chance volume; goals minus xG is finishing form, which regresses.</p>
    <div class="cmp-table">${analysisHead('Derived', homeName, awayName)}${derived}</div>
    ${played ? `<h3 class="analysis-subhead">What this match produced</h3>${played}` : ''}`,
  );
}

/* 7 — importance, fatigue and fixture congestion */
function analysisFixtureKickoff(data) {
  const fromStatsHub = analysisNumber(data.statshub?.kickoff);
  if (fromStatsHub) return fromStatsHub;
  const date = data.match?.date;
  const time = data.match?.time;
  if (!date || !time) return null;
  const [year, month, day] = date.split('-').map(Number);
  const [hour, minute] = time.split(':').map(Number);
  if (![year, month, day, hour, minute].every((value) => Number.isFinite(value))) return null;
  const offset = Number.isFinite(state.detail.offsetMinutes) ? state.detail.offsetMinutes : 60;
  return Date.UTC(year, month - 1, day, hour, minute) / 1000 - offset * 60;
}

function analysisSchedule(form, kickoff) {
  if (!kickoff) return null;
  const previous = form.matches
    .filter((match) => Number(match.kickoff) < kickoff)
    .sort((a, b) => Number(b.kickoff) - Number(a.kickoff));
  if (!previous.length) return null;

  const rest = (kickoff - Number(previous[0].kickoff)) / 86400;
  const since = (days) => previous.filter((match) => Number(match.kickoff) >= kickoff - days * 86400).length;
  const gaps = [];
  for (let index = 0; index < Math.min(5, previous.length - 1); index += 1) {
    gaps.push((Number(previous[index].kickoff) - Number(previous[index + 1].kickoff)) / 86400);
  }
  const averageGap = gaps.length ? gaps.reduce((total, gap) => total + gap, 0) / gaps.length : null;
  return { rest, last7: since(7), last14: since(14), last28: since(28), averageGap };
}

function analysisScheduleSection(data, homeForm, awayForm, homeName, awayName, factors) {
  const kickoff = analysisFixtureKickoff(data);
  const home = analysisSchedule(homeForm, kickoff);
  const away = analysisSchedule(awayForm, kickoff);
  const sh = data.statshub;

  const rows = home && away
    ? [
        analysisRow(
          'Days since last match',
          analysisNum(home.rest, 1),
          analysisNum(away.rest, 1),
          analysisLeader(home.rest, away.rest, { tolerance: 1 }),
        ),
        analysisRow(
          'Matches in last 7 days',
          String(home.last7),
          String(away.last7),
          analysisLeader(home.last7, away.last7, { lower: true }),
        ),
        analysisRow(
          'Matches in last 14 days',
          String(home.last14),
          String(away.last14),
          analysisLeader(home.last14, away.last14, { lower: true }),
        ),
        analysisRow(
          'Matches in last 28 days',
          String(home.last28),
          String(away.last28),
          analysisLeader(home.last28, away.last28, { lower: true }),
        ),
        analysisRow(
          'Average gap between last five',
          analysisNum(home.averageGap, 1),
          analysisNum(away.averageGap, 1),
          analysisLeader(home.averageGap, away.averageGap, { tolerance: 0.5 }),
        ),
      ].join('')
    : '';

  const congestion = home && away
    ? [
        home.rest < 4 ? `${homeName} had under four days since their last match` : null,
        away.rest < 4 ? `${awayName} had under four days since their last match` : null,
        home.last14 >= 3 ? `${homeName} played ${home.last14} in the last 14 days` : null,
        away.last14 >= 3 ? `${awayName} played ${away.last14} in the last 14 days` : null,
      ].filter(Boolean)
    : [];
  const loadNote = !home || !away
    ? ''
    : congestion.length
      ? ` ${congestion.join('; ')}, so rotation and late-game concentration are a live risk.`
      : ' Both sides had at least four days since their last match and fewer than three in the last 14 days, so fatigue is not a distinguishing factor here.';

  const standings = data.standings?.rows || [];
  const pick = (side) => standings.find((row) => (side === 'home' ? row.isHome : row.isAway));
  const tableLine = [pick('home'), pick('away')]
    .filter(Boolean)
    .map((row) => `${row.team} ${row.rank ? `${row.rank}${row.rank === 1 ? 'st' : row.rank === 2 ? 'nd' : row.rank === 3 ? 'rd' : 'th'}` : ''}, ${row.points} pts from ${row.played}`)
    .join(' · ');

  const competition = sh?.competition?.name || data.match?.league || '';
  const knockout = competition && ANALYSIS_KNOCKOUT.test(competition);
  const referee = sh?.referee;
  const venue = sh?.venue;

  const context = [
    competition ? `Competition: ${competition}${knockout ? ' — a knockout or qualifying tie, so the stakes and the approach can differ from a league game' : ''}` : null,
    tableLine ? `Table: ${tableLine}` : 'League table not available for this competition',
    venue?.name ? `Venue: ${venue.name}${venue.city ? `, ${venue.city}` : ''}` : null,
    referee?.name
      ? `Referee: ${referee.name}${referee.averageCards ? ` — ${referee.averageCards} cards per game across ${referee.games} matches` : ''}`
      : null,
  ].filter(Boolean);

  if (!rows && !context.length) return '';

  if (home && away) {
    factors.push({
      title: '7 · Schedule',
      edge: analysisLeader(home.rest, away.rest, { tolerance: 1 }),
      detail: `${analysisNum(home.rest, 1)} vs ${analysisNum(away.rest, 1)} days since playing`,
    });
  }

  return analysisSection(
    '7 · Match importance, fatigue and fixture congestion',
    home && away ? 'Fixtures before this match' : 'Match context',
    `${
      rows
        ? `<div class="cmp-table">${analysisHead('Load', homeName, awayName)}${rows}</div>`
        : '<p class="section-note">No earlier fixtures are on record for these teams, so rest and congestion cannot be read.</p>'
    }
    <ul class="analysis-list">${context
      .map((line) => `<li>${escapeHtml(line)}</li>`)
      .join('')}</ul>
    <p class="section-note">Short rest and a crowded calendar point to rotation and to concentration dipping late; a knockout tie or a table need raises the stakes for both sides.${escapeHtml(
      loadNote,
    )}</p>`,
  );
}

function analysisVerdict(data, factors, homeName, awayName) {
  const read = factors.length;
  const home = factors.filter((factor) => factor.edge === 'home').length;
  const away = factors.filter((factor) => factor.edge === 'away').length;
  const level = read - home - away;

  const lead =
    home === away
      ? 'The factors that could be read split evenly, with no clear edge to either side.'
      : `${home > away ? homeName : awayName} hold the edge on ${Math.max(home, away)} of the ${read} factors that could be read, ${home > away ? awayName : homeName} on ${Math.min(
          home,
          away,
        )}.`;

  const chips = factors
    .map(
      (factor) => `<div class="analysis-chip ${factor.edge || 'even'}">
        <b>${escapeHtml(factor.title)}</b>
        <span>${escapeHtml(factor.detail)}</span>
      </div>`,
    )
    .join('');

  return `<section class="detail-section analysis-verdict-section">
    <div class="section-head"><h2>Analysis</h2><span class="section-sub">Seven factors · ${
      data.statshub?.status === 'finished' ? 'pre-match data' : 'before kick-off'
    }</span></div>
    <p class="section-note">A reading of the numbers StatsHub and BetExplorer hold for these teams. The fixture being viewed is excluded from every form and head-to-head figure, and anything a source does not provide is shown as unavailable rather than estimated.</p>
    <div class="analysis-verdict">${chips}</div>
    <p class="analysis-summary">${escapeHtml(lead)}${
      level ? ` ${level} factor${level === 1 ? '' : 's'} level.` : ''
    }${read < 7 ? ` ${7 - read} of the seven could not be read from the data available for this fixture.` : ''}</p>
  </section>`;
}

function detailAnalysisTab(data) {
  const sh = data.statshub;
  const homeName = analysisTeamName(sh?.homeTeam, data, 'home');
  const awayName = analysisTeamName(sh?.awayTeam, data, 'away');
  const homeForm = analysisForm(data, 'home');
  const awayForm = analysisForm(data, 'away');
  const h2h = analysisH2H(data);
  const factors = [];

  const sections = [
    analysisFormSection(data, homeForm, awayForm, homeName, awayName, factors),
    analysisAvailabilitySection(data, homeName, awayName, homeForm, awayForm, factors),
    analysisVenueSection(data, homeForm, awayForm, homeName, awayName, factors),
    analysisH2HSection(data, h2h, homeName, awayName, factors),
    analysisStyleSection(data, homeForm, awayForm, homeName, awayName, factors),
    analysisStatsSection(data, homeForm, awayForm, homeName, awayName, factors),
    analysisScheduleSection(data, homeForm, awayForm, homeName, awayName, factors),
  ].filter(Boolean);

  if (!sections.length) {
    return `
      <section class="detail-section">
        <div class="section-head"><h2>Analysis</h2><span class="section-sub">Seven factors</span></div>
        <p class="section-note">Neither StatsHub nor BetExplorer returned form, line-up, head-to-head or table data for this match, so the seven factors cannot be read. The Match, H2H and Odds tabs show whatever was returned.</p>
      </section>`;
  }

  return `${analysisVerdict(data, factors, homeName, awayName)}
    <div class="section-head analysis-legend"><span>Home side: ${escapeHtml(
      homeName,
    )} · away side: ${escapeHtml(awayName)} · leader in bold</span></div>
    ${sections.join('')}`;
}

/* ---------- analysis tab: the team numbers behind the five markets ---------- */

function analysisPredictionPanel(data) {
  const url = data.match?.url || state.detail.url || '';
  const date = data.match?.date || '';
  const sh = state.detail.statshubId || '';
  return `
    <section class="detail-section" id="analysis-panel" data-url="${escapeHtml(url)}" data-date="${escapeHtml(
    date,
  )}" data-sh="${escapeHtml(String(sh))}">
      <div class="section-head"><h2>Market read</h2><span class="section-sub">the teams' results · 1X2 · both teams to score · over/under 2.5 · correct score · first goal</span></div>
      <div data-analysis-body><p class="section-note">Reading both sides' results and the model's rollout…</p></div>
    </section>`;
}

/* ---------- simulation read: the discovered features, fed to the engine ---------- */

function labReadPanel(data) {
  const match = data.match || {};
  const url = match.url || state.detail.url || '';
  const date = match.date || '';
  return `
    <section class="detail-section labread" id="lab-read" data-url="${escapeHtml(url)}" data-date="${escapeHtml(
    date,
  )}" data-home="${escapeHtml(match.home || '')}" data-away="${escapeHtml(
    match.away || '',
  )}" data-league="${escapeHtml(match.league || '')}">
      <div class="section-head"><h2>Simulation read</h2><span class="section-sub">discovered features → fitted heads → scoreline engine</span></div>
      <div data-lab-body><p class="section-note">Replaying the record up to kick-off and feeding this fixture's features through the lab's heads…</p></div>
    </section>`;
}

function labReadTile(label, value, note) {
  return `<div class="lab-tile"><span>${escapeHtml(label)}</span><b>${escapeHtml(
    value,
  )}</b><em>${escapeHtml(note)}</em></div>`;
}

function labReadNumber(value, digits = 2) {
  const n = Number(value);
  return Number.isFinite(n) ? n.toFixed(digits) : '—';
}

function labReadBody(payload) {
  const s = payload.simulation || {};
  const m = payload.models || {};
  const home = payload.match?.home || 'Home side';
  const away = payload.match?.away || 'Away side';
  const split = payload.split || {};
  const variantOf = (head) =>
    head ? (head.variant === 'full' ? 'structure + price' : 'structure only') : 'unavailable';

  const call = payload.banker;
  const holdout = payload.bankerHoldout || {};
  const rule = holdout.rule || null;
  const band = call
    ? (holdout.bands || []).find((b) => Number(call.p) >= b.from && Number(call.p) < b.to) || null
    : null;
  const callBlock = call
    ? `<div class="labread-banker">
        <span class="labread-banker-kicker">The call</span>
        <b>${escapeHtml(call.label)}</b>
        <em>${pct(call.p)} modelled${
          rule
            ? ` · held out: right ${pct(rule.accuracy)}, wrong ${Number(rule.misses || 0).toLocaleString()} of ${Number(
                rule.n || 0,
              ).toLocaleString()}`
            : ''
        }</em>
        ${
          band
            ? `<span class="labread-banker-alt">Calls this confident hit ${pct(
                band.accuracy,
              )} of ${Number(band.n || 0).toLocaleString()} held-out matches</span>`
            : ''
        }
        ${
          call.runnerUp
            ? `<span class="labread-banker-alt">Next safest: ${escapeHtml(call.runnerUp.label)} ${pct(
                call.runnerUp.p,
              )}</span>`
            : ''
        }
      </div>
      <p class="section-note">No call is certain, and this one is not sold as certain: it is the one market, out of the sixteen this grid prices, whose chance of settling right is highest for this fixture. The held-out rate beside it is how often this exact rule settled right on matches the heads never saw, so it says how often the call has been wrong rather than promising it will not be.</p>`
    : '';

  const tiles = [
    labReadTile('Home win', pct(s.p1), home),
    labReadTile('Draw', pct(s.pX), 'level after 90'),
    labReadTile('Away win', pct(s.p2), away),
    labReadTile('Both teams score', pct(s.pBtts), 'from the goal grid'),
    labReadTile('Over 2.5 goals', pct(s.pOver25), 'from the goal grid'),
    labReadTile(
      'Goal expectation',
      `${labReadNumber(s.lambdaHome)}–${labReadNumber(s.lambdaAway)}`,
      'home – away',
    ),
  ].join('');

  const scores = (s.top || [])
    .slice(0, 5)
    .map(
      (row) =>
        `<span class="labread-score"><b>${escapeHtml(
          String(row.score).replace('-', '–'),
        )}</b> ${pct(row.p)}</span>`,
    )
    .join('');

  const headRows = [];
  if (m.result) {
    headRows.push([
      'Result — home / draw / away',
      `${pct(m.result.p1)} / ${pct(m.result.pX)} / ${pct(m.result.p2)}`,
      `accuracy ${pct(m.result.metrics?.accuracy)} on ${Number(m.result.metrics?.n || 0).toLocaleString()}`,
      variantOf(m.result),
    ]);
  }
  if (m.goals) {
    headRows.push([
      'Total goals',
      `${labReadNumber(m.goals.lambda)} goals`,
      `MAE ${labReadNumber(m.goals.metrics?.mae, 3)}`,
      variantOf(m.goals),
    ]);
  }
  if (m.btts) {
    headRows.push([
      'Both teams to score',
      pct(m.btts.p),
      `AUC ${labReadNumber(m.btts.metrics?.auc, 3)}`,
      variantOf(m.btts),
    ]);
  }
  if (m.over25) {
    headRows.push([
      'Over 2.5 goals',
      pct(m.over25.p),
      `AUC ${labReadNumber(m.over25.metrics?.auc, 3)}`,
      variantOf(m.over25),
    ]);
  }
  if (m.fg) {
    headRows.push([
      'First-goal minute',
      `${Math.round(Number(m.fg.minute) || 0)}′`,
      `MAE ${labReadNumber(m.fg.metrics?.mae)}′`,
      variantOf(m.fg),
    ]);
  }
  if (m.early) {
    headRows.push([
      'Goal inside 30 minutes',
      pct(m.early.p),
      `AUC ${labReadNumber(m.early.metrics?.auc, 3)}`,
      variantOf(m.early),
    ]);
  }

  const featureRows = (payload.features || [])
    .map(
      (feature) =>
        `<tr><td>${escapeHtml(feature.label)}</td><td class="num">${
          feature.value === null || feature.value === undefined
            ? '<span class="labread-missing">no value</span>'
            : escapeHtml(Number(feature.value).toFixed(3))
        }</td></tr>`,
    )
    .join('');

  const coverage = Number(m.result?.coverage);
  const weak =
    Number.isFinite(coverage) && coverage < 0.5
      ? `<p class="section-note models-caveat">Only ${Math.round(
          coverage * 100,
        )}% of the result head's inputs exist for this fixture, so most of them fall back to the training median. Trend: treat this read as the league base case, not as information about these two sides.</p>`
      : '';

  const provenance = split.trainUntil
    ? `Heads trained on matches before ${escapeHtml(split.trainUntil)} and measured on ${escapeHtml(
        split.testFrom || '—',
      )} → ${escapeHtml(split.testTo || '—')} (${Number(split.testRows || 0).toLocaleString()} matches they never saw).`
    : '';

  return `
    ${callBlock}
    <p class="section-note">Every number on this card is an output of the Feature lab's fitted heads and the scoreline engine behind them. The heads are the structure-only ones: no odds are read at all, so no bookmaker price can be copied into a call.${provenance ? ` ${provenance}` : ''}</p>
    <div class="lab-tiles">${tiles}</div>
    <h3 class="analysis-subhead">Most likely scorelines</h3>
    <div class="labread-top">${scores || '<p class="section-note">No scoreline grid was produced.</p>'}</div>
    <h3 class="analysis-subhead">The heads that fed the engine</h3>
    <table class="models-table labread-table">
      <thead><tr><th>Head</th><th class="num">This fixture</th><th class="num">Held-out</th></tr></thead>
      <tbody>${headRows
        .map(
          (row) =>
            `<tr><td>${escapeHtml(row[0])}<span class="lab-badge ${row[3] === 'structure + price' ? 'is-price' : 'is-struct'}">${escapeHtml(
              row[3],
            )}</span></td><td class="num">${row[1]}</td><td class="num">${escapeHtml(
              row[2],
            )}</td></tr>`,
        )
        .join('')}</tbody>
    </table>
    ${weak}
    ${
      featureRows
        ? `<details class="models-inputs"><summary>Features fed into this fixture (${payload.features.length})</summary>
            <table class="models-table labread-features"><tbody>${featureRows}</tbody></table>
            <p class="section-note">Values are read from the record strictly before kick-off: team form, goals, venue splits, table, league rates, head-to-head and rest. No price is read, stored or not. A “no value” row falls back to the training median inside that head.</p>
          </details>`
        : ''
    }
    <p class="section-note">The engine (lib/simulation.js) takes the heads' total goal expectation and result call, fixes each side's goal rate so the grid reproduces that call, and reads 1X2, BTTS, over/under and the correct score off the Poisson grid. The heads' own BTTS, over-2.5 and first-goal calls are listed beside it; where they disagree the grid wins, because it carries the two sides' goals jointly.</p>`;
}

// The match view renders twice (quick, then full), so identical reads share one
// request instead of replaying the record twice for the same fixture.
const labReadRequests = new Map();

async function loadLabRead() {
  const panel = document.getElementById('lab-read');
  const body = panel?.querySelector('[data-lab-body]');
  if (!panel || !body || panel.dataset.loaded === '1') return;
  const { url, date, home, away, league } = panel.dataset;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '') || !home || !away) {
    body.innerHTML =
      '<p class="section-note">No fixture key was available for this match, so the engine could not be asked to score it.</p>';
    return;
  }
  panel.dataset.loaded = '1';

  const query = new URLSearchParams({ date, home, away });
  if (url) query.set('url', url);
  if (league) query.set('league', league);

  const key = query.toString();
  try {
    if (!labReadRequests.has(key)) {
      const request = (async () => {
        const response = await fetch(`/api/lab/match?${key}`, {
          headers: { accept: 'application/json' },
        });
        const payload = await response.json().catch(() => ({}));
        if (!response.ok) {
          throw new Error(payload.error || `Simulation read unavailable (HTTP ${response.status}).`);
        }
        return payload;
      })();
      labReadRequests.set(key, request);
      request.catch(() => labReadRequests.delete(key));
    }
    const payload = await labReadRequests.get(key);
    if (panel !== document.getElementById('lab-read')) return;
    body.innerHTML = labReadBody(payload);
  } catch (error) {
    if (panel !== document.getElementById('lab-read')) return;
    body.innerHTML = `<p class="section-note">${escapeHtml(
      error.message || 'Simulation read unavailable.',
    )}</p>`;
  }
}

/** The five markets this tab reports, read from whichever row the API served. */
function analysisPredictionValues(payload) {
  const row = Array.isArray(payload?.predictions) ? payload.predictions[0] : null;
  const drl = payload?.stack?.drl || null;
  const finite = (value) => (Number.isFinite(value) ? value : null);
  let top = Array.isArray(drl?.top) ? drl.top : [];
  if (!top.length) {
    try {
      const parsed = JSON.parse(row?.score_top || '[]');
      if (Array.isArray(parsed)) top = parsed;
    } catch (error) {
      top = [];
    }
  }
  return {
    row,
    p1: finite(drl?.p1 ?? row?.p1),
    pX: finite(drl?.pX ?? row?.pX),
    p2: finite(drl?.p2 ?? row?.p2),
    over25: finite(drl?.over25 ?? row?.p_over25),
    btts: finite(drl?.btts ?? row?.p_btts),
    top: top
      .map(([score, probability]) => [String(score), Number(probability)])
      .filter(([, probability]) => Number.isFinite(probability)),
    first: drl?.first_goal || row?.first_goal || null,
  };
}

function analysisMostLikely(entries) {
  const read = entries.filter((entry) => Number.isFinite(entry.p));
  if (!read.length) return null;
  return read.reduce((best, entry) => (entry.p > best.p ? entry : best));
}

function analysisCallRows(values) {
  const rows = [];
  const outcome = analysisMostLikely([
    { label: 'Home win', p: values.p1 },
    { label: 'Draw', p: values.pX },
    { label: 'Away win', p: values.p2 },
  ]);
  rows.push(['1X2', outcome?.label || 'Unavailable', outcome ? pct(outcome.p) : '—']);

  const btts = analysisMostLikely([
    { label: 'Yes — both teams score', p: values.btts },
    { label: 'No — one side blank', p: Number.isFinite(values.btts) ? 1 - values.btts : null },
  ]);
  rows.push(['Both teams to score', btts?.label || 'Unavailable', btts ? pct(btts.p) : '—']);

  const goals = analysisMostLikely([
    { label: 'Over 2.5 goals', p: values.over25 },
    { label: 'Under 2.5 goals', p: Number.isFinite(values.over25) ? 1 - values.over25 : null },
  ]);
  rows.push(['Over / under 2.5', goals?.label || 'Unavailable', goals ? pct(goals.p) : '—']);

  const score = analysisMostLikely(
    values.top.map(([value, p]) => ({ label: value.replace('-', '–'), p })),
  );
  rows.push(['Correct score', score?.label || 'Unavailable', score ? pct(score.p) : '—']);

  const first = values.first;
  const firstPick = first
    ? analysisMostLikely([
        { label: 'Home side scores first', p: first.home },
        { label: 'Away side scores first', p: first.away },
        { label: 'No goal', p: first.none },
      ])
    : null;
  const firstLabel =
    firstPick && firstPick.label !== 'No goal' && Number.isFinite(first?.mean_minute)
      ? `${firstPick.label} · ${Math.round(first.mean_minute)}′ average`
      : firstPick?.label;
  rows.push(['First goal', firstLabel || 'Unavailable', firstPick ? pct(firstPick.p) : '—']);

  return rows;
}

/** A side's window when it actually holds results, otherwise null. */
function analysisTeamSide(analysis, key) {
  const side = analysis?.[key];
  const summary = side?.summary;
  return summary && summary.played ? { side, summary } : null;
}

/** W-D-L, goals and the market counts for both sides, from their own results. */
function analysisProfileTable(analysis, homeName, awayName) {
  const home = analysisTeamSide(analysis, 'home');
  const away = analysisTeamSide(analysis, 'away');
  if (!home || !away) return '';

  const h = home.summary;
  const a = away.summary;
  const homeVenue = home.side.home;
  const awayVenue = away.side.away;
  const count = (value, played) => `${value}/${played}`;

  const rows = [
    analysisRow(
      'Record (W–D–L)',
      `${h.w}–${h.d}–${h.l}`,
      `${a.w}–${a.d}–${a.l}`,
      analysisLeader(h.ppg, a.ppg, { tolerance: 0.15 }),
    ),
    analysisRow('Points per game', analysisNum(h.ppg), analysisNum(a.ppg)),
    analysisRow(
      'Goals for / game',
      analysisNum(h.gfpg),
      analysisNum(a.gfpg),
      analysisLeader(h.gfpg, a.gfpg),
    ),
    analysisRow(
      'Goals against / game',
      analysisNum(h.gapg),
      analysisNum(a.gapg),
      analysisLeader(h.gapg, a.gapg, { lower: true }),
    ),
    analysisRow(
      'Goals in their matches',
      analysisNum(h.avgGoals),
      analysisNum(a.avgGoals),
      analysisLeader(h.avgGoals, a.avgGoals),
    ),
    analysisRow(
      'Both teams scored',
      count(h.btts, h.played),
      count(a.btts, a.played),
      analysisLeader(h.btts, a.btts),
    ),
    analysisRow(
      'Over 2.5 goals',
      count(h.over25, h.played),
      count(a.over25, a.played),
      analysisLeader(h.over25, a.over25),
    ),
    analysisRow('Clean sheets', count(h.cs, h.played), count(a.cs, a.played)),
    analysisRow(
      'Failed to score',
      count(h.fts, h.played),
      count(a.fts, a.played),
      analysisLeader(h.fts, a.fts, { lower: true }),
    ),
    analysisRow(
      'Home / away record',
      homeVenue.played ? `${homeVenue.w}–${homeVenue.d}–${homeVenue.l}` : '–',
      awayVenue.played ? `${awayVenue.w}–${awayVenue.d}–${awayVenue.l}` : '–',
    ),
  ].join('');

  return `<h3 class="analysis-subhead">Team profile · last ${Math.max(h.played, a.played)} before kick-off</h3>
    <div class="cmp-table">${analysisHead('Per match', homeName, awayName)}${rows}</div>
    <div class="analysis-results">
      ${analysisResultsBlock(home.side.results, homeName)}
      ${analysisResultsBlock(away.side.results, awayName)}
    </div>
    <p class="section-note">${escapeHtml(
      analysis.source,
    )}. ${escapeHtml(homeName)}: ${h.played} matches. ${escapeHtml(
      awayName,
    )}: ${a.played} matches. A fixture both sides played is counted once in the combined goals figure. These are results, not model outputs; the venue row reads the home side's home games and the away side's away games.</p>`;
}

/** The most repeated scoreline in the head-to-head meetings, when one repeats. */
function analysisH2HScoreline(h2h) {
  if (!h2h?.meetings?.length) return null;
  const counts = new Map();
  for (const meeting of h2h.meetings) {
    const homeScore = analysisNumber(meeting.homeScore);
    const awayScore = analysisNumber(meeting.awayScore);
    if (homeScore === null || awayScore === null) continue;
    const score = `${homeScore}-${awayScore}`;
    counts.set(score, (counts.get(score) || 0) + 1);
  }
  let best = null;
  for (const [score, count] of counts) if (!best || count > best.count) best = { score, count };
  return best && best.count > 1 ? best : null;
}

/** What the results say about each market, as counts — never a probability. */
function analysisMarketEvidence(payload, data) {
  const analysis = payload.teamAnalysis;
  const local = analysisH2H(data || {});
  const stored = analysis?.h2h && Number(analysis.h2h.total) ? analysis.h2h : null;
  // The match view's own head-to-head list carries scorelines; the stored
  // summary is the fallback while that list is still loading.
  const h2h =
    local ||
    (stored
      ? {
          meetings: [],
          wins: stored.wins,
          draws: stored.draws,
          losses: stored.losses,
          total: stored.total,
          gf: null,
          ga: null,
          btts: null,
        }
      : null);
  const home = analysisTeamSide(analysis, 'home');
  const away = analysisTeamSide(analysis, 'away');
  const homeName = analysis?.side?.home || data?.match?.home || 'the home side';
  const awayName = analysis?.side?.away || data?.match?.away || 'the away side';
  const combinedGoals = analysis?.combined?.avgGoals;
  const evidence = {};

  if (home || away) {
    const record = (side, name, venueWord) => {
      const venue = side.side[venueWord === 'at home' ? 'home' : 'away'];
      const venueText = venue.played
        ? `, ${venue.w}W–${venue.d}D–${venue.l}L ${venueWord}`
        : '';
      return `${name} ${side.summary.w}W–${side.summary.d}D–${side.summary.l}L in their last ${side.summary.played}${venueText}`;
    };
    evidence['1X2'] = [
      home ? record(home, homeName, 'at home') : null,
      away ? record(away, awayName, 'away') : null,
      h2h
        ? `head-to-head ${h2h.wins}W–${h2h.draws}D–${h2h.losses}L in ${h2h.total} from ${
            home ? homeName : 'the home side'
          }'s side`
        : null,
    ]
      .filter(Boolean)
      .join('; ');
  }

  if (home && away) {
    evidence['Both teams to score'] = `Both scored in ${home.summary.btts} of ${homeName}'s ${home.summary.played} and ${away.summary.btts} of ${awayName}'s ${away.summary.played}${
      Number.isFinite(h2h?.btts) ? `; ${h2h.btts} of ${h2h.total} head-to-head` : ''
    }.`;
    evidence['Over / under 2.5'] = `Over 2.5 in ${home.summary.over25} of ${homeName}'s ${home.summary.played} and ${away.summary.over25} of ${awayName}'s ${away.summary.played}; the fixtures they played average ${
      Number.isFinite(combinedGoals) ? combinedGoals : '—'
    } goals`;
    evidence['Over / under 2.5'] +=
      Number.isFinite(h2h?.gf) && Number.isFinite(h2h?.ga)
        ? `, ${((h2h.gf + h2h.ga) / h2h.total).toFixed(1)} in head-to-head.`
        : '.';
  }

  if (h2h?.meetings?.length) {
    const mode = analysisH2HScoreline(h2h);
    const perMeeting = ((h2h.gf + h2h.ga) / h2h.total).toFixed(1);
    evidence['Correct score'] = mode
      ? `The most repeated head-to-head scoreline is ${mode.score.replace('-', '–')}, ${mode.count} of ${h2h.total}; the pair average ${perMeeting} goals per meeting.`
      : `${h2h.total} head-to-head meetings with no repeated scoreline; the pair average ${perMeeting} goals per meeting.`;
  }

  const firstGoal = analysis?.firstGoal;
  if (firstGoal) {
    const timing =
      firstGoal.timed >= 5
        ? `Across ${firstGoal.timed} stored matches for these two sides the first goal averages ${Math.round(
            firstGoal.meanMinute,
          )}′, ${firstGoal.before30} before 30′ and ${firstGoal.before15} before 15′.`
        : `Only ${firstGoal.timed} stored match${firstGoal.timed === 1 ? '' : 'es'} for these two sides carry a goal timeline, so their first-goal timing cannot be read from results.`;
    evidence['First goal'] =
      timing +
      (Number.isFinite(combinedGoals) ? ` Their fixtures average ${combinedGoals} goals.` : '');
  } else if (home && away) {
    evidence['First goal'] = `Their fixtures average ${
      Number.isFinite(combinedGoals) ? combinedGoals : '—'
    } goals, but no goal timeline is stored for either side, so the timing rests on the rollout alone.`;
  }

  return evidence;
}

function analysisPredictionBody(payload, data) {
  const values = analysisPredictionValues(payload);
  if (!values.row) return '<p class="section-note">No model row was returned for this match.</p>';

  const analysis = payload.teamAnalysis;
  const homeName = analysis?.side?.home || data?.match?.home || 'Home side';
  const awayName = analysis?.side?.away || data?.match?.away || 'Away side';
  const runs = Number(values.row.sims || 0);
  const version = payload.pipeline?.version || payload.modelVersion || 'unknown';
  const source = payload.live
    ? 'Computed live for this fixture, which has not been processed into the corpus yet: its prices come from the page and each side’s last five matches from the stored rows, scored with the stored artifact.'
    : 'Scored from the stored pre-match row by the served artifact.';
  const first = values.first;
  const firstDetail = first
    ? `<tr><td>Home side first</td><td class="num">${pct(first.home)}</td></tr>
        <tr><td>Away side first</td><td class="num">${pct(first.away)}</td></tr>
        <tr><td>No goal</td><td class="num">${pct(first.none)}</td></tr>
        <tr><td>First goal before 15′</td><td class="num">${pct(first.before15)}</td></tr>
        <tr><td>First goal before 30′</td><td class="num">${pct(first.before30)}</td></tr>
        <tr><td>Average first-goal minute</td><td class="num">${
          Number.isFinite(first.mean_minute) ? `${Math.round(first.mean_minute)}′` : '—'
        }</td></tr>`
    : '<tr><td>First goal</td><td class="num">Unavailable</td></tr>';

  const profile = analysisProfileTable(analysis, homeName, awayName);
  const missingProfile = analysis
    ? ''
    : `<p class="section-note">No pre-kick-off results are stored for these two sides, so the calls below rest on the model alone. Run <strong>Process</strong> for this date to build their form window.</p>`;
  const calls = analysisCallRows(values);
  const evidence = analysisMarketEvidence(payload, data);
  const reasons = calls
    .map(([market]) =>
      evidence[market]
        ? `<li><b>${escapeHtml(market)}</b> — ${escapeHtml(evidence[market])}</li>`
        : '',
    )
    .filter(Boolean)
    .join('');

  return `
    <p class="section-note">${source}${
      runs ? ` ${runs.toLocaleString()} rollouts of the deep RL policy` : ''
    }. Artifact <code>${escapeHtml(
      version,
    )}</code>. Every probability below is a model output from that rollout, never a bookmaker price; the counts beside them are what the two sides actually did.</p>
    ${profile || missingProfile}
    <h3 class="analysis-subhead">The five markets</h3>
    <table class="models-table">
      <thead><tr><th>Market</th><th>Model's call</th><th class="num">Probability</th></tr></thead>
      <tbody>${calls
        .map(
          ([market, call, probability]) =>
            `<tr><td>${escapeHtml(market)}</td><td><strong>${escapeHtml(
              call,
            )}</strong></td><td class="num">${probability}</td></tr>`,
        )
        .join('')}</tbody>
    </table>
    ${
      reasons
        ? `<h3 class="analysis-subhead">What the results say</h3><ul class="analysis-list">${reasons}</ul>`
        : ''
    }
    <details class="models-inputs">
      <summary>Every probability behind those calls</summary>
      <h4 class="models-heading">1X2</h4>
      <table class="models-table"><tbody>
        <tr><td>Home win</td><td class="num">${pct(values.p1)}</td></tr>
        <tr><td>Draw</td><td class="num">${pct(values.pX)}</td></tr>
        <tr><td>Away win</td><td class="num">${pct(values.p2)}</td></tr>
      </tbody></table>
      <h4 class="models-heading">Goals</h4>
      <table class="models-table"><tbody>
        <tr><td>Over 2.5</td><td class="num">${pct(values.over25)}</td></tr>
        <tr><td>Under 2.5</td><td class="num">${pct(
          Number.isFinite(values.over25) ? 1 - values.over25 : null,
        )}</td></tr>
        <tr><td>Both teams to score — yes</td><td class="num">${pct(values.btts)}</td></tr>
        <tr><td>Both teams to score — no</td><td class="num">${pct(
          Number.isFinite(values.btts) ? 1 - values.btts : null,
        )}</td></tr>
      </tbody></table>
      <h4 class="models-heading">Correct score</h4>
      ${
        values.top.length
          ? `<table class="models-table"><tbody>${values.top
              .map(
                ([score, probability]) =>
                  `<tr><td>${escapeHtml(score.replace('-', '–'))}</td><td class="num">${pct(
                    probability,
                  )}</td></tr>`,
              )
              .join('')}</tbody></table>`
          : '<p class="section-note">No scoreline distribution was stored for this match.</p>'
      }
      <h4 class="models-heading">First goal</h4>
      <table class="models-table"><tbody>${firstDetail}</tbody></table>
      ${
        first?.buckets?.length
          ? `<h4 class="models-heading">First goal by 15-minute window</h4>
            <table class="models-table"><tbody>${first.buckets
              .map(
                (bucket) =>
                  `<tr><td>${escapeHtml(bucket.label)}</td><td class="num">${pct(
                    Number(bucket.share),
                  )}</td></tr>`,
              )
              .join('')}</tbody></table>`
          : ''
      }
    </details>`;
}

async function loadAnalysisPanel() {
  const panel = document.getElementById('analysis-panel');
  const body = panel?.querySelector('[data-analysis-body]');
  if (!panel || !body || panel.dataset.loaded === '1') return;
  const url = panel.dataset.url;
  const date = panel.dataset.date;
  if (!url || !/^\d{4}-\d{2}-\d{2}$/.test(date || '')) {
    body.innerHTML =
      '<p class="section-note">No match key is available for this fixture, so the model cannot be asked for a prediction.</p>';
    return;
  }
  panel.dataset.loaded = '1';
  const sh = panel.dataset.sh;

  try {
    const response = await fetch(
      `/api/prediction?url=${encodeURIComponent(url)}&date=${encodeURIComponent(date)}${
        sh ? `&sh=${encodeURIComponent(sh)}` : ''
      }`,
      { headers: { accept: 'application/json' } },
    );
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const payload = await response.json();
    if (panel !== document.getElementById('analysis-panel')) return;

    const rows = Array.isArray(payload.predictions) ? payload.predictions : [];
    if (!rows.length) {
      body.innerHTML = `<p class="section-note">No stored pre-match state for this match, so no model can score it. Run <strong>Process</strong> for ${escapeHtml(
        date,
      )} to rebuild its features, then retrain the stack.</p>`;
      return;
    }
    body.innerHTML = analysisPredictionBody(payload, state.detail.data);
  } catch (error) {
    if (panel !== document.getElementById('analysis-panel')) return;
    body.innerHTML = `<p class="section-note">Model prediction unavailable (${escapeHtml(
      error.message,
    )}).</p>`;
  }
}

/* ---------- simulation prediction, shown as soon as a match opens ---------- */

const SIM_OUTCOME_TEXT = { home: 'Home win', draw: 'Draw', away: 'Away win' };

function simPct(value, digits = 1) {
  return Number.isFinite(value) ? `${(value * 100).toFixed(digits)}%` : '—';
}

/** The markets that were fed in, in one sentence, plus the tilt they applied. */
function simMarketText(run) {
  const market = run?.market;
  if (!market) return '';
  if (!market.available) {
    return market.reason ? ` Odds were not fed in: ${market.reason}.` : '';
  }
  const p = market.probabilities || {};
  const parts = [
    `1X2 ${simPct(p.home)} / ${simPct(p.draw)} / ${simPct(p.away)}`,
    `both to score ${simPct(p.btts)}`,
  ];
  if (Number.isFinite(p.over?.[2.5])) parts.push(`over 2.5 ${simPct(p.over[2.5])}`);
  const tilt = market.tilt?.multipliers;
  const tiltText = tilt
    ? `; the engine was tilted ${tilt.home.toFixed(2)}× / ${tilt.away.toFixed(2)}× toward those scoring rates`
    : '';
  const missing = market.missing?.length ? ` No ${market.missing.join(', ')} board came back.` : '';
  return ` Market fed in with the margin removed: ${parts.join(', ')}${tiltText}. Corners and cards are not quoted on this source.${missing}`;
}

function simPredictionTiles(run) {
  const markets = run.markets || {};
  const top = run.top?.consensus || [];
  const marketOutcome = (run.outcomes || [])
    .map((row) => simPct(row.marketP, 0))
    .join('/');
  const hasMarket = (run.outcomes || []).some((row) => Number.isFinite(row.marketP));
  const tiles = [
    {
      title: 'Result (1X2)',
      pick: run.pick.label,
      p: run.pick.p,
      detail: [
        (run.outcomes || [])
          .map((row) => `${SIM_OUTCOME_TEXT[row.key] || row.key} ${simPct(row.consensusP, 0)}`)
          .join(' · '),
        hasMarket ? `market ${marketOutcome}` : '',
      ]
        .filter(Boolean)
        .join(' · '),
    },
    markets.btts && {
      title: 'Both teams to score',
      pick: markets.btts.label,
      p: markets.btts.p,
      detail: `yes ${simPct(markets.btts.yes, 0)} · no ${simPct(markets.btts.no, 0)} · replays ${simPct(markets.btts.sim, 0)}${
        Number.isFinite(markets.btts.marketYes) ? ` · market ${simPct(markets.btts.marketYes, 0)}` : ''
      }`,
    },
    markets.ou25 && {
      title: 'Total goals 2.5',
      pick: markets.ou25.label,
      p: markets.ou25.p,
      detail: `over ${simPct(markets.ou25.yes, 0)} · under ${simPct(markets.ou25.no, 0)} · ${Number(run.meanGoals).toFixed(2)} per replay${
        Number.isFinite(markets.ou25.marketYes) ? ` · market ${simPct(markets.ou25.marketYes, 0)}` : ''
      }`,
    },
    markets.corners && {
      title: `Total corners ${markets.corners.line}`,
      pick: markets.corners.label,
      p: markets.corners.p,
      detail: `over ${simPct(markets.corners.over, 0)} · under ${simPct(markets.corners.under, 0)} · ${markets.corners.mean.toFixed(1)} per replay`,
    },
    markets.cards && {
      title: `Total cards ${markets.cards.line}`,
      pick: markets.cards.label,
      p: markets.cards.p,
      detail: `over ${simPct(markets.cards.over, 0)} · under ${simPct(markets.cards.under, 0)} · ${markets.cards.mean.toFixed(1)} per replay`,
    },
    top.length && {
      title: 'Correct score, top 3',
      pick: top.map((row) => row.score).join(' · '),
      p: top[0].consensus,
      detail: `best ${top[0].score} at ${simPct(top[0].consensus)} pooled · ${simPct(top[0].share, 0)} of replays`,
    },
  ].filter(Boolean);

  return `<div class="sim-pred-grid">${tiles
    .map(
      (tile) => `<div class="sim-pred">
        <span>${escapeHtml(tile.title)}</span>
        <b>${escapeHtml(tile.pick)}</b>
        <em>${simPct(tile.p)}</em>
        <small>${escapeHtml(tile.detail)}</small></div>`,
    )
    .join('')}</div>`;
}

function simPredictionCard() {
  return `
    <section class="detail-section sim-pred-detail" id="detail-sim-pred">
      <div class="section-head">
        <h2>Simulation prediction</h2>
        <span class="section-sub" id="detail-sim-meta">Replaying this fixture</span>
      </div>
      <div id="detail-sim-body"><p class="section-note">Playing full matches off-screen, then reading the 1X2, both teams to score, the 2.5-goal line, corners, cards and the top three scorelines…</p></div>
    </section>`;
}

function paintDetailSimPrediction() {
  const body = document.getElementById('detail-sim-body');
  const meta = document.getElementById('detail-sim-meta');
  if (!body) return;
  const run = state.detail.simPrediction;
  if (!run) return;
  if (run.error) {
    body.innerHTML = `<p class="section-note">No simulation prediction for this fixture — ${escapeHtml(run.error)}</p>`;
    if (meta) meta.textContent = 'Unavailable';
    return;
  }
  if (!run.data) {
    body.innerHTML =
      '<p class="section-note">Playing full matches off-screen, then reading the 1X2, both teams to score, the 2.5-goal line, corners, cards and the top three scorelines…</p>';
    if (meta) meta.textContent = 'Simulating…';
    return;
  }
  const data = run.data;
  const feed = data.feed;
  const feedText = !feed
    ? ''
    : feed.live
      ? ' Inputs were fetched from StatsHub for this run, not read from the stored database.'
      : ` StatsHub did not supply fresh data, so the stored record was used${feed.reason ? ` (${feed.reason})` : ''}.`;
  // How precise this estimate is, and how to replay it: the two things that make
  // a number checkable instead of a fresh sample every time.
  const leader = (data.outcomes || []).find((row) => row.key === data.pick.outcome);
  const band =
    leader && Number.isFinite(leader.moE)
      ? ` (the replays gave ${simPct(leader.p)} ± ${(leader.moE * 100).toFixed(1)} at 95%)`
      : '';
  const settledText =
    Number.isFinite(data.settledAt) && data.settledAt < data.runs
      ? ` The pick and top three have not changed since replay ${data.settledAt}.`
      : '';
  const seedText = data.feed?.seed
    ? ` Seed ${data.feed.seed}: the same inputs replay these same ${data.runs} matches.`
    : '';
  body.innerHTML = `${simPredictionTiles(data)}
    <p class="section-note">${escapeHtml(data.pick.label)} — ${simPct(data.pick.p)} pooled${band}. ${data.runs} replays, ${Number(data.meanGoals).toFixed(2)} goals per replay; ${
      data.stopReason === 'budget'
        ? 'the budget ran out before the answer settled.'
        : 'the answer stopped moving and the engine stopped there.'
    }${settledText} The top three are pooled from the simulation, an independent goal model and the earlier checks — never ranked by how often a score came up.${simMarketText(data)}${feedText}${seedText}</p>`;
  if (meta) meta.textContent = `${data.runs} replays · engine-chosen`;
}

async function loadDetailSimPrediction(data) {
  const match = data?.match;
  const key = match?.url ? `${match.date}|${match.url}` : '';
  if (!document.getElementById('detail-sim-body')) return;
  if (!key || !match.home || !match.away) {
    state.detail.simPrediction = { key: '', data: null, error: 'this match has no key to replay.' };
    paintDetailSimPrediction();
    return;
  }
  const current = state.detail.simPrediction;
  if (current && current.key === key) {
    paintDetailSimPrediction();
    return;
  }

  const token = (state.detail.simToken = (state.detail.simToken || 0) + 1);
  state.detail.simPrediction = { key, data: null, error: null };
  paintDetailSimPrediction();

  try {
    const response = await fetch('/api/match/sim/adaptive', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        home: match.home,
        away: match.away,
        // The StatsHub event this match is on, when the page knows it: the run
        // is fed from that event fetched now, not from the stored record.
        statshubId: state.detail.statshubId || null,
        fixture: {
          home: match.home,
          away: match.away,
          date: match.date || '',
          time: match.time || '',
          league: match.league || '',
          key,
        },
      }),
    });
    const payload = await response.json().catch(() => null);
    if (token !== state.detail.simToken) return;
    if (!response.ok) throw new Error(payload?.error || `HTTP ${response.status}`);
    state.detail.simPrediction = { key, data: payload, error: null };
  } catch (error) {
    if (token !== state.detail.simToken) return;
    state.detail.simPrediction = { key, data: null, error: error.message || 'the simulation failed.' };
  }
  paintDetailSimPrediction();
}

function detailTabPanel(data) {
  switch (state.detail.tab) {
    case 'analysis':
      return `${detailAnalysisTab(data)}${analysisPredictionPanel(data)}`;
    case 'report':
      return detailReportTab(data);
    case 'players':
      return detailPlayersTab(data);
    case 'teams':
      return detailTeamsTab(data);
    case 'lineups':
      return detailLineupsTab(data);
    case 'heatmaps':
      return detailHeatmapsTab(data);
    case 'h2h':
      return `${detailH2H(data)}${detailStandings(data)}`;
    case 'odds':
      return detailOdds(data);
    case 'models':
      return detailModelsTab(data);
    default:
      return `${detailMatchTab(data)}${labReadPanel(data)}`;
  }
}

/** The UTC offset BetExplorer used for this fixture, measured against StatsHub's timestamp. */
function detailOffsetMinutes(data) {
  const sh = data.statshub;
  const match = data.match;
  if (!sh?.kickoff || !match?.date || !match?.time) return 60;
  const [year, month, day] = match.date.split('-').map(Number);
  const [hour, minute] = match.time.split(':').map(Number);
  if (!year || !Number.isFinite(hour) || !Number.isFinite(minute)) return 60;
  const localEpoch = Date.UTC(year, month - 1, day, hour, minute) / 1000;
  return Math.round((localEpoch - sh.kickoff) / 900) * 15;
}

function renderDetail(data) {
  state.detail.data = data;
  state.detail.offsetMinutes = detailOffsetMinutes(data);
  const match = data.match;

  detailTitleEl.textContent = match.league || state.detail.league || 'Match details';
  detailExternalLink.href = match.url || state.detail.url;
  document.title = `${match.home} vs ${match.away} · Football`;

  detailBodyEl.innerHTML = [
    detailHero(data),
    simPredictionCard(),
    detailTabs(data),
    detailTabPanel(data),
    detailSourceNote(data),
  ].join('');
  loadDetailSimPrediction(data);
  if (state.detail.tab === 'models') loadModelPanel();
  if (state.detail.tab === 'analysis') loadAnalysisPanel();
  if (state.detail.tab === 'match') loadLabRead();
}

/** States plainly which upstream sources are missing from this render, and why. */
function detailSourceNote(data) {
  const names = {
    betexplorer: 'BetExplorer match page',
    statshub: 'StatsHub (line-ups, availability, team form)',
    prematch: 'pre-match odds board',
    soccerway: 'Soccerway feeds',
  };
  const missing = Object.entries(data.sources || {})
    .filter(([, source]) => source && source.status !== 'ok' && source.status !== 'none')
    .map(([key, source]) => `${names[key] || key}: ${sourceStatusText(source.status)}`);

  if (!missing.length) return '';
  return `
    <section class="detail-section detail-sources">
      <p class="section-note">Not in this view — ${escapeHtml(missing.join('; '))}.</p>
    </section>`;
}

/**
 * Drawn from the fixture row before the API answers, so opening a match never
 * shows an empty panel while upstream sources are contacted.
 */
function detailProvisional(seed) {
  if (!seed?.home || !seed?.away) return detailSkeleton();
  const hasScore = seed.homeScore !== '' && seed.homeScore !== null && seed.homeScore !== undefined;
  const score = hasScore ? `${escapeHtml(String(seed.homeScore))}:${escapeHtml(String(seed.awayScore))}` : 'vs';
  const pill =
    seed.status === 'FIN'
      ? '<span class="hero-pill">FIN</span>'
      : seed.status === 'LIVE'
        ? '<span class="hero-pill live">LIVE</span>'
        : '';
  const dateLine = [seed.league, seed.time].filter(Boolean).join(' · ');

  return `
    <section class="match-hero">
      <div class="hero-date">${escapeHtml(dateLine)}${pill}</div>
      <div class="hero-top">
        <div class="hero-team">
          ${heroLogoMarkup(seed.homeLogo)}
          <div class="hero-name">${escapeHtml(seed.home)}</div>
        </div>
        <div class="hero-center">
          <div class="hero-score">${score}</div>
        </div>
        <div class="hero-team away">
          ${heroLogoMarkup(seed.awayLogo)}
          <div class="hero-name">${escapeHtml(seed.away)}</div>
        </div>
      </div>
    </section>
    <section class="detail-section">
      <p class="section-note">Loading match report, odds and stats…</p>
    </section>`;
}

function scheduleDetailRetry(market) {
  const detail = state.detail;
  if (detail.retryTimer || detail.retries >= 3) return;
  const attempt = detail.retries;
  detail.retries += 1;
  detail.retryTimer = window.setTimeout(() => {
    detail.retryTimer = null;
    if (!detail.open) return;
    loadDetail(market, { force: true, upgrade: true });
  }, 1200 * (attempt + 1));
}

function updateMarketTabState(market) {
  detailBodyEl.querySelectorAll('.market-tab').forEach((tab) => {
    const active = tab.dataset.market === market;
    tab.classList.toggle('is-active', active);
    tab.setAttribute('aria-pressed', String(active));
  });
}

async function loadDetail(market, options = {}) {
  const { force = false } = options;
  const detail = state.detail;
  if (!detail.open) return;

  detail.market = market;
  detail.oddsError = null;
  updateMarketTabState(market);

  const cacheKey = `${detail.url}|${market}`;
  const cached = state.matchCache.get(cacheKey);
  const isFresh = cached && Date.now() - cached.timestamp < 60 * 1000;

  if (cached && isFresh && !force) {
    detail.oddsLoading = false;
    const scrollY = window.scrollY;
    renderDetail(cached.data);
    requestAnimationFrame(() => window.scrollTo(0, scrollY));
    return;
  }

  detail.oddsLoading = true;
  // The seeded provisional hero is already a defined state; only fall back to
  // the skeleton when there is nothing at all to show yet.
  if (!detail.data && !detail.seed) {
    detailBodyEl.innerHTML = detailSkeleton();
  } else if (detail.data) {
    detailBodyEl.querySelector('#odds-section')?.classList.add('is-loading');
  }

  const requestId = ++detail.requestId;

  try {
    const shQuery = detail.statshubId ? `&sh=${encodeURIComponent(detail.statshubId)}` : '';
    const full = options.upgrade ? '&full=1' : '';
    const response = await fetch(
      `/api/match?url=${encodeURIComponent(detail.url)}&market=${encodeURIComponent(
        market,
      )}${shQuery}${full}`,
      { headers: { Accept: 'application/json' } },
    );
    const payload = await response.json().catch(() => null);

    if (!response.ok) {
      throw new Error(payload?.error || `Request failed with status ${response.status}.`);
    }
    if (!detail.open || requestId !== detail.requestId) return;

    detail.oddsLoading = false;
    state.matchCache.set(cacheKey, { data: payload, timestamp: Date.now() });
    const scrollY = window.scrollY;
    renderDetail(payload);
    requestAnimationFrame(() => window.scrollTo(0, scrollY));

    // One silent upgrade fetch once the sources that missed the budget warm up.
    const incomplete = Object.values(payload.sources || {}).some(
      (source) => source.status === 'pending' || source.status === 'error',
    );
    if (incomplete) scheduleDetailRetry(market);
  } catch (error) {
    if (!detail.open || requestId !== detail.requestId) return;
    detail.oddsLoading = false;

    if (detail.data) {
      detail.oddsError = error.message || 'Please try again.';
      const scrollY = window.scrollY;
      renderDetail(detail.data);
      requestAnimationFrame(() => window.scrollTo(0, scrollY));
    } else {
      detailBodyEl.innerHTML = detailError(
        error.message || 'Please check your connection and try again.',
      );
    }
  }
}

function openDetail(matchUrl, leagueName, statshubId, seed = null) {
  if (!matchUrl) return;
  if (state.calendarOpen) closeCalendar();

  const detail = state.detail;
  if (detail.retryTimer) {
    clearTimeout(detail.retryTimer);
    detail.retryTimer = null;
  }
  detail.open = true;
  detail.url = matchUrl;
  detail.league = leagueName || '';
  detail.statshubId = statshubId || null;
  detail.seed = seed;
  detail.retries = 0;
  detail.market = '1x2';
  detail.tab = 'match';
  detail.matrixSide = 'home';
  detail.matrixStat = 'shots';
  detail.matrixRange = 20;
  detail.matrixVenue = 'both';
  detail.matrixAll = false;
  detail.lineupStat = { home: 'fouls', away: 'wasFouled' };
  detail.heatSide = 'all';
  detail.heatAll = false;
  detail.data = null;
  detail.oddsLoading = true;
  detail.oddsError = null;
  detail.line = null;
  detail.h2hExpanded = false;
  detail.standingsExpanded = false;
  detail.returnScroll = window.scrollY || 0;
  detail.requestId += 1;
  detail.simPrediction = null;
  detail.simToken = (detail.simToken || 0) + 1;

  listViewEl.hidden = true;
  detailViewEl.hidden = false;
  document.body.classList.add('detail-open');
  detailTitleEl.textContent = leagueName || 'Match details';
  detailExternalLink.href = matchUrl;
  detailBodyEl.innerHTML = detailProvisional(seed);

  const url = new URL(window.location.href);
  url.searchParams.set('date', state.date);
  url.searchParams.set('match', matchUrl);
  if (detail.statshubId) url.searchParams.set('sh', detail.statshubId);
  else url.searchParams.delete('sh');
  window.history.replaceState(null, '', url.toString());
  window.scrollTo(0, 0);

  loadDetail('1x2', { force: true });
}

function closeDetail() {
  const detail = state.detail;
  if (!detail.open) return;

  if (detail.retryTimer) {
    clearTimeout(detail.retryTimer);
    detail.retryTimer = null;
  }
  detail.open = false;
  detail.requestId += 1;
  detailBodyEl.innerHTML = '';
  detailViewEl.hidden = true;
  listViewEl.hidden = false;
  document.body.classList.remove('detail-open');

  const url = new URL(window.location.href);
  url.searchParams.set('date', state.date);
  url.searchParams.delete('match');
  url.searchParams.delete('sh');
  window.history.replaceState(null, '', url.toString());

  updateDateControls();
  requestAnimationFrame(() => window.scrollTo(0, detail.returnScroll || 0));
}

/* ---------- events ---------- */

prevBtn.addEventListener('click', () => setDate(addDays(state.date, -1)));
nextBtn.addEventListener('click', () => setDate(addDays(state.date, 1)));

dateBtn.addEventListener('click', () => {
  if (state.calendarOpen) {
    closeCalendar();
  } else {
    openCalendar();
  }
});

calPrevBtn.addEventListener('click', () => shiftMonth(-1));
calNextBtn.addEventListener('click', () => shiftMonth(1));

calTodayBtn.addEventListener('click', () => {
  closeCalendar();
  setDate(todayKey());
});

calGridEl.addEventListener('click', (event) => {
  const dayButton = event.target.closest('.cal-day');
  if (!dayButton) return;
  closeCalendar();
  setDate(dayButton.dataset.date);
});

document.addEventListener('click', (event) => {
  if (!state.calendarOpen) return;
  if (calendarEl.contains(event.target) || dateBtn.contains(event.target)) return;
  closeCalendar();
});

document.addEventListener('keydown', (event) => {
  if (state.detail.open) {
    if (event.key === 'Escape') closeDetail();
    return;
  }
  if (event.key === 'Escape' && state.calendarOpen) {
    closeCalendar();
    dateBtn.focus();
    return;
  }
  if (state.calendarOpen) return;
  if (event.target instanceof Element && event.target.closest('input, textarea, select')) return;
  if (event.key === 'ArrowLeft') setDate(addDays(state.date, -1));
  if (event.key === 'ArrowRight') setDate(addDays(state.date, 1));
});

fixturesEl.addEventListener('click', (event) => {
  const matchLink = event.target.closest('.match[data-match-url]');
  if (matchLink && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) {
    if (!matchLink.dataset.matchUrl) return;
    // A fixture on the board opens its match page — hero, then the tab bar
    // (Match, Analysis, Report, Players, Teams, Line-ups, Heatmaps, H2H, Odds,
    // Prediction). The live simulation stays on its own Match tab.
    event.preventDefault();
    try {
      openDetail(matchLink.dataset.matchUrl, matchLink.dataset.league, matchLink.dataset.shId);
    } catch (error) {
      console.error('Could not open match details in place, navigating instead.', error);
      window.location.assign(matchLink.href);
    }
    return;
  }

  const action = event.target.closest('[data-action]')?.dataset.action;
  if (action === 'retry') {
    setDate(state.date, { updateUrl: false });
  }
  if (action === 'today') {
    setDate(todayKey());
  }

  const leagueHead = event.target.closest('.league-head');
  if (leagueHead) {
    const league = leagueHead.closest('.league');
    const collapsed = league.classList.toggle('is-collapsed');
    leagueHead.setAttribute('aria-expanded', String(!collapsed));
    if (collapsed) state.collapsed.add(league.dataset.key);
    else state.collapsed.delete(league.dataset.key);
  }
});

detailBackBtn.addEventListener('click', closeDetail);

detailBodyEl.addEventListener('click', (event) => {
  const sectionTab = event.target.closest('[data-tab]');
  if (sectionTab) {
    state.detail.tab = sectionTab.dataset.tab;
    if (state.detail.data) {
      const scrollY = window.scrollY;
      renderDetail(state.detail.data);
      requestAnimationFrame(() => window.scrollTo(0, scrollY));
    }
    return;
  }

  const matrixSide = event.target.closest('[data-matrix-side]');
  if (matrixSide) {
    state.detail.matrixSide = matrixSide.dataset.matrixSide;
    if (state.detail.data) {
      const scrollY = window.scrollY;
      renderDetail(state.detail.data);
      requestAnimationFrame(() => window.scrollTo(0, scrollY));
    }
    return;
  }

  const matrixVenue = event.target.closest('[data-matrix-venue]');
  if (matrixVenue) {
    state.detail.matrixVenue = matrixVenue.dataset.matrixVenue;
    if (state.detail.data) {
      const scrollY = window.scrollY;
      renderDetail(state.detail.data);
      requestAnimationFrame(() => window.scrollTo(0, scrollY));
    }
    return;
  }

  const heatSide = event.target.closest('[data-heat-side]');
  if (heatSide) {
    state.detail.heatSide = heatSide.dataset.heatSide;
    if (state.detail.data) {
      const scrollY = window.scrollY;
      renderDetail(state.detail.data);
      requestAnimationFrame(() => window.scrollTo(0, scrollY));
    }
    return;
  }

  const reportStage = event.target.closest('[data-report-stage]');
  if (reportStage) {
    state.detail.reportStage = reportStage.dataset.reportStage;
    if (state.detail.data) {
      const scrollY = window.scrollY;
      renderDetail(state.detail.data);
      requestAnimationFrame(() => window.scrollTo(0, scrollY));
    }
    return;
  }

  const commentFilter = event.target.closest('[data-comment-filter]');
  if (commentFilter) {
    state.detail.commentFilter = commentFilter.dataset.commentFilter;
    state.detail.commentsAll = false;
    if (state.detail.data) {
      const scrollY = window.scrollY;
      renderDetail(state.detail.data);
      requestAnimationFrame(() => window.scrollTo(0, scrollY));
    }
    return;
  }

  const marketTab = event.target.closest('[data-market]');
  if (marketTab) {
    loadDetail(marketTab.dataset.market);
    return;
  }

  const line = event.target.closest('[data-line]');
  if (line) {
    state.detail.line = line.dataset.line;
    if (state.detail.data) renderDetail(state.detail.data);
    return;
  }

  const action = event.target.closest('[data-action]')?.dataset.action;
  if (!action) return;

  if (action === 'h2h-all' && state.detail.data) {
    state.detail.h2hExpanded = !state.detail.h2hExpanded;
    renderDetail(state.detail.data);
  }
  if (action === 'standings-all' && state.detail.data) {
    state.detail.standingsExpanded = !state.detail.standingsExpanded;
    renderDetail(state.detail.data);
  }
  if (action === 'matrix-all' && state.detail.data) {
    state.detail.matrixAll = !state.detail.matrixAll;
    const scrollY = window.scrollY;
    renderDetail(state.detail.data);
    requestAnimationFrame(() => window.scrollTo(0, scrollY));
  }
  if (action === 'comments-all' && state.detail.data) {
    state.detail.commentsAll = !state.detail.commentsAll;
    const scrollY = window.scrollY;
    renderDetail(state.detail.data);
    requestAnimationFrame(() => window.scrollTo(0, scrollY));
  }
  if (action === 'heat-all' && state.detail.data) {
    state.detail.heatAll = !state.detail.heatAll;
    const scrollY = window.scrollY;
    renderDetail(state.detail.data);
    requestAnimationFrame(() => window.scrollTo(0, scrollY));
  }
  if (action === 'detail-retry' || action === 'odds-retry') {
    loadDetail(state.detail.market, { force: true });
  }
});

detailBodyEl.addEventListener('change', (event) => {
  const lineupStatSelect = event.target.closest('[data-lineup-stat]');
  if (lineupStatSelect) {
    state.detail.lineupStat[lineupStatSelect.dataset.lineupStat] = lineupStatSelect.value;
    if (state.detail.data) {
      const scrollY = window.scrollY;
      renderDetail(state.detail.data);
      requestAnimationFrame(() => window.scrollTo(0, scrollY));
    }
    return;
  }

  const statSelect = event.target.closest('[data-matrix-stat]');
  if (statSelect) {
    state.detail.matrixStat = statSelect.value;
    state.detail.matrixAll = false;
    if (state.detail.data) {
      const scrollY = window.scrollY;
      renderDetail(state.detail.data);
      requestAnimationFrame(() => window.scrollTo(0, scrollY));
    }
    return;
  }

  const rangeSelect = event.target.closest('[data-matrix-range]');
  if (rangeSelect) {
    state.detail.matrixRange = Number(rangeSelect.value) || 10;
    if (state.detail.data) {
      const scrollY = window.scrollY;
      renderDetail(state.detail.data);
      requestAnimationFrame(() => window.scrollTo(0, scrollY));
    }
  }
});

function hideBrokenImage(event) {
  if (event.target instanceof HTMLImageElement) {
    event.target.style.visibility = 'hidden';
  }
}

fixturesEl.addEventListener('error', hideBrokenImage, true);
detailBodyEl.addEventListener('error', hideBrokenImage, true);

/* ---------- boot ---------- */

const params = new URLSearchParams(window.location.search);
const requested = params.get('date');
const initialDate = /^\d{4}-\d{2}-\d{2}$/.test(requested || '') ? requested : todayKey();

setDate(initialDate, { updateUrl: false });

const initialMatch = params.get('match');
if (initialMatch) {
  openDetail(initialMatch, '', params.get('sh'));
}

/* ---------- model prediction tab ---------- */

function pct(value) {
  return Number.isFinite(value) ? `${(value * 100).toFixed(1)}%` : '—';
}

function signedPoints(value) {
  if (!Number.isFinite(value)) return '—';
  const points = value * 100;
  return `${points >= 0 ? '+' : ''}${points.toFixed(1)}`;
}

function signedLoss(value) {
  if (!Number.isFinite(value)) return '—';
  return `${value >= 0 ? '+' : ''}${value.toFixed(5)}`;
}

function modelRunStamp(row) {
  const run = row.created_at ? new Date(row.created_at) : null;
  const stamp = run && !Number.isNaN(run.getTime())
    ? run.toISOString().replace('T', ' ').slice(0, 16) + 'Z'
    : 'unknown';
  if (row.final) {
    return `${Number(row.sims || 0).toLocaleString()} deep-RL rollouts per match · learned environment + self-play policy · run ${stamp}`;
  }
  return `trained on ${Number(row.trained_rows).toLocaleString()} matches before ${escapeHtml(
    row.trained_until,
  )} · run ${stamp}`;
}

function goalsScoreBlock(row, payload) {
  if (!row || !Number.isFinite(row.p_over25)) return '';
  let top = [];
  try {
    top = JSON.parse(row.score_top || '[]');
  } catch (error) {
    top = [];
  }
  const pct = (value) => `${(value * 100).toFixed(1)}%`;
  const market = payload.goalsMarket;
  const over = market?.over25;
  const bts = market?.btts;
  const side = (board, index) =>
    board && Number.isFinite(board.probs?.[index])
      ? `${pct(board.probs[index])} · ${Number(board.prices[index]).toFixed(2)}`
      : 'not stored';
  return `
    <h3 class="models-heading">Goals &amp; correct score</h3>
          <p class="section-note">Deep RL rollout probabilities for Over/Under 2.5, both teams to score and the correct score. Book prices are context only.</p>
    <table class="models-table">
      <thead><tr><th>MARKET</th><th>OUR MODEL</th><th>BOOK · IMPLIED</th></tr></thead>
      <tbody>
        <tr><td>Over 2.5</td><td>${pct(row.p_over25)}</td><td>${side(over, 0)}</td></tr>
        <tr><td>Under 2.5</td><td>${pct(1 - row.p_over25)}</td><td>${side(over, 1)}</td></tr>
        <tr><td>BTTS yes</td><td>${Number.isFinite(row.p_btts) ? pct(row.p_btts) : '—'}</td><td>${side(bts, 0)}</td></tr>
        <tr><td>BTTS no</td><td>${Number.isFinite(row.p_btts) ? pct(1 - row.p_btts) : '—'}</td><td>${side(bts, 1)}</td></tr>
      </tbody>
    </table>
    ${top.length ? `<p class="section-note">Top scores: ${top.map(([score, p]) => `${escapeHtml(String(score))} ${pct(Number(p))}`).join(' · ')}</p>` : ''}
  `;
}

function modelProbabilityTable(row) {
  const hasMarket = Number.isFinite(row.market1);
  const cell = (modelP, marketP) =>
    `<td class="num">${pct(modelP)}</td>${
      hasMarket ? `<td class="num">${pct(marketP)}</td><td class="num">${signedPoints(modelP - marketP)}</td>` : ''
    }`;

  return `
      <p class="models-run">${modelRunStamp(row)}</p>
      <table class="models-table">
        <thead>
          <tr>
            <th>Outcome</th><th class="num">Model</th>
            ${hasMarket ? '<th class="num">Close</th><th class="num">Diff (pts)</th>' : ''}
          </tr>
        </thead>
        <tbody>
          <tr><td>Home win</td>${cell(row.p1, row.market1)}</tr>
          <tr><td>Draw</td>${cell(row.pX, row.marketX)}</tr>
          <tr><td>Away win</td>${cell(row.p2, row.market2)}</tr>
        </tbody>
      </table>
      ${
        row.inputs_known < 0.9
          ? `<p class="section-note models-caveat">Only ${Math.round(
              (row.inputs_known || 0) * 100,
            )}% of this match's pre-match inputs were stored${
              row.inputs_known === 0
                ? ' — the corpus holds no prior match history for these teams, so this is the training base rate, not information about the fixture'
                : ''
            }.</p>`
          : ''
      }`;
}

function modelStackNote(stack) {
  if (!stack?.m1 || !stack?.drl) return '';
  const { m1, drl } = stack;
  const confidence = drl.confidence || {};
  const first = drl.first_goal || {};
  const policy = drl.policy || {};
  const environment = drl.environment || {};
  const triple = (row) =>
    `home win ${pct(row.p1)} · draw ${pct(row.pX)} · away win ${pct(row.p2)}`;
  const buckets = (entries, empty = '—') =>
    (entries || []).map((entry) => `${escapeHtml(entry.label)} ${pct(entry.share)}`).join(' · ') || empty;
  const actions = (policy.actions || [])
    .map((action) => `${escapeHtml(action.label)} ${pct(action.share)}`)
    .join(' · ');
  return `
      <div class="models-verdict">
        <h3 class="models-heading">The two models behind this number</h3>
        <table class="models-table">
          <thead><tr><th>Model</th><th>What it produced</th></tr></thead>
          <tbody>
            <tr><td>Model 1 — Pre-match</td><td>expected goals ${Number(m1.lambda_home || 0).toFixed(2)} / ${Number(m1.lambda_away || 0).toFixed(2)} · ${triple(m1)} · over 2.5 ${pct(m1.p_over25)} · BTTS ${pct(m1.p_btts)}</td></tr>
            <tr><td>Deep RL — match-playing policy <span class="model-status active">served</span></td><td>${Number(drl.runs || 0).toLocaleString()} rollouts · ${triple(drl)} · expected goals ${Number(drl.lambdaHome || 0).toFixed(2)} / ${Number(drl.lambdaAway || 0).toFixed(2)} · environment learned on ${Number(environment.trained_matches || 0).toLocaleString()} matches</td></tr>
          </tbody>
        </table>
        <h3 class="models-heading">Deep RL — what the rollouts produced</h3>
        <table class="models-table">
          <thead><tr><th>Scenario</th><th>Output</th></tr></thead>
          <tbody>
            <tr><td>Outcome</td><td>${triple(drl)}</td></tr>
            <tr><td>Goals</td><td>expected ${Number(drl.lambdaHome || 0).toFixed(2)} / ${Number(drl.lambdaAway || 0).toFixed(2)} · over 2.5 ${pct(drl.over25)} · BTTS ${pct(drl.btts)}</td></tr>
            <tr><td>Scorelines</td><td>${(drl.top || []).map(([score, p]) => `${escapeHtml(String(score))} ${pct(Number(p))}`).join(' · ') || '—'}</td></tr>
            <tr><td>First goal</td><td>${first.mean_minute ? `minute ${Number(first.mean_minute).toFixed(0)} on average` : 'no goal in the rollout'} · home ${pct(first.home)} · away ${pct(first.away)} · none ${pct(first.none)} · before 15′ ${pct(first.before15)} · before 30′ ${pct(first.before30)}</td></tr>
            <tr><td>First-goal minute</td><td>${buckets(first.buckets)}</td></tr>
            <tr><td>Goal timing</td><td>${buckets(drl.goals_timing)}</td></tr>
            <tr><td>Policy</td><td>${actions || '—'}${Number.isFinite(policy.gamma) ? ` · discount ${policy.gamma}` : ''}</td></tr>
            <tr><td>Uncertainty</td><td>${confidence.level ? `${(confidence.level * 100).toFixed(0)}% half-width ±${((confidence.half_width || 0) * 100).toFixed(2)} pts` : '—'} · ${Number(drl.runs || 0).toLocaleString()} rollouts</td></tr>
          </tbody>
        </table>
        <p class="section-note">The deep RL model is a single model. Its Poisson scoring environment is learned from earlier results only (no price), a deep Q-network learns by self-play which of five tactical modes to play in each 15-minute block with the match result as its reward, and the served distribution is the greedy policy rolled out against itself. Because every rollout is a played match, the same run yields the goal-timing and first-goal reads above. Model 1 reads the closing market when it exists and stays the priced benchmark; the deep RL model never reads a price.</p>
      </div>`;
}

function evaluationNote(evaluation) {
  if (!evaluation || !Number.isFinite(evaluation.vsNoPlayer?.mean)) {
    return '<p class="section-note">Evaluation summary is not available on this server.</p>';
  }
  const v = evaluation.vsNoPlayer;
  const vsMarket = evaluation.vsMarket;
  return `
      <div class="models-verdict">
        <h3 class="models-heading">Honest verdict from the held-out test</h3>
        <p class="section-note">Test window: ${Number(evaluation.testN).toLocaleString()} matches after the training cutoff, never seen in training. The closing price is still the best model here — log loss ${Number(
          evaluation.marketLogLoss,
        ).toFixed(5)}, accuracy ${(evaluation.marketAccuracy * 100).toFixed(2)}%.</p>
        <p class="section-note">Adding player features (XI, bench, absences, rotation) made the <em>same</em> model <strong>worse</strong> by ${signedLoss(
          v.mean,
        )} log loss, 95% CI ${signedLoss(v.lo)} to ${signedLoss(v.hi)}.${
          vsMarket ? ` Against the price itself the player model lost ${signedLoss(vsMarket.mean)} (CI ${signedLoss(vsMarket.lo)} to ${signedLoss(vsMarket.hi)}).` : ''
        }</p>
        <p class="section-note">Read the rows above as stored probabilities, not as an edge. Full results: <code>data/lineup-eval.md</code>.</p>
      </div>`;
}

/**
 * Every processed match has Model 1 rows; the deep RL rollout is prepended from
 * the same stored inputs. The panel asks after paint so the tab never blocks
 * the match view.
 */
function detailModelsTab(data) {
  const url = data.match?.url || state.detail.url || '';
  const date = data.match?.date || '';
  return `
    <section class="detail-section" id="models-panel" data-url="${escapeHtml(url)}" data-date="${escapeHtml(date)}">
      <div class="section-head"><h2>Model prediction</h2><span class="section-sub">Home win · Draw · Away win · deep RL policy</span></div>
      <p class="section-note" data-models-status>Loading model prediction…</p>
    </section>`;
}


function liveValue(name, value) {
  if (value === null || value === undefined || Number.isNaN(value)) return '—';
  if (name.includes('continuity')) {
    return name.includes('continuity') ? `${(value * 100).toFixed(0)}%` : `${(value * 100).toFixed(1)}%`;
  }
  if (name === 'has_table' || name === 'lineup_known') return value ? 'yes' : 'no';
  if (Number.isInteger(value)) return String(value);
  return Math.abs(value) >= 100 ? value.toFixed(1) : value.toFixed(2);
}

function liveCoverage(coverage) {
  if (!coverage || !coverage.total) return '';
  const pct = (coverage.real / coverage.total) * 100;
  return `<p class="models-coverage"><strong>Input coverage</strong> ${coverage.real} of ${coverage.total} stored (${pct.toFixed(
    0,
  )}%) · ${coverage.missing ?? coverage.imputed ?? 0} not recorded</p>`;
}

function liveInputsTable(inputs) {
  if (!Array.isArray(inputs) || !inputs.length) return '';
  const rows = inputs
    .map(
      (input) => `
      <tr>
        <td>${escapeHtml(input.label)}</td>
        <td class="num">${liveValue(input.name, input.value)}</td>
        <td class="models-source">${escapeHtml(input.source)}</td>
        <td><span class="badge-${input.status}">${input.status}</span></td>
      </tr>`,
    )
    .join('');
  return `
    <details class="models-inputs" open>
      <summary>Every model input — the stored column, its value, and whether the database holds it</summary>
      <table class="models-input-table">
        <thead><tr><th>Input</th><th class="num">Value</th><th>Source</th><th>Status</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </details>`;
}

function liveSourcesList(sources) {
  if (!Array.isArray(sources) || !sources.length) return '';
  return `<ul class="models-sources">${sources
    .map((source) => `<li><strong>${escapeHtml(source.name)}</strong> — ${escapeHtml(source.status)}${source.detail ? ` · ${escapeHtml(source.detail)}` : ''}</li>`)
    .join('')}</ul>`;
}

function liveExtras(extras) {
  if (!Array.isArray(extras) || !extras.length) return '';
  let group = null;
  let html = '';
  for (const entry of extras) {
    if (entry.group !== group) {
      if (group !== null) html += '</tbody></table>';
      html += `<h4 class="models-heading">${escapeHtml(entry.group)}</h4><table class="models-table"><tbody>`;
      group = entry.group;
    }
    html += `<tr><td>${escapeHtml(entry.label)}</td><td>${escapeHtml(String(entry.value))}</td><td class="models-source">${escapeHtml(entry.source)}</td></tr>`;
  }
  if (group !== null) html += '</tbody></table>';
  return html;
}

async function loadModelPanel() {
  const panel = document.getElementById('models-panel');
  if (!panel) return;
  const url = panel.dataset.url;
  const date = panel.dataset.date;

  if (!url || !date) {
    panel.innerHTML = '<p class="section-note">No match key available for this fixture.</p>';
    return;
  }

  try {
    const response = await fetch(
      `/api/prediction?url=${encodeURIComponent(url)}&date=${encodeURIComponent(date)}${
        state.detail.statshubId ? `&sh=${encodeURIComponent(state.detail.statshubId)}` : ''
      }`,
      { headers: { accept: 'application/json' } },
    );
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const payload = await response.json();
    if (panel !== document.getElementById('models-panel')) return;

    const rows = Array.isArray(payload.predictions) ? payload.predictions : [];
    if (!rows.length) {
      panel.innerHTML = `
        <div class="section-head"><h2>Model prediction</h2><span class="section-sub">Home win · Draw · Away win · as of kickoff</span></div>
        <p class="section-note">No stored pre-match state for this match, so no model can score it. Run <strong>Process</strong> for ${escapeHtml(
          date,
        )} to rebuild its features, then retrain the models.</p>`;
      return;
    }

    const benchmark = (payload.extras || []).some((entry) => entry.group === 'Market');
    const blocks = rows
      .map(
        (row) => `
        <h3 class="models-heading">${escapeHtml(row.model)}${
          row.final ? ' <span class="model-status active">final</span>' : ''
        }</h3>
        ${modelProbabilityTable(row)}`,
      )
      .join('');
    const liveBlock = payload.live
      ? `<div class="models-live">
          <p class="section-note"><strong>Computed live for this fixture.</strong> Its prices come from the page and each side's last five matches from the database rows stored before kick-off; the stored model artifact scores them. A match the database does not hold is shown as missing, never estimated.</p>
          ${liveCoverage(payload.coverage)}
          ${liveInputsTable(payload.inputs)}
          ${liveSourcesList(payload.liveSources)}
          ${liveExtras(payload.extras)}
        </div>`
      : '';

    const buildVersion = payload.pipeline?.version || payload.modelVersion || 'unknown';
    panel.innerHTML = `
      <div class="section-head"><h2>Model prediction</h2><span class="section-sub">Home win · Draw · Away win · deep RL · artifact ${escapeHtml(buildVersion)}</span></div>
      <p class="section-note"><strong>Scored by the canonical pipeline</strong> <code>lib/pipeline.js</code> → <code>lib/drl.js</code>; the fixture audit re-scores the same vector and seed through that module. Artifact <code>${escapeHtml(buildVersion)}</code>.</p>
      <p class="section-note"><strong>The served number is the deep RL model.</strong> A learned scoring environment supplies each side's goal rate from earlier results, a deep Q-network picks the tactical mode every 15 minutes, and the rollouts of that policy are the 1X2, goals and goal-timing numbers. Model 1 stays beside it as the priced benchmark.</p>
      ${
        benchmark
          ? `<p class="section-note">${
            payload.live
              ? '“Close” is the de-vigged Pinnacle price fetched for this fixture (consensus when Pinnacle is absent)'
              : '“Close” is the de-vigged Pinnacle closing price stored for this match'
            }. Model 1 reads it as an input; the deep RL model never does. “Diff” is the deep RL number minus the market, not a market input.</p>`
          : '<p class="section-note">No closing line was found for this match. The models do not need one; the benchmark column is simply absent.</p>'
      }
      ${liveBlock}
      ${blocks}
      ${goalsScoreBlock(rows[0], payload)}
      <p class="section-note">Neither model reads a derived feature: no form points, table position, goal difference, rolling average or Elo. Model 1 reads the fixture's recorded prices plus both sides' last five stored matches column by column; the deep RL model reads the same rows with the price columns removed. A row the database does not hold is reported as missing.</p>
      ${modelStackNote(payload.stack)}`;
  } catch (error) {
    if (panel !== document.getElementById('models-panel')) return;
    panel.innerHTML = `<p class="section-note">Model prediction unavailable (${escapeHtml(
      error.message,
    )}).</p>`;
  }
}
