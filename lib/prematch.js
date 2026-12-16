/**
 * Pre-match team and player profiles.
 *
 * Everything here is deliberately built from matches that happened BEFORE the
 * fixture being processed: the current match is removed by id and by kick-off
 * time, so no figure can leak the result into the "before the match" snapshot.
 */

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function round(value, digits = 3) {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  const factor = 10 ** digits;
  return Math.round(n * factor) / factor;
}

function outcomePoints(result) {
  return result === 'w' ? 3 : result === 'd' ? 1 : 0;
}

function matchRow(entry) {
  const homeScore = num(entry.score?.home);
  const awayScore = num(entry.score?.away);
  const own = entry.isHome ? homeScore : awayScore;
  const against = entry.isHome ? awayScore : homeScore;
  const stats = entry.stats || {};
  const total = own !== null && against !== null ? own + against : null;

  return {
    id: entry.id,
    kickoff: num(entry.kickoff),
    opponent: entry.opponent || '',
    opponentId: entry.opponentId ?? null,
    isHome: Boolean(entry.isHome),
    score: { home: homeScore, away: awayScore },
    result: entry.result || null,
    goalsFor: own,
    goalsAgainst: against,
    totalGoals: total,
    stats: {
      possession: num(stats.possession),
      shots: num(stats.shots),
      onTarget: num(stats.onTarget),
      corners: num(stats.corners),
      fouls: num(stats.fouls),
      yellowCards: num(stats.yellowCards),
      expectedGoals: num(stats.expectedGoals),
      passAccuracy: num(stats.passAccuracy),
    },
  };
}

function aggregate(rows) {
  const totals = { played: 0, wins: 0, draws: 0, losses: 0, goalsFor: 0, goalsAgainst: 0, points: 0, cleanSheets: 0, failedToScore: 0, bothScored: 0, over25: 0 };
  const sums = { possession: 0, shots: 0, onTarget: 0, corners: 0, fouls: 0, yellowCards: 0, expectedGoals: 0, passAccuracy: 0 };
  const counts = { possession: 0, shots: 0, onTarget: 0, corners: 0, fouls: 0, yellowCards: 0, expectedGoals: 0, passAccuracy: 0 };

  for (const row of rows) {
    totals.played += 1;
    if (row.result === 'w') totals.wins += 1;
    else if (row.result === 'd') totals.draws += 1;
    else if (row.result === 'l') totals.losses += 1;
    if (row.goalsFor !== null && row.goalsAgainst !== null) {
      totals.goalsFor += row.goalsFor;
      totals.goalsAgainst += row.goalsAgainst;
      if (row.goalsAgainst === 0) totals.cleanSheets += 1;
      if (row.goalsFor === 0) totals.failedToScore += 1;
      if (row.goalsFor > 0 && row.goalsAgainst > 0) totals.bothScored += 1;
      if (row.totalGoals !== null && row.totalGoals > 2.5) totals.over25 += 1;
    }
    totals.points += outcomePoints(row.result);
    for (const key of Object.keys(sums)) {
      const value = row.stats[key];
      if (value === null) continue;
      sums[key] += value;
      counts[key] += 1;
    }
  }

  const averages = {};
  for (const key of Object.keys(sums)) {
    averages[key] = counts[key] ? round(sums[key] / counts[key], 2) : null;
  }

  return {
    ...totals,
    ppg: totals.played ? round(totals.points / totals.played, 2) : null,
    goalsForPerGame: totals.played ? round(totals.goalsFor / totals.played, 2) : null,
    goalsAgainstPerGame: totals.played ? round(totals.goalsAgainst / totals.played, 2) : null,
    averages,
    statsCoverage: counts.shots,
  };
}

function playerProfile(player, allowedIds, teamNews) {
  const stats = player.stats || {};
  const lines = Object.entries(stats)
    .filter(([id]) => allowedIds.has(String(id)))
    .map(([, value]) => value);

  let minutes = 0;
  let goals = 0;
  let assists = 0;
  let xg = 0;
  let xa = 0;
  let ratingSum = 0;
  let ratingCount = 0;
  let shots = 0;
  let onTarget = 0;
  let keyPasses = 0;
  let cards = 0;
  let appearanceCount = 0;

  for (const line of lines) {
    const mins = num(line.minutesPlayed) || 0;
    minutes += mins;
    if (mins > 0) appearanceCount += 1;
    goals += num(line.goals) || 0;
    assists += num(line.goalAssist) || 0;
    xg += num(line.expectedGoals) || 0;
    xa += num(line.expectedAssists) || 0;
    shots += num(line.shots) || 0;
    onTarget += num(line.onTargetScoringAttempt) || 0;
    keyPasses += num(line.keyPass) || 0;
    cards += (num(line.yellowCard) || 0) + (num(line.redCard) || 0);
    const rating = num(line.rating);
    if (rating !== null && rating > 0) {
      ratingSum += rating;
      ratingCount += 1;
    }
  }

  if (!minutes && !goals && !assists) return null;

  const news = (teamNews || []).find(
    (row) => (row.id && player.id && String(row.id) === String(player.id)) ||
      (row.name && player.fullName && row.name === player.fullName) ||
      (row.name && player.name && row.name === player.name),
  );

  return {
    id: player.id ?? null,
    name: player.name,
    fullName: player.fullName || player.name,
    image: player.image || null,
    position: player.position || '',
    appearances: appearanceCount,
    minutes,
    goals,
    assists,
    xg: round(xg, 2),
    xa: round(xa, 2),
    shots,
    onTarget,
    keyPasses,
    cards,
    rating: ratingCount ? round(ratingSum / ratingCount, 2) : null,
    per90: minutes
      ? {
          goals: round((goals / minutes) * 90, 2),
          assists: round((assists / minutes) * 90, 2),
          xg: round((xg / minutes) * 90, 2),
          xa: round((xa / minutes) * 90, 2),
          shots: round((shots / minutes) * 90, 2),
          keyPasses: round((keyPasses / minutes) * 90, 2),
        }
      : null,
    status: news
      ? { label: news.status, tone: news.tone, reason: news.reason || '', note: news.note || '' }
      : null,
  };
}

/**
 * @param {object} input
 * @param {{matches: object[]}} input.form       StatsHub team form (last N matches)
 * @param {{matches: object[], players: object[]}} input.matrix StatsHub player matrix
 * @param {object[]} input.teamNews
 * @param {number|string} input.fixtureId        current match id, always excluded
 * @param {number} input.kickoff                 current kick-off (unix seconds)
 * @param {'home'|'away'} input.side
 */
export function buildPreMatchProfile({ form, matrix, teamNews, teamId, teamName, fixtureId, kickoff, side }) {
  const currentId = fixtureId ? String(fixtureId) : null;
  const currentKickoff = num(kickoff);

  const rows = (Array.isArray(form?.matches) ? form.matches : [])
    .filter((entry) => entry?.id)
    // The fixture itself must never count as "before the match".
    .filter((entry) => !currentId || String(entry.id) !== currentId)
    .filter((entry) => !currentKickoff || !num(entry.kickoff) || num(entry.kickoff) < currentKickoff)
    .map(matchRow)
    .sort((a, b) => (b.kickoff || 0) - (a.kickoff || 0));

  const allowedIds = new Set(rows.map((row) => String(row.id)));
  const players = (Array.isArray(matrix?.players) ? matrix.players : [])
    .map((player) => playerProfile(player, allowedIds, teamNews))
    .filter(Boolean)
    .sort((a, b) => b.minutes - a.minutes || String(a.name).localeCompare(String(b.name)))
    .slice(0, 20);

  const restDays = currentKickoff && rows[0]?.kickoff
    ? Math.round((currentKickoff - rows[0].kickoff) / 86400)
    : null;

  const congestion = currentKickoff
    ? rows.filter((row) => row.kickoff && currentKickoff - row.kickoff <= 14 * 86400).length
    : null;

  const venueRows = rows.filter((row) => row.isHome === (side === 'home'));

  return {
    side,
    teamId: teamId ?? null,
    teamName: teamName || '',
    fixtureExcluded: currentId,
    matchesConsidered: rows.length,
    formString: rows.slice(0, 5).map((row) => String(row.result || '-').toUpperCase()).join(''),
    overall: aggregate(rows),
    last5: aggregate(rows.slice(0, 5)),
    last10: aggregate(rows.slice(0, 10)),
    atVenue: aggregate(venueRows),
    restDays,
    matchesInLast14Days: congestion,
    recent: rows.slice(0, 6).map((row) => ({
      id: row.id,
      date: row.kickoff ? new Date(row.kickoff * 1000).toISOString().slice(0, 10) : null,
      opponent: row.opponent,
      homeAway: row.isHome ? 'H' : 'A',
      score: row.score,
      result: row.result,
      xg: row.stats.expectedGoals,
      possession: row.stats.possession,
      shots: row.stats.shots,
    })),
    players,
    availability: (Array.isArray(teamNews) ? teamNews : []).map((row) => ({
      name: row.name,
      position: row.position || '',
      status: row.status,
      tone: row.tone,
      reason: row.reason || '',
      note: row.note || '',
    })),
  };
}

/** Join confirmed/predicted XI with this match's squad stats. */
export function enrichLineup(lineup, squad) {
  if (!lineup) return null;
  const byId = new Map((squad || []).filter((p) => p.id).map((p) => [String(p.id), p]));
  const byName = new Map((squad || []).map((p) => [p.name, p]));

  const decorate = (player) => {
    const match = byId.get(String(player.id)) || byName.get(player.name) || null;
    return {
      name: player.name,
      position: player.position || '',
      jersey: player.jersey ?? null,
      image: player.image || null,
      minutes: match?.minutes ?? null,
      goals: match?.goals ?? null,
      assists: match?.assists ?? null,
      rating: match?.rating ?? null,
    };
  };

  return {
    source: lineup.source,
    confirmed: Boolean(lineup.confirmed),
    formation: lineup.formation || '',
    starters: (lineup.starters || []).map(decorate),
    substitutes: (lineup.substitutes || []).map(decorate).slice(0, 12),
  };
}
