// Mirrors the Build-your-own-list picker on the server payload, so the last-7
// filter and the tiered ranking can be checked without a browser.
import { boardForDate, prepareLiveForm } from '../lib/unexpectedPredict.js';

const date = process.argv[2] || '2026-12-07';
const floor = Number(process.argv[3] || 0.6);
const limit = Number(process.argv[4] || 10);
// The site's windows first, exactly as the board route does it: cached copies
// are reused, so a second run of this check needs no network.
const live = process.argv.includes('--no-live') ? null : await prepareLiveForm(date).catch((error) => ({ error: error.message }));
const board = boardForDate(date);
const MARKETS = [
  { id: 'home_win', group: 'result', label: 'Home win' },
  { id: 'draw', group: 'result', label: 'Draw' },
  { id: 'away_win', group: 'result', label: 'Away win' },
  { id: 'over25', group: 'goals', label: 'Over 2.5' },
  { id: 'under25', group: 'goals', label: 'Under 2.5' },
  { id: 'btts_yes', group: 'btts', label: 'BTTS yes' },
  { id: 'btts_no', group: 'btts', label: 'BTTS no' },
  { id: 'goal_1_21', group: 'timing', label: 'Goal 1–21' },
  { id: 'goal_22_90', group: 'timing', label: 'Goal 22–90' },
  { id: 'no_goal', group: 'timing', label: 'No goal' },
  { id: 'first_home', side: 'firstGoal', key: 'home', label: 'Home first' },
  { id: 'first_away', side: 'firstGoal', key: 'away', label: 'Away first' },
  { id: 'corner_over', side: 'corners', key: 'over', label: 'Over 9.5 corners' },
  { id: 'corner_under', side: 'corners', key: 'under', label: 'Under 9.5 corners' },
  { id: 'dc_home', side: 'doubleChance', key: 'home', label: '1X' },
  { id: 'dc_away', side: 'doubleChance', key: 'away', label: 'X2' },
  { id: 'dc_none', side: 'doubleChance', key: 'none', label: '12' },
  { id: 'half_first', side: 'halves', key: 'first', label: '1st half higher' },
  { id: 'half_second', side: 'halves', key: 'second', label: '2nd half higher' },
  { id: 'half_level', side: 'halves', key: 'level', label: 'Halves level' },
  { id: 'ht_over15', side: 'halves', key: 'over15', label: 'HT over 1.5' },
  { id: 'ht_under15', side: 'halves', key: 'under15', label: 'HT under 1.5' },
  { id: 'range_0', side: 'ranges', key: 'r0', label: '0 goals' },
  { id: 'range_1_2', side: 'ranges', key: 'r1_2', label: '1–2 goals' },
  { id: 'range_1_3', side: 'ranges', key: 'r1_3', label: '1–3 goals' },
  { id: 'range_2_4', side: 'ranges', key: 'r2_4', label: '2–4 goals' },
  { id: 'range_3_5', side: 'ranges', key: 'r3_5', label: '3–5 goals' },
  { id: 'range_4_6', side: 'ranges', key: 'r4_6', label: '4–6 goals' },
];

function read(f, m) {
  if (m.side) {
    const src = f[m.side];
    const p = src ? src[m.key] : null;
    return Number.isFinite(p) ? { p } : null;
  }
  const g = f.groups && f.groups[m.group];
  if (!g) return null;
  const o = (g.outcomes || []).find((x) => x.id === m.id);
  return o && Number.isFinite(o.p) ? { p: o.p } : null;
}

const picks = [];
const held = [];
let notOffered = 0;
for (const f of board.fixtures) {
  let best = null;
  for (const m of MARKETS) {
    const r = read(f, m);
    if (!r || r.p < floor) continue;
    const c = f.formChecks && f.formChecks[m.id];
    if (c && c.checkable === false) {
      notOffered += 1;
      continue;
    }
    const tier = c && c.ok === false ? 2 : c && c.ok === true ? 0 : 1;
    if (tier === 2) {
      held.push({ f, m, p: r.p, why: c.why });
      continue;
    }
    if (!best || tier < best.tier || (tier === best.tier && r.p > best.p)) best = { f, m, p: r.p, tier, c };
  }
  if (best) picks.push(best);
}
picks.sort((a, b) => a.tier - b.tier || b.p - a.p);
held.sort((a, b) => b.p - a.p);

const clean = picks.filter((p) => p.tier === 0).length;
console.log(`date ${date} floor ${Math.round(floor * 100)}% limit ${limit}`);
if (live) console.log(`site windows: resolved ${live.resolved || 0} · unmatched ${(live.unmatched || []).length} · teams fetched ${live.teams || 0}${live.error ? ` · failed: ${live.error}` : ''}`);
console.log(`eligible ${picks.length} · clean ${clean} · not checkable ${picks.length - clean} · held-back reads ${held.length} on ${new Set(held.map((h) => h.f.key)).size} fixtures · not offered ${notOffered}`);
console.log('--- list');
for (const p of picks.slice(0, limit)) {
  const why = p.c && p.c.why ? (p.c.why.startsWith('not checked') ? p.c.why : `not checked: ${p.c.why}`) : 'not checked';
  console.log(`${(p.p * 100).toFixed(0)}% ${p.m.label.padEnd(18)} ${p.f.home} v ${p.f.away} · ${p.tier === 0 ? `last 7 clear (${p.c.checked})` : why}`);
}
console.log('--- held back');
for (const h of held.slice(0, 8)) console.log(`${(h.p * 100).toFixed(0)}% ${h.m.label.padEnd(18)} ${h.f.home} v ${h.f.away} · ${h.why}`);

// Contract: no listed pick may carry a failed verdict, and every fixture has
// a verdict for every picker market.
let bad = 0;
for (const p of picks) if (p.c && p.c.ok === false) bad += 1;
for (const f of board.fixtures) {
  for (const m of MARKETS) {
    const c = f.formChecks && f.formChecks[m.id];
    if (!c) bad += 1;
    else if (c.ok === false && !c.why) bad += 1;
  }
}
console.log(`contract failures: ${bad}`);
process.exit(bad ? 1 : 0);
