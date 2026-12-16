// FOOTBALL DNA — ten-date replay.
//
// Answers one question honestly: on ten separate dates it has never seen, how
// many picks does the engine put on the table, and how many of them land?
//
// Every date is read with only the matches that preceded its first kickoff, so
// nothing here is scored on evidence it could not have had. The ranking, the
// family cap and the twenty-pick ceiling mirror lib/slip.js so this script can
// score a whole date without appending to the live ledger.
//
//   node scripts/dna-dates.mjs                    the ten most recent holdout dates
//   node scripts/dna-dates.mjs --gate .5 --lift .22 --family 4
//   node scripts/dna-dates.mjs --sweep             gate / lift / family-cap grid

import { buildDnaEngine, ruleEvidence, executionFor, DNA_STANDARD } from '../lib/dna.js';

const MAX_PER_DATE = 20;
const TARGET_PER_DATE = 10;

const e = buildDnaEngine();
const splitAt = Math.floor(e.N * 0.7);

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

function baselineOn(market, from, to) {
  const counts = new Map();
  let total = 0;
  for (let i = from; i < to; i += 1) {
    const v = e.truths[i]?.[market];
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
  return total ? best / total : 0;
}

// ------------------------------------------------------------------ the replay
const byDate = new Map();
for (let i = splitAt; i < e.N; i += 1) {
  const date = e.views[i].date || String(e.views[i].key).slice(0, 10);
  if (!byDate.has(date)) byDate.set(date, []);
  byDate.get(date).push(i);
}
// `--back n` slides the ten-date window n dates into the past, so a threshold can
// be checked on dates it was not chosen on.
const back = (() => {
  const i = process.argv.indexOf('--back');
  return i > -1 ? Number(process.argv[i + 1]) : 0;
})();
const allDates = [...byDate.keys()].sort();
const dates = back > 0 ? allDates.slice(-10 - back, -back) : allDates.slice(-10);

// One pass per date: every claim firing with the grade it held at kickoff, and
// the execution reading that claim earned. Thresholds are applied afterwards, so
// a sweep does not re-derive the same candidates sixty times.
const cache = new Map();
function collect(date) {
  if (cache.has(date)) return cache.get(date);
  const idxs = byDate.get(date) || [];
  const from = idxs[0] || 0;
  const base = {};
  for (const market of MARKETS) base[market] = baselineOn(market, Math.max(0, from - 4000), from);

  const supported = [];
  for (let r = 0; r < e.rules.length; r += 1) {
    const g = ruleEvidence(e, r, from);
    if (g) supported.push({ r, g });
  }

  const candidates = [];
  for (const i of idxs) {
    const v = e.views[i];
    const truth = e.truths[i];
    if (!truth) continue;
    for (const { r, g } of supported) {
      let fires = false;
      try {
        fires = e.rules[r].test(v);
      } catch {
        fires = false;
      }
      if (!fires) continue;
      const actual = truth[e.rules[r].market];
      if (actual === null || actual === undefined || actual === 'unknown') continue;
      const x = executionFor(v, e.rules[r].market, e.rules[r].claim, e.execScale);
      if (!Number.isFinite(x.score)) continue;
      candidates.push({
        key: v.key,
        market: e.rules[r].market,
        selection: e.rules[r].claim,
        family: e.rules[r].family,
        lift: g.lift,
        edge: g.edge,
        // The claim's own forward record, so a card can be measured on what the
        // claim has actually done instead of on how strong it sounds.
        rate: g.rate,
        lower: g.lower,
        support: g.n,
        execution: x.score,
        truth: actual,
      });
    }
  }
  const out = { date, fixtures: idxs.length, base, candidates };
  cache.set(date, out);
  return out;
}

function rankOf(c) {
  return c.execution * 0.65 + c.lift * 0.35;
}

function compose(date, gate, minLift, familyCap, floor = 0) {
  const day = collect(date);
  const usable = day.candidates.filter(
    (c) => c.execution >= gate && c.lift >= minLift && c.lower >= floor
  );
  usable.sort((a, b) => rankOf(b) - rankOf(a) || b.edge - a.edge);
  const perFamily = new Map();
  const kept = [];
  for (const c of usable) {
    if (kept.some((k) => k.key === c.key)) continue;
    const count = perFamily.get(c.family) || 0;
    if (count >= familyCap) continue;
    perFamily.set(c.family, count + 1);
    kept.push(c);
    if (kept.length >= MAX_PER_DATE) break;
  }
  const won = kept.filter((c) => c.truth === c.selection).length;
  const baseHits = kept.reduce((s, c) => s + (day.base[c.market] || 0), 0);
  return {
    date,
    fixtures: day.fixtures,
    picks: kept.length,
    won,
    lost: kept.length - won,
    accuracy: kept.length ? won / kept.length : null,
    baseline: kept.length ? baseHits / kept.length : null,
    belowTarget: kept.length < TARGET_PER_DATE,
    picksDetail: kept.map((c) => ({
      key: c.key,
      market: c.market,
      selection: c.selection,
      hit: c.truth === c.selection,
      execution: Number(c.execution.toFixed(3)),
      lift: Number(c.lift.toFixed(3)),
      rate: Number(c.rate.toFixed(3)),
      lower: Number(c.lower.toFixed(3)),
      support: c.support,
    })),
  };
}

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? Number(process.argv[i + 1]) : fallback;
};

if (process.argv.includes('--sweep')) {
  const rows = [];
  // `floor` is the Wilson lower bound of the claim's own forward hit rate. It is
  // the one knob that says "this claim has actually held most of the time", as
  // opposed to "this claim sounds certain": no price, no implied probability.
  for (const floor of [0, 0.55, 0.6, 0.65, 0.7]) {
  for (const gate of [0.46, 0.48, 0.5, 0.52, 0.55]) {
    for (const minLift of [0.18, 0.2, 0.22, 0.25]) {
      for (const familyCap of [3, 4, 5]) {
        let picks = 0;
        let hits = 0;
        let baseHits = 0;
        let short = 0;
        for (const date of dates) {
          const r = compose(date, gate, minLift, familyCap, floor);
          picks += r.picks;
          hits += r.won;
          baseHits += r.baseline * r.picks;
          if (r.picks < TARGET_PER_DATE) short += 1;
        }
        rows.push({
          floor,
          gate,
          minLift,
          familyCap,
          picks,
          picksPerDate: picks / dates.length,
          accuracy: picks ? hits / picks : null,
          baseline: picks ? baseHits / picks : null,
          datesShortOfTen: short,
        });
      }
    }
  }
  }
  console.log(JSON.stringify({ corpus: e.N, dates, sweep: rows }, null, 1));
} else {
  // Defaults mirror lib/slip.js rather than a second copy of the standard.
  const gate = arg('gate', DNA_STANDARD.executionGate);
  const minLift = arg('lift', DNA_STANDARD.minLift);
  const family = arg('family', 5);
  const floor = arg('floor', DNA_STANDARD.minClaimLower);
  const perDate = dates.map((d) => compose(d, gate, minLift, family, floor));
  let picks = 0;
  let hits = 0;
  let baseHits = 0;
  for (const r of perDate) {
    picks += r.picks;
    hits += r.won;
    baseHits += r.baseline * r.picks;
  }
  console.log(
    JSON.stringify(
      {
        corpus: e.N,
        holdoutFrom: e.views[splitAt]?.key.slice(0, 10),
        gate,
        minLift,
        family,
        floor,
        overall: {
          dates: perDate.length,
          picks,
          picksPerDate: picks / perDate.length,
          accuracy: picks ? hits / picks : null,
          baseline: picks ? baseHits / picks : null,
          lift: picks && baseHits < picks ? (hits - baseHits) / (picks - baseHits) : null,
          datesShortOfTen: perDate.filter((r) => r.belowTarget).length,
        },
        perDate,
      },
      null,
      1
    )
  );
}
