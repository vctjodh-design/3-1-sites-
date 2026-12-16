// FOOTBALL DNA backtest.
//
// Publishes the two numbers that decide whether the system is worth anything:
// how often it commits to a conclusion, and how often those conclusions hold on
// matches that were never used to build or choose them.

import { buildDnaEngine, dnaSummary, investigate } from '../lib/dna.js';

const t0 = Date.now();
const e = buildDnaEngine();
const built = Date.now() - t0;

const summary = dnaSummary(e);
const splitAt = Math.floor(e.N * 0.8);

// Sample verdicts across the held-out fifth, to show what the user would see.
const sample = [];
for (let i = splitAt; i < e.N; i += Math.max(1, Math.floor((e.N - splitAt) / 6))) {
  const r = investigate(e, e.views[i].key);
  sample.push({
    key: r.key,
    date: r.key.slice(0, 10),
    status: r.verdict.status,
    headline: r.verdict.headline,
    projected: r.expectation.projectedTotal?.toFixed(2),
    reality: r.reality?.total ?? null,
  });
}

const out = {
  builtMs: built,
  corpus: {
    matches: e.N,
    from: e.views[0]?.key.slice(0, 10),
    to: e.views[e.N - 1]?.key.slice(0, 10),
    evaluationFrom: e.views[splitAt]?.key.slice(0, 10),
  },
  priors: e.priors,
  claims: e.rules.length,
  summary,
  sample,
};
console.log(JSON.stringify(out, null, 1));
