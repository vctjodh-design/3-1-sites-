// Measures where /api/match spends its time for one fixture.
// Usage: node scripts/time-match.mjs <matchUrl> [statshubId]
import { getMatchDetails, getPrematchOdds, parseMatchUrl } from '../lib/match.js';
import { getStatshubMatch } from '../lib/statshub.js';
import { getSoccerwayMatch } from '../lib/soccerway.js';

const url = process.argv[2];
const sh = Number(process.argv[3] || 0);
if (!url) {
  console.error('usage: node scripts/time-match.mjs <matchUrl> [statshubId]');
  process.exit(2);
}

const started = Date.now();
const timings = [];
const time = (label, promise) => {
  const t0 = Date.now();
  return Promise.resolve(promise)
    .then((value) => {
      timings.push({ label, ms: Date.now() - t0, ok: Boolean(value) });
      return value;
    })
    .catch((error) => {
      timings.push({ label, ms: Date.now() - t0, ok: false, error: error.message });
      return null;
    });
};

const soccerwayId = parseMatchUrl(url)?.id || null;
const [betexplorer, statshub, prematch, soccerway] = await Promise.all([
  time('betexplorer', getMatchDetails(url, '1x2')),
  time('statshub', sh > 0 ? getStatshubMatch(sh) : null),
  time('prematch', getPrematchOdds(url)),
  time('soccerway', soccerwayId ? getSoccerwayMatch(soccerwayId) : null),
]);

console.log(JSON.stringify({
  url,
  totalMs: Date.now() - started,
  timings: timings.sort((a, b) => b.ms - a.ms),
  has: {
    betexplorer: Boolean(betexplorer),
    statshub: Boolean(statshub),
    prematch: Boolean(prematch),
    soccerway: Boolean(soccerway),
  },
}, null, 2));
