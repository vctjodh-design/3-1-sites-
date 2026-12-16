/**
 * Play many simulations at once.
 *
 * One simulated match costs about a second of CPU, so replaying a fixture forty
 * times in a row would take most of a minute. The pool splits the runs across
 * the cores the machine has (leaving one for the server), keeps every score
 * that came back, and falls back to playing in-process if a worker cannot be
 * started. Nothing here decides how many runs happen — that is simSelect.js.
 */

import os from 'node:os';
import { Worker } from 'node:worker_threads';
import { createMatch, runToFullTime, seededStream } from './liveMatch.js';
import { setPieceLambdas, drawSetPieces } from './simSetPieces.js';

const WORKER_URL = new URL('./simWorker.js', import.meta.url);
const MAX_WORKERS = 3;

function cores() {
  try {
    if (typeof os.availableParallelism === 'function') return os.availableParallelism();
  } catch {
    /* fall through to the os.cpus() count */
  }
  return os.cpus()?.length || 2;
}

/** How many workers one request may use. */
export function poolSize(wanted) {
  const forced = Number(process.env.SIM_POOL);
  const base = Number.isFinite(forced) && forced > 0 ? forced : cores() - 1;
  return Math.max(1, Math.min(MAX_WORKERS, Math.round(base), Math.max(1, wanted || 1)));
}

function playInline({ home, away, availability, context, runs, seed = null, offset = 0 }) {
  const scores = [];
  // Same lambdas and the same per-replay seed as the worker, so the fallback
  // path replays the worker's match, corners and cards included.
  const setPieces = setPieceLambdas(context);
  for (let i = 0; i < runs; i += 1) {
    const runSeed = seed ? seed + offset + i : null;
    const match = runToFullTime(
      createMatch({
        home,
        away,
        availability,
        context,
        // One stream per replay, numbered from the batch offset, so a worker
        // and the in-process fallback produce the same matches.
        seed: runSeed,
      }),
    );
    const pieces = drawSetPieces(seededStream(runSeed), setPieces);
    scores.push([match.score.home, match.score.away, pieces.corners, pieces.cards]);
  }
  return scores;
}

function playInWorker({ home, away, availability, context, runs, seed = null, offset = 0 }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let worker;
    const finish = (value, error) => {
      if (settled) return;
      settled = true;
      try {
        worker?.terminate();
      } catch {
        /* already exiting */
      }
      if (error) reject(error);
      else resolve(value);
    };
    try {
      worker = new Worker(WORKER_URL, {
        workerData: { home, away, availability, context, runs, seed, offset },
      });
    } catch (error) {
      finish(null, error);
      return;
    }
    worker.once('message', (message) => {
      if (message?.error) finish(null, new Error(message.error));
      else finish(message?.scores || []);
    });
    worker.once('error', (error) => finish(null, error));
    worker.once('exit', (code) => {
      if (!settled) finish(null, new Error(`simulation worker exited (${code}) before returning a score`));
    });
  });
}

/**
 * Play `runs` matches of the same fixture and return every final score.
 * Workers are only worth starting for a handful of runs; a single replay is
 * faster in-process, and the in-process path is also the safety net.
 */
export async function playRuns({
  home,
  away,
  availability = {},
  context = null,
  runs,
  seed = null,
  offset = 0,
}) {
  const count = Math.max(0, Math.round(Number(runs) || 0));
  if (!count) return [];
  const size = count >= 4 ? poolSize(count) : 1;
  if (size <= 1) return playInline({ home, away, availability, context, runs: count, seed, offset });

  const per = Math.ceil(count / size);
  const shares = [];
  for (let left = count; left > 0; left -= per) shares.push(Math.min(per, left));

  let next = offset;
  const calls = shares.map((share) => {
    const call = playInWorker({ home, away, availability, context, runs: share, seed, offset: next });
    next += share;
    return call;
  });
  const batches = await Promise.allSettled(calls);
  const scores = [];
  let failed = null;
  for (const batch of batches) {
    if (batch.status === 'fulfilled') scores.push(...batch.value);
    else failed = failed || batch.reason;
  }
  if (scores.length >= count) return scores.slice(0, count);
  if (failed && scores.length === 0) {
    // A worker that could not run at all: play the whole batch where the caller
    // already is, instead of failing a request the server can still answer.
    return playInline({ home, away, availability, context, runs: count, seed, offset });
  }
  // Some workers died mid-batch; finish the missing runs in-process.
  const missing = count - scores.length;
  scores.push(...playInline({ home, away, availability, context, runs: missing, seed, offset: offset + scores.length }));
  return scores.slice(0, count);
}
