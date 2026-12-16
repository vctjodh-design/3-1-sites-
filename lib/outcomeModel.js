/**
 * Ten outcome models, one per outcome, each trained only on the matches in
 * which that outcome happened.
 *
 * A model that only ever sees its own outcome cannot be a classifier on its own
 * — it learns the shape of the matches that ended that way, nothing about the
 * matches that did not. So each outcome is a class density: a diagonal Gaussian
 * over the standardised features, fitted with that outcome's matches alone
 * (mean, variance, prior). A group's probabilities are the softmax of those
 * class log-densities, with one temperature fitted on the validation slice to
 * undo the usual naivety of independent features. The probabilities therefore
 * satisfy two constraints at once: every class's parameters come from its own
 * matches, and the four groups sum to one.
 *
 * Each outcome ends up with two weight sets, both trained on the same feature
 * columns:
 *
 *   unexpected — the density above, fitted on the matches in which that
 *                outcome happened and nothing else.
 *   general    — a logistic weight vector fitted on every match in the group,
 *                the outcome's own matches as positives and all the others as
 *                negatives, so it also learns what separates the outcome from
 *                what it is not.
 *
 * The group's probability is a log-linear (geometric) pool of the two: each
 * weight set is a full distribution over the group, and the mixing weight is
 * fitted on the validation slice, per group. A group whose general weights are
 * useless is simply given a blend of zero and falls back to the unexpected
 * densities alone.
 *
 * Groups:
 *   result  — home win, draw, away win
 *   goals   — over 2.5, under 2.5
 *   btts    — both teams score, both do not
 *   timing  — first goal 1-21′, first goal 22-90′, no goal
 *
 * Nothing here trains at request time: lib/… is only arithmetic, the fitting
 * runs in scripts/train-unexpected.mjs.
 */

export const GROUPS = [
  {
    id: 'result',
    label: 'Result',
    hint: 'Which of the three the match ends in.',
    outcomes: [
      { id: 'home_win', label: 'Unexpected home win', short: 'Home win' },
      { id: 'draw', label: 'Unexpected draw', short: 'Draw' },
      { id: 'away_win', label: 'Unexpected away win', short: 'Away win' },
    ],
  },
  {
    id: 'goals',
    label: 'Total goals',
    hint: 'The 2.5 line.',
    outcomes: [
      { id: 'over25', label: 'Unexpected over 2.5', short: 'Over 2.5' },
      { id: 'under25', label: 'Unexpected under 2.5', short: 'Under 2.5' },
    ],
  },
  {
    id: 'btts',
    label: 'Both teams to score',
    hint: 'A goal for each side.',
    outcomes: [
      { id: 'btts_yes', label: 'Unexpected BTTS yes', short: 'BTTS yes' },
      { id: 'btts_no', label: 'Unexpected BTTS no', short: 'BTTS no' },
    ],
  },
  {
    id: 'timing',
    label: 'Goal timing',
    hint: 'When the first goal lands, or that there is none.',
    outcomes: [
      { id: 'goal_1_21', label: 'Unexpected goal 1–21′', short: 'Goal 1–21′' },
      { id: 'goal_22_90', label: 'Unexpected goal 22–90′', short: 'Goal 22–90′' },
      { id: 'no_goal', label: 'Unexpected no goal', short: 'No goal' },
    ],
  },
];

export const OUTCOMES = GROUPS.flatMap((g) =>
  g.outcomes.map((o) => ({ ...o, group: g.id, groupLabel: g.label }))
);

export const GROUP_IDS = GROUPS.map((g) => g.id);

export function groupById(id) {
  return GROUPS.find((g) => g.id === id) || null;
}

/**
 * The outcome a finished match belongs to inside a group. `null` means the
 * record cannot say — a match with goals but no goal timeline has no usable
 * timing label, and is kept out of that group's training and scoring.
 */
export function outcomeOf(groupId, row) {
  const hs = row.hs;
  const as = row.as_;
  const scored = hs !== null && hs !== undefined && as !== null && as !== undefined;
  // The final score is the authority on how many goals there were. The stored
  // total_goals column is a placeholder zero on some cards and misses the odd
  // goal on others, so it is only used when there is no score at all.
  const tg = scored
    ? Number(hs) + Number(as)
    : row.tg === null || row.tg === undefined
      ? null
      : Number(row.tg);
  if (groupId === 'result') {
    if (hs === null || as === null) return null;
    return hs > as ? 'home_win' : hs === as ? 'draw' : 'away_win';
  }
  if (groupId === 'goals') {
    if (tg === null) return null;
    return tg >= 3 ? 'over25' : 'under25';
  }
  if (groupId === 'btts') {
    if (hs === null || as === null) return null;
    return hs > 0 && as > 0 ? 'btts_yes' : 'btts_no';
  }
  if (groupId === 'timing') {
    if (tg === null) return null;
    if (tg === 0) return 'no_goal';
    if (row.fg === null || row.fg === undefined) return null;
    return Number(row.fg) <= 21 ? 'goal_1_21' : 'goal_22_90';
  }
  return null;
}

/* ------------------------------------------------------------ normalisation */

/** Mean, sd and median of every column over the rows that have a value. */
export function featureStats(X, idx, D) {
  const mean = new Array(D).fill(0);
  const sd = new Array(D).fill(1);
  const med = new Array(D).fill(0);
  for (let j = 0; j < D; j += 1) {
    const vals = [];
    for (const i of idx) {
      const v = X[i][j];
      if (Number.isFinite(v)) vals.push(v);
    }
    if (!vals.length) continue;
    vals.sort((a, b) => a - b);
    const m = vals.reduce((s, v) => s + v, 0) / vals.length;
    const varr = vals.reduce((s, v) => s + (v - m) * (v - m), 0) / vals.length;
    mean[j] = m;
    sd[j] = Math.sqrt(varr) || 1;
    med[j] = vals[Math.floor(vals.length / 2)];
  }
  return { mean, sd, med };
}

/** Flat standardised matrix; a missing value sits at the column mean (0). */
export function standardise(X, norm, D) {
  const n = X.length;
  const Z = new Float64Array(n * D);
  for (let i = 0; i < n; i += 1) {
    for (let j = 0; j < D; j += 1) {
      const v = X[i][j];
      const s = norm.sd[j] || 1;
      Z[i * D + j] = Number.isFinite(v) ? (v - norm.mean[j]) / s : 0;
    }
  }
  return Z;
}

/* ---------------------------------------------------------------- fitting */

/**
 * Fit one group's class densities. Returns the names/labels/kinds of the
 * features the group kept, plus a model per outcome.
 *
 * Feature selection is neutral: a column earns its place by how far some
 * outcome's mean sits from the whole training mean, in standard deviations.
 * Every class in the group is then described on that same column set, so the
 * densities are compared on equal ground.
 */
export function fitGroup(def, { Z, D, features, labelsByRow, trainIdx, mode = 'class', maxFeatures = 36, shrink = 40 }) {
  const groupRows = trainIdx.filter((i) => labelsByRow[i] !== null && labelsByRow[i] !== undefined);
  const counts = new Map();
  for (const i of groupRows) counts.set(labelsByRow[i], (counts.get(labelsByRow[i]) || 0) + 1);

  const kept = def.outcomes.filter((o) => (counts.get(o.id) || 0) >= 200);
  if (kept.length < def.outcomes.length) {
    const missing = def.outcomes.filter((o) => !kept.includes(o)).map((o) => o.id);
    throw new Error(`not enough matches for ${def.id}: ${missing.join(', ')}`);
  }

  // Per-outcome mean per column.
  const classMean = {};
  for (const o of def.outcomes) {
    const idx = groupRows.filter((i) => labelsByRow[i] === o.id);
    const mean = new Array(D).fill(0);
    for (const i of idx) {
      const base = i * D;
      for (let j = 0; j < D; j += 1) mean[j] += Z[base + j];
    }
    for (let j = 0; j < D; j += 1) mean[j] /= idx.length || 1;
    classMean[o.id] = mean;
  }

  // Columns where the outcomes sit furthest apart survive.
  const scored = [];
  for (let j = 0; j < D; j += 1) {
    let top = 0;
    for (const o of def.outcomes) top = Math.max(top, Math.abs(classMean[o.id][j]));
    scored.push({ j, top });
  }
  scored.sort((a, b) => b.top - a.top);
  const chosen = scored.slice(0, Math.min(maxFeatures, D)).map((s) => s.j);

  // The pooled spread of a column: a neutral scale, no outcome label used.
  const pooledVar = chosen.map((j) => {
    let ss = 0;
    for (const i of groupRows) { const v = Z[i * D + j]; ss += v * v; }
    return Math.max(1e-6, (ss + shrink) / (groupRows.length + shrink));
  });

  const models = {};
  const outcomes = [];
  for (const o of def.outcomes) {
    const idx = groupRows.filter((i) => labelsByRow[i] === o.id);
    const mean = chosen.map((j) => classMean[o.id][j]);
    const vars = chosen.map((j, k) => {
      if (mode === 'shared') return pooledVar[k];
      let ss = 0;
      for (const i of idx) {
        const d = Z[i * D + j] - classMean[o.id][j];
        ss += d * d;
      }
      // Shrink toward the pooled standardised variance of 1 so a class with a
      // thin slice cannot claim a certainty it has not earned.
      return Math.max(1e-6, (ss + shrink * 1) / (Math.max(0, idx.length - 1) + shrink));
    });
    const prior = (idx.length + 0.5) / (groupRows.length + 0.5 * def.outcomes.length);
    models[o.id] = {
      mean: mean.map((v) => Number(v.toFixed(6))),
      var: vars.map((v) => Number(v.toFixed(6))),
      prior: Number(prior.toFixed(6)),
    };
    outcomes.push({ id: o.id, label: o.label, short: o.short, n: idx.length, prior: Number(prior.toFixed(6)) });
  }

  // The class signature: the columns the outcome sits furthest from the mean on.
  const signatures = {};
  for (const o of def.outcomes) {
    const list = chosen.map((j, k) => {
      const z = classMean[o.id][j] - 0;
      return { name: features[j].name, label: features[j].label, kind: features[j].kind, z: Number(z.toFixed(3)), dir: z >= 0 ? 1 : -1 };
    });
    list.sort((a, b) => Math.abs(b.z) - Math.abs(a.z));
    signatures[o.id] = list.slice(0, 6);
  }

  return {
    group: {
      id: def.id,
      label: def.label,
      hint: def.hint,
      features: chosen.map((j) => features[j].name),
      labels: chosen.map((j) => features[j].label),
      kinds: chosen.map((j) => features[j].kind),
      outcomes,
      models,
      signatures,
      temperature: 1,
      spread: mode === 'shared' ? 'group' : 'outcome',
      n: groupRows.length,
    },
    chosen,
  };
}

/** Raw class log-scores for one standardised feature vector. */
export function scoresFromX(group, x) {
  const power = group.priorPower || 1;
  return group.outcomes.map((o) => {
    const m = group.models[o.id];
    let s = Math.log(m.prior) * power;
    for (let i = 0; i < x.length; i += 1) {
      const v = m.var[i] > 1e-6 ? m.var[i] : 1e-6;
      const d = x[i] - m.mean[i];
      s += -0.5 * Math.log(v) - (0.5 * d * d) / v;
    }
    return s;
  });
}

/** The standardised feature vector for one fixture, aligned to the group. */
export function vectorFor(group, byName) {
  return group.features.map((name, i) => {
    const raw = byName.get(name);
    const value = Number.isFinite(raw) ? raw : group.norm.med[i];
    const s = group.norm.sd[i] || 1;
    return (value - group.norm.mean[i]) / s;
  });
}

/* -------------------------------------------------- the general weights */

/** Solve A x = b for a small symmetric positive-definite A (Cholesky). */
function solveSPD(A, b) {
  const n = A.length;
  const L = Array.from({ length: n }, () => new Float64Array(n));
  for (let i = 0; i < n; i += 1) {
    for (let j = 0; j <= i; j += 1) {
      let s = A[i][j];
      for (let k = 0; k < j; k += 1) s -= L[i][k] * L[j][k];
      if (i === j) L[i][j] = Math.sqrt(Math.max(1e-12, s));
      else L[i][j] = s / L[j][j];
    }
  }
  const y = new Float64Array(n);
  for (let i = 0; i < n; i += 1) {
    let s = b[i];
    for (let k = 0; k < i; k += 1) s -= L[i][k] * y[k];
    y[i] = s / L[i][i];
  }
  const out = new Float64Array(n);
  for (let i = n - 1; i >= 0; i -= 1) {
    let s = y[i];
    for (let k = i + 1; k < n; k += 1) s -= L[k][i] * out[k];
    out[i] = s / L[i][i];
  }
  return out;
}

/**
 * One logistic weight vector, fitted by ridge-penalised Newton steps (IRLS).
 * Rows are global indices into the standardised matrix Z; `isPos` says whether
 * that match is an example of the outcome. Returns the weights and intercept.
 */
export function fitLogistic({ Z, D, cols, rows, isPos, l2 = 2, iters = 8 }) {
  const k = cols.length;
  const p = k + 1;
  const beta = new Float64Array(p);
  let pos = 0;
  for (const i of rows) if (isPos(i)) pos += 1;
  beta[k] = Math.log((pos + 0.5) / (rows.length - pos + 0.5));

  for (let it = 0; it < iters; it += 1) {
    const A = Array.from({ length: p }, () => new Float64Array(p));
    const grad = new Float64Array(p);
    for (const i of rows) {
      const base = i * D;
      let z = beta[k];
      for (let c = 0; c < k; c += 1) z += beta[c] * Z[base + cols[c]];
      const pr = 1 / (1 + Math.exp(-z));
      const wgt = Math.max(1e-4, pr * (1 - pr));
      const r = (isPos(i) ? 1 : 0) - pr;
      for (let a = 0; a < k; a += 1) {
        const za = Z[base + cols[a]];
        grad[a] += r * za;
        const wa = wgt * za;
        for (let b = 0; b <= a; b += 1) A[a][b] += wa * Z[base + cols[b]];
      }
      grad[k] += r;
      A[k][k] += wgt;
    }
    for (let a = 0; a < p; a += 1) for (let b = 0; b < a; b += 1) A[b][a] = A[a][b];
    for (let a = 0; a < k; a += 1) A[a][a] += l2;
    const step = solveSPD(A, grad);
    let moved = 0;
    for (let a = 0; a < p; a += 1) { beta[a] += step[a]; moved += Math.abs(step[a]); }
    if (moved < 1e-7) break;
  }
  return { w: Array.from(beta.slice(0, k)), b: beta[k] };
}

/**
 * The general weight set for every outcome of a group, on the group's own
 * feature columns. The positives are that outcome's matches; every other
 * labelled match in the group is a negative.
 */
export function fitGeneral(def, group, { Z, D, featureIndex, labelsByRow, rows }) {
  const cols = group.features.map((name) => featureIndex.get(name));
  const general = {};
  for (const o of def.outcomes) {
    const fit = fitLogistic({
      Z,
      D,
      cols,
      rows,
      isPos: (i) => labelsByRow[i] === o.id,
    });
    general[o.id] = {
      w: fit.w.map((v) => Number(v.toFixed(5))),
      b: Number(fit.b.toFixed(5)),
    };
  }
  return general;
}

/** Per-outcome general logits for one standardised feature vector, or null. */
export function generalLogits(group, x) {
  if (!group.general) return null;
  return group.outcomes.map((o) => {
    const g = group.general[o.id];
    if (!g) return 0;
    let s = g.b;
    for (let i = 0; i < x.length; i += 1) s += (g.w[i] || 0) * x[i];
    return s;
  });
}

/**
 * Log-linear pool of the unexpected-only distribution and the general one.
 * blend 0 keeps the densities, blend 1 keeps the general weights; in between
 * each outcome's two probabilities are mixed by weight and renormalised.
 */
export function blendProbs(group, scoresU, logitsG, temperature = 1, blend = 0) {
  const pU = softmaxAt(scoresU, temperature);
  if (!logitsG || !(blend > 0)) return pU;
  const pG = softmaxAt(logitsG, 1);
  const w = Math.min(1, Math.max(0, blend));
  const mixed = pU.map((p, i) => Math.pow(Math.max(1e-9, p), 1 - w) * Math.pow(Math.max(1e-9, pG[i]), w));
  const total = mixed.reduce((a, b) => a + b, 0) || 1;
  return mixed.map((v) => v / total);
}

/**
 * Probabilities for one fixture from one group's fitted densities and, when the
 * group carries them, its general weights.
 */
export function predictGroup(group, byName) {
  const x = vectorFor(group, byName);
  const scores = scoresFromX(group, x);
  const blend = group.general ? Math.min(1, Math.max(0, group.blend || 0)) : 0;
  const arr = blendProbs(group, scores, blend ? generalLogits(group, x) : null, group.temperature || 1, blend);
  const probs = {};
  group.outcomes.forEach((o, i) => { probs[o.id] = arr[i]; });
  return { probs, x };
}

/** Softmax of raw scores at an arbitrary temperature. */
export function softmaxAt(scores, temperature = 1) {
  const scaled = scores.map((s) => s / (temperature || 1));
  const mx = Math.max(...scaled);
  const ex = scaled.map((s) => Math.exp(s - mx));
  const total = ex.reduce((a, b) => a + b, 0);
  return ex.map((v) => v / total);
}

/** Log-loss of a group's probabilities against a true outcome id. */
export function logLossFor(group, byName, truth) {
  const { probs } = predictGroup(group, byName);
  const p = Math.min(1 - 1e-9, Math.max(1e-9, probs[truth]));
  return -Math.log(p);
}

/**
 * Why the model likes this outcome, feature by feature.
 *
 * Each class density is compared with a neutral density (mean 0, variance 1,
 * i.e. the standardised training average). The difference on a column is that
 * column's contribution to the class log-score, and it sums to the class's
 * whole advantage over the neutral read.
 */
export function contributions(group, outcomeId, x) {
  if (!x) return [];
  const m = group.models[outcomeId];
  if (!m) return [];
  const densityAdv = group.features.map((name, i) => {
    const v = m.var[i] > 1e-6 ? m.var[i] : 1e-6;
    const d = x[i] - m.mean[i];
    return -0.5 * Math.log(v) - (0.5 * d * d) / v + (0.5 * x[i] * x[i]);
  });

  const general = group.general && group.general[outcomeId];
  const blend = general ? Math.min(1, Math.max(0, group.blend || 0)) : 0;
  // The two weight sets produce numbers on different scales (log-density
  // against log-odds), so each list is scaled by its own largest magnitude
  // before mixing: neither set wins a feature's place by units alone.
  const scaled = (values) => {
    const top = Math.max(...values.map((v) => Math.abs(v))) || 1;
    return values.map((v) => v / top);
  };
  const parts = blend
    ? (() => {
        const a = scaled(densityAdv);
        const b = scaled(x.map((v, i) => (general.w[i] || 0) * v));
        return a.map((v, i) => (1 - blend) * v + blend * b[i]);
      })()
    : densityAdv;

  return group.features
    .map((name, i) => ({
      name,
      label: group.labels[i],
      kind: group.kinds[i],
      adv: Number(parts[i].toFixed(3)),
    }))
    .sort((a, b) => b.adv - a.adv);
}

/** The market's probability for each outcome of a group, or null. */
export function marketVector(groupId, m) {
  if (!m) return null;
  if (groupId === 'result') {
    return m.p1 === null ? null : { home_win: m.p1, draw: m.pX, away_win: m.p2 };
  }
  if (groupId === 'goals') {
    return m.over === null ? null : { over25: m.over, under25: m.under };
  }
  if (groupId === 'btts') {
    return m.bttsYes === null ? null : { btts_yes: m.bttsYes, btts_no: m.bttsNo };
  }
  return null;
}

/** The can't-beat baseline for a group: always the most common outcome. */
export function baseRates(group) {
  const total = group.outcomes.reduce((s, o) => s + o.n, 0);
  const out = {};
  for (const o of group.outcomes) out[o.id] = o.n / total;
  return out;
}
