/**
 * Screen candidate signals for "3+ goals in the second half".
 *
 * One chronological pass over every stored match that has a half-time score.
 * Before a date is read, the state holds only earlier dates, so no feature sees
 * its own match or a match played the same day.
 *
 * Prints the base rate and, for each signal, the hit rate in its lowest and
 * highest fifth. A signal only earns a place in the model when the two ends
 * separate by a useful margin.
 *
 * Usage: node scripts/screen-second-half.mjs
 */
import { getDb } from '../lib/storage.js';

const db = getDb();
const rows = db
  .prepare(
    `SELECT m.key, m.date, m.league, m.country, m.home, m.away,
            m.home_score AS hs, m.away_score AS as_, f.ht_home AS th, f.ht_away AS ta,
            mf.home_rest_days AS hr, mf.away_rest_days AS ar,
            mf.home_pos AS hp, mf.away_pos AS ap,
            mf.home_form_pts AS hf, mf.away_form_pts AS af
       FROM matches m
       JOIN match_facts f ON f.match_key = m.key
       LEFT JOIN match_features mf ON mf.key = m.key
      WHERE m.home_score IS NOT NULL AND m.away_score IS NOT NULL
        AND f.ht_home IS NOT NULL AND f.ht_away IS NOT NULL
      ORDER BY m.date, m.key`,
  )
  .all();

const team = new Map();
const league = new Map();

function teamState(name) {
  let s = team.get(name);
  if (!s) {
    s = { n: 0, f2: 0, a2: 0, f3: 0, trail: 0, lead: 0, f1: 0, f: 0, a: 0, trail2: 0, lead2: 0 };
    team.set(name, s);
  }
  return s;
}

function leagueState(key) {
  let s = league.get(key);
  if (!s) {
    s = { n: 0, second: 0, three: 0 };
    league.set(key, s);
  }
  return s;
}

const out = [];
let i = 0;
while (i < rows.length) {
  const date = rows[i].date;
  const batch = [];
  while (i < rows.length && rows[i].date === date) batch.push(rows[i++]);

  // Features are read now, from the state that only holds earlier dates.
  for (const r of batch) {
    const h = teamState(r.home);
    const a = teamState(r.away);
    const lgKey = `${r.country || ''}|${r.league || ''}`;
    const lg = leagueState(lgKey);
    const second = Number(r.hs) + Number(r.as_) - Number(r.th) - Number(r.ta);
    const avg = (sum, n, prior) => (n > 0 ? (sum + prior * 4) / (n + 4) : prior);
    const prior = lg.n > 0 ? lg.second / lg.n : 1.47;
    const h2 = avg(h.f2, h.n, prior);
    const a2 = avg(a.f2, a.n, prior);
    const hd2 = avg(h.a2, h.n, prior);
    const ad2 = avg(a.a2, a.n, prior);
    out.push({
      key: r.key,
      date,
      league: r.league || '',
      country: r.country || '',
      home: r.home,
      away: r.away,
      second,
      label: second >= 3 ? 1 : 0,
      features: {
        lg3: lg.n >= 30 ? lg.three / lg.n : 0.184,
        lgAvg: prior,
        h2,
        a2,
        hd2,
        ad2,
        exp2:
          (prior * (h2 / prior) * (ad2 / prior) + prior * (a2 / prior) * (hd2 / prior)) / 2,
        team3: (h.f3 + a.f3) / Math.max(1, h.n + a.n),
        trail: (h.trail + a.trail) / Math.max(1, h.n + a.n),
        chase2: (h.trail2 + a.trail2) / Math.max(1, h.n + a.n),
        goalEnv: (h.f + h.a + a.f + a.a) / Math.max(1, h.n + a.n),
        rest: r.hr === null || r.ar === null ? null : Math.min(Number(r.hr), Number(r.ar)),
        gap: r.hp === null || r.ap === null ? null : Math.abs(Number(r.hp) - Number(r.ap)),
        form: r.hf === null || r.af === null ? null : Math.abs(Number(r.hf) - Number(r.af)),
        known: h.n >= 3 && a.n >= 3 ? 1 : 0,
      },
    });
  }

  // Now apply the date's results to the state.
  for (const r of batch) {
    const h = teamState(r.home);
    const a = teamState(r.away);
    const lg = leagueState(`${r.country || ''}|${r.league || ''}`);
    const th = Number(r.th);
    const ta = Number(r.ta);
    const h2 = Number(r.hs) - th;
    const a2 = Number(r.as_) - ta;
    const second = h2 + a2;
    h.n += 1; a.n += 1; lg.n += 1;
    h.f2 += h2; h.a2 += a2;
    a.f2 += a2; a.a2 += h2;
    h.f1 += th; a.f1 += ta;
    h.f += Number(r.hs); h.a += Number(r.as_);
    a.f += Number(r.as_); a.a += Number(r.hs);
    if (second >= 3) { h.f3 += 1; a.f3 += 1; lg.three += 1; }
    lg.second += second;
    if (th < ta) { h.trail += 1; h.trail2 += h2; }
    if (ta < th) { a.trail += 1; a.trail2 += a2; }
    if (th > ta) { h.lead += 1; h.lead2 += h2; }
    if (ta > th) { a.lead += 1; a.lead2 += a2; }
  }
}

const usable = out.filter((r) => r.features.known);
const base = usable.reduce((s, r) => s + r.label, 0) / usable.length;
console.log(`matches ${usable.length}   base rate 3+ in 2nd half ${(base * 100).toFixed(1)}%`);
console.log('dates', usable[0].date, 'to', usable[usable.length - 1].date);

const names = Object.keys(usable[0].features).filter((k) => k !== 'known');
const scored = names
  .map((name) => {
    const list = usable.filter((r) => r.features[name] !== null && r.features[name] !== undefined);
    const sorted = [...list].sort((x, y) => x.features[name] - y.features[name]);
    const cut = Math.floor(sorted.length / 5);
    const low = sorted.slice(0, cut);
    const high = sorted.slice(-cut);
    const rate = (arr) => arr.reduce((s, r) => s + r.label, 0) / Math.max(1, arr.length);
    return { name, n: list.length, low: rate(low), high: rate(high), lift: rate(high) - rate(low) };
  })
  .sort((a, b) => b.lift - a.lift);

for (const s of scored) {
  console.log(
    `${s.name.padEnd(8)} n ${String(s.n).padStart(6)}  low ${(s.low * 100).toFixed(1)}%  ` +
      `high ${(s.high * 100).toFixed(1)}%  lift ${(s.lift * 100).toFixed(1)}`,
  );
}

// The strongest five signals, together: top 16 per date by a simple average of
// their within-sample rank. Not a model, just a quick check that the signals
// still say something when combined.
const top = scored.slice(0, 5).map((s) => s.name);
for (const r of usable) {
  r.quick = top.reduce((sum, name) => sum + (Number(r.features[name]) || 0), 0);
}
const byDate = new Map();
for (const r of usable) {
  if (!byDate.has(r.date)) byDate.set(r.date, []);
  byDate.get(r.date).push(r);
}
let picks = 0;
let hits = 0;
let pool = 0;
let poolHits = 0;
for (const list of byDate.values()) {
  if (list.length < 8) continue;
  pool += list.length;
  poolHits += list.reduce((s, r) => s + r.label, 0);
  const top16 = [...list].sort((a, b) => b.quick - a.quick).slice(0, 16);
  picks += top16.length;
  hits += top16.reduce((s, r) => s + r.label, 0);
}
console.log(
  `quick mix of ${top.join(', ')}: top 16 per date ${((hits / picks) * 100).toFixed(1)}% ` +
    `(${hits}/${picks}) against the date pool ${((poolHits / pool) * 100).toFixed(1)}%`,
);
