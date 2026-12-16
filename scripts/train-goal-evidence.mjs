/**
 * Build the goal evidence file.
 *
 * The run reads the stored record once and measures, for every condition this
 * project can check before kick-off and at half-time, how often the match then
 * finished 0-0, scored 2+ after the break, scored 3+ after the break, or had its
 * second half as the highest-scoring half. It also counts how often each
 * condition was present in a 3+ second-half match, which is the necessity test:
 * a condition at 100% would be a true necessary cause.
 *
 * Usage: npm run model:train:evidence
 */
import { getDb } from '../lib/storage.js';
import { buildEvidence, saveEvidence } from '../lib/goalEvidence.js';

const started = Date.now();
const db = getDb();
const evidence = buildEvidence(db);
saveEvidence(evidence);

const pct = (v) => `${(Number(v) * 100).toFixed(1)}%`;
console.log(`read ${evidence.matches.toLocaleString()} matches with a half-time score (${evidence.from} to ${evidence.to})`);
console.log(
  `base  0-0 ${pct(evidence.base.zero)}  2H 2+ ${pct(evidence.base.s2)}  ` +
    `2H 3+ ${pct(evidence.base.s3)}  2H highest ${pct(evidence.base.hi2)}`,
);
console.log('');
console.log('league second-half rate');
for (const bucket of evidence.buckets) {
  console.log(
    `  ${bucket.label.padEnd(24)} n ${String(bucket.n).padStart(6)}  ` +
      `0-0 ${pct(bucket.zero)}  2H2+ ${pct(bucket.s2)}  2H3+ ${pct(bucket.s3)}  ` +
      `2H highest ${pct(bucket.hi2)}`,
  );
}
console.log('');
console.log('conditions (before kick-off, then at the break)');
for (const c of evidence.conditions) {
  console.log(
    `  ${c.kind.padEnd(6)} ${c.label.padEnd(56)} n ${String(c.n).padStart(6)}  ` +
      `0-0 ${pct(c.zero)}  2H2+ ${pct(c.s2)}  2H3+ ${pct(c.s3)}  ` +
      `necessity ${pct(c.necessity)}`,
  );
}
console.log('');
console.log('half-time state');
for (const h of evidence.halfTime) {
  const label = h.ht === 3 ? '3+' : String(h.ht);
  console.log(
    `  HT ${label.padEnd(3)} n ${String(h.n).padStart(6)}  ` +
      `0-0 ${pct(h.zero)}  2H2+ ${pct(h.s2)}  2H3+ ${pct(h.s3)}  ` +
      `2H highest ${pct(h.hi2)}`,
  );
}
console.log('');
console.log(`wrote data/goal-evidence.json in ${((Date.now() - started) / 1000).toFixed(1)}s`);
