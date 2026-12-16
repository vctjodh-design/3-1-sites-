/**
 * What the live match simulation is fed.
 *
 * A prediction is fed from StatsHub at the moment it is asked for: `live`
 * (built by lib/simLive.js) replaces the stored form window, so the last 20
 * matches and the team news are the site's current ones. Everything below
 * describes the stored fallback, used when StatsHub cannot supply the fixture
 * and the caller reports why.
 *
 * Every side gets its last N real matches one by one — not a season average.
 * Each match arrives with the whole StatsHub performance line (goals, corners,
 * shots, cards, crosses, big chances created/missed/scored, xG, shots on and
 * off target, the inside/outside-box split, clearances, dispossessions, errors
 * leading to a shot or a goal, fouls, keeper saves, interceptions, tackles,
 * free kicks, goal kicks, throw-ins, possession, offsides, passes, touches in
 * the opponent box), the referee who took it, and the players who played in it
 * with their minutes, goals, assists, cards and rating. The league snapshot
 * (rank, played, points, goal difference) and the injuries / suspensions
 * recorded as of then are carried beside it.
 *
 * Sources, all already in data/history.sqlite:
 *
 *   matches.body.form[side].matches   StatsHub's per-match record written with
 *                                     every processed fixture: one row per
 *                                     match, up to 20, with the full stat set
 *   matches.body.standings[side]      the league snapshot stored beside it
 *   upcoming_fixtures.history[side]   the pre-match card's own recent rows, so
 *                                     matches played after the last processed
 *                                     fixture are not missing
 *   player_match_stats                who played in each of those matches
 *   match_facts                       the referee and the canonical match key
 *
 * A row is only ever taken when its kick-off is strictly before the fixture
 * being simulated: the match the viewer is about to watch never feeds itself.
 * A value the record does not hold stays null and is reported as missing; it is
 * never filled in with a guess.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DB_FILE = path.join(__dirname, '..', 'data', 'history.sqlite');

export const HISTORY_LIMIT = 20;
const CACHE_MS = 5 * 60 * 1000;

/** Every per-match value a StatsHub form row can hold, in display order. */
export const MATCH_STAT_KEYS = [
  'goals',
  'possession',
  'expectedGoals',
  'shots',
  'onTarget',
  'offTarget',
  'insideBox',
  'outsideBox',
  'blockedShots',
  'bigChances',
  'bigChancesMissed',
  'bigChancesScored',
  'corners',
  'crosses',
  'touchesInOppBox',
  'passes',
  'passAccuracy',
  'finalThirdEntries',
  'tackles',
  'interceptions',
  'clearances',
  'saves',
  'recoveries',
  'dispossessed',
  'errorsLeadingToShot',
  'errorsLeadingToGoal',
  'fouls',
  'offsides',
  'yellowCards',
  'redCards',
  'freeKicks',
  'goalKicks',
  'throwIns',
];

const blankStats = () => Object.fromEntries(MATCH_STAT_KEYS.map((key) => [key, null]));

let db = null;
let statements = null;
const cache = new Map();

function ensureDb() {
  if (db !== null) return db;
  if (!fs.existsSync(DB_FILE)) return (db = false);
  try {
    db = new Database(DB_FILE, { readonly: true, fileMustExist: true });
    statements = {
      latestBody: db.prepare(
        `SELECT key, date, body FROM matches
          WHERE (home = ? OR away = ?) AND body IS NOT NULL AND date < ?
          ORDER BY date DESC LIMIT 1`,
      ),
      // The bookmaker shortens names ("San Jose" for "San Jose Earthquakes"), so
      // the same club is also found through the canonical team id on its stored
      // fixtures. Six are read so a snapshot with standings or a fresher form
      // window can be found even when the newest one has neither.
      bodiesByTeam: db.prepare(
        `SELECT m.key, m.date, m.body, f.home_team_id, f.away_team_id
           FROM match_facts f JOIN matches m ON m.key = f.match_key
          WHERE (f.home_team_id = ? OR f.away_team_id = ?)
            AND m.body IS NOT NULL AND m.date < ?
          ORDER BY m.date DESC LIMIT 6`,
      ),
      teamsByName: db.prepare(
        'SELECT team_id, canonical_name FROM teams WHERE lower(canonical_name) = lower(?) LIMIT 5',
      ),
      matchNames: db.prepare('SELECT home, away, league FROM matches WHERE key = ?'),
      upcoming: db.prepare('SELECT key, date, history FROM upcoming_fixtures WHERE key = ?'),
      // The referee per stored match, for the dates a side's last N fall on.
      referees: db.prepare(
        `SELECT m.date, f.match_key, f.referee
           FROM match_facts f JOIN matches m ON m.key = f.match_key
          WHERE (f.home_team_id = ? OR f.away_team_id = ?)
            AND m.date >= ? AND m.date <= ?`,
      ),
      // Every player who appeared for this club on those dates.
      players: db.prepare(
        `SELECT s.date, s.match_key, s.player_id, s.position, s.started, s.minutes,
                s.goals, s.assists, s.shots, s.key_passes, s.tackles, s.saves,
                s.yellow, s.red, s.rating, p.canonical_name AS name
           FROM player_match_stats s LEFT JOIN players p ON p.player_id = s.player_id
          WHERE s.team_id = ? AND s.date >= ? AND s.date <= ?
          ORDER BY s.date DESC, s.minutes DESC`,
      ),
    };
  } catch {
    db = false;
  }
  return db;
}

const norm = (value) =>
  String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

const num = (value) => {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};

function isoFromEpoch(seconds) {
  const n = Number(seconds);
  if (!Number.isFinite(n) || n <= 0) return null;
  return new Date(n * 1000).toISOString().slice(0, 10);
}

function shiftDate(date, days) {
  const stamp = Date.parse(`${date}T12:00:00Z`);
  if (!Number.isFinite(stamp)) return date;
  return new Date(stamp + days * 86400000).toISOString().slice(0, 10);
}

function daysApart(a, b) {
  const left = Date.parse(`${a}T12:00:00Z`);
  const right = Date.parse(`${b}T12:00:00Z`);
  if (!Number.isFinite(left) || !Number.isFinite(right)) return Infinity;
  return Math.abs(left - right) / 86400000;
}

const STAT_ALIASES = {
  expectedGoals: ['expectedGoals', 'xg'],
  onTarget: ['onTarget', 'shotsOnGoal'],
  offTarget: ['offTarget', 'shotsOffGoal'],
  insideBox: ['insideBox', 'totalShotsInsideBox'],
  outsideBox: ['outsideBox', 'totalShotsOutsideBox'],
  shots: ['shots', 'totalShotsOnGoal'],
  possession: ['possession', 'ballPossession'],
  passAccuracy: ['passAccuracy', 'pass_accuracy'],
};

/** Read one stored integer/float from StatsHub's stat object. */
function statValue(raw, key) {
  const stats = raw || {};
  for (const alias of STAT_ALIASES[key] || [key]) {
    const value = num(stats[alias]);
    if (value !== null) return value;
  }
  return null;
}

/** The whole per-match stat line as stored, never averaged. */
function statsFrom(raw, scoreFor) {
  const stats = blankStats();
  for (const key of MATCH_STAT_KEYS) {
    if (key === 'goals') continue;
    stats[key] = statValue(raw, key);
  }
  stats.goals = scoreFor;
  return stats;
}

/** Shape one stored form match the way the context and the viewer both read it. */
function rowFromForm(match) {
  const home = num(match?.score?.home);
  const away = num(match?.score?.away);
  const isHome = Boolean(match?.isHome);
  const scoreFor = home === null || away === null ? null : isHome ? home : away;
  const scoreAgainst = home === null || away === null ? null : isHome ? away : home;
  const stats = statsFrom(match?.stats, scoreFor);
  return {
    date: isoFromEpoch(match?.kickoff) || (match?.date ? String(match.date).slice(0, 10) : null),
    opponent: match?.opponent || '',
    venue: isHome ? 'H' : 'A',
    competition: match?.competition || '',
    scoreFor,
    scoreAgainst,
    result: match?.result ? String(match.result).toUpperCase() : null,
    referee: match?.referee || null,
    stats,
    players: [],
    // Flat copies the engine and the compact table read directly.
    xg: stats.expectedGoals,
    shots: stats.shots,
    onTarget: stats.onTarget,
    offTarget: stats.offTarget,
    bigChances: stats.bigChances,
    possession: stats.possession,
    passAccuracy: stats.passAccuracy,
    corners: stats.corners,
    crosses: stats.crosses,
    tackles: stats.tackles,
    interceptions: stats.interceptions,
    clearances: stats.clearances,
    saves: stats.saves,
    fouls: stats.fouls,
    yellowCards: stats.yellowCards,
    redCards: stats.redCards,
  };
}

/** Shape one `upcoming_fixtures.history` row; the sides are stored home/away. */
function rowFromHistory(row, names = null) {
  const isHome = Number(row?.is_home) === 1;
  const home = num(row?.home_score);
  const away = num(row?.away_score);
  const scoreFor = home === null || away === null ? null : isHome ? home : away;
  const scoreAgainst = home === null || away === null ? null : isHome ? away : home;
  const result =
    scoreFor === null || scoreAgainst === null
      ? null
      : scoreFor > scoreAgainst
        ? 'W'
        : scoreFor < scoreAgainst
          ? 'L'
          : 'D';
  const stats = statsFrom(
    {
      expectedGoals: row?.xg,
      shots: row?.shots,
      shotsOnGoal: row?.shots_on_target,
      bigChancesCreated: row?.big_chances,
      ballPossession: row?.possession,
      pass_accuracy: row?.pass_accuracy,
      cornerKicks: row?.corners,
      totalTackle: row?.tackles,
      interceptionWon: row?.interceptions,
    },
    scoreFor,
  );
  return {
    date: row?.date ? String(row.date).slice(0, 10) : null,
    // The card stores the score and the venue; the opponent is read back from
    // the stored match so the row names the club, not a blank.
    opponent: names ? (isHome ? names.away : names.home) : '',
    venue: isHome ? 'H' : 'A',
    competition: names?.league || '',
    scoreFor,
    scoreAgainst,
    result,
    referee: null,
    stats,
    players: [],
    xg: stats.expectedGoals,
    shots: stats.shots,
    onTarget: stats.onTarget,
    offTarget: stats.offTarget,
    bigChances: stats.bigChances,
    possession: stats.possession,
    passAccuracy: stats.passAccuracy,
    corners: stats.corners,
    crosses: stats.crosses,
    tackles: stats.tackles,
    interceptions: stats.interceptions,
    clearances: null,
    saves: null,
    fouls: null,
    yellowCards: null,
    redCards: null,
  };
}

/** The row a stored match on `date` belongs to, allowing the day's timezone drift. */
function rowOnDate(rows, date) {
  const exact = rows.find((row) => row.date === date);
  if (exact) return exact;
  return rows.find((row) => row.date && daysApart(row.date, date) <= 1) || null;
}

/**
 * Attach the referee and the per-player lines to the matches already collected.
 * Both come from stored match keys, joined to each row by its date, so a row
 * that has no stored match simply keeps nulls.
 */
function attachDetails(rows, teamIds, from, to) {
  if (!rows.length || !statements || !teamIds.length) return;
  const seen = new Set();
  for (const teamId of teamIds) {
    for (const hit of statements.referees.all(teamId, teamId, from, to)) {
      const row = rowOnDate(rows, hit.date);
      if (row && !row.referee) row.referee = hit.referee || null;
    }
    for (const player of statements.players.all(teamId, from, to)) {
      const row = rowOnDate(rows, player.date);
      if (!row) continue;
      const key = `${row.date}|${player.player_id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      row.players.push({
        name: player.name || player.player_id,
        position: player.position || '',
        started: Number(player.started) === 1,
        minutes: num(player.minutes),
        goals: num(player.goals),
        assists: num(player.assists),
        shots: num(player.shots),
        keyPasses: num(player.key_passes),
        tackles: num(player.tackles),
        saves: num(player.saves),
        yellow: num(player.yellow),
        red: num(player.red),
        rating: num(player.rating),
      });
    }
  }
  for (const row of rows) {
    row.players.sort((a, b) => (b.minutes || 0) - (a.minutes || 0) || (b.rating || 0) - (a.rating || 0));
    row.playerCount = row.players.length;
    row.starterCount = row.players.filter((p) => p.started).length;
    const rated = row.players.filter((p) => p.rating !== null);
    row.teamRating = rated.length ? rated.reduce((sum, p) => sum + p.rating, 0) / rated.length : null;
  }
}

/**
 * Walk the sequence, most recent first. Each match counts a little less than the
 * one after it, which keeps the run of form visible without collapsing the 20
 * matches into one average. The walk keeps every dimension the record holds;
 * only what the engine reads is folded into the factors below.
 */
function walk(rows) {
  let weight = 0;
  const sum = {
    goalsFor: 0,
    goalsAgainst: 0,
    xg: 0,
    xgWeight: 0,
    shots: 0,
    shotsWeight: 0,
    onTarget: 0,
    onTargetWeight: 0,
    press: 0,
    pressWeight: 0,
    box: 0,
    boxWeight: 0,
    big: 0,
    bigWeight: 0,
    setPieces: 0,
    setPiecesWeight: 0,
    corners: 0,
    cornersWeight: 0,
    yellows: 0,
    yellowsWeight: 0,
    rating: 0,
    ratingWeight: 0,
    cards: 0,
    cardsWeight: 0,
  };
  const record = { played: 0, wins: 0, draws: 0, losses: 0, goalsFor: 0, goalsAgainst: 0 };
  rows.forEach((row, index) => {
    const w = Math.pow(0.94, index);
    const gf = row.scoreFor;
    const ga = row.scoreAgainst;
    if (gf !== null && ga !== null) {
      record.played += 1;
      record.goalsFor += gf;
      record.goalsAgainst += ga;
      if (gf > ga) record.wins += 1;
      else if (gf < ga) record.losses += 1;
      else record.draws += 1;
      sum.goalsFor += gf * w;
      sum.goalsAgainst += ga * w;
      weight += w;
    }
    if (row.xg !== null && gf !== null) {
      sum.xg += row.xg * w;
      sum.xgWeight += w;
    }
    if (row.shots !== null) {
      sum.shots += row.shots * w;
      sum.shotsWeight += w;
    }
    if (row.onTarget !== null) {
      sum.onTarget += row.onTarget * w;
      sum.onTargetWeight += w;
    }
    if (row.tackles !== null || row.interceptions !== null) {
      sum.press += ((row.tackles || 0) + (row.interceptions || 0)) * w;
      sum.pressWeight += w;
    }
    const inside = row.stats?.insideBox;
    const outside = row.stats?.outsideBox;
    if (inside !== null && outside !== null && inside + outside > 0) {
      sum.box += (inside / (inside + outside)) * w;
      sum.boxWeight += w;
    }
    if (row.stats?.bigChances !== null) {
      sum.big += row.stats.bigChances * w;
      sum.bigWeight += w;
    }
    if (row.corners !== null || row.crosses !== null) {
      sum.setPieces += ((row.corners || 0) + (row.crosses || 0)) * w;
      sum.setPiecesWeight += w;
    }
    // Corners and cards keep their own averages: the two markets beside the
    // goals are read from these, not from the corners-plus-crosses blend that
    // only describes how much of a side's play is set-piece based.
    if (row.corners !== null) {
      sum.corners += row.corners * w;
      sum.cornersWeight += w;
    }
    if (row.yellowCards !== null) {
      sum.yellows += row.yellowCards * w;
      sum.yellowsWeight += w;
    }
    if (row.teamRating !== null && row.teamRating !== undefined) {
      sum.rating += row.teamRating * w;
      sum.ratingWeight += w;
    }
    if (row.yellowCards !== null || row.redCards !== null) {
      sum.cards += ((row.yellowCards || 0) + (row.redCards || 0) * 2) * w;
      sum.cardsWeight += w;
    }
  });

  const per = (total, at) => (at ? total / at : null);
  const goalsPer = per(sum.goalsFor, weight);
  const againstPer = per(sum.goalsAgainst, weight);
  const xgPer = per(sum.xg, sum.xgWeight);
  const shotsPer = per(sum.shots, sum.shotsWeight);
  const onTargetPer = per(sum.onTarget, sum.onTargetWeight);
  const pressPer = per(sum.press, sum.pressWeight);
  const boxShare = per(sum.box, sum.boxWeight);
  const bigPer = per(sum.big, sum.bigWeight);
  const setPiecePer = per(sum.setPieces, sum.setPiecesWeight);
  const cornersPer = per(sum.corners, sum.cornersWeight);
  const yellowsPer = per(sum.yellows, sum.yellowsWeight);
  const ratingPer = per(sum.rating, sum.ratingWeight);
  const cardsPer = per(sum.cards, sum.cardsWeight);
  const xgPerShot = xgPer !== null && shotsPer ? xgPer / shotsPer : null;
  const saveRate =
    againstPer !== null && againstPer > 0
      ? rows.reduce((acc, row) => {
          if (row.saves === null || row.scoreAgainst === null) return acc;
          return acc + row.saves / (row.saves + row.scoreAgainst || 1);
        }, 0) / Math.max(1, rows.filter((row) => row.saves !== null && row.scoreAgainst !== null).length)
      : null;

  const clampFactor = (value, lo, hi) => (value === null ? 1 : Math.min(hi, Math.max(lo, value)));

  return {
    record,
    perMatch: {
      goalsFor: goalsPer,
      goalsAgainst: againstPer,
      xg: xgPer,
      shots: shotsPer,
      onTarget: onTargetPer,
      press: pressPer,
      boxShare,
      bigChances: bigPer,
      setPieces: setPiecePer,
      corners: cornersPer,
      yellowCards: yellowsPer,
      cards: cardsPer,
      xgPerShot,
      saveRate,
      rating: ratingPer,
    },
    // The engine reads these numbers; each one is measured against the window
    // itself, so a side that converts, shoots, presses or leaks differently
    // from its expected goals is simulated that way.
    factors: {
      finish: clampFactor(xgPer && goalsPer !== null ? goalsPer / xgPer : null, 0.6, 1.7),
      shoot: clampFactor(shotsPer === null ? null : shotsPer / 12, 0.6, 1.5),
      press: clampFactor(pressPer === null ? null : pressPer / 24, 0.6, 1.4),
      leak: clampFactor(againstPer === null ? null : againstPer / 1.35, 0.6, 1.6),
      quality: clampFactor(xgPerShot === null ? null : xgPerShot / 0.11, 0.7, 1.35),
      big: clampFactor(bigPer === null ? null : bigPer / 2.2, 0.7, 1.35),
      setpiece: clampFactor(setPiecePer === null ? null : setPiecePer / 10, 0.7, 1.3),
      squad: clampFactor(ratingPer === null ? null : ratingPer / 6.85, 0.88, 1.12),
    },
  };
}

function collectSide(names, fixture, side, liveSide = null) {
  const teamNames = [...new Set(names.filter(Boolean))];
  const rows = [];
  // A live snapshot is what the simulation is fed: the matches come from
  // StatsHub fetched for this run, and the stored form window is not read.
  const liveMatches = Array.isArray(liveSide?.matches) ? liveSide.matches : [];
  const useStoredForm = liveMatches.length === 0;
  const seen = new Set();
  const teamIds = [];
  let standings = null;
  let league = '';
  let asOf = null;
  let source = null;

  const push = (row) => {
    if (!row || !row.date) return;
    if (fixture.date && !(row.date < fixture.date)) return;
    // Same match, two sources, two spellings of the opponent: the date, venue
    // and score identify it.
    const key = `${row.date}|${row.venue}|${row.scoreFor}-${row.scoreAgainst}`;
    if (seen.has(key)) return;
    // One source dates a match by the bookmaker's local day and the other by UTC,
    // so the same match can arrive a day apart; the venue, score and opponent
    // still make it one row.
    const stamp = Date.parse(`${row.date}T12:00:00Z`);
    const head = norm(row.opponent).split(' ')[0];
    const twin = rows.find((other) => {
      if (other.venue !== row.venue) return false;
      if (other.scoreFor !== row.scoreFor || other.scoreAgainst !== row.scoreAgainst) return false;
      if (!head || norm(other.opponent).split(' ')[0] !== head) return false;
      const otherStamp = Date.parse(`${other.date}T12:00:00Z`);
      return Number.isFinite(stamp) && Number.isFinite(otherStamp) && Math.abs(stamp - otherStamp) <= 1.5 * 86400000;
    });
    if (twin) return;
    seen.add(key);
    rows.push(row);
  };

  if (!useStoredForm) {
    liveMatches.forEach((match) => push(rowFromForm(match)));
    source = liveSide.source || 'StatsHub — fetched for this run';
  }

  const database = ensureDb();
  if (database) {
    // One readable record: its body, the side this club is on in it, and the date
    // the snapshot was written.
    const take = (hit, storedSide) => {
      let body = null;
      try {
        body = JSON.parse(hit.body);
      } catch {
        return;
      }
      const formSide = body.form?.[storedSide];
      if (useStoredForm && formSide) {
        const list = Array.isArray(formSide.matches) ? formSide.matches : [];
        list.forEach((match) => push(rowFromForm(match)));
        source = source || 'matches.body — the pre-match record stored for a processed fixture';
      }
      if (!standings && body.standings?.[storedSide]) {
        const s = body.standings[storedSide];
        standings = {
          rank: num(s.rank),
          played: num(s.played),
          points: num(s.points),
          goalDifference: num(s.goalDifference),
          form: Array.isArray(s.form) ? s.form.map((r) => String(r).toUpperCase()) : [],
          league: body.league || '',
          asOf: hit.date,
        };
        league = body.league || '';
      }
      asOf = asOf && asOf > hit.date ? asOf : hit.date;
    };

    const deadline = fixture.date || '9999-12-31';
    for (const name of teamNames) {
      const hit = statements.latestBody.get(name, name, deadline);
      if (!hit) continue;
      let body = null;
      try {
        body = JSON.parse(hit.body);
      } catch {
        continue;
      }
      const storedSide = norm(body.home) === norm(name) ? 'home' : norm(body.away) === norm(name) ? 'away' : null;
      if (storedSide) take(hit, storedSide);
      if (rows.length >= HISTORY_LIMIT) break;
    }

    // Same club, different spelling: follow the canonical team id.
    if (!rows.length || !standings || rows.length < HISTORY_LIMIT) {
      const ids = new Set();
      for (const name of teamNames) {
        for (const row of statements.teamsByName.all(name)) ids.add(row.team_id);
      }
      for (const teamId of ids) {
        for (const hit of statements.bodiesByTeam.all(teamId, teamId, deadline)) {
          const storedSide = hit.home_team_id === teamId ? 'home' : 'away';
          take(hit, storedSide);
          if (rows.length >= HISTORY_LIMIT && standings) break;
        }
        if (rows.length >= HISTORY_LIMIT && standings) break;
      }
    }

    // Matches played after the newest processed fixture are only on the card.
    if (useStoredForm && fixture.key) {
      const card = statements.upcoming.get(fixture.key);
      if (card?.history) {
        try {
          const history = JSON.parse(card.history);
          (history?.[side] || []).forEach((row) => {
            const names = row?.key ? statements.matchNames.get(row.key) || null : null;
            push(rowFromHistory(row, names));
          });
          if (card.date) asOf = asOf && asOf > card.date ? asOf : card.date;
        } catch {
          /* the card is optional */
        }
      }
    }

    // The canonical ids behind those names, for the referee and player joins.
    for (const name of teamNames) {
      for (const row of statements.teamsByName.all(name)) {
        if (!teamIds.includes(row.team_id)) teamIds.push(row.team_id);
      }
    }
  }

  rows.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  const sliced = rows.slice(0, HISTORY_LIMIT);
  if (!useStoredForm) asOf = liveSide.asOf || asOf;

  if (useStoredForm && sliced.length && teamIds.length) {
    const dates = sliced.map((row) => row.date).filter(Boolean).sort();
    if (dates.length) {
      attachDetails(sliced, teamIds, shiftDate(dates[0], -1), shiftDate(dates[dates.length - 1], 1));
    }
  }

  const sampled = walk(sliced);

  return {
    name: fixture.home && side === 'home' ? fixture.home : side === 'away' ? fixture.away : teamNames[0],
    matches: sliced,
    record: sampled.record,
    perMatch: sampled.perMatch,
    factors: sampled.factors,
    standings: standings || (league ? { league, asOf } : null),
    asOf,
    live: !useStoredForm,
    // The club's squad when StatsHub listed one, for a club the profile export
    // does not hold; null otherwise, so the profile squad is used.
    squad: !useStoredForm && Array.isArray(liveSide?.squad) ? liveSide.squad : null,
    squadNote: !useStoredForm ? liveSide?.squadNote || null : null,
    source: source || 'no stored pre-match record for this club',
    statsCoverage: sliced.filter((row) => row.xg !== null || row.shots !== null || row.possession !== null).length,
    playerCoverage: sliced.filter((row) => (row.playerCount || 0) > 0).length,
    refereeCoverage: sliced.filter((row) => row.referee).length,
  };
}

/**
 * The full context for one simulation: both sides' last-20 sequences, the
 * league snapshot and the team news. `news` is filled by the caller so this
 * module never invents an injury.
 *
 * `live` is a snapshot fetched from StatsHub for this run (see lib/simLive.js).
 * When it is present its matches are the sequence the engine is fed; the stored
 * record is not read for them and the result is not cached, so the next run
 * asks the site again.
 */
export function buildSimContext({
  home,
  away,
  date,
  key,
  homeNames = [],
  awayNames = [],
  news = {},
  live = null,
} = {}) {
  const cacheKey = [home, away, date, key].join('|');
  if (!live) {
    const hit = cache.get(cacheKey);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.context;
  }

  const fixture = { home, away, date: date || new Date().toISOString().slice(0, 10), key: key || '' };
  const homeSide = collectSide([home, ...homeNames].filter(Boolean), fixture, 'home', live?.home || null);
  const awaySide = collectSide([away, ...awayNames].filter(Boolean), fixture, 'away', live?.away || null);

  const context = {
    date: fixture.date,
    limit: HISTORY_LIMIT,
    statKeys: MATCH_STAT_KEYS,
    live: Boolean(live?.live),
    fetchedAt: live?.live ? live.asOf : null,
    home: { ...homeSide, news: news.home || null },
    away: { ...awaySide, news: news.away || null },
  };
  if (!live) cache.set(cacheKey, { at: Date.now(), context });
  return context;
}
