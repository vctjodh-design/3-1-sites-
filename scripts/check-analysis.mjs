/**
 * Grade the analysis card against the stored record.
 *
 * Usage: node scripts/check-analysis.mjs [from] [to]
 * Default: the last 45 days that hold finished matches.
 *
 * For every finished fixture on those dates it compares the card's prediction
 * with what happened: the result call, expected goals, and the four goal lines.
 * It also checks the ranking: the top 16 of each day against the rest.
 */
import { analysisCard, LINES } from '../lib/analysisModel.js';
import { getDb } from '../lib/storage.js';

const db = getDb();
const args = process.argv.slice(2);
let from = args[0];
let to = args[1];
if (!from || !to) {
  const span = db.prepare(`
    SELECT MAX(date) AS last, MIN(date) AS first FROM match_facts
    WHERE status = 'fin' AND ft_home IS NOT NULL AND extra_time = 0
  `).get();
  const end = new Date(`${span.last}T00:00:00Z`);
  const start = new Date(end.getTime() - 44 * 86400000);
  from = start.toISOString().slice(0, 10);
  to = span.last;
}
const dates = db.prepare(`
  SELECT DISTINCT m.date FROM matches m JOIN match_facts f ON f.match_key = m.key
  WHERE m.date BETWEEN ? AND ? AND f.status = 'fin' AND f.ft_home IS NOT NULL AND f.extra_time = 0
  ORDER BY m.date
`).all(from, to).map((r) => r.date);

const auc = (pairs) => {
  const s = pairs.slice().sort((a, b) => a.p - b.p);
  let pos = 0; let neg = 0; let sum = 0; let i = 0;
  while (i < s.length) {
    let j = i;
    while (j < s.length && s[j].p === s[i].p) j += 1;
    const n = j - i;
    const ps = s.slice(i, j).reduce((a, x) => a + x.y, 0);
    sum += ps * (neg + (n - ps) / 2);
    pos += ps; neg += n - ps;
    i = j;
  }
  return pos && neg ? sum / (pos * neg) : null;
};

const rows = [];
for (const date of dates) {
  const card = analysisCard(date);
  card.picks.forEach((pick, index) => {
    if (!pick.played) return;
    const fh = pick.played.home;
    const fa = pick.played.away;
    const total = fh + fa;
    rows.push({
      date,
      rank: index + 1,
      pick,
      actual: {
        outcome: fh > fa ? 'home' : fh === fa ? 'draw' : 'away',
        home: fh,
        away: fa,
        total,
        over15: total >= 2,
        over25: total >= 3,
        over35: total >= 4,
        btts: fh > 0 && fa > 0,
      },
    });
  });
}

if (!rows.length) {
  console.log(`No finished matches between ${from} and ${to}.`);
  process.exit(1);
}

console.log(`graded ${rows.length} matches on ${dates.length} dates (${dates[0]} to ${dates[dates.length - 1]})`);
console.log('');
const hit = rows.filter((r) => r.pick.pick === r.actual.outcome).length;
const topMean = rows.reduce((a, r) => a + r.pick.confidence, 0) / rows.length;
const logLoss = -rows.reduce((a, r) => a + Math.log(Math.max(1e-12, r.pick.result[r.actual.outcome])), 0) / rows.length;
const base = { home: 0, draw: 0, away: 0 };
for (const r of rows) base[r.actual.outcome] += 1 / rows.length;
const baseLogLoss = -Object.values(base).reduce((a, p) => a + (p ? p * Math.log(p) : 0), 0);
const brier = rows.reduce((a, r) => a + ['home', 'draw', 'away'].reduce((s, k) => s + (r.pick.result[k] - (r.actual.outcome === k ? 1 : 0)) ** 2, 0), 0) / rows.length;

console.log(`result      n ${rows.length}  accuracy ${(100 * hit / rows.length).toFixed(1)}%  topChanceMean ${(100 * topMean).toFixed(1)}%`);
console.log(`            logLoss ${logLoss.toFixed(4)}  baseLogLoss ${baseLogLoss.toFixed(4)}  skill ${(1 - logLoss / baseLogLoss).toFixed(3)}  brier ${brier.toFixed(4)}`);
console.log(`            actual home ${(100 * base.home).toFixed(1)}%  draw ${(100 * base.draw).toFixed(1)}%  away ${(100 * base.away).toFixed(1)}%`);

const mae = (side) => rows.reduce((a, r) => a + Math.abs(r.pick.goals[side] - r.actual[side]), 0) / rows.length;
const meanG = (fn) => rows.reduce((a, r) => a + fn(r), 0) / rows.length;
console.log('');
console.log(`goals       total MAE ${mae('total').toFixed(3)}  predicted ${meanG((r) => r.pick.goals.total).toFixed(2)}  actual ${meanG((r) => r.actual.total).toFixed(2)}`);
console.log(`            home  MAE ${mae('home').toFixed(3)}  predicted ${meanG((r) => r.pick.goals.home).toFixed(2)}  actual ${meanG((r) => r.actual.home).toFixed(2)}`);
console.log(`            away  MAE ${mae('away').toFixed(3)}  predicted ${meanG((r) => r.pick.goals.away).toFixed(2)}  actual ${meanG((r) => r.actual.away).toFixed(2)}`);

console.log('');
console.log('line        n      base   predicted    AUC   brierSkill');
for (const line of LINES) {
  const pairs = rows.map((r) => ({ y: r.actual[line.key] ? 1 : 0, p: r.pick.lines[line.key] }));
  const b = pairs.reduce((a, x) => a + x.y, 0) / pairs.length;
  const m = pairs.reduce((a, x) => a + x.p, 0) / pairs.length;
  const br = pairs.reduce((a, x) => a + (x.p - x.y) ** 2, 0) / pairs.length;
  const brBase = pairs.reduce((a, x) => a + (b - x.y) ** 2, 0) / pairs.length;
  console.log(
    line.key.padEnd(11),
    String(pairs.length).padStart(5),
    (b * 100).toFixed(1).padStart(7) + '%',
    (m * 100).toFixed(1).padStart(9) + '%',
    auc(pairs).toFixed(3).padStart(7),
    (1 - br / brBase).toFixed(3).padStart(10),
  );
}

console.log('');
console.log('Ranking check: top 16 of each day against the rest (result pick accuracy):');
const top = rows.filter((r) => r.rank <= 16);
const rest = rows.filter((r) => r.rank > 16);
const acc = (part) => (part.length ? part.filter((r) => r.pick.pick === r.actual.outcome).length / part.length : 0);
console.log(`  top16 ${(100 * acc(top)).toFixed(1)}% (n ${top.length})  rest ${(100 * acc(rest)).toFixed(1)}% (n ${rest.length})`);
const topMeanOnly = rows.filter((r) => r.pick.pick === r.actual.outcome);
console.log(`  top call was home ${(100 * rows.filter((r) => r.pick.pick === 'home').length / rows.length).toFixed(1)}% of calls; its hit rate ${(100 * topMeanOnly.filter((r) => r.pick.pick === 'home').length / Math.max(1, rows.filter((r) => r.pick.pick === 'home').length)).toFixed(1)}%`);
