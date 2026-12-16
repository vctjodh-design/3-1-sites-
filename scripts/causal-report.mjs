#!/usr/bin/env node
/**
 * Print the causal engine's read for one fixture, from stored rows only.
 *
 *   node scripts/causal-report.mjs --key "2026-11-27|https://..."
 *   node scripts/causal-report.mjs --home "Sao Paulo" --away Remo --date 2026-11-27
 *
 * With --key the post-match review is printed (mechanism tags and the stored
 * halves beside the pre-kickoff expectation). Without it, the pre-match read is
 * printed for the named fixture: shrunk form, exposure edges, mechanism priors
 * and the phase script.
 */
import { causalReadout, reviewMatch } from '../lib/causal.js';

const args = process.argv.slice(2);
const read = (name) => {
  const index = args.indexOf(`--${name}`);
  return index === -1 ? null : args[index + 1] || null;
};

const pct = (value) => (Number.isFinite(Number(value)) ? `${(Number(value) * 100).toFixed(1)}%` : '—');

const key = read('key');
if (key) {
  const review = reviewMatch(key, { runs: Number(read('runs')) || 2500 });
  if (!review) {
    console.error('match not found');
    process.exit(1);
  }
  const pre = review.pre_match;
  console.log(`\n${review.match.home} ${review.actual.score.home}–${review.actual.score.away} ${review.match.away} · ${review.match.date} · ${review.match.league || ''}`);
  console.log(`pre-kickoff causal read: 1 ${pct(pre.p1)} · X ${pct(pre.pX)} · 2 ${pct(pre.p2)}`);
  if (pre.neutral) console.log(`same model, mechanisms off: 1 ${pct(pre.neutral.p1)} · X ${pct(pre.neutral.pX)} · 2 ${pct(pre.neutral.p2)}`);
  if (pre.effect) console.log(`mechanism effect: 1 ${(pre.effect.p1 * 100).toFixed(1)} pp · X ${(pre.effect.pX * 100).toFixed(1)} · 2 ${(pre.effect.p2 * 100).toFixed(1)}`);
  console.log(`stored halves: xG ${review.actual.xg_first.home ?? '—'}–${review.actual.xg_first.away ?? '—'} first half, ${review.actual.xg_second.home ?? '—'}–${review.actual.xg_second.away ?? '—'} second half`);
  console.log('\nmechanism tags:');
  for (const row of review.mechanisms) {
    console.log(`  [${row.side}] ${row.tag} (weight ${row.weight}, confidence ${row.confidence})`);
    if (row.narrative) console.log(`      ${row.narrative}`);
    for (const line of row.evidence || []) console.log(`      · ${line}`);
  }
  process.exit(0);
}

const home = read('home');
const away = read('away');
const date = read('date');
if (!home || !away || !date) {
  console.error('usage: node scripts/causal-report.mjs --key <match key>\n   or: node scripts/causal-report.mjs --home <team> --away <team> --date YYYY-MM-DD [--league <name>] [--runs 2500]');
  process.exit(1);
}

const readout = causalReadout({
  home,
  away,
  date,
  league: read('league') || '',
  country: read('country') || '',
  runs: Number(read('runs')) || 2500,
});
const script = readout.script;
console.log(`\n${home} vs ${away} · ${date} · ${readout.fixture.league || 'unknown league'}`);
console.log(`base scoring rates: ${readout.lambdas?.home ?? '—'} – ${readout.lambdas?.away ?? '—'} (baseline ${readout.baseline?.home ?? '—'}/${readout.baseline?.away ?? '—'} from ${readout.baseline?.matches ?? 0} stored matches)`);
if (script) {
  console.log(`causal read: 1 ${pct(script.p1)} · X ${pct(script.pX)} · 2 ${pct(script.p2)} · over 2.5 ${pct(script.over25)} · BTTS ${pct(script.btts)}`);
  if (readout.neutral) console.log(`mechanisms off: 1 ${pct(readout.neutral.p1)} · X ${pct(readout.neutral.pX)} · 2 ${pct(readout.neutral.p2)}`);
  if (readout.effect) console.log(`effect: 1 ${(readout.effect.p1 * 100).toFixed(1)} pp · X ${(readout.effect.pX * 100).toFixed(1)} · 2 ${(readout.effect.p2 * 100).toFixed(1)} · goals ${readout.effect.expected_goals}`);
  console.log('\nphase script:');
  for (const phase of readout.phase_script) {
    console.log(`  ${phase.label}: ${phase.lambda_home} – ${phase.lambda_away}`);
    console.log(`      ${phase.read}`);
    for (const line of phase.evidence) console.log(`      · ${line}`);
  }
}
console.log('\nedges:');
for (const edge of readout.edges.sort((a, b) => b.weight - a.weight)) {
  console.log(`  [${edge.kind}] ${edge.label} → ${edge.raises} · weight ${edge.weight}`);
  for (const line of edge.evidence) console.log(`      · ${line}`);
}
for (const side of ['home', 'away']) {
  const form = readout.form[side];
  const profile = readout.mechanisms[side];
  console.log(`\n${form.team} form: raw ${form.raw.ppg} PPG (${form.raw.record}, ${form.matches} matches) → shrunk ${form.shrunk.ppg} · reliability ${form.reliability}`);
  console.log(`  availability: ${readout.availability[side].asOf ?? 'none'}${readout.availability[side].ageDays !== null ? ` (${readout.availability[side].ageDays}d old)` : ''} · ${readout.availability[side].counts.out ?? 0} out`);
  const tags = Object.values(profile.tags || {});
  console.log(`  mechanisms: ${profile.matches} match(es) with tags${tags.length ? ` · ${tags.map((tag) => `${tag.tag} ${tag.count}`).join(', ')}` : ' — none stored yet'}`);
}
if (readout.gaps.length) console.log(`\ngaps:\n  ${readout.gaps.join('\n  ')}`);
