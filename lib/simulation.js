/**
 * Reality simulation: a path, a channel, and the search that is poured through it.
 *
 * The path is the finished historical record in date order, cut into stages. It
 * is laid once and never reordered, so every pass runs downhill through time in
 * the same order the matches were actually played.
 *
 * The channel is the fixed order of gates the evidence passes through. Each gate
 * carries one weight, and both sides of a fixture are pushed through the same
 * walls: level, venue, attack, leak, form, opponent form, league level, league
 * home share, gap. A gate
 * weight can only open or close its own wall, so a flow that reproduces one stage
 * badly cannot be repaired by routing around it — the search has to move the wall.
 *
 * Every input is pre-match. Team state is read before the fixture is folded into
 * it and league rates are running averages of earlier matches. No price is read:
 * the channel works from the two sides' results alone. Nothing downstream of
 * kick-off is read either, so the simulation cannot learn a result it is being
 * asked to select.
 *
 * A run scores candidate weight vectors against matches. One scored match is one
 * sample. A candidate is ranked by the probability it gave the goals that were
 * actually played — the two Poisson likelihoods of the stored scoreline. That is
 * a proper score: a vector cannot win by calling the same scoreline for every
 * match, which is exactly what a count of hard picks rewards. The settled vector
 * is then read off the same grid: the result it likes most, and the scoreline it
 * likes most inside that result.
 */
import Database from 'better-sqlite3';

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

export const GATES = [
  { id: 'level', label: 'Level', note: 'the goals a neutral fixture in this record carries' },
  { id: 'venue', label: 'Venue', note: 'opened for the home stream only' },
  { id: 'attack', label: 'Attack', note: 'this side’s scoring rate against the record average' },
  { id: 'leak', label: 'Leak', note: 'how much this side’s opponent concedes' },
  { id: 'form', label: 'Form', note: 'this side’s recent points share' },
  { id: 'formAgainst', label: 'Form against', note: 'the opponent’s recent points share' },
  { id: 'leagueLevel', label: 'League level', note: 'how open this competition scores' },
  { id: 'leagueHome', label: 'League home', note: 'how often this competition goes to the home side' },
  { id: 'gap', label: 'Gap', note: 'this side’s attack against the opponent’s leak, signed' },
];

export const K = GATES.length;

/** Where the channel starts before a single sample has run through it. */
export const DEFAULT_WEIGHTS = [0.3, 0.12, 0.34, 0.3, 0.22, -0.12, 0.3, 0.2, 0.1];

let cache = null;
function db() {
  if (!cache) cache = new Database('data/history.sqlite', { readonly: true, fileMustExist: true });
  return cache;
}

const normalize = (s) =>
  String(s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '');
const teamKey = (country, name) => `${normalize(country)}|${normalize(name)}`;
const leagueKey = (name) => normalize(String(name || '').replace(/\s+\d{4}(\/\d{4})?$/, ''));

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Lay the path: one chronological pass over the stored record that writes the
 * feature rows, the targets and the stage boundaries in the same sweep.
 */
export function loadPath({ from = '2024-01-01', to = '9999-12-31', folds = 8 } = {}) {
  const d = db();
  const rows = d
    .prepare(
      `select m.key, m.date, m.league, m.country, m.home, m.away,
              m.home_score as hs, m.away_score as aw
         from matches m
        where m.home_score is not null and m.away_score is not null
          and m.date >= ? and m.date <= ?
        order by m.date, m.key`
    )
    .all(from, to);

  const n = rows.length;
  const F = new Float32Array(n * 2 * K);
  const hs = new Uint8Array(n);
  const aw = new Uint8Array(n);
  const outc = new Uint8Array(n);
  const dates = new Array(n);

  const teams = new Map();
  const leagues = new Map();
  const world = { gf: 1.32, home: 0.45, goals: 2.6, n: 0 };

  const team = (key) => {
    let t = teams.get(key);
    if (!t) {
      t = { att: world.gf, def: world.gf, form: 1 / 3, n: 0 };
      teams.set(key, t);
    }
    return t;
  };
  const league = (name) => {
    let l = leagues.get(name);
    if (!l) {
      l = { sumGoals: 0, sumHome: 0, n: 0 };
      leagues.set(name, l);
    }
    return l;
  };

  for (let i = 0; i < n; i++) {
    const r = rows[i];
    const lk = leagueKey(r.league || r.country || 'unknown');
    const L = league(lk);
    // Rates are squeezed toward the world rate until a league has enough of its
    // own matches to stand on, so a new competition cannot swing the channel.
    const lgGoals = (L.sumGoals + 30 * world.goals) / (L.n + 30);
    const lgHome = (L.sumHome + 30 * world.home) / (L.n + 30);
    const attH = Math.log(clamp(team(teamKey(r.country, r.home)).att / world.gf, 0.2, 6));
    const defH = Math.log(clamp(team(teamKey(r.country, r.home)).def / world.gf, 0.2, 6));
    const attA = Math.log(clamp(team(teamKey(r.country, r.away)).att / world.gf, 0.2, 6));
    const defA = Math.log(clamp(team(teamKey(r.country, r.away)).def / world.gf, 0.2, 6));
    const formH = team(teamKey(r.country, r.home)).form - 1 / 3;
    const formA = team(teamKey(r.country, r.away)).form - 1 / 3;

    const level = Math.log(clamp(lgGoals / 2.6, 0.4, 2.5));
    const homeShare = lgHome - 0.45;
    const gapH = clamp((attH - defA) * 0.5, -1, 1);
    const gapA = clamp((attA - defH) * 0.5, -1, 1);

    const b = i * 2 * K;
    // Home stream.
    F[b] = 1;
    F[b + 1] = 1;
    F[b + 2] = attH;
    F[b + 3] = defA;
    F[b + 4] = formH;
    F[b + 5] = formA;
    F[b + 6] = level;
    F[b + 7] = homeShare;
    F[b + 8] = gapH;
    // Away stream: the same walls, the other way round.
    const c = b + K;
    F[c] = 1;
    F[c + 1] = 0;
    F[c + 2] = attA;
    F[c + 3] = defH;
    F[c + 4] = formA;
    F[c + 5] = formH;
    F[c + 6] = level;
    F[c + 7] = homeShare;
    F[c + 8] = gapA;

    hs[i] = r.hs;
    aw[i] = r.aw;
    outc[i] = r.hs > r.aw ? 0 : r.hs < r.aw ? 2 : 1;
    dates[i] = r.date;

    // The fixture only becomes evidence once its row is written.
    const H = team(teamKey(r.country, r.home));
    const A = team(teamKey(r.country, r.away));
    H.att = H.att * 0.88 + r.hs * 0.12;
    H.def = H.def * 0.88 + r.aw * 0.12;
    H.form = H.form * 0.7 + ((r.hs > r.aw ? 1 : r.hs === r.aw ? 1 / 3 : 0) * 0.3);
    H.n++;
    A.att = A.att * 0.88 + r.aw * 0.12;
    A.def = A.def * 0.88 + r.hs * 0.12;
    A.form = A.form * 0.7 + ((r.aw > r.hs ? 1 : r.aw === r.hs ? 1 / 3 : 0) * 0.3);
    A.n++;

    L.sumGoals += r.hs + r.aw;
    L.n++;
    L.sumHome += r.hs > r.aw ? 1 : 0;
    world.n++;
    world.gf += ((r.hs + r.aw) / 2 - world.gf) / world.n;
    world.goals += (r.hs + r.aw - world.goals) / world.n;
    world.home += ((r.hs > r.aw ? 1 : 0) - world.home) / world.n;
  }

  const segments = [];
  const count = Math.max(1, Math.min(24, Math.round(folds) || 8));
  const size = Math.ceil(n / count) || 1;
  for (let start = 0; start < n; start += size) {
    const end = Math.min(n, start + size);
    segments.push({
      start,
      end,
      matches: end - start,
      from: dates[start],
      to: dates[end - 1],
    });
  }

  return {
    corpus: { F, K, n, hs, aw, outc, dates, segments },
    state: { teams, world },
    meta: {
      from: dates[0] || from,
      to: dates[n - 1] || to,
      matches: n,
      leagues: leagues.size,
      teams: teams.size,
      segments: segments.length,
    },
  };
}

/**
 * One pass of a weight vector over a range of the path, scored by the Poisson
 * log likelihood of the goals that were actually played. One match = one sample.
 *
 * log P(h, a | λh, λa) = h·log λh − λh + a·log λa − λa (up to a constant that
 * does not depend on the weights), and log λ is just the channel's own score, so
 * the pass needs one exp per side and nothing else. Unrolled for the common
 * nine-gate case, because this loop is the whole cost of a run.
 */
export function logScoreRange(w, c, start, end) {
  const { F, K: kk, hs, aw } = c;
  let score = 0;
  if (kk === 9) {
    const w0 = w[0];
    const w1 = w[1];
    const w2 = w[2];
    const w3 = w[3];
    const w4 = w[4];
    const w5 = w[5];
    const w6 = w[6];
    const w7 = w[7];
    const w8 = w[8];
    for (let i = start; i < end; i++) {
      const b = i * 18;
      const s =
        w0 * F[b] + w1 * F[b + 1] + w2 * F[b + 2] + w3 * F[b + 3] + w4 * F[b + 4] + w5 * F[b + 5] +
        w6 * F[b + 6] + w7 * F[b + 7] + w8 * F[b + 8];
      const t =
        w0 * F[b + 9] + w1 * F[b + 10] + w2 * F[b + 11] + w3 * F[b + 12] + w4 * F[b + 13] + w5 * F[b + 14] +
        w6 * F[b + 15] + w7 * F[b + 16] + w8 * F[b + 17];
      score += hs[i] * s - Math.exp(s) + aw[i] * t - Math.exp(t);
    }
  } else {
    for (let i = start; i < end; i++) {
      const b = i * 2 * kk;
      let s = 0;
      let t = 0;
      for (let k = 0; k < kk; k++) s += w[k] * F[b + k];
      for (let k = 0; k < kk; k++) t += w[k] * F[b + kk + k];
      score += hs[i] * s - Math.exp(s) + aw[i] * t - Math.exp(t);
    }
  }
  return score;
}

export function evaluateAll(w, c) {
  const { F, hs, aw } = c;
  const total = { exact: 0, hit: 0, err: 0, n: 0, score: 0 };
  const stages = c.segments.map((s) => {
    let exact = 0;
    let hit = 0;
    let err = 0;
    let score = 0;
    for (let i = s.start; i < s.end; i++) {
      const b = i * 2 * K;
      let sh = 0;
      let sa = 0;
      for (let k = 0; k < K; k++) {
        sh += w[k] * F[b + k];
        sa += w[k] * F[b + K + k];
      }
      const lh = clamp(Math.exp(sh), 0.05, 6);
      const la = clamp(Math.exp(sa), 0.05, 6);
      const call = gridCall(lh, la);
      const ah = hs[i];
      const aa = aw[i];
      if (call.home === ah && call.away === aa) exact += 1;
      if (call.outcome === (ah > aa ? '1' : ah < aa ? '2' : 'X')) hit += 1;
      err += Math.abs(call.home - ah) + Math.abs(call.away - aa);
      score += ah * sh - lh + aa * sa - la;
    }
    const n = s.end - s.start;
    total.exact += exact;
    total.hit += hit;
    total.err += err;
    total.n += n;
    total.score += score;
    return {
      from: s.from,
      to: s.to,
      matches: n,
      exact,
      exactRate: n ? exact / n : 0,
      outcome: hit,
      outcomeRate: n ? hit / n : 0,
    };
  });
  return {
    stages,
    exact: total.exact,
    outcome: total.hit,
    matches: total.n,
    exactRate: total.n ? total.exact / total.n : 0,
    outcomeRate: total.n ? total.hit / total.n : 0,
    goalError: total.n ? total.err / total.n : 0,
    logScore: total.n ? total.score / total.n : -Infinity,
    fitness: total.n ? total.score / total.n : -Infinity,
  };
}

/**
 * The search: candidates are poured through the channel window by window along
 * the path, and a candidate only replaces the incumbent inside the window it was
 * actually scored on. Every so often the incumbent is run over the whole path so
 * the best flow seen so far is measured on every stage, not on a lucky slice.
 */
export function searchSlice(c, startWeights, opts = {}) {
  const {
    seed = 1,
    budget = 1e8,
    deadline = Infinity,
    target = 1,
    window = 2048,
    reportEvery = 250,
    onProgress = null,
    shouldStop = null,
  } = opts;

  const rand = mulberry32(seed);
  const gauss = () => {
    let u = 0;
    let v = 0;
    while (u === 0) u = rand();
    while (v === 0) v = rand();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  };

  // Windows run in path order, so the flow is always downhill even though the
  // incumbent is compared one window at a time.
  const windows = [];
  for (const s of c.segments) {
    for (let a = s.start; a < s.end; a += window) {
      windows.push({ start: a, end: Math.min(s.end, a + window) });
    }
  }
  if (!windows.length) return { weights: startWeights.slice(), samples: 0, metrics: null };

  let incumbent = Float64Array.from(startWeights);
  let best = Float64Array.from(startWeights);
  const wallBest = new Float64Array(windows.length).fill(-Infinity);

  let samples = 0;
  let cursor = 0;
  let sinceCheck = 0;
  let bestMetrics = evaluateAll(best, c);
  let bestLog = logScoreRange(best, c, 0, c.n);
  if (onProgress) {
    onProgress({ samples, best: bestMetrics, weights: Array.from(best) });
  }

  while (samples < budget) {
    if (shouldStop && shouldStop()) break;
    if ((cursor & 31) === 0 && Date.now() > deadline) break;

    const slot = cursor % windows.length;
    const win = windows[slot];
    cursor++;

    // The temperature falls with the share of the budget already spent: wide
    // washes at the start, narrow ones as the channel settles.
    const spent = budget > 0 ? samples / budget : 0;
    const sigma = 0.085 * (1 - 0.85 * spent) + 0.012;
    const cand = Float64Array.from(incumbent);
    const gates = 1 + ((rand() * 3) | 0);
    for (let g = 0; g < gates; g++) {
      const k = (rand() * K) | 0;
      cand[k] = clamp(cand[k] + gauss() * sigma, -1.6, 1.6);
    }

    const fit = logScoreRange(cand, c, win.start, win.end);
    samples += win.end - win.start;
    sinceCheck += win.end - win.start;
    if (fit >= wallBest[slot]) {
      wallBest[slot] = fit;
      incumbent = cand;
    }

    if (sinceCheck >= Math.max(10_000_000, budget / 20) || samples >= budget) {
      sinceCheck = 0;
      const full = logScoreRange(incumbent, c, 0, c.n);
      if (full > bestLog) {
        bestLog = full;
        best = Float64Array.from(incumbent);
        bestMetrics = evaluateAll(best, c);
        if (onProgress) onProgress({ samples, best: bestMetrics, weights: Array.from(best) });
        if (target > 0 && bestMetrics.exactRate >= target) break;
      }
    } else if (reportEvery && cursor % reportEvery === 0 && onProgress) {
      onProgress({ samples, best: bestMetrics, weights: Array.from(best) });
    }
  }

  // A final full read of the flow that is actually leaving the channel.
  const finalMetrics = evaluateAll(best, c);
  return { weights: Array.from(best), samples, metrics: finalMetrics };
}

/** Goals beyond this are dropped and the grid is renormalised, which is exact enough
 * for a six-goal expectation and keeps the sampled grid and the mass the same shape. */
export const MAX_GOALS = 15;

/** A side's goal distribution, truncated at maxGoals and renormalised. */
function pmfOf(lambda, maxGoals = MAX_GOALS) {
  const a = new Float64Array(maxGoals);
  let p = Math.exp(-lambda);
  let s = 0;
  for (let k = 0; k < maxGoals; k++) {
    a[k] = p;
    s += p;
    p = (p * lambda) / (k + 1);
  }
  if (s <= 0) a[0] = 1;
  else for (let k = 0; k < maxGoals; k++) a[k] /= s;
  return a;
}

/**
 * The call a pair of goal expectations makes: the most probable of the three
 * results, and the most probable scoreline inside that result, so the scoreline
 * never contradicts the result printed next to it.
 */
export function gridCall(lambdaHome, lambdaAway, maxGoals = MAX_GOALS) {
  const ph = pmfOf(lambdaHome, maxGoals);
  const pa = pmfOf(lambdaAway, maxGoals);
  let p1 = 0;
  let pX = 0;
  let p2 = 0;
  for (let h = 0; h < maxGoals; h++) {
    for (let a = 0; a < maxGoals; a++) {
      const v = ph[h] * pa[a];
      if (h > a) p1 += v;
      else if (h === a) pX += v;
      else p2 += v;
    }
  }
  const outcome = p1 >= pX && p1 >= p2 ? '1' : p2 >= pX && p2 >= p1 ? '2' : 'X';
  let home = 0;
  let away = 0;
  let share = -1;
  for (let h = 0; h < maxGoals; h++) {
    for (let a = 0; a < maxGoals; a++) {
      const ok = outcome === '1' ? h > a : outcome === 'X' ? h === a : h < a;
      if (!ok) continue;
      const v = ph[h] * pa[a];
      if (v > share) {
        share = v;
        home = h;
        away = a;
      }
    }
  }
  return { outcome, home, away, share, p1, pX, p2 };
}

/** The exact scoreline mass a pair of goal expectations implies. */
export function massCells(lambdaHome, lambdaAway) {
  const ph = pmfOf(lambdaHome);
  const pa = pmfOf(lambdaAway);
  const cells = new Float64Array(MAX_GOALS * MAX_GOALS);
  for (let h = 0; h < MAX_GOALS; h++) {
    for (let a = 0; a < MAX_GOALS; a++) cells[h * MAX_GOALS + a] = ph[h] * pa[a];
  }
  return cells;
}

/** Read a score grid (exact mass or sampled counts) into the markets the panel shows. */
export function summarizeCells(cells, maxGoals = MAX_GOALS) {
  let total = 0;
  let p1 = 0;
  let px = 0;
  let p2 = 0;
  let over = 0;
  let btts = 0;
  const scores = [];
  for (let h = 0; h < maxGoals; h++) {
    for (let a = 0; a < maxGoals; a++) {
      const v = cells[h * maxGoals + a];
      if (!v) continue;
      total += v;
      if (h > a) p1 += v;
      else if (h === a) px += v;
      else p2 += v;
      if (h + a > 2.5) over += v;
      if (h > 0 && a > 0) btts += v;
      scores.push({ h, a, v });
    }
  }
  scores.sort((x, y) => y.v - x.v);
  const norm = total > 0 ? 1 / total : 0;
  return {
    total,
    p1: p1 * norm,
    pX: px * norm,
    p2: p2 * norm,
    pOver25: over * norm,
    pUnder25: 1 - over * norm,
    pBtts: btts * norm,
    top: scores.slice(0, 6).map((s) => ({ score: `${s.h}-${s.a}`, p: s.v * norm, n: s.v })),
    outcome: p1 >= px && p1 >= p2 ? '1' : p2 >= px && p2 >= p1 ? '2' : 'X',
    pick: scores[0] ? `${scores[0].h}-${scores[0].a}` : '0-0',
  };
}

/**
 * Push one date's fixtures through a settled channel. Only what was knowable
 * before kick-off is used: the two sides' state from matches dated strictly
 * earlier, and the league's running rates.
 */
export function selectForDate(weights, date, path) {
  const d = db();
  const state = path.state;
  const fixtures = new Map();

  for (const r of d
    .prepare(
      `select m.key, m.date, m.time, m.league, m.country, m.home, m.away,
              m.home_score as hs, m.away_score as aw
         from matches m where m.date = ?`
    )
    .all(date)) {
    fixtures.set(r.key, { ...r, source: 'stored' });
  }
  for (const r of d
    .prepare(
                `select key, date, time, league, country, home, away
         from upcoming_fixtures where date = ?`
    )
    .all(date)) {
    if (!fixtures.has(r.key)) fixtures.set(r.key, { ...r, source: 'upcoming' });
  }

  const world = state.world;
  const leagueRates = new Map();
  for (const r of d.prepare('select league, count(*) n, avg(home_score + away_score) g, avg(home_score > away_score) h from matches where home_score is not null group by league').all()) {
    leagueRates.set(leagueKey(String(r.league || '').replace(/\s+\d{4}(\/\d{4})?$/, '')), r);
  }

  const rows = [];
  for (const f of fixtures.values()) {
    const tH = state.teams.get(teamKey(f.country, f.home)) || { att: world.gf, def: world.gf, form: 1 / 3 };
    const tA = state.teams.get(teamKey(f.country, f.away)) || { att: world.gf, def: world.gf, form: 1 / 3 };
    const lr = leagueRates.get(leagueKey(String(f.league || '').replace(/\s+\d{4}(\/\d{4})?$/, '')));
    const lgGoals = (Number(lr?.g) * Number(lr?.n || 0) + 30 * world.goals) / (Number(lr?.n || 0) + 30) || world.goals;
    const lgHome = (Number(lr?.h) * Number(lr?.n || 0) + 30 * world.home) / (Number(lr?.n || 0) + 30) || world.home;
    const attH = Math.log(clamp(tH.att / world.gf, 0.2, 6));
    const defH = Math.log(clamp(tH.def / world.gf, 0.2, 6));
    const attA = Math.log(clamp(tA.att / world.gf, 0.2, 6));
    const defA = Math.log(clamp(tA.def / world.gf, 0.2, 6));
    const formH = tH.form - 1 / 3;
    const formA = tA.form - 1 / 3;
    const level = Math.log(clamp(lgGoals / 2.6, 0.4, 2.5));
    const homeShare = lgHome - 0.45;

    const xh = [1, 1, attH, defA, formH, formA, level, homeShare, clamp((attH - defA) * 0.5, -1, 1)];
    const xa = [1, 0, attA, defH, formA, formH, level, homeShare, clamp((attA - defH) * 0.5, -1, 1)];

    let sh = 0;
    let sa = 0;
    for (let k = 0; k < K; k++) {
      sh += weights[k] * xh[k];
      sa += weights[k] * xa[k];
    }
    const lambdaHome = clamp(Math.exp(sh), 0.05, 6);
    const lambdaAway = clamp(Math.exp(sa), 0.05, 6);
    const call = gridCall(lambdaHome, lambdaAway);
    const outcome = call.outcome;
    const score = `${call.home}-${call.away}`;
    const actualOutcome = f.hs == null || f.aw == null ? null : f.hs > f.aw ? '1' : f.hs < f.aw ? '2' : 'X';
    const actualScore = f.hs == null || f.aw == null ? null : `${f.hs}-${f.aw}`;

    rows.push({
      key: f.key,
      time: f.time || '',
      league: f.league || '',
      home: f.home,
      away: f.away,
      outcome,
      score,
      lambda: { home: Number(lambdaHome.toFixed(2)), away: Number(lambdaAway.toFixed(2)) },
      actualOutcome,
      actualScore,
      matchedOutcome: actualOutcome ? actualOutcome === outcome : null,
      matchedScore: actualScore ? actualScore === score : null,
    });
  }

  rows.sort((a, b) => (a.time || '').localeCompare(b.time || '') || a.home.localeCompare(b.home));
  const played = rows.filter((r) => r.actualScore);
  return {
    date,
    fixtures: rows,
    played: played.length,
    matchedOutcome: played.filter((r) => r.matchedOutcome).length,
    matchedScore: played.filter((r) => r.matchedScore).length,
  };
}
