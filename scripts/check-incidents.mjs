/**
 * Grade the incident card against the stored record.
 *
 * Usage: node scripts/check-incidents.mjs [from] [to]
 * Default: the last 45 days that hold finished matches.
 *
 * For every finished fixture on those dates it compares the card's chance with
 * what happened: 3+ goals, 4+ goals, a goal in both halves, 3+ in the second
 * half. It also checks the ranking: the top 16 of each day against the rest.
 */
import { incidentCard, INCIDENTS } from '../lib/incidentModel.js';
import { getDb } from '../lib/storage.js';

const db = getDb();
const args = process.argv.slice(2);
let from = args[0];
let to = args[1];
if (!from || !to) {
  const span = db.prepare(`
    SELECT MAX(date) AS last, MIN(date) AS first FROM match_facts
    WHERE status = 'fin' AND ht_home IS NOT NULL AND extra_time = 0
  `).get();
  const end = new Date(`${span.last}T00:00:00Z`);
  const start = new Date(end.getTime() - 44 * 86400000);
  from = start.toISOString().slice(0, 10);
  to = span.last;
}
const dates = db.prepare(`
  SELECT DISTINCT m.date FROM matches m JOIN match_facts f ON f.match_key = m.key
  WHERE m.date BETWEEN ? AND ? AND f.status = 'fin' AND f.ht_home IS NOT NULL AND f.extra_time = 0
  ORDER BY m.date
`).all(from, to).map((r) => r.date);

const actualOf = (played) => {
  const ft = played.home + played.away;
  const ht = played.htHome + played.htAway;
  return {
    goals3: ft >= 3,
    goals4: ft >= 4,
    bothHalves: ht > 0 && ft - ht > 0,
    second3: ft - ht >= 3,
  };
};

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
  const card = incidentCard(date, { limit: 100000 });
  card.picks.forEach((pick, index) => {
    if (!pick.played || pick.played.htHome === null || pick.played.htAway === null) return;
    rows.push({ date, rank: index + 1, chances: pick.chances, actual: actualOf(pick.played) });
  });
}

if (!rows.length) {
  console.log(`No finished matches with a half-time score between ${from} and ${to}.`);
  process.exit(1);
}

console.log(`graded ${rows.length} matches on ${dates.length} dates (${dates[0]} to ${dates[dates.length - 1]})`);
console.log('');
console.log('incident      n      base   predicted    AUC   brierSkill');
for (const inc of INCIDENTS) {
  const pairs = rows.map((r) => ({ y: r.actual[inc.key] ? 1 : 0, p: r.chances[inc.key] }));
  const base = pairs.reduce((a, x) => a + x.y, 0) / pairs.length;
  const mean = pairs.reduce((a, x) => a + x.p, 0) / pairs.length;
  const brier = pairs.reduce((a, x) => a + (x.p - x.y) ** 2, 0) / pairs.length;
  const brierBase = pairs.reduce((a, x) => a + (base - x.y) ** 2, 0) / pairs.length;
  console.log(
    inc.key.padEnd(12),
    String(pairs.length).padStart(5),
    (base * 100).toFixed(1).padStart(7) + '%',
    (mean * 100).toFixed(1).padStart(9) + '%',
    auc(pairs).toFixed(3).padStart(7),
    (1 - brier / brierBase).toFixed(3).padStart(10),
  );
}

console.log('');
console.log('By chance group (quintiles of the incident chance):');
for (const inc of INCIDENTS) {
  const sorted = rows.slice().sort((a, b) => a.chances[inc.key] - b.chances[inc.key]);
  const size = Math.ceil(sorted.length / 5);
  const bins = [];
  for (let i = 0; i < 5; i += 1) {
    const part = sorted.slice(i * size, (i + 1) * size);
    if (!part.length) continue;
    const lo = part[0].chances[inc.key];
    const hi = part[part.length - 1].chances[inc.key];
    const hit = part.filter((r) => r.actual[inc.key]).length / part.length;
    bins.push(`${Math.round(lo * 100)}-${Math.round(hi * 100)}%: ${Math.round(hit * 100)}%`);
  }
  console.log(`  ${inc.key.padEnd(11)} ${bins.join(' | ')}`);
}

console.log('');
console.log('Ranking check: top 16 of each day against the rest (actual rate):');
const top = rows.filter((r) => r.rank <= 16);
const rest = rows.filter((r) => r.rank > 16);
for (const inc of INCIDENTS) {
  const t = top.filter((r) => r.actual[inc.key]).length / Math.max(1, top.length);
  const o = rest.filter((r) => r.actual[inc.key]).length / Math.max(1, rest.length);
  const lift = o ? t / o : null;
  console.log(`  ${inc.key.padEnd(11)} top16 ${(t * 100).toFixed(1)}% (n ${top.length})  rest ${(o * 100).toFixed(1)}% (n ${rest.length})  lift ${lift ? lift.toFixed(2) + 'x' : '-'}`);
}
