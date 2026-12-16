/**
 * Minimal, auditable ML core: multinomial logistic regression (softmax) trained
 * with Adam and L2, plus the metrics needed to compare it with a bookmaker.
 *
 * Deliberately dependency-free and small enough to read in one sitting: if a
 * model cannot beat the closing line, the honest conclusion must not be
 * explainable away as "the library did something strange".
 */

/** Column means/stds from the training split only (never from test). */
export function fitStandardizer(rows) {
  const d = rows[0].length;
  const mean = new Float64Array(d);
  const std = new Float64Array(d);
  for (const row of rows) for (let j = 0; j < d; j += 1) mean[j] += row[j];
  for (let j = 0; j < d; j += 1) mean[j] /= rows.length;
  for (const row of rows) {
    for (let j = 0; j < d; j += 1) {
      const diff = row[j] - mean[j];
      std[j] += diff * diff;
    }
  }
  for (let j = 0; j < d; j += 1) std[j] = Math.sqrt(std[j] / rows.length) || 1;
  return { mean, std };
}

export function standardize(rows, { mean, std }) {
  return rows.map((row) => {
    const out = new Float64Array(row.length);
    for (let j = 0; j < row.length; j += 1) out[j] = (row[j] - mean[j]) / std[j];
    return out;
  });
}

export function standardizeRow(row, { mean, std }) {
  const out = new Float64Array(row.length);
  for (let j = 0; j < row.length; j += 1) out[j] = (row[j] - mean[j]) / std[j];
  return out;
}

function softmax(logits) {
  const max = Math.max(logits[0], logits[1], logits[2]);
  const e0 = Math.exp(logits[0] - max);
  const e1 = Math.exp(logits[1] - max);
  const e2 = Math.exp(logits[2] - max);
  const sum = e0 + e1 + e2;
  return [e0 / sum, e1 / sum, e2 / sum];
}

/**
 * Train a 3-class softmax model. y is 0 (home), 1 (draw), 2 (away).
 * Returns weights plus the training curve so convergence is visible.
 */
export function trainSoftmax(X, y, { epochs = 40, lr = 0.01, l2 = 1e-3, batchSize = 2048, seed = 42, log = null } = {}) {
  const n = X.length;
  const d = X[0].length;
  const K = 3;
  const W = Array.from({ length: K }, () => new Float64Array(d));
  const b = new Float64Array(K);
  const mW = Array.from({ length: K }, () => new Float64Array(d));
  const vW = Array.from({ length: K }, () => new Float64Array(d));
  const mB = new Float64Array(K);
  const vB = new Float64Array(K);
  const b1 = 0.9, b2 = 0.999, eps = 1e-8;

  // Deterministic shuffle.
  let state = seed >>> 0;
  const rand = () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296;
  };
  const order = Array.from({ length: n }, (_, i) => i);
  for (let i = n - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1));
    [order[i], order[j]] = [order[j], order[i]];
  }

  const curve = [];
  let step = 0;
  for (let epoch = 0; epoch < epochs; epoch += 1) {
    let epochLoss = 0;
    for (let start = 0; start < n; start += batchSize) {
      const end = Math.min(n, start + batchSize);
      const gW = Array.from({ length: K }, () => new Float64Array(d));
      const gB = new Float64Array(K);
      for (let p = start; p < end; p += 1) {
        const i = order[p];
        const x = X[i];
        const logits = [0, 0, 0];
        for (let k = 0; k < K; k += 1) {
          let z = b[k];
          const wk = W[k];
          for (let j = 0; j < d; j += 1) z += wk[j] * x[j];
          logits[k] = z;
        }
        const probs = softmax(logits);
        epochLoss -= Math.log(Math.max(probs[y[i]], 1e-12));
        for (let k = 0; k < K; k += 1) {
          const err = probs[k] - (y[i] === k ? 1 : 0);
          gB[k] += err;
          const g = gW[k];
          for (let j = 0; j < d; j += 1) g[j] += err * x[j];
        }
      }
      const scale = 1 / (end - start);
      step += 1;
      for (let k = 0; k < K; k += 1) {
        for (let j = 0; j < d; j += 1) {
          const grad = gW[k][j] * scale + l2 * W[k][j];
          mW[k][j] = b1 * mW[k][j] + (1 - b1) * grad;
          vW[k][j] = b2 * vW[k][j] + (1 - b2) * grad * grad;
          const mHat = mW[k][j] / (1 - Math.pow(b1, step));
          const vHat = vW[k][j] / (1 - Math.pow(b2, step));
          W[k][j] -= (lr * mHat) / (Math.sqrt(vHat) + eps);
        }
        const gradB = gB[k] * scale;
        mB[k] = b1 * mB[k] + (1 - b1) * gradB;
        vB[k] = b2 * vB[k] + (1 - b2) * gradB * gradB;
        const mHatB = mB[k] / (1 - Math.pow(b1, step));
        const vHatB = vB[k] / (1 - Math.pow(b2, step));
        b[k] -= (lr * mHatB) / (Math.sqrt(vHatB) + eps);
      }
    }
    const avg = epochLoss / n;
    curve.push(avg);
    if (log && (epoch % 5 === 0 || epoch === epochs - 1)) log(`epoch ${epoch + 1}/${epochs} train log loss ${avg.toFixed(5)}`);
  }
  return { W, b, curve };
}

export function predictSoftmax(model, x) {
  const logits = [0, 0, 0];
  for (let k = 0; k < 3; k += 1) {
    let z = model.b[k];
    const wk = model.W[k];
    for (let j = 0; j < x.length; j += 1) z += wk[j] * x[j];
    logits[k] = z;
  }
  return softmax(logits);
}

export function metrics(probs, y) {
  let logLoss = 0, brier = 0, correct = 0;
  for (let i = 0; i < y.length; i += 1) {
    const p = probs[i];
    logLoss -= Math.log(Math.max(p[y[i]], 1e-12));
    let b = 0;
    for (let k = 0; k < 3; k += 1) b += Math.pow(p[k] - (y[i] === k ? 1 : 0), 2);
    brier += b;
    let best = 0;
    for (let k = 1; k < 3; k += 1) if (p[k] > p[best]) best = k;
    if (best === y[i]) correct += 1;
  }
  const n = y.length;
  return { n, logLoss: logLoss / n, brier: brier / n, accuracy: correct / n };
}

/** Paired bootstrap CI for (log loss A − log loss B) over the same rows. */
export function pairedBootstrap(probsA, probsB, y, { iterations = 400, seed = 7 } = {}) {
  const n = y.length;
  let state = seed >>> 0;
  const rand = () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296;
  };
  const diffs = new Float64Array(n);
  for (let i = 0; i < n; i += 1) {
    const la = -Math.log(Math.max(probsA[i][y[i]], 1e-12));
    const lb = -Math.log(Math.max(probsB[i][y[i]], 1e-12));
    diffs[i] = la - lb;
  }
  let mean = 0;
  for (let i = 0; i < n; i += 1) mean += diffs[i];
  mean /= n;
  const means = [];
  for (let it = 0; it < iterations; it += 1) {
    let sum = 0;
    for (let i = 0; i < n; i += 1) sum += diffs[Math.floor(rand() * n)];
    means.push(sum / n);
  }
  means.sort((a, b) => a - b);
  return {
    mean,
    lo: means[Math.floor(0.025 * iterations)],
    hi: means[Math.floor(0.975 * iterations)],
    excludesZero: means[Math.floor(0.025 * iterations)] > 0 || means[Math.floor(0.975 * iterations)] < 0,
  };
}
