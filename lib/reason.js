/**
 * Why did this result happen?
 *
 * Every sentence here is derived from a stored number or a stored incident —
 * closing odds, pre-match form (current fixture excluded), table snapshot,
 * in-match xG/shots, the goal timeline, cards, absences, rest days and
 * head-to-head. Nothing is inferred from reputation or narrative. When a piece
 * of data is missing the gap is reported instead of guessed.
 */

const OUTCOME_LABEL = { 1: 'home win', X: 'draw', 2: 'away win' };

function fmt(value, digits = 2) {
  const n = Number(value);
  return Number.isFinite(n) ? n.toFixed(digits) : null;
}

function pct(value) {
  return `${Math.round(value * 100)}%`;
}

function outcomeLabel(outcome) {
  return OUTCOME_LABEL[outcome] || 'result';
}

function matchStatsList(record) {
  if (Array.isArray(record.matchStats)) return record.matchStats;
  if (Array.isArray(record.matchStats?.metrics)) return record.matchStats.metrics;
  return [];
}

function parseNumber(value) {
  const match = /-?\d+(?:\.\d+)?/.exec(String(value ?? ''));
  return match ? Number(match[0]) : null;
}

function soccerwayStage(record) {
  const stages = record.matchEvents?.statsStages || [];
  return stages.find((stage) => /^match$/i.test(stage.name || '')) || stages[0] || null;
}

/** Soccerway's own labels for the StatsHub metric keys we use. */
const SOCCERWAY_PATTERNS = {
  expectedGoals: /expected goals|^xg$/i,
  shotsOnGoal: /^shots on target$/i,
  totalShotsOnGoal: /^total shots$/i,
  bigChanceCreated: /^big chances$/i,
  ballPossession: /ball possession/i,
  cornerKicks: /corner kicks/i,
  fouls: /^fouls$/i,
  yellowCards: /yellow cards/i,
  goalkeeperSaves: /goalkeeper saves/i,
  expectedAssists: /expected assists/i,
};

function findSoccerwayStat(record, pattern) {
  const stage = soccerwayStage(record);
  if (!stage || !pattern) return null;
  for (const group of stage.groups || []) {
    for (const stat of group.stats || []) {
      if (!pattern.test(stat.label || '')) continue;
      const home = parseNumber(stat.home);
      const away = parseNumber(stat.away);
      if (home === null && away === null) continue;
      return { home, away, label: stat.label, group: group.name, source: 'soccerway' };
    }
  }
  return null;
}

/** StatsHub first, Soccerway's stage stats as the fallback. */
function pair(record, key) {
  const row = matchStatsList(record).find((metric) => metric.key === key);
  if (row) return { home: row.home, away: row.away, label: row.label, source: 'statshub' };
  return findSoccerwayStat(record, SOCCERWAY_PATTERNS[key]);
}

function marketBoard(record, key) {
  return record.markets?.[key] || null;
}

function boardPrice(board, column, preferredLine = '2.5') {
  if (!board?.lines?.length) return null;
  const line = board.hasLines
    ? board.lines.find((entry) => String(entry.line) === String(preferredLine)) || board.lines[0]
    : board.lines[0];
  const index = (board.columns || []).indexOf(column);
  if (index === -1) return null;
  const best = line?.best?.[index];
  if (!best?.value) return null;
  return { value: best.value, bookmaker: best.bookmaker, line: line.line, average: line.average?.[index] ?? null };
}

function teamFor(side, record) {
  if (side === '1' || side === 'home') return record.home;
  if (side === '2' || side === 'away') return record.away;
  return 'The draw';
}

function readMarket(record, factors, gaps) {
  const board = marketBoard(record, '1x2');
  const p1 = boardPrice(board, '1');
  const pX = boardPrice(board, 'X');
  const p2 = boardPrice(board, '2');

  if (!p1 || !pX || !p2) {
    gaps.push('1X2 closing prices missing');
    return null;
  }

  const implied = { 1: 1 / p1.value, X: 1 / pX.value, 2: 1 / p2.value };
  const total = implied[1] + implied.X + implied[2];
  const ranked = Object.entries(implied).sort((a, b) => b[1] - a[1]);
  const [favSide, favRaw] = ranked[0];
  const favourite = favSide === 'X' ? 'the draw' : teamFor(favSide, record);
  const landed = record.outcome === favSide;

  factors.push({
    side: 'market',
    title: 'Closing market read',
    evidence: [
      `Best prices: 1 ${fmt(p1.value)} (${pct(implied[1] / total)}), X ${fmt(pX.value)} (${pct(implied.X / total)}), 2 ${fmt(p2.value)} (${pct(implied[2] / total)})`,
      `${favourite} was the market's shortest price and ${landed ? 'the result matched it' : 'the result went against it'}`,
      `Priced via ${board.lines[0]?.bookmakers ?? 0} bookmakers`,
    ],
  });

  return {
    favourite,
    favouriteSide: favSide,
    favouritePrice: ranked[0][1] ? (favSide === '1' ? p1.value : favSide === 'X' ? pX.value : p2.value) : null,
    favouriteProbability: implied[favSide] / total,
    landed,
    prices: { '1': p1.value, X: pX.value, '2': p2.value },
  };
}

function readForm(record, factors, gaps) {
  const pre = record.preMatch;
  if (!pre) {
    gaps.push('pre-match form profile missing');
    return;
  }
  for (const side of ['home', 'away']) {
    const team = pre[side];
    const name = team?.teamName || (side === 'home' ? record.home : record.away);
    if (!team || !team.matchesConsidered) {
      gaps.push(`no prior matches found for ${name}`);
      continue;
    }
    const last5 = team.last5 || {};
    const evidence = [
      `Last 5: ${team.formString || '—'} (${last5.wins ?? 0}W ${last5.draws ?? 0}D ${last5.losses ?? 0}L)`,
      `${team.overall?.ppg ?? '—'} points per game over ${team.matchesConsidered} matches`,
      `Goals ${team.overall?.goalsFor ?? 0}–${team.overall?.goalsAgainst ?? 0} (${team.overall?.goalsForPerGame ?? '—'} for / ${team.overall?.goalsAgainstPerGame ?? '—'} against per game)`,
    ];
    if (team.overall?.averages?.expectedGoals !== null && team.overall?.averages?.expectedGoals !== undefined) {
      evidence.push(`Average xG ${team.overall.averages.expectedGoals} · shots ${team.overall.averages.shots ?? '—'} · on target ${team.overall.averages.onTarget ?? '—'}`);
    }
    if (team.atVenue?.played) {
      evidence.push(`${side === 'home' ? 'Home' : 'Away'} record: ${team.atVenue.wins}W ${team.atVenue.draws}D ${team.atVenue.losses}L in ${team.atVenue.played}`);
    }
    if (team.restDays !== null && team.restDays !== undefined) {
      evidence.push(`${team.restDays} days since last match · ${team.matchesInLast14Days ?? 0} match(es) in the previous 14 days`);
    }
    factors.push({ side, title: `${name} before kick-off`, evidence });
  }

  const home = pre.home?.overall;
  const away = pre.away?.overall;
  if (home?.ppg !== null && away?.ppg !== null && home && away) {
    const diff = Math.abs(home.ppg - away.ppg);
    factors.push({
      side: 'match',
      title: 'Form gap',
      evidence: [
        `${record.home} ${home.ppg} PPG vs ${record.away} ${away.ppg} PPG (gap ${fmt(diff)})`,
        diff < 0.25 ? 'The two sides arrived in comparable form' : `${home.ppg > away.ppg ? record.home : record.away} arrived with the stronger recent record`,
      ],
    });
  }
}

function readTable(record, factors, gaps) {
  const s = record.standings;
  if (!s?.home || !s?.away) {
    gaps.push('league table snapshot missing');
    return;
  }
  const evidence = [
    `${record.home}: ${s.home.rank ?? '?'} with ${s.home.points ?? '?'} pts after ${s.home.played ?? '?'} games (GD ${s.home.goalDifference ?? '?'})`,
    `${record.away}: ${s.away.rank ?? '?'} with ${s.away.points ?? '?'} pts after ${s.away.played ?? '?'} games (GD ${s.away.goalDifference ?? '?'})`,
  ];
  const pointsHome = Number(s.home.points);
  const pointsAway = Number(s.away.points);
  if (Number.isFinite(pointsHome) && Number.isFinite(pointsAway)) {
    evidence.push(`Points gap at kick-off: ${Math.abs(pointsHome - pointsAway)}`);
  }
  factors.push({ side: 'match', title: 'Table position before kick-off', evidence });
}

function readChanceQuality(record, factors, gaps) {
  const xg = pair(record, 'expectedGoals');
  const shots = pair(record, 'totalShotsOnGoal');
  const onTarget = pair(record, 'shotsOnGoal');
  const bigChances = pair(record, 'bigChanceCreated');
  const possession = pair(record, 'ballPossession');

  if (!xg && !shots) {
    gaps.push('in-match shot/xG data missing');
    return;
  }
  if (xg) {
    const goalsHome = Number(record.homeScore);
    const goalsAway = Number(record.awayScore);
    const diff = (Number(xg.home) || 0) - (Number(xg.away) || 0);
    factors.push({
      side: 'match',
      title: 'Chance quality (xG)',
      evidence: [
        `${record.home} ${fmt(xg.home)} xG vs ${record.away} ${fmt(xg.away)} xG${xg.source === 'soccerway' ? ' (Soccerway)' : ''}`,
        Number.isFinite(goalsHome) && Number.isFinite(goalsAway)
          ? `Goals against xG: ${record.home} ${goalsHome} (${fmt(goalsHome - (Number(xg.home) || 0), 2)}), ${record.away} ${goalsAway} (${fmt(goalsAway - (Number(xg.away) || 0), 2)})`
          : 'Final score unavailable for the xG comparison',
        Math.abs(diff) < 0.35
          ? 'Chance quality was close, so the result was decided by finishing or by single moments'
          : `${diff > 0 ? record.home : record.away} created the clearly better chances`,
      ],
    });
  }

  const xgot = findSoccerwayStat(record, /xgot|xg on target/i);
  const prevented = findSoccerwayStat(record, /goals prevented/i);
  if (xgot || prevented) {
    const evidence = [];
    if (xgot) evidence.push(`xG on target: ${record.home} ${fmt(xgot.home)} vs ${record.away} ${fmt(xgot.away)}`);
    if (prevented) evidence.push(`Goals prevented by goalkeepers: ${record.home} ${fmt(prevented.home)} vs ${record.away} ${fmt(prevented.away)}`);
    const goalsHome = Number(record.homeScore);
    const goalsAway = Number(record.awayScore);
    if (xgot && Number.isFinite(goalsHome) && Number.isFinite(goalsAway) && xgot.home !== null && xgot.away !== null) {
      evidence.push(`Actual goals minus post-shot xG: ${record.home} ${fmt(goalsHome - xgot.home, 2)}, ${record.away} ${fmt(goalsAway - xgot.away, 2)}`);
    }
    factors.push({ side: 'match', title: 'Finishing quality (post-shot xG)', evidence });
  }
  if (shots) {
    const evidence = [
      `Shots: ${shots.home} vs ${shots.away}`,
    ];
    if (onTarget) evidence.push(`On target: ${onTarget.home} vs ${onTarget.away}`);
    if (bigChances) evidence.push(`Big chances: ${bigChances.home} vs ${bigChances.away}`);
    if (onTarget && Number(onTarget.home) + Number(onTarget.away) > 0) {
      const conversionHome = (Number(record.homeScore) / Math.max(1, Number(onTarget.home))) * 100;
      const conversionAway = (Number(record.awayScore) / Math.max(1, Number(onTarget.away))) * 100;
      evidence.push(`Goals per shot on target: ${record.home} ${Math.round(conversionHome)}%, ${record.away} ${Math.round(conversionAway)}%`);
    }
    if (possession) {
      evidence.push(`Possession: ${possession.home}% vs ${possession.away}%`);
      if (onTarget && Number(possession.home) - Number(possession.away) >= 15) {
        const dominant = Number(possession.home) > Number(possession.away) ? 'home' : 'away';
        const dominantTeam = dominant === 'home' ? record.home : record.away;
        const dominantOnTarget = dominant === 'home' ? Number(onTarget.home) : Number(onTarget.away);
        const otherOnTarget = dominant === 'home' ? Number(onTarget.away) : Number(onTarget.home);
        evidence.push(
          dominantOnTarget < otherOnTarget
            ? `${dominantTeam} had far more of the ball but fewer shots on target`
            : `${dominantTeam} turned its possession into the larger share of shots on target`,
        );
      }
    }
    factors.push({ side: 'match', title: 'Chance creation and finishing', evidence });
  }
}

function readTimeline(record, factors, gaps) {
  const goals = record.matchEvents?.goals || [];
  if (!goals.length) {
    if (record.homeScore === 0 && record.awayScore === 0) {
      factors.push({ side: 'match', title: 'Scoring timeline', evidence: ['0–0: neither side scored'] });
    } else {
      gaps.push('goal timeline missing (no Soccerway incidents)');
    }
    return;
  }

  const evidence = [];
  const first = goals[0];
  evidence.push(
    `First goal ${first.minute || '?'}: ${first.player || 'unknown scorer'} (${teamFor(first.side, record)})${first.assist ? `, assisted by ${first.assist}` : ''}${first.score ? ` — ${first.score.home}-${first.score.away}` : ''}`,
  );
  for (const goal of goals.slice(1)) {
    evidence.push(
      `${goal.minute || '?'} ${goal.player || 'unknown scorer'} (${teamFor(goal.side, record)})${goal.assist ? `, assist ${goal.assist}` : ''}${goal.score ? ` — ${goal.score.home}-${goal.score.away}` : ''}`,
    );
  }
  const opener = goals[0]?.side;
  const won = record.outcome === '1' ? 'home' : record.outcome === '2' ? 'away' : 'X';
  evidence.push(
    record.outcome === 'X'
      ? 'The side that scored first did not win'
      : opener === won
        ? 'The side that scored first went on to win'
        : 'The side that scored first lost',
  );
  factors.push({ side: 'match', title: 'How the scoreline was built', evidence });

  const disallowed = record.matchEvents?.disallowed || [];
  if (disallowed.length) {
    factors.push({
      side: 'match',
      title: 'Goals ruled out',
      evidence: disallowed.map(
        (entry) => `${entry.minute || '?'} ${entry.player || 'unknown player'} (${teamFor(entry.side, record)}) — ${entry.reason || entry.type || 'disallowed'}`,
      ),
    });
  }
}

function readDiscipline(record, factors) {
  const cards = record.matchEventCards || record.matchEvents?.cards || [];
  const yellow = pair(record, 'yellowCards');
  if (!cards.length && !yellow) return;
  const evidence = [];
  if (yellow) evidence.push(`Yellow cards: ${yellow.home} vs ${yellow.away}`);
  const reds = cards.filter((card) => card.color === 'red');
  if (reds.length) {
    evidence.push(...reds.map((card) => `${card.minute || '?'} red card — ${card.player || 'unknown'} (${teamFor(card.side, record)}) ${card.reason ? `· ${card.reason}` : ''}`));
  }
  if (!evidence.length) return;
  factors.push({ side: 'match', title: 'Discipline', evidence });
}

function readAvailability(record, factors) {
  const availability = record.availability;
  if (!availability) return;
  for (const side of ['home', 'away']) {
    const rows = availability[side] || [];
    if (!rows.length) continue;
    const name = side === 'home' ? record.home : record.away;
    factors.push({
      side,
      title: `${name} availability (captured with this record)`,
      evidence: rows.slice(0, 8).map(
        (row) => `${row.name}${row.position ? ` (${row.position})` : ''} — ${row.status}${row.reason ? `: ${row.reason}` : ''}${row.note ? `, ${row.note}` : ''}`,
      ),
    });
  }
}

function readHeadToHead(record, factors) {
  const h2h = record.h2h;
  if (!h2h || !h2h.totalMeetings) return;
  factors.push({
    side: 'match',
    title: 'Head-to-head before kick-off',
    evidence: [
      `Last ${h2h.total || h2h.totalMeetings} meetings: ${h2h.wins}W ${h2h.draws}D ${h2h.losses}L from ${record.home}'s perspective`,
      h2h.wins >= 4 && record.outcome !== '1'
        ? `${record.home}'s head-to-head dominance did not carry into this match`
        : 'Head-to-head history is context only; it is not used as a cause on its own',
    ],
  });
}

function readGoalMarkets(record, factors, gaps) {
  const totalGoals = Number(record.homeScore) + Number(record.awayScore);
  const evidence = [];
  if (Number.isFinite(totalGoals)) evidence.push(`${totalGoals} goals in the match`);

  const ou = marketBoard(record, 'ou');
  if (ou?.lines?.length) {
    const line25 = ou.lines.find((line) => String(line.line) === '2.5');
    if (line25) {
      const over = line25.best?.[(ou.columns || []).indexOf('Over')];
      const under = line25.best?.[(ou.columns || []).indexOf('Under')];
      evidence.push(`Over/Under 2.5 priced ${fmt(over?.value)} / ${fmt(under?.value)} — ${totalGoals > 2.5 ? 'Over' : 'Under'} landed`);
    }
    const lines = ou.lines.filter((line) => line.line !== null).length;
    evidence.push(`${lines} goal lines were priced before kick-off`);
  } else {
    gaps.push('Over/Under prices missing');
  }

  const bts = marketBoard(record, 'bts');
  if (bts?.lines?.length) {
    const yes = bts.lines[0].best?.[(bts.columns || []).indexOf('Yes')];
    const both = Number(record.homeScore) > 0 && Number(record.awayScore) > 0;
    evidence.push(`Both teams to score priced ${fmt(yes?.value)} — ${both ? 'Yes' : 'No'} landed`);
  }

  if (evidence.length) factors.push({ side: 'market', title: 'Goals markets vs what happened', evidence });
}

function readOtherMarkets(record, factors) {
  const board = (key) => marketBoard(record, key);

  const dc = board('dc');
  if (dc?.lines?.length) {
    const columns = dc.columns || [];
    const landed = record.outcome === '1' ? ['1X', '12'] : record.outcome === 'X' ? ['1X', 'X2'] : ['12', 'X2'];
    const evidence = columns.map((column) => {
      const best = boardPrice(dc, column, '');
      return `${column} ${fmt(best?.value)}${landed.includes(column) ? ' ✓' : ''}`;
    });
    factors.push({ side: 'market', title: 'Double chance board', evidence });
  }

  const dnb = board('dnb');
  if (dnb?.lines?.length && record.outcome !== 'X') {
    const column = record.outcome === '1' ? '1' : '2';
    const best = boardPrice(dnb, column, '');
    if (best) {
      factors.push({
        side: 'market',
        title: 'Draw-no-bet board',
        evidence: [
          `${column} ${fmt(best.value)} — ${teamFor(column, record)} won, so draw-no-bet ${column} landed`,
        ],
      });
    }
  }

  const ah = board('ah');
  if (ah?.hasLines) {
    const lines = ah.lines.filter((line) => line.line !== null);
    if (lines.length) {
      const sample = lines.slice(Math.max(0, Math.floor(lines.length / 2) - 1), Math.floor(lines.length / 2) + 2);
      factors.push({
        side: 'market',
        title: 'Asian handicap board',
        evidence: sample.map((line) => {
          const home = line.best?.[(ah.columns || []).indexOf('1')];
          const away = line.best?.[(ah.columns || []).indexOf('2')];
          return `Line ${line.line}: 1 ${fmt(home?.value)} / 2 ${fmt(away?.value)}`;
        }),
      });
    }
  }
}

export function buildExplanation(record) {
  const factors = [];
  const gaps = [];

  const market = readMarket(record, factors, gaps);
  readForm(record, factors, gaps);
  readTable(record, factors, gaps);
  readChanceQuality(record, factors, gaps);
  readTimeline(record, factors, gaps);
  readDiscipline(record, factors);
  readAvailability(record, factors);
  readHeadToHead(record, factors);
  readGoalMarkets(record, factors, gaps);
  readOtherMarkets(record, factors);

  if (!record.matchEvents) gaps.push('Soccerway incidents unavailable');
  if (!record.preMatch?.home?.players?.length && !record.preMatch?.away?.players?.length) {
    gaps.push('player-level form unavailable');
  }
  if (!record.lineups?.home && !record.lineups?.away) gaps.push('line-ups unavailable');

  const scoreline = `${record.home} ${record.homeScore ?? '?'}–${record.awayScore ?? '?'} ${record.away}`;
  const parts = [`${scoreline} — ${outcomeLabel(record.outcome)}.`];

  if (market) {
    parts.push(
      market.landed
        ? `The market's shortest price (${market.favourite}) landed.`
        : `${market.favourite} was the shortest price and did not land.`,
    );
  }

  const xg = pair(record, 'expectedGoals');
  if (xg) parts.push(`xG: ${record.home} ${fmt(xg.home)} vs ${record.away} ${fmt(xg.away)}.`);

  const onTarget = pair(record, 'shotsOnGoal');
  if (onTarget) parts.push(`Shots on target: ${onTarget.home} vs ${onTarget.away}.`);

  const goals = record.matchEvents?.goals || [];
  if (goals.length) {
    parts.push(
      `First goal: ${goals[0].player || 'unknown'} (${teamFor(goals[0].side, record)}) on ${goals[0].minute || '?'}.`,
    );
  }

  const formDiff = (() => {
    const home = record.preMatch?.home?.overall?.ppg;
    const away = record.preMatch?.away?.overall?.ppg;
    if (home === null || away === null || home === undefined || away === undefined) return null;
    return { home, away, diff: Math.abs(home - away) };
  })();
  if (formDiff) {
    parts.push(
      `Pre-match PPG: ${record.home} ${formDiff.home} vs ${record.away} ${formDiff.away} (current match excluded).`,
    );
  }

  const headline = (() => {
    if (!market) return `${scoreline} — limited pre-match data stored.`;
    const lead = market.landed
      ? `${market.favourite} justified the shortest price`
      : `${market.favourite} failed as the shortest price`;
    if (xg) return `${scoreline}: ${lead}; xG ${fmt(xg.home)}–${fmt(xg.away)}.`;
    return `${scoreline}: ${lead}.`;
  })();

  return {
    outcome: record.outcome || null,
    outcomeLabel: outcomeLabel(record.outcome),
    headline,
    summary: parts.join(' '),
    market,
    factors,
    dataGaps: [...new Set(gaps)],
    generatedAt: new Date().toISOString(),
    basis:
      'Derived only from stored closing odds, pre-match form/table snapshots (current match excluded), in-match stats and Soccerway incidents. No narrative inference.',
  };
}
