/**
 * One lane of the reality simulation. A worker owns its own copy of the path and
 * runs its own flow through the channel; the server takes the lane that leaves
 * the strongest reproduction behind. Nothing is shared, so a lane cannot race
 * another one into a worse answer.
 */
import { parentPort, workerData } from 'node:worker_threads';
import { searchSlice } from './simulation.js';

const { corpus, weights, seed, budget, target, window, deadline } = workerData;

const last = { samples: 0 };
try {
  const out = searchSlice(corpus, weights, {
    seed,
    budget,
    target,
    window,
    deadline,
    shouldStop: () => {
      // The parent sets stopped on the shared flag by terminating the worker, so
      // the local check only has to keep the lane honest about wall clock.
      return Date.now() > deadline;
    },
    onProgress: ({ samples, best, weights: w }) => {
      if (parentPort) parentPort.postMessage({ type: 'progress', samples, best, weights: w });
      last.samples = samples;
    },
  });
  if (parentPort) parentPort.postMessage({ type: 'done', ...out });
} catch (error) {
  if (parentPort) parentPort.postMessage({ type: 'error', message: String(error?.message || error) });
}
