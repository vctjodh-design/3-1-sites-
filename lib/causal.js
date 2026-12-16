'use strict';

/**
 * Causal State-Transition & Mechanism Engine.
 *
 * The deep RL model reads a flat five-match block and answers "what usually
 * happens to a side with these numbers". This module answers a different
 * question: "which mechanism produced that, and is it still present now?"
 *
 * Three parts, all from rows the pipeline already stores:
 *
 *   1. MECHANISMS   Post-match causal tags. Every goal is linked to the pathway
 *                   that produced it (cross, rebound, bench, error, penalty),
 *                   every half is compared with the other half, and the
 *                   availability snapshot is joined to what the opponent
 *                   actually did. A tag is only written when a stored row
 *                   proves it, and its evidence is the numbers it was read
 *                   from.
 *
 *   2. GRAPH        A pre-match vulnerability/capability graph. Missing
 *                   defenders are not a flat penalty: they are an exposure,
 *                   weighted by how many defenders the side actually fields,
 *                   and it is multiplied by the opponent's stored cross volume
 *                   and box entries. A side with no away attack gets almost no
 *                   credit for facing a depleted back line.
 *
 *   3. SCRIPT       A phase simulator. Six 15-minute blocks with state-dependent
 *                   rates: a side that trails after half-time raises its attack
 *                   and its risk, a bench with a real quality delta adds late
 *                   chances, a keeper's goals-prevented moves finishing, and a
 *                   depleted defence gets worse as the match goes on. The same
 *                   match is also played with every causal multiplier switched
 *                   off, so the engine can report what its mechanisms changed.
 *
 * Reliability is explicit: a one-match window is shrunk to the league baseline
 * (weight n/(n+K)) instead of being trusted, so 0.00 PPG from a single stored
 * match cannot outvote a season. Every unknown stays null and is reported as a
 * gap, never filled with a guess.
 */

import { getDb } from './storage.js';

export const ENGINE = 'causal-state-transition-v1';

/* --------------------------------------------------------------- constants */

const K_FORM = 6; // shrinkage strength: one match is 1/7 of the evidence
const PRIOR_PPG = 1.35; // league-average points per game, used as the prior
const BLOCK_LABELS = ['1–15′', '16–30′', '31–45′', '46–60′', '61–75′', '76–90+′'];
const DEFAULT_SHARES = [0.13, 0.15, 0.17, 0.17, 0.19, 0.19];

/* ----------------------------------------------------------------- helpers */

const num = (value) => {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

const clamp = (value, low, high) => Math.max(low, Math.min(high, value));

const round = (value, digits = 3) => {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return null;
  const factor = 10 ** digits;
  return Math.round(parsed * factor) / factor;
};

const norm = (value) => String(value ?? '')
  .toLowerCase()
  .normalize('NFD')
  .replace(/[\u0300-\u036f]/g, '')
  .replace(/[^a-z0-9]+/g, ' ')
  .trim();

function seedFrom(text) {
  let hash = 2166136261;
  const value = String(text || '');
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function rng(seed) {
  let a = (Number(seed) || 1) >>> 0;
  return function random() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), 1 | t);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function poisson(lambda, random) {
  if (!(lambda > 0)) return 0;
  if (lambda > 30) return Math.max(0, Math.round(lambda));
  const limit = Math.exp(-lambda);
  let k = 0;
  let p = 1;
  do {
    k += 1;
    p *= random();
  } while (p > limit);
  return k - 1;
}

/** Position code to role group, the same vocabulary the intelligence layer uses. */
function positionGroup(position) {
  const code = String(position || '').toUpperCase();
  if (!code) return null;
  if (code === 'G' || code === 'GK' || code.includes('GOALKEEPER')) return 'GK';
  if (code.startsWith('D') || code.startsWith('L') && /B$/.test(code) || code.startsWith('R') && /B$/.test(code)) return 'D';
  if (code.includes('B') && !code.includes('M')) return 'D';
  if (code.includes('M')) return 'M';
  if (/^(ST|CF|SS|LW|RW|LF|RF|FW|F)/.test(code)) return 'F';
  if (/CAM|CM|CDM|LM|RM|AM/.test(code)) return 'M';
  return null;
}

function parseNumberText(text) {
  const match = /-?\d+(?:\.\d+)?/.exec(String(text ?? ''));
  return match ? Number(match[0]) : null;
}

function parseFraction(text) {
  const match = /\((\d+)\s*\/\s*(\d+)\)/.exec(String(text ?? ''));
  return match ? { made: Number(match[1]), attempts: Number(match[2]) } : null;
}

function stageOf(payload, pattern) {
  const stages = payload?.matchEvents?.statsStages || [];
  return stages.find((stage) => pattern.test(String(stage.name || ''))) || null;
}

function statPair(stage, label) {
  if (!stage) return null;
  for (const group of stage.groups || []) {
    for (const stat of group.stats || []) {
      if (String(stat.label || '').trim().toLowerCase() !== label.toLowerCase()) continue;
      if (num(parseNumberText(stat.home)) === null && num(parseNumberText(stat.away)) === null) continue;
      return { home: stat.home, away: stat.away, label: stat.label };
    }
  }
  return null;
}

/** A stat as numbers for one side: "22% (4/18)" -> 18 attempts, 4 completed. */
function statNumbers(pair, side) {
  if (!pair) return null;
  const text = side === 'home' ? pair.home : pair.away;
  const fraction = parseFraction(text);
  const value = parseNumberText(text);
  if (fraction) return { value, made: fraction.made, attempts: fraction.attempts, text };
  return value === null ? null : { value, made: null, attempts: null, text };
}

function sideOf(value) {
  return value === '2' || value === 'away' ? 'away' : 'home';
}

const other = (side) => (side === 'home' ? 'away' : 'home');

/**
 * The role group for a player row, from the most specific stored source:
 * the snapshot's own group, the line-up position, the latest stored match
 * position, or the position the record's team news carried. A group learned
 * here is written back to `players`, because a missing role is a data defect,
 * not a fact about the player.
 */
function fillGroup(handle, row, recordedPosition = null) {
  const group = row.position_group || positionGroup(row.lineup_position) || positionGroup(recordedPosition);
  if (group) {
    if (!row.position_group && row.player_id) {
      handle.prepare('UPDATE players SET position_group = COALESCE(position_group, ?) WHERE player_id = ?').run(group, row.player_id);
    }
    return group;
  }
  if (!row.player_id) return null;
  const latest = handle.prepare('SELECT position FROM player_match_stats WHERE player_id = ? AND position IS NOT NULL ORDER BY date DESC LIMIT 1').get(row.player_id);
  const learnt = positionGroup(latest?.position);
  if (learnt) {
    handle.prepare('UPDATE players SET position_group = COALESCE(position_group, ?), primary_position = COALESCE(primary_position, ?) WHERE player_id = ?').run(learnt, latest.position, row.player_id);
  }
  return learnt;
}

/* ------------------------------------------------------------------ schema */

let schemaReady = false;

function db() {
  const handle = getDb();
  if (!schemaReady) {
    handle.exec(`
      CREATE TABLE IF NOT EXISTS match_mechanisms (
        match_key TEXT NOT NULL,
        tag TEXT NOT NULL,
        side TEXT NOT NULL,
        team_id TEXT,
        opponent_id TEXT,
        minute INTEGER,
        phase TEXT,
        weight REAL NOT NULL,
        confidence REAL NOT NULL,
        evidence TEXT NOT NULL DEFAULT '[]',
        narrative TEXT,
        engine TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (match_key, tag, side)
      );
      CREATE INDEX IF NOT EXISTS mech_tag_idx ON match_mechanisms(tag, team_id);
      CREATE INDEX IF NOT EXISTS mech_team_idx ON match_mechanisms(team_id);
      -- The graph reads by team, and the window/availability/stat tables were
      -- only indexed by player and match. Without these, one pre-match read
      -- scanned several hundred thousand rows per side.
      CREATE INDEX IF NOT EXISTS pw_team_idx ON player_windows(team_id);
      CREATE INDEX IF NOT EXISTS avail_team_idx ON availability_snapshots(team_id, match_key);
      CREATE INDEX IF NOT EXISTS pms_team_idx ON player_match_stats(team_id, date);
      CREATE INDEX IF NOT EXISTS tms_team_idx ON team_match_stats(team_id);
    `);
    schemaReady = true;
  }
  return handle;
}

/* --------------------------------------------------- stored match context */

function readJson(text, fallback) {
  try {
    return text ? JSON.parse(text) : fallback;
  } catch {
    return fallback;
  }
}

/**
 * Everything a mechanism tag may read for one stored match. No network, no
 * record blob: the layers written beside the match are the source.
 */
export function matchContext(key) {
  const handle = db();
  const match = handle.prepare('SELECT key, date, time, league, country, home, away, home_score, away_score, outcome FROM matches WHERE key = ?').get(String(key));
  if (!match) return null;
  const facts = handle.prepare('SELECT * FROM match_facts WHERE match_key = ?').get(String(key)) || null;
  const payload = readJson(handle.prepare('SELECT body FROM match_payloads WHERE key = ?').get(String(key))?.body, null);
  const events = handle.prepare(`
    SELECT e.seq, e.minute, e.type, e.side, e.body, e.score_home, e.score_away,
           p.canonical_name AS player_name, a.canonical_name AS assist_name,
           o.canonical_name AS out_name
      FROM match_events e
      LEFT JOIN players p ON p.player_id = e.player_id
      LEFT JOIN players a ON a.player_id = e.assist_id
      LEFT JOIN players o ON o.player_id = e.player_out
     WHERE e.match_key = ? ORDER BY e.seq
  `).all(String(key));
  const availability = handle.prepare(`
    SELECT s.team_id, s.status, s.kind, s.confidence, s.player_id,
           p.canonical_name AS player_name, p.position_group,
           ps.position AS lineup_position
      FROM availability_snapshots s
      LEFT JOIN players p ON p.player_id = s.player_id
      LEFT JOIN player_match_stats ps ON ps.match_key = s.match_key AND ps.player_id = s.player_id
     WHERE s.match_key = ?
  `).all(String(key));
  const teamStats = handle.prepare('SELECT * FROM team_match_stats WHERE match_key = ?').all(String(key));
  const keepers = handle.prepare(`
    SELECT s.team_id, s.goals_prevented, s.saves, s.position,
           p.canonical_name AS player_name, p.position_group
      FROM player_match_stats s
      LEFT JOIN players p ON p.player_id = s.player_id
     WHERE s.match_key = ? AND (p.position_group = 'GK' OR s.position = 'GK')
  `).all(String(key));
  const windows = handle.prepare('SELECT team_id, window, played, ppg, form_string FROM team_windows WHERE match_key = ?').all(String(key));

  // The record's own team news carries each player's position. It is the most
  // specific source for a role when the snapshot row was written before roles
  // were resolved, so it is used to fill the group rather than leave it null.
  const blob = readJson(handle.prepare('SELECT body FROM matches WHERE key = ?').get(String(key))?.body, null);
  const recordedPosition = new Map();
  for (const side of ['home', 'away']) {
    for (const entry of blob?.availability?.[side] || []) {
      if (!entry?.name) continue;
      recordedPosition.set(`${side}|${norm(entry.name)}`, entry.position || null);
    }
  }
  const sideOfTeam = (teamId) => (teamId && teamId === facts?.away_team_id ? 'away' : teamId && teamId === facts?.home_team_id ? 'home' : null);
  for (const row of availability) {
    const side = sideOfTeam(row.team_id);
    row.position_group = fillGroup(handle, row, side ? recordedPosition.get(`${side}|${norm(row.player_name)}`) : null);
  }
  return { key: String(key), match, facts, payload, events, availability, teamStats, keepers, windows };
}

/* ------------------------------------------------------------- mechanisms */

function availabilityBySide(context) {
  const homeId = context.facts?.home_team_id || null;
  const awayId = context.facts?.away_team_id || null;
  const row = (entry) => {
    const side = entry.team_id && entry.team_id === awayId ? 'away' : entry.team_id && entry.team_id === homeId ? 'home' : null;
    return side ? { side, ...entry, group: entry.position_group || positionGroup(entry.lineup_position) } : null;
  };
  return context.availability.map(row).filter(Boolean);
}

function defendersInFormation(context, side) {
  const teamId = side === 'home' ? context.facts?.home_team_id : context.facts?.away_team_id;
  const style = context.teamStats.find((entry) => entry.team_id === teamId) || null;
  const formation = style ? null : null;
  // The formation is stored on team_match_style, not team_match_stats.
  const dbRow = db().prepare('SELECT formation FROM team_match_style WHERE match_key = ? AND team_id = ?').get(context.key, teamId);
  const value = String(dbRow?.formation || formation || '');
  const back = Number(String(value).split('-')[0]);
  return Number.isFinite(back) && back >= 3 && back <= 5 ? back : 4;
}

function goalMinutes(events) {
  return events
    .filter((event) => ['goal', 'penalty_goal', 'own_goal'].includes(event.type))
    .sort((a, b) => (num(a.minute) || 0) - (num(b.minute) || 0));
}

function subIns(events) {
  return events
    .filter((event) => event.type === 'substitution')
    .map((event) => {
      const body = String(event.body || '');
      const parts = body.split('→');
      const inName = parts.length > 1 ? parts[parts.length - 1].trim() : '';
      return {
        minute: num(event.minute) || 0,
        side: sideOf(event.side),
        out: parts[0]?.trim() || event.out_name || '',
        in: inName || event.player_name || '',
      };
    });
}

/**
 * Derive the mechanism tags for one stored match.
 * Returns rows ready for `match_mechanisms`; each row is either a capability
 * (something a side did) or a vulnerability (something done to it), so the
 * pre-match read can query the same tag from either end.
 */
export function deriveMechanisms(context) {
  const { match, facts, events, teamStats, keepers, windows } = context;
  const payload = context.payload;
  const home = match.home;
  const away = match.away;
  const rows = new Map();
  const teamId = (side) => (side === 'home' ? facts?.home_team_id || null : facts?.away_team_id || null);
  const opponentId = (side) => teamId(other(side));
  const nameOf = (side) => (side === 'home' ? home : away);

  const add = (tag, side, { minute = null, phase = null, weight = 0.5, confidence = 0.9, evidence = [], narrative = null } = {}) => {
    if (!side) return;
    const id = `${tag}|${side}`;
    const existing = rows.get(id);
    if (existing) {
      existing.weight = Math.max(existing.weight, weight);
      existing.confidence = Math.max(existing.confidence, confidence);
      existing.evidence.push(...evidence);
      if (narrative && !existing.narrative) existing.narrative = narrative;
      if (minute !== null && (existing.minute === null || minute < existing.minute)) existing.minute = minute;
      return;
    }
    rows.set(id, {
      match_key: context.key,
      tag,
      side,
      team_id: teamId(side),
      opponent_id: opponentId(side),
      minute,
      phase,
      weight: round(clamp(weight, 0, 1), 3),
      confidence: round(clamp(confidence, 0, 1), 3),
      evidence: [...new Set(evidence.map(String))],
      narrative,
    });
  };

  const availability = availabilityBySide(context);
  const outFor = (side) => availability.filter((row) => row.side === side && row.status !== 'doubtful');
  const missingDefenders = (side) => outFor(side).filter((row) => row.group === 'D');
  const missingKeepers = (side) => outFor(side).filter((row) => row.group === 'GK');

  const goals = goalMinutes(events);
  const subs = subIns(events);
  const firstHalfGoals = goals.filter((goal) => (num(goal.minute) || 0) <= 45);
  const secondHalfGoals = goals.filter((goal) => (num(goal.minute) || 0) > 45);
  const subFor = (side, name) => {
    const target = norm(name);
    if (!target) return null;
    return subs.find((sub) => sub.side === side && (norm(sub.in) === target || norm(sub.in).includes(target) || target.includes(norm(sub.in)))) || null;
  };

  /* goal pathways */
  for (const goal of goals) {
    const side = sideOf(goal.side);
    const minute = num(goal.minute) || null;
    const text = String(goal.body || '').toLowerCase();
    const scorer = goal.player_name || 'the scorer';
    const assist = goal.assist_name || '';
    const score = goal.score_home !== null && goal.score_away !== null ? `${goal.score_home}–${goal.score_away}` : null;
    const line = `${minute ?? '?'}′ ${scorer}${assist ? ` (assist ${assist})` : ''}${score ? ` — ${score}` : ''}`;

    const fromCross = /cross|whipped|delivery|centre|center|cut ?back/.test(text);
    const headed = /head(ed|er)?/.test(text) && !/over the bar|wide/.test(text);
    const rebound = /rebound|parr(y|ies)|saved|blocked shot|deflect/.test(text);
    const penalty = goal.type === 'penalty_goal' || /penalt/.test(text);
    const ownGoal = goal.type === 'own_goal' || /own goal/.test(text);

    if (penalty) {
      add('scored_penalty', side, {
        minute, phase: minute && minute <= 45 ? 'first_half' : 'second_half', weight: 0.5,
        evidence: [line, 'Stored incident type marks a penalty'],
        narrative: `${nameOf(side)} scored from the penalty spot (${minute ?? '?'}′).`,
      });
      add('conceded_penalty', other(side), { minute, phase: minute && minute <= 45 ? 'first_half' : 'second_half', weight: 0.5, evidence: [line] });
    } else if (ownGoal) {
      add('benefited_from_own_goal', side, { minute, weight: 0.7, evidence: [line] });
    } else if (fromCross) {
      const weight = headed ? 0.85 : 0.7;
      add('scored_via_cross', side, {
        minute, phase: minute && minute <= 45 ? 'first_half' : 'second_half', weight,
        evidence: [line, headed ? 'Stored commentary describes a headed finish from the delivery' : 'Stored commentary describes a cross into the box'],
        narrative: `${nameOf(side)} scored from a cross${assist ? ` by ${assist}` : ''} (${minute ?? '?'}′)${headed ? ', finished with a header' : ''}.`,
      });
      add('conceded_via_cross', other(side), {
        minute, phase: minute && minute <= 45 ? 'first_half' : 'second_half', weight,
        evidence: [line, `${nameOf(side)} conceded from a cross${headed ? ' and a header' : ''}`],
      });
      if (headed) {
        add('scored_headed', side, { minute, weight: 0.75, evidence: [line] });
        add('conceded_headed', other(side), { minute, weight: 0.75, evidence: [line] });
      }
    } else if (rebound) {
      add('scored_from_rebound', side, {
        minute, weight: 0.6, evidence: [line, 'Stored commentary describes a rebound or a save falling to the scorer'],
        narrative: `${nameOf(side)} scored from a rebound (${minute ?? '?'}′).`,
      });
      add('conceded_from_rebound', other(side), { minute, weight: 0.6, evidence: [line] });
    }

    const sub = subFor(side, scorer);
    if (sub && minute !== null && sub.minute <= minute) {
      add('scored_from_bench', side, {
        minute, weight: 0.8,
        evidence: [line, `${scorer} came on at ${sub.minute}′ for ${sub.out || 'a starter'}`],
        narrative: `${nameOf(side)}'s goal came from the bench: ${scorer} entered at ${sub.minute}′ and scored at ${minute}′.`,
      });
      add('conceded_to_bench', other(side), { minute, weight: 0.7, evidence: [line] });
    }
  }

  /* bench and shape nodes */
  for (const side of ['home', 'away']) {
    const mine = subs.filter((sub) => sub.side === side);
    const atHalf = mine.filter((sub) => sub.minute >= 45 && sub.minute <= 50);
    const late = mine.filter((sub) => sub.minute >= 60 && sub.minute <= 78);
    if (atHalf.length >= 2) {
      add('halftime_double_sub', side, {
        minute: 46, phase: 'second_half', weight: 0.7,
        evidence: atHalf.map((sub) => `${sub.minute}′ ${sub.out} → ${sub.in}`),
        narrative: `${nameOf(side)} changed the match at half-time with ${atHalf.length} substitutions.`,
      });
    }
    if (late.length >= 3) {
      add('triple_sub_refresh', side, {
        minute: Math.max(...late.map((sub) => sub.minute)), phase: 'second_half', weight: 0.65,
        evidence: late.map((sub) => `${sub.minute}′ ${sub.out} → ${sub.in}`),
        narrative: `${nameOf(side)} made ${late.length} changes between 60′ and 78′.`,
      });
    }
    const lateGoal = secondHalfGoals.find((goal) => sideOf(goal.side) === side && (num(goal.minute) || 0) >= 80);
    if (lateGoal && late.length >= 3) {
      add('bench_decided_late', side, {
        minute: num(lateGoal.minute) || null, phase: 'second_half', weight: 0.85,
        evidence: [
          `${nameOf(side)} made ${late.length} changes after 60′`,
          `${lateGoal.player_name || 'the scorer'} scored at ${lateGoal.minute}′`,
        ],
        narrative: `${nameOf(side)}'s late changes produced the decisive goal.`,
      });
      add('conceded_late_after_bench', other(side), { minute: num(lateGoal.minute) || null, weight: 0.7, evidence: [`${lateGoal.player_name || 'the scorer'} scored at ${lateGoal.minute}′ after ${nameOf(side)}'s late changes`] });
    }
  }

  /* half-by-half momentum, first from the payload's own stage tables */
  const first = stageOf(payload, /^1st half/i);
  const second = stageOf(payload, /^2nd half/i);
  const halves = (side) => ({
    xg: statNumbers(statPair(first, 'Expected goals (xG)'), side),
    xga: statNumbers(statPair(first, 'Expected goals (xG)'), other(side)),
    shots: statNumbers(statPair(first, 'Total shots'), side),
    box: statNumbers(statPair(first, 'Shots inside the box'), side),
    touches: statNumbers(statPair(first, 'Touches in opposition box'), side),
    clearances: statNumbers(statPair(first, 'Clearances'), side),
    crosses: statNumbers(statPair(first, 'Crosses'), side),
    xg2: statNumbers(statPair(second, 'Expected goals (xG)'), side),
    xga2: statNumbers(statPair(second, 'Expected goals (xG)'), other(side)),
    box2: statNumbers(statPair(second, 'Shots inside the box'), side),
    touches2: statNumbers(statPair(second, 'Touches in opposition box'), side),
    clearances2: statNumbers(statPair(second, 'Clearances'), side),
    crosses2: statNumbers(statPair(second, 'Crosses'), side),
  });

  for (const side of ['home', 'away']) {
    const h = halves(side);
    if (!h.xg && !h.xg2) continue;
    const xg1 = h.xg?.value ?? null;
    const xg2 = h.xg2?.value ?? null;
    const opp1 = h.xga?.value ?? null;
    const opp2 = h.xga2?.value ?? null;
    if (xg1 !== null && xg2 !== null && xg2 - xg1 >= 0.4 && xg2 >= 0.5) {
      add('post_halftime_swing', side, {
        phase: 'second_half', weight: clamp(0.45 + (xg2 - xg1) * 0.4, 0, 1),
        evidence: [`${nameOf(side)} xG ${round(xg1, 2)} before half-time, ${round(xg2, 2)} after`],
        narrative: `${nameOf(side)}'s chance creation changed after half-time: xG ${round(xg1, 2)} → ${round(xg2, 2)}.`,
      });
      add('lost_control_after_halftime', other(side), {
        phase: 'second_half', weight: clamp(0.4 + (xg2 - xg1) * 0.35, 0, 1),
        evidence: [`${nameOf(side)} allowed ${round(xg1, 2)} xG before half-time and ${round(xg2, 2)} after`],
      });
    }
    if (xg1 !== null && xg1 <= 0.2 && xg2 !== null && xg2 >= 0.5) {
      add('halftime_reshape', side, {
        phase: 'second_half', weight: 0.65,
        evidence: [`${nameOf(side)} generated ${round(xg1, 2)} xG in the first half and ${round(xg2, 2)} in the second`],
      });
    }
    if (xg1 !== null && opp1 !== null && xg1 <= 0.15 && opp1 >= 0.7) {
      const clearances = h.clearances?.value ?? null;
      if (clearances === null || clearances >= 8) {
        add('low_block_first_half', side, {
          phase: 'first_half', weight: 0.6,
          evidence: [
            `${nameOf(side)} ${round(xg1, 2)} xG against ${round(opp1, 2)} in the first half`,
            clearances !== null ? `${clearances} clearances before half-time` : 'no clearance count stored',
          ],
          narrative: `${nameOf(side)} sat deep before half-time: ${round(xg1, 2)} xG for, ${round(opp1, 2)} against.`,
        });
        add('pinned_opponent_first_half', other(side), {
          phase: 'first_half', weight: 0.55,
          evidence: [`${nameOf(side)} held ${nameOf(other(side))} to ${round(xg1, 2)} xG before half-time`],
        });
      }
    }
    const touches1 = h.touches?.value ?? null;
    const boxShots = h.box?.value ?? null;
    if (touches1 === 0 || (boxShots === 0 && (h.shots?.value ?? 0) > 0)) {
      add('no_box_entry_first_half', side, {
        phase: 'first_half', weight: 0.55,
        evidence: [
          `${touches1 === 0 ? '0 touches in the opposition box' : `${touches1 ?? '?'} box touches`} before half-time`,
          boxShots === 0 ? '0 shots from inside the box before half-time' : null,
        ].filter(Boolean),
      });
    }
    const oppTouches1 = h.touches ? statNumbers(statPair(first, 'Touches in opposition box'), other(side))?.value ?? null : null;
    if (touches1 !== null && oppTouches1 !== null && touches1 >= 8 && touches1 >= oppTouches1 * 2.5) {
      add('box_dominance_first_half', side, {
        phase: 'first_half', weight: clamp(0.4 + touches1 * 0.03, 0, 0.9),
        evidence: [`${touches1} box touches vs ${oppTouches1} before half-time`],
      });
    }
  }

  /* goalkeeper execution layer, from the stored Goalkeeping stage */
  const matchStage = stageOf(payload, /^match/i);
  for (const side of ['home', 'away']) {
    const prevented = statNumbers(statPair(matchStage, 'Goals prevented'), side)?.value ?? null;
    if (prevented === null) continue;
    const keeper = keepers.find((row) => row.team_id === (side === 'home' ? facts?.home_team_id : facts?.away_team_id)) || null;
    const xgot = statNumbers(statPair(matchStage, 'xGOT faced'), side)?.value ?? null;
    const conceded = num(side === 'home' ? match.away_score : match.home_score);
    const who = keeper?.player_name || 'The goalkeeper';
    if (prevented <= -0.5) {
      add('gk_underperformed_post_shot', side, {
        weight: clamp(0.5 + Math.abs(prevented) * 0.25, 0, 0.95),
        evidence: [
          `${who} finished on ${round(prevented, 2)} goals prevented`,
          xgot !== null ? `Post-shot xG faced ${round(xgot, 2)}` : null,
          conceded !== null ? `${conceded} conceded` : null,
        ].filter(Boolean),
        narrative: `${nameOf(side)}'s goalkeeper underperformed post-shot xG (${round(prevented, 2)} goals prevented).`,
      });
      add('profited_from_opponent_gk', other(side), {
        weight: clamp(0.4 + Math.abs(prevented) * 0.2, 0, 0.85),
        evidence: [`${who} finished on ${round(prevented, 2)} goals prevented`],
      });
    } else if (prevented >= 0.5) {
      add('gk_overperformed_post_shot', side, {
        weight: clamp(0.5 + prevented * 0.25, 0, 0.95),
        evidence: [`${who} finished on +${round(prevented, 2)} goals prevented`],
      });
      add('denied_by_opponent_gk', other(side), { weight: clamp(0.4 + prevented * 0.2, 0, 0.85), evidence: [`${who} finished on +${round(prevented, 2)} goals prevented`] });
    }
  }

  /* defensive errors, straight from the stored stage table */
  for (const side of ['home', 'away']) {
    const errors = statNumbers(statPair(stageOf(payload, /^match/i), 'Errors leading to goal'), side)?.value ?? null;
    if (errors !== null && errors > 0) {
      add('defensive_error_led_to_goal', side, {
        weight: clamp(0.5 + errors * 0.2, 0, 0.9),
        evidence: [`${errors} error(s) leading to a goal by ${nameOf(side)}`],
        narrative: `${nameOf(side)} committed ${errors} error(s) that led directly to a goal.`,
      });
      add('profited_from_opponent_error', other(side), { weight: clamp(0.4 + errors * 0.2, 0, 0.8), evidence: [`${nameOf(side)} recorded ${errors} error(s) leading to a goal`] });
    }
  }

  /* availability joined to what the opponent actually did */
  for (const side of ['home', 'away']) {
    const defenders = missingDefenders(side);
    const keepersOut = missingKeepers(side);
    if (defenders.length >= 2) {
      const back = defendersInFormation(context, side);
      const share = clamp(defenders.length / Math.max(3, back + 1), 0, 1);
      add('backline_depleted', side, {
        weight: clamp(0.45 + share * 0.4, 0, 1),
        evidence: [
          `${defenders.length} defender(s) unavailable: ${defenders.map((row) => row.player_name).filter(Boolean).join(', ')}`,
          `${nameOf(side)} lined up with a back ${back}`,
        ],
        narrative: `${nameOf(side)} lined up with a back ${back} while ${defenders.length} defenders were unavailable (${defenders.map((row) => row.player_name).filter(Boolean).join(', ')}).`,
      });
    }
    if (keepersOut.length) {
      add('goalkeeper_unavailable', side, { weight: 0.6, evidence: keepersOut.map((row) => `${row.player_name} — ${row.status}`) });
    }
    // The causal link the user asked for: depleted back line plus a cross goal
    // conceded is one mechanism, not two unrelated facts.
    const concededCross = rows.get(`conceded_via_cross|${side}`);
    const concededHeader = rows.get(`conceded_headed|${side}`);
    if (defenders.length >= 2 && (concededCross || concededHeader)) {
      add('depletion_punished_by_cross', side, {
        minute: concededCross?.minute ?? concededHeader?.minute ?? null,
        weight: 0.9,
        evidence: [
          ...(concededCross?.evidence || []),
          `${defenders.length} defenders were unavailable at kick-off`,
        ],
        narrative: `${nameOf(side)}'s depleted back line was beaten by a cross — the vulnerability and the goal are the same mechanism.`,
      });
    }

    const played = windows.find((row) => row.team_id === teamId(side) && (row.window === 19 || row.window === 5))?.played ?? null;
    if (played !== null && played < 3) {
      add('thin_form_evidence', side, {
        weight: round(clamp(1 - played / 3, 0.2, 1), 3),
        evidence: [`only ${played} prior match(es) were stored in this side's window when the record was written`],
        narrative: `${nameOf(side)}'s form window held ${played} match(es); its raw PPG is not evidence.`,
      });
    }
  }

  /* result shape */
  if (goals.length && firstHalfGoals.length && secondHalfGoals.length) {
    const opener = sideOf(goals[0].side);
    const winner = match.outcome === '1' ? 'home' : match.outcome === '2' ? 'away' : null;
    if (winner && opener !== winner) {
      add('came_from_behind', winner, {
        weight: 0.7,
        evidence: [`${nameOf(opener)} scored first (${goals[0].minute}′), ${nameOf(winner)} won ${match.home_score}–${match.away_score}`],
        narrative: `${nameOf(winner)} came from behind after ${nameOf(opener)} opened the scoring.`,
      });
      add('led_then_lost', opener, { weight: 0.6, evidence: [`Led ${goals[0].score_home ?? '?'}–${goals[0].score_away ?? '?'} at ${goals[0].minute}′ and lost`] });
    }
  }

  return [...rows.values()].map((row) => ({
    ...row,
    evidence: JSON.stringify(row.evidence),
    engine: ENGINE,
    created_at: new Date().toISOString(),
  }));
}

/** Write (or rewrite) the mechanism tags for one stored match. */
export function writeMechanisms(key) {
  const handle = db();
  const context = matchContext(key);
  if (!context) return { written: 0, matchKey: String(key), reason: 'match not stored' };
  const rows = deriveMechanisms(context);
  const insert = handle.prepare(`
    INSERT OR REPLACE INTO match_mechanisms (match_key, tag, side, team_id, opponent_id, minute, phase,
      weight, confidence, evidence, narrative, engine, created_at)
    VALUES (@match_key, @tag, @side, @team_id, @opponent_id, @minute, @phase, @weight, @confidence,
      @evidence, @narrative, @engine, @created_at)
  `);
  handle.transaction(() => {
    handle.prepare('DELETE FROM match_mechanisms WHERE match_key = ?').run(String(key));
    for (const row of rows) insert.run(row);
  })();
  return { written: rows.length, matchKey: String(key), tags: rows.map((row) => `${row.tag}:${row.side}`) };
}

/** The tags stored for one match, evidence decoded. */
export function readMechanisms(key) {
  const handle = db();
  return handle.prepare('SELECT * FROM match_mechanisms WHERE match_key = ? ORDER BY weight DESC, tag').all(String(key)).map((row) => ({
    ...row,
    evidence: readJson(row.evidence, []),
  }));
}

/**
 * A side's mechanism record before a date: counts, per-match rates and one
 * example narrative per tag. Used by the pre-match graph, never by a model.
 */
export function mechanismProfile(teamId, beforeDate, { limit = 30 } = {}) {
  if (!teamId) return { matches: 0, tags: {} };
  const handle = db();
  const rows = handle.prepare(`
    SELECT mm.tag, mm.side, mm.narrative, mm.evidence, m.date, m.home, m.away
      FROM match_mechanisms mm
      JOIN matches m ON m.key = mm.match_key
     WHERE mm.team_id = ? AND m.date < ?
     ORDER BY m.date DESC
     LIMIT 400
  `).all(String(teamId), String(beforeDate));
  if (!rows.length) return { matches: 0, tags: {} };
  const matches = new Set(rows.map((row) => `${row.date}|${row.home}|${row.away}`));
  const tags = {};
  for (const row of rows.slice(0, limit * 12)) {
    if (!tags[row.tag]) tags[row.tag] = { tag: row.tag, count: 0, lastDate: '', example: null };
    const entry = tags[row.tag];
    entry.count += 1;
    if (!entry.example || row.date > entry.lastDate) {
      entry.lastDate = row.date;
      entry.example = row.narrative || entry.example;
    }
  }
  for (const entry of Object.values(tags)) {
    entry.rate = round(entry.count / Math.max(1, matches.size), 2);
  }
  return { matches: matches.size, tags };
}

/* --------------------------------------------------- form, shrunk honestly */

const baselineCache = new Map();

function cached(key, build) {
  if (baselineCache.has(key)) return baselineCache.get(key);
  const value = build();
  baselineCache.set(key, value);
  if (baselineCache.size > 120) baselineCache.delete(baselineCache.keys().next().value);
  return value;
}

/**
 * The corpus's own label for a competition. The fixture feed says "Serie A";
 * the stored rows say "Serie A 2026". Without this the season and style
 * baselines silently fall back to the whole corpus, which is a different
 * comparison.
 */
export function resolveLeague(league, beforeDate, country = '') {
  const raw = String(league || '').trim();
  if (!raw) return '';
  return cached(`RL|${raw}|${country}|${beforeDate}`, () => {
    const handle = db();
    const name = raw.includes(':') ? raw.split(':').pop().trim() : raw;
    const scope = country ? ' AND lower(country) = lower(?)' : '';
    const args = [raw, `${raw}%`, `%${name}%`, ...(country ? [country] : []), String(beforeDate)];
    const row = handle.prepare(`
      SELECT league, COUNT(*) AS n FROM matches
       WHERE (league = ? OR league LIKE ? OR league LIKE ?)${scope} AND date < ?
       GROUP BY league ORDER BY n DESC LIMIT 1
    `).get(...args);
    return row?.league || raw;
  });
}

/** League scoring averages before a date, from stored results only. */
export function leagueBaseline(league, beforeDate) {
  const key = `L|${league}|${beforeDate}`;
  return cached(key, () => {
    const handle = db();
    const corpus = handle.prepare('SELECT COUNT(*) AS n, AVG(home_score) AS h, AVG(away_score) AS a FROM matches WHERE date < ? AND home_score IS NOT NULL').get(String(beforeDate));
    const corpusHome = num(corpus?.h);
    const corpusAway = num(corpus?.a);
    const row = league
      ? handle.prepare('SELECT COUNT(*) AS n, AVG(home_score) AS h, AVG(away_score) AS a FROM matches WHERE league = ? AND date < ? AND home_score IS NOT NULL').get(String(league), String(beforeDate))
      : null;
    const matches = num(row?.n) || 0;
    const leagueHome = num(row?.h);
    const leagueAway = num(row?.a);
    if (corpusHome === null || corpusAway === null) return null;
    // A league early in its stored history can average 0.2 home goals from two
    // matches; every rate downstream multiplies that anchor, so it is shrunk
    // toward the corpus mean and then clamped to a football-plausible range.
    const K_BASELINE = 30;
    const blend = (observed, prior) => (matches && observed !== null ? ((matches * observed) + (K_BASELINE * prior)) / (matches + K_BASELINE) : prior);
    let home = blend(leagueHome, corpusHome);
    let away = blend(leagueAway, corpusAway);
    if (home === null || away === null) return null;
    home = clamp(home, 1.05, 2.25);
    away = clamp(away, 0.7, 1.85);
    return {
      source: matches >= K_BASELINE ? 'league' : matches ? 'league+corpus' : 'corpus',
      matches,
      home: round(home, 3),
      away: round(away, 3),
      goals: round((home + away) / 2, 3),
    };
  });
}

/** Prior matches for one club, strictly before a date. Two indexed lookups. */
export function priorMatches(teamName, beforeDate, limit = 10) {
  const handle = db();
  const columns = 'key, date, time, league, home, away, home_score, away_score, outcome';
  const homeRows = handle.prepare(`SELECT ${columns} FROM matches WHERE home = ? AND date < ? ORDER BY date DESC, coalesce(time, '99:99') DESC LIMIT ?`).all(String(teamName), String(beforeDate), limit);
  const awayRows = handle.prepare(`SELECT ${columns} FROM matches WHERE away = ? AND date < ? ORDER BY date DESC, coalesce(time, '99:99') DESC LIMIT ?`).all(String(teamName), String(beforeDate), limit);
  const seen = new Set();
  return [...homeRows, ...awayRows]
    .filter((row) => {
      if (seen.has(row.key)) return false;
      seen.add(row.key);
      return true;
    })
    .sort((a, b) => String(b.date).localeCompare(String(a.date)) || String(b.time || '99:99').localeCompare(String(a.time || '99:99')))
    .slice(0, limit);
}

/**
 * A side's form before a date. Raw values are kept, then shrunk toward the
 * league baseline with weight n/(n+K), and `reliability` says how much of the
 * read is evidence. One stored match cannot produce 0.00 PPG as a fact.
 */
export function formRead(teamName, beforeDate, league) {
  const rows = priorMatches(teamName, beforeDate, 10);
  const baseline = leagueBaseline(league, beforeDate) || leagueBaseline(null, beforeDate);
  const priorGoals = baseline?.goals ?? null;
  const handle = db();
  let wins = 0; let draws = 0; let losses = 0;
  let goalsFor = 0; let goalsAgainst = 0;
  let xg = 0; let xgMatches = 0;
  const results = [];
  for (const row of rows) {
    const isHome = row.home === teamName;
    const own = num(isHome ? row.home_score : row.away_score);
    const against = num(isHome ? row.away_score : row.home_score);
    const stats = handle.prepare('SELECT xg, xga, crosses FROM team_match_stats WHERE match_key = ? AND is_home = ?').get(row.key, isHome ? 1 : 0);
    if (stats?.xg !== null && stats?.xg !== undefined) { xg += Number(stats.xg); xgMatches += 1; }
    if (own === null || against === null) continue;
    goalsFor += own;
    goalsAgainst += against;
    if (own > against) { wins += 1; results.push('W'); }
    else if (own === against) { draws += 1; results.push('D'); }
    else { losses += 1; results.push('L'); }
  }
  const played = wins + draws + losses;
  const rawPpg = played ? (wins * 3 + draws) / played : null;
  const rawGf = played ? goalsFor / played : null;
  const rawGa = played ? goalsAgainst / played : null;
  const shrink = (observed, prior) => {
    if (observed === null || prior === null) return observed;
    return ((played * observed) + (K_FORM * prior)) / (played + K_FORM);
  };
  return {
    team: teamName,
    matches: played,
    window: 10,
    raw: {
      ppg: round(rawPpg, 2),
      goals_for: round(rawGf, 2),
      goals_against: round(rawGa, 2),
      record: `${wins}W ${draws}D ${losses}L`,
      form: results.slice(0, 5).join(''),
      xg: xgMatches ? round(xg / xgMatches, 2) : null,
    },
    shrunk: {
      ppg: round(shrink(rawPpg, PRIOR_PPG), 2),
      goals_for: round(shrink(rawGf, priorGoals), 2),
      goals_against: round(shrink(rawGa, priorGoals), 2),
    },
    reliability: round(played / (played + K_FORM), 2),
    prior: { ppg: PRIOR_PPG, goals: priorGoals, source: baseline?.source || null, matches: baseline?.matches || 0 },
    baseline,
  };
}

/* ------------------------------------------------------ availability + style */

function teamIdOf(teamName) {
  const handle = db();
  const exact = handle.prepare('SELECT team_id FROM teams WHERE canonical_name = ?').get(String(teamName));
  if (exact) return exact.team_id;
  const alias = handle.prepare('SELECT team_id FROM team_aliases WHERE alias_norm LIKE ? LIMIT 1').get(`${norm(teamName)}|%`);
  return alias?.team_id || null;
}

/**
 * The availability snapshot that was current for a side before a date: the
 * most recent stored match with an availability list, its age in days, and the
 * rows. A snapshot from weeks ago is not this week's team news, so its age is
 * reported and the exposure is discounted.
 */
export function availabilityRead(teamName, beforeDate) {
  const handle = db();
  const teamId = teamIdOf(teamName);
  if (!teamId) return { teamId: null, asOf: null, ageDays: null, rows: [], counts: {}, note: 'team not resolvable in the identity tables' };
  const latest = handle.prepare(`
    SELECT s.match_key, m.date
      FROM availability_snapshots s
      JOIN matches m ON m.key = s.match_key
     WHERE s.team_id = ? AND m.date < ?
     ORDER BY m.date DESC, coalesce(m.time, '99:99') DESC
     LIMIT 1
  `).get(String(teamId), String(beforeDate));
  if (!latest) return { teamId, asOf: null, ageDays: null, rows: [], counts: {}, note: 'no availability snapshot stored for this side' };
  const rows = handle.prepare(`
    SELECT s.player_id, s.status, s.kind, s.confidence,
           p.canonical_name AS player_name, p.position_group, ps.position AS lineup_position
      FROM availability_snapshots s
      LEFT JOIN players p ON p.player_id = s.player_id
      LEFT JOIN player_match_stats ps ON ps.match_key = s.match_key AND ps.player_id = s.player_id
     WHERE s.match_key = ? AND s.team_id = ?
  `).all(latest.match_key, String(teamId));
  const ageDays = Math.max(0, Math.round((Date.parse(`${beforeDate}T00:00:00Z`) - Date.parse(`${latest.date}T00:00:00Z`)) / 86400000));
  const mapped = rows.map((row) => ({
    name: row.player_name || row.player_id,
    status: row.status,
    kind: row.kind,
    group: fillGroup(handle, row),
    confidence: num(row.confidence),
  }));
  const counts = mapped.reduce((acc, row) => {
    if (row.status === 'doubtful') return acc;
    acc.out += 1;
    acc.byGroup[row.group || 'unknown'] = (acc.byGroup[row.group || 'unknown'] || 0) + 1;
    return acc;
  }, { out: 0, byGroup: {} });
  return { teamId, asOf: latest.date, sourceMatch: latest.match_key, ageDays, rows: mapped, counts, note: null };
}

const styleCache = new Map();

/**
 * A side's attacking and defensive shape from its last stored matches: cross
 * volume, box entries, xG, the share of its xG that arrives after half-time,
 * and its usual formation. Read from the stored stage tables, which is where
 * half splits and crosses actually live.
 */
export function styleProfile(teamName, beforeDate, { limit = 8 } = {}) {
  const key = `S|${teamName}|${beforeDate}|${limit}`;
  if (styleCache.has(key)) return styleCache.get(key);
  const handle = db();
  const rows = priorMatches(teamName, beforeDate, limit);
  const teamId = teamIdOf(teamName);
  const totals = {
    matches: 0, crosses: 0, boxTouches: 0, xg: 0, xg2: 0, corners: 0, clearances: 0, possession: 0,
    formations: new Map(), lastFormation: null,
  };
  for (const row of rows) {
    const payload = readJson(handle.prepare('SELECT body FROM match_payloads WHERE key = ?').get(row.key)?.body, null);
    const isHome = row.home === teamName;
    const side = isHome ? 'home' : 'away';
    const style = handle.prepare('SELECT formation FROM team_match_style WHERE match_key = ? AND team_id = ?').get(row.key, teamId);
    if (style?.formation) {
      totals.formations.set(style.formation, (totals.formations.get(style.formation) || 0) + 1);
      // The most recent shape is the one the next match is most likely to
      // start from; the mode is kept beside it for reference.
      if (!totals.lastFormation) totals.lastFormation = style.formation;
    }
    const stage = stageOf(payload, /^match/i);
    const second = stageOf(payload, /^2nd half/i);
    if (!stage) continue;
    const crosses = statNumbers(statPair(stage, 'Crosses'), side);
    const touches = statNumbers(statPair(stage, 'Touches in opposition box'), side);
    const xg = statNumbers(statPair(stage, 'Expected goals (xG)'), side);
    const xg2 = statNumbers(statPair(second, 'Expected goals (xG)'), side);
    const corners = statNumbers(statPair(stage, 'Corner kicks'), side);
    const clearances = statNumbers(statPair(stage, 'Clearances'), side);
    const possession = statNumbers(statPair(stage, 'Ball possession'), side);
    totals.matches += 1;
    if (crosses) totals.crosses += crosses.attempts ?? crosses.value ?? 0;
    if (touches) totals.boxTouches += touches.value ?? 0;
    if (xg) totals.xg += xg.value ?? 0;
    if (xg2) totals.xg2 += xg2.value ?? 0;
    if (corners) totals.corners += corners.value ?? 0;
    if (clearances) totals.clearances += clearances.value ?? 0;
    if (possession) totals.possession += possession.value ?? 0;
  }
  const n = totals.matches;
  const formation = [...totals.formations.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || null;
  const value = {
    team: teamName,
    matches: n,
    crosses: n ? round(totals.crosses / n, 2) : null,
    box_touches: n ? round(totals.boxTouches / n, 1) : null,
    xg: n ? round(totals.xg / n, 2) : null,
    xg_second_half: n ? round(totals.xg2 / n, 2) : null,
    xg_late_share: n && totals.xg > 0 ? round(totals.xg2 / totals.xg, 2) : null,
    corners: n ? round(totals.corners / n, 1) : null,
    clearances: n ? round(totals.clearances / n, 1) : null,
    possession: n ? round(totals.possession / n, 1) : null,
    formation,
    formation_last: totals.lastFormation,
  };
  styleCache.set(key, value);
  if (styleCache.size > 200) styleCache.delete(styleCache.keys().next().value);
  return value;
}

/**
 * The same shape averaged over stored matches in a competition, used as the
 * denominator for "high cross volume". Null when the league has too few
 * stored stage tables, and then the graph says so instead of inventing one.
 */
export function styleBaseline(league, beforeDate, { limit = 24 } = {}) {
  const key = `SB|${league}|${beforeDate}|${limit}`;
  return cached(key, () => {
    const handle = db();
    const rows = league
      ? handle.prepare(`
          SELECT p.body FROM matches m JOIN match_payloads p ON p.key = m.key
           WHERE m.league = ? AND m.date < ? ORDER BY m.date DESC LIMIT ?
        `).all(String(league), String(beforeDate), limit)
      : [];
    let matches = 0; let crosses = 0; let boxTouches = 0; let xg = 0; let xg2 = 0; let corners = 0;
    for (const row of rows) {
      const payload = readJson(row.body, null);
      const stage = stageOf(payload, /^match/i);
      if (!stage) continue;
      const second = stageOf(payload, /^2nd half/i);
      for (const side of ['home', 'away']) {
        const cross = statNumbers(statPair(stage, 'Crosses'), side);
        const touch = statNumbers(statPair(stage, 'Touches in opposition box'), side);
        const xgPair = statNumbers(statPair(stage, 'Expected goals (xG)'), side);
        const xg2Pair = statNumbers(statPair(second, 'Expected goals (xG)'), side);
        const cornerPair = statNumbers(statPair(stage, 'Corner kicks'), side);
        if (cross) crosses += cross.attempts ?? cross.value ?? 0;
        if (touch) boxTouches += touch.value ?? 0;
        if (xgPair) xg += xgPair.value ?? 0;
        if (xg2Pair) xg2 += xg2Pair.value ?? 0;
        if (cornerPair) corners += cornerPair.value ?? 0;
        matches += 1;
      }
    }
    if (matches < 6) return null;
    return {
      source: 'stored stage tables',
      team_matches: matches,
      crosses: round(crosses / matches, 2),
      box_touches: round(boxTouches / matches, 1),
      xg: round(xg / matches, 2),
      xg_late_share: xg > 0 ? round(xg2 / xg, 2) : null,
      corners: round(corners / matches, 1),
    };
  });
}

/**
 * The side's recent post-shot record, from the stored Goalkeeping stage of its
 * last matches. `goals_prevented` is how many goals the keeper stopped beyond
 * post-shot xG; negative means he conceded more than the shots deserved. It is
 * an execution layer on top of chance creation, so it moves finishing rather
 * than xG.
 */
export function keeperRead(teamName, beforeDate) {
  const handle = db();
  const teamId = teamIdOf(teamName);
  if (!teamId) return { teamId: null, matches: 0, goals_prevented: null, saves: null };
  const rows = priorMatches(teamName, beforeDate, 5);
  const values = [];
  let saves = 0;
  let xgotFaced = 0;
  for (const row of rows) {
    const payload = readJson(handle.prepare('SELECT body FROM match_payloads WHERE key = ?').get(row.key)?.body, null);
    const stage = stageOf(payload, /^match/i);
    if (!stage) continue;
    const side = row.home === teamName ? 'home' : 'away';
    const prevented = statNumbers(statPair(stage, 'Goals prevented'), side)?.value;
    if (prevented === null || prevented === undefined) continue;
    values.push(prevented);
    saves += statNumbers(statPair(stage, 'Goalkeeper saves'), side)?.value || 0;
    xgotFaced += statNumbers(statPair(stage, 'xGOT faced'), side)?.value || 0;
  }
  if (!values.length) return { teamId, matches: 0, goals_prevented: null, saves: null };
  const total = values.reduce((sum, value) => sum + value, 0);
  return {
    teamId,
    matches: values.length,
    goals_prevented: round(total / values.length, 2),
    saves,
    xgot_faced: round(xgotFaced / values.length, 2),
    reliability: round(values.length / (values.length + 4), 2),
  };
}

/**
 * Venue-specific scoring rates: the home side's record at home and the away
 * side's record away, shrunk toward the league's own home/away averages. This
 * is the layer that stops a weak away attack from being credited with the
 * chances a depleted back line is supposed to allow.
 */
export function venueRead(teamName, beforeDate, league, venue) {
  if (!league || (venue !== 'home' && venue !== 'away')) return null;
  return cached(`V|${teamName}|${beforeDate}|${league}|${venue}`, () => {
    const handle = db();
    const from = new Date(Date.parse(`${beforeDate}T00:00:00Z`) - 300 * 86400000).toISOString().slice(0, 10);
    const rows = handle.prepare(`
      SELECT home, away, home_score, away_score FROM matches
       WHERE league = ? AND date < ? AND date >= ? AND ${venue === 'home' ? 'home' : 'away'} = ?
         AND home_score IS NOT NULL
    `).all(String(league), String(beforeDate), from, String(teamName));
    if (!rows.length) return null;
    const baseline = leagueBaseline(league, beforeDate);
    // Goals scored at this venue shrink toward the league's scoring average for
    // the same venue; goals conceded at it are the opponent's venue goals, so
    // they shrink toward the other side's average.
    const prior = venue === 'home' ? baseline?.home ?? null : baseline?.away ?? null;
    const priorAgainst = venue === 'home' ? baseline?.away ?? null : baseline?.home ?? null;
    let gf = 0; let ga = 0; let wins = 0; let draws = 0; let losses = 0;
    for (const row of rows) {
      const isHome = row.home === teamName;
      const own = num(isHome ? row.home_score : row.away_score);
      const against = num(isHome ? row.away_score : row.home_score);
      if (own === null || against === null) continue;
      gf += own; ga += against;
      if (own > against) wins += 1; else if (own === against) draws += 1; else losses += 1;
    }
    const n = wins + draws + losses;
    if (!n) return null;
    const shrink = (observed, base) => (base === null ? observed : ((n * observed) + (8 * base)) / (n + 8));
    return {
      team: teamName,
      venue,
      matches: n,
      record: `${wins}W ${draws}D ${losses}L`,
      raw: { goals_for: round(gf / n, 2), goals_against: round(ga / n, 2) },
      shrunk: { goals_for: round(shrink(gf / n, prior), 2), goals_against: round(shrink(ga / n, priorAgainst), 2) },
      reliability: round(n / (n + 8), 2),
      prior,
      prior_against: priorAgainst,
    };
  });
}

/**
 * Season-to-date scoring rates in this competition, shrunk toward the league
 * baseline. This is the stable capability layer; the last-10 window is used
 * only when a side has too few season rows.
 */
export function seasonRead(teamName, beforeDate, league) {
  if (!league) return null;
  const handle = db();
  const from = new Date(Date.parse(`${beforeDate}T00:00:00Z`) - 300 * 86400000).toISOString().slice(0, 10);
  const rows = handle.prepare(`
    SELECT home, away, home_score, away_score FROM matches
     WHERE league = ? AND date < ? AND date >= ? AND (home = ? OR away = ?) AND home_score IS NOT NULL
  `).all(String(league), String(beforeDate), from, String(teamName), String(teamName));
  const baseline = leagueBaseline(league, beforeDate) || leagueBaseline(null, beforeDate);
  const prior = baseline?.goals ?? null;
  let gf = 0; let ga = 0; let wins = 0; let draws = 0; let losses = 0;
  for (const row of rows) {
    const isHome = row.home === teamName;
    const own = num(isHome ? row.home_score : row.away_score);
    const against = num(isHome ? row.away_score : row.home_score);
    if (own === null || against === null) continue;
    gf += own; ga += against;
    if (own > against) wins += 1; else if (own === against) draws += 1; else losses += 1;
  }
  const n = wins + draws + losses;
  if (!n) return null;
  const shrink = (observed) => (prior === null ? observed : ((n * observed) + (8 * prior)) / (n + 8));
  return {
    team: teamName,
    league,
    matches: n,
    record: `${wins}W ${draws}D ${losses}L`,
    raw: { goals_for: round(gf / n, 2), goals_against: round(ga / n, 2), ppg: round((wins * 3 + draws) / n, 2) },
    shrunk: { goals_for: round(shrink(gf / n), 2), goals_against: round(shrink(ga / n), 2) },
    reliability: round(n / (n + 8), 2),
  };
}

/**
 * Bench quality: the reliability-weighted importance of the players who came
 * off the bench in the side's most recent stored match, against its starters.
 * Positive means the bench is not a drop-off.
 */
export function benchRead(teamName, beforeDate) {
  const handle = db();
  const teamId = teamIdOf(teamName);
  if (!teamId) return { teamId: null, delta: null, note: 'team not resolvable' };
  const latest = handle.prepare(`
    SELECT w.match_key, m.date FROM player_windows w
      JOIN matches m ON m.key = w.match_key
     WHERE w.team_id = ? AND m.date < ?
     ORDER BY m.date DESC, coalesce(m.time, '99:99') DESC LIMIT 1
  `).get(String(teamId), String(beforeDate));
  if (!latest) return { teamId, delta: null, note: 'no player windows stored' };
  const rows = handle.prepare(`
    SELECT w.importance, w.reliability, w.starts, s.started
      FROM player_windows w
      LEFT JOIN player_match_stats s ON s.match_key = w.match_key AND s.player_id = w.player_id
     WHERE w.match_key = ? AND w.team_id = ?
  `).all(latest.match_key, String(teamId));
  const weighted = (list) => {
    const usable = list.filter((row) => num(row.importance) !== null);
    if (!usable.length) return null;
    const weight = usable.reduce((sum, row) => sum + Math.max(0.1, num(row.reliability) || 0.1), 0);
    return usable.reduce((sum, row) => sum + Number(row.importance) * Math.max(0.1, num(row.reliability) || 0.1), 0) / weight;
  };
  const starters = weighted(rows.filter((row) => row.started === 1 || (row.started === null && row.starts > 0)));
  const bench = weighted(rows.filter((row) => row.started === 0 && !row.starts));
  const delta = starters !== null && bench !== null ? bench - starters : null;

  // Player importance only carries goals and assists, which is silent for most
  // benches. Stored match ratings are the second signal: a bench that rates
  // close to the starters is not a drop-off.
  const ratings = handle.prepare(`
    SELECT AVG(CASE WHEN s.started = 1 THEN s.rating END) AS starter_rating,
           AVG(CASE WHEN s.started = 0 THEN s.rating END) AS bench_rating,
           SUM(CASE WHEN s.started = 0 THEN 1 ELSE 0 END) AS bench_rows
      FROM player_match_stats s
     WHERE s.match_key = ? AND s.team_id = ? AND s.rating IS NOT NULL
  `).get(latest.match_key, String(teamId));
  const starterRating = num(ratings?.starter_rating);
  const benchRating = num(ratings?.bench_rating);
  const ratingDelta = starterRating !== null && benchRating !== null ? benchRating - starterRating : null;
  return {
    teamId,
    asOf: latest.date,
    starter_importance: round(starters, 4),
    bench_importance: round(bench, 4),
    delta: round(delta, 4),
    starter_rating: round(starterRating, 2),
    bench_rating: round(benchRating, 2),
    rating_delta: round(ratingDelta, 2),
    note: delta === null && ratingDelta === null ? 'no bench minutes stored for the last match with windows' : null,
  };
}

/* ----------------------------------------------------------- the simulator */

/**
 * Goal share by 15-minute block, from the corpus's own goal minutes. Learned
 * once per process; falls back to the standard shape when no event minutes are
 * stored.
 */
let sharesCache = null;
export function goalBlockShares() {
  if (sharesCache) return sharesCache;
  const handle = db();
  const rows = handle.prepare("SELECT minute FROM match_events WHERE type IN ('goal', 'penalty_goal', 'own_goal') AND minute > 0").all();
  const counts = new Array(6).fill(0);
  for (const row of rows) {
    const minute = num(row.minute);
    if (minute === null) continue;
    counts[Math.min(5, Math.max(0, Math.floor((minute - 1) / 15)))] += 1;
  }
  const total = counts.reduce((sum, value) => sum + value, 0);
  sharesCache = total >= 200 ? counts.map((value) => value / total) : DEFAULT_SHARES.slice();
  return sharesCache;
}

/**
 * Play the match as a script.
 *
 * `home` and `away` carry only multipliers the graph measured:
 *   defenceExposure  extra scoring rate for the opponent, from a depleted
 *                    back line multiplied by the opponent's cross/box volume
 *   finishing        execution on top of chance creation (opponent keeper)
 *   bench            late-game rate change from bench quality
 *   chase            rate increase when trailing after half-time
 *   latePush         extra push in the last two blocks
 *   paths            share of goals by modelled pathway, for attribution
 *
 * With `neutral: true` every causal multiplier is 1, which is the same match
 * with none of the mechanisms present. The difference between the two runs is
 * what the engine claims its mechanisms are worth.
 */
export function simulateScript({
  lambdaHome, lambdaAway, runs = 2500, seed = 7,
  home = {}, away = {}, neutral = false,
}) {
  const random = rng(seed);
  const shares = goalBlockShares();
  let homeWins = 0; let draws = 0; let awayWins = 0;
  let over25 = 0; let btts = 0; let totalGoals = 0;
  const blockGoals = new Array(6).fill(0);
  const blockLambda = Array.from({ length: 6 }, () => ({ home: 0, away: 0, runs: 0 }));
  const paths = { cross: 0, set_piece: 0, bench: 0, transition: 0, open_play: 0 };

  const pathWeights = (sideInfo, block) => {
    if (neutral) return { cross: 0, set_piece: 0, bench: 0, transition: 0, open_play: 1 };
    const spec = sideInfo?.paths || {};
    return {
      cross: Math.max(0, num(spec.cross) || 0),
      set_piece: Math.max(0, num(spec.set_piece) || 0),
      bench: block >= 4 ? Math.max(0, num(spec.bench) || 0) : 0,
      transition: Math.max(0, num(spec.transition) || 0),
      open_play: 1,
    };
  };
  const pickPath = (weights) => {
    const entries = Object.entries(weights);
    const total = entries.reduce((sum, [, value]) => sum + value, 0);
    let draw = random() * total;
    for (const [key, value] of entries) {
      draw -= value;
      if (draw <= 0) return key;
    }
    return 'open_play';
  };

  for (let run = 0; run < runs; run += 1) {
    let goalsHome = 0;
    let goalsAway = 0;
    for (let block = 0; block < 6; block += 1) {
      const share = shares[block];
      let homeRate = lambdaHome * share;
      let awayRate = lambdaAway * share;
      if (!neutral) {
        const diff = goalsHome - goalsAway;
        if (block >= 3) {
          const late = block >= 4;
          if (diff < 0) {
            homeRate *= 1 + clamp(num(home.chase) || 0.12, 0, 0.4) + (late ? clamp(num(home.latePush) || 0.05, 0, 0.2) : 0);
            awayRate *= 0.97;
          } else if (diff > 0) {
            awayRate *= 1 + clamp(num(away.chase) || 0.12, 0, 0.4) + (late ? clamp(num(away.latePush) || 0.05, 0, 0.2) : 0);
            homeRate *= 0.96;
          }
          // A depleted defence concedes more as the match wears on.
          awayRate *= 1 + clamp(num(home.defenceExposure) || 0, 0, 0.25) * (late ? 0.75 : 0.3);
          homeRate *= 1 + clamp(num(away.defenceExposure) || 0, 0, 0.25) * (late ? 0.75 : 0.3);
        } else {
          homeRate *= 1 + clamp(num(away.defenceExposure) || 0, 0, 0.25) * 0.15;
          awayRate *= 1 + clamp(num(home.defenceExposure) || 0, 0, 0.25) * 0.15;
        }
        if (block >= 4) {
          homeRate *= 1 + clamp(num(home.bench) || 0, -0.12, 0.16);
          awayRate *= 1 + clamp(num(away.bench) || 0, -0.12, 0.16);
        }
        homeRate *= clamp(num(home.finishing) || 1, 0.8, 1.25);
        awayRate *= clamp(num(away.finishing) || 1, 0.8, 1.25);
      }
      blockLambda[block].home += homeRate;
      blockLambda[block].away += awayRate;
      blockLambda[block].runs += 1;
      const scoredHome = poisson(homeRate, random);
      const scoredAway = poisson(awayRate, random);
      const homePath = pathWeights(home, block);
      const awayPath = pathWeights(away, block);
      for (let goal = 0; goal < scoredHome; goal += 1) {
        paths[pickPath(homePath)] += 1;
        blockGoals[block] += 1;
      }
      for (let goal = 0; goal < scoredAway; goal += 1) {
        paths[pickPath(awayPath)] += 1;
        blockGoals[block] += 1;
      }
      goalsHome += scoredHome;
      goalsAway += scoredAway;
    }
    totalGoals += goalsHome + goalsAway;
    if (goalsHome > goalsAway) homeWins += 1;
    else if (goalsHome < goalsAway) awayWins += 1;
    else draws += 1;
    if (goalsHome + goalsAway > 2.5) over25 += 1;
    if (goalsHome > 0 && goalsAway > 0) btts += 1;
  }

  const share = (value) => round(value / runs, 4);
  const p1 = share(homeWins);
  const pX = share(draws);
  const p2 = share(awayWins);
  const se = Math.sqrt((p1 * (1 - p1)) / runs);
  const totalPath = Object.values(paths).reduce((sum, value) => sum + value, 0) || 1;
  return {
    runs,
    p1, pX, p2,
    over25: share(over25),
    btts: share(btts),
    expected_goals: round(totalGoals / runs, 2),
    se: round(se, 4),
    half_width: round(1.96 * Math.max(se, Math.sqrt((pX * (1 - pX)) / runs), Math.sqrt((p2 * (1 - p2)) / runs)), 4),
    phases: BLOCK_LABELS.map((label, index) => ({
      label,
      lambda_home: round(blockLambda[index].home / Math.max(1, blockLambda[index].runs), 3),
      lambda_away: round(blockLambda[index].away / Math.max(1, blockLambda[index].runs), 3),
      goal_share: round(blockGoals[index] / Math.max(1, totalGoals), 3),
    })),
    pathways: Object.fromEntries(Object.entries(paths).map(([key, value]) => [key, round(value / totalPath, 3)])),
  };
}

/* ------------------------------------------------------- the causal readout */

const readoutCache = new Map();

function baseLambdas({ homeForm, awayForm, homeSeason, awaySeason, homeVenue, awayVenue, baseline }) {
  const reference = baseline || leagueBaseline(null, '9999-12-31');
  const homeAvg = reference?.home ?? null;
  const awayAvg = reference?.away ?? null;
  const goalsAvg = reference?.goals ?? null;
  if (homeAvg === null || awayAvg === null || goalsAvg === null || !goalsAvg) return null;

  // Venue splits are the primary read when both sides have enough of them: the
  // home side's home scoring against the away side's away conceding, and the
  // reverse. Each rate is already shrunk toward the league's venue average.
  if (homeVenue?.matches >= 4 && awayVenue?.matches >= 4) {
    return {
      home: round(clamp((homeVenue.shrunk.goals_for * awayVenue.shrunk.goals_against) / homeAvg, 0.25, 3.4), 3),
      away: round(clamp((awayVenue.shrunk.goals_for * homeVenue.shrunk.goals_against) / awayAvg, 0.25, 3.4), 3),
      sources: { home: 'venue-split', away: 'venue-split' },
    };
  }
  // Season-to-date rates are the stable capability estimate; the last-10
  // shrunk window is the fallback when a side has too few season rows.
  const rateFor = (form, season) => {
    if (season && season.matches >= 5) {
      return { goals_for: season.shrunk.goals_for, goals_against: season.shrunk.goals_against, source: 'season' };
    }
    const goalsFor = form?.shrunk?.goals_for ?? form?.raw?.goals_for ?? goalsAvg;
    const goalsAgainst = form?.shrunk?.goals_against ?? form?.raw?.goals_against ?? goalsAvg;
    return { goals_for: goalsFor, goals_against: goalsAgainst, source: 'last-10 shrunk' };
  };
  const homeRate = rateFor(homeForm, homeSeason);
  const awayRate = rateFor(awayForm, awaySeason);
  const attack = (rate) => clamp((rate.goals_for ?? goalsAvg) / goalsAvg, 0.35, 2.6);
  const defence = (rate) => clamp((rate.goals_against ?? goalsAvg) / goalsAvg, 0.35, 2.6);
  return {
    home: round(clamp(homeAvg * attack(homeRate) * defence(awayRate), 0.3, 3.4), 3),
    away: round(clamp(awayAvg * attack(awayRate) * defence(homeRate), 0.3, 3.4), 3),
    sources: { home: homeRate.source, away: awayRate.source },
  };
}

/**
 * The full pre-match read for one fixture: shrunk form, availability, the
 * opponent's attacking profile, the exposure/capability graph, the mechanism
 * history, and two script simulations (with and without the mechanisms).
 *
 * Only rows dated before `date` are read, so this is safe for a fixture that
 * has already been played: it is the read that was available at kick-off.
 */
export function causalReadout({ home, away, date, league = '', country = '', runs = 2500, seedKey = null }) {
  const key = `R|${home}|${away}|${date}|${runs}`;
  if (readoutCache.has(key)) return readoutCache.get(key);
  const handle = db();
  const leagueLabel = resolveLeague(league, date, country) || league;

  const homeForm = formRead(home, date, leagueLabel);
  const awayForm = formRead(away, date, leagueLabel);
  const homeSeason = seasonRead(home, date, leagueLabel);
  const awaySeason = seasonRead(away, date, leagueLabel);
  const homeVenue = venueRead(home, date, leagueLabel, 'home');
  const awayVenue = venueRead(away, date, leagueLabel, 'away');
  const baseline = leagueBaseline(leagueLabel, date) || leagueBaseline(null, date);
  const leagueStyle = styleBaseline(leagueLabel, date);
  const homeStyle = styleProfile(home, date);
  const awayStyle = styleProfile(away, date);
  const homeAvailability = availabilityRead(home, date);
  const awayAvailability = availabilityRead(away, date);
  const homeKeeper = keeperRead(home, date);
  const awayKeeper = keeperRead(away, date);
  const homeBench = benchRead(home, date);
  const awayBench = benchRead(away, date);
  const homeProfile = mechanismProfile(homeAvailability.teamId, date);
  const awayProfile = mechanismProfile(awayAvailability.teamId, date);

  const lambdas = baseLambdas({ homeForm, awayForm, homeSeason, awaySeason, homeVenue, awayVenue, baseline });
  const edges = [];
  const gaps = [];

  const discount = (availability) => {
    if (!availability.asOf) return 0.5;
    // A snapshot a month old is not this fixture's team news.
    return clamp(1 - Math.max(0, availability.ageDays || 0) / 45, 0.35, 1);
  };

  const exposureFor = ({ ownAvailability, ownStyle, oppStyle }) => {
    const defendersOut = ownAvailability.counts?.byGroup?.D || 0;
    if (!defendersOut) return { weight: 0, evidence: [] };
    const backLine = (() => {
      const parts = String(ownStyle?.formation || '').split('-').map(Number).filter(Number.isFinite);
      return parts.length >= 3 && parts[0] >= 3 && parts[0] <= 5 ? parts[0] : 4;
    })();
    // A back four has four slots and one recognised cover, so a fifth missing
    // defender is total exposure rather than more than total.
    const share = clamp(defendersOut / Math.max(3, backLine + 1), 0, 1);
    const crossRatio = leagueStyle?.crosses && oppStyle?.crosses ? clamp(oppStyle.crosses / leagueStyle.crosses, 0.4, 2) : null;
    const boxRatio = leagueStyle?.box_touches && oppStyle?.box_touches ? clamp(oppStyle.box_touches / leagueStyle.box_touches, 0.4, 2) : null;
    const volume = crossRatio === null && boxRatio === null ? 0.8 : clamp(((crossRatio ?? 1) * 0.6) + ((boxRatio ?? 1) * 0.4), 0.4, 1.8);
    const attack = clamp((oppStyle?.xg ?? baseline?.goals ?? 1.3) / (baseline?.goals || 1.3), 0.5, 1.8);
    const weight = clamp(share * volume * attack * 0.2 * discount(ownAvailability), 0, 0.22);
    const evidence = [
      `${defendersOut} defender(s) out (${ownAvailability.rows.filter((row) => row.group === 'D' && row.status !== 'doubtful').map((row) => row.name).join(', ')})`,
      `back line in the last stored shape: ${backLine}`,
      oppStyle?.crosses !== null && oppStyle?.crosses !== undefined ? `opponent cross volume ${oppStyle.crosses}/match${leagueStyle ? ` vs league ${leagueStyle.crosses}` : ''}` : 'opponent cross volume not stored',
      oppStyle?.box_touches !== null && oppStyle?.box_touches !== undefined ? `opponent box entries ${oppStyle.box_touches}/match` : 'opponent box entries not stored',
      `snapshot age ${ownAvailability.ageDays ?? '?'} day(s)${ownAvailability.asOf ? ` (${ownAvailability.asOf})` : ''}`,
    ];
    return { weight: round(weight, 3), share: round(share, 2), volume: round(volume, 2), evidence };
  };

  const homeExposure = exposureFor({ ownAvailability: homeAvailability, ownStyle: homeStyle, oppStyle: awayStyle });
  const awayExposure = exposureFor({ ownAvailability: awayAvailability, ownStyle: awayStyle, oppStyle: homeStyle });

  if (homeExposure.weight > 0) {
    edges.push({
      kind: 'defensive_vulnerability',
      side: 'home',
      label: `${home} back line vs ${away}'s delivery`,
      weight: homeExposure.weight,
      raises: `${away} scoring rate`,
      evidence: homeExposure.evidence,
    });
  }
  if (awayExposure.weight > 0) {
    edges.push({
      kind: 'defensive_vulnerability',
      side: 'away',
      label: `${away} back line vs ${home}'s delivery`,
      weight: awayExposure.weight,
      raises: `${home} scoring rate`,
      evidence: awayExposure.evidence,
    });
  }

  const finishingFor = (keeper) => {
    if (!keeper || keeper.goals_prevented === null) return { multiplier: 1, evidence: null };
    const reliability = keeper.reliability ?? 0.5;
    const value = keeper.goals_prevented * reliability;
    return {
      multiplier: round(clamp(1 - 0.14 * clamp(value, -1.5, 1.5), 0.82, 1.2), 3),
      evidence: `keeper ${round(keeper.goals_prevented, 2)} goals prevented over ${keeper.matches} stored match(es)`,
    };
  };
  const homeFinishing = finishingFor(awayKeeper);
  const awayFinishing = finishingFor(homeKeeper);
  if (awayKeeper.goals_prevented !== null) {
    edges.push({
      kind: 'goalkeeper_execution',
      side: 'away',
      label: `${away} keeper post-shot record`,
      weight: round(Math.abs(awayKeeper.goals_prevented) * 0.2, 3),
      raises: awayKeeper.goals_prevented < 0 ? `${home} finishing` : `${away} shot-stopping`,
      evidence: [homeFinishing.evidence],
    });
  }
  if (homeKeeper.goals_prevented !== null) {
    edges.push({
      kind: 'goalkeeper_execution',
      side: 'home',
      label: `${home} keeper post-shot record`,
      weight: round(Math.abs(homeKeeper.goals_prevented) * 0.2, 3),
      raises: homeKeeper.goals_prevented < 0 ? `${away} finishing` : `${home} shot-stopping`,
      evidence: [awayFinishing.evidence],
    });
  }

  const benchMultiplier = (bench) => {
    if (!bench) return { value: 0, evidence: null };
    const importance = bench.delta ? clamp(bench.delta * 2.2, -0.1, 0.14) : 0;
    const rating = bench.rating_delta !== null && bench.rating_delta !== undefined ? clamp(bench.rating_delta * 0.04, -0.08, 0.08) : 0;
    const value = clamp(importance + rating, -0.12, 0.16);
    if (!value) return { value: 0, evidence: null };
    return {
      value: round(value, 3),
      evidence: [
        bench.rating_delta !== null && bench.rating_delta !== undefined
          ? `bench rating ${bench.bench_rating} vs starters ${bench.starter_rating} (${bench.asOf})`
          : null,
        bench.delta ? `goal involvement ${bench.bench_importance} vs ${bench.starter_importance}` : null,
      ].filter(Boolean).join(' · '),
    };
  };
  const homeBenchMult = benchMultiplier(homeBench);
  const awayBenchMult = benchMultiplier(awayBench);
  for (const [side, team, bench, mult] of [['home', home, homeBench, homeBenchMult], ['away', away, awayBench, awayBenchMult]]) {
    if (!mult.evidence) continue;
    edges.push({
      kind: 'bench_depth',
      side,
      label: `${team} bench quality`,
      weight: round(Math.abs(mult.value), 3),
      raises: mult.value >= 0 ? 'late chance creation' : 'late drop-off',
      evidence: [mult.evidence],
    });
  }

  /* form reliability is itself an edge: thin evidence cannot drive the read */
  for (const [side, team, form] of [['home', home, homeForm], ['away', away, awayForm]]) {
    if (form.matches >= 3) continue;
    edges.push({
      kind: 'thin_evidence',
      side,
      label: `${team} form window`,
      weight: round(1 - form.reliability, 3),
      raises: 'uncertainty, not form',
      evidence: [
        `${form.matches} prior match(es) in the window`,
        `raw PPG ${form.raw.ppg ?? '—'} shrunk to ${form.shrunk.ppg ?? '—'} (reliability ${form.reliability})`,
      ],
    });
    gaps.push(`${team}: only ${form.matches} prior match(es) stored, form shrunk to the league prior`);
  }

  /* capability edges from the opponent's stored shape */
  for (const [side, team, own, opp, oppName] of [['home', home, homeStyle, awayStyle, away], ['away', away, awayStyle, homeStyle, home]]) {
    const venueEntry = side === 'home' ? homeVenue : awayVenue;
    const venuePrior = side === 'home' ? baseline?.home : baseline?.away;
    if (own.crosses === null) continue;
    edges.push({
      kind: 'attacking_capability',
      side,
      label: `${team} chance creation`,
      weight: round(clamp((own.xg ?? 1.3) / (baseline?.goals || 1.3), 0, 2) / 2, 3),
      raises: `${team} scoring rate`,
      evidence: [
        `${own.crosses} crosses, ${own.box_touches ?? '—'} box entries, ${own.xg ?? '—'} xG per match over ${own.matches}`,
        own.formation ? `usual shape ${own.formation}` : 'shape not stored',
        `xG share after half-time ${own.xg_late_share === null ? '—' : `${Math.round(own.xg_late_share * 100)}%`}`,
        venueEntry
          ? `${side === 'home' ? 'at home' : 'away'}: ${venueEntry.record}, ${venueEntry.raw.goals_for} GF / ${venueEntry.raw.goals_against} GA in ${venueEntry.matches} match(es)`
          : null,
      ].filter(Boolean),
    });
    // A weak venue attack is a capability constraint, not a form penalty: it
    // caps how much a depleted back line can actually be punished.
    if (venueEntry && venueEntry.matches >= 4 && venuePrior) {
      const ratio = venueEntry.shrunk.goals_for / venuePrior;
      if (ratio < 0.85) {
        edges.push({
          kind: 'capability_constraint',
          side,
          label: `${team} ${side === 'home' ? 'home' : 'away'} scoring`,
          weight: round(clamp(1 - ratio, 0, 1), 3),
          raises: `lowers ${team}'s scoring rate below the league ${side === 'home' ? 'home' : 'away'} average`,
          evidence: [
            `${venueEntry.record} in ${venueEntry.matches} ${side === 'home' ? 'home' : 'away'} match(es)`,
            `${venueEntry.raw.goals_for} goals for, ${venueEntry.raw.goals_against} against per match`,
            `league ${side === 'home' ? 'home' : 'away'} average ${venuePrior}`,
          ],
        });
      }
    }
    if (own.xg_late_share !== null && own.xg_late_share >= 0.62) {
      edges.push({
        kind: 'late_phase_capability',
        side,
        label: `${team} second-half profile`,
        weight: round(clamp(own.xg_late_share - 0.5, 0, 0.5), 3),
        raises: `${team} second-half scoring`,
        evidence: [`${Math.round(own.xg_late_share * 100)}% of its stored xG arrives after half-time`],
      });
    }
  }

  /* the mechanism history for both sides, as prior rates */
  const mechanismRows = (profile, team, side) => {
    const entries = Object.values(profile.tags || {})
      .sort((a, b) => b.count - a.count)
      .slice(0, 6)
      .map((entry) => ({ tag: entry.tag, count: entry.count, rate: entry.rate, example: entry.example }));
    return { team, side, matches: profile.matches, tags: entries };
  };

  /* paths for goal attribution */
  const pathSpec = (ownStyle, oppStyle, benchMult, exposure) => {
    const cross = clamp((ownStyle?.crosses && leagueStyle?.crosses ? ownStyle.crosses / leagueStyle.crosses : 0.7) * 0.35, 0, 0.6);
    const setPiece = clamp((ownStyle?.corners && leagueStyle?.corners ? ownStyle.corners / leagueStyle.corners : 0.7) * 0.12, 0, 0.22);
    const bench = clamp((benchMult || 0) * 1.2, 0, 0.2);
    const transition = clamp((exposure || 0) * 1.5, 0, 0.25);
    return { cross: round(cross, 3), set_piece: round(setPiece, 3), bench: round(bench, 3), transition: round(transition, 3) };
  };
  const homePaths = pathSpec(homeStyle, awayStyle, homeBenchMult.value, awayExposure.weight);
  const awayPaths = pathSpec(awayStyle, homeStyle, awayBenchMult.value, homeExposure.weight);

  const chaseFor = (profile, side) => {
    const swing = profile.tags?.post_halftime_swing;
    const doubleSub = profile.tags?.halftime_double_sub;
    const base = 0.1;
    const bonus = (swing ? 0.04 : 0) + (doubleSub ? 0.04 : 0);
    return round(base + bonus, 3);
  };

  const seed = seedFrom(seedKey || `${home}|${away}|${date}`);
  const live = lambdas
    ? simulateScript({
        lambdaHome: lambdas.home,
        lambdaAway: lambdas.away,
        runs,
        seed,
        home: {
          defenceExposure: homeExposure.weight,
          finishing: homeFinishing.multiplier,
          bench: homeBenchMult.value,
          chase: chaseFor(homeProfile, 'home'),
          latePush: 0.05,
          paths: homePaths,
        },
        away: {
          defenceExposure: awayExposure.weight,
          finishing: awayFinishing.multiplier,
          bench: awayBenchMult.value,
          chase: chaseFor(awayProfile, 'away'),
          latePush: 0.05,
          paths: awayPaths,
        },
      })
    : null;
  const neutral = lambdas
    ? simulateScript({ lambdaHome: lambdas.home, lambdaAway: lambdas.away, runs, seed, neutral: true })
    : null;

  const readout = {
    engine: ENGINE,
    fixture: { home, away, date, league: leagueLabel || null, league_input: league || null },
    lambdas,
    baseline,
    league_style: leagueStyle,
    form: { home: homeForm, away: awayForm },
    season: { home: homeSeason, away: awaySeason },
    venue: { home: homeVenue, away: awayVenue },
    style: { home: homeStyle, away: awayStyle },
    availability: { home: homeAvailability, away: awayAvailability },
    keepers: { home: homeKeeper, away: awayKeeper },
    bench: { home: homeBench, away: awayBench },
    mechanisms: {
      home: mechanismRows(homeProfile, home, 'home'),
      away: mechanismRows(awayProfile, away, 'away'),
    },
    edges,
    gaps,
    script: live,
    neutral,
    effect: live && neutral
      ? {
          p1: round(live.p1 - neutral.p1, 4),
          pX: round(live.pX - neutral.pX, 4),
          p2: round(live.p2 - neutral.p2, 4),
          expected_goals: round(live.expected_goals - neutral.expected_goals, 3),
        }
      : null,
    phase_script: describePhases({ home, away, live, homeExposure, awayExposure, homeStyle, awayStyle, homeKeeper, awayKeeper, homeBench, awayBench }),
    basis: 'Prior matches and stored mechanism tags dated strictly before kick-off; raw form shrunk to the league baseline with weight n/(n+6). Odds are not read.',
    generatedAt: new Date().toISOString(),
  };
  readoutCache.set(key, readout);
  if (readoutCache.size > 60) readoutCache.delete(readoutCache.keys().next().value);
  return readout;
}

/**
 * The stored first-goal survival curve, conditional on the match producing a
 * goal. The engine's timing market reads this instead of assuming a flat
 * Poisson: real first goals arrive later than exponential because the early
 * minutes carry almost no hazard.
 */
let firstGoalCache = null;
export function firstGoalCurve() {
  if (firstGoalCache !== null) return firstGoalCache || null;
  try {
    const handle = getDb();
    const rows = handle.prepare(`
      SELECT first_goal_minute AS minute, COUNT(*) AS count
        FROM match_facts
       WHERE status = 'fin' AND first_goal_minute IS NOT NULL AND first_goal_minute BETWEEN 1 AND 90
       GROUP BY first_goal_minute
    `).all();
    const total = rows.reduce((sum, row) => sum + row.count, 0);
    const corpus = handle.prepare(`
      SELECT AVG(ft_home + ft_away) AS lambda,
             COUNT(*) AS matches,
             SUM(CASE WHEN ft_home + ft_away = 0 THEN 1 ELSE 0 END) AS goalless
        FROM match_facts
       WHERE status = 'fin' AND ft_home IS NOT NULL AND ft_away IS NOT NULL
    `).get();
    if (!total) {
      firstGoalCache = false;
      return null;
    }
    const byMinute = new Map(rows.map((row) => [Number(row.minute), row.count]));
    const points = [];
    let seen = 0;
    for (let minute = 0; minute <= 90; minute += 1) {
      if (minute > 0) seen += byMinute.get(minute) || 0;
      if (minute === 0 || minute % 5 === 0 || minute === 28 || minute === 90) {
        points.push([minute, round(1 - seen / total, 4)]);
      }
    }
    // Goals are overdispersed against a flat Poisson (10% of stored matches end
    // 0-0), so the any-goal term is calibrated to the observed goalless share
    // instead of exp(-lambda).
    const corpusLambda = num(corpus?.lambda) || 0;
    const goallessShare = corpus?.matches ? corpus.goalless / corpus.matches : null;
    const dispersion = goallessShare > 0 && corpusLambda > 0
      ? round(Math.log(1 / goallessShare) / corpusLambda, 4)
      : 1;
    firstGoalCache = {
      points,
      matches: total,
      corpusLambda: round(corpusLambda, 3),
      goallessShare: round(goallessShare, 4),
      dispersion,
    };
    return firstGoalCache;
  } catch {
    firstGoalCache = false;
    return null;
  }
}

/** The three-phase script in words, each sentence tied to a stored number. */
function describePhases({ home, away, live, homeExposure, awayExposure, homeStyle, awayStyle, homeKeeper, awayKeeper, homeBench, awayBench }) {
  if (!live) return [];
  const phase = (label, from, to) => {
    const slice = live.phases.slice(from, to);
    return {
      label,
      lambda_home: round(slice.reduce((sum, row) => sum + (row.lambda_home || 0), 0), 2),
      lambda_away: round(slice.reduce((sum, row) => sum + (row.lambda_away || 0), 0), 2),
    };
  };
  const p1 = phase('Phase 1 · 0–45′ · shape carried from the last match', 0, 3);
  const p2phase = phase('Phase 2 · 46–67′ · reaction window', 3, 4);
  const p3 = phase('Phase 3 · 68–90+′ · bench and fatigue', 4, 6);
  const lines = [];
  lines.push({
    ...p1,
    read: `${home} ${homeStyle.formation_last || homeStyle.formation || 'shape'} against ${away} ${awayStyle.formation_last || awayStyle.formation || 'shape'}: the model expects ${p1.lambda_home}–${p1.lambda_away} goals before half-time.`,
    evidence: [
      `${home} ${homeStyle.crosses ?? '—'} crosses and ${homeStyle.box_touches ?? '—'} box entries per match`,
      `${away} ${awayStyle.crosses ?? '—'} crosses and ${awayStyle.box_touches ?? '—'} box entries per match`,
      homeExposure.weight || awayExposure.weight
        ? `depleted back line exposure: ${home} ${homeExposure.weight}, ${away} ${awayExposure.weight}`
        : 'no depleted back line stored for either side',
    ],
  });
  lines.push({
    ...p2phase,
    read: "Half-time reaction: the trailing side's rate rises, and the side with a stored half-time substitution habit gets the larger lift.",
    evidence: [
      `${home} late xG share ${homeStyle.xg_late_share === null ? '—' : Math.round(homeStyle.xg_late_share * 100) + '%'}`,
      `${away} late xG share ${awayStyle.xg_late_share === null ? '—' : Math.round(awayStyle.xg_late_share * 100) + '%'}`,
    ],
  });
  lines.push({
    ...p3,
    read: 'Bench depth and fatigue decide the last quarter: a bench with no quality drop adds chances, a depleted defence concedes more.',
    evidence: [
      `${home} bench delta ${homeBench.delta ?? '—'} · keeper ${homeKeeper.goals_prevented ?? '—'} goals prevented`,
      `${away} bench delta ${awayBench.delta ?? '—'} · keeper ${awayKeeper.goals_prevented ?? '—'} goals prevented`,
    ],
  });
  return lines;
}

/**
 * The post-match review: what the engine expected at kick-off, what the stored
 * halves actually did, and the mechanism tags that link them. The expectation
 * is rebuilt from rows dated before the match, so nothing leaks backwards.
 */
export function reviewMatch(key, { runs = 1200 } = {}) {
  const context = matchContext(key);
  if (!context) return null;
  const { match, payload } = context;
  const readout = causalReadout({
    home: match.home,
    away: match.away,
    date: match.date,
    league: match.league || '',
    runs,
    seedKey: key,
  });
  const first = stageOf(payload, /^1st half/i);
  const second = stageOf(payload, /^2nd half/i);
  const actual = {
    xg_first: {
      home: statNumbers(statPair(first, 'Expected goals (xG)'), 'home')?.value ?? null,
      away: statNumbers(statPair(first, 'Expected goals (xG)'), 'away')?.value ?? null,
    },
    xg_second: {
      home: statNumbers(statPair(second, 'Expected goals (xG)'), 'home')?.value ?? null,
      away: statNumbers(statPair(second, 'Expected goals (xG)'), 'away')?.value ?? null,
    },
    box_touches_first: {
      home: statNumbers(statPair(first, 'Touches in opposition box'), 'home')?.value ?? null,
      away: statNumbers(statPair(first, 'Touches in opposition box'), 'away')?.value ?? null,
    },
    score: { home: num(match.home_score), away: num(match.away_score), outcome: match.outcome },
  };
  const mechanisms = readMechanisms(key);
  return {
    engine: ENGINE,
    key: String(key),
    match: { home: match.home, away: match.away, date: match.date, league: match.league },
    pre_match: {
      p1: readout.script?.p1 ?? null,
      pX: readout.script?.pX ?? null,
      p2: readout.script?.p2 ?? null,
      neutral: readout.neutral,
      effect: readout.effect,
      edges: readout.edges,
      form: readout.form,
      availability: readout.availability,
    },
    actual,
    mechanisms,
    verdict: mechanisms.slice(0, 4).map((row) => ({ tag: row.tag, side: row.side, narrative: row.narrative, evidence: row.evidence })),
  };
}

/* --------------------------------------------------------------- backfill */

/** Tag every stored match that has layers. Used once to build the graph. */
export function backfillMechanisms({ limit = 0, since = null, until = null, log = null } = {}) {
  const handle = db();
  const params = [];
  let sql = "SELECT key FROM matches WHERE home_score IS NOT NULL AND home_score != ''";
  if (since) { sql += ' AND date >= ?'; params.push(since); }
  if (until) { sql += ' AND date <= ?'; params.push(until); }
  sql += ' ORDER BY date, key';
  if (limit > 0) sql += ` LIMIT ${Number(limit)}`;
  const rows = handle.prepare(sql).all(...params);
  let written = 0;
  let tagged = 0;
  let failed = 0;
  for (const row of rows) {
    try {
      const result = writeMechanisms(row.key);
      written += 1;
      tagged += result.written;
      if (log && written % 500 === 0) log(`[mechanisms] ${written}/${rows.length} matches, ${tagged} tags`);
    } catch (error) {
      failed += 1;
      if (log && failed <= 5) log(`[mechanisms] ${row.key}: ${error.message}`);
    }
  }
  return { matches: rows.length, written, tags: tagged, failed };
}
