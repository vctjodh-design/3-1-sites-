/**
 * A 2D football match: 22 agents on a 105 x 68 m pitch, a ball with its own
 * physics, and per-player attributes read from the FIFA profile export that was
 * downloaded into data/raw/player_profiles. Nothing here is trained — this is the
 * environment the imitation/RL work is meant to run in: a team shape that slides
 * with the ball, pressing, passing lanes, shots, saves, tackles, stamina that
 * drains with sprinting and a small amount of noise that grows with fatigue.
 *
 * Pure simulation: no timers, no I/O per tick. The server owns the clock.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeName, samePlayer } from './playerNames.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROFILE_CSV = path.join(
  __dirname,
  '..',
  'data',
  'raw',
  'player_profiles',
  'fifa23',
  'fifa_data.csv',
);

export const PITCH = { length: 105, width: 68 };
const GOAL = { width: 7.32, height: 2.44 };
const CENTER_Y = PITCH.width / 2;
const HOME_GOAL_X = 0;
const AWAY_GOAL_X = PITCH.length;

// Formation slots in the team's own attacking frame: x is metres from the own
// goal line, y across the pitch. Mirrored for the away side.
const SLOTS = [
  { role: 'GK', group: 'GK', x: 5, y: 34 },
  { role: 'LB', group: 'DEF', x: 21, y: 9.5 },
  { role: 'CB', group: 'DEF', x: 17, y: 26 },
  { role: 'CB', group: 'DEF', x: 17, y: 42 },
  { role: 'RB', group: 'DEF', x: 21, y: 58.5 },
  { role: 'LM', group: 'MID', x: 44, y: 8.5 },
  { role: 'CM', group: 'MID', x: 38, y: 26 },
  { role: 'CM', group: 'MID', x: 38, y: 42 },
  { role: 'RM', group: 'MID', x: 44, y: 59.5 },
  { role: 'ST', group: 'FWD', x: 64, y: 27.5 },
  { role: 'ST', group: 'FWD', x: 64, y: 40.5 },
];

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const hypot = (x, y) => Math.sqrt(x * x + y * y);

/**
 * The stream every draw in a match comes from. A seeded match replays exactly:
 * the same seed, the same inputs and the same clock produce the same goals, so a
 * prediction that names its seed can be reproduced and checked instead of
 * quietly changing under the viewer.
 */
let random = Math.random;
const rand = (a = 1) => random() * a;
const randRange = (a, b) => a + random() * (b - a);

/** mulberry32: small, fast, and identical on every core for the same seed. */
function seeded(seed) {
  let state = (Number(seed) || 1) >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Point the match engine at a seeded stream (or back at the clock's). */
export function seedMatchEngine(seed) {
  random = seed === null || seed === undefined ? Math.random : seeded(seed);
  return random;
}

/**
 * A fresh stream for draws the pitch does not make (corners, cards). Seeded the
 * same way as the match, so a replay is reproducible on any core.
 */
export function seededStream(seed) {
  return seed === null || seed === undefined ? Math.random : seeded(seed);
}

/* ------------------------------------------------------------------ profiles */

function parseCsvLine(line) {
  const row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i];
    if (quoted) {
      if (c === '"') {
        if (line[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          quoted = false;
        }
      } else {
        field += c;
      }
    } else if (c === '"') {
      quoted = true;
    } else if (c === ',') {
      row.push(field);
      field = '';
    } else {
      field += c;
    }
  }
  row.push(field);
  return row;
}

let profileCache = null;

/**
 * The export wraps every physical line in one pair of quotes, so each line is
 * unwrapped before the CSV parse. Read as latin1: the names carry accents that
 * are not valid UTF-8 in this file.
 */
function loadProfiles() {
  if (profileCache) return profileCache;
  let lines;
  try {
    lines = fs
      .readFileSync(PROFILE_CSV, 'latin1')
      .split('\n')
      .map((l) => l.replace(/\r$/, ''))
      .filter(Boolean)
      .map((l) => (l.startsWith('"') && l.endsWith('"') ? l.slice(1, -1) : l));
  } catch {
    profileCache = new Map();
    return profileCache;
  }
  if (!lines.length) {
    profileCache = new Map();
    return profileCache;
  }
  const head = parseCsvLine(lines[0]);
  const col = (name) => head.indexOf(name);
  const idx = {
    name: col('Name'),
    club: col('Club'),
    position: col('Position'),
    overall: col('Overall'),
    acceleration: col('Acceleration'),
    sprint: col('SprintSpeed'),
    stamina: col('Stamina'),
    weakFoot: col('Weak Foot'),
    foot: col('Preferred Foot'),
    jersey: col('Jersey Number'),
  };

  const clubs = new Map();
  for (const line of lines.slice(1)) {
    const cells = parseCsvLine(line);
    const club = cells[idx.club];
    if (!club) continue;
    const num = (key) => {
      const v = Number(cells[idx[key]]);
      return Number.isFinite(v) ? v : 0;
    };
    const player = {
      name: String(cells[idx.name] || '').trim() || 'Unknown',
      club,
      position: String(cells[idx.position] || '').toUpperCase(),
      overall: num('overall'),
      acceleration: num('acceleration'),
      sprint: num('sprint'),
      stamina: num('stamina'),
      weakFoot: num('weakFoot'),
      foot: String(cells[idx.foot] || 'Right'),
      jersey: num('jersey'),
    };
    if (!clubs.has(club)) clubs.set(club, []);
    clubs.get(club).push(player);
  }
  profileCache = clubs;
  return profileCache;
}

let clubsCache = null;

/** Clubs with a full squad, strongest average overall first. */
export function listClubs() {
  if (clubsCache) return clubsCache;
  const clubs = loadProfiles();
  const out = [];
  for (const [name, players] of clubs) {
    if (players.length < 20) continue;
    const keepers = players.filter((p) => p.position === 'GK').length;
    if (!keepers) continue;
    const avg = players.reduce((sum, p) => sum + p.overall, 0) / players.length;
    out.push({ name, players: players.length, average: Math.round(avg * 10) / 10 });
  }
  out.sort((a, b) => b.average - a.average || a.name.localeCompare(b.name));
  clubsCache = out;
  return clubsCache;
}

/* ---------------------------------------------------------------- club lookup */

// Stored fixtures use the bookmaker's short names ("Wolves", "QPR", "Oxford
// Utd"), so a fixture is matched to a squad profile by name rather than by id.
// Only the clubs that the simple forms cannot reach are listed by hand.
const CLUB_ALIASES = {
  wolves: 'Wolverhampton Wanderers',
  qpr: 'Queens Park Rangers',
  'west brom': 'West Bromwich Albion',
  'man utd': 'Manchester United',
  'man united': 'Manchester United',
  'man city': 'Manchester City',
  'nottm forest': 'Nottingham Forest',
  "nott'm forest": 'Nottingham Forest',
  spurs: 'Tottenham Hotspur',
  brighton: 'Brighton & Hove Albion',
  'sheffield utd': 'Sheffield United',
  'sheffield wed': 'Sheffield Wednesday',
  'west ham': 'West Ham United',
  'newcastle utd': 'Newcastle United',
  'inter milan': 'Inter',
  'internazionale': 'Inter',
  'bayern munich': 'FC Bayern München',
  'bayern munchen': 'FC Bayern München',
  'dortmund': 'Borussia Dortmund',
  'psg': 'Paris Saint-Germain',
  'atletico madrid': 'Atlético Madrid',
  'atletico': 'Atlético Madrid',
  'sporting': 'Sporting CP',
  monchengladbach: 'Borussia Mönchengladbach',
  'b monchengladbach': 'Borussia Mönchengladbach',
  'a salzburg': 'FC Red Bull Salzburg',
  'red bull salzburg': 'FC Red Bull Salzburg',
  'celta vigo': 'RC Celta',
  celta: 'RC Celta',
  lyon: 'Olympique Lyonnais',
  marseille: 'Olympique de Marseille',
  'guadalajara chivas': 'Guadalajara',
  'u de chile': 'Universidad de Chile',
  'u catolica': 'Universidad Católica',
  'a italiano': 'Audax Italiano',
  'd concepcion': 'Deportes Concepción',
  'dep a coruna': 'Deportivo de La Coruña',
  'dep pasto': 'Deportivo Pasto',
  'ind del valle': 'Independiente del Valle',
  'paris fc': null,
};

const TOKEN_ALIASES = { utd: 'united', st: 'saint' };
// Club-type words carry no identity, so they are not compared: "Team FC" must
// not become the first profile club that happens to have "Team" in its name.
const TOKEN_STOPWORDS = new Set([
  'fc', 'cf', 'club', 'team', 'sc', 'ac', 'afc', 'cd', 'ca', 'ec', 'sd', 'se', 'sk', 'fk', 'nk',
  'as', 'ss', 'us', 'ud', 'sv', 'vfl', 'vfb', 'tsg', 'fsv', 'bsc', 'kv', 'ksv', 'rsc', 'rfc', 'jsk',
]);

function normClub(name) {
  return String(name || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function clubTokens(norm) {
  return norm
    .split(' ')
    .map((t) => (t in TOKEN_ALIASES ? TOKEN_ALIASES[t] : t))
    .filter((t) => t && !TOKEN_STOPWORDS.has(t) && !/^\d+$/.test(t));
}

function trigrams(s) {
  const padded = ` ${s} `;
  const out = new Set();
  for (let i = 0; i < padded.length - 2; i += 1) out.add(padded.slice(i, i + 3));
  return out;
}

// A fixtures board resolves the same club name on every row and every reload,
// so the normalised names, tokens and trigrams are built once rather than
// re-derived (over ~650 clubs) for each lookup.
let clubIndex = null;
const resolvedNames = new Map();

function getClubIndex() {
  if (clubIndex) return clubIndex;
  const exact = new Map();
  const entries = [];
  for (const c of listClubs()) {
    const norm = normClub(c.name);
    exact.set(norm, c.name);
    entries.push({ name: c.name, tokens: clubTokens(norm), grams: trigrams(norm) });
  }
  clubIndex = { exact, entries };
  return clubIndex;
}

/**
 * The squad-profile club for a fixture name, or null when the export holds no
 * squad for that club. Exact names win, then an alias, then a name that contains
 * the other, then shared tokens, then a fuzzy score.
 */
export function resolveClubName(name) {
  const raw = String(name || '').trim();
  if (!raw) return null;
  if (resolvedNames.has(raw)) return resolvedNames.get(raw);
  const resolved = resolveClubNameUncached(raw);
  if (resolvedNames.size > 5000) resolvedNames.clear();
  resolvedNames.set(raw, resolved);
  return resolved;
}

function resolveClubNameUncached(raw) {
  const { exact, entries } = getClubIndex();
  const key = normClub(raw);
  if (!key) return null;
  if (exact.has(key)) return exact.get(key);

  const aliased = Object.prototype.hasOwnProperty.call(CLUB_ALIASES, key)
    ? CLUB_ALIASES[key]
    : CLUB_ALIASES[raw.toLowerCase()];
  if (aliased) {
    const hit = exact.get(normClub(aliased));
    if (hit) return hit;
  } else if (aliased === null) {
    return null;
  }

  // The profile club may carry extra words ("Wanderers", "United", a sponsor),
  // but every word of the fixture name has to be there: "Al Hilal Omdurman" is
  // not the Saudi "Al Hilal", and "Club Brugge KV U23" is not the first team.
  const tokens = clubTokens(key);
  const byTokens = entries.filter((c) => tokens.length && tokens.every((t) => c.tokens.includes(t)));
  if (byTokens.length) {
    byTokens.sort((a, b) => a.name.length - b.name.length);
    return byTokens[0].name;
  }

  // Below this a name is treated as a different club: a fixture with no squad in
  // the export is reported as such rather than played by a lookalike.
  const own = trigrams(key);
  let best = null;
  let bestScore = 0.8;
  for (const c of entries) {
    let shared = 0;
    for (const g of own) if (c.grams.has(g)) shared += 1;
    const score = (2 * shared) / (own.size + c.grams.size);
    if (score > bestScore) {
      bestScore = score;
      best = c.name;
    }
  }
  return best;
}

const sideOf = (position) => (position.startsWith('L') ? 'L' : position.startsWith('R') ? 'R' : 'C');
const isDefender = (p) => /CB|LB|RB|LWB|RWB/.test(p.position);
const isMidfielder = (p) => /CM|CDM|CAM|LM|RM/.test(p.position);
const isForward = (p) => /ST|CF|LW|RW|LF|RF/.test(p.position);

/**
 * Eleven players for a club, chosen by position and fitted to the 4-4-2 slots.
 *
 * Every shirt is a different real player: the export lists a few men twice under
 * one club and the old selector could hand the same body two slots, so the squad
 * is de-duplicated by name before anything is picked. A player who is out
 * injured or suspended is skipped rather than replaced by a copy of himself.
 * Shirt numbers are the player's own where the export carries one.
 */
/**
 * Eleven players from any squad list, chosen by position and fitted to the
 * 4-4-2 slots. The list is either the profile export's club squad or the squad
 * StatsHub lists for the fixture (lib/simLive.js), so a club outside the export
 * is played with the real players the site names.
 */
function selectEleven(squad, clubName, options = {}) {
  if (!Array.isArray(squad) || squad.length < 11) return null;

  // One row per person: a duplicate name would otherwise allow two agents.
  const unique = [];
  const seen = new Set();
  for (const p of squad) {
    const key = normalizeName(p.name);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    unique.push(p);
  }

  const absent = Array.isArray(options.unavailable) ? options.unavailable : [];
  const unavailable = [];
  const absentNotInSquad = [];
  const available = [];
  for (const p of unique) {
    const hit = absent.find((row) => samePlayer(p.name, typeof row === 'string' ? row : row.name));
    if (!hit) {
      available.push(p);
      continue;
    }
    unavailable.push({
      name: p.name,
      status: typeof hit === 'string' ? 'out' : hit.status || 'out',
      reason: typeof hit === 'string' ? '' : hit.reason || '',
    });
  }
  for (const row of absent) {
    const name = typeof row === 'string' ? row : row.name;
    if (name && !unique.some((p) => samePlayer(p.name, name))) absentNotInSquad.push(name);
  }

  // The same source spells a name differently, so a slot is filled by the first
  // rule that finds anyone: exact side and line, then the line, then any player.
  const used = new Set();
  const sideIs = (side) => (p) => sideOf(p.position) === side;
  const sideTest = (test, side) => (p) => test(p) && sideIs(side)(p);
  const anyPlayer = () => true;

  const pickFor = (rules) => {
    for (const rule of rules) {
      const pool = available.filter((p) => !used.has(p) && rule(p));
      if (!pool.length) continue;
      pool.sort((a, b) => b.overall - a.overall || a.name.localeCompare(b.name));
      used.add(pool[0]);
      return pool[0];
    }
    return null;
  };

  const positionIs = (...roles) => (p) => roles.includes(p.position);
  const RULES = [
    ['GK', [positionIs('GK'), anyPlayer]],
    ['LB', [positionIs('LB', 'LWB'), sideTest(isDefender, 'L'), isDefender, sideTest(isMidfielder, 'L'), anyPlayer]],
    ['CB', [positionIs('CB'), sideTest(isDefender, 'C'), isDefender, anyPlayer]],
    ['CB', [positionIs('CB'), sideTest(isDefender, 'C'), isDefender, anyPlayer]],
    ['RB', [positionIs('RB', 'RWB'), sideTest(isDefender, 'R'), isDefender, sideTest(isMidfielder, 'R'), anyPlayer]],
    ['LM', [positionIs('LM', 'LW'), sideTest(isMidfielder, 'L'), isMidfielder, sideTest(isForward, 'L'), anyPlayer]],
    ['CM', [positionIs('CM', 'CDM', 'CAM'), sideTest(isMidfielder, 'C'), isMidfielder, anyPlayer]],
    ['CM', [positionIs('CM', 'CDM', 'CAM'), sideTest(isMidfielder, 'C'), isMidfielder, anyPlayer]],
    ['RM', [positionIs('RM', 'RW'), sideTest(isMidfielder, 'R'), isMidfielder, sideTest(isForward, 'R'), anyPlayer]],
    ['ST', [positionIs('ST', 'CF'), isForward, sideTest(isMidfielder, 'C'), anyPlayer]],
    ['ST', [positionIs('ST', 'CF'), isForward, sideTest(isMidfielder, 'C'), anyPlayer]],
  ];

  const chosen = [];
  for (const [role, rules] of RULES) {
    const player = pickFor(rules);
    if (player) chosen.push({ ...player, slot: role });
  }
  // A squad thinner than the formation gets its best remaining players.
  while (chosen.length < 11) {
    const extra = pickFor([anyPlayer]);
    if (!extra) break;
    chosen.push({ ...extra, slot: null });
  }

  const SQUAD_NUMBERS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
  const takenNumbers = new Set();
  const players = chosen.slice(0, 11).map((p, i) => {
    const role = SLOTS[i]?.role || p.slot || 'CM';
    let number = Number(p.jersey);
    if (!Number.isInteger(number) || number < 1 || number > 99 || takenNumbers.has(number)) {
      number = SQUAD_NUMBERS.find((n) => !takenNumbers.has(n)) || i + 1;
    }
    takenNumbers.add(number);
    const group = role === 'GK' ? 'GK' : /B$/.test(role) ? 'DEF' : /M$/.test(role) ? 'MID' : 'FWD';
    const natural = p.position === 'GK' ? 'GK' : isDefender(p) ? 'DEF' : isMidfielder(p) ? 'MID' : isForward(p) ? 'FWD' : 'MID';
    const roleSide = /^[LCR][BWM]$/.test(role) ? role[0] : null;
    const wrongSide = (roleSide === 'L' || roleSide === 'R') && sideOf(p.position) !== roleSide;
    // A winger in a wide midfield slot is doing the same job, so it is not a
    // player out of position.
    const wideSlot = role === 'LM' || role === 'RM';
    const outOfPosition = (natural !== group && !(wideSlot && natural === 'FWD')) || wrongSide;
    return { ...p, number, role, group, outOfPosition };
  });

  return { players, unavailable, absentNotInSquad };
}

function buildLineup(clubName, options = {}) {
  // A club the profile export does not hold is played with the squad StatsHub
  // lists for this fixture, when the run brought one.
  if (Array.isArray(options.liveSquad) && options.liveSquad.length) {
    return selectEleven(options.liveSquad, clubName, options);
  }
  const clubs = loadProfiles();
  const squad = clubs.get(clubName) || clubs.get(listClubs()[0]?.name);
  return selectEleven(squad, clubName, options);
}

/* -------------------------------------------------------------------- players */

function mirror(slot, team) {
  return team === 'home' ? { x: slot.x, y: slot.y } : { x: PITCH.length - slot.x, y: PITCH.width - slot.y };
}

function makePlayer(profile, slot, team, index) {
  const base = mirror(slot, team);
  return {
    idx: index,
    team,
    name: profile.name,
    number: profile.number,
    role: slot.role,
    position: profile.position || '',
    outOfPosition: Boolean(profile.outOfPosition),
    rating: clamp(profile.overall || 70, 40, 99),
    // 60 sprint = 6.6 m/s, 99 sprint = 8.7 m/s: the range real wide players show.
    pace: 3.4 + (clamp(profile.sprint, 1, 99) / 100) * 5.4,
    accel: 2.6 + (clamp(profile.acceleration, 1, 99) / 100) * 6.5,
    staminaAttr: clamp(profile.stamina || 65, 30, 99),
    weakFoot: clamp(profile.weakFoot || 3, 1, 5),
    foot: profile.foot === 'Left' ? 'L' : 'R',
    base,
    x: base.x,
    y: base.y,
    vx: 0,
    vy: 0,
    stam: 1,
    think: rand(0.35),
    tackleCd: 0,
    pickupCd: 0,
    shotCd: 0,
    distance: 0,
  };
}

/** A side with no stored record plays at the engine's own baseline. */
const NEUTRAL_FORM = { finish: 1, shoot: 1, press: 1, leak: 1, quality: 1, big: 1, setpiece: 1, squad: 1 };

function makeTeam(profileName, team, news, context) {
  // The profile export's own squad is the richer record (per-player ratings and
  // physicals), so it plays when the club is in it. The live StatsHub squad is
  // the fallback for a club the export does not hold.
  const lineup = buildLineup(profileName, {
    unavailable: news?.unavailable,
    liveSquad:
      !resolveClubName(profileName) && Array.isArray(context?.squad) ? context.squad : null,
  });
  if (!lineup) return null;
  const players = lineup.players.map((p, i) => makePlayer(p, SLOTS[i], team, team === 'home' ? i : 11 + i));
  return {
    team,
    name: profileName,
    color: team === 'home' ? '#3b82f6' : '#ef4444',
    players,
    // The 20 real matches the side brings to the simulation, and the numbers
    // the engine reads off that sequence.
    form: { ...NEUTRAL_FORM, ...(context?.factors || {}) },
    context: context
      ? {
          matches: context.matches || [],
          record: context.record || null,
          standings: context.standings || null,
          asOf: context.asOf || null,
        }
      : null,
    news: {
      known: Boolean(news?.known),
      asOf: news?.asOf || null,
      unavailable: lineup.unavailable,
      doubtful: (news?.doubtful || []).map((row) => ({ name: row.name, status: 'doubtful' })),
      // Team-news names the export does not hold at this club: they are already
      // outside the squad, so they change nothing on the pitch.
      notInSquad: lineup.absentNotInSquad,
      note: news?.note || '',
    },
  };
}

/* ---------------------------------------------------------------------- match */

function emptyStats() {
  return {
    passes: { home: 0, away: 0 },
    completed: { home: 0, away: 0 },
    shots: { home: 0, away: 0 },
    onTarget: { home: 0, away: 0 },
    saves: { home: 0, away: 0 },
    tackles: { home: 0, away: 0 },
    possession: { home: 0, away: 0 },
    distance: { home: 0, away: 0 },
    goals: { home: 0, away: 0 },
  };
}

export function createMatch({ home, away, speed = 8, availability = {}, context = null, seed = null } = {}) {
  // Every replay of a seeded fixture starts from the same stream.
  seedMatchEngine(seed);
  const clubs = listClubs();
  const resolvedHome = resolveClubName(home);
  const resolvedAway = resolveClubName(away);
  // A club outside the profile export keeps its own name when the run brought
  // its squad from StatsHub, instead of being played by an unrelated club.
  const homeName = resolvedHome || (context?.home?.squad?.length ? home : clubs[0]?.name);
  const awayName =
    resolvedAway && resolvedAway !== homeName
      ? resolvedAway
      : context?.away?.squad?.length && away !== homeName
        ? away
        : clubs.find((c) => c.name !== homeName)?.name;
  const homeTeam = makeTeam(homeName, 'home', availability?.home, context?.home);
  const awayTeam = makeTeam(awayName, 'away', availability?.away, context?.away);
  if (!homeTeam || !awayTeam) throw new Error('No player profiles available for a lineup.');
  if (homeTeam.players.length !== 11 || awayTeam.players.length !== 11) {
    throw new Error(
      `Not enough available players for a full eleven: ${homeTeam.name} ${homeTeam.players.length}, ${awayTeam.name} ${awayTeam.players.length}.`,
    );
  }

  const match = {
    home: homeTeam,
    away: awayTeam,
    players: [...homeTeam.players, ...awayTeam.players],
    clock: 0,
    half: 1,
    status: 'live',
    speed,
    score: { home: 0, away: 0 },
    stats: emptyStats(),
    events: [],
    eventSeq: 0,
    ball: { x: PITCH.length / 2, y: CENTER_Y, z: 0, vx: 0, vy: 0, vz: 0 },
    owner: null,
    lastTouch: null,
    pendingPass: null,
    saveLock: 0,
    holdUntil: 0,
    restartLock: 0,
    frameSeq: 0,
  };
  kickoff(match, 'home', 'Kick-off');
  return match;
}

function event(match, type, text, team = null) {
  match.eventSeq += 1;
  match.events.push({
    id: match.eventSeq,
    t: Math.round(match.clock),
    type,
    team,
    text,
  });
  if (match.events.length > 60) match.events.splice(0, match.events.length - 60);
}

function resetShape(match) {
  for (const p of match.players) {
    p.x = p.base.x + randRange(-1.2, 1.2);
    p.y = clamp(p.base.y + randRange(-1.2, 1.2), 2, PITCH.width - 2);
    p.vx = 0;
    p.vy = 0;
    p.think = rand(0.3);
    p.tackleCd = 0;
    p.pickupCd = 0;
  }
}

function kickoff(match, team, note) {
  resetShape(match);
  match.ball.x = PITCH.length / 2;
  match.ball.y = CENTER_Y;
  match.ball.z = 0;
  match.ball.vx = 0;
  match.ball.vy = 0;
  match.ball.vz = 0;
  match.owner = null;
  match.lastTouch = null;
  match.pendingPass = null;
  match.pendingSave = null;
  match.ball.fromShot = false;
  match.saveLock = 0;
  match.restartLock = 0.4;
  const taker = match.players
    .filter((p) => p.team === team && p.role === 'CM')
    .sort((a, b) => hypot(a.x - PITCH.length / 2, a.y - CENTER_Y) - hypot(b.x - PITCH.length / 2, b.y - CENTER_Y))[0];
  if (taker) {
    taker.x = PITCH.length / 2 - (team === 'home' ? 1.2 : -1.2);
    taker.y = CENTER_Y;
    match.owner = taker;
    match.lastTouch = taker;
  }
  if (note) event(match, 'whistle', note, team);
}

const other = (team) => (team === 'home' ? 'away' : 'home');
const ownerTeam = (match) => (match.owner ? match.owner.team : null);
const attackDir = (team) => (team === 'home' ? 1 : -1);
const goalX = (team) => (team === 'home' ? AWAY_GOAL_X : HOME_GOAL_X);
const ownGoalX = (team) => (team === 'home' ? HOME_GOAL_X : AWAY_GOAL_X);

function keeperOf(match, team) {
  return match.players.find((p) => p.team === team && p.role === 'GK');
}

function nearestOpponent(match, player, maxDist = Infinity) {
  let best = null;
  let bestD = maxDist;
  for (const q of match.players) {
    if (q.team === player.team) continue;
    const d = hypot(q.x - player.x, q.y - player.y);
    if (d < bestD) {
      bestD = d;
      best = q;
    }
  }
  return best ? { player: best, dist: bestD } : null;
}

function pressureAt(match, player, radius = 3.2) {
  let count = 0;
  let closest = radius;
  for (const q of match.players) {
    if (q.team === player.team) continue;
    const d = hypot(q.x - player.x, q.y - player.y);
    if (d < radius) count += 1;
    if (d < closest) closest = d;
  }
  return { count, closest, weight: count + (radius - closest) / radius };
}

/* ---------------------------------------------------------------- positioning */

function shapeTarget(match, p) {
  if (p.role === 'GK') return keeperTarget(match, p);

  const ball = match.ball;
  const inPossession = ownerTeam(match) === p.team;
  const dir = attackDir(p.team);

  // The block slides with the ball and the line pushes up in possession.
  let tx = p.base.x + (ball.x - p.base.x) * 0.24 + dir * (inPossession ? 5.5 : -3.5);
  let ty = p.base.y + (ball.y - p.base.y) * 0.3;

  // The back four holds a line; the two central midfielders screen the space in
  // front of it and mark the nearest opponent who arrives there.
  if (p.team === ownerTeam(match)) {
    if (p.role === 'ST') {
      tx += dir * 3;
    }
  } else if (p.role === 'CB' || p.role === 'CM') {
    const mark = nearestOpponent(match, p, 16);
    if (mark) {
      ty = ty * 0.55 + mark.player.y * 0.45;
      tx = tx * 0.7 + (mark.player.x - dir * 2.5) * 0.3;
    }
  }

  // Fatigue widens the shape slightly: tired teams leave more space.
  tx += randRange(-0.6, 0.6) * (1.4 - p.stam);
  ty += randRange(-0.6, 0.6) * (1.4 - p.stam);

  const limitX = p.team === 'home' ? PITCH.length - 4 : 4;
  tx = p.team === 'home' ? clamp(tx, 4, limitX) : clamp(tx, limitX, PITCH.length - 4);
  return { x: clamp(tx, 3, PITCH.length - 3), y: clamp(ty, 3, PITCH.width - 3) };
}

function keeperTarget(match, p) {
  const goal = ownGoalX(p.team);
  const dir = attackDir(p.team);
  const ball = match.ball;
  const dist = hypot(ball.x - goal, ball.y - CENTER_Y);
  // Off the line for close balls, deeper for a ball played over the top — but
  // never so far that a shot into a corner is arithmetically unreachable.
  const depth = clamp(6 - dist * 0.12, 1.1, 3.4);
  const x = clamp(goal + dir * depth, 1.5, PITCH.length - 1.5);
  const y = clamp(
    CENTER_Y + (ball.y - CENTER_Y) * 0.62,
    CENTER_Y - GOAL.width / 2 + 0.6,
    CENTER_Y + GOAL.width / 2 - 0.6,
  );

  // Rush a loose ball inside the box.
  if (!match.owner && dist < 17) {
    const isClosest = match.players
      .filter((q) => q.team === p.team)
      .every((q) => hypot(q.x - ball.x, q.y - ball.y) >= dist - 1e-9);
    if (isClosest) return { x: ball.x, y: ball.y };
  }
  return { x, y };
}

/* ------------------------------------------------------------------- decisions */

function laneRisk(match, from, to) {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const len2 = dx * dx + dy * dy || 1;
  const len = Math.sqrt(len2);
  let risk = 0;
  for (const q of match.players) {
    if (q.team === from.team) continue;
    const t = ((q.x - from.x) * dx + (q.y - from.y) * dy) / len2;
    if (t < 0.08 || t > 0.96) continue;
    const px = from.x + dx * t;
    const py = from.y + dy * t;
    const d = hypot(q.x - px, q.y - py);
    if (d < 2.3) risk += ((2.3 - d) / 2.3) * (1 - t * 0.35) * (len > 30 ? 1.3 : 1);
  }
  return risk;
}

function bestPass(match, p) {
  const dir = attackDir(p.team);
  let best = null;
  for (const mate of match.players) {
    if (mate.team !== p.team || mate === p) continue;
    const dist = hypot(mate.x - p.x, mate.y - p.y);
    if (dist < 4 || dist > 52) continue;
    const forward = (mate.x - p.x) * dir;
    const risk = laneRisk(match, p, mate);
    const space = nearestOpponent(match, mate, 22);
    const spaceScore = space ? clamp(space.dist, 0, 14) : 14;
    let score =
      forward * 0.055 +
      spaceScore * 0.18 -
      dist * 0.035 -
      risk * 1.5 +
      (mate.role === 'GK' ? -3.2 : 0) +
      (mate.role === 'ST' ? 0.4 : 0) +
      mate.stam * 0.35;
    score += randRange(-0.7, 0.7);
    if (!best || score > best.score) best = { mate, score, dist, risk, forward };
  }
  return best;
}

/**
 * Speed that carries a rolling ball `dist` metres before friction has eaten the
 * pass. Friction is exponential (k below), so power has to be solved from the
 * distance rather than guessed: a flat 20 m/s pass rolls 40 m and runs away.
 */
const GROUND_FRICTION = 0.5;
function passSpeed(dist) {
  const travel = dist / 9 + 0.4;
  const v = (dist * GROUND_FRICTION) / (1 - Math.exp(-GROUND_FRICTION * travel));
  return clamp(v, 5.5, 30);
}

function passAccuracy(p, pressure) {
  // 60 overall ~ 0.66, 90 overall ~ 0.9; a weak foot costs a little, pressure more.
  const base = clamp(0.45 + (p.rating / 100) * 0.6, 0.5, 0.95) - pressure.count * 0.045 - (1 - p.stam) * 0.18;
  return clamp(base, 0.35, 0.96);
}

function doPass(match, p, target) {
  const dir = attackDir(p.team);
  const ball = match.ball;
  const pressure = pressureAt(match, p);
  const accuracy = passAccuracy(p, pressure);
  const lead = clamp(target.dist / 22, 0.15, 0.75);
  const aimX = target.mate.x + target.mate.vx * lead;
  const aimY = target.mate.y + target.mate.vy * lead;
  const dist = hypot(aimX - p.x, aimY - p.y);
  const spread = (1 - accuracy) * (0.2 + dist * 0.005);
  const angle = Math.atan2(aimY - p.y, aimX - p.x) + randRange(-spread, spread);
  const power = passSpeed(dist) * (0.94 + accuracy * 0.1);

  ball.vx = Math.cos(angle) * power;
  ball.vy = Math.sin(angle) * power;
  ball.vz = dist > 24 ? randRange(1.2, 2.6) : randRange(0, 0.7);
  ball.z = 0.05;
  match.owner = null;
  match.lastTouch = p;
  match.pendingPass = { from: p, team: p.team, completed: false };
  p.pickupCd = 0.5;
  p.think = 0.45;
  match.stats.passes[p.team] += 1;
  if (rand() < 0.18) {
    const label = target.mate.role === 'ST' ? 'a pass into the striker' : `a pass to the ${target.mate.role}`;
    if (target.forward > 12) event(match, 'pass', `${p.name} plays ${label}`, p.team);
  }
  return true;
}

/**
 * A shot is decided where it is struck — on target or not, and whether the
 * keeper gets there — and the ball is then aimed at the point that outcome
 * implies. Pure ball physics alone made every on-target shot a goal, because a
 * 7.32 m mouth is far wider than the keeper's body.
 */
function shoot(match, p) {
  const gx = goalX(p.team);
  const ball = match.ball;
  const dist = hypot(gx - p.x, CENTER_Y - p.y);
  const pressure = pressureAt(match, p, 4);
  const keeper = keeperOf(match, other(p.team));
  const form = match[p.team]?.form || NEUTRAL_FORM;
  const oppForm = match[other(p.team)]?.form || NEUTRAL_FORM;
  // Chance quality (xG per shot) and set-piece volume over the same 20 matches
  // decide how often the attempt is on the frame; the finish factor stays the
  // side's own goals-per-xG conversion.
  const onTargetChance = clamp(
    0.62 -
      dist * 0.012 -
      pressure.count * 0.05 +
      (p.rating - 70) / 420 +
      (form.finish - 1) * 0.1 +
      (form.quality - 1) * 0.06 +
      (form.setpiece - 1) * 0.03,
    0.12,
    0.78,
  );
  const onTarget = rand() < onTargetChance;
  const halfMouth = GOAL.width / 2;
  let targetY;
  let outcome = 'off';

  if (!onTarget) {
    // Wide or over: aim outside the frame.
    const side = rand() < 0.5 ? -1 : 1;
    targetY = CENTER_Y + side * randRange(halfMouth + 0.9, halfMouth + 5.5);
  } else {
    // The side's own conversion over its last 20 (goals per xG) lifts or lowers
    // the finish; the opponent's leak over the same window does the rest.
    const beatKeeper = rand() < clamp(
      0.15 +
        (p.rating - 70) / 500 -
        dist * 0.005 -
        pressure.count * 0.02         - (1 - p.stam) * 0.06 +
        (form.finish - 1) * 0.09 -
        (oppForm.leak - 1) * 0.05 +
        (form.quality - 1) * 0.05 +
        (form.big - 1) * 0.03 +
        (form.squad - 1) * 0.15,
      0.03,
      0.3,
    );
    if (beatKeeper) {
      // Into the corner the keeper is not covering.
      outcome = 'goal';
      const side = keeper && keeper.y > CENTER_Y ? -1 : 1;
      targetY = CENTER_Y + side * randRange(2.15, halfMouth - 0.15);
    } else {
      // Straight at him: a save, and the ball arrives where he can claim it.
      outcome = 'saved';
      targetY = CENTER_Y + (keeper ? clamp(keeper.y - CENTER_Y, -2.6, 2.6) : 0) + randRange(-0.7, 0.7);
    }
  }

  const speed = clamp(29 - dist * 0.12 + randRange(-2, 2), 17, 31);
  const angle = Math.atan2(targetY - p.y, gx - p.x);

  ball.vx = Math.cos(angle) * speed;
  ball.vy = Math.sin(angle) * speed;
  ball.vz = dist > 18 ? randRange(0.3, 1.1) : randRange(0, 0.5);
  ball.z = 0.08;
  ball.fromShot = true;
  match.owner = null;
  match.lastTouch = p;
  match.pendingPass = null;
  match.pendingGoal = outcome === 'goal' ? p.team : null;
  match.pendingSave = outcome === 'saved' ? other(p.team) : null;
  match.stats.shots[p.team] += 1;
  p.pickupCd = 0.6;
  p.think = 0.5;
  p.shotCd = 10;
  event(match, 'shot', `${p.name} shoots from ${Math.round(dist)} m`, p.team);
}

function decide(match, p) {
  const dir = attackDir(p.team);
  const distGoal = hypot(goalX(p.team) - p.x, CENTER_Y - p.y);
  const pressure = pressureAt(match, p);
  const keeperNear = hypot(keeperOf(match, other(p.team)).x - p.x, keeperOf(match, other(p.team)).y - p.y) < 2.4;

      // Shoot when the angle is real: closer and less crowded means more often, and
    // the side's own shots and big chances per match over its last 20 tilt the
    // appetite.
    if (distGoal < 21 && !keeperNear && p.shotCd <= 0) {
      const form = match[p.team]?.form || NEUTRAL_FORM;
      const urge =
        (0.012 + clamp((21 - distGoal) / 21, 0, 1) * 0.022 - pressure.count * 0.035) *
        form.shoot *
        (0.7 + 0.3 * form.big);
    if (rand() < clamp(urge, 0.003, 0.04)) {
      shoot(match, p);
      return;
    }
  }

  const inOwnThird = (p.team === 'home' ? p.x : PITCH.length - p.x) < 34;
  if (inOwnThird && pressure.count >= 2) {
    // Under real pressure near the own goal: clear it long rather than risk it.
    const mate = match.players
      .filter((q) => q.team === p.team && q.role !== 'GK' && (q.x - p.x) * dir > 8)
      .sort((a, b) => b.x * dir - a.x * dir)[0];
    if (mate) {
      doPass(match, p, { mate, dist: hypot(mate.x - p.x, mate.y - p.y), forward: 20, risk: 0, score: 1 });
      return;
    }
  }

  if (pressure.count >= 1 || rand() < 0.12) {
    const option = bestPass(match, p);
    if (option && (option.score > 0.15 || pressure.count >= 2)) {
      doPass(match, p, option);
      return;
    }
  }
}

function carrierTarget(match, p) {
  const dir = attackDir(p.team);
  const gx = goalX(p.team);
  let tx = gx;
  let ty = CENTER_Y + (p.y - CENTER_Y) * 0.25;
  const near = nearestOpponent(match, p, 9);
  if (near) {
    const dx = p.x - near.player.x;
    const dy = p.y - near.player.y;
    const n = hypot(dx, dy) || 1;
    tx += (dx / n) * 6;
    ty += (dy / n) * 6;
  }
  // Carries drift toward a flank when the middle is crowded.
  const pressure = pressureAt(match, p, 6);
  if (pressure.count >= 2) ty += (p.y > CENTER_Y ? 5 : -5);
  return { x: clamp(tx, 1, PITCH.length - 1), y: clamp(ty, 6, PITCH.width - 6) };
}

/* ------------------------------------------------------------------- movement */

/** The two closest outfielders of each side go for a loose ball. */
function looseBallChase(match, p) {
  if (match.owner || match.ball.z > 2.3 || p.role === 'GK') return null;
  const ball = match.ball;
  if (hypot(ball.x - p.x, ball.y - p.y) > 24) return null;
  const mates = match.players
    .filter((q) => q.team === p.team && q.role !== 'GK')
    .map((q) => ({ q, d: hypot(ball.x - q.x, ball.y - q.y) }))
    .sort((a, b) => a.d - b.d);
  const rank = mates.findIndex((m) => m.q === p);
  if (rank < 0 || rank > 1) return null;
  return { x: ball.x + ball.vx * 0.14, y: ball.y + ball.vy * 0.14 };
}

function stepPlayer(match, p, dt) {
  const carrier = match.owner === p;
  let target;
  if (carrier) target = carrierTarget(match, p);
  else target = looseBallChase(match, p) || shapeTarget(match, p);

  const dx = target.x - p.x;
  const dy = target.y - p.y;
  const dist = hypot(dx, dy);
  let cap = p.pace * (0.72 + 0.28 * p.stam);
  if (carrier) cap *= 0.78;
  if (p.role === 'GK') cap = Math.min(cap, 6.4);
  if (p.role === 'CB' || p.role === 'CM') cap *= 0.97;

  // Positioning speed, not sprinting speed: shape players jog, the chase and the
  // carrier run. Without the settle zone they jitter around their target and the
  // distance covered inflates far beyond a real match.
  if (!carrier) cap *= 0.52;
  const settle = dist < 1.4 ? Math.max(0, dist - 0.4) / 1 : 1;
  const wantedX = dist > 0.25 ? (dx / dist) * Math.min(cap, dist * 1.6) * settle : 0;
  const wantedY = dist > 0.25 ? (dy / dist) * Math.min(cap, dist * 1.6) * settle : 0;
  const accel = p.accel * (0.6 + 0.4 * p.stam) * (carrier ? 0.85 : 1);
  p.vx = clamp(p.vx + clamp(wantedX - p.vx, -accel * dt, accel * dt), -cap, cap);
  p.vy = clamp(p.vy + clamp(wantedY - p.vy, -accel * dt, accel * dt), -cap, cap);

  const speed = hypot(p.vx, p.vy);
  p.x = clamp(p.x + p.vx * dt, 1.4, PITCH.length - 1.4);
  p.y = clamp(p.y + p.vy * dt, 0.6, PITCH.width - 0.6);
  p.distance += speed * dt;

  // Sprinting costs stamina; walking recovers a little. A tired player is slower.
  const effort = speed / Math.max(0.1, p.pace);
  let drain = 0.000017 + 0.00008 * effort * effort;
  if (speed < 2.2) drain -= 0.000018;
  p.stam = clamp(p.stam - drain * dt, 0.28, 1);

  if (p.tackleCd > 0) p.tackleCd -= dt;
  if (p.pickupCd > 0) p.pickupCd -= dt;
  if (p.shotCd > 0) p.shotCd -= dt;
}

/* -------------------------------------------------------------------- tackles */

function resolveTackles(match, dt) {
  const carrier = match.owner;
  if (!carrier) return;
  for (const q of match.players) {
    if (q.team === carrier.team) continue;
    if (q.tackleCd > 0) continue;
    const d = hypot(q.x - carrier.x, q.y - carrier.y);
    if (d > 1.25) continue;
    q.tackleCd = 0.5;
    // Tackles and interceptions per match over the side's last 20 set how hard
    // it presses, on top of the two players' own ratings.
    const press = match[q.team]?.form?.press || 1;
    const chance = clamp(
      0.12 +
        (q.rating - carrier.rating) / 420 +
        (1 - q.stam) * 0.06 +
        (carrier.role === 'GK' ? -0.05 : 0) +
        (press - 1) * 0.05,
      0.04,
      0.42,
    );
    if (rand() < chance) {
      match.owner = q;
      match.lastTouch = q;
      match.pendingPass = null;
      match.stats.tackles[q.team] += 1;
      q.pickupCd = 0;
      carrier.think = 0.6;
      carrier.vx *= 0.2;
      carrier.vy *= 0.2;
      if (rand() < 0.35) event(match, 'tackle', `${q.name} wins the ball from ${carrier.name}`, q.team);
    }
  }
}

/* ----------------------------------------------------------------- ball physics */

function stepBall(match, dt) {
  const ball = match.ball;

  if (match.owner) {
    const p = match.owner;
    const speed = hypot(p.vx, p.vy);
    const fx = speed > 0.4 ? p.vx / speed : attackDir(p.team);
    const fy = speed > 0.4 ? p.vy / speed : 0;
    ball.x = p.x + fx * 0.75;
    ball.y = p.y + fy * 0.75;
    ball.z = 0;
    ball.vx = p.vx;
    ball.vy = p.vy;
    ball.vz = 0;
    return;
  }

  ball.x += ball.vx * dt;
  ball.y += ball.vy * dt;
  ball.z += ball.vz * dt;
  if (ball.z > 0) {
    ball.vz -= 9.81 * dt;
    ball.vx *= Math.exp(-0.16 * dt);
    ball.vy *= Math.exp(-0.16 * dt);
    if (ball.z <= 0) {
      ball.z = 0;
      if (ball.vz < -1.2) {
        ball.vz = -ball.vz * 0.42;
        ball.vx *= 0.88;
        ball.vy *= 0.88;
      } else {
        ball.vz = 0;
      }
    }
  } else {
    const friction = Math.exp(-GROUND_FRICTION * dt);
    ball.vx *= friction;
    ball.vy *= friction;
    ball.vz = 0;
  }
}

function tryControl(match, dt) {
  if (match.owner) return;
  const ball = match.ball;
  if (ball.z > 2.3) return;
  const speed = hypot(ball.vx, ball.vy);
  if (speed > 34) return;

  const reach = 1.55 + Math.min(speed * 0.03, 1.1);
  let best = null;
  for (const p of match.players) {
    if (p.pickupCd > 0) continue;
    const d = hypot(p.x - ball.x, p.y - ball.y);
    // A goal-bound shot only sticks to a keeper it actually hits; a shot struck
    // straight at him is his to claim.
    const limit =
      p.role === 'GK' && match.pendingSave === p.team
        ? Math.max(reach, 4.2)
        : p.role === 'GK' && ball.fromShot && match.pendingGoal
          ? 0.9
          : reach;
    if (d <= limit && (!best || d < best.d)) best = { p, d };
  }
  if (!best) return;

  const p = best.p;
  // A fast ball is hard to bring under control; that is what makes shots and
  // hard passes survive the crowd instead of being vacuumed up on the way.
  const mustClaim = match.pendingSave === p.team && p.role === 'GK';
  // A struck shot is much harder to bring down than a passed ball; treating them
  // the same made every second pass a turnover.
  const control = clamp(
    0.94 - speed * (ball.fromShot ? 0.026 : 0.008) + (p.rating - 70) / 320 - (ball.z > 1.2 ? 0.18 : 0) - (1 - p.stam) * 0.1,
    0.12,
    0.98,
  );
  if (mustClaim || rand() < control) {
    match.owner = p;
    match.lastTouch = p;
    ball.fromShot = false;
    match.pendingGoal = null;
    if (match.pendingSave) {
      if (p.team === match.pendingSave && p.role === 'GK') {
        match.stats.saves[p.team] += 1;
        match.stats.onTarget[other(p.team)] += 1;
        if (rand() < 0.45) event(match, 'save', `${p.name} saves it`, p.team);
      }
      match.pendingSave = null;
    }
    ball.vx = 0;
    ball.vy = 0;
    ball.vz = 0;
    ball.z = 0;
    p.think = Math.min(p.think, 0.12);
    if (match.pendingPass && match.pendingPass.team === p.team && match.pendingPass.from !== p) {
      match.stats.completed[p.team] += 1;
      match.pendingPass = null;
    }
  } else {
    // Bad first touch: the ball squirts away rather than sticking.
    const n = hypot(p.x - ball.x, p.y - ball.y) || 1;
    ball.vx += ((p.x - ball.x) / n) * 3 + randRange(-2, 2);
    ball.vy += ((p.y - ball.y) / n) * 3 + randRange(-2, 2);
    p.pickupCd = 0.25;
    match.pendingPass = null;
  }
}

function checkGoal(match) {
  const ball = match.ball;
  // Only a struck shot can score. A carrier dribbling into the net is stopped by
  // the position clamp, and a stray ball rolling over the line is a goal kick.
  if (!ball.fromShot) return false;
  if (ball.z > GOAL.height) return false;
  const atAwayGoal = ball.x > PITCH.length - 0.35 && Math.abs(ball.y - CENTER_Y) < GOAL.width / 2;
  const atHomeGoal = ball.x < 0.35 && Math.abs(ball.y - CENTER_Y) < GOAL.width / 2;
  if (!atAwayGoal && !atHomeGoal) return false;
  if (match.saveLock > 0) return false;

  const scoringTeam = atAwayGoal ? 'home' : 'away';
  // The strike already decided whether this shot beats the keeper. A ball that
  // crosses the line was either aimed there (goal) or was never on target.
  if (match.pendingGoal !== scoringTeam) return false;

  match.score[scoringTeam] += 1;
  match.stats.goals[scoringTeam] += 1;
  match.stats.onTarget[scoringTeam] += 1;
  const scorer = match.lastTouch && match.lastTouch.team === scoringTeam ? match.lastTouch.name : 'the attack';
  event(match, 'goal', `GOAL — ${scorer} scores for ${match[scoringTeam].name}`, scoringTeam);
  kickoff(match, other(scoringTeam), null);
  return true;
}

function outOfPlay(match) {
  const ball = match.ball;
  if (
    ball.x > -2 &&
    ball.x < PITCH.length + 2 &&
    ball.y > -1 &&
    ball.y < PITCH.width + 1
  ) {
    return;
  }
  const toTeam = match.lastTouch ? other(match.lastTouch.team) : 'home';
  const x = clamp(ball.x, 1, PITCH.length - 1);
  const y = clamp(ball.y, 1, PITCH.width - 1);
  const taker = match.players
    .filter((p) => p.team === toTeam && p.role !== 'GK')
    .sort((a, b) => hypot(a.x - x, a.y - y) - hypot(b.x - x, b.y - y))[0];
  ball.x = x;
  ball.y = y;
  ball.z = 0;
  ball.vx = 0;
  ball.vy = 0;
  ball.vz = 0;
  match.pendingPass = null;
  match.pendingSave = null;
  match.pendingGoal = null;
  match.ball.fromShot = false;
  match.saveLock = 0;
  if (taker) {
    taker.x = clamp(x + (toTeam === 'home' ? -1 : 1), 1, PITCH.length - 1);
    taker.y = y;
    taker.vx = 0;
    taker.vy = 0;
    match.owner = taker;
    match.lastTouch = taker;
    taker.think = 0.15;
  }
  if (rand() < 0.25) event(match, 'restart', `Restart for ${match[toTeam].name}`, toTeam);
}

/* ---------------------------------------------------------------------- step */

function step(match, dt) {
  match.clock += dt;
  if (match.clock >= 2700 && match.half === 1) {
    match.half = 2;
    match.clock = 2700;
    match.status = 'halftime';
    match.holdUntil = 0;
    event(match, 'whistle', 'Half-time', null);
    kickoff(match, 'away', null);
    return;
  }
  if (match.clock >= 5400) {
    match.clock = 5400;
    match.status = 'fulltime';
    event(match, 'whistle', 'Full time', null);
    return;
  }

  if (match.saveLock > 0) match.saveLock -= dt;

  for (const p of match.players) stepPlayer(match, p, dt);

  if (match.owner) {
    const p = match.owner;
    p.think -= dt;
    if (p.think <= 0) {
      p.think = randRange(0.4, 0.85);
      decide(match, p);
    }
  }

  resolveTackles(match, dt);
  stepBall(match, dt);
  if (!checkGoal(match)) {
    tryControl(match, dt);
    outOfPlay(match);
  }

  const inPossession = ownerTeam(match) || match.lastTouch?.team || 'home';
  match.stats.possession[inPossession] += dt;
  match.stats.distance.home = match.home.players.reduce((s, p) => s + p.distance, 0);
  match.stats.distance.away = match.away.players.reduce((s, p) => s + p.distance, 0);
}


export function advance(match, seconds) {
  let left = seconds;
  let guard = 0;
  while (left > 1e-6 && match.status === 'live' && guard < 200) {
    const dt = Math.min(0.05, left);
    left -= dt;
    guard += 1;
    step(match, dt);
    match.frameSeq += 1;
  }
  return match;
}

/* ---------------------------------------------------------------- serialisation */

/**
 * Play a match through to the final whistle without a viewer: the batch runner
 * uses this to replay the same two squads many times in a row.
 */
export function runToFullTime(match) {
  let guard = 0;
  while (match.status !== 'fulltime' && guard < 5000) {
    // Nobody is watching, so the half-time hold has no one to wait for.
    if (match.status === 'halftime') match.status = 'live';
    advance(match, 2);
    guard += 1;
  }
  return match;
}

export function metaOf(match) {
  const describe = (team) => ({
    name: team.name,
    color: team.color,
    // Frame order is this order: never sort here or the client paints the wrong
    // players in the wrong shirts.
    players: team.players
      .map((p) => ({
        number: p.number,
        name: p.name,
        role: p.role,
        position: p.position || '',
        outOfPosition: Boolean(p.outOfPosition),
        rating: Math.round(p.rating),
        pace: Math.round((p.pace / 8.7) * 99),
        stamina: Math.round(p.staminaAttr),
        weakFoot: p.weakFoot,
        foot: p.foot,
      })),
  });
  return {
    kind: 'meta',
    home: { ...describe(match.home), news: match.home.news || null },
    away: { ...describe(match.away), news: match.away.news || null },
    pitch: PITCH,
    speed: match.speed,
  };
}

export function snapshot(match) {
  const round = (v, d = 1) => Math.round(v * d) / d;
  const possessionTotal = match.stats.possession.home + match.stats.possession.away || 1;
  return {
    kind: 'frame',
    seq: match.frameSeq,
    clock: Math.round(match.clock * 10) / 10,
    half: match.half,
    status: match.status,
    speed: match.speed,
    score: [match.score.home, match.score.away],
    ball: [round(match.ball.x), round(match.ball.y), round(match.ball.z, 10)],
    owner: match.owner ? match.owner.idx : -1,
    players: match.players.map((p) => [round(p.x), round(p.y), Math.round(p.stam * 100)]),
    events: match.events.slice(-8),
    stats: {
      possession: {
        home: Math.round((match.stats.possession.home / possessionTotal) * 100),
        away: Math.round((match.stats.possession.away / possessionTotal) * 100),
      },
      passes: match.stats.passes,
      completed: match.stats.completed,
      shots: match.stats.shots,
      onTarget: match.stats.onTarget,
      saves: match.stats.saves,
      tackles: match.stats.tackles,
      distance: {
        home: Math.round(match.stats.distance.home),
        away: Math.round(match.stats.distance.away),
      },
    },
  };
}
