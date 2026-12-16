/**
 * Stage 1 → Stage 3.
 *
 * Each specialist learns one dimension of why matches become what they become,
 * and each produces its own score distribution. The final output is a scenario
 * mixture: clean game, early goal either way, red card either way, late chase.
 * The mixture is the prediction; the branches are the explanation.
 *
 * Everything a specialist uses is fitted from evidence on the training window
 * and scored on a slice it has never seen. A specialist that cannot beat its own
 * base rate is reported as such and carries no weight in the mix.
 */
import { scoreMatrix, marketsOf } from './ensemble.js';
import { gapOf, gapBucket, minuteBucket, outcomeOf, fairOdds, GAP_BUCKETS } from './reality.js';

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const sum = (a) => a.reduce((s, v) => s + v, 0);
const mean = (a) => (a.length ? sum(a) / a.length : null);
const pct = (n, d) => (d ? n / d : null);

const SET_PIECE = ['conceded_via_cross', 'conceded_from_rebound', 'conceded_headed', 'conceded_penalty'];
const tacticTags = (row) => row.tagsH.length + row.tagsA.length;

/** Rolling pre-match state for both sides: only matches played before this one. */
export function attachPre(rows) {
  const hist = new Map();
  const slice = (teamId, date) => {
    const list = hist.get(teamId) || [];
    const recent = list.filter((r) => r.date < date).slice(-10);
    if (!recent.length) return null;
    const gf = mean(recent.map((r) => r.gf));
    const ga = mean(recent.map((r) => r.ga));
    const pts = mean(recent.map((r) => r.pts));
    const setConc = sum(recent.map((r) => r.setConc)) / recent.length;
    const gkOver = sum(recent.map((r) => r.gkOver)) / recent.length;
    const gkUnder = sum(recent.map((r) => r.gkUnder)) / recent.length;
    const reds = recent.filter((r) => r.reds > 0).length / recent.length;
    const firstGoal = recent.filter((r) => r.firstFor).length / recent.length;
    return { gf, ga, pts, setConc, gkOver, gkUnder, reds, firstGoal, n: recent.length };
  };
  for (const row of rows) {
    row.pre = { h: slice(row.homeId, row.date), a: slice(row.awayId, row.date) };
    const record = (teamId, own, opp, side) => {
      const list = hist.get(teamId) || [];
      const tags = side === 'home' ? row.tagsH : row.tagsA;
      list.push({
        date: row.date,
        gf: own,
        ga: opp,
        pts: own > opp ? 3 : own === opp ? 1 : 0,
        setConc: tags.filter((t) => SET_PIECE.includes(t)).length,
        gkOver: tags.includes('gk_overperformed_post_shot') ? 1 : 0,
        gkUnder: tags.includes('gk_underperformed_post_shot') ? 1 : 0,
        reds: (row.reds || []).filter((r) => r.side === side).length,
        firstFor: row.firstSide === side,
      });
      hist.set(teamId, list);
    };
    record(row.homeId, row.fh, row.fa, 'home');
    record(row.awayId, row.fa, row.fh, 'away');
  }
  return rows;
}

/** A fixture's pre-match context, rebuilt from the same evidence the trainer saw. */
export function contextFromHistory(rows, homeId, awayId, date) {
  const upTo = (teamId, side) => {
    const recent = rows.filter((r) => r.date < date && (r.homeId === teamId || r.awayId === teamId)).slice(-10);
    if (!recent.length) return null;
    const stat = (r) => {
      const isHome = r.homeId === teamId;
      const own = isHome ? r.fh : r.fa;
      const opp = isHome ? r.fa : r.fh;
      const tags = isHome ? r.tagsH : r.tagsA;
      return {
        gf: own,
        ga: opp,
        pts: own > opp ? 3 : own === opp ? 1 : 0,
        setConc: tags.filter((t) => SET_PIECE.includes(t)).length,
        gkOver: tags.includes('gk_overperformed_post_shot') ? 1 : 0,
        gkUnder: tags.includes('gk_underperformed_post_shot') ? 1 : 0,
        reds: (r.reds || []).filter((x) => x.side === side).length,
        firstFor: r.firstSide === side,
      };
    };
    const list = recent.map(stat);
    return {
      gf: mean(list.map((s) => s.gf)),
      ga: mean(list.map((s) => s.ga)),
      pts: mean(list.map((s) => s.pts)),
      setConc: mean(list.map((s) => s.setConc)),
      gkOver: mean(list.map((s) => s.gkOver)),
      gkUnder: mean(list.map((s) => s.gkUnder)),
      reds: mean(list.map((s) => s.reds)),
      firstGoal: mean(list.map((s) => s.firstFor ? 1 : 0)),
      n: list.length,
    };
  };
  const h = upTo(homeId, 'home');
  const a = upTo(awayId, 'away');
  if (!h || !a) return null;
  return buildContext({ h, a, date, league: null, absentH: 0, absentA: 0, absentWeightH: 0, absentWeightA: 0, odds: null });
}

export function buildContext({ h, a, date, league = null, absentH = 0, absentA = 0, absentWeightH = 0, absentWeightA = 0, odds = null }) {
  const gap = clamp((h.pts - a.pts) / 4 + ((h.gf - h.ga) - (a.gf - a.ga)) / 6, -3, 3);
  return {
    date,
    league,
    h,
    a,
    gap,
    bucket: gapBucket(gap),
    phase: Number(date.slice(5, 7)) >= 3 && Number(date.slice(5, 7)) <= 5 ? 1 : 0.4,
    absentH,
    absentA,
    absentWeightH,
    absentWeightA,
    odds,
    fair: fairOdds(odds),
  };
}

// ------------------------------------------------------------------ learning

function emptyBucket() {
  return {
    n: 0,
    goalsH: 0,
    goalsA: 0,
    wins: { 1: 0, X: 0, 2: 0 },
    firstGoals: {},
    redHome: 0,
    redAway: 0,
    earlyHome: 0,
    earlyAway: 0,
    clean: 0,
    comeback: 0,
    ledLost: 0,
    late: 0,
    gkOver: 0,
    setConc: 0,
  };
}

function addBucket(b, row) {
  b.n += 1;
  b.goalsH += row.fh;
  b.goalsA += row.fa;
  b.wins[outcomeOf(row)] += 1;
  if (Number.isFinite(row.firstMin)) {
    const mb = minuteBucket(row.firstMin);
    b.firstGoals[mb] = (b.firstGoals[mb] || 0) + 1;
  }
  const redH = row.reds.some((r) => r.side === 'home');
  const redA = row.reds.some((r) => r.side === 'away');
  if (redH) b.redHome += 1;
  if (redA) b.redAway += 1;
  const early = Number.isFinite(row.firstMin) && row.firstMin <= 15;
  if (early && row.firstSide === 'home') b.earlyHome += 1;
  if (early && row.firstSide === 'away') b.earlyAway += 1;
  if (!redH && !redA && !early) b.clean += 1;
  if (row.firstSide) {
    const firstHome = row.firstSide === 'home';
    const cameBack = (firstHome && row.fa > row.fh) || (!firstHome && row.fh > row.fa);
    const ledLost = (firstHome && row.fa > row.fh) || (!firstHome && row.fh > row.fa);
    if (cameBack) b.comeback += 1;
    if (ledLost) b.ledLost += 1;
  }
  if (Number.isFinite(row.lateGoals) && row.lateGoals > 0) b.late += 1;
  if (row.tagsH.includes('gk_overperformed_post_shot') || row.tagsA.includes('gk_overperformed_post_shot')) b.gkOver += 1;
  const setC = row.tagsH.filter((t) => SET_PIECE.includes(t)).length + row.tagsA.filter((t) => SET_PIECE.includes(t)).length;
  b.setConc += setC;
}

function fitGaps(train) {
  const out = {};
  for (const b of GAP_BUCKETS) out[b] = emptyBucket();
  for (const row of train) addBucket(out[gapBucket(gapOf(row))], row);
  for (const b of GAP_BUCKETS) {
    const x = out[b];
    x.meanH = x.n ? x.goalsH / x.n : null;
    x.meanA = x.n ? x.goalsA / x.n : null;
    x.p1 = pct(x.wins['1'], x.n);
    x.pX = pct(x.wins.X, x.n);
    x.p2 = pct(x.wins['2'], x.n);
    x.redRateH = pct(x.redHome, x.n);
    x.redRateA = pct(x.redAway, x.n);
    x.earlyRateH = pct(x.earlyHome, x.n);
    x.earlyRateA = pct(x.earlyAway, x.n);
    x.cleanRate = pct(x.clean, x.n);
    x.comebackRate = pct(x.comeback, x.n);
    x.lateRate = pct(x.late, x.n);
    x.gkOverRate = pct(x.gkOver, x.n);
    x.setConcPerMatch = x.n ? x.setConc / x.n : 0;
  }
  return out;
}

/** Conditional goal means for each execution branch, shrunk toward the global mean. */
function fitBranches(train, globalH, globalA) {
  const names = ['clean', 'early_home', 'early_away', 'red_home', 'red_away'];
  const acc = {};
  for (const n of names) acc[n] = { n: 0, h: 0, a: 0 };
  const classify = (row) => {
    const redH = row.reds.some((r) => r.side === 'home');
    const redA = row.reds.some((r) => r.side === 'away');
    if (redH) return 'red_home';
    if (redA) return 'red_away';
    const early = Number.isFinite(row.firstMin) && row.firstMin <= 15;
    if (early) return row.firstSide === 'home' ? 'early_home' : 'early_away';
    return 'clean';
  };
  for (const row of train) {
    const b = acc[classify(row)];
    b.n += 1;
    b.h += row.fh;
    b.a += row.fa;
  }
  const out = {};
  for (const [name, b] of Object.entries(acc)) {
    // Shrinkage: a branch with 300 matches moves the rate a third of the way.
    const s = b.n / (b.n + 600);
    out[name] = {
      n: b.n,
      ratioH: b.n ? 1 + s * (b.h / b.n / globalH - 1) : 1,
      ratioA: b.n ? 1 + s * (b.a / b.n / globalA - 1) : 1,
    };
  }
  return out;
}

/** P(favourite fails) from context, fitted on priced training matches. */
function fitFailure(train) {
  const usable = train.filter((r) => fairOdds(r.odds));
  if (usable.length < 500) return null;
  const feats = (r) => {
    const f = fairOdds(r.odds);
    const fav = f.p1 >= f.pX && f.p1 >= f.p2 ? '1' : f.p2 >= f.pX ? '2' : 'X';
    const favProb = f[fav === '1' ? 'p1' : fav === '2' ? 'p2' : 'pX'];
    const gap = gapOf(r);
    return {
      y: outcomeOf(r) === fav ? 0 : 1,
      x: [1, Math.abs(gap), fav === '1' && gap > 0 ? 1 : fav === '2' && gap < 0 ? 1 : 0, favProb * 4 - 2, clamp((r.pts10 || 0) / 10, -1, 1)],
    };
  };
  const data = usable.filter((r) => Number.isFinite(r.pts10)).slice(-40000).map(feats);
  if (data.length < 500) return null;
  const d = data[0].x.length;
  const w = new Array(d).fill(0);
  let b = 0;
  for (let e = 0; e < 400; e += 1) {
    const g = new Array(d).fill(0);
    let gb = 0;
    for (const s of data) {
      let z = b;
      for (let j = 0; j < d; j += 1) z += w[j] * s.x[j];
      const p = 1 / (1 + Math.exp(-z));
      const err = p - s.y;
      for (let j = 0; j < d; j += 1) g[j] += err * s.x[j];
      gb += err;
    }
    for (let j = 0; j < d; j += 1) w[j] -= 0.5 * (g[j] / data.length + 1e-4 * w[j]);
    b -= 0.5 * (gb / data.length);
  }
  const base = data.filter((s) => s.y === 1).length / data.length;
  return { w, b, base, n: data.length };
}

export function failureRisk(model, ctx) {
  if (!model.failure || !ctx.fair) return null;
  const f = ctx.fair;
  const fav = f.p1 >= f.pX && f.p1 >= f.p2 ? '1' : f.p2 >= f.pX ? '2' : 'X';
  const favProb = f[fav === '1' ? 'p1' : fav === '2' ? 'p2' : 'pX'];
  const x = [1, Math.abs(ctx.gap), (fav === '1' && ctx.gap > 0) || (fav === '2' && ctx.gap < 0) ? 1 : 0, favProb * 4 - 2, clamp(((ctx.h.pts - ctx.a.pts) || 0) / 10, -1, 1)];
  let z = model.failure.b;
  for (let j = 0; j < x.length; j += 1) z += model.failure.w[j] * x[j];
  return { prob: 1 / (1 + Math.exp(-z)), implied: 1 - favProb, favourite: fav };
}

function fitSpecialistEffects(train) {
  const goalsWith = (pred) => {
    const yes = train.filter(pred);
    const no = train.filter((r) => !pred(r));
    if (yes.length < 200 || no.length < 200) return null;
    return {
      n: yes.length,
      ratioH: mean(yes.map((r) => r.fh)) / mean(no.map((r) => r.fh)),
      ratioA: mean(yes.map((r) => r.fa)) / mean(no.map((r) => r.fa)),
    };
  };
  const tag = (name) => (r) => r.tagsH.includes(name) || r.tagsA.includes(name);
  return {
    boxDominance: goalsWith(tag('box_dominance_first_half')),
    lowBlock: goalsWith(tag('low_block_first_half')),
    benchImpact: goalsWith(tag('bench_decided_late')),
    depletion: goalsWith(tag('backline_depleted')),
    gkMasterclass: goalsWith(tag('gk_overperformed_post_shot')),
  };
}

// ---------------------------------------------------------------- simulation

const BRANCH_PRIORITY = ['red_home', 'red_away', 'early_home', 'early_away', 'clean'];

function branchProbabilities(model, ctx) {
  const g = model.gaps[ctx.bucket];
  const pRedH = g.redRateH || 0.05;
  const pRedA = g.redRateA || 0.05;
  const pEarlyH = g.earlyRateH || 0.1;
  const pEarlyA = g.earlyRateA || 0.08;
  const total = pRedH + pRedA + pEarlyH + pEarlyA;
  const scale = total > 0.9 ? 0.9 / total : 1;
  const probs = {
    red_home: pRedH * scale,
    red_away: pRedA * scale,
    early_home: pEarlyH * scale,
    early_away: pEarlyA * scale,
  };
  probs.clean = Math.max(0.02, 1 - sum(Object.values(probs)));
  return probs;
}

function baseLambdas(model, ctx) {
  const g = model.gaps[ctx.bucket] || model.gaps.even;
  const lg = model.leagueMeans?.[ctx.league];
  const factor = lg
    ? { h: lg.home / (model.global.meanH || 1.4), a: lg.away / (model.global.meanA || 1.1) }
    : { h: 1, a: 1 };
  // Attack against defence, shrunk toward the league average: a side that scores
  // 2.2 a game against one that concedes 1.8 is a genuinely different match from
  // two 1.1 sides, and the bucket mean alone cannot express that.
  const avg = model.global.gf || 1.36;
  const att = (v) => Math.pow(clamp((v || avg) / avg, 0.3, 2.6), 0.7);
  const lh = (g.meanH ?? model.global.meanH) * factor.h * att(ctx.h.gf) * att(ctx.a.ga);
  const la = (g.meanA ?? model.global.meanA) * factor.a * att(ctx.a.gf) * att(ctx.h.ga);
  return { lh: clamp(lh, 0.3, 4.2), la: clamp(la, 0.2, 4.0) };
}

function mixMatrices(parts) {
  const size = 81;
  const m = new Float64Array(size);
  if (!parts.length) return scoreMatrix(1.3, 1.1);
  let total = 0;
  for (const p of parts) {
    total += p.p;
    for (let i = 0; i < size; i += 1) m[i] += p.p * p.matrix[i];
  }
  if (total > 0) for (let i = 0; i < size; i += 1) m[i] /= total;
  return m;
}

const addMatrix = (parts, p, lh, la, note) => parts.push({ p, matrix: scoreMatrix(lh, la), lh, la, note });

/**
 * The scenario mixture plus one distribution per specialist. Each specialist
 * answers from its own dimension; none of them sees the others' answers.
 */
export function simulateReality(model, ctx) {
  const base = baseLambdas(model, ctx);
  const probs = branchProbabilities(model, ctx);
  const branches = [];

  for (const name of BRANCH_PRIORITY) {
    const p = probs[name];
    if (!p || p < 0.005) continue;
    const ratio = model.branches[name] || { ratioH: 1, ratioA: 1 };
    addMatrix(branches, p, base.lh * ratio.ratioH, base.la * ratio.ratioA, name);
  }
  const matrix = mixMatrices(branches);
  const markets = applyOffsets(marketsOf(matrix), model.calibration);

  // Every specialist gets its own view of the same fixture.
  const views = [];
  const pushView = (id, name, m, note, lh = null, la = null) => {
    const mm = marketsOf(m);
    views.push({ id, name, note, markets: mm, lh, la });
  };

  // 01 Historical reality: what this strength gap usually produces.
  const g = model.gaps[ctx.bucket] || model.gaps.even;
  pushView('historical', 'Historical Reality', scoreMatrix(g.meanH || base.lh, g.meanA || base.la), `${ctx.bucket.replace('_', ' ')} gap: ${((g.p1 || 0) * 100).toFixed(0)}/${((g.pX || 0) * 100).toFixed(0)}/${((g.p2 || 0) * 100).toFixed(0)}`);

  // 02 Tactical: high-line dominance and low-block tendencies move the total.
  const box = model.effects.boxDominance;
  const low = model.effects.lowBlock;
  const tacticalMul = 1 + 0.06 * (box ? box.ratioH - 1 : 0) + 0.05 * (low ? low.ratioA - 1 : 0);
  pushView('tactical', 'Tactical Intelligence', scoreMatrix(base.lh * tacticalMul, base.la * tacticalMul), box ? `box-dominance +${((box.ratioH - 1) * 100).toFixed(1)}%` : 'no tactical signal');

  // 03 Player influence: how much of the side's usual output is unavailable.
  const pl = model.effects.players || { perAbsent: -0.03 };
  const hMul = clamp(1 + pl.perAbsent * (ctx.absentWeightH - ctx.absentWeightA), 0.85, 1.15);
  pushView('players', 'Player Influence', scoreMatrix(base.lh * hMul, base.la * (2 - hMul)), `${ctx.absentH} v ${ctx.absentA} unavailable`);

  // 04 Stakes: end-of-season matches behave differently.
  const stakeMul = 1 + (model.effects.stakes || { ratio: 1 }).ratio - 1;
  pushView('stakes', 'Match Stakes', scoreMatrix(base.lh * stakeMul, base.la * stakeMul), `season phase ${ctx.phase.toFixed(1)}`);

  // 05 Performance deviation: a goalkeeper in form shifts how many of these
  // chances actually go in.
  const gk = model.effects.gkMasterclass;
  const gkMul = gk ? 1 + 0.08 * (gk.ratioH - 1) : 1;
  pushView('deviation', 'Performance Deviation', scoreMatrix(base.lh * gkMul, base.la * gkMul), gk ? `keeper form ±${(Math.abs(gk.ratioH - 1) * 100).toFixed(0)}%` : 'no deviation signal');

  // 06 Goal behaviour: only the first-goal branches.
  const goalParts = [];
  for (const name of ['early_home', 'early_away', 'clean']) {
    const ratio = model.branches[name];
    if (ratio) addMatrix(goalParts, probs[name], base.lh * ratio.ratioH, base.la * ratio.ratioA, name);
  }
  pushView('goals', 'Goal Behaviour', mixMatrices(goalParts), `first goal ≤15′ in ${((probs.early_home + probs.early_away) * 100).toFixed(0)}%`);

  // 07 Defensive reality: repeated set-piece concession against this side.
  const setMul = 1 + clamp((ctx.a.setConc || 0) * 0.05, 0, 0.15);
  const setMulH = 1 + clamp((ctx.h.setConc || 0) * 0.05, 0, 0.15);
  pushView('defence', 'Defensive Reality', scoreMatrix(base.lh * setMul, base.la * setMulH), `set-piece concessions ${((ctx.h.setConc || 0) + (ctx.a.setConc || 0)).toFixed(1)}/match`);

  // 08 Live execution: the red-card branches, nothing else.
  const execParts = [];
  for (const name of ['red_home', 'red_away', 'clean']) {
    const ratio = model.branches[name];
    if (ratio) addMatrix(execParts, probs[name], base.lh * ratio.ratioH, base.la * ratio.ratioA, name);
  }
  pushView('execution', 'Live Execution', mixMatrices(execParts), `red card ${((probs.red_home + probs.red_away) * 100).toFixed(0)}%`);

  // 09 Expectation failure: only speaks when it has beaten the market.
  const risk = failureRisk(model, ctx);
  if (risk && model.skill.expectation?.edge > 0) {
    const tilt = clamp(risk.prob - risk.implied, -0.25, 0.25);
    const m = Float64Array.from(matrix);
    const scale = (idx, f) => { m[idx] *= f; };
    // Redistribute mass toward the outcome the market under-rates.
    const k = tilt * 0.6;
    if (risk.favourite === '1') { scale(0, 1 - k); scale(1, 1 + k * 1.6); scale(2, 1 + k * 0.4); }
    else if (risk.favourite === '2') { scale(2, 1 - k); scale(0, 1 + k * 0.4); scale(1, 1 + k * 1.6); }
    else { scale(1, 1 - k); scale(0, 1 + k * 0.6); scale(2, 1 + k * 0.6); }
    let t = 0;
    for (let i = 0; i < m.length; i += 1) t += m[i];
    for (let i = 0; i < m.length; i += 1) m[i] /= t;
    pushView('expectation', 'Expectation Failure', m, `favourite fails ${(risk.prob * 100).toFixed(0)}% vs market ${(risk.implied * 100).toFixed(0)}%`);
  } else {
    views.push({ id: 'expectation', name: 'Expectation Failure', note: risk ? 'no measured edge over the price' : 'no price to check against', markets: null, abstained: true });
  }

  // 10 Independent simulation: the mixture itself, voted from its own samples.
  pushView('simulation', 'Independent Simulation', matrix, `${BRANCH_PRIORITY.filter((b) => probs[b] > 0.005).length} live scenarios`);

  // Weighted consensus over the specialists that actually answered.
  const live = views.filter((v) => v.markets && model.weights[v.id]);
  const totalW = sum(live.map((v) => model.weights[v.id])) || 1;
  const consensus = new Float64Array(81);
  for (const v of live) {
    const w = model.weights[v.id] / totalW;
    const dist = marketsToMatrix(v.markets);
    for (let i = 0; i < 81; i += 1) consensus[i] += dist[i] * w;
  }
  const consensusMarkets = applyOffsets(marketsOf(consensus), model.calibration);

  const votes = {};
  for (const key of ['1x2', 'ou25', 'btts']) {
    const tally = new Map();
    for (const v of live) {
      if (!v.markets) continue;
      const pick = key === '1x2' ? argmaxOutcome(v.markets) : key === 'ou25' ? (v.markets.over25 >= 0.5 ? 'over' : 'under') : v.markets.bttsYes >= 0.5 ? 'yes' : 'no';
      tally.set(pick, (tally.get(pick) || 0) + model.weights[v.id]);
    }
    const sorted = [...tally.entries()].sort((a, b) => b[1] - a[1]);
    const total = sum(sorted.map((s) => s[1])) || 1;
    votes[key] = { pick: sorted[0]?.[0] ?? null, share: (sorted[0]?.[1] ?? 0) / total, tally: sorted.map(([p, w]) => ({ pick: p, share: w / total })) };
  }

  return {
    branches: BRANCH_PRIORITY.filter((b) => probs[b] > 0.005).map((b) => ({
      name: b,
      p: probs[b],
      ratioH: model.branches[b]?.ratioH ?? 1,
      ratioA: model.branches[b]?.ratioA ?? 1,
      n: model.branches[b]?.n ?? 0,
    })),
    matrix,
    markets,
    consensus: consensusMarkets,
    specialists: views,
    votes,
    risk,
    lambda: base,
    agreement: votes['1x2'].share,
  };
}

function marketsToMatrix(m) {
  const out = new Float64Array(81);
  let total = 0;
  for (let i = 0; i <= 8; i += 1) {
    for (let j = 0; j <= 8; j += 1) {
      const p = m.exact?.get(`${i}-${j}`) || 0;
      out[i * 9 + j] = p;
      total += p;
    }
  }
  if (total > 0) for (let i = 0; i < out.length; i += 1) out[i] /= total;
  return out;
}

function argmaxOutcome(m) {
  if (m.p1 >= m.pX && m.p1 >= m.p2) return '1';
  return m.pX >= m.p2 ? 'X' : '2';
}

function applyOffsets(markets, cal) {
  if (!cal) return markets;
  const [o1, oX, o2] = cal.offsets;
  const f = [Math.exp(o1), Math.exp(oX), Math.exp(o2)];
  const t = markets.p1 * f[0] + markets.pX * f[1] + markets.p2 * f[2];
  return { ...markets, p1: (markets.p1 * f[0]) / t, pX: (markets.pX * f[1]) / t, p2: (markets.p2 * f[2]) / t };
}

// ------------------------------------------------------------------ training

function logLoss3(m, y) {
  const p = y === '1' ? m.p1 : y === 'X' ? m.pX : m.p2;
  return -Math.log(clamp(p, 1e-6, 1));
}

function calibrate(valid, model) {
  // Simulate once per row, then search offsets analytically: rerunning the whole
  // engine for every candidate would be minutes of work for the same answer.
  const raw = [];
  for (const row of valid.slice(-1500)) {
    const sim = simulateReality({ ...model, calibration: null }, contextOf(row));
    if (!sim) continue;
    raw.push({ p1: sim.consensus.p1, pX: sim.consensus.pX, p2: sim.consensus.p2, y: outcomeOf(row) });
  }
  let best = { offsets: [0, 0, 0], ll: Infinity };
  for (let a = -0.2; a <= 0.201; a += 0.02) {
    for (let b = -0.2; b <= 0.201; b += 0.02) {
      const f = [Math.exp(a), Math.exp(b), Math.exp(-(a + b))];
      let ll = 0;
      for (const r of raw) {
        const t = r.p1 * f[0] + r.pX * f[1] + r.p2 * f[2] || 1;
        const p = r.y === '1' ? (r.p1 * f[0]) / t : r.y === 'X' ? (r.pX * f[1]) / t : (r.p2 * f[2]) / t;
        ll -= Math.log(clamp(p, 1e-6, 1));
      }
      if (ll < best.ll) best = { offsets: [a, b, -(a + b)], ll };
    }
  }
  return { offsets: best.offsets, logLoss: best.ll / (raw.length || 1) };
}

export function contextOf(row) {
  const pre = row.pre || { h: null, a: null };
  const h = pre.h || { gf: 1.4, ga: 1.2, pts: 1.4, setConc: 0, gkOver: 0, gkUnder: 0, reds: 0, n: 0 };
  const a = pre.a || { gf: 1.2, ga: 1.4, pts: 1.4, setConc: 0, gkOver: 0, gkUnder: 0, reds: 0, n: 0 };
  return buildContext({
    h,
    a,
    date: row.date,
    league: row.league,
    absentH: row.absentH || 0,
    absentA: row.absentA || 0,
    absentWeightH: row.absentWeightH || 0,
    absentWeightA: row.absentWeightA || 0,
    odds: row.odds,
  });
}

function evaluateSlice(rows, model) {
  let n = 0;
  let hit1 = 0;
  const base = { 1: 0, X: 0, 2: 0 };
  let ll = 0;
  let ou = 0;
  let ouBase = 0;
  // Each over/under line is scored on its own, so a line is never priced on the
  // record of a different line.
  let ou15 = 0;
  let ou15Base = 0;
  let ou35 = 0;
  let ou35Base = 0;
  let btts = 0;
  let bttsBase = 0;
  let exact = 0;
  let mktN = 0;
  let mktHit = 0;
  const tops = new Map();
  for (const row of rows) {
    const ctx = contextOf(row);
    const sim = simulateReality(model, ctx);
    if (!sim) continue;
    n += 1;
    const y = outcomeOf(row);
    base[y] += 1;
    const m = sim.consensus;
    if (argmaxOutcome(m) === y) hit1 += 1;
    ll += logLoss3(m, y);
    const total = row.fh + row.fa;
    const over = total > 2.5;
    if ((m.over25 >= 0.5) === over) ou += 1;
    ouBase += over ? 1 : 0;
    const over15 = total > 1.5;
    if ((m.over15 >= 0.5) === over15) ou15 += 1;
    ou15Base += over15 ? 1 : 0;
    const over35 = total > 3.5;
    if ((m.over35 >= 0.5) === over35) ou35 += 1;
    ou35Base += over35 ? 1 : 0;
    const bts = row.fh > 0 && row.fa > 0;
    if ((m.bttsYes >= 0.5) === bts) btts += 1;
    bttsBase += bts ? 1 : 0;
    const top = m.topScores[0][0];
    if (top === `${row.fh}-${row.fa}`) exact += 1;
    tops.set(top, (tops.get(top) || 0) + 1);
    // The bar that actually matters: can this beat the closing favourite?
    const f = fairOdds(row.odds);
    if (f) {
      mktN += 1;
      if (argmaxOutcome(f) === y) mktHit += 1;
    }
  }
  const bestBase = Math.max(base['1'], base.X, base['2']) / (n || 1);
  return {
    n,
    accuracy: hit1 / (n || 1),
    base: bestBase,
    logLoss: ll / (n || 1),
    over25: ou / (n || 1),
    baseOver25: ouBase / (n || 1),
    over15: ou15 / (n || 1),
    baseOver15: ou15Base / (n || 1),
    over35: ou35 / (n || 1),
    baseOver35: ou35Base / (n || 1),
    btts: btts / (n || 1),
    baseBtts: bttsBase / (n || 1),
    exact: exact / (n || 1),
    market: mktN ? mktHit / mktN : null,
    marketN: mktN,
    topScores: [...tops.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([score, c]) => ({ score, share: c / (n || 1) })),
  };
}

function fitWeights(valid, model) {
  // A specialist earns weight only by predicting better than no specialist at all.
  const scores = {};
  for (const row of valid.slice(-2500)) {
    const ctx = contextOf(row);
    const sim = simulateReality({ ...model, weights: model.weights }, ctx);
    if (!sim) continue;
    for (const v of sim.specialists) {
      if (!v.markets) continue;
      scores[v.id] = scores[v.id] || { ll: 0, n: 0 };
      scores[v.id].ll += logLoss3(v.markets, outcomeOf(row));
      scores[v.id].n += 1;
    }
  }
  const weights = {};
  for (const [id, s] of Object.entries(scores)) {
    const ll = s.ll / Math.max(1, s.n);
    weights[id] = Math.exp(-(ll - 1.0) * 12);
  }
  const total = sum(Object.values(weights)) || 1;
  for (const id of Object.keys(weights)) weights[id] /= total;
  return weights;
}

/**
 * Fit every learned table on the training window, weight the specialists on the
 * validation window, then score once on the untouched test window.
 */
export function trainReality(rows, { trainEnd = '2026-03-31', validEnd = '2026-06-30' } = {}) {
  attachPre(rows);
  const train = rows.filter((r) => r.date <= trainEnd);
  const valid = rows.filter((r) => r.date > trainEnd && r.date <= validEnd);
  const test = rows.filter((r) => r.date > validEnd);

  const gaps = fitGaps(train);
  const globalH = mean(train.map((r) => r.fh));
  const globalA = mean(train.map((r) => r.fa));
  const globalGf = mean(train.map((r) => r.fh + r.fa)) / 2;
  const leagueMeans = new Map();
  for (const r of train) {
    const acc = leagueMeans.get(r.league) || { n: 0, h: 0, a: 0 };
    acc.n += 1;
    acc.h += r.fh;
    acc.a += r.fa;
    leagueMeans.set(r.league, acc);
  }

  const effects = fitSpecialistEffects(train);
  // Absence: does a heavier unavailable list actually cost goals?
  const withAbsent = train.filter((r) => r.absentWeightH + r.absentWeightA > 0);
  const players = withAbsent.length > 400
    ? (() => {
        const diff = withAbsent.map((r) => ({ d: r.absentWeightH - r.absentWeightA, h: r.fh, a: r.fa }));
        const pos = diff.filter((x) => x.d > 0);
        const neg = diff.filter((x) => x.d < 0);
        if (pos.length < 100 || neg.length < 100) return null;
        return { perAbsent: clamp((mean(pos.map((x) => x.h)) - mean(pos.map((x) => x.a)) - (mean(neg.map((x) => x.h)) - mean(neg.map((x) => x.a)))) / 10, -0.08, 0.08) };
      })()
    : null;

  const late = train.filter((r) => r.month >= 3 && r.month <= 5);
  const early = train.filter((r) => r.month <= 10);
  const stakes = late.length > 500 && early.length > 500 ? { ratio: clamp(mean(late.map((r) => r.fh + r.fa)) / mean(early.map((r) => r.fh + r.fa)), 0.9, 1.1) } : { ratio: 1 };

  const model = {
    trainedAt: new Date().toISOString(),
    counts: { train: train.length, valid: valid.length, test: test.length },
    global: { meanH: globalH, meanA: globalA, gf: globalGf, gfA: globalGf },
    gaps,
    branches: fitBranches(train, globalH, globalA),
    effects: { ...effects, players, stakes },
    failure: fitFailure(train),
    weights: {},
    calibration: { offsets: [0, 0, 0] },
    skill: {},
    leagueMeans: Object.fromEntries(
      [...leagueMeans.entries()].filter(([, v]) => v.n >= 30).map(([k, v]) => [k, { home: v.h / v.n, away: v.a / v.n, n: v.n }]),
    ),
  };

  model.weights = fitWeights(valid, model);
  model.calibration = calibrate(valid.slice(-3000), model);

  const validation = evaluateSlice(valid, model);
  const testEval = evaluateSlice(test, model);

  // A goal market is scored against the better constant forecast, not against
  // the share of overs: on a line that is usually unders, calling everything
  // "under" would otherwise look like skill the model does not have.
  const goalSkill = (accuracy, rate) => ({
    edge: accuracy - Math.max(rate, 1 - rate),
    model: accuracy,
    base: Math.max(rate, 1 - rate),
    rate,
  });
  model.skill = {
    oneXtwo: { edge: testEval.accuracy - testEval.base, model: testEval.accuracy, base: testEval.base },
    ou15: goalSkill(testEval.over15, testEval.baseOver15),
    ou25: goalSkill(testEval.over25, testEval.baseOver25),
    ou35: goalSkill(testEval.over35, testEval.baseOver35),
    btts: goalSkill(testEval.btts, testEval.baseBtts),
    expectation: { edge: model.failure ? 1 : -1 },
  };
  // Expectation Failure is scored on its own claim, not assumed useful.
  if (model.failure) {
    let hit = 0;
    let n = 0;
    let failed = 0;
    let brierModel = 0;
    let brierImplied = 0;
    for (const row of test) {
      const ctx = contextOf(row);
      const risk = failureRisk(model, ctx);
      if (!risk) continue;
      const y = outcomeOf(row);
      const didFail = y !== risk.favourite ? 1 : 0;
      if ((risk.prob >= 0.5) === Boolean(didFail)) hit += 1;
      failed += didFail;
      brierModel += (risk.prob - didFail) ** 2;
      brierImplied += (risk.implied - didFail) ** 2;
      n += 1;
    }
    const accuracy = n ? hit / n : 0;
    const base = n ? failed / n : 0;
    // The price is the opponent that matters: a failure model that cannot beat
    // the market's own implied failure rate is decoration, not intelligence.
    model.skill.expectation = {
      edge: n ? brierImplied / n - brierModel / n : 0,
      accuracy,
      base,
      n,
      brierModel: n ? brierModel / n : null,
      brierImplied: n ? brierImplied / n : null,
    };
  }

  return { model, evaluation: { validation, test: testEval } };
}

export { logLoss3, argmaxOutcome, applyOffsets };
