#!/usr/bin/env node
/**
 * Divide the stored matches by scoreline, and inside each scoreline by the
 * reasons the database says decided them.
 *
 * The grouping itself lives in lib/scorelines.js, so the app's DNA tab and this
 * report always read the same counts. This file only prints them.
 *
 *   node scripts/scoreline-mechanisms.mjs [--top=12] [--min=60]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scorelineReportData } from '../lib/scorelines.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(__dirname, '..');

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const hit = args.find((a) => a.startsWith(`--${name}=`));
  return hit ? Number(hit.split('=')[1]) : fallback;
};
const TOP_SCORELINES = flag('top', 12);
const MIN_MATCHES = flag('min', 60);

const data = scorelineReportData();
const { matches, withMechanisms: total, tagRows: mechanismRows } = data.totals;
const scorelines = data.scorelines;
const reasons = data.reasons;

const pct = (value) => Math.round(value * 1000) / 10;
const signed = (value) => `${value >= 0 ? '+' : ''}${Number(value).toFixed(1)}`;

const payload = { ...data, source: 'data/history.sqlite' };
fs.mkdirSync(path.join(root, 'artifacts'), { recursive: true });
fs.writeFileSync(path.join(root, 'artifacts', 'scoreline-mechanisms.json'), JSON.stringify(payload));

const lines = [];
lines.push(`# Matches divided by scoreline, then by the reason they were decided`);
lines.push('');
lines.push(`${total.toLocaleString()} of ${matches.toLocaleString()} stored matches carry at least one mechanism tag (${mechanismRows.toLocaleString()} tag rows). Six mechanisms are stored from both ends of one event (a bench goal and the goal conceded to that bench, a comeback and the lead given up); the two sides of each are merged into one reason, named after what the acting side did. A reason's **lift** is how much more often it appears in that scoreline than across every match: 1.0 is exactly as common, 2.0 twice as common.`);
lines.push('');
for (const line of scorelines.slice(0, TOP_SCORELINES)) {
  const strongest = line.reasons.filter((reason) => reason.matches >= Math.max(10, Math.round(line.matches * 0.05))).slice(0, 5);
  lines.push(`## ${line.score} — ${line.matches.toLocaleString()} matches`);
  lines.push('');
  lines.push('| deciding reason | matches | share of this score | lift | carried by |');
  lines.push('| --- | ---: | ---: | ---: | --- |');
  for (const reason of strongest) {
    const sides = [reason.home ? `home ${pct(reason.home / line.matches)}%` : null, reason.away ? `away ${pct(reason.away / line.matches)}%` : null, reason.both ? `both ${pct(reason.both / line.matches)}%` : null].filter(Boolean).join(' · ');
    lines.push(`| ${reason.tag} | ${reason.matches.toLocaleString()} | ${pct(reason.share)}% | ${signed(reason.lift)} | ${sides} |`);
  }
  const dominant = line.dominant.slice(0, 3).map((entry) => `${entry.tag} ${pct(entry.share)}%`).join(' · ');
  lines.push('');
  lines.push(`Strongest single reason per match: ${dominant || 'none'}.`);
  const signature = line.signatures[0];
  if (signature) {
    lines.push('');
    lines.push(signature.signature === 'no distinctive reason'
      ? `Most often nothing beyond the ordinary was recorded: ${signature.count.toLocaleString()} matches (${pct(signature.share)}%) had no decisive reason at all, e.g. ${signature.example}.`
      : `Most common combination (${signature.count.toLocaleString()} matches, ${pct(signature.share)}%): ${signature.signature.split(' + ').join(' + ')}, e.g. ${signature.example}.`);
  }
  lines.push('');
}
fs.writeFileSync(path.join(root, 'artifacts', 'scoreline-mechanisms.md'), `${lines.join('\n')}\n`);

console.log(`matches ${matches.toLocaleString()} · with mechanisms ${total.toLocaleString()} · tag rows ${mechanismRows.toLocaleString()}`);
console.log(`\nscoreline            n     top reasons (lift vs every match)`);
for (const line of scorelines.slice(0, TOP_SCORELINES)) {
  const top = line.reasons.filter((reason) => reason.matches >= Math.max(10, Math.round(line.matches * 0.05))).slice(0, 3)
    .map((reason) => `${reason.tag} ×${Number(reason.lift).toFixed(1)}`).join(', ');
  console.log(`  ${line.score.padEnd(6)} ${String(line.matches).padStart(6)}   ${top}`);
}
console.log(`\nmost scoreline-specific reasons (lift, min ${MIN_MATCHES} matches in the scoreline):`);
const specific = reasons
  .flatMap((view) => view.scorelines.map((entry) => ({ tag: view.tag, ...entry })))
  .filter((entry) => entry.matches >= MIN_MATCHES)
  .sort((a, b) => b.lift - a.lift)
  .slice(0, 12);
for (const entry of specific) {
  console.log(`  ${entry.tag.padEnd(30)} ${entry.score.padEnd(5)} ${String(entry.matches).padStart(5)} matches · ${pct(entry.shareOfReason)}% of that reason · lift ×${Number(entry.lift).toFixed(2)}`);
}
console.log(`\nwrote artifacts/scoreline-mechanisms.json and artifacts/scoreline-mechanisms.md`);
