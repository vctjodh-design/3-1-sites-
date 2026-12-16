#!/usr/bin/env node
/**
 * Paired backtest for the causal engine.
 *
 * For every sampled stored match it asks the engine for the same read it serves
 * pre-match (rows dated strictly before kick-off), and records two distributions:
 *
 *   A  neutral   the venue/season base rates with every mechanism multiplier off
 *   B  script    the phase simulation with the mechanism multipliers on
 *
 * and the de-vigged closing line from the stored record. It then scores all
 * three with Brier and log-loss, overall and on the subsets where the causal
 * layer disagrees with its own base rates or with the market. That is the only
 * way to tell whether the mechanisms add information or only reshape a number
 * the base rates already produced.
 *
 *   node scripts/backtest-causal.mjs --limit 1200 --runs 1500
 *   node scripts/backtest-causal.mjs --from 2024-08-01 --to 2025-03-23 --limit 600
 */
import Database from 'better-sqlite3';
import { causalReadout } from '../lib/causal.js';

const args = process.argv.slice(2);
const arg = (name, fallback = null) => {
  const index = args.indexOf(`--${name}`);
  if (index === -1) return fallback;
  const value = args[index + 1];
  return value && !value.startsWith('--') ? value : true;
};
const limit = Number(arg('limit', 1200));
const runs = Number(arg('runs', 1500));
const from = arg('from', null);
const to = arg('to', null);
const verbose = arg('verbose', false) === true;

const db = new Database(process.env.HISTORY_SQLITE_FILE || 'data/history.sqlite', { readonly: true });
const where = ['home_score IS NOT NULL', 'away_score IS NOT NULL'];
const params = [];
if (from) { where.push('date >= ?'); params.push(String(from)); }
if (to) { where.push('date <= ?'); params.push(String(to)); }
const rows = db.prepare(`
  SELECT key, date, league, country, home, away, home_score, away_score, body
  FROM matches
  WHERE ${where.join(' AND ')}
  ORDER BY RANDOM()
  LIMIT ?
`).all(...params, limit);
db.close();

const outcomeIndex = (home, away) => (home > away ? 0 : home === away ? 1 : 2);
const clipped = (p) => Math.min(1 - 1e-9, Math.max(1e-9, p));
const brier = (p, y) => p.reduce((sum, value, index) => sum + (value - (index === y ? 1 : 0)) ** 2, 0);
const logLoss = (p, y) => -Math.log(clipped(p[y]));
const mean = (list) => (list.length ? list.reduce((a, b) => a + b, 0) / list.length : null);
const pct = (value) => (value === null ? '—' : (value * 100).toFixed(2));

const market = (body) => {
  const odds = Array.isArray(body?.odds) ? body.odds.map(Number) : null;
  if (!odds || odds.length !== 3 || odds.some((price) => !Number.isFinite(price) || price <= 1)) return null;
  const inverse = odds.map((price) => 1 / price);
  const total = inverse.reduce((a, b) => a + b, 0);
  return inverse.map((value) => value / total);
};

const records = [];
let failed = 0;
const started = Date.now();
for (const [index, row] of rows.entries()) {
  let body = {};
  try { body = JSON.parse(row.body || '{}'); } catch { body = {}; }
  const q = market(body);
  if (!q) continue;
  let readout;
  try {
    readout = causalReadout({
      home: row.home,
      away: row.away,
      date: row.date,
      league: row.league || '',
      country: row.country || '',
      runs,
      seedKey: row.key,
    });
  } catch (error) {
    failed += 1;
    if (verbose) console.error('FAIL', row.key, error.message);
    continue;
  }
  const script = readout?.script;
  const neutral = readout?.neutral;
  if (!script || !neutral) { failed += 1; continue; }
  const y = outcomeIndex(row.home_score, row.away_score);
  records.push({
    key: row.key,
    date: row.date,
    league: row.league,
    outcome: y,
    a: [neutral.p1, neutral.pX, neutral.p2],
    b: [script.p1, script.pX, script.p2],
    q,
  });
  if ((index + 1) % 100 === 0) {
    const rate = ((Date.now() - started) / (index + 1)).toFixed(0);
    console.log(`[backtest] ${index + 1}/${rows.length} · ${records.length} scored · ${rate} ms/match`);
  }
}

const score = (list, pick) => {
  const brierScores = list.map((record) => brier(pick(record), record.outcome));
  const logScores = list.map((record) => logLoss(pick(record), record.outcome));
  return { n: list.length, brier: mean(brierScores), logLoss: mean(logScores) };
};

const subset = (predicate) => records.filter(predicate);
const summary = {
  sampled: rows.length,
  scored: records.length,
  failed,
  runs,
  overall: {
    neutral: score(records, (record) => record.a),
    causal: score(records, (record) => record.b),
    market: score(records, (record) => record.q),
  },
  /** The causal layer moved its own home probability by at least 10 points. */
  causal_disagrees_with_base: {
    neutral: score(subset((record) => Math.abs(record.b[0] - record.a[0]) >= 0.10), (record) => record.a),
    causal: score(subset((record) => Math.abs(record.b[0] - record.a[0]) >= 0.10), (record) => record.b),
  },
  /** The engine's home probability is at least 10 points from the closing line. */
  engine_vs_market: {
    neutral: score(subset((record) => Math.abs(record.b[0] - record.q[0]) >= 0.10), (record) => record.a),
    causal: score(subset((record) => Math.abs(record.b[0] - record.q[0]) >= 0.10), (record) => record.b),
    market: score(subset((record) => Math.abs(record.b[0] - record.q[0]) >= 0.10), (record) => record.q),
  },
};

const line = (label, entry) => `${label.padEnd(26)} n=${String(entry.n).padStart(5)}  ${entry.n ? `brier ${entry.brier.toFixed(4)}  log-loss ${entry.logLoss.toFixed(4)}` : 'no fixtures in subset'}`;
console.log(`\nCausal engine backtest · ${summary.scored}/${summary.sampled} scored · ${failed} failed · ${runs} runs per fixture`);
console.log(`window ${from || 'first stored'} → ${to || 'last stored'} · ${((Date.now() - started) / 1000).toFixed(1)}s\n`);
console.log(line('neutral (multipliers off)', summary.overall.neutral));
console.log(line('causal (multipliers on)', summary.overall.causal));
console.log(line('closing line (de-vigged)', summary.overall.market));
const shifts = records.map((record) => Math.abs(record.b[0] - record.a[0])).sort((x, y) => x - y);
const quantile = (list, q) => (list.length ? list[Math.min(list.length - 1, Math.floor(q * list.length))] : null);
console.log(`\nHow far the multipliers move the home probability: mean ${pct(mean(shifts))} pp · median ${pct(quantile(shifts, 0.5))} pp · p90 ${pct(quantile(shifts, 0.9))} pp · max ${pct(shifts.at(-1) ?? null)} pp · share moved >= 5 pp ${pct(records.filter((record) => Math.abs(record.b[0] - record.a[0]) >= 0.05).length / (records.length || 1))}%`);
console.log('\nSubset: causal moved p1 by >= 10 pp against its base rates');
console.log(line('neutral', summary.causal_disagrees_with_base.neutral));
console.log(line('causal', summary.causal_disagrees_with_base.causal));
console.log('\nSubset: engine p1 at least 10 pp from the closing line');
console.log(line('neutral', summary.engine_vs_market.neutral));
console.log(line('causal', summary.engine_vs_market.causal));
console.log(line('market', summary.engine_vs_market.market));
console.log('\nHome-win calibration (causal), deciles of predicted probability:');
const bins = Array.from({ length: 10 }, () => []);
for (const record of records) bins[Math.min(9, Math.floor(record.b[0] * 10))].push(record);
for (const [index, bin] of bins.entries()) {
  if (!bin.length) continue;
  const predicted = mean(bin.map((record) => record.b[0]));
  const actual = mean(bin.map((record) => (record.outcome === 0 ? 1 : 0)));
  console.log(`${(index * 10).toString().padStart(3)}–${(index * 10 + 10).toString().padStart(3)}%  n=${String(bin.length).padStart(4)}  predicted ${pct(predicted)}%  actual ${pct(actual)}%`);
}
