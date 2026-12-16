// Shared market mathematics for the DNA engine: settlement truth and the
// Poisson scoreline model. No candidate rules and no prices live here.

export const WINDOW = { early: [1, 20], middle: [21, 28], late: [29, 90] };

// Share of matches with a goal whose first goal fell in each window.
export const WINDOW_SHARES = { early: 0.388, middle: 0.114, late: 0.498 };

const num = (v) => (v === null || v === undefined || v === '' ? null : Number(v));

export function settle(row) {
  const h = num(row.ft_home);
  const a = num(row.ft_away);
  if (h === null || a === null) return null;
  const total = h + a;
  const outcome = h > a ? '1' : h < a ? '2' : 'X';
  const minute = num(row.first_goal_minute);
  let bucket = 'none';
  if (minute !== null && minute > 0) {
    if (minute <= WINDOW.early[1]) bucket = 'early';
    else if (minute <= WINDOW.middle[1]) bucket = 'middle';
    else bucket = 'late';
  } else if (total > 0) {
    bucket = 'unknown'; // a goal exists but its minute was not stored
  }
  return {
    '1x2': outcome,
    total,
    btts: h > 0 && a > 0 ? 'yes' : 'no',
    ou15: total > 1.5 ? 'over' : 'under',
    ou25: total > 2.5 ? 'over' : 'under',
    ou35: total > 3.5 ? 'over' : 'under',
    first_goal: bucket,
    exact_total: total >= 5 ? '5+' : String(total),
    status: row.status || null,
  };
}

// ------------------------------------------------------- Poisson machinery ---
const MAXG = 10;
const pmfCache = new Map();

function pmf(lambda) {
  const key = Math.round(lambda * 200);
  const hit = pmfCache.get(key);
  if (hit) return hit;
  const l = key / 200;
  const out = new Array(MAXG + 1);
  let term = Math.exp(-l);
  out[0] = term;
  for (let k = 1; k <= MAXG; k += 1) {
    term = (term * l) / k;
    out[k] = term;
  }
  pmfCache.set(key, out);
  return out;
}

export function marketProbs(lh, la) {
  const ph = pmf(lh);
  const pa = pmf(la);
  let p1 = 0;
  let pX = 0;
  let p2 = 0;
  let over15 = 0;
  let over25 = 0;
  let over35 = 0;
  let bttsYes = 0;
  const exact = new Array(2 * MAXG + 1).fill(0);
  for (let i = 0; i <= MAXG; i += 1) {
    for (let j = 0; j <= MAXG; j += 1) {
      const p = ph[i] * pa[j];
      const t = i + j;
      exact[t] += p;
      if (i > j) p1 += p;
      else if (i === j) pX += p;
      else p2 += p;
      if (t > 1.5) over15 += p;
      if (t > 2.5) over25 += p;
      if (t > 3.5) over35 += p;
      if (i > 0 && j > 0) bttsYes += p;
    }
  }
  const s = p1 + pX + p2 || 1;
  const exactOut = {
    '0': exact[0],
    '1': exact[1],
    '2': exact[2],
    '3': exact[3],
    '4': exact[4],
    '5+': exact.slice(5, 2 * MAXG + 1).reduce((a, b) => a + b, 0),
  };
  return {
    p1: p1 / s,
    pX: pX / s,
    p2: p2 / s,
    over15,
    over25,
    over35,
    bttsYes,
    exact: exactOut,
    totalMean: lh + la,
  };
}

// Wilson lower bound on a hit rate. Ranking by raw past accuracy lets a rule with
// a handful of lucky results outrank a stable one, which is exactly the selection
// noise the walk-forward is meant to expose, not commit.
export function wilsonLower(hits, n, z = 1.96) {
  if (!n) return 0;
  const p = hits / n;
  const denom = 1 + (z * z) / n;
  const centre = p + (z * z) / (2 * n);
  const margin = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return (centre - margin) / denom;
}
