/**
 * One short-lived worker that plays a slice of off-screen matches.
 *
 * The pool hands it the two squads and the already-built pre-match context, so
 * no database work and no club resolution happens inside the worker beyond
 * what createMatch needs. Each result is only the final score: the batch runner
 * is measuring the engine, not watching it.
 */

import { parentPort, workerData } from 'node:worker_threads';
import { createMatch, runToFullTime, seededStream } from './liveMatch.js';
import { setPieceLambdas, drawSetPieces } from './simSetPieces.js';

const { home, away, availability, context, runs, seed = null, offset = 0 } = workerData || {};

try {
  const scores = [];
  // Corners and cards are drawn per replay from the same seeded number as the
  // match, so the totals in a split run are the ones a single process plays.
  const setPieces = setPieceLambdas(context);
  for (let i = 0; i < runs; i += 1) {
    const runSeed = seed ? seed + offset + i : null;
    const match = runToFullTime(createMatch({ home, away, availability, context, seed: runSeed }));
    const pieces = drawSetPieces(seededStream(runSeed), setPieces);
    scores.push([match.score.home, match.score.away, pieces.corners, pieces.cards]);
  }
  parentPort.postMessage({ scores });
} catch (error) {
  // A match that cannot be built (an incomplete squad, say) is reported with
  // the runs already finished so the caller can decide whether to fall back.
  parentPort.postMessage({ error: error.message, scores: [] });
}
