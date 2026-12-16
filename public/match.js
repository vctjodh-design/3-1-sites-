'use strict';

/* ------------------------------------------------------------- live match view
 *
 * The match itself runs on the server (lib/liveMatch.js); this file is a viewer: it
 * opens one SSE stream, interpolates between the two newest frames and paints a
 * 105 x 68 m pitch on a canvas. Nothing is simulated here.
 */

(function matchView() {
  const canvas = document.getElementById('match-canvas');
  if (!canvas) return;

  const el = {
    homeName: document.getElementById('match-home-name'),
    awayName: document.getElementById('match-away-name'),
    homeDot: document.getElementById('match-home-dot'),
    awayDot: document.getElementById('match-away-dot'),
    score: document.getElementById('match-score'),
    clock: document.getElementById('match-clock'),
    status: document.getElementById('match-status'),
    note: document.getElementById('match-live-note'),
    feed: document.getElementById('match-feed'),
    lineups: document.getElementById('match-lineups'),
    homeOpen: document.getElementById('match-home-open'),
    homeLabel: document.getElementById('match-home-label'),
    homeList: document.getElementById('match-home-list'),
    awayOpen: document.getElementById('match-away-open'),
    awayLabel: document.getElementById('match-away-label'),
    awayList: document.getElementById('match-away-list'),
    fixtureDate: document.getElementById('match-fixture-date'),
    fixtureOpen: document.getElementById('match-fixture-open'),
    fixtureLabel: document.getElementById('match-fixture-label'),
    fixtureList: document.getElementById('match-fixture-list'),
    fixtureRun: document.getElementById('match-fixture-run'),
    fixtureNote: document.getElementById('match-fixture-note'),
    batchRuns: document.getElementById('match-batch-runs'),
    batchMinus: document.getElementById('match-batch-minus'),
    batchPlus: document.getElementById('match-batch-plus'),
    batchRun: document.getElementById('match-batch-run'),
    batchNote: document.getElementById('match-batch-note'),
    batchResults: document.getElementById('match-batch-results'),
    adaptiveRun: document.getElementById('match-adaptive-run'),
    adaptiveNote: document.getElementById('match-adaptive-note'),
    adaptiveMeta: document.getElementById('match-adaptive-meta'),
    adaptiveOut: document.getElementById('match-adaptive-out'),
    backtestDate: document.getElementById('match-backtest-date'),
    backtestLimit: document.getElementById('match-backtest-limit'),
    backtestRun: document.getElementById('match-backtest-run'),
    backtestNote: document.getElementById('match-backtest-note'),
    backtestMeta: document.getElementById('match-backtest-meta'),
    backtestOut: document.getElementById('match-backtest-out'),
    contextOut: document.getElementById('match-context-out'),
    contextMeta: document.getElementById('match-context-meta'),
    start: document.getElementById('match-start'),
    pause: document.getElementById('match-pause'),
    stats: {
      possession: document.getElementById('match-stat-possession'),
      shots: document.getElementById('match-stat-shots'),
      onTarget: document.getElementById('match-stat-ontarget'),
      passes: document.getElementById('match-stat-passes'),
      tackles: document.getElementById('match-stat-tackles'),
      distance: document.getElementById('match-stat-distance'),
    },
  };

  const state = {
    meta: null,
    frames: [],
    paused: false,
    speed: 8,
    lastEvent: 0,
    lastClock: null,
    connected: false,
    source: null,
    clubsLoaded: false,
    clubs: [],
    homeClub: null,
    awayClub: null,
    fixtures: [],
    fixtureDates: [],
    fixture: null,
    adaptiveBusy: false,
    adaptiveToken: 0,
  };

  const FONT = 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';
  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
  const lerp = (a, b, t) => a + (b - a) * t;

  function esc(v) {
    return String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  /* ------------------------------------------------------------------ geometry */

  function viewport() {
    const rect = canvas.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const width = Math.max(320, rect.width);
    const height = Math.max(200, rect.height);
    if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const pad = 14;
    const scale = Math.min((width - pad * 2) / 113, (height - pad * 2) / 74);
    return {
      ctx,
      width,
      height,
      scale,
      ox: (width - 113 * scale) / 2 + scale * 4,
      oy: (height - 68 * scale) / 2,
    };
  }

  function project(view, x, y) {
    return [view.ox + x * view.scale, view.oy + y * view.scale];
  }

  function drawPitch(view) {
    const { ctx, scale } = view;
    const [x0, y0] = project(view, 0, 0);
    const [x1, y1] = project(view, 105, 68);

    ctx.fillStyle = '#12351f';
    ctx.fillRect(0, 0, view.width, view.height);
    // Mown stripes.
    const stripes = 9;
    for (let i = 0; i < stripes; i += 1) {
      ctx.fillStyle = i % 2 ? '#1c4a2b' : '#1a4427';
      ctx.fillRect(x0 + ((x1 - x0) / stripes) * i, y0, (x1 - x0) / stripes + 0.5, y1 - y0);
    }

    ctx.strokeStyle = 'rgba(255,255,255,0.72)';
    ctx.lineWidth = Math.max(1, scale * 0.16);
    ctx.strokeRect(x0, y0, x1 - x0, y1 - y0);

    // Halfway line and centre circle.
    ctx.beginPath();
    ctx.moveTo((x0 + x1) / 2, y0);
    ctx.lineTo((x0 + x1) / 2, y1);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc((x0 + x1) / 2, (y0 + y1) / 2, 9.15 * scale, 0, Math.PI * 2);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc((x0 + x1) / 2, (y0 + y1) / 2, scale * 0.35, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(255,255,255,0.72)';
    ctx.fill();

    // Penalty and six-yard boxes, goal frames.
    for (const side of [0, 1]) {
      const dir = side === 0 ? 1 : -1;
      const baseX = side === 0 ? 0 : 105;
      const boxX = baseX + dir * 16.5;
      const sixX = baseX + dir * 5.5;
      ctx.strokeRect(Math.min(x0 + baseX * scale, x0 + boxX * scale), y0 + (34 - 20.15) * scale, 16.5 * scale, 40.3 * scale);
      ctx.strokeRect(Math.min(x0 + baseX * scale, x0 + sixX * scale), y0 + (34 - 9.16) * scale, 5.5 * scale, 18.32 * scale);
      const [gx0] = project(view, baseX, 0);
      ctx.fillStyle = 'rgba(255,255,255,0.16)';
      ctx.fillRect(side === 0 ? gx0 - 2.4 * scale : gx0, y0 + (34 - 3.66) * scale, 2.4 * scale, 7.32 * scale);
      ctx.strokeRect(side === 0 ? gx0 - 2.4 * scale : gx0, y0 + (34 - 3.66) * scale, 2.4 * scale, 7.32 * scale);
      // Penalty spot and arc.
      ctx.beginPath();
      ctx.arc(x0 + (baseX + dir * 11) * scale, y0 + 34 * scale, scale * 0.28, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(255,255,255,0.72)';
      ctx.fill();
    }
  }

  /* ------------------------------------------------------------------- drawing */

  function draw(timestamp) {
    const view = viewport();
    const { ctx } = view;
    drawPitch(view);

    const now = state.frames[state.frames.length - 1];
    if (!now) {
      requestAnimationFrame(draw);
      return;
    }
    const prev = state.frames.length > 1 ? state.frames[state.frames.length - 2] : now;
    const gap = Math.max(16, now.at - prev.at);
    const alpha = state.paused ? 1 : clamp((timestamp - now.at) / gap, 0, 1);

    const px = (i) => (i === 0 ? lerp(prev.players[i][0], now.players[i][0], alpha) : lerp(prev.players[i][0], now.players[i][0], alpha));
    const py = (i) => lerp(prev.players[i][1], now.players[i][1], alpha);

    // Players.
    const radius = Math.max(4.5, view.scale * 0.95);
    now.players.forEach((p, i) => {
      const meta = state.meta?.players?.[i];
      if (!meta) return;
      const [cx, cy] = project(view, px(i), py(i));
      const isHome = meta.team === 'home';
      ctx.beginPath();
      ctx.arc(cx, cy, radius, 0, Math.PI * 2);
      ctx.fillStyle = isHome ? '#3b82f6' : '#ef4444';
      ctx.fill();
      ctx.lineWidth = Math.max(1.2, view.scale * 0.16);
      ctx.strokeStyle = now.owner === i ? '#fde047' : 'rgba(255,255,255,0.92)';
      ctx.stroke();

      // Stamina ring: green fading to amber as the legs go.
      const stam = p[2] / 100;
      ctx.beginPath();
      ctx.arc(cx, cy, radius + 2.4, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * stam);
      ctx.strokeStyle = stam > 0.72 ? 'rgba(74,222,128,0.9)' : stam > 0.5 ? 'rgba(250,204,21,0.9)' : 'rgba(248,113,113,0.95)';
      ctx.lineWidth = Math.max(1, view.scale * 0.13);
      ctx.stroke();

      if (view.scale > 6.5) {
        ctx.fillStyle = 'rgba(255,255,255,0.95)';
        ctx.font = `600 ${Math.max(7, radius * 0.92)}px ${FONT}`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(String(meta.number), cx, cy + 0.5);
      }
    });

    // Ball, with a shadow when it is off the ground.
    const bx = lerp(prev.ball[0], now.ball[0], alpha);
    const by = lerp(prev.ball[1], now.ball[1], alpha);
    const bz = lerp(prev.ball[2], now.ball[2], alpha);
    const [bcx, bcy] = project(view, bx, by);
    const lift = bz * view.scale * 0.55;
    ctx.beginPath();
    ctx.ellipse(bcx, bcy, radius * 0.55, radius * 0.34, 0, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(0,0,0,0.35)';
    ctx.fill();
    ctx.beginPath();
    ctx.arc(bcx, bcy - lift, Math.max(3.2, view.scale * 0.42), 0, Math.PI * 2);
    ctx.fillStyle = '#ffffff';
    ctx.fill();
    ctx.lineWidth = 1;
    ctx.strokeStyle = 'rgba(15,23,42,0.65)';
    ctx.stroke();

    requestAnimationFrame(draw);
  }

  /* --------------------------------------------------------------------- panels */

  function renderMeta(meta) {
    state.meta = meta;
    const players = [];
    for (const side of ['home', 'away']) {
      for (const p of meta[side].players) players.push({ ...p, team: side });
    }
    // Server order is home players then away players, each sorted by number; keep
    // exactly that order so player indices line up with the frames.
    state.meta.players = players;

    el.homeName.textContent = meta.home.name;
    el.awayName.textContent = meta.away.name;
    el.homeDot.style.background = meta.home.color;
    el.awayDot.style.background = meta.away.color;
    setClubSide('home', meta.home.name);
    setClubSide('away', meta.away.name);

    el.lineups.innerHTML = ['home', 'away']
      .map((side) => {
        const team = meta[side];
        const news = team.news || {};
        const out = news.unavailable || [];
        const doubtful = news.doubtful || [];
        const lines = [];
        if (out.length) {
          lines.push(
            `<b>Out:</b> ${out
              .map(
                (n) => `${esc(n.name)} <span class="news-tag">${esc(
                  n.status === 'suspended' ? 'susp' : 'inj',
                )}</span>`,
              )
              .join(', ')}`,
          );
        }
        if (doubtful.length) {
          lines.push(
            doubtful
              .map((n) => `${esc(n.name)} <span class="news-tag">doubt</span>`)
              .join(', '),
          );
        }
        if (!news.known) {
          lines.push(esc(news.note || 'No current team news stored.'));
        } else if (news.asOf) {
          lines.push(`<span class="news-asof">news ${esc(String(news.asOf).slice(0, 10))}</span>`);
        }
        return `<div class="match-lineup"><h3><span class="match-dot" style="background:${team.color}"></span>${esc(team.name)}</h3>
          <ol class="match-squad">${team.players
            .map(
              (p) => `<li title="${esc(p.position || p.role)}${
                p.outOfPosition ? ' — out of position' : ''
              }"><span class="squad-num">${p.number}</span>
                <span class="squad-name">${esc(p.name)}</span>
                <span class="squad-role">${esc(p.role)}</span>
                <span class="squad-attr" title="Pace">${p.pace}</span>
                <span class="squad-attr" title="Stamina">${p.stamina}</span>
                <span class="squad-attr" title="Weak foot">${p.weakFoot}★</span></li>`,
            )
            .join('')}</ol>
          <p class="match-news">${lines.join(' · ')}</p></div>`;
      })
      .join('');
  }

  function clockText(seconds) {
    const s = Math.floor(seconds);
    const mm = String(Math.floor(s / 60)).padStart(2, '0');
    const ss = String(s % 60).padStart(2, '0');
    return `${mm}:${ss}`;
  }

  function renderFrame(frame) {
    // A match that finished while the tab was away is restarted for the viewer
    // who comes back, so its clock starts over: drop the old commentary.
    if (state.lastClock !== null && frame.clock < state.lastClock) {
      state.lastEvent = 0;
      el.feed.innerHTML = '';
    }
    state.lastClock = frame.clock;
    state.frames.push({ ...frame, at: performance.now() });
    if (state.frames.length > 4) state.frames.shift();
    state.paused = Boolean(frame.paused);

    el.score.textContent = `${frame.score[0]} – ${frame.score[1]}`;
    el.clock.textContent = clockText(frame.clock);
    const statusText =
      frame.status === 'fulltime'
        ? 'Full time'
        : frame.status === 'halftime'
          ? 'Half-time'
          : frame.paused
            ? 'Paused'
            : frame.half === 2
              ? 'Second half'
              : 'First half';
    el.status.textContent = statusText;
    el.pause.textContent = frame.paused ? 'Resume' : 'Pause';

    const stats = frame.stats;
    el.stats.possession.textContent = `${stats.possession.home}% – ${stats.possession.away}%`;
    el.stats.shots.textContent = `${stats.shots.home} – ${stats.shots.away}`;
    el.stats.onTarget.textContent = `${stats.onTarget.home} – ${stats.onTarget.away}`;
    const pct = (team) => (stats.passes[team] ? Math.round((stats.completed[team] / stats.passes[team]) * 100) : 0);
    el.stats.passes.textContent = `${stats.completed.home}/${stats.passes.home} · ${pct('home')}% — ${stats.completed.away}/${stats.passes.away} · ${pct('away')}%`;
    el.stats.tackles.textContent = `${stats.tackles.home} – ${stats.tackles.away}`;
    el.stats.distance.textContent = `${(stats.distance.home / 1000).toFixed(1)} – ${(stats.distance.away / 1000).toFixed(1)} km`;

    for (const event of frame.events || []) {
      if (event.id <= state.lastEvent) continue;
      state.lastEvent = event.id;
      const li = document.createElement('div');
      li.className = `match-event is-${event.type}${event.type === 'goal' ? ' is-goal' : ''}`;
      li.innerHTML = `<span class="match-event-clock">${clockText(event.t)}</span><span>${esc(event.text)}</span>`;
      el.feed.prepend(li);
    }
    while (el.feed.children.length > 40) el.feed.lastElementChild.remove();
  }

  /* ------------------------------------------------------------------ transport */

  function connect() {
    if (state.source) return;
    const source = new EventSource('/api/match/sim/stream');
    state.source = source;
    source.addEventListener('meta', (e) => {
      state.connected = true;
      el.note.textContent = 'Live';
      try {
        renderMeta(JSON.parse(e.data));
      } catch (error) {
        el.note.textContent = `Could not read the line-ups: ${error.message}`;
      }
    });
    source.addEventListener('frame', (e) => {
      try {
        renderFrame(JSON.parse(e.data));
      } catch (error) {
        el.note.textContent = `Could not read a frame: ${error.message}`;
      }
    });
    source.onerror = () => {
      el.note.textContent = 'Reconnecting…';
    };
  }

  /**
   * Frames arrive 25 times a second (~37 KB/s), so the stream must not stay open
   * on a tab nobody is looking at. Closing it stops the server sending: the sim
   * keeps its clock, but nothing is serialised until a viewer is back.
   */
  function disconnect() {
    if (!state.source) return;
    state.source.close();
    state.source = null;
    state.connected = false;
  }

  function matchIsOnScreen() {
    const view = document.getElementById('match-view');
    return !document.hidden && !(view && view.hidden);
  }

  function syncTransport() {
    if (!started) return;
    if (matchIsOnScreen()) connect();
    else disconnect();
  }

  /* ------------------------------------------------------------------ fixtures */

  function fixtureText(fixture) {
    return `${fixture.time ? `${fixture.time} ` : ''}${fixture.home} v ${fixture.away}`;
  }

  /** The stored pre-match card, and the squad each side will actually play. */
  function renderFixtureNote() {
    const fixture = state.fixture;
    if (!fixture) {
      el.fixtureNote.textContent = 'No stored fixtures on this date. Process a date first.';
      if (el.fixtureRun) el.fixtureRun.disabled = true;
      return;
    }
    const where = `${fixture.league || 'Unknown competition'}${fixture.time ? ` · ${fixture.time}` : ''}`;
    if (fixture.sameClub) {
      el.fixtureNote.textContent = `${where} — ${fixture.home} and ${fixture.away} resolve to the same club, so pick another fixture.`;
      if (el.fixtureRun) el.fixtureRun.disabled = true;
      return;
    }
    // A club the profile export does not hold still runs: the squad is the one
    // StatsHub lists for the fixture.
    const sides = fixture.ready
      ? `runs ${fixture.homeClub} v ${fixture.awayClub}`
      : `runs ${fixture.home} v ${fixture.away} — squad from StatsHub`;
    el.fixtureNote.textContent = `${where} — ${sides}`;
    if (el.fixtureRun) el.fixtureRun.disabled = false;
  }

  /* ------------------------------------------------- what the engine is fed */

  function cell(value, digits = 0) {
    if (value === null || value === undefined || value === '') return '–';
    const n = Number(value);
    if (!Number.isFinite(n)) return '–';
    return digits ? n.toFixed(digits) : String(Math.round(n));
  }

  function factorText(factors) {
    if (!factors) return '';
    const mark = (v) => `×${Number(v).toFixed(2)}`;
    return `Fed as: finish ${mark(factors.finish)} · shot appetite ${mark(factors.shoot)} · chance quality ${mark(
      factors.quality,
    )} · big chances ${mark(factors.big)} · presses ${mark(factors.press)} · set pieces ${mark(
      factors.setpiece,
    )} · squad rating ${mark(factors.squad)} · leak ${mark(factors.leak)}`;
  }

  // Every value StatsHub stores for one match, labelled the way its team page
  // labels it. `goals` is the match score; the rest are the performance line.
  const MATCH_METRICS = [
    ['goals', 'Goals', 0],
    ['corners', 'Corners', 0],
    ['shots', 'Shots', 0],
    ['onTarget', 'Shots on goal', 0],
    ['offTarget', 'Shots off goal', 0],
    ['insideBox', 'Shots inside box', 0],
    ['outsideBox', 'Shots outside box', 0],
    ['blockedShots', 'Blocked shots', 0],
    ['expectedGoals', 'Expected goals (xG)', 2],
    ['bigChances', 'Big chances created', 0],
    ['bigChancesMissed', 'Big chances missed', 0],
    ['bigChancesScored', 'Big chances scored', 0],
    ['possession', 'Possession %', 0],
    ['passes', 'Passes', 0],
    ['passAccuracy', 'Pass accuracy %', 1],
    ['touchesInOppBox', 'Touches in opp box', 0],
    ['crosses', 'Crosses', 0],
    ['tackles', 'Tackles', 0],
    ['interceptions', 'Interceptions won', 0],
    ['clearances', 'Total clearances', 0],
    ['recoveries', 'Ball recoveries', 0],
    ['saves', 'Goalkeeper saves', 0],
    ['fouls', 'Fouls', 0],
    ['dispossessed', 'Dispossessed', 0],
    ['errorsLeadingToShot', 'Errors lead to shot', 0],
    ['errorsLeadingToGoal', 'Errors lead to goal', 0],
    ['offsides', 'Offsides', 0],
    ['yellowCards', 'Yellow cards', 0],
    ['redCards', 'Red cards', 0],
    ['freeKicks', 'Free kicks', 0],
    ['goalKicks', 'Goal kicks', 0],
    ['throwIns', 'Throw-ins', 0],
    ['finalThirdEntries', 'Final third entries', 0],
  ];

  function statGrid(row) {
    const stats = row.stats || {};
    const values = MATCH_METRICS.map(([key, label, digits]) => {
      // `goals` is the side's own score, already on the row.
      const raw = key === 'goals' ? row.scoreFor : stats[key] !== undefined ? stats[key] : row[key];
      return `<dt>${esc(label)}</dt><dd>${cell(raw, digits)}</dd>`;
    });
    values.push(`<dt>Referee</dt><dd>${esc(row.referee || '–')}</dd>`);
    return `<dl class="sim-ctx-stats">${values.join('')}</dl>`;
  }

  function playerTable(players) {
    if (!players || !players.length) {
      return '<p class="hint">No per-player line stored for this match.</p>';
    }
    const rows = players
      .filter((p) => (p.minutes ?? 0) > 0 || p.started)
      .map(
        (p) => `<tr>
            <td>${esc(p.name)}</td>
            <td>${esc(p.position || '–')}</td>
            <td>${cell(p.minutes)}</td>
            <td>${cell(p.goals)}</td>
            <td>${cell(p.assists)}</td>
            <td>${cell(p.shots)}</td>
            <td>${cell(p.keyPasses)}</td>
            <td>${cell(p.tackles)}</td>
            <td>${cell(p.saves)}</td>
            <td>${cell(p.yellow)}${p.red ? ` / ${cell(p.red)}` : ''}</td>
            <td>${p.rating === null || p.rating === undefined ? '–' : Number(p.rating).toFixed(1)}</td>
          </tr>`,
      )
      .join('');
    if (!rows) return '<p class="hint">No per-player line stored for this match.</p>';
    return `<div class="db-table-wrap"><table class="db-table sim-ctx-players"><thead><tr>
        <th>Player</th><th>Pos</th><th>Min</th><th>G</th><th>A</th><th>Sh</th><th>KP</th><th>Tkl</th><th>Sav</th><th>Cards</th><th>Rating</th>
      </tr></thead><tbody>${rows}</tbody></table></div>`;
  }

  function standingText(side) {
    const s = side.standings;
    const parts = [];
    if (s?.rank) parts.push(`rank ${s.rank}${s.league ? ` in ${s.league}` : ''}`);
    if (s?.played) parts.push(`${s.played} played`);
    if (s?.points) parts.push(`${s.points} pts`);
    if (s?.goalDifference !== null && s?.goalDifference !== undefined) parts.push(`${s.goalDifference >= 0 ? '+' : ''}${s.goalDifference} GD`);
    if (s?.form?.length) parts.push(`form ${s.form.join('')}`);
    if (s?.asOf) parts.push(`as of ${s.asOf}`);
    return parts.join(' · ');
  }

  function newsText(side) {
    const news = side.news;
    if (!news) return '';
    const out = (news.unavailable || []).map(
      (row) => `${esc(row.name)}${row.status ? ` (${esc(row.status)})` : ''}${row.reason ? ` — ${esc(row.reason)}` : ''}`,
    );
    const doubtful = (news.doubtful || []).map((row) => `${esc(row.name)} (doubtful)`);
    const all = [...out, ...doubtful];
    if (!all.length) return news.known ? 'Injuries / suspensions: nobody recorded out.' : `Injuries / suspensions: ${esc(news.note || 'none on record')}`;
    return `Injuries / suspensions: ${all.join(' · ')}`;
  }

  function sideSection(side, colour) {
    const record = side.record || {};
    const rows = side.matches || [];
    const body = rows.length
      ? `<div class="db-table-wrap"><table class="db-table sim-ctx-table"><thead><tr>
            <th>Date</th><th>Opp</th><th></th><th>Score</th><th>xG</th><th>Shots</th><th>On</th><th>Poss</th><th>Pass</th><th>Corn</th><th>BC</th><th>Tkl</th><th>Cards</th><th></th>
          </tr></thead><tbody>${rows
            .map(
              (row, index) => `<tr class="sim-ctx-row">
            <td>${esc((row.date || '').slice(5))}</td>
            <td>${esc(row.opponent || '–')}</td>
            <td>${esc(row.venue || '')}</td>
            <td><b>${row.scoreFor === null ? '–' : row.scoreFor}–${row.scoreAgainst === null ? '–' : row.scoreAgainst}</b> ${esc(row.result || '')}</td>
            <td>${cell(row.xg, 2)}</td>
            <td>${cell(row.shots)}</td>
            <td>${cell(row.onTarget)}</td>
            <td>${row.possession === null ? '–' : `${cell(row.possession)}%`}</td>
            <td>${row.passAccuracy === null ? '–' : `${Number(row.passAccuracy).toFixed(1)}%`}</td>
            <td>${cell(row.corners)}</td>
            <td>${cell(row.bigChances)}</td>
            <td>${cell(row.tackles)}</td>
            <td>${row.redCards ? `${cell(row.yellowCards)}Y ${cell(row.redCards)}R` : cell(row.yellowCards)}</td>
            <td><button class="sim-ctx-toggle" type="button" aria-expanded="false" aria-label="Show every stat and player line for this match" data-row="${index}">+</button></td>
          </tr>
          <tr class="sim-ctx-detail" hidden><td colspan="14">
            <div class="sim-ctx-detail-head">${esc(row.date || '')}${row.competition ? ` · ${esc(row.competition)}` : ''} · ${esc(row.venue === 'H' ? 'home' : 'away')} v ${esc(row.opponent || '–')}${row.referee ? ` · referee ${esc(row.referee)}` : ' · no referee stored for this match'}</div>
            ${statGrid(row)}
            ${playerTable(row.players)}
          </td></tr>`,
            )
            .join('')}</tbody></table></div>`
      : `<p class="hint">No stored match record for this side, so it plays at the engine's own baseline.</p>`;

    return `<div class="sim-ctx-side">
        <div class="sim-ctx-head"><span class="sim-ctx-dot" style="background:${colour}"></span><b>${esc(side.name)}</b>
          <span class="hint">${record.played || 0} match${record.played === 1 ? '' : 'es'} · ${record.wins || 0}W ${record.draws || 0}D ${record.losses || 0}L · ${record.goalsFor || 0} goals for, ${record.goalsAgainst || 0} against · ${side.statsCoverage || 0} with full stats · ${side.playerCoverage || 0} with player lines · ${side.refereeCoverage || 0} with a referee</span>
        </div>
        <p class="hint">${esc(standingText(side) || 'League snapshot not stored for this side.')}</p>
        ${body}
        <p class="hint">${esc(factorText(side.factors))}</p>
        <p class="hint">${newsText(side)}</p>
      </div>`;
  }

  function bindContextToggles() {
    if (!el.contextOut || el.contextOut.dataset.bound === '1') return;
    el.contextOut.dataset.bound = '1';
    el.contextOut.addEventListener('click', (event) => {
      const button = event.target.closest('.sim-ctx-toggle');
      if (!button) return;
      const detail = button.closest('tr')?.nextElementSibling;
      if (!detail || !detail.classList.contains('sim-ctx-detail')) return;
      const open = detail.hidden;
      detail.hidden = !open;
      button.setAttribute('aria-expanded', String(open));
      button.textContent = open ? '−' : '+';
    });
  }

  function renderContext(data) {
    if (!el.contextOut) return;
    el.contextOut.innerHTML = `${sideSection(data.home, '#3b82f6')}${sideSection(data.away, '#ef4444')}`;
    bindContextToggles();
    if (el.contextMeta) {
      el.contextMeta.textContent = `Last 20 before ${data.date} · every stored StatsHub row: score, the full performance line, the referee and the players who played`;
    }
  }

  async function loadContext(fixture) {
    if (!el.contextOut) return;
    const home = fixture?.home || state.homeClub;
    const away = fixture?.away || state.awayClub;
    if (!home || !away) return;
    el.contextOut.innerHTML = '<p class="hint">Reading the stored record for both sides…</p>';
    try {
      const qs = new URLSearchParams({
        home,
        away,
        date: fixture?.date || '',
        key: fixture?.key || '',
      });
      const res = await fetch(`/api/match/sim/context?${qs}`, {
        headers: { accept: 'application/json' },
        cache: 'no-store',
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Could not read the stored record.');
      renderContext(data);
    } catch (error) {
      el.contextOut.innerHTML = `<p class="hint">${esc(error.message)}</p>`;
    }
  }

  function selectFixture(fixture) {
    state.fixture = fixture || null;
    el.fixtureLabel.textContent = fixture ? fixtureText(fixture) : 'Choose a match';
    el.fixtureOpen.title = fixture ? `${fixture.league}${fixture.time ? ` · ${fixture.time}` : ''}` : '';
    el.fixtureList.querySelectorAll('.fixture-pick-item').forEach((item) => {
      const on = Boolean(fixture) && item.dataset.key === fixture.key;
      item.classList.toggle('is-selected', on);
      item.setAttribute('aria-selected', String(on));
    });
    renderFixtureNote();
    if (fixture) {
      loadContext(fixture);
      // Opening a match should show its prediction, not wait for a button.
      if (!fixture.sameClub) runAdaptivePrediction();
    } else if (el.adaptiveOut) {
      el.adaptiveOut.innerHTML = '';
      if (el.adaptiveMeta) el.adaptiveMeta.textContent = 'The engine decides the count';
    }
  }

  function renderFixtureOptions() {
    if (!state.fixtures.length) {
      el.fixtureList.innerHTML = '<p class="fixture-pick-empty">No stored fixtures on this date. Process it first.</p>';
      return;
    }
    const groups = new Map();
    for (const fixture of state.fixtures) {
      const league = fixture.league || 'Unknown competition';
      if (!groups.has(league)) groups.set(league, []);
      groups.get(league).push(fixture);
    }
    el.fixtureList.innerHTML = [...groups]
      .map(
        ([league, rows]) =>
          `<div class="fixture-pick-group">${esc(league)}</div>${rows
            .map(
              (fixture) => `<button class="fixture-pick-item" type="button" role="option" aria-selected="false" data-key="${esc(fixture.key)}">${esc(fixtureText(fixture))}${fixture.sameClub ? '<small>same club</small>' : fixture.ready ? '' : '<small>squad from StatsHub</small>'}</button>`,
            )
            .join('')}`,
      )
      .join('');
  }

  function closePanels() {
    document.querySelectorAll('.match-card .fixture-pick-list').forEach((panel) => {
      panel.hidden = true;
    });
    document.querySelectorAll('.match-card .fixture-pick-open').forEach((button) => {
      button.setAttribute('aria-expanded', 'false');
    });
  }

  function togglePanel(button) {
    const panel = button.parentElement.querySelector('.fixture-pick-list');
    const willOpen = Boolean(panel) && panel.hidden;
    closePanels();
    if (!willOpen) return;
    panel.hidden = false;
    button.setAttribute('aria-expanded', 'true');
    const filter = panel.querySelector('.fixture-pick-filter');
    if (filter) filter.focus();
  }

  async function loadFixtures(date) {
    const qs = date ? `?date=${encodeURIComponent(date)}` : '';
    try {
      const res = await fetch(`/api/match/sim/fixtures${qs}`, {
        headers: { accept: 'application/json' },
        cache: 'no-store',
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Could not list stored fixtures.');
      if (!date && data.date) el.fixtureDate.value = data.date;
      state.fixtures = data.fixtures || [];
      state.fixtureDates = data.dates || [];
      // The backtest needs a date whose fixtures already have results, so it
      // opens on the newest stored date before today rather than on today's card.
      if (el.backtestDate && !el.backtestDate.value) {
        const today = new Date().toISOString().slice(0, 10);
        const past = state.fixtureDates.find((entry) => entry.date < today) || state.fixtureDates[0];
        if (past) el.backtestDate.value = past.date;
      }
      renderFixtureOptions();
      // Open on a fixture that can actually be played, not on the first row.
      selectFixture(state.fixtures.find((f) => !f.sameClub) || state.fixtures[0] || null);
    } catch (error) {
      el.fixtureNote.textContent = `Could not list stored fixtures: ${error.message}`;
    }
  }

  function setClubSide(side, name) {
    if (!name) return;
    if (side === 'home') state.homeClub = name;
    else state.awayClub = name;
    const label = side === 'home' ? el.homeLabel : el.awayLabel;
    const list = side === 'home' ? el.homeList : el.awayList;
    if (label) label.textContent = name;
    if (list) {
      list.querySelectorAll('.fixture-pick-item').forEach((item) => {
        item.classList.toggle('is-selected', item.dataset.name === name);
      });
    }
  }

  function renderClubOptions(side) {
    const list = side === 'home' ? el.homeList : el.awayList;
    if (!list) return;
    list.innerHTML =
      '<input class="fixture-pick-filter" type="search" placeholder="Search clubs" aria-label="Search clubs" />' +
      state.clubs
        .map((c) => `<button class="fixture-pick-item" type="button" role="option" aria-selected="false" data-name="${esc(c.name)}">${esc(c.name)}</button>`)
        .join('');
    const filter = list.querySelector('.fixture-pick-filter');
    filter.addEventListener('input', () => {
      const query = filter.value.trim().toLowerCase();
      list.querySelectorAll('.fixture-pick-item').forEach((item) => {
        item.hidden = Boolean(query) && !item.dataset.name.toLowerCase().includes(query);
      });
    });
    list.querySelectorAll('.fixture-pick-item').forEach((item) => {
      item.addEventListener('click', () => {
        setClubSide(side, item.dataset.name);
        closePanels();
      });
    });
  }

  async function loadClubs() {
    if (state.clubsLoaded) return;
    try {
      const res = await fetch('/api/match/sim/clubs', { headers: { accept: 'application/json' } });
      const data = await res.json();
      state.clubs = data.clubs || [];
      renderClubOptions('home');
      renderClubOptions('away');
      if (state.meta) {
        setClubSide('home', state.meta.home.name);
        setClubSide('away', state.meta.away.name);
      }
      state.clubsLoaded = true;
    } catch (error) {
      el.note.textContent = `Could not list clubs: ${error.message}`;
    }
  }

  async function control(body) {
    const res = await fetch('/api/match/sim/control', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Control failed.');
    return data;
  }

  el.fixtureDate?.addEventListener('change', () => loadFixtures(el.fixtureDate.value));

  [el.fixtureOpen, el.homeOpen, el.awayOpen].forEach((button) => {
    button?.addEventListener('click', () => togglePanel(button));
  });
  el.fixtureList?.addEventListener('click', (event) => {
    const item = event.target.closest('.fixture-pick-item');
    if (!item) return;
    selectFixture(state.fixtures.find((fixture) => fixture.key === item.dataset.key) || null);
    closePanels();
  });
  document.addEventListener('click', (event) => {
    if (event.target.closest('.fixture-pick')) return;
    closePanels();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') closePanels();
  });

  /* ---------------------------------------------------------------------- batch */

  /** Every run's final score, with the tally underneath. */
  function renderBatch(data) {
    const { summary } = data;
    const average = data.runs ? (summary.goals / data.runs).toFixed(1) : '0.0';
    el.batchResults.hidden = false;
    el.batchResults.innerHTML =
      `<div class="match-batch-summary">
        <span>${esc(data.home)} wins</span><b>${summary.homeWins}</b>
        <span>draws</span><b>${summary.draws}</b>
        <span>${esc(data.away)} wins</span><b>${summary.awayWins}</b>
        <span>average goals</span><b>${average}</b>
      </div>` +
      `<div class="match-batch-list">${data.results
        .map((run) => {
          const outcome = run.home > run.away ? 'Home win' : run.home < run.away ? 'Away win' : 'Draw';
          return `<div class="match-batch-row"><span>Run ${run.run}</span><b>${run.home} – ${run.away}</b><em>${outcome}</em></div>`;
        })
        .join('')}</div>`;
  }

  /* ------------------------------------------------------ stopping count */

  const OUTCOME_TEXT = { home: 'Home win', draw: 'Draw', away: 'Away win' };
  const STOP_TEXT = {
    'decision-stable': 'the pick and the top three stopped moving',
    precision: 'the leader is precise enough',
    budget: 'the budget ran out before it settled',
    'no-matches': 'no replay could be played',
  };

  function percent(value, digits = 1) {
    return Number.isFinite(value) ? `${(value * 100).toFixed(digits)}%` : '—';
  }

  /** The markets the engine is asked for, on one line each. */
  function predictionTiles(data) {
    const m = data.markets || {};
    const top = data.top.consensus || [];
    const tiles = [
      {
        title: 'Result (1X2)',
        pick: data.pick.label,
        p: data.pick.p,
        detail: [
          data.outcomes.map((row) => `${OUTCOME_TEXT[row.key]} ${percent(row.consensusP, 0)}`).join(' · '),
          data.outcomes.some((row) => Number.isFinite(row.marketP))
            ? `market ${data.outcomes.map((row) => percent(row.marketP, 0)).join('/')}`
            : '',
        ]
          .filter(Boolean)
          .join(' · '),
      },
      m.btts
        ? {
            title: 'Both teams to score',
            pick: m.btts.label,
            p: m.btts.p,
            detail: `yes ${percent(m.btts.yes, 0)} · no ${percent(m.btts.no, 0)} · replays ${percent(m.btts.sim, 0)}${
              Number.isFinite(m.btts.marketYes) ? ` · market ${percent(m.btts.marketYes, 0)}` : ''
            }`,
          }
        : null,
      m.ou25
        ? {
            title: 'Total goals 2.5',
            pick: m.ou25.label,
            p: m.ou25.p,
            detail: `over ${percent(m.ou25.yes, 0)} · under ${percent(m.ou25.no, 0)} · ${data.meanGoals.toFixed(2)} per replay${
              Number.isFinite(m.ou25.marketYes) ? ` · market ${percent(m.ou25.marketYes, 0)}` : ''
            }`,
          }
        : null,
      m.corners
        ? {
            title: `Total corners ${m.corners.line}`,
            pick: m.corners.label,
            p: m.corners.p,
            detail: `over ${percent(m.corners.over, 0)} · under ${percent(m.corners.under, 0)} · ${m.corners.mean.toFixed(1)} per replay`,
          }
        : null,
      m.cards
        ? {
            title: `Total cards ${m.cards.line}`,
            pick: m.cards.label,
            p: m.cards.p,
            detail: `over ${percent(m.cards.over, 0)} · under ${percent(m.cards.under, 0)} · ${m.cards.mean.toFixed(1)} per replay`,
          }
        : null,
      top.length
        ? {
            title: 'Correct score, top 3',
            pick: top.map((row) => row.score).join(' · '),
            p: top[0].consensus,
            detail: `best ${top[0].score} at ${percent(top[0].consensus)} pooled · ${percent(top[0].share, 0)} of replays`,
          }
        : null,
    ].filter(Boolean);
    return `<div class="sim-pred-grid">${tiles
      .map(
        (tile) => `<div class="sim-pred">
          <span>${esc(tile.title)}</span>
          <b>${esc(tile.pick)}</b>
          <em>${percent(tile.p)}</em>
          <small>${esc(tile.detail)}</small></div>`,
      )
      .join('')}</div>`;
  }

  /** The markets that were fed in, or the reason none could be. */
  function marketNote(data) {
    const market = data.market;
    if (!market) return '';
    if (!market.available) {
      return market.reason ? `<p class="sim-pick-note">Odds were not fed in: ${esc(market.reason)}.</p>` : '';
    }
    const p = market.probabilities || {};
    const parts = [
      `1X2 ${percent(p.home)} / ${percent(p.draw)} / ${percent(p.away)}`,
      `both to score ${percent(p.btts)}`,
    ];
    if (Number.isFinite(p.over?.[2.5])) parts.push(`over 2.5 ${percent(p.over[2.5])}`);
    const tilt = market.tilt?.multipliers
      ? `; engine tilted ${market.tilt.multipliers.home.toFixed(2)}× / ${market.tilt.multipliers.away.toFixed(2)}× toward those scoring rates`
      : '';
    const missing = market.missing?.length ? ` No ${market.missing.join(', ')} board came back.` : '';
    return `<p class="sim-pick-note">Market fed in with the margin removed: ${esc(parts.join(', '))}${esc(tilt)}. Corners and cards are not quoted on this source.${esc(missing)}</p>`;
  }

  /** The stopping run: how many replays it took, and what each read picked. */
  function renderAdaptive(data) {
    if (!el.adaptiveOut) return;
    const strategyRows = [
      ['Simulation frequency', data.strategies.frequency],
      ['Independent goal model', data.strategies.model],
      data.strategies.market ? ['Market price', data.strategies.market] : null,
      ['Conservative bound', data.strategies.robust],
      ['Pooled consensus', data.strategies.consensus],
    ]
      .filter(Boolean)
      .map(
        ([label, key]) =>
          `<div class="sim-pick-row${key === data.pick.outcome ? ' is-lead' : ''}"><span>${label}</span><b>${esc(OUTCOME_TEXT[key] || key)}</b></div>`,
      )
      .join('');
    const outcomeRows = data.outcomes
      .map(
        (row) => `<div class="sim-pick-row${row.key === data.pick.outcome ? ' is-lead' : ''}">
          <span>${esc(row.label)}</span>
          <span class="hint">${percent(row.modelP)} model · ${percent(row.consensusP)} pooled${Number.isFinite(row.marketP) ? ` · ${percent(row.marketP)} market` : ''}</span>
          <b>${percent(row.p)}</b></div>`,
      )
      .join('');
    const topRows = data.top.consensus
      .map(
        (row, index) => `<div class="sim-pick-row${index === 0 ? ' is-lead' : ''}">
          <span>${index + 1}. ${esc(row.score)}</span>
          <span class="hint">${percent(row.share, 0)} of replays · frequency #${row.ranks.frequency} · model #${row.ranks.model}</span>
          <b>${percent(row.consensus)}</b></div>`,
      )
      .join('');
    const rounds = (data.rounds || [])
      .map(
        (round) =>
          `<tr><td>${round.runs}</td><td>${esc(OUTCOME_TEXT[round.pick] || round.pick)}</td><td>${round.top3.join(' · ')}</td><td>${round.meanGoals.toFixed(2)}</td><td>${esc(round.reason)}</td></tr>`,
      )
      .join('');
    const settled = data.settledAt < data.runs ? `, with the answer unchanged since replay ${data.settledAt}` : '';
    el.adaptiveOut.innerHTML = `
      ${predictionTiles(data)}
      <div class="sim-pick-verdict">
        <b>${esc(data.pick.label)} — ${percent(data.pick.p)}</b>
        <span>${(data.pick.confidence * 100).toFixed(1)} pp clear of the runner-up (${data.pick.z.toFixed(2)}σ). Stopped at ${data.runs} replays${settled} because ${esc(STOP_TEXT[data.stopReason] || data.stopReason)}. ${data.meanGoals.toFixed(2)} goals per replay.</span>
      </div>
      <div class="sim-pick-grid">
        <div class="sim-pick-card"><h3>Outcome, pooled</h3>${outcomeRows}</div>
        <div class="sim-pick-card"><h3>Top three, ranked by consensus</h3>${topRows}</div>
        <div class="sim-pick-card"><h3>Who picked what</h3>${strategyRows}<p class="sim-pick-note">${data.pick.agree ? 'Every read agrees.' : 'The reads disagree, so the pooled pick is not a unanimous vote for one outcome.'}</p></div>
      </div>
      ${marketNote(data)}
      <p class="sim-pick-note">By frequency alone: ${data.top.frequency.map((row) => row.score).join(' · ')}. Goal model alone: ${data.top.model.map((row) => row.score).join(' · ')}. Every read's overlap: ${data.top.agreement.map((row) => row.score).join(' · ')}. ${data.prior.meanGoals.toFixed(2)} goals expected by the goal model.</p>
      <div class="db-table-wrap"><table class="db-table sim-pick-table"><thead><tr><th>Replays</th><th>Pick</th><th>Top three</th><th>Goals/match</th><th>Why it kept going</th></tr></thead><tbody>${rounds}</tbody></table></div>`;
    if (el.adaptiveMeta) el.adaptiveMeta.textContent = `${data.runs} replays · ${STOP_TEXT[data.stopReason] || data.stopReason}`;
  }

  /** The past-date replay: consensus picks against what the fixture actually did. */
  function renderBacktest(data) {
    if (!el.backtestOut) return;
    const s = data.summary;
    const hit = (value) => (value ? 'hit' : 'miss');
    const number = (value, digits = 2) => (Number.isFinite(value) ? value.toFixed(digits) : '—');
    const rows = data.fixtures
      .map(
        (row) => `<tr>
          <td>${esc(row.home)} v ${esc(row.away)}</td>
          <td>${esc(row.pickLabel)} <span class="hint">${percent(row.pickP)}</span></td>
          <td>${row.consensusTop3.join(' · ')}</td>
          <td>${esc(OUTCOME_TEXT[row.frequencyPick] || row.frequencyPick)} <span class="hint">${row.frequencyTop3.join(' · ')}</span></td>
          <td>${row.actual.home}–${row.actual.away} <span class="hint">${esc(row.actualLabel)}</span></td>
          <td class="${hit(row.hit.outcome)}">${row.hit.outcome ? 'hit' : 'miss'} <span class="hint">${row.runs} replays</span></td>
          <td class="${hit(row.hit.top3)}">${row.hit.exact ? 'exact' : row.hit.top3 ? 'in top 3' : 'miss'}</td>
        </tr>`,
      )
      .join('');
    el.backtestOut.innerHTML = `
      <div class="sim-backtest-summary">
        <div><b>${s.outcome}/${s.fixtures}</b><span>Consensus pick hit</span></div>
        <div><b>${s.outcomeFrequency}/${s.fixtures}</b><span>Frequency pick hit</span></div>
        <div><b>${s.exact}/${s.fixtures}</b><span>Exact score, top 1</span></div>
        <div><b>${s.top3}/${s.fixtures}</b><span>Exact score, top 3</span></div>
        <div><b>${s.outcomeInTop3}/${s.fixtures}</b><span>Outcome in top 3</span></div>
        <div><b>${number(s.brier, 3)}</b><span>Brier, lower better</span></div>
        <div><b>${number(s.logLoss)}</b><span>Log loss</span></div>
        <div><b>${number(s.goalsMae)}</b><span>Mean goals error</span></div>
        <div><b>${s.runs.min}–${s.runs.max}</b><span>Replays used</span></div>
      </div>
      <div class="db-table-wrap"><table class="db-table sim-pick-table"><thead><tr><th>Fixture</th><th>Consensus pick</th><th>Top three</th><th>Frequency pick</th><th>Actual</th><th>Outcome</th><th>Score</th></tr></thead><tbody>${rows}</tbody></table></div>`;
    if (el.backtestMeta) {
      el.backtestMeta.textContent = `${s.fixtures} fixture${s.fixtures === 1 ? '' : 's'} on ${data.date} · ${s.settled} settled early`;
    }
  }

  // The simulation count is set with −/+ buttons as well as typing: the native
  // number spinners are too small to hit on a phone. Small values move by one
  // so "3" is easy to reach, 10 and above jump by five.
  const clampRuns = (n) => Math.max(1, Math.min(50, Math.round(Number(n)) || 1));
  const stepRuns = (direction) => {
    const current = clampRuns(el.batchRuns.value);
    el.batchRuns.value = String(clampRuns(current + direction * (current < 10 ? 1 : 5)));
  };
  el.batchMinus?.addEventListener('click', () => stepRuns(-1));
  el.batchPlus?.addEventListener('click', () => stepRuns(1));
  el.batchRuns?.addEventListener('change', () => {
    el.batchRuns.value = String(clampRuns(el.batchRuns.value));
  });
  el.batchRuns?.addEventListener('focus', () => el.batchRuns.select());

  el.batchRun?.addEventListener('click', async () => {
    const home = state.meta?.home?.name;
    const away = state.meta?.away?.name;
    if (!home || !away) {
      el.batchNote.textContent = 'Kick off a match first so there are two teams to replay.';
      return;
    }
    const typed = Number(el.batchRuns.value);
    if (!Number.isFinite(typed) || typed < 1 || typed > 50) {
      el.batchNote.textContent = 'Enter a number of simulations between 1 and 50.';
      return;
    }
    const runs = Math.round(typed);
    el.batchRuns.value = String(runs);
    el.batchRun.disabled = true;
    el.batchNote.textContent = `Simulating ${runs} match${runs === 1 ? '' : 'es'} — about ${runs} s…`;
    try {
      // Only offer the stored fixture when it is the one being replayed; it
      // helps the server resolve the club to its stored team news.
      const fixture =
        state.fixture && state.fixture.homeClub === home && state.fixture.awayClub === away
          ? state.fixture
          : null;
      const res = await fetch('/api/match/sim/batch', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ home, away, runs, fixture }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'The simulations failed.');
      renderBatch(data);
      el.batchNote.textContent = `${data.runs} match${data.runs === 1 ? '' : 'es'} played — ${data.home} v ${data.away}.`;
    } catch (error) {
      el.batchNote.textContent = error.message;
    } finally {
      el.batchRun.disabled = false;
    }
  });

  /** The fixture record the batch routes attach, when it matches the sides playing. */
  function currentFixture(home, away) {
    const fixture = state.fixture;
    if (!fixture) return null;
    const same = (fixture.homeClub || fixture.home) === home && (fixture.awayClub || fixture.away) === away;
    return same ? fixture : null;
  }

  /**
   * Play the fixture until the answer settles and paint the four markets. This
   * runs on its own when a stored match is opened, so the prediction is there
   * without asking; the button below re-runs it.
   */
  async function runAdaptivePrediction() {
    const fixture = state.fixture;
    const home = fixture?.homeClub || fixture?.home || state.meta?.home?.name || state.homeClub;
    const away = fixture?.awayClub || fixture?.away || state.meta?.away?.name || state.awayClub;
    if (!home || !away || home === away) {
      if (el.adaptiveNote) el.adaptiveNote.textContent = 'Kick off a match or pick two clubs first.';
      return;
    }
    const token = (state.adaptiveToken += 1);
    state.adaptiveBusy = true;
    if (el.adaptiveRun) el.adaptiveRun.disabled = true;
    if (el.adaptiveMeta) el.adaptiveMeta.textContent = 'Simulating…';
    if (el.adaptiveNote) {
      el.adaptiveNote.textContent = `Replaying ${home} v ${away} until the answer settles — this usually takes 18–30 s…`;
    }
    if (el.adaptiveOut) el.adaptiveOut.innerHTML = '<p class="hint">Playing full matches off-screen, then reading the 1X2, both-teams-to-score, 2.5-goal line and the top three scorelines…</p>';
    try {
      const res = await fetch('/api/match/sim/adaptive', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ home, away, fixture: currentFixture(home, away) }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'The adaptive run failed.');
      // A newer match was opened while this one was playing: its answer wins.
      if (token !== state.adaptiveToken) return;
      renderAdaptive(data);
      if (el.adaptiveNote) el.adaptiveNote.textContent = `${data.runs} replays — ${(data.elapsedMs / 1000).toFixed(1)} s.`;
    } catch (error) {
      if (token !== state.adaptiveToken) return;
      if (el.adaptiveNote) el.adaptiveNote.textContent = error.message;
      if (el.adaptiveOut) el.adaptiveOut.innerHTML = `<p class="hint">${esc(error.message)}</p>`;
    } finally {
      if (token === state.adaptiveToken) {
        state.adaptiveBusy = false;
        if (el.adaptiveRun) el.adaptiveRun.disabled = false;
      }
    }
  }

  el.adaptiveRun?.addEventListener('click', () => runAdaptivePrediction());

  el.backtestRun?.addEventListener('click', async () => {
    const date = (el.backtestDate?.value || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      el.backtestNote.textContent = 'Pick a date first.';
      return;
    }
    const limit = Math.max(1, Math.min(12, Math.round(Number(el.backtestLimit?.value) || 4)));
    el.backtestLimit.value = String(limit);
    el.backtestRun.disabled = true;
    el.backtestNote.textContent = `Replaying ${limit} fixture${limit === 1 ? '' : 's'} from ${date} — about ${limit * 15} s…`;
    try {
      const res = await fetch('/api/match/sim/backtest', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ date, limit }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'The backtest failed.');
      renderBacktest(data);
      el.backtestNote.textContent = `${data.summary.fixtures} fixture${data.summary.fixtures === 1 ? '' : 's'} replayed from ${date} in ${(data.summary.elapsedMs / 1000).toFixed(0)} s.`;
    } catch (error) {
      el.backtestNote.textContent = error.message;
    } finally {
      el.backtestRun.disabled = false;
    }
  });

  el.fixtureRun?.addEventListener('click', async () => {
    const fixture = state.fixture;
    if (!fixture || fixture.sameClub) return;
    const homeName = fixture.homeClub || fixture.home;
    const awayName = fixture.awayClub || fixture.away;
    el.note.textContent = 'Kicking off…';
    try {
      state.frames = [];
      state.lastEvent = 0;
      el.feed.innerHTML = '';
      const data = await control({
        action: 'restart',
        home: homeName,
        away: awayName,
        fixture,
      });
      renderMeta(data.meta);
      state.frames = [];
      renderFrame(data.frame);
      setClubSide('home', homeName);
      setClubSide('away', awayName);
      el.note.textContent = `Live · ${homeName} v ${awayName}`;
    } catch (error) {
      el.note.textContent = error.message;
    }
  });

  el.start?.addEventListener('click', async () => {
    const home = state.homeClub;
    const away = state.awayClub;
    if (!home || !away || home === away) {
      el.note.textContent = 'Pick two different clubs.';
      return;
    }
    el.note.textContent = 'Kicking off…';
    try {
      state.frames = [];
      state.lastEvent = 0;
      el.feed.innerHTML = '';
      const data = await control({ action: 'restart', home, away });
      renderMeta(data.meta);
      state.frames = [];
      renderFrame(data.frame);
      el.note.textContent = 'Live';
      loadContext(null);
      runAdaptivePrediction();
    } catch (error) {
      el.note.textContent = error.message;
    }
  });

  el.pause?.addEventListener('click', async () => {
    try {
      const data = await control({ action: state.paused ? 'resume' : 'pause' });
      state.paused = Boolean(data.paused);
      if (data.frame) renderFrame({ ...data.frame, paused: data.paused });
    } catch (error) {
      el.note.textContent = error.message;
    }
  });

  document.querySelectorAll('[data-speed]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      document.querySelectorAll('[data-speed]').forEach((b) => b.classList.toggle('is-active', b === btn));
      try {
        await control({ action: 'speed', speed: Number(btn.dataset.speed) });
        el.note.textContent = `Live · ${btn.dataset.speed}×`;
      } catch (error) {
        el.note.textContent = error.message;
      }
    });
  });

  let started = false;

  window.__loadMatch = () => {
    if (started) return;
    started = true;
    loadClubs();
    loadFixtures();
    connect();
    requestAnimationFrame(draw);
  };

  /**
   * Play the match picked on the Fixtures board: kick it off here, so the row
   * leads straight to its simulation instead of a page of pre-match detail.
   */
  window.__simulateFixture = async (picked) => {
    if (!picked || !picked.home || !picked.away) return;
    window.__loadMatch();
    const fixture = {
      key: '',
      date: picked.date || '',
      time: picked.time || '',
      league: picked.league || '',
      home: picked.home,
      away: picked.away,
      homeClub: null,
      awayClub: null,
      ready: true,
    };
    el.note.textContent = 'Kicking off…';
    try {
      const data = await control({ action: 'restart', home: fixture.home, away: fixture.away, fixture });
      state.frames = [];
      state.lastEvent = 0;
      state.lastClock = null;
      el.feed.innerHTML = '';
      renderMeta(data.meta);
      renderFrame(data.frame);
      el.note.textContent = 'Live';
      loadContext({ home: fixture.home, away: fixture.away, date: fixture.date, key: fixture.key });
      runAdaptivePrediction();
    } catch (error) {
      // A club with no squad in the profile export cannot be played; say which.
      el.note.textContent = error.message;
    }
  };

  // Left on another tab or backgrounded, the stream is closed; coming back
  // reconnects and the server sends the current frame straight away.
  window.__syncMatchTransport = syncTransport;
  document.addEventListener('visibilitychange', syncTransport);
  window.addEventListener('pagehide', disconnect);

  if (canvas.getBoundingClientRect().width > 0 && !document.getElementById('match-view')?.hidden) {
    window.__loadMatch();
  }
})();
