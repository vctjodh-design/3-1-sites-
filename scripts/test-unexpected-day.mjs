/**
 * Test one finished matchday against the unexpected-outcome models.
 *
 * The models never see the results: lib/unexpectedPredict.js rebuilds every
 * fixture's features from matches dated strictly before the day, and the actual
 * outcome is compared only after each probability has been produced.
 *
 * An outcome counts as an unexpected hit when it actually happened and the model
 * had rated it between 1% and 30% — the band where unexpected outcomes live. The
 * strict column is the same count restricted to the model's own top pick in its
 * group, i.e. a selection with no hindsight. The market column shows how often
 * the margin-free price also sat in that band, so the model's count has
 * something to be judged against.
 *
 * Usage:
 *   node scripts/test-unexpected-day.mjs 2026-12-03        one day
 *   node scripts/test-unexpected-day.mjs 2026-12-03 7      seven calendar days
 */
import { boardForDate, modelArtifact } from '../lib/unexpectedPredict.js';
import { GROUPS } from '../lib/outcomeModel.js';

const LO = 0.01;
const HI = 0.3;
const MIN_HITS = 5;

const args = process.argv.slice(2);
const to = args[0] || new Date().toISOString().slice(0, 10);
const span = Math.max(1, Number(args[1] || 1));

function datesBack(from, n) {
  const out = [];
  const d = new Date(`${from}T00:00:00Z`);
  for (let i = 0; i < n; i += 1) {
    out.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() - 1);
  }
  return out;
}

const art = modelArtifact();
if (!art) {
  console.error('No models trained yet. Train them on the Unexpected outcomes tab.');
  process.exit(1);
}

const inBand = (p) => typeof p === 'number' && p >= LO && p <= HI;
const pct = (v) => (v === null || v === undefined ? '  —  ' : `${(v * 100).toFixed(1)}%`);

const tally = {};
for (const g of GROUPS) {
  for (const o of g.outcomes) {
    tally[o.id] = {
      group: g.id,
      label: o.short,
      happened: 0,
      band: 0,
      top: 0,
      topBand: 0,
      marketBand: 0,
      market: 0,
      beat: 0,
      beat5: 0,
      picks: [],
    };
  }
}

let finished = 0;
const perDay = [];

for (const date of datesBack(to, span)) {
  let board;
  try {
    board = boardForDate(date);
  } catch (error) {
    perDay.push({ date, error: error.message });
    continue;
  }
  const played = board.fixtures.filter((f) => f.played && f.actual);
  perDay.push({ date, finished: played.length, fixtures: board.count });
  finished += played.length;

  for (const f of played) {
    for (const gid of Object.keys(f.groups)) {
      const g = f.groups[gid];
      const truth = f.actual.groups[gid];
      if (!truth) continue;
      const row = g.outcomes.find((o) => o.id === truth);
      if (!row) continue;
      const t = tally[truth];
      t.happened += 1;

      const top = g.outcomes.reduce((a, o) => (o.p > a.p ? o : a), g.outcomes[0]);
      if (top.id === truth) t.top += 1;

      const marketP = g.market ? g.market[truth] : null;
      if (marketP !== null && marketP !== undefined) {
        t.market += 1;
        if (inBand(marketP)) t.marketBand += 1;
      }

      if (inBand(row.p)) {
        t.band += 1;
        if (top.id === truth) t.topBand += 1;
        if (marketP !== null && marketP !== undefined) {
          if (row.p > marketP) t.beat += 1;
          if (row.p - marketP >= 0.05) t.beat5 += 1;
        }
        if (t.picks.length < 8) {
          t.picks.push({
            date: f.date,
            match: `${f.home} v ${f.away}`,
            score: f.actual.score,
            p: row.p,
            market: marketP,
            top: top.id === truth,
          });
        }
      }
    }
  }
}

console.log(`[test] models trained ${art.generatedAt} (${art.split.testFrom} → ${art.split.testTo} held out)`);
console.log(`[test] window ${to} back ${span} day(s) · ${finished} finished matches read with pre-match features only`);
for (const d of perDay) {
  if (d.error) console.log(`  ${d.date}  ${d.error}`);
  else console.log(`  ${d.date}  ${d.finished} finished of ${d.fixtures} stored`);
}
console.log('');
const row2 = (a, b) => `${String(a).padStart(6)} ${String(b).padStart(6)}`;
console.log('model          group    happened  1–30%  above price  ≥5pt edge   top pick   market band   ≥5?');
for (const g of GROUPS) {
  for (const o of g.outcomes) {
    const t = tally[o.id];
    const ok = t.band >= MIN_HITS;
    console.log(
      `${o.short.padEnd(14)} ${t.group.padEnd(8)} ${String(t.happened).padStart(8)} ` +
        `${String(t.band).padStart(6)}  ${row2(t.beat, t.beat5)}   ${String(t.topBand).padStart(8)}   ` +
        `${String(t.marketBand).padStart(11)}   ${ok ? 'yes' : `no (${t.band})`}`
    );
  }
}

const reached = Object.values(tally).filter((t) => t.band >= MIN_HITS).length;
const strict = Object.values(tally).filter((t) => t.topBand >= MIN_HITS).length;
console.log('');
console.log(`[test] ${reached}/${Object.keys(tally).length} models reached ${MIN_HITS} in-band hits · ${strict}/${Object.keys(tally).length} reached it as the group's top pick`);

const shown = Object.entries(tally).filter(([, t]) => t.picks.length);
for (const [id, t] of shown) {
  console.log('');
  console.log(`${t.label} (${id}) — ${t.band} in-band hits`);
  for (const p of t.picks) {
    console.log(`  ${p.date}  ${p.match.padEnd(44)} ${p.score.padStart(5)}  model ${pct(p.p)}  price ${pct(p.market)}${p.top ? '  [top pick]' : ''}`);
  }
}

process.exit(finished ? 0 : 1);
