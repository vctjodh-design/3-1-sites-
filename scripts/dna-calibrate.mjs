// FOOTBALL DNA — slip calibration.
//
// The slip's two thresholds (how much lift a claim must show, how strongly the
// execution layer must agree) were chosen, not derived. This script derives them:
// it replays every date in the final fifth, builds the slip exactly as the tab
// would using only evidence available before that date, and reports what each
// threshold pair would have returned.
//
// Nothing here is allowed to pick a threshold by looking at the answer. Each
// commitment is graded after it is made, and the numbers published are the ones
// the chosen pair actually produced.

import { buildDnaEngine, ruleEvidence, executionFor } from '../lib/dna.js';

// Must match lib/slip.js: the card never shows more than this many picks from one
// family of claim.
const FAMILY_CAP = 3;

const e = buildDnaEngine();
const splitAt = Math.floor(e.N * 0.8);

// ------------------------------------------------------------------ baselines
const MARKETS = [
  '1x2',
  'ou25',
  'ou15',
  'ou35',
  'btts',
  'home_ou15',
  'home_ou25',
  'away_ou15',
  'away_ou25',
  'late_goal',
];
const VALUES = {
  '1x2': ['1', 'X', '2'],
  ou25: ['over', 'under'],
  ou15: ['over', 'under'],
  ou35: ['over', 'under'],
  btts: ['yes', 'no'],
  home_ou15: ['over', 'under'],
  home_ou25: ['over', 'under'],
  away_ou15: ['over', 'under'],
  away_ou25: ['over', 'under'],
  late_goal: ['yes', 'no'],
};

function baseline(market) {
  const counts = new Map();
  let total = 0;
  for (const truth of e.truths) {
    const v = truth?.[market];
    if (!v || v === 'unknown') continue;
    counts.set(v, (counts.get(v) || 0) + 1);
    total += 1;
  }
  let pick = null;
  let best = -1;
  for (const [value, count] of counts) {
    if (count > best) {
      best = count;
      pick = value;
    }
  }
  return { pick, rate: total ? best / total : 0 };
}

const base = Object.fromEntries(MARKETS.map((m) => [m, baseline(m)]));

// ------------------------------------------------------------- replay the card
const days = new Map();
for (let i = splitAt; i < e.N; i += 1) {
  const date = e.views[i].date || String(e.views[i].key).slice(0, 10);
  if (!days.has(date)) days.set(date, []);
  days.get(date).push(i);
}

const replay = [];
for (const [date, idxs] of days) {
  // A date is read with exactly the evidence that existed when it began.
  const supported = [];
  for (let r = 0; r < e.rules.length; r += 1) {
    const g = ruleEvidence(e, r, idxs[0]);
    if (g) supported.push({ r, g });
  }
  if (!supported.length) continue;

  const matches = idxs.map((i) => {
    const v = e.views[i];
    const candidates = [];
    for (const { r, g } of supported) {
      let fires = false;
      try {
        fires = e.rules[r].test(v);
      } catch {
        fires = false;
      }
      if (!fires) continue;
      const truth = e.truths[i]?.[e.rules[r].market];
      if (truth === null || truth === undefined || truth === 'unknown') continue;
      const x = executionFor(v, e.rules[r].market, e.rules[r].claim, e.execScale);
      candidates.push({
        market: e.rules[r].market,
        selection: e.rules[r].claim,
        family: e.rules[r].family,
        layer: e.rules[r].layer,
        lift: g.lift,
        edge: g.edge,
        execution: x.score,
        truth,
      });
    }
    return { candidates };
  });

  replay.push({ date, matches });
}

// ------------------------------------------------------------------- the sweep
function runCard(gate, minLift, familyCap) {
  let picks = 0;
  let hits = 0;
  let baselineHits = 0;
  let cards = 0;
  let empty = 0;
  let totalMatches = 0;

  for (const day of replay) {
    cards += 1;
    const chosen = [];
    for (const match of day.matches) {
      totalMatches += 1;
      let best = null;
      for (const c of match.candidates) {
        if (!Number.isFinite(c.execution) || c.execution < gate) continue;
        if (c.lift < minLift) continue;
        if (!best || c.lift > best.lift || (c.lift === best.lift && c.edge > best.edge)) best = c;
      }
      if (best) chosen.push(best);
    }
    chosen.sort((a, b) => b.lift - a.lift || b.edge - a.edge);
    const perFamily = new Map();
    let kept = 0;
    for (const pick of chosen) {
      const count = perFamily.get(pick.family) || 0;
      if (count >= familyCap) continue;
      perFamily.set(pick.family, count + 1);
      kept += 1;
      picks += 1;
      if (pick.truth === pick.selection) hits += 1;
      baselineHits += base[pick.market].rate;
    }
    if (!kept) empty += 1;
  }

  return {
    gate,
    minLift,
    familyCap,
    days: cards,
    matches: totalMatches,
    picks,
    picksPerDay: cards ? picks / cards : 0,
    hitRate: picks ? hits / picks : null,
    baselineRate: picks ? baselineHits / picks : null,
    lift: picks && baselineHits < picks ? (hits - baselineHits) / (picks - baselineHits) : null,
    emptyDays: empty,
    emptyShare: cards ? empty / cards : null,
  };
}

const rows = [];
for (const gate of [0.5, 0.55, 0.6, 0.65, 0.7]) {
  for (const minLift of [0.15, 0.2, 0.25, 0.3]) {
    rows.push(runCard(gate, minLift, FAMILY_CAP));
  }
}

const out = {
  corpus: e.N,
  holdoutMatches: e.N - splitAt,
  dates: replay.length,
  baselines: base,
  gradedRules: (() => {
    let n = 0;
    for (let r = 0; r < e.rules.length; r += 1) if (ruleEvidence(e, r, splitAt)) n += 1;
    return n;
  })(),
  sweep: rows,
};

console.log(JSON.stringify(out, null, 1));
