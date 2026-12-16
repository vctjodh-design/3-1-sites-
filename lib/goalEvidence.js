/**
 * Goal evidence: what the stored record says actually causes a match to score,
 * to stay 0-0, to score after the break, and to score more after the break than
 * before it.
 *
 * The idea is a cause ledger, not a team form table. For every condition the
 * record can check, this file counts four things over the whole record:
 *
 *   n        matches where the condition held;
 *   zero     how often those matches finished 0-0;
 *   s2       how often they scored 2 or more goals after the break;
 *   s3       how often they scored 3 or more goals after the break;
 *   hi2      how often the second half was the highest-scoring half.
 *
 * Two kinds of condition are measured:
 *
 *   1. before kick-off  how open the league's second halves are, both sides'
 *                       rest, the table gap. These are properties of the
 *                       competition and the fixture, not of a team's recent
 *                       scoring record.
 *   2. at the break     the half-time score and when the first goal arrived.
 *                       These are facts of the match itself, so they are only
 *                       used to read a match that has already started.
 *
 * Each condition also gets a necessity count: the share of all 2H-3+ matches
 * where it held. A condition that is present in every such match would be a
 * true necessary cause. The record has none, and this file says so with the
 * measured numbers instead of hiding it.
 *
 * `scripts/train-goal-evidence.mjs` writes data/goal-evidence.json. The Late
 * goals tab reads that file, so the page never reads a team's own scoring rate.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getDb } from './storage.js';
import { listUpcoming } from './upcoming.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FILE = path.join(__dirname, '..', 'data', 'goal-evidence.json');

/** League second-half buckets, split on goals after the break per match. */
const BUCKETS = [
  { id: 'cold', label: 'closed second halves', below: 1.2 },
  { id: 'mid', label: 'average second halves', below: 1.5 },
  { id: 'hot', label: 'open second halves', below: Infinity },
];

/** Bumped when the shape of a read changes, so a cached card is rebuilt. */
const EV_VERSION = 1;

/** The count the card lists. */
export const PICKS = 16;

const empty = () => ({ n: 0, zero: 0, s2: 0, s3: 0, hi2: 0, first: 0, second: 0 });

function addTo(box, row) {
  box.n += 1;
  box.zero += row.zero ? 1 : 0;
  box.s2 += row.s2 ? 1 : 0;
  box.s3 += row.s3 ? 1 : 0;
  box.hi2 += row.hi2 ? 1 : 0;
  box.first += row.ht;
  box.second += row.sh;
}

function finish(box) {
  const n = Math.max(1, box.n);
  return {
    n: box.n,
    zero: box.zero / n,
    s2: box.s2 / n,
    s3: box.s3 / n,
    hi2: box.hi2 / n,
    first: box.first / n,
    second: box.second / n,
  };
}

const round = (v, d = 3) => (Number.isFinite(v) ? Math.round(v * 10 ** d) / 10 ** d : null);

/** Plain key for a league name, so two spellings land in one bucket. */
export function leagueKey(country, league) {
  // Stored rows often carry the country inside the league name
  // ("Turkey: Super Lig"); the fixture board carries it in its own field.
  let name = String(league || '');
  const land = String(country || '');
  if (land && name.toLowerCase().startsWith(`${land.toLowerCase()}:`)) {
    name = name.slice(land.length + 1);
  }
  // Stored league names often end in the season ("Super Lig 2023 2024"). The
  // rate is read across seasons, so the season is dropped from the key.
  name = name
    .replace(/\s*(19|20)\d{2}\s*[\/-]?\s*(19|20)\d{2}\s*$/, '')
    .replace(/\s*(19|20)\d{2}\s*$/, '')
    .trim();
  return String(`${land}|${name}`)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function bucketOf(secondRate) {
  if (!Number.isFinite(secondRate)) return null;
  return BUCKETS.find((b) => secondRate < b.below)?.id || 'hot';
}

/** The conditions this file measures. `kind` says when they are known. */
const CONDITIONS = [
  {
    id: 'hot-league',
    kind: 'before',
    label: 'the league averages 1.60 goals or more after the break',
    holds: (r) => r.lgSecond !== null && r.lgSecond >= 1.6,
  },
  {
    id: 'very-hot-league',
    kind: 'before',
    label: 'the league averages 1.80 goals or more after the break',
    holds: (r) => r.lgSecond !== null && r.lgSecond >= 1.8,
  },
  {
    id: 'cold-league',
    kind: 'before',
    label: 'the league averages under 1.20 goals after the break',
    holds: (r) => r.lgSecond !== null && r.lgSecond < 1.2,
  },
  {
    id: 'short-rest',
    kind: 'before',
    label: 'both sides had 3 days of rest or less',
    holds: (r) => r.homeRest !== null && r.awayRest !== null && r.homeRest <= 3 && r.awayRest <= 3,
  },
  {
    id: 'wide-gap',
    kind: 'before',
    label: 'the table gap is 10 places or more',
    holds: (r) => r.posGap !== null && r.posGap >= 10,
  },
  {
    id: 'hot-mismatch',
    kind: 'before',
    label: 'open league and a table gap of 10 places or more',
    holds: (r) => r.lgSecond !== null && r.lgSecond >= 1.6 && r.posGap !== null && r.posGap >= 10,
  },
  {
    id: 'hot-short-rest',
    kind: 'before',
    label: 'open league and both sides rested 3 days or less',
    holds: (r) => r.lgSecond !== null && r.lgSecond >= 1.6 && r.homeRest !== null && r.awayRest !== null && r.homeRest <= 3 && r.awayRest <= 3,
  },
  {
    id: 'ht-goal',
    kind: 'break',
    label: 'a goal arrived before half-time',
    holds: (r) => r.ht >= 1,
  },
  {
    id: 'ht-0-0',
    kind: 'break',
    label: 'the first half finished 0-0',
    holds: (r) => r.ht === 0,
  },
  {
    id: 'early-goal',
    kind: 'break',
    label: 'the first goal arrived in the first 25 minutes',
    holds: (r) => r.firstGoal !== null && r.firstGoal <= 25,
  },
];

/**
 * Read the whole record once, oldest date first, and measure every condition.
 * The league rate for a match is taken from earlier matches only, so the table
 * cannot use the afternoon it is describing.
 */
export function buildEvidence(db = getDb()) {
  const rows = db
    .prepare(
      `SELECT m.key, m.date, m.league, m.country, m.home, m.away,
              m.home_score AS hs, m.away_score AS as_,
              f.ht_home AS th, f.ht_away AS ta,
              f.first_goal_minute AS fgm,
              mf.home_rest_days AS hr, mf.away_rest_days AS ar,
              mf.home_pos AS hp, mf.away_pos AS ap
         FROM matches m
         JOIN match_facts f ON f.match_key = m.key
         LEFT JOIN match_features mf ON mf.key = m.key
        WHERE m.home_score IS NOT NULL AND m.away_score IS NOT NULL
          AND f.ht_home IS NOT NULL AND f.ht_away IS NOT NULL
        ORDER BY m.date, m.key`,
    )
    .all();

  const leagueState = new Map();
  const leagues = new Map();
  const base = empty();
  const buckets = new Map(BUCKETS.map((b) => [b.id, empty()]));
  const conditions = new Map(CONDITIONS.map((c) => [c.id, empty()]));
  const halfTime = new Map([[0, empty()], [1, empty()], [2, empty()], [3, empty()]]);

  for (const row of rows) {
    const key = leagueKey(row.country, row.league);
    const state = leagueState.get(key) || { n: 0, second: 0, first: 0 };
    const th = Number(row.th);
    const ta = Number(row.ta);
    const hs = Number(row.hs);
    const as = Number(row.as_);
    const ht = th + ta;
    const ft = hs + as;
    const sh = ft - ht;

    const r = {
      lgSecond: state.n ? state.second / state.n : null,
      homeRest: row.hr === null ? null : Number(row.hr),
      awayRest: row.ar === null ? null : Number(row.ar),
      posGap: row.hp !== null && row.ap !== null ? Math.abs(Number(row.hp) - Number(row.ap)) : null,
      ht,
      firstGoal: row.fgm === null ? null : Number(row.fgm),
      sh,
      zero: ft === 0,
      s2: sh >= 2,
      s3: sh >= 3,
      hi2: sh > ht,
    };
    addTo(base, r);
    const b = buckets.get(bucketOf(r.lgSecond) || 'cold');
    if (b) addTo(b, r);
    for (const c of CONDITIONS) if (c.holds(r)) addTo(conditions.get(c.id), r);
    if (r.ht >= 3) addTo(halfTime.get(3), r);
    else addTo(halfTime.get(r.ht), r);

    // League totals for the lookup the page uses. A league is keyed by its
    // stored spelling; the page matches on the normalized key.
    const lg = leagues.get(key) || { n: 0, first: 0, second: 0, zero: 0, s2: 0, s3: 0, hi2: 0 };
    lg.n += 1;
    lg.first += ht;
    lg.second += sh;
    lg.zero += r.zero ? 1 : 0;
    lg.s2 += r.s2 ? 1 : 0;
    lg.s3 += r.s3 ? 1 : 0;
    lg.hi2 += r.hi2 ? 1 : 0;
    leagues.set(key, lg);

    state.n += 1;
    state.second += sh;
    leagueState.set(key, state);
  }

  const baseOut = finish(base);
  const positives = base.s3;

  const condOut = CONDITIONS.map((c) => {
    const box = conditions.get(c.id);
    const yes = finish(box);
    return {
      id: c.id,
      kind: c.kind,
      label: c.label,
      n: yes.n,
      zero: round(yes.zero),
      s2: round(yes.s2),
      s3: round(yes.s3),
      hi2: round(yes.hi2),
      second: round(yes.second, 2),
      necessity: positives ? round(box.s3 / positives) : null,
    };
  });

  const bucketOut = BUCKETS.map((b) => {
    const f = finish(buckets.get(b.id));
    return { id: b.id, label: b.label, n: f.n, zero: round(f.zero), s2: round(f.s2), s3: round(f.s3), hi2: round(f.hi2), second: round(f.second, 2) };
  });

  const halfTimeOut = [0, 1, 2, 3].map((ht) => {
    const f = finish(halfTime.get(ht));
    return { ht, n: f.n, zero: round(f.zero), s2: round(f.s2), s3: round(f.s3), hi2: round(f.hi2), second: round(f.second, 2) };
  });

  const leagueOut = {};
  for (const [key, lg] of leagues) {
    if (lg.n < 20) continue;
    leagueOut[key] = {
      n: lg.n,
      first: round(lg.first / lg.n, 2),
      second: round(lg.second / lg.n, 2),
      zero: round(lg.zero / lg.n),
      s2: round(lg.s2 / lg.n),
      s3: round(lg.s3 / lg.n),
      hi2: round(lg.hi2 / lg.n),
    };
  }

  const first = rows.length ? rows[0].date : null;
  const last = rows.length ? rows[rows.length - 1].date : null;
  return {
    builtAt: new Date().toISOString(),
    from: first,
    to: last,
    matches: base.n,
    base: {
      n: baseOut.n,
      zero: round(baseOut.zero),
      s2: round(baseOut.s2),
      s3: round(baseOut.s3),
      hi2: round(baseOut.hi2),
      first: round(baseOut.first, 2),
      second: round(baseOut.second, 2),
    },
    buckets: bucketOut,
    conditions: condOut,
    halfTime: halfTimeOut,
    leagues: leagueOut,
  };
}

export function saveEvidence(evidence, file = FILE) {
  fs.writeFileSync(file, JSON.stringify(evidence, null, 2));
}

let cached = null;
export function loadEvidence(file = FILE) {
  if (cached && cached.file === file) return cached.value;
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    cached = { file, value };
    return value;
  } catch {
    return null;
  }
}

/** One side of a measured read, with a low-count guard. */
function pickRate(table, n) {
  if (!table || !table.n) return null;
  return table.n >= n ? table : null;
}

function rateLine(f) {
  return {
    n: f.n,
    zero: round(f.zero),
    s2: round(f.s2),
    s3: round(f.s3),
    hi2: round(f.hi2),
    second: round(f.second, 2),
  };
}

/**
 * Read one fixture from the evidence file. The league rate is the record's
 * stored rate for that league; a fixture whose league is not stored falls back
 * to the whole-record base. Nothing here reads a side's recent results.
 */
function readFixture(fixture, evidence) {
  const key = leagueKey(fixture.country, fixture.league);
  let league = evidence.leagues[key] || null;
  if (!league) {
    const name = leagueKey('', fixture.league);
    for (const [k, v] of Object.entries(evidence.leagues)) {
      if (k.endsWith(name) && name.length > 3) { league = v; break; }
    }
  }
  const secondRate = league ? league.second : evidence.base.second;
  const bucket = evidence.buckets.find((b) => b.id === bucketOf(secondRate)) || evidence.base;
  const base = evidence.base;

  // A league's own numbers, pulled toward the whole record with 100 practice
  // matches, so a league with 30 stored games does not print a wild rate.
  const pull = 100;
  const leagueRate = league
    ? ['zero', 's2', 's3', 'hi2'].reduce((acc, key) => {
        acc[key] = (league[key] * league.n + base[key] * pull) / (league.n + pull);
        return acc;
      }, { n: league.n, second: league.second })
    : null;

  // Extra evidence that changes the read, most specific first.
  let chosen = leagueRate || bucket;

  const shortRest = fixture.homeRest !== null && fixture.awayRest !== null
    && Number(fixture.homeRest) <= 3 && Number(fixture.awayRest) <= 3;
  const wideGap = fixture.posGap !== null && Number(fixture.posGap) >= 10;
  const hot = secondRate >= 1.6;

  if (hot && shortRest) {
    const c = evidence.conditions.find((x) => x.id === 'hot-short-rest');
    if (pickRate(c, 150)) chosen = c;
  } else if (hot && wideGap) {
    const c = evidence.conditions.find((x) => x.id === 'hot-mismatch');
    if (pickRate(c, 150)) chosen = c;
  }

  // The measured rate for the league itself, shown beside the fixture. A
  // league with 40 stored matches or more speaks for itself; below that the
  // bucket is the safer read.
  const rate = chosen.n >= 40 ? chosen : bucket;

  // Only the evidence that holds for this fixture is listed.
  const marks = [];
  const mark = (id, label, table, note) =>
    marks.push({ id, label, rate: rateLine(table), note });
  if (secondRate >= 1.5) {
    mark(
      'league-second',
      `${fixture.league || 'this league'} averages ${Number(secondRate).toFixed(2)} goals after the break`,
      rate,
      rate === bucket
        ? `${rate.n.toLocaleString()} matches in ${bucket.label}`
        : `${league ? league.n.toLocaleString() : rate.n.toLocaleString()} stored matches in this league`,
    );
  }
  if (shortRest) {
    const c = evidence.conditions.find((x) => x.id === 'short-rest');
    mark('short-rest', 'both sides had 3 days of rest or less', c, `${c.n.toLocaleString()} stored matches`);
  }
  if (wideGap) {
    const c = evidence.conditions.find((x) => x.id === 'wide-gap');
    mark('wide-gap', 'the table gap is 10 places or more', c, `${c.n.toLocaleString()} stored matches`);
  }

  return {
    key: fixture.key,
    date: fixture.date,
    time: fixture.time || null,
    league: fixture.league || null,
    country: fixture.country || null,
    home: fixture.home,
    away: fixture.away,
    played: fixture.played || null,
    bucketLabel: bucket.label,
    leagueSecond: round(secondRate, 2),
    evidence: marks,
    avoidZero: round(1 - rate.zero, 3),
    loudSecond: round(rate.s2, 3),
    threeSecond: round(rate.s3, 3),
    highestSecond: round(rate.hi2, 3),
    score: round(rate.s2 * (1 - rate.zero), 4),
  };
}

/** The stored and live fixtures for one date, before any read. */
function fixturesForDate(db, date) {
  const out = [];
  const seen = new Set();
  const push = (item) => {
    const id = `${String(item.home).toLowerCase()}|${String(item.away).toLowerCase()}`;
    if (!item.home || !item.away || seen.has(id)) return;
    seen.add(id);
    out.push(item);
  };

  for (const row of listUpcoming(date)) {
    push({ key: row.key, date, time: row.time, league: row.league, country: row.country, home: row.home, away: row.away, played: null });
  }
  const rows = db
    .prepare(
      `SELECT m.key, m.time, m.league, m.country, m.home, m.away,
              m.home_score AS hs, m.away_score AS as_,
              mf.home_rest_days AS hr, mf.away_rest_days AS ar,
              mf.home_pos AS hp, mf.away_pos AS ap
         FROM matches m
         LEFT JOIN match_features mf ON mf.key = m.key
        WHERE m.date = ?`,
    )
    .all(date);
  for (const row of rows) {
    push({
      key: row.key,
      date,
      time: row.time,
      league: row.league,
      country: row.country,
      home: row.home,
      away: row.away,
      homeRest: row.hr,
      awayRest: row.ar,
      posGap: row.hp !== null && row.ap !== null ? Math.abs(Number(row.hp) - Number(row.ap)) : null,
      played: row.hs === null || row.as_ === null ? null : { home: row.hs, away: row.as_ },
    });
  }
  return out;
}

const cardCache = new Map();

/** The study the page shows beside the card. */
function studyOf(evidence) {
  return {
    base: evidence.base,
    buckets: evidence.buckets,
    conditions: evidence.conditions,
    builtAt: evidence.builtAt,
    from: evidence.from,
    to: evidence.to,
    matches: evidence.matches,
  };
}

/**
 * The date's evidence card. No team scoring history is read: each fixture is
 * placed in its league's measured second-half bucket, the evidence that holds
 * for it is listed, and the card is ranked by the measured rate of 2 or more
 * second-half goals with a 0-0 finish counted against it.
 */
export function evidenceCard(date, { limit = PICKS } = {}) {
  const cacheKey = `${date}|${limit}|${EV_VERSION}`;
  const hit = cardCache.get(cacheKey);
  if (hit && Date.now() - hit.at < 60 * 1000) return hit.value;

  const evidence = loadEvidence();
  if (!evidence) throw new Error('no evidence file; run npm run model:train:evidence');
  const db = getDb();
  const fixtures = fixturesForDate(db, date);
  const reads = fixtures.map((f) => readFixture(f, evidence));
  const picks = reads
    .slice()
    .sort((a, b) => b.score - a.score || b.loudSecond - a.loudSecond)
    .slice(0, limit);

  const value = { date, fixtures: fixtures.length, picks, study: studyOf(evidence) };
  cardCache.set(cacheKey, { at: Date.now(), value });
  while (cardCache.size > 6) cardCache.delete(cardCache.keys().next().value);
  return value;
}

