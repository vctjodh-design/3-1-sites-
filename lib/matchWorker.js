/**
 * One lane of a single-match sample run.
 *
 * The channel has already produced a goal expectation per side; this worker only
 * draws scorelines from it. Each draw is one sample, and every draw is tallied
 * into a score grid so the caller can report sampled counts beside the exact
 * mass they converge to.
 *
 * The draw is two table lookups: each side's inverse CDF is baked into a 65,536
 * entry ladder once, so a uniform picks a goal count without a search. The
 * generator is xorshift128 rather than a multiply-heavy hash because the whole
 * cost of a run is this loop.
 */
import { parentPort, workerData } from 'node:worker_threads';

const { lambdaHome, lambdaAway, budget, seed, deadline } = workerData;
const MAXG = 15;
const LADDER = 65536;

function ladder(lambda) {
  const c = new Float64Array(MAXG);
  let p = Math.exp(-lambda);
  let s = 0;
  for (let k = 0; k < MAXG; k++) {
    s += p;
    c[k] = s;
    p = (p * lambda) / (k + 1);
  }
  if (s > 0) for (let k = 0; k < MAXG; k++) c[k] /= s;

  const table = new Uint8Array(LADDER);
  let k = 0;
  for (let i = 0; i < LADDER; i++) {
    const u = i / LADDER;
    while (k < MAXG - 1 && u > c[k]) k++;
    table[i] = k;
  }
  return table;
}

const home = ladder(lambdaHome);
const away = ladder(lambdaAway);
const cells = new Float64Array(MAXG * MAXG);

let x = (seed ^ 0x9e3779b9) >>> 0;
let y = (Math.imul(seed, 2654435761) ^ 0x85ebca6b) >>> 0;
let z = (Math.imul(seed + 0x165667b1, 2246822519) ^ 0xc2b2ae35) >>> 0;
let w = (seed + 0x27d4eb2f) >>> 0;
if (!(x | y | z | w)) x = 1;

const next = () => {
  const t = x ^ (x << 11);
  x = y;
  y = z;
  z = w;
  w = (w ^ (w >>> 19)) ^ (t ^ (t >>> 8));
  return w >>> 0;
};

const CHUNK = 1 << 22;
let drawn = 0;
let last = Date.now();

try {
  while (drawn < budget) {
    const stop = Math.min(budget, drawn + CHUNK);
    for (; drawn < stop; drawn++) {
      const p = next();
      const q = next();
      cells[home[p >>> 16] * MAXG + away[q >>> 16]]++;
    }
    const now = Date.now();
    if (now - last > 180) {
      if (parentPort) parentPort.postMessage({ type: 'progress', samples: drawn, cells: Array.from(cells) });
      last = now;
    }
    if (now > deadline) break;
  }
  if (parentPort) parentPort.postMessage({ type: 'done', samples: drawn, cells: Array.from(cells) });
} catch (error) {
  if (parentPort) parentPort.postMessage({ type: 'error', message: String(error?.message || error) });
}
